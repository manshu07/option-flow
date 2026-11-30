#!/usr/bin/env node

// Offline disk-only policy replay from sl-noise-width.json; no REST or WS provider.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { percentile } from './slNoiseWidth.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.resolve(ROOT, process.env.MF_DATA_DIR || 'server/data');
const REPORT_PATH = path.join(DATA_DIR, 'sl-noise-width.json');
const MINUTE_MS = 60_000;
const BUCKET_MS = 5 * MINUTE_MS;

function round2(value) {
  return Math.round(value * 100) / 100;
}

function snapTick(value) {
  return Math.round(value * 20) / 20;
}

function validContract(record) {
  return record && record.sampled !== true && typeof record.symbol === 'string'
    && Number.isFinite(record.entry) && record.entry > 0
    && Number.isFinite(record.sl) && record.sl > 0 && record.sl < record.entry
    && Number.isFinite(record.tgt1) && record.tgt1 > record.entry
    && Array.isArray(record.points) && record.points.length > 0;
}

export function globalWidths(records) {
  const actual = records.filter(validContract);
  const mae = actual.map(record => record.maePct).filter(Number.isFinite);
  return {
    cardCount: actual.length,
    p70: percentile(mae, 0.7),
    p80: percentile(mae, 0.8),
  };
}

function result(status, at, r) {
  return { status, at, r: round2(r) };
}

/** Uses captured LTPs; close5 mode mirrors journal's pending-bucket stop semantics. */
export function simulatePolicy(record, widthPct, { slEval = 'touch' } = {}) {
  if (!validContract(record) || (slEval !== 'touch' && slEval !== 'close5')) return null;
  const entry = record.entry;
  const stop = widthPct == null ? record.sl : snapTick(entry * (1 - widthPct / 100));
  const risk = entry - stop;
  if (!(stop > 0 && risk > 0)) return null;
  const points = record.points.filter(point => Number.isFinite(point?.at) && Number.isFinite(point?.ltp) && point.ltp > 0)
    .sort((a, b) => a.at - b.at);
  if (!points.length) return null;
  const targetR = round2((record.tgt1 - entry) / risk);
  let pending = null;

  for (const point of points) {
    if (point.ltp >= record.tgt1) return result('tgt1', point.at, targetR);
    if (slEval === 'touch') {
      if (point.ltp <= stop) return result('sl', point.at, -1);
      continue;
    }
    const bucket = Math.floor(point.at / BUCKET_MS);
    if (pending && pending.bucket !== bucket && pending.ltp <= stop) return result('sl', pending.at, -1);
    pending = { bucket, at: point.at, ltp: point.ltp };
  }

  if (slEval === 'close5' && pending?.ltp <= stop) return result('sl', pending.at, -1);
  const last = points.at(-1);
  return result('open', last.at, (last.ltp - entry) / risk);
}

function recoveryAt(record) {
  if (!record.noiseStopped || !Number.isFinite(record.maeAt)) return null;
  return record.points.find(point => point.at > record.maeAt && point.ltp > record.entry)?.at ?? null;
}

function summarize(records, widthPct, options, baselineResults) {
  const rows = records.map((record, index) => {
    const outcome = simulatePolicy(record, widthPct, options);
    if (!outcome) return null;
    const baseline = baselineResults?.[index] ?? simulatePolicy(record, null, options);
    const recoveredAt = recoveryAt(record);
    const stoppedAsNoise = record.noiseStopped === true && baseline?.status === 'sl'
      && recoveredAt != null && baseline.at <= recoveredAt;
    const avoided = stoppedAsNoise
      && (outcome.status !== 'sl' || outcome.at > recoveredAt);
    return { record, outcome, avoided };
  }).filter(Boolean);
  const slCount = rows.filter(row => row.outcome.status === 'sl').length;
  const tgt1Count = rows.filter(row => row.outcome.status === 'tgt1').length;
  return {
    rows,
    cards: rows.length,
    slCount,
    tgt1Count,
    openCount: rows.length - slCount - tgt1Count,
    netR: round2(rows.reduce((sum, row) => sum + row.outcome.r, 0)),
    noiseStopsAvoided: rows.filter(row => row.avoided).length,
  };
}

export function evaluateGate({ cards, current, p80 }) {
  const deltaPerCard = cards ? (p80.netR - current.netR) / cards : Number.NEGATIVE_INFINITY;
  const reasons = [];
  if (cards < 40) reasons.push(`only ${cards} cards; requires at least 40`);
  if (deltaPerCard < 0.10) reasons.push(`p80 improves ${round2(deltaPerCard)}R/card; requires at least +0.10R/card`);
  if (p80.slCount === 0) reasons.push('p80 SL count is zero; a stop that never fires is not a stop');
  if (p80.slCount * 2 < p80.tgt1Count) reasons.push(`p80 SL ${p80.slCount} is below half its TGT1 count ${p80.tgt1Count}`);
  return { pass: reasons.length === 0, deltaPerCard: round2(deltaPerCard), reasons };
}

export function compareWidths(report, { slEval = 'touch' } = {}) {
  const contracts = Array.isArray(report?.contracts) ? report.contracts.filter(validContract) : [];
  const widths = globalWidths(contracts);
  if (widths.p70 == null || widths.p80 == null) return { widths, slEval, current: null, p70: null, p80: null, gate: evaluateGate({ cards: 0, current: { netR: 0 }, p80: { netR: 0, slCount: 0, tgt1Count: 0 } }) };

  const comparable = contracts.filter(record => simulatePolicy(record, null, { slEval })
    && simulatePolicy(record, widths.p70, { slEval })
    && simulatePolicy(record, widths.p80, { slEval }));
  const baselineResults = comparable.map(record => simulatePolicy(record, null, { slEval }));
  const policies = {
    current: summarize(comparable, null, { slEval }, baselineResults),
    p70: summarize(comparable, widths.p70, { slEval }, baselineResults),
    p80: summarize(comparable, widths.p80, { slEval }, baselineResults),
  };
  const cards = comparable.length;
  return { widths, slEval, ...policies, gate: evaluateGate({ cards, current: policies.current, p80: policies.p80 }) };
}

export function printComparison(comparison) {
  console.log(`SL width replay | stop=${comparison.slEval} | cards=${comparison.widths.cardCount} | widths are global observed MAE quantiles`);
  console.log('Policy        Width%   Cards    SL  TGT1  Open    Net R   Avg R  Noise-stops avoided');
  const policies = [
    ['Current -45%', '45.00', comparison.current],
    ['p70-MAE', comparison.widths.p70, comparison.p70],
    ['p80-MAE', comparison.widths.p80, comparison.p80],
  ];
  for (const [name, width, stats] of policies) {
    if (!stats) {
      console.log(`${String(name).padEnd(13)} ${String(width ?? '—').padStart(7)}  no comparable data`);
      continue;
    }
    const avg = stats.cards ? round2(stats.netR / stats.cards).toFixed(2) : '—';
    console.log(`${String(name).padEnd(13)} ${Number(width).toFixed(2).padStart(7)} ${String(stats.cards).padStart(6)} ${String(stats.slCount).padStart(5)} ${String(stats.tgt1Count).padStart(5)} ${String(stats.openCount).padStart(5)} ${stats.netR.toFixed(2).padStart(8)} ${avg.padStart(7)} ${String(stats.noiseStopsAvoided).padStart(19)}`);
  }
  if (comparison.gate.pass) {
    console.log(`GATE PASS: p80 adds ${comparison.gate.deltaPerCard.toFixed(2)}R/card over ${comparison.p80.cards} cards and retains SL >= half TGT1. Proposal only: SL_WIDTH_PCT=${comparison.widths.p80.toFixed(2)}; this script does not set the environment.`);
  } else {
    console.log(`GATE FAIL: ${comparison.gate.reasons.join('; ')}. Policy unchanged; SL_WIDTH_PCT remains unset by default.`);
  }
}

export function run({ reportPath = REPORT_PATH, slEval = process.env.SL_EVAL === 'close5' ? 'close5' : 'touch' } = {}) {
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const comparison = compareWidths(report, { slEval });
  printComparison(comparison);
  return comparison;
}

function main() {
  try { run(); }
  catch (error) {
    console.error(`GATE FAIL: cannot replay S1 report: ${error.message}. Policy unchanged; SL_WIDTH_PCT remains unset by default.`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
