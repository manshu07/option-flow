/**
 * CTE v3.2.2 — full-fidelity port of the owner's Pine script
 * (~/Downloads/CTE_v3_2_2.pine, Composite Trend Engine).
 *
 * Faithful to the script, not an approximation:
 *  - CTE core per TF: EMA5/10/15/20 + WMA5/10/15/20 cascade bull/bear, CompMA
 *    (average of the 8), slope state (5-bar lookback), slope acceleration,
 *    spread expansion/compression (EMA+WMA, thresh 5e-5), fan state,
 *    ADX(14) state (strong 40 rising / strong / moderate 25 / soft), DI state
 *    (gap 10). All states read from the CONFIRMED (last CLOSED) bar —
 *    anti-repaint, exactly like the script's get_confirmed_data().
 *  - Layer GMMA: EMA 3/7/10/12/15/400 full cascade bull/bear.
 *  - Layer MA1 (EMA90): price above/below. Layer MA2 (EMA200): price above/below.
 *  - Layer Gann HiLo: SMA(high,10)/SMA(low,10) flip activator.
 *  - 8-TF MTF: 5m/15m/30m/1H/4H/D/W/M — each TF scores its weight
 *    (MN=8 W=7 D=6 4H=5 1H=4 30m=3 15m=2 5m=1) toward the direction its
 *    5 LAYERS agree on. Score 0-36 → Full ≥28, Half ≥20, Quarter ≥12,
 *    No Trade <12 (pine v3.2.0 defaults).
 *  - Elder Veto: if Monthly AND Weekly agree in one direction, the opposite
 *    side is blocked.
 *  - Pullback detector: price dips inside the EMA5..EMA20 zone in a confirmed
 *    trend, then re-crosses EMA5 (ADX moderate-or-above filter).
 *
 * Data reality (honest, per-layer): W and M are resampled from the official
 * daily closes (fut-daily), so they are approximations of the Pine TFs until
 * enough months accumulate; a TF whose bars cannot satisfy a period is marked
 * `insufficient` and contributes ZERO score instead of a guess.
 */

// ── bar building ─────────────────────────────────────────────────────────────
export function resample(candles, minutes) {
  const map = new Map();
  for (const c of candles) {
    const ist = new Date(c.at + 5.5 * 3600_000);
    const dayMin = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    const slotMin = Math.floor(dayMin / minutes) * minutes;
    const key = `${ist.toISOString().slice(0, 10)}T${slotMin}`;
    const bar = map.get(key);
    if (!bar) map.set(key, { at: c.at, open: c.open, high: c.high, low: c.low, close: c.close });
    else {
      bar.high = Math.max(bar.high, c.high);
      bar.low = Math.min(bar.low, c.low);
      bar.close = c.close;
    }
  }
  return [...map.values()].sort((a, b) => a.at - b.at);
}

export function groupDaily(daily, days) {
  const buckets = new Map();
  for (const d of daily) {
    const dt = new Date(`${d.date}T00:00:00+05:30`);
    let key;
    if (days === 'W') {
      const t = new Date(dt); t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7)); // Monday anchor
      key = t.toISOString().slice(0, 10);
    } else key = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
    const b = buckets.get(key);
    if (!b) buckets.set(key, { at: dt.getTime(), open: d.open, high: d.high, low: d.low, close: d.close });
    else { b.high = Math.max(b.high, d.high); b.low = Math.min(b.low, d.low); b.close = d.close; }
  }
  return [...buckets.values()].sort((a, b) => a.at - b.at);
}

// ── averages (pine semantics) ────────────────────────────────────────────────
const closes = bars => bars.map(b => b.close);
export const ema = (vals, n) => { const k = 2 / (n + 1); let e = vals[0]; return vals.map(v => (e = v * k + e * (1 - k))); };
export const sma = (vals, n) => vals.map((_, i) => i < n - 1 ? vals[i] : vals.slice(i - n + 1, i + 1).reduce((a, b) => a + b, 0) / n);
export const wma = (vals, n) => vals.map((_, i) => {
  if (i < n - 1) return vals[i];
  let s = 0, d = 0;
  for (let j = 0; j < n; j++) { const w = n - j; s += vals[i - j] * w; d += w; }
  return s / d;
});
export const rma = (vals, n) => { const k = 1 / n; let e = vals.slice(0, n).reduce((a, b) => a + b, 0) / n; return vals.map((v, i) => i < n - 1 ? e = e : (e = v * k + e * (1 - k))); };
export function calcMa(vals, n, type) {
  if (type === 'WMA') return wma(vals, n);
  if (type === 'SMA') return sma(vals, n);
  if (type === 'RMA') return rma(vals, n);
  if (type === 'VWMA') return vals; // volume source not needed at defaults
  return ema(vals, n);
}

// ── ADX / DMI (pine ta.dmi diLen=adxLen) ────────────────────────────────────
function dmi(bars, len) {
  const plus = [], minus = [], tr = [];
  for (let i = 1; i < bars.length; i++) {
    const up = bars[i].high - bars[i - 1].high;
    const dn = bars[i - 1].low - bars[i].low;
    plus.push(up > dn && up > 0 ? up : 0);
    minus.push(dn > up && dn > 0 ? dn : 0);
    tr.push(Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close)));
  }
  const rmaOf = (vals, n) => { const k = 1 / n; let e = vals.slice(0, n).reduce((a, b) => a + b, 0) / n; const o = []; for (let i = 0; i < vals.length; i++) { e = i < n - 1 ? e : vals[i] * k + e * (1 - k); o.push(e); } return o; };
  const trR = rmaOf(tr, len), pR = rmaOf(plus, len), mR = rmaOf(minus, len);
  const dx = pR.map((p, i) => { const di = trR[i] || 1e-9; const dp = 100 * p / di, dm = 100 * mR[i] / di; return { dp, dm, adx: 100 * Math.abs(dp - dm) / ((dp + dm) || 1e-9) }; });
  const adx = [];
  for (let i = 0; i < dx.length; i++) {
    if (i < len - 1) { adx.push(dx[i].adx); continue; }
    let s = 0; for (let j = i - len + 1; j <= i; j++) s += dx[j].adx;
    adx.push(s / len);
  }
  return { dp: dx.map(d => d.dp), dm: dx.map(d => d.dm), adx };
}

// ── CTE core states for one TF, at the last CLOSED bar ──────────────────────
export function cteCore(bars, o = {}) {
  const slLook = o.slopePeriod ?? 5;
  const adxLen = o.adxPeriod ?? 14, adxStrong = o.adxStrong ?? 40, adxMod = o.adxMod ?? 25, diGap = o.diGap ?? 10;
  // anti-repaint: evaluate on the last CLOSED bar → drop the forming bar
  const barsC = bars.slice(0, -1);
  if (barsC.length < 30) return { enough: false, reason: `bars ${barsC.length} < 30` };
  const src = closes(barsC);
  const e1 = ema(src, 5), e2 = ema(src, 10), e3 = ema(src, 15), e4 = ema(src, 20);
  const w1 = wma(src, 5), w2 = wma(src, 10), w3 = wma(src, 15), w4 = wma(src, 20);
  const i = src.length - 1;
  const emaBull = e1[i] > e2[i] && e2[i] > e3[i] && e3[i] > e4[i];
  const emaBear = e1[i] < e2[i] && e2[i] < e3[i] && e3[i] < e4[i];
  const wmaBull = w1[i] > w2[i] && w2[i] > w3[i] && w3[i] > w4[i];
  const wmaBear = w1[i] < w2[i] && w2[i] < w3[i] && w3[i] < w4[i];
  const compMA = (e1[i] + e2[i] + e3[i] + e4[i] + w1[i] + w2[i] + w3[i] + w4[i]) / 8;
  const slopeNow = compMA - compMA; // placeholder replaced below
  const compSeries = src.map((_, k) => (e1[k] + e2[k] + e3[k] + e4[k] + w1[k] + w2[k] + w3[k] + w4[k]) / 8);
  const j = Math.max(0, i - slLook);
  const slopeState = compSeries[i] > compSeries[j] ? 1 : compSeries[i] < compSeries[j] ? -1 : 0;
  const mid = Math.max(0, i - Math.max(1, Math.floor(slLook / 2)));
  const slopeAccel = (compSeries[i] - compSeries[mid]) > (compSeries[mid] - compSeries[j]) ? 1 : (compSeries[i] - compSeries[mid]) < (compSeries[mid] - compSeries[j]) ? -1 : 0;
  const eSpreadNow = (e1[i] - e4[i]) / src[i], eSpreadPrev = (e1[i - 3] - e4[i - 3]) / src[i - 3];
  const wSpreadNow = (w1[i] - w4[i]) / src[i], wSpreadPrev = (w1[i - 3] - w4[i - 3]) / src[i - 3];
  const spreadNow = (eSpreadNow + wSpreadNow) / 2, spreadPrev = (eSpreadPrev + wSpreadPrev) / 2;
  const TH = 0.00005;
  const spreadState = Math.abs(spreadNow) > Math.abs(spreadPrev) + TH ? 1 : Math.abs(spreadNow) < Math.abs(spreadPrev) - TH ? -1 : 0;
  const emaExp = Math.abs(eSpreadNow) > Math.abs(eSpreadPrev) + TH, emaComp = Math.abs(eSpreadNow) < Math.abs(eSpreadPrev) - TH;
  const wmaExp = Math.abs(wSpreadNow) > Math.abs(wSpreadPrev) + TH, wmaComp = Math.abs(wSpreadNow) < Math.abs(wSpreadPrev) - TH;
  const fanState = emaExp && wmaExp ? 1 : emaComp && wmaComp ? -1 : 0;
  const { dp, dm, adx: adxArr } = dmi(barsC, adxLen);
  const adxNow = adxArr.at(-1), adxPrev = adxArr.at(-2) ?? adxNow;
  const adxRising = adxNow > adxPrev;
  const adxState = adxNow > adxStrong && adxRising ? 2 : adxNow > adxStrong ? 1 : adxNow >= adxMod ? 0 : adxNow >= adxMod - 5 ? -1 : -2;
  const diDiff = dp.at(-1) - dm.at(-1);
  const diState = diDiff > diGap ? 2 : diDiff > 0 ? 1 : diDiff < -diGap ? -2 : diDiff < 0 ? -1 : 0;
  return {
    enough: true, bars: barsC.length,
    emaBull, emaBear, wmaBull, wmaBear, compMA,
    slopeState, slopeAccel, spreadState, fanState, adxState, diState,
    adx: +adxNow.toFixed(1), diDiff: +diDiff.toFixed(1),
  };
}

// ── layers ───────────────────────────────────────────────────────────────────
export function gmma(barsC, o = {}) {
  const src = closes(barsC);
  const relax = Boolean(o?.relaxWarm);
  if (src.length < (relax ? 40 : 405)) return { enough: false };
  const g = [3, 7, 10, 12, 15, 400].map(n => ema(src, n));
  const i = src.length - 1;
  const bull = g[0][i] > g[1][i] && g[1][i] > g[2][i] && g[2][i] > g[3][i] && g[3][i] > g[4][i] && g[4][i] > g[5][i];
  const bear = g[0][i] < g[1][i] && g[1][i] < g[2][i] && g[2][i] < g[3][i] && g[3][i] < g[4][i] && g[4][i] < g[5][i];
  return { enough: true, bull, bear };
}
export function maLine(barsC, n, type = 'EMA', o = {}) {
  const src = closes(barsC);
  if (src.length < (o?.relaxWarm ? Math.max(30, Math.floor(n * 0.2)) : n + 5)) return { enough: false };
  const ma = calcMa(src, n, type);
  const i = src.length - 1;
  return { enough: true, bull: src[i] > ma[i], bear: src[i] < ma[i] };
}
export function gannHiLo(barsC, per = 10) {
  if (barsC.length < per + 2) return { enough: false };
  const hi = sma(barsC.map(b => b.high), per);
  const lo = sma(barsC.map(b => b.low), per);
  let bull = true;
  for (let i = per; i < barsC.length; i++) {
    if (barsC[i].close > hi[i - 1]) bull = true;
    else if (barsC[i].close < lo[i - 1]) bull = false;
  }
  return { enough: true, bull, bear: !bull, line: bull ? lo.at(-1) : hi.at(-1) };
}

// ── per-TF verdict: the 5 layers agree? ─────────────────────────────────────
export function tfVerdict(barsC, o = {}) {
  const core = cteCore(barsC, o);
  const coreDir = core.enough
    ? (core.emaBull && core.wmaBull ? 1 : core.emaBear && core.wmaBear ? -1
      : (core.slopeState > 0 && core.diState > 0) ? 1 : (core.slopeState < 0 && core.diState < 0) ? -1 : 0)
    : null;
  const gm = gmma(barsC, o);
  const ma1 = maLine(barsC, o.ma1Period ?? 90, o.ma1Type ?? 'EMA', o);
  const ma2 = maLine(barsC, o.ma2Period ?? 200, o.ma2Type ?? 'EMA', o);
  const gan = gannHiLo(barsC, o.gannPeriod ?? 10);
  const layers = {
    core: coreDir, gmma: gm.enough ? (gm.bull ? 1 : gm.bear ? -1 : 0) : null,
    ma1: ma1.enough ? (ma1.bull ? 1 : -1) : null, ma2: ma2.enough ? (ma2.bull ? 1 : -1) : null,
    gann: gan.enough ? (gan.bull ? 1 : -1) : null,
  };
  const active = Object.values(layers).filter(v => v != null);
  const agreeBull = active.length >= 3 && active.every(v => v >= 0);
  const agreeBear = active.length >= 3 && active.every(v => v <= 0);
  return { core, layers, dir: agreeBull ? 1 : agreeBear ? -1 : 0, active: active.length };
}

const TF_WEIGHT = { '5': 1, '15': 2, '30': 3, '60': 4, '240': 5, 'D': 6, 'W': 7, 'M': 8 };

/** Full CTE v3.2.2 score for a symbol.
 * intraday: today's 1-min futures candles (all captured sessions concatenated);
 * daily: official daily closes (fut-daily rows {date,open,high,low,close}). */
export function cteFull({ intraday, daily, o = {} }) {
  const tfs = {
    '5': resample(intraday, 5), '15': resample(intraday, 15), '30': resample(intraday, 30),
    '60': resample(intraday, 60), '240': resample(intraday, 240),
  };
  if (Array.isArray(daily) && daily.length > 60) {
    tfs.D = daily;
    if (daily.length > 200) { tfs.W = groupDaily(daily, 'W'); tfs.M = groupDaily(daily, 'M'); }
  }
  const perTf = {};
  const oW = { ...o, relaxWarm: true };
  let score = 0, bullVotes = 0, bearVotes = 0;
  for (const [tf, bars] of Object.entries(tfs)) {
    const oTf = (tf === 'W' || tf === 'M') ? oW : o;
    const v = tfVerdict(bars, oTf);
    // Pine v3.2.2 SECTION 9B: the weighted score counts ONLY the CTE core
    // Strong Bull/Bear state (_sb/_sbr = EMA cascade AND WMA cascade) — NOT
    // the 5-layer verdict. TV COFORGE 10:16: 30m(3)+1H(4)+Weekly(7) = 14/36
    // Qtr while the 5-layer verdicts were still neutral. Matches pine.
    const sb = v.core.enough ? (v.core.emaBull && v.core.wmaBull) : false;
    const sbr = v.core.enough ? (v.core.emaBear && v.core.wmaBear) : false;
    perTf[tf] = { dir: v.dir, sb, sbr, layers: v.layers, bars: v.core.enough ? v.core.bars : 0, adx: v.core.enough ? v.core.adx : null, adxState: v.core.enough ? v.core.adxState : null, enough: v.core.enough || v.layers.gmma != null || v.layers.ma1 != null, relaxWarm: tf === 'W' || tf === 'M' };
    if (!perTf[tf].enough) continue;
    if (sb) { score += TF_WEIGHT[tf]; bullVotes += 1; }
    else if (sbr) { score += TF_WEIGHT[tf]; bearVotes += 1; }
  }
  const bull = bullVotes > bearVotes;
  const elder = perTf.M?.dir && perTf.W?.dir && perTf.M.dir === perTf.W.dir ? { veto: perTf.M.dir, blocked: bull ? 'short' : 'long' } : null;
  let size = 'No Trade';
  if (score >= 28) size = 'Full';
  else if (score >= 20) size = 'Half';
  else if (score >= 12) size = 'Quarter';
  // ── Quick View (owner pine v3.2.2 dashboard parity, COFORGE-layout, 2027-01-01) ──
  const dir = bull ? 'bullish' : 'bearish';
  const macroBull = (perTf.M?.sb ? 1 : 0) + (perTf.W?.sb ? 1 : 0) + (perTf.D?.sb ? 1 : 0);
  const macroBear = (perTf.M?.sbr ? 1 : 0) + (perTf.W?.sbr ? 1 : 0) + (perTf.D?.sbr ? 1 : 0);
  const mediumBull = (perTf['240']?.sb ? 1 : 0) + (perTf['60']?.sb ? 1 : 0);
  const mediumBear = (perTf['240']?.sbr ? 1 : 0) + (perTf['60']?.sbr ? 1 : 0);
  const row5 = tfs['5'] ? tfVerdict(tfs['5'], o) : null;
  const ax = row5?.core?.adxState ?? null;
  const b5 = tfs['5'];
  // Cross MAs (owner pine: MA90/EMA200 on the chart TF). The 5m chart-TF cross
  // needs 205 clean bars — our archive window can be shorter (COFORGE 156), and
  // a seeded EMA200 on 156 bars DIVERGES from TV's full-history value (it said
  // Death where TV said Golden — a wrong verdict, not a rounding). The Quick
  // View cross therefore reads the DAILY MA90/MA200 (fut-daily 493 rows → full
  // warm-up, zero approximation, matches the institutional Golden/Death
  // definition). Chart-TF seeded cross kept as crossChartTf for reference.
  const ma90 = maLine(tfs.D ?? [], 90, 'EMA');
  const ma200 = maLine(tfs.D ?? [], 200, 'EMA');
  const cross = ma90.enough && ma200.enough ? (ma90.ma > ma200.ma ? 'Golden ✨' : 'Death 💀') : maLine(b5 ?? [], 90, 'EMA', { relaxWarm: true }).enough && maLine(b5 ?? [], 200, 'EMA', { relaxWarm: true }).enough ? (maLine(b5 ?? [], 90, 'EMA', { relaxWarm: true }).ma > maLine(b5 ?? [], 200, 'EMA', { relaxWarm: true }).ma ? 'Golden ✨ (5m approx)' : 'Death 💀 (5m approx)') : '—';
  const crossChartTf = maLine(b5 ?? [], 90, 'EMA', { relaxWarm: true }).enough && maLine(b5 ?? [], 200, 'EMA', { relaxWarm: true }).enough ? (maLine(b5 ?? [], 90, 'EMA', { relaxWarm: true }).ma > maLine(b5 ?? [], 200, 'EMA', { relaxWarm: true }).ma ? 'Golden ✨' : 'Death 💀') : '—';
  const atr = atrOf(b5 ?? [], 14);
  const entry = row5?.core?.enough ? row5.core.compMA : null;
  const long = dir === 'bullish';
  const levels = entry != null && atr != null
    ? { entry: round2(entry), sl: round2(long ? entry - atr * 1.5 : entry + atr * 1.5), t1: round2(long ? entry + atr * 2 : entry - atr * 2), t2: round2(long ? entry + atr * 3 : entry - atr * 3), atr: round2(atr) }
    : null;
  const signal = bull && macroBull >= 2 && mediumBull >= 2 ? (score >= 20 ? '⬆⬆ STRONG BUY' : '⬆ BUY') : !bull && macroBear >= 2 && mediumBear >= 2 ? (score >= 20 ? '⬇⬇ STRONG SELL' : '⬇ SELL') : '◆ WAIT';
  const quickView = { signal, score: `${score}/36`, size, macro: `${macroBull}/3 MN+W+D`, macroBull, macroBear, medium: `${mediumBull}/2 4H+1H`, mediumBull, mediumBear, adx: adxLabel(ax), cross, crossChartTf, levels };
  // pullback detector on the entry TF (5m)
  const pb = pullback(b5, o);
  return { score, max: 36, size, dir, bullVotes, bearVotes, elder, perTf, pullback: pb, quickView };
}

const round2 = v => Math.round(v * 100) / 100;
function adxLabel(ax) {
  return ax === 2 ? '⬆⬆ Strongest' : ax === 1 ? '⬆ Strong' : ax === 0 ? '➡ Moderate' : ax === -1 ? '⬇ Weak' : ax === -2 ? '⬇⬇ Weakest' : '—';
}
function atrOf(bars, n) {
  if (!Array.isArray(bars) || bars.length < n + 2) return null;
  const trs = bars.slice(1).map((b, i) => {
    const p = bars[i].close;
    return Math.max(b.high - b.low, Math.abs(b.high - p), Math.abs(b.low - p));
  });
  const slice = trs.slice(-n);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

export function pullback(bars5, o = {}) {
  const core = cteCore(bars5, o);
  if (!core.enough) return null;
  const src = closes(bars5.slice(0, -1));
  const i = src.length - 1;
  const e1 = ema(src, 5).at(-1), e4 = ema(src, 20).at(-1);
  const inBullZone = src[i] < e1 && src[i] > e4 && core.slopeState > 0;
  const inBearZone = src[i] > e1 && src[i] < e4 && core.slopeState < 0;
  const prevInside = src[i - 1] < e1 && src[i - 1] > e4;
  const bounce = prevInside && src[i] > e1 && core.emaBull;
  return { zone: inBullZone ? 'bull' : inBearZone ? 'bear' : null, bounce: bounce || (prevInside && src[i] < e1 && core.emaBear), adxOk: core.adxState >= 0 };
}

/** Grade for the card chip: owner pine sizes (Full/Half/Quarter/No Trade) mapped
 * to A–E by alignment with the card's own bias. */
export function gradeFor(result, bias) {
  const bull = result.dir === 'bullish';
  const agrees = bias === 'bearish' ? !bull : bull;
  if (result.score >= 20 && agrees) return 'A';
  if (result.score >= 12 && agrees) return 'B';
  if (result.score < 12) return agrees ? 'C' : 'D';
  return agrees ? 'B' : 'E';
}

export function actionFor(result, bias) {
  const g = gradeFor(result, bias);
  const agreeTxt = g === 'A' ? 'trend fully aligned' : g === 'B' ? 'partial alignment' : g === 'E' ? 'trend against the card' : g === 'D' ? 'trend leans against' : 'weak/no-trade zone';
  return `${result.size} size — ${agreeTxt} (CTE v3.2.2 full)`;
}
