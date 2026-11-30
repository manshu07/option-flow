function signed(value) {
  return value > 0 ? `+${value}` : String(value);
}

/** Pure CTE flip test; the caller owns the persistent fired-key latch. */
export function flipDue(card, { now = Date.now(), firedKeys = new Set() } = {}) {
  const path = Array.isArray(card?.ctePath) ? card.ctePath : [];
  if (path.length < 2 || !['bullish', 'bearish'].includes(card?.bias)) return { due: false };
  const previous = path.at(-2);
  const latest = path.at(-1);
  if (!Number.isFinite(previous?.score) || !Number.isFinite(latest?.score)) return { due: false };

  const wasAligned = card.bias === 'bullish' ? previous.score >= 3 : previous.score <= -3;
  const nowAgainst = card.bias === 'bullish' ? latest.score <= -6 : latest.score >= 6;
  const fireKey = `${card.id}|cteflip`;
  if (!wasAligned || !nowAgainst || firedKeys.has(fireKey)) return { due: false };

  const contract = card.strike == null ? '' : ` ${card.strike}${card.side ?? ''}`;
  return {
    due: true,
    fireKey,
    message: `⚠ ${card.symbol}${contract}: trend flipped against the card (CTE ${signed(previous.score)}→${signed(latest.score)}). 5m fan/slope turned. Trail your stop — advisory only, final call yours.`,
  };
}
