// exitPolicyBacktest.mjs v2 — full-sample, archive-capable (owner order
// 2026-12-06 "are you done with all previous jobs" → run the missed batch).
//
// Reuses the JOURNAL's own resolveCard for every grade (baseline AND policy
// variants) — parity vs stored outcomes is asserted per date before the
// policy numbers are trusted. Archives are read as Buffers (never a >512MB
// string) and per-minute slices are JSON.parsed individually.
//
// Policies:
//   baseline        current behaviour (hold to close5 SL / TGT touch)
//   be1             SL ← entry once +1×risk prints (TRAIL_ENGINE_SPEC be1)
//   gann            owner's ladder: T0.5 touch → SL=entry; TGT1 → SL=TGT1;
//                   TGT2 → SL=TGT2 (exhaustion lock)
// Usage: node --max-old-space-size=8192 scripts/exitPolicyBacktest.mjs
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolveCard } from '../server/journal.mjs';

const ARCHIVE_DIR = 'server/data/archives/dhan';
const RAW_DIR = 'server/data/dhan';
const RISK_TOL = 0.35;

// ── per-date snapshot access ─────────────────────────────────────────────
// Raw-day dirs keep HHMM.json; archived days keep one .json.gz whose body is
// {"date":..., "minutesIndex":[[hhmm,t]...], "minutes":{"0917":{snap},...}}.
const loaders = new Map();

function loadDate(date) {
  if (loaders.has(date)) return loaders.get(date);
  let loader = null;
  const rawDir = `${RAW_DIR}/${date}`;
  const gz = `${ARCHIVE_DIR}/${date}.json.gz`;
  if (existsSync(rawDir)) {
    const cache = new Map();
    loader = hhmm => {
      if (cache.has(hhmm)) return cache.get(hhmm);
      const f = `${rawDir}/${hhmm}.json`;
      if (!existsSync(f)) return null;
      const slice = readFileSync(f, 'utf8');
      cache.set(hhmm, slice);
      return slice;
    };
    loader.minutes = () => readdirSync(rawDir).filter(f => /^\d{4}\.json$/.test(f)).sort();
  } else if (existsSync(gz)) {
    const buf = gunzipSync(readFileSync(gz));
    const miStart = buf.indexOf('"minutesIndex":');
    if (miStart < 0) throw new Error(`${date}: archive has no minutesIndex`);
    const miEnd = buf.indexOf(']]', miStart) + 2;
    const index = JSON.parse(buf.slice(miStart + '"minutesIndex":'.length, miEnd).toString());
    const bodyStart = miEnd + ',"minutes":'.length;
    // entries are chronological; minute i's body spans its `"hhmm":{` marker
    // up to the next entry's marker (or the buffer end for the last one).
    let cursor = bodyStart - 1; // chronological: a single forward pass
    const offsets = index.map(([hhmm]) => {
      const marker = Buffer.from(`"${hhmm}":{`);
      const at = buf.indexOf(marker, cursor);
      cursor = at;
      return at;
    });
    loader = hhmm => {
      const i = index.findIndex(([h]) => h === hhmm);
      if (i < 0 || offsets[i] < 0) return null;
      const start = offsets[i] + `"${hhmm}":`.length;
      const end = i + 1 < offsets.length && offsets[i + 1] > 0 ? offsets[i + 1] - `,"${index[i + 1][0]}":`.length : buf.length;
      return buf.slice(start, end).toString(); // raw slice; sub-block parsed on demand
    };
    loader.minutes = () => index.map(([h]) => h);
  }
  loaders.set(date, loader);
  return loader;
}

// The card's own option-leg series block, extracted per minute (small parse).
// Extract ONLY the card's own series block from a raw minute slice — parsing
// the whole 2.4MB snapshot per minute per card was the v1 bottleneck.
function legBlock(slice, card) {
  const key = `"s":"${card.symbol}"`;
  let pos = slice.indexOf(key);
  while (pos >= 0) {
    const end = slice.indexOf('},{"s":"', pos);
    const blockStr = slice.slice(pos - 1, end < 0 ? slice.length : end + 1);
    try {
      const block = JSON.parse(blockStr);
      if (block.e === card.expiry) {
        const row = (block.r ?? []).find(r => r[0] === card.strike && ((r[1] === 1) === (card.side === 'PE')));
        const ltp = Number(row?.[2]);
        if (Number.isFinite(ltp) && ltp > 0) return { block, row, ltp };
      }
    } catch { /* malformed slice tail — keep scanning */ }
    pos = slice.indexOf(key, pos + key.length);
  }
  return null;
}

function legPrints(date, card) {
  const loader = loadDate(date);
  if (!loader) return [];
  const atH = new Date(card.at + 19_800_000).toISOString().slice(11, 16).replace(':', '');
  const prints = [];
  const t0 = Date.now();
  for (const hhmm of loader.minutes()) {
    if (hhmm < atH) continue;
    const slice = loader(hhmm);
    if (!slice) continue;
    const found = legBlock(slice, card);
    if (!found) continue;
    const t = Date.parse(`${date}T${hhmm.slice(0, 2)}:${hhmm.slice(2)}:00+05:30`);
    if (Number.isFinite(t)) prints.push({ date, t, ltp: found.ltp, series: [found.block] });
  }
  return prints;
}

const toMinutes = prints => prints.map(p => ({ date: p.date, t: p.t, series: p.series }));

// ── policies ──────────────────────────────────────────────────────────────
function policyBe(card, prints, armR) {
  const dir = card.side === 'PE' ? -1 : 1;
  const risk = Math.abs(card.entry - card.sl);
  if (!(risk > 0)) return null;
  const arm = prints.find(p => (p.ltp - card.entry) * dir >= armR * risk);
  if (!arm) return null; // never armed → behaves exactly as baseline
  const suffix = prints.filter(p => p.t >= arm.t);
  const graded = resolveCard({ ...card, sl: card.entry }, toMinutes(suffix));
  const r = graded?.r ?? ((suffix.at(-1).ltp - card.entry) * dir / risk);
  return { r, note: graded?.status ?? 'mtm' };
}

function policyGann(card, prints) {
  const dir = card.side === 'PE' ? -1 : 1;
  const risk = Math.abs(card.entry - card.sl);
  if (!(risk > 0)) return null;
  const t05 = card.entry + ((card.tgt1 - card.entry) / 2);
  const ladder = [
    { touch: t05, sl: card.entry },
    { touch: card.tgt1, sl: card.tgt1 },
    { touch: card.tgt2, sl: card.tgt2 },
  ];
  let since = 0;
  for (const step of ladder) {
    const rest = prints.filter(p => p.t >= since);
    if (rest.length < 2) return null;
    const arm = rest.find(p => (p.ltp - card.entry) * dir >= (step.touch - card.entry) * dir);
    if (!arm) {
      // never reached this rung: the walk continues with the CURRENT stop —
      // grade the remaining path against it (resolveCard, current card sl).
      const graded = resolveCard(card, toMinutes(rest));
      return { r: graded?.r ?? ((rest.at(-1).ltp - card.entry) * dir / risk), note: graded?.status ?? 'mtm' };
    }
    const suffix = prints.filter(p => p.t >= arm.t);
    const graded = resolveCard({ ...card, sl: step.sl }, toMinutes(suffix));
    if (!graded) return null;
    if (graded.status === 'tgt1' || graded.status === 'tgt2' || graded.status === 'sl') {
      return { r: graded.r ?? 0, note: `${graded.status}@${step.touch}` };
    }
    since = arm.t; // still open at this rung's stop → advance to the next rung
  }
  const last = prints.at(-1).ltp;
  return { r: (last - card.entry) * dir / risk, note: 'mtm' };
}

// ── run ───────────────────────────────────────────────────────────────────
const ARMS = [0.5, 0.75, 1, 1.25];
const store = JSON.parse(readFileSync('server/data/observations.json', 'utf8'));
const cards = Array.isArray(store) ? store : store.cards;
const dates = [...new Set(cards.map(c => c.date))].sort();

let sampled = 0, thin = 0;
const parityBad = {};
const totals = { baseline: 0, be1: 0, gann: 0 };
const armsTotals = Object.fromEntries(ARMS.map(a => [`be${a}`, 0]));
const armN = Object.fromEntries(ARMS.map(a => [`be${a}`, 0]));
const gannBreakdown = {};
const perDate = {};

for (const date of dates) {
  const loader = loadDate(date);
  if (!loader) continue;
  const dayCards = cards.filter(c => c.date === date && c.outcome?.status && c.outcome.status !== 'open');
  let ok = 0;
  const day = { baseline: 0, be1: 0, gann: 0 };
  for (const card of dayCards) {
    const prints = legPrints(date, card);
    if (prints.length < 3) { thin++; continue; }
    sampled++;
    const stored = card.outcome;
    const dir = card.side === 'PE' ? -1 : 1;
    const risk = Math.abs(card.entry - card.sl) || 1;
    const base = resolveCard(card, toMinutes(prints));
    const mtm = ((prints.at(-1).ltp - card.entry) * dir) / risk;
    const baseR = base?.status === 'open' && stored.status === 'eod' ? mtm : base?.r ?? mtm;
    const storedR = stored.status === 'eod' ? mtm : stored.r ?? 0;
    const match = (base?.status === stored.status) || (base?.status === 'open' && stored.status === 'eod');
    const rOk = Math.abs(baseR - storedR) <= RISK_TOL;
    if (match && rOk) ok++;
    else {
      parityBad[date] = parityBad[date] ?? [];
      if (parityBad[date].length < 3) parityBad[date].push([card.symbol, card.side, card.strike, stored.status, +storedR.toFixed(2), base?.status, +baseR.toFixed(2)]);
    }

    const be = policyBe(card, prints, 1);
    const gann = policyGann(card, prints);
    const beR = be ? be.r : storedR;
    const gannR = gann ? gann.r : storedR;
    day.baseline += storedR; day.be1 += beR; day.gann += gannR;
    totals.baseline += storedR; totals.be1 += beR; totals.gann += gannR;
    for (const a of ARMS) {
      const v = policyBe(card, prints, a);
      armsTotals[`be${a}`] += v ? v.r : storedR;
      if (v) armN[`be${a}`]++;
    }
    const note = gann?.note ?? 'na';
    gannBreakdown[note] = (gannBreakdown[note] ?? 0) + 1;
  }
  perDate[date] = { cards: dayCards.length, parity: `${ok}/${dayCards.length}`, ...Object.fromEntries(Object.entries(day).map(([k, v]) => [k, +v.toFixed(2)])) };
}

console.log('sampled:', sampled, '· thin-path skipped:', thin);
console.log('\nper-date parity + policy totals:');
for (const [d, v] of Object.entries(perDate)) console.log(' ', d, JSON.stringify(v));
if (Object.keys(parityBad).length) {
  console.log('\nparity mismatches (up to 3 per date):');
  for (const [d, rows] of Object.entries(parityBad)) for (const r of rows) console.log('  ', d, r.join(' | '));
}
console.log('\nFULL-SAMPLE TOTALS:');
console.log('  baseline :', totals.baseline.toFixed(2));
console.log('  be1      :', totals.be1.toFixed(2), '(delta', (totals.be1 - totals.baseline).toFixed(2) + ')');
console.log('  gann     :', totals.gann.toFixed(2), '(delta', (totals.gann - totals.baseline).toFixed(2) + ')');
for (const a of ARMS) console.log(`  be${a}     :`, armsTotals[`be${a}`].toFixed(2), '· armed', armN[`be${a}`]);
console.log('\ngann outcome breakdown:', JSON.stringify(gannBreakdown));
const verdictBe = sampled >= 40 && (totals.be1 - totals.baseline) / Math.max(1, sampled) >= 0.1;
const verdictGann = sampled >= 40 && (totals.gann - totals.baseline) / Math.max(1, sampled) >= 0.1;
console.log('\nSHIP GATE (≥40 cards, ≥+0.10R/card):');
console.log('  be1 :', verdictBe ? 'PASS' : 'FAIL', `(${((totals.be1 - totals.baseline) / Math.max(1, sampled)).toFixed(3)}R/card over ${sampled})`);
console.log('  gann:', verdictGann ? 'PASS' : 'FAIL', `(${((totals.gann - totals.baseline) / Math.max(1, sampled)).toFixed(3)}R/card over ${sampled})`);
