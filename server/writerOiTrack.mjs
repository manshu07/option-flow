// writerOiTrack.mjs — writer-resistance lesson (owner 2026-12-08, ATHER vs
// CHOLAFIN hit-speed analysis): the traded strike's OWN OI path predicts
// premium behaviour better than direction alone.
//   flat / falling OI  -> no writers defending -> premium runs free (good buy)
//   rising OI (>=+20%) -> writers building the wall -> premium suppressed (bad)
// In-memory samples per (symbol|strike|side); each advisor pass records the
// chosen leg's OI, and card creation checks the trend over a >=12 min lag.
const samples = new Map();
const WINDOW_MS = 45 * 60_000;

const key = (symbol, strike, side) => `${symbol}|${strike}|${side}`;

export function recordLegOi(symbol, strike, side, oi, t = Date.now()) {
  if (!Number.isFinite(oi) || oi <= 0 || !Number.isFinite(t)) return;
  const k = key(symbol, strike, side);
  const arr = samples.get(k) ?? [];
  arr.push({ t, oi });
  while (arr.length && t - arr[0].t > WINDOW_MS) arr.shift();
  samples.set(k, arr);
}

/**
 * Rate of change of the leg's OI vs the oldest sample that is at least
 * `lagMin` minutes old. Returns null until such a sample exists.
 * @returns {{ratePct:number, lagMin:number, from:number, to:number}|null}
 */
export function writerOiTrend(symbol, strike, side, t = Date.now(), lagMin = 12) {
  const arr = samples.get(key(symbol, strike, side));
  if (!arr?.length) return null;
  const latest = arr.at(-1);
  const cutoff = t - lagMin * 60_000;
  const base = arr.find(s => s.t <= cutoff) ?? null;
  if (!base || base.oi <= 0) return null;
  const lagMinActual = Math.round((latest.t - base.t) / 60_000);
  if (lagMinActual < Math.floor(lagMin * 0.6)) return null;
  return { ratePct: +(((latest.oi - base.oi) / base.oi) * 100).toFixed(1), lagMin: lagMinActual, from: base.oi, to: latest.oi };
}

export function resetWriterOiForTests() { samples.clear(); }
