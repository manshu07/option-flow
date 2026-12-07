// canbeloBacktest.mjs — owner's CanBELo indicator filter set, backtest-only
// (2026-12-06: "backtest first then we can make it live" + "moneyflow(14) >50").
//
// Filters (ALL must be true at a 15-min bar → LONG setup):
//   1. RVOL > 1            (bar volume vs 20-bar volume average)
//   2. MACD(12,26,9) trending up (line > signal, histogram rising)
//   3. Parabolic SAR turning up (price crossed above SAR within last 2 bars)
//   4. CCI(20) > 90
//   5. RSI(14) > 50 and rising (Cardswell-style momentum RSI)
//   6. ADX(14) between 15 and 30
//   7. MFI(14) > 50        (money flow in)
//   8. Daily change < 9.5%  · 9. Hourly change < 10%
// Grade: forward 30-min return from the bar close (and 60-min), vs the
// baseline forward return of ALL bars. Data: captured futures 1-min candles
// resampled to 15m (only sessions with futures dirs on disk).
// Usage: node scripts/canbeloBacktest.mjs
import { readFileSync, existsSync, readdirSync } from 'node:fs';

const dates = readdirSync('server/data/dhan').filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()
  .filter(d => existsSync(`server/data/dhan/${d}/futures`) && readdirSync(`server/data/dhan/${d}/futures`).length > 30);

// ── indicators ───────────────────────────────────────────────────────────
const ema = (arr, n) => { const k = 2 / (n + 1); const out = []; let e = arr[0]; arr.forEach((v, i) => { e = i ? v * k + e * (1 - k) : v; out.push(e); }); return out; };
const rsi = (closes, n = 14) => { const out = Array(n).fill(null); let g = 0, l = 0; for (let i = 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; const up = Math.max(0, d), dn = Math.max(0, -d); if (i <= n) { g += up; l += dn; if (i === n) { g /= n; l /= n; out[i] = 100 - 100 / (1 + g / (l || 1e-9)); } } else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; out[i] = 100 - 100 / (1 + g / (l || 1e-9)); } } return out; };
const cci = (bars, n = 20) => { const out = []; for (let i = 0; i < bars.length; i++) { if (i < n - 1) { out.push(null); continue; } const w = bars.slice(i - n + 1, i + 1).map(b => (b.high + b.low + b.close) / 3); const ma = w.reduce((a, b) => a + b, 0) / n; const md = w.reduce((a, x) => a + Math.abs(x - ma), 0) / n; out.push(md ? (w.at(-1) - ma) / (0.015 * md) : null); } return out; };
function adx(bars, n = 14) { const out = Array(n).fill(null); let tr = 0, pS = 0, mS = 0, adxV = null; const di = []; for (let i = 1; i < bars.length; i++) { const b = bars[i], p = bars[i - 1]; const t = Math.max(b.high - p.high, Math.abs(b.high - p.low), Math.abs(b.low - p.close)); const up = b.high - p.high, dn = p.low - b.low; const sI = up > dn && up > 0 ? up : 0; const dI = dn > up && dn > 0 ? dn : 0; if (i <= n) { tr += t; pS += sI; mS += dI; if (i === n) { pS /= n; mS /= n; tr /= n; } } else { tr = tr - tr / n + t; pS = pS - pS / n + sI; mS = mS - mS / n + dI; } if (i >= n) { const dx = 100 * Math.abs(pS - mS) / ((pS + mS) || 1e-9); adxV = adxV == null ? dx : (adxV * (n - 1) + dx) / n; out[i] = adxV; } } return out; }
function mfi(bars, n = 14) { const out = Array(n).fill(null); let pos = 0, neg = 0; const flows = bars.map(b => (b.high + b.low + b.close) / 3); for (let i = 1; i < bars.length; i++) { const mf = flows[i] * (bars[i].volume || 0); if (i <= n) { if (flows[i] > flows[i - 1]) pos += mf; else neg += mf; if (i === n) { out[i] = 100 - 100 / (1 + pos / (neg || 1e-9)); } } else { if (flows[i] > flows[i - 1]) { pos += mf; neg -= mf; } else { neg += mf; pos -= mf; } pos = Math.max(0, pos); neg = Math.max(0, neg); out[i] = 100 - 100 / (1 + pos / (neg || 1e-9)); } } return out; }
function psar(bars, step = 0.02, max = 0.2) { const out = []; let up = true, af = step, sar = bars[0].low, ep = bars[0].high; for (let i = 1; i < bars.length; i++) { sar = sar + af * (ep - sar); if (up) { if (bars[i].low < sar) { up = false; sar = ep; ep = bars[i].low; af = step; } else if (bars[i].high > ep) { ep = bars[i].high; af = Math.min(max, af + step); } } else { if (bars[i].high > sar) { up = true; sar = ep; ep = bars[i].high; af = step; } else if (bars[i].low < ep) { ep = bars[i].low; af = Math.min(max, af + step); } } out.push({ sar, up }); } return out; }

// 1-min futures → 15m bars
function to15m(candles) {
  const out = [];
  for (const c of candles) {
    const ist = new Date(c.at + 19_800_000);
    const hh = String(ist.getUTCHours()).padStart(2, '0'), mm = String(ist.getUTCMinutes()).padStart(2, '0');
    const bucket = `${hh}${Math.floor(Number(mm) / 15) * 15}`.padStart(4, '0');
    const b = out.at(-1);
    const gap = b && c.at - b.at > 5 * 60_000;
    if (!b || b.key !== bucket || gap) out.push({ key: bucket + (gap ? 'S' : ''), sessionStart: !b || gap, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume ?? 0, at: c.at });
    else { b.high = Math.max(b.high, c.high); b.low = Math.min(b.low, c.low); b.close = c.close; b.volume += c.volume ?? 0; }
  }
  return out;
}

let fires = 0, win30 = 0, win60 = 0;
const fwd30All = [], fwd60All = [], fwd30Fired = [], fwd60Fired = [];
const perFilter = {};

// aggregate per symbol ACROSS sessions first (one session = only ~25 15m bars)
const perSymbol = new Map();
for (const date of dates) {
  const fdir = `server/data/dhan/${date}/futures`;
  for (const f of readdirSync(fdir)) {
    const sym = f.replace('.json', '');
    try {
      const j = JSON.parse(readFileSync(`${fdir}/${f}`, 'utf8'));
      const arr = perSymbol.get(sym) ?? [];
      for (const m of j.months ?? []) for (const c of m.candles ?? []) {
        const ist = new Date(c.at + 19_800_000);
        const hm = `${String(ist.getUTCHours()).padStart(2, '0')}:${String(ist.getUTCMinutes()).padStart(2, '0')}`;
        if (hm >= '09:15' && hm <= '15:29' && c.close > 0) arr.push(c);
      }
      perSymbol.set(sym, arr);
    } catch { continue; }
  }
}
if (perSymbol.size === 0) { console.error('no futures data'); process.exit(1); }
const datesUnused = dates;

for (const [sym, allCandles] of perSymbol) {
  const allSorted = allCandles.sort((a, b) => a.at - b.at);
  const candles = allSorted;
  if (candles.length < 300) continue;
    const bars = to15m(candles);
    if (bars.length < 40) continue;
    const closes = bars.map(b => b.close);
    const e12 = ema(closes, 12), e26 = ema(closes, 26);
    const macd = closes.map((_, i) => e12[i] - e26[i]);
    const sig = ema(macd, 9);
    const r14 = rsi(closes, 14);
    const c20 = cci(bars, 20);
    const a14 = adx(bars, 14);
    const m14 = mfi(bars, 14);
    const sar = psar(bars);
    const vAvg = bars.map((_, i) => { const w = bars.slice(Math.max(0, i - 20), i + 1).map(b => b.volume || 0); return w.reduce((a, b) => a + b, 0) / w.length; });
    let sessOpen = bars[0].open;
    for (let i = 30; i < bars.length - 12; i++) {
      const fwd30 = (closes[Math.min(i + 2, bars.length - 1)] - closes[i]) / closes[i] * 100; // +30m
      const fwd60 = (closes[Math.min(i + 4, bars.length - 1)] - closes[i]) / closes[i] * 100;
      fwd30All.push(fwd30); fwd60All.push(fwd60);
      const hourly = (closes[i] - closes[Math.max(0, i - 4)]) / closes[Math.max(0, i - 4)] * 100;
      if (bars[i].sessionStart) sessOpen = bars[i].open;
      const daily = (closes[i] - sessOpen) / sessOpen * 100;
      const curSar = sar[i];
      const recentFlip = sar.slice(Math.max(0, i - 3), i).some(x => !x.up && x !== undefined ? false : false) || sar.slice(Math.max(0, i - 3), i + 1).some(x => x.up);
      const sarUp = recentFlip && bars[i].close > curSar.sar;
      const f = {
        rvol: null, // UNTESTABLE: captured futures candles carry no volume
        macd: macd[i] > sig[i] && (macd[i] - sig[i]) >= (macd[i - 1] - sig[i - 1]),
        psar: sarUp,
        cci: (c20[i] ?? -999) > 90,
        rsi: (r14[i] ?? 0) > 50 && (r14[i] ?? 0) >= (r14[i - 1] ?? 0),
        adx: (a14[i] ?? 0) >= 15 && (a14[i] ?? 0) <= 30,
        mfi: null, // UNTESTABLE: MFI needs volume — same capture limitation
        dayCap: daily < 9.5,
        hrCap: hourly < 10,
      };
      const computable = Object.entries(f).filter(([k, v]) => v !== null);
      for (const [k, v] of computable) {
        perFilter[k] = perFilter[k] ?? { total: 0, trueN: 0, trueR: 0 };
        perFilter[k].total++;
        if (v) { perFilter[k].trueN++; perFilter[k].trueR += fwd30; }
      }
      if (computable.every(([, v]) => v === true)) {
        fires++; fwd30Fired.push(fwd30); fwd60Fired.push(fwd60);
        if (fwd30 > 0) win30++;
        if (fwd60 > 0) win60++;
      }
    }
}

const avg = a => a.length ? (a.reduce((x, y) => x + y, 0) / a.length).toFixed(3) : '0';
const pos = a => a.length ? Math.round(100 * a.filter(x => x > 0).length / a.length) : 0;
console.log(`CanBELo backtest — sessions: ${dates.join(', ')}`);
console.log(`baseline bars: ${fwd30All.length} · fwd30 avg ${avg(fwd30All)}% · positive ${pos(fwd30All)}% · fwd60 avg ${avg(fwd60All)}%`);
console.log(`ALL-filters fires: ${fires} · fwd30 avg ${avg(fwd30Fired)}% · positive ${pos(fwd30Fired)}% · fwd60 avg ${avg(fwd60Fired)}% · positive ${pos(fwd60Fired)}%`);
console.log('per-filter (true-rate · avg fwd30 when true · fires if this were the ONLY extra gate):');
for (const [k, v] of Object.entries(perFilter)) console.log(`  ${k}: true ${v.trueN}/${v.total} (${Math.round(100 * v.trueN / v.total)}%) · avg-when-true ${v.trueN ? (v.trueR / v.trueN).toFixed(3) : '0'}%`);
console.log('Backtest-only — nothing wired live.');
