'use strict';
// Blank family tree: self-hosted server.
// Stores people and documents in SQLite, files on disk, serves the tree page,
// and offers a token-protected API that the research process posts findings into.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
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
CREATE TABLE IF NOT EXISTS users(
  email TEXT PRIMARY KEY, name TEXT, hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','editor','viewer')), created_at TEXT);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, email TEXT NOT NULL, expires INTEGER NOT NULL);
`);

const now = () => new Date().toISOString();

// First run: create the admin from env (the owner chooses the password; it is only stored hashed).
{
  const n = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  const e = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const p = process.env.ADMIN_PASSWORD || '';
  if (!n && e && p) {
    db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run(e, process.env.ADMIN_NAME || 'Admin', bcrypt.hashSync(p, 12), 'admin', now());
    console.log('Created admin user', e);
  }
}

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
  return qGet.get(coll, id);
});
const deleteRecord = db.transaction((coll, id, by) => {
  const cur = qGet.get(coll, id); if (!cur) return false;
  qDel.run(coll, id); qHist.run(coll, id, 'delete', cur.data, now(), by); return true;
});
const out = r => ({ id: r.id, data: JSON.parse(r.data), version: r.version, updatedAt: r.updated_at });

// ---------- auth ----------
function parseCookies(h) { const o = {}; (h || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }); return o; }
function sign(v) { return v + '.' + crypto.createHmac('sha256', SECRET).update(v).digest('base64url'); }
function unsign(s) { if (!s) return null; const i = s.lastIndexOf('.'); if (i < 0) return null; const v = s.slice(0, i); const a = Buffer.from(sign(v)), b = Buffer.from(s); return a.length === b.length && crypto.timingSafeEqual(a, b) ? v : null; }
function tokenOk(h) {
  const m = /^Bearer (.+)$/.exec(h || ''); if (!m) return false;
  const a = Buffer.from(m[1]), b = Buffer.from(API_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());

function who(req) {
  if (tokenOk(req.headers.authorization)) return { email: 'research-api', role: 'editor', api: true };
  const t = unsign(parseCookies(req.headers.cookie).sid);
  if (!t) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token=? AND expires>?').get(t, Date.now());
  if (!s) return null;
  const u = db.prepare('SELECT email,name,role FROM users WHERE email=?').get(s.email);
  return u || null;
}
const need = role => (req, res, next) => {
  const u = who(req);
  if (!u) return req.accepts('html') && req.method === 'GET' && !req.path.startsWith('/api') ? res.redirect('/login') : res.status(401).json({ error: 'sign in required' });
  const rank = { viewer: 1, editor: 2, admin: 3 };
  if (rank[u.role] < rank[role]) return res.status(403).json({ error: 'not allowed' });
  req.user = u; next();
};

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback, linklocal, uniquelocal');
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN' });
  next();
});
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: false, limit: '20kb' }));

app.get('/healthz', (req, res) => res.json({ ok: true, version: process.env.APP_VERSION || 'dev' }));

// Login (simple throttle per IP)
const tries = new Map();
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.post('/login', (req, res) => {
  const ip = req.ip; const t = tries.get(ip) || { n: 0, at: Date.now() };
  if (Date.now() - t.at > 15 * 60e3) { t.n = 0; t.at = Date.now(); }
  if (t.n >= 10) return res.status(429).send('Too many attempts. Try again in 15 minutes.');
  const e = String(req.body.email || '').trim().toLowerCase();
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(e);
  if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.hash)) { t.n++; tries.set(ip, t); return res.redirect('/login?bad=1'); }
  tries.delete(ip);
  const tok = crypto.randomBytes(32).toString('base64url');
  const days = 30;
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(tok, u.email, Date.now() + days * 864e5);
  const secure = req.secure ? '; Secure' : '';
  res.set('Set-Cookie', `sid=${encodeURIComponent(sign(tok))}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${days * 86400}${secure}`);
  res.redirect('/');
});
app.post('/logout', (req, res) => {
  const t = unsign(parseCookies(req.headers.cookie).sid); if (t) db.prepare('DELETE FROM sessions WHERE token=?').run(t);
  res.set('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'); res.redirect('/login');
});
app.get('/api/me', need('viewer'), (req, res) => res.json({ email: req.user.email, name: req.user.name, role: req.user.role }));

// Users (admin)
app.get('/api/users', need('admin'), (req, res) => res.json(db.prepare('SELECT email,name,role,created_at FROM users ORDER BY email').all()));
app.post('/api/users', need('admin'), (req, res) => {
  const { email, name, password, role } = req.body || {};
  if (!email || !password || String(password).length < 10 || !['admin', 'editor', 'viewer'].includes(role)) return res.status(400).json({ error: 'email, role and a password of 10+ characters are required' });
  db.prepare('INSERT INTO users VALUES(?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET name=excluded.name, hash=excluded.hash, role=excluded.role')
    .run(String(email).trim().toLowerCase(), name || '', bcrypt.hashSync(String(password), 12), role, now());
  res.json({ ok: true });
});
app.delete('/api/users/:email', need('admin'), (req, res) => {
  if (req.params.email === req.user.email) return res.status(400).json({ error: 'cannot remove yourself' });
  db.prepare('DELETE FROM users WHERE email=?').run(req.params.email); db.prepare('DELETE FROM sessions WHERE email=?').run(req.params.email); res.json({ ok: true });
});

// Records
function coll(req, res) { const c = req.params.coll; if (!COLLECTIONS.has(c)) { res.status(404).json({ error: 'unknown collection' }); return null; } return c; }
app.get('/api/:coll', (req, res, next) => COLLECTIONS.has(req.params.coll) ? next() : next('route'), need('viewer'), (req, res) => { const c = req.params.coll; res.json({ seq: changeSeq, docs: qList.all(c).map(r => ({ id: r.id, data: JSON.parse(r.data), version: r.version, updatedAt: r.updated_at })) }); });
app.get('/api/:coll/:id', (req, res, next) => COLLECTIONS.has(req.params.coll) ? next() : next('route'), need('viewer'), (req, res) => { const c = req.params.coll; const r = qGet.get(c, req.params.id); r ? res.json(out(r)) : res.status(404).json({ error: 'not found' }); });
function write(mode) {
  return (req, res) => {
    const c = coll(req, res); if (!c) return;
    if (!validId(req.params.id)) return res.status(400).json({ error: 'bad id' });
    try {
      const r = writeRecord(c, req.params.id, cleanData(req.body), req.user.email, mode, req.query.ifVersion ?? req.get('If-Match') ?? null);
      announce(c); res.json(out(r));
    } catch (e) { res.status(e.status || 400).json({ error: e.message, current: e.current }); }
  };
}
app.put('/api/:coll/:id', need('editor'), write('set'));
app.patch('/api/:coll/:id', need('editor'), write('merge'));
app.delete('/api/:coll/:id', (req, res, next) => COLLECTIONS.has(req.params.coll) ? next() : next('route'), need('editor'), (req, res) => { const c = coll(req, res); if (!c) return; const ok = deleteRecord(c, req.params.id, req.user.email); if (ok) announce(c); res.json({ ok }); });

// Bulk write for the research API: [{coll,id,op:'set'|'merge'|'delete',data,ifVersion}]
app.post('/api/batch', need('editor'), (req, res) => {
  const ops = req.body && req.body.ops; if (!Array.isArray(ops) || ops.length > 500) return res.status(400).json({ error: 'ops must be an array of up to 500' });
  const touched = new Set();
  try {
    const results = db.transaction(() => ops.map(o => {
      if (!COLLECTIONS.has(o.coll) || !validId(o.id)) throw Object.assign(new Error('bad coll/id ' + o.coll + '/' + o.id), { status: 400 });
      touched.add(o.coll);
      if (o.op === 'delete') return { id: o.id, deleted: deleteRecord(o.coll, o.id, req.user.email) };
      const r = writeRecord(o.coll, o.id, cleanData(o.data), req.user.email, o.op === 'merge' ? 'merge' : 'set', o.ifVersion ?? null);
      return { id: o.id, version: r.version };
    }))();
    touched.forEach(announce); res.json({ results });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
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
app.post('/api/files', need('editor'), upload.single('file'), (req, res) => {
  const f = req.file; if (!f) return res.status(400).json({ error: 'file field required' });
  const type = f.mimetype || 'application/octet-stream';
  if (!OKTYPE.test(type)) { fs.unlinkSync(f.path); return res.status(415).json({ error: 'type not allowed: ' + type }); }
  const h = crypto.createHash('sha256'); h.update(fs.readFileSync(f.path)); const sha = h.digest('hex');
  const dup = db.prepare('SELECT * FROM files WHERE sha256=?').get(sha);
  if (dup) { fs.unlinkSync(f.path); return res.json({ id: dup.id, url: '/_blob/' + dup.id, duplicate: true }); }
  const id = (req.body && /^[a-f0-9]{32}$/.test(req.body.id || '')) ? req.body.id : crypto.randomBytes(16).toString('hex');
  if (db.prepare('SELECT 1 FROM files WHERE id=?').get(id)) { fs.unlinkSync(f.path); return res.status(409).json({ error: 'id exists' }); }
  fs.renameSync(f.path, path.join(FILES, id));
  db.prepare('INSERT INTO files VALUES(?,?,?,?,?,?,?)').run(id, String(f.originalname || '').slice(0, 200), type, f.size, sha, now(), req.user.email);
  res.json({ id, url: '/_blob/' + id });
});
app.get('/api/files', need('viewer'), (req, res) => res.json(db.prepare('SELECT id,name,type,size,sha256,created_at FROM files ORDER BY created_at').all()));
app.delete('/api/files/:id', need('admin'), (req, res) => {
  const f = db.prepare('SELECT * FROM files WHERE id=?').get(req.params.id); if (!f) return res.json({ ok: false });
  db.prepare('DELETE FROM files WHERE id=?').run(f.id); try { fs.unlinkSync(path.join(FILES, f.id)); } catch (e) { }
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
