import { describe, expect, it } from 'vitest';
import { dteBucket, measurePremiumPath, percentile, rowFor, sampleNearAtm } from '../scripts/slNoiseWidth.mjs';
import { compareWidths, evaluateGate, globalWidths, simulatePolicy } from '../scripts/slWidthPolicy.mjs';
import { tagNoiseStop } from './journal.mjs';
import { formatNoiseStopNote } from '../src/features/observations/observationModel';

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

  it('tags only an SL with on-bias CTE and a later captured premium recovery', () => {
    const start = Date.parse('2026-11-18T09:15:00+05:30');
    const card = {
      id: 'TEST|2026-11-18', date: '2026-11-18', at: start, symbol: 'TEST', bias: 'bullish',
      side: 'CE', strike: 100, expiry: '2026-11-26', entry: 100, sl: 55, tgt1: 155, tgt2: 190,
    };
    const futures = Array.from({ length: 50 }, (_, index) => {
      const close = 100 + index;
      return { at: start + index * 60_000, open: close - 0.2, high: close + 0.5, low: close - 0.5, close, volume: 100 };
    });
    const hitAt = start + 35 * 60_000;
    const optionSnapshot = (at: number, ltp: number) => ({
      date: card.date,
      t: at,
      series: [{ s: card.symbol, e: card.expiry, t: at, r: [[card.strike, 0, ltp]] }],
    });
    const snapshots = [optionSnapshot(start, 100), optionSnapshot(hitAt, 50), optionSnapshot(hitAt + 60_000, 101)];
    const original = { status: 'sl', r: -1, mfe: 5, mae: 45, hitAt };
    const result = { ...original };
    const tagged = tagNoiseStop(card, result, snapshots, { candles: futures, prevClose: 90 }, { coverage: 'partial' });

    expect(tagged).toMatchObject({ ...original, noiseStop: true });
    expect(result).toEqual(original);
    expect(formatNoiseStopNote(tagged)).toBe('noise stop — trend held, premium recovered (measured, not advice)');
    expect(formatNoiseStopNote({ status: 'tgt1', noiseStop: false })).toBeNull();
  });

  it('does not tag a breakdown whose premium never recovers', () => {
    const start = Date.parse('2026-11-18T09:15:00+05:30');
    const card = {
      id: 'TEST|2026-11-18', date: '2026-11-18', at: start, symbol: 'TEST', bias: 'bullish',
      side: 'CE', strike: 100, expiry: '2026-11-26', entry: 100, sl: 55, tgt1: 155, tgt2: 190,
    };
    const futures = Array.from({ length: 50 }, (_, index) => {
      const close = 100 + index;
      return { at: start + index * 60_000, open: close - 0.2, high: close + 0.5, low: close - 0.5, close, volume: 100 };
    });
    const hitAt = start + 35 * 60_000;
    const snapshots = [
      { date: card.date, t: start, series: [{ s: card.symbol, e: card.expiry, t: start, r: [[card.strike, 0, 100]] }] },
      { date: card.date, t: hitAt, series: [{ s: card.symbol, e: card.expiry, t: hitAt, r: [[card.strike, 0, 50]] }] },
      { date: card.date, t: hitAt + 60_000, series: [{ s: card.symbol, e: card.expiry, t: hitAt + 60_000, r: [[card.strike, 0, 45]] }] },
    ];
    expect(tagNoiseStop(card, { status: 'sl', hitAt }, snapshots, { candles: futures, prevClose: 90 }, { coverage: 'complete' }).noiseStop).toBe(false);
  });

  it('does not tag a recovered premium when CTE is against the card bias', () => {
    const start = Date.parse('2026-11-18T09:15:00+05:30');
    const card = {
      id: 'TEST|2026-11-18', date: '2026-11-18', at: start, symbol: 'TEST', bias: 'bullish',
      side: 'CE', strike: 100, expiry: '2026-11-26', entry: 100, sl: 55, tgt1: 155, tgt2: 190,
    };
    const futures = Array.from({ length: 50 }, (_, index) => {
      const close = 150 - index;
      return { at: start + index * 60_000, open: close + 0.2, high: close + 0.5, low: close - 0.5, close, volume: 100 };
    });
    const hitAt = start + 35 * 60_000;
    const snapshots = [
      { date: card.date, t: start, series: [{ s: card.symbol, e: card.expiry, t: start, r: [[card.strike, 0, 100]] }] },
      { date: card.date, t: hitAt, series: [{ s: card.symbol, e: card.expiry, t: hitAt, r: [[card.strike, 0, 50]] }] },
      { date: card.date, t: hitAt + 60_000, series: [{ s: card.symbol, e: card.expiry, t: hitAt + 60_000, r: [[card.strike, 0, 101]] }] },
    ];
    expect(tagNoiseStop(card, { status: 'sl', hitAt }, snapshots, { candles: futures, prevClose: 160 }, { coverage: 'partial' }).noiseStop).toBe(false);
  });

  it('replays stop and target R using the journal risk denominator', () => {
    const record = {
      symbol: 'TEST', entry: 100, sl: 55, tgt1: 155,
      points: [{ at: 0, ltp: 100 }, { at: 60_000, ltp: 54 }, { at: 120_000, ltp: 160 }],
    };
    expect(simulatePolicy(record, null)).toMatchObject({ status: 'sl', r: -1 });
    expect(simulatePolicy(record, 60)).toMatchObject({ status: 'tgt1', r: 0.92 });
  });

  it('uses the last print of a 5-minute bucket for close5 stops', () => {
    const record = {
      symbol: 'TEST', entry: 100, sl: 55, tgt1: 155,
      points: [{ at: 0, ltp: 100 }, { at: 60_000, ltp: 54 }, { at: 120_000, ltp: 100 }],
    };
    expect(simulatePolicy(record, null, { slEval: 'touch' })?.status).toBe('sl');
    expect(simulatePolicy(record, null, { slEval: 'close5' })).toMatchObject({ status: 'open', r: 0 });
  });

  it('uses only observed cards to derive p70/p80 widths', () => {
    const records = [10, 20, 30, 40].map(maePct => ({
      symbol: 'TEST', sampled: false, entry: 100, sl: 55, tgt1: 155,
      points: [{ at: 0, ltp: 100 }], maePct,
    }));
    records.push({ ...records[0], sampled: true, maePct: 99 });
    expect(globalWidths(records)).toMatchObject({ cardCount: 4, p70: 31, p80: 34 });
  });

  it('counts a fixed-width noise recovery avoided by the p80 replay', () => {
    const maes = [20, 30, 40, 50, 90];
    const report = {
      contracts: maes.map((maePct, index) => ({
        symbol: 'TEST', sampled: false, entry: 100, sl: 55, tgt1: 155, maePct,
        noiseStopped: index === 3,
        maeAt: 60_000,
        points: [
          { at: 0, ltp: 100 },
          { at: 60_000, ltp: 100 - maePct },
          { at: 120_000, ltp: 101 },
          { at: 180_000, ltp: 100 },
        ],
      })),
    };
    const comparison = compareWidths(report);
    expect(comparison.widths.p80).toBe(58);
    expect(comparison.p80.noiseStopsAvoided).toBe(1);
  });

  it('enforces every S3 gate condition without relaxing thresholds', () => {
    const passing = evaluateGate({ cards: 40, current: { netR: 0 }, p80: { netR: 4, slCount: 10, tgt1Count: 20 } });
    expect(passing).toMatchObject({ pass: true, deltaPerCard: 0.1 });
    expect(evaluateGate({ cards: 39, current: { netR: 0 }, p80: { netR: 5, slCount: 10, tgt1Count: 20 } }).pass).toBe(false);
    expect(evaluateGate({ cards: 40, current: { netR: 0 }, p80: { netR: 3.96, slCount: 10, tgt1Count: 20 } }).pass).toBe(false);
    expect(evaluateGate({ cards: 40, current: { netR: 0 }, p80: { netR: 5, slCount: 9, tgt1Count: 20 } }).pass).toBe(false);
    expect(evaluateGate({ cards: 40, current: { netR: 0 }, p80: { netR: 5, slCount: 0, tgt1Count: 0 } }).pass).toBe(false);
  });
});
