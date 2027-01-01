import { useEffect, useState } from 'react';

/**
 * CTE Quick View (owner 2027-01-01, COFORGE-screenshot layout): Signal /
 * Score+Size / Macro / Medium / ADX+Cross / ATR levels — computed on the
 * backend from our captured futures data (server/cteFull.mjs v3.2.2 port),
 * polled every 60s per instrument.
 */

const ROWS: Array<{ key: string; label: string; render: (q: any) => { text: string; color: string } }> = [
  {
    key: 'signal', label: 'Signal',
    render: (q: any) => {
      const s = q.quickView?.signal ?? '◆ WAIT';
      const color = s.includes('BUY') ? '#00C853' : s.includes('SELL') ? '#D50000' : '#607D8B';
      return { text: s, color };
    },
  },
  {
    key: 'score', label: 'Score/Size',
    render: (q: any) => {
      const size = q.quickView?.size ?? 'No Trade';
      const color = size === 'Full' ? '#00C853' : size === 'Half' ? '#69F0AE' : size === 'Quarter' ? '#FF6F00' : '#D50000';
      return { text: `${q.score}/${q.max}  ${size}`, color };
    },
  },
  {
    key: 'macro', label: 'Macro',
    render: (q: any) => {
      const ok = q.dir === 'bullish' ? (q.quickView?.macroBull ?? 0) >= 2 : q.dir === 'bearish' ? (q.quickView?.macroBear ?? 0) >= 2 : false;
      return { text: `${ok ? '✅ ' : '❌ '}${q.quickView?.macro ?? '—'}`, color: ok ? '#00C853' : '#D50000' };
    },
  },
  {
    key: 'medium', label: 'Medium',
    render: (q: any) => {
      const ok = q.dir === 'bullish' ? (q.quickView?.mediumBull ?? 0) >= 2 : q.dir === 'bearish' ? (q.quickView?.mediumBear ?? 0) >= 2 : false;
      return { text: `${ok ? '✅ ' : '❌ '}${q.quickView?.medium ?? '—'}`, color: ok ? '#00C853' : '#D50000' };
    },
  },
  {
    key: 'adxcross', label: 'ADX/Cross',
    render: (q: any) => ({ text: `${q.quickView?.adx ?? '—'}  ${q.quickView?.cross ?? '—'}`, color: '#7a8794' }),
  },
  {
    key: 'levels', label: 'ATR Levels',
    render: (q: any) => {
      const l = q.quickView?.levels;
      if (!l) return { text: '—', color: '#7a8794' };
      return { text: `E ${l.entry} · SL ${l.sl} · T1 ${l.t1} · T2 ${l.t2} (ATR ${l.atr})`, color: '#455A64' };
    },
  },
];

export function CteQuickView({ symbol }: { symbol: string }) {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    let busy = false;
    const load = () => {
      if (busy || !symbol) return;
      busy = true;
      fetch(`/api/cte/${encodeURIComponent(symbol)}`, { signal: AbortSignal.timeout(15_000) })
        .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
        .then(d => { if (alive) { setData(d); setError(null); busy = false; } })
        .catch(() => { if (alive) { setError('retrying'); busy = false; } });
    };
    load();
    const timer = globalThis.setInterval(load, 60_000);
    return () => { alive = false; globalThis.clearInterval(timer); };
  }, [symbol]);

  if (!symbol) return null;
  return (
    <div data-testid="cte-quick-view" style={{ border: '1px solid #1A2744', borderRadius: 8, padding: '6px 10px', fontSize: 12, background: '#0D1B2A', color: '#cfd8dc', minWidth: 230 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', color: '#90CAF9', fontWeight: 600, marginBottom: 4 }}>
        <span>CTE v3.2.2</span>
        <span>Quick View · {symbol}</span>
      </div>
      {!data ? (
        <div style={{ color: '#78909C' }}>{error ? 'CTE warming — retrying…' : 'Reading captured futures history…'}</div>
      ) : !data.enough ? (
        <div style={{ color: '#78909C' }}>{data.action}</div>
      ) : (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <tbody>
            {ROWS.map(row => {
              const { text, color } = row.render(data);
              return (
                <tr key={row.key}>
                  <td style={{ color: '#78909C', textAlign: 'right', paddingRight: 8, padding: '2px 8px 2px 0', whiteSpace: 'nowrap' }}>{row.label}</td>
                  <td style={{ color, fontWeight: row.key === 'signal' ? 700 : 400, textAlign: 'center', padding: '2px 0', whiteSpace: 'nowrap' }}>{text}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
