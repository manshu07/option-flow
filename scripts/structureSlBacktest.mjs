// structureSlBacktest.mjs — PDH/PDL structure-stop replay (owner ruling
// 2026-12-02: "SL previous day low/high + 1-2 pts buffer, 5-min close breach").
// For every stored card: entry spot at card minute, structure stop from the
// PREVIOUS completed fut-daily bar (bull: PDL-2, bear: PDH+2, underlying
// points), target = entry + 2x risk (owner standing RR>=2), 5-min-close
// breach for SL, touch for TGT. Compares net R vs the cards' ACTUAL stored
// outcome (fib basis). Underlying-point R on both sides — policy A/B, not
// premium accounting.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const IST = 19_800_000;
const PCT = 1; // owner spec 2026-12-23: PDL-1% / PDH+1%

function loadDate(date) {
  const rawDir = `server/data/dhan/${date}`;
  const gz = `server/data/archives/dhan/${date}.json.gz`;
  if (existsSync(rawDir)) {
    const minutes = readdirSync(rawDir).filter(f => /^\d{4}\.json$/.test(f)).sort();
    return { minutes, slice: hhmm => { try { return readFileSync(`${rawDir}/${hhmm}.json`, 'utf8'); } catch { return null; } } };
  }
  if (!existsSync(gz)) return null;
  const buf = gunzipSync(readFileSync(gz));
  const miStart = buf.indexOf('"minutesIndex":');
  if (miStart < 0) return null;
  const miEnd = buf.indexOf(']]', miStart) + 2;
  const index = JSON.parse(buf.slice(miStart + '"minutesIndex":'.length, miEnd).toString());
  let cursor = miEnd;
  const offsets = index.map(([hhmm]) => { const at = buf.indexOf(Buffer.from(`"${hhmm}":{`), cursor); cursor = at; return at; });
  return {
    minutes: index.map(([h]) => h),
    slice: hhmm => {
      const i = index.findIndex(([h]) => h === hhmm);
      if (i < 0 || offsets[i] < 0) return null;
      const start = offsets[i] + `"${hhmm}":`.length;
      const end = i + 1 < offsets.length && offsets[i + 1] > 0 ? offsets[i + 1] - `,"${index[i + 1][0]}":`.length : buf.length;
      return buf.slice(start, end).toString();
    },
  };
}

function pathFor(loader, sym) {
  const rows = [];
  for (const hhmm of loader.minutes) {
    if (!/^\d{4}$/.test(hhmm)) continue;
    const slice = loader.slice(hhmm);
    if (!slice) continue;
    const key = `"s":"${sym}"`;
    const pos = slice.indexOf(key);
    if (pos < 0) continue;
    const block = slice.slice(pos, pos + 400);
    const sp = block.match(/"sp":(-?[\d.]+)/);
    if (sp) rows.push({ m: Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(2)), sp: Number(sp[1]) });
  }
  return rows;
}

const futDaily = sym => { try { const d = JSON.parse(readFileSync(`server/data/fut-daily/${sym}.json`, 'utf8')); return Array.isArray(d) ? d : (d.bars ?? d.rows ?? []); } catch { return []; } };
const dayOf = t => new Date(t + IST).toISOString().slice(0, 10);
const minOf = t => { const d = new Date(t + IST); return d.getUTCHours() * 60 + d.getUTCMinutes(); };

const obs = JSON.parse(readFileSync('server/data/observations.json', 'utf8'));
const cards = (obs.cards ?? obs).filter(c => (c.createdAt ?? c.at) > 0 && c.symbol);
const byDate = new Map();
for (const c of cards) { const d = dayOf(c.createdAt ?? c.at); (byDate.get(d) ?? byDate.set(d, []).get(d)).push(c); }

const results = { struct: { n: 0, sl: 0, tgt: 0, R: 0 }, actual: { n: 0, R: 0, sl: 0, tgt: 0 }, perDay: [] };

for (const [date, dayCards] of byDate) {
  const loader = loadDate(date);
  if (!loader || !Array.isArray(loader.minutes)) continue;
  const cache = new Map();
  const getPath = sym => { if (!cache.has(sym)) cache.set(sym, pathFor(loader, sym)); return cache.get(sym); };

  for (const c of dayCards) {
    const bars = futDaily(c.symbol).filter(b => b.date < date).sort((a, b) => a.date.localeCompare(b.date));
    const prev = bars.at(-1);
    if (!prev?.low || !prev?.high) continue;
    const path = getPath(c.symbol);
    if (path.length < 20) continue;
    const t = c.createdAt ?? c.at;
    const entMin = minOf(t);
    if (entMin < 555 || entMin > 900) continue;
    const idx = path.findIndex(r => r.m >= entMin);
    if (idx < 0) continue;
    const entry = path[idx].sp;
    const dir = /PE|bear/i.test(String(c.type ?? '') + String(c.direction ?? c.bias ?? '')) ? 'bear' : 'bull';
    const stop = dir === 'bull' ? prev.low * (1 - PCT/100) : prev.high * (1 + PCT/100);
    const risk = Math.abs(entry - stop);
    if (!Number.isFinite(risk) || risk <= 0.5) continue;
    const tgt = dir === 'bull' ? entry + 2 * risk : entry - 2 * risk;

    // walk 5-min buckets after entry
    let R = null, verdict = 'eod';
    const buckets = new Map();
    for (const r of path.slice(idx)) buckets.set(Math.floor((r.m - 555) / 5), r.sp);
    for (const [, close] of buckets) {
      if (dir === 'bull' ? close <= stop : close >= stop) { R = -1; verdict = 'sl'; break; }
      if (dir === 'bull' ? path.find(r => r.m >= entMin && r.sp >= tgt) : path.find(r => r.m >= entMin && r.sp <= tgt)) { R = 2; verdict = 'tgt'; break; }
    }
    if (R === null) R = ((path.at(-1).sp - entry) / risk) * (dir === 'bull' ? 1 : -1);
    results.struct.n++; results.struct.R += R;
    if (verdict === 'sl') results.struct.sl++;
    if (verdict === 'tgt') results.struct.tgt++;
    const st = String(c.outcome?.status ?? 'open').toLowerCase();
    const actualR = Number.isFinite(c.outcome?.r) ? c.outcome.r : null;
    if (actualR !== null && st !== 'open') { results.actual.n++; results.actual.R += actualR; }
    if (st.includes('sl')) results.actual.sl++;
    if (st.includes('tgt')) results.actual.tgt++;
  }
}

const pct = (a, b) => `${a}${b ? ` (${(100 * a / b).toFixed(0)}%)` : ''}`;
console.log(`STRUCTURE SL PCT-variant (PDL-1%/PDH+1%, 5-min close, TGT=2R, underlying R)`);
console.log(`  cards ${results.struct.n} | SL ${pct(results.struct.sl, results.struct.n)} | TGT ${pct(results.struct.tgt, results.struct.n)} | net ${results.struct.R.toFixed(1)}R (${(results.struct.R / Math.max(1, results.struct.n)).toFixed(2)}R/card)`);
console.log(`ACTUAL stored outcomes (fib basis, premium R) on same cohort`);
console.log(`  resolved ${results.actual.n} | SL ${pct(results.actual.sl, results.actual.n)} | TGT ${pct(results.actual.tgt, results.actual.n)} | net ${results.actual.R.toFixed(1)}R (${(results.actual.R / Math.max(1, results.actual.n)).toFixed(2)}R/card)`);
console.log(`  NOTE: struct R is underlying-points-per-risk; actual R is premium R — directionally comparable, not unit-identical.`);
