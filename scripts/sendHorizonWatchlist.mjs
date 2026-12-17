import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { cteForCard } from '../server/cte.mjs';
import { sendTelegram } from '../server/telegram.mjs';
import { activeChatIds, loadSubscribers } from '../server/subscribers.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT);
const DATE = process.argv[2] || (() => { const d = new Date(Date.now() + 19800000); const p = new Date(d.getTime() - 86400000); return p.toISOString().slice(0, 10); })();
const gz = `server/data/archives/dhan/${DATE}.json.gz`;
const buf = fs.existsSync(gz) ? gunzipSync(fs.readFileSync(gz)) : null;
const futuresStart = buf ? buf.indexOf('"futures":{') : -1;
function objEnd(start) { let depth = 0, inStr = false, esc = false; for (let i = start; i < buf.length; i++) { const c = buf[i]; if (inStr) { if (esc) esc = false; else if (c === 92) esc = true; else if (c === 34) inStr = false; continue; } if (c === 34) inStr = true; else if (c === 123) depth++; else if (c === 125) { depth--; if (depth === 0) return i + 1; } } return buf.length; }
const futCache = new Map();
function futFor(sym) {
  if (!buf) return null;
  if (futCache.has(sym)) return futCache.get(sym);
  const key = `"${sym}":{`;
  let i = futuresStart >= 0 ? buf.indexOf(key, futuresStart) : -1;
  while (i >= 0) {
    const brace = i + key.length - 1;
    const sl = buf.slice(brace, objEnd(brace)).toString();
    let v = null; try { v = JSON.parse(sl); } catch {}
    if (v?.session === DATE && Array.isArray(v.months)) { futCache.set(sym, v); return v; }
    if (v && v[DATE] && Array.isArray(v[DATE].candles)) { const w = { session: DATE, months: [v[DATE]] }; futCache.set(sym, w); return w; }
    i = buf.indexOf(key, i + key.length);
  }
  futCache.set(sym, null); return null;
}
const m = JSON.parse(fs.readFileSync('server/data/dhan/latest.json', 'utf8'));
const series = m.series || [];
const rows = [];
for (const s of series) {
  if (!s?.s || !s.sp || !s.pc || s.k === 'index') continue;
  let bars = [];
  try {
    const d = JSON.parse(fs.readFileSync(`server/data/fut-daily/${s.s}.json`, 'utf8'));
    bars = (Array.isArray(d) ? d : (d.bars ?? d.rows ?? [])).filter(b => b.date < DATE);
  } catch {}
  if (bars.length < 10) continue;
  const c5 = bars.slice(-5), c20 = bars.slice(-20);
  const trend5 = (c5.at(-1).close - c5[0].close) / c5[0].close * 100;
  const trend20 = (c20.at(-1).close - c20[0].close) / c20[0].close * 100;
  const move = ((s.sp - s.pc) / s.pc) * 100;
  if (Math.abs(trend5) > 25 || Math.abs(trend20) > 50) continue;
  rows.push({ sym: s.s, move, trend5, trend20 });
}
const wall = sym => { const s = series.find(x => x.s === sym); if (!s?.r?.length) return null; let best = null; for (const r of s.r) { const v = Number.isFinite(r[4]) ? r[4] : 0; if (!best || v > best.oi) best = { strike: r[0], side: r[1] === 1 ? 'PE' : 'CE', oi: v }; } return best; };
function confirm(r, dir) {
  let cteTxt = 'CTE n/a', paTxt = 'PA n/a', cteAligned = false, paOk = false;
  try {
    const fut = futFor(r.sym);
    if (fut) {
      const cte = cteForCard(fut, { session: DATE, bias: dir === 'bull' ? 'bull' : 'bear' });
      if (cte?.grade) cteTxt = `CTE ${cte.grade} ${cte.score != null ? Math.round(cte.score) + '/36' : ''}`;
      const score = cte?.score;
      cteAligned = Number.isFinite(score) ? (dir === 'bull' ? score >= 20 : score <= 16) : false;
      const candles = fut?.months?.[0]?.candles ?? [];
      const day = candles.filter(x => x.t >= Date.parse(DATE + 'T09:15:00+05:30') && x.t <= Date.parse(DATE + 'T15:30:00+05:30'));
      if (day.length >= 30) {
        const hi = Math.max(...day.map(x => x.h ?? x.high)), lo = Math.min(...day.map(x => x.l ?? x.low)), cl = day.at(-1).c ?? day.at(-1).close;
        const pos = (cl - lo) / Math.max(0.01, hi - lo);
        paOk = (dir === 'bull' && pos >= 0.6) || (dir === 'bear' && pos <= 0.4);
        paTxt = `PA ${Math.round(pos * 100)}% close-in-range${paOk ? ' ✓' : ''}`;
      }
    }
  } catch {}
  return { cteTxt, paTxt, cteAligned, paOk };
}
const fmt = v => Number(v).toLocaleString('en-IN', { maximumFractionDigits: 1 });
const line = (r, dir, tag) => { const w = wall(r.sym); const wtxt = w ? ` · wall ${w.strike}${w.side} (${fmt(w.oi / 100000)}L)` : ''; const cf = confirm(r, dir); const flags = [cf.cteAligned ? 'CTE✓' : cf.cteTxt, cf.paOk ? 'PA✓' : cf.paTxt].join(' · '); return `• ${r.sym} — पिछले सेशन ${r.move >= 0 ? '+' : ''}${r.move.toFixed(2)}%${tag ? ` · ${tag}` : ''}${wtxt}\n    ${flags}`; };
const score = (r, dir) => dir === 'bull' ? r.move + r.trend5 / 2 : -r.move - r.trend5 / 2;
const picks = (f, dir, n) => rows.filter(f).sort((a, b) => score(b, dir) - score(a, dir)).slice(0, n);
const out = [`🌅 horizon watchlist · हर नाम CTE + price-action + OI से cross-confirm (data: ${DATE} close)`, ''];
out.push('📍 TODAY (intraday) — BULL top6:');
for (const r of picks(r => r.move >= 1.5, 'bull', 6)) out.push(line(r, 'bull'));
out.push('📍 TODAY (intraday) — BEAR top6:');
for (const r of picks(r => r.move <= -1.2, 'bear', 6)) out.push(line(r, 'bear'));
out.push('');
out.push('📈 SWING (2-5 din) — BULL top6:');
for (const r of picks(r => r.trend5 >= 3 && r.move > 0, 'bull', 6)) out.push(line(r, 'bull', `5d +${r.trend5.toFixed(1)}%`));
out.push('📈 SWING — BEAR top6:');
for (const r of picks(r => r.trend5 <= -3 && r.move < 0, 'bear', 6)) out.push(line(r, 'bear', `5d ${r.trend5.toFixed(1)}%`));
out.push('');
out.push('🏛 POSITIONAL (month-end) — BULL top6:');
for (const r of picks(r => r.trend20 >= 8 && r.trend5 >= 0, 'bull', 6)) out.push(line(r, 'bull', `20d +${r.trend20.toFixed(1)}%`));
out.push('🏛 POSITIONAL — BEAR top6:');
for (const r of picks(r => r.trend20 <= -8 && r.trend5 < 0, 'bear', 6)) out.push(line(r, 'bear', `20d ${r.trend20.toFixed(1)}%`));
out.push('');
out.push('📊 CTE = 8-TF engine on close futures candles · PA = close-in-day-range · ✓ = confirm · OI wall heaviest · निवेश सलाह नहीं');
console.log(out.join('\n'));
// Owner 2026-12-17 "ek hi aya he": this script only printed — the Telegram
// send was missing. Send to owner + active subscribers (HTML parsed text).
if (process.argv.includes('--dry')) process.exit(0);
const message = out.join('\n').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const ownerChatId = process.env.TELEGRAM_CHAT_ID ?? null;
const recipients = [...new Set([
  ...(ownerChatId ? [Number(ownerChatId)] : []),
  ...activeChatIds(loadSubscribers(new URL('../server/data/subscribers.json', import.meta.url).pathname)),
])];
console.log('\nsending to', recipients);
for (const chatId of recipients) {
  const result = await sendTelegram(message, { chatId, retry: true });
  console.log(chatId, result?.sent ? 'sent' : `NOT sent (${result?.reason ?? result?.status ?? 'unknown'})`);
}
