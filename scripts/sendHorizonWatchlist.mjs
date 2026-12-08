// sendHorizonWatchlist.mjs — horizon-grouped watchlist (TODAY/SWING/POSITIONAL)
// Owner approved 2026-12-08 for the daily 08:52 cron. Pre-open safe: uses the
// LATEST COMPLETED session (labels say "पिछले सेशन", never "आज"), fut-daily
// 5d/20d trends, heaviest OI wall per name. Rollover/split artifact guard:
// |5d|>25% or |20d|>50% skipped as data breaks. NO CTE (needs live candles).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT);
const m = JSON.parse(fs.readFileSync('server/data/dhan/latest.json', 'utf8'));
const series = m.series || [];
const rows = [];
for (const s of series) {
  if (!s?.s || !s.sp || !s.pc || s.k === 'index') continue;
  let bars = [];
  try {
    const d = JSON.parse(fs.readFileSync(`server/data/fut-daily/${s.s}.json`, 'utf8'));
    bars = (Array.isArray(d) ? d : (d.bars ?? d.rows ?? [])).filter(b => b.date < (m.date ?? '9999'));
  } catch {}
  if (bars.length < 10) continue;
  const c5 = bars.slice(-5), c20 = bars.slice(-20);
  const trend5 = (c5.at(-1).close - c5[0].close) / c5[0].close * 100;
  const trend20 = (c20.at(-1).close - c20[0].close) / c20[0].close * 100;
  const move = ((s.sp - s.pc) / s.pc) * 100;
  if (Math.abs(trend5) > 25 || Math.abs(trend20) > 50) continue; // rollover/split artifact
  rows.push({ sym: s.s, move, trend5, trend20 });
}
const wall = sym => { const s = series.find(x => x.s === sym); if (!s?.r?.length) return null; let best = null; for (const r of s.r) { const v = Number.isFinite(r[4]) ? r[4] : 0; if (!best || v > best.oi) best = { strike: r[0], side: r[1] === 1 ? 'PE' : 'CE', oi: v }; } return best; };
const fmt = v => Number(v).toLocaleString('en-IN', { maximumFractionDigits: 1 });
const score = (r, dir) => dir === 'bull' ? r.move + r.trend5 / 2 : -r.move - r.trend5 / 2;
const picks = (f, dir, n) => rows.filter(f).sort((a, b) => score(b, dir) - score(a, dir)).slice(0, n);
const line = (r, tag) => { const w = wall(r.sym); const wtxt = w ? ` · wall ${w.strike}${w.side} (${fmt(w.oi / 100000)}L)` : ''; return `• ${r.sym} — पिछले सेशन ${r.move >= 0 ? '+' : ''}${r.move.toFixed(2)}%${tag ? ` · ${tag}` : ''}${wtxt}`; };
const out = [`🌅 horizon watchlist (latest completed session: ${m.date ?? '—'})`, ''];
out.push('📍 TODAY (intraday candidates):');
for (const r of picks(r => r.move >= 1.5, 'bull', 5)) out.push('  ' + line(r));
for (const r of picks(r => r.move <= -1.2, 'bear', 3)) out.push('  ' + line(r));
out.push('');
out.push('📈 SWING (2-5 din — trend + confirm):');
for (const r of picks(r => r.trend5 >= 3 && r.move > 0, 'bull', 5)) out.push('  ' + line(r, `5d ${r.trend5 >= 0 ? '+' : ''}${r.trend5.toFixed(1)}%`));
for (const r of picks(r => r.trend5 <= -3 && r.move < 0, 'bear', 3)) out.push('  ' + line(r, `5d ${r.trend5.toFixed(1)}% bearish`));
out.push('');
out.push('🏛 POSITIONAL (month-end tak):');
for (const r of picks(r => r.trend20 >= 8 && r.trend5 >= 0, 'bull', 5)) out.push('  ' + line(r, `20d +${r.trend20.toFixed(1)}%`));
for (const r of picks(r => r.trend20 <= -8 && r.trend5 < 0, 'bear', 3)) out.push('  ' + line(r, `20d ${r.trend20.toFixed(1)}% bearish`));
out.push('');
out.push('📊 captured futures + OI walls se (CTE pre-open me nahi hota — candles session ke baad) · निवेश सलाह नहीं');
const text = out.join('\n');
if (process.argv.includes('--dry')) { console.log(text); process.exit(0); }
const env = Object.fromEntries(fs.readFileSync('.env', 'utf8').split('\n').filter(l => l.includes('=') && !l.startsWith('#')).map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim().replace(/^"|"$/g, '')]));
const token = env.TELEGRAM_BOT_TOKEN, chat = env.TELEGRAM_CHAT_ID;
if (!token || !chat) { console.error('no telegram env'); process.exit(1); }
const chats = [chat, '913424150', '529489589', '7392311326']; // owner + active subscribers
for (const cid of [...new Set(chats)]) {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: cid, text }) });
  const j = await res.json();
  console.log(cid, 'sent:', j.ok);
}
