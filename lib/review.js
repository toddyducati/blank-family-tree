'use strict';
// Suggested changes: contributors' edits wait here until an editor or admin approves them.

module.exports = function review({ app, db, need, audit, ledger, now, qGet, writeRecord, deleteRecord, announce, validId, cleanData, COLLECTIONS, mail, prefs, research }) {
  // Email editors once a burst of suggestions has settled (one email per suggestion, not per field).
  const timers = new Map();
  function notifyEditors(grp) {
    if (!mail || !mail.ready()) return;
    clearTimeout(timers.get(grp));
    timers.set(grp, setTimeout(() => {
      timers.delete(grp);
      const rows = db.prepare("SELECT * FROM changes WHERE grp=? AND status='pending'").all(grp); if (!rows.length) return;
      const who = rows[0].by_name || rows[0].by_email, titles = [...new Set(rows.map(r => view(r).title))];
      const to = db.prepare("SELECT * FROM accounts WHERE role IN ('editor','admin') AND status='active' AND id<>?").all(rows[0].by_id).filter(a => prefs(a).suggestions);
      for (const a of to) mail.later(a.email, `${who} suggested a change to ${titles[0]}${titles.length > 1 ? ' and more' : ''}`, mail.render({
        title: 'A suggestion is waiting', paras: [`${who} suggested ${rows.length === 1 ? 'a change' : rows.length + ' changes'} to the family tree: ${titles.join(', ')}.`, 'It shows in the tree once an editor approves it.'],
        button: { text: 'Review it', url: mail.PUBLIC_URL + '/manage#review' }, after: ['You can turn these emails off on your account page.'] }));
    }, 90e3));
  }
  db.exec(`
  CREATE TABLE IF NOT EXISTS changes(
    id INTEGER PRIMARY KEY AUTOINCREMENT, grp TEXT NOT NULL, coll TEXT NOT NULL, rid TEXT NOT NULL, op TEXT NOT NULL,
    data TEXT, base TEXT, base_version INTEGER, by_id TEXT, by_email TEXT, by_name TEXT, at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', decided_by TEXT, decided_at TEXT, note TEXT);
  CREATE INDEX IF NOT EXISTS changes_status ON changes(status, grp);
  `);
  const FIELDS_LIVING = ['bDate', 'bPlace', 'dPlace', 'story', 'photo', 'notes'];
  const yr = s => { const m = /(\d{4})/.exec(s || ''); return m ? +m[1] : null; };
  const probablyLiving = p => p && !p.dDate && !p.dPlace && (!yr(p.bDate) || yr(p.bDate) > new Date().getFullYear() - 100);

  // field-by-field difference between two versions of a record
  function diff(before, after) {
    const out = {}; const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
    for (const k of keys) {
      if (k === 'updated') continue;
      const a = before ? before[k] : undefined, b = after ? after[k] : undefined;
      const empty = v => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
      if (empty(a) && empty(b)) continue;
      if (JSON.stringify(a) !== JSON.stringify(b)) out[k] = [a === undefined ? null : a, b === undefined ? null : b];
    }
    return out;
  }

  // Contributor write -> stored as a suggestion. Returns the response body.
  function propose(req, coll, id, op, data) {
    const cur = qGet.get(coll, id);
    const base = cur ? JSON.parse(cur.data) : null;
    if (op !== 'delete') {
      const next = op === 'merge' ? { ...(base || {}), ...data } : data;
      if (base && !Object.keys(diff(base, next)).length) return { pending: false, unchanged: true };
      data = next; op = 'set';
    } else if (!cur) return { pending: false, unchanged: true };
    const grp = /^[A-Za-z0-9_-]{8,40}$/.test(req.get('x-change-group') || '') ? req.get('x-change-group') : 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    // a newer suggestion from the same person for the same record replaces their older one
    db.prepare("UPDATE changes SET status='replaced', decided_at=? WHERE status='pending' AND coll=? AND rid=? AND by_id=?").run(now(), coll, id, req.user.id);
    db.prepare('INSERT INTO changes(grp,coll,rid,op,data,base,base_version,by_id,by_email,by_name,at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(grp, coll, id, op, op === 'delete' ? null : JSON.stringify(data), cur ? cur.data : null, cur ? cur.version : null, req.user.id, req.user.email, req.user.name || '', now());
    announce('changes'); notifyEditors(grp);
    const lbl = d => !d ? id : coll === 'people' ? [d.given, d.surname].filter(Boolean).join(' ') || id : d.title || id;
    ledger.record(op === 'delete' ? 'suggested deleting' : base ? 'suggested a change to' : 'suggested adding', { req, target: lbl(op === 'delete' ? base : data), coll, rid: id,
      detail: op === 'delete' ? { group: grp } : { group: grp, changes: diff(base, data) } });
    return { pending: true, group: grp };
  }

  function view(r) {
    const base = r.base ? JSON.parse(r.base) : null, data = r.data ? JSON.parse(r.data) : null;
    const cur = qGet.get(r.coll, r.rid);
    const d = r.op === 'delete' ? {} : diff(base, data);
    const flags = [];
    if (r.coll === 'people' && r.op !== 'delete' && probablyLiving(data) && FIELDS_LIVING.some(k => k in d && d[k][1])) flags.push('This may be a living person. The family rule is names only for living relatives.');
    if (cur && r.base_version != null && cur.version !== r.base_version) flags.push('Someone else changed this record after the suggestion was made. Approving applies only the fields shown.');
    if (!cur && r.op === 'delete') flags.push('Already deleted.');
    const label = rec => rec ? (r.coll === 'people' ? [rec.given, rec.surname].filter(Boolean).join(' ') : rec.title) || r.rid : r.rid;
    return { id: r.id, coll: r.coll, rid: r.rid, op: r.op, kind: r.op === 'delete' ? 'delete' : base ? 'edit' : 'new', title: label(data || base), diff: d, flags };
  }
  function groups(where, args) {
    const rows = db.prepare(`SELECT * FROM changes WHERE ${where} ORDER BY id`).all(...args);
    const g = new Map();
    for (const r of rows) {
      if (!g.has(r.grp)) g.set(r.grp, { group: r.grp, by: { id: r.by_id, email: r.by_email, name: r.by_name }, at: r.at, status: r.status, decidedBy: r.decided_by, decidedAt: r.decided_at, note: r.note, items: [] });
      g.get(r.grp).items.push(view(r));
    }
    return [...g.values()].reverse();
  }

  const editor = need('editor');
  app.get('/api/changes', editor, (req, res) => {
    if (req.query.status === 'done') return res.json(groups("status IN ('approved','rejected') AND decided_at > ?", [new Date(Date.now() - 60 * 864e5).toISOString()]).slice(0, 60));
    res.json(groups("status='pending'", []));
  });
  app.get('/api/changes/count', need('viewer'), (req, res) => {
    const mine = db.prepare("SELECT COUNT(DISTINCT grp) c FROM changes WHERE status='pending' AND by_id=?").get(req.user.id).c;
    const all = req.user.role === 'editor' || req.user.role === 'admin' ? db.prepare("SELECT COUNT(DISTINCT grp) c FROM changes WHERE status='pending'").get().c : 0;
    res.json({ pending: all, mine });
  });
  app.get('/api/changes/mine', need('contributor'), (req, res) => res.json(groups("by_id=? AND status IN ('pending','approved','rejected') AND at > ?", [req.user.id, new Date(Date.now() - 90 * 864e5).toISOString()]).slice(0, 50)));

  function apply(r, approver, approverName) {
    const by = `${r.by_email} (approved by ${approver})`;
    if (r.op === 'delete') return deleteRecord(r.coll, r.rid, by);
    const data = JSON.parse(r.data), base = r.base ? JSON.parse(r.base) : null;
    const cur = qGet.get(r.coll, r.rid), now_ = cur ? JSON.parse(cur.data) : null;
    let next = data;
    if (cur) {
      // apply only what the contributor changed, on top of the record as it is now
      const d = diff(base, data); next = { ...now_ };
      for (const [k, [, v]] of Object.entries(d)) { if (k === 'facts') continue; if (v === null) delete next[k]; else next[k] = v; }
      next.updated = Date.now();
    }
    const who = r.by_name || r.by_email;
    if (research && r.coll === 'people') research.markStale(now_, next, who);
    const out = writeRecord(r.coll, r.rid, next, by, 'set', null);
    if (research) research.noteChange(r.coll, r.rid, now_, next, who, 'approved by ' + (approverName || approver));
    return out;
  }
  app.post('/api/changes/:grp/:verdict', editor, (req, res) => {
    const verdict = req.params.verdict; if (!['approve', 'reject'].includes(verdict)) return res.status(404).json({ error: 'not found' });
    const only = Array.isArray(req.body?.ids) ? new Set(req.body.ids.map(Number)) : null;
    const rows = db.prepare("SELECT * FROM changes WHERE grp=? AND status='pending' ORDER BY id").all(req.params.grp).filter(r => !only || only.has(r.id));
    if (!rows.length) return res.status(404).json({ error: 'Nothing waiting here. Someone may have reviewed it already.' });
    const note = String(req.body?.note || '').slice(0, 500);
    const touched = new Set();
    db.transaction(() => {
      for (const r of rows) {
        if (verdict === 'approve') { apply(r, req.user.email, req.user.name); touched.add(r.coll); }
        db.prepare('UPDATE changes SET status=?, decided_by=?, decided_at=?, note=? WHERE id=?').run(verdict === 'approve' ? 'approved' : 'rejected', req.user.email, now(), note, r.id);
      }
    })();
    touched.forEach(announce); announce('changes');
    audit(req, verdict === 'approve' ? 'approved suggestion' : 'declined suggestion', rows[0].by_email, rows.map(r => view(r).title).join(', '));
    const author = db.prepare('SELECT * FROM accounts WHERE id=?').get(rows[0].by_id);
    if (mail && author && author.id !== req.user.id && author.status === 'active' && prefs(author).reviews) {
      const titles = [...new Set(rows.map(r => view(r).title))].join(', '), first = (author.name || '').split(' ')[0] || 'there', by = req.user.name || req.user.email;
      mail.later(author.email, verdict === 'approve' ? `Your suggestion was added: ${titles}` : `About your suggestion: ${titles}`, mail.render(verdict === 'approve'
        ? { title: 'Your suggestion is in the tree', paras: [`Thanks, ${first}! ${by} approved your change to ${titles}. Everyone can see it now.`], button: { text: 'See it in the tree', url: mail.PUBLIC_URL }, after: note ? ['Note from ' + by + ': ' + note] : [] }
        : { title: 'Your suggestion wasn’t used', paras: [`Hi ${first}, ${by} looked at your change to ${titles} and didn’t add it this time.`, ...(note ? ['Their note: ' + note] : [])], button: { text: 'Open the family tree', url: mail.PUBLIC_URL } }));
    }
    res.json({ ok: true, count: rows.length });
  });
  app.delete('/api/changes/:grp', need('contributor'), (req, res) => {
    const r = db.prepare("UPDATE changes SET status='withdrawn', decided_at=? WHERE grp=? AND by_id=? AND status='pending'").run(now(), req.params.grp, req.user.id);
    if (r.changes) audit(req, 'withdrew a suggestion', '', { group: req.params.grp, items: r.changes });
    announce('changes'); res.json({ ok: r.changes > 0 });
  });

  return { propose };
};
