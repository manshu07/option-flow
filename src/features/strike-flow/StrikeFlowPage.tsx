import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CapsuleSegmented, type CapsuleOption } from '@/components/common/CapsuleSegmented';
import { PageBar } from '@/components/chrome/PageBar';
import { DayPanel } from '@/components/DayPanel';
import { CteQuickView } from '@/components/CteQuickView';
import { ThemeToggle } from '@/components/chrome/ThemeToggle';
import { FlowBoard, type FlowLayout } from '../market-flow/FlowBoard';
import { useFitScrollerHeight } from '@/hooks/useFitScrollerHeight';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { applyTheme } from '@/lib/applyTheme';
import { getLatestTradingSessionDate } from '@/lib/marketSession';
import type { Underlying } from '@/lib/underlyings';
import { clockOf, type FlowWindow } from '../market-flow/marketFlowModel';
import { gammaProfile, type GammaSeries } from '../market-flow/gammaModel';
import { GAMMA_RISK_FREE, GAMMA_SYMBOLS } from '../market-flow/gammaConfig';
import { atrSummary } from '../market-flow/atrModel';
import { fetchFutures, getCachedFutures, putCachedFutures } from '../market-flow/feed';
import type { FuturesSeries } from '../options-scanner/futuresModel';
import { fetchStrikeFlows, type StrikeFlowPayload } from './feed';
import { optionBoardFlow } from './optionBoardFlow';
import { GammaOverlay, GammaRegimeChips, type GammaProfileView } from './GammaOverlay';
import '@/styles/oi-design-tokens.css';
import '../market-flow/market-flow.css';
import '../underlying/pages-finish.css';
import './strike-flow.css';

interface StrikeFlowPageProps {
  universe: Underlying[];
  /** The app's Order Flow / Option Board capsule, rendered inside this page's bar row. */
  tabs?: ReactNode;
}

const INDEX_SYMBOLS = ['NIFTY', 'BANKNIFTY', 'SENSEX'] as const;
const SCOPES: CapsuleOption<string>[] = [
  { value: 'all-indices', label: 'All 3 Indices' },
  ...INDEX_SYMBOLS.map(symbol => ({ value: symbol, label: symbol === 'NIFTY' ? 'Nifty' : symbol === 'BANKNIFTY' ? 'BankNifty' : 'Sensex' })),
  { value: 'fno-stocks', label: 'F&O Stock Options' },
];
const SUB_TABS: CapsuleOption<'option-board' | 'contracts-screener'>[] = [
  { value: 'option-board', label: 'Option Board' },
  { value: 'contracts-screener', label: 'Contracts Screener' },
];
const MODES: CapsuleOption<'all' | 'CE' | 'PE'>[] = [
  { value: 'all', label: 'Momentum Flow' },
  { value: 'CE', label: 'Calls (Top)' },
  { value: 'PE', label: 'Put (Top)' },
];

function StatusLine({ board, unavailableSymbols = [] }: { board: ReturnType<typeof optionBoardFlow>; unavailableSymbols?: string[] }) {
  if (!board) return <div className="strike-flow__status mf-status" role="status">Reading the captured chain…</div>;
  const up = board.bullish.length;
  const down = board.bearish.length;
  const flat = board.rangebound.length;
  const spotAt = board.futures.latestAt;
  return (
    <div className="strike-flow__status mf-status" role="status" aria-live="polite">
      <span><b className="is-up">{up} up</b> · <b className="is-flat">{flat} flat</b> · <b className="is-down">{down} down</b> of {board.stocks.length}</span>
      {unavailableSymbols.length > 0 && <span className="strike-flow__partial">Partial chain · unavailable: {unavailableSymbols.join(', ')}</span>}
      <span className="strike-flow__status-time">As of {board.date} {clockOf(board.asOf)} · spot to {spotAt == null ? '—' : clockOf(spotAt)}</span>
    </div>
  );
}

export function StrikeFlowPage({ universe, tabs }: StrikeFlowPageProps) {
  const pageRef = useRef<HTMLDivElement>(null);
  const wider = useMediaQuery('(min-width: 1280px)');
  const wide = useMediaQuery('(min-width: 1100px)');
  const phone = useMediaQuery('(max-width: 768px)');
  const layout: FlowLayout = wider ? 'diagram' : wide ? 'desktop' : phone ? 'phone' : 'tablet';
  const fits = layout === 'desktop' || layout === 'diagram';
  const [scope, setScope] = useState('all-indices');
  const [cteSymbol, setCteSymbol] = useState('NIFTY');
  const [stock, setStock] = useState('');
  // The board reads the day window, exactly like Order Flow's own board.
  const window: FlowWindow = 'day';
  const [side, setSide] = useState<'all' | 'CE' | 'PE'>('all');
  const [subTab, setSubTab] = useState<'option-board' | 'contracts-screener'>('option-board');
  const [date] = useState(() => getLatestTradingSessionDate());
  const stocks = universe.filter(item => item.kind === 'stock').slice().sort((a, b) => a.symbol.localeCompare(b.symbol));
  const [payloads, setPayloads] = useState<StrikeFlowPayload[] | null>(null);
  const [unavailableSymbols, setUnavailableSymbols] = useState<string[]>([]);
  const [failedSymbols, setFailedSymbols] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [futuresBySymbol, setFuturesBySymbol] = useState<ReadonlyMap<string, FuturesSeries>>(new Map());
  const [retry, setRetry] = useState(0);
  const forceNextFetch = useRef(false);
  const prevScopeKey = useRef('');

  // Stable identity: a fresh array here would re-trigger the fetch loop every render.
  const activeStock = stock || stocks[0]?.symbol || '';
  const stockScope = scope === 'fno-stocks' ? activeStock : '';
  const symbols = useMemo(() => {
    if (scope === 'all-indices') return [...INDEX_SYMBOLS];
    if (scope === 'fno-stocks') return stockScope ? [stockScope] : [];
    return [scope];
  }, [scope, stockScope]);
  useFitScrollerHeight(pageRef, fits);

  useEffect(() => {
    const controller = new AbortController();
    const force = forceNextFetch.current;
    forceNextFetch.current = false;
    // Only BLANK the board when the scope/date actually changed — a 60s poll
    // refresh keeps the previous payloads on screen until the new ones land
    // (owner 2026-12-31: poll-flicker would make the board look "not loaded").
    const scopeKey = `${scope}|${stockScope}|${date}`;
    const scopeChanged = prevScopeKey.current !== scopeKey;
    prevScopeKey.current = scopeKey;
    if (scopeChanged) {
      setPayloads(null);
      setUnavailableSymbols([]);
      setFailedSymbols([]);
      setFuturesBySymbol(new Map());
    }
    setLoading(true);
    setFailed(false);
    void fetchStrikeFlows(symbols, { date, signal: controller.signal, force }).then(result => {
        if (controller.signal.aborted) return;
        const kept = result.payloads.filter(payload => Object.keys(payload.strikes).length > 0);
        setPayloads(kept);
        setUnavailableSymbols(result.unavailableSymbols);
        setFailedSymbols(result.failedSymbols);
        setFailed(kept.length === 0 && result.failedSymbols.length > 0);
        setLoading(false);

        const gammaSymbols = [...new Set(kept.map(payload => payload.symbol).filter(symbol => GAMMA_SYMBOLS.includes(symbol)))];
        const cached = new Map<string, FuturesSeries>();
        for (const symbol of gammaSymbols) {
          const series = getCachedFutures(date, symbol);
          if (series) cached.set(symbol, series);
        }
        if (!controller.signal.aborted) setFuturesBySymbol(cached);
        void Promise.all(gammaSymbols.map(async symbol => {
          const existing = cached.get(symbol);
          if (existing) return [symbol, existing] as const;
          try {
            const series = await fetchFutures(symbol, date);
            if (series) putCachedFutures(date, symbol, series);
            return series ? [symbol, series] as const : null;
          } catch {
            return null;
          }
        })).then(entries => {
          if (controller.signal.aborted) return;
          const next = new Map<string, FuturesSeries>();
          for (const entry of entries) if (entry) next.set(entry[0], entry[1]);
          setFuturesBySymbol(next);
        });
      }).catch(() => {
        if (controller.signal.aborted) return;
        setFailed(true);
        setLoading(false);
      });
    // Auto-refresh (owner 2026-12-31 "everyday same story — board not loaded"):
    // the board used to fetch ONCE on mount, so after every morning server
    // restart the open tab sat stale until a manual reload. Poll every 60s
    // while the tab is visible (server reads are incremental and cheap — warm
    // all-index ~20ms) and refetch immediately when the tab becomes visible.
    const poll = globalThis.setInterval(() => {
      if (document.visibilityState === 'visible' && !controller.signal.aborted) setRetry(r => r + 1);
    }, 60_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !controller.signal.aborted) setRetry(r => r + 1);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      controller.abort();
      globalThis.clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [scope, date, retry, symbols]);

  const board = useMemo(
    () => (payloads && payloads.length ? optionBoardFlow({ payloads, window, now: Date.now() }) : null),
    [payloads, window],
  );
  const viewed = useMemo(() => {
    if (!board) return null;
    if (side === 'all') return board;
    const keep = (stock: { side: string | null; symbol: string }) => stock.side === null || (side === 'CE' ? stock.symbol.endsWith('CE') : stock.symbol.endsWith('PE'));
    return {
      ...board,
      stocks: board.stocks.filter(keep),
      bullish: board.bullish.filter(stock => keep(stock)),
      bearish: board.bearish.filter(stock => keep(stock)),
      rangebound: board.rangebound.filter(stock => keep(stock)),
      unread: board.unread.filter(stock => keep(stock)),
    };
  }, [board, side]);
  const gammaProfiles = useMemo(() => {
    const allowed = new Set(GAMMA_SYMBOLS);
    const seen = new Set<string>();
    const output: GammaProfileView[] = [];
    for (const payload of payloads ?? []) {
      const symbol = typeof payload?.symbol === 'string' ? payload.symbol : '';
      if (!allowed.has(symbol) || seen.has(symbol)) continue;
      const spotSeries = payload?.spot?.[symbol];
      const spotPoint = Array.isArray(spotSeries) ? spotSeries.at(-1) : null;
      const strikes = payload?.strikes && typeof payload.strikes === 'object' ? payload.strikes : {};
      const contracts = Object.values(strikes).filter(contract => contract?.symbol === symbol && Number.isFinite(contract.strike));
      if (!spotPoint || !Number.isFinite(spotPoint[0]) || !Number.isFinite(spotPoint[1]) || !contracts.length) continue;
      seen.add(symbol);
      const underlying = universe.find(item => item.symbol === symbol);
      const series: GammaSeries = {
        symbol,
        at: spotPoint[0],
        expiry: payload.expiry?.[symbol] ?? undefined,
        spot: spotPoint[1],
        lot: underlying?.lot ?? 1,
        quotes: contracts.map(contract => {
          const history = Array.isArray(contract.series) ? contract.series : [];
          const last = history.at(-1);
          return {
            strike: contract.strike,
            side: contract.side,
            ltp: contract.ltp ?? last?.[1] ?? 0,
            oi: contract.oi ?? last?.[2] ?? 0,
            iv: contract.iv ?? last?.[4] ?? null,
          };
        }),
      };
      try {
        const profile = gammaProfile(series, { lot: series.lot, r: GAMMA_RISK_FREE });
        if (profile.strikes.length) output.push({ symbol, spot: spotPoint[1], profile, atr: atrSummary(futuresBySymbol.get(symbol)?.candles ?? []) });
      } catch {
        // A malformed/partial captured chain hides the overlay rather than breaking the board.
      }
    }
    return output;
  }, [futuresBySymbol, payloads, universe]);
  const hasChain = Boolean(payloads && payloads.length > 0);
  const noChain = !loading && !failed && !hasChain;

  const bar = (
    <>
      {tabs}
      <CapsuleSegmented options={SUB_TABS} value={subTab} onChange={setSubTab} ariaLabel="Option Board views" groupId="option-views" size="page" />
      <CapsuleSegmented options={SCOPES} value={scope} onChange={setScope} ariaLabel="Option Board scope" groupId="option-scope" size="page" className="strike-flow__symbols" />
      {scope === 'fno-stocks' && (
        <>
          <label className="is-visually-hidden" htmlFor="strike-flow-stock">F&O stocks</label>
          <select id="strike-flow-stock" className="strike-flow__stocks" value={activeStock} onChange={event => { if (event.currentTarget.value) setStock(event.currentTarget.value); }}>
            {stocks.map(item => <option key={item.symbol} value={item.symbol}>{item.symbol}</option>)}
          </select>
        </>
      )}
      <span className="strike-flow__spacer" />
      <CapsuleSegmented options={MODES} value={side} onChange={setSide} ariaLabel="Option Board mode" groupId="option-mode" size="page" className="strike-flow__sides" />
      {subTab === 'option-board' && <GammaRegimeChips profiles={gammaProfiles} />}
      <button className="ui-flow-replay" type="button" aria-disabled="true" title="Replay is coming to Option Board soon">Replay</button>
      <ThemeToggle onChange={theme => applyTheme(theme)} size="md" className="ui-flow-theme" />
    </>
  );

  return (
    <div className="ui-flow oi-design ui-strike-flow" data-window={window} data-layout={phone ? 'phone' : fits ? 'desktop' : 'tablet'} data-fit={fits ? 'true' : undefined} ref={pageRef}>
      <h1 className="is-visually-hidden">Option Board · Momentum Flow</h1>
      <PageBar current="Option Board" crumbs={false} className="oi-design ui-flow-pagebar">{bar}</PageBar>
      <DayPanel compact />
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap', margin: '6px 0' }}>
        <CteQuickView symbol={cteSymbol} />
        <input
          aria-label="CTE instrument"
          value={cteSymbol}
          onChange={event => setCteSymbol(event.target.value.toUpperCase().replace(/[^A-Z0-9&-]/g, ''))}
          placeholder="Instrument (e.g. COFORGE)"
          style={{ fontSize: 12, padding: '4px 8px', border: '1px solid #1A2744', borderRadius: 6, background: '#0D1B2A', color: '#cfd8dc', width: 180 }}
        />
      </div>
      {subTab === 'option-board' && !loading && !failed && <GammaOverlay profiles={gammaProfiles} />}

      {subTab === 'contracts-screener' ? (
        <section className="strike-flow__empty" role="status">
          <div><h2>Contracts Screener</h2><p>This view is coming soon. The Option Board above has every captured contract for now.</p><button className="ui-flow-replay" type="button" onClick={() => setSubTab('option-board')}>Back to Option Board</button></div>
        </section>
      ) : failed ? (
        <section className="strike-flow__empty" role="alert">
          <div><h2>Option chain could not be loaded</h2><p>The request failed. No premium or open-interest values are being shown.</p>{failedSymbols.length > 0 && <p>Failed: {failedSymbols.join(', ')}</p>}<button className="ui-flow-replay" type="button" onClick={() => setRetry(value => value + 1)}>Retry</button></div>
        </section>
      ) : loading ? (
        <section className="strike-flow__empty" role="status"><div><h2>Reading the captured chain</h2><p>{symbols.join(' + ')} · {date}</p></div></section>
      ) : noChain ? (
        <section className="strike-flow__empty" role="status">
          <div><h2>No captured chain for {symbols.join(' + ')} on {date}</h2><p>No chain is available yet, or the archive could not be read. Retry to check the local archive again.</p>{unavailableSymbols.length > 0 && <p>Awaiting capture: {unavailableSymbols.join(', ')}</p>}<button className="ui-flow-replay" type="button" onClick={() => setRetry(value => value + 1)}>Retry archive</button></div>
        </section>
      ) : viewed?.stocks.length ? (
        <FlowBoard key={hasChain ? 'loaded' : 'empty'} flow={viewed} settings={{ named: null, lines: 'all' }} layout={layout}
          status={<StatusLine board={viewed} />} />
      ) : (
        <section className="strike-flow__empty" role="status" data-testid="option-board-flow-unavailable">
          <div><h2>No flow profile in this capture</h2><p>The chain is available, but the board has no qualifying flow signals yet. It will fill as new captured minute data arrives.</p><p>Educational captured market data only; not investment advice.</p></div>
        </section>
      )}
    </div>
  );
}
