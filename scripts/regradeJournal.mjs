// regradeJournal.mjs — NIGHT BATCH: re-resolve stored cards with the CURRENT
// journal logic (close5 SL, both PE-inversion fixes 8c67605/6c39277 live).
// All historical PE 'sl' outcomes are doubtful (2026-12-02/03 fixes); cards
// that were graded by the OLD inverted code get their outcome recomputed.
// Offline only, backup first. Usage:
//   node --max-old-space-size=8192 scripts/regradeJournal.mjs [--dry-run]
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolveCard, trackCardFollowThrough } from '../server/journal.mjs';
import { readFutures } from '../server/replayStorage.mjs';

process.env.SL_EVAL = process.env.SL_EVAL ?? 'close5';
const dryRun = process.argv.includes('--dry-run');
const IST = 19_800_000;
const dayOf = t => new Date(t + IST).toISOString().slice(0, 10);

const obsPath = 'server/data/observations.json';
const store = JSON.parse(fs.readFileSync(obsPath, 'utf8'));
const cards = store.cards ?? [];

function loadSnapshots(date) {
  const rawDir = `server/data/dhan/${date}`;
  if (fs.existsSync(rawDir)) {
    const out = [];
    for (const f of fs.readdirSync(rawDir).filter(f => /^\d{4}\.json$/.test(f)).sort()) {
      try { const s = JSON.parse(fs.readFileSync(`${rawDir}/${f}`, 'utf8')); if (s?.date === date) out.push(s); } catch {}
    }
    if (out.length) return { snaps: out.sort((a, b) => a.t - b.t), source: 'raw', dir: rawDir };
  }
  const gz = `server/data/archives/dhan/${date}.json.gz`;
  if (fs.existsSync(gz)) {
    // streaming: minutesIndex forward-pass offsets, per-minute slices parsed
    // individually — the whole archive NEVER becomes a string (512MB cap).
    const buf = gunzipSync(fs.readFileSync(gz));
    const miStart = buf.indexOf('"minutesIndex":');
    if (miStart < 0) return null;
    const miEnd = buf.indexOf(']]', miStart) + 2;
    const index = JSON.parse(buf.slice(miStart + '"minutesIndex":'.length, miEnd).toString());
    let cursor = miEnd;
    const offsets = index.map(([hhmm]) => { const at = buf.indexOf(Buffer.from(`"${hhmm}":{`), cursor); cursor = at; return at; });
    const snaps = [];
    for (let i = 0; i < index.length; i++) {
      if (offsets[i] < 0) continue;
      const start = offsets[i] + `"${index[i][0]}":`.length - 1;
      const end = i + 1 < offsets.length && offsets[i + 1] > 0 ? offsets[i + 1] - `,"${index[i + 1][0]}":`.length : buf.length;
      try { const s = JSON.parse(buf.slice(start, end).toString('utf8').replace(/,\s*$/, "")); if (s?.date === date) snaps.push(s); } catch {}
    }
    return { snaps: snaps.sort((a, b) => a.t - b.t), source: 'archive', dir: gz, futures: {} };
  }
  return null;
}

const byDate = new Map();
for (const c of cards) { const d = dayOf(c.createdAt ?? c.at); (byDate.get(d) ?? byDate.set(d, []).get(d)).push(c); }

if (!dryRun) fs.copyFileSync(obsPath, `server/data/observations-backup-regrade-${dayOf(Date.now())}.json`);

let changed = 0, peFlips = 0, unchanged = 0, unresolved = 0;
const perDay = [];
for (const [date, dayCards] of [...byDate].sort()) {
  const src = loadSnapshots(date);
  if (!src) { unresolved += dayCards.length; perDay.push(`${date} NO-DATA ${dayCards.length} cards`); continue; }
  let dayChanged = 0, dayPeFlip = 0;
  for (const c of dayCards) {
    const before = c.outcome ? { status: c.outcome.status, r: c.outcome.r } : null;
    let futuresCandles = [];
    try {
      const fut = src.source === 'raw' ? readFutures(src.dir, date, c.symbol) : src.futures[c.symbol];
      if (fut?.session === date && Array.isArray(fut.months?.[0]?.candles)) futuresCandles = fut.months[0].candles;
    } catch {}
    let result;
    try { result = resolveCard(c, src.snaps); } catch { continue; }
    if (!result) continue;
    if (!dryRun) {
      c.outcome = { ...c.outcome, ...result, regradedAt: Date.now(), regradeSource: src.source };
      try { c.outcome.followThrough = trackCardFollowThrough(c, src.snaps, { source: src.source, futuresCandles }); } catch {}
    }
    const after = { status: result.status, r: result.r };
    if (before?.status !== after.status || before?.r !== after.r) {
      changed++;
      if (String(c.side ?? c.type ?? '').toUpperCase().includes('PE') && before?.status === 'sl') dayPeFlip++;
      dayChanged++;
    } else unchanged++;
  }
  perDay.push(`${date} ${src.source} ${dayCards.length} cards, changed ${dayChanged}, PE-sl-flips ${dayPeFlip}`);
  peFlips += dayPeFlip;
}

if (!dryRun) fs.writeFileSync(obsPath, JSON.stringify(store));
console.log(`RE-GRADE ${dryRun ? '(DRY)' : 'LIVE'}: ${cards.length} cards, ${byDate.size} dates`);
console.log(`  changed ${changed} | unchanged ${unchanged} | no-data ${unresolved} | PE false-SL flips ${peFlips}`);
for (const l of perDay) console.log('  ' + l);
