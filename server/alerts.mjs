import fs, { readFileSync } from 'node:fs';
import path from 'node:path';
import { dirname, join } from 'node:path';
import { sendTelegram } from './telegram.mjs';
import { gammaProfile, gammaRiskFreeRate, parseGammaSymbols } from '../src/features/market-flow/gammaModel.ts';
import { isTradingDay } from '../src/lib/marketSession.ts';

/**
 * The alert engine: evaluates a rules file against each freshly built market
 * file and turns matches into Telegram messages.
 *
 * Rules live in `<DATA_DIR>/alerts.json` and are re-read every evaluation, so
 * editing them needs no restart. Four market rule types plus digest-only
 * gamma unwind events:
 *
 *   level    — the underlying's spot crossed a level      { above?, below? }
 *   buildup  — day price move and chain OI added the same way (LONG/SHORT
 *              build-up, the board's day floors: price ±0.5%, OI ±2%)
 *   oi-spike — strikes whose day OI change crosses a % floor (once per day)
 *   top-movers — ranked rising/falling underlyings with their chain OI
 *
 * Every rule carries an id and an escalating per-session cooldown; oi-spike
 * fires once per session date. State is in memory, so a restart re-arms rules.
 */

const MINUTE = 60_000;
const COOLDOWN_STEPS_MIN = [10, 30, 60];
const DAILY_FIRE_CAP = 6;
/** Day floors, mirroring the board's own build-up day defaults. */
const PRICE_FLOOR_PCT = 0.5;
const OI_FLOOR_PCT = 2;

const istClock = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
const clock = ms => istClock.format(ms);
/** Alerts fire only inside this IST window: skip the volatile first 15 minutes after open, last fire 15:00. */
const FIRE_FROM_MINUTE = 9 * 60 + 30;
const FIRE_TO_MINUTE = 15 * 60;

function istMinuteOfDay(now) {
  const parts = istClock.formatToParts(now);
  const hour = Number(parts.find(part => part.type === 'hour')?.value);
  const minute = Number(parts.find(part => part.type === 'minute')?.value);
  return hour * 60 + minute;
}

/** True inside the alert fire window (skips the volatile open, stops at 15:00 IST). */
export function inFireWindow(now) {
  const minute = istMinuteOfDay(now);
  return minute >= FIRE_FROM_MINUTE && minute <= FIRE_TO_MINUTE;
}

export function loadAlertRules(rulesPath) {
  const rules = readRuleFile(rulesPath);
  // Auto rules (TypeSafe triage) merge in: static file always wins on id and
  // on hand-written buildup coverage of the same symbol.
  const auto = readRuleFile(join(dirname(rulesPath), 'alerts.auto.json'))
    .filter(rule => rule?.auto === true && typeof rule?.symbol === 'string');
  if (!auto.length) return rules;
  const ids = new Set(rules.map(rule => rule.id));
  const staticBuildups = new Set(rules.filter(rule => rule?.type === 'buildup').map(rule => rule.symbol));
  return [...rules, ...auto.filter(rule => !ids.has(rule.id) && !staticBuildups.has(rule.symbol))];
}

function readRuleFile(rulesPath) {
  try {
    const parsed = JSON.parse(readFileSync(rulesPath, 'utf8'));
    return Array.isArray(parsed?.rules) ? parsed.rules : [];
  } catch {
    return [];
  }
}

function seriesFor(market, symbol) {
  return (market?.series ?? []).find(item => item?.s === symbol) ?? null;
}

function chainOi(series) {
  let oi = 0;
  let prev = 0;
  for (const row of series?.r ?? []) {
    if (!Array.isArray(row) || row.length < 7) continue;
    const oiNow = row[4];
    const oiPrev = row[5];
    if (!Number.isFinite(oiNow)) continue;
    oi += oiNow;
    if (Number.isFinite(oiPrev)) prev += oiPrev;
  }
  return { oi, prev };
}

/** Heaviest CE above spot and PE below spot; the shape mirrors the Observation wall read. */
function wallReadings(series) {
  const spot = series?.sp;
  if (!Number.isFinite(spot)) return { ce: null, pe: null };
  let ce = null;
  let pe = null;
  for (const row of series?.r ?? []) {
    if (!Array.isArray(row) || !Number.isFinite(row[0]) || !Number.isFinite(row[4]) || row[4] <= 0) continue;
    if (row[1] === 0 && row[0] >= spot && (!ce || row[4] > ce.oi)) ce = { strike: row[0], oi: row[4] };
    if (row[1] === 1 && row[0] <= spot && (!pe || row[4] > pe.oi)) pe = { strike: row[0], oi: row[4] };
  }
  return { ce, pe };
}

function wallOiText(value) {
  return value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M`
    : value >= 100_000 ? `${(value / 100_000).toFixed(1)}L`
      : `${(value / 1000).toFixed(1)}K`;
}

function wallShiftMessage(rule, series, baseline, now) {
  if (!baseline) return null;
  const current = wallReadings(series);
  const changes = [];
  for (const [side, label] of [['ce', 'CE'], ['pe', 'PE']]) {
    const before = baseline[side];
    const after = current[side];
    if (!before && after) changes.push(`${label} wall appeared at ${after.strike} (OI ${wallOiText(after.oi)})`);
    else if (before && !after) changes.push(`${label} wall disappeared from ${before.strike}`);
    else if (before && after) {
      if (before.strike !== after.strike) changes.push(`${label} wall moved ${before.strike}→${after.strike}`);
      if (before.oi > 0) {
        const changePct = ((after.oi - before.oi) / before.oi) * 100;
        if (Math.abs(changePct) >= 25) changes.push(`${label} wall OI ${changePct >= 0 ? '+' : '−'}${Math.abs(changePct).toFixed(0)}% from first capture`);
      }
    }
  }
  if (!changes.length) return null;
  return `🚨 ${rule.label ?? `${rule.symbol} OI wall shift`}: ${changes.join('; ')} · ${clock(now)} IST`;
}

function gammaUnwindEvents(market, rules, digestState) {
  const enabled = new Set(parseGammaSymbols(process.env.GAMMA_SYMBOLS));
  const watched = new Set(['NIFTY', 'BANKNIFTY', 'SENSEX', ...rules
    .filter(rule => rule?.type === 'buildup' && rule.broadcast === true && typeof rule.symbol === 'string')
    .map(rule => rule.symbol)]);
  const events = [];
  for (const symbol of watched) {
    if (!enabled.has(symbol)) continue;
    const series = seriesFor(market, symbol);
    if (!series) continue;
    let baseline = digestState.gammaUnwindBaselines.get(symbol);
    if (!baseline) {
      const profile = gammaProfile(series, { lot: series.lot ?? 1, r: gammaRiskFreeRate(process.env.GAMMA_RISK_FREE) });
      const top = profile.strikes.slice().sort((a, b) => Math.abs(b.gex) - Math.abs(a.gex)).slice(0, 3);
      if (top.length) digestState.gammaUnwindBaselines.set(symbol, top.map(row => ({ strike: row.K, side: row.side, oi: row.oi })));
      continue;
    }

    for (const wall of baseline) {
      const key = `${symbol}|${wall.strike}|${wall.side}`;
      if (digestState.gammaUnwindFired.has(key) || !(wall.oi > 0)) continue;
      const sideCode = wall.side === 'CE' ? 0 : 1;
      const row = (series.r ?? []).find(item => Array.isArray(item) && item[0] === wall.strike && item[1] === sideCode);
      if (!Number.isFinite(row?.[4])) continue;
      const shedPct = ((wall.oi - row[4]) / wall.oi) * 100;
      if (shedPct < 25) continue;
      digestState.gammaUnwindFired.add(key);
      const rule = {
        id: `gamma-unwind:${key}`,
        type: 'gamma-unwind',
        symbol,
        strike: wall.strike,
        side: wall.side,
        changePct: shedPct,
        broadcast: true,
      };
      events.push({
        rule,
        text: `Big exit: ${symbol} ${wall.strike}${wall.side} ${Math.round(shedPct)}% of OI pulled out`,
        items: [`• Big exit: <b>${escapeHtml(symbol)} ${wall.strike}${wall.side}</b> OI −${Math.round(shedPct)}%`],
      });
    }
  }
  return events;
}

function levelMessage(rule, series, now) {
  const spot = series.sp;
  if (!Number.isFinite(spot) || spot <= 0) return null;
  const above = Number.isFinite(rule.above) && spot >= rule.above;
  const below = Number.isFinite(rule.below) && spot <= rule.below;
  if (!above && !below) return null;
  const level = above ? rule.above : rule.below;
  const arrow = above ? '↑ above' : '↓ below';
  return `🚨 ${rule.label ?? rule.symbol}: spot ${spot} ${arrow} ${level} · ${clock(now)} IST`;
}

function buildupMessage(rule, series, now) {
  const spot = series.sp;
  const prevClose = series.pc;
  if (!Number.isFinite(spot) || !Number.isFinite(prevClose) || prevClose <= 0) return null;
  const changePct = ((spot - prevClose) / prevClose) * 100;
  const { oi, prev } = chainOi(series);
  if (!(prev > 0)) return null;
  const oiPct = ((oi - prev) / prev) * 100;
  const long = changePct >= PRICE_FLOOR_PCT && oiPct >= OI_FLOOR_PCT;
  const short = changePct <= -PRICE_FLOOR_PCT && oiPct >= OI_FLOOR_PCT;
  if (!long && !short) return null;
  const label = long ? 'BUY side' : 'SELL side';
  const sign = value => `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
  return `🚨 ${rule.label ?? rule.symbol} ${label}: price ${sign(changePct)}, OI ${sign(oiPct)} · ${clock(now)} IST`;
}

function oiSpikeMessage(rule, series, now) {
  const rows = [];
  for (const row of series?.r ?? []) {
    if (!Array.isArray(row) || row.length < 7) continue;
    const oiNow = row[4];
    const oiPrev = row[5];
    if (!Number.isFinite(oiNow) || !Number.isFinite(oiPrev) || oiPrev <= 0) continue;
    const pct = ((oiNow - oiPrev) / oiPrev) * 100;
    if (Number.isFinite(rule.oiChangePctMin) && pct < rule.oiChangePctMin) continue;
    if (Number.isFinite(rule.oiMin) && oiNow < rule.oiMin) continue;
    rows.push({ strike: row[0], side: row[1] === 0 ? 'CE' : 'PE', pct, oi: oiNow });
  }
  if (!rows.length) return null;
  rows.sort((a, b) => b.pct - a.pct);
  const top = rows.slice(0, Math.max(1, rule.top ?? 3));
  const detail = top.map(item => `${item.strike}${item.side} ${item.pct >= 0 ? '+' : ''}${item.pct.toFixed(0)}% (${(item.oi / 100_000).toFixed(1)}L)`).join(', ');
  return `🚨 ${rule.label ?? `${rule.symbol} OI spikes`}: ${detail} · ${clock(now)} IST`;
}

/** Every underlying with a readable day change and the chain OI it added. */
export function marketMovers(market) {
  const movers = [];
  for (const series of market?.series ?? []) {
    const spot = series.sp;
    const prevClose = series.pc;
    if (!Number.isFinite(spot) || !Number.isFinite(prevClose) || prevClose <= 0) continue;
    const changePct = ((spot - prevClose) / prevClose) * 100;
    const { oi, prev } = chainOi(series);
    if (!(prev > 0)) continue;
    const oiPct = ((oi - prev) / prev) * 100;
    const buildup = changePct >= PRICE_FLOOR_PCT && oiPct >= OI_FLOOR_PCT ? 'LONG BUILD-UP'
      : changePct <= -PRICE_FLOOR_PCT && oiPct >= OI_FLOOR_PCT ? 'SHORT BUILD-UP' : null;
    movers.push({ symbol: series.s, spot, changePct, oiAdded: oi - prev, oiPct, buildup });
  }
  return movers;
}

/**
 * The board's ranked movers as a digest: top N rising and top N falling
 * underlyings by day change, each with the chain OI it added. Frequency is
 * governed by the shared escalating per-rule cooldown.
 */
function topMoversMessage(rule, market, now, vix = null) {
  const movers = marketMovers(market);
  const top = Math.max(1, rule.top ?? 10);
  const byUp = [...movers].sort((a, b) => b.changePct - a.changePct).slice(0, top);
  const byDown = [...movers].sort((a, b) => a.changePct - b.changePct).slice(0, top);
  const oiText = value => `${value >= 0 ? '+' : ''}${(value / 1_000_000).toFixed(2)}M`;
  const line = (list, face) => list.map((m, index) => `${index + 1}. ${m.symbol} ${m.changePct >= 0 ? '+' : ''}${m.changePct.toFixed(2)}% OI${oiText(m.oiAdded)}`).join(` ${face} `);
  if (!byUp.length && !byDown.length) return null;
  // Owner 2026-12-15: India VIX on every market-wide digest.
  const vixLine = vix?.value != null
    ? `\n🌪 INDIA VIX ${vix.value.toFixed(2)}${vix.changePct != null ? ` (${vix.changePct >= 0 ? '+' : ''}${vix.changePct.toFixed(2)}%${vix.changePct > 1 ? ' — fear up' : vix.changePct < -1 ? ' — decay day' : ''})` : ''}`
    : '';
  return `📊 TOP MOVERS (day · ${clock(now)} IST)\n🟢 ${line(byUp, '▲')}\n🔴 ${line(byDown, '▼')}${vixLine}`;
}

/**
 * Evaluate one rules array against one market file. `state` maps each rule id
 * to its session day, last fire time, daily count, and cooldown step.
 */
export function evaluateAlerts(market, rules, state, now = Date.now(), { dailyCap = DAILY_FIRE_CAP, wallBaselines, vix } = {}) {
  if (!inFireWindow(now)) return [];
  const fireCap = Number.isSafeInteger(dailyCap) && dailyCap >= 0 ? dailyCap : DAILY_FIRE_CAP;
  const messages = [];
  const dayKey = typeof market?.date === 'string' ? market.date : null;
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (typeof rule?.id !== 'string' || typeof rule?.type !== 'string') continue;
    // top-movers reads the whole market; every other type is per-symbol.
    const series = rule.type === 'top-movers' ? market : seriesFor(market, rule.symbol);
    if (rule.type !== 'top-movers' && !series) continue;
    const stored = state.get(rule.id);
    const current = stored && typeof stored === 'object' && stored.dayKey === dayKey
      ? stored
      : { dayKey, lastAt: null, firesToday: 0, step: 0 };
    if (current !== stored) state.set(rule.id, current);
    if (current.firesToday >= fireCap) continue;
    if (rule.type === 'oi-spike') {
      // The spike summary is a once-per-session digest, independent of cooldown.
      if (current.firesToday > 0) continue;
    } else if (Number.isFinite(current.lastAt)) {
      const step = Math.min(Math.max(0, current.step | 0), COOLDOWN_STEPS_MIN.length - 1);
      if (now - current.lastAt < COOLDOWN_STEPS_MIN[step] * MINUTE) continue;
    }
    let text = null;
    if (rule.type === 'level') text = levelMessage(rule, series, now);
    else if (rule.type === 'buildup') text = buildupMessage(rule, series, now);
    else if (rule.type === 'oi-spike') text = oiSpikeMessage(rule, series, now);
    else if (rule.type === 'wall-shift') text = wallShiftMessage(rule, series, wallBaselines?.get(rule.symbol), now);
    else if (rule.type === 'top-movers') text = topMoversMessage(rule, market, now, vix);
    if (!text) continue;
    const firesToday = current.firesToday + 1;
    state.set(rule.id, {
      dayKey,
      lastAt: now,
      firesToday,
      // The first fire arms 10 minutes; each subsequent fire widens the gate.
      step: Math.min(firesToday - 1, COOLDOWN_STEPS_MIN.length - 1),
    });
    messages.push(text);
  }
  return messages;
}

export const BROADCAST_FOOTER = '📊 educational market-data digest · not investment advice · /stop to opt out';
const DIGEST_MINUTES = [15 * 60 + 45];
const ALERT_SECTIONS = [
  { type: 'level', heading: '🚨 <b>Level</b>' },
  { type: 'buildup', heading: '📈 <b>Build-ups</b>' },
  { type: 'oi-spike', heading: '⚡ <b>OI spikes</b>' },
  { type: 'wall-shift', heading: '🧱 <b>Support/Resistance moved</b>' },
  { type: 'gamma-unwind', heading: '📉 <b>Big OI exits</b>' },
  { type: 'top-movers', heading: '📊 <b>Digest</b>' },
];

const escapeHtml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function rulesThatFired(rules, previous, state) {
  return rules.filter(rule => {
    const current = state.get(rule?.id);
    if (!current || typeof current !== 'object') return false;
    const prior = previous.get(rule.id);
    const priorCount = prior?.dayKey === current.dayKey ? prior.firesToday : 0;
    return current.firesToday > priorCount;
  });
}

function alertItems({ rule, text }, market) {
  const plain = String(text).replace(/^🚨\s*/, '').replace(/\s*· \d{2}:\d{2} IST$/, '');
  if (rule.type === 'level') {
    const colon = plain.indexOf(':');
    const label = colon >= 0 ? plain.slice(0, colon) : rule.label ?? rule.symbol;
    const detail = colon >= 0 ? plain.slice(colon + 1).trim() : plain;
    return [`• <b>${escapeHtml(label)}</b> ${escapeHtml(detail)}`];
  }
  if (rule.type === 'buildup') {
    const match = plain.match(/(BUY|SELL) side: price ([+-]\d+\.\d+)%, OI ([+-]\d+\.\d+%)/);
    const mover = marketMovers(market).find(item => item.symbol === rule.symbol);
    const oiAdded = Math.abs(mover?.oiAdded ?? 0);
    const sign = (mover?.oiAdded ?? 0) >= 0 ? '+' : '−';
    const oi = mover
      ? `${sign}${oiAdded >= 1_000_000 ? `${(oiAdded / 1_000_000).toFixed(1)}M` : oiAdded >= 1000 ? `${(oiAdded / 1000).toFixed(1)}K` : oiAdded.toFixed(0)}`
      : match?.[3] ?? '';
    if (match) return [`• <b>${escapeHtml(rule.symbol ?? rule.label ?? '')}</b> ${escapeHtml(match[2])} · OI ${escapeHtml(oi)} · ${match[1].toLowerCase()} side`];
    return [`• <b>${escapeHtml(rule.symbol ?? rule.label ?? '')}</b> ${escapeHtml(plain)}`];
  }
  if (rule.type === 'oi-spike') {
    const colon = plain.indexOf(':');
    const label = colon >= 0 ? plain.slice(0, colon) : rule.label ?? `${rule.symbol} OI spikes`;
    const detail = colon >= 0 ? plain.slice(colon + 1).trim() : plain;
    return [`• <b>${escapeHtml(label)}</b> ${escapeHtml(detail)}`];
  }
  if (rule.type === 'wall-shift') {
    const colon = plain.indexOf(':');
    const detail = colon >= 0 ? plain.slice(colon + 1).trim() : plain;
    return [`• <b>${escapeHtml(rule.symbol)}</b> ${escapeHtml(detail)}`];
  }
  if (rule.type === 'gamma-unwind') {
    return [`• Big exit: <b>${escapeHtml(rule.symbol)} ${escapeHtml(rule.strike)}${rule.side === 'PE' ? 'PE' : 'CE'}</b> OI −${Math.round(rule.changePct)}%`];
  }
  if (rule.type === 'top-movers') {
    return String(text).split('\n').slice(1).map(line => {
      const content = line.replace(/^[🟢🔴]\s*/, '');
      const escaped = escapeHtml(content).replace(/(\d+\.\s*)([A-Z][A-Z0-9._-]*)/g, '$1<b>$2</b>');
      return `• ${escaped}`;
    }).filter(line => line !== '• ');
  }
  return [`• ${escapeHtml(plain)}`];
}

function combinedHtml(events, market, now, includeFooter) {
  const footer = includeFooter ? BROADCAST_FOOTER : '';
  const maxBody = 900 - (includeFooter ? footer.length + 2 : 0);
  let lines = [`📊 <b>Order Flow</b> · ${clock(now)} IST`];
  for (const section of ALERT_SECTIONS) {
    const items = events.filter(event => event.rule?.type === section.type)
      .flatMap(event => event.items ?? alertItems(event, market));
    if (!items.length) continue;
    const beforeSection = lines;
    const withHeading = [...lines, '', section.heading];
    if (withHeading.join('\n').length > maxBody) continue;
    lines = withHeading;
    let added = 0;
    for (const item of items) {
      const candidate = [...lines, item];
      if (candidate.join('\n').length > maxBody) break;
      lines = candidate;
      added++;
    }
    if (!added) lines = beforeSection;
  }
  const body = lines.join('\n');
  return includeFooter ? `${body}\n\n${footer}` : body;
}

const EOD_SECTIONS = [
  { type: 'top-movers', heading: '📊 <b>Top movers</b>' },
  { type: 'buildup', heading: '📈 <b>Build-ups</b>' },
  { type: 'wall-shift', heading: '🧱 <b>Support/Resistance moved</b>' },
  { type: 'gamma-unwind', heading: '📉 <b>Big OI exits</b>' },
  { type: 'level', heading: '🚨 <b>Levels touched</b>' },
];

function boundedSectionBody(events, sections, heading, limit) {
  let lines = [heading];
  for (const section of sections) {
    const items = events.filter(event => event.rule?.type === section.type)
      .flatMap(event => event.items ?? []);
    if (!items.length) continue;
    const before = lines;
    const withHeading = [...lines, '', section.heading];
    if (withHeading.join('\n').length > limit) continue;
    lines = withHeading;
    let added = 0;
    for (let index = 0; index < items.length; index++) {
      const remaining = items.length - index - 1;
      const marker = remaining ? `• … ${remaining} more` : null;
      if ([...lines, items[index], ...(marker ? [marker] : [])].join('\n').length <= limit) {
        lines.push(items[index]);
        added++;
        continue;
      }
      const truncated = `• … ${items.length - index} more`;
      if ([...lines, truncated].join('\n').length <= limit) lines.push(truncated);
      break;
    }
    if (!added) lines = before;
  }
  return lines.join('\n');
}

export function eodJournalBody(observations, date, limit) {
  const cards = (Array.isArray(observations) ? observations : []).filter(card => card?.date === date);
  // Owner's format — every card carries its own numbers:
  //   Entry - ₹… · TGT1 - ₹… ✅/❌/⏳ · TGT2 - … · SL - … · Status - …
  const price = value => Number.isFinite(value) ? `₹${value.toFixed(2)}` : '—';
  const statusWord = { tgt1: 'TGT1 done', tgt2: 'TGT2 done', sl: 'SL hit', ambiguous: 'no trade', open: 'running' };
  const blocks = cards.map(card => {
    const outcome = card?.outcome && typeof card.outcome === 'object' ? card.outcome : null;
    const status = String(outcome?.status ?? 'open');
    const resolved = status !== 'open';
    const touches = outcome?.followThrough?.touches ?? {};
    const hitMark = (level, hit, at) => {
      if (!Number.isFinite(level)) return '—';
      if (!resolved) return `${price(level)} ⏳`;
      return hit ? `${price(level)} ✅${at ? ` ${clock(at)}` : ''}` : `${price(level)} ❌`;
    };
    const tgt1Hit = status === 'tgt1' || status === 'tgt2' || touches?.tgt1 != null;
    const tgt2Hit = status === 'tgt2' || touches?.tgt2 != null || outcome?.tgt2 === true;
    const slHit = status === 'sl' || touches?.sl != null;
    const tgt1At = touches?.tgt1?.at ?? (tgt1Hit ? outcome?.hitAt : null);
    const tgt2At = touches?.tgt2?.at ?? null;
    const slAt = touches?.sl?.at ?? (slHit ? outcome?.hitAt : null);
    const label = `${escapeHtml(card.symbol)} ${escapeHtml(card.strike)}${card.side === 'PE' ? 'PE' : 'CE'}`;
    return [
      `• <b>${label}</b>`,
      `Entry ${price(card.entry)} · TGT1 ${hitMark(card.tgt1, tgt1Hit, tgt1At)} · TGT2 ${hitMark(card.tgt2, tgt2Hit, tgt2At)} · SL ${slHit ? `${Number.isFinite(card.sl) ? `₹${card.sl.toFixed(2)} ` : ''}💥${slAt ? ` ${clock(slAt)}` : ''}` : resolved ? price(card.sl) : `${price(card.sl)} ⏳`}`,
      `Status: ${statusWord[status] ?? status}`,
    ].join('\n');
  });
  const yesCount = blocks.filter((_, index) => ['tgt1', 'tgt2'].includes(String(cards[index]?.outcome?.status ?? 'open'))).length;
  const noCount = blocks.filter((_, index) => ['sl', 'ambiguous'].includes(String(cards[index]?.outcome?.status ?? 'open'))).length;
  const openCount = cards.length - yesCount - noCount;
  const lines = [`📓 <b>Journal</b> · ${escapeHtml(date)}`];
  const summary = `${yesCount} TGT done · ${noCount} SL hit · ${openCount} running`;
  for (const block of blocks) {
    if ([...lines, block, summary].join('\n').length > limit) break;
    lines.push(block);
  }
  const shownBlocks = (lines.length - 1) / 3;
  if (shownBlocks < blocks.length) {
    const truncated = `• … ${blocks.length - shownBlocks} more cards in the app`;
    if ([...lines, truncated, summary].join('\n').length <= limit) lines.push(truncated);
  }
  lines.push(summary);
  return lines.join('\n');
}

function eodBroadcasts(digestState, observations, date, pendingEvents = []) {
  const limit = 900 - BROADCAST_FOOTER.length - 2;
  const dayEvents = [...new Map([
    ...pendingEvents.map(event => [`${event.rule?.type}:${event.rule?.id}`, event]),
    ...digestState.dailyEvents,
  ]).values()];
  const report = boundedSectionBody(dayEvents, EOD_SECTIONS, `📊 <b>15:45 EOD report</b> · ${escapeHtml(date)}`, limit);
  const journal = eodJournalBody(observations, date, limit);
  const combined = `${report}\n\n${journal}`;
  const bodies = combined.length <= limit ? [combined] : [report, journal];
  return bodies.map(body => `${body}\n\n${BROADCAST_FOOTER}`);
}

const compactOi = value => {
  if (!Number.isFinite(value) || Math.abs(value) < 0) return null;
  return Math.abs(value) >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M`
    : Math.abs(value) >= 100_000 ? `${(value / 100_000).toFixed(1)}L`
      : Math.abs(value) >= 1_000 ? `${(value / 1_000).toFixed(1)}K`
        : String(Math.round(value));
};

function nearestOiWall(series, spot, side) {
  const candidates = (Array.isArray(series?.r) ? series.r : []).filter(row => Array.isArray(row)
    && row[1] === side && Number.isFinite(row[0]) && Number.isFinite(row[4]) && row[4] > 0
    && (side === 0 ? row[0] >= spot : row[0] <= spot));
  candidates.sort((a, b) => side === 0 ? a[0] - b[0] : b[0] - a[0]);
  const row = candidates[0];
  return row ? `${row[0]} ${side === 0 ? 'CE' : 'PE'} (${compactOi(row[4])})` : null;
}

function nextSessionDate(date) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date ?? ''));
  if (!match) return null;
  const day = new Date(`${date}T12:00:00+05:30`).getUTCDay();
  const offset = day === 5 ? 3 : 1; // Friday → Monday, else next calendar day
  const next = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + offset));
  const iso = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
  return RE_SESSION_DATE.test(iso) ? iso : null;
}

const RE_SESSION_DATE = /^\d{4}-\d{2}-\d{2}$/;

function nearestOiWalls(series, spot, side, count = 2) {
  return (Array.isArray(series?.r) ? series.r : [])
    .filter(row => Array.isArray(row) && row[1] === side && Number.isFinite(row[0]) && Number.isFinite(row[4]) && row[4] > 0
      && (side === 0 ? row[0] >= spot : row[0] <= spot))
    .sort((a, b) => side === 0 ? a[0] - b[0] : b[0] - a[0])
    .slice(0, count)
    .map(row => row[0]);
}

function nearestStrikeToSpot(series, spot, side) {
  const rows = (Array.isArray(series?.r) ? series.r : []).filter(row => Array.isArray(row)
    && row[1] === side && Number.isFinite(row[0]));
  if (!rows.length) return null;
  return rows.reduce((best, row) => Math.abs(row[0] - spot) < Math.abs(best - spot) ? row[0] : best, rows[0][0]);
}

/** Owner-approved next-day plan: data-level triggers only — bias, R/S levels, strike to watch. */
export function nextDayPlanMessage(market, dailyEvents, { max = 5, date = null } = {}) {
  if (!market || typeof market.date !== 'string') return null;
  const movers = marketMovers(market);
  const firedSymbols = [...new Set([...(dailyEvents instanceof Map ? dailyEvents.values() : [])]
    .map(event => event?.rule?.type === 'buildup' ? event.rule?.symbol : null)
    .filter(symbol => typeof symbol === 'string'))];
  // Fired (alerted) names lead the list, but the list is ALWAYS padded to the
  // full depth — a day with a single buildup alert still owes the owner a
  // 5-name plan, not a one-line fragment (2026-12-01 sent exactly one stock).
  const firedRanked = movers.filter(mover => firedSymbols.includes(mover.symbol))
    .map(mover => ({ mover, rank: Math.abs(Number(mover.oiPct ?? 0)) }) );
  const restRanked = movers.filter(mover => !firedSymbols.includes(mover.symbol))
    .map(mover => ({ mover, rank: Math.abs(Number(mover.oiPct ?? 0)) }));
  const ranked = [...firedRanked, ...restRanked].sort((left, right) => right.rank - left.rank);

  const seriesFor = symbol => (Array.isArray(market?.series) ? market.series : []).find(item => item?.s === symbol) ?? null;
  const lines = [];
  for (const { mover } of ranked.slice(0, max)) {
    const series = seriesFor(mover.symbol);
    if (!series) continue;
    const spot = Number.isFinite(series.sp) ? series.sp : null;
    if (spot == null) continue;
    // Plain format: Stock — Buy/Sell side — R1/R2 ceilings · S1/S2 floors — strike to watch.
    const side = mover.buildup === 'SHORT BUILD-UP' ? 'Sell side' : 'Buy side';
    const watchSideCode = mover.buildup === 'SHORT BUILD-UP' ? 1 : 0; // Sell → PE, Buy → CE
    const resistances = nearestOiWalls(series, spot, 0);
    const supports = nearestOiWalls(series, spot, 1);
    const watchStrike = nearestStrikeToSpot(series, spot, watchSideCode);
    const parts = [`• <b>${escapeHtml(mover.symbol)}</b> — ${side}`,
      `R1 ${resistances[0] ?? '—'} · R2 ${resistances[1] ?? '—'} · S1 ${supports[0] ?? '—'} · S2 ${supports[1] ?? '—'}`,
      watchStrike != null ? `watch ${watchStrike} ${watchSideCode === 0 ? 'CE' : 'PE'}` : null,
    ].filter(Boolean);
    lines.push(parts.join(' · '));
  }
  if (!lines.length) return null;

  const planDate = date ?? market.date;
  const heading = `🎯 <b>Next-day watchlist</b> · ${escapeHtml(nextSessionDate(planDate) ?? planDate)}`;
  const legend = 'R = ceiling (CE OI) · S = floor (PE OI) · watch = strike closest to close';
  const limit = 900 - BROADCAST_FOOTER.length - heading.length - legend.length - 6;
  const kept = [];
  for (const line of lines) {
    if ([...kept, line].join('\n').length > limit) break;
    kept.push(line);
  }
  if (!kept.length) return null;
  return `${heading}\n${legend}\n${kept.join('\n')}\n\n${BROADCAST_FOOTER}`;
}

function recipientsFor(chatIds) {
  const ownerId = process.env.TELEGRAM_CHAT_ID == null ? null : String(process.env.TELEGRAM_CHAT_ID);
  return [...new Set((Array.isArray(chatIds) ? chatIds : [])
    .map(Number)
    .filter(chatId => Number.isSafeInteger(chatId) && chatId !== 0 && String(chatId) !== ownerId))];
}

export function createAlertDigestState() {
  return { dayKey: null, pending: new Map(), dailyEvents: new Map(), wallBaselines: new Map(), gammaUnwindBaselines: new Map(), gammaUnwindFired: new Set(), personalAlertStates: new Map(), sentSlots: new Set(), lastDigestAt: 0 };
}

// Digest send-slots persist across restarts (owner 2026-12-02: the evening
// crash-loop re-sent the 15:45 plan 22x to the owner chat — sentSlots was
// memory-only, so every boot re-fired the past window).
// Disabled under vitest: tests construct many fresh states for the same day.
const DIGEST_STATE_FILE = process.env.VITEST ? null
  : path.join(process.env.MF_DATA_DIR || path.resolve('server/data'), 'telegram-digest-state.json');
function persistDigestState(state) {
  if (!DIGEST_STATE_FILE) return;
  try {
    fs.mkdirSync(path.dirname(DIGEST_STATE_FILE), { recursive: true });
    fs.writeFileSync(DIGEST_STATE_FILE, JSON.stringify({
      dayKey: state.dayKey,
      sentSlots: [...(state.sentSlots instanceof Set ? state.sentSlots : [])],
      lastDigestAt: state.lastDigestAt,
    }));
  } catch { /* best-effort */ }
}
function restoreDigestState(state) {
  if (!DIGEST_STATE_FILE) return;
  try {
    const saved = JSON.parse(fs.readFileSync(DIGEST_STATE_FILE, 'utf8'));
    if (saved?.dayKey === state.dayKey && Array.isArray(saved.sentSlots)) {
      for (const minute of saved.sentSlots) state.sentSlots.add(minute);
      if (Number.isFinite(saved.lastDigestAt)) state.lastDigestAt = saved.lastDigestAt;
    }
  } catch { /* absent or corrupt: fresh state */ }
}

function prepareDigestState(state, dayKey) {
  if (!(state.pending instanceof Map)) state.pending = new Map();
  if (!(state.dailyEvents instanceof Map)) state.dailyEvents = new Map();
  if (!(state.wallBaselines instanceof Map)) state.wallBaselines = new Map();
  if (!(state.gammaUnwindBaselines instanceof Map)) state.gammaUnwindBaselines = new Map();
  if (!(state.gammaUnwindFired instanceof Set)) state.gammaUnwindFired = new Set();
  if (!(state.personalAlertStates instanceof Map)) state.personalAlertStates = new Map();
  if (!(state.sentSlots instanceof Set)) state.sentSlots = new Set();
  if (!Number.isFinite(state.lastDigestAt)) state.lastDigestAt = 0;
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.pending.clear();
    state.dailyEvents.clear();
    state.wallBaselines.clear();
    state.gammaUnwindBaselines.clear();
    state.gammaUnwindFired.clear();
    state.sentSlots.clear();
    state.lastDigestAt = 0;
    restoreDigestState(state);
  }
  persistDigestState(state);
}

function istDateKey(now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const part = type => parts.find(item => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

const OBSERVATION_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function observationExpiry(card) {
  if (typeof card?.expiry !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(card.expiry)) return '';
  const date = Date.parse(`${card.expiry}T12:00:00+05:30`);
  if (!Number.isFinite(date)) return '';
  const d = new Date(date);
  const day = String(d.getUTCDate()).padStart(2, '0');
  const month = OBSERVATION_MONTHS[d.getUTCMonth()] ?? '';
  const from = Date.parse(`${String(card?.date ?? card.expiry).slice(0, 10)}T12:00:00+05:30`);
  const dte = Number.isFinite(from) ? Math.round((Date.parse(`${card.expiry}T12:00:00+05:30`) - from) / 86_400_000) : null;
  return `${day}-${month}${dte == null ? '' : ` (${dte} DTE)`}`;
}

const observationPrice = value => Number.isFinite(value) ? `₹${(Math.round(value * 100) / 100).toString()}` : '—';

/**
 * Subscriber-only observation lines: newest fresh calls since the last digest.
 * Stripped by design — no quality score, no probability, no model attribution.
 */
export function observationDigestLines(observations, sinceAt, max = 3) {
  return (Array.isArray(observations) ? observations : [])
    .filter(card => Number.isFinite(card?.at) && card.at > sinceAt && !card?.outcome
      && typeof card?.symbol === 'string' && Number.isFinite(card?.strike))
    .sort((a, b) => b.at - a.at)
    .slice(0, Math.max(1, max))
    .map(card => {
      const side = card.side === 'PE' ? 'PE' : 'CE';
      const expiry = observationExpiry(card);
      return `• <b>${escapeHtml(card.symbol)} ${card.strike}${side}</b>${expiry ? ` · ${expiry}` : ''} · entry ${observationPrice(card.entry)} · SL ${observationPrice(card.sl)} · TGT1 ${observationPrice(card.tgt1)}`;
    });
}

/** Append the Observations section before the broadcast footer, inside the character budget. */
function appendObservationSection(message, lines, limit = 900) {
  if (!lines.length) return message;
  const hasFooter = message.endsWith(BROADCAST_FOOTER);
  const footerMarker = `\n\n${BROADCAST_FOOTER}`;
  const body = hasFooter ? message.slice(0, message.length - footerMarker.length) : message;
  const heading = '📌 <b>Observations</b>';
  const added = [];
  for (const line of lines) {
    const candidate = [...added, line];
    const next = `${body}\n\n${heading}\n${candidate.join('\n')}${hasFooter ? footerMarker : ''}`;
    if (next.length > limit) break;
    added.push(line);
  }
  if (!added.length) return message;
  const section = `${body}\n\n${heading}\n${added.join('\n')}`;
  return hasFooter ? `${section}${footerMarker}` : section;
}

function safeLogResult(log, prefix, result) {
  log(`${prefix} ${result?.sent ? 'sent' : `not sent (${result?.reason ?? result?.status ?? 'unknown'})`}`);
}

/** Evaluate one market snapshot, send one owner batch, and route subscriber events by cadence. */
export async function runAlerts(market, {
  rulesPath,
  state,
  now = Date.now(),
  log = () => {},
  send = sendTelegram,
  broadcastChatIds = [],
  subscriberEntries = [],
  digestState,
  vix = null,
}) {
  const rules = loadAlertRules(rulesPath);
  const subscribers = recipientsFor(broadcastChatIds);
  let rulesForEvaluation = rules;
  let wallBaselines;
  if (digestState && subscribers.length && typeof market?.date === 'string') {
    prepareDigestState(digestState, market.date);
    const watchedSymbols = new Set(['NIFTY', 'BANKNIFTY', ...rules
      .filter(rule => rule?.type === 'buildup' && rule.broadcast === true && typeof rule.symbol === 'string')
      .map(rule => rule.symbol)]);
    for (const symbol of watchedSymbols) {
      if (digestState.wallBaselines.has(symbol)) continue;
      const series = seriesFor(market, symbol);
      if (series) digestState.wallBaselines.set(symbol, wallReadings(series));
    }
    const existingIds = new Set(rules.map(rule => rule?.id));
    const wallRules = [...watchedSymbols]
      .map(symbol => ({ id: `wall-shift:${symbol}`, type: 'wall-shift', symbol, label: `${symbol} OI wall shift`, broadcast: true }))
      .filter(rule => !existingIds.has(rule.id));
    rulesForEvaluation = [...rules, ...wallRules];
    wallBaselines = digestState.wallBaselines;
  }
  const previous = new Map(state);
  const messages = evaluateAlerts(market, rulesForEvaluation, state, now, { wallBaselines, vix });
  const firedRules = rulesThatFired(rulesForEvaluation, previous, state);
  const events = messages.map((text, index) => ({ text, rule: firedRules[index] ?? { type: 'unknown' } }));

  if (events.length) {
    const ownerMessage = combinedHtml(events, market, now, false);
    try {
      safeLogResult(log, 'telegram owner', await send(ownerMessage, { parseMode: 'HTML', retry: true }));
    } catch (error) {
      log(`telegram owner not sent (${String(error?.message || error)})`);
    }
  }

  const instant = events.filter(event => event.rule.broadcast === true
    && (event.rule.type === 'oi-spike' || (event.rule.type === 'level' && event.rule.symbol === 'NIFTY')));
  if (digestState && subscribers.length && typeof market?.date === 'string') {
    const daily = events.filter(event => event.rule.broadcast === true && ['level', 'buildup', 'top-movers', 'wall-shift'].includes(event.rule.type));
    for (const event of daily) {
      const key = `${event.rule.type}:${event.rule.id}`;
      const prepared = { ...event, items: alertItems(event, market) };
      digestState.dailyEvents.set(key, prepared);
      if (['buildup', 'top-movers', 'wall-shift'].includes(event.rule.type)) digestState.pending.set(key, prepared);
    }
    for (const event of gammaUnwindEvents(market, rules, digestState)) {
      const key = event.rule.id;
      digestState.dailyEvents.set(key, event);
      digestState.pending.set(key, event);
    }
  }
  if (instant.length) {
    const subscriberMessage = combinedHtml(instant, market, now, true);
    for (const chatId of subscribers) {
      await pause(30);
      try {
        safeLogResult(log, `telegram instant subscriber ${chatId}`, await send(subscriberMessage, { chatId, parseMode: 'HTML', retry: true }));
      } catch (error) {
        log(`telegram instant subscriber ${chatId} not sent (${String(error?.message || error)})`);
      }
    }
  }

  if (digestState && !(digestState.personalAlertStates instanceof Map)) digestState.personalAlertStates = new Map();
  const personalStates = digestState?.personalAlertStates ?? new Map();
  for (const subscriber of Array.isArray(subscriberEntries) ? subscriberEntries : []) {
    const chatId = Number(subscriber?.chatId);
    if (!subscriber?.active || !Number.isSafeInteger(chatId) || !Array.isArray(subscriber.alerts) || !subscriber.alerts.length) continue;
    const rulesForSubscriber = subscriber.alerts.map(alert => alert.type === 'buildup'
      ? {
          id: `subscriber:${chatId}:${alert.id}`,
          type: 'buildup',
          symbol: alert.symbol,
          label: `${alert.symbol} build-up watch`,
        }
      : {
          id: `subscriber:${chatId}:${alert.id}`,
          type: 'level',
          symbol: alert.symbol,
          ...(alert.direction === 'above' ? { above: alert.level } : { below: alert.level }),
          label: `${alert.symbol} ${alert.direction} ${alert.level}`,
        });
    const stateForSubscriber = personalStates.get(String(chatId)) ?? new Map();
    personalStates.set(String(chatId), stateForSubscriber);
    const before = new Map(stateForSubscriber);
    const personalMessages = evaluateAlerts(market, rulesForSubscriber, stateForSubscriber, now, { dailyCap: 5 });
    if (!personalMessages.length) continue;
    const personalRules = rulesThatFired(rulesForSubscriber, before, stateForSubscriber);
    const personalEvents = personalMessages.map((text, index) => ({ text, rule: personalRules[index] ?? rulesForSubscriber[index] }));
    const personalMessage = combinedHtml(personalEvents, market, now, true);
    await pause(30);
    try {
      safeLogResult(log, `telegram personal alerts ${chatId}`, await send(personalMessage, { chatId, parseMode: 'HTML', retry: true }));
    } catch (error) {
      log(`telegram personal alerts ${chatId} not sent (${String(error?.message || error)})`);
    }
  }
  return messages;
}

/** Flush queued build-up/top-mover items and the 15:45 subscriber EOD report. */
export async function flushScheduledDigests({ digestState, now = Date.now(), broadcastChatIds = [], observations = [], watchedSymbols = null, planMarket = null, ownerChatId = null, send = sendTelegram, log = () => {} } = {}) {
  if (!digestState) return { sent: 0, skipped: 'no digest state' };
  const dayKey = istDateKey(now);
  prepareDigestState(digestState, dayKey);
  const currentMinute = istMinuteOfDay(now);
  const dueSlots = DIGEST_MINUTES.filter(minute => minute <= currentMinute && !digestState.sentSlots.has(minute));
  if (!dueSlots.length) return { sent: 0, skipped: 'not due' };
  // A restart wipes the in-memory sentSlots: at night every past slot looks "due" and the
  // whole EOD re-fires. Past the send window (or a non-trading day) the due slots are
  // marked silently — marked-not-sent beats re-spamming hours later.
  const lastSlot = DIGEST_MINUTES[DIGEST_MINUTES.length - 1] ?? 0;
  if (!isTradingDay(now) || currentMinute > lastSlot + 45) {
    for (const minute of dueSlots) digestState.sentSlots.add(minute);
    return { sent: 0, skipped: 'window passed' };
  }

  for (const minute of dueSlots) digestState.sentSlots.add(minute);
  const events = [...digestState.pending.values()];
  digestState.pending.clear();
  persistDigestState(digestState);
  const subscribers = recipientsFor(broadcastChatIds);
  if (!subscribers.length) return { sent: 0, skipped: 'empty' };
  // Pull-first: the Observations section only carries symbols at least one
  // subscriber watches; symbols nobody watches stay in observations.json for
  // /obs and the web page.
  const digestObservations = Array.isArray(watchedSymbols)
    ? observations.filter(card => watchedSymbols.includes(card?.symbol))
    : observations;
  const observationLines = observationDigestLines(digestObservations, digestState.lastDigestAt ?? 0);

  if (dueSlots.includes(15 * 60 + 45)) {
    const messages = eodBroadcasts(digestState, observations, dayKey, events);
    if (observationLines.length) messages[messages.length - 1] = appendObservationSection(messages[messages.length - 1], observationLines);
    const plan = planMarket ? nextDayPlanMessage(planMarket, digestState.dailyEvents, { date: dayKey }) : null;
    if (plan) messages.push(plan);
    for (const chatId of subscribers) {
      for (const message of messages) {
        await pause(30);
        try {
          safeLogResult(log, `telegram EOD subscriber ${chatId}`, await send(message, { chatId, parseMode: 'HTML', retry: true }));
        } catch (error) {
          log(`telegram EOD subscriber ${chatId} not sent (${String(error?.message || error)})`);
        }
      }
    }
    // Owner parity ("sabko same"): the plan reaches the owner chat too — the rest
    // of the EOD stays subscriber-only, the owner already saw its events live.
    if (plan && ownerChatId != null && String(ownerChatId) !== '') {
      await pause(30);
      try {
        safeLogResult(log, 'telegram EOD plan owner', await send(plan, { chatId: Number(ownerChatId), parseMode: 'HTML', retry: true }));
      } catch (error) {
        log(`telegram EOD plan owner not sent (${String(error?.message || error)})`);
      }
    }
    digestState.lastDigestAt = now;
    return { sent: subscribers.length * messages.length, slots: dueSlots, messages: messages.length };
  }

  if (!events.length && !observationLines.length) return { sent: 0, skipped: 'empty' };
  const message = appendObservationSection(combinedHtml(events, null, now, true), observationLines);
  for (const chatId of subscribers) {
    await pause(30);
    try {
      safeLogResult(log, `telegram digest subscriber ${chatId}`, await send(message, { chatId, parseMode: 'HTML', retry: true }));
    } catch (error) {
      log(`telegram digest subscriber ${chatId} not sent (${String(error?.message || error)})`);
    }
  }
  digestState.lastDigestAt = now;
  return { sent: subscribers.length, slots: dueSlots };
}
