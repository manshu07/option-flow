# SL_NOISE_WIDTH_SPEC — size the stop from the contract's own pullback noise

Origin: 2026-11-30 BDL 1120CE review. CTE stayed A(9) all day (futures never flipped),
yet the premium printed real 5-min closes below SL 43.55 (10:41 → 43.20, 10:50 → 42.45)
on a −0.5% spot dip, and recovered to 48.75 (above entry 48.30) by 11:09. The stop was
tighter than the contract's ordinary pullback noise. This spec MEASURES that noise and
only then proposes a width policy — nothing changes by default.

Standing rules:
- Data-first: every story produces measured numbers before any policy change.
- Default OFF: the new width basis ships behind an env flag; current SL policy is untouched until S3's gate passes.
- Offline scripts are REST/disk-only (never open the WS feed).
- Do not touch journal outcome logic beyond adding a display-only tag (S2).

---

## S1 — Premium pullback-noise measurement (offline, read-only)

**Story:** `scripts/slNoiseWidth.mjs <fromDate> [toDate]` measures, for every captured
observation card (and, when a date has no cards, for a sampled set of near-ATM strikes):

- Walk the persisted minute files from card `at` to session close and read the card's
  own contract row LTP series (same `rowFor` expiry rule as journal.mjs — reuse it or
  copy the exact row-selection semantics and say so in the script header).
- Compute per contract: entry, max favourable excursion (MFE), max adverse excursion
  (MAE) as percentages of entry, time-to-MAE, and whether price recovered above entry
  after the MAE low (recovered = closed above entry within the same session).
- Aggregate per symbol and per DTE bucket (0-1 / 2-7 / 8+): median MAE%, p70 MAE%,
  p80 MAE%, share of cards whose MAE breached a −45% stop but recovered above entry
  ("noise-stopped"), and share that went on to hit TGT1 after that breach.
- Output: a printed table + a JSON file `server/data/sl-noise-width.json`
  (`{generatedAt, fromDate, toDate, perSymbol: {...}, buckets: {...}}`).

**Acceptance:** the script runs over 2026-11-18..30 offline and prints the table; the
JSON exists with per-symbol entries for at least 30 symbols. Paste the table in the
pause summary.

## S2 — Noise-stop tag on resolved cards (display-only)

**Story:** when the journal resolves a card as `sl`, tag it `noiseStop: true` when BOTH:
- the futures CTE (same computeCte, prev-close seed) at the SL bar was still ≥ +3 on
  the card's bias side (trend never flipped), AND
- the contract's captured premium closed back above entry before session close.

Render: the OutcomeVerification section appends one line "noise stop — trend held, premium recovered (measured, not advice)". No R, status, or tint change — `outcome.status` stays `sl` and the tint rules are untouched.

**Test:** vitest — a synthetic card with recovering premium + holding CTE gets
`noiseStop: true`; a real breakdown (premium never recovers) does not.

## S3 — Width-policy proposal, gated by data

**Story:** add `scripts/slWidthPolicy.mjs` that replays S1's measurement with three
widths — current (fixed −45%/equivalent), p70-MAE width, p80-MAE width — and reports
per width: SL count, TGT1 count, net R (same R definition as journal), and the number
of noise-stops avoided. The p80 width may only be proposed (env `SL_WIDTH_PCT`, default
unset = current behavior) if it improves net R by ≥ +0.10R per card across ≥ 40 cards
while keeping the SL count from falling below half the TGT1 count (a stop that never
fires is not a stop). Print the verdict line explicitly: `GATE PASS` / `GATE FAIL: …`.

**Acceptance:** the script runs and prints the comparison; if the gate fails, the
summary states the policy stays unchanged (that is a valid, expected outcome — do not
loosen the gate to force a pass).

---

## Verification per story

1. Story tests green, then full suite (`npx vitest run`) with counts.
2. `npx tsc --noEmit` + `npm run build` clean.
3. S1/S3 are offline scripts — no restart needed; S2 tags appear on the next
   post-close journal run — do NOT restart the server yourself, batch with the
   architect-approved restart window.
4. Runtime evidence per story in the pause summary: S1 table + JSON path, S2 test
   output, S3 comparison table + verdict line.

## Break-resume checklist

1. `git log --oneline -5`, `git status` — clean tree, last story's commit present.
2. Re-read this spec's delivered story acceptance above.
3. `npx vitest run` full suite green.
4. No stray processes on :8787 (launchd owns it); offline scripts only.
5. Continue the next unimplemented story; re-run its verification; commit story-split.

## File ownership (read-first MANDATORY)

| File | Read | Touch |
|---|---|---|
| server/journal.mjs | resolveCard, outcome(), rowFor semantics | S2 tag only |
| server/cte.mjs | computeCte | read-only |
| server/index.mjs | (nothing needed) | no |
| server/strikeAdvisor.mjs | card shapes | read-only |
| scripts/retrySparseBackfill.mjs | offline-script conventions (REST-only header) | read-only |
| new: scripts/slNoiseWidth.mjs, scripts/slWidthPolicy.mjs, server/slNoise.test.ts (or *.mjs tests) | — | create |
| src/features/observations/ObservationsPage.tsx | OutcomeVerification section | S2 one line render |
| src/features/observations/observationModel.ts | OutcomeOutcome shape | S2 field |

Outside this list → STOP and ask.
