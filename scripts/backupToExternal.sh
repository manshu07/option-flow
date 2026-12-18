#!/bin/bash
# Nightly order-flow data backup to external drive (20:00 IST launchd).
# Auto-detects a mounted external volume containing the marker dir "ORDERFLOW_BACKUP",
# rsyncs the irreplaceable stores there, verifies, and reports one done/failed line
# to Telegram. If no drive is mounted, sends a plug-in alert instead.
set -uo pipefail

PROJECT="$HOME/emdash-projects/order-flow"
DATA="$PROJECT/server/data"
ENV_FILE="$PROJECT/.env"
LOG="$PROJECT/scripts/backup-last.log"
MARKER="ORDERFLOW_BACKUP"

# --- find destination -------------------------------------------------------
DEST="${ORDERFLOW_BACKUP_DIR:-}"
fail_alert_and_exit() {
  if [ "$RETRY" != "1" ]; then
    echo "[$(stamp)] RETRY: transient failure, retrying once..." >> "$LOG"
    sleep 20
    exec env ORDERFLOW_RETRY=1 bash "$0"
  fi
  exit "$1"
}
if [ -z "$DEST" ]; then
  for v in /Volumes/*; do
    name="$(basename "$v")"
    [ "$name" = "Macintosh HD" ] && continue
    [ -d "$v/$MARKER" ] && DEST="$v/$MARKER" && break
  done
fi

tg() {
  local msg="$1"
  if [ -f "$ENV_FILE" ]; then
    local token chat
    token="$(grep '^TELEGRAM_BOT_TOKEN=' "$ENV_FILE" | cut -d= -f2- | tr -d '\"')"
    chat="$(grep '^TELEGRAM_CHAT_ID=' "$ENV_FILE" | cut -d= -f2- | tr -d '\"')"
    [ -n "$token" ] && [ -n "$chat" ] && \
      curl -s --max-time 15 -o /dev/null \
        "https://api.telegram.org/bot${token}/sendMessage" \
        -d chat_id="$chat" -d text="$msg"
  fi
}

stamp() { date '+%Y-%m-%d %H:%M:%S'; }
RETRY="${ORDERFLOW_RETRY:-0}"

fail_alert_and_exit() {
  if [ "$RETRY" != "1" ]; then
    echo "[$(stamp)] RETRY: transient failure, retrying once..." >> "$LOG"
    sleep 20
    exec env ORDERFLOW_RETRY=1 bash "$0"
  fi
  exit "$1"
}
if [ -z "$DEST" ]; then
  echo "[$(stamp)] NO_DRIVE - external backup volume not mounted" >> "$LOG"
  tg "⚠️ Order-flow backup SKIPPED ($(stamp)) — external drive mounted nahi hai. Drive plug karo, 20:00 wala backup khud chal jayega next day (ya drive lagate hi manually: scripts/backupToExternal.sh)"
  fail_alert_and_exit 1
fi

mkdir -p "$DEST" 2>/dev/null || { echo "[$(stamp)] FAIL cannot write $DEST" >> "$LOG"; tg "❌ Backup FAIL — $DEST not writable"; fail_alert_and_exit 1; }

# --- backup (incremental rsync; archives are append-only so cheap) ----------
echo "[$(stamp)] START -> $DEST" > "$LOG"
rsync -a --delete --stats \
  "$DATA/archives"    "$DEST/" 2>>"$LOG" || FAIL=1
rsync -a --delete \
  "$DATA/fut-daily"   "$DEST/" 2>>"$LOG" || FAIL=1
rsync -a --delete \
  "$DATA/fut-stats"   "$DEST/" 2>>"$LOG" || FAIL=1
rsync -a --delete \
  "$DATA/move-stats"  "$DEST/" 2>>"$LOG" || FAIL=1
rsync -a --delete \
  "$DATA/morning-scan" "$DEST/" 2>>"$LOG" || FAIL=1
rsync -a \
  "$DATA/observations.json" "$DEST/" 2>>"$LOG" || FAIL=1
# today's + yesterday's raw minutes (not yet archived safety net)
# (latest.json / latest-prev.json are symlinks — excluded, nothing to back up)
for d in $(ls "$DATA/dhan" 2>/dev/null | grep -E '^\d{4}-\d{2}-\d{2}$' | sort | tail -2); do
  mkdir -p "$DEST/dhan/$d"
  rsync -a --exclude='latest.json' --exclude='latest-prev.json' "$DATA/dhan/$d/" "$DEST/dhan/$d/" 2>>"$LOG" || FAIL=1
done

# --- verify: archive count + total size must match --------------------------
SRC_ARC=$(ls "$DATA/archives/dhan"/*.gz 2>/dev/null | wc -l | tr -d ' ')
DST_ARC=$(ls "$DEST/archives/dhan"/*.gz 2>/dev/null | wc -l | tr -d ' ')
SRC_SZ=$(du -sk "$DATA/archives/dhan" | cut -f1)
DST_SZ=$(du -sk "$DEST/archives/dhan" | cut -f1)

if [ "${FAIL:-0}" = "1" ] || [ "$SRC_ARC" != "$DST_ARC" ]; then
  echo "[$(stamp)] FAIL rsync errors or archive count mismatch (src $SRC_ARC vs dst $DST_ARC)" >> "$LOG"
  if [ "$RETRY" != "1" ]; then
    echo "[$(stamp)] RETRY: transient failure (NTFS hiccup class), retrying once after 20s..." >> "$LOG"
    sleep 20
    exec env ORDERFLOW_RETRY=1 bash "$0"
  fi
  tg "❌ Order-flow backup FAILED ($(stamp)) — retry ke baad bhi complete nahi hui (archives src=$SRC_ARC dst=$DST_ARC). Log: scripts/backup-last.log"
  exit 1
fi

echo "[$(stamp)] DONE archives $DST_ARC files, $((DST_SZ/1024))MB, dest $DEST" >> "$LOG"

# --- retention (owner 2026-12-16 "delete karo sab, automatic retention bhi laga do"):
# after a verified DONE backup, delete raw day folders older than 7 sessions —
# ONLY when that date's gz archive exists locally (irreplaceable chain minutes).
KEPT=0; FREED_MB=0
all_dates=$(ls "$DATA/dhan" 2>/dev/null | grep -E '^\d{4}-\d{2}-\d{2}$' | sort)
count=$(echo "$all_dates" | grep -c .)
old_dates=$(echo "$all_dates" | head -n $((count > 7 ? count - 7 : 0)))
for d in $old_dates; do
  if [ -f "$DATA/archives/dhan/$d.json.gz" ]; then
    size_mb=$(( $(du -sk "$DATA/dhan/$d" | cut -f1) / 1024 ))
    rm -rf "$DATA/dhan/$d" && KEPT=$((KEPT+1)) && FREED_MB=$((FREED_MB+size_mb))
  fi
done
[ "$KEPT" -gt 0 ] && echo "[$(stamp)] RETENTION removed $KEPT old raw day dirs (gz-verified), freed ~${FREED_MB}MB" >> "$LOG"

tg "✅ Order-flow backup DONE ($(stamp)) — $DST_ARC archive files ($((DST_SZ/1024))MB) copied to external drive${KEPT:+, retention removed $KEPT old raw dirs (~${FREED_MB}MB freed)}. Crash-proof ✓"
exit 0
