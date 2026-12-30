import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPulse } from './pulse.mjs';

/**
 * Regression fixture (owner 2026-12-30): pulse.mjs ingested minute-file rows
 * with the wrong legRow columns — oi was read from row[3] (prevClose, a
 * premium value that never changes intraday) and volume from row[4] (real
 * oi), so every contract's oiChangePct collapsed to exactly 0.0 and the
 * weighted OI change cards printed a fake +0.00%. legRow column order
 * (server/marketFile.mjs):
 * [0]=strike [1]=side [2]=ltp [3]=prevClose [4]=oi [5]=prevOi [6]=volume
 * [7]=prevVolume [8]=avgPrice [9]=iv
 */

let root: string;
let dayDir: string; // buildPulseCached reads scanDir/<date> — fresh per test (module state is keyed on dir, and files accumulate)
const roots: string[] = [];

function minute(name, rows, spot = 25000, expiry = '2026-12-31') {
  fs.writeFileSync(path.join(dayDir, name), JSON.stringify({
    series: [{ s: 'NIFTY', k: 'index', e: expiry, sp: spot, pc: 24900, r: rows }],
  }));
}

const leg = (strike, side, ltp, prevClose, oi, prevOi, volume) => [
  strike, side, ltp, prevClose, oi, prevOi, volume, null, ltp, 12.5, ltp - 1, ltp + 1, 100, 100, null, null, null, null,
];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-fixture-'));
  roots.push(root);
  dayDir = path.join(root, '2026-12-30');
  fs.mkdirSync(dayDir, { recursive: true });
});
afterAll(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }); });

describe('pulse column mapping regression', () => {
  it('keeps prevClose, OI, prevOi and volume distinct — oi comes from row[4], not the prevClose at row[3]', () => {
    // prevClose (33.1) ≠ oi (500→600) ≠ prevOi (400) ≠ volume (12345→13000).
    minute('0915.json', [leg(25000, 0, 100, 33.1, 500, 400, 12345)]);
    minute('0916.json', [leg(25000, 0, 105, 33.1, 600, 400, 13000)]);
    const out = buildPulse({ scanDir: root, date: '2026-12-30', underlying: 'NIFTY' });
    const c = out.contracts.find(c => c.strike === 25000 && c.side === 'CE');
    expect(c.oi).toBe(600);          // row[4], NOT prevClose 33.1
    expect(c.volume).toBe(13000);    // row[6], NOT oi
    expect(c.ltp).toBe(105);         // premium path intact
  });

  it('computes a real OI change from first→last samples (regression: was forced to exactly 0.0 by the prevClose column)', () => {
    minute('0920.json', [leg(25000, 0, 100, 33.1, 500, 400, 12345)]);
    minute('0921.json', [leg(25000, 0, 105, 33.1, 600, 400, 13000)]);
    const out = buildPulse({ scanDir: root, date: '2026-12-30', underlying: 'NIFTY' });
    const c = out.contracts[0];
    expect(c.oiChangePct).toBeCloseTo(20, 1); // 500 → 600
    expect(out.callOiChangeAvg).toBeCloseTo(20, 1);
  });

  it('treats an unchanged OI as a genuine zero (distinct from the old always-zero bug)', () => {
    minute('0925.json', [leg(25000, 1, 50, 21.5, 900, 900, 777)]);
    minute('0926.json', [leg(25000, 1, 52, 21.5, 900, 900, 777)]);
    const out = buildPulse({ scanDir: root, date: '2026-12-30', underlying: 'NIFTY' });
    expect(out.contracts[0].oiChangePct).toBe(0);
    expect(out.putOiChangeAvg).toBe(0);
  });

  it('reports a zero OI BASELINE as unavailable — never averaged as zero', () => {
    // First sample OI = 0 → no baseline → oiChangePct null; the weighted card
    // must exclude it, not print a fake flat 0.00%.
    minute('0930.json', [leg(25000, 0, 100, 33.1, 0, null, 0)]);
    minute('0931.json', [leg(25000, 0, 101, 33.1, 550, null, 10)]);
    const out = buildPulse({ scanDir: root, date: '2026-12-30', underlying: 'NIFTY' });
    expect(out.contracts[0].oiChangePct).toBeNull();
    expect(out.callOiChangeAvg).toBeNull();
  });

  it('documents the source ambiguity: OI 0 in a minute row cannot be told apart from missing upstream', () => {
    // Verified upstream semantics (2026-12-30): the provider RAM layer DOES
    // distinguish "no OI packet yet" (undefined) from a sent 0, but the
    // minute-file legRow layer conflates both to 0 (num(null) → Number(null)
    // === 0; live probe 2026-12-30 0944.json: 10004 r-rows, 0 nulls, 39
    // literal-zero OIs). Owner ruling: keep 0 as a valid reading rather than
    // treating every zero as unknown. A last sample of 0 with a known
    // baseline therefore computes a full unwind — a real unwind and a dropped
    // OI tick are indistinguishable here (documented, not fixed).
    minute('0940.json', [leg(25000, 0, 100, 33.1, 500, 400, 12345)]);
    minute('0941.json', [leg(25000, 0, 101, 33.1, 0, 400, 12345)]);
    const out = buildPulse({ scanDir: root, date: '2026-12-30', underlying: 'NIFTY' });
    expect(out.contracts[0].oiChangePct).toBe(-100); // known ambiguity, kept per owner ruling
  });

  it('treats JSON-null current OI as MISSING (source-permitted) — no change, not a -100% unwind', () => {
    // legRow emits null when the provider never saw an OI for the leg. A null
    // last sample is missing, NOT a sent zero: no change is computable.
    minute('0945.json', [leg(25000, 0, 100, 33.1, 500, 400, 12345)]);
    minute('0946.json', [leg(25000, 0, 101, 33.1, null, 400, 12345)]);
    const out = buildPulse({ scanDir: root, date: '2026-12-30', underlying: 'NIFTY' });
    expect(out.contracts[0].oiChangePct).toBeNull();
    expect(out.callOiChangeAvg).toBeNull();
  });

  it('treats JSON-null baseline OI as missing — excluded from the weighted mean like a zero baseline', () => {
    minute('0950.json', [leg(25000, 1, 50, 21.5, null, null, 0)]);
    minute('0951.json', [leg(25000, 1, 52, 21.5, 900, null, 5)]);
    const out = buildPulse({ scanDir: root, date: '2026-12-30', underlying: 'NIFTY' });
    expect(out.contracts[0].oiChangePct).toBeNull();
    expect(out.putOiChangeAvg).toBeNull();
  });

  it('averages only real readings — a contract with no baseline does not drag the mean toward zero', () => {
    minute('0935.json', [
      leg(25000, 0, 100, 33.1, 0, null, 0),      // unavailable baseline
      leg(25050, 0, 200, 66.2, 1000, 900, 50),   // +10%
    ]);
    minute('0936.json', [
      leg(25000, 0, 101, 33.1, 550, null, 10),
      leg(25050, 0, 205, 66.2, 1100, 900, 55),
    ]);
    const out = buildPulse({ scanDir: root, date: '2026-12-30', underlying: 'NIFTY' });
    expect(out.callOiChangeAvg).toBeCloseTo(10, 1); // mean of [10], not [0,10]
  });
});
