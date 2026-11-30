#!/usr/bin/env node

// Offline-only comparison: replay stored futures, value flip exits from stored option snapshots.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCte, liveCandles, toBars } from '../server/cte.mjs';
import { flipDue } from '../server/cteFlip.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.resolve(ROOT, process.env.MF_DATA_DIR || 'server/data');
const MINUTE = 60_000;
const IST_OFFSET = 5.5 * 60 * MINUTE;
const DEFAULT_FROM = '2026-11-18';
const DEFAULT_TO = '2026-11-30';

function usage() {
  console.log('Usage: node scripts/cteFlipBacktest.mjs [from-date] [to-date]');
  console.log(`Defaults: ${DEFAULT_FROM} ${DEFAULT_TO}`);
  console.log('Reads persisted observations, futures candles, and option snapshots only.');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readFutures(date, symbol, cache) {
  const key = `${date}|${symbol}`;
  if (cache.has(key)) return cache.get(key);
  const file = path.join(DATA_DIR, 'dhan', date, 'futures', `${symbol}.json`);
  const snapshot = readJson(file);
  if (!snapshot || !Array.isArray(snapshot.months)) {
    cache.set(key, null);
    return null;
  }
  const months = [...snapshot.months].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const near = months.find(month => String(month.date) >= date) ?? months[0];
  if (!near || !Number.isFinite(Number(near.prevClose))) {
    cache.set(key, null);
    return null;
  }
  const result = { near: { prevClose: Number(near.prevClose) }, candles: liveCandles([near], date) };
  cache.set(key, result);
  return result;
}

function resolutionTime(outcome, fallback) {
  for (const value of [outcome?.hitAt, outcome?.resolvedAt, outcome?.at, outcome?.followThrough?.lastAt]) {
    const timestamp = Number(value);
    if (Number.isFinite(timestamp) && timestamp > 0) return timestamp;
  }
  return fallback;
}

function findFirstFlip(card, futures, resolvedAt) {
  const entryAt = Number(card.at);
  const candles = futures.candles.filter(candle => Number(candle.at) >= entryAt && Number(candle.at) < resolvedAt);
  if (!candles.length) return null;

  let previous = null;
  for (const bar of toBars(candles, 5)) {
    // toBars uses an IST wall-clock value encoded as UTC; convert its bucket back to epoch time.
    const closeAt = Number(bar.at) - IST_OFFSET + 5 * MINUTE;
    if (closeAt >= resolvedAt) break;
    const prefix = candles.filter(candle => Number(candle.at) < closeAt);
    const current = computeCte(prefix, Number(futures.near.prevClose), card.bias);
    if (!current?.enough || !Number.isFinite(Number(current.score))) continue;
    const point = { t: closeAt, score: Number(current.score), grade: current.grade ?? '—' };
    if (previous) {
      const due = flipDue({ ...card, ctePath: [previous, point] }, { now: closeAt, firedKeys: new Set() });
      if (due?.due) return { at: closeAt, bar };
    }
    previous = point;
  }
  return null;
}

function optionPriceAt(card, date, exitAt) {
  const side = String(card.side ?? '').toUpperCase();
  const sideIndex = side === 'CE' ? 0 : side === 'PE' ? 1 : -1;
  if (sideIndex < 0) return null;
  const local = new Date(exitAt + IST_OFFSET);
  const exitMinute = local.getUTCHours() * 60 + local.getUTCMinutes();
  const dir = path.join(DATA_DIR, 'dhan', date);
  for (let age = 0; age <= 5; age++) {
    const minute = exitMinute - age;
    if (minute < 0) break;
    const name = `${String(Math.floor(minute / 60)).padStart(2, '0')}${String(minute % 60).padStart(2, '0')}.json`;
    const snapshot = readJson(path.join(dir, name));
    if (!snapshot) continue;
    if (!Array.isArray(snapshot?.series)) continue;
    const series = snapshot.series.find(item => item?.s === card.symbol && item?.e === card.expiry);
    if (!series || !Array.isArray(series.r)) continue;
    const at = Number(series.t ?? snapshot.t);
    if (!Number.isFinite(at) || at > exitAt || at < exitAt - 5 * MINUTE) continue;
    const row = series.r.find(item => Number(item?.[0]) === Number(card.strike) && Number(item?.[1]) === sideIndex);
    const ltp = Number(row?.[2]);
    if (Number.isFinite(ltp)) return { at, ltp };
  }
  return null;
}

function settledResult(outcome) {
  const status = String(outcome?.status ?? '').toLowerCase();
  const r = Number(outcome?.r);
  if (!['sl', 'tgt1'].includes(status) || !Number.isFinite(r)) return null;
  return { status, r };
}

function flipExitResult(card, quote) {
  const entry = Number(card.entry);
  const stop = Number(card.sl);
  const target = Number(card.tgt1);
  const risk = entry - stop;
  if (!quote || !Number.isFinite(entry) || !Number.isFinite(stop) || risk <= 0) return null;
  const r = (quote.ltp - entry) / risk;
  return { status: quote.ltp <= stop ? 'sl' : quote.ltp >= target ? 'tgt1' : 'other', r };
}

function summarize(rows) {
  const valid = rows.filter(row => row?.result && Number.isFinite(row.result.r));
  const sl = valid.filter(row => row.result.status === 'sl').length;
  const tgt1 = valid.filter(row => row.result.status === 'tgt1').length;
  const netR = valid.reduce((sum, row) => sum + row.result.r, 0);
  return { cards: valid.length, sl, tgt1, other: valid.length - sl - tgt1, netR };
}

function fixed(value) {
  return Number.isFinite(value) ? value.toFixed(2) : '—';
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    usage();
    return;
  }
  const from = args[0] ?? DEFAULT_FROM;
  const to = args[1] ?? DEFAULT_TO;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
    usage();
    console.log('Dates must be ordered YYYY-MM-DD values.');
    return;
  }

  const observations = readJson(path.join(DATA_DIR, 'observations.json'));
  const cards = Array.isArray(observations?.cards) ? observations.cards : [];
  const futuresCache = new Map();
  const evaluated = { baseline: [], flip: [], hysteresis: [] };
  let resolved = 0;
  let noFutures = 0;
  let unpricedFlip = 0;
  let flipsFound = 0;

  for (const card of cards) {
    const date = String(card?.date ?? '');
    if (date < from || date > to || !card?.symbol || !Number.isFinite(Number(card.at))) continue;
    const outcome = card.outcome;
    const baseline = settledResult(outcome);
    if (!baseline) continue;
    resolved += 1;
    const endAt = resolutionTime(outcome, Number(card.at) + 6 * 60 * MINUTE);
    const future = readFutures(date, card.symbol, futuresCache);
    if (!future) {
      noFutures += 1;
      continue;
    }
    const flip = findFirstFlip(card, future, endAt);
    evaluated.baseline.push({ card, result: baseline });
    if (!flip) {
      evaluated.flip.push({ card, result: baseline, baseline });
      evaluated.hysteresis.push({ card, result: baseline, baseline });
      continue;
    }
    flipsFound += 1;

    const flipQuote = optionPriceAt(card, date, flip.at);
    const flipResult = flipExitResult(card, flipQuote);
    if (flipResult) evaluated.flip.push({ card, result: flipResult, baseline });
    else {
      unpricedFlip += 1;
      evaluated.flip.push({ card, result: null, baseline });
    }

    const hysteresisAt = flip.at + 5 * MINUTE;
    if (endAt <= hysteresisAt) {
      evaluated.hysteresis.push({ card, result: baseline, baseline });
    } else {
      const quote = optionPriceAt(card, date, hysteresisAt);
      const result = flipExitResult(card, quote);
      if (result) evaluated.hysteresis.push({ card, result, baseline });
      else {
        unpricedFlip += 1;
        evaluated.hysteresis.push({ card, result: null, baseline });
      }
    }
  }

  const rows = [
    ['Hold to current outcome', evaluated.baseline],
    ['Exit at flip 5m close', evaluated.flip],
    ['Exit at flip +1 bar', evaluated.hysteresis],
  ];
  console.log(`CTE flip backtest ${from}..${to} | resolved=${resolved} | futures-missing=${noFutures} | flips=${flipsFound} | flip-exits-unpriced=${unpricedFlip}`);
  console.log('Policy                    Cards    SL  TGT1 Other     Net R  ΔR/card vs baseline');
  for (const [label, results] of rows) {
    const stats = summarize(results);
    const compared = results.filter(row => row?.result && row?.baseline);
    const baselineR = compared.reduce((sum, row) => sum + row.baseline.r, 0);
    const policyR = compared.reduce((sum, row) => sum + row.result.r, 0);
    const delta = compared.length ? (policyR - baselineR) / compared.length : 0;
    console.log(`${label.padEnd(25)} ${String(stats.cards).padStart(5)} ${String(stats.sl).padStart(5)} ${String(stats.tgt1).padStart(5)} ${String(stats.other).padStart(5)} ${fixed(stats.netR).padStart(8)} ${fixed(delta).padStart(12)}`);
  }
  console.log('Exit marks use the latest stored option LTP at/before each 5m close (max age 5m); sampled marks are not fills or exact OHLC.');

  const hysteresis = evaluated.hysteresis.filter(row => row?.result && row?.baseline);
  const hysteresisStats = summarize(hysteresis);
  const comparableBaseR = hysteresis.reduce((sum, row) => sum + row.baseline.r, 0);
  const comparablePolicyR = hysteresis.reduce((sum, row) => sum + row.result.r, 0);
  const deltaPerCard = hysteresis.length ? (comparablePolicyR - comparableBaseR) / hysteresis.length : 0;
  const gate = hysteresis.length >= 40 && deltaPerCard >= 0.10 && hysteresisStats.sl * 2 >= hysteresisStats.tgt1;
  console.log(`S4 EV gate: ${gate ? 'PASS' : 'FAIL'} | cards=${hysteresis.length} (>=40), delta=${fixed(deltaPerCard)}R/card (>=+0.10), SL=${hysteresisStats.sl}, TGT1=${hysteresisStats.tgt1} (SL >= half TGT1)`);
}

main();
