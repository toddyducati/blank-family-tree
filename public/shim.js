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
        if (m.coll && subs.has(m.coll)) subs.get(m.coll).forEach(f => f());
        if (m.hello) subs.forEach(set => set.forEach(f => f()));
      } catch (e) { }
    };
    es.onerror = () => { };
  }
  async function api(method, url, body) {
    const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
    if (r.status === 401) { location.href = '/login'; throw new Error('signed out'); }
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    return r.json();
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
        return { set: data => api('PUT', u, data), update: data => api('PATCH', u, data), delete: () => api('DELETE', u), get: () => api('GET', u) };
      }
    };
  }
  const caps = {
    db: { collection },
    downloads: {
      async save({ filename, data }) {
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
})();
