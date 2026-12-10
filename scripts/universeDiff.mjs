#!/usr/bin/env node
// universeDiff.mjs — daily F&O universe drift check (owner order 2026-12-10:
// "next kaise check krte rahoge kitne add kitne nahi").
// Proven source: NSE official fo_mktlots.csv. BSE names (SENSEX/BANKEX/
// SENSEX50/FOCIT) are never "removals" — the CSV is NSE-only.
// Usage: node scripts/universeDiff.mjs  → prints adds/removes; exit 1 if drift.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BSE_KEEP = new Set(['SENSEX', 'BANKEX', 'SENSEX50', 'FOCIT']);

const res = await fetch('https://nsearchives.nseindia.com/content/fo/fo_mktlots.csv', { headers: { 'User-Agent': 'Mozilla/5.0 (order-flow)' }, signal: AbortSignal.timeout(30_000) });
if (!res.ok) { console.error(`NSE fetch failed: HTTP ${res.status}`); process.exit(2); }
const csv = await res.text();
const official = new Set(csv.split('\n').slice(1).map(l => l.split(',')[1]?.trim()).filter(Boolean));

const latest = fs.readdirSync(path.join(ROOT, 'server', 'data', 'dhan')).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().at(-1);
const mine = new Set(fs.readdirSync(path.join(ROOT, 'server', 'data', 'dhan', latest, 'futures')).map(f => f.replace('.json', '')));

const adds = [...official].filter(s => !mine.has(s)).sort();
const removes = [...mine].filter(s => !official.has(s) && !BSE_KEEP.has(s)).sort();

console.log(`universeDiff ${latest}: NSE official ${official.size} · ours ${mine.size}`);
console.log(`ADD (${adds.length}): ${adds.join(', ') || '-'}`);
console.log(`REMOVE (${removes.length}): ${removes.join(', ') || '-'}  (BSE names SENSEX/BANKEX/SENSEX50/FOCIT excluded by design)`);
if (adds.length || removes.length) {
  fs.appendFileSync(path.join(ROOT, 'scripts', 'universe-drift.log'), `${new Date().toISOString()} adds=[${adds}] removes=[${removes}]\n`);
  process.exit(1);
}
