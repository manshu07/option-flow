import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { ChangeText, pctText } from '../market-flow/FlowParts.tsx';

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

function statCard(label: string, value: ReactNode, color?: string, sub?: string) {
  return (
    <div className="pulse-stat">
      <div className="pulse-stat__label">{label}</div>
      <div className="pulse-stat__value" style={color ? { color } : undefined}>{value}</div>
      {sub ? <div className="pulse-stat__sub">{sub}</div> : null}
    </div>
  );
}

function Fan({ contracts }: { contracts: PulseContract[] }) {
  if (!contracts.length) return <div className="pulse-fan pulse-fan--empty">Reading the captured chain…</div>;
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

function ContractCard({ c }: { c: PulseContract }) {
  return (
    <div className="pulse-strike" title={`${c.strike} ${c.side} · OI ${c.oi} · OI chg ${c.oiChangePct ?? '—'}% · vol ${c.volume}`}>
      <div className="pulse-strike__head"><b>{c.strike} {c.side}</b> <ChangeText value={c.changePct} /></div>
      <div className="pulse-strike__ltp">₹{c.ltp.toFixed(2)}</div>
      {c.flow ? <div className="pulse-strike__flow">{c.flow}</div> : null}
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
  return (
    <div className="pulse-page">
      <div className="pagebar-row">{tabs}</div>
      {error ? <div className="pulse-error">{error}</div> : null}
      {!data ? <div className="pulse-error">Reading NIFTY chain…</div> : (
        <>
          <div className="pulse-stats">
            {statCard('BIAS', data.bias > 0 ? 'BULLISH' : data.bias < 0 ? 'BEARISH' : 'NEUTRAL', data.bias > 0 ? '#0f9d58' : data.bias < 0 ? '#d93025' : undefined, `score ${data.bias >= 0 ? '+' : ''}${data.bias}`)}
            {statCard('PUT / CALL RATIO', data.pcr ?? '—', data.pcr != null && data.pcr >= 1 ? '#0f9d58' : '#d93025', 'put OI / call OI')}
            {statCard('MAX PAIN', data.maxPain ?? '—', undefined, 'least writer loss')}
            {statCard('PUT WALL', data.putWall ?? '—', '#0f9d58', 'support')}
            {statCard('CALL WALL', data.callWall ?? '—', '#d93025', 'resistance')}
            {statCard('ATM STRADDLE', data.straddle ?? '—')}
            {statCard('UP / DOWN', `${data.upCount} / ${data.downCount}`, undefined, `of ${data.total} contracts`)}
            {statCard('SPOT', data.spot ?? '—', undefined, `prev ${data.prevClose ?? '—'}`)}
          </div>
          <div className="pulse-buckets">
            {Object.entries(data.buckets).map(([k, v]) => (
              <div key={k} className="pulse-bucket"><span className="pulse-bucket__label">{k.replace('-', ' · ')}</span> <ChangeText value={v} digits={1} /></div>
            ))}
          </div>
          <div className="pulse-fanwrap">{data.contracts.length ? <Fan contracts={data.contracts} /> : <div className="pulse-fan pulse-fan--empty">Reading the captured chain…</div>}</div>
          <div className="pulse-cols">
            <div className="pulse-col">
              <h3>▲ Top premium gainers</h3>
              {data.gainers.map(c => <ContractCard key={`g${c.strike}${c.side}`} c={c} />)}
            </div>
            <div className="pulse-col">
              <h3>▼ Top premium decliners</h3>
              {data.decliners.map(c => <ContractCard key={`d${c.strike}${c.side}`} c={c} />)}
            </div>
          </div>
          <div className="pulse-note">NIFTY {data.expiry} · premium % change vs day's first captured print · refreshes every 20s · educational only</div>
        </>
      )}
    </div>
  );
}
