/**
 * IV-RANK calculator (owner-approved 2026-12-01) — per-symbol ATM IV percentile
 * vs the same symbol's captured history (~10 sessions, same-time-of-day snapshot
 * to avoid intraday IV decay bias). IV is gamma-inverted from the ATM CE/PE
 * premium mid via server/optionMath.optionIv — raw feed IV is null on December
 * legs, never trusted.
 *
 *   node scripts/ivRank.mjs [SYMBOL...]        (default: CTE pb-bull shortlist)
 * Educational analysis — not trade advice.
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { optionIv, yearsToExpiry } from '../server/optionMath.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const SYMS = (process.argv.slice(2).length ? process.argv.slice(2) : ['AUROPHARMA','AXISBANK','GLENMARK','HAL','JSWSTEEL','LODHJA','ULTRACEMCO','YESBANK','DIVISLAB','JSWENERGY']).map(s => s.toUpperCase());
const nowMs = Date.now() + 5.5 * 3600_000;
const today = new Date(nowMs).toISOString().slice(0, 10);

const ist = t => new Date(t + 5.5 * 3600_000).toISOString().slice(11, 16);
const baseDir = `${ROOT}server/data/dhan`;
const dates = readdirSync(baseDir).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().filter(d => d <= today);

function nearestExpiryOf(chainMeta) {
  // pick the near expiry key of the symbol's own chain (from index.json series)
  return chainMeta?.e ?? null;
}

function atmIvFromSnapshot(snapshot, symbol, spot) {
  const s = (snapshot.series ?? []).find(x => x.s === symbol);
  if (!s) return null;
  const blocks = [[s.r, s.e], [s.next?.r, s.next?.e]];
  const mids = [];
  for (const [rows, e] of blocks) {
    if (!rows || !e) continue;
    const years = yearsToExpiry(e, Date.now());
    if (!(years > 0)) continue;
    const ce = rows.filter(r => r[1] === 0).sort((a, b) => Math.abs(a[0] - spot) - Math.abs(b[0] - spot))[0];
    const pe = rows.filter(r => r[1] === 1).sort((a, b) => Math.abs(a[0] - spot) - Math.abs(b[0] - spot))[0];
    for (const [leg, k] of [[ce, 0], [pe, 1]]) {
      if (!leg) continue;
      const mid = leg[2];
      if (!Number.isFinite(mid) || mid <= 0.5) continue;
      const iv = optionIv({ premium: mid, spot, strike: leg[0], years, side: k === 0 ? 'CE' : 'PE' });
      if (Number.isFinite(iv) && iv > 0.03 && iv < 3) mids.push(iv);
    }
  }
  return mids.length ? mids.reduce((a, b) => a + b, 0) / mids.length : null;
}

function spotOf(snapshot, symbol) {
  return snapshot.series?.find(x => x.s === symbol)?.sp ?? null;
}

const out = [];
for (const sym of SYMS) {
  const hist = [];
  // history: last ~10 sessions, sample the ~11:30 IST minute file (mid-session, comparable time-of-day)
  for (const d of dates.filter(x => x !== today).slice(-10)) {
    const dir = `${baseDir}/${d}`;
    if (!existsSync(dir)) continue;
    const files = readdirSync(dir).filter(f => /^\d{4}\.json$/.test(f) && f >= '1130' && f <= '1145');
    for (const f of files.slice(-1)) {
      try {
        const snap = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
        const spot = spotOf(snap, sym);
        if (!spot) continue;
        const iv = atmIvFromSnapshot(snap, sym, spot);
        if (iv) hist.push(iv);
      } catch {}
    }
  }
  // today: latest minute
  let todayIv = null, spot = null;
  const dir = `${baseDir}/${today}`;
  if (existsSync(dir)) {
    const files = readdirSync(dir).filter(f => /^\d{4}\.json$/.test(f)).sort();
    for (const f of files.slice(-1).reverse()) {
      try {
        const snap = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
        spot = spotOf(snap, sym);
        todayIv = spot ? atmIvFromSnapshot(snap, sym, spot) : null;
        if (todayIv) break;
      } catch {}
    }
  }
  if (todayIv == null) { console.log(`${sym.padEnd(12)} IV n/a (capture gaps)`); continue; }
  hist.sort((a, b) => a - b);
  const rank = hist.length ? Math.round(hist.filter(v => v <= todayIv).length / hist.length * 100) : null;
  const pctTxt = iv => `${(iv * 100).toFixed(1)}%`;
  const label = rank == null ? '—' : rank >= 75 ? 'MEHENGA — wait' : rank <= 30 ? 'SASTA — buy ok' : 'mid';
  out.push({ sym, todayIv, histLen: hist.length, rank, label, lo: hist[0], hi: hist.at(-1), spot });
}
const pctTxt = iv => `${(iv * 100).toFixed(1)}%`;
console.log(`IV-RANK (ATM mid, gamma-inverted; history = ~10 sessions @11:30 IST snapshot) — ${out.length} symbols`);
for (const r of out) {
  console.log(`${r.sym.padEnd(12)} IV now ${pctTxt(r.todayIv).padStart(6)} | hist ${r.histLen}d [${pctTxt(r.lo)}–${pctTxt(r.hi)}] | rank ${String(r.rank).padStart(3)}% → ${r.label}`);
}
