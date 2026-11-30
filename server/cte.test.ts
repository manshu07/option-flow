import { describe, expect, it } from 'vitest';
import { computeCte, cteForCard, inSession, liveCandles, toBars } from './cte.mjs';

const MIN = 60_000;
const nine15 = Date.parse('2026-11-30T09:15:00+05:30');

/** One-minute candles trending up `n` minutes (≈ n/5 five-minute bars). */
function upCandles(minutes) {
  return Array.from({ length: minutes }, (_, i) => {
    const bar = Math.floor(i / 5);
    return { at: nine15 + i * MIN, open: 100 + bar, high: 100.8 + bar, low: 99.5 + bar, close: 100.5 + bar, volume: 200 };
  });
}

/** One-minute candles trending down. */
function downCandles(minutes) {
  return Array.from({ length: minutes }, (_, i) => {
    const bar = Math.floor(i / 5);
    return { at: nine15 + i * MIN, open: 200 - bar, high: 200.5 - bar, low: 199.2 - bar, close: 199.5 - bar, volume: 200 };
  });
}

describe('computeCte', () => {
  it('grades a clean uptrend A for a bullish card', () => {
    const r = computeCte(upCandles(100), 100, 'bullish');
    expect(r.enough).toBe(true);
    expect(r.fan).toBe(3);
    expect(r.score).toBeGreaterThanOrEqual(6);
    expect(r.grade).toBe('A');
    expect(r.action).toMatch(/Take/i);
  });

  it('grades the same uptrend E for a bearish card', () => {
    const r = computeCte(upCandles(100), 100, 'bearish');
    expect(r.grade).toBe('E');
    expect(r.action).toMatch(/Skip/i);
  });

  it('grades a clean downtrend against a bullish card', () => {
    const r = computeCte(downCandles(100), 200, 'bullish');
    expect(r.score).toBeLessThanOrEqual(-6);
    expect(['D', 'E']).toContain(r.grade);
  });

  it('fails loudly when today has fewer than 5 five-minute bars', () => {
    const r = computeCte(upCandles(12), 100, 'bullish');
    expect(r.enough).toBe(false);
    expect(r.score).toBeNull();
    expect(r.action).toMatch(/warming/i);
  });

  it('seeds EMAs from prevClose rather than the first bar', () => {
    // a gap-up open: prevClose 90, today flat at 100 — abovePct stays high
    const flat = Array.from({ length: 60 }, (_, i) => ({
      at: nine15 + i * MIN, open: 100, high: 100.4, low: 99.6, close: 100, volume: 200,
    }));
    const r = computeCte(flat, 90, 'bullish');
    expect(r.abovePct).toBeGreaterThan(60);
  });
});

describe('liveCandles / toBars', () => {
  it('drops dead pre-open prints (O=H=L=C, volume 0)', () => {
    const dead = { at: Date.parse('2026-11-30T06:03:00+05:30'), open: 100, high: 100, low: 100, close: 100, volume: 0 };
    const live = upCandles(10);
    const out = liveCandles([{ date: '2026-11-30', candles: [dead, ...live] }], '2026-11-30');
    expect(out).toHaveLength(10);
  });

  it('respects the 09:15–15:29 IST session window', () => {
    expect(inSession(Date.parse('2026-11-30T09:14:00+05:30'))).toBe(false);
    expect(inSession(Date.parse('2026-11-30T09:16:00+05:30'))).toBe(true);
    expect(inSession(Date.parse('2026-11-30T15:31:00+05:30'))).toBe(false);
  });

  it('toBars keeps only bars with at least 80% of minutes present', () => {
    const bars = toBars(upCandles(10), 5);
    expect(bars.every(b => b.n >= 4)).toBe(true);
  });
});

describe('cteForCard', () => {
  it('reads today’s near month and prevClose from the snapshot shape', () => {
    const snapshot = { symbol: 'X', session: '2026-11-30', months: [{ date: '2026-11-30', prevClose: 95, candles: upCandles(100) }] };
    const r = cteForCard(snapshot, { session: '2026-11-30', bias: 'bullish' });
    expect(r.enough).toBe(true);
    expect(r.grade).toBe('A');
  });

  it('never throws on a missing snapshot — returns warming, not a stale fallback', () => {
    const r = cteForCard(null, { session: '2026-11-30', bias: 'bullish' });
    expect(r.enough).toBe(false);
    expect(r.score).toBeNull();
  });
});
