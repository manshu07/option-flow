#!/bin/bash
# backfill30.sh — owner order 2026-12-09: 30-session intraday futures backfill
# (not 10) so cteFull 5m-4H TFs match the owner's TradingView CTE.
# Runs AFTER market close only (heavy job off-market-hours rule).
# Waits until 15:45 IST on a market day, then fills each past session
# for all captured F&O futures symbols via retrySparseBackfill (REST-only).
set -u
cd "$(dirname "$0")/.."
LOG=scripts/backfill30-last.log
: > "$LOG"

echo "waiting for 20:30 IST (after the 15:45 fut-vol cron and 20:00 backup; REST crawl alone)..." | tee -a "$LOG"
while true; do
  H=$(date +%H); M=$(date +%M); DOW=$(date +%u)
  if [ "$DOW" -le 5 ] && { [ "$H" -gt 20 ] || { [ "$H" -eq 20 ] && [ "$M" -ge 30 ]; }; }; then
    break
  fi
  # overnight wait: chunked sleeps so this stays responsive
  sleep 300
done

DATES="2026-10-26 2026-10-27 2026-10-28 2026-10-29 2026-10-30 2026-11-02 2026-11-03 2026-11-04 2026-11-05 2026-11-06 2026-11-09 2026-11-11 2026-11-12 2026-11-13 2026-11-16 2026-11-17 2026-11-18 2026-11-19 2026-11-20 2026-11-23 2026-11-25 2026-11-26 2026-11-27 2026-11-30 2026-12-01 2026-12-02 2026-12-03 2026-12-04 2026-12-07 2026-12-08"
SYMS=$(ls server/data/dhan/2026-12-09/futures | sed 's/.json//' | tr '\n' ',' | sed 's/,$//')

for D in $DATES; do
  echo "=== $D start $(date '+%H:%M:%S')" | tee -a "$LOG"
  node scripts/retrySparseBackfill.mjs "$D" "$SYMS" >> "$LOG" 2>&1
  echo "=== $D done $(date '+%H:%M:%S')" | tee -a "$LOG"
done
echo "BACKFILL30 COMPLETE $(date)" | tee -a "$LOG"
