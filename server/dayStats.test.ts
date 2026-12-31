import { describe, it, expect } from 'vitest';
import { computeDayStats } from './dayStats.mjs';

const mk = (date, status, r, extra = {}) => ({ date, outcome: { status, r, ...extra } });

describe('computeDayStats (dashboard day panel, 2026-12-31)', () => {
  it('nets R for the day only, classifying SL/TGT1/closed/eod', () => {
    const cards = [
      mk('2026-12-31', 'sl', -1),
      mk('2026-12-31', 'tgt1', 1.22),
      mk('2026-12-31', 'closed', 0, { slBasis: 'be-trail' }),
      mk('2026-12-31', 'eod', 0.3),
      mk('2026-12-31', 'open', null),
      mk('2026-12-30', 'sl', -1), // yesterday — excluded
    ];
    const s = computeDayStats(cards, '2026-12-31');
    expect(s.netR).toBeCloseTo(0.52, 2);
    expect(s.sls).toBe(1);
    expect(s.tgt1s).toBe(1);
    expect(s.beExits).toBe(1);
    expect(s.eods).toBe(1);
    expect(s.live).toBe(1);
    expect(s.resolved).toBe(4);
  });

  it('counts TGT1-partial cards and passes gate counters through', () => {
    const cards = [
      mk('2026-12-31', 'tgt1', 1.61, { tgt2: true, partial: { leg1R: 1.22 } }),
      mk('2026-12-31', 'closed', 0.61, { slBasis: 'be-trail', partial: { leg1R: 1.22 } }),
    ];
    const s = computeDayStats(cards, '2026-12-31', { sameSideDrops: 4, chopPauses: 9, chopPasses: 2 });
    expect(s.partials).toBe(2);
    expect(s.wins).toBe(2);
    expect(s.gates).toEqual({ sameSideDrops: 4, chopPauses: 9, chopPasses: 2 });
  });
});
