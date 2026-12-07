import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { duplicateDecision, withRetriggerNote, directionOf } from './duplicateGuard.mjs';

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

  it('live older card, same direction+horizon -> skip-note, levels untouched', () => {
    const store = [card({ at: 1, sl: 52.8, tgt1: 236.7, entry: 109.15, outcome: { status: 'open' } })];
    const d = duplicateDecision(card({ at: 2, sl: 77.6, tgt1: 240.4, entry: 123.4 }), store);
    expect(d.action).toBe('skip-note');
    expect(d.existing.sl).toBe(52.8); // frozen — candidate's fib levels ignored
    const noted = withRetriggerNote(d.existing, 2);
    expect(noted.sl).toBe(52.8); // note NEVER changes levels
    expect(noted.retriggerNotes).toHaveLength(1);
    expect(store[0].retriggerNotes).toBeUndefined(); // original untouched
  });

  it('opposite direction live card -> allow (supersede guard owns that)', () => {
    const store = [card({ at: 1, side: 'CE', outcome: { status: 'open' } })];
    expect(duplicateDecision(card({ at: 2 }), store).action).toBe('allow');
  });

  it('different horizon live card -> allow', () => {
    const store = [card({ at: 1, horizon: 'intraday', outcome: { status: 'open' } })];
    expect(duplicateDecision(card({ at: 2 }), store).action).toBe('allow');
  });

  it('re-trigger note appends without touching levels', () => {
    const existing = card({ at: 1, entry: 109.15, sl: 52.8, tgt1: 236.7, outcome: { status: 'open' } });
    const noted = withRetriggerNote(existing, 2);
    expect(noted.at).toBe(1);
    expect(noted.sl).toBe(52.8);
    expect(noted.retriggerNotes).toEqual([{ at: 2, levelsUnchanged: true }]);
    expect(existing.retriggerNotes).toBeUndefined();
  });

  it('LIVE STORE replay: ENRIN 7-Dec candidate vs 4-Dec open swing -> skip-note', () => {
    const obs = JSON.parse(readFileSync('server/data/observations.json', 'utf8'));
    const cards = obs.cards ?? obs;
    const candidate = cards.find(c => c.symbol === 'ENRIN' && new Date(c.createdAt ?? c.at).toISOString().slice(0, 10) === '2026-12-07');
    const old = cards.find(c => c.symbol === 'ENRIN' && new Date(c.createdAt ?? c.at).toISOString().slice(0, 10) === '2026-12-04');
    if (!candidate || !old) return; // store rotated — skip when evicted
    const d = duplicateDecision(candidate, cards.filter(c => c !== candidate));
    expect(d.action).toBe('skip-note');
    expect(d.existing.sl).toBe(old.sl);
  });
});
