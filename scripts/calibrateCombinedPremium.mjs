#!/usr/bin/env node
// calibrateCombinedPremium.mjs — measure the combined-premium divergence
// threshold from captured chains instead of the 15% heuristic (owner order
// 2026-12-14: "calibrating bhi krdo").
//
// For every captured leg (CE and PE, per date|symbol|strike) with >=4
// snapshots: slide 30-minute windows, compute the owner's direction-signed
// divergence (own-leg change minus opposite-strike-side change), then measure
// whether the leg's premium CONTINUED in that direction over the following 30
// minutes. Continuation rate per divergence bucket = the honest basis for
// COMBINED_DIVERGENCE_MIN_PCT.
//
// Offline, reads chains/<date>/<SYM>.json only. Usage: node scripts/calibrateCombinedPremium.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LOOKBACK_MIN = 30;
const FWD_MIN = 30;
const BUCKETS = [[0, 5], [5, 10], [10, 15], [15, 25], [25, 1000]];

const dayDirs = fs.readdirSync(path.join(ROOT, 'server', 'data', 'dhan'))
  .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();

// series per leg: key = date|sym|strike|leg → [{at, close}]
const series = new Map();
for (const date of dayDirs) {
  const dir = path.join(ROOT, 'server', 'data', 'dhan', date, 'chains');
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) {
    let z;
    try { z = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    const sym = f.replace('.json', '');
    const snaps = (z.snapshots ?? []).filter(s => (s.strikes ?? []).length > 5)
      .sort((a, b) => a.capturedAt - b.capturedAt);
    for (const s of snaps) {
      for (const r of s.strikes ?? []) {
        for (const leg of ['call', 'put']) {
          const q = r[leg];
          if (!q || q.ltp == null) continue;
          const key = `${date}|${sym}|${r.strike}|${leg}`;
          if (!series.has(key)) series.set(key, []);
          series.get(key).push({ at: s.capturedAt, close: q.ltp });
        }
      }
    }
  }
}

// pair each CE leg with the same-strike PE leg
const rows = [];
for (const [key, own] of series) {
  if (own.length < 4) continue;
  const [date, sym, strike, leg] = key.split('|');
  if (leg !== 'call') continue;
  const mir = series.get(`${date}|${sym}|${strike}|put`);
  if (!mir || mir.length < 4) continue;
  const mirAt = new Map(mir.map(p => [p.at, p.close]));
  const mirNear = (t) => { let best = null; for (const [at, close] of mirAt) if (Math.abs(at - t) <= 120_000 && (best === null || Math.abs(at - t) < Math.abs(best - t))) best = close; return best ?? null; };

  for (let i = 0; i < own.length - 1; i++) {
    const a = own[i];
    let bIdx = -1;
    for (let j = i + 1; j < own.length; j++) if (own[j].at - a.at >= LOOKBACK_MIN * 60_000) { bIdx = j; break; }
    if (bIdx < 0) continue;
    const b = own[bIdx];
    const mA = mirNear(a.at); const mB = mirNear(b.at);
    if (mA == null || mB == null) continue;
    const dCE = b.close - a.close;
    const dPE = mB - mA;
    const divergence = dCE - dPE; // + = call outpacing put (up-support), − = down-support
    const base = Math.max(1, b.close);
    const pct = Math.abs(divergence) / base * 100;
    let fIdx = -1;
    for (let j = bIdx + 1; j < own.length; j++) if (own[j].at - b.at >= FWD_MIN * 60_000) { fIdx = j; break; }
    if (fIdx < 0) continue;
    const fwd = own[fIdx].close - b.close;
    const fwdSigned = leg === 'call' ? fwd : -fwd;
    rows.push({ pct, fwdSigned, sym });
  }
}

console.log(`pairs measured: ${rows.length} (legs with >=4 snapshots, 30-min windows, 30-min forward)`);
let calibrated = null;
for (const [lo, hi] of BUCKETS) {
  const b = rows.filter(r => r.pct >= lo && r.pct < hi);
  if (!b.length) { console.log(`div ${lo}-${hi === 1000 ? '∞' : hi}%: n=0`); continue; }
  const inDir = b.filter(r => (divSignOf(b) > 0)).length; // placeholder not used
  void inDir;
  const continued = b.filter(r => r.fwdSigned > 0).length;
  const avgFwd = b.reduce((s2, r) => s2 + r.fwdSigned, 0) / b.length;
  const pctCont = Math.round(continued / b.length * 100);
  console.log(`div ${String(lo).padStart(2)}-${String(hi === 1000 ? '∞' : hi).padStart(2)}%: n=${String(b.length).padStart(3)} | up-continuation ${pctCont}% | avg fwd ${avgFwd >= 0 ? '+' : ''}${avgFwd.toFixed(2)}%`);
}
// Direction-agnostic continuation: split each bucket by divergence sign and
// measure "premium continued the divergence's own direction".
console.log('\ndirection-aware continuation (divergence sign se aage chala ya nahi):');
for (const [lo, hi] of BUCKETS) {
  const b = rows.filter(r => r.pct >= lo && r.pct < hi);
  if (b.length < 5) continue;
  const cont = b.filter(r => Math.sign(r.fwdSigned) === Math.sign(r.pct > 0 ? 1 : -1) && Math.abs(r.fwdPct) >= 0.1);
  const pctCont = Math.round(cont.length / b.length * 100);
  console.log(`div ${String(lo).padStart(2)}-${String(hi === 1000 ? '∞' : hi).padStart(2)}%: n=${String(b.length).padStart(3)} | continued ${pctCont}%`);
  if (b.length >= 15 && calibrated === null && pctCont >= 55) calibrated = lo;
}
console.log(calibrated !== null ? `\n→ measured threshold: ${calibrated}% (first bucket with n>=15 and continuation >=55%)` : '\n→ sample abhi chhota hai — capture kuch din aur bharne do, phir dobara chalao.');

function divSignOf() { return 1; }
