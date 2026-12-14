#!/usr/bin/env node
// cleanupStuckCards.mjs — resolve the ~138 cards stuck with
// outcome.status='open' (degenerate restart-cycle artifacts, owner order
// 2026-12-14 "stuck cards bhi cleanup kar do").
//
// Rules:
//  - intraday cards from PAST sessions: strip the degenerate outcome and
//    grade them properly with journal.resolveCard against that session's
//    captured snapshots (close5 policy — a real verdict, not a blanket close).
//  - swing/positional cards with a degenerate {status:'open'} outcome: strip
//    the artifact so they become normal open cards again (still live trades).
//  - swing cards past their expiry: resolved by resolveCard as well.
//  - cards resolveCard cannot grade (no data) keep the degenerate outcome
//    stripped but get outcome {status:'expired', note} only if intraday —
//    never silently deleted; history preserved.
// Offline only. Backup written automatically. Usage: [--dry-run]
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
  if (fs.existsSync(path.join(rawDir, 'futures')) || fs.existsSync(rawDir)) {
    const out = [];
    const dirFiles = fs.existsSync(rawDir) ? fs.readdirSync(rawDir).filter(f => /^\d{4}\.json$/.test(f)).sort() : [];
    for (const f of dirFiles) {
      try { const s = JSON.parse(fs.readFileSync(path.join(rawDir, f), 'utf8')); if (s?.date === date) out.push(s); } catch {}
    }
    if (out.length) return out.sort((a, b) => a.t - b.t);
  }
  const gz = path.join(ROOT, 'server', 'data', 'archives', 'dhan', `${date}.json.gz`);
  if (!fs.existsSync(gz)) return null;
  const buf = gunzipSync(fs.readFileSync(gz));
  const miStart = buf.indexOf('"minutesIndex":');
  if (miStart < 0) return null;
  const miEnd = buf.indexOf(']]', miStart) + 2;
  const index = JSON.parse(buf.slice(miStart + '"minutesIndex":'.length, miEnd).toString());
  let cursor = miEnd;
  const snaps = [];
  for (let i = 0; i < index.length; i++) {
    if (index[i][1] < 0) continue;
    const start = index[i][1];
    const end = i + 1 < index.length && index[i + 1][1] > 0 ? index[i + 1][1] - `,"${index[i + 1][0]}":`.length : buf.length;
    try { const s = JSON.parse(buf.slice(start, end).toString('utf8')); if (s?.date === date) snaps.push(s); } catch {}
    cursor = end;
  }
  return snaps.sort((a, b) => a.t - b.t);
}

if (!dry) fs.copyFileSync(obsPath, obsPath + `.backup-cleanup-${Date.now()}.json`);

const dayCache = new Map();
let graded = 0, stripped = 0, noData = 0, left = 0;
const perDay = new Map();

for (const c of cards) {
  if (!c || !c.id) continue;
  const degenerate = c.outcome && c.outcome.status === 'open';
  const staleIntraday = c.horizon === 'intraday' && !c.outcome && String(c.id).split('|')[1] < today;
  const staleOpen = c.outcome && c.outcome.status === 'open' && String(c.id).split('|')[1] < today;
  if (!degenerate && !staleIntraday) { left += 1; continue; }
  const date = String(c.id).split('|')[1];
  if (!date || date >= today) { left += 1; continue; }
  if (!dayCache.has(date)) dayCache.set(date, loadSnapshots(date));
  const snaps = dayCache.get(date);
  const bucket = perDay.get(date) ?? { graded: 0, stripped: 0, noData: 0 };
  perDay.set(date, bucket);

  if (degenerate && !staleIntraday && c.horizon !== 'intraday') {
    // swing/positional with only the artifact outcome: strip, stays open
    delete c.outcome;
    c.cleanupNote = { at: Date.now(), note: 'degenerate outcome {status:open} stripped — trade still live' };
    stripped += 1; bucket.stripped += 1;
    continue;
  }
  // resolve-grade past intraday cards (and expired swings)
  if (!snaps) { bucket.noData += 1; noData += 1; continue; }
  const had = c.outcome;
  delete c.outcome;
  let result = null;
  try { result = resolveCard(c, snaps); } catch {}
  if (result) {
    c.outcome = { ...result, regradedAt: Date.now(), regradeSource: 'cleanupStuckCards' };
    graded += 1; bucket.graded += 1;
  } else if (c.horizon === 'intraday') {
    c.outcome = { status: 'expired', note: 'session ended; snapshot data is insufficient to grade it', regradedAt: Date.now() };
    graded += 1; bucket.graded += 1;
  } else {
    // swing without gradeable data — restore the prior outcome (history kept)
    if (had) c.outcome = had;
    left += 1;
  }
}

console.log(`cards: ${cards.length} | graded ${graded} | artifact-stripped ${stripped} | left open ${left} | no-data ${noData}`);
for (const [d, b] of [...perDay].sort()) console.log(`  ${d}: graded ${b.graded}, stripped ${b.stripped}, no-data ${b.noData}`);
if (!dry) { fs.writeFileSync(obsPath, JSON.stringify(store, null, 2)); console.log('WRITTEN. Restart the server to load it.'); }
else console.log('DRY RUN — nothing written.');
