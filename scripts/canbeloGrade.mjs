// canbeloGrade.mjs — grade the CanBELo filter set on CAPTURED futures candles
// (Dec-1/2 dirs carry WS-tick volume; zero network, zero hangs).
import { readFileSync, existsSync } from 'node:fs';

const DATES = ['2026-12-01', '2026-12-02'];
const RR = 2;

const ema = (arr, n) => { const k = 2 / (n + 1); const out = []; let e = arr[0]; arr.forEach((v, i) => { e = i ? v * k + e * (1 - k) : v; out.push(e); }); return out; };
const rsi = (closes, n = 14) => { const out = Array(n).fill(null); let g = 0, l = 0; for (let i = 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; const up = Math.max(0, d), dn = Math.max(0, -d); if (i <= n) { g += up; l += dn; if (i === n) { g /= n; l /= n; out[i] = 100 - 100 / (1 + g / (l || 1e-9)); } } else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; out[i] = 100 - 100 / (1 + g / (l || 1e-9)); } } return out; };
const cci = (bars, n = 20) => { const out = []; for (let i = 0; i < bars.length; i++) { if (i < n - 1) { out.push(null); continue; } const w = bars.slice(i - n + 1, i + 1).map(b => (b.high + b.low + b.close) / 3); const ma = w.reduce((a, b) => a + b, 0) / n; const md = w.reduce((a, x) => a + Math.abs(x - ma), 0) / n; out.push(md ? (w.at(-1) - ma) / (0.015 * md) : null); } return out; };
function adx(bars, n = 14) { const out = Array(n).fill(null); let tr = 0, pS = 0, mS = 0, adxV = null; for (let i = 1; i < bars.length; i++) { const b = bars[i], p = bars[i - 1]; const t = Math.max(b.high - p.high, Math.abs(b.high - p.low), Math.abs(b.low - p.close)); const up = b.high - p.high, dn = p.low - b.low; const sI = up > dn && up > 0 ? up : 0; const dI = dn > up && dn > 0 ? dn : 0; if (i <= n) { tr += t; pS += sI; mS += dI; if (i === n) { pS /= n; mS /= n; tr /= n; } } else { tr = tr - tr / n + t; pS = pS - pS / n + sI; mS = mS - mS / n + dI; } if (i >= n) { const dx = 100 * Math.abs(pS - mS) / ((pS + mS) || 1e-9); adxV = adxV == null ? dx : (adxV * (n - 1) + dx) / n; out[i] = adxV; } } return out; }
function mfi(bars, n = 14) { const out = Array(n).fill(null); let pos = 0, neg = 0; const tp = bars.map(b => (b.high + b.low + b.close) / 3); for (let i = 1; i < bars.length; i++) { const mf = tp[i] * (bars[i].volume || 0); if (i <= n) { if (tp[i] > tp[i - 1]) pos += mf; else neg += mf; if (i === n) out[i] = 100 - 100 / (1 + pos / (neg || 1e-9)); } else { if (tp[i] > tp[i - 1]) { pos += mf; neg -= mf; } else { neg += mf; pos -= mf; } pos = Math.max(0, pos); neg = Math.max(0, neg); out[i] = 100 - 100 / (1 + pos / (neg || 1e-9)); } } return out; }
function psar(bars, step = 0.02, max = 0.2) { const out = []; let up = true, af = step, s = bars[0].low, ep = bars[0].high; for (let i = 1; i < bars.length; i++) { s = s + af * (ep - s); if (up) { if (bars[i].low < s) { up = false; s = ep; ep = bars[i].low; af = step; } else if (bars[i].high > ep) { ep = bars[i].high; af = Math.min(max, af + step); } } else { if (bars[i].high > s) { up = true; s = ep; ep = bars[i].high; af = step; } else if (bars[i].low < ep) { ep = bars[i].low; af = Math.min(max, af + step); } } out.push({ sar: s, up }); } return out; }

function to15m(candles) {
  const out = [];
  for (const c of candles) {
    const ist = new Date(c.at + 19_800_000);
    const hh = String(ist.getUTCHours()).padStart(2, '0'), mm = String(ist.getUTCMinutes()).padStart(2, '0');
    const bucket = `${hh}${Math.floor(Number(mm) / 5) * 5}`.padStart(4, `0`);
    const b = out.at(-1);
    const gap = b && c.at - b.at > 5 * 60_000;
    if (!b || b.key !== bucket || gap) out.push({ key: bucket, sessionStart: !out.length || gap, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume ?? 0 });
    else { b.high = Math.max(b.high, c.high); b.low = Math.min(b.low, c.low); b.close = c.close; b.volume += c.volume ?? 0; }
  }
  return out;
}

let fires = 0, win30 = 0;
const fwd30All = [], fwd30Fire = [];
const perFilter = {};
const symsDone = [];

for (const date of DATES) {
  const dir = `server/data/dhan/${date}/futures`;
  if (!existsSync(dir)) { console.log(`${date}: no futures dir`); continue; }
  for (const f of readdirSync(dir)) {
    const sym = f.replace('.json', '');
    let candles = [];
    try {
      const j = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
      for (const m of j.months ?? []) for (const c of m.candles ?? []) {
        const ist = new Date(c.at + 19_800_000);
        const hm = `${String(ist.getUTCHours()).padStart(2, '0')}:${String(ist.getUTCMinutes()).padStart(2, '0')}`;
        if (hm >= '09:15' && hm <= '15:29' && c.close > 0) candles.push(c);
      }
    } catch { continue; }
    candles.sort((a, b) => a.at - b.at);
    const bars = to15m(candles);
    if (bars.length < 25) continue;
    symsDone.push(`${sym}@${date}:${bars.length}`);
    const closes = bars.map(b => b.close);
    const e12 = ema(closes, 12), e26 = ema(closes, 26);
    const macd = closes.map((_, i) => e12[i] - e26[i]);
    const sig = ema(macd, 9);
    const r14 = rsi(closes, 14);
    const c20 = cci(bars, 20);
    const a14 = adx(bars, 14);
    const mf14 = mfi(bars, 14);
    const sar = psar(bars);
    const vAvg = bars.map((_, i) => { const w = bars.slice(Math.max(0, i - 20), i + 1).map(b => b.volume || 0); return w.reduce((a, b) => a + b, 0) / w.length; });
    for (let i = 20; i < bars.length - 4; i++) {
      const fwd30 = (closes[Math.min(i + 2, bars.length - 1)] - closes[i]) / closes[i] * 100;
      fwd30All.push(fwd30);
      const hourly = (closes[i] - closes[Math.max(0, i - 4)]) / closes[Math.max(0, i - 4)] * 100;
      let sessOpen = bars[0].open;
      for (let k = 0; k <= i; k++) if (bars[k].sessionStart) sessOpen = bars[k].open;
      const daily = (closes[i] - sessOpen) / sessOpen * 100;
      const recentFlip = sar.slice(Math.max(0, i - 3), i + 1).some(x => x.up) && bars[i].close > sar[i].sar;
      const f = {
        rvol: (bars[i].volume || 0) > 1.05 * (vAvg[i] || 1e-9),
        macd: macd[i] > sig[i] && (macd[i] - sig[i]) >= (macd[i - 1] - sig[i - 1]),
        psar: recentFlip,
        cci: (c20[i] ?? -999) > 90,
        rsi: (r14[i] ?? 0) > 50 && (r14[i] ?? 0) >= (r14[i - 1] ?? 0),
        adx: (a14[i] ?? 0) >= 15 && (a14[i] ?? 0) <= 30,
        mfi: (mf14[i] ?? 0) > 50,
        dayCap: daily < 9.5,
        hrCap: hourly < 10,
      };
      for (const [k, v] of Object.entries(f)) {
        perFilter[k] = perFilter[k] ?? { total: 0, trueN: 0, trueR: 0 };
        perFilter[k].total++;
        if (v) { perFilter[k].trueN++; perFilter[k].trueR += fwd30; }
      }
      if (Object.values(f).every(Boolean)) {
        fires++; fwd30Fire.push(fwd30);
        if (fwd30 > 0) win30++;
      }
    }
  }
}

import { readdirSync } from 'node:fs';
const avg = a => a.length ? (a.reduce((x, y) => x + y, 0) / a.length).toFixed(3) : '0';
const pos = a => a.length ? Math.round(100 * a.filter(x => x > 0).length / a.length) : 0;
console.log(`symbols graded: ${symsDone.length} · bars: ${fwd30All.length}`);
console.log(`baseline fwd30 avg ${avg(fwd30All)}% · positive ${pos(fwd30All)}%`);
console.log(`ALL-9-filters fires: ${fires} · fwd30 avg ${avg(fwd30Fire)}% · positive ${pos(fwd30Fire)}% · win30 ${fires ? Math.round(100 * win30 / fires) : 0}%`);
console.log('per-filter (true-rate · avg fwd30 when true):');
for (const [k, v] of Object.entries(perFilter)) console.log(`  ${k}: ${v.trueN}/${v.total} (${Math.round(100 * v.trueN / v.total)}%) · ${v.trueN ? (v.trueR / v.trueN).toFixed(3) : '0'}%`);
console.log('Graded on captured futures candles (WS-tick volume) — nothing wired live.');
