/**
 * IV-RANK data layer (spec docs/IV_RANK_HORIZON_SPEC.md S1).
 * Per-symbol ATM IV percentile vs the same-time (~11:30 IST) snapshot of the
 * last ~10 captured sessions. IV is gamma-inverted from ATM CE/PE premium mids
 * via server/optionMath.optionIv — raw feed IV is 0/null on December legs and
 * is never trusted. History is stable all day: cached per symbol+session.
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { optionIv, yearsToExpiry } from './optionMath.mjs';

const historyCache = new Map(); // symbol|session -> {hist, lo, hi}

function istHM(t) { return new Date(t + 5.5 * 3600_000).toISOString().slice(11, 16); }

function atmMidIv(snapshot, symbol, spot) {
  const s = (snapshot.series ?? []).find(x => x.s === symbol);
  if (!s) return null;
  const mids = [];
  for (const [rows, e] of [[s.r, s.e], [s.next?.r, s.next?.e]]) {
    if (!rows || !e) continue;
    const years = yearsToExpiry(e, Date.now());
    if (!(years > 0)) continue;
    const ce = rows.filter(r => r[1] === 0).sort((a, b) => Math.abs(a[0] - spot) - Math.abs(b[0] - spot))[0];
    const pe = rows.filter(r => r[1] === 1).sort((a, b) => Math.abs(a[0] - spot) - Math.abs(b[0] - spot))[0];
    for (const [leg, side] of [[ce, 'CE'], [pe, 'PE']]) {
      if (!leg) continue;
      const mid = leg[2];
      if (!Number.isFinite(mid) || mid <= 0.5) continue;
      const iv = optionIv({ premium: mid, spot, strike: leg[0], years, side });
      if (Number.isFinite(iv) && iv > 0.03 && iv < 3) mids.push(iv);
    }
  }
  return mids.length ? mids.reduce((a, b) => a + b, 0) / mids.length : null;
}

function spotOf(snapshot, symbol) {
  return snapshot.series?.find(x => x.s === symbol)?.sp ?? null;
}

function loadHistory(scanDir, session, symbol) {
  const key = `${symbol}|${session}`;
  if (historyCache.has(key)) return historyCache.get(key);
  const base = `${scanDir}/${session}`;
  const out = { hist: [], lo: null, hi: null };
  try {
    if (existsSync(base)) {
      const dates = readdirSync(base).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
      const idx = dates.indexOf(session);
      for (const d of dates.slice(0, idx < 0 ? dates.length : idx).slice(-10)) {
        const dir = `${base}/${d}`;
        if (!existsSync(dir)) continue;
        const files = readdirSync(dir).filter(f => /^\d{4}\.json$/.test(f) && f >= '1130' && f <= '1145');
        const f = files.at(-1);
        if (!f) continue;
        try {
          const snap = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
          const spot = spotOf(snap, symbol);
          if (!spot) continue;
          const iv = atmMidIv(snap, symbol, spot);
          if (iv) out.hist.push(iv);
        } catch { /* sparse */ }
      }
    }
    out.hist.sort((a, b) => a - b);
    out.lo = out.hist[0] ?? null;
    out.hi = out.hist.at(-1) ?? null;
  } catch { /* best-effort */ }
  historyCache.set(key, out);
  return out;
}

/** Latest-session ATM IV + percentile. Returns {enough, iv, rank, lo, hi, n} */
export function computeIvRank(scanDir, session, symbol) {
  const base = `${scanDir}/${session}`;
  if (!existsSync(base)) return { enough: false };
  const files = readdirSync(base).filter(f => /^\d{4}\.json$/.test(f)).sort();
  for (const f of [...files].reverse()) {
    try {
      const snap = JSON.parse(readFileSync(`${base}/${f}`, 'utf8'));
      const spot = spotOf(snap, symbol);
      if (!spot) continue;
      const iv = atmMidIv(snap, symbol, spot);
      if (iv == null) continue;
      const { hist, lo, hi } = loadHistory(scanDir, session, symbol);
      if (hist.length < 3) return { enough: false, iv, n: hist.length };
      const rank = Math.round(hist.filter(v => v <= iv).length / hist.length * 100);
      return { enough: true, iv: +iv.toFixed(4), rank, n: hist.length, lo, hi };
    } catch { /* try older file */ }
  }
  return { enough: false };
}

/** Card-shaped IV-rank payload with plain-language label. */
export function ivRankForCard(scanDir, session, symbol) {
  const r = computeIvRank(scanDir, session, symbol);
  if (!r.enough) return { enough: false, label: r.iv != null ? 'history warming' : 'n/a' };
  const label = r.rank >= 75 ? `mehenga, wait (${r.rank}%)` : r.rank <= 30 ? `sasta (rank ${r.rank}%)` : `mid (${r.rank}%)`;
  return { enough: true, iv: r.iv, rank: r.rank, n: r.n, lo: r.lo, hi: r.hi, label };
}
