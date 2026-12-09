#!/usr/bin/env node
'use strict';
// Loads an export into a running app through its API, keeping every id.
// Usage: node scripts/import.js <export-folder> [baseUrl]
//   <export-folder>/people.json   [{id, data}, ...] or {id: data, ...}
//   <export-folder>/docs.json     same shape
//   <export-folder>/files/<assetId>[.ext]   files, named by their original asset id
// Needs API_TOKEN in the environment. Safe to run again: records are replaced, files deduplicated.

const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
const base = (process.argv[3] || process.env.BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
const token = process.env.API_TOKEN;
if (!dir || !token) { console.error('usage: API_TOKEN=... node scripts/import.js <export-folder> [baseUrl]'); process.exit(1); }
const auth = { Authorization: 'Bearer ' + token };

const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.pdf': 'application/pdf', '.txt': 'text/plain' };

function load(name) {
  const p = path.join(dir, name + '.json');
  if (!fs.existsSync(p)) return [];
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  return Array.isArray(j) ? j.map(r => ({ id: r.id, data: r.data || r })) : Object.entries(j).map(([id, data]) => ({ id, data }));
}

async function main() {
  const fdir = path.join(dir, 'files');
  if (fs.existsSync(fdir)) {
    const have = new Set((await (await fetch(base + '/api/files', { headers: auth })).json()).map(f => f.id));
    for (const f of fs.readdirSync(fdir)) {
      const id = path.parse(f).name;
      if (have.has(id)) continue;
      const type = TYPES[path.extname(f).toLowerCase()] || 'image/jpeg';
      const fd = new FormData();
      fd.append('id', id);
      fd.append('file', new Blob([fs.readFileSync(path.join(fdir, f))], { type }), f);
      const r = await fetch(base + '/api/files', { method: 'POST', headers: auth, body: fd });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) console.error('file', f, r.status, j.error);
      else if (j.id !== id) console.warn('file', f, 'already stored as', j.id, '(same content)');
      else console.log('file', f);
    }
  }
  for (const coll of ['people', 'docs']) {
    const rows = load(coll);
    for (let i = 0; i < rows.length; i += 400) {
      const ops = rows.slice(i, i + 400).map(r => ({ coll, id: r.id, op: 'set', data: r.data }));
      const r = await fetch(base + '/api/batch', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ ops }) });
      if (!r.ok) { console.error(coll, 'batch failed', r.status, await r.text()); process.exit(1); }
    }
    console.log(coll, rows.length);
  }
}
main().catch(e => { console.error(e); process.exit(1); });
