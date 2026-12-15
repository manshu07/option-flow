// optionMaster.mjs — lazily indexed view of the Dhan scrip master for
// option-instrument resolution: (underlying, strike, expiry, side) →
// { securityId, exchangeSegment, instrument }. Built once per process from
// data/.dhan-master.csv (the boot-refreshed master), additive — no
// architecture change.
import fs from 'node:fs';

let index = null; // Map `${underlying}|${strike}|${side}` → sorted rows by expiryDate
let strikesIndex = null; // Map underlying → sorted unique strike numbers

function buildIndex(csvPath) {
  const text = fs.readFileSync(csvPath, 'utf8');
  const map = new Map();
  for (const line of text.split('\n')) {
    const f = line.split(',');
    if (f.length < 11) continue;
    const instrument = f[3];
    if (instrument !== 'OPTSTK' && instrument !== 'OPTIDX') continue;
    const exch = f[0];
    if (exch !== 'NSE' && exch !== 'BSE') continue;
    const sm = f[5];
    const side = f[10];
    if (side !== 'CE' && side !== 'PE') continue;
    // SM_SYMBOL: `ABB-Dec2026-9100-CE` / `NIFTY-Dec2026-26000-CE` — underlying
    // may itself contain '-' (M&M), so match from the ENDS instead of splitting.
    const strike = Number(f[9]);
    const expiryDate = (f[8] ?? '').slice(0, 10);
    const m = sm.match(/-(\d{1,6}(?:\.\d+)?)-(CE|PE)$/);
    if (!m || Number(m[1]) !== strike || m[2] !== side) continue;
    const head = sm.slice(0, sm.length - m[0].length); // `ABB-Jan2027` / `NIFTY-Dec2026` (m[0] already includes the leading '-')
    const underlying = head.replace(/-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\d{4}$/, '');
    if (!underlying) continue;
    const key = `${underlying}|${strike}|${side}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({ securityId: f[2], exchangeSegment: exch === 'BSE' ? 'BSE_FNO' : 'NSE_FNO', instrument, expiryDate, sm });
  }
  for (const rows of map.values()) rows.sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));
  index = map;
  strikesIndex = new Map();
  for (const key of map.keys()) {
    const [underlying, strike] = key.split('|');
    if (!strikesIndex.has(underlying)) strikesIndex.set(underlying, new Set());
    strikesIndex.get(underlying).add(Number(strike));
  }
  for (const set of strikesIndex.values()) [...set].sort((a, b) => a - b);
  return map;
}

/** Sorted strikes listed for an underlying, or null when unknown. */
export function optionStrikesFor(csvPath, underlying) {
  if (!index) optionRowFor(csvPath, underlying, 0, 'CE', undefined);
  const set = strikesIndex?.get(underlying);
  return set ? [...set].sort((a, b) => a - b) : null;
}

/**
 * Nearest option row for (underlying, strike, side): first expiry >= requested,
 * else the last available. Returns null when the master has no such option.
 */
export function optionRowFor(csvPath, underlying, strike, side, expiry) {
  if (!index) { try { buildIndex(csvPath); } catch (e) { index = new Map(); console.warn('option master build failed:', String(e?.message || e).slice(0, 60)); } }
  const rows = index.get(`${underlying}|${strike}|${side}`);
  if (!rows?.length) return null;
  if (!expiry) return rows[0];
  const after = rows.filter(r => r.expiryDate >= expiry);
  return after[0] ?? rows[rows.length - 1];
}
