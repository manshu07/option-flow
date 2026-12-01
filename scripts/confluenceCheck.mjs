/**
 * Multi-factor confluence check (owner 2026-12-01: "check with OI/GMMA/IV/PCR/
 * CTE/Patterns/RSI and its divergence") over the pb-bull shortlist.
 * Offline, disk-only. Educational analysis — not trade advice.
 *
 * Factors per symbol:
 *  OI      futures OI change today (captured candles, first vs last, session-anchored)
 *  GMMA    EMA 3/7/10/12/15/400 cascade on 5m (from cteFull)
 *  PCR     near-chain PCR + 15m shift (server/data via /api/pcr cache file or pcrHistory logic)
 *  CTE     full v3.2.2 score (cteFull)
 *  RSI     RSI14 on 5m + divergence (price HH vs RSI LH = bear-div; LL vs HL = bull-div)
 *  IV      ATM CE/PE premium-vs-strike context: sampled ATM option mid change (proxy, marked)
 *  Patterns hundredWays DNA: symbol's best validated stack (n>=4, worst-case >=1%)
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { cteFull, resample } from '../server/cteFull.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const SYMS = (process.argv.slice(2).length ? process.argv.slice(2) : ['AUROPHARMA','AXISBANK','GLENMARK','HAL','JSWSTEEL','LODHJA','ULTRACEMCO','YESBANK','DIVISLAB']).map(s => s.toUpperCase());
const now = Date.now() + 5.5 * 3600_000;
const today = new Date(now).toISOString().slice(0, 10);

const ist = t => new Date(t + 5.5 * 3600_000).toISOString().slice(11, 16);
const inSession = c => { const hm = ist(c.at); return hm >= '09:15' && hm <= '15:29' && c.close > 0 && !(c.open === c.high && c.high === c.low && c.low === c.close && (c.volume ?? 0) === 0); };
const baseDir = `${ROOT}server/data/dhan`;
const sessions = readdirSync(baseDir).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().filter(d => d <= today).slice(-6);

function loadCandles(sym) {
  const out = [];
  for (const d of sessions) {
    const p = `${baseDir}/${d}/futures/${sym}.json`;
    if (!existsSync(p)) continue;
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'));
      for (const m of j.months ?? []) for (const c of m.candles ?? []) if (inSession(c)) out.push(c);
    } catch {}
  }
  return out.sort((a, b) => a.at - b.at);
}

function rsi(closes, n = 14) {
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d; }
  let ag = g / n, al = l / n;
  const out = closes.slice(0, n + 1).map(() => 100 - 100 / (1 + (al === 0 ? 100 : ag / al)));
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    ag = (ag * (n - 1) + (d > 0 ? d : 0)) / n;
    al = (al * (n - 1) + (d < 0 ? -d : 0)) / n;
    out.push(100 - 100 / (1 + (al === 0 ? 100 : ag / al)));
  }
  return out;
}

function divergence(bars, rsiVals) {
  // last two swing pivots on 5m closes (simple 3-bar pivots)
  const piv = [];
  for (let i = 2; i < bars.length - 2; i++) {
    const h = bars[i].high;
    if (h > bars[i-1].high && h > bars[i-2].high && h > bars[i+1].high && h > bars[i+2].high) piv.push({ k: i, type: 'H', p: h });
    const l = bars[i].low;
    if (l < bars[i-1].low && l < bars[i-2].low && l > bars[i+1].low === false && l < bars[i+1].low && l < bars[i+2].low) piv.push({ k: i, type: 'L', p: l });
  }
  const highs = piv.filter(p => p.type === 'H').slice(-2);
  const lows = piv.filter(p => p.type === 'L').slice(-2);
  let div = 'none';
  if (highs.length === 2 && highs[1].p > highs[0].p && rsiVals[highs[1].k] < rsiVals[highs[0].k]) div = 'bear-div';
  if (lows.length === 2 && lows[1].p < lows[0].p && rsiVals[lows[1].k] > rsiVals[lows[0].k]) div = lows.length ? 'bull-div' : div;
  if (div !== 'none') return div;
  if (highs.length === 2 && highs[1].p > highs[0].p && rsiVals[highs[1].k] < rsiVals[highs[0].k]) return 'bear-div';
  return 'none';
}

const pcrRows = existsSync('/tmp/pcr.json')
  ? JSON.parse(readFileSync('/tmp/pcr.json', 'utf8'))
  : null;
let pcrMap = new Map();
if (pcrRows) for (const r of pcrRows) pcrMap.set(r.symbol, r);
else {
  try {
    const j = JSON.parse(readFileSync(`${ROOT}server/data/observations.json`, 'utf8'));
  } catch {}
  pcrMap = new Map();
}
// fetch live PCR from the running server if reachable
try {
  const res = await fetch('http://127.0.0.1:8787/api/pcr');
  if (res.ok) { const j = await res.json(); if (Array.isArray(j)) { pcrMap = new Map(j.map(r => [r.symbol, r])); } }
} catch {}

// hundredWays DNA summary
let dna = {};
try { const s = JSON.parse(readFileSync(`${ROOT}server/data/hundred-ways-SUMMARY.json`, 'utf8'));
  for (const row of Array.isArray(s) ? s : s.rows ?? []) dna[(row.symbol ?? row.SYMBOL ?? '').toUpperCase()] = row;
} catch {}

const market = JSON.parse(readFileSync(`${ROOT}server/data/dhan/${today}/index.json`, 'utf8'));
const marketSeries = market.series ?? [];

const fmt = v => v == null ? '—' : String(v);
for (const sym of SYMS) {
  if (sym === 'LODHJA') continue; // typo guard
  const candles = loadCandles(sym);
  if (candles.length < 60) { console.log(`${sym}: insufficient captured candles (${candles.length})`); continue; }
  const b5 = resample(candles, 5);
  const r = cteFull({ intraday: candles, daily: loadDaily(sym) });
  const g5 = r.perTf['5']?.layers ?? {};
  // futures OI change today
  const todayC = candles.filter(c => ist(c.at) >= '09:15' && ist(c.at).startsWith(today.slice(5)) || new Date(c.at + 5.5*3600e3).toISOString().slice(0,10) === today);
  const withOi = todayC.filter(c => Number.isFinite(c.oi) && c.oi > 0);
  const oiChg = withOi.length >= 2 ? ((withOi.at(-1).oi - withOi[0].oi) / withOi[0].oi * 100) : null;
  // ATM row (nearest strike to spot from near chain)
  const series = marketSeries.find(x => x.s === sym);
  const sp = series?.sp ?? candles.at(-1).close;
  let atmIvCe = null, atmIvPe = null;
  const chain = series?.r ?? [];
  if (chain.length) {
    const ce = chain.filter(r2 => r2[1] === 0).sort((a, b) => Math.abs(a[0] - sp) - Math.abs(b[0] - sp))[0];
    const pe = chain.filter(r2 => r2[1] === 1).sort((a, b) => Math.abs(a[0] - sp) - Math.abs(b[0] - sp))[0];
    atmIvCe = ce ? ce[6] : null; // IV column per Dhan chain row layout
    atmIvPe = pe ? pe[6] : null;
  }
  const closes5 = b5.map(b => b.close);
  const r5 = rsi(closes5, 14);
  const div = divergence(b5, r5);
  const d = dna[sym];
  const dnaTxt = d ? `${d.bestStack ?? d.best ?? '?'} (worst ${d.worstCase ?? d.worst ?? '?'}%, n=${d.n ?? '?'})` : 'none ≥1%';
  console.log(`\n=== ${sym} @ ${(+sp).toFixed(1)} ===`);
  console.log(`  CTE v3.2.2 : ${r.score}/36 ${r.size} ${r.dir}${r.elder ? ` · elder-veto ${r.elder.veto}` : ''}${r.pullback?.zone ? ` · pullback-${r.pullback.zone}` : ''}`);
  console.log(`  GMMA(5m)   : ${g5.gmma === 1 ? 'bull cascade' : g5.gmma === -1 ? 'bear cascade' : 'mixed'} | MA1 ${fmt(g5.ma1)} MA2 ${fmt(g5.ma2)} Gann ${fmt(g5.gann)}`);
  console.log(`  OI(fut)    : ${oiChg == null ? 'n/a' : oiChg.toFixed(1) + '% today'}`);
  console.log(`  PCR        : ${pcrMap.get(sym) ? pcrMap.get(sym).pcr.toFixed(2) + ' (shift15m ' + pcrMap.get(sym).pcrShift15m + '%)' : 'n/a'}`);
  console.log(`  IV(ATM)    : CE ${atmIvCe ?? 'n/a'} | PE ${atmIvPe ?? 'n/a'} (raw feed IV)`);
  console.log(`  RSI(5m)    : ${r5.at(-1).toFixed(1)} | divergence: ${div}`);
  console.log(`  DNA        : ${dnaTxt}`);
}
function loadDaily(sym) {
  const p = `${ROOT}server/data/fut-daily/${sym}.json`;
  if (!existsSync(p)) return [];
  try { return (JSON.parse(readFileSync(p, 'utf8')).rows ?? []).map(r2 => ({ date: r2.date, open: r2.open, high: r2.high, low: r2.low, close: r2.close })); } catch { return []; }
}
