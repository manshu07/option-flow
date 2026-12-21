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
const STOP = new Set(['OI','PE','CE','TOP','THE','AND','FOR','VWAP','CTE','IV','RSI','PA','GEX','SGX','NIFTY','BANKNIFTY','SENSEX','FINNIFTY','MIDCPNIFTY','NIFTYNXT','BANKEX','SENSEX50','FOCIT','SUPPORTED','SUPPORT','RESISTANCE','NONE','BUY','SELL','WAIT','SL','TGT','RISK','MAE','MFE','VOL','VOLUME','ONLY','REFERENCE','PENDING','STRIKE','LANE','CONFLUENCE','CANDIDATES','AVG','IST','UDIFF','TG','BULL','BEAR','UP','DOWN','SYM','SYMS','LTP','SIDE','NONE','LOW','LTP','R1','S1','S2','R2','DEC','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV']);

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
  const syms = [...new Set((txt.match(/\b[A-Z][A-Z&]{2,13}\b/g) || []).filter(s => !STOP.has(s)))];
  if (kind === 'brief') {
    // split by BULL / BEAR sections
    const parts = txt.split(/(?:^|\n)[^\n]*BULL[^\n]*/i);
    const rest = txt.slice(parts[0].length);
    const bearPart = rest.split(/BEAR/i)[1];
    const bullPart = rest.split(/BEAR/i)[0];
    for (const s of (bullPart.match(/\b[A-Z][A-Z&]{2,13}\b/g) || [])) if (!STOP.has(s)) bull.set(s, (bull.get(s) ?? 0) + 1);
    for (const s of (bearPart?.match(/\b[A-Z][A-Z&]{2,13}\b/g) || [])) if (!STOP.has(s)) bear.set(s, (bear.get(s) ?? 0) + 1);
  } else if (kind === 'breakout') {
    const upPart = txt.split(/▲/)[1]?.split(/▼/)[0];
    const dnPart = txt.split(/▼/)[1];
    for (const s of (upPart?.match(/\b[A-Z][A-Z&]{2,13}\b/g) || [])) if (!STOP.has(s)) bull.set(s, (bull.get(s) ?? 0) + 1);
    for (const s of (dnPart?.match(/\b[A-Z][A-Z&]{2,13}\b/g) || [])) if (!STOP.has(s)) bear.set(s, (bear.get(s) ?? 0) + 1);
  } else if (kind === 'confluence') {
    for (const s of (txt.match(/\b[A-Z][A-Z&]{2,13}\b/g) || [])) if (!STOP.has(s)) {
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
const rows = list => list.map(x => `• ${x.sym} — ${x.lists} list${x.lists > 1 ? 's' : ''}${x.horizon ? ' + horizon' : ''}`).join('\n');
// Owner 2026-12-22 "yaha pe nam do": ALWAYS give names — full confluence first,
// then the best single-list candidates with their source list named.
const singles = dir => [...dir.entries()].filter(([, c]) => c === 1)
  .map(([sym, c]) => ({ sym, lists: c, score: c + (neutral.has(sym) ? 0.5 : 0), horizon: neutral.has(sym) }))
  .sort((a, b) => b.score - a.score);
const text = [
  `🏆 FINAL SCREENER (today ${today})`,
  bullBest.length ? `\n🟢 STRONG BULL (≥2 lists confluence):\n${rows(bullBest.slice(0, 6))}` : '',
  bearBest.length ? `\n🔴 STRONG BEAR (≥2 lists confluence):\n${rows(bearBest.slice(0, 6))}` : '',
  `\n📋 BEST CANDIDATES (single-list — confluence nahi bana, confirm with popup four-read):`,
  bullBest.length === 0 && bearBest.length === 0
    ? `BULL: ${singles(bull).slice(0, 4).map(x => x.sym).join(', ') || 'none'}\nBEAR: ${singles(bear).slice(0, 4).map(x => x.sym).join(', ') || 'none'}`
    : (bullBest.length === 0 ? `BULL single-list: ${singles(bull).slice(0, 4).map(x => `${x.sym} (${x.horizon ? '+horizon' : '1 list'})`).join(', ') || 'none'}` : '')
      + (bearBest.length === 0 ? `\nBEAR single-list: ${singles(bear).slice(0, 4).map(x => x.sym).join(', ') || 'none'}` : ''),
  `\nsource lists: morning brief, volume breakout, confluence${neutral.size ? ', horizon' : ''} — ${bull.size + bear.size} unique symbols scanned`,
].filter(Boolean).join('\n');
console.log(text);
if (process.argv.includes('--dry')) process.exit(0);
const ownerChatId = process.env.TELEGRAM_CHAT_ID ?? null;
const recipients = [...new Set([...(ownerChatId ? [Number(ownerChatId)] : [])])];
const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
for (const chatId of recipients) {
  const r = await sendTelegram(esc, { chatId, retry: true });
  console.log(chatId, r?.sent ? 'sent' : `NOT sent (${r?.reason ?? r?.status})`);
}
