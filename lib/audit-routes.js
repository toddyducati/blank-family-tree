'use strict';
// Routes for the audit log (lib/ledger.js): the admin viewer, the integrity check, the download,
// and the few things only the browser knows about (a GEDCOM export, an import).

module.exports = function auditRoutes({ app, need, ledger }) {
  const admin = need('admin');
  const s = (v, n = 200) => typeof v === 'string' ? v.slice(0, n) : undefined;

  app.get('/api/admin/ledger', admin, (req, res) => {
    const q = req.query;
    res.json(ledger.list({ before: q.before, limit: q.limit, actor: s(q.actor), cat: s(q.cat), q: s(q.q), from: s(q.from, 40), to: s(q.to, 40), rid: s(q.rid, 120) }));
  });

  // Who appears in the log and how much of each kind there is, for the filters.
  app.get('/api/admin/ledger/facets', admin, (req, res) => {
    const db = ledger.db;
    res.json({
      actors: db.prepare('SELECT actor, COUNT(*) n, MAX(at) last FROM ledger GROUP BY actor ORDER BY last DESC').all(),
      categories: Object.fromEntries(db.prepare('SELECT category, COUNT(*) n FROM ledger GROUP BY category').all().map(r => [r.category, r.n])),
      check: ledger.last(),
    });
  });

  app.post('/api/admin/ledger/verify', admin, (req, res) => {
    const v = ledger.verify();
    ledger.record('checked the audit log', { target: v.ok ? 'intact' : 'PROBLEMS FOUND', detail: { entries: v.entries, anchors: v.anchorsOk + '/' + v.anchors, problems: v.problems.length }, cat: 'audit' });
    ledger.anchor();
    res.json(v);
  });

  // The whole log as JSON lines, with the anchors, so it can be checked away from the server:
  //   node scripts/verify-ledger.js audit-log.jsonl
  app.get('/api/admin/ledger/export', admin, (req, res) => {
    ledger.record('downloaded the audit log', { cat: 'audit' });
    ledger.anchor();
    const db = ledger.db, stamp = new Date().toISOString().slice(0, 10);
    res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Content-Disposition': `attachment; filename="blank-family-tree-audit-log-${stamp}.jsonl"`, 'Cache-Control': 'no-store' });
    res.write(JSON.stringify({ format: 'bft-ledger-v1', exported: new Date().toISOString(), fields: ledger.FIELDS, genesis: ledger.GENESIS,
      hash: 'sha256("bft-ledger-v1\\n" + JSON.stringify(fields.map(f => f === "seq" ? seq : String(value))))' }) + '\n');
    for (const r of db.prepare('SELECT * FROM ledger ORDER BY seq').iterate()) res.write(JSON.stringify({ type: 'entry', ...r }) + '\n');
    for (const a of ledger.anchors()) res.write(JSON.stringify({ type: 'anchor', ...a }) + '\n');
    res.end();
  });

  // Things that happen only in the browser. Anyone signed in can report their own, a few a minute.
  const KINDS = { export: 'exported', import: 'imported', print: 'printed', download: 'downloaded' };
  const recentBy = new Map();
  app.post('/api/ledger/event', need('viewer'), (req, res) => {
    const b = req.body || {};
    // What someone looked at, named from the database (never from text the browser sends).
    if (b.kind === 'view-person' || b.kind === 'view-file' || b.kind === 'watch') {
      const id = s(b.personId || b.fileId, 120) || '';
      if (!/^[A-Za-z0-9._-]{1,120}$/.test(id)) return res.status(400).json({ error: 'bad id' });
      if (!ledger.seenOnce(req, b.kind + ':' + id)) { req._logged = true; return res.json({ ok: true, repeat: true }); }
      if (b.kind === 'view-person') {
        const name = ledger.personLabel(id); if (!name) { req._logged = true; return res.json({ ok: false }); }
        ledger.record('looked at', { target: name, coll: 'people', rid: id, cat: 'view' });
      } else ledger.record(b.kind === 'watch' ? 'watched' : 'opened', { target: ledger.fileLabel(id), coll: 'files', rid: id, cat: 'view', detail: { how: b.kind === 'watch' ? 'played the video' : 'opened it in the viewer' } });
      return res.json({ ok: true });
    }
    const verb = KINDS[b.kind];
    if (!verb) return res.status(400).json({ error: 'unknown kind' });
    const t = Date.now(), h = (recentBy.get(req.user.id) || []).filter(x => t - x < 60e3);
    if (h.length >= 20) return res.status(429).json({ error: 'too many' });
    h.push(t); recentBy.set(req.user.id, h);
    const detail = { reportedBy: 'the browser' };
    for (const k of ['filename', 'format', 'note']) if (s(b[k])) detail[k] = s(b[k]);
    for (const k of ['size', 'count']) if (Number.isFinite(+b[k]) && b[k] !== null && b[k] !== '') detail[k] = +b[k];
    ledger.record(verb + ' ' + (s(b.what, 80) || 'something'), { target: s(b.target) || '', detail, cat: 'export' });
    res.json({ ok: true });
  });
};
