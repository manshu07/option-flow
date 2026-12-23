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
const log = m => fs.appendFileSync(LOG, `[${new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(11, 19)} IST] ${m}\n`);

const mcp = spawn('node', [path.join(ROOT, 'scripts', 'mcpServer.mjs')], { cwd: ROOT });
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
  const r = await fetch('http://127.0.0.1:11434/api/generate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, prompt: '/no_think ' + prompt, stream: false, options: { temperature: 0.2, num_predict: 400 } }),
  });
  const j = await r.json().catch(() => ({}));
  return String(j.response ?? '');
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
  const prompt = `Aaj ka Indian market data (intraday):
NIFTY: ${nifty ? nifty.sp + ' (' + ((nifty.sp - nifty.pc) / nifty.pc * 100).toFixed(2) + '%)' : 'n/a'} | VIX: ${vix}
TOP GAINERS: ${JSON.stringify(movers.slice(0, 10))}
TOP LOSERS: ${JSON.stringify(movers.slice(-10).reverse())}
Tum ek cautious intraday options trader ho. Decide karo kaunse stock options paper-trade karne hain. Rules: max ${Math.max(0, 2 - openCount)} naye orders; sirf listed names; weak conviction = kam/empty orders. CE = stock upar, PE = niche.
Respond ONLY JSON: {"orders":[{"symbol":"X","side":"CE","confidence":0.5,"reason":"one line"}]}`;
  const raw = await ollama(prompt);
  const parsed = parseJSON(raw);
  if (!parsed?.orders?.length) { log('AI: no new entries'); return; }
  const j = loadPaper();
  for (const o of parsed.orders.slice(0, Math.max(0, 2 - openCount))) {
    const sym = String(o.symbol ?? '').toUpperCase();
    const side = String(o.side ?? '').toUpperCase() === 'PE' ? 'PE' : 'CE';
    const spot = Number((mkt.series.find(it => it.s === sym) || {}).sp);
    if (!spot) continue;
    const strike = Number(o.strike) || Math.round(spot / 10) * 10;
    const premium = livePremium(sym, strike, side) ?? (Number(o.entryPremium) || null);
    if (!premium) continue;
    if (j.orders.some(x => x.date === todayKey() && x.symbol === sym && x.side === side)) continue;
    j.orders.push({ ts: Date.now(), date: todayKey(), symbol: sym, side, strike, entryPremium: premium, confidence: Number(o.confidence ?? 0.5), reason: String(o.reason ?? '').slice(0, 200), model: MODEL, graded: false });
    log(`AI ENTRY: ${sym} ${strike}${side} @ ${premium}`);
  }
  savePaper(j);
}

(async () => {
  log(`aiTrader CONTINUOUS start — model ${MODEL}`);
  if (process.env.AITRADER_SINGLE === '1') {
    const mkt = text(await callTool('get_market')) || {};
    const pulse = text(await callTool('get_pulse')) || {};
    await decideEntry(mkt, pulse?.vix?.value ?? null, 0);
    log('single tick done'); mcp.kill(); process.exit(0);
  }
  let n = 0;
  while (true) {
    const mins = istNow();
    if (mins > 925) { log('market window over — final mark + exit'); break; }
    if (mins < 555) { log('pre-open — waiting'); await new Promise(r => setTimeout(r, 60_000)); continue; }
    try {
      const mkt = text(await callTool('get_market')) || {};
      const pulse = text(await callTool('get_pulse')) || {};
      const vix = pulse?.vix?.value ?? null;
      const j = loadPaper();
      const open = j.orders.filter(o => o.date === todayKey() && !o.graded && !o.exitPremium);
      await decideExits(open.map(o => ({ ...o })), mkt, vix);
      await decideEntry(mkt, vix, open.length);
    } catch (e) { log('loop error ' + String(e).slice(0, 100)); }
    await new Promise(r => setTimeout(r, 60_000));
  }
  const j = loadPaper();
  for (const o of j.orders) {
    if (o.date === todayKey() && !o.graded && !o.exitPremium) {
      const live = livePremium(o.symbol, o.strike, o.side);
      if (live != null) { o.exitPremium = live; log(`MTM close ${o.symbol} @ ${live}`); }
    }
  }
  savePaper(j);
  log('aiTrader end');
  mcp.kill();
  process.exit(0);
})();
