// earlyWatcherBacktest.mjs v1 — Early Move Watcher ship-gate replay
// (owner ask 2026-12-07 "kya usko abhi implement krke backtest kr skte he?"
//  after the BOSCHLTD late-pick: +1.5% trigger fired 10:24, entry 45 min late).
//
// Compares, on the captured archive days, per symbol+day:
//   baseline   current earlyCards trigger: first |move| >= 1.5% (any time)
//   watcher    spec S3: |move| >= 0.7% inside 09:45-11:00 IST with
//              non-OI confirmations (VWAP side + completed 15m reversal
//              candle). OI confirmation is SKIPPED in v1 (Dhan prevOi=0
//              next-month placeholder trap) — so v1 demands BOTH remaining
//              confirmations: a conservative 2/2, harder than the spec's
//              2-of-3. If v1 already passes, the real watcher is >= this.
//
// Grade: forward underlying move (30 min, and session close) in signal
// direction, from the trigger minute's sp. No option pricing, no R —
// direction-timing quality only.
//
// Usage: node --max-old-space-size=8192 scripts/earlyWatcherBacktest.mjs [from] [to]
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const ARCHIVE_DIR = 'server/data/archives/dhan';
const RAW_DIR = 'server/data/dhan';
const IST = 19_800_000;

const from = process.argv[2] || '2026-11-13';
const to = process.argv[3] || '2026-12-07';

// ── date loading (same discipline as exitPolicyBacktest v2) ──────────────
function loadDate(date) {
  const rawDir = `${RAW_DIR}/${date}`;
  const gz = `${ARCHIVE_DIR}/${date}.json.gz`;
  if (existsSync(rawDir)) {
    const minutes = readdirSync(rawDir).filter(f => /^\d{4}\.json$/.test(f)).sort();
    return {
      minutes,
      slice: hhmm => { try { return readFileSync(`${rawDir}/${hhmm}.json`, 'utf8'); } catch { return null; } },
    };
  }
  if (!existsSync(gz)) return null;
  const buf = gunzipSync(readFileSync(gz));
  const miStart = buf.indexOf('"minutesIndex":');
  if (miStart < 0) throw new Error(`${date}: no minutesIndex`);
  const miEnd = buf.indexOf(']]', miStart) + 2;
  const index = JSON.parse(buf.slice(miStart + '"minutesIndex":'.length, miEnd).toString());
  let cursor = miEnd;
  const offsets = index.map(([hhmm]) => {
    const marker = Buffer.from(`"${hhmm}":{`);
    const at = buf.indexOf(marker, cursor);
    cursor = at;
    return at;
  });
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

// Extract per-symbol {s, sp, pc} from a minute slice WITHOUT parsing the
// whole snapshot — bounded string scans between `"s":"` markers.
function symbolRows(slice) {
  const rows = [];
  const marker = '"s":"';
  let pos = slice.indexOf(marker);
  while (pos >= 0) {
    const nameStart = pos + marker.length;
    const nameEnd = slice.indexOf('"', nameStart);
    const blockEnd = slice.indexOf(marker, nameStart);
    const block = slice.slice(nameStart - 1, blockEnd < 0 ? slice.length : blockEnd);
    const sym = slice.slice(nameStart, nameEnd);
    const sp = block.match(/"sp":(-?[\d.]+)/);
    const pc = block.match(/"pc":(-?[\d.]+)/);
    if (sp && pc) {
      const a = Number(sp[1]), b = Number(pc[1]);
      if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) rows.push({ s: sym, sp: a, pc: b });
    }
    pos = blockEnd;
  }
  return rows;
}

const hhmmToMin = h => Number(h.slice(0, 2)) * 60 + Number(h.slice(2));
const tOf = (date, hhmm) => Date.parse(`${date}T${hhmm.slice(0, 2)}:${hhmm.slice(2)}:00+05:30`);

// completed 15m reversal candle: at minute m, last COMPLETED candle index
// is floor((m - 1) / 15) - ... we compute closes array of 15m buckets from
// 09:15; a candle is complete once a later minute belongs to a later bucket.
function reversalConfirm(closes, bi, dir) {
  // closes[i] = close of bucket i; find last complete bucket < current bucket
  if (bi < 2) return false;
  const prev = closes[bi - 1], prev2 = closes[bi - 2];
  if (prev == null || prev2 == null) return false;
  return dir === 'bull' ? prev > prev2 : prev < prev2;
}

const days = readdirSync(ARCHIVE_DIR).map(f => f.replace('.json.gz', '')).sort().filter(d => d >= from && d <= to);
// raw days not yet archived (today) are usable too
for (const d of readdirSync(RAW_DIR).sort()) if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d >= from && d <= to && !days.includes(d)) days.push(d);
days.sort();

const results = { watcher: [], baseline: [], watcherWins: 0, baselineWins: 0 };

for (const date of days) {
  const loader = loadDate(date);
  if (!loader || !Array.isArray(loader.minutes)) { console.log(`skip ${date}: loader=${typeof loader}`); continue; }
  const minutes = loader.minutes.filter(h => /^\d{4}$/.test(h) && hhmmToMin(h) >= 555 && hhmmToMin(h) <= 930); // 09:15–15:30
  if (minutes.length < 30) continue;

  // one forward pass: per symbol, minute path
  const paths = new Map(); // sym -> [{m, sp, vwapAcc}]
  for (const hhmm of minutes) {
    const slice = loader.slice(hhmm);
    if (!slice) continue;
    const m = hhmmToMin(hhmm);
    for (const r of symbolRows(slice)) {
      let p = paths.get(r.s);
      if (!p) { p = { pc: r.pc, rows: [] }; paths.set(r.s, p); }
      p.rows.push({ m, sp: r.sp });
    }
  }

  for (const [sym, p] of paths) {
    const { pc, rows } = p;
    if (rows.length < 20) continue;
    // vwap accumulator (spot prints as price proxy)
    let cum = 0, cumV = 0;
    const vwaps = rows.map(r => { cum += r.sp; cumV += 1; return cum / cumV; });
    // 15m bucket closes (buckets from 09:15 = min 555)
    const closes = [];
    for (const r of rows) {
      const bi = Math.floor((r.m - 555) / 15);
      closes[bi] = r.sp;
    }

    // baseline: first |move| >= 1.5%
    let baseIdx = -1;
    for (let i = 0; i < rows.length; i++) {
      if (Math.abs(rows[i].sp / pc - 1) >= 0.015) { baseIdx = i; break; }
    }

    // watcher: 0.7% in 09:45(585)-11:00(660), 2/2 confirms + acceleration:
    // last-5-min directional change >=0.3% (grind-then-explode, BOSCH class),
    // skip the window's first 5 minutes, one fire per symbol.
    let wIdx = -1, wDir = null;
    const priceAt = m => { const r = rows.find(x => x.m === m); return r ? r.sp : null; };
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.m < 590 || r.m > 660) continue;
      const move = r.sp / pc - 1;
      const dir = move >= 0.007 ? 'bull' : move <= -0.007 ? 'bear' : null;
      if (!dir) continue;
      const bi = Math.floor((r.m - 555) / 15);
      const vwapOk = dir === 'bull' ? r.sp >= vwaps[i] : r.sp <= vwaps[i];
      const revOk = reversalConfirm(closes, bi, dir);
      // acceleration: move over the ~last 5 captured minutes
      const p5 = priceAt(r.m - 5) ?? rows[Math.max(0, i - 5)].sp;
      const accel = (r.sp / p5 - 1);
      const accelOk = dir === 'bull' ? accel >= 0.003 : accel <= -0.003;
      if (vwapOk && revOk && accelOk) { wIdx = i; wDir = dir; break; }
    }

    // forward grade from a trigger index
    const grade = (i, bucket) => {
      if (i < 0) return null;
      const t = rows[i].sp;
      const cut = rows[i].m + bucket;
      let mfe = 0;
      for (let j = i; j < rows.length && rows[j].m <= cut; j++) {
        const f = (rows[j].sp / t - 1);
        mfe = Math.max(mfe, f);
      }
      const last = rows[rows.length - 1].sp / t - 1;
      return { hhmm: minutes[Math.min(i, minutes.length - 1)], mfe, eod: last };
    };

    const wg = grade(wIdx, 30), bg = grade(baseIdx, 30);
    if (wg) {
      results.watcher.push({ date, sym, dir: wDir, ...wg });
      if (wDir === 'bull' ? wg.mfe > 0.002 : wg.mfe > 0.002) {} // signed below
    }
    if (bg) results.baseline.push({ date, sym, ...bg });
  }
}

// signed win = forward30 moved >= +0.3% in the SIGNAL direction
const signed = (r, fwd) => r.dir === 'bull' ? fwd >= 0.003 : fwd <= -0.003;
const wWin = results.watcher.filter(r => signed(r, r.mfe));
const wEod = results.watcher.filter(r => signed(r, r.eod));
const median = arr => { const a = arr.slice().sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : 0; };

console.log(`window ${from}..${to}, days ${days.length}`);
console.log(`watcher fires: ${results.watcher.length} (bull ${results.watcher.filter(r => r.dir === 'bull').length}/bear ${results.watcher.filter(r => r.dir === 'bear').length})`);
console.log(`  fwd30 >=0.3% in direction: ${wWin.length}/${results.watcher.length} (${(100 * wWin.length / Math.max(1, results.watcher.length)).toFixed(0)}%)`);
console.log(`  fwd EOD in direction:      ${wEod.length}/${results.watcher.length} (${(100 * wEod.length / Math.max(1, results.watcher.length)).toFixed(0)}%)`);
console.log(`  median fwd30 (abs, signed): ${(100 * median(results.watcher.map(r => r.dir === 'bull' ? r.mfe : -r.mfe))).toFixed(2)}%`);
const inWin = results.baseline.length;
console.log(`baseline 1.5% triggers: ${inWin}`);
const bMed = median(results.baseline.map(r => r.mfe));
console.log(`  median fwd30: ${(100 * bMed).toFixed(2)}%`);
// how many watcher fires the baseline missed entirely (move never hit 1.5%)
const baseSyms = new Set(results.baseline.map(r => `${r.date}|${r.sym}`));
const onlyW = results.watcher.filter(r => !baseSyms.has(`${r.date}|${r.sym}`));
console.log(`watcher fires whose symbol NEVER hit 1.5% that day: ${onlyW.length}`);
const onlyWWin = onlyW.filter(r => signed(r, r.mfe));
console.log(`  of those, fwd30 >=0.3% in direction: ${onlyWWin.length}/${onlyW.length} (${(100 * onlyWWin.length / Math.max(1, onlyW.length)).toFixed(0)}%)`);
console.log('\nfirst 25 watcher fires:');
for (const r of results.watcher.slice(0, 25)) console.log(`  ${r.date} ${r.sym.padEnd(12)} ${r.dir} @${r.hhmm} fwd30 ${(100 * (r.dir === 'bull' ? r.mfe : -r.mfe)).toFixed(2)}% eod ${(100 * (r.dir === 'bull' ? r.eod : -r.eod)).toFixed(2)}%`);
