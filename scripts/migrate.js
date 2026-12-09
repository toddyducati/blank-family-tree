#!/usr/bin/env node
'use strict';
// Moves the artifact's tree into the app, keeping every id.
// Usage: API_TOKEN=... node scripts/migrate.js <export.json> <baseUrl> <folder> [folder...]
//   export.json: from the artifact's "Export everything" button ({people, docs, files}).
//   folders: searched recursively for local copies of the files; each is matched by size and
//   SHA-256 to the artifact's file list and uploaded under the original id, so photos and
//   documents stay linked. Safe to run again. Needs Node 18+ (no packages).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const [exportFile, baseArg, ...folders] = process.argv.slice(2);
const token = process.env.API_TOKEN;
if (!exportFile || !baseArg || !folders.length || !token) {
  console.error('usage: API_TOKEN=... node migrate.js <export.json> <baseUrl> <folder> [folder...]');
  process.exit(1);
}
const base = baseArg.replace(/\/$/, '');
const auth = { Authorization: 'Bearer ' + token };
const ex = JSON.parse(fs.readFileSync(exportFile, 'utf8'));

function walk(dir, out) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of ents) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}
function sha(p) {
  return new Promise((res, rej) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(p).on('data', d => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej);
  });
}

async function main() {
  const files = (ex.files || []).map(f => ({ id: f.opaque_id || f.id, size: f.size_bytes ?? f.sizeBytes, sha: f.sha256, type: f.content_type || f.contentType }));
  const bySize = new Map();
  for (const f of files) { if (!bySize.has(f.size)) bySize.set(f.size, []); bySize.get(f.size).push(f); }

  const have = new Set((await (await fetch(base + '/api/files', { headers: auth })).json()).map(f => f.id));
  const found = new Map();
  for (const p of folders.flatMap(d => walk(d, []))) {
    const st = fs.statSync(p);
    const cands = bySize.get(st.size);
    if (!cands) continue;
    const h = await sha(p);
    for (const f of cands) if (f.sha === h && !found.has(f.id)) found.set(f.id, p);
  }

  let up = 0, skip = 0;
  for (const f of files) {
    if (have.has(f.id)) { skip++; continue; }
    const p = found.get(f.id);
    if (!p) continue;
    const fd = new FormData();
    fd.append('id', f.id);
    fd.append('file', new Blob([fs.readFileSync(p)], { type: f.type }), path.basename(p));
    const r = await fetch(base + '/api/files', { method: 'POST', headers: auth, body: fd });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) console.error('upload failed', f.id, r.status, j.error);
    else { up++; if (j.id !== f.id) console.warn('stored under another id (same content):', f.id, '->', j.id); }
  }
  const missing = files.filter(f => !have.has(f.id) && !found.has(f.id));
  console.log(`files: ${files.length} in export, ${skip} already on server, ${up} uploaded, ${missing.length} not found locally`);
  if (missing.length) fs.writeFileSync('missing-files.json', JSON.stringify(missing, null, 1));

  for (const coll of ['people', 'docs']) {
    const rows = ex[coll] || [];
    for (let i = 0; i < rows.length; i += 400) {
      const ops = rows.slice(i, i + 400).map(r => ({ coll, id: r.id, op: 'set', data: r.data }));
      const r = await fetch(base + '/api/batch', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ ops }) });
      if (!r.ok) { console.error(coll, 'batch failed', r.status, await r.text()); process.exit(1); }
    }
    console.log(`${coll}: ${rows.length}`);
  }
}
main().catch(e => { console.error(e); process.exit(1); });
