import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useRef } from 'react';
import { PageBar } from '@/components/chrome/PageBar';
import { ThemeToggle } from '@/components/chrome/ThemeToggle';
import { applyTheme } from '@/lib/applyTheme';
import { useFitScrollerHeight } from '@/hooks/useFitScrollerHeight';
import { FlowBoard } from '../market-flow/FlowBoard.tsx';
import type { FlowCheck, FlowCandle, FlowLevel, FlowSector, FlowSettings, FlowStock, FlowBucket, MarketFlow } from '../market-flow/marketFlowModel.ts';
import { futuresBuildUp } from '../options-scanner/futuresModel';
import { readZone } from '../market-flow/marketFlowModel.ts';

interface PulsePathPoint { t: string; pct: number; ltp: number }
interface PulseContract {
  strike: number; side: 'CE' | 'PE'; changePct: number; ltp: number;
  path: PulsePathPoint[]; oi: number; oiChangePct: number | null; volume: number;
  flow?: string;
}
interface PulseData {
  date: string; underlying: string; expiry: string; spot: number | null; prevClose: number | null;
  pcr: number | null; maxPain: number | null; putWall: number | null; callWall: number | null;
  vix?: { value: number | null; prevClose?: number; changePct?: number | null; at?: number } | null;
  straddle: number | null; callOiChangeAvg: number | null; putOiChangeAvg: number | null;
  iv: number | null; ivChange: number | null;
  bias: number; buckets: Record<string, number | null>; atmStrike: number | null;
  upCount: number; downCount: number; total: number;
  contracts: PulseContract[]; gainers: PulseContract[]; decliners: PulseContract[];
}

const BUCKET_NAMES: Record<string, string> = {
  'CE-deep': 'Deep ITM Calls', 'CE-atm': 'ATM Calls', 'CE-otm': 'OTM Calls',
  'PE-deep': 'Deep ITM Puts', 'PE-atm': 'ATM Puts', 'PE-otm': 'OTM Puts',
};

const FLOOR_PCT = 0.3;

function epochOf(date: string, hhmm: string): number {
  return Date.parse(`${date}T${hhmm.slice(0, 2)}:${hhmm.slice(2)}:00+05:30`);
}

/** Map Pulse contracts into the board's own MarketFlow shape so FlowDiagram
 *  renders the option-chain premium paths exactly like the futures board. */
import { combinedPremiumRead } from '../market-flow/marketFlowModel';

function buildPulseFlow(data: PulseData): MarketFlow {
  const strikesSet = [...new Set(data.contracts.map(c => c.strike))].sort((a, b) => a - b);
  const chainProfile = strikesSet.map(strike => {
    const call = data.contracts.find(x => x.strike === strike && x.side === 'CE');
    const put = data.contracts.find(x => x.strike === strike && x.side === 'PE');
    return { strike, call: call?.oi ?? 0, put: put?.oi ?? 0 };
  });
  const stocks: FlowStock[] = [];
  const byStrike = new Map<number, Map<string, PulseContract>>();
  for (const c of data.contracts) {
    const m = byStrike.get(c.strike) ?? new Map<string, PulseContract>();
    m.set(c.side, c); byStrike.set(c.strike, m);
  }
  for (const c of data.contracts) {
    const side: FlowStock['side'] = c.changePct > FLOOR_PCT ? 'bullish' : c.changePct < -FLOOR_PCT ? 'bearish' : null;
    const oiFrom = Math.round(c.oi / (1 + (c.oiChangePct ?? 0) / 100 || 1));
    const candles: FlowCandle[] = c.path.map(p => ({ at: epochOf(data.date, p.t), close: p.ltp, oi: c.oi }));
    const fut = {
      contractDate: data.expiry, months: [], price: c.ltp, priceFrom: c.path[0]?.ltp ?? c.ltp,
      priceChange: c.ltp - (c.path[0]?.ltp ?? c.ltp), priceChangePct: c.changePct,
      oi: c.oi, oiFrom, oiChange: c.oi - oiFrom, oiChangePct: c.oiChangePct,
      from: candles[0]?.at ?? null, to: (candles.at(-1)?.at ?? Date.now()) + 60_000,
      buildUp: futuresBuildUp(c.ltp - (c.path[0]?.ltp ?? c.ltp), c.oi - oiFrom),
    };
    // Six moneyness buckets (owner 2026-12-03): Deep ITM / ATM / OTM × CE/PE.
    // ITM/OTM from the strike's distance from spot; ATM = within ±1%.
    const pctDiff = data.spot ? ((c.strike - data.spot) / data.spot) * 100 : 0;
    const band = Math.abs(pctDiff) <= 1 ? 'atm' : (c.side === 'CE' ? pctDiff < 0 : pctDiff > 0) ? (Math.abs(pctDiff) >= 2 ? 'deep' : null) : null;
    const sector = band === null
      ? (c.side === 'CE' ? (pctDiff < 0 ? 'CE-deep' : 'CE-otm') : (pctDiff > 0 ? 'PE-deep' : 'PE-otm'))
      : `${c.side}-${band}`;
    // Popup parity with Order Flow: the S/R pair is the contract's own
    // premium session extremes (the spot OI walls are on the UNDERLYING
    // ladder, not on this premium chart — drawing them put the lines
    // off-scale); the zone comes from the same readZone the OF board uses.
    const pathLow = Math.min(...c.path.map(p => p.ltp));
    const pathHigh = Math.max(...c.path.map(p => p.ltp));
    const lvl = (strike: number): FlowLevel => ({ strike, oi: c.oi, oiChange: null, distancePct: 0 });
    const support: FlowLevel | null = Number.isFinite(pathLow) ? lvl(pathLow) : null;
    const resistance: FlowLevel | null = Number.isFinite(pathHigh) && pathHigh > pathLow ? lvl(pathHigh) : null;
    const checks: FlowCheck[] = [      { id: 'fresh', label: 'Fresh', pass: true, note: '' },
      { id: 'spot', label: 'Spot', pass: true, note: '' },
      { id: 'day', label: 'Day', pass: null, note: '' },
      { id: 'hour', label: 'Hour', pass: null, note: '' },
      { id: 'quarter', label: 'Quarter', pass: null, note: '' },
      { id: 'options', label: 'Options', pass: true, note: '' },
      { id: 'sector', label: 'Sector', pass: null, note: '' },
    ];
    const strikeOi = chainProfile.find(p => p.strike === c.strike);
    const putOiS = strikeOi?.put ?? (c.side === 'PE' ? c.oi : 0);
    const callOiS = strikeOi?.call ?? (c.side === 'CE' ? c.oi : 0);
    const zoneRead = side ? readZone(candles, side) : { zone: null, note: 'range-bound — no build-up stretch' };
    stocks.push({
      symbol: `${c.strike}${c.side}`, name: `${data.underlying} ${c.strike} ${c.side}`, kind: 'index',
      sector, sectorLabel: BUCKET_NAMES[sector] ?? sector, lot: 25, expiry: data.expiry,
      spot: c.ltp, prevClose: c.path[0]?.ltp ?? null, spotChangePct: c.changePct,
      fut, futDay: fut, futHour: fut, futQuarter: fut, futures: 'read',
      changePct: c.changePct, source: 'futures', oiChangePct: c.oiChangePct,
      buildUp: fut.buildUp, side,
      options: { putOi: putOiS, callOi: callOiS, putOiAdded: null, callOiAdded: null, pcr: putOiS / Math.max(1, callOiS) },
      support, support2: null, resistance, resistance2: null,
      zone: zoneRead.zone,
      profile: chainProfile,
      zoneNote: zoneRead.note, checks,
      // Combined-premium reference (owner 2026-12-14): the same-strike opposite
      // side's premium path + the CE/PE divergence trend read.
      mirrorCandles: (() => {
        const mir = byStrike.get(c.strike)?.get(c.side === 'CE' ? 'PE' : 'CE');
        return mir ? mir.path.map(pp => ({ at: epochOf(data.date, pp.t), close: pp.ltp, oi: mir.oi })) : null;
      })(),
      combinedRead: (() => {
        const mir = byStrike.get(c.strike)?.get(c.side === 'CE' ? 'PE' : 'CE');
        const ownC = c.path.map(pp => ({ at: epochOf(data.date, pp.t), close: pp.ltp, oi: c.oi }));
        return combinedPremiumRead(ownC, mir ? mir.path.map(pp => ({ at: epochOf(data.date, pp.t), close: pp.ltp, oi: mir.oi })) : null, side);
      })(),
      strength: 0, rank: null, candles,
    });
  }

  const bullish = stocks.filter(s => s.side === 'bullish').sort((a, b) => (b.changePct ?? 0) - (a.changePct ?? 0));
  const bearish = stocks.filter(s => s.side === 'bearish').sort((a, b) => (a.changePct ?? 0) - (b.changePct ?? 0));
  const rangebound = stocks.filter(s => s.side == null);

  const sectorIds = [...new Set(stocks.map(s => s.sector))];
  const sectors: FlowSector[] = sectorIds.map(id => {
    const members = stocks.filter(s => s.sector === id);
    const measured = members.filter(s => s.changePct != null);
    return {
      id, label: BUCKET_NAMES[id] ?? id, count: members.length,
      bullish: members.filter(s => s.side === 'bullish').length,
      bearish: members.filter(s => s.side === 'bearish').length,
      rangebound: members.filter(s => s.side == null).length,
      unread: 0,
      lean: ((): FlowSector['lean'] => {
        const b = members.filter(s => s.side === 'bullish').length;
        const r = members.filter(s => s.side === 'bearish').length;
        if (b > r) return 'bullish'; if (r > b) return 'bearish'; return 'mixed';
      })(),
      changePct: measured.length ? +(measured.reduce((sum, s) => sum + (s.changePct ?? 0), 0) / measured.length).toFixed(1) : null,
      symbols: members.map(s => s.symbol),
    };
  }).sort((a, b) => (b.changePct ?? 0) - (a.changePct ?? 0));

  const buckets: Record<FlowBucket, FlowStock[]> = {
    LONG_BUILD: bullish, SHORT_COVER: [],
    SHORT_BUILD: bearish, LONG_UNWIND: [],
  };

  const lastT = stocks.reduce((max, s) => Math.max(max, s.candles.at(-1)?.at ?? 0), 0);
  return {
    asOf: lastT, date: data.date, window: 'day', floorPct: FLOOR_PCT,
    stocks, sectors, bullish, bearish, rangebound, unread: [],
    buckets, featured: { bullish: bullish.slice(0, 3), bearish: bearish.slice(0, 3) },
    futures: { read: stocks.length, unavailable: 0, failed: 0, pending: 0, total: stocks.length, latestAt: lastT || null },
    provisional: false,
  };
}

// SWR-style last-good: a tab remount renders the previous payload instantly
// instead of the 'Reading NIFTY chain…' placeholder while the fetch runs.
let lastGood: PulseData | null = null;

export default function PulsePage({ tabs, onOpenBoard }: { tabs?: ReactNode; onOpenBoard?: () => void }) {
  const [data, setData] = useState<PulseData | null>(lastGood);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  useEffect(() => {
    let alive = true;
    let inFlight = false;
    const load = () => {
      // Bounded timeout + overlap guard: a hung request must never stack with
      // the next 30s poll (owner 2026-12-30 performance report: overlapping
      // polls, requests pending forever). Last-good data stays on screen.
      if (inFlight) return;
      inFlight = true;
      fetch('/api/pulse', { signal: AbortSignal.timeout(10_000) })
        .then(r => { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
        .then(d => { if (alive) { setData(d); setError(null); lastGood = d; } })
        .catch(() => { if (alive) setError('failed'); })
        .finally(() => { inFlight = false; });
    };
    load();
    const timer = window.setInterval(load, 30_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [retryTick]);

  const settings: FlowSettings = useMemo(() => ({ window: 'day', scope: 'all', floorPct: FLOOR_PCT, named: null, lines: 'all' }), []);
  const flow = useMemo(() => (data ? buildPulseFlow(data) : null), [data]);
  // The rich diagram layout: big featured cards + hover popup, exactly like
  // Order Flow. FlowBoard owns the focus provider, so it renders here.
  // 'diagram' is the rich Order Flow layout: big featured cards in the RIGHT
  // column + hover popup. Never derive it from viewport width — a width-based
  // choice flips when DevTools open/close (2026-12-02 incident).
  const layout: 'diagram' = 'diagram';
  // No page scroll, same as Order Flow / Option Board: the hook sizes the
  // page root to exactly the room the dashboard scroller has, and the fitted
  // root (data-fit) keeps the board inside the window instead of over-talling
  // it. The old hardcoded calc(100vh - 320px) wrapper forced a page scroll.
  const pageRef = useRef<HTMLDivElement>(null);
  useFitScrollerHeight(pageRef, true);

  // Reference page chrome, identical to Order Flow / Option Board (rulebook 5):
  // ui-flow oi-design root + PageBar carrying the shared tabs + ThemeToggle.
  const bar = (
    <>
      {tabs}
      <span className="ui-flow-spacer" aria-hidden="true" />
      <ThemeToggle onChange={theme => applyTheme(theme)} size="md" className="ui-flow-theme" />
    </>
  );

  return (
    <div className="ui-flow oi-design ui-pulse" data-window="day" data-layout={layout} data-fit="true" ref={pageRef}>
      <h1 className="is-visually-hidden">Option Pulse</h1>
      <PageBar current="Pulse" crumbs={false} className="oi-design ui-flow-pagebar">{bar}</PageBar>
      {error ? (
        // Message must match reality (owner 2026-12-30 live check): with data
        // on screen say the board may be stale; with NO data never claim a
        // "last good" that does not exist — it is a plain first-load failure.
        <div className="pulse-error">
          {data
            ? <>Live update failed — showing last good; board below may be stale. </>
            : <>Pulse data unavailable (first load failed — the server may be warming up). </>}
          <button type="button" onClick={() => setRetryTick(t => t + 1)} style={{ font: 'inherit', cursor: 'pointer' }}>Retry now</button>
        </div>
      ) : null}
      {!data || !flow ? (
        error ? null : <div className="pulse-error">Reading NIFTY option chain for pulse… (first build takes a moment)</div>
      ) : (
        <>
          <div className="pulse-strip">
            {stripCards(data).map(card => (
              <div key={card.label} className={`pulse-card is-${card.tone ?? 'flat'}`}>
                <span className="pulse-card__label">{card.label}</span>
                <span className="pulse-card__value">{card.value}</span>
                <span className="pulse-card__sub">{card.sub}</span>
              </div>
            ))}
          </div>
          <FlowBoard flow={flow} settings={{ named: settings.named, lines: settings.lines }} layout={layout}
            status={<PulseStatus asOf={flow.asOf} expiry={data.expiry} />} />
        </>
      )}
    </div>
  );
}

type StripCard = { label: string; value: string; sub: string; tone?: 'up' | 'down' | 'flat' };

/** As-of line: IST clock of the latest captured minute + a stale badge once the capture pauses (owner 2026-12-30: as-of must be visible, stale must be loud). */
function PulseStatus({ asOf, expiry }: { asOf: number; expiry: string }) {
  const minuteMs = 60_000;
  const ageMin = asOf > 0 ? Math.round((Date.now() - asOf) / minuteMs) : null;
  const stale = ageMin == null || ageMin > 3;
  const hhmm = asOf > 0
    ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(asOf))
    : '—';
  return (
    <span style={{ fontSize: 12, color: 'var(--mf-dim, #888)' }}>
      Option Pulse · NIFTY {expiry} · premium % change per contract · as of {hhmm} IST
      {stale ? <strong style={{ color: '#c0392b', marginLeft: 6 }}> · capture {ageMin == null ? 'unavailable' : `paused ${ageMin}m`}</strong> : null}
    </span>
  );
}
const fmtInt = (v: number | null) => (v == null ? '—' : v.toLocaleString('en-IN'));
const fmtPct = (v: number | null | undefined, digits = 2) => (v == null || !Number.isFinite(v) ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`);

/** The chain-intent strip above the board: one honest read per card. */
function stripCards(data: PulseData): StripCard[] {
  const biasTone: StripCard['tone'] = data.bias > 0 ? 'up' : data.bias < 0 ? 'down' : 'flat';
  const ivChange = data.ivChange;
  const ivTone: StripCard['tone'] = ivChange == null ? 'flat' : ivChange > 0 ? 'down' : ivChange < 0 ? 'up' : 'flat';
  const ivSub = ivChange == null ? 'captured chain' : `${ivChange >= 0 ? '+' : ''}${ivChange.toFixed(2)} pts today`;
  return [
    { label: 'BIAS', value: data.bias > 0 ? 'BULLISH' : data.bias < 0 ? 'BEARISH' : 'NEUTRAL', sub: `score ${data.bias >= 0 ? '+' : ''}${data.bias}`, tone: biasTone },
    { label: 'PUT / CALL RATIO', value: data.pcr == null ? '—' : data.pcr.toFixed(2), sub: 'put OI / call OI', tone: data.pcr == null ? 'flat' : data.pcr >= 1 ? 'up' : 'down' },
    { label: 'MAX PAIN', value: fmtInt(data.maxPain), sub: 'least writer loss' },
    { label: 'PUT WALL', value: fmtInt(data.putWall), sub: 'support', tone: data.putWall != null ? 'up' : 'flat' },
    { label: 'CALL WALL', value: fmtInt(data.callWall), sub: 'resistance', tone: data.callWall != null ? 'down' : 'flat' },
    { label: 'ATM STRIKE', value: fmtInt(data.atmStrike), sub: data.expiry },
    { label: 'ATM STRADDLE', value: data.straddle == null ? '—' : data.straddle.toFixed(2), sub: 'premium decay meter' },
    { label: 'ATM IV', value: data.iv == null ? '—' : `${data.iv.toFixed(2)}%`, sub: ivSub, tone: ivTone },
    { label: 'CALL OI CHANGE', value: fmtPct(data.callOiChangeAvg), sub: data.callOiChangeAvg == null ? 'no OI baseline yet' : 'today, weighted', tone: data.callOiChangeAvg != null && data.callOiChangeAvg < 0 ? 'down' : 'flat' },
    { label: 'PUT OI CHANGE', value: fmtPct(data.putOiChangeAvg), sub: data.putOiChangeAvg == null ? 'no OI baseline yet' : 'today, weighted', tone: data.putOiChangeAvg != null && data.putOiChangeAvg > 0 ? 'up' : 'flat' },
    { label: 'UP / DOWN', value: `${data.upCount} / ${data.downCount}`, sub: `of ${data.total} contracts`, tone: data.upCount > data.downCount ? 'up' : data.downCount > data.upCount ? 'down' : 'flat' },
    ...(
      data.vix?.value != null
        ? [{
            label: 'INDIA VIX',
            value: data.vix.value.toFixed(2),
            sub: data.vix.changePct == null
              ? 'volatility meter'
              : data.vix.changePct > 1
                ? `fear rising ${fmtPct(data.vix.changePct)} — premiums expand`
                : data.vix.changePct < -1
                  ? `fear cooling ${fmtPct(data.vix.changePct)} — decay day`
                  : `stable ${fmtPct(data.vix.changePct)} — normal theta`,
            tone: data.vix.changePct == null ? 'flat' : data.vix.changePct > 1 ? 'down' : data.vix.changePct < -1 ? 'up' : 'flat',
          } as StripCard]
        : []
    ),
  ];
}
