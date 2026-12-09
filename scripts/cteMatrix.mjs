#!/usr/bin/env node
// cteMatrix.mjs — port of the owner's CTE multi-TF table (screenshot 2026-12-09):
// per-symbol rows 5m/15m/30m/1H/Daily/Weekly/Monthly with columns
// EMA bull/bear, WMA bull/bear, Trend Strong/Neutral, Rise/Fall/Flat,
// Expanding/Stable/Compressing, Fan Opening/Parallel. 4H needs intraday
// history (archives) — reported as n/a, never guessed.
// Usage: node scripts/cteMatrix.mjs [YYYY-MM-DD] [SYMBOL]   (no SYMBOL = full universe)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATE = process.argv[2] || new Date().toISOString().slice(0, 10);
const ONLY = process.argv[3];

const ema = (arr, n) => { const k = 2 / (n + 1); let e = arr[0]; return arr.map(v => (e = v * k + e * (1 - k))); };
const wma = (arr, n) => arr.map((_, i) => { const s = arr.slice(Math.max(0, i - n + 1), i + 1); const w = s.reduce((a, v, j) => a + v * (j + 1), 0); const d = (s.length * (s.length + 1)) / 2; return w / d; });

// One row of the pine table from a close series.
function row(closes, n = 9) {
  if (!closes || closes.length < n + 6) return null;
  const e = ema(closes, n), w = wma(closes, n), i = closes.length - 1;
  const c = closes[i];
  const emaBull = c > e[i];
  const wmaBull = c > w[i];
  const spread = e[i] - w[i];
  const spreadAbs = Math.abs(spread), spreadPrev = Math.abs(e[i - 5] - w[i - 5]);
  const priceRange = Math.max(...closes.slice(-20)) - Math.min(...closes.slice(-20));
  const strong = spreadAbs > priceRange * 0.01; // MAs meaningfully separated
  const agree = emaBull === wmaBull;
  const trend = agree ? (strong ? (emaBull ? 'Strong Bull' : 'Strong Bear') : (emaBull ? 'Bull' : 'Bear')) : 'Neutral';
  const wPrev = w[i - 3];
  const slope = w[i] > wPrev * 1.0005 ? 'Rising' : w[i] < wPrev * 0.9995 ? 'Falling' : 'Flat';
  const exp = spreadAbs > spreadPrev * 1.02 ? 'Expanding' : spreadAbs < spreadPrev * 0.98 ? 'Compressing' : 'Stable';
  const fan = exp === 'Expanding' && agree ? 'Opening' : exp === 'Compressing' ? 'Parallel' : exp;
  const dir = emaBull ? 1 : -1;
  const green = agree && (trend.startsWith('Strong') || trend !== 'Neutral') && (slope === 'Rising' ? dir > 0 : slope === 'Falling' ? dir < 0 : false) && exp === 'Expanding' && fan === 'Opening';
  return { emaBull, wmaBull, trend, slope, exp, fan, green, dir };
}

function intradayCloses(candles) {
  const tfs = { '5m': [], '15m': [], '30m': [], '1H': [] };
  for (const b of candles) {
    const m = (Math.floor((b.at ?? b.time) / 60000) + 330) % 1440;
    if (!(m >= 555 && m <= 930)) continue;
    const k = m - 555, c = b.c ?? b.close;
    if (k % 5 === 0 || tfs['5m'].length === 0) tfs['5m'].push(c);
    if (k % 15 === 0 || tfs['15m'].length === 0) tfs['15m'].push(c);
    if (k % 30 === 0 || tfs['30m'].length === 0) tfs['30m'].push(c);
    if (k % 60 === 0 || tfs['1H'].length === 0) tfs['1H'].push(c);
  }
  return tfs;
}

function resample(bars, n) { // daily closes (numbers) or bar objects → n-session closes
  const out = [];
  for (let i = 0; i < bars.length; i += n) {
    const b = bars[i];
    out.push(typeof b === 'number' ? b : (b.close ?? b.c));
  }
  return out;
}

function analyze(sym, candles, dailyBars, pastCandles = []) {
  const intra = intradayCloses([...pastCandles, ...candles]); // past sessions seed the 30m/1H series
  const lastDaily = dailyBars.filter(b => (b.date || b.t) < DATE).map(b => b.close ?? b.c);
  const rows = {
    '5m': row(intra['5m']), '15m': row(intra['15m']), '30m': row(intra['30m']), '1H': row(intra['1H']),
    'Daily': row(lastDaily), 'Weekly': row(resample(lastDaily.slice(-250), 5)), 'Monthly': row(resample(lastDaily, 21)),
    '4H': null, // honest n/a — needs multi-day intraday history
  };
  const greens = Object.entries(rows).filter(([, r]) => r?.green).map(([k]) => k);
  const missing = Object.entries(rows).filter(([, r]) => r === null).map(([k]) => k);
  return { sym, rows, greens, greensCount: greens.length, missing };
}

const line = (r) => r ? `${r.emaBull ? 'Bull' : 'Bear'}|${r.wmaBull ? 'Bull' : 'Bear'}|${r.trend}|${r.slope}|${r.exp}|${r.fan}${r.green ? ' ✅' : ''}` : 'n/a';
const print = (a) => {
  console.log(`\n${a.sym} — green ${a.greensCount}/7 [${a.greens.join(', ') || '-'}]`);
  for (const tf of ['5m', '15m', '30m', '1H', '4H', 'Daily', 'Weekly', 'Monthly']) {
    console.log(`  ${tf.padEnd(8)} EMA|WMA|Trend|Slope|Spread|Fan = ${line(a.rows[tf])}`);
  }
};

if (ONLY) {
  const d = JSON.parse(fs.readFileSync(path.join(root, 'server', 'data', 'dhan', DATE, 'futures', `${ONLY}.json`), 'utf8'));
  const dd = JSON.parse(fs.readFileSync(path.join(root, 'server', 'data', 'fut-daily', `${ONLY}.json`), 'utf8'));
  print(analyze(ONLY, d.months?.[0]?.candles || [], Array.isArray(dd) ? dd : dd.bars || dd.rows || []));
} else {
  const MIN = Number(process.env.CTE_MIN_GREEN || 5);
  const PAST_DATES = ['2026-12-07', '2026-12-08']; // raw multi-session intraday where captured
  const out = [];
  const dir = path.join(root, 'server', 'data', 'dhan', DATE, 'futures');
  for (const f of fs.readdirSync(dir)) {
    const sym = f.replace('.json', '');
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const candles = d.months?.[0]?.candles || [];
      const dd = JSON.parse(fs.readFileSync(path.join(root, 'server', 'data', 'fut-daily', f), 'utf8'));
      const daily = Array.isArray(dd) ? dd : dd.bars || dd.rows || [];
      if (candles.length < 60 || daily.length < 60) continue;
      const past = [];
      for (const pd of PAST_DATES) {
        try {
          const p = JSON.parse(fs.readFileSync(path.join(root, 'server', 'data', 'dhan', pd, 'futures', f), 'utf8'));
          const pc = p.months?.[0]?.candles || [];
          if (pc.length) past.push(...pc.filter(b => String(b.at ?? '').length > 0));
        } catch {}
      }
      out.push(analyze(sym, candles, daily, past));
    } catch {}
  }
  out.sort((a, b) => b.greensCount - a.greensCount);
  const qual = out.filter(a => a.greensCount >= MIN);
  const maxPossible = Math.max(...out.map(a => 7 - a.missing.filter(m => m !== '4H').length), 0);
  console.log(`\n=== CTE MATRIX (${DATE}) — ${out.length} symbols; gate >=${MIN} green rows: ${qual.length} QUALIFY ===`);
  console.log(qual.map(a => `${a.sym} ${a.greensCount}/7 [${a.greens.join(',')}]`).join('\n') || `(none — best ${out[0]?.greensCount}/7)`);
  console.log(`\n--- leaderboard (top 15) ---`);
  for (const a of out.slice(0, 15)) console.log(`${a.sym.padEnd(14)} ${a.greensCount}/7  [${a.greens.join(',') || '-'}]${a.missing.length ? `  missing rows: ${a.missing.join(',')}` : ''}`);
  const shortData = out.filter(a => a.missing.some(m => ['30m', '1H'].includes(m)));
  console.log(`\n⚠ ${shortData.length}/${out.length} symbols can NOT reach ${MIN} green rows: 30m/1H history incomplete (raw past sessions missing — archive backfill needed for full gate)`);
}
