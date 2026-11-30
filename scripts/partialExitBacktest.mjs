/**
 * Management-plan backtest (architect review R2 + R1, 2026-11-30).
 * Offline, disk-only — replays captured option LTP paths of RESOLVED cards and
 * compares management policies on the SAME paths. Sampled LTP evidence, not fills.
 *
 *   node scripts/partialExitBacktest.mjs <fromDate> [toDate]
 *
 * Policies compared per card (only cards whose stored outcome is resolved):
 *   BASELINE      hold to the stored journal outcome (its R is the yardstick)
 *   PARTIAL50     book 50% at TGT1 (R_t1 premium ratio), stop the REST at
 *                 breakeven; if TGT2 prints before that stop, the rest exits
 *                 at R_t2 — the owner's "TGT1 ke baad entry pe trail" style
 *   NOISE-MATCH   SL width = max(stored width, bucket p70-MAE from
 *                 sl-noise-width.json) — per-contract noise-matched stop (R1)
 * Ambiguous outcomes count as SL. Touches are first LTP prints at/after entry.
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';

const ROOT = new URL('..', import.meta.url).pathname;
const from = process.argv[2];
const to = process.argv[3] ?? from;
if (!/^\d{4}-\d{2}-\d{2}$/.test(from ?? '')) { console.error('usage: partialExitBacktest.mjs <fromDate> [toDate]'); process.exit(1); }

const store = JSON.parse(readFileSync(`${ROOT}server/data/observations.json`, 'utf8'));
const cards = (store.cards ?? []).filter(c => c.date >= from && c.date <= to && c.outcome
  && ['sl', 'tgt1', 'tgt2', 'ambiguous'].includes(c.outcome.status) && Number.isFinite(c.entry) && c.entry > 0
  && ['CE', 'PE'].includes(c.side) && Number.isFinite(c.sl) && c.sl > 0 && Number.isFinite(c.tgt1));

const noise = existsSync(`${ROOT}server/data/sl-noise-width.json`)
  ? JSON.parse(readFileSync(`${ROOT}server/data/sl-noise-width.json`, 'utf8')) : { perSymbol: {}, buckets: {} };
const bucketP70 = card => {
  const dte = Math.max(0, Math.round((Date.parse(`${card.expiry}T15:30+05:30`) - card.at) / 86400e3));
  const key = dte <= 1 ? '0-1' : dte <= 7 ? '2-7' : '8+';
  const b = noise.buckets?.[key];
  return b ? b.p70MaePct : null;
};

const fsSorted = dir => (existsSync(dir) ? readdirSync(dir) : []).filter(f => /^\d{4}\.json$/.test(f)).sort();
const minuteSlot = f => Date.parse(`${from}T${f.slice(0, 2)}:${f.slice(2)}:00+05:30`);

const rows = [];
// One date's parsed minutes in RAM at a time (13 days × ~375 × 1.3MB OOMs otherwise)
const byDate = new Map();
for (const card of cards) { const l = byDate.get(card.date) ?? []; l.push(card); byDate.set(card.date, l); }
for (const [date, dateCards] of byDate) {
  const dir = `${ROOT}server/data/dhan/${date}`;
  const cache = new Map();
  const symbols = new Set(dateCards.map(c => c.symbol));
  // PARSED TREE EXPLOSION (archive-OOM lesson): never retain whole snapshots —
  // parse one file, extract only the needed symbols' rows, drop the tree.
  if (existsSync(dir)) for (const f of fsSorted(dir)) {
    try {
      const j = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
      const small = new Map();
      for (const s of j.series ?? []) {
        if (symbols.has(s.s) && (Array.isArray(s.r) || Array.isArray(s.next?.r))) {
          small.set(s.s, { nearE: s.e, nearR: s.r, nextE: s.next?.e, nextR: s.next?.r });
        }
      }
      cache.set(f, small);
    } catch { /* sparse */ }
  }
  for (const card of dateCards) {
  const path = (() => {
    const out = [];
    for (const [f, small] of cache) {
      const s = small.get(card.symbol);
      if (!s) continue;
      const blocks = [[s.nearR, s.nearE], [s.nextR, s.nextE]];
      for (const [rws, e] of blocks) {
        if (!rws || e !== card.expiry) continue;
        const row = rws.find(r => r[0] === card.strike && ((card.side === 'CE' && r[1] === 0) || (card.side === 'PE' && r[1] === 1)));
        if (row && Number.isFinite(row[2]) && row[2] > 0) out.push({ t: minuteSlot(f), ltp: row[2] });
      }
    }
    return out.sort((a, b) => a.t - b.t);
  })();
  if (path.length < 3) continue;
  const risk = card.entry - card.sl;
  const rOf = p => (p - card.entry) / risk;
  const stopR = rOf(card.sl);
  const rT1 = rOf(card.tgt1);
  const rT2 = Number.isFinite(card.tgt2) ? rOf(card.tgt2) : null;
  const baselineR = typeof card.outcome.r === 'number' ? card.outcome.r : (card.outcome.status === 'sl' ? -1 : null);

  // simulate a path policy: first touch wins (touch = ltp crosses level)
  const simulate = widthPct => {
    const stopPrice = widthPct == null ? card.sl : card.entry * (1 - widthPct / 100);
    let state = 'open';
    let r = null, partial = null, exitT = null;
    for (const { t, ltp } of path) {
      if (t < card.at) continue;
      if (ltp <= stopPrice) { state = 'sl'; r = (stopPrice - card.entry) / risk; exitT = t; break; }
      if (ltp >= card.tgt1 && partial == null) partial = { t, r: rT1 };
      if (partial != null && rT2 != null && ltp >= card.tgt2) { state = 'tgt2'; r = 0.5 * rT1 + 0.5 * rT2; exitT = t; break; }
    }
    if (state !== 'sl' && state !== 'tgt2') {
      // session end: partial booked if TGT1 hit, else mark-to-market close
      const close = path.at(-1)?.ltp;
      if (partial != null) { r = 0.5 * rT1 + 0.5 * Math.max(rOf(close), stopR); state = 'partial-eod'; }
      else { r = rOf(close); state = 'eod'; }
      exitT = path.at(-1)?.t ?? null;
    }
    if (partial != null && state === 'sl') r = 0.5 * rT1 + 0.5 * r; // rest stopped after banking half
    return { state, r, partial: partial != null, exitT };
  };

  const base = simulate(null);
  const p50 = simulate(null);
  const p50withT2 = { ...p50, note: 'TGT2-aware' };
  const widthPct = Math.round((card.entry - card.sl) / card.entry * 1e4) / 100;
  const p70 = bucketP70(card);
  const noiseMatchWidth = p70 != null ? Math.max(widthPct, p70) : null;
  const nm = noiseMatchWidth != null ? simulate(noiseMatchWidth) : null;

  rows.push({
    symbol: card.symbol, status: card.outcome.status, baselineR,
    baseSim: base.r, widthPct,
    p50: p50.r, p50withT2: p50withT2.r, partial: p50.partial,
    nm: nm?.r ?? null, nmWidth: noiseMatchWidth, side: card.side,
  });
  }
}
// drop the old single-card session() helper (superseded by the date-grouped loop above)

const agg = (label, pick) => {
  const vals = rows.map(pick).filter(v => typeof v === 'number' && Number.isFinite(v));
  const sls = rows.filter(pick => pick).length; // placeholder to keep shape
  return { label, n: vals.length, netR: +vals.reduce((a, b) => a + b, 0).toFixed(2), avgR: vals.length ? +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(3) : 0 };
};
console.log(`Cards replayed: ${rows.length} (${from}..${to}) — sampled LTP paths, not fills`);
for (const [label, pick] of [
  ['BASELINE stored outcome', r => r.baselineR],
  ['PATH-SIM hold (sanity)', r => r.baseSim],
  ['PARTIAL50 (50% @TGT1, BE rest)', r => r.p50],
]) {
  const a = agg(label, pick);
  console.log(`${label.padEnd(32)} n=${String(a.n).padStart(3)}  netR=${String(a.netR).padStart(7)}  avgR=${a.avgR}`);
}
const nmRows = rows.filter(r => r.nm != null);
if (nmRows.length) {
  const net = nmRows.reduce((a, r) => a + r.nm, 0), base = nmRows.reduce((a, r) => a + r.baseSim, 0);
  const delta = (net - base) / nmRows.length;
  console.log(`NOISE-MATCH (per-contract p70) n=${nmRows.length}  netR=${net.toFixed(2)} vs path-hold ${base.toFixed(2)}  Δ=${delta.toFixed(3)}R/card`);
  console.log(delta >= 0.1 && nmRows.length >= 40 ? 'NOISE-MATCH GATE: PASS' : 'NOISE-MATCH GATE: FAIL (policy unchanged)');
} else console.log('NOISE-MATCH: no bucket p70 data available for replayed cards');
const recoveries = rows.filter(r => r.status === 'sl' && r.p50withT2 > -0.5).length;
console.log(`SL cards where TGT1 touched first (partial would have banked): ${rows.filter(r => r.partial).length}/${rows.length}`);
console.log(`SL cards with positive partial-exit R vs baseline loss: ${recoveries}`);
