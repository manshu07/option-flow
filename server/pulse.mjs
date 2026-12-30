// Option Pulse (owner 2026-12-02): NIFTY-only premium-path dashboard data.
// INCREMENTAL: each captured minute file is parsed ONCE into per-leg sample
// arrays held in module memory; every rebuild only reads NEW files, so the
// payload builds in milliseconds instead of re-parsing ~100MB per request.
import fs from 'node:fs';
import path from 'node:path';

let pulseState = null; // { key, dir, underlying, seen:Map, legs:Map, meta }
let pulseSnapshot = null; // last built payload (kept even when no new files)
let pulseBuiltAt = 0;

function findUnderlyingItem(snap, underlying) {
  const series = Array.isArray(snap?.series) ? snap.series : [];
  return series.find(s => s && s.s === underlying) ?? null;
}

function ingestFile(st, file) {
  let snap;
  try { snap = JSON.parse(fs.readFileSync(path.join(st.dir, file), 'utf8')); } catch { return false; }
  const item = findUnderlyingItem(snap, st.underlying);
  if (!item) return false;
  const hhmm = file.slice(0, 4);
  const t = Date.parse(`${st.date}T${hhmm.slice(0, 2)}:${hhmm.slice(2)}:00+05:30`);
  const rows = Array.isArray(item.r) ? item.r : [];
  for (const row of rows) {
    const strike = Number(row[0]); const side = Number(row[1]);
    // legRow column order (marketFile.mjs): [2]=ltp, [3]=prevClose, [4]=oi,
    // [5]=prevOi, [6]=volume, [9]=iv. Fixed 2026-12-30: oi/volume were read
    // from [3]/[4] — oi was actually the leg's prevClose (constant intraday),
    // so every oiChangePct collapsed to exactly 0.0 and the weighted OI
    // change card showed a fake +0.00%.
    const ltp = Number(row[2]); const volume = Number(row[6]) || 0;
    // OI missing-value semantics (owner 2026-12-30): the minute file CAN carry
    // JSON null (legRow emits num(undefined)=null when the provider never saw
    // an OI for the leg) — that is MISSING and stays null. A literal 0 is a
    // sent zero reading and is KEPT as 0 (never relabelled missing — the two
    // are ambiguous upstream, so preserve the source's distinction where it
    // exists). Volume 0 is legitimate (no trades), so it keeps || 0.
    const oiRaw = row[4];
    const oi = oiRaw == null ? null : Number(oiRaw) || 0;
    // row[9] is the captured IV in PERCENT (deep legs can read 50+; sane band
    // matches optionIv's accepted feed-IV range).
    const ivRaw = Number(row[9]);
    const iv = Number.isFinite(ivRaw) && ivRaw >= 5 && ivRaw <= 150 ? ivRaw : null;
    if (!Number.isFinite(strike) || !Number.isFinite(ltp) || ltp <= 0) continue;
    const key = `${strike}|${side}`;
    if (!st.legs.has(key)) st.legs.set(key, { strike, side: side === 1 ? 'PE' : 'CE', samples: [] });
    st.legs.get(key).samples.push({ t: Number.isFinite(t) ? t : null, hhmm, ltp, oi, volume, iv });
  }
  st.meta = { spot: (Number(item.sp) || st.meta?.spot) ?? null, prevClose: (Number(item.pc) || st.meta?.prevClose) ?? null, expiry: String(item.e ?? st.meta?.expiry ?? ''), lastT: t || st.meta?.lastT || null };
  return true;
}

function aggregate(st) {
  const meta = st.meta ?? {};
  const spot = meta.spot ?? null;
  const contracts = [];
  for (const leg of st.legs.values()) {
    const samples = leg.samples.filter(s => Number.isFinite(s.ltp) && s.ltp > 0);
    if (samples.length < 2) continue;
    const base = samples[0].ltp;
    const lastSample = samples.at(-1);
    contracts.push({
      strike: leg.strike, side: leg.side,
      changePct: base > 0 ? +(((lastSample.ltp / base) - 1) * 100).toFixed(1) : 0,
      ltp: lastSample.ltp,
      path: samples.map(s => ({ t: s.hhmm, pct: base > 0 ? +(((s.ltp / base) - 1) * 100).toFixed(1) : 0, ltp: s.ltp })),
      oi: lastSample.oi ?? 0,
      // Missing (null) OI at either end → no computable change; a literal 0
      // baseline also has no % baseline. A literal-0 LAST sample with a known
      // baseline computes a full unwind — a real unwind and a dropped OI tick
      // are ambiguous here (documented, owner ruling keeps 0 as a reading).
      oiChangePct: (samples[0].oi ?? 0) > 0 && lastSample.oi != null
        ? +(((lastSample.oi / samples[0].oi) - 1) * 100).toFixed(1)
        : null,
      volume: lastSample.volume ?? 0,
    });
  }
  contracts.sort((a, b) => a.strike - b.strike || a.side.localeCompare(b.side));

  const ce = contracts.filter(c => c.side === 'CE');
  const pe = contracts.filter(c => c.side === 'PE');
  const ceOi = ce.reduce((sum, c) => sum + (c.oi || 0), 0);
  const peOi = pe.reduce((sum, c) => sum + (c.oi || 0), 0);
  const pcr = ceOi > 0 ? +(peOi / ceOi).toFixed(2) : null;

  const strikesSet = [...new Set(contracts.map(c => c.strike))].sort((a, b) => a - b);
  let maxPain = null; let minPayout = Infinity;
  for (const level of strikesSet) {
    let payout = 0;
    for (const c of ce) payout += Math.max(0, level - c.strike) * (c.oi || 0);
    for (const p of pe) payout += Math.max(0, p.strike - level) * (p.oi || 0);
    if (payout < minPayout) { minPayout = payout; maxPain = level; }
  }
  const putWall = pe.filter(p => spot != null && p.strike < spot).reduce((best, p) => ((p.oi || 0) > (best?.oi || 0) ? p : best), null)?.strike ?? null;
  const callWall = ce.filter(c => spot != null && c.strike > spot).reduce((best, c) => ((c.oi || 0) > (best?.oi || 0) ? c : best), null)?.strike ?? null;
  const atmStrike = strikesSet.length ? strikesSet.reduce((best, k) => (spot != null && Math.abs(k - spot) < Math.abs(best - spot) ? k : best), strikesSet[0]) : null;
  const atmCe = ce.find(c => c.strike === atmStrike);
  const atmPe = pe.find(p => p.strike === atmStrike);
  const straddle = atmCe && atmPe ? +(atmCe.ltp + atmPe.ltp).toFixed(2) : null;
  // Weighted OI change averages only contracts with a REAL reading — a null
  // oiChangePct (first OI sample was 0 → no baseline) must never fold in as 0
  // and masquerade as a genuine flat print (owner 2026-12-30: unavailable ≠
  // zero). Formula for valid inputs is unchanged: plain mean of the values.
  const oiAvg = list => {
    const vals = list.map(c => c.oiChangePct).filter(v => Number.isFinite(v));
    return vals.length ? +(vals.reduce((sum, v) => sum + v, 0) / vals.length).toFixed(1) : null;
  };
  const callOiChange = oiAvg(ce);
  const putOiChange = oiAvg(pe);

  // ATM IV (owner 2026-12-03): mean of the ATM CE/PE legs' latest captured IV
  // (%), with the day's first reading as the change baseline. The raw legs
  // carry per-sample IV; the aggregated contracts do not.
  const atmCeRaw = atmStrike != null ? st.legs.get(`${atmStrike}|0`) ?? null : null;
  const atmPeRaw = atmStrike != null ? st.legs.get(`${atmStrike}|1`) ?? null : null;
  const legIv = (leg, pick) => {
    if (!leg) return null;
    const vals = leg.samples.map(s => s.iv).filter(v => Number.isFinite(v));
    if (!vals.length) return null;
    return pick === 'first' ? vals[0] : vals[vals.length - 1];
  };
  const atmIvNow = [legIv(atmCeRaw, 'last'), legIv(atmPeRaw, 'last')].filter(v => Number.isFinite(v));
  const atmIvBase = [legIv(atmCeRaw, 'first'), legIv(atmPeRaw, 'first')].filter(v => Number.isFinite(v));
  const mean = list => (list.length ? +(list.reduce((sum, v) => sum + v, 0) / list.length).toFixed(2) : null);
  const iv = mean(atmIvNow);
  const ivBase = mean(atmIvBase);

  // Moneyness buckets: CE ITM = strike below spot, PE ITM = strike above spot.
  const step = strikesSet.length > 1
    ? Math.max(1, strikesSet.reduce((sum, k, i) => (i ? sum + (strikesSet[i] - strikesSet[i - 1]) : 0), 0) / (strikesSet.length - 1))
    : (spot ?? 100) * 0.005;
  const bucketAvg = list => list.length ? +(list.reduce((sum, c) => sum + c.changePct, 0) / list.length).toFixed(1) : null;
  const bucketOf = (strike, side) => {
    const diff = strike - (spot ?? strike);
    if (Math.abs(diff) <= step) return 'atm';
    if (side === 'CE') return diff < -3 * step ? 'deep' : 'otm';
    return diff > 3 * step ? 'deep' : 'otm';
  };
  const buckets = {};
  for (const sideName of ['CE', 'PE']) {
    for (const b of ['deep', 'atm', 'otm']) buckets[`${sideName}-${b}`] = bucketAvg(contracts.filter(c => c.side === sideName && bucketOf(c.strike, c.side) === b));
  }

  let bias = 0;
  if (pcr != null) bias += pcr >= 1 ? 1 : pcr <= 0.8 ? -1 : 0;
  const putSkew = (buckets['PE-atm'] ?? 0) + (buckets['PE-otm'] ?? 0);
  const callSkew = (buckets['CE-atm'] ?? 0) + (buckets['CE-otm'] ?? 0);
  if (putSkew > callSkew * 1.2) bias += 1; else if (callSkew > putSkew * 1.2) bias -= 1;

  const volMedian = (() => {
    const vols = contracts.map(c => c.volume).filter(v => v > 0).sort((a, b) => a - b);
    return vols.length ? vols[Math.floor(vols.length / 2)] : 0;
  })();
  for (const c of contracts) {
    const heavy = c.volume >= volMedian * 2;
    const oiUp = (c.oiChangePct ?? 0) >= 5;
    if (c.changePct >= 25 && heavy && oiUp) c.flow = 'Bought on heavy volume';
    else if (c.changePct <= -25 && heavy && oiUp) c.flow = 'Sold on heavy volume';
    else if (c.changePct >= 25 && heavy) c.flow = 'Bought on volume';
    else if (c.changePct <= -25 && heavy) c.flow = 'Sold on volume';
  }

  return {
    date: st.date, underlying: st.underlying, expiry: meta.expiry ?? '', spot, prevClose: meta.prevClose ?? null,
    pcr, maxPain, putWall, callWall, straddle,
    iv, ivChange: iv != null && ivBase != null ? +(iv - ivBase).toFixed(2) : null,
    callOiChangeAvg: callOiChange == null ? null : +callOiChange.toFixed(1), putOiChangeAvg: putOiChange == null ? null : +putOiChange.toFixed(1),
    bias, buckets, atmStrike,
    upCount: contracts.filter(c => c.changePct > 0).length,
    downCount: contracts.filter(c => c.changePct < 0).length,
    total: contracts.length,
    contracts,
    gainers: [...contracts].sort((a, b) => b.changePct - a.changePct).slice(0, 10),
    decliners: [...contracts].sort((a, b) => a.changePct - b.changePct).slice(0, 10),
  };
}

export function buildPulseCached(opts, now = Date.now()) {
  const key = `${opts.date}|${opts.underlying ?? 'NIFTY'}`;
  if (!pulseState || pulseState.key !== key) {
    pulseState = { key, date: opts.date, underlying: opts.underlying ?? 'NIFTY', dir: path.join(opts.scanDir, opts.date), seen: new Map(), legs: new Map(), meta: null };
  }
  const dir = pulseState.dir;
  if (!fs.existsSync(dir)) return pulseSnapshot;
  let added = 0;
  for (const file of fs.readdirSync(dir).filter(f => /^\d{4}\.json$/.test(f)).sort()) {
    if (pulseState.seen.has(file)) continue;
    if (ingestFile(pulseState, file)) { pulseState.seen.set(file, true); added++; }
  }
  if (added || !pulseSnapshot) {
    pulseSnapshot = aggregate(pulseState);
    pulseBuiltAt = now;
  }
  return pulseSnapshot;
}

// Kept for compatibility with the earlier pure export.
export function buildPulse(opts) {
  pulseState = null; pulseSnapshot = null;
  return buildPulseCached(opts);
}
