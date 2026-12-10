'use strict';
// Automatic research.
//
// - Research keys: the research assistant (scheduled Claude sessions) signs in with its own key, not the old
//   API_TOKEN. A key is made at /manage → Research, shown once, stored only as a hash, and can be revoked.
//   Its writes are vetted here: every changed fact must carry a confidence level and at least one source,
//   a better-sourced fact can't be replaced by a weaker one, nothing is deleted, and living people get names
//   and family links only.
// - Confidence: each person may have `facts`: { name, birth, death, parents, spouses } →
//   { level, sources:[{title,url}], note, checked, by, stale }. A person's edit to a fact marks its rating stale.
// - Queue: approved suggestions and editors' own changes queue a task for that person; a weekly pass queues the
//   thinnest branches; people with no ratings yet are queued in small batches. Tasks wait in research_tasks.
// - Start: when tasks are waiting, the server calls the scheduled task's API trigger (URL + token saved,
//   encrypted, at /manage → Research), so research starts within minutes. A daily scheduled run is the backstop.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LEVELS = ['confirmed', 'high', 'medium', 'low', 'conflict'];
const LRANK = { conflict: 0, low: 1, medium: 2, high: 3, confirmed: 4 };
const FACTS = { name: ['given', 'surname', 'sex'], birth: ['bDate', 'bPlace'], death: ['dDate', 'dPlace'], parents: ['fatherId', 'motherId'], spouses: ['spouseIds', 'exSpouseIds', 'partnerIds'] };
const LIVING_BLOCKED = ['bDate', 'bPlace', 'dPlace', 'story', 'photo', 'notes'];
const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const FIRE_URL = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9]{6,64}\/fire$/;

const yr = s => { const m = /\b(1[0-9]{3}|20[0-9]{2})\b/.exec(s || ''); return m ? +m[1] : null; };
const empty = v => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
const same = (a, b) => (empty(a) && empty(b)) || JSON.stringify(a) === JSON.stringify(b);
// Living unless there is a death, a birth over 100 years ago, or (no birth year) a child born over 80 years ago.
const probablyLiving = (p, kidYears = []) => {
  if (!p || p.dDate || p.dPlace) return false;
  const y = new Date().getFullYear(), b = yr(p.bDate);
  if (b) return b > y - 100;
  return !kidYears.some(k => k && k < y - 80);
};
const nm = p => p ? [p.given, p.surname].filter(Boolean).join(' ') || 'Unnamed' : '';

// Which fact groups differ between two versions of a person.
function changedFacts(before, after) {
  return Object.entries(FACTS).filter(([, ks]) => ks.some(k => !same(before ? before[k] : undefined, after ? after[k] : undefined))).map(([f]) => f);
}

function cleanFact(f, by, at) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) throw bad('each fact rating must be an object');
  if (!LEVELS.includes(f.level)) throw bad('confidence level must be one of ' + LEVELS.join(', '));
  const src = Array.isArray(f.sources) ? f.sources : [];
  const sources = src.slice(0, 20).map(s => {
    if (typeof s === 'string') s = { title: s };
    const title = String(s && s.title || '').trim().slice(0, 300), url = String(s && s.url || '').trim().slice(0, 1000);
    if (!title) throw bad('every source needs a title');
    if (url && !/^https?:\/\//.test(url)) throw bad('source links must start with http:// or https://');
    const o = { title }; if (url) o.url = url;
    if (s.kind && typeof s.kind === 'string') o.kind = s.kind.slice(0, 40);
    return o;
  });
  if (!sources.length) throw bad('every rated fact needs at least one source');
  return { level: f.level, sources, note: String(f.note || '').slice(0, 2000), checked: at, by };
}
function bad(m, status = 400) { const e = new Error(m); e.status = status; return e; }

module.exports = function research({ app, db, SECRET, need, audit, now, qGet, qList, writeRecord, announce, validId, cleanData, addBearer, recent, mail }) {
  const box = require('./box')(SECRET, 'research-trigger');
  db.exec(`
  CREATE TABLE IF NOT EXISTS research_keys(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, hint TEXT, created_at TEXT, created_by TEXT,
    last_used_at TEXT, last_ip TEXT, revoked_at TEXT);
  CREATE TABLE IF NOT EXISTS research_tasks(
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, person_ids TEXT NOT NULL, reason TEXT, priority INTEGER NOT NULL DEFAULT 2,
    status TEXT NOT NULL DEFAULT 'queued', created_at TEXT NOT NULL, created_by TEXT, claimed_at TEXT, claimed_by TEXT,
    finished_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, summary TEXT, result TEXT);
  CREATE INDEX IF NOT EXISTS research_tasks_status ON research_tasks(status, priority, id);
  CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);

  // ---------- settings ----------
  const DEFAULTS = { weekly: true, weeklyDay: 0, weeklyHour: 14, perWeek: 5, auto: true, emailSummary: true, runHour: 1, runMinute: 47, runZone: 'America/New_York', lastSummary: '', fireUrl: '', fireTok: '', lastWeekly: '', lastFire: '', lastFireResult: '', rateSeeded: false };
  function cfg() { const r = db.prepare("SELECT value FROM settings WHERE key='research'").get(); return { ...DEFAULTS, ...(r ? JSON.parse(r.value) : {}) }; }
  function save(c) { db.prepare("INSERT INTO settings(key,value) VALUES('research',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(c)); }

  // ---------- keys ----------
  const sha = s => crypto.createHash('sha256').update(String(s)).digest('base64url');
  const qKey = db.prepare('SELECT * FROM research_keys WHERE hash=? AND revoked_at IS NULL');
  addBearer(req => {
    const h = req.headers.authorization || '';
    const m = /^Bearer (rk_[A-Za-z0-9_-]{20,100})$/.exec(h) || /^(rk_[A-Za-z0-9_-]{20,100})$/.exec(req.get('x-research-key') || '');
    if (!m) return null;
    const k = qKey.get(sha(m[1])); if (!k) return null;
    if (!k.last_used_at || Date.now() - Date.parse(k.last_used_at) > 5 * MIN) db.prepare('UPDATE research_keys SET last_used_at=?, last_ip=? WHERE id=?').run(now(), req.ip, k.id);
    return { id: 'research:' + k.id, email: 'research assistant', name: 'Research assistant', role: 'researcher', api: true, research: true, keyName: k.name };
  });
  const isResearcher = req => req.user && req.user.role === 'researcher';
  const researcher = (req, res, next) => isResearcher(req) ? next() : res.status(403).json({ error: 'research key required' });
  const editorOrResearcher = (req, res, next) => need('viewer')(req, res, () => (isResearcher(req) || req.user.role === 'editor' || req.user.role === 'admin') ? next() : res.status(403).json({ error: 'not allowed' }));

  const qKids = db.prepare("SELECT data FROM records WHERE coll='people' AND (json_extract(data,'$.fatherId')=? OR json_extract(data,'$.motherId')=?)");
  const kidYears = id => qKids.all(id, id).map(r => yr(JSON.parse(r.data).bDate));
  const living = (p, id) => probablyLiving(p, kidYears(id));
  // in-memory version for whole-tree passes
  function livingMap(all) { const ky = new Map(); for (const [, p] of all) for (const k of [p.fatherId, p.motherId]) if (k) { if (!ky.has(k)) ky.set(k, []); ky.get(k).push(yr(p.bDate)); } return id => probablyLiving(all.get(id), ky.get(id) || []); }

  // ---------- vetting the research assistant's writes ----------
  // Returns the record to store. Throws with a status and a message the assistant can act on.
  function vet(coll, id, mode, data, by) {
    if (mode === 'delete') throw bad('the research assistant can’t delete records; explain the problem in the task summary instead', 403);
    const cur = qGet.get(coll, id), base = cur ? JSON.parse(cur.data) : null;
    // the assistant never blanks out what's there: a full write on an existing record is treated as a merge
    const next = base ? { ...base, ...data } : { ...data };
    const at = now();
    if (coll === 'docs') {
      if (!next.title) throw bad('a document needs a title');
      if (empty(next.url) && empty(next.repo) && empty(next.files)) throw bad('a document needs a source: url, repo (archive and reference) or a stored file');
      if (Array.isArray(next.people)) for (const pid of next.people) if (!qGet.get('people', pid)) throw bad('document names a person who isn’t in the tree: ' + pid);
      next.addedBy = next.addedBy || 'research';
      return next;
    }
    // people
    for (const k of ['fatherId', 'motherId']) if (next[k] && next[k] !== base?.[k] && !qGet.get('people', next[k])) throw bad(`${k} ${next[k]} isn’t in the tree; add that person first`);
    for (const k of ['spouseIds', 'exSpouseIds', 'partnerIds']) if (Array.isArray(next[k])) for (const s of next[k]) if (!(base?.[k] || []).includes(s) && !qGet.get('people', s)) throw bad(`${k} names ${s}, who isn’t in the tree; add them first`);
    const given = data.facts && typeof data.facts === 'object' && !Array.isArray(data.facts) ? data.facts : {};
    const facts = { ...(base?.facts || {}) };
    for (const [f, v] of Object.entries(given)) {
      if (!FACTS[f]) throw bad('unknown fact “' + f + '”; use ' + Object.keys(FACTS).join(', '));
      facts[f] = cleanFact(v, by, at);
    }
    const changed = changedFacts(base, next);
    if (!base) { for (const f of Object.keys(FACTS)) if (FACTS[f].some(k => !empty(next[k])) && !changed.includes(f)) changed.push(f); }
    for (const f of changed) {
      if (!given[f]) throw bad(`changing ${f} needs facts.${f} with a confidence level and sources`);
      const old = base?.facts?.[f];
      if (base && old && !old.stale && LRANK[old.level] > LRANK[facts[f].level]) throw bad(`${f} is already rated ${old.level}; a ${facts[f].level} source can’t replace it. Record the disagreement in facts.${f}.note (level conflict keeps the current value) or in the task summary`, 409);
    }
    if (living(next, id)) {
      const touched = LIVING_BLOCKED.filter(k => !same(base?.[k], next[k]));
      if (touched.length) throw bad(`${nm(next)} may be living: names and family links only (not ${touched.join(', ')})`, 403);
    }
    next.facts = facts; next.updated = Date.now();
    return next;
  }

  // ---------- people's own edits ----------
  // Before a person's edit is saved: mark ratings of facts they changed as stale. Returns the changed fact groups.
  function markStale(before, next, who) {
    if (!next || typeof next !== 'object') return [];
    const changed = changedFacts(before, next);
    if (before && before.facts && !next.facts) next.facts = before.facts; // older pages that drop the field
    if (next.facts && typeof next.facts === 'object') for (const f of changed) if (next.facts[f]) next.facts = { ...next.facts, [f]: { ...next.facts[f], stale: true, staleBy: who, staleAt: now() } };
    return before ? changed : (changed.length ? changed : ['name']);
  }
  const words = { name: 'name', birth: 'birth', death: 'death', parents: 'parents', spouses: 'marriages' };
  // After a person's edit is saved (directly, or when their suggestion is approved): queue research on it.
  function noteChange(coll, id, before, after, who, how) {
    if (coll !== 'people' || !after) return;
    const changed = before ? changedFacts(before, after) : ['new'];
    if (!changed.length) return;
    if (living(after, id) && before) return; // living relatives: names only, nothing to research
    const what = before ? 'changed ' + changed.map(f => words[f]).join(', ') : 'added ' + nm(after);
    const ids = [id];
    // a new person added as someone's parent or spouse: research them together
    if (!before) for (const k of ['fatherId', 'motherId']) if (after[k]) ids.push(after[k]);
    enqueue('verify', ids.filter((x, i, a) => a.indexOf(x) === i), `${who} ${what}${how ? ' (' + how + ')' : ''}. Check it against records and rate it.`, 1, who);
  }

  // ---------- queue ----------
  const qOpen = db.prepare("SELECT * FROM research_tasks WHERE status IN ('queued','working') AND kind=? AND person_ids=?");
  function enqueue(kind, ids, reason, priority, by) {
    const key = JSON.stringify(ids);
    const dup = qOpen.get(kind, key);
    if (dup) {
      if (dup.status === 'queued' && reason && !String(dup.reason || '').includes(reason)) db.prepare('UPDATE research_tasks SET reason=? WHERE id=?').run((dup.reason + ' ' + reason).slice(0, 2000), dup.id);
      return dup.id;
    }
    const r = db.prepare('INSERT INTO research_tasks(kind,person_ids,reason,priority,created_at,created_by) VALUES(?,?,?,?,?,?)').run(kind, key, String(reason || '').slice(0, 2000), priority, now(), by || 'system');
    announce('research'); kick();
    return r.lastInsertRowid;
  }
  function requeueStale() {
    const cut = new Date(Date.now() - 3 * HOUR).toISOString();
    db.prepare("UPDATE research_tasks SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE 'queued' END, summary=CASE WHEN attempts>=3 THEN 'Gave up after 3 tries' ELSE summary END WHERE status='working' AND claimed_at < ?").run(cut);
  }
  const taskOut = t => ({ id: t.id, kind: t.kind, people: JSON.parse(t.person_ids), reason: t.reason, priority: t.priority, status: t.status, createdAt: t.created_at, createdBy: t.created_by,
    claimedAt: t.claimed_at, finishedAt: t.finished_at, attempts: t.attempts, summary: t.summary, result: t.result ? JSON.parse(t.result) : null });

  // ---------- thin branches ----------
  function thin(limit = 10) {
    const all = new Map(qList.all('people').map(r => [r.id, JSON.parse(r.data)]));
    const docs = qList.all('docs').map(r => JSON.parse(r.data));
    const docCount = new Map(); for (const d of docs) for (const p of d.people || []) docCount.set(p, (docCount.get(p) || 0) + 1);
    // direct ancestors of anyone linked to an account count double: they are the branches people look at
    let roots = [];
    try { roots = db.prepare("SELECT person_id FROM accounts WHERE person_id IS NOT NULL AND status='active'").all().map(r => r.person_id); } catch (e) { }
    const anc = new Map(); const walk = (id, g) => { const p = all.get(id); if (!p || g > 12) return; if (!anc.has(id) || anc.get(id) > g) anc.set(id, g); walk(p.fatherId, g + 1); walk(p.motherId, g + 1); };
    roots.forEach(r => walk(r, 0));
    const recentT = new Set(); const cut = new Date(Date.now() - 30 * DAY).toISOString();
    for (const t of db.prepare("SELECT person_ids FROM research_tasks WHERE kind<>'rate' AND (status IN ('queued','working') OR (status='done' AND finished_at > ?))").all(cut)) JSON.parse(t.person_ids).forEach(x => recentT.add(x));
    const out = [], isLiving = livingMap(all);
    for (const [id, p] of all) {
      if (isLiving(id) || recentT.has(id)) continue;
      const why = []; let s = 0;
      const add = (n, w) => { s += n; why.push(w); };
      if (!p.bDate) add(3, 'no birth date'); else if (!p.bPlace) add(2, 'no birthplace');
      if (!p.dDate && yr(p.bDate) && yr(p.bDate) < new Date().getFullYear() - 100) add(2, 'no death record');
      if (!p.fatherId && !p.motherId) add(4, 'no parents'); else if (!p.fatherId || !p.motherId) add(2, 'one parent missing');
      if (!p.sources && !Object.keys(p.facts || {}).length) add(3, 'no sources');
      const f = p.facts || {}; const weak = Object.keys(FACTS).filter(k => f[k] && (f[k].level === 'low' || f[k].level === 'conflict' || f[k].stale));
      if (weak.length) add(weak.length, 'weak or disputed: ' + weak.join(', '));
      if (!Object.keys(f).length) add(1, 'not rated yet');
      if (!p.story) add(1, 'no life story');
      if (!docCount.get(id)) add(1, 'no documents');
      if (!s) continue;
      const g = anc.get(id); const score = g !== undefined ? s * 2 + Math.max(0, 6 - g) : s;
      out.push({ id, name: nm(p), life: [yr(p.bDate), yr(p.dDate)].filter(Boolean).join('–'), score, gaps: why, directLine: g !== undefined, generation: g ?? null });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  function weeklyPass(force) {
    const c = cfg(); const d = new Date();
    if (!force) {
      if (!c.weekly) return 0;
      if (d.getUTCDay() !== +c.weeklyDay || d.getUTCHours() < +c.weeklyHour) return 0;
      if (c.lastWeekly && Date.now() - Date.parse(c.lastWeekly) < 6 * DAY) return 0;
    }
    const picks = thin(Math.max(1, Math.min(20, +c.perWeek || 5)));
    for (const p of picks) enqueue('branch', [p.id], `Weekly pass on thin branches: ${p.name} (${p.gaps.join(', ')}).`, 2, 'weekly pass');
    save({ ...cfg(), lastWeekly: new Date().toISOString() });
    return picks.length;
  }
  // People never rated: queue them in batches of 12, low priority, once.
  function seedRatings() {
    const c = cfg(); if (c.rateSeeded) return;
    const all = new Map(qList.all('people').map(r => [r.id, JSON.parse(r.data)])), isLiving = livingMap(all);
    const ids = [...all].filter(([id, p]) => !isLiving(id) && !Object.keys(p.facts || {}).length).map(([id]) => id);
    for (let i = 0; i < ids.length; i += 12) enqueue('rate', ids.slice(i, i + 12), 'Rate the confidence of what the tree already says about these people, from the sources and notes already on their records (and quick checks where a source is missing).', 3, 'first rating pass');
    save({ ...cfg(), rateSeeded: true });
  }

  // ---------- starting a research session ----------
  let kickTimer = null;
  function kick(delay = 2 * MIN) {
    clearTimeout(kickTimer);
    kickTimer = setTimeout(() => fire('tasks waiting').catch(e => console.error('research fire', e.message)), delay);
    kickTimer.unref?.();
  }
  async function fire(why, force) {
    const c = cfg();
    if (!c.auto && !force) return { skipped: 'automatic start is off' };
    if (!c.fireUrl || !c.fireTok) return { skipped: 'no trigger saved' };
    requeueStale();
    const waiting = db.prepare("SELECT COUNT(*) n FROM research_tasks WHERE status='queued'").get().n;
    if (!waiting && !force) return { skipped: 'nothing waiting' };
    const busy = db.prepare("SELECT COUNT(*) n FROM research_tasks WHERE status='working' AND claimed_at > ?").get(new Date(Date.now() - 2 * HOUR).toISOString()).n;
    if (busy && !force) return { skipped: 'a research session is already working; it picks up new tasks before it finishes' };
    if (!force && c.lastFire && Date.now() - Date.parse(c.lastFire) < 20 * MIN) { kick(20 * MIN - (Date.now() - Date.parse(c.lastFire)) + 1000); return { skipped: 'started one recently; will try again shortly' }; }
    const site = (process.env.PUBLIC_URL || ('https://' + (process.env.SITE_DOMAIN || 'localhost'))).replace(/\/$/, '');
    const text = `${waiting} research task${waiting === 1 ? '' : 's'} waiting at ${site} (${why}).`;
    let result;
    try {
      const r = await fetch(c.fireUrl, { method: 'POST', headers: { Authorization: 'Bearer ' + box.unseal(c.fireTok), 'anthropic-version': '2023-06-01', 'anthropic-beta': 'experimental-cc-routine-2026-04-01', 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(20e3) });
      const j = await r.json().catch(() => ({}));
      result = r.ok ? { ok: true, session: j.claude_code_session_url || '' } : { ok: false, error: `${r.status} ${j.error?.message || j.error?.type || r.statusText}` };
      if (r.status === 429) kick(30 * MIN);
    } catch (e) { result = { ok: false, error: e.message }; }
    save({ ...cfg(), lastFire: new Date().toISOString(), lastFireResult: JSON.stringify(result) });
    return result;
  }

  // hourly housekeeping: stale claims, weekly pass, retry a start if work is waiting
  const tick = () => { try { requeueStale(); seedRatings(); weeklyPass(false); if (db.prepare("SELECT COUNT(*) n FROM research_tasks WHERE status='queued'").get().n) kick(MIN); } catch (e) { console.error('research tick', e); } };
  setTimeout(tick, 30e3).unref?.(); setInterval(tick, HOUR).unref?.();

  // ---------- context handed to the assistant with a task ----------
  function context(ids) {
    const get = id => { const r = id && qGet.get('people', id); return r ? { id, version: r.version, ...JSON.parse(r.data) } : null; };
    const all = qList.all('people').map(r => ({ id: r.id, ...JSON.parse(r.data) }));
    const isLiving = livingMap(new Map(all.map(p => [p.id, p])));
    const brief = p => p && { id: p.id, name: nm(p), born: [p.bDate, p.bPlace].filter(Boolean).join(', '), died: [p.dDate, p.dPlace].filter(Boolean).join(', '), living: isLiving(p.id) };
    const docs = qList.all('docs').map(r => ({ id: r.id, version: r.version, ...JSON.parse(r.data) }));
    return ids.map(get).filter(Boolean).map(p => {
      const kids = all.filter(x => x.fatherId === p.id || x.motherId === p.id);
      const sibs = all.filter(x => x.id !== p.id && ((p.fatherId && x.fatherId === p.fatherId) || (p.motherId && x.motherId === p.motherId)));
      const liv = isLiving(p.id);
      return { person: liv ? { id: p.id, version: p.version, given: p.given, surname: p.surname, sex: p.sex, fatherId: p.fatherId, motherId: p.motherId, spouseIds: p.spouseIds, living: true } : { ...p, living: false },
        father: brief(get(p.fatherId)), mother: brief(get(p.motherId)), spouses: [...(p.spouseIds || []), ...(p.exSpouseIds || []), ...(p.partnerIds || [])].map(get).filter(Boolean).map(brief),
        children: kids.map(brief), siblings: sibs.map(brief),
        documents: docs.filter(d => (d.people || []).includes(p.id)).map(d => ({ id: d.id, version: d.version, title: d.title, type: d.type, date: d.date, place: d.place, url: d.url, repo: d.repo, summary: d.summary })) };
    });
  }

  // ---------- routes: research assistant ----------
  app.get('/api/research/playbook', editorOrResearcher, (req, res) => res.type('text/markdown').send(fs.readFileSync(path.join(__dirname, '..', 'research', 'PLAYBOOK.md'), 'utf8')));
  app.post('/api/research/next', need('viewer'), researcher, (req, res) => {
    requeueStale();
    const t = db.transaction(() => {
      const r = db.prepare("SELECT * FROM research_tasks WHERE status='queued' ORDER BY priority, id LIMIT 1").get(); if (!r) return null;
      db.prepare("UPDATE research_tasks SET status='working', claimed_at=?, claimed_by=?, attempts=attempts+1 WHERE id=?").run(now(), req.user.keyName, r.id);
      return db.prepare('SELECT * FROM research_tasks WHERE id=?').get(r.id);
    })();
    if (!t) { req._logged = true; return res.status(204).end(); }
    audit(req, 'took a research task', '#' + t.id + ' ' + t.kind, { people: JSON.parse(t.person_ids) });
    announce('research');
    const waiting = db.prepare("SELECT COUNT(*) n FROM research_tasks WHERE status='queued'").get().n;
    res.json({ task: taskOut(t), waitingAfterThis: waiting, context: context(JSON.parse(t.person_ids)) });
  });
  app.post('/api/research/tasks/:id/:verdict', need('viewer'), researcher, (req, res) => {
    const t = db.prepare('SELECT * FROM research_tasks WHERE id=?').get(+req.params.id);
    if (!t) return res.status(404).json({ error: 'no such task' });
    if (t.status !== 'working') return res.status(409).json({ error: 'task is ' + t.status });
    const summary = String(req.body?.summary || '').trim().slice(0, 8000);
    if (req.params.verdict === 'done') {
      if (!summary) return res.status(400).json({ error: 'summary required: what you checked, what you found, what changed and how sure you are' });
      const b = req.body || {};
      const result = { changed: Array.isArray(b.changed) ? b.changed.slice(0, 200).map(String) : [], leads: Array.isArray(b.leads) ? b.leads.slice(0, 50).map(x => String(x).slice(0, 1000)) : [],
        sources: Array.isArray(b.sources) ? b.sources.slice(0, 50).map(s => ({ title: String(s?.title || s || '').slice(0, 300), url: /^https?:\/\//.test(s?.url || '') ? String(s.url).slice(0, 1000) : undefined })) : [] };
      result.rated = ratedSince(t.claimed_at);
      db.prepare("UPDATE research_tasks SET status='done', finished_at=?, summary=?, result=? WHERE id=?").run(now(), summary, JSON.stringify(result), t.id);
      audit(req, 'finished a research task', '#' + t.id + ' ' + t.kind, { summary: summary.slice(0, 2000), changed: result.changed, rated: result.rated.length, sources: result.sources.length });
      runEnded();
    } else if (req.params.verdict === 'fail') {
      db.prepare("UPDATE research_tasks SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE 'queued' END, summary=? WHERE id=?").run(summary || 'No reason given', t.id);
      audit(req, 'gave back a research task', '#' + t.id + ' ' + t.kind, summary || 'No reason given');
    } else return res.status(404).json({ error: 'use done or fail' });
    announce('research'); res.json({ ok: true });
  });
  app.get('/api/research/thin', editorOrResearcher, (req, res) => res.json(thin(Math.min(50, +req.query.limit || 10))));

  // ---------- what a task rated, the status the tree shows, and the email after a run ----------
  // Facts the assistant checked since a time: [{id, name, fact, level}]
  function ratedSince(since) {
    const out = [];
    for (const r of db.prepare("SELECT id, data FROM records WHERE coll='people' AND updated_at >= ?").all(since)) {
      const p = JSON.parse(r.data);
      for (const [f, v] of Object.entries(p.facts || {})) if (v && v.checked >= since && !v.stale) out.push({ id: r.id, name: nm(p), fact: f, level: v.level });
    }
    return out.slice(0, 300);
  }
  // Next daily run, from the hour and minute of the scheduled task in its own time zone.
  function nextRun() {
    const c = cfg();
    try {
      const fmt = new Intl.DateTimeFormat('en-US', { timeZone: c.runZone, hour12: false, hour: '2-digit', minute: '2-digit' });
      const t = new Date(); t.setUTCSeconds(0, 0);
      for (let i = 0; i < 1500; i++) { t.setUTCMinutes(t.getUTCMinutes() + 1); const [h, m] = fmt.format(t).split(':').map(Number); if (h % 24 === +c.runHour && m === +c.runMinute) return t.toISOString(); }
    } catch (e) { }
    return null;
  }
  function status() {
    requeueStale();
    const names = new Map(qList.all('people').map(r => [r.id, nm(JSON.parse(r.data))]));
    const add = t => ({ ...taskOut(t), names: JSON.parse(t.person_ids).map(i => names.get(i) || i) });
    const working = db.prepare("SELECT * FROM research_tasks WHERE status='working' ORDER BY claimed_at DESC").all().map(add);
    const recent = db.prepare("SELECT * FROM research_tasks WHERE status='done' ORDER BY finished_at DESC LIMIT 25").all().map(add);
    const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) n FROM research_tasks GROUP BY status').all().map(r => [r.status, r.n]));
    const last = db.prepare("SELECT MAX(COALESCE(finished_at, claimed_at)) t FROM research_tasks WHERE claimed_at IS NOT NULL").get().t;
    const key = db.prepare('SELECT MAX(last_used_at) t FROM research_keys WHERE revoked_at IS NULL').get().t;
    const c = cfg();
    return { working, recent, queued: counts.queued || 0, done: counts.done || 0, lastActive: last || null, keySeen: key || null, hasKey: !!db.prepare('SELECT 1 FROM research_keys WHERE revoked_at IS NULL').get(),
      nextRun: nextRun(), instant: !!(c.auto && c.fireUrl && c.fireTok), weekly: c.weekly ? { day: +c.weeklyDay, hour: +c.weeklyHour } : null };
  }
  app.get('/api/research/status', need('viewer'), (req, res) => res.json(status()));

  // A run has ended when nothing has been claimed for 10 minutes. Then email the admins what it did.
  let endTimer = null;
  function runEnded() { clearTimeout(endTimer); endTimer = setTimeout(() => { try { summarize(); } catch (e) { console.error('research summary', e); } }, 10 * MIN); endTimer.unref?.(); }
  function summarize() {
    if (db.prepare("SELECT 1 FROM research_tasks WHERE status='working' AND claimed_at > ?").get(new Date(Date.now() - 15 * MIN).toISOString())) return runEnded();
    const c = cfg(); const since = c.lastSummary || new Date(Date.now() - DAY).toISOString();
    const rows = db.prepare("SELECT * FROM research_tasks WHERE status='done' AND finished_at > ? ORDER BY finished_at").all(since);
    save({ ...cfg(), lastSummary: now() });
    if (!rows.length || !c.emailSummary || !mail || !mail.ready()) return;
    const names = new Map(qList.all('people').map(r => [r.id, nm(JSON.parse(r.data))]));
    const tally = {}; let people = new Set();
    for (const t of rows) { JSON.parse(t.person_ids).forEach(i => people.add(i)); for (const x of (t.result ? JSON.parse(t.result).rated || [] : [])) tally[x.level] = (tally[x.level] || 0) + 1; }
    const lv = { confirmed: 'confirmed', high: 'high', medium: 'medium', low: 'low', conflict: 'disputed' };
    const rated = LEVELS.filter(l => tally[l]).map(l => `${tally[l]} ${lv[l]}`).join(', ');
    const waiting = db.prepare("SELECT COUNT(*) n FROM research_tasks WHERE status='queued'").get().n;
    const paras = [`The research assistant finished ${rows.length} ${rows.length === 1 ? 'task' : 'tasks'} covering ${people.size} ${people.size === 1 ? 'person' : 'people'}.${rated ? ' Facts rated: ' + rated + '.' : ''} ${waiting ? waiting + ' more are waiting for the next run.' : 'Nothing is waiting.'}`];
    for (const t of rows.slice(0, 12)) paras.push(`${JSON.parse(t.person_ids).map(i => names.get(i) || i).slice(0, 4).join(', ')}${JSON.parse(t.person_ids).length > 4 ? ' and others' : ''}: ${String(t.summary || '').replace(/\s+/g, ' ').slice(0, 400)}`);
    if (rows.length > 12) paras.push(`…and ${rows.length - 12} more.`);
    const to = db.prepare("SELECT email FROM accounts WHERE role='admin' AND status='active'").all();
    for (const a of to) mail.later(a.email, `Family tree research: ${rows.length} ${rows.length === 1 ? 'task' : 'tasks'} done`, mail.render({ title: 'Research update', paras,
      button: { text: 'See what it found', url: mail.PUBLIC_URL + '/#research' }, after: ['You can turn these emails off in Family access → Research.'] }));
  }

  // ---------- routes: the family ----------
  app.get('/api/research/person/:id', need('viewer'), (req, res) => {
    const rows = db.prepare("SELECT * FROM research_tasks WHERE person_ids LIKE ? ORDER BY id DESC LIMIT 40").all('%"' + req.params.id.replace(/[%_"]/g, '') + '"%');
    res.json(rows.filter(r => JSON.parse(r.person_ids).includes(req.params.id)).slice(0, 15).map(taskOut));
  });
  app.post('/api/research/request', need('editor'), (req, res) => {
    const id = String(req.body?.personId || ''); if (!validId(id) || !qGet.get('people', id)) return res.status(404).json({ error: 'person not found' });
    const note = String(req.body?.note || '').trim().slice(0, 1000);
    const tid = enqueue('manual', [id], `${req.user.name || req.user.email} asked for research${note ? ': ' + note : '.'}`, 1, req.user.email);
    audit(req, 'asked for research on', nm(JSON.parse(qGet.get('people', id).data)), { task: tid, note });
    kick(15e3); res.json({ ok: true, task: tid });
  });
  app.get('/api/research/queue', editorOrResearcher, (req, res) => {
    requeueStale();
    const open = db.prepare("SELECT * FROM research_tasks WHERE status IN ('queued','working') ORDER BY status DESC, priority, id LIMIT 200").all();
    const done = db.prepare("SELECT * FROM research_tasks WHERE status IN ('done','failed','cancelled') ORDER BY finished_at DESC, id DESC LIMIT 60").all();
    const names = new Map(qList.all('people').map(r => [r.id, nm(JSON.parse(r.data))]));
    const add = t => ({ ...taskOut(t), names: JSON.parse(t.person_ids).map(i => names.get(i) || i) });
    const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) n FROM research_tasks GROUP BY status').all().map(r => [r.status, r.n]));
    res.json({ open: open.map(add), done: done.map(add), counts });
  });
  app.delete('/api/research/tasks/:id', need('editor'), (req, res) => {
    const r = db.prepare("UPDATE research_tasks SET status='cancelled', finished_at=?, summary=? WHERE id=? AND status='queued'").run(now(), 'Cancelled by ' + (req.user.name || req.user.email), +req.params.id);
    if (r.changes) audit(req, 'cancelled a research task', '#' + req.params.id);
    announce('research'); res.json({ ok: r.changes > 0 });
  });

  // ---------- routes: admin settings ----------
  const admin = need('admin');
  const pub = c => ({ weekly: c.weekly, weeklyDay: c.weeklyDay, weeklyHour: c.weeklyHour, perWeek: c.perWeek, auto: c.auto, fireUrl: c.fireUrl, hasToken: !!c.fireTok, emailSummary: c.emailSummary, lastWeekly: c.lastWeekly, lastFire: c.lastFire, lastFireResult: c.lastFireResult ? JSON.parse(c.lastFireResult) : null,
    keys: db.prepare('SELECT id,name,hint,created_at,created_by,last_used_at,revoked_at FROM research_keys ORDER BY created_at DESC').all(), site: process.env.SITE_DOMAIN || '' });
  app.get('/api/admin/research', admin, (req, res) => res.json(pub(cfg())));
  app.put('/api/admin/research', admin, (req, res) => {
    const b = req.body || {}, c = cfg();
    if (b.fireUrl !== undefined) { const u = String(b.fireUrl).trim(); if (u && !FIRE_URL.test(u)) return res.status(400).json({ error: 'That doesn’t look like a scheduled task’s API address. It starts https://api.anthropic.com/v1/claude_code/routines/trig_ and ends /fire.' }); c.fireUrl = u; if (!u) c.fireTok = ''; }
    if (b.fireToken) { const t = String(b.fireToken).trim(); if (!/^sk-ant-[A-Za-z0-9_-]{20,300}$/.test(t)) return res.status(400).json({ error: 'That doesn’t look like the token Claude shows for an API trigger (it starts sk-ant-).' }); c.fireTok = box.seal(t); }
    if (b.auto !== undefined) c.auto = !!b.auto;
    if (b.weekly !== undefined) c.weekly = !!b.weekly;
    if (b.emailSummary !== undefined) c.emailSummary = !!b.emailSummary;
    if (b.weeklyDay !== undefined) c.weeklyDay = Math.max(0, Math.min(6, +b.weeklyDay | 0));
    if (b.weeklyHour !== undefined) c.weeklyHour = Math.max(0, Math.min(23, +b.weeklyHour | 0));
    if (b.perWeek !== undefined) c.perWeek = Math.max(1, Math.min(20, +b.perWeek | 0));
    save(c); audit(req, 'changed research settings', '', { auto: c.auto, weekly: c.weekly, trigger: !!c.fireUrl });
    res.json(pub(c));
  });
  app.post('/api/admin/research/keys', admin, (req, res) => {
    if (!recent(req)) return res.status(403).json({ error: 'Please confirm it’s you first.', reauth: true });
    const name = String(req.body?.name || 'Research assistant').trim().slice(0, 60) || 'Research assistant';
    const key = 'rk_' + crypto.randomBytes(32).toString('base64url');
    const id = crypto.randomBytes(8).toString('hex');
    db.prepare('INSERT INTO research_keys(id,name,hash,hint,created_at,created_by) VALUES(?,?,?,?,?,?)').run(id, name, sha(key), key.slice(-4), now(), req.user.email);
    audit(req, 'made a research key', name, '…' + key.slice(-4));
    res.json({ id, name, key });
  });
  app.delete('/api/admin/research/keys/:id', admin, (req, res) => {
    const r = db.prepare('UPDATE research_keys SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(now(), req.params.id);
    if (r.changes) audit(req, 'revoked a research key', req.params.id);
    res.json({ ok: r.changes > 0 });
  });
  app.post('/api/admin/research/start', admin, async (req, res) => {
    if (req.body?.weekly) { const n = weeklyPass(true); const f = await fire('weekly pass started by hand', true); audit(req, 'started the weekly research pass', '', { queued: n, started: !!f.ok }); return res.json({ queued: n, fire: f }); }
    const f = await fire('started by hand', true); audit(req, 'started a research run', '', { started: !!f.ok, error: f.error || f.skipped || undefined });
    res.json({ fire: f });
  });

  return { vet, markStale, noteChange, isResearcher, LEVELS, FACTS };
};
