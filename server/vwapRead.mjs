// vwapRead.mjs — owner's four-read chop-avoidance framework (taught 2026-12-14):
//   Futures + VWAP = Direction
//   CE + VWAP      = Call Strength
//   PE + VWAP      = Put Strength
//   Straddle + VWAP= Decay vs Expansion
// All four together flag chop when both legs sit below their VWAPs and the
// straddle bleeds. Day-session cumulative VWAP (09:15→now), volume-weighted,
// computed entirely from our own capture — zero extra REST calls.
//
// chainSnaps: [{capturedAt, spot, atm, strikes:[{strike, call:{ltp,volume}, put:{ltp,volume}}]}]
// futCandles: [{at, close, volume}] (today's futures, session-windowed by caller)
// strike: the reference strike (card's own; else ATM by caller). side: 'CE'|'PE'|null.

function cumulativeVwap(points) {
  // points: [{at, price, volume}] — running VWAP series
  let pv = 0; let v = 0;
  return points.map(p => {
    const vol = Number(p.volume) > 0 ? Number(p.volume) : 0;
    pv += p.price * vol; v += vol;
    return { at: p.at, vwap: v > 0 ? pv / v : p.price };
  });
}

export function vwapFourRead(chainSnaps, futCandles, strike, side) {
  const out = {
    direction: null, callStrength: null, putStrength: null, straddle: null,
    legsBelowVwap: null, straddleTrend: null, verdict: null, note: null,
  };
  try {
    // 1) Futures direction
    if (Array.isArray(futCandles) && futCandles.length >= 2) {
      const f = futCandles.filter(c => Number.isFinite(c.close));
      const vw = cumulativeVwap(f.map(c => ({ at: c.at, price: c.close, volume: c.volume })));
      const last = vw[vw.length - 1];
      const px = f[f.length - 1].close;
      out.direction = px >= last.vwap ? 'up' : 'down';
      out.futVwap = Math.round(last.vwap * 100) / 100;
    }

    // 2/3) CE & PE strength: leg's latest premium vs its own cumulative VWAP
    const legVsVwap = (sideKey) => {
      const pts = [];
      for (const s of chainSnaps) {
        const row = (s.strikes ?? []).find(r => r.strike === strike);
        const q = row?.[sideKey === 'CE' ? 'call' : 'put'];
        if (q?.ltp != null) pts.push({ at: s.capturedAt, price: q.ltp, volume: q.volume });
      }
      if (pts.length < 2) return null;
      const vw = cumulativeVwap(pts);
      const lastV = vw[vw.length - 1];
      return pts[pts.length - 1].price >= lastV.vwap ? 'strong' : 'weak';
    };
    if (strike != null) {
      out.callStrength = legVsVwap('CE');
      out.putStrength = legVsVwap('PE');
    }

    // 4) Straddle (CE+PE combined premium) vs its own VWAP, with slope
    if (strike != null) {
      const strPts = [];
      for (const s of chainSnaps) {
        const row = (s.strikes ?? []).find(r => r.strike === strike);
        const c = row?.call?.ltp; const p = row?.put?.ltp;
        if (c != null && p != null) strPts.push({ at: s.capturedAt, price: c + p });
      }
      if (strPts.length >= 2) {
        const vw = cumulativeVwap(strPts.map(p => ({ at: p.at, price: p.price, volume: 1 })));
        const lastV = vw[vw.length - 1];
        const above = strPts[strPts.length - 1].price >= lastV.vwap;
        const slope = strPts[strPts.length - 1].price - strPts[Math.max(0, strPts.length - 3)].price;
        out.straddle = slope > 0 ? 'expanding' : slope < 0 ? 'decaying' : 'flat';
        out.straddleAboveVwap = above;
      }
    }

    // Verdict: chop when both legs sit below their VWAPs and the straddle bleeds
    const bothBelow = out.callStrength === 'weak' && out.putStrength === 'weak';
    const bleeding = out.straddle === 'decaying';
    out.legsBelowVwap = bothBelow;
    out.straddleTrend = out.straddle;
    if (bothBelow && bleeding) {
      out.verdict = 'chop-wait';
      out.note = 'dono legs VWAP ke neeche + straddle bleeding — chop, wait';
    } else {
      const dirUp = out.direction === 'up';
      const legOk = dirUp ? out.callStrength === 'strong' : out.putStrength === 'strong';
      out.verdict = dirUp && legOk && out.straddle !== 'decaying' ? 'trend-supported'
        : dirUp === false && (out.putStrength === 'strong' || out.callStrength === 'weak') && out.straddle !== 'decaying' ? 'down-supported'
        : 'mixed';
      out.note = out.verdict === 'trend-supported' ? 'fut+CE VWAP ke upar, straddle expanding — entry supported'
        : out.verdict === 'down-supported' ? 'fut/PE side VWAP ke niche, straddle theek — down read supported'
        : 'mixed reads — wait for clarity';
    }
    return out;
  } catch (error) {
    out.note = `vwap read failed: ${String(error?.message || error).slice(0, 60)}`;
    return out;
  }
}
