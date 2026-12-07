// canbeloFull.mjs — fetch futures 1-min candles WITH volume from Dhan
// /charts/intraday for every trading day Nov 18–Dec 4 (the captured futures
// candles carry no volume — this is the missing piece for RVOL + MoneyFlow),
// persist them to server/data/fut-vol/<date>/<SYM>.json, then grade the
// CanBELo filter set over the volume-capable series.
//
// REST-ONLY (never provider.init — WS slot rule), paced ~2.2s/call with
// 429 backoff, resumable (existing fut-vol files are kept). Overnight job.
// Usage: node --max-old-space-size=4096 scripts/canbeloFull.mjs
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { loadSectorMap } from '../server/orb.mjs';

const DATES = (process.env.BT_DATES ?? '2026-12-01,2026-12-02,2026-12-03,2026-12-04').split(','); // older dates: Dhan intraday out of range (DH-907)
const TOKEN = readFileSync('.env', 'utf8').match(/^DHAN_ACCESS_TOKEN=(.+)$/m)?.[1]?.trim();
const OUT_ROOT = 'server/data/fut-vol';
const PACE_MS = Number(process.env.PACE_MS ?? 5000);
const RR = 2;
const OI_FLOOR = 6;

if (!TOKEN) { console.error('no token in .env'); process.exit(1); }

// master rows: current Dec-2026 contracts (stable securityIds, continuous series)
const master = readFileSync('data/.dhan-master.csv', 'utf8').split('\n');
const contracts = [];
for (const line of master) {
  if (!line.includes('-Dec2026-FUT')) continue;
  const c = line.split(',');
  const exch = c[0], segByte = c[1], secId = c[2], instrument = c[3];
  const tradeSym = c[5];
  if (instrument !== 'FUTSTK' && instrument !== 'FUTIDX') continue;
  const base = tradeSym.replace(/-Dec2026-FUT$/i, '').toUpperCase();
  if (!base) continue;
  if (!contracts.some(x => x.base === base)) contracts.push({ base, secId, exch, instrument, tradeSym });
}
console.log(`contracts with Dec-2026 futures: ${contracts.length}`);
const symFilter = existsSync('server/data/canbelo-symbols.txt') ? new Set(readFileSync('server/data/canbelo-symbols.txt', 'utf8').split('\n').map(x => x.trim()).filter(Boolean)) : null;
const filtered = symFilter ? contracts.filter(c => symFilter.has(c.base)) : contracts;
console.log(`symbol filter: ${filtered.length} of ${contracts.length}`);
console.error('STEP: master parsed');

function chartIntraday(secId, date) {
  const body = JSON.stringify({ securityId: secId, exchangeSegment: 'NSE_FNO', instrument: contracts.find(c => c.secId === secId)?.instrument, expiry: '2026-12-29', oi: true, interval: 1, fromDate: date, toDate: date });
  const stdout = execFileSync('curl', ['-s', '--max-time', '25', '-X', 'POST', 'https://api.dhan.co/v2/charts/intraday', '-H', `access-token: ${TOKEN}`, '-H', 'Content-Type: application/json', '-d', body], { maxBuffer: 64 * 1024 * 1024 });
  const d = JSON.parse(stdout.toString());
  if (!d.open) throw Object.assign(new Error(d.errorMessage ?? 'no data'), { code: d.errorCode ? 429 : res_status(d) });
  const out = [];
  for (let i = 0; i < d.open.length; i++) {
    const v = d.volume?.[i];
    const ts = d.timestamp?.[i];
    if (!d.open[i] || !ts) continue;
    const hhmm = new Date(ts * 1000 + 19_800_000).toISOString().slice(11, 16).replace(':', '');
    if (hhmm < '0915' || hhmm > '1530') continue; // session filter
    out.push({ k: hhmm, o: d.open[i], h: d.high[i], l: d.low[i], c: d.close[i], v: Number.isFinite(v) && v >= 0 ? v : 0 });
  }
  return out;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
mkdirSync(OUT_ROOT, { recursive: true });
for (const d of DATES) mkdirSync(`${OUT_ROOT}/${d}`, { recursive: true });

let fetched = 0, skipped = 0, errors = 0, backoffs = 0;
const t0 = Date.now();
const volCandles = new Map(); // base -> [{key, o,h,l,c,v, sessionStart}]
const sectorMap = loadSectorMap('public/underlyings.json');

console.error('STEP: entering fetch loop');
for (const ct of filtered) {
  console.error(`STEP: fetching ${ct.base} (${ct.secId})`);
  const per = new Map(); // date -> candles
  let haveAny = false;
  for (const date of DATES) {
    const out = `${OUT_ROOT}/${date}/${ct.base}.json`;
    if (existsSync(out)) {
      try {
        const j = JSON.parse(readFileSync(out, 'utf8'));
        per.set(date, j.candles);
        if (j.candles.length) haveAny = true;
        skipped++;
        continue;
      } catch { }
    }
    let got = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        got = await chartIntraday(ct.secId, date);
        break;
      } catch (e) {
        if (e.code === 429) { backoffs++; console.error(`429 backoff ${30 + attempt * 30}s · ${ct.base} ${date} (fetched ${fetched})`); await sleep(30_000 + attempt * 30_000); continue; }
        if (e.code === 401) { console.error('401 — token expired mid-run, aborting'); process.exit(2); }
        console.error(`fetch fail ${ct.base} ${date}: ${e.message.slice(0, 80)}`);
        break;
      }
    }
    if (got && got.length) {
      per.set(date, got);
      mkdirSync(`${OUT_ROOT}/${date}`, { recursive: true }); // BUG FIX: dir was never created — writeFileSync threw ENOENT → instant crash → relaunch loop
      writeFileSync(out, JSON.stringify({ date, symbol: ct.base, candles: got }));
      haveAny = true;
      fetched++;
    } else errors++;
    await sleep(PACE_MS);
  }
  if (!haveAny) continue;

  // continuous series → 15m bars (session-aware)
  const all = [];
  for (const d of DATES) for (const c of per.get(d) ?? []) all.push(c);
  all.sort((a, b) => Number(a.k ?? a.at ?? a.c) - Number(b.k ?? b.at ?? b.c));
  // rebuild bars with timestamps from date+key
  const bars = [];
  for (const d of DATES) {
    for (const c of per.get(d) ?? []) {
      const hh = c.k.slice(0, 2), mm = c.k.slice(2);
      const t = Date.parse(`${d}T${hh}:${mm}:00+05:30`);
      const b = bars.at(-1);
      if (!b || b.key !== c.k || c.t - b.at > 5 * 60_000) bars.push({ key: c.k, at: t, sessionStart: true, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
      else { b.h = Math.max(b.h, c.h); b.l = Math.min(b.l, c.l); b.c = c.c; b.v += c.v; }
    }
  }
  if (bars.length < 40) continue;

  volCandles.set(ct.base, bars);
}

console.log(`fetch done: fetched ${fetched} · resumed ${skipped} · empty/errors ${errors} · backoffs ${backoffs} · ${(Date.now() - t0) / 60000 | 0} min`);

// ── indicators + CanBELo grading on volume-capable bars ─────────────────
const ema = (arr, n) => { const k = 2 / (n + 1); const out = []; let e = arr[0]; arr.forEach((v, i) => { e = i ? v * k + e * (1 - k) : v; out.push(e); }); return out; };
const rsi = (closes, n = 14) => { const out = Array(n).fill(null); let g = 0, l = 0; for (let i = 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; const up = Math.max(0, d), dn = Math.max(0, -d); if (i <= n) { g += up; l += dn; if (i === n) { g /= n; l /= n; out[i] = 100 - 100 / (1 + g / (l || 1e-9)); } } else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; out[i] = 100 - 100 / (1 + g / (l || 1e-9)); } } return out; };
const cci = (bars, n = 20) => { const out = []; for (let i = 0; i < bars.length; i++) { if (i < n - 1) { out.push(null); continue; } const w = bars.slice(i - n + 1, i + 1).map(b => (b.h + b.l + b.c) / 3); const ma = w.reduce((a, b) => a + b, 0) / n; const md = w.reduce((a, x) => a + Math.abs(x - ma), 0) / n; out.push(md ? (w.at(-1) - ma) / (0.015 * md) : null); } return out; };
function adx(bars, n = 14) { const out = Array(n).fill(null); let tr = 0, pS = 0, mS = 0, adxV = null; for (let i = 1; i < bars.length; i++) { const b = bars[i], p = bars[i - 1]; const t = Math.max(b.h - p.h, Math.abs(b.h - p.l), Math.abs(b.l - p.c)); const up = b.h - p.h, dn = p.l - b.l; const sI = up > dn && up > 0 ? up : 0; const dI = dn > up && dn > 0 ? dn : 0; if (i <= n) { tr += t; pS += sI; mS += dI; if (i === n) { pS /= n; mS /= n; tr /= n; } } else { tr = tr - tr / n + t; pS = pS - pS / n + sI; mS = mS - mS / n + dI; } if (i >= n) { const dx = 100 * Math.abs(pS - mS) / ((pS + mS) || 1e-9); adxV = adxV == null ? dx : (adxV * (n - 1) + dx) / n; out[i] = adxV; } } return out; }
function mfi(bars, n = 14) { const out = Array(n).fill(null); let pos = 0, neg = 0; const tp = bars.map(b => (b.h + b.l + b.c) / 3); for (let i = 1; i < bars.length; i++) { const mf = tp[i] * (bars[i].v || 0); if (i <= n) { if (tp[i] > tp[i - 1]) pos += mf; else neg += mf; if (i === n) out[i] = 100 - 100 / (1 + pos / (neg || 1e-9)); } else { if (tp[i] > tp[i - 1]) { pos += mf; neg -= mf; } else { neg += mf; pos -= mf; } pos = Math.max(0, pos); neg = Math.max(0, neg); out[i] = 100 - 100 / (1 + pos / (neg || 1e-9)); } } return out; }
function psar(bars, step = 0.02, max = 0.2) { const out = []; let up = true, af = step, s = bars[0].l, ep = bars[0].h; for (let i = 1; i < bars.length; i++) { s = s + af * (ep - s); if (up) { if (bars[i].l < s) { up = false; s = ep; ep = bars[i].l; af = step; } else if (bars[i].h > ep) { ep = bars[i].h; af = Math.min(max, af + step); } } else { if (bars[i].h > s) { up = true; s = ep; ep = bars[i].h; af = step; } else if (bars[i].l < ep) { ep = bars[i].l; af = Math.min(max, af + step); } } out.push({ sar: s, up }); } return out; }

let fires = 0, win30 = 0;
const fwd30All = [], fwd30Fire = [];
const perFilter = {};

console.error('STEP: fetch loop done, grading');
for (const [sym, bars] of volCandles) {
  if (bars.length < 40) continue;
  const closes = bars.map(b => b.c);
  const e12 = ema(closes, 12), e26 = ema(closes, 26);
  const macd = closes.map((_, i) => e12[i] - e26[i]);
  const sig = ema(macd, 9);
  const r14 = rsi(closes, 14);
  const c20 = cci(bars, 20);
  const a14 = adx(bars, 14);
  const mf14 = mfi(bars, 14);
  const sar = psar(bars);
  const vAvg = bars.map((_, i) => { const w = bars.slice(Math.max(0, i - 20), i + 1).map(b => b.v || 0); return w.reduce((a, b) => a + b, 0) / w.length; });
  for (let i = 30; i < bars.length - 8; i++) {
    const fwd30 = (closes[Math.min(i + 2, bars.length - 1)] - closes[i]) / closes[i] * 100;
    fwd30All.push(fwd30);
    const hourly = (closes[i] - closes[Math.max(0, i - 4)]) / closes[Math.max(0, i - 4)] * 100;
    const sessOpen = bars.filter(b => b.sessionStart && b.at <= bars[i].at).at(-1)?.o ?? bars[0].o;
    const daily = (closes[i] - sessOpen) / sessOpen * 100;
    const flipRecent = sar.slice(Math.max(0, i - 3), i + 1).some(x => x.up) && bars[i].c > sar[i].sar;
    const f = {
      rvol: (bars[i].v || 0) > 1.05 * (vAvg[i] || 0),
      macd: macd[i] > sig[i] && (macd[i] - sig[i]) >= (macd[i - 1] - sig[i - 1]),
      psar: flipRecent,
      cci: (c20[i] ?? -999) > 90,
      rsi: (r14[i] ?? 0) > 50 && (r14[i] ?? 0) >= (r14[i - 1] ?? 0),
      adx: (a14[i] ?? 0) >= 15 && (a14[i] ?? 0) <= 30,
      mfi: (mf14[i] ?? 0) > 50,
      dayCap: daily < 9.5,
      hrCap: hourly < 10,
    };
    for (const [k, v] of Object.entries(f)) {
      perFilter[k] = perFilter[k] ?? { total: 0, trueN: 0, trueR: 0 };
      perFilter[k].total++;
      if (v) { perFilter[k].trueN++; perFilter[k].trueR += fwd30; }
    }
    if (Object.values(f).every(Boolean)) {
      fires++; fwd30Fire.push(fwd30);
      if (fwd30 > 0) win30++;
    }
  }
}

const avg = a => a.length ? (a.reduce((x, y) => x + y, 0) / a.length).toFixed(3) : '0';
const pos = a => a.length ? Math.round(100 * a.filter(x => x > 0).length / a.length) : 0;
console.log(`bars: ${fwd30All.length} · baseline fwd30 avg ${avg(fwd30All)}% · positive ${pos(fwd30All)}%`);
console.log(`ALL-9-filters fires: ${fires} · fwd30 avg ${avg(fwd30Fire)}% · positive ${pos(fwd30Fire)}%`);
console.log('per-filter (true-rate · avg fwd30 when true):');
for (const [k, v] of Object.entries(perFilter)) console.log(`  ${k}: ${v.trueN}/${v.total} (${Math.round(100 * v.trueN / v.total)}%) · ${v.trueN ? (v.trueR / v.trueN).toFixed(3) : '0'}%`);
const basePos = pos(fwd30All), firePos = pos(fwd30Fire);
console.log(`\nVERDICT: fires ${fires >= 40 ? '≥40 ✓' : '<40 ✗'} · win-rate lift ${firePos - basePos >= 8 ? '+8pp+ ✓' : 'insufficient ✗'} · avg lift ${(Number(avg(fwd30Fire)) - Number(avg(fwd30All))).toFixed(3)}pp`);
console.log('Live decision ONLY after these numbers are reviewed by the owner.');
