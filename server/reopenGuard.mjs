// Reopen guard — owner ruling 2026-12-09 (LAURUSLABS +200% card re-shown after
// reopen): a reopened card must NEVER carry its pre-close levels back. Reopen is
// only allowed when the SL premium was never hit, and levels are re-priced from
// the per-stock DNA reach (p70), IV inverted from the entry premium.
import { optionIv, premiumAtLevel } from './optionMath.mjs';

const MIN_RR = 2;

/**
 * Pure decision: can this card be reopened, and at what levels?
 * Returns { allow, reason, levels?, rr?, rrLow? }.
 * levels are ALWAYS DNA-based — previous tgt1/tgt2 are never returned.
 */
export function reopenDecision(card, { now = Date.now(), daysHeld = 1 } = {}) {
  if (!card || typeof card !== 'object') return { allow: false, reason: 'card missing' };
  if (!card.outcome) return { allow: false, reason: 'card is not closed — nothing to reopen' };

  // GUARD 1: SL premium must never have been hit.
  const closePremium = Number(card.outcome.closePremium);
  const sl = Number(card.sl);
  if (!(closePremium > sl)) {
    return { allow: false, reason: Number.isFinite(closePremium)
      ? `SL hit hua tha (close ${closePremium} <= SL ${sl}) — reopen allowed only on SL-not-hit`
      : `no close premium recorded (status ${card.outcome.status}) — reopen allowed only on owner-closed, SL-not-hit cards` };
  }

  // GUARD 2: per-stock DNA must exist — no DNA, no reopen.
  const reach = card.perStockReach || {};
  const spot = Number(card.spot);
  const isPE = card.side === 'PE';
  const p70 = isPE ? Number(reach.p70DownPct) : Number(reach.p70UpPct);
  if (!(Number.isFinite(p70) && spot > 0)) {
    return { allow: false, reason: 'per-stock DNA (p70 reach) missing — reopen refused, levels cannot be re-priced' };
  }

  // Re-price: IV from the entry premium, then premium at the p70 DNA level net of decay.
  const entry = Number(card.entry);
  const strike = Number(card.strike);
  const years = (() => {
    const exp = new Date(card.expiry);
    return Number.isFinite(exp.getTime()) ? Math.max(1 / (365 * 24), (exp.getTime() - now) / (365 * 24 * 3600 * 1000)) : null;
  })();
  if (!(entry > 0 && strike > 0 && years > 0)) return { allow: false, reason: 'entry/strike/expiry incomplete' };
  const iv = optionIv({ premium: entry, spot, strike, years, side: isPE ? 'PE' : 'CE' });
  if (!(iv > 0)) return { allow: false, reason: 'IV inversion from entry premium failed — reopen refused' };

  const level = spot * (1 + (isPE ? p70 : p70) / 100); // p70 is already direction-signed
  const tgt1 = premiumAtLevel({ level, strike, years, iv, side: isPE ? 'PE' : 'CE', days: daysHeld });
  if (!(tgt1 > entry)) {
    return { allow: false, reason: `DNA p70 level pe premium entry se niche rehta (${tgt1?.toFixed(2)}) — trade ka edge khatam, reopen refused` };
  }

  const risk = entry - sl;
  const tgt2 = entry + MIN_RR * risk; // owner's screener rule: 2×risk stretch
  const rr = (tgt1 - entry) / risk;
  return {
    allow: true,
    reason: `SL not hit (close ${closePremium} > SL ${sl}) — DNA p70 ${p70}% → spot ${level.toFixed(1)} → TGT1 ${tgt1.toFixed(2)}`,
    levels: {
      entry, sl, tgt1: Math.round(tgt1 * 20) / 20, tgt2: Math.round(tgt2 * 20) / 20,
      dnaSpotLevel: Math.round(level * 20) / 20, dnaP70Pct: p70,
    },
    rr: Math.round(rr * 100) / 100,
    rrLow: rr < MIN_RR,
  };
}

/** Apply the decision to a store card. Throws if the decision refuses — reopen cannot proceed silently. */
export function applyReopen(card, decision, { at = Date.now(), reason = 'owner-ordered reopen' } = {}) {
  if (!decision || !decision.allow) throw new Error(`reopen refused: ${decision?.reason}`);
  const prev = { tgt1: card.tgt1, tgt2: card.tgt2, sl: card.sl, entry: card.entry };
  if (decision.levels.tgt1 === prev.tgt1 && decision.levels.tgt1 > prev.entry * 2) {
    // old levels were already DNA-sane; still re-stamp so history is explicit
  }
  delete card.outcome;
  card.reopenedAt = at;
  card.reopenNotes = [...(card.reopenNotes || []), {
    at, reason,
    previous: prev,
    levels: decision.levels,
    rr: decision.rr, rrLow: decision.rrLow,
    policy: 'SL-not-hit check + DNA re-level — pre-close levels never restored (reopenGuard)',
  }];
  card.levelHistory = [...(card.levelHistory || []), {
    at,
    reason: `reopen DNA re-level — ${decision.reason}`,
    previous: { tgt1: prev.tgt1, tgt2: prev.tgt2 },
    next: { tgt1: decision.levels.tgt1, tgt2: decision.levels.tgt2 },
  }];
  card.tgt1 = decision.levels.tgt1;
  card.tgt2 = decision.levels.tgt2;
  if (decision.rrLow) {
    card.rrFixed = `1:${decision.rr}`;
    card.rrLow = { rr: `1:${decision.rr}`, why: 'TGT1 per-stock DNA p70 reach pe priced — 1:2 us move me possible nahi tha' };
  }
  return card;
}
