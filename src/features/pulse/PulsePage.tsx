import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { CandleChart } from '../market-flow/FlowDiagram.tsx';
import { ChangeText, heatStyle, toneOf } from '../market-flow/FlowParts.tsx';
import { SymbolMark } from '@/components/common/SymbolMark';

interface PulsePathPoint { t: string; pct: number; ltp: number }
interface PulseContract {
  strike: number; side: 'CE' | 'PE'; changePct: number; ltp: number;
  path: PulsePathPoint[]; oi: number; oiChangePct: number | null; volume: number;
  flow?: string;
}
interface PulseData {
  date: string; underlying: string; expiry: string; spot: number | null; prevClose: number | null;
  pcr: number | null; maxPain: number | null; putWall: number | null; callWall: number | null;
  straddle: number | null; callOiChangeAvg: number; putOiChangeAvg: number;
  bias: number; buckets: Record<string, number | null>; atmStrike: number | null;
  upCount: number; downCount: number; total: number;
  contracts: PulseContract[]; gainers: PulseContract[]; decliners: PulseContract[];
}

/** Build a FlowStock-shape object so the board's own CandleChart can render the premium path. */
function pulseStock(c: PulseContract, underlying: string): any {
  const candles = c.path.map((p, i) => {
    const prev = i > 0 ? c.path[i - 1].ltp : p.ltp;
    return { at: Date.parse(`2026-01-01T${p.t.slice(0, 2)}:${p.t.slice(2)}:00Z`), open: prev, high: Math.max(prev, p.ltp), low: Math.min(prev, p.ltp), close: p.ltp };
  });
  const label = `${underlying} ${c.strike}${c.side}`;
  return {
    symbol: label, name: label, kind: 'index', sector: 'pulse', expiry: '',
    spot: c.ltp, prevClose: c.path[0]?.ltp ?? null, spotChangePct: c.changePct,
    candles, fut: { priceFrom: c.path[0]?.ltp ?? c.ltp, price: c.ltp, changePct: c.changePct }, futDay: null, futHour: null, futQuarter: null,
    futures: 'read', changePct: c.changePct, source: 'futures', oiChangePct: c.oiChangePct, buildUp: null,
    side: c.changePct >= 0 ? 'bullish' : 'bearish', options: { putOi: 0, callOi: 0, putOiAdded: null, callOiAdded: null, pcr: null },
    support: null, resistance: null, zone: null, lot: 25, window: 'day',
  } as any;
}


function Fan({ contracts }: { contracts: PulseContract[] }) {
  if (!contracts.length) return null;
  const width = 900; const height = 320;
  const maxAbs = Math.max(30, ...contracts.flatMap(c => c.path.map(p => Math.abs(p.pct))));
  const times = [...new Set(contracts.flatMap(c => c.path.map(p => p.t)))].sort();
  const x = (t: string) => times.length > 1 ? (times.indexOf(t) / (times.length - 1)) * width : 0;
  const y = (pct: number) => height / 2 - (pct / maxAbs) * (height / 2 - 10);
  return (
    <svg className="pulse-fan" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label="Premium change paths">
      <line x1={0} y1={height / 2} x2={width} y2={height / 2} stroke="var(--mf-dim, #999)" strokeDasharray="4 4" />
      {contracts.map(c => (
        <polyline key={`${c.strike}${c.side}`}
          points={c.path.map(p => `${x(p.t)},${y(p.pct)}`).join(' ')}
          fill="none" stroke={c.changePct >= 0 ? '#0f9d58' : '#d93025'} strokeOpacity={Math.min(0.85, 0.25 + Math.abs(c.changePct) / 60)} strokeWidth={Math.min(2.2, 0.6 + Math.abs(c.changePct) / 40)} />
      ))}
      <text x={8} y={16} fontSize={12} fill="#0f9d58">+{maxAbs.toFixed(0)}%</text>
      <text x={8} y={height - 6} fontSize={12} fill="#d93025">-{maxAbs.toFixed(0)}%</text>
    </svg>
  );
}

function statTile(label: string, value: ReactNode, tone?: 'bullish' | 'bearish' | null, sub?: string) {
  return (
    <div className="pulse-stat">
      <div className="pulse-stat__label">{label}</div>
      <div className="pulse-stat__value" style={tone ? { color: tone === 'bullish' ? '#0f9d58' : '#d93025' } : undefined}>{value}</div>
      {sub ? <div className="pulse-stat__sub">{sub}</div> : null}
    </div>
  );
}


export default function PulsePage({ tabs }: { tabs?: ReactNode }) {
  const [data, setData] = useState<PulseData | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => fetch('/api/pulse').then(r => r.json()).then(d => { if (alive) { setData(d); setError(null); } }).catch(() => { if (alive) setError('Pulse data unavailable'); });
    load();
    const timer = window.setInterval(load, 20_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  const top = data ? [...data.gainers.slice(0, 3), ...data.decliners.slice(0, 3)] : [];

  return (
    <div className="pulse-page">
      <div className="pagebar-row">{tabs}</div>
      {error ? <div className="pulse-error">{error}</div> : null}
      {!data ? <div className="pulse-error">Reading NIFTY chain…</div> : (
        <>
          <div className="pulse-stats">
            {statTile('BIAS', data.bias > 0 ? 'BULLISH' : data.bias < 0 ? 'BEARISH' : 'NEUTRAL', data.bias > 0 ? 'bullish' : data.bias < 0 ? 'bearish' : null, `score ${data.bias >= 0 ? '+' : ''}${data.bias}`)}
            {statTile('PUT / CALL RATIO', data.pcr ?? '—', data.pcr != null && data.pcr >= 1 ? 'bullish' : 'bearish', 'put OI / call OI')}
            {statTile('MAX PAIN', data.maxPain ?? '—', null, 'least writer loss')}
            {statTile('PUT WALL', data.putWall ?? '—', 'bullish', 'support')}
            {statTile('CALL WALL', data.callWall ?? '—', 'bearish', 'resistance')}
            {statTile('ATM STRADDLE', data.straddle ?? '—')}
            {statTile('UP / DOWN', `${data.upCount} / ${data.downCount}`, null, `of ${data.total} contracts`)}
          </div>
          <div className="pulse-buckets">
            {Object.entries(data.buckets).map(([k, v]) => (
              <div key={k} className="pulse-bucket"><span className="pulse-bucket__label">{k.replace('-', ' · ')}</span> <ChangeText value={v} digits={1} /></div>
            ))}
          </div>
          <div className="pulse-fanwrap">{data.contracts.length ? <Fan contracts={data.contracts} /> : <div className="pulse-fan pulse-fan--empty">Reading the captured chain…</div>}</div>
          <div className="pulse-charts">
            {top.map(c => {
              const stock = pulseStock(c, data.underlying);
              return (
                <div key={`c${c.strike}${c.side}`} className="pulse-chartcard">
                  <div className="pulse-chartcard__id"><SymbolMark symbol={data.underlying} kind="index" size={14} showTitle={false} className="mf-logo" /><b>{data.underlying} {c.strike}{c.side}</b> <ChangeText value={c.changePct} /></div>
                  <CandleChart stock={stock} width={330} height={150} levels={false} />
                  {c.flow ? <div className="pulse-strike__flow">{c.flow}</div> : null}
                </div>
              );
            })}
          </div>
          <div className="pulse-cols">
            <div className="pulse-col">
              <h3>▲ Top premium gainers</h3>
              {data.gainers.map(c => (
                <div key={`g${c.strike}${c.side}`} className={`mf-tile is-dg ${toneOf({ side: c.changePct >= 0 ? 'bullish' : 'bearish' } as any)}`} style={{ height: 'auto' }}>
                  <span className="mf-tile__main"><span className="mf-tile__id"><b>{c.strike} {c.side}</b></span>
                  <span className="mf-tile__row"><ChangeText value={c.changePct} /> · ₹{c.ltp.toFixed(2)} · OI {c.oi}{c.flow ? ` · ${c.flow}` : ''}</span></span>
                </div>
              ))}
            </div>
            <div className="pulse-col">
              <h3>▼ Top premium decliners</h3>
              {data.decliners.map(c => (
                <div key={`d${c.strike}${c.side}`} className={`mf-tile is-dg ${toneOf({ side: c.changePct >= 0 ? 'bullish' : 'bearish' } as any)}`} style={{ height: 'auto' }}>
                  <span className="mf-tile__main"><span className="mf-tile__id"><b>{c.strike} {c.side}</b></span>
                  <span className="mf-tile__row"><ChangeText value={c.changePct} /> · ₹{c.ltp.toFixed(2)} · OI {c.oi}{c.flow ? ` · ${c.flow}` : ''}</span></span>
                </div>
              ))}
            </div>
          </div>
          <div className="pulse-note">NIFTY {data.expiry} · premium % change vs day's first captured print · refreshes every 20s · educational only</div>
        </>
      )}
    </div>
  );
}
