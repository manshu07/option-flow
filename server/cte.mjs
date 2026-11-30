/**
 * CTE-lite (Composite Trend Engine, owner pine v3.2.2 intraday core) —
 * computed on FUTURES candles only (owner rule: chart maths never on options).
 * Today's intraday structure carries the verdict; a previous close only seeds
 * the EMA start. Input freshness rule (owner 2026-11-30): a missing/short
 * today-candle set returns { enough: false } — callers must show "warming up",
 * never silently fall back to an older session.
 */

const SESSION_START = 9 * 60 + 15;
const SESSION_END = 15 * 60 + 29;

export function inSession(at) {
  const ist = new Date(at + 5.5 * 3600_000);
  const hm = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (hm < SESSION_START || hm > SESSION_END) return false;
  // dead pre-open prints: O=H=L=C and no volume are boot artefacts, not trades
  return true;
}

export function liveCandles(months, session) {
  const near = Array.isArray(months) ? months.find(m => m?.date >= session) ?? months[0] : null;
  return (near?.candles ?? []).filter(c =>
    Number.isFinite(c?.at) && c.close > 0 && inSession(c.at)
    && !(c.open === c.high && c.high === c.low && c.low === c.close && (c.volume ?? 0) === 0)
  );
}

export function toBars(candles, minutes) {
  const map = new Map();
  for (const c of candles) {
    const ist = new Date(c.at + 5.5 * 3600_000);
    const slot = Date.parse(`${ist.toISOString().slice(0, 10)}T00:00:00Z`)
      + (ist.getUTCHours() * 60 + Math.floor(ist.getUTCMinutes() / minutes) * minutes) * 60_000;
    const bar = map.get(slot) ?? { at: slot, open: c.open, high: c.high, low: c.low, close: c.close, n: 0 };
    bar.high = Math.max(bar.high, c.high);
    bar.low = Math.min(bar.low, c.low);
    bar.close = c.close;
    bar.n += 1;
    map.set(slot, bar);
  }
  return [...map.values()].sort((a, b) => a.at - b.at).filter(b => b.n >= Math.ceil(minutes * 0.8));
}

function emaSeed(closes, seed, n) {
  const k = 2 / (n + 1);
  let e = Number.isFinite(seed) && seed > 0 ? seed : closes[0];
  return closes.map(c => (e = c * k + e * (1 - k)));
}

function gannFlip(bars, period = 8) {
  if (bars.length < period + 1) return 0;
  let dir = 0;
  for (let i = period; i < bars.length; i++) {
    const win = bars.slice(i - period, i);
    const hi = Math.max(...win.map(b => b.high));
    const lo = Math.min(...win.map(b => b.low));
    const close = bars[i].close;
    if (dir >= 0 && close < lo) dir = -1;
    else if (dir <= 0 && close > hi) dir = 1;
    else if (dir === 0) dir = close > (hi + lo) / 2 ? 1 : -1;
  }
  return dir;
}

/**
 * @param candles today's in-session 1-minute futures candles
 * @param prevClose previous session close (EMA seed), or null
 * @param bias 'bullish' | 'bearish' — the card's own direction
 */
export function computeCte(candles, prevClose, bias) {
  const bars = toBars(candles, 5);
  if (bars.length < 5) return { enough: false, score: null, grade: null, action: 'CTE warming up — futures candles < 25 min' };
  const closes = bars.map(b => b.close);
  const e5 = emaSeed(closes, prevClose, 5);
  const e10 = emaSeed(closes, prevClose, 10);
  const e15 = emaSeed(closes, prevClose, 15);
  const e20 = emaSeed(closes, prevClose, 20);
  const i = closes.length - 1;
  const fan = (e5[i] > e10[i] ? 1 : 0) + (e10[i] > e15[i] ? 1 : 0) + (e15[i] > e20[i] ? 1 : 0);
  const slope = e5[i] - e5[i - 3];
  const above = closes.filter((c, k) => c > e20[k]).length / closes.length;
  const gann = gannFlip(bars);
  const higherHighs = bars.filter((b, k) => k > 0 && b.high >= Math.max(...bars.slice(0, k).map(x => x.high))).length;
  const score =
    (fan === 3 ? 3 : fan === 2 ? 1 : 0)
    + (slope > 0 ? 2 : slope < 0 ? -2 : 0)
    + (above >= 0.6 ? 2 : above <= 0.4 ? -2 : 0)
    + (gann === 1 ? 2 : gann === -1 ? -2 : 0)
    + (higherHighs >= bars.length / 2 ? 1 : 0);
  const bull = score > 0;
  const agrees = bias === 'bearish' ? !bull : bull;
  const abs = Math.abs(score);
  let grade, action;
  if (abs < 3) { grade = 'C'; action = agrees ? 'Mixed — wait for alignment' : 'Mixed — trend not confirmed'; }
  else if (agrees && abs >= 6) { grade = 'A'; action = 'Take — trend fully aligned'; }
  else if (agrees) { grade = 'B'; action = 'Okay — partial alignment'; }
  else if (abs >= 6) { grade = 'E'; action = 'Skip — trend against the card'; }
  else { grade = 'D'; action = 'Avoid — trend leans against'; }
  return {
    enough: true,
    score,
    max: 10,
    grade,
    action,
    fan,
    slope: Number(slope.toFixed(2)),
    abovePct: Math.round(above * 100),
    gann: gann === 1 ? 'up' : gann === -1 ? 'down' : 'flat',
    higherHighs,
    bars: bars.length,
  };
}

/** Snapshot (persisted futures file shape) → card.cte payload. */
export function cteForCard(snapshot, { session, bias }) {
  try {
    const candles = liveCandles(snapshot?.months, session);
    const near = Array.isArray(snapshot?.months) ? snapshot.months.find(m => m?.date >= session) ?? snapshot.months[0] : null;
    return computeCte(candles, Number(near?.prevClose), bias);
  } catch {
    return { enough: false, score: null, grade: null, action: 'CTE unavailable' };
  }
}

/** Record an advisory CTE sample without changing outcome or pricing fields. */
export function recordCtePath(card, cte, at, limit = 96) {
  if (!card || !cte || !Number.isFinite(at)) return false;
  if (cte.enough !== true || !Number.isFinite(cte.score)) {
    if (card.cte == null) { card.cte = cte; return true; }
    return false;
  }

  let changed = false;
  if (JSON.stringify(card.cte ?? null) !== JSON.stringify(cte)) {
    card.cte = cte;
    changed = true;
  }
  const path = Array.isArray(card.ctePath) ? [...card.ctePath] : [];
  const maxEntries = Number.isSafeInteger(limit) && limit > 0 ? limit : 96;
  const last = path.at(-1);
  if (last?.score === cte.score) {
    if (last.t !== at || last.grade !== cte.grade) {
      path[path.length - 1] = { ...last, t: at, grade: cte.grade ?? '—' };
      changed = true;
    }
  } else {
    path.push({ t: at, score: cte.score, grade: cte.grade ?? '—' });
    changed = true;
  }
  if (path.length > maxEntries) {
    path.splice(0, path.length - maxEntries);
    changed = true;
  }
  if (!Array.isArray(card.ctePath) || changed) card.ctePath = path;
  return changed;
}
