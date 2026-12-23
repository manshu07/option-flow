#!/usr/bin/env node
// gradePaper.mjs — EOD grader for paper trades (launchd 15:26 weekdays).
// For each ungraded order of today: entry premium (recorded at place time) vs
// the last captured ATM premium for that strike/side (premium-strikes store).
// Result: win if premium closed above entry (both CE and PE semantics: PE entry
// recorded on the adverse side — graded on PE premium itself, symmetric).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAPER = path.join(ROOT, 'server', 'data', 'paper-trades.json');
const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const j = (() => { try { return JSON.parse(fs.readFileSync(PAPER, 'utf8')); } catch { return { orders: [] }; } })();
let changed = false;
for (const o of j.orders || []) {
  if (o.graded || o.date !== today || !o.entryPremium) continue;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'data', 'dhan', today, 'premium-strikes', `${o.symbol}.json`), 'utf8'));
    const e = s[String(o.strike)];
    if (!e) continue;
    const curve = o.side === 'PE' ? e.pe : e.ce;
    const last = curve?.at(-1)?.close;
    if (!Number.isFinite(last)) continue;
    const pnlPct = (last - o.entryPremium) / o.entryPremium * 100;
    o.exitPremium = last;
    o.result = pnlPct >= 0 ? 'win' : 'loss';
    o.pnlPct = Math.round(pnlPct * 10) / 10;
    o.graded = true;
    changed = true;
    console.log(`${o.symbol} ${o.strike}${o.side} entry ${o.entryPremium} → exit ${last} = ${o.result} (${o.pnlPct}%)`);
  } catch (e) { console.log(`${o.symbol}: ${String(e).slice(0, 60)}`); }
}
if (changed) fs.writeFileSync(PAPER, JSON.stringify(j, null, 1));
const wins = (j.orders || []).filter(o => o.graded && o.result === 'win').length;
const total = (j.orders || []).filter(o => o.graded).length;
console.log(`graded today: ${total} | wins ${wins}`);
