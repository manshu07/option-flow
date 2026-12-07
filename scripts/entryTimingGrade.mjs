// entryTimingGrade.mjs v1 shadow — ENTRY_TIMING_GRADE_SPEC grading
// (owner approved shadow 2026-12-07). POST-CLOSE ONLY (heavy rule).
//
// Per card: trigger minute = first minute that day |spot move| >= 1.0% in the
// card's direction (archive sp vs pc, same streaming loader as the watcher
// backtest). Tag = delta(card.at − trigger): EARLY <=15min, ON-TIME <=60min
// or golden window, LATE otherwise / after 13:00. Join stored outcome for a
// per-tag win table. Read-only; no server or store changes.
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const ARCHIVE_DIR = 'server/data/archives/dhan';
const RAW_DIR = 'server/data/dhan';
const IST = 19_800_000;
const TRIGGER = 0.01;

function loadDate(date) {
  const rawDir = `${RAW_DIR}/${date}`;
  const gz = `${ARCHIVE_DIR}/${date}.json.gz`;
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

function moves(slice) {
  const out = [];
  const marker = '"s":"';
  let pos = slice.indexOf(marker);
  while (pos >= 0) {
    const nameStart = pos + marker.length;
    const nameEnd = slice.indexOf('"', nameStart);
    const blockEnd = slice.indexOf(marker, nameStart);
    const block = slice.slice(nameStart - 1, blockEnd < 0 ? slice.length : blockEnd);
    const sp = block.match(/"sp":(-?[\d.]+)/), pc = block.match(/"pc":(-?[\d.]+)/);
    if (sp && pc) {
      const a = Number(sp[1]), b = Number(pc[1]);
      if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0)
        out.push({ s: slice.slice(nameStart, nameEnd), move: a / b - 1 });
    }
    pos = blockEnd;
  }
  return out;
}

const hhmmMin = h => Number(h.slice(0, 2)) * 60 + Number(h.slice(2));
const dayOf = t => new Date(t + IST).toISOString().slice(0, 10);
const minOf = t => { const d = new Date(t + IST); return d.getUTCHours() * 60 + d.getUTCMinutes(); };

const obs = JSON.parse(readFileSync('server/data/observations.json', 'utf8'));
const cards = (obs.cards ?? obs).filter(c => (c.createdAt ?? c.at) > 0 && c.symbol);

// trigger minutes per date+symbol+direction, one forward pass per date
const triggers = new Map(); // `${date}|${sym}|${dir}` -> minute
const dates = [...new Set(cards.map(c => dayOf(c.createdAt ?? c.at)))].sort();
for (const date of dates) {
  const loader = loadDate(date);
  if (!loader || !Array.isArray(loader.minutes)) continue;
  for (const hhmm of loader.minutes) {
    if (!/^\d{4}$/.test(hhmm)) continue;
    const slice = loader.slice(hhmm);
    if (!slice) continue;
    const m = hhmmMin(hhmm);
    if (m < 555 || m > 930) continue;
    for (const r of moves(slice)) {
      const dir = r.move >= TRIGGER ? 'bull' : r.move <= -TRIGGER ? 'bear' : null;
      if (!dir) continue;
      const key = `${date}|${r.s}|${dir}`;
      if (!triggers.has(key)) triggers.set(key, m);
    }
  }
}

const WIN = new Set(['tgt1', 'tgt2', 'target', 'win', 'booked']);
const grade = c => {
  const dir = /PE|bear/i.test(String(c.type ?? '') + String(c.direction ?? c.bias ?? '')) ? 'bear' : 'bull';
  const t = c.createdAt ?? c.at;
  const key = `${dayOf(t)}|${c.symbol}|${dir}`;
  const trig = triggers.get(key);
  const ent = minOf(t);
  if (trig == null) return { tag: 'no-trigger', delta: null, win: false, status: c.outcome?.status ?? 'open' };
  const delta = ent - trig;
  let tag;
  if (delta <= 15) tag = 'EARLY';
  else if (delta <= 60 || (ent >= 630 && ent <= 645)) tag = 'ON-TIME';
  else tag = 'LATE';
  const status = String(c.outcome?.status ?? 'open').toLowerCase();
  const win = [...WIN].some(w => status.includes(w));
  return { tag, delta, win, status: c.outcome?.status ?? 'open' };
};

const rows = cards.map(c => ({ sym: c.symbol, at: c.createdAt ?? c.at, ...grade(c) }));
const out = [];
const tags = ['EARLY', 'ON-TIME', 'LATE', 'no-trigger'];
for (const tag of tags) {
  const g = rows.filter(r => r.tag === tag);
  const resolved = g.filter(r => !['open', 'eod-open', 'pending'].includes(String(r.status).toLowerCase()));
  const wins = resolved.filter(r => r.win);
  out.push(`${tag}: ${g.length} cards | resolved ${resolved.length} | win ${wins.length} (${(100 * wins.length / Math.max(1, resolved.length)).toFixed(0)}%) | median delta ${g.length ? median(g.map(r => r.delta ?? -1)) : '—'}min`);
}
function median(a) { const b = a.filter(x => x >= 0).sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : '—'; }
const report = [`ENTRY TIMING SHADOW — ${dates[0]}..${dates.at(-1)} (${cards.length} cards)`, ...out, '', 'per-card:', ...rows.map(r => `  ${dayOf(r.at)} ${r.sym.padEnd(12)} ${r.tag.padEnd(10)} delta=${r.delta ?? '—'} status=${r.status}`)].join('\n');
writeFileSync('scripts/entryTiming-results-latest.txt', report);
console.log(report.split('\n').slice(0, 5).join('\n'));
