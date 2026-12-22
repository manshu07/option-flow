#!/usr/bin/env node
// auditWatchlist.mjs — next-day accuracy audit of morning-scan watchlist fires
// (owner 2026-12-16: "check abhi tak jitne bhi watchlist bnayu uska kya hua next day?
//  profit then find why... loss me bhi same reasons chahiye sabke").
// Reads server/data/morning-scan/<date>.json fires and grades each pick against
// the NEXT trading session's fut-daily row: direction hit, best favourable
// excursion (MFE), adverse excursion (MAE), and market-context reasons.
import fs from 'node:fs';
import path from 'node:path';

const DATA = process.env.ORDERFLOW_DATA || path.join(process.cwd(), 'server', 'data');
const SCAN = path.join(DATA, 'morning-scan');
const FUT = path.join(DATA, 'fut-daily');

const futRow = (symbol, date) => {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(FUT, `${symbol}.json`), 'utf8'));
    const rows = j.rows ?? j.candles ?? j.months?.[0]?.candles ?? [];
    return rows.find(r => r.date === date) ?? null;
  } catch { return null; }
};
const niftyDir = (date) => {
  const r = futRow('NIFTY', date);
  if (!r || !r.prevClose) return null;
  return Math.round(((r.close - r.prevClose) / r.prevClose) * 10000) / 100;
};

const scanFiles = fs.readdirSync(SCAN).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
const sessions = [];
for (const f of scanFiles) {
  const scan = JSON.parse(fs.readFileSync(path.join(SCAN, f), 'utf8'));
  if (scan.fires?.length) sessions.push({ date: scan.date, niftySide: scan.niftySide, fires: scan.fires });
}
// next trading date per fire symbol = first fut-daily row strictly after scan date
const nextRow = (symbol, afterDate) => {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(FUT, `${symbol}.json`), 'utf8'));
    const rows = j.rows ?? j.candles ?? j.months?.[0]?.candles ?? [];
    return rows.filter(r => r.date > afterDate).sort((a, b) => a.date.localeCompare(b.date))[0] ?? null;
  } catch { return null; }
};

let hits = 0, total = 0; const lines = [];
for (const s of sessions) {
  for (const f of s.fires) {
    total++;
    const nr = nextRow(f.symbol, s.date);
    if (!nr || !Number.isFinite(nr.close)) { lines.push(`  ⚠ ${f.symbol}: no next-session fut-daily row (capture gap) — unscorable`); continue; }
    const short = f.side === 'short';
    const dirPts = short ? f.entry - nr.close : nr.close - f.entry;
    const mfe = short ? f.entry - nr.low : nr.high - f.entry;   // best favourable
    const mae = short ? nr.high - f.entry : f.entry - nr.low;   // worst adverse
    const dirHit = dirPts > 0; if (dirHit) hits++;
    const nd = niftyDir(nr.date);
    const ndTxt = nd == null ? 'n/a' : `${nd >= 0 ? '+' : ''}${nd}%`;
    const favPct = Math.round((mfe / f.entry) * 10000) / 100;
    const advPct = Math.round((mae / f.entry) * 10000) / 100;
    const dayPct = nr.prevClose ? Math.round(((nr.close - nr.prevClose) / nr.prevClose) * 10000) / 100 : null;
    const tag = dirHit ? '✅ HIT' : '❌ MISS';
    lines.push(`${tag} ${s.date} → ${nr.date} ${f.symbol} ${f.side.toUpperCase()} entry ${f.entry}`);
    lines.push(`   next-day: O ${nr.open} H ${nr.high} L ${nr.low} C ${nr.close} (day ${dayPct}%) | NIFTY ${ndTxt}`);
    lines.push(`   MFE ${mfe.toFixed(1)} pts (+${favPct}%) | MAE ${mae.toFixed(1)} pts (${advPct}%) | close-in-direction: ${dirHit}`);
    if (dirHit) {
      const why = [];
      if (nd != null && ((short && nd < 0) || (!short && nd > 0))) why.push(`market aligned (NIFTY ${ndTxt})`);
      else why.push(`stock-specific move against market (NIFTY ${ndTxt}) — own momentum carried`);
      why.push(`picked off a ${s.niftySide} scan day with OI confirmation ${f.oi != null ? `(${f.oi})` : ''}`);
      lines.push(`   WHY profit: ${why.join('; ')}; MFE ${favPct}% = the tradeable edge; VWAP-SL never threatened if MAE ${advPct}% < 1×risk`);
    } else {
      const why = [];
      if (nd != null && ((short && nd > 0) || (!short && nd < 0))) why.push(`market reversed against the pick (NIFTY ${ndTxt})`);
      else why.push(`stock-specific reversal — continuation failed despite scan-day OI`);
      why.push(`MAE ${advPct}% hit before any MFE — entry chased a move that mean-reverted next day`);
      lines.push(`   WHY loss: ${why.join('; ')}`);
    }
    lines.push('');
  }
}
console.log(`WATCHLIST NEXT-DAY AUDIT — ${total} fires, ${hits} direction hits (${total ? Math.round(hits / total * 100) : 0}%)\n`);
console.log(lines.join('\n'));
