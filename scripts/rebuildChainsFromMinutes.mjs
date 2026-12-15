#!/usr/bin/env node
// rebuildChainsFromMinutes.mjs — rebuild chains/<SYM>.json snapshot files from
// the extracted per-minute archive digests (dhan/<date>/<HHMM>.json). Restores
// full chain capture history for sessions whose raw dirs were rotated away.
// Offline. Usage: node scripts/rebuildChainsFromMinutes.mjs <date> [date2 ...]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dates = process.argv.slice(2);
if (!dates.length) { console.error('usage: rebuildChainsFromMinutes.mjs <date> [date...]'); process.exit(2); }

const MAX_SNAPSHOTS = 360;
const STRIKE_WINDOW = 60;

for (const date of dates) {
  const dayDir = path.join(ROOT, 'server', 'data', 'dhan', date);
  const chainsDir = path.join(dayDir, 'chains');
  const minuteFiles = fs.readdirSync(dayDir).filter(f => /^\d{4}\.json$/.test(f)).sort();
  if (!minuteFiles.length) { console.log(`${date}: no minute digests, skip`); continue; }
  if (fs.existsSync(chainsDir) && fs.readdirSync(chainsDir).length >= 100) { console.log(`${date}: chains already present, skip`); continue; }

  // per symbol: capturedAt → {spot, atm, strikes:{strike → {call, put}}}
  const perSym = new Map();
  for (const f of minuteFiles) {
    let s;
    try { s = JSON.parse(fs.readFileSync(path.join(dayDir, f), 'utf8')); } catch { continue; }
    const t = s?.t; const series = s?.series;
    if (!Number.isFinite(t) || !Array.isArray(series)) continue;
    for (const ser of series) {
      const sym = ser?.s; const rows = ser?.r;
      if (!sym || !Array.isArray(rows)) continue;
      if (!perSym.has(sym)) perSym.set(sym, new Map());
      const byAt = perSym.get(sym);
      if (!byAt.has(t)) byAt.set(t, { capturedAt: t, spot: ser.sp ?? null, atm: ser.atm ?? null, legs: new Map() });
      const entry = byAt.get(t);
      const nearE = ser.e; const nextE = ser.next?.e;
      for (const r of rows) {
        const strike = r[0]; const side = r[1]; const ltp = r[2]; const oi = r[4]; const prevOi = r[5]; const volume = r[6]; const iv = r[9]; const bid = r[10]; const ask = r[11]; const delta = r[17];
        const expiry = nextE === undefined ? nearE : nearE; // near block preferred; next kept if near lacks the strike
        const legKey = `${strike}|${side}|${nearE}`;
        if (!entry.legs.has(legKey)) entry.legs.set(legKey, { strike, expiry: nearE, call: null, put: null });
        const leg = entry.legs.get(legKey);
        if (side === 0 && ltp != null) leg.call = { ltp, oi, prevOi, volume, iv, bid, ask, delta };
        if (side === 1 && ltp != null) leg.put = { ltp, oi, prevOi, volume, iv, bid, ask, delta };
      }
      // also merge the next-expiry block rows (same strike space) so far-dated
      // strikes aren't lost — later near-block rows overwrite next-block ones
      const nxt = ser.next?.r;
      if (Array.isArray(nxt)) for (const r of nxt) {
        const strike = r[0]; const side = r[1]; const ltp = r[2]; const oi = r[4]; const prevOi = r[5]; const volume = r[6]; const iv = r[9]; const bid = r[10]; const ask = r[11]; const delta = r[17];
        const legKey = `${strike}|${side}|${nextE}`;
        if (!entry.legs.has(legKey)) entry.legs.set(legKey, { strike, expiry: nextE, call: null, put: null });
        const leg = entry.legs.get(legKey);
        if (side === 0 && ltp != null && leg.call == null) leg.call = { ltp, oi, prevOi, volume, iv, bid, ask, delta };
        if (side === 1 && ltp != null && leg.put == null) leg.put = { ltp, oi, prevOi, volume, iv, bid, ask, delta };
      }
    }
  }

  fs.mkdirSync(chainsDir, { recursive: true });
  let written = 0;
  for (const [sym, byAt] of perSym) {
    const times = [...byAt.keys()].sort((a, b) => a - b);
    if (times.length < 2) continue;
    const snapshots = [];
    let spot = null; let atm = null;
    for (const t of times) {
      const e = byAt.get(t);
      spot = e.spot ?? spot; atm = e.atm ?? atm;
      const strikes = [];
      for (const leg of e.legs.values()) {
        strikes.push({
          strike: leg.strike,
          call: leg.call, put: leg.put,
          _expiry: leg.call?.expiry ?? leg.put?.expiry ?? leg.expiry,
        });
      }
      snapshots.push({ capturedAt: t, spot, atm, strikes });
    }
    const trimmed = snapshots.slice(-MAX_SNAPSHOTS);
    const last = trimmed[trimmed.length - 1];
    for (const row of last.strikes) {
      const exp = row._expiry ?? '2026-12-29';
      void exp;
    }
    // slim: drop helper fields
    for (const s of trimmed) for (const row of s.strikes) delete row._expiry;
    fs.writeFileSync(path.join(chainsDir, `${sym}.json`), JSON.stringify({
      symbol: sym, session: date, vwap: null,
      snapshots: trimmed.map(s2 => ({ capturedAt: s2.capturedAt, spot: s2.spot, atm: s2.atm, strikes: s2.strikes })),
    }));
    written += 1;
  }
  console.log(`${date}: rebuilt ${written} chains files from ${minuteFiles.length} minute digests`);
}
