// Day trading panel stats (owner 2026-12-31 dashboard integration): today's
// realized R from the observations store + advisor gate counters + capture
// health. Pure function — the server caches the file read, the panel polls.
export function computeDayStats(cards, day, gates = {}) {
  const resolved = (cards || []).filter(c => String(c.date ?? '').startsWith(day) && c.outcome && c.outcome.status && !['open', 'OPEN', 'none'].includes(c.outcome.status));
  let netR = 0; let wins = 0; let sls = 0; let tgt1s = 0; let beExits = 0; let partials = 0; let eods = 0;
  for (const c of resolved) {
    const o = c.outcome;
    const r = Number(o.r);
    if (Number.isFinite(r)) netR += r;
    if (o.status === 'sl') sls += 1;
    else if (o.status === 'tgt1') { tgt1s += 1; if (r > 0) wins += 1; }
    else if (o.status === 'eod') { eods += 1; if (Number.isFinite(r) && r > 0) wins += 1; }
    else if (o.status === 'closed' && o.slBasis === 'be-trail') { beExits += 1; if (r > 0) wins += 1; }
    else if (Number.isFinite(r) && r > 0) wins += 1;
    if (o.partial) partials += 1;
  }
  return {
    day,
    netR: Math.round(netR * 100) / 100,
    resolved: resolved.length,
    wins, sls, tgt1s, beExits, partials, eods,
    live: (cards || []).filter(c => String(c.date ?? '').startsWith(day) && (!c.outcome || !c.outcome.status || ['open', 'OPEN', 'none'].includes(c.outcome.status))).length,
    gates: {
      sameSideDrops: gates.sameSideDrops ?? 0,
      chopPauses: gates.chopPauses ?? 0,
      chopPasses: gates.chopPasses ?? 0,
    },
  };
}
