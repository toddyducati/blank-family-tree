'use strict';
// Time-based one-time codes (RFC 6238, SHA-1, 6 digits, 30 s), the kind every authenticator app speaks.
const crypto = require('crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(s) {
  s = String(s).replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0, val = 0; const out = [];
  for (const c of s) { const i = B32.indexOf(c); if (i < 0) throw new Error('bad base32'); val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function hotp(key, counter) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1e6).padStart(6, '0');
}
const step = (t = Date.now()) => Math.floor(t / 30000);
function newSecret() { return b32encode(crypto.randomBytes(20)); }
// Returns the matching time step (to block reuse) or -1. Accepts one step of clock drift either way.
function verify(secretB32, code, lastStep = -1, t = Date.now()) {
  code = String(code || '').replace(/\D/g, '');
  if (code.length !== 6) return -1;
  const key = b32decode(secretB32), now = step(t);
  for (const s of [now, now - 1, now + 1]) {
    if (s <= lastStep) continue;
    const a = Buffer.from(hotp(key, s)), b = Buffer.from(code);
    if (crypto.timingSafeEqual(a, b)) return s;
  }
  return -1;
}
function uri(secret, account, issuer) {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
module.exports = { newSecret, verify, uri, hotp, b32decode, step };
