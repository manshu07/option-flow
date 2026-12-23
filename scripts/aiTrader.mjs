#!/usr/bin/env node
// aiTrader.mjs — the local-AI paper trader (owner 2026-12-23 "ha bana do, local ollama qwen").
// Architecture: this process is an MCP CLIENT (spawns scripts/mcpServer.mjs over stdio),
// pulls gated candidates via MCP tools, asks Ollama qwen3:1.7b for a strict-JSON
// decision, and places PAPER orders through the MCP place_paper_order tool.
// RAM guard: only qwen3:1.7b during market hours (measured: 4b thrashes on 8GB).
// launchd com.order-flow.aitrader runs this 09:14 weekdays; it exits after 15:20.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = process.env.OLLAMA_MODEL ?? 'qwen3:1.7b';
const LOG = path.join(ROOT, 'server', 'data', 'logs', 'aitrader.log');
const log = m => fs.appendFileSync(LOG, `[${new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(11, 19)} IST] ${m}\n`);
import fs from 'node:fs';
const POLL_MIN = 15;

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
    body: JSON.stringify({ model: MODEL, prompt: '/no_think ' + prompt, stream: false, options: { temperature: 0.2, num_predict: 500 } }),
  });
  const j = await r.json().catch(() => ({}));
  return String(j.response ?? '');
}
function parseOrders(raw) {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

async function tick(n) {
  log(`--- tick ${n} ---`);
  // RAW-DATA MODE (owner 2026-12-23 "wo khud decision le based data, hum sirf data provide krege"):
  // no gated candidates — give the model today's market data and let it decide freely.
  const mkt = text(await callTool('get_market')) || {};
  if (mkt.error) { log('market API fail — skip'); return; }
  const sers = mkt.series || [];
  const idx = {};
  for (const sym of ['NIFTY', 'BANKNIFTY', 'SENSEX']) {
    const it = sers.find(x => x.s === sym);
    if (it && it.sp && it.pc) idx[sym] = `${it.sp} (${((it.sp - it.pc) / it.pc * 100).toFixed(2)}%)`;
  }
  const movers = sers.filter(x => x.sp && x.pc && x.sp > 0)
    .map(x => ({ symbol: x.s, chgPct: +((x.sp - x.pc) / x.pc * 100).toFixed(2) }))
    .filter(x => Math.abs(x.chgPct) >= 0.8)
    .sort((a, b) => b.chgPct - a.chgPct);
  const ups = movers.slice(0, 10), downs = movers.slice(-10).reverse();
  const pulse = text(await callTool('get_pulse')) || {};
  const vix = (pulse && pulse.vix) ? pulse.vix.value : null;
  const prompt = `Aaj ka Indian market data (intraday):
INDIA VIX: ${vix}
NIFTY: ${idx.NIFTY ?? 'n/a'} | BANKNIFTY: ${idx.BANKNIFTY ?? 'n/a'} | SENSEX: ${idx.SENSEX ?? 'n/a'}
TOP GAINERS: ${JSON.stringify(ups)}
TOP LOSERS: ${JSON.stringify(downs)}

Tum ek cautious intraday options trader ho. Ye data dekh kar decide karo kaunse stock options (CE bullish pe, PE bearish pe) paper-trade karne hain. Rules: max 3 orders; sirf listed names me se; weak conviction ho to kam orders ya empty; CE = stock upar jayega, PE = niche jayega. Chanda nahi lagana ho to orders empty do.
Respond ONLY with JSON: {"orders":[{"symbol":"X","side":"CE","strike":123.4,"confidence":0.5,"reason":"one line"}]}
"strike" = jis stock ka option lena ho uski current price ke closest rounded number.`;
  const raw = await ollama(prompt);
  const parsed = parseOrders(raw);
  if (!parsed || !Array.isArray(parsed.orders)) { log(`qwen unparseable — skip (${raw.slice(0, 80)})`); return; }
  const orders = parsed.orders.slice(0, 3);
  if (!orders.length) { log('qwen: no orders today'); return; }
  for (const o of orders) {
    const sym = String(o.symbol ?? '').toUpperCase();
    const side = String(o.side ?? '').toUpperCase() === 'PE' ? 'PE' : 'CE';
    let strike = Number(o.strike);
    let entryPremium = Number(o.entryPremium ?? 0) || null;
    // resolve to a REAL listed strike + live captured premium
    try {
      const pr = text(await callTool('get_option_premium', { underlying: sym, side }));
      if (pr && pr.strike) { strike = pr.strike; entryPremium = (side === 'PE' ? pr.pe : pr.ce)?.at(-1)?.close ?? entryPremium; }
    } catch { /* keep model values */ }
    if (!strike || !entryPremium) { log(`${sym}: strike/premium resolve fail — skip`); continue; }
    await callTool('place_paper_order', { symbol: sym, side, strike, entryPremium, confidence: Number(o.confidence ?? 0.5), reason: String(o.reason ?? 'AI raw-data decision').slice(0, 200), model: MODEL });
    log(`PAPER ORDER: ${sym} ${strike}${side} @ ${entryPremium} (conf ${o.confidence ?? '?'})`);
  }
}

(async () => {
  log(`aiTrader start — model ${MODEL}`);
  let n = 0;
  if (process.env.AITRADER_SINGLE === '1') { try { await tick(++n); } catch (e) { log('tick error ' + String(e).slice(0, 100)); } log('single tick done'); mcp.kill(); process.exit(0); }
  while (true) {
    const ist = new Date(Date.now() + 5.5 * 3600_000);
    const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    if (mins < 555 || mins > 920) { log('outside market window — exit'); break; }
    try { await tick(++n); } catch (e) { log('tick error ' + String(e).slice(0, 100)); }
    await new Promise(r => setTimeout(r, POLL_MIN * 60 * 1000));
  }
  log('aiTrader end');
  mcp.kill();
  process.exit(0);
})();
