import { describe, it, expect } from 'vitest';
import { reopenDecision, applyReopen } from './reopenGuard.mjs';

// Expiry must stay in the future — a hard-coded date goes stale when it rolls
// past (2026-12-30: fixture expiry 2026-12-29 made years ≤ 0 and the
// IV-inversion guard refused every reopen).
const futureExpiry = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);

const base = {
  id: 'X|2026-12-09|intraday', symbol: 'X', side: 'PE', strike: 2700, expiry: futureExpiry,
  spot: 2686.4, entry: 75.85, sl: 40.45, tgt1: 227.4, tgt2: 264.15, horizon: 'swing',
  perStockReach: { p70DownPct: -3.3 },
  outcome: { status: 'sl', closePremium: 76.75, r: -0.03, closedBy: 'owner' },
};

describe('reopenGuard', () => {
  it('allows reopen when SL premium was never hit, and returns DNA levels (never the old ones)', () => {
    const d = reopenDecision(base);
    expect(d.allow).toBe(true);
    expect(d.levels.tgt1).not.toBe(227.4);
    expect(d.levels.tgt2).not.toBe(264.15);
    expect(d.levels.tgt1).toBeGreaterThan(base.entry);
    expect(d.rrLow).toBe(true);
  });

  it('refuses reopen when the SL premium was hit', () => {
    const d = reopenDecision({ ...base, outcome: { ...base.outcome, closePremium: 30 } });
    expect(d.allow).toBe(false);
    expect(d.reason).toMatch(/SL hit/);
  });

  it('refuses reopen without per-stock DNA', () => {
    const d = reopenDecision({ ...base, perStockReach: null });
    expect(d.allow).toBe(false);
    expect(d.reason).toMatch(/DNA/);
  });

  it('refuses reopen when the DNA level prices below entry (no edge)', () => {
    const d = reopenDecision({ ...base, perStockReach: { p70DownPct: -0.05 } });
    expect(d.allow).toBe(false);
    expect(d.reason).toMatch(/edge|niche/);
  });

  it('refuses a card that is not closed', () => {
    const d = reopenDecision({ ...base, outcome: undefined });
    expect(d.allow).toBe(false);
    expect(d.reason).toMatch(/not closed/);
  });

  it('applyReopen removes outcome, stamps reopenNotes + levelHistory, and never restores old levels', () => {
    const card = JSON.parse(JSON.stringify(base));
    const d = reopenDecision(card);
    const out = applyReopen(card, d, { at: 1796820600000, reason: 'test' });
    expect(out.outcome).toBeUndefined();
    expect(out.reopenedAt).toBe(1796820600000);
    expect(out.reopenNotes.length).toBe(1);
    expect(out.levelHistory.at(-1).previous.tgt1).toBe(227.4);
    expect(out.tgt1).toBe(d.levels.tgt1);
    expect(out.tgt1).not.toBe(227.4);
  });

  it('applyReopen throws when the decision refuses — silent reopen is impossible', () => {
    const card = JSON.parse(JSON.stringify(base));
    card.outcome.closePremium = 30;
    const d = reopenDecision(card);
    expect(() => applyReopen(card, d)).toThrow(/refused/);
  });
});
