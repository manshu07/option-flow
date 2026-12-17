// sendCandleConfluence.mjs — single-factor watchlists (CTE / OI / PA+VOL)
// + daily candlestick pattern read per name + ⭐ confluence badge (2+ factors).
// Owner 2026-12-09: "check again with candlestick pattern based on bull and
// bearish... top professional trader and candlestick reader".
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { cteForCard } from '../server/cte.mjs';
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
    let v = null; try { v = JSON.parse(buf.slice(brace, objEnd(brace)).toString()); } catch {}
    if (v?.session === DATE && Array.isArray(v.months)) { futCache.set(sym, v); return v; } // stored months-wrapper (as-is, CTE को पूरा months चाहिए)
    i = buf.indexOf(key, i + key.length);
  }
  futCache.set(sym, null); return null;
}
const m = JSON.parse(fs.readFileSync('server/data/dhan/latest.json', 'utf8'));
const series = m.series || [];

// candlestick patterns on fut-daily daily candles (last 3 completed days ending DATE-1... 
// DATE itself is the last completed session for a pre-open run)
function dailyRows(sym) {
  try {
    const d = JSON.parse(fs.readFileSync(`server/data/fut-daily/${sym}.json`, 'utf8'));
    return (Array.isArray(d) ? d : (d.bars ?? d.rows ?? [])).filter(b => b.date <= DATE).slice(-6);
  } catch { return []; }
}
function patterns(sym) {
  const r = dailyRows(sym);
  if (r.length < 4) return { bull: [], bear: [], n: 0 };
  const c = r.map(b => ({ date: b.date, o: b.open, h: b.high, l: b.low, x: b.close, vol: b.volume ?? 0 }));
  const L = c.at(-1), P = c.at(-2), P2 = c.at(-3);
  const body = Math.abs(L.x - L.o), range = Math.max(0.01, L.h - L.l);
  const upW = L.h - Math.max(L.o, L.x), dnW = Math.min(L.o, L.x) - L.l;
  const green = L.x > L.o, red = L.x < L.o;
  const bull = [], bear = [];
  // engulfing
  if (green && P.x < P.o && L.o <= P.x && L.x >= P.o && body > Math.abs(P.x - P.o)) bull.push('Bullish Engulfing');
  if (red && P.x > P.o && L.o >= P.x && L.x <= P.o && body > Math.abs(P.x - P.o)) bear.push('Bearish Engulfing');
  // hammer / shooting star (after 2-candle lean)
  const leanDown = P2.x > P.x; const leanUp = P2.x < P.x;
  if (dnW >= 2 * body && upW <= body * 0.6 && green && leanDown) bull.push('Hammer (dip के बाद)');
  if (upW >= 2 * body && dnW <= body * 0.6 && red && leanUp) bear.push('Shooting Star (rally के बाद)');
  // marubozu (strong conviction body)
  if (green && body >= 0.85 * range) bull.push('Bullish Marubozu (पूरा कंट्रोल खरीदारों का)');
  if (red && body >= 0.85 * range) bear.push('Bearish Marubozu (पूरा कंट्रोल बिकवाले का)');
  // soldiers / crows
  const g3 = c.slice(-3).every(x => x.x > x.o) && c.at(-1).x > c.at(-2).x && c.at(-2).x > c.at(-3).x;
  const r3 = c.slice(-3).every(x => x.x < x.o) && c.at(-1).x < c.at(-2).x && c.at(-2).x < c.at(-3).x;
  if (g3) bull.push('Three White Soldiers (3 लगातार हरे ऊपर)');
  if (r3) bear.push('Three Black Crows (3 लगातार लाल नीचे)');
  // doji
  if (body <= 0.12 * range) { bull.push('Doji (तय नहीं)'); bear.push('Doji (तय नहीं)'); }
  return { bull, bear, closePos: +(((L.x - L.l) / Math.max(0.01, L.h - L.l)) * 100).toFixed(0) };
}

// factor computations (same as yesterday's single-factor run)
const cteBull = [], cteBear = [], oiBull = [], oiBear = [], paBull = [], paBear = [];
for (const s of series) {
  if (!s?.s || !s.sp || !s.pc || s.k === 'index') continue;
  const spot = s.sp;
  const move = ((spot - s.pc) / s.pc) * 100;
  let peBuild = 0, ceBuild = 0, n = 0;
  for (const r of (s.r || [])) {
    const strike = Number(r[0]); if (!strike) continue;
    const oi = Number(r[4]), pv = Number(r[5]);
    if (!Number.isFinite(oi) || !Number.isFinite(pv) || pv <= 0) continue;
    const dist = (strike - spot) / spot * 100;
    if (r[1] === 0) { if (dist > 0 && dist <= 5 && oi > pv * 1.15) ceBuild += oi - pv; }
    else { if (dist < 0 && dist >= -5 && oi > pv * 1.15) peBuild += oi - pv; }
    n++;
  }
  if (n >= 20) { oiBull.push({ sym: s.s, b: peBuild }); oiBear.push({ sym: s.s, b: ceBuild }); }
  let bars = []; try { const d = JSON.parse(fs.readFileSync(`server/data/fut-daily/${s.s}.json`, 'utf8')); bars = (Array.isArray(d) ? d : (d.bars ?? d.rows ?? [])).filter(b => b.date < DATE); } catch {}
  if (bars.length >= 20) {
    const t = bars.at(-1);
    if (Number(t.volume) > 0) {
      const pos = (t.close - t.low) / Math.max(0.01, t.high - t.low);
      const avg = bars.slice(-20).reduce((a, x) => a + (Number(x.volume) || 0), 0) / 20;
      const vr = t.volume / avg;
      if (vr >= 1 && pos >= 0.6) paBull.push({ sym: s.s, pos, vr });
      if (vr >= 1 && pos <= 0.4) paBear.push({ sym: s.s, pos, vr });
    }
  }
  const fut = futFor(s.s);
  if (fut) try {
    const b = cteForCard(fut, { session: DATE, bias: 'bull' });
    if (Number.isFinite(b.score)) { cteBull.push({ sym: s.s, score: b.score, grade: b.grade }); cteBear.push({ sym: s.s, score: b.score, grade: b.grade }); }
  } catch {}
}
const fmtOI = v => v >= 100000 ? (v / 100000).toFixed(1) + 'L' : v >= 1000 ? (v / 1000).toFixed(0) + 'k' : String(v);
const B5 = cteBull.sort((a, b) => b.score - a.score).slice(0, 5).map(x => x.sym);
const O5 = oiBull.sort((a, b) => b.b - a.b).slice(0, 5).map(x => x.sym);
const P5 = paBull.sort((a, b) => b.pos - a.pos).slice(0, 5).map(x => x.sym);
const BS5 = cteBear.sort((a, b) => a.score - b.score).slice(0, 5).map(x => x.sym);
const OS5 = oiBear.sort((a, b) => b.b - a.b).slice(0, 5).map(x => x.sym);
const PS5 = paBear.sort((a, b) => a.pos - b.pos).slice(0, 5).map(x => x.sym);
const badge = (sym, lists) => { const c = lists.filter(l => l.includes(sym)).length; return c >= 2 ? `⭐${c}-factor` : ''; };
const out = [`🎯 FACTOR + CANDLESTICK WATCHLIST — ${DATE} close (CTE / OI / PA+VOL अलग-अलग top5 + हर नाम का candle pattern)`, ''];
const section = (title, lists, metric) => {
  out.push(title);
  const names = [...new Set(lists.flat())];
  for (const sym of names) {
    const c = lists.filter(l => l.includes(sym)).length;
    const pat = patterns(sym);
    const dirLists = title.includes('BULL') ? ['bull'] : ['bear'];
    const pats = dirLists[0] === 'bull' ? pat.bull : pat.bear;
    const bdg = badge(sym, lists);
    out.push(`• ${sym} ${bdg}${metric(sym) || ''}${pats.length ? `\n    🕯 ${pats.join(' + ')}` : '\n    🕯 कोई खास pattern नहीं (neutral candle)'}`);
  }
};
// BULL
section('🧠 CTE-ONLY — BULL top5:', [B5], sym => '');
out.push('');
section('📶 OI-ONLY — BULL top5:', [O5], sym => { const r = oiBull.find(x => x.sym === sym); return r ? ` · bull-OI ${fmtOI(r.b)}` : ''; });
out.push('');
section('📈 PA+VOL — BULL top5:', [P5], sym => { const r = paBull.find(x => x.sym === sym); return r ? ` · close ${Math.round(r.pos * 100)}% · vol ${r.vr.toFixed(1)}×` : ''; });
out.push('');
// BEAR
section('🧠 CTE-ONLY — BEAR top5:', [BS5], sym => '');
out.push('');
section('📶 OI-ONLY — BEAR top5:', [OS5], sym => { const r = oiBear.find(x => x.sym === sym); return r ? ` · bear-OI ${fmtOI(r.b)}` : ''; });
out.push('');
section('📈 PA+VOL — BEAR top5:', [PS5], sym => { const r = paBear.find(x => x.sym === sym); return r ? ` · close ${Math.round(r.pos * 100)}% · vol ${r.vr.toFixed(1)}×` : ''; });
out.push('');
// confluence names
const allBull = [...new Set([...B5, ...O5, ...P5])];
const confBull = allBull.filter(s2 => badge(s2, [B5, O5, P5]));
const allBear = [...new Set([...BS5, ...OS5, ...PS5])];
const confBear = allBear.filter(s2 => badge(s2, [BS5, OS5, PS5]));
out.push(`⭐ CONFLUENCE (2+ factors agree) — BULL: ${confBull.length ? confBull.join(', ') : 'कोई नहीं आज'}`);
out.push(`⭐ CONFLUENCE — BEAR: ${confBear.length ? confBear.join(', ') : 'कोई नहीं आज'}`);
out.push('');
out.push('📊 CTE / OI writers / PA+volume तीन अलग factors + रोज़ की daily candle का pattern · निवेश सलाह नहीं');
console.log(out.join('\n'));
if (process.argv.includes('--send')) {
  const env = Object.fromEntries(fs.readFileSync('.env', 'utf8').split('\n').filter(l => l.includes('=') && !l.startsWith('#')).map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim().replace(/^"|"$/g, '')]));
  const chats = [env.TELEGRAM_CHAT_ID, '913424150', '529489589', '7392311326'];
  const message = out.join('\n').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const { sendTelegram } = await import('../server/telegram.mjs');
  for (const cid of [...new Set(chats)]) {
    const res = await sendTelegram(message, { chatId: Number(cid), retry: true });
    console.error(cid, res?.sent ? 'sent' : `NOT sent (${res?.reason ?? res?.status})`);
  }
}
