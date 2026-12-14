// combinedPremium.mjs — server-side mirror of the client's combined-premium
// trend read (owner trade logic 2026-12-14: CE/PE premium divergence over the
// last 30 minutes supports the entry; flat sideways = wait). Keep the two
// implementations behaviour-identical; the client one lives in
// src/features/market-flow/marketFlowModel.ts (combinedPremiumRead).
//
// COMBINED_DIVERGENCE_MIN_PCT: heuristic 15 until
// scripts/calibrateCombinedPremium.mjs has enough captured days to measure
// the threshold; then set the env var to the measured value.
const WINDOW_MIN = 30;
const MIN_PCT = Number(process.env.COMBINED_DIVERGENCE_MIN_PCT ?? 15);

/**
 * ceSeries/peSeries: [{at, close}] ltp paths for the SAME strike (both legs).
 * side: 'CE' | 'PE'. Returns null when either path has <2 points in the window.
 */
export function combinedPremiumReadServer(ceSeries, peSeries, side, nowMs = Date.now()) {
  if (!Array.isArray(ceSeries) || !Array.isArray(peSeries)) return null;
  const since = nowMs - WINDOW_MIN * 60_000;
  const ce = ceSeries.filter(p => p.at >= since).sort((a, b) => a.at - b.at);
  const pe = peSeries.filter(p => p.at >= since).sort((a, b) => a.at - b.at);
  if (ce.length < 2 || pe.length < 2) return null;
  const dCE = ce[ce.length - 1].close - ce[0].close;
  const dPE = pe[pe.length - 1].close - pe[0].close;
  const divergence = dCE - dPE;
  const base = Math.max(1, Math.abs(ce[ce.length - 1].close));
  const divergencePct = Math.round((Math.abs(divergence) / base) * 1000) / 10;
  const dirSign = side === 'PE' ? -1 : 1;
  const read = divergencePct >= MIN_PCT && divergence * dirSign > 0 ? 'supported' : 'wait';
  return { read, divergence: Math.round(divergence * 100) / 100, divergencePct };
}
