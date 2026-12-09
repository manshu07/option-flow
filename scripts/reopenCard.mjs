#!/usr/bin/env node
// reopenCard.mjs — the ONLY way to reopen a closed observation card.
// Owner ruling 2026-12-09: reopen requires (1) SL premium never hit,
// (2) per-stock DNA re-level — pre-close levels are never restored.
// Usage: node scripts/reopenCard.mjs LAURUSLABS 2026-12-09 [--write]
//   default is DRY-RUN; --write backs up the store and applies.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reopenDecision, applyReopen } from '../server/reopenGuard.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const obsPath = path.join(root, 'server', 'data', 'observations.json');
const [symbol, date, flag] = process.argv.slice(2);
if (!symbol || !date) {
  console.error('Usage: node scripts/reopenCard.mjs <SYMBOL> <YYYY-MM-DD> [--write]');
  process.exit(2);
}

const store = JSON.parse(fs.readFileSync(obsPath, 'utf8'));
const cards = store.cards || store;
const idx = cards.findIndex(c => c && c.symbol === symbol && String(c.id).includes(date));
if (idx < 0) {
  console.error(`FAIL: no card for ${symbol} on ${date}`);
  process.exit(1);
}
const card = cards[idx];
const decision = reopenDecision(card, { now: Date.now(), daysHeld: 1 });
console.log(`card: ${card.id}`);
console.log(`outcome: ${JSON.stringify(card.outcome)}`);
console.log(`decision: ${decision.allow ? 'ALLOW' : 'REFUSE'} — ${decision.reason}`);
if (decision.allow) {
  console.log(`new levels: ${JSON.stringify(decision.levels)}  rr 1:${decision.rr}${decision.rrLow ? '  (rrLow flag)' : ''}`);
}
if (flag !== '--write') {
  console.log('dry-run only — pass --write to apply (auto-backup first)');
  process.exit(decision.allow ? 0 : 1);
}
if (!decision.allow) {
  console.error('REFUSED — reopen impossible under the reopenGuard policy');
  process.exit(1);
}

const backup = obsPath.replace(/\.json$/, `-backup-reopen-${Date.now()}.json`);
fs.copyFileSync(obsPath, backup);
applyReopen(card, decision, { at: Date.now(), reason: `owner-ordered reopen (${symbol} ${date}) via reopenCard.mjs` });
fs.writeFileSync(obsPath, JSON.stringify(store, null, 1));
console.log(`APPLIED. backup: ${path.basename(backup)}`);
console.log('NOW RESTART so the live server loads this file: launchctl kickstart -k gui/$(id -u)/com.order-flow.dev');
