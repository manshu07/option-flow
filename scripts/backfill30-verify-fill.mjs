#!/usr/bin/env node
// backfill30-verify-fill.mjs — final pass (owner: "offline rest ka kaam khatam krdo").
// For each of the 30 sessions: skip if >=200 futures files already present,
// else run retrySparseBackfill (idempotent, disk-wins merge) with the full
// symbol list. Fresh token from .env each invocation. Must finish before 09:15.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const ROOT = '/Users/himanshuvaghela/emdash-projects/order-flow';
const LOG = path.join(ROOT, 'scripts', 'backfill30-last.log');
const log = (m) => { console.log(m); fs.appendFileSync(LOG, m + '\n'); };

const DATES = '2026-10-26 2026-10-27 2026-10-28 2026-10-29 2026-10-30 2026-11-02 2026-11-03 2026-11-04 2026-11-05 2026-11-06 2026-11-09 2026-11-11 2026-11-12 2026-11-13 2026-11-16 2026-11-17 2026-11-18 2026-11-19 2026-11-20 2026-11-23 2026-11-25 2026-11-26 2026-11-27 2026-11-30 2026-12-01 2026-12-02 2026-12-03 2026-12-04 2026-12-07 2026-12-08 2026-12-09'.split(' ');
const symList = fs.readdirSync(path.join(ROOT, 'server', 'data', 'dhan', '2026-12-08', 'futures')).map(f => f.replace('.json', '')).join(',');

for (const D of DATES) {
  // market-hours guard: pause before the 09:15 open, resume 15:35 (never
  // steal Dhan REST budget from the live capture)
  const istHm = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(11, 16);
  while (true) { const hm = istHm(); if (hm >= '09:10' && hm <= '15:34') { log(`pause ${D} (market hours ${hm})`); await new Promise(r => setTimeout(r, 300_000)); } else break; }
  const dir = path.join(ROOT, 'server', 'data', 'dhan', D, 'futures');
  const n = fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
  if (n >= 200) { log(`skip ${D} (${n} files ok)`); continue; }
  log(`fill ${D} (had ${n}) start ${new Date().toISOString().slice(11, 19)}`);
  try {
    execSync(`node ${path.join(ROOT, 'scripts', 'retrySparseBackfill.mjs')} ${D} ${symList}`, { stdio: 'pipe', cwd: ROOT, timeout: 12 * 60_000 });
    const after = fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
    log(`fill ${D} done -> ${after} files`);
  } catch (e) { log(`fill ${D} ERR ${String(e.message).slice(0, 100)}`); }
}
log('VERIFY-FILL COMPLETE ' + DATES.map(D => {
  const dir = path.join(ROOT, 'server', 'data', 'dhan', D, 'futures');
  return `${D}:${fs.existsSync(dir) ? fs.readdirSync(dir).length : 0}`;
}).join(' '));
