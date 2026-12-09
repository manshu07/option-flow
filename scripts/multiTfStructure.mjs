#!/usr/bin/env node
// multiTfStructure.mjs — scan the full F&O universe for the multi-TF trend-build
// structure (owner screenshot 2026-12-09): lower TFs EMA/WMA bull + expanding fan,
// higher TF neutral/rising — the "trend ban raha hai" phase.
// Usage: node scripts/multiTfStructure.mjs [YYYY-MM-DD] [--min 5]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATE = process.argv[2] || new Date().toISOString().slice(0, 10);
const MIN = Number((process.argv.find(a => a.startsWith('--min')) || '--min5').replace('--min', '')) || 5;

const ema = (arr, n) => { const k = 2 / (n + 1); let e = arr[0]; return arr.map(v => (e = v * k + e * (1 - k))); };
const wma = (arr, n) => arr.map((_, i) => { const s = arr.slice(Math.max(0, i - n + 1), i + 1); const w = s.reduce((a, v, j) => a + v * (j + 1), 0); const d = (s.length * (s.length + 1)) / 2; return w / d; });

function tfScore(bars) { // bars: [{c}] — returns {bull, rise, spread} or null
  if (!bars || bars.length < 12) return null;
  const closes = bars.map(b => b.c ?? b.close);
  const e = ema(closes, 9), w = wma(closes, 9);
  const i = closes.length - 1;
  const bull = closes[i] > e[i] && e[i] > w[i];
  const rise = w[i] > w[Math.max(0, i - 3)];
  const spread = Math.abs(e[i] - w[i]);
  const spreadPrev = Math.abs(e[Math.max(0, i - 5)] - w[Math.max(0, i - 5)]);
  const expand = spread > spreadPrev;
  return { bull, rise, expand, green: bull && rise && expand };
}

function aggregate(candles) { // today's 1-min futures candles → TFs (epoch ms → IST minutes)
  const tfs = { '15m': [], '30m': [], '1H': [] };
  for (const b of candles) {
    const mins = ((Math.floor((b.at ?? b.time) / 60000) + 330) % 1440);
    if (!Number.isFinite(mins) || mins < 555 || mins > 930) continue;
    const bucket = mins - 555;
    const c = b.c ?? b.close;
    if (bucket % 15 === 0 || tfs['15m'].length === 0) tfs['15m'].push({ c });
    if (bucket % 30 === 0 || tfs['30m'].length === 0) tfs['30m'].push({ c });
    if (bucket % 60 === 0 || tfs['1H'].length === 0) tfs['1H'].push({ c });
  }
  return tfs;
}

const results = [];
const dir = path.join(root, 'server', 'data', 'dhan', DATE, 'futures');
for (const f of fs.readdirSync(dir)) {
  const sym = f.replace('.json', '');
  let mins = [];
  try {
    const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const m = d.months || (Array.isArray(d) ? d : []);
    mins = (Array.isArray(m) ? m[0]?.candles : m?.candles) || [];
  } catch { continue; }
  if (mins.length < 60) continue;
  const tfs = aggregate(mins);
  const scores = { '15m': tfScore(tfs['15m']), '30m': tfScore(tfs['30m']), '1H': tfScore(tfs['1H']) };

  let daily = [];
  try { const d = JSON.parse(fs.readFileSync(path.join(root, 'server', 'data', 'fut-daily', f), 'utf8')); daily = (Array.isArray(d) ? d : d.bars || d.rows || []).filter(b => (b.date || b.t) < DATE).slice(-40); } catch {}
  const dScore = tfScore(daily.map(b => ({ c: b.c ?? b.close })));

  const greens = Object.entries(scores).filter(([, s]) => s?.green).map(([k]) => k);
  const bulls = Object.entries(scores).filter(([, s]) => s?.bull).map(([k]) => k);
  const score = greens.length * 2 + bulls.length + (dScore?.bull ? 1 : 0);
  const structure = greens.length >= Number(MIN === 5 ? 3 : MIN - 2) && bulls.length === 3;
  results.push({ sym, score, greens: greens.join('+') || '-', bulls: bulls.join('+') || '-', daily: dScore ? (dScore.bull ? 'bull' : dScore.rise ? 'rising' : 'neutral') : 'n/a', structure, expand: Object.values(scores).filter(s => s?.expand).length, last: mins.at(-1)?.c ?? mins.at(-1)?.close });
}
results.sort((a, b) => b.score - a.score);
const hits = results.filter(r => r.structure);
console.log(`\n=== TREND-BUILD STRUCTURE (${DATE}) — ${hits.length}/${results.length} symbols ===\n`);
for (const r of hits.slice(0, 20)) {
  console.log(`${r.sym.padEnd(14)} score ${String(r.score).padStart(2)}  green[${r.greens}]  daily:${r.daily}  expanding ${r.expand}/3  last ${r.last}`);
}
console.log(`\n--- leaderboard (top 20 by score) ---`);
for (const r of results.slice(0, 20)) {
  console.log(`${r.sym.padEnd(14)} score ${String(r.score).padStart(2)}  green[${r.greens}]  bull[${r.bulls}]  daily:${r.daily}  exp ${r.expand}/3  last ${r.last}`);
}
