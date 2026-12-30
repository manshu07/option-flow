import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { SymbolMark } from '@/components/common/SymbolMark';
import { CaretLeftIcon, CaretRightIcon, CheckIcon, MinusIcon, XIcon } from '@/assets/svg/icons';
import { expiryDisplay } from '@/components/common/expiryDisplay';
import { fmtPrice } from '@/utils/formatters';
import { candlesFromCloses } from './diagramModel';
import { MINUTE } from './flowChartModel';
import { useFlowFocus, type FocusState } from './flowFocus';
import { buildUpText, ChangeText, DotMeter, signedText, Spark, toneOf, windowCandles } from './FlowParts';
import { type CombinedPremiumRead, captureGapLabel, captureGaps, clockOf, combinedPremiumRead, compactUnits, levelText, type FlowLevel, type FlowSide, type FlowStock, type MarketFlow } from './marketFlowModel';
import { useBox } from './useBox';
import { useRememberedChoice } from '@/lib/remembered';

/** The detail chart's candle size: Auto keeps the adaptive pick, the rest are fixed session-anchored minutes. */
type ChartTf = 'auto' | 1 | 5 | 15 | 30;
const CHART_TFS: readonly ChartTf[] = ['auto', 1, 5, 15, 30];

interface FlowPopupProps {
  flow: MarketFlow;
  /** On a desktop the detail opens over the other half of the column, on hover; elsewhere it is a sheet, on a tap. */
  mode: 'half' | 'sheet';
}

const SHOW_DELAY_MS = 70;
const HIDE_DELAY_MS = 90;

/**
 * The detail of one underlying: its future through the window with the
 * window's base, the zone and the option levels drawn in, and the reading in
 * figures. It follows the board's focus on its own (the board does not
 * re-render for it): a tile or card under the pointer shows it, a click pins
 * it with its links and a close button, Escape lets it go.
 *
 * On a desktop the hover preview takes the OTHER half of the right column (a
 * bullish tile's detail over the bearish half), so the chart and the line it
 * lights stay in view. A click opens the full detail over the whole column
 * (owner, 26 Oct 2026: "make the pop-up better"): a taller chart, every
 * conviction check in words, ← → to step through the side's list, and the
 * close and step controls in the app's own icons.
 */
export function FlowPopup({ flow, mode }: FlowPopupProps) {
  const focus = useFlowFocus();
  const [shown, setShownState] = useState<FocusState | null>(null);
  const shownRef = useRef<FocusState | null>(null);
  const timer = useRef(0);
  useEffect(() => {
    const setShown = (next: FocusState | null) => { shownRef.current = next; setShownState(next); };
    return focus.subscribe(state => {
      window.clearTimeout(timer.current);
      const wanted = state.symbol && (state.pinned || (mode === 'half' && state.origin !== 'chart')) ? state : null;
      // Leaving waits a beat too: crossing the gap between two tiles does not close and reopen it.
      if (!wanted) {
        if (shownRef.current?.pinned || state.symbol || state.sector) setShown(null);
        else if (shownRef.current) timer.current = window.setTimeout(() => setShown(null), HIDE_DELAY_MS);
        return;
      }
      // Moving from one tile to the next swaps at once; arriving from nowhere waits a beat, so a sweep across the board does not flash.
      if (shownRef.current || wanted.pinned) setShown(wanted);
      else timer.current = window.setTimeout(() => setShown(wanted), SHOW_DELAY_MS);
    });
  }, [focus, mode]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  // While a detail is pinned, ← and → step to the neighbour in its side's list.
  const step = useRef<(by: number) => void>(() => {});
  useEffect(() => {
    if (!shown?.pinned) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable]')) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); step.current(event.key === 'ArrowRight' ? 1 : -1); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [shown?.pinned]);

  const stock = useMemo(() => (shown?.symbol ? flow.stocks.find(item => item.symbol === shown.symbol) ?? null : null), [shown, flow.stocks]);
  if (!shown || !stock) return null;
  const full = shown.pinned && mode === 'half';
  const where = mode === 'sheet' ? 'is-sheet' : full ? 'is-full' : stock.side === 'bearish' ? 'is-top' : 'is-bottom';
  const list = stock.side === 'bullish' ? flow.bullish : stock.side === 'bearish' ? flow.bearish : null;
  const at = list ? list.findIndex(item => item.symbol === stock.symbol) : -1;
  const prev = list && at > 0 ? list[at - 1] : null;
  const next = list && at >= 0 && at < list.length - 1 ? list[at + 1] : null;
  step.current = by => { const target = by > 0 ? next : prev; if (target) focus.togglePin(target.symbol, 'key'); };
  return (
    <div className={`mf-popup ${where} ${toneOf(stock)}${shown.pinned ? ' is-pinned' : ''}`} role={shown.pinned ? 'dialog' : 'tooltip'} aria-label={`${stock.symbol} in detail`}>
      <header className="mf-popup__head">
        <SymbolMark symbol={stock.symbol} kind={stock.kind} size={30} showTitle={false} className="mf-logo mf-popup__logo" />
        <span className="mf-popup__id">
          <b>{stock.symbol}</b>
          {/* Full name on hover (owner 2026-12-30: names truncated with no recovery) */}
          <span title={`${stock.name}${stock.kind === 'stock' ? ` · ${stock.sectorLabel}` : ' · Index'}`}>{stock.name}{stock.kind === 'stock' ? ` · ${stock.sectorLabel}` : ' · Index'}</span>
        </span>
        <span className="mf-popup__spark"><Spark stock={stock} width={64} height={22} /></span>
        <span className="mf-popup__price">
          <b>₹{fmtPrice(stock.fut?.price ?? stock.spot)}</b>
          <ChangeText value={stock.changePct} />
          {stock.fut && <span className={`mf-num ${toneOf(stock)}`}>{signedText(stock.fut.priceChange)}</span>}
        </span>
        {shown.pinned && (
          <span className="mf-popup__tools">
            {list && (
              <>
                <button type="button" className="mf-popup__tool" aria-label={prev ? `Previous: ${prev.symbol}` : 'No previous stock'} aria-keyshortcuts="ArrowLeft" title={prev ? `Previous: ${prev.symbol}` : undefined} disabled={!prev} onClick={() => step.current(-1)}><CaretLeftIcon size={16} /></button>
                <span className="mf-popup__count" aria-hidden="true">{at + 1}/{list.length}</span>
                <button type="button" className="mf-popup__tool" aria-label={next ? `Next: ${next.symbol}` : 'No next stock'} aria-keyshortcuts="ArrowRight" title={next ? `Next: ${next.symbol}` : undefined} disabled={!next} onClick={() => step.current(1)}><CaretRightIcon size={16} /></button>
              </>
            )}
            <button type="button" className="mf-popup__tool mf-popup__close" aria-label="Close the detail" aria-keyshortcuts="Escape" title="Close" onClick={() => focus.clear()}><XIcon size={16} /></button>
          </span>
        )}
      </header>
      <MiniChart stock={stock} window={flow.window} />
      {<CombinedPremiumBlock stock={stock} />}
      <dl className="mf-popup__facts">
        <div><dt>Rank</dt><dd>{stock.rank != null && list ? <>#{stock.rank} <small>of {list.length} {stock.side === 'bullish' ? 'up' : 'down'}</small></> : <small>Flat, inside ±{flow.floorPct}%</small>}</dd></div>
        <div><dt>Build-up</dt><dd className={`mf-tone is-${stock.side ?? 'flat'}`}>{buildUpText(stock)}</dd></div>
        <div><dt>Conviction</dt><dd>{stock.checks.length ? <DotMeter checks={stock.checks} count /> : <small>—</small>}</dd></div>
        <div><dt>Open Interest</dt><dd><ChangeText value={stock.oiChangePct} digits={1} neutral />{stock.fut && <small> {compactUnits(stock.fut.oi)}</small>}</dd></div>
        <div><dt>Support</dt><dd className="is-put">{levelPair(stock.support, stock.support2, 'S')}</dd></div>
        <div><dt>Resistance</dt><dd className="is-call">{levelPair(stock.resistance, stock.resistance2, 'R')}</dd></div>
        <div className="is-wide"><dt>Zone</dt><dd>{stock.zone ? <>{fmtPrice(stock.zone.low)}–{fmtPrice(stock.zone.high)} <small>{clockOf(stock.zone.from)}–{clockOf(stock.zone.to)}</small></> : <small>None</small>}</dd></div>
      </dl>
      {full && stock.checks.length > 0 && (
        <section className="mf-popup__checks" aria-label="Why it ranks here">
          <h4>Why it ranks here</h4>
          <ul>
            {stock.checks.map(check => (
              <li key={check.id} className={check.pass == null ? 'is-unknown' : check.pass ? 'is-held' : 'is-open'}>
                <span className="mf-popup__mark" aria-hidden="true">{check.pass == null ? <MinusIcon size={12} /> : check.pass ? <CheckIcon size={12} /> : <XIcon size={12} />}</span>
                <span><b>{check.label}</b><small>{check.note}</small></span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {shown.pinned ? (
        <footer className="mf-popup__foot">
          <span>{pcrText(stock)}Levels from the {expiryDisplay(stock.expiry).label} expiry</span>
        </footer>
      ) : (
        <p className="mf-popup__hint">Click to keep it open · {pcrText(stock)}levels from the {expiryDisplay(stock.expiry).label} expiry</p>
      )}
    </div>
  );
}

const pcrText = (stock: FlowStock) => (stock.options.pcr != null ? `PCR ${stock.options.pcr.toFixed(2)} · ` : '');

const levelPair = (first: FlowLevel | null, second: FlowLevel | null, letter: string) => {
  if (!first) return <small>None</small>;
  return <>{letter}1 {levelText(first.strike)}{second && <small> · {letter}2 {levelText(second.strike)}</small>}</>;
};

/**
 * The future through the window: candles from its minute closes, the base as a dashed
 * rule (the previous close for the day, the window's first candle for 1h and
 * 15m), the zone as a box over its time and price, and the option levels as
 * rules labelled at the right when they sit near the session's range.
 */
function MiniChart({ stock, window: win }: { stock: FlowStock; window: MarketFlow['window'] }) {
  const [ref, box] = useBox<HTMLDivElement>();
  const [tf, setTf] = useRememberedChoice<ChartTf>('marketFlow.miniChart.tf:v1', CHART_TFS, 'auto');
  const gapPatternId = `mf-mini-gap-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  // Minimum 30 bars per timeframe: start from the window, extend to the full
  // session when the window is too short, then cap the bucket size so at least
  // 30 bars render. All drawn features (levels, zone, base, tags) are kept.
  const winCandles = windowCandles(stock);
  const desiredSpan = tf === 'auto' ? (winCandles.length > 120 ? 5 : winCandles.length > 30 ? 2 : 1) : tf;
  const candles = winCandles.length < 30 * desiredSpan && stock.candles.length ? stock.candles : winCandles;
  const gaps = captureGaps(candles);
  const gapLabel = captureGapLabel(gaps);
  const span = Math.max(1, Math.min(desiredSpan, Math.floor(candles.length / 30) || 1));
  const note = stock.futures === 'pending' ? 'Loading future…' : stock.futures === 'failed' ? 'Could not load future' : stock.futures === 'unavailable' ? 'No future listed for this underlying' : candles.length < 2 ? 'Too few minutes yet for a line' : null;
  const { width: w, height: h } = box;
  const chartH = Math.max(1, h - 14);
  let body = null;
  if (!note && w > 0 && h > 0) {
    const pad = { top: 8, right: 80, bottom: 18, left: 6 };
    let low = Infinity;
    let high = -Infinity;
    for (const candle of candles) {
      low = Math.min(low, candle.close, Number.isFinite(candle.low) ? (candle.low as number) : candle.close);
      high = Math.max(high, candle.close, Number.isFinite(candle.high) ? (candle.high as number) : candle.close);
    }
    const base = stock.fut?.priceFrom ?? null;
    if (base != null) { low = Math.min(low, base); high = Math.max(high, base); }
    if (stock.zone) { low = Math.min(low, stock.zone.low); high = Math.max(high, stock.zone.high); }
    const range = Math.max(high - low, (stock.fut?.price ?? stock.spot) * 0.002);
    const levels: Array<[string, FlowLevel]> = [];
    for (const [name, level] of [['S1', stock.support], ['S2', stock.support2], ['R1', stock.resistance], ['R2', stock.resistance2]] as Array<[string, FlowLevel | null]>) {
      if (level && level.strike >= low - range * 0.6 && level.strike <= high + range * 0.6) levels.push([name, level]);
    }
    for (const [, level] of levels) { low = Math.min(low, level.strike); high = Math.max(high, level.strike); }
    const margin = (high - low) * 0.06 || range * 0.06;
    low -= margin; high += margin;
    // Candles bucketed at the (capped) span so at least 30 bars render.
    const bars = candlesFromCloses(candles, span);
    // A bucket starts at the session clock, which can sit before the window's first minute: the axis follows.
    const t0 = Math.min(stock.fut?.from ?? candles[0].at, bars[0].at);
    const t1 = candles[candles.length - 1].at + MINUTE;
    const x = (t: number) => pad.left + ((t - t0) / Math.max(1, t1 - t0)) * (w - pad.left - pad.right);
    const y = (price: number) => pad.top + (1 - (price - low) / (high - low)) * (chartH - pad.top - pad.bottom);
    const last = candles[candles.length - 1];
    const bw = Math.max(1.2, ((w - pad.left - pad.right) / Math.max(1, bars.length)) * 0.62);
    // Level tags are kept 12px apart at the right edge.
    const tags = [...levels.map(([name, level]) => ({ name: `${name} ${levelText(level.strike)}`, y: y(level.strike), cls: name.startsWith('S') ? 'is-put' : 'is-call' })),
      ...(base != null ? [{ name: win === 'day' ? `Prev ${fmtPrice(base)}` : `From ${fmtPrice(base)}`, y: y(base), cls: 'is-base' }] : [])].sort((a, b) => a.y - b.y);
    // Tags stay 14px apart (they touched at 12px: "Prev 1990.60" sat on "S2 1900").
    for (let i = 1; i < tags.length; i++) if (tags[i].y - tags[i - 1].y < 14) tags[i].y = tags[i - 1].y + 14;
    const ticks = [t0, t0 + (t1 - t0) / 2, t1];
    body = (
      <svg width={w} height={chartH} viewBox={`0 0 ${w} ${chartH}`} role="img" aria-label={`${stock.symbol} future, ${candles.length} minutes, from ${fmtPrice(candles[0].close)} to ${fmtPrice(last.close)}`}>
        <defs>
          <pattern id={gapPatternId} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="var(--text-muted)" strokeOpacity="0.28" strokeWidth="2" />
          </pattern>
        </defs>
        {gaps.map(gap => <rect key={`${gap.from}-${gap.to}`} className="mf-mini__gap" x={x(gap.from + MINUTE)} width={Math.max(2, x(gap.to) - x(gap.from + MINUTE))} y={pad.top} height={chartH - pad.top - pad.bottom} fill={`url(#${gapPatternId})`} opacity="0.7" />)}
        {stock.zone && stock.zone.to > t0 && (
          <rect className="mf-mini__zone" x={x(Math.max(t0, stock.zone.from))} width={Math.max(3, x(Math.min(t1, stock.zone.to)) - x(Math.max(t0, stock.zone.from)))}
            y={y(stock.zone.high)} height={Math.max(3, y(stock.zone.low) - y(stock.zone.high))} rx="2" />
        )}
        {levels.map(([name, level]) => <line key={name} className={`mf-mini__level ${name.startsWith('S') ? 'is-put' : 'is-call'}`} x1={pad.left} x2={w - pad.right + 4} y1={y(level.strike)} y2={y(level.strike)} />)}
        {base != null && <line className="mf-mini__base" x1={pad.left} x2={w - pad.right + 4} y1={y(base)} y2={y(base)} />}
        {bars.map(bar => {
          const cx = x(bar.at + (span * MINUTE) / 2);
          return (
            <g key={bar.at} className={bar.close >= bar.open ? 'is-up' : 'is-down'}>
              <line className="mf-mini__wick" x1={cx} x2={cx} y1={y(bar.high)} y2={y(bar.low)} />
              <rect className="mf-mini__body" x={cx - bw / 2} width={bw} y={y(Math.max(bar.open, bar.close))} height={Math.max(1, Math.abs(y(bar.open) - y(bar.close)))} />
            </g>
          );
        })}
        <circle className="mf-mini__dot" cx={x(last.at + MINUTE)} cy={y(last.close)} r="3" />
        {tags.map(tag => <text key={tag.name} className={`mf-mini__tag ${tag.cls}`} x={w - pad.right + 8} y={tag.y + 3.5}>{tag.name}</text>)}
        {ticks.map((t, i) => <text key={i} className="mf-mini__time" x={x(t)} y={chartH - 4} textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}>{clockOf(t)}</text>)}
      </svg>
    );
  }
  return (
    <div className="mf-mini" ref={ref}>
      {note ? <p className="mf-mini__note">{note}</p> : <>{body}<p className="mf-mini__gap-note" style={{ position: 'absolute', right: 0, bottom: 0, left: 0, margin: 0, padding: '1px 4px', color: 'var(--text-muted)', fontSize: 10, lineHeight: 1.2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{gapLabel}</p></>}
      {body != null && (
        <label className="mf-mini__tf">
          <select aria-label="Chart timeframe" value={String(tf)} onChange={event => setTf((event.currentTarget.value === 'auto' ? 'auto' : Number(event.currentTarget.value)) as ChartTf)}>
            <option value="auto">Auto</option>
            <option value="1">1m</option>
            <option value="5">5m</option>
            <option value="15">15m</option>
            <option value="30">30m</option>
          </select>
        </label>
      )}
    </div>
  );
}

/**
 * Owner's combined-premium reference (2026-12-14): the same-strike opposite
 * side's premium path mirrored below the traded leg's own path — lines
 * separating = trend supports the trade, both flat = sideways (wait).
 *
 * Data sources: Pulse stocks carry the embedded mirror path (mirrorCandles);
 * Option Board cards parse strike/side from their id (…7400CE) and Order Flow
 * underlyings use the ATM pair — both fetch /api/chains/<underlying> (today's
 * captured chain, slimmed CE/PE ltp paths, module-cached per symbol).
 */
const chainCache = new Map<string, Promise<ChainPaths>>();
interface ChainPaths { at: number[]; ce: Array<number | null>; pe: Array<number | null>; strikes: number[]; spot: number | null }
function fetchChainPaths(underlying: string): Promise<ChainPaths> {
  const hit = chainCache.get(underlying);
  if (hit) return hit;
  const p = fetch(`/api/chains/${encodeURIComponent(underlying)}`)
    .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then((d: { snapshots: Array<{ at: number; strikes: Array<[number, number | null, number | null]>; spot: number | null }> }): ChainPaths => {
      const at = d.snapshots.map(s => s.at);
      const strikes = [...new Set(d.snapshots.flatMap(s => s.strikes.map(r => r[0])))].sort((a, b) => a - b);
      const lastOf = (side: 1 | 2) => strikes.map(st => {
        let v: number | null = null;
        for (const s of d.snapshots) { const row = s.strikes.find(r => r[0] === st); if (row && row[side] != null) v = row[side]; }
        return v;
      });
      return { at, ce: lastOf(1), pe: lastOf(2), strikes, spot: d.snapshots.at(-1)?.spot ?? null };
    });
  chainCache.set(underlying, p);
  p.catch(() => chainCache.delete(underlying));
  return p;
}

function strikeSeries(chain: { at: number[]; ce: (number | null)[]; pe: (number | null)[]; strikes: number[] }, strike: number) {
  const idx = chain.strikes.indexOf(strike);
  if (idx < 0) return [];
  const out: Array<{ at: number; close: number }> = [];
  for (let i = 0; i < chain.at.length; i++) {
    const ce = chain.ce[idx]; const pe = chain.pe[idx];
    if (ce == null && pe == null) continue;
    out.push({ at: chain.at[i], close: (ce ?? pe) as number });
  }
  return out;
}

interface VwapRead {
  direction?: string | null; callStrength?: string | null; putStrength?: string | null;
  straddle?: string | null; legsBelowVwap?: boolean | null; straddleTrend?: string | null;
  verdict?: string | null; note?: string | null; futVwap?: number | null;
}

function VwapChips({ vwap }: { vwap: VwapRead }) {
  if (!vwap.verdict) return null;
  const chip = (label: string, val: string | null | undefined, good: string | null) => (
    <span className="mf-vw__chip" data-state={val === good ? 'good' : val ? 'bad' : 'na'}>{label}: {val ?? 'n/a'}</span>
  );
  const verdictCls = vwap.verdict === 'chop-wait' ? 'is-wait' : vwap.verdict === 'trend-supported' || vwap.verdict === 'down-supported' ? 'is-supported' : 'is-na';
  return (
    <div className="mf-vw">
      <div className="mf-vw__chips">
        {chip('Direction', vwap.direction, 'up')}
        {chip('Call strength', vwap.callStrength, 'strong')}
        {chip('Put strength', vwap.putStrength, 'strong')}
        {chip('Straddle', vwap.straddle, 'expanding')}
      </div>
      <p className={`mf-vw__verdict ${verdictCls}`}>{vwap.verdict === 'chop-wait' ? 'CHOP — wait' : vwap.verdict === 'trend-supported' ? 'TREND SUPPORTED' : vwap.verdict === 'down-supported' ? 'DOWN SUPPORTED' : 'MIXED'} <small>{vwap.note}</small></p>
    </div>
  );
}

function underlyingOf(stock: FlowStock) { return stock.symbol; }

function CombinedPremiumBlock({ stock }: { stock: FlowStock }) {
  // Pulse: the adapter embeds the mirror path directly.
  if (stock.mirrorCandles && stock.combinedRead) return <CombinedPremiumEmbedded stock={stock} />;
  // Option Board cards: id is `<UNDERLYING><STRIKE><CE|PE>`; Order Flow tiles: the underlying itself, ATM pair.
  const m = /^(.+?)(\d+)(CE|PE)$/.exec(stock.symbol);
  const underlying = m ? m[1] : stock.symbol;
  const wantStrike = m ? Number(m[2]) : null;
  const [data, setData] = useState<Awaited<ReturnType<typeof fetchChainPaths>> | null>(null);
  const [vwap, setVwap] = useState<VwapRead | null>(null);
  const [paths, setPaths] = useState<{ ce: Array<{ at: number; close: number }>; pe: Array<{ at: number; close: number }>; read: CombinedPremiumRead | null; refNote?: string } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    setFailed(false); setData(null); setVwap(null); setPaths(null);
    fetchChainPaths(underlying).then(d => { if (alive) setData(d); }).catch(() => { if (alive) setFailed(true); });
    fetch(`/api/chains/${encodeURIComponent(underlying)}`).then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))).then(d => { if (alive) setVwap(d.vwap ?? null); }).catch(() => {});
    // Dhan-direct CE/PE premium paths for the traded strike (order flow + option board cards)
    if (wantStrike != null) {
      const u = underlying; const st = wantStrike; const sd = m?.[3] ?? 'CE';
      // Exact-strike first, but never let the popup hang on a slow Dhan fetch:
      // a 10s timeout falls back to the stored ATM reference curve instantly.
      const ctrl = new AbortController();
      const exactTimer = setTimeout(() => ctrl.abort(), 10_000);
      const apply = (d: { vwap?: VwapRead | null; ce?: Array<{ at: number; close: number }>; pe?: Array<{ at: number; close: number }>; read?: CombinedPremiumRead | null }, refNote?: string) => {
        if (!alive) return;
        if (d.vwap) setVwap(d.vwap);
        const ce = (d.ce ?? []).map(p => ({ at: p.at, close: p.close }));
        const pe = (d.pe ?? []).map(p => ({ at: p.at, close: p.close }));
        if (ce.length >= 2 && pe.length >= 2) {
          // Server read can be null when the 30-min window filter finds too few
          // points (sparse curves) — compute client-side over the stored path
          // instead of hiding the chart.
          const sideF: FlowSide = stock.side ?? (stock.changePct != null && stock.changePct < 0 ? 'bearish' : 'bullish');
          const read = d.read ?? combinedPremiumRead(ce, pe, sideF) ?? { read: 'wait' as const, divergence: 0, divergencePct: 0 };
          setPaths({ ce, pe, read, refNote });
        }
      };
      fetch(`/api/option-premium/${encodeURIComponent(u)}/${st}/${sd}`, { signal: ctrl.signal })
        .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
        .then((d: { vwap?: VwapRead | null; ce?: Array<{ at: number; close: number }>; pe?: Array<{ at: number; close: number }>; read?: CombinedPremiumRead | null }) => {
          clearTimeout(exactTimer);
          apply(d);
        })
        .catch(() => {
          clearTimeout(exactTimer);
          if (!alive) return;
          // ATM fallback — instant from the WS-sampled store, honestly labelled.
          fetch(`/api/option-premium/${encodeURIComponent(u)}/ATM/${sd}`)
            .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
            .then((d: { vwap?: VwapRead | null; ce?: Array<{ at: number; close: number }>; pe?: Array<{ at: number; close: number }>; read?: CombinedPremiumRead | null }) => apply(d, `ATM ${sd} reference — card strike pending`))
            .catch(() => {});
        });
    } else {
      // Tiles: no traded strike — resolve the ATM pair server-side so the
      // combined premium chart works on every tile even without a captured
      // chain file.
      const sd = stock.side === 'bearish' ? 'PE' : 'CE';
      fetch(`/api/option-premium/${encodeURIComponent(underlying)}/ATM/${sd}`).then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))).then((d: { vwap?: VwapRead | null; ce?: Array<{ at: number; close: number }>; pe?: Array<{ at: number; close: number }>; read?: CombinedPremiumRead | null }) => {
        if (!alive) return;
        if (d.vwap) setVwap(d.vwap);
        const ce = (d.ce ?? []).map(pp => ({ at: pp.at, close: pp.close }));
        const pe = (d.pe ?? []).map(pp => ({ at: pp.at, close: pp.close }));
        if (ce.length >= 2 && pe.length >= 2) {
          const sideF: FlowSide = stock.side ?? (stock.changePct != null && stock.changePct < 0 ? 'bearish' : 'bullish');
          const read = d.read ?? combinedPremiumRead(ce, pe, sideF) ?? { read: 'wait' as const, divergence: 0, divergencePct: 0 };
          setPaths({ ce, pe, read });
        }
      }).catch(() => {});
    }
    return () => { alive = false; };
  }, [stock.symbol]);
  // Chains fetch failing must NOT kill the Dhan-direct premium path — stocks
  // often have no captured chain file yet, but /api/option-premium still works.
  if (failed && !paths && !vwap) return null;
  if (!data && !paths) return <section className="mf-popup__combined" aria-label="Combined premium chart"><p className="mf-cp__read"><small>Loading combined premium…</small></p></section>;
  // paths may come from the Dhan-direct option-premium endpoint (cards) —
  // otherwise fall back to the captured chain series (ATM pair for tiles).
  const chartPaths = paths ?? (data ? (() => {
    let ceStrike = wantStrike; let peStrike = wantStrike;
    if (ceStrike == null && stock.spot) {
      const above = data.strikes.filter(st => st >= stock.spot);
      const below = data.strikes.filter(st => st <= stock.spot).reverse();
      ceStrike = above[0] ?? below[0] ?? null;
      peStrike = below[0] ?? above[0] ?? null;
    }
    if (ceStrike == null || peStrike == null) return null;
    const cePath = strikeSeries(data, ceStrike);
    const pePath = strikeSeries(data, peStrike);
    const sideF: FlowSide = stock.side ?? (stock.changePct != null && stock.changePct < 0 ? 'bearish' : 'bullish');
    const read = combinedPremiumRead(cePath, pePath, sideF);
    return cePath.length >= 2 && pePath.length >= 2 && read ? { ce: cePath, pe: pePath, read, refNote: undefined } : null;
  })() : null);
  if (!chartPaths && !vwap) return null;
  return (<>
    {vwap && <VwapChips vwap={vwap} />}
    {chartPaths?.read && <CombinedPremiumChart cePath={chartPaths.ce} pePath={chartPaths.pe} read={chartPaths.read} windowNote={chartPaths.refNote ?? 'full session'} side={m ? m[3] : (stock.side === 'bearish' ? 'PE' : stock.side === 'bullish' ? 'CE' : undefined)} />}
  </>);
}

function CombinedPremiumEmbedded({ stock }: { stock: FlowStock }) {
  const own = stock.candles ?? [];
  const mir = stock.mirrorCandles ?? [];
  const read = stock.combinedRead;
  if (!read || own.length < 2 || mir.length < 2) return null;
  // Owner reference (Dhan app): the chart draws the FULL session path; the
  // verdict chip stays the 30-min entry read.
  return <CombinedPremiumChart cePath={[...own]} pePath={[...mir]} read={read} windowNote="full session" side={stock.side === 'bearish' ? 'PE' : stock.side === 'bullish' ? 'CE' : undefined} />;
}

function CombinedPremiumChart({ cePath, pePath, read, windowNote, side }: { cePath: Array<{ at: number; close: number }>; pePath: Array<{ at: number; close: number }>; read: NonNullable<ReturnType<typeof combinedPremiumRead>>; windowNote?: string; side?: string }) {
  if (cePath.length < 2 || pePath.length < 2) return null;
  const w = 640; const h = 240; const pad = { top: 22, right: 14, bottom: 10, left: 46 };
  const t0 = Math.min(cePath[0].at, pePath[0].at); const t1 = Math.max(cePath[cePath.length - 1].at, pePath[pePath.length - 1].at);
  const vals = [...cePath.map(c => c.close), ...pePath.map(c => -c.close)];
  const lo = Math.min(...vals); const hi = Math.max(...vals);
  const range = Math.max(hi - lo, 1);
  // ±% scale labels like the Dhan reference: premium change vs the session's
  // first CE print (the base both legs are mirrored around).
  const base = Math.max(1, Math.abs(cePath[0].close) || Math.abs(pePath[0].close));
  const pct = (v: number) => `${v >= 0 ? '+' : ''}${Math.round((v / base) * 1000) / 10}%`;
  const x = (t: number) => pad.left + ((t - t0) / Math.max(1, t1 - t0)) * (w - pad.left - pad.right);
  const y = (v: number) => pad.top + (1 - (v - lo) / range) * (h - pad.top - pad.bottom);
  const line = (series: { at: number; close: number }[], neg: boolean) => series.map((c, i) => `${i ? 'L' : 'M'}${x(c.at).toFixed(1)},${y(neg ? -c.close : c.close).toFixed(1)}`).join(' ');
  const cls = read.read === 'supported' ? 'is-supported' : 'is-wait';
  const time = (t: number) => new Date(t + 5.5 * 3600_000).toISOString().slice(11, 16);
  return (
    <section className={`mf-popup__combined ${cls}`} aria-label="Combined premium chart">
      <h4>Combined premium{windowNote ? <span className="mf-cp__win"> · {windowNote}</span> : null}</h4>
      <svg viewBox={`0 0 ${w} ${h}`} className="mf-cp__svg" role="img" preserveAspectRatio="none">
        <line x1={pad.left} x2={w - pad.right} y1={y(0)} y2={y(0)} className="mf-cp__zero" />
        <text x={pad.left - 4} y={pad.top + 4} textAnchor="end" className="mf-cp__pct mf-cp__pct--hi">{pct(hi)}</text>
        <text x={pad.left - 4} y={h - pad.bottom} textAnchor="end" className="mf-cp__pct mf-cp__pct--lo">{pct(lo)}</text>
        <text x={pad.left - 4} y={y(0) + 3} textAnchor="end" className="mf-cp__pct">0%</text>
        <path d={line(cePath, false)} fill="none" strokeWidth={1.6} className="mf-cp__own" />
        <path d={line(pePath, true)} fill="none" strokeWidth={1.6} className="mf-cp__mirror" />
        <text x={pad.left} y={h - 1} className="mf-cp__tlabel">{time(t0)}</text>
        <text x={w - pad.right} y={h - 1} textAnchor="end" className="mf-cp__tlabel">{time(t1)}</text>
      </svg>
      {read.read === 'supported'
        ? <p className="mf-cp__action is-buy">BUY {side ?? 'this side'} ✓ <small>· trend support — {pct(hi)} path vs {pct(lo)} · 30-min divergence {read.divergencePct}%</small></p>
        : <p className="mf-cp__action is-wait">WAIT <small>· sideways — no entry · 30-min divergence only {read.divergencePct}%</small></p>}
    </section>
  );
}
