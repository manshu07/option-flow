// premiumStore.mjs — per-symbol ATM combined-premium warm cache (owner
// 2026-12-15: "sab instruments me combined premium, gaps nahi"): a paced
// background sweep stores each symbol's full-session CE/PE paths from Dhan
// direct, and /api/option-premium serves them disk-first — popups never wait
// on a live charts call. Additive; the live-fetch path stays as fallback.
import fs from 'node:fs';
import path from 'node:path';

const val = v => (Number.isFinite(v) && v > 0 ? v : null);

export function premiumDirFor(scanDir, session) {
  return path.join(scanDir, session, 'premium');
}

export function readPremium(scanDir, session, symbol) {
  try {
    const file = path.join(premiumDirFor(scanDir, session), `${symbol}.json`);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data?.symbol !== symbol || !Array.isArray(data.ce) || !Array.isArray(data.pe)) return null;
    return data;
  } catch {
    return null;
  }
}

/** Merge new candles into the stored session path (disk wins on conflicts is fine — both are Dhan closes). */
export function storePremium(scanDir, session, entry) {
  const dir = premiumDirFor(scanDir, session);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${entry.symbol}.json`);
  let previous = null;
  try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first store */ }
  const merge = (a, b) => {
    const byAt = new Map((a ?? []).map(p => [p.at, p]));
    for (const p of b ?? []) byAt.set(p.at, p);
    return [...byAt.values()].sort((x, y) => x.at - y.at);
  };
  const next = {
    schemaVersion: 1,
    symbol: entry.symbol,
    strike: val(entry.strike) ?? previous?.strike ?? null,
    session: entry.session,
    updatedAt: entry.updatedAt,
    ce: merge(previous?.ce, entry.ce),
    pe: merge(previous?.pe, entry.pe),
  };
  const temporary = path.join(dir, `.${entry.symbol}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(next));
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
  }
  return next;
}
