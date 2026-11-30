import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCte, cteForCard, inSession, liveCandles, recordCtePath, toBars } from './cte.mjs';
import { flipDue } from './cteFlip.mjs';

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

describe('recordCtePath', () => {
  it('records a futures up-to-down score path, caps at 96 and leaves outcome/pricing untouched', () => {
    const date = '2026-11-30';
    const up = upCandles(100);
    const down = Array.from({ length: 200 }, (_, index) => {
      const bar = Math.floor(index / 5);
      const close = 119.5 - (bar + 1) * 0.75;
      return { at: nine15 + (up.length + index) * MIN, open: close + 0.2, high: close + 0.6, low: close - 0.3, close, volume: 200 };
    });
    const rising = cteForCard({ symbol: 'NIFTY', session: date, months: [{ date, prevClose: 100, candles: up }] }, { session: date, bias: 'bullish' });
    const falling = cteForCard({ symbol: 'NIFTY', session: date, months: [{ date, prevClose: 100, candles: [...up, ...down] }] }, { session: date, bias: 'bullish' });
    expect(rising.enough).toBe(true);
    expect(falling.enough).toBe(true);
    expect(falling.score).toBeLessThan(rising.score);

    const outcome = { status: 'open', provisional: true, r: null };
    const card: any = { id: 'NIFTY|2026-11-30', entry: 100, sl: 55, tgt1: 155, tgt2: 190, outcome };
    expect(recordCtePath(card, rising, nine15 + up.length * MIN)).toBe(true);
    expect(recordCtePath(card, falling, nine15 + (up.length + down.length) * MIN)).toBe(true);
    expect(card.ctePath.map(point => point.score)).toEqual([rising.score, falling.score]);
    expect(card.outcome).toBe(outcome);
    expect(card).toMatchObject({ entry: 100, sl: 55, tgt1: 155, tgt2: 190 });

    const capped: any = { id: 'CAP|2026-11-30', outcome };
    for (let score = 0; score < 100; score++) recordCtePath(capped, { enough: true, score, grade: 'A', action: 'hold' }, nine15 + score);
    expect(capped.ctePath).toHaveLength(96);
    expect(capped.ctePath[0].t).toBe(nine15 + 4);
    expect(capped.ctePath.at(-1).t).toBe(nine15 + 99);
  });

  it('updates the last timestamp for the same score and preserves a prior label while warming', () => {
    const card: any = { id: 'BANKNIFTY|2026-11-30', outcome: { status: 'open' }, cte: { enough: true, score: 4, grade: 'B', action: 'hold' } };
    recordCtePath(card, card.cte, nine15);
    recordCtePath(card, { enough: true, score: 4, grade: 'B', action: 'hold' }, nine15 + MIN);
    expect(card.ctePath).toEqual([{ t: nine15 + MIN, score: 4, grade: 'B' }]);
    const prior = card.cte;
    expect(recordCtePath(card, { enough: false, score: null, grade: null, action: 'warming' }, nine15 + 2 * MIN)).toBe(false);
    expect(card.cte).toBe(prior);
  });
});

describe('cte flip advisory', () => {
  it('fires only on a threshold flip and is latched once per card key', () => {
    const card = { id: 'NIFTY|2026-11-30', symbol: 'NIFTY', strike: 25_150, side: 'CE', bias: 'bullish', ctePath: [
      { t: nine15, score: 7, grade: 'A' },
      { t: nine15 + 5 * MIN, score: -6, grade: 'E' },
    ] };
    const firedKeys = new Set();
    const first = flipDue(card, { now: nine15 + 5 * MIN, firedKeys });
    expect(first).toMatchObject({ due: true, fireKey: `${card.id}|cteflip` });
    expect(first.message).toContain('CTE +7→-6');
    expect(first.message).toMatch(/advisory only/);
    firedKeys.add(first.fireKey);
    expect(flipDue(card, { now: nine15 + 6 * MIN, firedKeys })).toEqual({ due: false });
  });

  it('ignores drift and mirrors the alignment for bearish cards', () => {
    const bullishDrift = { id: 'NIFTY|2026-11-30', symbol: 'NIFTY', bias: 'bullish', ctePath: [
      { t: nine15, score: 7, grade: 'A' }, { t: nine15 + MIN, score: -2, grade: 'C' },
    ] };
    expect(flipDue(bullishDrift, { now: nine15 + MIN, firedKeys: new Set() })).toEqual({ due: false });
    const bearishFlip = { id: 'BANKNIFTY|2026-11-30', symbol: 'BANKNIFTY', strike: 55_000, side: 'PE', bias: 'bearish', ctePath: [
      { t: nine15, score: -4, grade: 'B' }, { t: nine15 + MIN, score: 6, grade: 'E' },
    ] };
    expect(flipDue(bearishFlip, { now: nine15 + MIN, firedKeys: new Set() })).toMatchObject({ due: true, fireKey: `${bearishFlip.id}|cteflip` });
  });

  it('persists one flip key in the existing day-gated level-hits-fired shape', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cte-flip-latch-'));
    const path = join(dir, 'level-hits-fired.json');
    const card = { id: 'NIFTY|2026-11-30', symbol: 'NIFTY', bias: 'bullish', ctePath: [
      { t: nine15, score: 4, grade: 'B' }, { t: nine15 + MIN, score: -6, grade: 'E' },
    ] };
    try {
      const firedKeys = new Set();
      const flip = flipDue(card, { now: nine15 + MIN, firedKeys });
      expect(flip.due).toBe(true);
      firedKeys.add(flip.fireKey);
      writeFileSync(path, JSON.stringify({ dayKey: '2026-11-30', keys: [...firedKeys] }));
      const persisted = JSON.parse(readFileSync(path, 'utf8'));
      expect(persisted).toEqual({ dayKey: '2026-11-30', keys: ['NIFTY|2026-11-30|cteflip'] });
      expect(flipDue(card, { now: nine15 + 2 * MIN, firedKeys: new Set(persisted.keys) })).toEqual({ due: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
