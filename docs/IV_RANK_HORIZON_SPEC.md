# IV_RANK + HORIZON_LANES_SPEC — r1 (2026-12-01, architect)

Owner approvals: "Rank layer to bna denge" (IV-rank, chip-only card — noise stays
backend-only) + "Go ahead" (this spec + build). Owner additions: "jo best hoga wohi
send karna chahiye card" (cards = best-per-lane, no clutter) and "hume to all kind of
trade dekhne chahiye" (every horizon surfaces separately).

Frozen decisions:
- IV is gamma-inverted from ATM CE/PE premium mids (raw feed IV is 0/null on
  December stock legs — never trusted).
- IV-rank = percentile of today's ATM IV vs the same-time (~11:30 IST snapshot)
  ATM IV of the last ~10 captured sessions, per symbol.
- Noise-width logic NEVER renders on cards (backend/journal only).
- Cards must state horizon; horizons never merge into one dedupe bucket
  (`SYMBOL|date|horizon`).

---

## S1 — ivRank data layer (server/ivRankData.mjs) — DONE in this commit
- `atmIvFromSnapshot(snapshot, symbol, spot)`: nearest-strike CE+PE premium mids →
  `optionIv` inversion → mean. Validates 0.03 < iv < 3.
- `computeIvRank(scanDir, session, symbol, now)`: today's IV from the latest
  minute snapshot vs ~10 prior sessions' 11:30 IST snapshots → percentile 0-100.
  Per-process cache keyed `symbol|date` (history stable all day).

## S2 — attach to cards + chip (client) — DONE in this commit
- Live pass (`updateLiveOutcomes`) sets `card.ivRank = { iv, rank, label, hist }`
  for every open card of the last 6 sessions (same loop as full CTE).
- Advisor backfill block attaches it to today's cards lacking one.
- UI chip in card header + table column-free: `IV 25% · sasta (rank 0%)` /
  `IV 82% · mehenga, wait`. Bands: ≤30 sasta (green), 31-70 mid (grey),
  ≥75 mehenga (amber). Honest `n/a` when history < 3 sessions.

## S3 — Horizon lanes in advisor (post-close restart batch)
- Dedupe key extends to `SYMBOL|date|horizon` (INTRADAY default; SWING when
  levels sized on ≥2-session move; POSITIONAL when ≥1 week).
- Each pass emits the best candidate PER LANE (max 1 per lane per pass, 2/day
  per lane per symbol-1) so a swing setup is never crowded out by intraday.
- Bearish lane: on down-tapes the direction gate stops blocking PE-side cards
  when the symbol's full-CTE dir is bearish (CTE bearish ranking already
  exists) — replaces the blanket bullish block for trend-aligned shorts.
- UI: horizon tag on card (`INTRADAY` / `SWING` / `POSITIONAL`) + filter chips.

## S4 — gates
- No card without: CTE full engine attached + IV-rank attached (or honest n/a).
- RR ≥ 1:2 premium per existing policy. No policy change to SL width.
- Restart batches post-close only.

## Verification per story
Full suite + tsc + build; runtime evidence: a live card showing `ivRank` and a
horizon tag; sweep diff before/after.

## File ownership (architect implements S1/S2 now; S3/S4 may go to Kilo)
server/ivRankData.mjs (new), server/index.mjs (live pass), server/strikeAdvisor.mjs
(backfill), src/features/observations/ObservationsPage.tsx (+ test), observationModel.ts.
