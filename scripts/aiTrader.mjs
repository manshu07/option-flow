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
    body: JSON.stringify({ model: MODEL, prompt, stream: false, format: 'json', options: { temperature: 0.2, num_predict: 300 } }),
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
  const candRes = text(await callTool('get_candidates'));
  const cands = (candRes && candRes.candidates) || [];
  if (!cands.length) { log('no candidates — skip'); return; }
  const compact = cands.map(c => ({ symbol: c.symbol, side: c.side, oiConviction: c.oiConviction, fourRead: c.fourRead }));
  const prompt = `You are a cautious intraday options trader on Indian index/stock options. Given candidates (already filtered by OI-conviction scanners) and a four-read VWAP verdict per candidate, decide which (if any) to PAPER-trade today. Rules: max 2 orders total; only CE for bullish, PE for bearish; if a four-read verdict is 'mixed' or 'chop-wait', SKIP that candidate; if unsure, return empty orders. Respond ONLY with JSON: {"orders":[{"symbol":"X","side":"CE","confidence":0.0-1.0,"reason":"one line"}]}\nCANDIDATES: ${JSON.stringify(compact)}\nVIX: ${candRes.vix}`;
  const raw = await ollama(prompt);
  const parsed = parseOrders(raw);
  if (!parsed || !Array.isArray(parsed.orders)) { log(`qwen response unparseable — skip (${raw.slice(0, 80)})`); return; }
  const orders = parsed.orders.slice(0, 2);
  if (!orders.length) { log('qwen: no orders (skip day)'); return; }
  for (const o of orders) {
    const base = cands.find(c => c.symbol === o.symbol);
    if (!base) { log(`${o.symbol}: candidate se match nahi hua — skip`); continue; }
    // CODE-ENFORCED four-read gate (owner rule — the 1.7b model ignores 'skip mixed'):
    // CE only on trend-supported, PE only on down-supported. Everything else skips.
    const wantCE = String(o.side).toUpperCase() === 'CE';
    const okRead = wantCE ? base.fourRead === 'trend-supported' : base.fourRead === 'down-supported';
    if (!okRead) { log(`${o.symbol}: fourRead '${base.fourRead}' vs ${wantCE ? 'CE' : 'PE'} — GATE SKIP`); continue; }
    const side = String(o.side ?? base.side).toUpperCase() === 'PE' ? 'PE' : 'CE';
    let entryPremium = null;
    try {
      const pr = text(await callTool('get_option_premium', { underlying: base.symbol, side }));
      const atmStrike = pr.strike;
      const curve = side === 'PE' ? pr.pe : pr.ce;
      entryPremium = curve?.at(-1)?.close ?? null;
      await callTool('place_paper_order', { symbol: base.symbol, side, strike: atmStrike, entryPremium, confidence: Number(o.confidence ?? 0.5), reason: String(o.reason ?? '').slice(0, 200), model: MODEL });
      log(`PAPER ORDER: ${base.symbol} ${atmStrike}${side} @ ${entryPremium} (${String(o.reason ?? '').slice(0, 60)})`);
    } catch (e) { log(`${o.symbol}: order error ${String(e).slice(0, 60)}`); }
  }
}

(async () => {
  log(`aiTrader start — model ${MODEL}`);
  let n = 0;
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
