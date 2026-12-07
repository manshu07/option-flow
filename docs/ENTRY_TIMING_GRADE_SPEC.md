# ENTRY_TIMING_GRADE_SPEC (v1 shadow — owner approved 2026-12-07)

Owner ask: "ye sab se kr kya skte he? late entry milegi ya early ya on time" +
2026-12-07 post-BOSCH/watcher-fail order: "Entry-Timing Grade spec final karke
shadow me chalu karo".

## Purpose

Every card gets ONE timing tag computed from data only (no Jev/LLM):
- **EARLY** — card issued before the move confirmed: entry minute is within the
  first 15 minutes after the day's trigger conditions (move/OI) first met.
- **ON-TIME** — entry within 60 min of confirmation, or in the measured golden
  windows (09:30–10:00, 10:30–10:45).
- **LATE** — entry >60 min after confirmation or after 13:00 (measured: TITAN
  remaining-day p70 falls 1.30% @09:30 → 0.54% @14:30 — late cards cannot pay
  big targets; policy: LATE cards get REDUCED TGT (time-scaled) or skip).

## Tag computation (v1 shadow, replay-only)

`scripts/entryTimingGrade.mjs` reads observations.json + day archives:
1. For each card: trigger minute = first minute that day |move| >= 1.0% in the
   card's direction (spot sp vs pc from archive minute slices — same loader as
   earlyWatcherBacktest).
2. delta = card.at − trigger minute; tag per thresholds above.
3. Time-scaled ceiling: TITAN remaining-day p70 interpolated by entry time
   (09:30→1.30%, 11:00→1.02%, 14:00→0.63%, 14:30→0.54%). A card whose TGT1
   implies more underlying move than the ceiling for its entry time is flagged
   `over-reaching`.
4. Outcome join: card outcome + MFE from captured leg prints → per-tag table:
   count, win rate, median R, over-reaching rate.

## Shadow mode (live today, no server change)

Runs POST-CLOSE only (heavy rule) inside/after the 15:45 batch; prints the
per-tag table to stdout and file `scripts/entryTiming-results-<date>.txt`;
owner Telegram ONE line: `TIMING · EARLY n (win%) · ON-TIME n (win%) · LATE n
(win%) · over-reaching m`. No card/UI/telegram-audience changes in v1.

## Ship gate (before any live behaviour change)

≥3 weeks shadow data; EARLY cohort must show ≥ +0.10R/card vs LATE cohort AND
over-reaching flags must match actual underperformance; then the tag goes on
cards + TGT auto-scaling for LATE becomes a proposal with these numbers.
Never a guarantee — probabilities only (standing no-guarantees rule).

## Same-direction duplicate guard (REVISED v2 per owner 2026-12-07)

Owner framing: "trade wapas aya to win probability better, aur piche chala
gya card ko aage kr skte he" — an open trade that hasn't hit SL/TGT is LIVE
and CONTINUES, and a re-trigger justifies moving its levels forward.

- Same-direction + same-horizon re-trigger while the older card is OPEN:
  **no new card**; the older card gets a REFRESH-IN-PLACE — SL/TGT re-sized
  from today's fib levels, appended to `card.levelHistory` with
  `{updatedAt, reason:'re-entry refresh', previous:{sl,tgt1,tgt2}}`.
  Never an overwrite (no-delete / no-overwrite rules intact; history kept).
- Older card already resolved (sl/tgt/superseded/expired): normal new card.
- `re-entry` flag: the shadow grader marks cards whose symbol+direction
  triggered again within the same week, so the 3-week shadow MEASURES whether
  re-triggered cards really win more before any sizing leans on it.
