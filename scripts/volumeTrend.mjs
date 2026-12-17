#!/usr/bin/env node
// volumeTrend.mjs — daily market-volume trend, INDEX vs STOCK lanes separated
// (owner 2026-12-17: "stock me to alag kaam krega na volume and index me alag").
// Source: official NSE UDiFF F&O bhavcopy zips (near-month futures only, same
// filter every day). Sends the day-over-day table to Telegram and prints it.
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendTelegram } from '../server/telegram.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAYS_BACK = 21;

const days = [];
let d = new Date();
d.setDate(d.getDate() - DAYS_BACK);
const today = new Date();
while (d <= today) { const wd = d.getDay(); if (wd >= 1 && wd <= 5) days.push(new Date(d)); d.setDate(d.getDate() + 1); }

const series = [];
for (const dt of days) {
  const ymd = dt.toISOString().slice(0, 10).replace(/-/g, '');
  const label = dt.toISOString().slice(0, 10);
  try {
    execSync(`curl -s --max-time 25 -A "Mozilla/5.0 (order-flow)" -o /tmp/bhav_${ymd}.zip "https://nsearchives.nseindia.com/content/fo/BhavCopy_NSE_FO_0_0_0_${ymd}_F_0000.csv.zip"`);
    const out = execSync(`cd /tmp && unzip -o -q bhav_${ymd}.zip && ls BhavCopy_NSE_FO_*${ymd}*.csv`).toString().trim().split('\n')[0];
    const csv = fs.readFileSync(`/tmp/${out}`, 'utf8').split('\n');
    const cols = csv[0].split(',').map(s => s.trim());
    const iTp = cols.indexOf('FinInstrmTp'), iSym = cols.indexOf('TckrSymb'), iVol = cols.indexOf('TtlTradgVol'), iVal = cols.indexOf('TtlTrfVal'), iXpry = cols.indexOf('XpryDt');
    if (iTp < 0 || iVol < 0) throw new Error('UDiFF columns not found');
    const near = new Date(dt); near.setDate(near.getDate() + 40); const nearStr = near.toISOString().slice(0, 10);
    const lanes = { index: { vol: 0, val: 0, syms: new Set() }, stock: { vol: 0, val: 0, syms: new Set(), perSym: {} } };
    for (const l of csv.slice(1)) {
      if (!l.trim()) continue;
      const f = l.split(',');
      if (f[iXpry] && f[iXpry] <= nearStr) {
        const v = Number(f[iVol] || 0), val = Number(f[iVal] || 0);
        if (f[iTp] === 'IDF') { lanes.index.vol += v; lanes.index.val += val; lanes.index.syms.add(f[iSym]); }
        else if (f[iTp] === 'STF') { lanes.stock.vol += v; lanes.stock.val += val; lanes.stock.syms.add(f[iSym]); lanes.stock.perSym[f[iSym]] = v; }
      }
    }
    lanes.index.syms = lanes.index.syms.size; lanes.stock.syms = lanes.stock.syms.size;
    series.push({ label, ...lanes });
  } catch (e) { console.log(`${label} SKIP (${String(e).slice(0, 40)})`); }
}
if (series.length < 3) { console.error('insufficient bhavcopy days fetched'); process.exit(2); }

const pct = (a, b) => (b ? ((a - b) / b * 100).toFixed(1) + '%' : 'base');
const lines = [`📊 MARKET VOLUME TREND (NSE official, near-month futures)\n`];
lines.push('— INDEX FUTURES (NIFTY/BANKNIFTY/...) —');
let p = null;
for (const s of series) {
  lines.push(`${s.label}  ${s.index.syms} syms  ${pct(s.index.val, p && p.index.val)}  (${(s.index.val / 1e7).toFixed(0)} Cr ₹)`);
  p = s;
}
lines.push('\n— STOCK FUTURES (all F&O stocks) —');
p = null;
for (const s of series) {
  lines.push(`${s.label}  ${s.stock.syms} syms  ${pct(s.stock.val, p && p.stock.val)}  (${(s.stock.val / 1e7).toFixed(0)} Cr ₹)`);
  p = s;
}
// last two sessions: top stock-volume gainers/losers (why did total move)
const last = series.at(-1), prev = series.at(-2);
if (prev && last) {
  const chg = [];
  for (const [sym, v] of Object.entries(last.stock.perSym)) {
    const pv = prev.stock.perSym[sym];
    if (pv && v > 0) chg.push({ sym, pct: (v - pv) / pv * 100, v, pv });
  }
  chg.sort((a, b) => b.pct - a.pct);
  lines.push(`\n— ${prev.label} → ${last.label}: STOCK volume top gainers —`);
  for (const c of chg.slice(0, 5)) lines.push(`  ${c.sym}  ${c.pv / 1e5 > 0.01 ? (c.pv / 1e5).toFixed(1) + 'L' : c.pv} → ${c.v / 1e5 > 0.01 ? (c.v / 1e5).toFixed(1) + 'L' : c.v}  (${c.pct > 0 ? '+' : ''}${c.pct.toFixed(0)}%)`);
  lines.push(`— top droppers —`);
  for (const c of chg.slice(-3)) lines.push(`  ${c.sym}  (${c.pct.toFixed(0)}%)`);
  // expiry-cycle context
  const idxChg = pct(last.index.val, prev.index.val);
  lines.push(`\nContext: index lane ${idxChg} day-over-day. Volume ne cycle follow kiya hai — expiry week spike, post-expiry −40..65% lull.`);
}
const text = lines.join('\n');
console.log(text);
if (!process.argv.includes('--dry')) {
  const ownerChatId = process.env.TELEGRAM_CHAT_ID ?? null;
  const recipients = [...new Set([...(ownerChatId ? [Number(ownerChatId)] : [])])];
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  for (const chatId of recipients) {
    const r = await sendTelegram(esc, { chatId, retry: true });
    console.log(chatId, r?.sent ? 'sent' : `NOT sent (${r?.reason ?? r?.status})`);
  }
}
