import sys

p = 'scripts/feedWatchdog.sh'
s = open(p).read()

# 1) holiday guard: NIFTY tick-time aaj 09:15+ ho tabhi feeds "down" maano
old_guard = (
    "# market hours: NSE 09:15-15:30 ya MCX 09:00-23:30\n"
    "H=$(TZ=Asia/Kolkata date +%H); M=$(TZ=Asia/Kolkata date +%M)\n"
    "MIN=$((10#$H * 60 + 10#$M))\n"
    "inNSE=$(( MIN >= 555 && MIN <= 930 ))\n"
    "inMCX=$(( MIN >= 540 && MIN <= 1405 ))\n"
    "if [ $inNSE -eq 0 ] && [ $inMCX -eq 0 ]; then exit 0; fi"
)
new_guard = (
    "# market hours + HOLIDAY guard (2026-12-25 Christmas lesson — Nov-24 class):\n"
    "# feeds chup hona holiday pe NORMAL he — un din watchdog restart NAHI karta.\n"
    "# NIFTY ka tick-time aaj 09:15+ ho tabhi feeds 'down' mane.\n"
    "curl -s --max-time 15 \"http://127.0.0.1:8787/api/market\" -o /tmp/fw-market.json 2>/dev/null\n"
    "TICKOK=$(python3 -c \"\n"
    "import json, datetime\n"
    "try:\n"
    "    d = json.load(open('/tmp/fw-market.json'))\n"
    "    n = [x for x in d.get('series', []) if x.get('s') == 'NIFTY'][0]\n"
    "    hhmm = datetime.datetime.fromtimestamp(n['tp']/1000, datetime.timezone(datetime.timedelta(hours=5, minutes=30))).strftime('%H:%M')\n"
    "    print('yes' if hhmm >= '09:15' else 'no')\n"
    "except Exception: print('no')\")\n"
    "if [ \"$TICKOK\" != \"yes\" ]; then rm -f /tmp/fw.downsince 2>/dev/null; exit 0; fi\n"
    "H=$(TZ=Asia/Kolkata date +%H); M=$(TZ=Asia/Kolkata date +%M)\n"
    "MIN=$((10#$H * 60 + 10#$M))\n"
    "inNSE=$(( MIN >= 555 && MIN <= 930 ))\n"
    "inMCX=$(( MIN >= 540 && MIN <= 1405 ))\n"
    "if [ $inNSE -eq 0 ] && [ $inMCX -eq 0 ]; then exit 0; fi"
)

# 2) restart cap: din me max 1 auto-restart (blast-radius cap)
old_cap = (
    "rm -f /tmp/feedwatchdog.downsince\n"
    "launchctl kickstart -k gui/$(id -u)/com.order-flow.dev\n"
    "echo \"[$(stamp)] kickstart fired\" >> \"$LOG\"\n"
    "exit 0"
)
new_cap = (
    "rm -f /tmp/feedwatchdog.downsince\n"
    "TODAYK=$(date +%Y%m%d)\n"
    "DONE=$(cat /tmp/fw.restarts 2>/dev/null || echo '')\n"
    "if [ \"$DONE\" = \"$TODAYK\" ]; then echo \"[$(stamp)] restart already fired aaj — sirf alert, dobara restart NAHI (blast-radius cap)\" >> \"$LOG\"; exit 0; fi\n"
    "echo \"$TODAYK\" > /tmp/fw.restarts\n"
    "launchctl kickstart -k gui/$(id -u)/com.order-flow.dev\n"
    "echo \"[$(stamp)] kickstart fired (1/day cap)\" >> \"$LOG\"\n"
    "exit 0"
)

ok1 = old_guard in s
s = s.replace(old_guard, new_guard, 1)
ok2 = old_cap in s
s = s.replace(old_cap, new_cap, 1)
open(p, 'w').write(s)
print('guard:', ok1, '| cap:', ok2)
if not (ok1 and ok2):
    sys.exit(1)
print('BOTH PATCHED')
