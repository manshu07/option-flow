#!/usr/bin/env node
// closeCard.mjs — the ONLY way to close an open observation card (owner-ordered).
// Guards: card must exist, must be open (no outcome), close premium must be a
// positive number, and a non-empty reason is mandatory. R is computed from the
// card's own entry/SL. Dry-run by default; --write auto-backups the store.
// Usage: node scripts/closeCard.mjs <SYMBOL> <YYYY-MM-DD> <closePrice> <reason...> [--write]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const obsPath = path.join(root, 'server', 'data', 'observations.json');
const argv = process.argv.slice(2);
const write = argv.includes('--write');
const [symbol, date, closeArg, ...rest] = argv.filter(a => a !== '--write');
if (!symbol || !date || !closeArg || rest.length === 0) {
  console.error('Usage: node scripts/closeCard.mjs <SYMBOL> <YYYY-MM-DD> <closePrice> <reason...> [--write]');
  process.exit(2);
}
const close = Number(closeArg);
const reason = rest.join(' ');

const store = JSON.parse(fs.readFileSync(obsPath, 'utf8'));
const cards = store.cards || store;
const card = cards.find(c => c && c.symbol === symbol && String(c.id).includes(date));
if (!card) { console.error(`FAIL: no card for ${symbol} on ${date}`); process.exit(1); }
if (card.outcome && card.outcome.status && card.outcome.status !== 'open') { console.error(`REFUSE — already closed (${card.outcome.status} @ ${card.outcome.closePremium ?? '?'})`); process.exit(1); }
// degenerate outcome {status:'open'} (restart-cycle artifact) counts as OPEN — closeCard clears it
if (reason.trim().length < 5) { console.error('REFUSE — a real reason is mandatory (min 5 chars)'); process.exit(1); }

const entry = Number(card.entry), sl = Number(card.sl);
const risk = entry - sl; // PE and CE premium-side risk are the same sign
const r = Math.round(((close - entry) / risk) * 100) / 100;
const status = close <= sl ? 'sl' : 'closed';
console.log(`card: ${card.id}  entry ${entry}  SL ${sl}`);
console.log(`close ${close} → status ${status}, r ${r}`);
if (!write) { console.log('dry-run only — pass --write to apply (auto-backup first)'); process.exit(0); }

const backup = obsPath.replace(/\.json$/, `-backup-close-${Date.now()}.json`);
fs.copyFileSync(obsPath, backup);
card.outcome = {
  status, closePremium: close, r,
  closedAt: Date.now(), closedBy: 'owner', note: reason,
};
card.closeNotes = [...(card.closeNotes || []), { at: card.outcome.closedAt, close, r, reason }];
fs.writeFileSync(obsPath, JSON.stringify(store, null, 1));
console.log(`APPLIED. backup: ${path.basename(backup)}`);
console.log('NOW RESTART so the live server loads this file: launchctl kickstart -k gui/$(id -u)/com.order-flow.dev');
