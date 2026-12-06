// morningScanBacktest.mjs v3 — owner's 6-step scan + the 4 refinements he
// ordered 2026-12-04/06, replayed on captured data ONLY (backtest-first;
// "live mat krna backtest krte he ise"). v2 vs v3 both reported.
//
// v3 additions (owner's words → rules):
//   1. Avoid a sector already up > 3.5% by the trigger (exhaustion guard).
//   2. Only stocks up ≥ 2% from the previous close (move floor raised from 1.2%).
//   3. Daily-timeframe check before entry: fut-daily last closes must agree
//      with the intraday direction (close ≥ SMA5 for longs, ≤ for shorts);
//      no daily history → the stock is skipped, never guessed.
//   4. Second window 10:30–10:45: moves that START in that window with OI
//      ≥ 6% keep going — the acceleration leg (10:15 → trigger ≥ +0.8% in
//      direction) qualifies a fresh entry there.
// Usage: node --max-old-space-size=4096 scripts/morningScanBacktest.mjs
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { loadSectorMap } from '../server/orb.mjs';

const OI_FLOOR = Number(process.env.SCAN_OI_FLOOR ?? 6);
const MOVE_FLOOR = Number(process.env.SCAN_MOVE_FLOOR ?? 2);
const SECTOR_CAP = Number(process.env.SCAN_SECTOR_CAP ?? 3.5);
const RR = 2;
const sectorMap = loadSectorMap('public/underlyings.json');

const days = [];
const rawRoot = 'server/data/dhan';
if (existsSync(rawRoot)) {
  for (const d of readdirSync(rawRoot).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()) {
    if (readdirSync(`${rawRoot}/${d}`).some(f => /^\d{4}\.json$/.test(f))) days.push({ date: d, kind: 'raw' });
  }
}
const archDir = 'server/data/archives/dhan';
if (existsSync(archDir)) {
  for (const f of readdirSync(archDir).filter(f => /^\d{4}-\d{2}-\d{2}\.json\.gz$/.test(f)).sort()) {
    const date = f.replace('.json.gz', '');
    if (!days.some(x => x.date === date)) days.push({ date, kind: 'archive', gz: `${archDir}/${f}` });
  }
}
days.sort((a, b) => a.date.localeCompare(b.date));

function loadDay(day) {
  const cache = new Map();
  if (day.kind === 'raw') {
    const dir = `${rawRoot}/${day.date}`;
    const minutes = readdirSync(dir).filter(f => /^\d{4}\.json$/.test(f)).sort();
    return {
      minutes,
      slice(hhmm) {
        if (cache.has(hhmm)) return cache.get(hhmm);
        if (!minutes.includes(hhmm)) return null;
        const s = readFileSync(`${dir}/${hhmm}.json`, 'utf8');
        cache.set(hhmm, s);
        return s;
      },
    };
  }
  const buf = gunzipSync(readFileSync(day.gz));
  const miStart = buf.indexOf('"minutesIndex":');
  const miEnd = buf.indexOf(']]', miStart) + 2;
  const index = JSON.parse(buf.slice(miStart + '"minutesIndex":'.length, miEnd).toString());
  const bodyStart = miEnd + ',"minutes":'.length;
  let cursor = bodyStart - 1;
  const offsets = index.map(([hhmm]) => {
    const at = buf.indexOf(Buffer.from(`"${hhmm}":{`), cursor);
    cursor = at;
    return at;
  });
  const minutes = index.map(([h]) => h);
  return {
    minutes,
    slice(hhmm) {
      const i = index.findIndex(([h]) => h === hhmm);
      if (i < 0 || offsets[i] < 0) return null;
      const start = offsets[i] + `"${hhmm}":`.length;
      const end = i + 1 < offsets.length && offsets[i + 1] > 0 ? offsets[i + 1] - `,"${index[i + 1][0]}":`.length : buf.length;
      return buf.slice(start, end).toString();
    },
  };
}

function allBlocks(slice) {
  const out = [];
  if (!slice) return out;
  let pos = slice.indexOf('{"s":"');
  while (pos >= 0) {
    const end = slice.indexOf('},{"s":"', pos);
    const str = slice.slice(pos, end < 0 ? slice.length : end + 1);
    try { out.push(JSON.parse(str)); } catch { break; }
    if (end < 0) break;
    pos = slice.indexOf('{"s":"', end);
  }
  return out;
}

// daily timeframe (step 3): fut-daily last closes agree with the direction.
const dailyCache = new Map();
function dailyAgrees(symbol, dirn) {
  if (!dailyCache.has(symbol)) {
    try {
      const rows = JSON.parse(readFileSync(`server/data/fut-daily/${symbol}.json`, 'utf8')).rows ?? [];
      const closes = rows.slice(-6).map(r => r.close).filter(Number.isFinite);
      dailyCache.set(symbol, closes.length >= 5 ? { closes } : { closes: null });
    } catch { dailyCache.set(symbol, { closes: null }); }
  }
  const closes = dailyCache.get(symbol)?.closes;
  if (!closes) return false; // no daily history → skip, never guess
  const sma5 = closes.slice(0, -1).reduce((a, b) => a + b, 0) / (closes.length - 1);
  const last = closes.at(-1);
  return dirn > 0 ? last >= sma5 : last <= sma5;
}

let grand = { v2: 0, v3: 0 };
let firedV2 = 0, firedV3 = 0, tradedV2 = 0, tradedV3 = 0;

for (const day of days) {
  const L = loadDay(day);
  if (L.minutes.length < 8) { console.log(`${day.date}: capture too thin, skipped`); continue; }
  const openH = L.minutes.find(h => h >= '0915') ?? L.minutes[0];
  const openBlocks = allBlocks(L.slice(openH));
  if (!openBlocks.length) { console.log(`${day.date}: open minute missing, skipped`); continue; }

  const windows = [];
  if (process.env.SCAN_ONLY_1030 !== '1') for (const trigH of L.minutes.filter(h => h >= '0925' && h <= '1000')) { if (L.slice(trigH)) { windows.push({ trigH, tag: '09:25' }); break; } }
  for (const trigH of L.minutes.filter(h => h >= '1030' && h <= '1045')) { if (L.slice(trigH)) { windows.push({ trigH, tag: '10:30', accel: true }); break; } }

  for (const w of windows) {
    const blocks = allBlocks(L.slice(w.trigH));
    const nifty = blocks.find(b => b.s === 'NIFTY');
    if (!nifty?.pc) continue;
    const niftyPct = ((nifty.sp - nifty.pc) / nifty.pc) * 100;
    const niftySide = niftyPct > 0.15 ? 'bull' : niftyPct < -0.15 ? 'bear' : 'range';
    if (niftySide === 'range') { console.log(`${day.date} ${w.tag}: NIFTY range — blocked`); continue; }

    // sector median same-day move at this trigger (exhaustion guard)
    const sectorMoves = new Map();
    for (const b of blocks) {
      if (!b.pc || !b.sp) continue;
      const sec = sectorMap.get(b.s);
      if (!sec) continue;
      const m = ((b.sp - b.pc) / b.pc) * 100;
      const arr = sectorMoves.get(sec) ?? [];
      arr.push(m);
      sectorMoves.set(sec, arr);
    }
    const sectorMedian = sec => {
      const arr = (sectorMoves.get(sec) ?? []).sort((a, b) => a - b);
      return arr.length ? arr[Math.floor(arr.length / 2)] : null;
    };

    const spCache = new Map();
    const spPath = sym => {
      if (!spCache.has(sym)) {
        const arr = [];
        for (const h of L.minutes) {
          const s = L.slice(h);
          if (!s) continue;
          const key = `"s":"${sym}"`;
          const p = s.indexOf(key);
          if (p < 0) continue;
          const end = s.indexOf('},{"s":"', p);
          const seg = s.slice(p, end < 0 ? s.length : end + 1);
          const m = seg.match(/"sp":([\d.]+)/);
          if (m) arr.push({ hhmm: h, sp: Number(m[1]) });
        }
        spCache.set(sym, arr);
      }
      return spCache.get(sym);
    };

    const res = { v2: [], v3: [] };
    let f2 = 0, f3 = 0;
    for (const b of blocks) {
      if (!b.s || b.s === 'NIFTY' || !b.pc || !b.sp || !b.atm) continue;
      const move = ((b.sp - b.pc) / b.pc) * 100;
      if (Math.abs(move) < Number(process.env.SCAN_V2_FLOOR ?? 1.2)) continue;
      const dirn = move > 0 ? 1 : -1;
      if (niftySide === 'bull' && dirn < 0) continue;
      if (niftySide === 'bear' && dirn > 0) continue;
      const side = move > 0 ? 'PE' : 'CE';
      const openB = openBlocks.find(x => x.s === b.s && x.e === b.e);
      if (!openB) continue;
      const oiPcts = (b.r ?? [])
        .filter(r => r[0] >= b.atm - 200 && r[0] <= b.atm + 200 && ((r[1] === 1) === (side === 'PE')))
        .map(r => {
          const o = (openB.r ?? []).find(x => x[0] === r[0] && ((x[1] === 1) === (r[1] === 1)));
          return o?.[3] ? ((r[3] - o[3]) / o[3]) * 100 : null;
        })
        .filter(v => v != null);
      const maxOi = oiPcts.length ? Math.max(...oiPcts.map(Math.abs)) : 0;
      if (maxOi < OI_FLOOR) continue;
      f2++;

      // grade once; both policy versions share this path
      const path = spPath(b.s).filter(x => x.hhmm >= openH);
      if (path.length < 6) continue;
      const trigIdx = path.findIndex(x => x.hhmm >= w.trigH);
      if (trigIdx < 0) continue;
      const entry = path[trigIdx].sp;
      const vwap = path.slice(0, trigIdx + 1).reduce((a, x) => a + x.sp, 0) / (trigIdx + 1);
      if (!(dirn > 0 ? entry >= vwap : entry <= vwap)) continue;
      const risk = Math.abs(entry - vwap);
      if (!(risk > 0)) continue;
      const tgt = entry + dirn * RR * risk;
      let outcome = 'eod', r = null, bucket = null, bucketKey = null;
      for (const x of path.slice(trigIdx)) {
        const key = Math.floor(Number(x.hhmm) / 5) * 5;
        if (bucketKey !== key) {
          if (bucket != null && (dirn > 0 ? bucket <= vwap : bucket >= vwap)) { outcome = 'sl'; r = -1; break; }
          bucketKey = key;
        }
        bucket = x.sp;
        if (dirn > 0 ? x.sp >= tgt : x.sp <= tgt) { outcome = 'tgt'; r = RR; break; }
      }
      if (r == null) r = ((path.at(-1).sp - entry) * dirn) / risk;
      const trade = { sym: b.s, r: +r.toFixed(2), outcome };

      // v2 = the old rules (1.2% floor, no sector/daily/accel filters)
      res.v2.push(trade);

      // v3 = owner's 4 refinements
      const sec = sectorMap.get(b.s);
      const secMed = sec ? sectorMedian(sec) : null;
      const sectorHot = secMed != null && secMed > SECTOR_CAP;
      const moveOk = Math.abs(move) >= MOVE_FLOOR;
      const dailyOk = dailyAgrees(b.s, dirn);
      let accelOk = true;
      if (w.accel) {
        const p15 = path.filter(x => x.hhmm <= '1015').at(-1);
        accelOk = p15 != null && Math.abs((entry - p15.sp)) >= 0.8; // the leg is starting NOW
      }
      if (sectorHot) continue;
      if (!moveOk) continue;
      if (!dailyOk) continue;
      if (!accelOk) continue;
      f3++;
      res.v3.push(trade);
    }

    const sum = list => +list.reduce((a, x) => a + x.r, 0).toFixed(2);
    grand.v2 += sum(res.v2); grand.v3 += sum(res.v3);
    firedV2 += f2; firedV3 += f3; tradedV2 += res.v2.length; tradedV3 += res.v3.length;
    const tag = `${day.date} ${w.tag}`;
    const slc = list => list.filter(x => x.outcome === 'sl').length;
    const tgc = list => list.filter(x => x.outcome === 'tgt').length;
    console.log(`${tag}: NIFTY ${niftySide} (${niftyPct.toFixed(2)}%) · v2: fired ${f2} traded ${res.v2.length} SL ${slc(res.v2)} TGT ${tgc(res.v2)} R ${sum(res.v2)} | v3: fired ${f3} traded ${res.v3.length} SL ${slc(res.v3)} TGT ${tgc(res.v3)} R ${sum(res.v3)}`);
    for (const x of res.v3) console.log('    v3 trade:', JSON.stringify(x));
  }
}

console.log(`\nTOTALS · v2 (old rules): fired ${firedV2} traded ${tradedV2} R ${grand.v2.toFixed(2)} | v3 (+4 refinements): fired ${firedV3} traded ${tradedV3} R ${grand.v3.toFixed(2)}`);
console.log('Backtest-only — nothing wired to live cards or Telegram.');
