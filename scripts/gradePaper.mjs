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
    // R-multiple vs planned SL (owner rule context: RR 1:1 min, target 1:2)
    if (Number.isFinite(o.sl) && Number.isFinite(o.entryPremium) && o.entryPremium !== o.sl) {
      o.rMultiple = Math.round(((last - o.entryPremium) / Math.abs(o.entryPremium - o.sl)) * 100) / 100;
    }
    // fund realized PnL (qty-based)
    const qty = Number(o.qty) || 1;
    const fundFile = path.join(ROOT, 'server', 'data', 'paper-fund.json');
    let fund = { fund: 1_000_000, realized: 0, openCapital: 0, balance: 1_000_000 };
    try { fund = JSON.parse(fs.readFileSync(fundFile, 'utf8')); } catch { /* default */ }
    const pnlRs = (last - o.entryPremium) * qty;
    fund.realized = Math.round(((fund.realized ?? 0) + pnlRs) * 100) / 100;
    fund.openCapital = Math.max(0, (fund.openCapital ?? 0) - (Number(o.capital) || 0));
    fund.balance = fund.fund + (fund.realized ?? 0) - (fund.openCapital ?? 0);
    fs.writeFileSync(fundFile, JSON.stringify(fund, null, 1));
    // AI lesson on losses (owner: apni bhul se sikhna chaiye)
    if (o.result === 'loss') {
      try {
        const env = Object.fromEntries(fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n').filter(l => l.includes('=') && !l.trim().startsWith('#')).map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^"|"$/g, '')]; }));
        const rr = o.rr != null ? o.rr : '?';
        const lp = `POST-TRADE DEBRIEF — ye paper trade LOSS hua:
PLAN: ${o.symbol} ${o.strike}${o.side} | entry ${o.entryPremium} | SL ${o.sl} | TGT ${o.tgt} | RR ${rr} | thesis: "${o.reason}" | invalidation: "${o.invalidation ?? 'n/a'}"
OUTCOME: exit ${last} (${o.pnlPct}%) | entry-reason ke against kya hua wo khud analyze karo
DEBRIEF karo: (1) plan vs outcome ka fark kya tha (2) entry ke waqt kya miss kiya (3) agli baar SAME setup me kya 1 cheez change karoge. Sab kuch milake sirf EK line Hinglish lesson do.`;
        const lr = await fetch('http://127.0.0.1:11434/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: process.env.OLLAMA_MODEL ?? 'qwen3:1.7b', prompt: '/no_think ' + lp, stream: false, options: { temperature: 0.3, num_predict: 120 } }) });
        const lj = await lr.json().catch(() => ({}));
        const lesson = String(lj.response ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim().slice(0, 200);
        o.aiLesson = lesson || null;
        const lFile = path.join(ROOT, 'server', 'data', 'paper-lessons.json');
        let lj2 = { lessons: [] };
        try { lj2 = JSON.parse(fs.readFileSync(lFile, 'utf8')); } catch { lj2 = { lessons: [] }; }
        lj2.lessons.push({ ts: new Date().toISOString().slice(0, 16), symbol: o.symbol, pnlPct: o.pnlPct, entryReason: o.reason, lesson });
        fs.writeFileSync(lFile, JSON.stringify(lj2, null, 1));
        console.log(`  AI lesson: ${lesson.slice(0, 100)}`);
      } catch (e) { console.log('lesson gen skip:', String(e).slice(0, 40)); }
    }
    console.log(`${o.symbol} ${o.strike}${o.side} entry ${o.entryPremium} → exit ${last} = ${o.result} (${o.pnlPct}%)${o.rMultiple != null ? ' | R ' + o.rMultiple : ''} | fund realized now ${fund.realized}`);
  } catch (e) { console.log(`${o.symbol}: ${String(e).slice(0, 60)}`); }
}
if (changed) fs.writeFileSync(PAPER, JSON.stringify(j, null, 1));
const wins = (j.orders || []).filter(o => o.graded && o.result === 'win').length;
const total = (j.orders || []).filter(o => o.graded).length;
console.log(`graded today: ${total} | wins ${wins}`);
