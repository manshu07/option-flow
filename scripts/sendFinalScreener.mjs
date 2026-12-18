#!/usr/bin/env node
// sendFinalScreener.mjs — FINAL screener (owner 2026-12-17): reads TODAY's
// watchlist messages already sent to Telegram from server/data/telegram-log.jsonl,
// extracts the symbols per list (with direction where the list gives one), and
// sends only the INTERSECTION — names confirmed by ≥2 lists in the same
// direction. Horizon list counts as a neutral confirmation.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendTelegram } from '../server/telegram.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOG = path.join(ROOT, 'server', 'data', 'telegram-log.jsonl');
const ist = new Date(Date.now() + 5.5 * 3600_000);
const today = ist.toISOString().slice(0, 10);

const bull = new Map(), bear = new Map(), neutral = new Map();
const seen = new Set();
for (const line of fs.readFileSync(LOG, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  let e; try { e = JSON.parse(line); } catch { continue; }
  const at = String(e.at ?? '');
  if (!at.startsWith(today)) continue;
  const txt = String(e.text ?? '');
  const U = txt.toUpperCase();
  let kind = null;
  if (U.includes('TOP MOVERS') && U.includes('BULL')) kind = 'brief';
  else if (U.includes('HORIZON') || U.includes('TODAY LANE')) kind = 'horizon';
  else if (U.includes('CONFLUENCE')) kind = 'confluence';
  else if (U.includes('VOLUME BREAKOUT')) kind = 'breakout';
  if (!kind || seen.has(kind + txt.slice(60, 120))) continue;
  seen.add(kind + txt.slice(60, 120));
  const syms = [...new Set((txt.match(/\b[A-Z][A-Z&]{2,13}\b/g) || []).filter(s => !['OI', 'PE', 'CE', 'TOP', 'THE', 'AND', 'FOR', 'VWAP', 'CTE', 'IV', 'RSI', 'PA', 'GEX', 'SGX', 'NIFTY', 'BANKNIFTY', 'SENSEX', 'FINNIFTY', 'MIDCPNIFTY', 'NIFTYNXT', 'BANKEX', 'SENSEX50', 'FOCIT', 'SUPPORTED', 'SUPPORT', 'RESISTANCE', 'NONE', 'BUY', 'SELL', 'WAIT', 'SL', 'TGT', 'RISK', 'MAE', 'MFE', 'VOL', 'ONLY', 'REFERENCE', 'PENDING', 'STRIKE', 'LANE', 'CANDIDATES', 'AVG', 'IST', 'UDIFF', 'TG', 'NONE'].includes(s)))];
  if (kind === 'brief') {
    // split by BULL / BEAR sections
    const parts = txt.split(/(?:^|\n)[^\n]*BULL[^\n]*/i);
    const rest = txt.slice(parts[0].length);
    const bearPart = rest.split(/BEAR/i)[1];
    const bullPart = rest.split(/BEAR/i)[0];
    for (const s of (bullPart.match(/\b[A-Z][A-Z&]{2,13}\b/g) || [])) if (!['BEAR','BULL','NONE','OI'].includes(s)) bull.set(s, (bull.get(s) ?? 0) + 1);
    for (const s of (bearPart?.match(/\b[A-Z][A-Z&]{2,13}\b/g) || [])) if (!['BEAR','BULL','NONE','OI'].includes(s)) bear.set(s, (bear.get(s) ?? 0) + 1);
  } else if (kind === 'breakout') {
    const upPart = txt.split(/▲/)[1]?.split(/▼/)[0];
    const dnPart = txt.split(/▼/)[1];
    for (const s of (upPart?.match(/\b[A-Z][A-Z&]{2,13}\b/g) || [])) if (!['UP','DOWN','CE','PE','OI'].includes(s)) bull.set(s, (bull.get(s) ?? 0) + 1);
    for (const s of (dnPart?.match(/\b[A-Z][A-Z&]{2,13}\b/g) || [])) if (!['UP','DOWN','CE','PE','OI'].includes(s)) bear.set(s, (bear.get(s) ?? 0) + 1);
  } else if (kind === 'confluence') {
    for (const s of (txt.match(/\b[A-Z][A-Z&]{2,13}\b/g) || [])) if (!['BULL','BEAR','NONE','CTE','OI','PA','NONE'].includes(s)) {
      if (/BULL/i.test(txt)) bull.set(s, (bull.get(s) ?? 0) + 1); else if (/BEAR/i.test(txt)) bear.set(s, (bear.get(s) ?? 0) + 1);
    }
  } else if (kind === 'horizon') {
    for (const s of syms) neutral.set(s, (neutral.get(s) ?? 0) + 1);
  }
}
// Manual merge for lists whose sends pre-date proper logging (confluence used
// raw fetch until 2026-12-17) — pass --bull=BHEL,TCS --bear=X style extras.
for (const a of process.argv) {
  if (a.startsWith('--bull=')) for (const s of a.slice(7).split(',')) if (s) bull.set(s, (bull.get(s) ?? 0) + 1);
  if (a.startsWith('--bear=')) for (const s of a.slice(7).split(',')) if (s) bear.set(s, (bear.get(s) ?? 0) + 1);
}
const score = (map, sym) => (map.get(sym) ?? 0) + (neutral.get(sym) ? 0.5 : 0);
const best = (dir) => [...dir.entries()]
  .map(([sym, cnt]) => ({ sym, lists: cnt, score: score(dir, sym), horizon: neutral.has(sym) }))
  .filter(x => x.lists >= 2)
  .sort((a, b) => b.score - a.score);
const bullBest = best(bull), bearBest = best(bear);
const rows = list => list.map(x => `• ${x.sym} — ${x.lists} lists${x.horizon ? ' + horizon' : ''}`).join('\n');
const text = [
  `🏆 FINAL SCREENER (today ${today}) — sirf CONFLUENCE names (≥2 lists same direction)\n`,
  `🟢 BULL confluence:`,
  bullBest.length ? rows(bullBest.slice(0, 8)) || 'none' : '  none today',
  `\n🔴 BEAR confluence:`,
  bearBest.length ? rows(bearBest.slice(0, 8)) || 'none' : '  none today',
  `\nsource lists: morning brief, volume breakout, confluence${neutral.size ? ', horizon' : ''} — ${bull.size + bear.size} unique symbols scanned`,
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
