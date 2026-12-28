import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const FUND = path.join(ROOT, 'server', 'data', 'paper-fund.json');
const RR_MIN = 1.0;
const RISK_PCT = 2;

// replicate decideEntry EXACTLY for INOXWIND with the model's zero placeholders
const o = { symbol: 'INOXWIND', side: 'CE', strike: 0, entryPremium: 0, sl: 0, tgt: 0 };
const mktSpot = Number(process.env.SIM_SPOT || 320);

const sym = String(o.symbol ?? '').toUpperCase();
let strike = Number(o.strike) || Math.round(mktSpot / 10) * 10;
console.log('model strike:', strike);
let snapped = false;
try {
  const ps = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/data/dhan', today, 'premium-strikes', `${sym}.json`), 'utf8'));
  const near = Object.keys(ps).map(Number).filter(k => Math.abs(k - strike) <= Math.max(20, strike * 0.03));
  console.log('near strikes:', near);
  if (near.length) { strike = near.sort((a, b) => Math.abs(a - strike) - Math.abs(b - strike))[0]; snapped = true; }
} catch (e) { console.log('snap catch:', String(e).slice(0, 60)); }
console.log('snapped:', snapped, '→ strike', strike);
if (!snapped) { console.log('RESULT: REJECT (no snap)'); process.exit(0); }

const ps = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/data/dhan', today, 'premium-strikes', `${sym}.json`), 'utf8'));
const e = ps[String(strike)];
const curve = o.side === 'PE' ? e?.pe : e?.ce;
const live = curve?.at(-1)?.close ?? null;
console.log('live premium:', live);
const entry = live ?? (Number(o.entryPremium) || null);
console.log('entry:', entry);
if (!entry) { console.log('RESULT: skip (no entry)'); process.exit(0); }

let sl = Number(o.sl) || null;
let tgt = Number(o.tgt) || null;
if (!sl || !tgt) { sl = Math.round(entry * 0.85 * 20) / 20; tgt = Math.round(entry * 1.3 * 20) / 20; }
console.log('sl:', sl, 'tgt:', tgt);
const riskPts = Math.abs(entry - sl);
const rr = riskPts > 0 ? Math.abs(tgt - entry) / riskPts : 0;
if (rr < RR_MIN) { console.log('RESULT: RR REJECT', rr); process.exit(0); }
const slPct = riskPts / entry * 100;
const fund = JSON.parse(fs.readFileSync(FUND, 'utf8'));
const riskAmt = fund.balance * (RISK_PCT / 100);
let qty = slPct > 0 ? Math.floor(riskAmt / (entry * slPct / 100)) : 0;
console.log('slPct:', slPct, '| riskAmt:', riskAmt, '| qty:', qty, '| isFinite:', Number.isFinite(qty));
if (!Number.isFinite(qty) || qty < 1) { console.log('RESULT: QTY SKIP — YE HI NaN HAI'); process.exit(1); }
console.log('RESULT: order VALID — qty', qty);
