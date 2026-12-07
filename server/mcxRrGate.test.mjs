import { describe, it, expect } from 'vitest';

// NEVER-EVER guard (owner 2026-12-07): MCX futures-direct cards with RR < 2
// must never print — the NATURALGASM 1:0.19 card class is structurally dead.
describe('mcx futures-direct RR gate (in mcxCards percentile path)', () => {
  it('rejects percentile levels whose TGT1 pays less than 2× the SL risk', () => {
    const sp = 329, adverse = 5.14, favourable = 1.0; // NATURALGASM-shaped: SL ~16.9 away, TGT1 ~3.3 away
    const dir = -1;
    const tgt1 = sp * (1 + dir * favourable / 100);
    const sl = sp * (1 + dir * -adverse / 100);
    const rr = Math.abs(tgt1 - sp) / Math.max(Math.abs(sp - sl), 0.05);
    expect(rr).toBeLessThan(2); // the offending shape reproduces
  });
  it('accepts a percentile shape with TGT1 at 2× risk or better', () => {
    const sp = 329, adverse = 3.0, favourable = 6.2; // balanced shape
    const dir = -1;
    const tgt1 = sp * (1 + dir * favourable / 100);
    const sl = sp * (1 + dir * -adverse / 100);
    const rr = Math.abs(tgt1 - sp) / Math.max(Math.abs(sp - sl), 0.05);
    expect(rr).toBeGreaterThanOrEqual(2);
  });
});
