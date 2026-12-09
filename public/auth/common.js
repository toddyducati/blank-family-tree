// Shared helpers for the sign-in, account and manage pages.
(function () {
  'use strict';
  const W = () => window.SimpleWebAuthnBrowser;
  const $ = (s, el = document) => el.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let reauthing = null;
  async function api(method, url, body, retried) {
    const r = await fetch(url, { method, credentials: 'same-origin', headers: body !== undefined ? { 'Content-Type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
    let j = {}; try { j = await r.json(); } catch (e) { }
    if (r.status === 403 && j.reauth && !retried) { await reauth(); return api(method, url, body, true); }
    if (!r.ok) { const e = new Error(j.error || 'Something went wrong. Try again.'); e.status = r.status; e.body = j; throw e; }
    return j;
  }

  const supported = () => !!(window.PublicKeyCredential && W() && W().browserSupportsWebAuthn());
  function friendly(e) {
    const n = e && (e.name || ''), m = e && (e.message || '');
    if (n === 'NotAllowedError' || /not allowed|timed out|cancel/i.test(m)) return 'Passkey request was cancelled or timed out.';
    if (n === 'InvalidStateError' || /previously registered/i.test(m)) return 'This device already has a passkey for your account.';
    if (n === 'SecurityError') return 'Passkeys only work on the family site’s own address.';
    return m || 'That didn’t work. Try again.';
  }
  async function createPasskey(name) {
    const opts = await api('POST', '/auth/passkey/register/options', {});
    let resp; try { resp = await W().startRegistration({ optionsJSON: opts }); } catch (e) { throw new Error(friendly(e)); }
    return api('POST', '/auth/passkey/register/verify', { response: resp, name });
  }
  async function usePasskey({ autofill = false, reauth = false } = {}) {
    const opts = await api('POST', '/auth/passkey/options', {});
    let resp; try { resp = await W().startAuthentication({ optionsJSON: opts, useBrowserAutofill: autofill }); } catch (e) { if (autofill) return null; throw new Error(friendly(e)); }
    return api('POST', '/auth/passkey/verify', { response: resp, reauth });
  }

  let tt;
  function toast(msg, ms = 3500) {
    let t = $('#toast'); if (!t) { t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
    t.textContent = msg; t.hidden = false; clearTimeout(tt); tt = setTimeout(() => t.hidden = true, ms);
  }

  // "Confirm it's you" before sensitive changes
  async function reauth() {
    if (reauthing) return reauthing;
    reauthing = (async () => {
      const me = await api('GET', '/auth/me');
      const f = me.factors;
      const d = document.createElement('dialog');
      d.innerHTML = `<div class="dlg"><h2>Confirm it’s you</h2><p class="mute" style="margin-top:8px">This change needs a quick check.</p>
        ${f.passkeys ? `<button class="btn main wide" type="button" data-pk>${icons.key} Use your passkey</button>` : ''}
        ${f.totp || f.recoveryLeft ? `${f.passkeys ? '<div class="or">or</div>' : ''}<form data-code style="padding:0"><label for="ra-c">${f.totp ? 'Code from your authenticator app' : 'A recovery code'}</label><input id="ra-c" class="code-in" inputmode="${f.totp ? 'numeric' : 'text'}" autocomplete="one-time-code" required><button class="btn ${f.passkeys ? '' : 'main'} wide" style="margin-top:12px">Confirm</button>${f.totp && f.recoveryLeft ? '<p class="small mute" style="margin-top:8px">Lost your phone? Enter a recovery code instead.</p>' : ''}</form>` : ''}
        <div class="err" data-err></div><div class="acts"><button class="btn" type="button" data-x>Cancel</button></div></div>`;
      document.body.appendChild(d); d.showModal();
      return new Promise((res, rej) => {
        const done = ok => { d.close(); d.remove(); reauthing = null; ok ? res() : rej(new Error('Cancelled')); };
        const err = m => $('[data-err]', d).textContent = m;
        $('[data-x]', d).onclick = () => done(false);
        d.addEventListener('cancel', e => { e.preventDefault(); done(false); });
        const pk = $('[data-pk]', d); if (pk) pk.onclick = async () => { try { await usePasskey({ reauth: true }); done(true); } catch (e) { err(e.message); } };
        const fm = $('[data-code]', d); if (fm) fm.onsubmit = async e => { e.preventDefault(); try { await api('POST', '/auth/reauth', { code: $('#ra-c', d).value }); done(true); } catch (x) { err(x.message); } };
      });
    })();
    return reauthing;
  }

  function when(t) {
    if (!t) return 'never';
    const d = new Date(typeof t === 'number' ? t : t), s = (Date.now() - d) / 1000;
    if (s < 90) return 'just now'; if (s < 3600) return Math.round(s / 60) + ' min ago'; if (s < 86400) return Math.round(s / 3600) + ' hours ago';
    if (s < 7 * 86400) return Math.round(s / 86400) + (Math.round(s / 86400) === 1 ? ' day ago' : ' days ago');
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
  }
  function device(ua) {
    ua = ua || ''; const b = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    const o = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
    return o ? `${b} on ${o}` : b;
  }

  const ROLES = {
    viewer: { name: 'Viewer', text: 'Can look at the tree, documents, photos and videos.' },
    contributor: { name: 'Contributor', text: 'Can suggest changes and add photos. An editor approves suggestions before they show.' },
    editor: { name: 'Editor', text: 'Can change the tree directly and approve suggestions from contributors.' },
    admin: { name: 'Admin', text: 'Everything editors can do, plus inviting people and managing access.' },
  };

  function saveCodes(codes, email) {
    const txt = `Blank Family Tree recovery codes for ${email}\nEach code works once, if you can't use your passkey or authenticator app.\n\n${codes.join('\n')}\n\nMade ${new Date().toLocaleString()}\n`;
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain' }));
    a.download = 'blank-family-tree-recovery-codes.txt'; document.body.appendChild(a); a.click(); a.remove();
  }

  const icons = {
    key: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="m10.85 12.15 8.65-8.65M18 5l2 2M15 8l2 2"/></svg>',
    phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M11 18h2"/></svg>',
    lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>',
    life: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="m5.6 5.6 3.6 3.6M14.8 14.8l3.6 3.6M18.4 5.6l-3.6 3.6M9.2 14.8l-3.6 3.6"/></svg>',
    screen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
    tree: '<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="16" cy="7" r="3.5"/><circle cx="7" cy="24" r="3.5"/><circle cx="25" cy="24" r="3.5"/><path d="M16 10.5V16M7 20.5V16h18v4.5"/></svg>',
  };

  window.A = { $, esc, api, supported, createPasskey, usePasskey, toast, reauth, when, device, ROLES, saveCodes, icons };
})();
