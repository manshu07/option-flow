#!/bin/bash
# watchlistsDaily.sh — pre-open TG watchlist suite (launchd 08:48 IST weekdays)
# Structural fix 2026-12-23: Qwen durable crons silently miss when the REPL is
# busy (hit 12-21 + 12-22 mornings). launchd never depends on the REPL.
# Runs: brief, horizon, confluence(--send), volume-breakout, then the FINAL
# screener after the lists are in the log.
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin
cd /Users/himanshuvaghela/emdash-projects/order-flow
set -a; source .env 2>/dev/null; set +a
LOG=/Users/himanshuvaghela/emdash-projects/server-data-logs/watchlists.log
LOG=/Users/himanshuvaghela/emdash-projects/order-flow/server/data/logs/watchlists.log
stamp() { date '+%Y-%m-%d %H:%M:%S'; }
echo "[$(stamp)] watchlist suite start" >> "$LOG"
node scripts/sendMorningBrief.mjs >/dev/null 2>&1 && echo "[$(stamp)] brief OK" >> "$LOG" || echo "[$(stamp)] brief FAIL" >> "$LOG"
node scripts/sendHorizonWatchlist.mjs >/dev/null 2>&1 && echo "[$(stamp)] horizon OK" >> "$LOG" || echo "[$(stamp)] horizon FAIL" >> "$LOG"
node scripts/sendCandleConfluence.mjs --send >/dev/null 2>&1 && echo "[$(stamp)] confluence OK" >> "$LOG" || echo "[$(stamp)] confluence FAIL" >> "$LOG"
node scripts/sendVolumeBreakout.mjs >/dev/null 2>&1 && echo "[$(stamp)] breakout OK" >> "$LOG" || echo "[$(stamp)] breakout FAIL" >> "$LOG"
sleep 420
node scripts/sendFinalScreener.mjs >/dev/null 2>&1 && echo "[$(stamp)] final OK" >> "$LOG" || echo "[$(stamp)] final FAIL" >> "$LOG"
echo "[$(stamp)] watchlist suite done" >> "$LOG"
exit 0
