#!/usr/bin/env node
// sendVolumeBreakout.mjs — 4th pre-open TG lane (owner 2026-12-17, threshold
// 1.2× not 2×): stocks whose LATEST completed session futures volume broke
// 1.2× their 20-day average AND moved >1%, split UP (CE candidates) /
// DOWN (PE candidates). Source: NSE UDiFF bhavcopy (official, consistent).
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendTelegram } from '../server/telegram.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const RATIO = Number(process.env.VOL_BREAKOUT_RATIO ?? 1.2);
const MIN_MOVE = Number(process.env.VOL_BREAKOUT_MOVE ?? 1);
const TOP = 10;

const days = [];
let d = new Date();
d.setDate(d.getDate() - 26);
const today = new Date();
while (d <= today) { const wd = d.getDay(); if (wd >= 1 && wd <= 5) days.push(d.toISOString().slice(0, 10).replace(/-/g, '')); d.setDate(d.getDate() + 1); }

const rowsByDay = {};
for (const ymd of days) {
  try {
    const zip = `/tmp/vb_${ymd}.zip`;
    if (!fs.existsSync(zip)) execSync(`curl -s --max-time 25 -A "Mozilla/5.0 (order-flow)" -o ${zip} "https://nsearchives.nseindia.com/content/fo/BhavCopy_NSE_FO_0_0_0_${ymd}_F_0000.csv.zip"`);
    const out = execSync(`cd /tmp && unzip -o -q vb_${ymd}.zip 2>/dev/null; ls BhavCopy_NSE_FO_*${ymd}*.csv`).toString().trim().split('\n')[0];
    const lines = fs.readFileSync(`/tmp/${out}`, 'utf8').split('\n');
    const cols = lines[0].split(',').map(s => s.trim());
    const iSym = cols.indexOf('TckrSymb'), iIns = cols.indexOf('FinInstrmTp'), iVol = cols.indexOf('TtlTradgVol'), iCls = cols.indexOf('ClsPric'), iPrev = cols.indexOf('PrvsClsgPric'), iXp = cols.indexOf('XpryDt'), iOi = cols.indexOf('ChngInOpnIntrst');
    const near = new Date(ymd.slice(0, 4), ymd.slice(4, 6) - 1, ymd.slice(6, 8)); near.setDate(near.getDate() + 40); const nearStr = near.toISOString().slice(0, 10);
    const m = {};
    for (const l of lines.slice(1)) {
      if (!l.trim()) continue; const f = l.split(',');
      if (f[iIns] === 'STF' && f[iXp] && f[iXp] <= nearStr) m[f[iSym]] = { vol: Number(f[iVol] || 0), close: Number(f[iCls] || 0), prev: Number(f[iPrev] || 0), oiChg: Number(f[iOi] || 0) };
    }
    if (Object.keys(m).length > 100) rowsByDay[ymd] = m;
  } catch { /* skip missing day */ }
}
const dates = Object.keys(rowsByDay).sort();
const last = dates.at(-1);
if (!last) { console.error('no bhavcopy sessions fetched'); process.exit(2); }
const avgDays = dates.slice(0, -1).slice(-20);

const up = [], down = [];
for (const sym of Object.keys(rowsByDay[last])) {
  const t = rowsByDay[last][sym];
  if (!t.vol || !t.close || !t.prev) continue;
  let sum = 0, n = 0;
  for (const dd of avgDays) { const r = rowsByDay[dd]?.[sym]; if (r && r.vol > 0) { sum += r.vol; n++; } }
  if (n < 10) continue;
  const ratio = t.vol / (sum / n);
  const chg = (t.close - t.prev) / t.prev * 100;
  if (ratio >= RATIO && Math.abs(chg) >= MIN_MOVE) (chg > 0 ? up : down).push({ sym, ratio, chg, oiChg: t.oiChg });
}
up.sort((a, b) => b.ratio - a.ratio); down.sort((a, b) => b.ratio - a.ratio);
const fmt = q => `• ${q.sym} — vol ${q.ratio.toFixed(1)}× 20d avg | price ${q.chg >= 0 ? '+' : ''}${q.chg.toFixed(1)}% | OI ${q.oiChg >= 0 ? '+' : ''}${(q.oiChg / Math.max(1, 1e5)).toFixed(1)}L`;
const stamp = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const text = [
  `🔥 VOLUME BREAKOUT (latest session ${stamp})`,
  `filter: vol ≥ ${RATIO}× 20d avg + |price| ≥ ${MIN_MOVE}% (near-month futures)\n`,
  `▲ UP breakout — CE candidates (${up.length}):`,
  up.slice(0, TOP).map(fmt).join('\n') || '  none today',
  `\n▼ DOWN breakout — PE candidates (${down.length}):`,
  down.slice(0, TOP).map(fmt).join('\n') || '  none today',
  `\nsmall threshold (${RATIO}×) — these are candidates, confirm with the popup four-read + premium chart before entry`,
].join('\n');
console.log(text);
if (process.argv.includes('--dry')) process.exit(0);
const ownerChatId = process.env.TELEGRAM_CHAT_ID ?? null;
const recipients = [...new Set([...(ownerChatId ? [Number(ownerChatId)] : [])])];
const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
for (const chatId of recipients) {
  const r = await sendTelegram(esc, { chatId, retry: true });
  console.log(chatId, r?.sent ? 'sent' : `NOT sent (${r?.reason ?? r?.status})`);
}
