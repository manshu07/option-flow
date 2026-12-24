#!/usr/bin/env node
// aitraderDashboard.mjs — SSR dashboard (port 8790, KeepAlive).
// v2 GOD MODE (owner 2026-12-24): server-side render — the browser gets the
// FULL table embedded, no client fetch, no JS — the client-render failure
// class ("kuch nahi dikha") is now impossible. Meta-refresh 30s keeps it live.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8790;
const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

function buildData(mkt) {
  const d = today();
  const paper = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'data', 'paper-trades.json'), 'utf8')); } catch { return { orders: [] }; } })();
  const boardSpots = {};
  for (const it of (mkt.series || [])) boardSpots[it.s] = it.sp;
  const yest = new Date(Date.now() + 5.5 * 3600_000 - 86400000).toISOString().slice(0, 10);
const orders = (paper.orders || [])
    .filter(o => o.date === d || o.date === yest || o.graded)
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))
    .map(o => {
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
      const exit = o.exitPremium ?? live;
      const pnlPct = (exit != null && o.entryPremium) ? Math.round((exit - o.entryPremium) / o.entryPremium * 1000) / 10 : null;
      const state = o.exitPremium != null ? (o.result === 'win' ? 'WIN' : 'LOSS') : 'OPEN';
      return { ...o, live, exitPremium: exit, pnlPct, state };
    });
  return orders;
}

function render(orders, health) {
  const open = orders.filter(o => o.state === 'OPEN');
  const graded = orders.filter(o => o.state !== 'OPEN');
  const wins = graded.filter(o => o.state === 'WIN').length;
  const netClosed = graded.reduce((a, o) => a + (o.pnlPct || 0), 0);
  const openPnl = open.reduce((a, o) => a + (o.pnlPct || 0), 0);
  const rows = orders.map(o => `<tr><td>${o.date}</td><td><b>${o.symbol}</b></td><td>${o.strike ?? ''} ${o.side}</td><td>${o.entryPremium ?? ''}</td><td>${o.exitPremium ?? o.live ?? '—'}</td><td class="${(o.pnlPct ?? 0) >= 0 ? 'win' : 'loss'}">${o.pnlPct != null ? (o.pnlPct >= 0 ? '+' : '') + o.pnlPct + '%' : '—'}</td><td>${o.state}</td></tr>`).join('') || '<tr><td colspan="7" style="padding:16px;color:#7d8590">AI ने आज trade नहीं किया (weak tape पर खुद skip करता है)</td></tr>';
  const feedLine = health ? `${health.feed.connections}/5 flowing:${health.feed.flowing}` : 'health n/a';
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="30"><title>AI Trader — Live</title><style>
* { margin:0; padding:0; box-sizing:border-box; font-family: ui-monospace, 'SF Mono', Menlo, monospace; }
body { background:#0a0e14; color:#d7dce3; padding:24px; }
h1 { font-size:20px; color:#7ee787; margin-bottom:2px; }
.sub { color:#7d8590; font-size:12px; margin-bottom:20px; }
h2 { font-size:13px; color:#7d8590; text-transform:uppercase; letter-spacing:1px; margin:18px 0 8px; }
.grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:14px; margin-bottom:20px; }
.stat { background:#11161d; border:1px solid #21262d; border-radius:10px; padding:14px 16px; }
.stat .k { font-size:11px; color:#7d8590; text-transform:uppercase; }
.stat .v { font-size:22px; font-weight:700; margin-top:6px; }
.green { color:#7ee787 } .red { color:#ff7b72 } .amber { color:#e3b341 } .white { color:#e6edf3 }
table { width:100%; border-collapse:collapse; background:#11161d; border:1px solid #21262d; border-radius:10px; overflow:hidden; }
th { text-align:left; font-size:11px; color:#7d8590; text-transform:uppercase; padding:10px 12px; border-bottom:1px solid #21262d; }
td { padding:10px 12px; font-size:13px; border-bottom:1px solid #161b22; }
.win { color:#7ee787; font-weight:700 } .loss { color:#ff7b72; font-weight:700 }
a { color:#58a6ff; text-decoration:none }
</style></head><body>
<h1>🤖 AI TRADER — LIVE PAPER BOOK</h1>
<div class="sub">qwen3:1.7b · autonomous continuous · SSR (no-JS, meta-refresh 30s) · <a href="http://127.0.0.1:8787">main board</a> · <a href="http://127.0.0.1:8790/data">raw JSON</a></div>
<div class="grid">
<div class="stat"><div class="k">OPEN POSITIONS</div><div class="v amber">${open.length}</div></div>
<div class="stat"><div class="k">GRADED TRADES</div><div class="v white">${graded.length}</div></div>
<div class="stat"><div class="k">WIN RATE</div><div class="v ${graded.length && wins >= graded.length / 2 ? 'green' : 'red'}">${graded.length ? Math.round(wins / graded.length * 100) + '%' : '—'}</div></div>
<div class="stat"><div class="k">CLOSED P&amp;L</div><div class="v ${netClosed >= 0 ? 'green' : 'red'}">${netClosed.toFixed(1)}%</div></div>
<div class="stat"><div class="k">OPEN P&amp;L</div><div class="v ${openPnl >= 0 ? 'green' : 'red'}">${openPnl.toFixed(1)}%</div></div>
<div class="stat"><div class="k">FEEDS</div><div class="v ${health && health.feed.flowing ? 'green' : 'red'}">${feedLine}</div></div>
</div>
<h2>POSITIONS &amp; TRADES</h2>
<table><thead><tr><th>Date</th><th>Symbol</th><th>Strike/Side</th><th>Entry</th><th>Current/Exit</th><th>PnL %</th><th>State</th></tr></thead><tbody>${rows}</tbody></table>
<div class="sub" style="margin-top:16px">rendered ${new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(11, 19)} IST · auto-refresh 30s</div>
</body></html>`;
}

const server = http.createServer(async (req, res) => {
  let health = null;
  try { health = await (await fetch('http://127.0.0.1:8787/api/health', { signal: AbortSignal.timeout(4000) })).json(); } catch { health = null; }
  let mkt = null;
  try { mkt = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'data', 'dhan', today(), 'latest.json'), 'utf8')); } catch { try { mkt = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'data', 'dhan/latest.json'), 'utf8')); } catch { mkt = null; } }
  const orders = buildData(mkt);
  if (req.url === '/data') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ orders })); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(render(orders, health));
});
server.listen(PORT, '127.0.0.1', () => console.log(`AI trader SSR dashboard on http://127.0.0.1:${PORT}`));
