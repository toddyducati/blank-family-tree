// Gives the tree page the same storage interface it had as an artifact, backed by this server.
(function () {
  'use strict';
  let es = null; const subs = new Map();
  function stream() {
    if (es) return;
    es = new EventSource('/api/stream');
    es.onmessage = ev => {
      try {
        const m = JSON.parse(ev.data);
        if (m.coll === 'changes') counts();
        if (m.coll) window.dispatchEvent(new CustomEvent('bft-change', { detail: m }));
        if (m.coll && subs.has(m.coll)) subs.get(m.coll).forEach(f => f());
        if (m.hello) subs.forEach(set => set.forEach(f => f()));
      } catch (e) { }
    };
    es.onerror = () => { };
  }
  // ----- who is signed in, and what they may do -----
  let ME = null;
  const meReady = fetch('/api/me', { credentials: 'same-origin' }).then(r => r.ok ? r.json() : null).then(m => (ME = m)).catch(() => null);
  window.bftMe = meReady; // the tree page reads who is signed in and their home person from this
  let grp = '', grpAt = 0;
  function group() { if (Date.now() - grpAt > 4000) grp = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); grpAt = Date.now(); return grp; }
  function pageToast(msg) {
    setTimeout(() => {
      const t = document.getElementById('toast'), tt = document.getElementById('toastT'), u = document.getElementById('toastU');
      if (!t || !tt) return; tt.textContent = msg; if (u) u.hidden = true; t.hidden = false;
      clearTimeout(pageToast.t); pageToast.t = setTimeout(() => { t.hidden = true; }, 6000);
    }, 60);
  }
  function refresh(name) { setTimeout(() => (subs.get(name) || new Set()).forEach(f => f()), 1200); }

  async function api(method, url, body, coll) {
    if (method !== 'GET') {
      await meReady;
      if (ME && ME.role === 'viewer') { pageToast('You can look but not change things. Ask the family admin if you’d like to help edit.'); refresh(coll); throw new Error('read only'); }
    }
    const headers = body ? { 'Content-Type': 'application/json' } : {};
    if (method !== 'GET' && ME && ME.role === 'contributor') headers['X-Change-Group'] = group();
    const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
    if (r.status === 401) { location.href = '/login'; throw new Error('signed out'); }
    if (!r.ok) { if (method !== 'GET') refresh(coll); throw new Error((await r.json().catch(() => ({}))).error || r.statusText); }
    const j = await r.json();
    if (r.status === 202 && j.pending) { pageToast('Thanks! Your change was sent to an editor and will show once it’s approved.'); refresh(coll); counts(); }
    return j;
  }
  function collection(name) {
    const base = '/api/' + encodeURIComponent(name);
    return {
      onSnapshot(cb, onErr) {
        let alive = true, busy = false, again = false;
        const load = async () => {
          if (!alive) return; if (busy) { again = true; return; } busy = true;
          try { const j = await api('GET', base); cb({ docs: j.docs.map(d => ({ id: d.id, data: () => d.data })), metadata: { fromCache: false } }); }
          catch (e) { onErr && onErr(e); }
          busy = false; if (again) { again = false; load(); }
        };
        if (!subs.has(name)) subs.set(name, new Set());
        subs.get(name).add(load);
        stream(); load();
        return () => { alive = false; subs.get(name).delete(load); };
      },
      doc(id) {
        const u = base + '/' + encodeURIComponent(id);
        return { set: data => api('PUT', u, data, name), update: data => api('PATCH', u, data, name), delete: () => api('DELETE', u, undefined, name), get: () => api('GET', u) };
      }
    };
  }
  // Things that happen only in this browser (a download, a GEDCOM import) go in the family audit log too.
  function report(kind, what, extra) {
    try { fetch('/api/ledger/event', { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, what, ...(extra || {}) }) }).catch(() => { }); } catch (e) { }
  }
  window.bftLog = report;
  const caps = {
    db: { collection },
    downloads: {
      async save({ filename, data }) {
        const ged = /\.ged$/i.test(filename || '');
        report(ged ? 'export' : 'download', ged ? 'the tree as GEDCOM' : 'a file', { filename: filename || '', size: data && (data.size || data.length) || 0, format: ged ? 'GEDCOM' : undefined });
        const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data]));
        const a = document.createElement('a'); a.href = url; a.download = filename || 'download';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      }
    },
    assets: {
      async upload(file) {
        const fd = new FormData(); fd.append('file', file, file.name || 'upload');
        const r = await fetch('/api/files', { method: 'POST', body: fd, credentials: 'same-origin' });
        if (!r.ok) throw new Error('upload failed');
        return r.json();
      }
    }
  };
  window.claude = { use: async name => caps[name] || null };

  // ----- account menu in the page header -----
  const ROLE = { viewer: 'Viewer', contributor: 'Contributor', editor: 'Editor', admin: 'Admin' };
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let counted = { pending: 0, mine: 0 };
  async function counts() {
    try { const r = await fetch('/api/changes/count', { credentials: 'same-origin' }); if (r.ok) counted = await r.json(); } catch (e) { }
    const b = document.getElementById('acctN'), n = counted.pending;
    if (b) { b.textContent = n; b.hidden = !n; }
    const rv = document.getElementById('acctRv'); if (rv) rv.textContent = n ? `Suggestions to review (${n})` : 'Suggestions to review';
    const mn = document.getElementById('acctMine'); if (mn) { mn.hidden = !counted.mine; mn.textContent = `Your suggestions waiting (${counted.mine})`; }
  }
  const CSS = `
  #acct{margin-left:auto;position:relative}
  #acctB{display:inline-flex;align-items:center;gap:8px;padding-left:6px}
  #acctB .av{width:32px;height:32px;border-radius:50%;display:grid;place-items:center;background:#f2f7f3;color:#1d4d36;font-weight:700;font-size:13px}
  #acctN{background:#e8a33a;color:#1d2b20;border-radius:99px;font-size:12px;min-width:20px;line-height:20px;padding:0 6px;text-align:center}
  #acctN[hidden]{display:none}
  #acctM{position:absolute;right:0;top:calc(100% + 8px);background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,.2);min-width:260px;padding:6px;z-index:40;text-align:left}
  #acctM[hidden]{display:none}
  #acctM .hd{padding:10px 12px 8px;border-bottom:1px solid var(--line);margin-bottom:4px}
  #acctM .hd b{display:block}#acctM .hd span{font-size:13px;color:var(--mute)}
  #acctM a,#acctM button{display:block;width:100%;text-align:left;border:0;background:none;color:inherit;font:inherit;font-size:15px;padding:10px 12px;border-radius:8px;cursor:pointer;text-decoration:none}
  #acctM a:hover,#acctM button:hover{background:var(--sage,rgba(0,0,0,.05))}
  #acctM a[hidden]{display:none}
  #acctM .acct-sm{display:none}@media(max-width:640px){#acctM .acct-sm{display:block}#acctB{padding-right:12px}}
  .acct-note{font-size:13px;color:var(--mute);padding:6px 12px 8px}
  html[data-role=viewer] #addBtn,html[data-role=viewer] #impBtn,html[data-role=viewer] [data-edit],html[data-role=viewer] [data-dedit],
  html[data-role=viewer] [data-add],html[data-role=viewer] #addDoc,html[data-role=viewer] #addDoc2,html[data-role=viewer] .phbar,
  html[data-role=viewer] .chip.plus:not([data-pdocs]),html[data-role=viewer] #ivP{display:none!important}`;
  document.addEventListener('DOMContentLoaded', async () => {
    const me = await meReady; if (!me) return;
    document.documentElement.dataset.role = me.role;
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    const tools = document.querySelector('header .tools'); if (!tools) return;
    const ini = (me.name || me.email).split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
    const w = document.createElement('div'); w.id = 'acct';
    const editor = me.role === 'editor' || me.role === 'admin';
    w.innerHTML = `<button class="btn" id="acctB" type="button" aria-haspopup="true" aria-expanded="false"><span class="av">${esc(ini)}</span><span>${esc((me.name || '').split(' ')[0] || 'Account')}</span><span id="acctN" hidden></span></button>
      <div id="acctM" hidden role="menu"><div class="hd"><b>${esc(me.name || me.email)}</b><span>${esc(me.email)} · ${ROLE[me.role]}</span></div>
      ${me.role === 'viewer' ? '<div class="acct-note">You can look at everything. Ask the family admin if you’d like to help edit.</div>' : ''}
      ${me.role === 'contributor' ? '<div class="acct-note">Your changes go to an editor before they show in the tree.</div>' : ''}
      ${me.role === 'viewer' ? '' : '<button type="button" role="menuitem" class="acct-sm" data-click="impBtn">Import GEDCOM</button>'}<button type="button" role="menuitem" class="acct-sm" data-click="expBtn">Export GEDCOM</button>
      <a href="/account" role="menuitem">Your account and sign-in</a>
      <a href="/account" role="menuitem" id="acctMine" hidden></a>
      ${editor ? '<a href="/manage#review" role="menuitem" id="acctRv">Suggestions to review</a>' : ''}
      ${me.role === 'admin' ? '<a href="/manage#people" role="menuitem">Family access</a>' : ''}
      <form method="post" action="/logout" style="margin:0"><button type="submit" role="menuitem">Sign out</button></form></div>`;
    tools.appendChild(w);
    const b = w.querySelector('#acctB'), m = w.querySelector('#acctM');
    b.onclick = e => { e.stopPropagation(); m.hidden = !m.hidden; b.setAttribute('aria-expanded', String(!m.hidden)); };
    m.addEventListener('click', e => { const c = e.target.closest('[data-click]'); if (c) { m.hidden = true; document.getElementById(c.dataset.click)?.click(); } });
    document.addEventListener('click', e => { if (!w.contains(e.target)) { m.hidden = true; b.setAttribute('aria-expanded', 'false'); } });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && !m.hidden) { m.hidden = true; b.focus(); } });
    counts();
    const note = sessionStorage.getItem('bft-note'); if (note) { sessionStorage.removeItem('bft-note'); pageToast(note); }
  });
})();
