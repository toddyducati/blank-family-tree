'use strict';
// Outgoing email (invites, sign-in notices, suggestion notifications) through an SMTP relay such as SMTP2GO.
// Settings live in the database and are edited by admins at /manage → Email; the password is encrypted at rest.

const nodemailer = require('nodemailer');

module.exports = function mail({ db, SECRET, now, ledger }) {
  db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const { seal, unseal } = require('./box')(SECRET, 'smtp-password-v1');
  const SITE = (process.env.SITE_DOMAIN || 'localhost').toLowerCase();
  const PUBLIC_URL = process.env.PUBLIC_URL || (process.env.SITE_DOMAIN ? 'https://' + SITE : 'http://localhost:' + (process.env.PORT || 8080));
  const DEFAULTS = { enabled: false, host: 'mail.smtp2go.com', port: 2525, security: 'starttls', user: '', pass: '', fromName: 'Blank Family Tree', fromEmail: 'donotreply@' + SITE, replyTo: '' };

  function get() {
    const r = db.prepare("SELECT value FROM settings WHERE key='mail'").get();
    const c = { ...DEFAULTS, ...(r ? JSON.parse(r.value) : {}) };
    try { c.pass = c.passEnc ? unseal(c.passEnc) : ''; } catch (e) { c.pass = ''; }
    delete c.passEnc; return c;
  }
  function save(next) {
    const c = { ...next }; c.passEnc = c.pass ? seal(c.pass) : ''; delete c.pass;
    db.prepare("INSERT INTO settings(key,value) VALUES('mail',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(c));
    transport = null;
  }
  const ready = () => { const c = get(); return !!(c.enabled && c.host && c.user && c.pass && c.fromEmail); };

  let transport = null;
  function tx(c) {
    return nodemailer.createTransport({
      host: c.host, port: +c.port, secure: c.security === 'ssl', requireTLS: c.security === 'starttls',
      auth: { user: c.user, pass: c.pass }, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
      tls: { minVersion: 'TLSv1.2', servername: c.host },
    });
  }

  // ---------- templates ----------
  const esc = s => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  // body: array of paragraphs (strings), optional button {text,url}, optional footer line
  function render({ title, paras = [], button, after = [], footer }) {
    const text = [title, '', ...paras, '', ...(button ? [button.text + ': ' + button.url, ''] : []), ...after, '', '—', footer || 'Blank Family Tree · ' + PUBLIC_URL].join('\n');
    const p = t => `<p style="margin:0 0 14px;font:16px/1.55 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#24312a">${esc(t)}</p>`;
    const html = `<!doctype html><html><body style="margin:0;background:#eef2ec;padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:14px">
<tr><td style="padding:22px 28px 8px;font:600 14px -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#2f6b45;letter-spacing:.02em">BLANK FAMILY TREE</td></tr>
<tr><td style="padding:6px 28px 8px"><h1 style="margin:0 0 16px;font:600 24px/1.25 Georgia,serif;color:#18231b">${esc(title)}</h1>
${paras.map(p).join('')}
${button ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 18px"><tr><td style="background:#2f6b45;border-radius:10px"><a href="${esc(button.url)}" style="display:inline-block;padding:13px 22px;font:600 16px -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#ffffff;text-decoration:none">${esc(button.text)}</a></td></tr></table>` : ''}
${after.map(t => `<p style="margin:0 0 12px;font:14px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#5a675d">${esc(t)}</p>`).join('')}
</td></tr>
<tr><td style="padding:14px 28px 22px;border-top:1px solid #e3e9e2;font:13px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#7a867c">${esc(footer || 'You’re getting this because you’re part of the Blank family tree at ' + SITE + '. This address doesn’t receive replies.')}</td></tr>
</table></td></tr></table></body></html>`;
    return { text, html };
  }

  // Every email sent or refused goes in the audit log, as the system (not the person whose action triggered it).
  const log = (action, to, detail) => { try { ledger.record('email ' + action, { req: null, target: to, detail: detail || '', cat: 'email' }); } catch (e) { } };

  async function send(to, subject, content, { throwErrors = false, override } = {}) {
    const c = override || get();
    if (!override && !ready()) { if (throwErrors) throw new Error('Email isn’t set up yet.'); return { sent: false, reason: 'not set up' }; }
    try {
      if (override) transport = null;
      const t = override ? tx(c) : (transport = transport || tx(c));
      const r = await t.sendMail({
        from: { name: c.fromName || 'Blank Family Tree', address: c.fromEmail }, to, subject, replyTo: c.replyTo || undefined,
        text: content.text, html: content.html, headers: { 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'All' },
      });
      log('sent', to, subject); return { sent: true, id: r.messageId };
    } catch (e) {
      transport = null; const msg = String(e && (e.response || e.message) || e).slice(0, 300);
      log('failed', to, subject + ': ' + msg);
      if (throwErrors) throw new Error(msg); return { sent: false, reason: msg };
    }
  }
  // fire and forget (never blocks or breaks a request)
  const later = (...a) => { if (ready()) setImmediate(() => send(...a).catch(() => { })); };

  return { get, save, ready, send, later, render, PUBLIC_URL, SITE, DEFAULTS };
};

// Admin routes, registered once sign-in exists.
module.exports.routes = function ({ app, need, mail, recent, audit }) {
  const admin = need('admin');
  const view = c => ({ enabled: c.enabled, host: c.host, port: c.port, security: c.security, user: c.user, hasPassword: !!c.pass, fromName: c.fromName, fromEmail: c.fromEmail, replyTo: c.replyTo, ready: mail.ready(), site: mail.SITE });
  app.get('/api/admin/mail', admin, (req, res) => res.json(view(mail.get())));
  function merged(b, cur) {
    const n = { ...cur };
    for (const k of ['host', 'user', 'fromName', 'fromEmail', 'replyTo']) if (b[k] !== undefined) n[k] = String(b[k]).trim().slice(0, 200);
    if (b.port !== undefined) n.port = Math.max(1, Math.min(65535, parseInt(b.port, 10) || 2525));
    if (b.security !== undefined) n.security = ['starttls', 'ssl', 'none'].includes(b.security) ? b.security : 'starttls';
    if (b.enabled !== undefined) n.enabled = !!b.enabled;
    if (typeof b.password === 'string' && b.password) n.pass = b.password.slice(0, 300);
    const em = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
    if (n.fromEmail && !em.test(n.fromEmail)) throw new Error('The “from” address doesn’t look right.');
    if (n.replyTo && !em.test(n.replyTo)) throw new Error('The reply-to address doesn’t look right.');
    if (/[\r\n]/.test(n.fromName + n.host + n.user)) throw new Error('Line breaks aren’t allowed here.');
    return n;
  }
  const fresh = (req, res) => { if (recent(req)) return true; res.status(403).json({ error: 'Please confirm it’s you first.', reauth: true }); return false; };
  app.put('/api/admin/mail', admin, (req, res) => {
    if (!fresh(req, res)) return;
    let n; try { n = merged(req.body || {}, mail.get()); } catch (e) { return res.status(400).json({ error: e.message }); }
    mail.save(n); audit(req, 'changed email settings', '', n.enabled ? 'on' : 'off');
    res.json(view(mail.get()));
  });
  app.post('/api/admin/mail/test', admin, async (req, res) => {
    if (!fresh(req, res)) return;
    let c; try { c = merged(req.body || {}, mail.get()); } catch (e) { return res.status(400).json({ error: e.message }); }
    if (!c.host || !c.user || !c.pass) return res.status(400).json({ error: 'Fill in the server, username and password first.' });
    const content = mail.render({ title: 'Email is working', paras: ['This is a test from the Blank family tree. Invites and notifications will arrive like this.'], button: { text: 'Open the family tree', url: mail.PUBLIC_URL } });
    try {
      await mail.send(req.user.email, 'Test email from the Blank family tree', content, { throwErrors: true, override: c });
      // These settings just worked, so keep them and switch email on (a test used to leave unsaved settings behind).
      mail.save({ ...c, enabled: true }); audit(req, 'changed email settings', '', 'on (after a successful test)');
      res.json({ ok: true, to: req.user.email, saved: true, view: view(mail.get()) });
    }
    catch (e) { audit(req, 'email test failed', '', String(e.message).slice(0, 300)); res.status(502).json({ error: 'Couldn’t send: ' + e.message }); }
  });
};
