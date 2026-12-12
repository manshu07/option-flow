#!/bin/bash
# backfill30-driver — bash-native loop (no node execSync buffering).
# Skips dates with >=200 files; pauses 09:10-15:34 IST; single REST job.
LOG=/Users/himanshuvaghela/emdash-projects/order-flow/scripts/backfill30-last.log
SYMS=$(ls /Users/himanshuvaghela/emdash-projects/order-flow/server/data/dhan/2026-12-08/futures | sed 's/.json//' | tr '\n' ',' | sed 's/,$//')
DATES="2026-10-26 2026-10-27 2026-10-28 2026-10-29 2026-10-30 2026-11-02 2026-11-03 2026-11-04 2026-11-05 2026-11-06 2026-11-09 2026-11-11 2026-11-12 2026-11-13 2026-11-16 2026-11-17 2026-11-18 2026-11-19 2026-11-20 2026-11-23 2026-11-25 2026-11-26 2026-11-27 2026-11-30 2026-12-01 2026-12-02 2026-12-03 2026-12-04 2026-12-07 2026-12-08 2026-12-09"
for D in $DATES; do
  DIR=/Users/himanshuvaghela/emdash-projects/order-flow/server/data/dhan/$D/futures
  N=$(ls "$DIR" 2>/dev/null | wc -l | tr -d ' ')
  [ "$N" -ge 200 ] && { echo "skip $D ($N ok)" >> "$LOG"; continue; }
  HM=$(TZ=Asia/Kolkata date +%H%M); DOW=$(date +%u)
  if [ "$DOW" -le 5 ] && [ "$HM" -ge 0910 ] && [ "$HM" -le 1534 ]; then echo "pause at $HM (market)" >> "$LOG"; exit 0; fi
  echo "=== $D fill (had $N) $(TZ=Asia/Kolkata date '+%H:%M:%S')" >> "$LOG"
  cd /Users/himanshuvaghela/emdash-projects/order-flow && node scripts/retrySparseBackfill.mjs "$D" "$SYMS" >> "$LOG" 2>&1
  echo "=== $D now $(ls "$DIR" 2>/dev/null | wc -l | tr -d ' ') files" >> "$LOG"
done
echo "DRIVER COMPLETE $(TZ=Asia/Kolkata date)" >> "$LOG"
