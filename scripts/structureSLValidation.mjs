#!/usr/bin/env node
// structureSLValidation.mjs — real-data validation of the structure SL mapping:
// for each recent session, find the minute TECHM futures crossed prevDayLow−1%,
// then compare the REAL 1000CE premium at that minute vs the IV-implied
// premiumAtLevel prediction (same mapping the live structure SL uses).
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import { premiumAtLevel, optionIv } from '../server/optionMath.mjs';

const env = Object.fromEntries(
  fs.readFileSync('.env', 'utf8').split('\n').filter(l => l.includes('=') && !l.trim().startsWith('#'))
    .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^"|"$/g, '')]; })
);
const H = { 'access-token': env.DHAN_ACCESS_TOKEN, 'client-id': env.DHAN_CLIENT_ID, 'Content-Type': 'application/json' };

// TECHM futures securityId from master
const masterLine = fs.readFileSync('data/.dhan-master.csv', 'utf8').split('\n').find(l => l.includes('TECHM') && l.includes('FUTSTK'));
const mf = masterLine.split(',');
console.log('TECHM futures secId:', mf[2], '| seg:', mf[10], '| instr:', mf[11]);

const sessions = ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-22'];
const prevMap = { '2026-12-15': '2026-12-11', '2026-12-16': '2026-12-15', '2026-12-17': '2026-12-16', '2026-12-18': '2026-12-17', '2026-12-22': '2026-12-18' };

function prevLH(dashed) {
  const ymd = dashed.replace(/-/g, '');
  const zip = `/tmp/fo_${ymd}.zip`;
  try {
    if (!fs.existsSync(zip)) execSync(`curl -s --max-time 25 -A "Mozilla/5.0 (order-flow)" -o ${zip} "https://nsearchives.nseindia.com/content/fo/BhavCopy_NSE_FO_0_0_0_${ymd}_F_0000.csv.zip"`);
    const out = execSync(`cd /tmp && unzip -o -q fo_${ymd}.zip 2>/dev/null; ls BhavCopy_NSE_FO_*${ymd}*.csv`).toString().trim().split('\n')[0];
    const lines = fs.readFileSync(`/tmp/${out}`, 'utf8').split('\n');
    const cols = lines[0].split(',').map(s => s.trim());
    const iSym = cols.indexOf('TckrSymb'), iIns = cols.indexOf('FinInstrmTp'), iExp = cols.indexOf('XpryDt'), iH = cols.indexOf('HghPric'), iL = cols.indexOf('LwPric');
    const near = new Date(ymd.slice(0, 4), ymd.slice(4, 6) - 1, ymd.slice(6, 8)); near.setDate(near.getDate() + 40); const nearStr = near.toISOString().slice(0, 10);
    let h = 0, l = Infinity;
    for (const row of lines.slice(1)) {
      if (!row.trim()) continue; const f = row.split(',');
      if (f[iIns] === 'STF' && f[iSym] === 'TECHM' && f[iExp] && f[iExp] <= nearStr) { h = Math.max(h, Number(f[iH] || 0)); l = Math.min(l, Number(f[iL] || Infinity)); }
    }
    return l === Infinity ? null : { h, l };
  } catch { return null; }
}

function intraday(body, tag, ymd) {
  const file = `/tmp/${tag}_${ymd}.json`;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* fetch */ }
  try {
    execSync(`curl -s --max-time 25 -X POST -H 'access-token: ${env.DHAN_ACCESS_TOKEN}' -H 'client-id: ${env.DHAN_CLIENT_ID}' -H 'Content-Type: application/json' -d '${JSON.stringify(body)}' -o ${file} "https://api.dhan.co/v2/charts/intraday"`, { maxBuffer: 20 * 1024 * 1024 });
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) { return null; }
}

console.log('=== STRUCTURE SL REAL VALIDATION (futures cross minute → real 1000CE premium) ===');
for (const sess of sessions) {
  const prev = prevMap[sess];
  const lh = prevLH(prev);
  if (!lh || !lh.l) { console.log(`${sess}: prev ${prev} L/H nahi — skip`); continue; }
  const level = lh.l * 0.99;
  const ymd = sess.replace(/-/g, '');
  const ceBody = { securityId: '147611', exchangeSegment: 'NSE_FNO', instrument: 'OPTSTK', expiryCode: 0, interval: 5, fromDate: sess, toDate: sess };
  const fuBody = { securityId: '59133', exchangeSegment: 'NSE_FNO', instrument: 'FUTSTK', expiryCode: 0, interval: 5, fromDate: sess, toDate: sess };
  const ce = intraday(ceBody, 'ce_in', ymd);
  const fu = intraday(fuBody, 'fu_in', ymd);
  const closes = ce?.close ?? [], ts = ce?.timestamp ?? [];
  const fCloses = fu?.close ?? [], fTs = fu?.timestamp ?? [];
  if (!closes.length || !fCloses.length) { console.log(`${sess}: intraday missing (retention/Dhan)`); continue; }
  let crossIdx = -1;
  for (let i = 0; i < fCloses.length; i++) if (fCloses[i] > 0 && fCloses[i] < level) { crossIdx = i; break; }
  if (crossIdx === -1) { console.log(`${sess}: futures ne ${level.toFixed(1)} cross nahi kiya — SL kabhi trigger nahi hua`); continue; }
  const crossT = fTs[crossIdx];
  const spotAtCross = fCloses[crossIdx];
  const dte = Math.max(1, (new Date('2026-12-29') - new Date(sess)) / 86400000);
  const years = dte / 365;
  // IV self-calibrated from the day's first traded 1000CE premium
  const firstPrem = closes.find(c => c > 0);
  const firstSpot = fCloses.find(c => c > 0) ?? spotAtCross;
  const iv = optionIv({ premium: firstPrem, spot: firstSpot, strike: 1000, years, side: 'CE' });
  // nearest option premium at/after the crossing minute
  let oi = closes.findIndex((c, i) => ts[i] >= crossT && c > 0);
  if (oi === -1) { console.log(`${sess}: option premium us minute missing`); continue; }
  const actual = closes[oi];
  const deltaAtCross = Math.max(0.02, Math.min(0.95, iv));
  const predicted = premiumAtLevel({ level: spotAtCross, strike: 1000, years: Math.max(1 / 365, years * (1 - crossIdx / Math.max(1, fCloses.length))), iv: Math.max(0.05, iv), side: 'CE' });
  const timeStr = new Date(crossT).toISOString().slice(11, 19);
  const diff = predicted > 0 ? ((predicted - actual) / actual * 100).toFixed(1) : '?';
  console.log(`${sess}: level ${level.toFixed(1)} | futures cross ${timeStr} IST spot@cross ${spotAtCross} | 1000CE ACTUAL ${actual} vs PRED ${Number.isFinite(predicted) ? predicted.toFixed(2) : '?'} (diff ${diff}%) | IV ${(iv * 100).toFixed(0)}%`);
}
