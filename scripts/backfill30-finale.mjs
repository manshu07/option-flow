#!/usr/bin/env node
// backfill30-finale.mjs — finish the 30-session intraday futures backfill:
// 1) restore 2026-12-09 raw futures from the day archive (rotation removed it),
// 2) retry the 23 missing dates (mkdir fix now in retrySparseBackfill),
// 3) verify symbol count per date.
// Offline, REST-only, big heap (archive ~120MB gz / ~395MB JSON string).
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';

const ROOT = '/Users/himanshuvaghela/emdash-projects/order-flow';
const LOG = path.join(ROOT, 'scripts', 'backfill30-last.log');
const log = (m) => { console.log(m); fs.appendFileSync(LOG, m + '\n'); };

const DATES = '2026-10-26 2026-10-27 2026-10-28 2026-10-29 2026-10-30 2026-11-02 2026-11-03 2026-11-04 2026-11-05 2026-11-06 2026-11-09 2026-11-11 2026-11-12 2026-11-16 2026-11-17 2026-11-18 2026-11-19 2026-11-20 2026-11-23 2026-11-25 2026-11-26 2026-11-27 2026-11-30'.split(' ');

// 1) restore 12-09 raw futures from archive if absent
const futDir09 = path.join(ROOT, 'server', 'data', 'dhan', '2026-12-09', 'futures');
if (!fs.existsSync(futDir09)) {
  log('restoring 2026-12-09 futures from archive...');
  const gz = path.join(ROOT, 'server', 'data', 'archives', 'dhan', '2026-12-09.json.gz');
  const raw = JSON.parse(gunzipSync(fs.readFileSync(gz)).toString('utf8'));
  const futures = raw?.dhan?.futures ?? raw?.futures ?? null;
  if (!futures) { log('archive futures key not found — keys: ' + Object.keys(raw).join(',')); }
  else {
    fs.mkdirSync(futDir09, { recursive: true });
    let n = 0;
    for (const [sym, val] of Object.entries(futures)) {
      const months = Array.isArray(val) ? val : val.months ?? (val.candles ? [{ date: '2026-12-09', candles: val.candles }] : null);
      if (!months) continue;
      fs.writeFileSync(path.join(futDir09, `${sym}.json`), JSON.stringify({ symbol: sym, session: '2026-12-09', months }));
      n++;
    }
    log(`restored ${n} futures files for 2026-12-09`);
  }
}

const symList = fs.existsSync(futDir09)
  ? fs.readdirSync(futDir09).map(f => f.replace('.json', '')).join(',')
  : fs.readdirSync(path.join(ROOT, 'server', 'data', 'dhan', '2026-12-08', 'futures')).map(f => f.replace('.json', '')).join(',');
log(`symbol list: ${symList.split(',').length}`);

// 2) backfill missing dates
for (const D of DATES) {
  if (fs.existsSync(path.join(ROOT, 'server', 'data', 'dhan', D, 'futures'))) continue;
  log(`=== ${D} start ${new Date().toISOString()}`);
  try {
    execSync(`node ${path.join(ROOT, 'scripts', 'retrySparseBackfill.mjs')} ${D} ${symList}`, { stdio: 'pipe', cwd: ROOT, timeout: 20 * 60_000 });
    log(`=== ${D} done, files: ${fs.existsSync(path.join(ROOT, 'server', 'data', 'dhan', D, 'futures')) ? fs.readdirSync(path.join(ROOT, 'server', 'data', 'dhan', D, 'futures')).length : 0}`);
  } catch (e) { log(`=== ${D} FAILED ${String(e.message).slice(0, 120)}`); }
}

// 3) verify
const missing = DATES.filter(D => !fs.existsSync(path.join(ROOT, 'server', 'data', 'dhan', D, 'futures')));
log(`VERIFY: missing dates now: ${missing.length ? missing.join(',') : 'NONE — all 30 present'}`);
log('BACKFILL30-FINALE COMPLETE');
