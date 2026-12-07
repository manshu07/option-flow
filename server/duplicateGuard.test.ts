import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { duplicateDecision, refreshInPlace, directionOf } from './duplicateGuard.mjs';

const card = o => ({ symbol: 'ENRIN', side: 'PE', horizon: 'swing', at: 1, ...o });

describe('duplicateGuard', () => {
  it('bull/PE/direction inference', () => {
    expect(directionOf({ side: 'PE' })).toBe('bear');
    expect(directionOf({ side: 'CE' })).toBe('bull');
    expect(directionOf({ type: 'FUT', bias: 'bearish' })).toBe('bear');
    expect(directionOf({})).toBeNull();
  });

  it('resolved older card -> allow', () => {
    const store = [card({ at: 1, outcome: { status: 'sl' } })];
    expect(duplicateDecision(card({ at: 2 }), store).action).toBe('allow');
  });

  it('live older card, same direction+horizon -> refresh', () => {
    const store = [card({ at: 1, sl: 52.8, tgt1: 236.7, entry: 109.15, outcome: { status: 'open' } })];
    const d = duplicateDecision(card({ at: 2, sl: 77.6, tgt1: 240.4, entry: 123.4 }), store);
    expect(d.action).toBe('refresh');
    expect(d.previousLevels.sl).toBe(52.8);
    expect(d.existing.at).toBe(1);
  });

  it('opposite direction live card -> allow (supersede guard owns that)', () => {
    const store = [card({ at: 1, side: 'CE', outcome: { status: 'open' } })];
    expect(duplicateDecision(card({ at: 2 }), store).action).toBe('allow');
  });

  it('different horizon live card -> allow', () => {
    const store = [card({ at: 1, horizon: 'intraday', outcome: { status: 'open' } })];
    expect(duplicateDecision(card({ at: 2 }), store).action).toBe('allow');
  });

  it('refreshInPlace preserves identity + history, re-sizes levels', () => {
    const existing = card({ at: 1, entry: 109.15, sl: 52.8, tgt1: 236.7, outcome: { status: 'open' } });
    const next = refreshInPlace(existing, card({ at: 2, entry: 123.4, sl: 77.6, tgt1: 240.4 }));
    expect(next.at).toBe(1); // identity preserved
    expect(next.sl).toBe(77.6);
    expect(next.levelHistory).toHaveLength(1);
    expect(next.levelHistory[0].previous.sl).toBe(52.8);
    expect(next.levelHistory[0].reason).toBe('re-entry refresh');
    expect(existing.sl).toBe(52.8); // original untouched
  });

  it('LIVE STORE replay: ENRIN 7-Dec candidate vs 4-Dec open swing -> refresh', () => {
    const obs = JSON.parse(readFileSync('server/data/observations.json', 'utf8'));
    const cards = obs.cards ?? obs;
    const candidate = cards.find(c => c.symbol === 'ENRIN' && new Date(c.createdAt ?? c.at).toISOString().slice(0, 10) === '2026-12-07');
    const old = cards.find(c => c.symbol === 'ENRIN' && new Date(c.createdAt ?? c.at).toISOString().slice(0, 10) === '2026-12-04');
    if (!candidate || !old) return; // store rotated — skip when evicted
    const d = duplicateDecision(candidate, cards.filter(c => c !== candidate));
    expect(d.action).toBe('refresh');
    expect(d.existing.at).toBe(old.createdAt ?? old.at);
  });
});
