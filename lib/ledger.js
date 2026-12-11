'use strict';
// The audit log: a tamper-evident, append-only record of everything people (and the research assistant) do.
//
// It works like a private blockchain with one entry per block:
//  - every entry stores the hash of the entry before it (`prev`) and its own SHA-256 hash over all its fields,
//    so changing, removing or reordering any past entry breaks every hash after it;
//  - every hash is also sealed with an HMAC whose key comes from the server's secret (never stored in the database),
//    so someone who can edit the database file still can't forge a consistent replacement chain;
//  - the chain head is written every hour to an anchor file outside the database (ledger-anchors.jsonl), which catches
//    the one thing a chain alone can't: quietly cutting entries off the end;
//  - SQLite triggers refuse UPDATE and DELETE on the table.
// /manage → Audit log shows it with filters, checks the whole chain, and downloads it with a stand-alone verifier
// (scripts/verify-ledger.js).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

const GENESIS = '0'.repeat(64);
const MAXV = 4000; // longest value kept in a before/after diff (the full record is in history)

// What kind of thing an action is, for filtering.
const CATS = [
  ['security', /passkey|password|authenticator|recovery codes|other browsers|confirmed their identity|failed to confirm/],
  ['signin', /^(signed in|signed out|sign-in failed|session (ended|expired)|opened setup link|finished setup|came back)/],
  ['access', /^(invited|changed role|turned off|turned back on|reset sign-in|made a new setup link|removed$|renamed account|linked|unlinked)/],
  ['research', /research/],
  ['review', /suggest/],
  ['settings', /settings|changed their (name|email)|email test/],
  ['edit', /^(added|changed|deleted|uploaded|removed a file)/],
  ['email', /^email /],
  ['export', /^(downloaded|exported|imported|printed)/],
  ['view', /^(opened|viewed|looked)/],
  ['audit', /audit log/],
];
const category = action => { for (const [c, re] of CATS) if (re.test(action)) return c; return 'other'; };

module.exports = function ledger({ db, SECRET, now, DATA }) {
  const KEY = crypto.createHmac('sha256', process.env.LEDGER_SECRET || SECRET).update('bft-ledger-v1').digest();
  const ANCHORS = path.join(DATA, 'ledger-anchors.jsonl');
  const als = new AsyncLocalStorage();

  db.exec(`
  CREATE TABLE IF NOT EXISTS ledger(
    seq INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, actor_id TEXT NOT NULL, role TEXT NOT NULL,
    category TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, coll TEXT NOT NULL, rid TEXT NOT NULL,
    ip TEXT NOT NULL, ua TEXT NOT NULL, session TEXT NOT NULL, detail TEXT NOT NULL,
    prev TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, mac TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS ledger_actor ON ledger(actor);
  CREATE INDEX IF NOT EXISTS ledger_cat ON ledger(category);
  CREATE INDEX IF NOT EXISTS ledger_rid ON ledger(coll, rid);
  CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
  `);

  const FIELDS = ['seq', 'at', 'actor', 'actor_id', 'role', 'category', 'action', 'target', 'coll', 'rid', 'ip', 'ua', 'session', 'detail', 'prev'];
  const hashOf = e => crypto.createHash('sha256').update('bft-ledger-v1\n' + JSON.stringify(FIELDS.map(f => f === 'seq' ? +e.seq : String(e[f] ?? '')))).digest('hex');
  const macOf = h => crypto.createHmac('sha256', KEY).update(h).digest('hex');

  const qHead = db.prepare('SELECT seq, hash, at FROM ledger ORDER BY seq DESC LIMIT 1');
  const qIns = db.prepare(`INSERT INTO ledger(${FIELDS.join(',')},hash,mac) VALUES(${FIELDS.map(f => '@' + f).join(',')},@hash,@mac)`);

  const append = db.transaction(e => {
    const head = qHead.get();
    const row = { ...e, seq: head ? head.seq + 1 : 1, prev: head ? head.hash : GENESIS };
    for (const f of FIELDS) if (f !== 'seq') row[f] = String(row[f] ?? '');
    row.hash = hashOf(row); row.mac = macOf(row.hash);
    qIns.run(row);
    return row;
  });

  // Who is acting, from the request in progress (or the system, for timers).
  function who(req) {
    if (!req) return { actor: 'system', actor_id: '', role: 'system', ip: '', ua: '', session: '' };
    const u = req.user;
    const actor = u ? (u.research ? 'research assistant' + (u.keyName && u.keyName !== 'Research assistant' ? ' (' + u.keyName + ')' : '') : u.email) : (req._actor || '');
    return {
      actor: actor || 'someone not signed in', actor_id: u ? u.id : '', role: u ? u.role : '',
      ip: req.ip || '', ua: String(req.get && req.get('user-agent') || '').slice(0, 300),
      session: req.sess && req.sess.hash ? req.sess.hash.slice(0, 12) : u && u.api ? 'key' : '',
    };
  }

  // Add one entry. `req` defaults to the request being handled.
  function record(action, { req, target = '', coll = '', rid = '', detail, cat } = {}) {
    const store = als.getStore();
    req = req === undefined ? store && store.req : req;
    if (req) req._logged = true;
    let d = detail == null || detail === '' ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail);
    if (d.length > 200000) d = JSON.stringify({ truncated: true, start: d.slice(0, 20000) });
    try {
      return append({ at: now(), ...who(req), category: cat || category(action), action, target, coll, rid, detail: d });
    } catch (e) { console.error('audit log write failed', e); throw e; }
  }
  // The old audit(req, action, target, detail) signature, used all over lib/auth.js etc.
  const audit = (req, action, target, detail) => record(action, { req: req || null, target, detail });

  // ---------- record edits with before/after ----------
  const label = (coll, d) => !d ? '' : coll === 'people' ? [d.given, d.surname].filter(Boolean).join(' ') || 'Unnamed person' : d.title || 'Untitled document';
  const cut = v => { if (v === undefined) return null; const s = JSON.stringify(v); return s.length > MAXV ? { cut: true, start: s.slice(0, MAXV) } : v; };
  function diff(a, b) {
    const out = {};
    for (const k of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
      if (k === 'updated') continue;
      const x = a ? a[k] : undefined, y = b ? b[k] : undefined;
      if (JSON.stringify(x) !== JSON.stringify(y)) out[k] = [cut(x), cut(y)];
    }
    return out;
  }
  // Called inside the write transaction, so the change and its log entry commit together.
  function change(coll, id, before, after, by, version) {
    forget();
    const ch = diff(before, after);
    const store0 = als.getStore();
    if (before && after && !Object.keys(ch).length) { if (store0 && store0.req) store0.req._logged = true; return null; } // saved with nothing different: not worth an entry
    const kind = coll === 'people' ? 'person' : 'document';
    const action = !after ? `deleted a ${kind}` : !before ? `added a ${kind}` : `changed a ${kind}`;
    const store = als.getStore(), req = store && store.req;
    const detail = { changes: ch, version: version || null };
    if (by && (!req || !req.user || (by !== req.user.email && !req.user.research))) detail.by = by;
    return record(action, { target: label(coll, after || before), coll, rid: id, detail, cat: 'edit' });
  }

  // ---------- plain English: what an id or code refers to ----------
  // Files carry no useful name of their own (most came over from the old site named by a code), so a file is
  // described by what it belongs to: the document it is in, or the person whose photo it is.
  let NAMES = null;
  const pn = d => [d.given, d.surname].filter(Boolean).join(' ') || 'someone unnamed';
  const poss = n => n + (/s$/i.test(n) ? '’' : '’s');
  const looksLikeCode = n => !n || /^[a-f0-9]{16,}(\.[a-z0-9]+)?$/i.test(n) || /^[A-Za-z0-9_-]{20,}$/.test(n);
  function names() {
    if (NAMES) return NAMES;
    const people = new Map(), docs = new Map(), files = new Map();
    for (const r of db.prepare("SELECT coll, id, data FROM records").iterate()) {
      let d; try { d = JSON.parse(r.data); } catch (e) { continue; }
      if (r.coll === 'people') people.set(r.id, d); else if (r.coll === 'docs') docs.set(r.id, d);
    }
    for (const [id, d] of docs) {
      const fl = Array.isArray(d.files) ? d.files : [], title = d.title || 'an untitled document';
      const vids = fl.filter(f => /\.(mp4|webm|mov|m4v)$/i.test(f && f.name || ''));
      fl.forEach((f, i) => {
        if (!f || !f.id || files.has(f.id)) return;
        const vi = vids.indexOf(f), n = vi >= 0 ? vids.length : fl.length, k = vi >= 0 ? vi : i;
        files.set(f.id, { label: title + (n > 1 ? (vi >= 0 ? ` (part ${k + 1} of ${n})` : ` (page ${k + 1} of ${n})`) : ''), doc: id });
      });
      const m = /\/_blob\/([A-Za-z0-9]+)/.exec(d.img || ''); if (m && !files.has(m[1])) files.set(m[1], { label: title, doc: id });
    }
    for (const [id, d] of people) if (d.photo && !files.has(d.photo)) files.set(d.photo, { label: 'the photo of ' + pn(d), person: id });
    return (NAMES = { people, docs, files });
  }
  const forget = () => { NAMES = null; };
  function fileLabel(id, stored) {
    const f = names().files.get(id);
    if (f) return f.label;
    return stored && !looksLikeCode(stored) ? stored : 'a file that is no longer in the tree';
  }
  const personLabel = id => { const d = names().people.get(id); return d ? pn(d) : null; };
  const docLabel = id => { const d = names().docs.get(id); return d ? d.title || 'an untitled document' : null; };

  // Requests the catch-all logged, in words.
  function routeWords(method, p) {
    let m;
    if ((m = /^\/api\/people\/([^/]+)$/.exec(p))) return (method === 'DELETE' ? 'delete ' : 'change ') + (personLabel(decodeURIComponent(m[1])) || 'a person');
    if ((m = /^\/api\/docs\/([^/]+)$/.exec(p))) return (method === 'DELETE' ? 'delete the document ' : 'change the document ') + (docLabel(decodeURIComponent(m[1])) || '');
    if ((m = /^\/api\/files\/([^/]+)$/.exec(p))) return 'delete ' + fileLabel(m[1]);
    if (p === '/api/files') return 'upload a file';
    if (p === '/api/batch') return 'make several changes at once';
    if (/^\/api\/admin\/mail/.test(p)) return 'change the email settings';
    if (/^\/api\/admin\/research/.test(p)) return 'change the research settings';
    if (/^\/api\/admin\/users/.test(p)) return 'change someone’s account';
    if (/^\/api\/admin\/ledger/.test(p)) return 'use the audit log';
    if (/^\/api\/changes/.test(p)) return 'review suggested changes';
    if (/^\/api\/research/.test(p)) return 'manage research';
    if (/^\/api\/me/.test(p)) return 'change where they are in the tree';
    if (/^\/auth\/(passkey|totp|password|recovery)/.test(p)) return 'change how they sign in';
    if (/^\/auth\/sessions/.test(p)) return 'sign out other devices';
    if (/^\/auth\/profile/.test(p)) return 'change their profile';
    if (/^\/auth/.test(p)) return 'sign in';
    return 'do something on the site';
  }
  const WHY = { 401: 'but wasn’t signed in', 403: 'but isn’t allowed to', 404: 'but it wasn’t there', 409: 'but someone else had changed it first', 413: 'but it was too big', 415: 'but that kind of file isn’t allowed', 429: 'but had tried too many times' };
  const TASK = { verify: 're-checking recent edits', manual: 'research someone asked for', branch: 'the weekly pass on thin branches', rate: 'rating how sure we are' };

  // What the viewer shows: the words for an entry, with names in place of codes. The stored entry is untouched.
  // Prepared on first use: these tables are made by modules that start after this one.
  const lazy = sql => { let st; return { get: (...a) => (st = st || db.prepare(sql)).get(...a), all: (...a) => (st = st || db.prepare(sql)).all(...a) }; };
  const qTask = lazy('SELECT kind, person_ids FROM research_tasks WHERE id=?');
  const qKey = lazy('SELECT name, hint FROM research_keys WHERE id=?');
  const qAcct = lazy('SELECT email, name FROM accounts');
  function plain(r) {
    let action = r.action, target = r.target;
    const d = r.detail && typeof r.detail === 'object' ? r.detail : null;
    try {
      if (r.coll === 'files' && r.rid) {
        const what = fileLabel(r.rid, r.target);
        if (action === 'viewed a file') { action = /part \d+ of|home movie|video/i.test(what) || (d && /^video\//.test(d.type || '')) ? 'watched' : 'opened'; target = what; }
        else if (action === 'uploaded a file') { action = 'uploaded'; target = what === 'a file that is no longer in the tree' ? (looksLikeCode(r.target) ? 'a file' : r.target) : what; }
        else if (action === 'removed a file') { action = 'deleted'; target = looksLikeCode(r.target) ? 'a file' : r.target; }
        else target = what;
      }
      if (r.coll === 'people' && r.rid && looksLikeCode(target)) target = personLabel(r.rid) || target;
      if (r.action === 'did something else' || r.action === 'was refused') {
        const m = /^(GET|POST|PUT|PATCH|DELETE) (\S+)$/.exec(r.target || '');
        const words = m ? routeWords(m[1], m[2]) : 'do something on the site';
        if (r.action === 'did something else') { action = words.replace(/^(\w+)/, w => ({ change: 'changed', delete: 'deleted', upload: 'uploaded', make: 'made', use: 'used', review: 'reviewed', manage: 'managed', sign: 'signed', do: 'did' })[w] || w); target = ''; }
        else { action = 'tried to ' + words + ' ' + (WHY[d && d.status] || 'but it didn’t go through'); target = ''; }
      }
      const tm = /^#(\d+)\b/.exec(r.target || '');
      if (tm && r.category === 'research' && /research task/.test(r.action)) {
        const t = qTask.get(+tm[1]), ids = t ? JSON.parse(t.person_ids) : (d && d.people) || [];
        const ppl = ids.map(personLabel).filter(Boolean);
        target = (ppl.length ? (ppl.length > 3 ? ppl.slice(0, 3).join(', ') + ' and ' + (ppl.length - 3) + ' more' : ppl.join(', ').replace(/, ([^,]*)$/, ' and $1')) : 'a research task') + (t && TASK[t.kind] ? ' (' + TASK[t.kind] + ')' : '');
      }
      if (r.action === 'revoked a research key') { const k = qKey.get(r.target); if (k) target = `${k.name} (ending …${k.hint})`; }
      if (/the family from someone else/.test(r.action) && target) { action = 'looked at the family from the side of'; }
      const SAY = {
        'added a person': 'added', 'changed a person': 'changed the details of', 'deleted a person': 'deleted',
        'added a document': 'added the document', 'changed a document': 'changed the document', 'deleted a document': 'deleted the document',
        'sign-in failed': 'couldn’t sign in as', 'session expired': 'was signed out automatically', 'email sent': 'sent an email to', 'email failed': 'couldn’t send an email to',
        'invited': 'invited', 'changed role': 'changed the role of', 'turned off': 'turned off the account of', 'turned back on': 'turned back on the account of',
        'reset sign-in': 'reset the sign-in of', 'made a new setup link': 'made a new setup link for', 'removed': 'removed the account of',
        'linked to the tree': 'linked to the tree:', 'approved suggestion': 'approved a suggestion from', 'declined suggestion': 'declined a suggestion from',
      };
      if (SAY[r.action] && action === r.action) action = SAY[r.action];
      if (r.action === 'session expired' || r.action === 'signed out') target = '';
      if (r.action === 'signed in' || r.action === 'finished setup' || r.action === 'opened setup link') target = '';
      if (r.action === 'signed in' && typeof r.detail === 'string' && r.detail) {
        const how = r.detail.replace(/^passkey: ?(.*)$/, (m, n) => 'a passkey' + (n ? ' (' + n + ')' : '')).replace(/^password \+ app code$/, 'password and app code').replace(/^password \+ recovery code$/, 'password and a recovery code');
        action = 'signed in with ' + how;
      }
      if (r.action === 'came back') {
        const m = d && d.away || 0, aw = m >= 2880 ? Math.round(m / 1440) + ' days' : m >= 120 ? Math.round(m / 60) + ' hours' : m + ' minutes';
        action = `came back to the site after ${aw} away (still signed in on this device)`; target = '';
      }
    } catch (e) { }
    return { action, target };
  }

  // ---------- reading ----------
  function list({ before, limit = 100, actor, cat, q, from, to, rid } = {}) {
    const w = [], a = [];
    if (before) { w.push('seq < ?'); a.push(+before); }
    if (actor) { w.push('actor = ?'); a.push(actor); }
    if (cat) { const cs = String(cat).split(',').filter(c => /^[a-z]+$/.test(c)); if (cs.length) { w.push(`category IN (${cs.map(() => '?').join(',')})`); a.push(...cs); } }
    if (rid) { w.push('rid = ?'); a.push(rid); }
    if (from) { w.push('at >= ?'); a.push(from); }
    if (to) { w.push('at < ?'); a.push(to); }
    if (q) { const s = '%' + String(q).replace(/[%_\\]/g, m => '\\' + m) + '%'; w.push("(action LIKE ? ESCAPE '\\' OR target LIKE ? ESCAPE '\\' OR actor LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\' OR ip LIKE ? ESCAPE '\\')"); a.push(s, s, s, s, s); }
    const n = Math.max(1, Math.min(500, +limit || 100));
    const rows = db.prepare(`SELECT * FROM ledger ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY seq DESC LIMIT ${n + 1}`).all(...a);
    const more = rows.length > n; if (more) rows.pop();
    const who = new Map(qAcct.all().map(a => [a.email, a.name]));
    const nice = s => s === 'research-api' ? 'Research assistant (old token)' : s === 'system' ? 'The family tree' : who.get(s) || s;
    return { rows: rows.map(r => { let d = r.detail; try { d = d ? JSON.parse(d) : null; } catch (e) { } const x = { ...r, detail: d }; x.say = plain(x); x.actorName = nice(r.actor); if (x.say.target && who.has(x.say.target)) x.say.target = nice(x.say.target); return x; }), next: more ? rows[rows.length - 1].seq : null };
  }

  // ---------- anchors: the chain head, kept outside the database ----------
  function anchors() {
    try { return fs.readFileSync(ANCHORS, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { return { bad: l.slice(0, 80) }; } }); }
    catch (e) { return []; }
  }
  let lastAnchor = (anchors().filter(x => x.seq).slice(-1)[0]) || null;
  function anchor() {
    const h = qHead.get(); if (!h || (lastAnchor && lastAnchor.seq === h.seq && lastAnchor.hash === h.hash)) return;
    const a = { seq: h.seq, hash: h.hash, at: now() }; a.mac = macOf('anchor:' + a.seq + ':' + a.hash + ':' + a.at);
    fs.appendFileSync(ANCHORS, JSON.stringify(a) + '\n', { mode: 0o640 }); lastAnchor = a;
  }

  // ---------- verifying the whole chain ----------
  let lastCheck = null;
  function verify() {
    const t0 = Date.now(), problems = [];
    let prev = GENESIS, expect = 1, n = 0, head = null;
    const byseq = new Map();
    for (const r of db.prepare('SELECT * FROM ledger ORDER BY seq').iterate()) {
      n++;
      if (r.seq !== expect) problems.push({ seq: r.seq, why: `entries ${expect}–${r.seq - 1} are missing` });
      if (r.prev !== prev) problems.push({ seq: r.seq, why: 'does not link to the entry before it' });
      const h = hashOf(r);
      if (h !== r.hash) problems.push({ seq: r.seq, why: 'its contents were changed after it was written' });
      else if (macOf(r.hash) !== r.mac) problems.push({ seq: r.seq, why: 'its seal is not one this server made' });
      prev = r.hash; expect = r.seq + 1; head = r;
      if (problems.length > 50) break;
    }
    // anchors: every hourly head must still be in the chain, unchanged
    const an = anchors(); let anchorsOk = 0;
    const qAt = db.prepare('SELECT hash FROM ledger WHERE seq=?');
    for (const a of an) {
      if (!a.seq) { problems.push({ seq: null, why: 'the anchor file has a damaged line' }); continue; }
      if (a.mac !== macOf('anchor:' + a.seq + ':' + a.hash + ':' + a.at)) { problems.push({ seq: a.seq, why: 'an anchor in the anchor file was not written by this server' }); continue; }
      const r = qAt.get(a.seq);
      if (!r) problems.push({ seq: a.seq, why: `the log once reached entry ${a.seq} (${a.at}) but now stops earlier: entries were cut off the end` });
      else if (r.hash !== a.hash) problems.push({ seq: a.seq, why: `entry ${a.seq} no longer matches the copy anchored at ${a.at}` });
      else anchorsOk++;
    }
    lastCheck = { ok: !problems.length, entries: n, head: head ? { seq: head.seq, hash: head.hash, at: head.at } : null, anchors: an.length, anchorsOk,
      firstAt: n ? db.prepare('SELECT at FROM ledger ORDER BY seq LIMIT 1').get().at : null, problems: problems.slice(0, 50), checkedAt: now(), ms: Date.now() - t0 };
    return lastCheck;
  }

  // ---------- carry over the old activity log (once) ----------
  {
    const old = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='audit'").get();
    if (old && !qHead.get()) {
      const rows = db.prepare('SELECT * FROM audit ORDER BY seq').all();
      db.transaction(() => {
        for (const r of rows) {
          let d = r.detail || '';
          append({ at: r.at || now(), actor: r.actor === 'email' ? 'system' : r.actor || 'someone not signed in', actor_id: '', role: '', category: r.actor === 'email' ? 'email' : category(r.action || ''),
            action: r.actor === 'email' ? 'email ' + r.action : r.action || '', target: r.target || '', coll: '', rid: '', ip: r.ip || '', ua: '', session: '',
            detail: JSON.stringify({ imported: 'from the activity log before the audit log existed', detail: d }) });
        }
        record('started the audit log', { req: null, detail: { imported: rows.length } });
      })();
      if (rows.length) console.log(`Audit log: carried over ${rows.length} earlier activity entries`);
    } else if (!qHead.get()) record('started the audit log', { req: null });
  }

  // Hourly: anchor the head and check the chain; tell the admins once if it ever breaks.
  let alerted = false, mailer = null, identify = null;
  function tick() {
    try {
      anchor(); const v = verify();
      if (!v.ok && !alerted) {
        alerted = true; record('audit log check failed', { req: null, detail: { problems: v.problems.slice(0, 10) } }); anchor();
        if (mailer && mailer.ready()) for (const a of db.prepare("SELECT email FROM accounts WHERE role='admin' AND status='active'").all())
          mailer.later(a.email, 'Family tree: the audit log failed its integrity check', mailer.render({ title: 'The audit log was changed', paras: ['The hourly check found entries in the family tree’s audit log that were altered or removed outside the app.', v.problems.slice(0, 5).map(p => (p.seq ? '#' + p.seq + ': ' : '') + p.why).join(' · ')], button: { text: 'Open the audit log', url: mailer.PUBLIC_URL + '/manage#audit' }, after: ['If no one restored a backup on purpose, treat this as a break-in: change the server passwords and look at what changed.'] }));
      }
      if (v.ok) alerted = false;
    } catch (e) { console.error('audit log check', e); }
  }
  setTimeout(tick, 5000).unref?.();
  setInterval(tick, 60 * 60e3).unref?.();

  // ---------- request context and the catch-all ----------
  // Every request runs inside a context so deep code (record writes) knows who is acting.
  // After the response, anything that changed state but wasn't logged in detail is logged generically,
  // so nothing a signed-in person does can slip past the log. Page and file views are logged once per sitting.
  const seen = new Map();
  setInterval(() => { const t = Date.now(); for (const [k, v] of seen) if (t - v > 12 * 3600e3) seen.delete(k); }, 3600e3).unref?.();
  const PAGES = { '/': 'opened the family tree', '/manage': 'opened family access', '/account': 'opened their account page' };
  const QUIET = /^\/auth\/(passkey\/options|passkey\/register\/options|totp\/start)$|^\/api\/ledger\/event$/;
  function middleware(fileName) {
    return (req, res, next) => als.run({ req }, () => {
      res.on('finish', () => {
        try {
          const ok = res.statusCode < 400;
          if (req.method === 'GET' || req.method === 'HEAD') {
            if (!ok || !req.user || req.user.api) return;
            const sess = req.sess ? req.sess.hash : req.user.id;
            if (PAGES[req.path]) { const k = sess + req.path; if (Date.now() - (seen.get(k) || 0) > 30 * 60e3) { seen.set(k, Date.now()); record(PAGES[req.path], { req, cat: 'view' }); } }
            else if (req.path.startsWith('/_blob/')) {
              // Pictures shown in the page and videos loading their first frame are not "looking at" a file; the page
              // reports what someone actually opens or plays (POST /api/ledger/event). A file opened on its own is logged here.
              const dest = req.get('sec-fetch-dest');
              if (dest && dest !== 'document') return;
              const id = req.path.slice(7), k = sess + ':f:' + id;
              if (!seen.has(k)) { seen.set(k, Date.now()); const f = fileName(id); record('viewed a file', { req, target: fileLabel(id, f && f.name), coll: 'files', rid: id, detail: f ? { type: f.type } : '', cat: 'view' }); }
            }
            return;
          }
          if (req._logged || QUIET.test(req.path)) return;
          if (!req.user && !req._actor && identify) { try { const u = identify(req); if (u) req.user = u; } catch (e) { } }
          if (!req.user && !req._actor) return; // unknown visitors poking at the API
          record(ok ? 'did something else' : 'was refused', { req, target: req.method + ' ' + req.path, detail: { status: res.statusCode }, cat: 'other' });
        } catch (e) { console.error('audit log', e); }
      });
      next();
    });
  }

  // Once per sitting per thing, for views the page reports.
  function seenOnce(req, key, mins = 30) { const k = (req.sess ? req.sess.hash : req.user && req.user.id) + ':' + key; if (Date.now() - (seen.get(k) || 0) < mins * 60e3) return false; seen.set(k, Date.now()); return true; }

  return { db, seenOnce, fileLabel, personLabel, docLabel, record, audit, change, list, verify, anchor, middleware, last: () => lastCheck, setMailer: m => { mailer = m; }, setIdentify: f => { identify = f; }, hashOf, macOf, GENESIS, FIELDS, anchors, ANCHORS };
};
module.exports.category = category;
