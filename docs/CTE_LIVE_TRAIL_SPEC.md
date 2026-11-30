# CTE_LIVE_TRAIL_SPEC — post-entry CTE monitoring (recording + advisory trail)

Owner ask 2026-11-30 (~11:15 IST): "can we make CTE with Jev, after card entry constant check — suggest first".
Recommendation approved scope: **Option 2 (record CTE path, zero behavior change) + Option 1 (advisory trail — flip alert, NO auto-exit)**. Option 3 (auto trend-invalid veto) is explicitly OUT until S4's backtest proves EV.

Ground rules (standing):
- CTE maths is FUTURES-only (server/cte.mjs `computeCte`, already live, fa5d781).
- Advisory only — never auto-exit, never auto-mark trend-invalid, never touch outcome grading.
- One flip alert per card per session (reuse the fired-latch pattern of checkLevelHits).
- Alerts are OWNER-ONLY (subscribers get stripped cards; advisory trend wording must not reach them).
- Nothing in this spec may re-price a card or alter entry/sl/tgt (12fbcad preservation stays).

---

## S1 — Record the CTE path (no behavior change)

**Story:** each OPEN today-card carries `ctePath` — the CTE-lite score sampled per pass.

- In `updateLiveOutcomes` (server/index.mjs) — same place, same cached minutes — after the outcome loop, for every card with `date === session` and `(!card.outcome || card.outcome.provisional)`:
  - compute `computeCte(liveCandles(snapshot.months, session), prevClose, card.bias)` (same snapshot source the CTE label already uses in strikeAdvisor `enrichWithFuturesAtr`; reuse that helper rather than re-deriving).
  - append `{ t: now, score, grade }` to `card.ctePath` **only when score changed** from the last entry (otherwise update last entry's `t`), cap at **96 entries** (FIFO).
  - also refresh `card.cte` itself (so the UI chip ticks) — but NEVER overwrite `card.cte` on a card whose snapshot was missing (`enough: false` keeps the old label; store the warming result only when the card has none).
- Persist via `saveObservations` only when something changed (same pass as provisional outcomes — one write, not two).
- `ctePath` is additive to the ObservationCard TS interface (`src/features/observations/observationModel.ts`): `ctePath?: Array<{ t: number; score: number; grade: string }> | null`.

**Test:** vitest — a card whose future series turns from up to down across synthetic snapshots gets a ctePath with a falling score, capped entries, and no outcome mutation.

## S2 — CTE flip advisory alert (owner-only, once per card)

**Story:** when an OPEN card's latest CTE score turns AGAINST its bias with |score| ≥ 6 (grade D or E), send ONE owner Telegram alert.

- New pure `server/cteFlip.mjs`: `flipDue(card, { now, firedKeys })` → `{ due: true, message } | { due: false }`.
  - due only when: card has ctePath ≥ 2 entries, latest score ≤ −6 against bias (or ≥ +6 for bearish cards), AND the previous entry was on the bias side (|prev agreeing| ≥ 3) — a genuine flip, not a drift.
  - message (plain, educational): `⚠ {SYMBOL} {strike}{side}: trend flipped against the card (CTE {prev}→{now}). 5m fan/slope turned. Trail your stop — advisory only, final call yours.`
- Fired latch: reuse the exact pattern of `levelHitsFired` in server/index.mjs — a module Set keyed `${card.id}|cteflip`, appended to the SAME disk file (`level-hits-fired.json`, day-keyed, day-gated clear). Do NOT invent a second persistence file.
- Send via the owner-only path (same `sendOwnerAndSubscribers`? NO — owner only: use the single-chat send used by the token reminder, grep `sendTelegram(` with explicit chatId in server/index.mjs). Log through `logMessage` so the logbook records it.
- Only during the NSE session guard (same `isMarketSessionTime(at, 'NSE')` gate updateLiveOutcomes already runs under).

**Test:** vitest for `cteFlip.mjs` — flip fires once (second call with the same firedKeys set returns due:false), drift (score −2) does not fire, bearish-card mirror works.

## S3 — Card UI shows the live CTE path

**Story:** the observation card chip becomes visibly live.

- `card.cte` already refreshes per pass (S1). In `ObservationsPage.tsx` the chip now also shows a tiny trail: the last 3 score changes as arrows, e.g. `CTE A +9/10 ↘ +5 ↘ −2 — advisory` rendered in the existing chip (keep it one line, same classes; if `ctePath` is absent render exactly as today).
- Title/tooltip already carries the action text; extend `formatCteAction` to append `· trend flipped {t}` when the last ctePath entry disagrees with the card bias.
- Table CTE column unchanged (text only).

**Test:** ObservationsPage.test.tsx — a card with ctePath renders the arrows; without it renders as today.

## S4 — Offline backtest: does a flip-exit beat the current policy? (ship-gate for any future auto-veto)

**Story:** `scripts/cteFlipBacktest.mjs` measures, on captured data 2026-11-18..30:

- For every resolved card, replay the futures candles from card.at to resolution, compute the CTE path (same computeCte), find the first flip-to-against bar, and grade three policies: (a) hold to current outcome (baseline), (b) exit at the flip bar's 5m close, (c) exit at flip + 1 bar (hysteresis).
- Output per policy: SL count, TGT1 count, net R, and the delta vs baseline. EV gate: option (c) must improve net R by ≥ +0.10R per card on ≥ 40 cards before ANY auto-veto work is even specced.
- Script is offline-only (reads persisted futures files; REST not needed), prints a table, exits 0 regardless of results.

**Test:** not required beyond an execution smoke run (`--help` + one dry date); the owner sees the table.

---

## Verification (each story, before its commit)

1. `npx vitest run <story tests>` green, then full suite green with counts.
2. `npx tsc --noEmit` + `npm run build` clean (S3 is client-only → build ships it, no restart).
3. S1/S2 need a server restart to go live — **batch into the next owner-approved restart window (15:30+ or pre-open)**, never mid-session on your own.
4. Runtime evidence lines (required in the pause summary): ctePath present on a live card via `/api/observations`, one flip-latch file entry after a forced flip in tests, backtest table pasted.

## Break-resume checklist

1. `git log --oneline -5` + `git status` — confirm clean tree, last commit = this spec's last story.
2. Re-read this file's last delivered story and its acceptance evidence above.
3. `npx vitest run` full suite — all green before continuing.
4. No stray processes: `lsof -i :8787` shows only the launchd service; never open a second dev tree.
5. Continue with the NEXT unimplemented story only; re-run its verification block; commit story-split.

## File ownership (read-first MANDATORY before any code)

| File | Read | You may touch |
|---|---|---|
| server/cte.mjs | end-to-end | read-only (reuse computeCte/liveCandles) |
| server/index.mjs | updateLiveOutcomes, checkLevelHits + levelHitsFired latch/persistence, sendTelegram owner-only usage | S1/S2 wiring |
| server/strikeAdvisor.mjs | enrichWithFuturesAtr (cte attach), freshCards pricing preservation | read-only |
| server/telegram.mjs | logMessage choke point | read-only |
| server/journal.mjs | resolveCard close5 | read-only |
| src/features/observations/observationModel.ts | ObservationCard interface, formatCte* helpers | S3 fields |
| src/features/observations/ObservationsPage.tsx | CTE chip, table column | S3 render |
| tests: server/cte.test.ts, server/cteFlip.test.ts (new), src/features/observations/ObservationsPage.test.tsx | existing patterns | story tests |

Anything outside this list → STOP and ask the owner first.
