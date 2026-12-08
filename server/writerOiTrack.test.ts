import { describe, it, expect, beforeEach } from 'vitest';
import { recordLegOi, writerOiTrend, resetWriterOiForTests } from './writerOiTrack.mjs';

describe('writerOiTrack', () => {
  beforeEach(() => resetWriterOiForTests());
  const T = Date.now();

  it('returns null before the lag window has a sample', () => {
    recordLegOi('ATHER', 1980, 'CE', 80000, T - 2 * 60_000);
    recordLegOi('ATHER', 1980, 'CE', 90000, T);
    expect(writerOiTrend('ATHER', 1980, 'CE', T)).toBeNull();
  });

  it('rising OI over 12+ min -> positive rate', () => {
    recordLegOi('CHOLAFIN', 1760, 'CE', 272500, T - 15 * 60_000);
    recordLegOi('CHOLAFIN', 1760, 'CE', 320000, T);
    const t = writerOiTrend('CHOLAFIN', 1760, 'CE', T);
    expect(t?.ratePct).toBeCloseTo(17.4, 0);
    expect(t?.lagMin).toBeGreaterThanOrEqual(12);
  });

  it('flat OI (ATHER case) -> ~0% rate, no writers', () => {
    recordLegOi('ATHER', 1980, 'CE', 88875, T - 20 * 60_000);
    recordLegOi('ATHER', 1980, 'CE', 88875, T);
    expect(writerOiTrend('ATHER', 1980, 'CE', T)?.ratePct).toBe(0);
  });

  it('ignores invalid OI and unknown keys', () => {
    recordLegOi('X', 1, 'CE', NaN, T);
    expect(writerOiTrend('X', 1, 'CE', T)).toBeNull();
  });
});
