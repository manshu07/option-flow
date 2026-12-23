#!/usr/bin/env node
// aitraderDashboard.mjs — fancy live dashboard for the AI paper trader (port 8790).
// Reads paper-trades.json + aitrader.log + premium-strikes + /api/health fresh
// per request. Read-only; never touches the live order-flow server.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8790;

function json(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
async function data() {
  const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  const paper = json(path.join(ROOT, 'server', 'data', 'paper-trades.json')) || { orders: [] };
  const orders = (paper.orders || []).filter(o => o.date === today || o.graded);
  const logLines = (() => { try { return fs.readFileSync(path.join(ROOT, 'server', 'data', 'logs', 'aitrader.log'), 'utf8').split('\n').slice(-60).reverse(); } catch { return []; } })();
  // live premiums per position (mcx-fut = board spot; options = per-strike store)
  let boardSpots = {};
  try {
    const b = await (await fetch('http://127.0.0.1:8787/api/market', { signal: AbortSignal.timeout(5000) })).json();
    for (const it of b.series || []) boardSpots[it.s] = it.sp;
  } catch { /* board down */ }
  const positions = orders.map(o => {
    let live = null;
    if (o.kind === 'mcx-fut') live = boardSpots[o.symbol] ?? null;
    else {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'data', 'dhan', o.date, 'premium-strikes', `${o.symbol}.json`), 'utf8'));
        const e = s[String(o.strike)];
        const curve = o.side === 'PE' ? e?.pe : e?.ce;
        live = curve?.at(-1)?.close ?? null;
      } catch { /* none */ }
    }
    const storedExit = o.exitPremium != null; // closed in the STORE = truly exited
    const exit = o.exitPremium ?? live;
    const pnlPct = (exit != null && o.entryPremium) ? Math.round((exit - o.entryPremium) / o.entryPremium * 1000) / 10 : null;
    return { ...o, live, exitPremium: exit, pnlPct, state: storedExit && o.exitPremium != null ? 'closed' : 'open' };
  });
  let health = null;
  return { today, orders: positions, logLines, health };
}
async function healthAsync() {
  try {
    const r = await fetch('http://127.0.0.1:8787/api/health', { signal: AbortSignal.timeout(4000) });
    return await r.json();
  } catch { return null; }
}

const HTML = `<!doctype html>
<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="30">
<title>AI Trader — Live</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; font-family: ui-monospace, 'SF Mono', Menlo, monospace; }
  body { background:#0a0e14; color:#d7dce3; padding:24px; }
  h1 { font-size:20px; letter-spacing:1px; color:#7ee787; margin-bottom:2px; }
  .sub { color:#7d8590; font-size:12px; margin-bottom:20px; }
  .grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap:14px; margin-bottom:24px; }
  .stat { background:#11161d; border:1px solid #21262d; border-radius:10px; padding:14px 16px; }
  .stat .k { font-size:11px; color:#7d8590; text-transform:uppercase; letter-spacing:1px; }
  .stat .v { font-size:22px; font-weight:700; margin-top:6px; }
  .green { color:#7ee787 } .red { color:#ff7b72 } .amber { color:#e3b341 } .white { color:#e6edf3 }
  table { width:100%; border-collapse:collapse; background:#11161d; border:1px solid #21262d; border-radius:10px; overflow:hidden; margin-bottom:24px; }
  th { text-align:left; font-size:11px; color:#7d8590; text-transform:uppercase; padding:10px 12px; border-bottom:1px solid #21262d; letter-spacing:1px; }
  td { padding:10px 12px; font-size:13px; border-bottom:1px solid #161b22; }
  tr:last-child td { border-bottom:none; }
  .win { color:#7ee787; font-weight:700 } .loss { color:#ff7b72; font-weight:700 }
  .log { background:#0d1117; border:1px solid #21262d; border-radius:10px; padding:14px 16px; max-height:340px; overflow-y:auto; }
  .log div { font-size:12px; padding:2px 0; color:#8b949e; }
  .log .entry { color:#7ee787 } .log .exit { color:#ff7b72 } .log .hold { color:#e3b341 }
  h2 { font-size:13px; color:#7d8590; text-transform:uppercase; letter-spacing:1px; margin:18px 0 8px; }
  a { color:#58a6ff; text-decoration:none }
</style></head>
<body>
<h1>🤖 AI TRADER — LIVE PAPER BOOK</h1>
<div class="sub">qwen3:1.7b · autonomous · paper-only · auto-refresh 30s · <a href="http://127.0.0.1:8787">main board →</a></div>
<div class="grid" id="stats"></div>
<h2>Positions & Trades</h2>
<table><thead><tr><th>Date</th><th>Symbol</th><th>Strike/Side</th><th>Entry</th><th>Current/Exit</th><th>PnL %</th><th>State</th></tr></thead><tbody id="pos"></tbody></table>
<h2>AI Decision Log</h2>
<div class="log" id="log"></div>
<script>
async function load() {
  let d;
  try {
    const r = await fetch('/data');
    const t = await r.text();
    d = JSON.parse(t);
    document.getElementById('log').innerHTML = '<div style="color:#58a6ff">/data ' + r.status + ' len ' + t.length + ' | orders ' + (d.orders||[]).length + '</div>' + document.getElementById('log').innerHTML;
  } catch (e) {
    document.getElementById('log').innerHTML = '<div style="color:red">LOAD ERROR: ' + String(e).slice(0, 200) + '</div>';
    return;
  }
  const orders = d.orders || [];
  const open = orders.filter(o => o.state === 'open');
  const graded = orders.filter(o => o.graded);
  const wins = graded.filter(o => o.result === 'win').length;
  const netPnl = graded.reduce((a, o) => a + (o.pnlPct || 0), 0);
  const openPnl = open.reduce((a, o) => a + ((o.pnlPct != null) ? o.pnlPct : 0), 0);
  document.getElementById('stats').innerHTML = [
    ['AI Model', 'qwen3:1.7b', 'white'],
    ['Open Positions', open.length, 'amber'],
    ['Graded Trades', graded.length, 'white'],
    ['Win Rate', graded.length ? Math.round(wins/graded.length*100) + '%' : '—', graded.length && wins >= graded.length/2 ? 'green' : 'red'],
    ['Closed P&L', netPnl.toFixed(1) + '%', netPnl >= 0 ? 'green' : 'red'],
    ['Open P&L', openPnl.toFixed(1) + '%', openPnl >= 0 ? 'green' : 'red'],
  ].map(([k, v, c]) => \`<div class="stat"><div class="k">\${k}</div><div class="v \${c}">\${v}</div></div>\`).join('');
  document.getElementById('pos').innerHTML = orders.length ? orders.map(o => {
    const pnl = o.pnlPct != null ? (o.pnlPct >= 0 ? '+' : '') + o.pnlPct + '%' : '—';
    const cls = o.pnlPct == null ? 'white' : (o.pnlPct >= 0 ? 'win' : 'loss');
    const state = o.state === 'open' ? '⚡ OPEN' : (o.result === 'win' ? '🏆 ' + o.result.toUpperCase() : '🛑 ' + o.result.toUpperCase());
    return \`<tr><td>\${o.date}</td><td><b>\${o.symbol}</b></td><td>\${o.strike != null ? o.strike : ''} \${o.side}</td><td>\${o.entryPremium}</td><td>\${o.exitPremium ?? o.live ?? '—'}</td><td class="\${cls}">\${pnl}</td><td>\${state}</td></tr>\`;
  }).join('') : '<tr><td colspan="7" style="color:#7d8590">AI ने आज trade नहीं किया — weak tape पर खुद skip किया</td></tr>';
  document.getElementById('log').innerHTML = (d.logLines || []).map(l => {
    const cls = l.includes('ENTRY') ? 'entry' : (l.includes('EXIT') ? 'exit' : (l.includes('HOLD') ? 'hold' : ''));
    return \`<div class="\${cls}">\${l}</div>\`;
  }).join('');
}
load(); setInterval(load, 30000);
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  if (req.url === '/data') {
    const h = await healthAsync();
    const d = await data();
    d.healthFeeds = h?.feed?.connections ?? null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(d));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(HTML);
});
server.listen(PORT, '127.0.0.1', () => console.log(`AI trader dashboard on http://127.0.0.1:${PORT}`));
