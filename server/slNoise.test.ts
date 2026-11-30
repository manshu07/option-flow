import { describe, expect, it } from 'vitest';
import { dteBucket, measurePremiumPath, percentile, rowFor, sampleNearAtm } from '../scripts/slNoiseWidth.mjs';

describe('SL noise width measurements', () => {
  it('measures adverse/favorable excursions, recovery, and target after the fixed stop breach', () => {
    const measured = measurePremiumPath({
      id: 'recovering', symbol: 'TEST', date: '2026-11-18', at: 0, entry: 100, sl: 55, tgt1: 155,
    }, [
      { at: 0, ltp: 100 },
      { at: 5 * 60_000, ltp: 55 },
      { at: 10 * 60_000, ltp: 48 },
      { at: 15 * 60_000, ltp: 100 },
      { at: 20 * 60_000, ltp: 160 },
    ]);

    expect(measured).toMatchObject({
      mfePct: 60,
      maePct: 52,
      timeToMaeMinutes: 10,
      breached45: true,
      recoveredAfterMae: true,
      noiseStopped: true,
      hitTgt1AfterBreach: true,
    });
  });

  it('does not call a stop noise when premium never recovers above entry', () => {
    const measured = measurePremiumPath({ at: 0, entry: 100, sl: 55, tgt1: 155 }, [
      { at: 0, ltp: 100 }, { at: 60_000, ltp: 54 }, { at: 120_000, ltp: 42 },
    ]);
    expect(measured?.noiseStopped).toBe(false);
    expect(measured?.hitTgt1AfterBreach).toBe(false);
  });

  it('copies journal expiry selection: only an exact next-expiry match selects next rows', () => {
    const series = {
      r: [[100, 0, 10]],
      next: { e: '2026-12-03', r: [[100, 0, 20]] },
    };
    expect(rowFor({ expiry: '2026-12-03', strike: 100, side: 'CE' }, series)?.[2]).toBe(20);
    expect(rowFor({ expiry: '2026-11-26', strike: 100, side: 'CE' }, series)?.[2]).toBe(10);
    expect(rowFor({ expiry: '2027-01-07', strike: 100, side: 'CE' }, series)?.[2]).toBe(10);
  });

  it('uses fixed DTE boundaries and interpolated percentiles', () => {
    expect([dteBucket(0), dteBucket(1), dteBucket(2), dteBucket(7), dteBucket(8)]).toEqual(['0-1', '0-1', '2-7', '2-7', '8+']);
    expect(percentile([10, 20, 30, 40], 0.7)).toBe(31);
  });

  it('samples the nearest live call and put rows on a no-card date', () => {
    const targets = sampleNearAtm({
      t: Date.parse('2026-11-18T04:00:00Z'),
      series: [{
        s: 'TEST', sp: 100, e: '2026-11-26',
        r: [[95, 0, 8], [100, 0, 10], [105, 1, 12], [100, 1, 15]],
      }],
    }, '2026-11-18');
    expect(targets.map(target => [target.side, target.strike, target.entry, target.sampled])).toEqual([
      ['CE', 100, 10, true], ['PE', 100, 15, true],
    ]);
  });
});
