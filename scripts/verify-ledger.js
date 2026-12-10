#!/usr/bin/env node
'use strict';
// Checks a downloaded audit log away from the server, with nothing but Node.
//   node scripts/verify-ledger.js blank-family-tree-audit-log-2026-12-10.jsonl
// With LEDGER_SECRET (or SESSION_SECRET) set to the server's value it also checks each entry's seal.
// Without it, it still proves the entries form one unbroken chain and match the hourly anchors.

const fs = require('fs');
const crypto = require('crypto');

const file = process.argv[2];
if (!file) { console.error('usage: node scripts/verify-ledger.js audit-log.jsonl'); process.exit(2); }
const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const head = lines[0];
if (!head || head.format !== 'bft-ledger-v1') { console.error('not an audit log download'); process.exit(2); }
const FIELDS = head.fields, secret = process.env.LEDGER_SECRET || process.env.SESSION_SECRET;
const KEY = secret ? crypto.createHmac('sha256', secret).update('bft-ledger-v1').digest() : null;
const hashOf = e => crypto.createHash('sha256').update('bft-ledger-v1\n' + JSON.stringify(FIELDS.map(f => f === 'seq' ? +e.seq : String(e[f] ?? '')))).digest('hex');
const macOf = h => crypto.createHmac('sha256', KEY).update(h).digest('hex');

const problems = []; let prev = head.genesis, expect = 1, n = 0;
const bySeq = new Map();
for (const e of lines.filter(l => l.type === 'entry')) {
  n++;
  if (e.seq !== expect) problems.push(`#${e.seq}: entries ${expect}-${e.seq - 1} are missing`);
  if (e.prev !== prev) problems.push(`#${e.seq}: does not link to the entry before it`);
  if (hashOf(e) !== e.hash) problems.push(`#${e.seq}: contents changed after it was written`);
  else if (KEY && macOf(e.hash) !== e.mac) problems.push(`#${e.seq}: seal not made with this secret`);
  prev = e.hash; expect = e.seq + 1; bySeq.set(e.seq, e.hash);
}
let anchors = 0;
for (const a of lines.filter(l => l.type === 'anchor')) {
  anchors++;
  if (KEY && a.mac !== macOf('anchor:' + a.seq + ':' + a.hash + ':' + a.at)) problems.push(`anchor ${a.at}: seal not made with this secret`);
  if (!bySeq.has(a.seq)) problems.push(`anchor ${a.at}: the log reached #${a.seq} then, but this copy stops earlier`);
  else if (bySeq.get(a.seq) !== a.hash) problems.push(`anchor ${a.at}: #${a.seq} no longer matches`);
}
console.log(`${n} entries, ${anchors} anchors${KEY ? ', seals checked' : ' (set LEDGER_SECRET or SESSION_SECRET to check seals too)'}`);
console.log(`latest: #${expect - 1} ${prev}`);
if (problems.length) { console.log('PROBLEMS:\n- ' + problems.slice(0, 100).join('\n- ')); process.exit(1); }
console.log('OK: the chain is intact');
