#!/usr/bin/env node
// cashDailyUpdate.mjs — CASH (EQ) daily OHLC store for structure-SL basis
// (owner 2026-12-23: PDL/PDH STOCK ka chahiye, FUTURES ka nahi). Source: NSE
// CM bhavcopy (official cash OHLC). Shape matches fut-daily ({rows:[...]}).
// usage: node scripts/cashDailyUpdate.mjs [fromDate] [toDate]
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'server', 'data', 'cash-daily');
const DAYS_BACK = Number(process.env.CASH_DAYS_BACK ?? 26);

const days = [];
let d = new Date();
d.setDate(d.getDate() - DAYS_BACK);
const end = new Date();
while (d <= end) { const wd = d.getDay(); if (wd >= 1 && wd <= 5) days.push(d.toISOString().slice(0, 10).replace(/-/g, '')); d.setDate(d.getDate() + 1); }

fs.mkdirSync(OUT, { recursive: true });
for (const ymd of days) {
  const label = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
  const zip = `/tmp/cm_${ymd}.zip`;
  try {
    if (!fs.existsSync(zip)) execSync(`curl -s --max-time 25 -A "Mozilla/5.0 (order-flow)" -o ${zip} "https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_${ymd}_F_0000.csv.zip"`);
    const out = execSync(`cd /tmp && unzip -o -q cm_${ymd}.zip 2>/dev/null; ls BhavCopy_NSE_CM_*${ymd}*.csv`).toString().trim().split('\n')[0];
    const lines = fs.readFileSync(`/tmp/${out}`, 'utf8').split('\n');
    const cols = lines[0].split(',').map(s => s.trim());
    const iSym = cols.indexOf('TckrSymb'), iSer = cols.indexOf('SctySrs'), iO = cols.indexOf('OpnPric'), iH = cols.indexOf('HghPric'), iL = cols.indexOf('LwPric'), iC = cols.indexOf('ClsPric');
    const bySym = {};
    for (const l of lines.slice(1)) {
      if (!l.trim()) continue;
      const f = l.split(',');
      const ser = f[iSer];
      if (!['EQ', 'BE', 'BZ'].includes(ser)) continue;
      const o = Number(f[iO]), h = Number(f[iH]), lw = Number(f[iL]), c = Number(f[iC]);
      if (!(h > 0) || !(lw > 0)) continue;
      bySym[f[iSym]] = { date: label, open: o, high: h, low: lw, close: c };
    }
    let updated = 0;
    for (const [sym, row] of Object.entries(bySym)) {
      const file = path.join(OUT, `${sym}.json`);
      let j = { rows: [] };
      try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { j = { rows: [] }; }
      j.rows = (j.rows || []).filter(r => r.date !== label);
      j.rows.push(row);
      j.rows.sort((a, b) => a.date.localeCompare(b.date));
      j.rows = j.rows.slice(-400);
      const tmp = path.join(OUT, `.${sym}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(j));
      fs.renameSync(tmp, file);
      updated++;
    }
    console.log(`${label}: ${updated} symbols stored`);
  } catch (e) {
    console.log(`${label}: skip (${String(e).slice(0, 50)})`);
  }
}
console.log('cash-daily store updated');
