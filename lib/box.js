'use strict';
// Small secrets kept in the database (authenticator-app keys, the SMTP password) are encrypted
// with AES-256-GCM under a key derived from SESSION_SECRET, so a copy of the database alone reveals nothing.
const crypto = require('crypto');
module.exports = function box(SECRET, purpose) {
  const KEY = Buffer.from(crypto.hkdfSync('sha256', SECRET, 'blank-family-tree', purpose, 32));
  return {
    seal(s) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv); const e = Buffer.concat([c.update(String(s), 'utf8'), c.final()]); return [iv, c.getAuthTag(), e].map(b => b.toString('base64url')).join('.'); },
    unseal(s) { const [iv, tag, e] = s.split('.').map(x => Buffer.from(x, 'base64url')); const d = crypto.createDecipheriv('aes-256-gcm', KEY, iv); d.setAuthTag(tag); return Buffer.concat([d.update(e), d.final()]).toString('utf8'); },
  };
};
