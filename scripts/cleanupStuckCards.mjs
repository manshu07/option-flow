#!/usr/bin/env node
// cleanupStuckCards.mjs — resolve cards stuck with outcome.status='open'
// (owner order 2026-12-14 "stuck cards bhi cleanup kar do" + "grading kar do abhi").
//
// Memory-safe: PER-DATE processing — load one date's snapshots, grade its
// stuck cards, free, next date. Never holds more than one day in memory.
// Offline only (market closed); backup written automatically. [--dry-run]
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolveCard } from '../server/journal.mjs';

process.env.SL_EVAL = process.env.SL_EVAL ?? 'close5';
const dry = process.argv.includes('--dry-run');
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const IST = 19_800_000;
const today = new Date(Date.now() + IST).toISOString().slice(0, 10);

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const obsPath = path.join(ROOT, 'server', 'data', 'observations.json');
const store = JSON.parse(fs.readFileSync(obsPath, 'utf8'));
const cards = store.cards ?? store;

function loadSnapshots(date) {
  const rawDir = path.join(ROOT, 'server', 'data', 'dhan', date);
  if (fs.existsSync(rawDir)) {
    const out = [];
    for (const f of fs.readdirSync(rawDir).filter(f => /^\d{4}\.json$/.test(f)).sort()) {
      try { const snap = JSON.parse(fs.readFileSync(path.join(rawDir, f), 'utf8')); if (snap?.date === date) out.push(snap); } catch {}
    }
    if (out.length) return out.sort((a, b) => a.t - b.t);
  }
  // raw minutes rotated away — archive extraction with timestamp boundaries:
  // every minute value begins `{"schema":1,"t":<ts>` and the minutesIndex
  // carries the exact ts, so `"t":<ts>` marks an unambiguous value start
  // (hhmm-marker search cut mid-string because digests nest minute keys).
  const gz = path.join(ROOT, 'server', 'data', 'archives', 'dhan', `${date}.json.gz`);
  if (!fs.existsSync(gz)) return null;
  const buf = gunzipSync(fs.readFileSync(gz));
  const miStart = buf.indexOf('"minutesIndex":');
  if (miStart < 0) return null;
  const miEnd = buf.indexOf(']]', miStart) + 2;
  const index = JSON.parse(buf.slice(miStart + '"minutesIndex":'.length, miEnd).toString());
  const braces = index.map(([hhmm, ts]) => {
    const tAt = buf.indexOf(Buffer.from(`"t":${ts}`), miEnd);
    return tAt < 0 ? -1 : buf.lastIndexOf(0x7b, tAt);
  });
  const snaps = [];
  for (let i = 0; i < index.length; i++) {
    if (braces[i] < 0) continue;
    const braceEnd = i + 1 < index.length && braces[i + 1] > 0 ? braces[i + 1] : buf.length;
    try {
      const slice = buf.slice(braces[i], braceEnd).toString('utf8').replace(/,\s*$/, '');
      const snap = JSON.parse(slice);
      if (snap?.date === date) snaps.push(snap);
    } catch {}
  }
  return snaps.sort((a, b) => a.t - b.t);
}

if (!dry) fs.copyFileSync(obsPath, obsPath + `.backup-cleanup-${Date.now()}.json`);

// group stuck cards by date (degenerate outcome {status:'open'}, past sessions only)
const byDate = new Map();
for (const c of cards) {
  if (!c || !c.id) continue;
  const degenerate = c.outcome && c.outcome.status === 'open';
  const date = typeof c.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(c.date) ? c.date : String(c.id).split('|')[1];
  if (!degenerate || !date || date >= today) continue;
  if (!byDate.has(date)) byDate.set(date, []);
  byDate.get(date).push(c);
}

let graded = 0, noData = 0;
const dates = [...byDate.keys()].sort();
for (const date of dates) {
  const group = byDate.get(date);
  const snaps = loadSnapshots(date);
  if (!snaps || !snaps.length) { console.log(`${date}: no snapshots (skipped ${group.length} cards)`); noData += group.length; continue; }
  let g = 0, u = 0;
  for (const c of group) {
    const had = c.outcome;
    delete c.outcome;
    let result = null;
    try { result = resolveCard(c, snaps); } catch {}
    if (result) {
      c.outcome = { ...result, regradedAt: Date.now(), regradeSource: 'cleanupStuckCards' };
      g += 1;
    } else {
      // unresolvable: restore prior outcome, tag for manual review
      if (had) c.outcome = had;
      c.cleanupNote = { at: Date.now(), note: 'stuck open — resolveCard could not grade, manual review' };
      u += 1;
    }
  }
  console.log(`${date}: graded ${g}/${group.length}, unresolved ${u}`);
  graded += g; noData += u;
  // free this date's snapshots before the next
  snaps.length = 0;
  if (global.gc) global.gc();
}

console.log(`TOTAL graded ${graded}, unresolved ${noData}`);
if (!dry) { fs.writeFileSync(obsPath, JSON.stringify(store, null, 2)); console.log('WRITTEN. Restart the server to load it.'); }
else console.log('DRY RUN — nothing written.');
