'use strict';
// Accounts, sign-in and permissions.
//
// Sign-in methods: passkeys (WebAuthn, phishing resistant, the recommended way), or a password plus an
// authenticator app code (TOTP). Every account must have strong sign-in: a passkey, or password + app.
// One-time recovery codes cover a lost device. New people join through a single-use setup link from an admin.
// Roles: viewer (look), contributor (suggest changes, reviewed before they go live),
// editor (change the tree directly, review suggestions), admin (everything, including people and access).

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const QR = require('qrcode');
const swa = require('@simplewebauthn/server');
const totp = require('./totp');

const ROLES = ['viewer', 'contributor', 'editor', 'admin'];
// 'researcher' is never a person's role: it is the research assistant's key (lib/research.js). It ranks with
// contributors for route access, and its writes go through research.vet() instead of the suggestion queue.
const RANK = { viewer: 1, contributor: 2, researcher: 2, editor: 3, admin: 4 };
const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const IDLE = 14 * DAY, ABSOLUTE = 90 * DAY, PRE_AUTH = 20 * MIN, RECENT = 15 * MIN, LINK_LIFE = 7 * DAY;
const ISSUER = 'Blank Family Tree';

const AAGUID = {
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': 'iCloud Keychain', 'dd4ec289-e01d-41c9-bb89-70fa845d4bf2': 'iCloud Keychain',
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': 'Google Password Manager', 'adce0002-35bc-c60a-648b-0b25f1f05503': 'Chrome on Mac',
  '08987058-cadc-4b81-b6e1-30de50dcbe96': 'Windows Hello', '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': 'Windows Hello',
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2': 'Windows Hello', 'bada5566-a7aa-401f-bd96-45619a55120d': '1Password',
  'd548826e-79b4-db40-a3d8-11116f7e8349': 'Bitwarden', '53414d53-554e-4700-0000-000000000000': 'Samsung Pass',
  '531126d6-e717-415c-9320-3d9aa6981239': 'Dashlane', 'b84e4048-15dc-4dd0-8640-f4f60813c8af': 'NordPass',
  'cb69481e-8ff7-4039-93ec-0a2729a154a8': 'YubiKey', 'ee882879-721c-4913-9775-3dfcce97072a': 'YubiKey',
  'fa2b99dc-9e39-4257-8f92-4a30d23c4118': 'YubiKey', '2fc0579f-8113-47ea-b116-bb5a8db9202a': 'YubiKey',
};
function deviceName(aaguid, ua) {
  if (AAGUID[aaguid]) return AAGUID[aaguid];
  ua = ua || '';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? 'Passkey on ' + os : 'Passkey';
}

module.exports = function auth({ app, db, SECRET, API_TOKEN, now, mail, ledger }) {
  // ---------- settings ----------
  const SITE = (process.env.SITE_DOMAIN || '').trim().toLowerCase();
  const RP_ID = process.env.RP_ID || SITE || 'localhost';
  const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!ORIGINS.length) {
    if (SITE) ORIGINS.push('https://' + SITE, 'https://www.' + SITE);
    else ORIGINS.push('http://localhost:' + (process.env.PORT || 8080), 'http://127.0.0.1:' + (process.env.PORT || 8080));
  }
  const PUBLIC_URL = process.env.PUBLIC_URL || ORIGINS[0];

  // ---------- storage ----------
  db.exec(`
  CREATE TABLE IF NOT EXISTS accounts(
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL CHECK(role IN ('admin','editor','contributor','viewer')),
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('invited','active','disabled')),
    pw_hash TEXT, totp_enc TEXT, totp_step INTEGER NOT NULL DEFAULT -1, webauthn_uid TEXT NOT NULL,
    created_at TEXT, created_by TEXT, last_login_at TEXT, last_seen_at TEXT);
  CREATE TABLE IF NOT EXISTS passkeys(
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, public_key BLOB NOT NULL, counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT, name TEXT, backed_up INTEGER, created_at TEXT, last_used_at TEXT);
  CREATE INDEX IF NOT EXISTS passkeys_acct ON passkeys(account_id);
  CREATE TABLE IF NOT EXISTS recovery_codes(account_id TEXT NOT NULL, hash TEXT NOT NULL, used_at TEXT, PRIMARY KEY(account_id, hash));
  CREATE TABLE IF NOT EXISTS setup_links(
    hash TEXT PRIMARY KEY, kind TEXT NOT NULL, account_id TEXT NOT NULL, created_by TEXT, created_at TEXT,
    expires INTEGER NOT NULL, used_at TEXT);
  CREATE TABLE IF NOT EXISTS auth_sessions(
    hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, stage TEXT NOT NULL, created INTEGER NOT NULL,
    last_seen INTEGER NOT NULL, expires INTEGER NOT NULL, verified_at INTEGER, ip TEXT, ua TEXT, link_hash TEXT);
  CREATE INDEX IF NOT EXISTS auth_sessions_acct ON auth_sessions(account_id);
  CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, actor TEXT, action TEXT, target TEXT, ip TEXT, detail TEXT);
  `);
  if (!db.prepare('PRAGMA table_info(accounts)').all().some(c => c.name === 'email_prefs')) db.exec("ALTER TABLE accounts ADD COLUMN email_prefs TEXT NOT NULL DEFAULT '{}'");
  {
    const have = new Set(db.prepare('PRAGMA table_info(accounts)').all().map(c => c.name));
    // Who this account is in the tree (person_id), how we know (admin | self | auto), whether they confirmed it,
    // whether they said they are not in the tree, and an optional "see the family from this person's side" choice.
    for (const [c, t] of [['person_id', 'TEXT'], ['person_src', 'TEXT'], ['person_ok', 'INTEGER NOT NULL DEFAULT 0'], ['person_no', 'INTEGER NOT NULL DEFAULT 0'], ['home_id', 'TEXT']])
      if (!have.has(c)) db.exec(`ALTER TABLE accounts ADD COLUMN ${c} ${t}`);
  }
  const prefs = a => { try { return { suggestions: true, reviews: true, ...JSON.parse(a.email_prefs || '{}') }; } catch (e) { return { suggestions: true, reviews: true }; } };

  // A short notice to the account holder whenever their sign-in changes (standard practice: spot an intruder early).
  function notice(a, what) {
    if (!mail) return;
    const first = (a.name || '').split(' ')[0] || 'there';
    mail.later(a.email, 'Your Blank family tree sign-in changed', mail.render({
      title: 'Your sign-in changed', paras: [`Hi ${first}, ${what} on your Blank family tree account.`, 'If this was you, there’s nothing to do.'],
      after: ['If it wasn’t you, tell the family admin right away so they can lock the account and send you a new setup link.'],
      button: { text: 'Review your account', url: mail.PUBLIC_URL + '/account' } }));
  }

  const newId = () => crypto.randomBytes(9).toString('base64url');
  const sha = s => crypto.createHash('sha256').update(String(s)).digest('base64url');

  // TOTP secrets are encrypted at rest with a key derived from SESSION_SECRET.
  const { seal, unseal } = require('./box')(SECRET, 'totp-secret-v1');

  // Carry over accounts from the first version (email/password users table).
  {
    const old = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").get();
    if (old) {
      const ins = db.prepare(`INSERT OR IGNORE INTO accounts(id,email,name,role,status,pw_hash,webauthn_uid,created_at,created_by) VALUES(?,?,?,?, 'active', ?,?,?, 'migration')`);
      for (const u of db.prepare('SELECT * FROM users').all()) ins.run(newId(), u.email, u.name || '', ROLES.includes(u.role) ? u.role : 'viewer', u.hash, crypto.randomBytes(32).toString('base64url'), u.created_at || now());
    }
  }
  // First run with an empty database: the owner's account from env.
  {
    const n = db.prepare('SELECT COUNT(*) c FROM accounts').get().c;
    const e = (process.env.ADMIN_EMAIL || '').trim().toLowerCase(), p = process.env.ADMIN_PASSWORD || '';
    if (!n && e && p) {
      db.prepare(`INSERT INTO accounts(id,email,name,role,status,pw_hash,webauthn_uid,created_at,created_by) VALUES(?,?,?,'admin','active',?,?,?,'env')`)
        .run(newId(), e, process.env.ADMIN_NAME || 'Admin', bcrypt.hashSync(p, 12), crypto.randomBytes(32).toString('base64url'), now());
      console.log('Created admin account', e);
    }
  }
  db.prepare('DELETE FROM auth_sessions WHERE expires < ?').run(Date.now());

  const q = {
    acct: db.prepare('SELECT * FROM accounts WHERE id=?'),
    acctByEmail: db.prepare('SELECT * FROM accounts WHERE email=?'),
    keys: db.prepare('SELECT id,name,transports,backed_up,created_at,last_used_at FROM passkeys WHERE account_id=? ORDER BY created_at'),
    key: db.prepare('SELECT * FROM passkeys WHERE id=?'),
    nKeys: db.prepare('SELECT COUNT(*) c FROM passkeys WHERE account_id=?'),
    nCodes: db.prepare('SELECT COUNT(*) c FROM recovery_codes WHERE account_id=? AND used_at IS NULL'),
    sess: db.prepare('SELECT * FROM auth_sessions WHERE hash=?'),
    admins: db.prepare("SELECT COUNT(*) c FROM accounts WHERE role='admin' AND status='active'"),
  };

  // Everything goes in the hash-chained audit log (lib/ledger.js).
  const audit = ledger.audit;

  // ---------- strength of an account's sign-in ----------
  function factors(a) {
    const keys = q.nKeys.get(a.id).c;
    return { passkeys: keys, totp: !!a.totp_enc, password: !!a.pw_hash, recoveryLeft: q.nCodes.get(a.id).c };
  }
  const strong = f => f.passkeys > 0 || (f.password && f.totp);

  // ---------- sessions ----------
  const cookieName = req => req.secure ? '__Host-bft' : 'bft';
  function readCookie(req) {
    const o = {}; (req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
    return o['__Host-bft'] || o.bft || null;
  }
  function setCookie(res, req, tok, maxAgeMs) {
    const sec = req.secure ? '; Secure' : '';
    res.append('Set-Cookie', `${cookieName(req)}=${tok}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(maxAgeMs / 1000)}${sec}`);
    res.append('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'); // first version's cookie
  }
  function startSession(req, res, acct, stage, extra = {}) {
    // A new sign-in always gets a fresh token (no session fixation); any earlier one on this browser ends.
    const old = readCookie(req); if (old) db.prepare('DELETE FROM auth_sessions WHERE hash=?').run(sha(old));
    const tok = crypto.randomBytes(32).toString('base64url'), t = Date.now();
    const life = stage === 'full' ? ABSOLUTE : PRE_AUTH;
    db.prepare('INSERT INTO auth_sessions(hash,account_id,stage,created,last_seen,expires,verified_at,ip,ua,link_hash) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(sha(tok), acct.id, stage, t, t, t + life, stage === 'full' ? t : null, req.ip, String(req.get('user-agent') || '').slice(0, 300), extra.link || null);
    setCookie(res, req, tok, stage === 'full' ? IDLE : PRE_AUTH);
    if (stage === 'full') db.prepare('UPDATE accounts SET last_login_at=?, last_seen_at=? WHERE id=?').run(now(), now(), acct.id);
    req.sess = q.sess.get(sha(tok)); req.sessTok = tok;
  }
  function promote(req, res) {
    // setup or mfa stage -> fully signed in, with a fresh token
    const a = q.acct.get(req.sess.account_id), link = req.sess.link_hash;
    db.prepare('DELETE FROM auth_sessions WHERE hash=?').run(req.sess.hash);
    if (link) db.prepare('UPDATE setup_links SET used_at=? WHERE hash=?').run(now(), link);
    if (a.status === 'invited') db.prepare("UPDATE accounts SET status='active' WHERE id=?").run(a.id);
    startSession(req, res, a, 'full');
  }
  function current(req) {
    if (req._cur !== undefined) return req._cur;
    req._cur = null;
    const tok = readCookie(req); if (!tok) return null;
    const s = q.sess.get(sha(tok)); const t = Date.now();
    if (!s || s.expires < t || (s.stage === 'full' && t - s.last_seen > IDLE)) {
      if (s) {
        db.prepare('DELETE FROM auth_sessions WHERE hash=?').run(s.hash);
        const a = q.acct.get(s.account_id);
        if (s.stage === 'full' && a) ledger.record('session expired', { req: Object.assign(Object.create(req), { user: null, _actor: a.email, sess: s }), target: a.email, detail: t - s.last_seen > IDLE ? 'not used for 14 days' : 'reached the 90-day limit' });
      }
      return null;
    }
    const a = q.acct.get(s.account_id);
    if (!a || a.status === 'disabled') return null;
    if (s.stage === 'full' && t - s.last_seen > 5 * MIN) {
      db.prepare('UPDATE auth_sessions SET last_seen=?, ip=? WHERE hash=?').run(t, req.ip, s.hash);
      db.prepare('UPDATE accounts SET last_seen_at=? WHERE id=?').run(now(), a.id);
      // Most visits need no sign-in (a sign-in lasts 14 days on a device), so a return after 30 minutes away
      // is logged as its own visit: otherwise someone could use the tree for weeks with no sign-in entry.
      if (t - s.last_seen > 30 * MIN) {
        const away = Math.round((t - s.last_seen) / MIN);
        ledger.record('came back', { req: Object.assign(Object.create(req), { user: { id: a.id, email: a.email, role: a.role }, sess: s }), target: a.email,
          detail: { away, signedInSince: new Date(s.created).toISOString(), ...(s.ip && s.ip !== req.ip ? { previousIp: s.ip } : {}) } });
      }
    }
    req.sess = s; req.sessTok = tok;
    return (req._cur = { id: a.id, email: a.email, name: a.name, role: a.role, stage: s.stage, acct: a });
  }

  function tokenOk(h) {
    const m = /^Bearer (.+)$/.exec(h || ''); if (!m) return false;
    const a = Buffer.from(sha(m[1])), b = Buffer.from(sha(API_TOKEN));
    return crypto.timingSafeEqual(a, b);
  }
  // Other machine credentials (research keys) register here.
  const bearers = [];
  const addBearer = fn => bearers.push(fn);
  function machine(req) {
    if (req._machine !== undefined) return req._machine;
    let u = null;
    for (const fn of bearers) { u = fn(req); if (u) break; }
    return (req._machine = u);
  }
  function who(req) {
    if (tokenOk(req.headers.authorization)) return { id: 'research-api', email: 'research-api', name: 'Research', role: 'editor', api: true };
    const m = machine(req); if (m) return m;
    const c = current(req);
    return c && c.stage === 'full' ? c : null;
  }
  const need = role => (req, res, next) => {
    const u = who(req);
    if (!u) {
      const c = current(req);
      const page = req.method === 'GET' && !req.path.startsWith('/api') && !req.path.startsWith('/_blob') && req.accepts('html');
      if (page) return res.redirect(c && c.stage === 'setup' ? '/setup' : '/login');
      return res.status(401).json({ error: 'sign in required' });
    }
    if (RANK[u.role] < RANK[role]) return req.method === 'GET' && req.path !== '/' && !req.path.startsWith('/api') && req.accepts('html') ? res.redirect('/') : res.status(403).json({ error: 'not allowed' });
    req.user = u; next();
  };
  const recent = req => req.sess && req.sess.verified_at && Date.now() - req.sess.verified_at < RECENT;
  const needRecent = (req, res, next) => recent(req) || (req.sess && req.sess.stage === 'setup') ? next() : res.status(403).json({ error: 'Please confirm it’s you first.', reauth: true });

  // ---------- cross-site request protection ----------
  // Browsers send Origin on every POST/PUT/PATCH/DELETE; cookie-authenticated writes must come from this site.
  app.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.headers.authorization && tokenOk(req.headers.authorization)) return next();
    if (machine(req)) return next();
    const o = req.get('origin');
    if (o ? ORIGINS.includes(o) : req.get('sec-fetch-site') === 'same-origin') return next();
    res.status(403).json({ error: 'cross-site request refused' });
  });

  // ---------- throttling ----------
  const hits = new Map();
  function limited(key, max, windowMs) {
    const t = Date.now(); const h = (hits.get(key) || []).filter(x => t - x < windowMs);
    hits.set(key, h); return h.length >= max;
  }
  function hit(key) { const h = hits.get(key) || []; h.push(Date.now()); hits.set(key, h); }
  setInterval(() => { const t = Date.now(); for (const [k, h] of hits) if (!h.some(x => t - x < HOUR)) hits.delete(k); }, 10 * MIN).unref();
  const slow = (req, res, keys) => {
    if (keys.some(([k, max]) => limited(k, max, 15 * MIN))) { res.status(429).json({ error: 'Too many tries. Wait 15 minutes and try again.' }); return true; }
    return false;
  };

  // ---------- WebAuthn challenges (short-lived, kept in memory, tied to a cookie) ----------
  const challenges = new Map();
  function putChallenge(req, res, data) {
    const id = crypto.randomBytes(16).toString('base64url');
    challenges.set(id, { ...data, at: Date.now() });
    res.append('Set-Cookie', `bft_ch=${id}; HttpOnly; SameSite=Strict; Path=/auth; Max-Age=300${req.secure ? '; Secure' : ''}`);
  }
  function takeChallenge(req, purpose) {
    const m = /(?:^|;\s*)bft_ch=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || ''); if (!m) return null;
    const c = challenges.get(m[1]); challenges.delete(m[1]);
    return c && c.purpose === purpose && Date.now() - c.at < 5 * MIN ? c : null;
  }
  setInterval(() => { const t = Date.now(); for (const [k, c] of challenges) if (t - c.at > 5 * MIN) challenges.delete(k); }, MIN).unref();

  // ---------- recovery codes ----------
  function newRecoveryCodes(acctId) {
    const codes = Array.from({ length: 10 }, () => { const s = crypto.randomBytes(7).toString('hex').slice(0, 10); return s.slice(0, 5) + '-' + s.slice(5); });
    db.transaction(() => {
      db.prepare('DELETE FROM recovery_codes WHERE account_id=?').run(acctId);
      const ins = db.prepare('INSERT INTO recovery_codes(account_id,hash) VALUES(?,?)');
      codes.forEach(c => ins.run(acctId, sha(c)));
    })();
    return codes;
  }
  function useRecoveryCode(acctId, code) {
    const c = String(code || '').toLowerCase().replace(/[^0-9a-f]/g, ''); if (c.length !== 10) return false;
    const r = db.prepare('UPDATE recovery_codes SET used_at=? WHERE account_id=? AND hash=? AND used_at IS NULL').run(now(), acctId, sha(c.slice(0, 5) + '-' + c.slice(5)));
    return r.changes === 1;
  }
  function checkCode(a, code) {
    // authenticator app code, or a recovery code
    const c = String(code || '').trim();
    if (/^\d[\d\s]{5,7}$/.test(c)) {
      if (!a.totp_enc) return false;
      const s = totp.verify(unseal(a.totp_enc), c, a.totp_step);
      if (s < 0) return false;
      db.prepare('UPDATE accounts SET totp_step=? WHERE id=?').run(s, a.id);
      return 'totp';
    }
    return useRecoveryCode(a.id, c) ? 'recovery' : false;
  }

  // ---------- account summary ----------
  function me(req) {
    const c = current(req); if (!c) return null;
    const a = q.acct.get(c.id), f = factors(a);
    const sessions = db.prepare("SELECT hash,created,last_seen,ip,ua FROM auth_sessions WHERE account_id=? AND stage='full' AND expires>? ORDER BY last_seen DESC").all(a.id, Date.now())
      .map(s => ({ id: s.hash.slice(0, 16), created: s.created, lastSeen: s.last_seen, ip: s.ip, ua: s.ua, current: s.hash === req.sess.hash }));
    return {
      id: a.id, email: a.email, name: a.name, role: a.role, status: a.status, stage: c.stage,
      recent: !!recent(req), factors: f, strong: strong(f),
      passkeys: q.keys.all(a.id).map(k => ({ id: k.id, name: k.name, synced: !!k.backed_up, created: k.created_at, lastUsed: k.last_used_at })),
      sessions, rpId: RP_ID, emailPrefs: prefs(a), mailReady: !!(mail && mail.ready()),
    };
  }

  // ---------- routes: sign in ----------
  const J = (res, code, msg) => res.status(code).json({ error: msg });
  const DUMMY = bcrypt.hashSync('not-a-real-password-' + crypto.randomBytes(8).toString('hex'), 12);

  app.get('/auth/me', (req, res) => { const m = me(req); m ? res.json(m) : J(res, 401, 'not signed in'); });

  app.post('/auth/password', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase(), pw = String(req.body?.password || '');
    if (slow(req, res, [['ip:' + req.ip, 20], ['acct:' + email, 8]])) return;
    const a = q.acctByEmail.get(email);
    const ok = await bcrypt.compare(pw, a && a.pw_hash ? a.pw_hash : DUMMY);
    if (!a || !a.pw_hash || !ok || a.status === 'disabled') {
      hit('ip:' + req.ip); hit('acct:' + email); req._actor = 'someone not signed in'; audit(req, 'sign-in failed', email, !a ? 'no account with that email' : !a.pw_hash ? 'password sign-in not set up' : a.status === 'disabled' && ok ? 'account is turned off' : 'wrong password');
      return J(res, 401, 'That email and password don’t match.');
    }
    const f = factors(a);
    if (f.totp || f.passkeys) { startSession(req, res, a, 'mfa'); return res.json({ next: 'mfa', totp: f.totp, passkey: f.passkeys > 0, recovery: f.recoveryLeft > 0 }); }
    // An older password-only account: signed in just far enough to add a passkey or an app.
    startSession(req, res, a, 'setup'); req._actor = a.email; audit(req, 'signed in to finish setup', a.email);
    res.json({ next: 'setup' });
  });

  app.post('/auth/mfa', (req, res) => {
    const c = current(req); if (!c || c.stage !== 'mfa') return J(res, 401, 'Start again from the sign-in page.');
    if (slow(req, res, [['ip:' + req.ip, 20], ['mfa:' + c.id, 8]])) return;
    const how = checkCode(c.acct, req.body?.code);
    req._actor = c.email;
    if (!how) { hit('ip:' + req.ip); hit('mfa:' + c.id); audit(req, 'sign-in failed', c.email, 'code'); return J(res, 401, 'That code didn’t work. Codes change every 30 seconds.'); }
    promote(req, res); req.user = c; audit(req, 'signed in', c.email, how === 'recovery' ? 'password + recovery code' : 'password + app code');
    res.json({ ok: true, recoveryLeft: q.nCodes.get(c.id).c, usedRecovery: how === 'recovery' });
  });

  app.post('/auth/passkey/options', async (req, res) => {
    const opts = await swa.generateAuthenticationOptions({ rpID: RP_ID, userVerification: 'required', allowCredentials: [] });
    putChallenge(req, res, { purpose: 'auth', challenge: opts.challenge });
    res.json(opts);
  });
  app.post('/auth/passkey/verify', async (req, res) => {
    if (slow(req, res, [['ip:' + req.ip, 30]])) return;
    const ch = takeChallenge(req, 'auth'); const r = req.body?.response;
    if (!ch || !r || typeof r.id !== 'string') return J(res, 400, 'That took too long. Try again.');
    const k = q.key.get(r.id);
    const fail = msg => { hit('ip:' + req.ip); req._actor = ''; audit(req, 'sign-in failed', k ? ((q.acct.get(k.account_id) || {}).email || k.account_id) : '', k ? 'passkey' : 'passkey not registered here'); J(res, 401, msg); };
    if (!k) return fail('This passkey isn’t registered here. It may have been removed. Sign in another way, or ask for a new setup link.');
    let v;
    try {
      v = await swa.verifyAuthenticationResponse({ response: r, expectedChallenge: ch.challenge, expectedOrigin: ORIGINS, expectedRPID: RP_ID, requireUserVerification: true,
        credential: { id: k.id, publicKey: new Uint8Array(k.public_key), counter: k.counter, transports: k.transports ? JSON.parse(k.transports) : undefined } });
    } catch (e) { return fail('That passkey couldn’t be checked. Try again.'); }
    if (!v.verified) return fail('That passkey couldn’t be checked. Try again.');
    const a = q.acct.get(k.account_id);
    if (!a || a.status === 'disabled') return fail('This account is turned off. Ask the family admin.');
    db.prepare('UPDATE passkeys SET counter=?, last_used_at=? WHERE id=?').run(v.authenticationInfo.newCounter, now(), k.id);
    const c = current(req);
    if (req.body?.reauth && c && c.stage === 'full') {
      req.user = c;
      if (c.id !== a.id) { audit(req, 'failed to confirm their identity', c.email, 'someone else’s passkey: ' + a.email); return J(res, 403, 'That passkey belongs to someone else.'); }
      db.prepare('UPDATE auth_sessions SET verified_at=? WHERE hash=?').run(Date.now(), req.sess.hash);
      audit(req, 'confirmed their identity', c.email, 'passkey: ' + (k.name || ''));
      return res.json({ ok: true });
    }
    if (c && c.stage === 'mfa' && c.id === a.id) promote(req, res); else startSession(req, res, a, 'full');
    req.user = a; audit(req, 'signed in', a.email, 'passkey: ' + (k.name || ''));
    res.json({ ok: true });
  });

  app.post('/auth/reauth', (req, res) => {
    const c = current(req); if (!c || c.stage !== 'full') return J(res, 401, 'sign in required');
    if (slow(req, res, [['mfa:' + c.id, 8]])) return;
    const how = checkCode(c.acct, req.body?.code);
    req.user = c;
    if (!how) { hit('mfa:' + c.id); audit(req, 'failed to confirm their identity', c.email, 'code'); return J(res, 401, 'That code didn’t work.'); }
    db.prepare('UPDATE auth_sessions SET verified_at=? WHERE hash=?').run(Date.now(), req.sess.hash);
    audit(req, 'confirmed their identity', c.email, how === 'recovery' ? 'recovery code' : 'app code');
    res.json({ ok: true });
  });

  function signOut(req, res) {
    const tok = readCookie(req);
    if (tok) {
      const s = q.sess.get(sha(tok)), a = s && q.acct.get(s.account_id);
      if (a) { req.sess = s; req._actor = a.email; req.user = { id: a.id, email: a.email, role: a.role }; audit(req, 'signed out', a.email, s.stage === 'full' ? '' : 'before finishing sign-in'); req.user = null; }
      db.prepare('DELETE FROM auth_sessions WHERE hash=?').run(sha(tok));
    }
    res.append('Set-Cookie', `${cookieName(req)}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${req.secure ? '; Secure' : ''}`);
  }
  app.post('/auth/logout', (req, res) => { signOut(req, res); res.json({ ok: true }); });
  app.post('/logout', (req, res) => { signOut(req, res); res.redirect('/login'); });

  // ---------- routes: setup links (invites and resets) ----------
  app.post('/auth/link', (req, res) => {
    if (slow(req, res, [['link:' + req.ip, 20]])) return;
    const tok = String(req.body?.token || '');
    const l = tok && db.prepare('SELECT * FROM setup_links WHERE hash=?').get(sha(tok));
    if (!l || l.used_at || l.expires < Date.now()) { hit('link:' + req.ip); return J(res, 410, 'This link has expired or was already used. Ask the family admin for a new one.'); }
    const a = q.acct.get(l.account_id);
    if (!a || a.status === 'disabled') return J(res, 410, 'This account is turned off. Ask the family admin.');
    startSession(req, res, a, 'setup', { link: l.hash });
    req._actor = a.email; audit(req, 'opened setup link', a.email, l.kind);
    res.json({ name: a.name, email: a.email, role: a.role, kind: l.kind });
  });

  // Signed in, either fully or in the setup stage
  const signedIn = (req, res, next) => {
    const c = current(req);
    if (!c || c.stage === 'mfa') return J(res, 401, 'sign in required');
    req.user = c; next();
  };
  function finish(req, res, extra) {
    // after adding a sign-in method: in setup, finish once the account is strong
    const a = q.acct.get(req.user.id), f = factors(a); const out = { ok: true, ...extra };
    if (req.sess.stage === 'setup' && strong(f)) {
      promote(req, res); audit(req, 'finished setup', a.email);
      if (!f.recoveryLeft) out.recoveryCodes = newRecoveryCodes(a.id);
      out.done = true;
    }
    res.json(out);
  }

  app.post('/auth/passkey/register/options', signedIn, needRecent, async (req, res) => {
    const a = q.acct.get(req.user.id);
    const opts = await swa.generateRegistrationOptions({
      rpName: ISSUER, rpID: RP_ID, userName: a.email, userDisplayName: a.name || a.email,
      userID: Buffer.from(a.webauthn_uid, 'base64url'), attestationType: 'none',
      excludeCredentials: db.prepare('SELECT id,transports FROM passkeys WHERE account_id=?').all(a.id).map(k => ({ id: k.id, transports: k.transports ? JSON.parse(k.transports) : undefined })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    putChallenge(req, res, { purpose: 'reg:' + a.id, challenge: opts.challenge });
    res.json(opts);
  });
  app.post('/auth/passkey/register/verify', signedIn, needRecent, async (req, res) => {
    const ch = takeChallenge(req, 'reg:' + req.user.id);
    if (!ch) return J(res, 400, 'That took too long. Try again.');
    let v;
    try { v = await swa.verifyRegistrationResponse({ response: req.body?.response, expectedChallenge: ch.challenge, expectedOrigin: ORIGINS, expectedRPID: RP_ID, requireUserVerification: true }); }
    catch (e) { return J(res, 400, 'That passkey couldn’t be saved: ' + e.message); }
    if (!v.verified) return J(res, 400, 'That passkey couldn’t be saved.');
    const i = v.registrationInfo, cr = i.credential;
    const name = String(req.body?.name || '').trim().slice(0, 60) || deviceName(i.aaguid, req.get('user-agent'));
    db.prepare('INSERT INTO passkeys(id,account_id,public_key,counter,transports,name,backed_up,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(cr.id, req.user.id, Buffer.from(cr.publicKey), cr.counter, JSON.stringify(cr.transports || req.body?.response?.response?.transports || []), name, i.credentialBackedUp ? 1 : 0, now());
    audit(req, 'added a passkey', req.user.email, name);
    if (req.sess.stage === 'full') notice(q.acct.get(req.user.id), `a passkey (“${name}”) was added`);
    finish(req, res, { name });
  });
  app.patch('/auth/passkey/:id', signedIn, (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 60); if (!name) return J(res, 400, 'Give it a name.');
    const old = q.key.get(req.params.id);
    const r = db.prepare('UPDATE passkeys SET name=? WHERE id=? AND account_id=?').run(name, req.params.id, req.user.id);
    if (r.changes) audit(req, 'renamed a passkey', req.user.email, (old && old.name || '') + ' → ' + name);
    res.json({ ok: r.changes === 1 });
  });
  function wouldStayStrong(a, change) { const f = { ...factors(a), ...change }; return strong(f); }
  app.delete('/auth/passkey/:id', signedIn, needRecent, (req, res) => {
    const a = q.acct.get(req.user.id), k = q.key.get(req.params.id);
    if (!k || k.account_id !== a.id) return J(res, 404, 'not found');
    if (!wouldStayStrong(a, { passkeys: q.nKeys.get(a.id).c - 1 })) return J(res, 400, 'This is your only way to sign in. Add another passkey (or a password and authenticator app) first.');
    db.prepare('DELETE FROM passkeys WHERE id=?').run(k.id); audit(req, 'removed a passkey', a.email, k.name); notice(a, `the passkey “${k.name}” was removed`);
    res.json({ ok: true });
  });

  const pendingTotp = new Map(); // session hash -> secret, until confirmed
  app.post('/auth/totp/start', signedIn, needRecent, async (req, res) => {
    const a = q.acct.get(req.user.id), secret = totp.newSecret();
    pendingTotp.set(req.sess.hash, { secret, at: Date.now() });
    const uri = totp.uri(secret, a.email, ISSUER);
    res.json({ secret: secret.replace(/(.{4})/g, '$1 ').trim(), uri, qr: await QR.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }) });
  });
  app.post('/auth/totp/confirm', signedIn, needRecent, (req, res) => {
    const p = pendingTotp.get(req.sess.hash);
    if (!p || Date.now() - p.at > 20 * MIN) return J(res, 400, 'Start again: that setup expired.');
    if (slow(req, res, [['mfa:' + req.user.id, 10]])) return;
    const s = totp.verify(p.secret, req.body?.code);
    if (s < 0) { hit('mfa:' + req.user.id); return J(res, 400, 'That code didn’t match. Check the time on your phone is set automatically, and try the newest code.'); }
    pendingTotp.delete(req.sess.hash);
    db.prepare('UPDATE accounts SET totp_enc=?, totp_step=? WHERE id=?').run(seal(p.secret), s, req.user.id);
    audit(req, 'set up an authenticator app', req.user.email);
    if (req.sess.stage === 'full') notice(q.acct.get(req.user.id), 'an authenticator app was connected');
    finish(req, res);
  });
  app.delete('/auth/totp', signedIn, needRecent, (req, res) => {
    const a = q.acct.get(req.user.id);
    if (!wouldStayStrong(a, { totp: false })) return J(res, 400, 'Add a passkey first: without the app, your password alone wouldn’t be strong enough.');
    db.prepare('UPDATE accounts SET totp_enc=NULL, totp_step=-1 WHERE id=?').run(a.id); audit(req, 'removed the authenticator app', a.email); notice(a, 'the authenticator app was turned off');
    res.json({ ok: true });
  });

  const COMMON = /^(password|passw0rd|letmein|welcome|qwerty|iloveyou|blank|family|123456|abc123|admin)/i;
  app.post('/auth/password/set', signedIn, needRecent, async (req, res) => {
    const pw = String(req.body?.password || ''), a = q.acct.get(req.user.id);
    if (pw.length < 12) return J(res, 400, 'Use at least 12 characters. A short sentence works well.');
    if (pw.length > 200) return J(res, 400, 'That’s too long.');
    if (COMMON.test(pw) || /^(.)\1+$/.test(pw) || pw.toLowerCase().includes(a.email.split('@')[0])) return J(res, 400, 'That one is too easy to guess. Try a short sentence only you would think of.');
    db.prepare('UPDATE accounts SET pw_hash=? WHERE id=?').run(await bcrypt.hash(pw, 12), a.id);
    // other signed-in browsers end when the password changes
    db.prepare('DELETE FROM auth_sessions WHERE account_id=? AND hash<>?').run(a.id, req.sess.hash);
    audit(req, a.pw_hash ? 'changed password' : 'set a password', a.email);
    if (req.sess.stage === 'full') notice(a, a.pw_hash ? 'your password was changed' : 'a password was added');
    finish(req, res);
  });
  app.delete('/auth/password', signedIn, needRecent, (req, res) => {
    const a = q.acct.get(req.user.id);
    if (!q.nKeys.get(a.id).c) return J(res, 400, 'Add a passkey first.');
    db.prepare('UPDATE accounts SET pw_hash=NULL WHERE id=?').run(a.id); audit(req, 'removed password', a.email); notice(a, 'your password was removed');
    res.json({ ok: true });
  });

  app.post('/auth/recovery', signedIn, needRecent, (req, res) => {
    if (req.sess.stage !== 'full') return J(res, 400, 'Finish setup first.');
    audit(req, 'made new recovery codes', req.user.email);
    notice(q.acct.get(req.user.id), 'new recovery codes were made (the old ones no longer work)');
    res.json({ codes: newRecoveryCodes(req.user.id) });
  });

  app.patch('/auth/profile', signedIn, (req, res) => {
    if (req.body?.name !== undefined) {
      const name = String(req.body.name || '').trim().slice(0, 80); if (!name) return J(res, 400, 'Add your name.');
      const was = q.acct.get(req.user.id).name;
      db.prepare('UPDATE accounts SET name=? WHERE id=?').run(name, req.user.id);
      if (was !== name) audit(req, 'changed their name', req.user.email, (was || '') + ' → ' + name);
    }
    if (req.body?.emailPrefs && typeof req.body.emailPrefs === 'object') {
      const p = prefs(q.acct.get(req.user.id));
      for (const k of ['suggestions', 'reviews']) if (typeof req.body.emailPrefs[k] === 'boolean') p[k] = req.body.emailPrefs[k];
      db.prepare('UPDATE accounts SET email_prefs=? WHERE id=?').run(JSON.stringify(p), req.user.id);
      audit(req, 'changed their email settings', req.user.email, p);
    }
    res.json({ ok: true });
  });

  app.post('/auth/sessions/revoke', signedIn, (req, res) => {
    const id = String(req.body?.id || '');
    const rows = db.prepare("SELECT hash FROM auth_sessions WHERE account_id=?").all(req.user.id).map(r => r.hash).filter(h => h !== req.sess.hash && (id === 'others' || h.startsWith(id) && id.length >= 16));
    const del = db.prepare('DELETE FROM auth_sessions WHERE hash=?'); rows.forEach(h => del.run(h));
    audit(req, 'signed out other browsers', req.user.email, String(rows.length));
    res.json({ ok: true, ended: rows.length });
  });


  // ---------- home base: which person in the tree an account is ----------
  // Matching uses names only. Living relatives are stored as names only, and nothing here returns a date or place:
  // a candidate is described by the names of their parents or spouse, which is what the tree already shows everyone.
  const validPid = id => typeof id === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(id);
  const qPerson = db.prepare("SELECT data FROM records WHERE coll='people' AND id=?");
  const qPeople = db.prepare("SELECT id, data FROM records WHERE coll='people'");
  const toks = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const pName = d => [d.given, d.surname].filter(Boolean).join(' ') || 'Unnamed';
  const yearOf = s => { const m = /\b(1[0-9]{3}|20[0-9]{2})\b/.exec(String(s || '')); return m ? +m[1] : null; };
  function person(id) { if (!validPid(id)) return null; const r = qPerson.get(id); if (!r) return null; try { return JSON.parse(r.data); } catch (e) { return null; } }
  function allPeople() { const m = new Map(); for (const r of qPeople.all()) { try { m.set(r.id, JSON.parse(r.data)); } catch (e) { } } return m; }
  function hint(d, all) {
    const par = [d.fatherId, d.motherId].map(i => all.get(i)).filter(Boolean).map(pName);
    if (par.length) return (d.sex === 'M' ? 'Son' : d.sex === 'F' ? 'Daughter' : 'Child') + ' of ' + par.join(' and ');
    const sp = [...(d.spouseIds || []), ...(d.partnerIds || [])].map(i => all.get(i)).filter(Boolean).map(pName);
    return sp.length ? 'Married to ' + sp[0] : '';
  }
  // People who could be the account holder: same first name and family name (married names count), and not someone who has died.
  function candidates(name, all = allPeople()) {
    const a = toks(name); if (a.length < 2) return [];
    const first = a[0], rest = new Set(a.slice(1)), thisYear = new Date().getFullYear(), out = [];
    for (const [id, d] of all) {
      if (d.dDate || d.dPlace) continue;
      const b = yearOf(d.bDate); if (b && b < thisYear - 105) continue;
      const g = toks(d.given), sn = toks(d.surname); if (!g.includes(first)) continue;
      let score = 0;
      if (sn.some(t => rest.has(t))) score = g[0] === first ? 3 : 2;
      else if ([...(d.spouseIds || []), ...(d.exSpouseIds || [])].some(i => toks((all.get(i) || {}).surname).some(t => rest.has(t)))) score = g[0] === first ? 1.5 : 1;
      if (!score) continue;
      if (a.every(t => g.includes(t) || sn.includes(t))) score += .5;
      out.push({ id, name: pName(d), hint: hint(d, all), score });
    }
    if (!out.length) return [];
    const top = Math.max(...out.map(o => o.score));
    return out.filter(o => o.score === top).sort((x, y) => x.name.localeCompare(y.name)).slice(0, 6).map(({ score, ...o }) => o);
  }
  function setPerson(acctId, personId, src, ok) {
    // A confirmed link wins over anyone else's unconfirmed name match to the same person.
    if (personId && ok) db.prepare('UPDATE accounts SET person_id=NULL, person_src=NULL WHERE person_id=? AND person_ok=0 AND id<>?').run(personId, acctId);
    db.prepare('UPDATE accounts SET person_id=?, person_src=?, person_ok=?, person_no=0, home_id=NULL WHERE id=?').run(personId, personId ? src : null, personId && ok ? 1 : 0, acctId);
  }
  // What the tree page needs to open on the right person. A single clear name match is linked straight away
  // (marked unconfirmed, so the page asks "is this you?"); several matches are offered as a choice.
  function homeInfo(acctId) {
    let a = q.acct.get(acctId); if (!a) return {};
    if (a.person_id && !person(a.person_id)) { setPerson(a.id, null); a = q.acct.get(a.id); }
    if (a.home_id && !person(a.home_id)) { db.prepare('UPDATE accounts SET home_id=NULL WHERE id=?').run(a.id); a = q.acct.get(a.id); }
    let cands = [];
    if (!a.person_id && !a.person_no) {
      const all = allPeople(); cands = candidates(a.name, all);
      const taken = new Set(db.prepare('SELECT person_id FROM accounts WHERE person_id IS NOT NULL AND person_ok=1 AND id<>?').all(a.id).map(r => r.person_id));
      cands = cands.filter(c => !taken.has(c.id));
      if (cands.length === 1) { setPerson(a.id, cands[0].id, 'auto', false); a = q.acct.get(a.id); }
    }
    const out = { personId: a.person_id || null, personSrc: a.person_src || null, personConfirmed: !!a.person_ok, notInTree: !!a.person_no, homeId: a.home_id || null, candidates: [] };
    if (a.person_id) { const all = allPeople(), d = all.get(a.person_id); out.person = { id: a.person_id, name: pName(d), hint: hint(d, all) }; }
    else out.candidates = cands;
    return out;
  }
  const J0 = (res, code, msg) => res.status(code).json({ error: msg });
  // "Yes, that's me", "that's not me", or picking yourself from the tree.
  app.put('/api/me/person', need('viewer'), (req, res) => {
    if (req.user.api) return J0(res, 400, 'not an account');
    const b = req.body || {};
    if (b.personId == null) {
      setPerson(req.user.id, null);
      db.prepare('UPDATE accounts SET person_no=? WHERE id=?').run(b.notInTree ? 1 : 0, req.user.id);
      audit(req, 'unlinked themselves from the tree', req.user.email);
    } else {
      const d = person(b.personId); if (!d) return J0(res, 404, 'That person isn’t in the tree.');
      const other = db.prepare('SELECT name FROM accounts WHERE person_id=? AND person_ok=1 AND id<>?').get(b.personId, req.user.id);
      if (other) return J0(res, 409, `${pName(d)} is already linked to ${other.name || 'another account'}. Ask the family admin if that’s wrong.`);
      setPerson(req.user.id, b.personId, 'self', true);
      audit(req, 'linked themselves to the tree', req.user.email, pName(d));
    }
    res.json(homeInfo(req.user.id));
  });
  // Seeing the family from someone else's side (or back to your own with null).
  app.put('/api/me/home', need('viewer'), (req, res) => {
    if (req.user.api) return J0(res, 400, 'not an account');
    const id = req.body && req.body.homeId;
    if (id != null && !person(id)) return J0(res, 404, 'That person isn’t in the tree.');
    db.prepare('UPDATE accounts SET home_id=? WHERE id=?').run(id || null, req.user.id);
    audit(req, id ? 'looked at the family from someone else’s side' : 'went back to their own side of the family', id ? pName(person(id)) : '');
    res.json(homeInfo(req.user.id));
  });

  // ---------- routes: managing people (admins) ----------
  async function emailLink(req, a, l) {
    if (!req.body?.sendEmail || !mail || !mail.ready()) return { emailed: false };
    const first = (a.name || '').split(' ')[0] || 'there', inviter = req.user.name || req.user.email;
    const content = l.kind === 'invite'
      ? mail.render({ title: `${first}, you’re invited to the Blank family tree`, paras: [`${inviter} invited you to the Blank family tree: the people, stories, photos, records and home movies of our family.`, 'Tap the button to set up your sign-in. A passkey is easiest: you sign in with your face, fingerprint or phone screen lock, with no password to remember.'],
          button: { text: 'Join the family tree', url: l.url }, after: ['This link is just for you. It works once and expires in 7 days.'] })
      : mail.render({ title: 'Set up your sign-in again', paras: [`Hi ${first}, ${inviter} reset your sign-in to the Blank family tree, so your old passkeys, password and codes no longer work.`, 'Tap the button to set up a new way to sign in.'],
          button: { text: 'Set up my sign-in', url: l.url }, after: ['This link is just for you. It works once and expires in 7 days. If you didn’t expect this, tell the family admin.'] });
    const r = await mail.send(a.email, l.kind === 'invite' ? 'Your invitation to the Blank family tree' : 'Set up your Blank family tree sign-in', content);
    return { emailed: r.sent, emailError: r.sent ? undefined : r.reason };
  }
  function link(req, a, kind) {
    const tok = crypto.randomBytes(24).toString('base64url');
    db.prepare('UPDATE setup_links SET used_at=? WHERE account_id=? AND used_at IS NULL').run('replaced', a.id);
    db.prepare('INSERT INTO setup_links(hash,kind,account_id,created_by,created_at,expires) VALUES(?,?,?,?,?,?)').run(sha(tok), kind, a.id, req.user.email, now(), Date.now() + LINK_LIFE);
    return { url: PUBLIC_URL + '/join#' + tok, expires: Date.now() + LINK_LIFE, kind };
  }
  function row(a) {
    const f = factors(a);
    const l = db.prepare('SELECT kind,expires FROM setup_links WHERE account_id=? AND used_at IS NULL AND expires>? ORDER BY created_at DESC').get(a.id, Date.now());
    const pd = a.person_id ? person(a.person_id) : null;
    return { personId: pd ? a.person_id : null, personName: pd ? pName(pd) : null, personSrc: pd ? a.person_src : null, personConfirmed: !!(pd && a.person_ok), notInTree: !!a.person_no,
      id: a.id, email: a.email, name: a.name, role: a.role, status: a.status, passkeys: f.passkeys, totp: f.totp, password: f.password, strong: strong(f),
      recoveryLeft: f.recoveryLeft, lastSeen: a.last_seen_at, lastLogin: a.last_login_at, created: a.created_at, createdBy: a.created_by, link: l ? { kind: l.kind, expires: l.expires } : null };
  }
  const admin = need('admin');
  app.get('/api/admin/users', admin, (req, res) => res.json(db.prepare('SELECT * FROM accounts ORDER BY status=\'disabled\', name COLLATE NOCASE, email').all().map(row)));
  // Who in the tree a name could be (for the invite form): names and a parents/spouse hint only.
  app.get('/api/admin/match', admin, (req, res) => {
    const taken = new Set(db.prepare('SELECT person_id FROM accounts WHERE person_id IS NOT NULL AND person_ok=1').all().map(r => r.person_id));
    res.json(candidates(String(req.query.name || '').slice(0, 80)).filter(c => !taken.has(c.id)));
  });
  function adminLink(req, a, personId) {
    if (personId === undefined) return null;
    if (personId === null || personId === '') { if (a.person_id) { setPerson(a.id, null); audit(req, 'unlinked from the tree', a.email); } return null; }
    const d = person(personId); if (!d) return 'That person isn’t in the tree.';
    const other = db.prepare('SELECT name, email FROM accounts WHERE person_id=? AND person_ok=1 AND id<>?').get(personId, a.id);
    if (other) return `${pName(d)} is already linked to ${other.name || other.email}.`;
    setPerson(a.id, personId, 'admin', true); audit(req, 'linked to the tree', a.email, pName(d));
    return null;
  }
  app.post('/api/admin/users', admin, async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase(), name = String(req.body?.name || '').trim().slice(0, 80), role = req.body?.role;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return J(res, 400, 'Enter a valid email address.');
    if (!name) return J(res, 400, 'Add their name.');
    if (!ROLES.includes(role)) return J(res, 400, 'Pick a role.');
    if (role === 'admin' && !recent(req)) return res.status(403).json({ error: 'Please confirm it’s you first.', reauth: true });
    if (q.acctByEmail.get(email)) return J(res, 409, 'Someone with that email is already here.');
    const pid = req.body?.personId || undefined;
    if (pid) { const d = person(pid); if (!d) return J(res, 400, 'That person isn’t in the tree.'); const o = db.prepare('SELECT name, email FROM accounts WHERE person_id=? AND person_ok=1').get(pid); if (o) return J(res, 409, `${pName(d)} is already linked to ${o.name || o.email}.`); }
    const id = newId();
    db.prepare(`INSERT INTO accounts(id,email,name,role,status,webauthn_uid,created_at,created_by) VALUES(?,?,?,?,'invited',?,?,?)`).run(id, email, name, role, crypto.randomBytes(32).toString('base64url'), now(), req.user.email);
    let a = q.acct.get(id); audit(req, 'invited', email, role);
    if (pid) { adminLink(req, a, pid); a = q.acct.get(id); }
    const l = link(req, a, 'invite');
    res.json({ user: row(a), ...l, ...(await emailLink(req, a, l)) });
  });
  function guardLastAdmin(a, nextRole, nextStatus) {
    if (a.role !== 'admin' || a.status !== 'active') return null;
    if ((nextRole && nextRole !== 'admin') || (nextStatus && nextStatus !== 'active')) if (q.admins.get().c <= 1) return 'There has to be at least one admin.';
    return null;
  }
  app.patch('/api/admin/users/:id', admin, (req, res) => {
    const a = q.acct.get(req.params.id); if (!a) return J(res, 404, 'not found');
    const { role, status, name } = req.body || {};
    if (role !== undefined && !ROLES.includes(role)) return J(res, 400, 'bad role');
    if (status !== undefined && !['active', 'disabled'].includes(status)) return J(res, 400, 'bad status');
    if (a.id === req.user.id && ((role && role !== a.role) || status === 'disabled')) return J(res, 400, 'You can’t change your own role or turn yourself off. Ask another admin.');
    const g = guardLastAdmin(a, role, status); if (g) return J(res, 400, g);
    if (role === 'admin' && a.role !== 'admin' && !recent(req)) return res.status(403).json({ error: 'Please confirm it’s you first.', reauth: true });
    if (name !== undefined) { const n = String(name).trim().slice(0, 80); if (n && n !== a.name) { db.prepare('UPDATE accounts SET name=? WHERE id=?').run(n, a.id); audit(req, 'renamed account', a.email, (a.name || '') + ' → ' + n); } }
    { const err = adminLink(req, a, req.body?.personId); if (err) return J(res, 400, err); }
    if (role && role !== a.role) { db.prepare('UPDATE accounts SET role=? WHERE id=?').run(role, a.id); audit(req, 'changed role', a.email, a.role + ' → ' + role); }
    if (status && status !== a.status && !(status === 'active' && a.status === 'invited')) {
      db.prepare('UPDATE accounts SET status=? WHERE id=?').run(status === 'active' && !strong(factors(a)) ? 'invited' : status, a.id);
      if (status === 'disabled') db.prepare('DELETE FROM auth_sessions WHERE account_id=?').run(a.id);
      audit(req, status === 'disabled' ? 'turned off' : 'turned back on', a.email);
    }
    res.json(row(q.acct.get(a.id)));
  });
  app.post('/api/admin/users/:id/link', admin, async (req, res) => {
    const a = q.acct.get(req.params.id); if (!a) return J(res, 404, 'not found');
    if (a.id === req.user.id) return J(res, 400, 'Use your own account page to change how you sign in.');
    if (a.status === 'disabled') return J(res, 400, 'Turn them back on first.');
    let kind = 'invite';
    if (a.status === 'active') {
      // Reset: their current sign-in methods stop working right away.
      if (!recent(req)) return res.status(403).json({ error: 'Please confirm it’s you first.', reauth: true });
      kind = 'reset';
      db.transaction(() => {
        db.prepare('DELETE FROM passkeys WHERE account_id=?').run(a.id);
        db.prepare('DELETE FROM recovery_codes WHERE account_id=?').run(a.id);
        db.prepare('DELETE FROM auth_sessions WHERE account_id=?').run(a.id);
        db.prepare("UPDATE accounts SET pw_hash=NULL, totp_enc=NULL, totp_step=-1, status='invited' WHERE id=?").run(a.id);
      })();
      audit(req, 'reset sign-in', a.email);
    } else audit(req, 'made a new setup link', a.email);
    const l = link(req, a, kind);
    res.json({ user: row(q.acct.get(a.id)), ...l, ...(await emailLink(req, a, l)) });
  });
  app.delete('/api/admin/users/:id', admin, (req, res) => {
    const a = q.acct.get(req.params.id); if (!a) return J(res, 404, 'not found');
    if (a.id === req.user.id) return J(res, 400, 'You can’t remove yourself.');
    const g = guardLastAdmin(a, 'viewer'); if (g) return J(res, 400, g);
    if (a.status !== 'invited' && !recent(req)) return res.status(403).json({ error: 'Please confirm it’s you first.', reauth: true });
    db.transaction(() => {
      for (const t of ['passkeys', 'recovery_codes', 'setup_links', 'auth_sessions']) db.prepare(`DELETE FROM ${t} WHERE account_id=?`).run(a.id);
      db.prepare('DELETE FROM accounts WHERE id=?').run(a.id);
    })();
    audit(req, 'removed', a.email); res.json({ ok: true });
  });

  ledger.setIdentify(who);
  return { need, who, current, audit, recent, prefs, homeInfo, addBearer, RANK, ROLES };
};
