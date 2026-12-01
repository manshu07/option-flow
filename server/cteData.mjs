/**
 * Data loader for the full CTE engine: last ~6 sessions of captured 1-min
 * futures candles + official daily closes (fut-daily). Shared by the advisor
 * (future cards) and the live outcome pass (open cards).
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { cteFull, gradeFor, actionFor } from './cteFull.mjs';

const dailyCache = new Map(); // symbol -> rows (stable all day)

export function loadDailyCloses(root, symbol) {
  if (dailyCache.has(symbol)) return dailyCache.get(symbol);
  let rows = [];
  const p = `${root}/server/data/fut-daily/${symbol}.json`;
  if (existsSync(p)) {
    try { rows = (JSON.parse(readFileSync(p, 'utf8')).rows ?? []).map(r => ({ date: r.date, open: r.open, high: r.high, low: r.low, close: r.close })); } catch { rows = []; }
  }
  dailyCache.set(symbol, rows);
  return rows;
}

export function loadIntraday6(scanDir, session, symbol) {
  const base = `${scanDir}/${session}`;
  if (!existsSync(base)) return [];
  const dates = readdirSync(base).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  const idx = dates.indexOf(session);
  if (idx < 0) return [];
  const use = dates.slice(Math.max(0, idx - 5), idx + 1);
  const out = [];
  for (const d of use) {
    const p = `${scanDir}/${d}/futures/${symbol}.json`;
    if (!existsSync(p)) continue;
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'));
      for (const m of j.months ?? []) {
        for (const c of m.candles ?? []) {
          const ist = new Date(c.at + 5.5 * 3600_000);
          const hm = ist.toISOString().slice(11, 16);
          if (hm < '09:15' || hm > '15:29') continue;
          if (c.close <= 0) continue;
          if (c.open === c.high && c.high === c.low && c.low === c.close && (c.volume ?? 0) === 0) continue;
          out.push(c);
        }
      }
    } catch { /* sparse */ }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Full CTE payload for a card — computed from disk, fail-loudly-free. */
export function cteFullForCard(scanDir, root, { symbol, session, bias, now = Date.now() }) {
  try {
    const intraday = loadIntraday6(scanDir, session, symbol);
    const daily = loadDailyCloses(root, symbol);
    const result = cteFull({ intraday, daily });
    const grade = gradeFor(result, bias);
    return {
      enough: true,
      score: result.score, max: result.max, grade,
      action: actionFor(result, bias),
      size: result.size, dir: result.dir,
      biasAgrees: bias === 'bearish' ? result.dir === 'bearish' : result.dir === 'bullish',
      pullback: result.pullback?.zone ?? null,
      elder: result.elder?.veto ?? null,
      tfs: Object.fromEntries(Object.entries(result.perTf).map(([k, v]) => [k, v.enough ? v.dir : null])),
      computedAt: now,
    };
  } catch {
    return { enough: false, score: null, grade: null, action: 'CTE v3.2.2 warming — insufficient captured history' };
  }
}
