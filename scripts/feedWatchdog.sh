#!/bin/bash
# feedWatchdog.sh — market-hours feed watchdog (owner god-mode 2026-12-24):
# feeds 0/5 ya <3/5 aur flowing false — 5 ghante unrecovered (16:17 incident)
# -> auto kickstart + TG notification. launchd har 5 min.
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin
cd /Users/himanshuvaghela/emdash-projects/order-flow
set -a; source .env 2>/dev/null; set +a
LOG=server/data/logs/feedwatchdog.log
stamp() { TZ=Asia/Kolkata date '+%Y-%m-%d %H:%M:%S'; }

# market hours: NSE 09:15-15:30 ya MCX 09:00-23:30
H=$(TZ=Asia/Kolkata date +%H); M=$(TZ=Asia/Kolkata date +%M)
MIN=$((10#$H * 60 + 10#$M))
inNSE=$(( MIN >= 555 && MIN <= 930 ))
inMCX=$(( MIN >= 540 && MIN <= 1405 ))
# HOLIDAY/no-trade guard (2026-12-25 Christmas lesson — Nov-24 class repeat):
# feeds chup hona holiday pe NORMAL he — un dino watchdog kabhi restart nahi karta.
# NSE trading-calendar check: /api/market ka NIFTY tick-time aaj 09:15 ke baad ka
# ho tabhi feeds 'down' mane (holiday pe purana tick-time dikhta he).
TICKOK=$(python3 -c "
import json, datetime
try:
    d = json.load(open('/tmp/feedwatchdog-market.json'))
    n = [x for x in d.get('series', []) if x.get('s') == 'NIFTY'][0]
    ts = n.get('tp', 0)
    hhmm = datetime.datetime.fromtimestamp(ts/1000, datetime.timezone(datetime.timedelta(hours=5, minutes=30))).strftime('%H:%M')
    print('yes' if hhmm >= '09:15' else 'no')
except Exception: print('no')")
curl -s --max-time 15 "http://127.0.0.1:8787/api/market" -o /tmp/feedwatchdog-market.json 2>/dev/null
if [ "$TICKOK" != "yes" ]; then rm -f /tmp/feedwatchdog.downsince 2>/dev/null; exit 0; fi
if [ $inNSE -eq 0 ] && [ $inMCX -eq 0 ]; then exit 0; fi

curl -s --max-time 15 "http://127.0.0.1:8787/api/health" -o /tmp/feedwatchdog-health.json 2>/dev/null
OPEN=$(python3 -c "import json; d=json.load(open('/tmp/feedwatchdog-health.json')); print(d.get('feed',{}).get('connections',{}).get('open',0))")
FLOWING=$(python3 -c "import json; d=json.load(open('/tmp/feedwatchdog-health.json')); print('true' if d.get('feed',{}).get('flowing') else 'false')")

if [ "$OPEN" -ge 3 ] && [ "$FLOWING" = "true" ]; then
  # healthy — streak file hatao
  rm -f /tmp/feedwatchdog.downsince 2>/dev/null
  exit 0
fi

# unhealthy — streak track (10 min continuous unhealthy = action)
NOW=$(date +%s)
DS=$(cat /tmp/feedwatchdog.downsince 2>/dev/null || echo 0)
if [ "$DS" = "0" ]; then echo "$NOW" > /tmp/feedwatchdog.downsince; exit 0; fi
ELAPSED=$(( NOW - DS ))
if [ "$ELAPSED" -lt 600 ]; then exit 0; fi

echo "[$(stamp)] FEEDS DOWN ${OPEN}/5 flowing=$FLOWING for ${ELAPSED}s — AUTO RESTART" >> "$LOG"
curl -s --max-time 10 -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" -d "chat_id=${TELEGRAM_CHAT_ID}" -d "text=⚠️ FEEDS DOWN ${OPEN}/5 (${ELAPSED}s) — auto-restart chal raha he (watchdog)" >/dev/null 2>&1
rm -f /tmp/feedwatchdog.downsince
TODAYK=$(date +%Y%m%d)
DONE=$(cat /tmp/feedwatchdog.restarts 2>/dev/null || echo '')
if [ "$DONE" = "$TODAYK" ]; then echo "[$(stamp)] restart already fired aaj — sirf TG alert, dobara restart NAHI (blast-radius cap)" >> "$LOG"
else echo "$TODAYK" > /tmp/feedwatchdog.restarts; launchctl kickstart -k gui/$(id -u)/com.order-flow.dev; echo "[$(stamp)] kickstart fired (1/day cap)" >> "$LOG"; fi
echo "[$(stamp)] FEEDS DOWN — watchdog done" >> "$LOG"
exit 0
