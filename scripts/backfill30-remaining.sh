#!/bin/bash
# backfill30-remaining — fills the 23 missing dates (absolute paths; 06:03 run
# died on a flattened heredoc + relative cwd). REST-only, post-close.
LOG=/Users/himanshuvaghela/emdash-projects/order-flow/scripts/backfill30-last.log
cd /Users/himanshuvaghela/emdash-projects/order-flow || exit 1
DATES="2026-10-26 2026-10-27 2026-10-28 2026-10-29 2026-10-30 2026-11-02 2026-11-03 2026-11-04 2026-11-05 2026-11-06 2026-11-09 2026-11-11 2026-11-12 2026-11-16 2026-11-17 2026-11-18 2026-11-19 2026-11-20 2026-11-23 2026-11-25 2026-11-26 2026-11-27 2026-11-30"
SYMS=$(ls /Users/himanshuvaghela/emdash-projects/order-flow/server/data/dhan/2026-12-09/futures | sed 's/.json//' | tr '\n' ',' | sed 's/,$//')
echo "symbols: $(echo "$SYMS" | tr ',' '\n' | wc -l)" | tee -a "$LOG"
for D in $DATES; do
  [ -d "/Users/himanshuvaghela/emdash-projects/order-flow/server/data/dhan/$D/futures" ] && continue
  echo "=== $D start $(date '+%H:%M:%S')" | tee -a "$LOG"
  node /Users/himanshuvaghela/emdash-projects/order-flow/scripts/retrySparseBackfill.mjs "$D" "$SYMS" >> "$LOG" 2>&1
  echo "=== $D done $(date '+%H:%M:%S')" | tee -a "$LOG"
done
echo "BACKFILL30-REMAINING COMPLETE $(date)" | tee -a "$LOG"
