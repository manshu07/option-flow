import { useEffect, useState } from 'react';

/**
 * Day panel (owner 2026-12-31 dashboard Tier-1): three strips — live R, gate
 * activity, capture health — all served by /api/status `day` (server-memoized
 * 30s; the panel polls every 60s and only re-renders on real change).
 */

export function DayPanel({ compact = false }: { compact?: boolean }) {
  const [day, setDay] = useState<any>(null);
  const [token, setToken] = useState<string>('');

  useEffect(() => {
    let alive = true;
    let busy = false;
    const load = () => {
      if (busy) return;
      busy = true;
      fetch('/api/status', { signal: AbortSignal.timeout(8_000) })
        .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
        .then(s => {
          if (!alive) return;
          const d = s?.day ?? null;
          if (d) setDay(d);
          const tok = s?.provider?.usage?.token ?? s?.provider?.usage?.tokenHoursLeft;
          setToken(tok == null ? '' : typeof tok === 'number' ? `${Number(tok).toFixed(1)}h` : String(tok));
          busy = false;
        })
        .catch(() => { busy = false; });
    };
    load();
    const timer = globalThis.setInterval(load, 60_000);
    return () => { alive = false; globalThis.clearInterval(timer); };
  }, []);

  if (!day) return null;
  const netR = day.netR ?? 0;
  const tone = netR > 0 ? '#1d8a4e' : netR < 0 ? '#c0392b' : '#7a8794';
  const lastPass = (day.passMs ?? []).at(-1);
  const passTone = lastPass == null ? '#7a8794' : lastPass > 90_000 ? '#c0392b' : lastPass > 60_000 ? '#b8860b' : '#1d8a4e';
  const style = compact
    ? { display: 'flex', gap: 12, fontSize: 12, color: '#7a8794', alignItems: 'baseline', flexWrap: 'wrap' as const }
    : { display: 'flex', gap: 18, fontSize: 13, color: '#7a8794', alignItems: 'baseline', flexWrap: 'wrap' as const, padding: '6px 0' };

  return (
    <div className="day-panel" style={style} data-testid="day-panel">
      <span>
        <b style={{ color: tone, fontSize: compact ? 13 : 15 }}>{netR > 0 ? '+' : ''}{netR.toFixed(2)}R</b>
        {' '}today · {day.wins}W / {day.sls}SL / {day.tgt1s}TGT
        {day.beExits ? ` · ${day.beExits} BE` : ''}
        {day.partials ? ` · ${day.partials} partial` : ''}
        {' '}· {day.live} live
      </span>
      <span>
        gates: {day.gates?.sameSideDrops ?? 0} cap-drop · {day.gates?.chopPauses ?? 0} chop
        {(day.gates?.chopPasses ?? 0) > 0 ? ` (${day.gates.chopPasses} chop passes)` : ''}
      </span>
      <span>
        capture: {day.minutes} min · pass {lastPass == null ? '—' : `${Math.round(lastPass / 1000)}s`}
        <b style={{ color: passTone }}> ●</b>
        {token ? ` · token ${token}` : ''}
      </span>
    </div>
  );
}
