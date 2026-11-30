#!/usr/bin/env node

// Offline disk-only replay. Copies journal rowFor expiry semantics exactly; no REST or WS provider.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.resolve(ROOT, process.env.MF_DATA_DIR || 'server/data');
const PROVIDER_ID = process.env.MF_PROVIDER_ID || 'dhan';
const MINUTE_MS = 60_000;
const IST_OFFSET_MS = 5.5 * 60 * MINUTE_MS;
const DTE_BUCKETS = ['0-1', '2-7', '8+'];
const REPORT_PATH = path.join(DATA_DIR, 'sl-noise-width.json');

function validDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

function localDate(at) {
  return new Date(at + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function dteBucket(days) {
  if (!Number.isFinite(days) || days < 0) return null;
  if (days <= 1) return '0-1';
  if (days <= 7) return '2-7';
  return '8+';
}

export function daysToExpiry(date, expiry) {
  if (!validDate(date) || !validDate(expiry)) return null;
  return (Date.parse(`${expiry}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / (24 * 60 * MINUTE_MS);
}

export function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const position = Math.min(1, Math.max(0, p)) * (sorted.length - 1);
  const low = Math.floor(position), high = Math.ceil(position);
  return Math.round((sorted[low] + (sorted[high] - sorted[low]) * (position - low)) * 100) / 100;
}

/** Matches journal.mjs rowFor: use next only when its expiry exactly matches the card. */
export function rowFor(card, series) {
  const rows = typeof card.expiry === 'string' && series?.next?.e === card.expiry ? series.next.r : series?.r;
  const side = card.side === 'CE' ? 0 : 1;
  return rows?.find(row => Array.isArray(row) && row[0] === card.strike && row[1] === side) ?? null;
}

export function measurePremiumPath(target, inputPoints) {
  const points = inputPoints.filter(point => Number.isFinite(point?.at) && Number.isFinite(point?.ltp) && point.ltp > 0)
    .sort((a, b) => a.at - b.at);
  const entry = Number(target.entry);
  if (!(entry > 0) || !points.length) return null;

  let lowPoint = points[0], high = points[0].ltp;
  for (const point of points) {
    if (point.ltp < lowPoint.ltp) lowPoint = point;
    high = Math.max(high, point.ltp);
  }
  const proposedStop = Number(target.sl);
  const stop = proposedStop > 0 && proposedStop < entry ? proposedStop : entry * 0.55;
  const tgt1 = Number(target.tgt1);
  const breach = points.find(point => point.ltp <= stop) ?? null;
  const recoveredAfterMae = points.some(point => point.at > lowPoint.at && point.ltp > entry);
  const hitTgt1AfterBreach = Boolean(breach && Number.isFinite(tgt1)
    && points.some(point => point.at > breach.at && point.ltp >= tgt1));
  const maePct = Math.max(0, (entry - lowPoint.ltp) / entry * 100);
  return {
    ...target,
    points,
    maxLtp: high,
    minLtp: lowPoint.ltp,
    maeAt: lowPoint.at,
    maePct: Math.round(maePct * 100) / 100,
    mfePct: Math.round(Math.max(0, (high - entry) / entry * 100) * 100) / 100,
    timeToMaeMinutes: Math.round(Math.max(0, (lowPoint.at - target.at) / MINUTE_MS) * 100) / 100,
    breached45: maePct >= (entry - stop) / entry * 100 - 0.01,
    breachAt: breach?.at ?? null,
    recoveredAfterMae,
    noiseStopped: maePct >= (entry - stop) / entry * 100 - 0.01 && recoveredAfterMae,
    hitTgt1AfterBreach,
  };
}

function summary(records) {
  const maes = records.map(record => record.maePct).filter(Number.isFinite);
  const breached = records.filter(record => record.breachAt != null);
  const noiseStopped = records.filter(record => record.noiseStopped);
  const targetAfterBreach = breached.filter(record => record.hitTgt1AfterBreach);
  const share = (count, total) => total ? Math.round(count / total * 10_000) / 100 : null;
  return {
    count: records.length,
    observedCards: records.filter(record => !record.sampled).length,
    sampledContracts: records.filter(record => record.sampled).length,
    medianMaePct: percentile(maes, 0.5),
    p70MaePct: percentile(maes, 0.7),
    p80MaePct: percentile(maes, 0.8),
    breached45Count: breached.length,
    noiseStoppedCount: noiseStopped.length,
    noiseStoppedSharePct: share(noiseStopped.length, records.length),
    tgt1AfterBreachCount: targetAfterBreach.length,
    tgt1AfterBreachSharePct: share(targetAfterBreach.length, breached.length),
  };
}

export function aggregate(records) {
  const bySymbol = new Map();
  for (const record of records) {
    if (!bySymbol.has(record.symbol)) bySymbol.set(record.symbol, []);
    bySymbol.get(record.symbol).push(record);
  }
  const perSymbol = Object.fromEntries([...bySymbol].sort(([a], [b]) => a.localeCompare(b))
    .map(([symbol, items]) => [symbol, summary(items)]));
  const buckets = Object.fromEntries(DTE_BUCKETS.map(bucket => {
    const items = records.filter(record => record.dteBucket === bucket);
    const symbols = Object.fromEntries([...bySymbol].sort(([a], [b]) => a.localeCompare(b))
      .map(([symbol, all]) => [symbol, summary(all.filter(record => record.dteBucket === bucket))])
      .filter(([, stats]) => stats.count > 0));
    return [bucket, { ...summary(items), perSymbol: symbols }];
  }));
  return { perSymbol, buckets };
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

function makeCardTarget(card, index) {
  if (!card || typeof card.symbol !== 'string' || !Number.isFinite(card.at) || !Number.isFinite(card.entry)
    || !Number.isFinite(card.strike) || !['CE', 'PE'].includes(card.side)) return null;
  const days = daysToExpiry(card.date, card.expiry);
  return {
    id: String(card.id ?? `${card.symbol}|${card.date}|${index}`),
    symbol: card.symbol,
    date: card.date,
    at: card.at,
    expiry: card.expiry ?? null,
    strike: card.strike,
    side: card.side,
    bias: card.bias ?? null,
    entry: card.entry,
    sl: card.sl,
    tgt1: card.tgt1,
    dte: days,
    dteBucket: dteBucket(days),
    sampled: false,
    points: [],
  };
}

export function sampleNearAtm(snapshot, date) {
  const series = (Array.isArray(snapshot?.series) ? snapshot.series : [])
    .filter(item => typeof item?.s === 'string' && item.exchange !== 'MCX' && Number(item.sp) > 0 && Array.isArray(item.r))
    .sort((a, b) => a.s.localeCompare(b.s));
  const targets = [];
  for (const item of series) {
    if (targets.length >= 100) break;
    for (const side of ['CE', 'PE']) {
      const sideIndex = side === 'CE' ? 0 : 1;
      const candidates = item.r.filter(row => Array.isArray(row) && row[1] === sideIndex && Number.isFinite(row[0])
        && Number.isFinite(row[2]) && row[2] > 0);
      candidates.sort((a, b) => Math.abs(a[0] - item.sp) - Math.abs(b[0] - item.sp));
      const row = candidates[0];
      if (!row) continue;
      const entry = row[2];
      const expiry = typeof item.e === 'string' ? item.e : null;
      const days = daysToExpiry(date, expiry);
      targets.push({
        id: `sample:${date}:${item.s}:${expiry ?? 'unknown'}:${row[0]}:${side}`,
        symbol: item.s,
        date,
        at: snapshot.t,
        expiry,
        strike: row[0],
        side,
        bias: side === 'CE' ? 'bullish' : 'bearish',
        entry,
        sl: entry * 0.55,
        tgt1: entry * 1.55,
        dte: days,
        dteBucket: dteBucket(days),
        sampled: true,
        points: [],
      });
      if (targets.length >= 100) break;
    }
  }
  return targets;
}

function addSnapshot(targets, snapshot, date) {
  if (snapshot?.date !== date || !Number.isFinite(snapshot?.t) || localDate(snapshot.t) !== date) return;
  const seriesBySymbol = new Map((Array.isArray(snapshot.series) ? snapshot.series : []).map(series => [series?.s, series]));
  for (const target of targets) {
    const series = seriesBySymbol.get(target.symbol);
    const row = rowFor(target, series);
    if (!row || !Number.isFinite(row[2]) || row[2] <= 0) continue;
    const at = Number.isFinite(series.t) && series.t <= snapshot.t ? series.t : snapshot.t;
    if (at < target.at || localDate(at) !== date) continue;
    target.points.push({ at, ltp: row[2] });
  }
}

function collectDate(date, cards, providerRoot) {
  const dir = path.join(providerRoot, date);
  let names = [];
  try { names = fs.readdirSync(dir).filter(name => /^\d{4}\.json$/.test(name)).sort(); }
  catch { return []; }
  let targets = cards.map(makeCardTarget).filter(Boolean);
  for (const name of names) {
    const snapshot = readJson(path.join(dir, name));
    if (!snapshot) continue;
    if (!targets.length) targets = sampleNearAtm(snapshot, date);
    if (targets.length) addSnapshot(targets, snapshot, date);
  }
  return targets.map(target => measurePremiumPath(target, target.points)).filter(Boolean);
}

function printTable(records, aggregates) {
  console.log('Symbol       DTE  N   median MAE%   p70 MAE%   p80 MAE%   noise-stopped   TGT1 after breach');
  for (const [symbol, stats] of Object.entries(aggregates.perSymbol)) {
    const byDte = Object.fromEntries(DTE_BUCKETS.map(bucket => [bucket, aggregates.buckets[bucket].perSymbol[symbol]]));
    for (const bucket of DTE_BUCKETS) {
      const row = byDte[bucket];
      if (!row) continue;
      const pct = value => value == null ? '—' : `${value.toFixed(2)}%`;
      console.log(`${symbol.padEnd(12)} ${bucket.padEnd(4)} ${String(row.count).padStart(3)} ${pct(row.medianMaePct).padStart(12)} ${pct(row.p70MaePct).padStart(10)} ${pct(row.p80MaePct).padStart(10)} ${pct(row.noiseStoppedSharePct).padStart(14)} ${pct(row.tgt1AfterBreachSharePct).padStart(18)}`);
    }
    if (!DTE_BUCKETS.some(bucket => byDte[bucket])) {
      console.log(`${symbol.padEnd(12)} all  ${String(stats.count).padStart(3)} ${stats.medianMaePct == null ? '—' : stats.medianMaePct.toFixed(2) + '%'}`);
    }
  }
  const observed = records.filter(record => !record.sampled).length;
  const sampled = records.length - observed;
  console.log(`Contracts: ${records.length} (${observed} captured cards, ${sampled} sampled near-ATM contracts).`);
}

export function run(fromDate, toDate = fromDate, { now = Date.now() } = {}) {
  if (!validDate(fromDate) || !validDate(toDate) || fromDate > toDate) throw new Error('dates must be ordered YYYY-MM-DD values');
  const observationStore = readJson(path.join(DATA_DIR, 'observations.json'));
  const cards = Array.isArray(observationStore?.cards) ? observationStore.cards : [];
  const cardsByDate = new Map();
  for (const [index, card] of cards.entries()) {
    if (card?.date < fromDate || card?.date > toDate) continue;
    const target = makeCardTarget(card, index);
    if (!target) continue;
    if (!cardsByDate.has(card.date)) cardsByDate.set(card.date, []);
    cardsByDate.get(card.date).push(card);
  }
  const providerRoot = path.join(DATA_DIR, PROVIDER_ID);
  let dates = [];
  try { dates = fs.readdirSync(providerRoot).filter(validDate).filter(date => date >= fromDate && date <= toDate); }
  catch { /* missing capture directory is an empty offline report */ }
  dates = [...new Set([...dates, ...cardsByDate.keys()])].sort();
  const records = dates.flatMap(date => collectDate(date, cardsByDate.get(date) ?? [], providerRoot));
  const { perSymbol, buckets } = aggregate(records);
  const report = { generatedAt: new Date(now).toISOString(), fromDate, toDate, perSymbol, buckets, contracts: records };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temp = `${REPORT_PATH}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(report, null, 2)}\n`);
  fs.renameSync(temp, REPORT_PATH);
  printTable(records, { perSymbol, buckets });
  console.log(`JSON: ${REPORT_PATH}`);
  if (Object.keys(perSymbol).length < 30) console.log(`DATA WARNING: ${Object.keys(perSymbol).length} symbols recorded; acceptance requires at least 30.`);
  return report;
}

function main() {
  const [, , fromDate, toDate] = process.argv;
  if (!fromDate) {
    console.error('usage: node scripts/slNoiseWidth.mjs <fromDate> [toDate]');
    process.exitCode = 1;
    return;
  }
  try { run(fromDate, toDate ?? fromDate); }
  catch (error) { console.error(`SL noise measurement failed: ${error.message}`); process.exitCode = 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
