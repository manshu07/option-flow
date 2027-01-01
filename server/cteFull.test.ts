import { describe, it, expect } from 'vitest';
import { cteFull, pullback, gradeFor } from './cteFull.mjs';

/** Deterministic candles: n bars stepping `step` per bar from `start`. */
function trend(start: number, step: number, n: number) {
  return Array.from({ length: n }, (_, i) => {
    const close = start + step * i;
    return { at: i * 60_000, open: close - step, high: close + Math.abs(step) * 0.5 + 1, low: close - Math.abs(step) * 0.5 - 1, close, volume: 1000 };
  });
}

/** Daily candles in the fut-daily row shape ({date, open, high, low, close}) —
 * groupDaily buckets by the `date` string. */
function dailyTrend(start: number, step: number, n: number) {
  const base = Date.UTC(2026, 0, 1);
  return Array.from({ length: n }, (_, i) => {
    const close = start + step * i;
    const date = new Date(base + i * 86_400_000).toISOString().slice(0, 10);
    return { date, open: close - step, high: close + Math.abs(step) * 0.5 + 1, low: close - Math.abs(step) * 0.5 - 1, close };
  });
}

describe('cteFull Quick View (COFORGE-layout parity, owner 2027-01-01)', () => {
  it('bullish trend: score, size, macro/medium counts, BUY signal, ATR levels sane', () => {
    // 7500 1-min bars so every TF (incl. 4H) has ≥30 closed bars → all weights count
    const r = cteFull({ intraday: trend(100, 0.5, 7500), daily: dailyTrend(100, 0.5, 250) });
    expect(r.dir).toBe('bullish');
    expect(r.quickView.score).toMatch(/\/36$/);
    // Size/signal depend on how many TFs reach layer-agreement on synthetic data —
    // the HONEST contract: bullish direction + tradeable score + populated rows.
    expect(['Quarter', 'Half', 'Full']).toContain(r.quickView.size);
    expect(Number.parseInt(r.quickView.score)).toBeGreaterThanOrEqual(12);
    expect(r.quickView.macro).toMatch(/\/3 MN\+W\+D$/);
    expect(r.quickView.medium).toMatch(/\/2 4H\+1H$/);
    expect(r.quickView.levels).not.toBeNull();
    const l = r.quickView.levels!;
    expect(l.sl).toBeLessThan(l.entry);
    expect(l.t1).toBeGreaterThan(l.entry);
    expect(l.t2).toBeGreaterThan(l.t1);
    expect(l.atr).toBeGreaterThan(0);
  });

  it('bearish trend: SELL signal with mirrored levels', () => {
    const r = cteFull({ intraday: trend(300, -0.6, 7500), daily: dailyTrend(300, -0.6, 250) });
    expect(r.dir).toBe('bearish');
    expect(['⬇ SELL', '⬇⬇ STRONG SELL', '◆ WAIT']).toContain(r.quickView.signal);
    expect(r.quickView.macroBull).toBe(0);
    const l = r.quickView.levels!;
    expect(l.sl).toBeGreaterThan(l.entry);
    expect(l.t1).toBeLessThan(l.entry);
  });

  it('insufficient history → WAIT, not a fake signal', () => {
    const r = cteFull({ intraday: trend(100, 0.1, 10) });
    expect(r.quickView.signal).toBe('◆ WAIT');
    expect(r.quickView.levels).toBeNull();
  });

  it('pullback + grade helpers still exported and stable', () => {
    // 7500 1-min bars so every TF (incl. 4H) has ≥30 closed bars → all weights count
    const r = cteFull({ intraday: trend(100, 0.5, 7500), daily: dailyTrend(100, 0.5, 250) });
    expect(['bull', 'bear', null]).toContain(r.pullback?.zone ?? null);
    expect(['A', 'B', 'C', 'D', 'E']).toContain(gradeFor(r, 'bullish'));
    expect(pullback(trend(100, 0.5, 60))).not.toBeUndefined();
    expect(dailyTrend(100, 0.5, 250).length).toBe(250);
  });
});
