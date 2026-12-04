# TRAIL_ENGINE_SPEC — post-entry stop ratchet (owner-ordered 2026-12-04, "C dono karo, trail pehle")

## Why (measured, not opinion)
- 267-card audit (2026-12-03): 28 SL cards had already printed ≥1R (MFE total 179.7R) and booked −28R at the stop. The book's single biggest lever is an EXIT rule, not level sizing.
- Verified sim (`scripts/exitPolicyBacktest.mjs`, parity 32/34 vs journal grading): BE-stop armed at +1R improved Dec 1–3 by +2.8R over baseline with zero regressions. Full-sample run (archives, Nov 18–Dec 3) is the ship gate.
- Source design: owner's Gann Master v10.7.0 trail ladder (T0.5 breakeven lock → T1 SL ratchet → exhaustion lock → T2 trail), merged with our close5 SL policy.

## Policies (each one env-selectable, one at a time, never stacked silently)
- `ADVISOR_EXIT_TRAIL` unset (default): current behaviour — hold to SL (5-min close) / TGT1 touch.
- `be1`: once premium prints entry +1×risk (MFE touch), card.sl ← card.entry. (Today's backtest policy; ship-gated.)
- `gann`: the owner's ladder —
  - T0.5 touch (half of TGT1 distance) → SL ← entry (BE lock).
  - TGT1 touch → SL ← TGT1 premium (SL ratchet; the trade can no longer lose).
  - TGT2 touch → SL ← TGT2 (exhaustion lock; run the rest to session close).
- Partial exits are OUT of scope (partialExitBacktest measured Δ−0.44R and rare opportunity, 2026-11-30).

## Mechanics (implementation notes for the implementer)
- The ratchet lives in `updateLiveOutcomes` (server/index.mjs) which already walks each open card's captured minute path every build pass. On arming it writes `card.slArmedAt` (t) and raises `card.sl` (monotonic, never lowered, tick-snapped via snapTick). `resolveCard` then grades against the CURRENT card.sl — no new grading logic.
- Arming is computed from the SAME captured minutes the journal uses; the arm decision at minute t may only see prints ≤ t (hindsight guard).
- Card UI: when armed, the SL line renders "SL → entry (armed HH:MM)" in amber; the Post-call verification table appends the ratchet events.
- SL touch after a ratchet still follows close5 (5-min close beyond the raised stop). TGT1/TGT2 remain touch-based (mixed policy unchanged).
- A card whose SL is ratcheted to entry and then stopped books r=0 — display as "BE stop", not SL (red tint only for true −1R stops; keep zone-tint rules consistent).

## Ship gate (never-blind rule — hard, no negotiation)
Run `scripts/exitPolicyBacktest.mjs` (journal-parity first, ~100% match per date required) over the FULL sample:
- ≥40 comparable resolved cards,
- policy improves net R by ≥ +0.10R/card over baseline on the same sample,
- TGT1 hit-count does not fall below 50% of baseline's,
- no single date regresses by more than −1R total.
PASS → env goes live at the next pre-open restart with a one-line report (cards upgraded, R delta). FAIL → report stays off, script logs the reason.

## Gann Square-of-9 levels (parallel backtest, display-only first)
Anchor = today's 09:15–09:20 IST 5-min candle close (captured futures). Levels: close × (1 ± 0.316)^k up, (1 − 0.25)^k down (sqrt steps per the pine). Backtest compares Gann-derived TGT reach-rate and RR against the live fib+decay basis on the same cards. Gann becomes a `levelsBasis: 'gann'` ONLY if (a) reach ≥ fib+decay's, (b) levels print on the chain ladder (tick-floor snapped), (c) the same ≥40-card / +0.10R/card gate passes. Otherwise it stays a display overlay on big cards.

## Break-resume checklist
1. `git log --oneline -3` — spec committed (docs/TRAIL_ENGINE_SPEC.md).
2. `scripts/exitPolicyBacktest.mjs` parity per date — expect ~100%; if not, fix the minute construction BEFORE believing any policy number.
3. Full-sample sweep results → ship-gate table above.
4. PASS → implement `ADVISOR_EXIT_TRAIL` in `updateLiveOutcomes` + resolveCard-aware stop + UI chip; vitest for the ratchet monotonicity and the hindsight guard; full suite; build; commit; pre-open restart; verify one armed card live.
5. FAIL → document in scripts/ output; no card-behaviour change.
