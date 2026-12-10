#!/usr/bin/env node
// backfill30-finale2.mjs — no archive parsing (512MB string cap). 12-09 is a
// past session: retrySparseBackfill fetches it from Dhan REST like any date.
// Symbol list from the 12-08 raw dir. Offline, REST-only.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const ROOT = '/Users/himanshuvaghela/emdash-projects/order-flow';
const LOG = path.join(ROOT, 'scripts', 'backfill30-last.log');
const log = (m) => { console.log(m); fs.appendFileSync(LOG, m + '\n'); };

const DATES = '2026-10-26 2026-10-27 2026-10-28 2026-10-29 2026-10-30 2026-11-02 2026-11-03 2026-11-04 2026-11-05 2026-11-06 2026-11-09 2026-11-11 2026-11-12 2026-11-16 2026-11-17 2026-11-18 2026-11-19 2026-11-20 2026-11-23 2026-11-25 2026-11-26 2026-11-27 2026-11-30 2026-12-09'.split(' ');
const symList = fs.readdirSync(path.join(ROOT, 'server', 'data', 'dhan', '2026-12-08', 'futures')).map(f => f.replace('.json', '')).join(',');
log(`finale2: ${symList.split(',').length} symbols, ${DATES.length} dates`);

let done = 0;
for (const D of DATES) {
  if (fs.existsSync(path.join(ROOT, 'server', 'data', 'dhan', D, 'futures'))) { done++; continue; }
  log(`=== ${D} start ${new Date().toISOString()}`);
  try {
    execSync(`node ${path.join(ROOT, 'scripts', 'retrySparseBackfill.mjs')} ${D} ${symList}`, { stdio: 'pipe', cwd: ROOT, timeout: 25 * 60_000 });
    const n = fs.existsSync(path.join(ROOT, 'server', 'data', 'dhan', D, 'futures')) ? fs.readdirSync(path.join(ROOT, 'server', 'data', 'dhan', D, 'futures')).length : 0;
    log(`=== ${D} done, files: ${n}`);
    if (n > 0) done++;
  } catch (e) { log(`=== ${D} FAILED ${String(e.message).slice(0, 120)}`); }
}
const missing = DATES.filter(D => !fs.existsSync(path.join(ROOT, 'server', 'data', 'dhan', D, 'futures')));
log(`VERIFY: ${done}/${DATES.length} filled; missing: ${missing.length ? missing.join(',') : 'NONE'}`);
log('BACKFILL30-FINALE2 COMPLETE');
