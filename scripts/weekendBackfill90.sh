#!/bin/bash
# weekendBackfill90.sh — owner order 2026-12-11 (weekend): use Sat+Sun (market
# closed, daily quota resets each morning) to extend intraday futures history
# to ~90 sessions so cteFull 1H/4H can score deep like the TradingView pine.
# Paced at 2s/symbol (DHAN_REST_GAP_MS=2000) — well under Dhan limits.
# Idempotent: skips dates already at >=90% symbol coverage. Runs Sat+Sun.
LOG=/Users/himanshuvaghela/emdash-projects/order-flow/scripts/backfill90-weekend.log
ROOT=/Users/himanshuvaghela/emdash-projects/order-flow
cd "$ROOT" || exit 1
: > "$LOG"
export DHAN_REST_GAP_MS=2000

# last ~95 trading dates from fut-daily (authoritative calendar)
DATES=($(python3 -c "
import json
d=json.load(open('$ROOT/server/data/fut-daily/RELIANCE.json'))
bars=d.get('rows') or []
print(' '.join(b['date'] for b in bars[-95:]))"))

SYMS=$(ls "$ROOT/server/data/dhan/2026-12-08/futures" | sed 's/.json//' | tr '\n' ',' | sed 's/,$//')

# multi-pass: quota resets daily + Dhan penalty windows clear with time —
# repeat the whole date list every ~3h until Monday 08:00 or all complete.
for PASS in 1 2 3 4 5 6 7 8 9 10 11 12; do
  DONE_ALL=1
  for D in "${DATES[@]}"; do
  DIR="$ROOT/server/data/dhan/$D/futures"
  N=$(ls "$DIR" 2>/dev/null | wc -l | tr -d ' ')
  TARGET=$(ls "$ROOT/server/data/dhan/2026-12-08/futures" | wc -l | tr -d ' ')
  MIN=$((TARGET * 9 / 10))
  if [ "$N" -ge "$MIN" ]; then echo "skip $D ($N/$TARGET ok) pass$PASS" >> "$LOG"; continue; else DONE_ALL=0; fi
  echo "=== $D fill (had $N/$TARGET) start $(date '+%m-%d %H:%M')" >> "$LOG"
  node "$ROOT/scripts/retrySparseBackfill.mjs" "$D" "$SYMS" >> "$LOG" 2>&1
  AFTER=$(ls "$DIR" 2>/dev/null | wc -l | tr -d ' ')
  echo "=== $D done -> $AFTER files $(date '+%m-%d %H:%M')" >> "$LOG"
  sleep 60
done
  [ "$DONE_ALL" -eq 1 ] && break
  [ "$PASS" -lt 12 ] && sleep 10800
done
echo "WEEKEND BACKFILL COMPLETE $(date)" >> "$LOG"
