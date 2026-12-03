import { describe, it, expect } from 'vitest';
import { adaptiveLevels } from './strikeAdvisor.mjs';

// ENRIN-shaped card: month-end expiry, live IV, captured delta.
function card(overrides = {}) {
  return {
    symbol: 'ENRIN',
    date: '2026-12-03',
    side: 'CE',
    spot: 3429.2,
    strike: 3450,
    entry: 158,
    iv: 40.72,
    delta: 0.48181,
    expiry: '2026-12-29',
    at: Date.parse('2026-12-03T09:26:00+05:30'),
    atr: { value: 36.45, barMinutes: 15, state: 'warming' },
    ...overrides,
  };
}

// A real 10-session swing: 3100 -> 3420, so the fib range is 320 points.
const moveStats = {
  recentCloses: [3100, 3125, 3150, 3205, 3180, 3240, 3290, 3330, 3380, 3420],
};

describe('fib+decay level basis (owner 2026-12-03)', () => {
  it('sizes targets at Fibonacci extension spot levels, priced net of decay', () => {
    const out = adaptiveLevels(card(), { moveStats, now: Date.parse('2026-12-03T09:30:00+05:30') });
    expect(out.levelsBasis).toBe('fib+decay');
    expect(out.fib.swingLow).toBe(3100);
    expect(out.fib.swingHigh).toBe(3429.2); // today's spot joins the window
    // CE: fib extensions are ABOVE spot, and the required spot is a real
    // structural level, never an ATR multiple like the old +15.4% ENRIN card.
    expect(out.needs.tgt1.level).toBeGreaterThan(out.spot);
    expect(out.needs.tgt2.level).toBeGreaterThan(out.needs.tgt1.level);
    expect(out.needs.tgt1.pct).toBeLessThan(15); // grounded in the swing, not warming-ATR inflation
    // The quoted premium IS the BS price at the fib level (decay applied).
    expect(out.tgt1).toBeGreaterThan(158 * 1.02);
    expect(out.tgt2).toBeGreaterThan(out.tgt1);
  });

  it('mirrors fib extensions below spot for a PE card', () => {
    const pe = card({ side: 'PE', strike: 3400, entry: 150, iv: 41, delta: -0.47 });
    const out = adaptiveLevels(pe, { moveStats, now: Date.parse('2026-12-03T09:30:00+05:30') });
    expect(out.levelsBasis).toBe('fib+decay');
    expect(out.needs.tgt1.level).toBeLessThan(out.spot);
    expect(out.needs.tgt2.level).toBeLessThan(out.needs.tgt1.level);
  });

  it('falls back to cte-atr when no swing history exists', () => {
    const out = adaptiveLevels(card(), { moveStats: null, futCloses: [], now: Date.parse('2026-12-03T09:30:00+05:30') });
    expect(out.levelsBasis).toBe('cte-atr');
  });

  it('needs.sl now sits on the ADVERSE side of spot for a CE (ENRIN sign bug)', () => {
    const out = adaptiveLevels(card(), { moveStats: null, futCloses: [], now: Date.parse('2026-12-03T09:30:00+05:30') });
    expect(out.levelsBasis).toBe('cte-atr');
    expect(out.needs.sl.level).toBeLessThan(out.spot);
    expect(out.needs.tgt1.level).toBeGreaterThan(out.spot);
  });
});
