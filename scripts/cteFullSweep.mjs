/**
 * Full CTE v3.2.2 sweep over the whole universe (owner pine, faithful port).
 *   node scripts/cteFullSweep.mjs [SYMBOL...]        (default: all symbols)
 * Intraday = captured 1-min futures candles of the last 6 sessions; daily =
 * official fut-daily closes (bhavcopy + capture). W/M are daily-resampled
 * approximations (marked in output). Educational analysis, not trade advice.
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { cteFull } from '../server/cteFull.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const today = process.argv[2] && /^\d{4}-\d{2}-\d{2}$/.test(process.argv[2]) ? process.argv[2] : new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const only = process.argv.slice(3).map(s => s.toUpperCase());

// last N sessions with futures files (default 30 — owner order 2026-12-09:
// enough intraday history for the 4H row to score like the TradingView pine)
const baseDir = `${ROOT}server/data/dhan`;
const sessions = readdirSync(baseDir).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
const recent = sessions.filter(d => d <= today).slice(-Number(process.env.CTE_SESSIONS || 30));

const ist = t => new Date(t + 5.5 * 3600_000).toISOString().slice(11, 16);
const inSession = c => { const hm = ist(c.at); return hm >= '09:15' && hm <= '15:29' && c.close > 0 && !(c.open === c.high && c.high === c.low && c.low === c.close && (c.volume ?? 0) === 0); };

const perSymbol = new Map(); // sym -> 1-min candles (last 6 sessions, session-filtered)
for (const d of recent) {
  const p = `${baseDir}/${d}/futures`;
  if (!existsSync(p)) continue;
  for (const f of readdirSync(p)) {
    const sym = f.replace('.json', '');
    if (only.length && !only.includes(sym)) continue;
    try {
      const j = JSON.parse(readFileSync(`${p}/${f}`, 'utf8'));
      const arr = perSymbol.get(sym) ?? [];
      for (const m of j.months ?? []) for (const c of m.candles ?? []) if (inSession(c)) arr.push(c);
      perSymbol.set(sym, arr);
    } catch { /* sparse */ }
  }
}
if (!perSymbol.size) { console.error('no intraday futures data found'); process.exit(1); }

const universe = only.length ? only : [...perSymbol.keys()];
const out = [];
for (const sym of universe) {
  const intraday = (perSymbol.get(sym) ?? []).sort((a, b) => a.at - b.at);
  if (intraday.length < 30) continue;
  let daily = [];
  const dp = `${ROOT}server/data/fut-daily/${sym}.json`;
  if (existsSync(dp)) { try { daily = (JSON.parse(readFileSync(dp, 'utf8')).rows ?? []).map(r => ({ date: r.date, open: r.open, high: r.high, low: r.low, close: r.close })); } catch {} }
  try {
    const r = cteFull({ intraday, daily });
    const px = intraday.at(-1).close;
    out.push({ sym, score: r.score, size: r.size, dir: r.dir, elder: r.elder?.veto ?? null, pb: r.pullback?.zone ?? null, tfs: Object.fromEntries(Object.entries(r.perTf).map(([k, v]) => [k, v.enough ? v.dir : '?'])), px: +px.toFixed(1) });
  } catch (e) { out.push({ sym, err: String(e.message).slice(0, 60) }); }
}
out.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
console.log(`CTE v3.2.2 full sweep — ${out.length} symbols, ${recent.join(', ')} + daily closes (educational, not advice)`);
console.log('score  size     dir      elder  pb   TFs(5/15/30/60/240/D/W/M)            sym');
for (const r of out) {
  if (r.err) { console.log(`${r.sym}: ERR ${r.err}`); continue; }
  const tfs = ['5', '15', '30', '60', '240', 'D', 'W', 'M'].map(k => String(r.tfs[k] ?? '?').replace('1', '↑').replace('-1', '↓').replace('0', '·').replace('?', '–')).join(' ');
  console.log(String(r.score).padStart(3), r.size.padEnd(8), r.dir.padEnd(8), String(r.elder ?? '—').padEnd(4), String(r.pb ?? '—').padEnd(4), tfs.padEnd(36), r.sym, '@', r.px);
}
