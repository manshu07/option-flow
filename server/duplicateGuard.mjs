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
 * @returns {action:'allow'|'skip-note', existing?}
 *   - 'allow'     : no same-direction+horizon live card — create normally
 *   - 'skip-note' : a live same-direction same-horizon card exists — drop the
 *                   candidate; the live card's entry-anchored SL/TGT stay
 *                   FROZEN (owner ruling 2026-12-07: re-sizing fib levels on
 *                   a re-trigger tightens the stop into noise and breaks the
 *                   entry-anchored R accounting). Caller may append an
 *                   append-only note to the existing card.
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
  return { action: 'skip-note', existing: live };
}

/**
 * Append-only re-trigger note. Returns a NEW card object (never mutates the
 * store's); levels are copied verbatim — the guard NEVER touches them.
 */
export function withRetriggerNote(existing, at) {
  const notes = Array.isArray(existing.retriggerNotes) ? existing.retriggerNotes : [];
  return { ...existing, retriggerNotes: [...notes, { at: at ?? Date.now(), levelsUnchanged: true }] };
}
