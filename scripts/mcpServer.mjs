#!/usr/bin/env node
// mcpServer.mjs — minimal stdio MCP server exposing order-flow data as tools.
// No dependencies: speaks JSON-RPC 2.0 over stdio. Read tools proxy the live
// server (127.0.0.1:8787); the single write tool appends a PAPER order to
// server/data/paper-trades.json (never a live order).
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAPER = path.join(ROOT, 'server', 'data', 'paper-trades.json');
const API = 'http://127.0.0.1:8787';

async function api(p) {
  try {
    const r = await fetch(API + p, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) return { error: r.status };
    return await r.json();
  } catch (e) { return { error: String(e).slice(0, 80) }; }
}
function placePaper(order) {
  // Owner rules 2026-12-23: min RR 1:1 (target 1:2) + SL/TGT required.
  const entry = Number(order.entryPremium) || null;
  const sl = Number(order.sl) || null;
  const tgt = Number(order.tgt) || null;
  if (!entry || !sl || !tgt) return { placed: false, reason: 'entry/sl/tgt required — RR 1:1/1:2 ke bina order reject (owner rule)' };
  const riskPts = Math.abs(entry - sl);
  const rr = riskPts > 0 ? Math.abs(tgt - entry) / riskPts : 0;
  if (rr < 1.0) return { placed: false, reason: `RR ${rr.toFixed(2)} < 1.0 — REJECT (owner rule: minim 1:1, target 1:2)` };
  const j = (() => { try { return JSON.parse(fs.readFileSync(PAPER, 'utf8')); } catch { return { orders: [] }; } })();
  const rec = {
    ts: Date.now(),
    date: new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10),
    symbol: order.symbol, side: order.side, strike: order.strike,
    entryPremium: entry, sl, tgt,
    rr: Math.round(rr * 100) / 100,
    qty: Number(order.qty) || 1,
    confidence: order.confidence ?? null,
    reason: String(order.reason ?? '').slice(0, 300),
    model: order.model ?? 'qwen3',
    graded: false,
  };
  j.orders = (j.orders || []).filter(o => !(o.date === rec.date && o.symbol === rec.symbol && o.side === rec.side));
  j.orders.push(rec);
  fs.writeFileSync(PAPER, JSON.stringify(j, null, 1));
  return { placed: true, order: rec };
}

const TOOLS = [
  { name: 'get_market', description: 'Full board snapshot: 235 series with live spot prices. Use for NIFTY/SENSEX/stock spot + day change.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_pulse', description: 'Pulse contracts (option flow signals) + India VIX + up/down counts. The intraday option-flow view.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_strikes', description: 'Strike-flow profile for one underlying (per-strike flow data, minute count). Arg: underlying (e.g. NIFTY, SENSEX, TECHM).', inputSchema: { type: 'object', properties: { underlying: { type: 'string' } }, required: ['underlying'], additionalProperties: false } },
  { name: 'get_option_premium', description: 'Combined CE/PE premium curve + VWAP four-read verdict for one underlying ATM (args: underlying, side CE|PE).', inputSchema: { type: 'object', properties: { underlying: { type: 'string' }, side: { type: 'string', enum: ['CE', 'PE'] } }, required: ['underlying', 'side'], additionalProperties: false } },
  { name: 'get_cards', description: 'Observation cards with outcomes: entry/SL/TGT, MFE%, result per card. Arg optional: date (YYYY-MM-DD), default today.', inputSchema: { type: 'object', properties: { date: { type: 'string' } }, additionalProperties: false } },
  { name: 'get_scan', description: "Today's morning-scan fires + dropped candidates (the gated watchlist).", inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_candidates', description: 'GATED trade candidates for paper trading: today scan fires with OI conviction + live four-read verdicts. THIS is the candidate pool the AI trades from.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'place_paper_order', description: 'Place a PAPER trade (simulated, never live). REQUIRES sl + tgt — RR must be >= 1:1 (owner rule; target 1:2). Args: symbol, side (CE|PE), strike, entryPremium, sl, tgt, confidence, reason.', inputSchema: { type: 'object', properties: { symbol: { type: 'string' }, side: { type: 'string', enum: ['CE', 'PE'] }, strike: { type: 'number' }, entryPremium: { type: 'number' }, sl: { type: 'number' }, tgt: { type: 'number' }, confidence: { type: 'number' }, reason: { type: 'string' } }, required: ['symbol', 'side', 'strike', 'entryPremium', 'sl', 'tgt'], additionalProperties: false } },
];

async function callTool(name, args = {}) {
  switch (name) {
    case 'get_market': return api('/api/market');
    case 'get_pulse': return api('/api/pulse');
    case 'get_strikes': return api(`/api/strikes/${encodeURIComponent(args.underlying)}?date=${new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)}`);
    case 'get_option_premium': return api(`/api/option-premium/${encodeURIComponent(args.underlying)}/ATM/${args.side === 'PE' ? 'PE' : 'CE'}`);
    case 'get_cards': {
      const d = args.date ?? new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
      const obs = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'data', 'observations.json'), 'utf8'));
      return { cards: (obs.cards || []).filter(c => String(c.date).startsWith(d)) };
    }
    case 'get_scan': {
      const d = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
      try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'data', 'morning-scan', `${d}.json`), 'utf8')); }
      catch { return { fires: [], dropped: [], note: 'no scan today' }; }
    }
    case 'get_candidates': {
      const d = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
      let scan = { fires: [], dropped: [] };
      try { scan = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'data', 'morning-scan', `${d}.json`), 'utf8')); } catch { /* none */ }
      const pulse = await api('/api/pulse');
      const out = [];
      for (const f of scan.fires || []) {
        const isCE = f.side === 'long';
        const side = isCE ? 'CE' : 'PE';
        let fourRead = null;
        try {
          const pr = await api(`/api/option-premium/${encodeURIComponent(f.symbol)}/ATM/${side}`);
          fourRead = (pr.vwap || {}).verdict ?? null;
        } catch { /* leave null */ }
        out.push({ symbol: f.symbol, side, entry: f.entry, oiConviction: f.oi, fourRead });
      }
      return { vix: (pulse && pulse.vix) ? pulse.vix.value : null, niftySide: scan.niftySide ?? null, candidates: out, dropped: (scan.dropped || []).map(x => x.symbol) };
    }
    case 'place_paper_order': return placePaper(args);
    default: return { error: `unknown tool ${name}` };
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    handle(msg).then(resp => { if (resp) process.stdout.write(JSON.stringify(resp) + '\n'); });
  }
});
async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'order-flow-mcp', version: '1.0.0' } } };
  if (method === 'notifications/initialized') return null;
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (method === 'tools/call') {
    try {
      const r = await callTool(params.name, params.arguments ?? {});
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(r).slice(0, 60000) }] } };
    } catch (e) {
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'error: ' + String(e).slice(0, 200) }], isError: true } };
    }
  }
  if (id !== undefined) return { jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } };
  return null;
}
