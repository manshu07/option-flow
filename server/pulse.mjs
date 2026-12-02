// Option Pulse (owner 2026-12-02): NIFTY-only premium-path dashboard data —
// per-contract premium % change paths, bucket aggregates, per-strike
// bought/sold-on-heavy-volume classification. Pure module; index.mjs serves it.
import fs from 'node:fs';
import path from 'node:path';

const NEAR_MAX_ROWS = 0;

function readMinuteSeries(scanDir, date, underlying) {
  const dir = path.join(scanDir, date);
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter(f => /^\d{4}\.json$/.test(f)).sort();
  const frames = [];
  for (const file of files) {
    let snap;
    try { snap = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); } catch { continue; }
    const series = Array.isArray(snap?.series) ? snap.series : [];
    const item = series.find(s => s && s.s === underlying);
    if (!item) continue;
    const hhmm = file.slice(0, 4);
    const t = Date.parse(`${date}T${hhmm.slice(0, 2)}:${hhmm.slice(2)}:00+05:30`);
    frames.push({ t: Number.isFinite(t) ? t : null, hhmm, item });
  }
  return frames.sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
}

export function buildPulse({ scanDir, date, underlying = 'NIFTY' }) {
  const frames = readMinuteSeries(scanDir, date, underlying);
  if (!frames.length) return null;
  const last = frames.at(-1).item;
  const spot = Number(last.sp) || null;
  const prevClose = Number(last.pc) || null;
  const expiry = String(last.e ?? '');

  const legs = new Map();
  for (const { t, hhmm, item } of frames) {
    const rows = Array.isArray(item.r) ? item.r : [];
    for (const row of rows) {
      const strike = Number(row[0]);
      const side = Number(row[1]); // 0 CE, 1 PE
      const ltp = Number(row[2]);
      const oi = Number(row[3]);
      const volume = Number(row[4]) || 0;
      if (!Number.isFinite(strike) || !Number.isFinite(ltp) || ltp <= 0) continue;
      const key = `${strike}|${side}`;
      if (!legs.has(key)) legs.set(key, { strike, side, samples: [] });
      legs.get(key).samples.push({ t: t ?? null, hhmm, ltp, oi, volume });
    }
  }

  // Premium % change vs the day's first captured print per leg.
  const contracts = [];
  for (const leg of legs.values()) {
    const samples = leg.samples.filter(s => Number.isFinite(s.ltp) && s.ltp > 0);
    if (samples.length < 2) continue;
    const base = samples[0].ltp;
    const lastSample = samples.at(-1);
    const changePct = base > 0 ? ((lastSample.ltp / base) - 1) * 100 : 0;
    const path = samples.map(s => ({ t: s.hhmm, pct: base > 0 ? +(((s.ltp / base) - 1) * 100).toFixed(1) : 0, ltp: s.ltp }));
    const oiFirst = leg.samples[0].oi ?? 0;
    const oiLast = lastSample.oi ?? 0;
    contracts.push({
      strike: leg.strike, side: leg.side === 1 ? 'PE' : 'CE',
      changePct: +changePct.toFixed(1), ltp: lastSample.ltp,
      path, oi: oiLast, oiChangePct: oiFirst > 0 ? +(((oiLast / oiFirst) - 1) * 100).toFixed(1) : null,
      volume: lastSample.volume,
    });
  }
  contracts.sort((a, b) => a.strike - b.strike || a.side.localeCompare(b.side));

  const ce = contracts.filter(c => c.side === 'CE');
  const pe = contracts.filter(c => c.side === 'PE');
  const ceOi = ce.reduce((sum, c) => sum + (c.oi || 0), 0);
  const peOi = pe.reduce((sum, c) => sum + (c.oi || 0), 0);
  const pcr = ceOi > 0 ? +(peOi / ceOi).toFixed(2) : null;

  // Max pain: settlement strike minimising total writer payout.
  let maxPain = null;
  let minPayout = Infinity;
  const strikesSet = [...new Set(contracts.map(c => c.strike))].sort((a, b) => a - b);
  for (const level of strikesSet) {
    let payout = 0;
    for (const c of ce) payout += Math.max(0, level - c.strike) * (c.oi || 0);
    for (const p of pe) payout += Math.max(0, p.strike - level) * (p.oi || 0);
    if (payout < minPayout) { minPayout = payout; maxPain = level; }
  }

  // Walls are OTM-side (support below spot, resistance above spot).
  const putWall = pe.filter(p => spot != null && p.strike < spot).reduce((best, p) => ((p.oi || 0) > (best?.oi || 0) ? p : best), null)?.strike ?? null;
  const callWall = ce.filter(c => spot != null && c.strike > spot).reduce((best, c) => ((c.oi || 0) > (best?.oi || 0) ? c : best), null)?.strike ?? null;

  const atmStrike = strikesSet.length ? strikesSet.reduce((best, k) => (spot != null && Math.abs(k - spot) < Math.abs(best - spot) ? k : best), strikesSet[0]) : null;
  const atmCe = ce.find(c => c.strike === atmStrike);
  const atmPe = pe.find(p => p.strike === atmStrike);
  const straddle = atmCe && atmPe ? +(atmCe.ltp + atmPe.ltp).toFixed(2) : null;

  const callOiChange = ce.reduce((sum, c) => sum + (c.oiChangePct ?? 0), 0) / Math.max(1, ce.length);
  const putOiChange = pe.reduce((sum, p) => sum + (p.oiChangePct ?? 0), 0) / Math.max(1, pe.length);

  // Bucket aggregates by MONEYNESS (reference dashboard style): CE ITM =
  // strike below spot, PE ITM = strike above spot. deep = 3+ steps ITM-side,
  // otm = OTM side, atm = within one step of spot.
  const bucketAvg = list => list.length ? +(list.reduce((sum, c) => sum + c.changePct, 0) / list.length).toFixed(1) : null;
  const steps = strikesSet.length > 1
    ? Math.max(1, strikesSet.reduce((sum, k, i) => i ? sum + (strikesSet[i] - strikesSet[i - 1]) : 0, 0) / (strikesSet.length - 1))
    : (spot ?? 100) * 0.005;
  const bucketOf = (strike, side) => {
    const diff = strike - (spot ?? strike);
    if (Math.abs(diff) <= steps) return 'atm';
    if (side === 'CE') return diff < -3 * steps ? 'deep' : 'otm';
    return diff > 3 * steps ? 'deep' : 'otm';
  };
  const buckets = {};
  for (const sideName of ['CE', 'PE']) {
    for (const b of ['deep', 'atm', 'otm']) buckets[`${sideName}-${b}`] = bucketAvg(contracts.filter(c => c.side === sideName && bucketOf(c.strike, c.side) === b));
  }

  // Bias score (owner dashboard style): PCR lean + bucket skew, −2..+2.
  let bias = 0;
  if (pcr != null) bias += pcr >= 1 ? 1 : pcr <= 0.8 ? -1 : 0;
  const putSkew = (buckets['PE-atm'] ?? 0) + (buckets['PE-otm'] ?? 0);
  const callSkew = (buckets['CE-atm'] ?? 0) + (buckets['CE-otm'] ?? 0);
  if (putSkew > callSkew * 1.2) bias += 1; else if (callSkew > putSkew * 1.2) bias -= 1;

  // Per-strike heavy-flow classification over the full day (volume + OI intent).
  const volMedian = (() => {
    const vols = contracts.map(c => c.volume).filter(v => v > 0).sort((a, b) => a - b);
    return vols.length ? vols[Math.floor(vols.length / 2)] : 0;
  })();
  for (const c of contracts) {
    const heavy = c.volume >= volMedian * 2;
    const oiUp = (c.oiChangePct ?? 0) >= 5;
    const oiDown = (c.oiChangePct ?? 0) <= -5;
    if (c.changePct >= 25 && heavy && oiUp) c.flow = 'Bought on heavy volume';
    else if (c.changePct <= -25 && heavy && oiUp) c.flow = 'Sold on heavy volume';
    else if (c.changePct >= 25 && heavy) c.flow = 'Bought on volume';
    else if (c.changePct <= -25 && heavy) c.flow = 'Sold on volume';
  }

  const gainers = [...contracts].sort((a, b) => b.changePct - a.changePct).slice(0, 10);
  const decliners = [...contracts].sort((a, b) => a.changePct - b.changePct).slice(0, 10);

  return {
    date, underlying, expiry, spot, prevClose,
    pcr, maxPain, putWall, callWall, straddle,
    callOiChangeAvg: +callOiChange.toFixed(1), putOiChangeAvg: +putOiChange.toFixed(1),
    bias, buckets, atmStrike,
    upCount: contracts.filter(c => c.changePct > 0).length,
    downCount: contracts.filter(c => c.changePct < 0).length,
    total: contracts.length,
    contracts, gainers, decliners,
  };
}

// TTL cache: the pulse rebuild parses every captured minute file of the day
// (~60 files). The page polls every 20s, so a full rebuild per request is
// wasteful — serve the cached build for up to 45s.
let pulseCache = null;

export function buildPulseCached(opts, now = Date.now()) {
  const key = `${opts.date}|${opts.underlying ?? 'NIFTY'}`;
  if (pulseCache && pulseCache.key === key && now - pulseCache.at < 45_000) return pulseCache.data;
  const data = buildPulse(opts);
  if (data) pulseCache = { key, at: now, data };
  return data;
}
