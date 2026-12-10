'use strict';
// Blank family tree: self-hosted server.
// Stores people and documents in SQLite, files on disk, serves the tree page,
// and offers a token-protected API that the research process posts findings into.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const Database = require('better-sqlite3');
const multer = require('multer');

const DATA = process.env.DATA_DIR || '/data';
const PORT = +(process.env.PORT || 8080);
const API_TOKEN = process.env.API_TOKEN || '';
const SECRET = process.env.SESSION_SECRET || '';
const MAX_UPLOAD = +(process.env.MAX_UPLOAD_MB || 2048) * 1024 * 1024;
const COLLECTIONS = new Set(['people', 'docs']);

if (!SECRET || SECRET.length < 32) { console.error('SESSION_SECRET (32+ chars) is required'); process.exit(1); }
if (!API_TOKEN || API_TOKEN.length < 32) { console.error('API_TOKEN (32+ chars) is required'); process.exit(1); }

const FILES = path.join(DATA, 'files');
fs.mkdirSync(FILES, { recursive: true });
fs.mkdirSync(path.join(DATA, 'tmp'), { recursive: true });

const db = new Database(path.join(DATA, 'tree.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS records(
  coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, updated_by TEXT,
  PRIMARY KEY(coll, id));
CREATE TABLE IF NOT EXISTS history(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, coll TEXT, id TEXT, op TEXT,
  data TEXT, at TEXT, by TEXT);
CREATE TABLE IF NOT EXISTS files(
  id TEXT PRIMARY KEY, name TEXT, type TEXT, size INTEGER, sha256 TEXT,
  created_at TEXT, created_by TEXT);
CREATE INDEX IF NOT EXISTS files_sha ON files(sha256);
`);

const now = () => new Date().toISOString();

// The tamper-evident audit log (lib/ledger.js): every sign-in, change, view and setting, hash-chained.
const ledger = require('./lib/ledger')({ db, SECRET, now, DATA });

// ---------- change feed (server-sent events) ----------
const listeners = new Set();
let changeSeq = 0;
function announce(coll) { changeSeq++; for (const res of listeners) res.write(`data: ${JSON.stringify({ coll, seq: changeSeq })}\n\n`); }

// ---------- record helpers ----------
const qGet = db.prepare('SELECT * FROM records WHERE coll=? AND id=?');
const qList = db.prepare('SELECT id, data, version, updated_at FROM records WHERE coll=? ORDER BY id');
const qUpsert = db.prepare(`INSERT INTO records(coll,id,data,version,updated_at,updated_by) VALUES(@coll,@id,@data,1,@at,@by)
  ON CONFLICT(coll,id) DO UPDATE SET data=@data, version=version+1, updated_at=@at, updated_by=@by`);
const qDel = db.prepare('DELETE FROM records WHERE coll=? AND id=?');
const qHist = db.prepare('INSERT INTO history(coll,id,op,data,at,by) VALUES(?,?,?,?,?,?)');

function validId(id) { return typeof id === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(id); }
function cleanData(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('data must be an object');
  const s = JSON.stringify(d);
  if (s.length > 1_000_000) throw new Error('record too large');
  const o = JSON.parse(s); delete o.id; return o;
}
const writeRecord = db.transaction((coll, id, data, by, mode, ifVersion) => {
  const cur = qGet.get(coll, id);
  if (ifVersion != null && (!cur || cur.version !== +ifVersion)) { const e = new Error('version conflict'); e.status = 409; e.current = cur ? cur.version : null; throw e; }
  let next = data;
  if (mode === 'merge') { if (!cur) { const e = new Error('not found'); e.status = 404; throw e; } next = { ...JSON.parse(cur.data), ...data }; }
  qUpsert.run({ coll, id, data: JSON.stringify(next), at: now(), by });
  qHist.run(coll, id, mode, JSON.stringify(next), now(), by);
  const r = qGet.get(coll, id);
  ledger.change(coll, id, cur ? JSON.parse(cur.data) : null, next, by, r.version);
  return r;
});
const deleteRecord = db.transaction((coll, id, by) => {
  const cur = qGet.get(coll, id); if (!cur) return false;
  qDel.run(coll, id); qHist.run(coll, id, 'delete', cur.data, now(), by);
  ledger.change(coll, id, JSON.parse(cur.data), null, by, cur.version); return true;
});
const out = r => ({ id: r.id, data: JSON.parse(r.data), version: r.version, updatedAt: r.updated_at });

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback, linklocal, uniquelocal');
const CSP = ["default-src 'self'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data: blob:", "media-src 'self' blob:", "connect-src 'self'",
  "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'"].join('; ');
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': CSP,
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()', 'Cross-Origin-Opener-Policy': 'same-origin' });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
});
const qFileName = db.prepare('SELECT name, type FROM files WHERE id=?');
app.use(ledger.middleware(id => qFileName.get(id)));
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: false, limit: '20kb' }));

app.get('/healthz', (req, res) => res.json({ ok: true, version: process.env.APP_VERSION || 'dev' }));

// Accounts, sign-in and roles (lib/auth.js); suggested changes from contributors (lib/review.js)
const mail = require('./lib/mail')({ db, SECRET, now, ledger });
ledger.setMailer(mail);
const { need, current, audit, recent, prefs, homeInfo, addBearer } = require('./lib/auth')({ app, db, SECRET, API_TOKEN, now, mail, ledger });
require('./lib/audit-routes')({ app, need, ledger });
require('./lib/mail').routes({ app, need, mail, recent, audit });
// Automatic research: research keys, vetting, confidence ratings, the research queue (lib/research.js)
const research = require('./lib/research')({ app, db, SECRET, need, audit, now, qGet, qList, writeRecord, announce, validId, cleanData, addBearer, recent, mail });
const { propose } = require('./lib/review')({ app, db, need, audit, ledger, now, qGet, writeRecord, deleteRecord, announce, validId, cleanData, COLLECTIONS, mail, prefs, research });

// One write from a signed-in person, the old API token or the research assistant.
// The assistant's writes are vetted; a person's edits mark changed ratings stale and queue research on them.
const label = u => u.research ? 'research assistant' : u.email;
function saveOne(user, c, id, mode, data, ifVersion) {
  if (user.research) return writeRecord(c, id, research.vet(c, id, mode, data, 'Research assistant'), label(user), 'set', ifVersion);
  const cur = qGet.get(c, id), before = cur ? JSON.parse(cur.data) : null;
  const next = mode === 'merge' && before ? { ...before, ...data } : data;
  if (c === 'people') research.markStale(before, next, user.name || user.email);
  const r = writeRecord(c, id, mode === 'merge' && before ? next : data, label(user), mode === 'merge' && before ? 'set' : mode, ifVersion);
  if (!user.api) research.noteChange(c, id, before, JSON.parse(r.data), user.name || user.email);
  return r;
}

// Sign-in and account pages
const page = f => (req, res) => res.sendFile(path.join(__dirname, 'public', f), { headers: { 'Cache-Control': 'no-cache' } });
app.use('/auth/assets', express.static(path.join(__dirname, 'public', 'auth'), { index: false, maxAge: '1h' }));
app.get('/auth/assets/webauthn.js', (req, res) => res.sendFile(path.join(__dirname, 'node_modules', '@simplewebauthn', 'browser', 'dist', 'bundle', 'index.umd.min.js'), { maxAge: '1d' }));
app.get('/login', (req, res, next) => { const c = current(req); if (c && c.stage === 'full') return res.redirect('/'); next(); }, page('login.html'));
app.get('/join', page('join.html'));
app.get('/setup', (req, res, next) => { const c = current(req); if (!c) return res.redirect('/login'); if (c.stage === 'full') return res.redirect('/account'); next(); }, page('join.html'));
app.get('/account', need('viewer'), page('account.html'));
app.get('/manage', need('editor'), page('manage.html'));

app.get('/api/me', need('viewer'), (req, res) => res.json({ id: req.user.id, email: req.user.email, name: req.user.name, role: req.user.role, ...(req.user.api ? {} : homeInfo(req.user.id)) }));

// Records
function coll(req, res) { const c = req.params.coll; if (!COLLECTIONS.has(c)) { res.status(404).json({ error: 'unknown collection' }); return null; } return c; }
app.get('/api/:coll', (req, res, next) => COLLECTIONS.has(req.params.coll) ? next() : next('route'), need('viewer'), (req, res) => { const c = req.params.coll; res.json({ seq: changeSeq, docs: qList.all(c).map(r => ({ id: r.id, data: JSON.parse(r.data), version: r.version, updatedAt: r.updated_at })) }); });
app.get('/api/:coll/:id', (req, res, next) => COLLECTIONS.has(req.params.coll) ? next() : next('route'), need('viewer'), (req, res) => { const c = req.params.coll; const r = qGet.get(c, req.params.id); r ? res.json(out(r)) : res.status(404).json({ error: 'not found' }); });
function write(mode) {
  return (req, res) => {
    const c = coll(req, res); if (!c) return;
    if (!validId(req.params.id)) return res.status(400).json({ error: 'bad id' });
    try {
      if (req.user.role === 'contributor') return res.status(202).json(propose(req, c, req.params.id, mode, cleanData(req.body)));
      const r = saveOne(req.user, c, req.params.id, mode, cleanData(req.body), req.query.ifVersion ?? req.get('If-Match') ?? null);
      announce(c); res.json(out(r));
    } catch (e) { res.status(e.status || 400).json({ error: e.message, current: e.current }); }
  };
}
app.put('/api/:coll/:id', need('contributor'), write('set'));
app.patch('/api/:coll/:id', need('contributor'), write('merge'));
app.delete('/api/:coll/:id', (req, res, next) => COLLECTIONS.has(req.params.coll) ? next() : next('route'), need('contributor'), (req, res) => { const c = coll(req, res); if (!c) return; if (req.user.role === 'contributor') return res.status(202).json(propose(req, c, req.params.id, 'delete')); if (req.user.research) return res.status(403).json({ error: 'the research assistant can’t delete records; explain the problem in the task summary instead' }); const ok = deleteRecord(c, req.params.id, req.user.email); if (ok) announce(c); res.json({ ok }); });

// Bulk write for the research API: [{coll,id,op:'set'|'merge'|'delete',data,ifVersion}]
app.post('/api/batch', need('contributor'), (req, res) => {
  if (req.user.role === 'contributor') return res.status(403).json({ error: 'not allowed' });
  const ops = req.body && req.body.ops; if (!Array.isArray(ops) || ops.length > 500) return res.status(400).json({ error: 'ops must be an array of up to 500' });
  const touched = new Set();
  try {
    const results = db.transaction(() => ops.map(o => {
      if (!COLLECTIONS.has(o.coll) || !validId(o.id)) throw Object.assign(new Error('bad coll/id ' + o.coll + '/' + o.id), { status: 400 });
      touched.add(o.coll);
      if (o.op === 'delete') { if (req.user.research) throw Object.assign(new Error('the research assistant can’t delete records'), { status: 403 }); return { id: o.id, deleted: deleteRecord(o.coll, o.id, req.user.email) }; }
      let r; try { r = saveOne(req.user, o.coll, o.id, o.op === 'merge' ? 'merge' : 'set', cleanData(o.data), o.ifVersion ?? null); }
      catch (e) { e.message = `${o.coll}/${o.id}: ${e.message}`; throw e; }
      return { id: o.id, version: r.version };
    }))();
    touched.forEach(announce); res.json({ results });
  } catch (e) { res.status(e.status || 400).json({ error: e.message, current: e.current }); }
});

app.get('/api/history/:coll/:id', need('viewer'), (req, res) => res.json(db.prepare('SELECT op,data,at,by FROM history WHERE coll=? AND id=? ORDER BY seq DESC LIMIT 50').all(req.params.coll, req.params.id).map(h => ({ ...h, data: JSON.parse(h.data) }))));

// Live changes
app.get('/api/stream', need('viewer'), (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders(); res.write(`data: ${JSON.stringify({ hello: true, seq: changeSeq })}\n\n`);
  listeners.add(res); const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); listeners.delete(res); });
});

// Files: upload (deduplicated by content), list, serve with range support
const upload = multer({ dest: path.join(DATA, 'tmp'), limits: { fileSize: MAX_UPLOAD } });
const OKTYPE = /^(image\/(jpeg|png|gif|webp)|video\/(mp4|webm)|audio\/(mpeg|wav)|application\/pdf|text\/plain)$/;
app.post('/api/files', need('contributor'), upload.single('file'), (req, res) => {
  const f = req.file; if (!f) return res.status(400).json({ error: 'file field required' });
  const type = f.mimetype || 'application/octet-stream';
  if (!OKTYPE.test(type)) { fs.unlinkSync(f.path); return res.status(415).json({ error: 'type not allowed: ' + type }); }
  const h = crypto.createHash('sha256'); h.update(fs.readFileSync(f.path)); const sha = h.digest('hex');
  const dup = db.prepare('SELECT * FROM files WHERE sha256=?').get(sha);
  if (dup) { fs.unlinkSync(f.path); ledger.record('uploaded a file', { target: dup.name, coll: 'files', rid: dup.id, detail: { type, size: f.size, sha256: sha, duplicate: 'already stored, kept the existing copy' } }); return res.json({ id: dup.id, url: '/_blob/' + dup.id, duplicate: true }); }
  const id = (req.body && /^[a-f0-9]{32}$/.test(req.body.id || '')) ? req.body.id : crypto.randomBytes(16).toString('hex');
  if (db.prepare('SELECT 1 FROM files WHERE id=?').get(id)) { fs.unlinkSync(f.path); return res.status(409).json({ error: 'id exists' }); }
  fs.renameSync(f.path, path.join(FILES, id));
  db.prepare('INSERT INTO files VALUES(?,?,?,?,?,?,?)').run(id, String(f.originalname || '').slice(0, 200), type, f.size, sha, now(), req.user.email);
  ledger.record('uploaded a file', { target: String(f.originalname || '').slice(0, 200), coll: 'files', rid: id, detail: { type, size: f.size, sha256: sha } });
  res.json({ id, url: '/_blob/' + id });
});
app.get('/api/files', need('viewer'), (req, res) => res.json(db.prepare('SELECT id,name,type,size,sha256,created_at FROM files ORDER BY created_at').all()));
app.delete('/api/files/:id', need('admin'), (req, res) => {
  const f = db.prepare('SELECT * FROM files WHERE id=?').get(req.params.id); if (!f) return res.json({ ok: false });
  db.prepare('DELETE FROM files WHERE id=?').run(f.id); try { fs.unlinkSync(path.join(FILES, f.id)); } catch (e) { }
  ledger.record('removed a file', { target: f.name, coll: 'files', rid: f.id, detail: { type: f.type, size: f.size, sha256: f.sha256 } });
  res.json({ ok: true });
});
app.get('/_blob/:id', need('viewer'), (req, res) => {
  const f = db.prepare('SELECT * FROM files WHERE id=?').get(req.params.id); if (!f) return res.sendStatus(404);
  res.sendFile(path.join(FILES, f.id), { headers: { 'Content-Type': f.type, 'Cache-Control': 'private, max-age=31536000, immutable' } });
});

// The page
app.get('/', need('viewer'), (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html'), { headers: { 'Cache-Control': 'no-cache' } }));
app.use('/static', need('viewer'), express.static(path.join(__dirname, 'public'), { index: false }));

app.use((err, req, res, next) => { console.error(err); res.status(err.status || 500).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'file too large' : 'server error' }); });

app.listen(PORT, () => console.log(`Family tree listening on ${PORT}`));
