// morningScan.mjs — the owner's 6-step morning scan as a PURE function, then
// wired live in index.mjs (10:30–10:45 IST window, once per day, owner-only
// Telegram with the [SCAN] tag so nobody mistakes it for an advisor card).
//
// This is the SHADOW build of the backtested config (full-sample replay,
// scripts/morningScanBacktest.mjs v3: +12.40R / 15 trades on Nov 13–Dec 4;
// ship-gate R/card passed, card-count gate still filling via shadow days).
// Rules = the backtested ones, no improvisation:
//   NIFTY ±0.15% = range → no fires · |move| ≥ 1.2% · traded-side OI ≥ 6%
//   (same-day open→now baseline) · spot on the VWAP side · sector median
//   same-day move ≤ 3.5% · daily timeframe agrees · entry = spot, SL = VWAP,
//   TGT = 2×risk.
import { readFileSync } from 'node:fs';
import { loadSectorMap } from './orb.mjs';

const OI_FLOOR = 6;
const MOVE_FLOOR = 1.2;
const SECTOR_CAP = 3.5;
const RR = 2;

let sectorMap = null;
const sectorOf = symbol => {
  if (!sectorMap) {
    try { sectorMap = loadSectorMap('public/underlyings.json'); } catch { sectorMap = new Map(); }
  }
  return sectorMap.get(symbol) ?? null;
};

// Daily-timeframe agreement from the fut-daily bhavcopy store (step 3 of the
// owner's scan). No daily history → the stock is skipped, never guessed.
const dailyCache = new Map();
export function dailyAgrees(symbol, dirn, readFutDaily) {
  if (!dailyCache.has(symbol)) {
    try {
      const rows = JSON.parse(readFutDaily(symbol)).rows ?? [];
      const closes = rows.slice(-6).map(r => r.close).filter(Number.isFinite);
      dailyCache.set(symbol, { closes: closes.length >= 5 ? closes : null });
    } catch { dailyCache.set(symbol, { closes: null }); }
  }
  const closes = dailyCache.get(symbol)?.closes;
  if (!closes) return false;
  const sma5 = closes.slice(0, -1).reduce((a, b) => a + b, 0) / (closes.length - 1);
  const last = closes.at(-1);
  return dirn > 0 ? last >= sma5 : last <= sma5;
}

/**
 * Run the scan on one snapshot. `openSeries` is the day's first captured
 * snapshot (same-day OI baseline; Dhan prevOi=0 on next-month legs).
 * `readFutDaily(symbol)` → {rows:[{close}]} for the daily check.
 * Returns { niftySide, niftyPct, fires: [...] }.
 */
export function runMorningScan({ date, snapshot, openSnapshot, readFutDaily }) {
  const blocks = snapshot?.series ?? [];
  const nifty = blocks.find(b => b.s === 'NIFTY');
  if (!nifty?.pc || !nifty.sp) return { niftySide: 'range', niftyPct: null, fires: [] };
  const niftyPct = ((nifty.sp - nifty.pc) / nifty.pc) * 100;
  const niftySide = niftyPct > 0.15 ? 'bull' : niftyPct < -0.15 ? 'bear' : 'range';
  if (niftySide === 'range') return { niftySide, niftyPct: +niftyPct.toFixed(2), fires: [] };

  // sector median same-day move at this snapshot (exhaustion guard)
  const sectorMoves = new Map();
  for (const b of blocks) {
    if (!b.pc || !b.sp) continue;
    const sec = sectorOf(b.s);
    if (!sec) continue;
    const arr = sectorMoves.get(sec) ?? [];
    arr.push(((b.sp - b.pc) / b.pc) * 100);
    sectorMoves.set(sec, arr);
  }
  const sectorMedian = sec => {
    const arr = (sectorMoves.get(sec) ?? []).sort((a, b) => a - b);
    return arr.length ? arr[Math.floor(arr.length / 2)] : null;
  };

  const fires = [];
  for (const b of blocks) {
    if (!b.s || b.s === 'NIFTY' || !b.pc || !b.sp || !b.atm) continue;
    const move = ((b.sp - b.pc) / b.pc) * 100;
    if (Math.abs(move) < MOVE_FLOOR) continue;
    const dirn = move > 0 ? 1 : -1;
    if (niftySide === 'bull' && dirn < 0) continue;
    if (niftySide === 'bear' && dirn > 0) continue;
    const side = move > 0 ? 'PE' : 'CE';
    const sec = sectorOf(b.s);
    const secMed = sec ? sectorMedian(sec) : null;
    if (secMed != null && secMed > SECTOR_CAP) continue; // sector already extended
    if (!dailyAgrees(b.s, dirn, readFutDaily)) continue;
    const sideCode = side === 'PE' ? 1 : 0;
    const oiPcts = (b.r ?? [])
      .filter(r => r[0] >= b.atm - 200 && r[0] <= b.atm + 200 && ((r[1] === 1) === (sideCode === 1)))
      .map(r => {
        const o = (openSnapshot?.series ?? []).find(x => x.s === b.s && x.e === b.e)?.r
          ?.find(x => x[0] === r[0] && ((x[1] === 1) === (r[1] === 1)));
        return o?.[3] ? ((r[3] - o[3]) / o[3]) * 100 : null;
      })
      .filter(v => v != null);
    const maxOi = oiPcts.length ? Math.max(...oiPcts.map(Math.abs)) : 0;
    if (maxOi < OI_FLOOR) continue;
    fires.push({
      symbol: b.s, sector: sec ?? '—', move: +move.toFixed(2), oi: +maxOi.toFixed(1),
      side: dirn > 0 ? 'long' : 'short', entry: b.sp,
      vwapHint: 'SL = session VWAP (5-min close) · TGT = 2×risk',
    });
  }
  // DAILY CAP (owner-approved 2026-12-22, backtest 40 fires: baseline 25% hits
  // 6 disasters → cap-3-by-OI 50% hits 1 disaster): ek bade move day pe scan
  // sab kuch ek direction me fire karta tha (12-17: 25 shorts, agle din bounce
  // me sab mar gaye). Best-3 by OI-conviction rakho, baaki audit ke liye dropped.
  const dropped = [];
  const bySide = { long: [], short: [] };
  for (const f of fires) bySide[f.side].push(f);
  const capped = [];
  for (const side of Object.keys(bySide)) {
    bySide[side].sort((a, b) => (b.oi ?? 0) - (a.oi ?? 0));
    capped.push(...bySide[side].slice(0, 3));
    dropped.push(...bySide[side].slice(3).map(f => ({ symbol: f.symbol, side: f.side, oi: f.oi })));
  }
  return { niftySide, niftyPct: +niftyPct.toFixed(2), fires: capped, dropped };
}

/** Owner-only [SCAN] telegram message. */
export function scanMessage(scan, date, at) {
  const lines = [`[SCAN] Morning edge · ${date} ${at} IST · NIFTY ${scan.niftySide} (${scan.niftyPct}%)`];
  if (!scan.fires.length) lines.push('koi qualifying stock nahi — no trade from the scan today');
  for (const f of scan.fires) {
    lines.push(`• ${f.symbol} (${f.sector}) · ${f.move >= 0 ? '+' : ''}${f.move}% · traded-side OI +${f.oi}% · ${f.side.toUpperCase()} @ ${f.entry} · ${f.vwapHint}`);
  }
  lines.push('shadow/backtest-in-progress — educational, not a trade call');
  return lines.join('\n');
}

/** Persist + read helpers (server/data/morning-scan/<date>.json). */
export function readScanForDate(dir, date) {
  try { return JSON.parse(readFileSync(`${dir}/morning-scan/${date}.json`, 'utf8')); } catch { return null; }
}
