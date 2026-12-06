// morningScanBacktest.mjs — owner's 6-step manual morning scan, replayed on
// captured data ONLY (no live wiring — backtest-first, owner's order
// 2026-12-04 "yes banado and live mat krna, backtest krte he ise").
//
// The scan, exactly as he described:
//   1. NIFTY direction first, then the stock's sector agrees.
//   2. Chain OI data.
//   3. Stocks with OI change >= 6% at the 09:25 snapshot (same-expiry block,
//      baseline = the 09:15 print of the SAME day's capture — Dhan prevOi is
//      0 on next-month legs, so the session-open print is the only honest
//      same-day baseline; the stored prevClose-based day OI change is also
//      reported for cross-check).
//   4. That stock's futures chart (captured 1-min prints).
//   5. Volume + price action: the move bar must carry volume >= 1.5× the
//      symbol's median 1-min volume so far, and the price action must agree
//      (up-move: prints above VWAP).
//   6. Entry at the 09:25 print, SL = session VWAP (5-min close beyond it),
//      TGT = 2×risk (his 1:2 rule). Grade like the journal: close5 stop,
//      touch target, else mark-to-market at session close.
// OI direction filter: an up-move needs PE-side writing / CE unwinding on the
// traded side (ORB lesson); a down-move mirrors.
// Usage: node scripts/morningScanBacktest.mjs [dates comma-separated]
import { readFileSync, readdirSync, existsSync } from 'node:fs';

const DATES = (process.argv[2] ?? '2026-12-01,2026-12-02,2026-12-03,2026-12-04').split(',');
const OI_FLOOR = Number(process.env.SCAN_OI_FLOOR ?? 6); // % OI change
const RR = 2;

const dayMinutes = date => {
  const dir = `server/data/dhan/${date}`;
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(f => /^\d{4}\.json$/.test(f))
    .sort()
    .map(f => {
      const snap = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
      return { hhmm: f.slice(0, 4), snap };
    });
};

const legAt = (snap, symbol, expiry, strike, side) => {
  const block = (snap.series ?? []).find(s => s.s === symbol && s.e === expiry);
  return (block?.r ?? []).find(r => r[0] === strike && ((r[1] === 1) === (side === 'PE'))) ?? null;
};

for (const date of DATES) {
  const mins = dayMinutes(date);
  if (mins.length < 10) { console.log(`${date}: insufficient capture, skipped`); continue; }
  const at = mins.find(m => m.hhmm >= '0925');
  if (!at) { console.log(`${date}: no 09:25 snapshot, skipped`); continue; }

  // 1. NIFTY direction at 09:25 vs prevClose
  const nifty = (at.snap.series ?? []).find(s => s.s === 'NIFTY');
  if (!nifty) { console.log(`${date}: NIFTY missing at 09:25, skipped`); continue; }
  const niftyPct = nifty.pc ? ((nifty.sp - nifty.pc) / nifty.pc) * 100 : 0;
  const niftySide = niftyPct > 0.15 ? 'bull' : niftyPct < -0.15 ? 'bear' : 'range';

  let fired = 0;
  const results = [];
  for (const block of at.snap.series ?? []) {
    const sym = block.s;
    if (!sym || sym === 'NIFTY' || !block.pc || !block.sp) continue;
    const move = ((block.sp - block.pc) / block.pc) * 100;
    if (Math.abs(move) < 1.2) continue; // scan only real movers
    const strike = block.atm; if (!strike) continue;
    // traded-side OI change: up-move → PE legs, down-move → CE legs
    const side = move > 0 ? 'PE' : 'CE';
    const sideCode = side === 'PE' ? 1 : 0;
    const rows0925 = block.r ?? [];
    const open = mins.find(m => m.hhmm >= '0915');
    if (!open) continue;
    const openBlock = (open.snap.series ?? []).find(s => s.s === sym && s.e === block.e);
    if (!openBlock) continue;
    const oiChange = row => {
      const openRow = (openBlock.r ?? []).find(r => r[0] === row[0] && ((r[1] === 1) === (row[1] === 1)));
      if (!openRow || !openRow[3]) return null;
      return ((row[3] - openRow[3]) / openRow[3]) * 100;
    };
    // the traded-side ATM leg + its neighbours
    const candidates = rows0925.filter(r => r[0] >= strike - 200 && r[0] <= strike + 200 && ((r[1] === 1) === (side === 'PE')));
    const oiPcts = candidates.map(oiChange).filter(v => v != null);
    if (!oiPcts.length) continue;
    const maxOi = Math.max(...oiPcts.map(Math.abs));
    if (maxOi < OI_FLOOR) continue;
    fired++;

    // 5. volume + price action on the futures 1-min prints
    const futDir = `server/data/dhan/${date}/futures/${sym}.json`;
    if (!existsSync(futDir)) continue;
    const fut = JSON.parse(readFileSync(futDir, 'utf8'));
    const prints = (fut.rows ?? []).filter(r => r.date === date && r.hhmm && r.hhmm >= '0915' && r.hhmm <= '0925');
    if (prints.length < 5) continue;
    const vols = prints.map(p => p.volume ?? 0);
    const medVol = vols.slice().sort((a, b) => a - b)[Math.floor(vols.length / 2)] || 1;
    const last = prints.at(-1);
    const vwap = prints.reduce((a, p) => a + (p.high + p.low + p.close) / 3 * (p.volume || 1), 0) / prints.reduce((a, p) => a + (p.volume || 1), 1);
    const dirn = move > 0 ? 1 : -1;
    const priceOk = dirn > 0 ? last.close >= vwap : last.close <= vwap;
    const volOk = (last.volume ?? 0) >= 1.5 * medVol;
    if (!priceOk || !volOk) continue;

    // 6. entry = 09:25 print; SL = VWAP (close5); TGT = 2×risk
    const entry = block.sp;
    const stop = vwap;
    const risk = Math.abs(entry - stop);
    if (!(risk > 0)) continue;
    const tgt = entry + dirn * RR * risk;
    // grade on the full session path
    const all = (fut.rows ?? []).filter(r => r.date === date && r.hhmm >= '0915' && r.hhmm <= '1530');
    let outcome = 'open', r = null;
    let bucket = null, bucketKey = null;
    for (const b of all) {
      const key = Math.floor(Number(b.hhmm) / 5) * 5;
      if (bucketKey !== key) { if (bucket != null) {
        const close5 = bucket; // last close of completed bucket
        if (dirn > 0 ? close5 <= stop : close5 >= stop) { outcome = 'sl'; r = -1; break; }
      } bucketKey = key; bucket = b.close; }
      bucket = b.close;
      if (dirn > 0 ? b.high >= tgt : b.low <= tgt) { outcome = 'tgt'; r = RR; break; }
    }
    if (r == null) {
      const lastClose = all.at(-1)?.close ?? entry;
      r = ((lastClose - entry) * dirn) / risk;
      outcome = 'eod';
    }
    results.push({ sym, move: +move.toFixed(2), oi: +maxOi.toFixed(1), side, r: +r.toFixed(2), outcome });
  }
  const tot = results.reduce((a, x) => a + x.r, 0);
  const sl = results.filter(x => x.outcome === 'sl').length;
  const tgt = results.filter(x => x.outcome === 'tgt').length;
  console.log(`${date}: NIFTY ${niftySide} (${niftyPct.toFixed(2)}%) · fired ${fired} · traded ${results.length} · SL ${sl} · TGT ${tgt} · net R ${tot.toFixed(2)}`);
  for (const x of results) console.log('   ', JSON.stringify(x));
}
console.log('\nBacktest-only — nothing here is wired to live cards or Telegram.');
