function signed(value) {
  return value > 0 ? `+${value}` : String(value);
}

/** Pure CTE flip test; the caller owns the persistent fired-key latch.
 * Thresholds scale with the score's max (/10 lite or /36 full) — 60% of max
 * against the bias counts as a flip, 30% of max aligned as the prior state. */
export function flipDue(card, { now = Date.now(), firedKeys = new Set() } = {}) {
  const path = Array.isArray(card?.ctePath) ? card.ctePath : [];
  if (path.length < 2 || !['bullish', 'bearish'].includes(card?.bias)) return { due: false };
  const previous = path.at(-2);
  const latest = path.at(-1);
  if (!Number.isFinite(previous?.score) || !Number.isFinite(latest?.score)) return { due: false };
  const max = Number.isFinite(card?.cte?.max) && card.cte.max > 0 ? card.cte.max : 10;
  const aligned = 0.3 * max, against = 0.6 * max;

  const wasAligned = card.bias === 'bullish' ? previous.score >= aligned : previous.score <= -aligned;
  const nowAgainst = card.bias === 'bullish' ? latest.score <= -against : latest.score >= against;
  const fireKey = `${card.id}|cteflip`;
  if (!wasAligned || !nowAgainst || firedKeys.has(fireKey)) return { due: false };

  const contract = card.strike == null ? '' : ` ${card.strike}${card.side ?? ''}`;
  return {
    due: true,
    fireKey,
    message: `⚠ ${card.symbol}${contract}: trend flipped against the card (CTE ${signed(previous.score)}→${signed(latest.score)} of ${max}). Trend layers turned. Trail your stop — advisory only, final call yours.`,
  };
}
