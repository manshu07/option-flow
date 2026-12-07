// duplicateGuard.mjs — same-direction same-horizon re-trigger policy
// (ENTRY_TIMING_GRADE_SPEC, owner rulings 2026-12-07: a live trade CONTINUES
//  and a re-trigger refreshes it in place; never a duplicate, never an
//  overwrite; resolved older cards allow a normal new card).
// Pure: no I/O, no store access — wired at the saveObservations call site.

const OPEN = new Set(['open', 'pending', 'active']);

export function horizonOf(card) {
  return card.horizon ?? 'intraday';
}

export function directionOf(card) {
  const side = String(card.side ?? card.type ?? '').toUpperCase();
  if (side.includes('PE')) return 'bear';
  if (side.includes('CE')) return 'bull';
  const bias = String(card.bias ?? card.direction ?? '').toLowerCase();
  return bias.includes('bear') ? 'bear' : bias.includes('bull') ? 'bull' : null;
}

export function isOpen(card) {
  const st = String(card.outcome?.status ?? 'open').toLowerCase();
  return OPEN.has(st) || st === '' ? true : OPEN.has(st);
}

/**
 * Decide what to do with a candidate card given the store.
 * @param card candidate (new) card {symbol, side/type/bias, horizon, at}
 * @param storeCards all stored cards
 * @returns {action:'allow'|'refresh', existing?, previousLevels?}
 *   - 'allow'   : no same-direction+horizon live card — create normally
 *   - 'refresh' : a live same-direction same-horizon card exists — skip the
 *                 new card and refresh-in-place the older one instead
 */
export function duplicateDecision(card, storeCards) {
  const dir = directionOf(card);
  const hz = horizonOf(card);
  if (!dir) return { action: 'allow' };
  const live = (storeCards ?? [])
    .filter(c => c.symbol === card.symbol)
    .filter(c => horizonOf(c) === hz)
    .filter(c => directionOf(c) === dir)
    .filter(c => c.at !== card.at) // never match itself
    .filter(isOpen)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    .at(-1);
  if (!live) return { action: 'allow' };
  return {
    action: 'refresh',
    existing: live,
    previousLevels: { sl: live.sl, tgt1: live.tgt1, tgt2: live.tgt2, entry: live.entry },
  };
}

/**
 * Refresh-in-place: returns a NEW card object (never mutate the store's)
 * with SL/TGT re-sized from the candidate's fib levels and a levelHistory
 * append preserving the previous levels. Everything else (id, at, outcome
 * history) is untouched.
 */
export function refreshInPlace(existing, candidate) {
  const history = Array.isArray(existing.levelHistory) ? existing.levelHistory : [];
  return {
    ...existing,
    sl: candidate.sl ?? existing.sl,
    tgt1: candidate.tgt1 ?? existing.tgt1,
    tgt2: candidate.tgt2 ?? existing.tgt2,
    levelHistory: [...history, {
      updatedAt: (candidate.at ?? Date.now()),
      reason: 're-entry refresh',
      previous: { entry: existing.entry, sl: existing.sl, tgt1: existing.tgt1, tgt2: existing.tgt2 },
      next: { entry: candidate.entry, sl: candidate.sl, tgt1: candidate.tgt1, tgt2: candidate.tgt2 },
    }],
  };
}
