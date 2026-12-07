// levelsBasisBacktest.mjs — CTE-ATR vs fib+decay A/B on the same captured paths.
// Cohort: cards with stored levelsBasis 'fib+decay' (fib levels authoritative
// in the store). For each card, also size levels via adaptiveLevels
// (cte-atr/percentile path, moveStats + levelGrid stores) and grade BOTH
// level sets through the SAME journal machinery (resolveCard, close5 SL) on
// the SAME captured minute path. Same entry/side/strike/expiry — only the
// SL/TGT basis differs. Underlying-point R units differ from premium R
// across bases? No — resolveCard grades in PREMIUM R for both (levels are
// premium), so units are identical. Offline only.
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolveCard } from '../server/journal.mjs';
import { adaptiveLevels } from '../server/strikeAdvisor.mjs';
import { loadMoveStats } from '../server/moveStats.mjs';
import { loadLevelGrid } from '../server/levelPolicy.mjs';

process.env.SL_EVAL = process.env.SL_EVAL ?? 'close5';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OBS = `${ROOT}/server/data/observations.json`;
const RAW_DIR_BASE = `${ROOT}/server/data/dhan`;
const ARCHIVE_DIR_BASE = `${ROOT}/server/data/archives/dhan`;
const MOVE_STATS_DIR = `${ROOT}/server/data/move-stats`;
const LEVEL_GRID_DIR = `${ROOT}/server/data/level-grid`;
const IST = 19_800_000;
const dayOf = t => new Date(t + IST).toISOString().slice(0, 10);
const store = JSON.parse(fs.readFileSync(OBS, 'utf8'));
const cards = store.cards ?? [];
const cohort = cards.filter(c => c.levelsBasis === 'fib+decay' && c.entry > 0 && Number.isFinite(c.at ?? c.createdAt));

function loadSnapshots(date) {
  const rawDir = `${RAW_DIR_BASE}/${date}`;
  if (fs.existsSync(rawDir)) {
    const out = [];
    for (const f of fs.readdirSync(rawDir).filter(f => /^\d{4}\.json$/.test(f)).sort()) {
      try { const s = JSON.parse(fs.readFileSync(`${rawDir}/${f}`, 'utf8')); if (s?.date === date) out.push(s); } catch {}
    }
    if (out.length) return out.sort((a, b) => a.t - b.t);
  }
  const gz = `${ARCHIVE_DIR_BASE}/${date}.json.gz`;
  if (fs.existsSync(gz)) {
    const buf = gunzipSync(fs.readFileSync(gz));
    const miStart = buf.indexOf('"minutesIndex":');
    if (miStart < 0) return null;
    const miEnd = buf.indexOf(']]', miStart) + 2;
    const index = JSON.parse(buf.slice(miStart + '"minutesIndex":'.length, miEnd).toString());
    let cursor = miEnd;
    const offsets = index.map(([hhmm]) => { const at = buf.indexOf(Buffer.from(`"${hhmm}":{`), cursor); cursor = at; return at; });
    const snaps = [];
    for (let i = 0; i < index.length; i++) {
      if (offsets[i] < 0) continue;
      const start = offsets[i] + `"${index[i][0]}":`.length;
      const end = i + 1 < offsets.length && offsets[i + 1] > 0 ? offsets[i + 1] - `,"${index[i + 1][0]}":`.length : buf.length;
      try { const s = JSON.parse(buf.slice(start, end).toString('utf8')); if (s?.date === date) snaps.push(s); } catch {}
    }
    return snaps.sort((a, b) => a.t - b.t);
  }
  return null;
}

const byDate = new Map();
for (const c of cohort) { const d = dayOf(c.createdAt ?? c.at); (byDate.get(d) ?? byDate.set(d, []).get(d)).push(c); }
console.log(`debug: store cards ${cards.length}, cohort ${cohort.length}, dates ${[...byDate.keys()].join(',')}`);

const tally = name => ({ name, n: 0, sl: 0, tgt: 0, other: 0, R: 0, rrSum: 0 });
const fib = tally('fib+decay (stored)'), cte = tally('cte-atr (adaptiveLevels)');
let sized = 0, unsized = 0, altDiff = 0;

for (const [date, dayCards] of [...byDate].sort()) {
  const snaps = loadSnapshots(date);
  if (!snaps?.length) continue;
  for (const c of dayCards) {
    // strip stored fib fields so adaptiveLevels actually re-sizes on the
    // cte-atr/percentile path instead of echoing the stored fib levels
    const bare = { ...c, sl: undefined, tgt1: undefined, tgt2: undefined, levelsBasis: undefined, levelsRejected: undefined };
    const alt = adaptiveLevels(bare, { now: c.createdAt ?? c.at, moveStats: loadMoveStats(MOVE_STATS_DIR, c.symbol), levelGrid: loadLevelGrid(LEVEL_GRID_DIR, c.symbol) });
    const okAlt = Number.isFinite(alt.sl) && alt.sl > 0 && Number.isFinite(alt.tgt1) && alt.tgt1 > 0
      && (String(alt.side ?? c.side ?? '').toUpperCase().includes('PE')
        ? alt.sl > c.entry && alt.tgt1 < c.entry   // PE: SL above entry, TGT below
        : alt.sl < c.entry && alt.tgt1 > c.entry);
    if (!okAlt) { unsized++; continue; }
    sized++;
    if (Math.abs((alt.sl ?? 0) - (c.sl ?? 0)) > 1e-9 || Math.abs((alt.tgt1 ?? 0) - (c.tgt1 ?? 0)) > 1e-9) altDiff++;
    const graded = basis => {
      const clone = { ...c, sl: basis.sl, tgt1: basis.tgt1, tgt2: basis.tgt2 ?? basis.tgt1 };
      let out;
      try { out = resolveCard(clone, snaps); } catch { return null; }
      return out ?? null;
    };
    const rFib = graded(c), rCte = graded(alt);
    for (const [t, r] of [[fib, rFib], [cte, rCte]]) {
      if (!r) continue;
      t.n++;
      const st = String(r.status ?? '').toLowerCase();
      if (st.includes('sl')) t.sl++;
      else if (st.includes('tgt')) t.tgt++;
      else t.other++;
      if (Number.isFinite(r.r)) t.R += r.r;
    }
  }
}

for (const t of [fib, cte]) {
  console.log(`${t.name}: n=${t.n} | SL ${t.sl} (${(100 * t.sl / Math.max(1, t.n)).toFixed(0)}%) | TGT1+ ${t.tgt} (${(100 * t.tgt / Math.max(1, t.n)).toFixed(0)}%) | net ${t.R.toFixed(2)}R (${(t.R / Math.max(1, t.n)).toFixed(3)}R/card)`);
}
console.log(`sized ${sized}, unsized(skipped) ${unsized}, alt-levels-differ ${altDiff}`);
console.log('Gate: >=20 comparable cards AND cte-atr net R/card >= fib + 0.10R to switch basis.');
