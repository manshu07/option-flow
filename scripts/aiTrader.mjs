#!/usr/bin/env node
// aiTrader.mjs — CONTINUOUS AUTONOMOUS paper trader (owner 2026-12-23:
// "wo khud decision le based data, hum usko sirf data provide krege" +
// "continuous data + autonomous kaam").
// Loop every 60s during market: AI decides (a) new entries from raw market
// data, (b) hold/exit for each OPEN paper position from its live premium.
// MCP client (scripts/mcpServer.mjs) supplies the data; paper store holds the
// positions. Model: qwen3:1.7b (the only live-hours model on this 8GB Mac).
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = process.env.OLLAMA_MODEL ?? 'qwen3:1.7b';
const LOG = path.join(ROOT, 'server', 'data', 'logs', 'aitrader.log');
const PAPER = path.join(ROOT, 'server', 'data', 'paper-trades.json');
const FUND = path.join(ROOT, 'server', 'data', 'paper-fund.json');
const LESSONS = path.join(ROOT, 'server', 'data', 'paper-lessons.json');
const FUND_CAPITAL = 1_000_000;      // owner: 10L paper fund
const RISK_PCT = 2;                  // 2% of fund risked per trade
const RR_MIN = 1.0;                  // owner: minimum RR 1:1 (target 1:2)
const rrOf = (entry, sl, tgt) => { const risk = Math.abs(entry - sl); return risk > 0 ? Math.abs(tgt - entry) / risk : 0; };
function fundState() { const j = JSON.parse(fs.readFileSync(FUND, 'utf8')); j.balance = j.fund + (j.realized ?? 0) - (j.openCapital ?? 0); return j; }
function saveFund(j) { j.balance = j.fund + (j.realized ?? 0) - (j.openCapital ?? 0); fs.writeFileSync(FUND, JSON.stringify(j, null, 1)); }
function loadQwenSkills() { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'ai-skills', 'qwen-skills.json'), 'utf8')); } catch { return null; } }
function loadLessons(n = 8) { try { const j = JSON.parse(fs.readFileSync(LESSONS, 'utf8')); return (j.lessons || []).slice(-n); } catch { return []; } }
function addLesson(sym, pnlPct, reason, ctx) {
  let j = { lessons: [] };
  try { j = JSON.parse(fs.readFileSync(LESSONS, 'utf8')); } catch { /* new */ }
  j.lessons.push({ ts: new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 16), symbol: sym, pnlPct, entryReason: String(reason ?? '').slice(0, 120), lesson: null });
  fs.writeFileSync(LESSONS, JSON.stringify(j, null, 1));
  return j.lessons.length; // index of the lesson to fill
}
function fillLesson(idx, lesson) {
  try { const j = JSON.parse(fs.readFileSync(LESSONS, 'utf8')); if (j.lessons[idx]) { j.lessons[idx].lesson = String(lesson).slice(0, 200); fs.writeFileSync(LESSONS, JSON.stringify(j, null, 1)); } } catch { /* ignore */ }
}
const log = m => fs.appendFileSync(LOG, `[${new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(11, 19)} IST] ${m}\n`);

const mcp = spawn(process.execPath, [path.join(ROOT, 'scripts', 'mcpServer.mjs')], { cwd: ROOT }); // bare 'node' ENOENT in launchd env (crashed the daemon 18:38 Dec 23)
let rpcId = 0;
const pending = new Map();
let buf = '';
mcp.stdout.setEncoding('utf8');
mcp.stdout.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
mcp.stderr.on('data', d => log('[mcp stderr] ' + String(d).slice(0, 120)));
function callTool(name, args = {}) {
  const id = ++rpcId;
  return new Promise(res => {
    pending.set(id, m => res(m.result ?? m.error ?? {}));
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); res({}); log(`tool ${name} timeout`); } }, 45000);
  });
}
const text = r => { try { return JSON.parse(r.content[0].text); } catch { return null; } };

async function ollama(prompt) {
  // /api/chat + think:false — proven path (generate+/no_think returned empty on big prompts)
  const r = await fetch('http://127.0.0.1:11434/api/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: prompt }], stream: false, think: false, options: { temperature: 0.2, num_predict: 400 } }),
  });
  const j = await r.json().catch(() => ({}));
  return String(j.message?.content ?? '');
}
function parseJSON(raw) {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}
const loadPaper = () => { try { return JSON.parse(fs.readFileSync(PAPER, 'utf8')); } catch { return { orders: [] }; } };
const savePaper = j => fs.writeFileSync(PAPER, JSON.stringify(j, null, 1));
const istNow = () => { const i = new Date(Date.now() + 5.5 * 3600_000); return i.getUTCHours() * 60 + i.getUTCMinutes(); };
const todayKey = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

function livePremium(symbol, strike, side) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'data', 'dhan', todayKey(), 'premium-strikes', `${symbol}.json`), 'utf8'));
    const e = j[String(strike)];
    const curve = side === 'PE' ? e?.pe : e?.ce;
    return curve?.at(-1)?.close ?? null;
  } catch { return null; }
}

async function decideExits(openPositions, mkt, vix) {
  if (!openPositions.length) return;
  const ctx = openPositions.map(p => {
    const live = livePremium(p.symbol, p.strike, p.side);
    const pnl = live != null && p.entryPremium ? ((live - p.entryPremium) / p.entryPremium * 100).toFixed(1) : '?';
    return { symbol: p.symbol, side: p.side, strike: p.strike, entry: p.entryPremium, currentPremium: live, pnlPct: pnl };
  }).filter(x => x.currentPremium != null);
  if (!ctx.length) return;
  const nifty = (mkt.series || []).find(x => x.s === 'NIFTY');
  const prompt = `Tumne ye intraday option positions (PAPER) liye the, ab live data dekh kar har position ke liye decide karo: HOLD ya EXIT (position me se nikal jao). Trend palat gaya ya premium wapas gir raha hai to EXIT karo; chhota pullback normal hai, HOLD karo.
NIFTY abhi: ${nifty ? nifty.sp + ' (' + ((nifty.sp - nifty.pc) / nifty.pc * 100).toFixed(2) + '%)' : 'n/a'} | VIX: ${vix}
POSITIONS: ${JSON.stringify(ctx)}
POSITION MANAGEMENT: original thesis se compare karo (thesis sahi hai ya toot gaya?); chhota pullback normal = HOLD; profit protect karna bhi decision hai.
Respond ONLY JSON: {"actions":[{"symbol":"X","action":"HOLD"|"EXIT","reason":"one line"}]}`;
  const raw = await ollama(prompt);
  const parsed = parseJSON(raw);
  if (!parsed?.actions) return;
  const j = loadPaper();
  for (const a of parsed.actions) {
    const pos = j.orders.find(o => o.date === todayKey() && !o.graded && !o.exitPremium && o.symbol === a.symbol);
    if (!pos) continue;
    if (String(a.action).toUpperCase() === 'EXIT') {
      const live = livePremium(pos.symbol, pos.strike, pos.side);
      if (live != null) {
        pos.exitPremium = live; pos.exitReason = String(a.reason ?? 'AI exit').slice(0, 120);
        log(`AI EXIT: ${pos.symbol} @ ${live} (${String(a.reason ?? '').slice(0, 50)})`);
      }
    } else log(`AI HOLD: ${a.symbol}`);
  }
  savePaper(j);
}

async function decideEntry(mkt, vix, openCount) {
  const sers = mkt.series || [];
  const movers = sers.filter(x => x.sp && x.pc && x.sp > 0)
    .map(x => ({ symbol: x.s, chgPct: +((x.sp - x.pc) / x.pc * 100).toFixed(2) }))
    .filter(x => Math.abs(x.chgPct) >= 0.8).sort((a, b) => b.chgPct - a.chgPct);
  const nifty = sers.find(x => x.s === 'NIFTY');
  const fund = fundState();
  const lessons = loadLessons();
  const lessonsTxt = lessons.length ? '\nAPNI BHUL SE SIKHO — pichhli galtiyan (dobara mat karna):\n' + lessons.map(l => `- ${l.symbol} (${l.pnlPct}%): ${l.lesson}`).join('\n') : '';
  const skills = loadQwenSkills();
  const checklistTxt = skills?.entry?.checklist ? '\nPRE-TRADE CHECKLIST (har order pe ye follow karo):\n' + skills.entry.checklist.map(c => '- ' + c).join('\n') : '';
  const openNow = loadPaper().orders.filter(o => o.date === todayKey() && !o.exitPremium);
  const openDirs = openNow.map(o => o.side + ':' + o.symbol).join(', ') || 'none';
  const prompt = `Aaj ka Indian market data (intraday):
NIFTY: ${nifty ? nifty.sp + ' (' + ((nifty.sp - nifty.pc) / nifty.pc * 100).toFixed(2) + '%)' : 'n/a'} | VIX: ${vix}
TOP GAINERS: ${JSON.stringify(movers.slice(0, 10))}
TOP LOSERS: ${JSON.stringify(movers.slice(-10).reverse())}
PAPER FUND balance: Rs ${fund.balance.toLocaleString('en-IN')} (risk per trade: 2% = Rs ${Math.round(fund.balance * RISK_PCT / 100).toLocaleString('en-IN')})
OPEN POSITIONS: ${openDirs} — CONCENTRATION RULE: same side me doosri position NAHI (double risk), total max 2
${lessonsTxt}
${checklistTxt}
Tum ek cautious intraday options trader ho. Decide karo kaunse stock options paper-trade karne hain. Rules: max ${Math.max(0, 2 - openCount)} naye orders; sirf listed names; weak conviction = kam/empty orders. CE = stock upar, PE = niche. HAR order me SL aur TGT dono do — RISK:REWARD minimum 1:1 hona chahiye (target 1:2).
THESIS DISCIPLINE (har order ke liye): invalidation = wo level/situation jis par thesis khatam ho jata hai; counterCase = sabse bada risk/scenario jo tumhe galat sabit karega. Thesis clear nahi to order mat do.
Respond ONLY JSON: {"orders":[{"symbol":"X","side":"CE","strike":123.4,"entryPremium":45.6,"sl":38.2,"tgt":60.1,"invalidation":"level jis par thesis khatam","counterCase":"sabse bada risk","confidence":0.5,"reason":"one line"}]}
NOTE: upar ka example SIRF FORMAT ke liye hai — values REAL candidates se bharna (diye gaye symbols me se), example ki values copy NAHI karna.`;
  const raw = await ollama(prompt);
  const parsed = parseJSON(raw);
  if (!parsed?.orders?.length) { log('AI: no new entries'); return; }
  const j = loadPaper();
  for (const o of parsed.orders.slice(0, Math.max(0, 2 - openCount))) {
    const sym = String(o.symbol ?? '').toUpperCase();
    // allowed-symbol gate: sirf wahi symbols jo humne de diye the (movers) — example-echo block
    if (!(mkt.series || []).some(it => it.s === sym && it.sp > 0)) { log(`${sym}: humne ye symbol data me nahi diya — example-echo REJECT`); continue; }
    const side = String(o.side ?? '').toUpperCase() === 'PE' ? 'PE' : 'CE';
    const spot = Number((mkt.series.find(it => it.s === sym) || {}).sp);
    if (!spot) continue;
    let strike = Number(o.strike) || Math.round(spot / 10) * 10;
    // snap to a REAL captured strike — model-echoed values NEVER trusted
    let snapped = false;
    try {
      const ps = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/data/dhan', todayKey(), 'premium-strikes', `${sym}.json`), 'utf8'));
      const near = Object.keys(ps).map(Number).filter(k => Math.abs(k - strike) <= Math.max(20, strike * 0.03));
      if (near.length) { strike = near.sort((a, b) => Math.abs(a - strike) - Math.abs(b - strike))[0]; snapped = true; }
    } catch { /* keep model strike */ }
    if (!snapped) { log(`${sym}: strike ${strike} captured strikes me nahi hai — example-echo REJECT`); continue; }
    const live = livePremium(sym, strike, side);
    const entry = live ?? (Number(o.entryPremium) || null);
    const sl = Number(o.sl) || null;
    const tgt = Number(o.tgt) || null;
    if (!entry || !sl || !tgt) { log(`${sym}: entry/sl/tgt missing — RR nahi ban sakta, skip`); continue; }
    const riskPts = Math.abs(entry - sl);
    const rr = riskPts > 0 ? Math.abs(tgt - entry) / riskPts : 0;
    if (rr < RR_MIN) { log(`${sym}: RR ${rr.toFixed(2)} < ${RR_MIN} — REJECT (owner rule: minim 1:1, target 1:2)`); continue; }
    const slPct = riskPts / entry * 100;
    const riskAmt = fund.balance * (RISK_PCT / 100);
    let qty = slPct > 0 ? Math.floor(riskAmt / (entry * slPct / 100)) : 0;
    if (!Number.isFinite(qty) || qty < 1) { log(`${sym}: qty invalid (${qty}) — skip`); continue; }
    let capital = entry * qty;
    if (capital > fund.balance) { qty = Math.max(1, Math.floor(fund.balance / entry)); capital = entry * qty; }
    if (qty < 1) { log(`${sym}: qty 0 — skip`); continue; }
    if (j.orders.some(x => x.date === todayKey() && x.symbol === sym && x.side === side)) continue;
    const sameSideOpen = j.orders.filter(x => x.date === todayKey() && !x.exitPremium && x.side === side).length;
    if (sameSideOpen >= 1) { log(`${sym}: CONCENTRATION — ${side} side me already position hai, skip`); continue; }
    const totalOpen = j.orders.filter(x => x.date === todayKey() && !x.exitPremium).length;
    if (totalOpen >= 2) { log(`${sym}: CONCENTRATION — total 2 positions already, skip`); continue; }
    j.orders.push({ ts: Date.now(), date: todayKey(), symbol: sym, side, strike, entryPremium: entry, sl, tgt, qty, capital, rr: Math.round(rr * 100) / 100, invalidation: String(o.invalidation ?? '').slice(0, 150), counterCase: String(o.counterCase ?? '').slice(0, 150), confidence: Number(o.confidence ?? 0.5), reason: String(o.reason ?? '').slice(0, 200), model: MODEL, graded: false });
    j.openCapital = (j.openCapital ?? 0) + capital;
    saveFund(j);
    log(`AI ENTRY: ${sym} ${strike}${side} @ ${entry} qty ${qty} | RR ${rr.toFixed(2)} | capital ${Math.round(capital).toLocaleString('en-IN')}`);
  }
  savePaper(j);
}


// MCX evening session (owner 2026-12-23 "abhi kro MCX me continue"): the AI
// trades majors' DIRECTION (LONG/SHORT) as paper futures positions — entry at
// live board price, SL = structure breakdown, TGT = structure breakout.
async function decideMcx(mkt, open) {
  let levels = [];
  try { levels = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'data', 'mcx-levels.json'), 'utf8')); } catch { log('mcx: levels missing'); return; }
  const ctx = [];
  for (const l of levels) {
    const it = (mkt.series || []).find(x => x.s === l.symbol);
    const sp = it ? Number(it.sp) : null;
    if (!sp) continue;
    const pos = open.find(o => o.symbol === l.symbol);
    ctx.push({ symbol: l.symbol, live: sp, upBreak: levels.find(x => x.symbol === l.symbol && x.dir === 'up')?.price, downBreak: levels.find(x => x.symbol === l.symbol && x.dir === 'down')?.price, position: pos ? { entry: pos.entryPremium, pnlPct: sp && pos.entryPremium ? ((sp - pos.entryPremium) / pos.entryPremium * 100).toFixed(1) + '%' : '?' } : 'none' });
  }
  log(`mcx ctx: ${ctx.length} | levels ${levels.length} | mkt.series ${(mkt.series || []).length}`);
  if (!ctx.length) { log('mcx: no live quotes'); return; }
  const skills = loadQwenSkills();
  const entryChk = skills?.entry?.checklist ? '\nPRE-TRADE CHECKLIST (har decision pe follow karo):\n' + skills.entry.checklist.map(c => '- ' + c).join('\n') : '';
  const manageChk = skills?.manage?.checklist ? '\nPOSITION MANAGEMENT (open positions ke liye):\n' + skills.manage.checklist.map(c => '- ' + c).join('\n') : '';
  const prompt = `MCX evening session (23:30 tak band hoga). Fresh breakout/breakdown levels aur live prices diye hain. Har commodity ke liye AI decide karo: LONG (up-break khelega), SHORT (down-break khelega), EXIT (position hai aur level toda), ya SKIP. Max 2 naye. Confident nahi to SKIP.
LEVELS+LIVE: ${JSON.stringify(ctx)}
${manageChk}
${entryChk}
Respond ONLY JSON: {"actions":[{"symbol":"GOLD","action":"LONG","reason":"one line"}]}`;
  const raw = await ollama(prompt);
  const parsed = parseJSON(raw);
  if (!parsed?.actions?.length) { log('mcx: AI unparseable/skip'); return; }
  const j = loadPaper();
  for (const a of parsed.actions.slice(0, 4)) {
    const sym = String(a.symbol ?? '').toUpperCase();
    const act = String(a.action ?? '').toUpperCase();
    const it = (mkt.series || []).find(x => x.s === sym);
    const sp = it ? Number(it.sp) : null;
    const lvl = levels.filter(x => x.symbol === sym);
    if (!sp || !lvl.length) continue;
    const existing = j.orders.find(o => o.kind === 'mcx-fut' && o.date === todayKey() && o.symbol === sym && !o.exitPremium);
    if (act === 'EXIT' && existing) {
      existing.exitPremium = sp;
      log(`MCX EXIT: ${sym} @ ${sp} (entry ${existing.entryPremium})`);
      continue;
    }
    if ((act === 'LONG' || act === 'SHORT') && !existing) {
      const upL = lvl.find(x => x.dir === 'up')?.price, dnL = lvl.find(x => x.dir === 'down')?.price;
      const side = act; // LONG = up-break bet (sl below), SHORT = down-break bet (sl above)
      j.orders.push({ ts: Date.now(), date: todayKey(), kind: 'mcx-fut', symbol: sym, side, strike: null, entryPremium: sp, sl: side === 'LONG' ? dnL : upL, tgt: side === 'LONG' ? upL : dnL, qty: 1, reason: String(a.reason ?? '').slice(0, 150), model: MODEL, graded: false });
      log(`MCX ${act}: ${sym} @ ${sp} (sl ${side === 'LONG' ? dnL : upL}, tgt ${side === 'LONG' ? upL : dnL})`);
    }
  }
  savePaper(j);
}
(async () => {
  log(`aiTrader CONTINUOUS start — model ${MODEL}`);
  if (process.env.AITRADER_SINGLE === '1') {
    const mkt = text(await callTool('get_market')) || {};
    const pulse = text(await callTool('get_pulse')) || {};
    const nowMins = istNow();
    if (nowMins > 925) await decideMcx(mkt, []);
    else await decideEntry(mkt, pulse?.vix?.value ?? null, 0);
    log('single tick done'); mcp.kill(); process.exit(0);
  }
  let n = 0;
  while (true) {
    const mins = istNow();
    if (mins > 1395) { log('MCX window over — final MTM + exit'); break; }
    if (mins < 555) { log('pre-open — waiting'); await new Promise(r => setTimeout(r, 60_000)); continue; }
    try {
      const mkt = text(await callTool('get_market')) || {};
      const pulse = text(await callTool('get_pulse')) || {};
      const vix = pulse?.vix?.value ?? null;
      const j = loadPaper();
      const open = j.orders.filter(o => o.date === todayKey() && !o.graded && !o.exitPremium);
      // MCX AI trading DISABLED (owner 2026-12-24: MCX revert pehle jaisa) —
      // NSE-only decisions; decideMcx function retained for future re-enable
      // via env AITRADER_MCX=on.
      const mode = (mins > 925 && process.env.AITRADER_MCX === 'on') ? 'MCX' : 'NSE';
      log(`tick ${n} mode ${mode} | open ${open.length}`);
      if (mode === 'MCX') await decideMcx(mkt, open);
      else {
        await decideExits(open.map(o => ({ ...o })), mkt, vix);
        await decideEntry(mkt, vix, open.length);
      }
    } catch (e) { log('loop error ' + String(e).slice(0, 100)); }
    await new Promise(r => setTimeout(r, 60_000));
  }
  const j = loadPaper();
  const mkt = text(await callTool('get_market')) || {};
  for (const o of j.orders) {
    if (o.date === todayKey() && !o.graded && !o.exitPremium) {
      const sp = o.kind === 'mcx-fut' ? Number(((mkt.series || []).find(x => x.s === o.symbol) || {}).sp) : null;
      const live = o.kind === 'mcx-fut' ? (Number.isFinite(sp) ? sp : null) : livePremium(o.symbol, o.strike, o.side);
      if (live != null) { o.exitPremium = live; log(`MTM close ${o.symbol} @ ${live}`); }
    }
  }
  savePaper(j);
  log('aiTrader end');
  mcp.kill();
  process.exit(0);
})();
