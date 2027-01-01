/**
 * Order Flow's server: the page's only data source, and its host.
 *
 *   GET /api/status                  which provider, its clock, what the last build did
 *   GET /api/market                  the market file: every underlying's nearest-expiry chain
 *   GET /api/market/<date>/<HHMM>    an earlier minute of today (the 15m / 1h windows)
 *   GET /api/futures/<SYMBOL>?session=YYYY-MM-DD   its futures months and 1-minute candles
 *   GET /api/orb                     the ORB scanner list for the current session
 *   GET /api/participation           near vs next expiry OI shifts (rollover view)
 *   GET /api/pcr                     current near-chain PCR and trailing 15m shift
 *   GET /api/replay/<date>/manifest  captured market minutes and futures coverage
 *   GET /api/replay/<date>/futures/<SYMBOL>?asOf=HHMM  persisted futures at a cursor
 *   GET /api/strikes/<SYMBOL>?date=&asOf=HHMM      one underlying's per-strike premium
 *                                      series, read off stored minute snapshots
 *   POST /api/capture/now            request a non-blocking futures capture pass
 *   GET /api/archive                 verified EOD archive metadata
 *   POST /api/archive/<date>         request a non-blocking EOD archive
 *   GET /*                           the built page from dist/ (npm run build)
 *
 * Where the numbers come from is a provider (server/providers): the built-in
 * demo market by default, or a broker adapter chosen with MF_PROVIDER. The
 * collector asks the provider for each underlying's expiries once a session
 * and its nearest live chain each minute, eight at a time, and writes the
 * market file. Futures are read on demand and kept briefly. Session rules
 * (holidays, the close, settled expiries) come from the page's own
 * src/lib/marketSession.ts, so the server and the page never disagree.
 *
 *   PORT=8787  HOST=127.0.0.1  MF_PROVIDER=demo  MF_DATA_DIR=server/data
 *
 * Security. It listens on this machine only (HOST=127.0.0.1) unless told
 * otherwise. MF_BASIC_AUTH=user:password puts every route behind a password.
 * Only GET and HEAD; only the routes below; the futures route reads only the
 * current session; no cross-origin reads unless MF_CORS_ORIGIN names one;
 * strict security headers on every answer; provider errors are logged here,
 * never sent to the browser.
 */
import crypto from 'node:crypto';
import { buildPulseCached } from './pulse.mjs';

// Pre-build the Option Pulse at boot (background) so the tab renders instantly
// on first visit; incremental afterwards (only new minute files are parsed).
setTimeout(() => { try { buildPulseCached({ scanDir: path.join(DATA_DIR, 'dhan'), date: dayKeyFor(Date.now()), underlying: 'NIFTY' }); } catch { /* boot pre-build is best-effort */ } }, 8_000);

// Boot warm of the index strike caches (owner 2026-12-30 "Option Board slowness
// investigate"): the FIRST /api/strikes read per symbol after a restart pays a
// one-time cold archive scan (~0.35-0.5s per symbol, disk-only — measured live;
// repeats are ~1ms, all-index batch 21ms warm). Pre-building the three index
// scopes right after boot makes the owner's first board click instant. Disk
// reads only — zero REST/quota, so the warm-pass 429 lesson does not apply.
setTimeout(() => {
  const session = dayKeyFor(Date.now());
  const minutes = readMinutes(session);
  for (const symbol of ['NIFTY', 'SENSEX', 'BANKNIFTY']) {
    loadSymbolEntry(session, symbol, minutes).catch(() => { /* best-effort warm */ });
  }
}, 12_000);

// Stock scopes warm next (owner 2026-12-30: "stocks cold reads bhi add kar do"):
// each stock's first read pays the same one-time archive scan (~0.4s; the
// 20-stock batch measured 1.87s). Pooled 4-at-a-time so ~235 stocks spread
// over ~25s of disk work instead of one burst, starting 30s after boot —
// indexes finish first, the owner's primary scopes never queue behind the
// pool. Disk-only, zero REST/quota, so the warm-pass 429 lesson does not apply.
setTimeout(() => {
  const session = dayKeyFor(Date.now());
  const minutes = readMinutes(session);
  const warmed = new Set(['NIFTY', 'SENSEX', 'BANKNIFTY']);
  const symbols = (Array.isArray(universe) ? universe : []).map(u => u?.symbol).filter(Boolean).filter(s => !warmed.has(s));
  const WORKERS = 8; // ~235 stocks ≈ 12-15s of pooled disk work (mid-warm requests can briefly queue behind a symbol the pool is still scanning)
  let cursor = 0;
  const worker = async () => {
    while (cursor < symbols.length) {
      const symbol = symbols[cursor++];
      try { await loadSymbolEntry(session, symbol, minutes); } catch { /* best-effort warm */ }
    }
  };
  for (let i = 0; i < WORKERS; i++) void worker();
}, 30_000);

// TEMP OOM diagnostic (2026-12-02 evening crash-loop, 4GB BuildJsonArray):
// log the size + call site of any giant JSON.parse BEFORE it can OOM the
// heap. Remove once the parse site is fixed.
const origJsonParse = JSON.parse;
JSON.parse = function giantParseGuard(text, reviver) {
  if (typeof text === 'string' && text.length > 20_000_000) {
    const mb = (text.length / 1e6).toFixed(0);
    const stack = (new Error().stack ?? '').split('\n').slice(1, 7).join(' | ');
    console.error(`GIANT JSON.parse ~${mb}MB at: ${stack}`);
  }
  return origJsonParse.call(JSON, text, reviver);
};
import http from 'node:http';
import fs from 'node:fs';
import zlib from 'node:zlib';
import fsp from 'node:fs/promises';
import { combinedPremiumReadServer } from './combinedPremium.mjs';
import { optionRowFor, optionStrikesFor } from './optionMaster.mjs';
import { readPremium, storePremium, readStrikePremium, storeStrikePremium } from './premiumStore.mjs';

// VWAP four-read from the WS-sampled premium store (owner 2026-12-17: verdict
// was ALWAYS 'mixed' because chains/<SYM>.json held only 1 snapshot per symbol
// — the four-read needs ≥2 CE/PE history points, which the 30s WS sampler has
// in abundance). Builds synthetic chain snaps from the stored ATM curve.
// Zero REST — the sampler is WS-only.
function readPremiumCurveAnyDay(scanDir, session, sym, strike) {
  // Pre-open seeding (owner 2026-12-18 "9 baje dono charts loaded"): if today's
  // curve is empty, serve the last completed session's stored curve so charts
  // render from 09:00; live data replaces it once the burst starts.
  const today = readStrikePremium(scanDir, session, sym)?.[String(strike)];
  if (today?.ce?.length >= 2 && today?.pe?.length >= 2) return { ce: today.ce, pe: today.pe, day: session };
  try {
    const prev = new Date(Date.now() + 5.5 * 3600_000);
    for (let i = 0; i < 6; i++) {
      prev.setUTCDate(prev.getUTCDate() - 1);
      const pd = prev.toISOString().slice(0, 10);
      if ([0, 6].includes(prev.getUTCDay())) continue;
      const stored = readPremium(scanDir, pd, sym);
      if (stored && Number(stored.strike) === Number(strike) && stored.ce?.length >= 2 && stored.pe?.length >= 2) {
        return { ce: stored.ce, pe: stored.pe, day: pd };
      }
      const strikes = readStrikePremium(scanDir, pd, sym)?.[String(strike)];
      if (strikes?.ce?.length >= 2 && strikes?.pe?.length >= 2) return { ce: strikes.ce, pe: strikes.pe, day: pd };
    }
  } catch { /* ignore */ }
  return null;
}

async function vwapFromPremiumStore(sym, side) {
  try {
    const session = getLatestTradingSessionDate(new Date(Date.now()));
    const stored = readPremium(SCAN_DIR, session, sym);
    if (!stored?.ce?.length || !stored?.pe?.length) return null;
    const byAt = new Map(stored.ce.map(p => [p.at, p.close]));
    const chainSnaps = [];
    for (const p of stored.pe) {
      const ce = byAt.get(p.at);
      if (ce != null) chainSnaps.push({ capturedAt: p.at, strikes: [{ strike: Number(stored.strike), call: { ltp: ce, volume: 1 }, put: { ltp: p.close, volume: 1 } }] });
    }
    if (chainSnaps.length < 2) return null;
    const futFile = path.join(SCAN_DIR, session, 'futures', `${sym}.json`);
    let futCandles = [];
    try {
      const fr = JSON.parse(fs.readFileSync(futFile, 'utf8'));
      futCandles = (fr.months?.[0]?.candles ?? []).map(c => ({ at: c.at, close: c.close, volume: c.volume }));
    } catch { /* direction read will be null without futures candles */ }
    const { vwapFourRead } = await import('./vwapRead.mjs');
    return vwapFourRead(chainSnaps, futCandles, Number(stored.strike), side === 'PE' ? 'PE' : 'CE');
  } catch { return null; }
}

// ── ATM combined-premium warm sweep (owner 2026-12-15 "sab instruments me
// gaps nahi"): one symbol per pass, round-robin over the universe during
// market hours. Each charts fetch returns the FULL session path, so even a
// slow sweep builds complete CE/PE curves for every instrument, and popups
// serve disk-first instantly instead of queueing behind Dhan pacing.
let premiumCursor = 0;
let warmInFlight = 0;
async function warmOnePremium() {
  if (!isMarketSessionTime(Date.now())) return;
  if (typeof provider.chartsIntraday !== 'function') return;
  const symbols = universe.map(u => u.symbol);
  if (!symbols.length) return;
  const session = getLatestTradingSessionDate(new Date(Date.now()));
  for (let tried = 0; tried < symbols.length; tried++) {
    const symbol = symbols[premiumCursor % symbols.length];
    premiumCursor++;
    try {
      const masterCsv = path.join(ROOT, 'data', '.dhan-master.csv');
      const spotItem = state.latest?.series?.find(item => item.s === symbol);
      const spot = Number(spotItem?.sp);
      const expiry = spotItem?.e;
      const strikes = optionStrikesFor(masterCsv, symbol);
      if (!Number.isFinite(spot) || !strikes?.length) continue;
      const atmStrike = strikes.reduce((best, s) => (Math.abs(s - spot) < Math.abs(best - spot) ? s : best), strikes[0]);
      // PRIMARY: WS-only sample — the ATM legs tick inside the ±5 stock
      // window, zero REST quota. Each minute's sample merges into the session
      // path, so the curve builds continuously with no charts calls at all.
      const chain = expiry ? provider.liveChainFor?.(symbol, expiry) : null;
      if (chain?.strikes?.length) {
        const row = chain.strikes.find(s => s.strike === atmStrike);
        const ce = Number(row?.call?.ltp); const pe = Number(row?.put?.ltp);
        if (Number.isFinite(ce) && ce > 0 && Number.isFinite(pe) && pe > 0) {
          const at = Date.now();
          storePremium(SCAN_DIR, session, { symbol, strike: atmStrike, session, updatedAt: at, ce: [{ at, close: ce }], pe: [{ at, close: pe }], read: null });
          return;
        }
      }
      // FALLBACK: Dhan charts direct (paced — same as before).
      const legs = {};
      for (const leg of ['CE', 'PE']) {
        const row = optionRowFor(masterCsv, symbol, atmStrike, leg, session);
        if (!row) continue;
        const candles = await provider.chartsIntraday({ securityId: row.securityId, exchangeSegment: row.exchangeSegment, instrument: row.instrument, fromDate: session, toDate: session });
        legs[leg] = candles.map(c2 => ({ at: c2.at, close: c2.close }));
      }
      if (!legs.CE?.length || !legs.PE?.length) continue;
      const read = combinedPremiumReadServer(legs.CE, legs.PE, 'CE');
      storePremium(SCAN_DIR, session, { symbol, strike: atmStrike, session, updatedAt: Date.now(), ce: legs.CE, pe: legs.PE, read });
      return;
    } catch { /* pacing/lockout — next pass retries the next symbol */ }
  }
}
const runPremiumWarmTick = () => {
  // WS-first sample: every symbol's ATM pair in one cheap in-memory pass
  // (no REST at all); charts fallback covers only the few symbols whose WS
  // legs are missing.
  sampleAllPremiumsWs();
  if (warmInFlight >= 2) return;
  warmInFlight++;
  warmOnePremium().catch(() => {}).finally(() => { warmInFlight = Math.max(0, warmInFlight - 1); });
};
// Owner 2026-12-16 "sab pehle ho jana chaiye": opening burst — 10s sampling
// for the first 20 session minutes so every popup chart has a full path by
// 09:16, then the steady 30s cadence.
let premiumWarmTimer = null;
const schedulePremiumWarm = () => {
  const now = new Date(Date.now() + 5.5 * 3600_000);
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  const inOpeningBurst = minutes >= 555 && minutes <= 575; // 09:15–09:35 IST
  premiumWarmTimer = setTimeout(() => { runPremiumWarmTick(); schedulePremiumWarm(); }, inOpeningBurst ? 10_000 : 30_000);
  premiumWarmTimer.unref?.();
};
schedulePremiumWarm();

function sampleAllPremiumsWs() {
  if (!isMarketSessionTime(Date.now())) return;
  if (typeof provider.liveChainFor !== 'function') return;
  const session = getLatestTradingSessionDate(new Date(Date.now()));
  const masterCsv = path.join(ROOT, 'data', '.dhan-master.csv');
  for (const item of state.latest?.series ?? []) {
    try {
      const symbol = item.s;
      const spot = Number(item.sp);
      const expiry = item.e;
      const strikes = optionStrikesFor(masterCsv, symbol);
      if (!Number.isFinite(spot) || !strikes?.length) continue;
      const atmStrike = strikes.reduce((best, s) => (Math.abs(s - spot) < Math.abs(best - spot) ? s : best), strikes[0]);
      const chain = provider.liveChainFor(symbol, expiry);
      if (!chain?.strikes?.length) continue;
      const at = Date.now();
      // Owner 2026-12-17 "charts mixed up": store EVERY window strike's CE/PE
      // so each card shows its own strike's curve instantly (disk-first).
      const nearSet = new Set(strikes.filter(s => Math.abs(s - spot) <= Math.max(6, spot * 0.02)));
      for (const s of chain.strikes) {
        if (!nearSet.has(s.strike)) continue;
        const ceL = Number(s.call?.ltp); const peL = Number(s.put?.ltp);
        if (!Number.isFinite(ceL) || ceL <= 0 || !Number.isFinite(peL) || peL <= 0) continue;
        storeStrikePremium(SCAN_DIR, session, symbol, s.strike, at, ceL, peL);
      }
      const row = chain.strikes.find(s => s.strike === atmStrike);
      const ce = Number(row?.call?.ltp); const pe = Number(row?.put?.ltp);
      if (!Number.isFinite(ce) || ce <= 0 || !Number.isFinite(pe) || pe <= 0) continue;
      storePremium(SCAN_DIR, session, { symbol, strike: atmStrike, session, updatedAt: at, ce: [{ at, close: ce }], pe: [{ at, close: pe }], read: null });
    } catch { /* keep sampling the rest */ }
  }
}
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeSeries, marketFile } from './marketFile.mjs';
import { createProvider } from './providers/index.mjs';
import { futuresCoverage, persistFutures, readFutures, readReplayMinutes, ReplayDataError, REPLAY_DATE, REPLAY_SYMBOL, truncateFutures } from './replayStorage.mjs';
import { captureRequest, createCapture, withCaptureStatus } from './capture.mjs';
import { BROADCAST_FOOTER, createAlertDigestState, flushScheduledDigests, runAlerts } from './alerts.mjs';
import { orbScan, orbSlotDue, orbMessage } from './orb.mjs';
import { participation } from './participation.mjs';
import { hoursLeft, tokenReminder } from './tokenWatch.mjs';
import { formatHistoryRefreshSummary, futureCaptureBelowCoverage, historyRefreshDue, runHistoryRefresh, istParts } from './historyRefresh.mjs';
import { mcxEveningBrief, mcxWatchPoll } from './mcx.mjs';
import { recordCtePath } from './cte.mjs';
import { cteFullForCard, cteQuickView } from './cteData.mjs';
import { flipDue } from './cteFlip.mjs';
import { ivRankForCard } from './ivRankData.mjs';
import { sendTelegram } from './telegram.mjs';
import { runMorningScan, scanMessage } from './morningScan.mjs';
import { activeChatIds, loadSubscribers, pollCommands } from './subscribers.mjs';
import { sectorMapFromUnderlyings } from './orbModel.mjs';
import { liveErrorMessage, liveSnapshotMessage, obsSnapshotMessage, oiSnapshotMessage } from './liveCommand.mjs';
import { formatJournalMessage } from './journalCommand.mjs';
import { gapOpenDue, gapOpenMessage } from './gapOpen.mjs';
import { weeklyReviewDue, weeklyReviewMessage } from './weeklyReview.mjs';
import { capturePreviousOiBaseline, fillMissingPrevOi } from './oiBaseline.mjs';
import { isFullOptionChainSnapshot, persistFullOptionChainSnapshots } from './optionChainSnapshots.mjs';
import { createPcrHistory, pcrSnapshot } from './pcrHistory.mjs';
import { runTriage } from './typesafe.mjs';
import { loadObservations, runAdvisor, runMcxCards, saveObservations, gateStats } from './strikeAdvisor.mjs';
import { computeDayStats } from './dayStats.mjs';
import { resolveCard, runJournal } from './journal.mjs';
import { archiveRequestAsync, createArchiveService, listReplayDays, readArchiveFuturesFallback, readArchiveMinuteFallback } from './archive.mjs';
import { perfMark, startPerfProbe } from './perfProbe.mjs';
import { filterLiveExpiries, getLatestTradingSessionDate, getPreviousTradingDay, isMarketSessionTime, isTradingDay, marketCloseMinuteFor, marketParts, marketSessionBounds, sessionFor } from '../src/lib/marketSession.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const AUTH = process.env.MF_BASIC_AUTH || '';
const CORS_ORIGIN = process.env.MF_CORS_ORIGIN || '';
if (AUTH && !/^[^:]+:.{8,}$/.test(AUTH)) throw new Error('MF_BASIC_AUTH must be user:password, with a password of at least 8 characters.');
const DATA_DIR = path.resolve(ROOT, process.env.MF_DATA_DIR || 'server/data');
const SUBSCRIBERS_PATH = path.join(DATA_DIR, 'subscribers.json');
const DIST = path.join(ROOT, 'dist');
const OWNER_DISCLAIMER = '🎓 educational captured market data only · not investment advice';
const WORKERS = 16; // legs-wait parallelism (2026-12-31): the crawl is bound by
// per-symbol WS legs-wait (6s deadline each), not CPU/REST — 16 workers halve
// the pass for symbols whose legs trickle (stage timings a920d88: 160 slow
// symbols / 8 workers × 6s ≈ 120s). No extra REST/quota: WS reads only.
/** A futures read is kept this long: the page asks again every two minutes. */
const FUTURES_KEEP_MS = 60_000;
const DEFAULT_MCX_SYMBOLS = ['GOLD', 'SILVER', 'NATURALGAS', 'CRUDEOIL', 'GOLDM', 'SILVERM', 'NATURALGASM', 'CRUDEOILM'];

const log = (...args) => console.log(new Date().toISOString(), ...args);

const requestedMcx = process.env.MCX_SYMBOLS == null
  ? new Set(DEFAULT_MCX_SYMBOLS)
  : new Set(process.env.MCX_SYMBOLS.split(',').map(symbol => symbol.trim().toUpperCase()).filter(Boolean));
const unknownMcx = [...requestedMcx].filter(symbol => !DEFAULT_MCX_SYMBOLS.includes(symbol));
if (unknownMcx.length) log(`mcx: ignoring unknown MCX_SYMBOLS: ${unknownMcx.join(',')}`);
for (const symbol of unknownMcx) requestedMcx.delete(symbol);
const universe = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/underlyings.json'), 'utf8')).underlyings
  .filter(u => u && typeof u.symbol === 'string' && u.lot > 0)
  .filter(u => (u.exchange ?? u.exch) !== 'MCX' || requestedMcx.has(u.symbol.toUpperCase()));
const bySymbol = new Map(universe.map(u => [u.symbol, u]));
const isMcxUnderlying = underlying => (underlying?.exchange ?? underlying?.exch) === 'MCX';
// `--recorded` (npm run dev:recorded / start:recorded) and `--archive` (npm run dev:archive) are shortcuts for MF_PROVIDER.
const flagged = ['recorded', 'archive'].find(id => process.argv.includes(`--${id}`));
const provider = createProvider(universe, flagged);
{
  const expiresAt = provider.health?.()?.tokenExpiresAt ?? null;
  const left = hoursLeft(expiresAt);
  if (left != null) log(`dhan: access token valid for ${left}h${left <= 6 ? ' — regenerate before the next market open' : ''}`);
}
const now = () => (provider.now ? provider.now() : Date.now());
const SCAN_DIR = path.join(DATA_DIR, provider.id);
const ARCHIVE_ROOT = path.join(DATA_DIR, 'archives');
const BOOTED_AT = Date.now();

// ── Collector ─────────────────────────────────────────────────────────────

/** Expiries are read once a session: they change only when a contract lists or expires. */
const ladderCache = { session: '', bySymbol: new Map() };
const state = { ready: false, building: false, latestJson: null, latest: null, lastBuild: null, lastError: null, warmingUp: false, passMs: [] };
// BOOT HYDRATION (owner 2026-11-30 "esa hona hi nahi chahiye" — a first-minute
// visitor must never see an empty board): the first live build after a restart
// can take minutes (option-chain warm-up, boot backfill 429 rests). Until it
// lands, serve the newest stored snapshot — even a previous session's — with a
// warmingUp flag; the client's behind-chip already labels it.
try {
  // Hydration picks the RICHER of latest.json / latest-prev.json (owner
  // 2026-12-01: a partial mid-open build once left an 8-series latest.json and
  // a later boot hydrated that junk over the good 231-series snapshot).
  const readSnap = name => {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(SCAN_DIR, name), 'utf8'));
      return Array.isArray(j.series) && j.series.length && j.date ? j : null;
    } catch { return null; }
  };
  const candidates = [readSnap('latest.json'), readSnap('latest-prev.json')].filter(Boolean);
  const hydrateJson = candidates.sort((a, b) => b.series.length - a.series.length)[0];
  if (hydrateJson) {
    const ageDays = (Date.now() - Date.parse(`${hydrateJson.date}T15:40:00+05:30`)) / 86_400_000;
    if (ageDays <= 4) {
      state.latestJson = JSON.stringify(hydrateJson);
      state.latest = { at: hydrateJson.t, count: hydrateJson.series.length };
      state.warmingUp = true;
      log(`boot hydrated market snapshot from ${hydrateJson.date} (${hydrateJson.series.length} series) — first live build will replace it`);
    }
  }
} catch { /* no stored snapshot — first ever boot */ }
// Near-chain PCR deltas for momentum early-card filtering, isolated to each session.
const pcrHistory = createPcrHistory(100);
const alertState = new Map();
const alertDigestState = createAlertDigestState();
// ORB scanner (P1): one scan per day slot, cached for /api/orb between builds.
const orbState = { session: null, sent: new Set(), last: null };
// Dhan's token dies 24h after issue; one reminder per level per session.
const tokenWatch = { sentFor: null };
// Daily futures-history refresh (bhavcopy → capture fold → stats), after 19:30 IST.
const historyState = { lastRun: null, running: false };
const ORB_SECTORS = sectorMapFromUnderlyings(universe);
const journalMinuteIndexes = new Map();
let previousOiSessionDate = null;
let previousOiBaseline = new Map();
const persistedFullChainCaptures = new Set();

const hhmmOf = at => { const p = marketParts(at); return `${String(Math.floor(p.minuteOfDay / 60)).padStart(2, '0')}${String(p.minuteOfDay % 60).padStart(2, '0')}`; };

/** Today's stored minutes, ascending, as [HHMM, epoch ms]: an index beside them, not a read of every file. */
function readMinutes(date) {
  try { return JSON.parse(fs.readFileSync(path.join(SCAN_DIR, date, 'index.json'), 'utf8')); } catch { return []; }
}
function storeMinute(date, at, json) {
  const dir = path.join(SCAN_DIR, date);
  fs.mkdirSync(dir, { recursive: true });
  const hhmm = hhmmOf(at);
  fs.writeFileSync(path.join(dir, `${hhmm}.json`), json);
  const minutes = readMinutes(date).filter(entry => entry[0] !== hhmm);
  minutes.push([hhmm, at]);
  minutes.sort((a, b) => a[1] - b[1]);
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(minutes));
  return minutes;
}

function persistProviderFullChains() {
  if (typeof provider.fullChainSnapshots !== 'function') return 0;
  const pending = provider.fullChainSnapshots().filter(snapshot =>
    isFullOptionChainSnapshot(snapshot, snapshot?.symbol, snapshot?.session)
      && !persistedFullChainCaptures.has(`${snapshot.session}:${snapshot.symbol}:${snapshot.capturedAt}`));
  if (!pending.length) return 0;
  try {
    const written = persistFullOptionChainSnapshots(SCAN_DIR, pending);
    for (const snapshot of pending) persistedFullChainCaptures.add(`${snapshot.session}:${snapshot.symbol}:${snapshot.capturedAt}`);
    // Once on disk, drop them from RAM — the timestamp-keyed Map otherwise
    // grows all session and OOMs the API. Keys match the provider's Map.
    provider.drainFullChainSnapshots?.(pending.map(snapshot => `${snapshot.symbol}:${snapshot.capturedAt}`));
    return written;
  } catch (error) {
    log('full-chain snapshot persistence failed:', String(error?.message || error));
    return 0;
  }
}

/** Read captured minutes from the existing raw index, falling back to the verified archive. */
async function readJournalMinute(date, hhmm) {
  let available = journalMinuteIndexes.get(date);
  if (!available) {
    const index = readMinutes(date);
    available = new Set((Array.isArray(index) ? index : []).map(entry => String(entry?.[0] ?? '').padStart(4, '0')));
    journalMinuteIndexes.set(date, available);
  }
  if (available.has(hhmm)) {
    try { return JSON.parse(fs.readFileSync(path.join(SCAN_DIR, date, `${hhmm}.json`), 'utf8')); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
  // Archived dates are deliberately NOT read here: one day's archive expands
  // to a ~400 MB JSON payload, and resolving a whole session through it OOMs
  // the API. The normal pass always runs at 15:40 while the raw minutes still
  // exist; a missed day is backfilled offline (see docs/JOURNAL_ARCHIVE.md).
  return null;
}

/**
 * The ORB scan for a market file: opening range + breakout state per symbol
 * from the persisted futures snapshots, gated by the morning's leading
 * sectors. Pure model, disk reads only — no new subscriptions or timers.
 */
function computeOrb(at, file) {
  const session = file?.date ?? getLatestTradingSessionDate(new Date(at));
  const scan = orbScan({
    session,
    now: at,
    series: file?.series ?? [],
    sectors: ORB_SECTORS,
    readSnapshot: symbol => {
      try { return readFutures(SCAN_DIR, session, symbol); } catch { return null; }
    },
  });
  orbState.last = scan;
  return scan;
}

// Daily history refresh chain (bhavcopy -> capture -> futures stats -> today-backfill).
// Shared so BOTH the live build loop and the post-close fast path can run it — the fast
// path returns before the in-build block, which is why tonight's backfill never fired.
function startHistoryRefreshChain(at) {
  // Persist the day marker BEFORE running: the refresh chain's today-backfill
  // is an in-process REST crawl that OOM-crashed the server at every boot
  // (2026-12-01 evening loop — the in-memory lastRun was forgotten at each
  // restart, so every boot re-crawled all symbols and died again). A claimed
  // but failed day is accepted; the next evening's window retries it.
  try {
    const marker = path.join(DATA_DIR, 'history-refresh-state.json');
    if (!historyState.lastRun) {
      try { historyState.lastRun = JSON.parse(fs.readFileSync(marker, 'utf8')).lastRun; } catch { historyState.lastRun = null; }
    }
    if (historyState.running || !historyRefreshDue(at, historyState.lastRun)) return false;
    historyState.running = true;
    historyState.lastRun = istParts(at).date;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ lastRun: historyState.lastRun, claimedAt: new Date().toISOString() }));
  } catch { /* marker is best-effort; the in-memory gate still applies */ }
  log('history refresh starting (bhavcopy -> capture -> futures stats -> today-backfill)');
  void runHistoryRefresh({
    root: ROOT,
    at,
    log,
    run: (script, args) => new Promise(resolve => {
      const child = spawn(process.execPath, ['--max-old-space-size=6144', path.join(ROOT, script), ...args], { cwd: ROOT, stdio: 'ignore' });
      child.on('exit', code => resolve(code ?? -1));
      child.on('error', () => resolve(-1));
    }),
    todayBackfill: () => historyRefreshTodayBackfill(at),
  })
    .then(result => log(formatHistoryRefreshSummary(result.results)))
    .catch(error => log('history refresh failed:', String(error?.message || error)))
    .finally(() => { historyState.running = false; });
  return true;
}

// Duplicate-content guard (2026-11-25 owner report: same SL/TGT and EOD-watchlist
// messages repeating across restarts and days). One Set of content hashes per day:
// an identical body sent again the same day is dropped, whichever path produced it.
// Persisted so an evening restart cannot replay the day's messages either.
const sentMessageHashPath = path.join(DATA_DIR, 'telegram-sent-hashes.json');
const dayKeyFor = at => new Date(at).toISOString().slice(0, 10);
let sentHashes = (() => {
  try {
    const parsed = JSON.parse(fs.readFileSync(sentMessageHashPath, 'utf8'));
    if (parsed?.dayKey === dayKeyFor(Date.now()) && Array.isArray(parsed.hashes)) return new Set(parsed.hashes);
  } catch { /* fresh day or first boot */ }
  return new Set();
})();
function contentSeen(text) {
  const hash = crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
  if (sentHashes.has(hash)) return true;
  sentHashes.add(hash);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(sentMessageHashPath, JSON.stringify({ dayKey: dayKeyFor(Date.now()), hashes: [...sentHashes].slice(-500) }));
  } catch { /* guard must never break sending */ }
  return false;
}

async function sendOwnerAndSubscribers(text, { parseMode } = {}) {
  if (contentSeen(text)) { log('telegram duplicate suppressed:', text.slice(0, 60).replace(/\n/g, ' ')); return { sent: false, duplicate: true }; }
  let sent = false;
  const ownerOptions = parseMode ? { parseMode } : undefined;
  try { sent = (await sendTelegram(`${text}\n\n${OWNER_DISCLAIMER}`, ownerOptions)).sent === true; }
  catch (error) { log('telegram owner message failed:', String(error?.message || error)); }
  const ownerId = process.env.TELEGRAM_CHAT_ID == null ? null : String(process.env.TELEGRAM_CHAT_ID);
  for (const chatId of activeChatIds(loadSubscribers(SUBSCRIBERS_PATH))) {
    if (String(chatId) === ownerId) continue;
    await new Promise(resolve => setTimeout(resolve, 30));
    try {
      const result = await sendTelegram(`${text}\n\n${BROADCAST_FOOTER}`, { chatId, ...(parseMode ? { parseMode } : {}) });
      sent ||= result.sent === true;
    } catch (error) {
      log(`telegram subscriber message ${chatId} failed:`, String(error?.message || error));
    }
  }
  return { sent };
}

// Level-hit alerts: each OPEN card's live premium is checked on every market rebuild;
// SL / TGT1 / TGT2 crossings fire exactly once per card+level per session. The fired
// set is PERSISTED (owner 2026-11-27: "dont send in loop") — the day had 5+ restarts
// and every restart wiped the in-memory set, re-firing the same hits with a slightly
// different premium (which also slipped past the content-hash dedupe).
const levelHitsFiredPath = path.join(DATA_DIR, 'level-hits-fired.json');
let levelHitsDayKey = dayKeyFor(Date.now());
const levelHitsFired = (() => {
  try {
    const saved = JSON.parse(fs.readFileSync(levelHitsFiredPath, 'utf8'));
    if (saved?.dayKey === dayKeyFor(Date.now()) && Array.isArray(saved.keys)) return new Set(saved.keys);
  } catch { /* new day or first boot */ }
  return new Set();
})();
function persistLevelHit(fireKey) {
  levelHitsFired.add(fireKey);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(levelHitsFiredPath, JSON.stringify({ dayKey: dayKeyFor(Date.now()), keys: [...levelHitsFired].slice(-800) }));
  } catch { /* persistence must never break sending */ }
}
// Live provisional outcome pass (owner 2026-11-30: "cards generate hote hi uska
// status ya live price update nahi hota") — the journal only grades AFTER close
// (`skipped: before close`), so a session-time SL/TGT1 hit never showed on the
// card. Each build pass re-runs the SAME journal resolver over today's captured
// minutes and writes a provisional outcome the close-time journal then re-grades
// with full follow-through. Minute files are parsed once and cached.
const liveMinuteCache = new Map();
let liveMinuteCacheDate = null;
async function updateLiveOutcomes(session, at = Date.now()) {
  const obsPath = path.join(DATA_DIR, 'observations.json');
  const cards = loadObservations(obsPath);
  const cutoff = new Date(at - 6 * 86400_000).toISOString().slice(0, 10);
  const open = cards.filter(c => c.date >= cutoff && c.date <= session
    && !c.levelsFlagged
    && (!c.outcome || c.outcome.provisional || c.outcome.status === 'open'));
  if (!open.length) return;
  if (liveMinuteCacheDate !== session) { liveMinuteCache.clear(); liveMinuteCacheDate = session; }
  const minutes = readMinutes(session) ?? [];
  const snapshots = [];
  for (const entry of minutes) {
    const hhmm = String(entry?.[0] ?? '').padStart(4, '0');
    if (!liveMinuteCache.has(hhmm)) {
      try { liveMinuteCache.set(hhmm, await readJournalMinute(session, hhmm)); }
      catch { liveMinuteCache.set(hhmm, null); }
    }
    const snapshot = liveMinuteCache.get(hhmm);
    if (snapshot) snapshots.push(snapshot);
  }
  let changed = false;
  for (const card of open) {
    if (card.outcome && !card.outcome.provisional && card.outcome.status !== 'open') continue;
    const result = resolveCard(card, snapshots);
    if (result && ['sl', 'tgt1', 'tgt2'].includes(result.status)) {
      card.outcome = { ...result, provisional: true };
      changed = true;
      log(`live outcome: ${card.symbol} ${card.strike}${card.side} → ${result.status}`);
    }
  }
  // CTE is advisory futures context only. Full v3.2.2 engine on disk data
  // (6 sessions + daily closes) — never touches the journal outcome or the
  // card's entry/SL/target prices. Applies to OPEN cards of the last 6
  // sessions (owner 2026-12-01: "applied on all open cards … future cards too").
  const cteFlipAlerts = [];
  const pendingCteFlipKeys = new Set();
  const cutoffDate = new Date(at - 6 * 86400_000).toISOString().slice(0, 10);
  for (const card of open) {
    if (card.date < cutoffDate || card.date > session || (card.outcome && !card.outcome.provisional && card.outcome.status !== 'open')) continue;
    const cte = cteFullForCard(SCAN_DIR, process.cwd(), { symbol: card.symbol, session: card.date, bias: card.bias, now: at });
    if (recordCtePath(card, cte, at)) changed = true;
    // IV-RANK chip (spec docs/IV_RANK_HORIZON_SPEC.md S2) — advisory only.
    try { card.ivRank = ivRankForCard(SCAN_DIR, card.date, card.symbol); } catch { /* leave stale */ }
    if (isMarketSessionTime(at, 'NSE')) {
      const firedKeys = pendingCteFlipKeys.size ? new Set([...levelHitsFired, ...pendingCteFlipKeys]) : levelHitsFired;
      const flip = flipDue(card, { now: at, firedKeys });
      if (flip.due) {
        pendingCteFlipKeys.add(flip.fireKey);
        cteFlipAlerts.push({ card, fireKey: flip.fireKey, message: flip.message });
      }
    }
  }
  if (changed) saveObservations(obsPath, cards);
  for (const alert of cteFlipAlerts) {
    persistLevelHit(alert.fireKey);
    const ownerChatId = process.env.TELEGRAM_CHAT_ID == null ? null : String(process.env.TELEGRAM_CHAT_ID);
    if (!ownerChatId) {
      log(`cte flip advisory skipped for ${alert.card.id}: owner chat is not configured`);
      continue;
    }
    try {
      const result = await sendTelegram(alert.message, { chatId: ownerChatId });
      if (!result?.sent) log(`cte flip advisory for ${alert.card.id} not sent (${result?.reason ?? 'unknown'})`);
    } catch (error) {
      log(`cte flip advisory for ${alert.card.id} failed:`, String(error?.message || error));
    }
  }
}

async function checkLevelHits(session, at) {
  // Alerts are a market-hours feature: after close the LTP freezes and a restart
  // clears the fired-set — without this guard every refixed level re-fires at night.
  // Session guard is PER-CARD (owner 2026-11-27 edge case #1): NSE cards
  // alert only in the NSE session (the 21:10 frozen-premium bug), MCX cards
  // only during the MCX session (09:00-23:30) — otherwise MCX option cards
  // could never alert at all.
  const nseSessionOpen = isMarketSessionTime(at, 'NSE');
  const mcxSessionOpen = isMarketSessionTime(at, 'MCX');
  try {
    const store = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'observations.json'), 'utf8'));
    const cards = (store.cards ?? []).filter(c => c.date === session && (!c.outcome || c.outcome.status === 'open'));
    const ist = new Date(at + 330 * 60_000).toTimeString().slice(0, 5);
    for (const card of cards) {
      const cardSessionOpen = card.exchange === 'MCX' ? mcxSessionOpen : nseSessionOpen;
      if (!cardSessionOpen) continue;
      if (typeof card.expiry !== 'string' || !Number.isFinite(card.entry)) continue;
      const optionKey = `${card.symbol}|${card.strike}|${card.side}|${card.expiry}`;
      const ltp = provider.ticksFor?.({ symbols: [], options: [{ symbol: card.symbol, strike: card.strike, side: card.side, expiry: card.expiry }] })?.options?.[optionKey]?.ltp;
      if (!Number.isFinite(ltp)) continue;
      for (const [key, label, icon] of [['sl', 'SL HIT', '🔻'], ['tgt1', 'TGT1 HIT', '🎯'], ['tgt2', 'TGT2 HIT', '🏁']]) {
        const fireKey = `${card.id}|${key}`;
        if (levelHitsFired.has(fireKey)) continue;
        const hit = key === 'sl' ? ltp <= card.sl : ltp >= card[key];
        if (!Number.isFinite(card[key]) || !hit) continue;
        persistLevelHit(fireKey);
        await sendOwnerAndSubscribers(
          `${icon} <b>${label}</b> — ${card.symbol} ${card.strike}${card.side}\nPremium ₹${ltp.toFixed(2)} · level ₹${Number(card[key]).toFixed(2)} · entry ₹${Number(card.entry).toFixed(2)} · ${ist} IST`,
          { parseMode: 'HTML' }
        );
      }
    }
  } catch (error) { log('level-hit check failed:', String(error?.message || error)); }
}

/** The newest stored minute snapshot for a session, or null when nothing was captured. */
function lastStoredMinuteFile(session) {
  const dir = path.join(SCAN_DIR, session);
  let index;
  try { index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8')); }
  catch { return null; }
  if (!Array.isArray(index) || !index.length) return null;
  const [hhmm, at] = index[index.length - 1];
  try {
    const json = fs.readFileSync(path.join(dir, `${hhmm}.json`), 'utf8');
    const file = JSON.parse(json);
    return { file, json, at, count: Array.isArray(file.series) ? file.series.length : 0 };
  } catch { return null; }
}

/** Reuse the prior session's captured closing OI when the current row lacks prevOi. */
async function previousSessionOiBaseline(sessionDate) {
  if (previousOiSessionDate === sessionDate) return previousOiBaseline;
  const sessionNoon = Date.parse(`${sessionDate}T12:00:00+05:30`);
  if (!Number.isFinite(sessionNoon)) return new Map();
  const previousDate = marketParts(getPreviousTradingDay(1, new Date(sessionNoon))).dateKey;
  const isClosingCapture = snapshot => {
    if (!Number.isFinite(snapshot?.t)) return false;
    const parts = marketParts(snapshot.t);
    const close = marketCloseMinuteFor(snapshot.t);
    return parts.dateKey === previousDate && parts.minuteOfDay >= close - 5 && parts.minuteOfDay <= close;
  };
  const stored = lastStoredMinuteFile(previousDate)?.file ?? null;
  let snapshot = isClosingCapture(stored) ? stored : null;
  if (!snapshot) {
    const previousNoon = Date.parse(`${previousDate}T12:00:00+05:30`);
    const closeMinute = Number.isFinite(previousNoon) ? marketCloseMinuteFor(previousNoon) : 15 * 60 + 40;
    for (let minute = closeMinute; minute >= Math.max(9 * 60 + 15, closeMinute - 5); minute--) {
      const hhmm = `${String(Math.floor(minute / 60)).padStart(2, '0')}${String(minute % 60).padStart(2, '0')}`;
      try {
        const candidate = await readJournalMinute(previousDate, hhmm);
        if (isClosingCapture(candidate) && Array.isArray(candidate.series)) { snapshot = candidate; break; }
      } catch (error) {
        log(`previous OI snapshot read failed for ${previousDate}: ${String(error?.message || error)}`);
        return new Map();
      }
    }
  }
  if (!snapshot) return new Map();
  previousOiBaseline = capturePreviousOiBaseline(snapshot);
  previousOiSessionDate = sessionDate;
  return previousOiBaseline;
}

export function encodeMcxFutureSeries(underlying, futures, liveTick, at, session) {
  const near = (Array.isArray(futures?.months) ? futures.months : [])
    .filter(month => typeof month?.date === 'string' && month.date >= session)
    .sort((a, b) => a.date.localeCompare(b.date))[0];
  if (!near) return null;
  const candles = (Array.isArray(near.candles) ? near.candles : [])
    .filter(candle => Number.isSafeInteger(candle?.at) && Number.isFinite(candle?.close) && candle.close > 0)
    .sort((a, b) => a.at - b.at);
  const last = candles.at(-1);
  const liveLtp = Number(liveTick?.ltp);
  const spot = Number.isFinite(liveLtp) && liveLtp > 0 ? liveLtp : last?.close;
  if (!Number.isFinite(spot) || spot <= 0) return null;
  const previousClose = Number(near.prevClose ?? last?.prevClose);
  const quoteAt = Number.isSafeInteger(liveTick?.at) ? liveTick.at : last?.at;
  const encoded = encodeSeries(underlying, {
    spot,
    prevClose: Number.isFinite(previousClose) && previousClose > 0 ? previousClose : null,
    expiry: near.date,
    at: quoteAt,
    strikes: [],
  }, at);
  return encoded ? {
    ...encoded,
    exchange: 'MCX',
    segment: 'MCX_COMM',
    securityId: near.securityId ?? underlying.securityId ?? null,
    instrument: near.instrument ?? 'FUTCOM',
  } : null;
}

async function build() {
  // Pass watchdog (2026-12-30): yesterday a pass hung 13.9h on a provider call
  // and `state.building` wedged shut — no build ran, so no minute files were
  // written (the chart gaps the owner saw). A stale lock older than the
  // deadline is force-opened so the minute writer can never be blocked for
  // more than one deadline period.
  const BUILD_DEADLINE_MS = Number(process.env.BUILD_HARD_DEADLINE_MS ?? 600_000);
  if (state.building) {
    if (state.buildingSince && Date.now() - state.buildingSince > BUILD_DEADLINE_MS) {
      log(`build watchdog: previous pass held the lock ${Math.round((Date.now() - state.buildingSince) / 1000)}s (> ${BUILD_DEADLINE_MS / 1000}s deadline) — forcing the lock open`);
      state.building = false;
    } else return;
  }
  state.building = true;
  state.buildingSince = Date.now();
  const started = Date.now();
  const clock = now();
  const nseOpen = provider.alwaysLive || isMarketSessionTime(clock, 'NSE');
  const mcxOpen = provider.id === 'dhan' && isMarketSessionTime(clock, 'MCX');
  const mcxSessionInfo = sessionFor('MCX', clock);
  const mcxSessionDate = mcxSessionInfo.dateKey;
  const mcxAfterClose = provider.id === 'dhan'
    && isTradingDay(clock, 'MCX')
    && marketParts(clock).minuteOfDay > mcxSessionInfo.closeMinute;
  const nseSessionDate = getLatestTradingSessionDate(new Date(clock));
  const session = !nseOpen && (mcxOpen || mcxAfterClose) ? mcxSessionDate : nseSessionDate;
  pcrHistory.resetForSession(session);
  // Fired-set clears ONLY on a calendar-day change (owner 2026-11-27 loop fix):
  // the old unconditional clear() ran on EVERY build pass and wiped the
  // persisted set seconds after boot — SL/TGT alerts re-fired forever.
  const firedToday = dayKeyFor(clock);
  if (levelHitsDayKey !== firedToday) {
    levelHitsDayKey = firedToday;
    levelHitsFired.clear();
    try { fs.writeFileSync(levelHitsFiredPath, JSON.stringify({ dayKey: firedToday, keys: [] })); } catch { /* best-effort */ }
  }
  // Post-close fast path: the market is shut and nothing is moving — serve the
  // session's last built snapshot (the real closing state, written by every
  // successful build) instead of crawling 215 chains through the paced REST
  // fallback. A fresh session day starts empty and builds live.
  if (!provider.alwaysLive && !nseOpen && !mcxOpen) {
    const stored = storedSessionSnapshot(SCAN_DIR, session);
    if (stored) {
      state.latest = stored.file;
      state.latestJson = stored.json;
      state.lastBuild = { at: stored.at, ms: Date.now() - started, series: stored.count, failed: 0, failedSymbols: [], firstError: null };
      state.lastError = null;
      log(`market file: ${stored.count} series (stored session snapshot — market closed), 0 failed, ${Date.now() - started} ms`);
      // The journal's gate is 15:40 — by then this fast path owns every build,
      // so the pass must run here too or outcomes never resolve at all.
      void runJournal({
        obsPath: path.join(DATA_DIR, 'observations.json'),
        readMinute: readJournalMinute,
        now: clock,
        log,
        send: process.env.TELEGRAM_BOT_TOKEN ? sendOwnerAndSubscribers : undefined,
      }).catch(error => log('journal failed:', String(error?.message || error)));
      if (mcxAfterClose) queueClosedSessionArchives(session, clock);
      state.building = false;
      // The post-close fast path returns before the in-build history-refresh block,
      // so the chain is triggered here too — this is what runs tonight-backfill.
      startHistoryRefreshChain(clock);
      return;
    }
  }
  if (ladderCache.session !== session) { ladderCache.session = session; ladderCache.bySymbol.clear(); }
  const activeUniverse = universe.filter(underlying => {
    if (isMcxUnderlying(underlying)) return mcxOpen;
    return nseOpen;
  });
  const buildUniverse = activeUniverse.length ? activeUniverse : universe.filter(underlying => !isMcxUnderlying(underlying));
  const carriedMarket = mcxOpen && !nseOpen ? lastStoredMinuteFile(session)?.file : null;
  const carriedSeries = (carriedMarket?.series ?? []).filter(row => !isMcxUnderlying(bySymbol.get(row.s)));
  const carriedLadders = carriedMarket?.ladders ?? {};
  const series = [];
  const ladders = {};
  const failed = [];
  let firstError = null;
  let nextChainFailures = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < buildUniverse.length) {
      const u = buildUniverse[cursor++];
      try {
        if (isMcxUnderlying(u)) {
          const futures = await futuresFor(u.symbol, session);
          // C6 (owner-approved): liquid MCX options (GOLD/SILVER) capture an
          // option chain like NSE — the S1 master parse fills the held
          // expiries/strikeMap, so provider.optionChain just works. Symbols
          // with no liquid chain fall back to the futures-direct series.
          // Chains only where MCX options are genuinely liquid (owner 2026-11-30:
          // GOLD/SILVER/NATURALGAS/CRUDEOIL). Minis have listed options but thin
          // OI — their cards stay futures-direct instead of starving the WS leg budget.
          const mcxOptionSymbols = (process.env.MCX_OPTION_SYMBOLS ?? 'GOLD,SILVER,NATURALGAS,CRUDEOIL').split(',').map(x => x.trim());
          let encoded = null;
          if (mcxOptionSymbols.includes(u.symbol)) {
            try {
              const ladder = ladderCache.bySymbol.get(u.symbol) ?? await provider.expiries(u);
              if (ladder.length) ladderCache.bySymbol.set(u.symbol, ladder);
              const expiry = ladder.find(e => e >= session);
              if (expiry) {
                const chain = await provider.optionChain(u, expiry);
                if (chain?.spot > 0 && Array.isArray(chain.strikes) && chain.strikes.length >= 6) {
                  encoded = encodeSeries(u, { ...chain, expiry: chain.expiry || expiry }, now(), null);
                  if (encoded) encoded.exchange = 'MCX';
                }
              }
            } catch (error) {
              log(`mcx option chain ${u.symbol}: ${String(error?.message || error)}`);
            }
          }
          if (!encoded) {
            const liveTick = provider.ticksFor?.({ symbols: [u.symbol] })?.futures?.[u.symbol] ?? null;
            encoded = encodeMcxFutureSeries(u, futures, liveTick, now(), session);
            ladders[u.symbol] = (futures?.months ?? []).filter(month => month.date >= session).slice(0, 1).map(month => month.date);
          }
          if (encoded) series.push(encoded); else failed.push(u.symbol);
          continue;
        }
        let ladder = ladderCache.bySymbol.get(u.symbol);
        if (!ladder) {
          ladder = await provider.expiries(u);
          if (ladder.length) ladderCache.bySymbol.set(u.symbol, ladder);
        }
        const live = filterLiveExpiries(ladder, clock);
        ladders[u.symbol] = live;
        if (!live[0]) continue;
        const chain = await provider.optionChain(u, live[0]);
        // December block: the next expiry rides along when captured. A next
        // chain that fails must NOT fail the symbol — near chain wins, the
        // series just omits `next` this build.
        let nextChain = null;
        if (live[1]) {
          try {
            const candidate = await provider.optionChain(u, live[1]);
            if (candidate?.spot > 0 && Array.isArray(candidate.strikes) && candidate.strikes.length) {
              nextChain = { ...candidate, expiry: candidate.expiry || live[1] };
            }
          } catch {
            nextChainFailures += 1;
          }
        }
        const encoded = encodeSeries(u, { ...chain, expiry: chain.expiry || live[0] }, now(), nextChain);
        if (encoded) series.push(encoded); else failed.push(u.symbol);
      } catch (error) {
        failed.push(u.symbol);
        firstError ??= String(error?.message || error);
      }
    }
  };
  try {
    const crawlT0 = Date.now();
    await Promise.all(Array.from({ length: WORKERS }, worker));
    const crawlMs = Date.now() - crawlT0;
    const persistT0 = Date.now();
    const fullChainsWritten = persistProviderFullChains();
    const persistMs = Date.now() - persistT0;
    if (fullChainsWritten) log(`full-chain snapshots: ${fullChainsWritten} persisted, ${provider.fullChainSnapshotCount?.() ?? '?'} retained in RAM`);
    const capturedSeries = mcxOpen && !nseOpen ? [...carriedSeries, ...series] : series;
    const capturedLadders = mcxOpen && !nseOpen ? { ...carriedLadders, ...ladders } : ladders;
    if (!capturedSeries.length) throw new Error(firstError ? `No underlying answered: ${firstError}` : 'No underlying answered.');
    if (nextChainFailures) log(`next-expiry chains unavailable for ${nextChainFailures} symbol(s) this build — near-only series kept`);
    const at = now();
    const sorted = capturedSeries.sort((a, b) => a.s.localeCompare(b.s));
    const rawFile = marketFile({ at, date: session, series: sorted, minutes: [], ladders: capturedLadders });
    const oiT0 = Date.now();
    let previousOi = new Map();
    if (nseOpen) {
      try { previousOi = await previousSessionOiBaseline(session); }
      catch (error) { log(`previous OI baseline unavailable for ${session}: ${String(error?.message || error)}`); }
    }
    const oiMs = Date.now() - oiT0;
    // Stage timings (owner 2026-12-30 "pass 45-70s kyu"): one line per pass so
    // the slow-stretch evidence names its stage instead of a guess. Set
    // BUILD_STAGE_TIMINGS=off to silence.
    if (process.env.BUILD_STAGE_TIMINGS !== 'off') {
      log(`build stages: crawl ${crawlMs}ms (${capturedSeries.length} series, ${failed.length} failed), persist ${persistMs}ms, oi-baseline ${oiMs}ms, total ${Date.now() - started}ms`);
    }
    const enriched = nseOpen ? fillMissingPrevOi(rawFile, previousOi) : { market: rawFile, filled: 0 };
    if (enriched.filled) log(`OI baseline: restored ${enriched.filled} captured contract row(s) from the previous session`);
    if (nseOpen) pcrHistory.record(enriched.market.series, at);
    // Only a reading taken in session is a minute the windows can measure from.
    const minutes = isMarketSessionTime(at, 'NSE') || (provider.id === 'dhan' && isMarketSessionTime(at, 'MCX'))
      ? storeMinute(session, at, JSON.stringify(enriched.market))
      : readMinutes(session);
    const file = { ...enriched.market, minutes };
    // Hydration-guard pre-check (2026-12-11 morning wedge): the 08-Dec guard
    // only protected the DISK snapshot — state.latest was already swapped, so
    // /api/market served the degraded 8-series build for a full pass. Compute
    // the hold FIRST and skip the in-memory swap too.
    const minSeriesPre = Number(process.env.BUILD_MIN_SERIES ?? 100);
    const hydratedNow = (() => { try { return (JSON.parse(state.latestJson).series ?? []).length; } catch { return 0; } })();
    const hydrationHold = file.series?.length < minSeriesPre && hydratedNow > (file.series?.length ?? 0);
    if (!hydrationHold) state.latest = file;
    if (nseOpen) checkLevelHits(session, at)?.catch?.(() => {});
    if (nseOpen) void updateLiveOutcomes(session, at)?.catch?.(error => log('live outcome pass failed:', String(error?.message || error)));
    if (!hydrationHold) state.latestJson = JSON.stringify(file); else log(`hydration guard: degraded ${file.series?.length}-series build held — kept hydrated ${hydratedNow}`);
    fs.mkdirSync(SCAN_DIR, { recursive: true });
    // Rotate before overwriting (owner 2026-12-01: a partial 8-series build once
    // overwrote the good 231-series snapshot and a later boot hydrated the junk).
    try {
      const prev = path.join(SCAN_DIR, 'latest.json');
      if (fs.existsSync(prev)) fs.copyFileSync(prev, path.join(SCAN_DIR, 'latest-prev.json'));
    } catch { /* rotation is best-effort */ }
    // Hydration guard (owner 2026-12-08 "8-series wedge"): a live build with
    // far fewer series than the hydrated snapshot must NOT replace it — that
    // degraded pass poisoned the board into 8-series for the whole morning.
    // Keep serving hydration and let the next pass retry.
    const MIN_SERIES_TO_PUBLISH = Number(process.env.BUILD_MIN_SERIES ?? 100);
    const hydratedCount = (() => { try { const h = JSON.parse(fs.readFileSync(path.join(SCAN_DIR, 'latest.json'), 'utf8')); return (h.series ?? []).length; } catch { return 0; } })();
    if (capturedSeries.length < MIN_SERIES_TO_PUBLISH && hydratedCount > capturedSeries.length) {
      state.lastBuild = { at, ms: Date.now() - started, series: capturedSeries.length, failed: failed.length, failedSymbols: failed.slice(0, 20), firstError: firstError ?? `hydration guard: ${capturedSeries.length} series < ${MIN_SERIES_TO_PUBLISH} (kept hydrated ${hydratedCount})` };
      state.passMs.push(state.lastBuild.ms);
      if (state.passMs.length > 20) state.passMs.shift();
      log(`market build HELD by hydration guard: ${capturedSeries.length} series < ${MIN_SERIES_TO_PUBLISH} (hydrated ${hydratedCount} kept) — next pass retries`);
    } else {
    fs.writeFileSync(path.join(SCAN_DIR, 'latest.json'), state.latestJson);
    if (!mcxOpen) queueClosedSessionArchives(session, at);
    state.lastBuild = { at, ms: Date.now() - started, series: capturedSeries.length, failed: failed.length, failedSymbols: failed.slice(0, 20), firstError };
    state.lastError = null;
    state.warmingUp = false;
    log(`market file: ${capturedSeries.length} series, ${failed.length} failed, ${Date.now() - started} ms${firstError ? ` (first error: ${firstError})` : ''}`);
    }
    if (nseOpen && process.env.TELEGRAM_BOT_TOKEN && isTradingDay(at)) {
      const gapDate = gapOpenDue(at, alertDigestState.gapOpenDay ?? null);
      if (gapDate) {
        alertDigestState.gapOpenDay = gapDate;
        const gapMessage = gapOpenMessage(file, gapDate);
        if (gapMessage) void sendOwnerAndSubscribers(gapMessage, { parseMode: 'HTML' }).catch(error => log('gap-open message failed:', String(error?.message || error)));
      }
    }
    if (nseOpen) {
      try {
        const subscriberState = process.env.TELEGRAM_BOT_TOKEN ? loadSubscribers(SUBSCRIBERS_PATH) : { subscribers: [], offset: 0 };
        const broadcastChatIds = activeChatIds(subscriberState);
        const fired = await runAlerts(file, {
          rulesPath: path.join(DATA_DIR, 'alerts.json'),
          state: alertState,
          digestState: alertDigestState,
          now: at,
          log,
          broadcastChatIds,
          subscriberEntries: subscriberState.subscribers,
          vix: typeof provider.vixQuote === 'function' ? await provider.vixQuote() : null,
        });
        if (fired.length) log(`alerts fired: ${fired.length}`);
      } catch (error) {
        log('alerts failed:', String(error?.message || error));
      }
    }
    // ORB pushes: one at 09:35 and one at 10:05 IST, day-keyed. Evaluation rides
    // this build loop — no extra timer, no extra subscriptions.
    if (nseOpen && process.env.TELEGRAM_BOT_TOKEN && file?.series?.length) {
      if (orbState.session !== session) { orbState.session = session; orbState.sent = new Set(); }
      const slot = orbSlotDue(at, orbState.sent);
      if (slot) {
        try {
          const scan = computeOrb(at, file);
          orbState.sent.add(slot);
          await sendOwnerAndSubscribers(orbMessage(scan.rows, { slot, date: session }), { parseMode: 'HTML' });
          log(`orb push ${slot}: ${scan.counts.breakouts} breakout(s), ${scan.counts.extended} extended, ${scan.counts.building} still building`);
        } catch (error) {
          log('orb push failed:', String(error?.message || error));
        }
      }
    }
    // Token-expiry reminder: owner-only, once per level per session. The server
    // keeps the token it read at boot, so this is the only warning before 401s.
    if (nseOpen && process.env.TELEGRAM_BOT_TOKEN && isTradingDay(at)) {
      const reminder = tokenReminder({ expiresAt: provider.health?.()?.tokenExpiresAt ?? null, now: at });
      const key = reminder && `${session}|${reminder.level}`;
      if (reminder && tokenWatch.sentFor !== key) {
        tokenWatch.sentFor = key;
        try {
          const result = await sendTelegram(reminder.text, { parseMode: 'HTML' });
          log(`dhan token ${reminder.level} reminder ${result?.sent ? 'sent' : 'not sent'} (${reminder.hoursLeft}h left)`);
        } catch (error) {
          log('dhan token reminder failed:', String(error?.message || error));
        }
      }
    }
    // Daily history refresh: the bhavcopy publishes in the evening, so this
    // fires once after 19:30 IST and never blocks a build — each step is its
    // own child process with its own heap.
    startHistoryRefreshChain(at);
    // Throttled to TYPESAFE_TRIAGE_MIN (default 10); never blocks or fails the build.
    // JEV_TRIAGE=off (owner order 2026-12-10, temporary): skip the Jev watch-gate
    // entirely — model cards pause, early cards / scans / matrix continue. While
    // off, no ZYDUS-class multi-source pick can be blocked by a 0.65 triage score.
    if (nseOpen && process.env.JEV_TRIAGE !== 'off') runTriage(file, { autoPath: path.join(DATA_DIR, 'alerts.auto.json'), now: at, log })
      .then(result => {
        if (result.written != null) log(`triage: ${result.written} watch rule(s)${result.watches.length ? ` (${result.watches.map(w => w.symbol).join(' ')})` : ''}`);
        else if (result.skipped && result.skipped !== 'throttled') log(`triage skipped: ${result.skipped}`);
        // Observation cards for the promoted watches — same cadence, fire-and-forget.
        if (result.watches?.length) {
          return runAdvisor(file, {
            obsPath: path.join(DATA_DIR, 'observations.json'),
            watches: result.watches,
            now: at,
            log,
            chopGate: (() => {
              // Chop-day gate (owner 2026-12-31 ship; his VWAP four-read
              // framework as a generation gate): NIFTY futures hugging session
              // VWAP with ≥4 crossings = both-direction graveyard (Dec-03: 13
              // eod losses CE AND PE ≈ −3R). Futures minutes → VWAP of typical
              // price, crossings counted across the session.
              try {
                const fut = provider.futuresFor?.('NIFTY');
                const candles = Array.isArray(fut?.minutes) ? fut.minutes : (Array.isArray(fut) ? fut : null);
                if (!candles || candles.length < 30) return null;
                let vwapNum = 0; let vwapDen = 0; let crossings = 0; let above = null;
                for (const c of candles) {
                  const typical = (Number(c.high) + Number(c.low) + Number(c.close)) / 3;
                  const vol = Number(c.volume) || 1;
                  vwapNum += typical * vol; vwapDen += vol;
                  const vwap = vwapNum / vwapDen;
                  const isAbove = c.close > vwap;
                  if (above !== null && isAbove !== above) crossings += 1;
                  above = isAbove;
                }
                const vwap = vwapNum / vwapDen;
                const last = Number(candles.at(-1).close);
                const distPct = vwap > 0 ? Math.abs(last / vwap - 1) * 100 : 0;
                const chop = crossings >= 4 && distPct <= 0.15;
                if (chop) log(`advisor chop gate: vwap ${vwap.toFixed(1)} last ${last} dist ${distPct.toFixed(2)}% crossings ${crossings} — new cards paused`);
                return chop ? { vwap, distPct, crossings } : null;
              } catch { return null; }
            })(),
            readFuturesSnapshot: (symbol, date) => readFutures(SCAN_DIR, date, symbol),
            pcrShiftFor: (symbol, timestamp) => pcrHistory.shiftFor(symbol, timestamp),
            sectorFor: symbol => ORB_SECTORS.get(symbol) ?? null,
            subscriberChatIds: activeChatIds(loadSubscribers(SUBSCRIBERS_PATH)),
            getLive: card => {
              try {
                const spots = provider.spots?.() ?? {};
                const ticks = provider.ticksFor?.({
                  symbols: [card.symbol],
                  options: [{ symbol: card.symbol, strike: card.strike, side: card.side, expiry: card.expiry }],
                }) ?? { futures: {}, options: {} };
                const optionKey = `${card.symbol}|${card.strike}|${card.side}|${card.expiry}`;
                return {
                  spot: spots[card.symbol]?.ltp,
                  future: ticks.futures?.[card.symbol]?.ltp,
                  option: ticks.options?.[optionKey]?.ltp,
                };
              } catch { return null; }
            },
          })
            .then(advisor => { if (advisor.written != null && advisor.written) log(`advisor: ${advisor.written} observation card(s) (${advisor.cards.map(c => `${c.symbol} ${c.strike}${c.side}`).join(' ')})`); })
            .catch(error => log('advisor failed:', String(error?.message || error)));
        }
      })
      .catch(error => log('triage failed:', String(error?.message || error)));
    if (mcxOpen) void runMcxCards(file, {
      obsPath: path.join(DATA_DIR, 'observations.json'),
      date: session,
      now: at,
      readFuturesSnapshot: (symbol, date) => readFutures(SCAN_DIR, date, symbol),
      subscriberChatIds: activeChatIds(loadSubscribers(SUBSCRIBERS_PATH)),
      send: process.env.TELEGRAM_BOT_TOKEN ? sendOwnerAndSubscribers : undefined,
      log,
    }).then(result => { if (result.written) log(`mcx advisor: ${result.written} MCX card(s) (${result.cards.map(c => c.symbol).join(' ')})`); })
      .catch(error => log('mcx advisor failed:', String(error?.message || error)));
    if (nseOpen || mcxOpen) void runJournal({
      obsPath: path.join(DATA_DIR, 'observations.json'),
      readMinute: readJournalMinute,
      readFuturesSnapshot: (symbol, date) => readFutures(SCAN_DIR, date, symbol),
      now: at,
      log,
      send: process.env.TELEGRAM_BOT_TOKEN ? sendOwnerAndSubscribers : undefined,
    }).catch(error => log('journal failed:', String(error?.message || error)));
  } catch (error) {
    // The detail (which may quote the provider's own error) stays in this log; the page gets a plain line.
    log('market file failed:', String(error?.message || error));
    state.lastError = { at: Date.now(), message: 'The data provider did not answer. The server log has the detail.' };
  } finally {
    state.building = false;
  }
}

/**
 * Live sessions build once per minute. Idle sleep stops before the next NSE or
 * MCX open, so an MCX-only evening session keeps using the same Dhan instance.
 */
function schedule() {
  const now = Date.now();
  const nseLive = provider.alwaysLive || isMarketSessionTime(now, 'NSE');
  const mcxLive = provider.id === 'dhan' && isMarketSessionTime(now, 'MCX');
  const live = nseLive || mcxLive;
  let wait;
  if (live) {
    wait = 60_000 - (now % 60_000) + 3_000;
  } else {
    const IST = 5.5 * 60 * 60_000;
    const midnightUtc = Math.floor((now + IST) / 86_400_000) * 86_400_000 - IST;
    const nextOpen = exchange => {
      for (let dayOffset = 0; dayOffset < 15; dayOffset++) {
        const day = midnightUtc + dayOffset * 86_400_000;
        const open = day + sessionFor(exchange, day + 12 * 60 * 60_000).openMinute * 60_000 + 3_000;
        if (open > now && isTradingDay(open, exchange)) return open;
      }
      return Infinity;
    };
    const open = Math.min(nextOpen('NSE'), provider.id === 'dhan' ? nextOpen('MCX') : Infinity);
    wait = Math.min(3_600_000, Math.max(60_000, open - now));
  }
  setTimeout(async () => { await build(); schedule(); }, wait);
}

// ── Futures, on demand ──────────────────────────────────────────────────────

const futuresCache = new Map();
let futuresActive = 0;
let archiveLock = 'open';
const yieldToLoop = () => new Promise(resolve => setTimeout(resolve, 10));

export async function loadFuturesWithArchiveLock(lock, load, persist, logger = () => {}) {
  const result = await load();
  if (lock !== 'sealed') {
    try { await persist(result); }
    catch (error) { logger(error); }
  }
  return result;
}

/**
 * The stored session snapshot behind the post-close fast path: SCAN_DIR's
 * latest.json, only when it IS the active session's and holds series. A file
 * from an earlier session returns null so a fresh day still builds live.
 */
export function storedSessionSnapshot(dir, session) {
  try {
    const json = fs.readFileSync(path.join(dir, 'latest.json'), 'utf8');
    const file = JSON.parse(json);
    if (file?.date === session && Array.isArray(file.series) && file.series.length) {
      return { file, json, at: file.t, count: file.series.length };
    }
  } catch { /* unreadable → the caller falls through to the live crawl */ }
  return null;
}

/**
 * The /api/health payload: what an outside monitor needs, built from state
 * alone — it never calls the provider chain. A provider without a health
 * surface (demo, recorded) reports no rejection and no known feed problem.
 */
export function healthPayload(provider, state, capture, now = Date.now(), bootedAt = BOOTED_AT) {
  let feed = { healthy: true, packets: null, lastPacketAt: null, connections: null, futuresFlush: null };
  let tokenState = 'ok';
  let tokenExpiresAt = null;
  try {
    const health = typeof provider?.health === 'function' ? provider.health() : null;
    if (health) {
      feed = {
        healthy: Boolean(health.healthy),
        packets: Number.isFinite(health.packets) ? health.packets : null,
        lastPacketAt: Number.isFinite(health.lastPacketAt) ? health.lastPacketAt : null,
        connections: health.connections ?? null,
        futuresFlush: health.futuresFlush && typeof health.futuresFlush === 'object' ? {
          flushCount: Number.isSafeInteger(health.futuresFlush.flushCount) ? Math.max(0, health.futuresFlush.flushCount) : 0,
          lastFlushAt: Number.isFinite(health.futuresFlush.lastFlushAt) ? health.futuresFlush.lastFlushAt : null,
          lastError: typeof health.futuresFlush.lastError === 'string' ? health.futuresFlush.lastError : null,
          lastErrorAt: Number.isFinite(health.futuresFlush.lastErrorAt) ? health.futuresFlush.lastErrorAt : null,
        } : null,
      };
      if (health.flowing !== undefined) feed.flowing = Boolean(health.flowing);
      tokenState = health.tokenState === 'rejected' ? 'rejected' : 'ok';
      if (Number.isFinite(health.tokenExpiresAt)) tokenExpiresAt = health.tokenExpiresAt;
    }
  } catch { /* a broken provider read must not break health */ }
  return {
    provider: provider?.id ?? null,
    uptimeSeconds: Math.max(0, Math.round((now - bootedAt) / 1000)),
    lastBuild: state.lastBuild && { at: state.lastBuild.at, series: state.lastBuild.series, failed: state.lastBuild.failed },
    lastError: state.lastError && { at: state.lastError.at, message: state.lastError.message },
    ...withCaptureStatus({}, capture),
    feed,
    tokenState,
    token: { expiresAt: tokenExpiresAt, hoursLeft: hoursLeft(tokenExpiresAt, now) },
  };
}

/**
 * Strike-level momentum series for one or more underlyings, read off stored
 * minute snapshots (schema-1 market files, ascending). Only strikes within
 * `windowPct` of each symbol's last spot are kept — nearest ATM first when
 * past `cap` — so the payload stays a few hundred KB. Strike keys carry the
 * symbol (`NIFTY|25150|CE`) and spot/prev-close are per-symbol maps, so a
 * combined three-index board reads each index fairly.
 */
export function strikeFlowFromFiles(files, symbols, { windowPct = 0.05, cap = 64 } = {}) {
  const wanted = (Array.isArray(symbols) ? symbols : [symbols]).map(s => String(s).toUpperCase());
  const spot = Object.fromEntries(wanted.map(s => [s, []]));
  const spotPrevClose = Object.fromEntries(wanted.map(s => [s, null]));
  const expiries = {};
  const strikes = new Map();
  let date = null;
  for (const file of files) {
    if (!file || typeof file !== 'object') continue;
    for (const symbol of wanted) {
      const series = (file.series ?? []).find(item => item?.s === symbol);
      if (!series || !Array.isArray(series.r)) continue;
      if (Number.isFinite(series.sp) && series.sp > 0) spot[symbol].push([file.t, series.sp]);
      if (!expiries[symbol] && typeof series.e === 'string') expiries[symbol] = series.e;
      if (!date && typeof file.date === 'string') date = file.date;
      // The underlying's previous close rides on every snapshot; the day window
      // and the spot reference line quote it instead of the first capture.
      if (spotPrevClose[symbol] == null && Number.isFinite(series.pc) && series.pc > 0) spotPrevClose[symbol] = series.pc;
      for (const row of series.r) {
        if (!Array.isArray(row) || row.length < 7) continue;
        // Row order is parseRow's contract: strike, side, ltp, prevClose, oi, prevOi, volume.
        const [strike, side, ltp, prevClose, oi, prevOi, volume] = row;
        if (!Number.isFinite(strike) || (side !== 0 && side !== 1) || !Number.isFinite(ltp)) continue;
        const sideCode = side === 0 ? 'CE' : 'PE';
        const key = `${symbol}|${strike}|${sideCode}`;
        const held = strikes.get(key) ?? { symbol, strike, side: sideCode, series: [], prevClose: null, prevOi: null };
        held.series.push([file.t, ltp, Number.isFinite(oi) ? oi : null, Number.isFinite(volume) ? volume : null, Number.isFinite(row[9]) ? row[9] : null]);
        if (held.prevClose == null && Number.isFinite(prevClose) && prevClose > 0) held.prevClose = prevClose;
        if (held.prevOi == null && Number.isFinite(prevOi) && prevOi >= 0) held.prevOi = prevOi;
        strikes.set(key, held);
      }
    }
  }
  const out = {};
  for (const symbol of wanted) {
    const lastSpot = spot[symbol].at(-1)?.[1] ?? null;
    let kept = [...strikes.values()].filter(item => item.symbol === symbol);
    if (lastSpot) {
      kept = kept.filter(item => Math.abs(item.strike - lastSpot) / lastSpot <= windowPct);
      kept.sort((a, b) => Math.abs(a.strike - lastSpot) - Math.abs(b.strike - lastSpot));
      kept = kept.slice(0, cap);
    }
    for (const item of kept) {
      const last = item.series.at(-1);
      out[`${item.symbol}|${item.strike}|${item.side}`] = {
        symbol: item.symbol, strike: item.strike, side: item.side,
        expiry: expiries[item.symbol] ?? null,
        prevClose: item.prevClose, prevOi: item.prevOi,
        ltp: last?.[1] ?? null, oi: last?.[2] ?? null, volume: last?.[3] ?? null, iv: last?.[4] ?? null,
        spotDistancePct: lastSpot ? ((item.strike - lastSpot) / lastSpot) * 100 : null,
        series: item.series,
      };
    }
  }
  return { symbols: wanted, symbol: wanted[0], date, expiry: expiries, spot, spotPrevClose, strikes: out, minuteCount: files.length };
}

/** The as-of cut for replay: every series stops at the cursor and the "last"
 * readings are recomputed from what survived — the payload never quotes a
 * moment it does not show. */
export function truncateStrikeFlow(payload, cursor) {
  const spot = Object.fromEntries(Object.entries(payload.spot).map(([symbol, points]) => [symbol, points.filter(([t]) => t <= cursor)]));
  return {
    ...payload,
    spot,
    strikes: Object.fromEntries(Object.entries(payload.strikes).map(([key, item]) => {
      const series = item.series.filter(([t]) => t <= cursor);
      const last = series.at(-1);
      const lastSpot = spot[item.symbol]?.at(-1)?.[1] ?? null;
      return [key, { ...item, series, ltp: last?.[1] ?? null, oi: last?.[2] ?? null, volume: last?.[3] ?? null,
        iv: last?.[4] ?? null, spotDistancePct: lastSpot ? ((item.strike - lastSpot) / lastSpot) * 100 : null }];
    })),
  };
}

/**
 * Per-symbol incremental extraction. Entry: what one symbol has consumed so
 * far this session — appending only the minutes it has not seen makes every
 * scope switch instant, live included (a fresh minute costs one small parse,
 * never a re-read of the day).
 */
function extendSymbolEntry(entry, file) {
  const symbol = entry.symbol;
  const series = (file.series ?? []).find(item => item?.s === symbol);
  if (!series || !Array.isArray(series.r)) return;
  if (Number.isFinite(series.sp) && series.sp > 0) entry.spot.push([file.t, series.sp]);
  if (!entry.expiry && typeof series.e === 'string') entry.expiry = series.e;
  if (entry.spotPrevClose == null && Number.isFinite(series.pc) && series.pc > 0) entry.spotPrevClose = series.pc;
  for (const row of series.r) {
    if (!Array.isArray(row) || row.length < 7) continue;
    // Row order is parseRow's contract: strike, side, ltp, prevClose, oi, prevOi, volume.
    const [strike, side, ltp, prevClose, oi, prevOi, volume] = row;
    if (!Number.isFinite(strike) || (side !== 0 && side !== 1) || !Number.isFinite(ltp)) continue;
    const sideCode = side === 0 ? 'CE' : 'PE';
    const key = `${symbol}|${strike}|${sideCode}`;
    const held = entry.strikes.get(key) ?? { symbol, strike, side: sideCode, series: [], prevClose: null, prevOi: null };
    held.series.push([file.t, ltp, Number.isFinite(oi) ? oi : null, Number.isFinite(volume) ? volume : null]);
    if (held.prevClose == null && Number.isFinite(prevClose) && prevClose > 0) held.prevClose = prevClose;
    if (held.prevOi == null && Number.isFinite(prevOi) && prevOi >= 0) held.prevOi = prevOi;
    entry.strikes.set(key, held);
  }
  entry.minuteCount += 1;
}

/** Assemble the response payload from an entry: window filter + ATM cap per symbol. */
function assembleSymbolEntry(entry, { windowPct = 0.05, cap = 64 } = {}) {
  const lastSpot = entry.spot.at(-1)?.[1] ?? null;
  let kept = [...entry.strikes.values()];
  if (lastSpot) {
    kept = kept.filter(item => Math.abs(item.strike - lastSpot) / lastSpot <= windowPct);
    kept.sort((a, b) => Math.abs(a.strike - lastSpot) - Math.abs(b.strike - lastSpot));
    kept = kept.slice(0, cap);
  }
  const out = {};
  for (const item of kept) {
    const last = item.series.at(-1);
    out[`${item.symbol}|${item.strike}|${item.side}`] = {
      symbol: item.symbol, strike: item.strike, side: item.side,
      expiry: entry.expiry ?? null,
      prevClose: item.prevClose, prevOi: item.prevOi,
      ltp: last?.[1] ?? null, oi: last?.[2] ?? null, volume: last?.[3] ?? null,
      spotDistancePct: lastSpot ? ((item.strike - lastSpot) / lastSpot) * 100 : null,
      series: item.series,
    };
  }
  return out;
}

const symbolFlowCache = new Map();
const SYMBOL_FLOW_CACHE_LIMIT = 40;
/** Parsed archive sessions, one at a time: a closed day is read once per burst, not per minute. */
const archiveSessionCache = new Map();

/**
 * One symbol's incremental entry for a session. Live minutes are consumed as
 * they arrive (each new minute is one small parse); a closed day comes from
 * one archive session read. `cursor` truncates the assembled payload to an
 * as-of instant without re-reading anything.
 */
async function loadSymbolEntry(date, symbol, minutes) {
  const key = `${date}|${symbol}`;
  let entry = symbolFlowCache.get(key) ?? null;
  const consumed = entry ? entry.minuteCount : 0;
  let total = minutes.length;
  let session = null;
  if (total === 0) {
    // Closed and archived: the raw day dir is pruned, so the source is one
    // archive session read (kept for the burst, then dropped).
    session = archiveSessionCache.get(date) ?? null;
    if (!session) {
      try { session = await archive.readSession(date); }
      catch (error) {
        if (error?.code !== 'ARCHIVE_MISSING') throw error;
        return null;
      }
      archiveSessionCache.set(date, session);
      if (archiveSessionCache.size > 2) archiveSessionCache.delete(archiveSessionCache.keys().next().value);
    }
    total = session.minutesIndex.length;
  }
  if (entry && consumed >= total) return entry;
  if (!entry) {
    entry = { symbol, date, minuteCount: 0, spot: [], spotPrevClose: null, expiry: null, strikes: new Map() };
    symbolFlowCache.set(key, entry);
    if (symbolFlowCache.size > SYMBOL_FLOW_CACHE_LIMIT) symbolFlowCache.delete(symbolFlowCache.keys().next().value);
    // Diagnostic (2027-01-01: a poisoned empty entry blocked strikes all
    // morning — 64 keys, zero series, minuteCount frozen). Who creates the
    // entry, with how much total: boot-warm archive path vs live minutes.
    log(`strike entry created: ${key} total=${total} source=${session ? 'archive' : 'minutes'}`);
  }
  for (let index = consumed; index < total; index++) {
    let file = null;
    if (session) {
      const [hhmm] = session.minutesIndex[index];
      const json = session.minutes[hhmm];
      if (json == null) continue;
      try { file = typeof json === 'string' ? JSON.parse(json) : json; }
      catch { continue; }
    } else {
      const [hhmm] = minutes[index];
      try { file = JSON.parse(fs.readFileSync(path.join(SCAN_DIR, date, `${hhmm}.json`), 'utf8')); }
      catch { continue; }
    }
    if (file) extendSymbolEntry(entry, file);
  }
  entry.minuteCount = total;
  return entry;
}

/**
 * One or more underlyings' strike flow for a session, assembled from
 * per-symbol incremental entries. Repeat scopes are instant; live minutes
 * append incrementally; `cursor` truncates to an as-of instant.
 */
async function strikeFlowFor(symbols, date, cursor = null) {
  const minutes = readMinutes(date);
  const strikes = {};
  const spot = {};
  const spotPrevClose = {};
  const expiry = {};
  let minuteCount = Infinity;
  let any = false;
  for (const symbol of symbols) {
    const entry = await loadSymbolEntry(date, symbol, minutes);
    if (!entry || entry.strikes.size === 0) continue;
    any = true;
    const lastSpot = entry.spot.at(-1)?.[1] ?? null;
    let kept = [...entry.strikes.values()];
    if (lastSpot) {
      kept = kept.filter(item => Math.abs(item.strike - lastSpot) / lastSpot <= 0.05);
      kept.sort((a, b) => Math.abs(a.strike - lastSpot) - Math.abs(b.strike - lastSpot));
      kept = kept.slice(0, 64);
    }
    for (const item of kept) {
      const last = item.series.at(-1);
      strikes[`${item.symbol}|${item.strike}|${item.side}`] = {
        symbol: item.symbol, strike: item.strike, side: item.side,
        expiry: entry.expiry ?? null,
        prevClose: item.prevClose, prevOi: item.prevOi,
        ltp: last?.[1] ?? null, oi: last?.[2] ?? null, volume: last?.[3] ?? null,
        spotDistancePct: lastSpot ? ((item.strike - lastSpot) / lastSpot) * 100 : null,
        series: item.series,
      };
    }
    spot[symbol] = entry.spot;
    spotPrevClose[symbol] = entry.spotPrevClose;
    if (entry.expiry) expiry[symbol] = entry.expiry;
    minuteCount = Math.min(minuteCount, entry.minuteCount);
  }
  if (!any) return null;
  const payload = { symbols, symbol: symbols[0], date, expiry, spot, spotPrevClose, strikes, minuteCount: minuteCount === Infinity ? 0 : minuteCount };
  return cursor ? truncateStrikeFlow(payload, cursor) : payload;
}

async function futuresFor(symbol, session) {
  const key = `${symbol}|${session}`;
  const held = futuresCache.get(key);
  const cacheAt = Date.now();
  const live = provider.alwaysLive || isMarketSessionTime(cacheAt, 'NSE')
    || (provider.id === 'dhan' && isMarketSessionTime(cacheAt, 'MCX'));
  if (held && (!live || Date.now() - held.at < FUTURES_KEEP_MS)) return held.value;
  // Closed-market fast path: the persisted session file IS the final state —
  // serve it from disk instantly instead of pacing REST calls per symbol.
  if (!live) {
    try {
      let stored = readFutures(SCAN_DIR, session, symbol);
      // Pre-open (owner 2026-12-01 08:44 "futures 0 of 219 — progress kyu nahi"):
      // today's file cannot exist before open, and the live crawl hangs behind
      // REST pacing — serve the newest stored session instead (client already
      // dims prev-session candles).
      if ((!stored || !(stored.months ?? []).length) && !isMarketSessionTime(cacheAt, 'NSE')) {
        for (let back = 1; back <= 6 && !stored; back++) {
          const d = new Date(cacheAt - back * 86400_000);
          const day = d.toISOString().slice(0, 10);
          const prev = readFutures(SCAN_DIR, day, symbol);
          if (prev && Array.isArray(prev.months) && prev.months.length && (prev.months[0]?.candles ?? []).length) stored = prev;
        }
      }
      if (stored && Array.isArray(stored.months) && stored.months.length) {
        const result = { symbol: stored.symbol, session: stored.session, months: stored.months };
        futuresCache.set(key, { at: Date.now(), value: Promise.resolve(result) });
        return result;
      }
    } catch { /* corrupt or missing → fall through to the provider */ }
  }
  // MCX disk-first (owner 2026-11-27: /api/futures/GOLD hung 40s behind a Dhan
  // 429 rest while 8 good candles sat on disk). The capture pass persists the
  // MCX futures file every minute, so serving it instantly costs at most one
  // minute of staleness — never a hang. NSE/BSE keep the live crawl.
  if (bySymbol.get(symbol)?.exch === 'MCX') {
    try {
      const stored = readFutures(SCAN_DIR, session, symbol);
      if (stored && Array.isArray(stored.months) && stored.months.length && (stored.months[0]?.candles ?? []).length) {
        const result = { symbol: stored.symbol, session: stored.session, months: stored.months };
        futuresCache.set(key, { at: Date.now(), value: Promise.resolve(result) });
        return result;
      }
    } catch { /* no file yet → normal provider path */ }
  }
  // Live-session disk-first for NSE/BSE (owner 2026-12-16 09:2x: Option Flow
  // tiles blanked because every tile's futures fetch queued behind a whole-API
  // 429 rest — the MCX-only disk-first didn't cover them). Capture rewrites
  // the today-file every minute; when its latest candle is ≤90s old, the disk
  // copy IS the live state. Older files fall through to the provider.
  if (bySymbol.get(symbol)?.exch !== 'MCX') {
    try {
      const stored = readFutures(SCAN_DIR, session, symbol);
      const candles = stored?.months?.[0]?.candles ?? [];
      const lastAt = candles.length ? Number(candles[candles.length - 1].at) : 0;
      if (candles.length >= 2 && lastAt > 0 && Date.now() - lastAt < 90_000) {
        const result = { symbol: stored.symbol, session: stored.session, months: stored.months };
        futuresCache.set(key, { at: Date.now(), value: Promise.resolve(result) });
        return result;
      }
    } catch { /* fall through to the provider */ }
  }
  futuresActive += 1;
  const value = (async () => {
    try {
      return await loadFuturesWithArchiveLock(
        archiveLock,
        () => Promise.resolve(provider.futures(bySymbol.get(symbol), session)).then(months => ({ symbol, session, months })),
        result => Promise.resolve().then(() => persistFutures(SCAN_DIR, session, symbol, result)),
        error => log(`futures ${symbol} persistence failed:`, error?.message || error),
      );
    } finally {
      futuresActive -= 1;
    }
  })();
  futuresCache.set(key, { at: Date.now(), value });
  value.catch(() => futuresCache.delete(key));
  if (futuresCache.size > 4000) futuresCache.delete(futuresCache.keys().next().value);
  return value;
}

const capture = createCapture({
  provider,
  universe,
  futuresFor,
  logger: (...args) => log(...args),
});

// Boot warm pass: pre-fill the futures cache so the page opens fully populated
// (no "Updating · futures 0 of N" phase while backfills trickle in). Fired AFTER
// provider.init() — the instrument map must exist first. The provider's own
// throttle paces the calls; failures retry on demand.
async function futuresWarmPass() {
  try {
    const at = now();
    // IN-SESSION SKIP (owner 2026-12-01 "roz ka lafda"): a mid-session boot used
    // to crawl all 236 symbols through /charts — a guaranteed 429 storm that
    // starved every build pass and index-spot quote for 45 minutes. In-session
    // the cache fills from live WS ticks + the disk fast path anyway.
    const dow = new Date(at + 5.5 * 3600_000).getUTCDay();
    if (provider.id === 'dhan' && (dow >= 1 && dow <= 5)) {
      // Weekday skip (owner 2026-12-18: the 09:0x pre-open boot slipped past the
      // in-session check and crawled all symbols → 429 storm at open). On
      // trading days the cache fills from live WS ticks + disk anyway — the
      // crawl only ever made sense on weekends for backfill.
      log('futures warm pass skipped (weekday — WS + disk fill the cache)');
      return;
    }
    const nseSession = getLatestTradingSessionDate(new Date(at));
    const mcxSession = sessionFor('MCX', at).dateKey;
    let warmed = 0;
    for (const u of universe) {
      const mcx = isMcxUnderlying(u);
      if (mcx && (provider.id !== 'dhan' || !isTradingDay(at, 'MCX'))) continue;
      const session = mcx ? mcxSession : nseSession;
      try { await futuresFor(u.symbol, session); warmed += 1; }
      catch (error) { log(`warm pass ${u.symbol} failed:`, String(error?.message || error).slice(0, 120)); }
    }
    log(`futures warm pass: ${warmed}/${universe.length} symbols cached`);
    if (typeof provider.backfillTodayFutures === 'function') {
      const mcxMinute = marketParts(at).minuteOfDay;
      const mcxOpen = provider.id === 'dhan' && isMarketSessionTime(at, 'MCX');
      const mcxPostClose = provider.id === 'dhan' && isTradingDay(at, 'MCX') && mcxMinute > sessionFor('MCX', at).closeMinute;
      const backfillJobs = [
        { exchange: 'NSE', session: nseSession, symbols: universe.filter(u => !isMcxUnderlying(u)), run: isMarketSessionTime(at, 'NSE'), postClose: false },
        { exchange: 'MCX', session: mcxSession, symbols: universe.filter(isMcxUnderlying), run: mcxOpen || mcxPostClose, postClose: !mcxOpen },
      ];
      // BOOT_BACKFILL=0 skips the boot-time crawl (owner 2026-11-30: it 429-rested
      // the whole API and blocked every market-file build pass at open).
      if (process.env.BOOT_BACKFILL === '0') {
        log('boot futures backfill skipped (BOOT_BACKFILL=0)');
      } else for (const job of backfillJobs) {
        if (!job.run || !job.symbols.length) continue;
        const backfill = await provider.backfillTodayFutures(job.session, {
          symbols: job.symbols.map(u => u.symbol), exchange: job.exchange, postClose: job.postClose,
        });
        let persisted = 0;
        for (const update of backfill?.updates ?? []) {
          const updateSession = update.session ?? job.session;
          try {
            let persistedSnapshot = null;
            const stored = await loadFuturesWithArchiveLock(
              archiveLock,
              () => Promise.resolve(update),
              result => Promise.resolve().then(() => {
                // REST fallback fills missing MCX/NSE fields while retaining feed close/OI.
                persistedSnapshot = persistFutures(SCAN_DIR, updateSession, update.symbol, result, { preferIncomingCloseOi: false });
                return persistedSnapshot;
              }),
              error => log(`boot ${job.exchange} today backfill ${update.symbol} persistence failed:`, error?.message || error),
            );
            if (!stored) continue;
            futuresCache.set(`${update.symbol}|${updateSession}`, { at: Date.now(), value: Promise.resolve(persistedSnapshot ?? stored) });
            persisted++;
          } catch (error) {
            log(`boot ${job.exchange} today backfill ${update.symbol} failed:`, String(error?.message || error).slice(0, 120));
          }
        }
        log(`boot ${job.exchange} today futures backfill: ${persisted}/${backfill?.attempted ?? 0} symbols persisted`);
      }
    }
  } catch (error) {
    log('futures warm pass failed:', String(error?.message || error));
  }
}

async function historyRefreshTodayBackfill(at) {
  if (!Number.isFinite(at) || isMarketSessionTime(at) || !isTradingDay(at)
    || typeof provider.backfillTodayFutures !== 'function') return 0;
  const session = getLatestTradingSessionDate(new Date(at));
  const expectedMinutes = Math.max(0, marketCloseMinuteFor(at) - (9 * 60 + 15) + 1);
  if (!expectedMinutes) return 0;
  const sparseSymbols = [];
  for (const underlying of universe.filter(item => !isMcxUnderlying(item))) {
    try {
      const stored = readFutures(SCAN_DIR, session, underlying.symbol);
      const nearMonth = stored?.months?.find(month => month.date >= session) ?? stored?.months?.[0];
      if (futureCaptureBelowCoverage(nearMonth?.candles, session, expectedMinutes, 0.6)) sparseSymbols.push(underlying.symbol);
    } catch (error) {
      log(`history refresh coverage ${underlying.symbol} failed: ${String(error?.message || error)}`);
    }
  }
  if (!sparseSymbols.length) return 0;

  const result = await provider.backfillTodayFutures(session, { symbols: sparseSymbols, force: true, postClose: true });
  let persisted = 0;
  for (const update of result?.updates ?? []) {
    let persistedSnapshot = null;
    await loadFuturesWithArchiveLock(
      archiveLock,
      () => Promise.resolve(update),
      snapshot => Promise.resolve().then(() => {
        persistedSnapshot = persistFutures(SCAN_DIR, session, update.symbol, snapshot, { preferIncomingCloseOi: false });
        return persistedSnapshot;
      }),
      error => log(`history refresh today-backfill ${update.symbol} persistence failed:`, error?.message || error),
    );
    if (!persistedSnapshot) continue;
    futuresCache.set(`${update.symbol}|${session}`, { at: Date.now(), value: Promise.resolve(persistedSnapshot) });
    persisted++;
  }
  if (result?.failed?.length) log(`history refresh today-backfill failed symbols: ${result.failed.join(' ')}`);
  return persisted;
}

const archive = createArchiveService({
  scanDir: SCAN_DIR,
  providerId: provider.id,
  archiveRoot: ARCHIVE_ROOT,
  logger: (...args) => log(...args),
  beforeArchive: async () => {
    archiveLock = 'settling';
    while (state.building || futuresActive > 0) await yieldToLoop();
    // Let a capture continuation after its previous futures call enter the
    // counter before sealing new work for the archive read/delete window.
    while (true) {
      await yieldToLoop();
      if (state.building || futuresActive > 0) continue;
      archiveLock = 'sealed';
      return () => { archiveLock = 'open'; };
    }
  },
});
let archivePass = null;

/** Archive only after the date-aware market session close; archive.mjs verifies before removal. */
async function closedRawDates(session, at) {
  let entries;
  try { entries = await fsp.readdir(SCAN_DIR, { withFileTypes: true }); }
  catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
  return entries
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .filter(entry => /^\d{4}-\d{2}-\d{2}$/.test(entry) && entry <= session)
    .filter(date => {
      const dateAt = Date.parse(`${date}T12:00:00+05:30`);
      return Number.isFinite(dateAt) && at > marketSessionBounds(dateAt).close;
    })
    .sort();
}

function queueClosedSessionArchives(session, at) {
  if (provider.alwaysLive || provider.id === 'demo') return;
  if (archivePass) return;
  archivePass = (async () => {
    // Re-scan after each settled pass: a capture finishing just after close
    // may create the raw futures directory after the first scan.
    while (true) {
      while (state.building || futuresActive > 0) await yieldToLoop();
      const dates = await closedRawDates(session, at);
      if (!dates.length) {
        await yieldToLoop();
        if (!state.building && futuresActive === 0 && !(await closedRawDates(session, at)).length) return;
        continue;
      }
      for (const date of dates) {
        // Idempotent: a date whose archive already exists (raw minutes cleaned,
        // dir left over) is done — retrying it forever just floods the log.
        if (fs.existsSync(path.join(ARCHIVE_ROOT, provider.id, `${date}.json.gz`))) continue;
        await archive.archive(date);
      }
      await yieldToLoop();
    }
  })().catch(error => log('archive pass failed:', error?.message || error)).finally(() => { archivePass = null; });
}

// ── HTTP ──────────────────────────────────────────────────────────────────

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };

/** On every answer. The page loads nothing from elsewhere, so the policy allows only this origin. */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': CORS_ORIGIN ? 'cross-origin' : 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  ...(CORS_ORIGIN ? { 'Access-Control-Allow-Origin': CORS_ORIGIN, Vary: 'Origin' } : {}),
};

function send(res, status, body, type = 'application/json', extra = {}) {
  let payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const headers = { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-store', ...extra };
  // JSON payloads reach megabytes (market ~2MB, observations ~220KB); gzip shrinks them ~10x,
  // which is the whole client-perceived load time on the tunnel.
  const accept = String(res.req?.headers?.['accept-encoding'] || '');
  if (accept.includes('gzip') && typeof payload === 'string' && payload.length > 1024) {
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = [headers.Vary, 'Accept-Encoding'].filter(Boolean).join(', ');
    payload = zlib.gzipSync(payload);
    headers['Content-Length'] = payload.length;
  }
  res.writeHead(status, headers);
  res.end(payload);
}

function sendArchiveReadError(res, error) {
  const code = error?.code || 'ARCHIVE_FAILED';
  const status = code === 'ARCHIVE_MISSING' ? 404 : 503;
  return send(res, status, { error: error?.message || 'Stored archive is unavailable.', code });
}

function liveArchiveRejection(date, at) {
  if (!Number.isFinite(at) || !/^\d{4}-\d{2}-\d{2}$/.test(date)
    || date !== getLatestTradingSessionDate(new Date(at)) || !isTradingDay(at)) return null;
  const { open, close } = marketSessionBounds(at);
  const graceEnd = close + 30 * 60_000;
  if (at < open || at >= graceEnd || (!isMarketSessionTime(at) && at < close)) return null;
  const retryAt = new Date(graceEnd + 330 * 60_000);
  return {
    status: 409,
    body: {
      error: 'session-live',
      retryAfter: `${String(retryAt.getUTCHours()).padStart(2, '0')}:${String(retryAt.getUTCMinutes()).padStart(2, '0')} IST`,
    },
  };
}

export async function archiveRequestWithLiveGuard(method, requestUrl, archiveService, at, logger, request = archiveRequestAsync) {
  if (method === 'POST') {
    const date = String(requestUrl).match(/^\/api\/archive\/(\d{4}-\d{2}-\d{2})(?:\?|$)/)?.[1];
    if (date) {
      const rejection = liveArchiveRejection(date, at);
      if (rejection) return rejection;
    }
  }
  return request(method, requestUrl, archiveService, logger);
}

function serveFile(res, file, cache = 'no-cache') {
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': cache });
  const stream = fs.createReadStream(file);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

/** Basic auth, compared in constant time; on when MF_BASIC_AUTH is set. */
const authDigest = AUTH ? crypto.createHash('sha256').update(AUTH).digest() : null;
function authorised(req) {
  if (!authDigest) return true;
  const header = req.headers.authorization ?? '';
  if (!header.startsWith('Basic ')) return false;
  const given = crypto.createHash('sha256').update(Buffer.from(header.slice(6), 'base64').toString('utf8')).digest();
  return crypto.timingSafeEqual(given, authDigest);
}

/** A path under `base`, or null when it would leave it. */
function inside(base, rel) {
  const full = path.normalize(path.join(base, rel));
  return full.startsWith(base + path.sep) || full === base ? full : null;
}

function validReplayDate(date) {
  if (!REPLAY_DATE.test(date)) return false;
  const midnight = Date.parse(`${date}T00:00:00+05:30`);
  return Number.isFinite(midnight) && marketParts(midnight).dateKey === date && isTradingDay(midnight);
}

function replayCursor(date, asOf) {
  if (!/^\d{4}$/.test(asOf)) return null;
  const hour = Number(asOf.slice(0, 2));
  const minute = Number(asOf.slice(2));
  const minuteOfDay = hour * 60 + minute;
  const close = marketCloseMinuteFor(Date.parse(`${date}T00:00:00+05:30`));
  if (hour > 23 || minute > 59 || minuteOfDay < 9 * 60 + 15 || minuteOfDay > close) return null;
  return Date.parse(`${date}T${asOf.slice(0, 2)}:${asOf.slice(2)}:00+05:30`);
}

function replayManifest(date) {
  let minutes;
  try {
    minutes = readReplayMinutes(SCAN_DIR, date, (session, minute, at) => marketParts(at).dateKey === session && hhmmOf(at) === minute);
  } catch (error) {
    if (error?.code === 'REPLAY_DATA_INVALID') return { invalid: true };
    throw error;
  }
  if (minutes == null) return null;
  const futures = {};
  const dir = path.join(SCAN_DIR, date, 'futures');
  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith('.json')) continue;
      const symbol = entry.slice(0, -5);
      if (!REPLAY_SYMBOL.test(symbol) || !bySymbol.has(symbol)) continue;
      try {
        const result = readFutures(SCAN_DIR, date, symbol);
        if (result) futures[symbol] = futuresCoverage(result);
      } catch (error) {
        if (error?.code !== 'REPLAY_DATA_INVALID') throw error;
        futures[symbol] = { available: false, months: [], firstAt: null, lastAt: null, start: null, end: null, invalid: true };
      }
    }
  }
  return {
    provider: { id: provider.id, label: provider.label },
    date,
    minutes,
    start: minutes[0]?.[1] ?? null,
    end: minutes.at(-1)?.[1] ?? null,
    futures,
  };
}

const chainResponseMemo = new Map(); // /api/chains 30s memo (module scope — handle() reads it)
const server = http.createServer((req, res) => {
  // PERF PROBE: route timing for the Rust-porting evidence (never breaks serving).
  perfMark(req, res);
  // A bad request never takes the server down: anything thrown is answered, and logged here.
  handle(req, res).catch(error => {
    log('request failed:', req.method, String(req.url).slice(0, 200), error?.message || error);
    if (!res.headersSent) send(res, 500, { error: 'Something went wrong.' });
    else res.destroy();
  });
});
// PERF PROBE: 60s JSONL report (event-loop lag + top routes by time) → server/data/perf-probe.jsonl
startPerfProbe({});
// Slow or idle clients are cut off rather than held open.
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;

async function handle(req, res) {
  if (!authorised(req)) return send(res, 401, { error: 'Sign in.' }, 'application/json', { 'WWW-Authenticate': 'Basic realm="Order Flow", charset="UTF-8"' });
  if (req.method === 'OPTIONS' && CORS_ORIGIN) return send(res, 204, '', 'text/plain', { 'Access-Control-Allow-Methods': 'GET, HEAD, POST', 'Access-Control-Max-Age': '600' });
  const captureAction = captureRequest(req.method, req.url ?? '', capture, (...args) => log(...args));
  if (req.method !== 'GET' && req.method !== 'HEAD' && !captureAction) {
    const capturePath = /^\/api\/capture\/now(?:\?|$)/.test(req.url ?? '');
    const archivePath = /^\/api\/archive(?:\/|\?|$)/.test(req.url ?? '');
    return send(res, 405, { error: 'Method not allowed.' }, 'application/json', { Allow: capturePath || archivePath ? 'GET, HEAD, POST' : 'GET, HEAD' });
  }
  let url;
  let p;
  try {
    url = new URL(req.url, 'http://localhost');
    p = decodeURIComponent(url.pathname);
  } catch {
    return send(res, 400, { error: 'Bad request.' });
  }
  if (p.includes('\0')) return send(res, 400, { error: 'Bad request.' });

  if (captureAction && p === '/api/capture/now') return send(res, captureAction.status, captureAction.body);

  const archiveAction = await archiveRequestWithLiveGuard(req.method, req.url ?? '', archive, now(), (...args) => log(...args));
  if (archiveAction) return send(res, archiveAction.status, archiveAction.body, 'application/json', archiveAction.headers || {});

  if (p === '/api/replay/days') {
    try { return send(res, 200, await listReplayDays(SCAN_DIR, ARCHIVE_ROOT, provider.id)); }
    catch (error) {
      log('replay days failed:', error?.message || error);
      return send(res, 503, { error: 'Stored replay catalog is invalid.', code: error?.code || 'REPLAY_DAYS_INVALID' });
    }
  }

  const cteMatch = p.match(/^\/api\/cte\/([A-Z0-9&-]+)$/i);
  if (cteMatch) {
    // COFORGE-layout Quick View (owner 2027-01-01): pine Quick View rows served
    // per instrument from the backend — Signal / Score+Size / Macro / Medium /
    // ADX+Cross / ATR levels. Raw intraday first; retention prunes raw dirs,
    // so thin history falls back to the last ~8 sessions' archives (zero REST).
    const symbol = cteMatch[1].toUpperCase();
    const session = getLatestTradingSessionDate(new Date(now()));
    let body = cteQuickView(SCAN_DIR, process.cwd(), { symbol, session });
    if ((!body.enough || (body.intradayBars ?? 0) < 30) && typeof archive?.readSessionFutures === 'function') {
      log(`cte archive fallback: ${symbol} raw bars ${body.intradayBars} — reading last 8 sessions from archives`);
      try {
        const candles = [];
        for (let back = 0; back < 8 && candles.length < 400; back++) {
          const d = new Date(now() - back * 86_400_000);
          const day = getLatestTradingSessionDate(d);
          if (candles.some(c => String(new Date(c.at + 5.5 * 3600_000)).startsWith(day))) continue;
          const sess = await archive.readSessionFutures(String(day).slice(0, 10), [symbol]).catch(() => null);
          if (!sess) continue; // today has no archive yet — skip the day, keep the sweep
          const months = sess.futures?.[symbol]?.months ?? [];
          for (const month of months) {
            for (const c of month.candles ?? []) {
              const ist = new Date(c.at + 5.5 * 3600_000);
              const hm = ist.toISOString().slice(11, 16);
              if (hm < '09:15' || hm > '15:29') continue;
              if (c.close <= 0) continue;
              candles.push(c);
            }
          }
        }
        if (candles.length) {
          candles.sort((a, b) => a.at - b.at);
          body = cteQuickView(SCAN_DIR, process.cwd(), { symbol, session, intradayOverride: candles });
        }
      } catch { /* archive fallback best-effort */ }
    }
    return send(res, 200, body);
  }
  if (p === '/api/health') {
    return send(res, 200, healthPayload(provider, state, capture, now()));
  }

  if (p === '/api/pulse') {
    const body = buildPulseCached({ scanDir: path.join(DATA_DIR, 'dhan'), date: dayKeyFor(Date.now()), underlying: 'NIFTY' });
    if (body && typeof provider.vixQuote === 'function') {
      // Owner 2026-12-15: India VIX on the Pulse strip (60s-cached quote).
      body.vix = await provider.vixQuote();
    }
    return send(res, body ? 200 : 503, body ?? { error: 'Pulse: no captured chain for today yet.' });
  }


  // Combined-premium reference (owner 2026-12-14): today's captured chain for
  // one symbol, slimmed to the per-minute CE/PE ltp paths the popup chart draws.
  const chainMemo = chainResponseMemo;
  const chainMatch = p.match(/^\/api\/chains\/([A-Z0-9&.-]+)$/);
  if (chainMatch) {
    try {
      const sym = chainMatch[1];
      const file = path.join(DATA_DIR, 'dhan', dayKeyFor(Date.now()), 'chains', `${sym}.json`);
      // 30s memo: popups re-open constantly; the file only changes per minute.
      const memo = chainMemo.get(sym);
      if (memo && Date.now() - memo.at < 30_000) return send(res, 200, memo.body);
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const snaps = (raw.snapshots ?? []).map(s => ({
        at: s.capturedAt,
        spot: s.spot ?? null,
        atm: s.atm ?? null,
        strikes: (s.strikes ?? []).map(r => [r.strike, r.call?.ltp ?? null, r.put?.ltp ?? null, r.call?.volume ?? null, r.put?.volume ?? null]),
      }));
      // VWAP four-read (owner framework): futures direction + CE/PE strength + straddle decay/expansion
      let vwap = null;
      try {
        const futFile = path.join(DATA_DIR, 'dhan', dayKeyFor(Date.now()), 'futures', `${sym}.json`);
        const futRaw = JSON.parse(fs.readFileSync(futFile, 'utf8'));
        const futCandles = (futRaw.months?.[0]?.candles ?? []).map(c => ({ at: c.at, close: c.close, volume: c.volume }));
        const chainSnaps = (raw.snapshots ?? []).map(s2 => ({
          capturedAt: s2.capturedAt,
          strikes: (s2.strikes ?? []).map(r => ({ strike: r.strike, call: { ltp: r.call?.ltp, volume: r.call?.volume }, put: { ltp: r.put?.ltp, volume: r.put?.volume } })),
        }));
        const atmStrike = snaps.at(-1)?.atm ?? null;
        const { vwapFourRead } = await import('./vwapRead.mjs');
        vwap = vwapFourRead(chainSnaps, futCandles, atmStrike, null);
      } catch (e) { vwap = { verdict: null, note: String(e?.message || e).slice(0, 60) }; }
      const body = { underlying: sym, snapshots: snaps, vwap };
      chainMemo.set(sym, { at: Date.now(), body });
      return send(res, 200, body);
    } catch {
      return send(res, 404, { error: `no captured chain for ${chainMatch[1]} today yet` });
    }
  }

  // Combined-premium paths from Dhan direct (owner: "CE/PE ka graph bhi ana
  // chahiye, Dhan ke pas se le sakte he"): resolve the option instrument in
  // the scrip master, pull its intraday chart, return CE/PE paths + the
  // server-side combined read. 30s memo per key (popup re-opens are frequent).
  const premMatch = p.match(/^\/api\/option-premium\/([A-Z0-9&.-]+)\/(\d+)\/(CE|PE)(?:\/(\d{4}-\d{2}-\d{2}))?$/);
  if (premMatch) {
    try {
      const [, underlying, strikeStr, side, expiryQ] = premMatch;
      const strike = Number(strikeStr);
      // Disk-first: the warm sweep stores each symbol's ATM curve — serve it
      // instantly when the requested strike matches, no Dhan queue wait.
      const sessionToday = getLatestTradingSessionDate(new Date());
      // Per-strike store first (owner 2026-12-17: cards must show THEIR OWN
      // strike's curve, not the ATM fallback — 1.2x-better-than-that).
      const strikeStore = readStrikePremium(SCAN_DIR, sessionToday, underlying);
      const strikeEntry = strikeStore?.[String(strike)];
      if (strikeEntry?.ce?.length >= 2 && strikeEntry?.pe?.length >= 2) {
        const ce = strikeEntry.ce.map(p => ({ at: p.at, close: p.close }));
        const pe = strikeEntry.pe.map(p => ({ at: p.at, close: p.close }));
        const body = { underlying, strike, side: side ?? null, session: sessionToday, ce, pe, read: combinedPremiumReadServer(ce, pe, side === 'PE' ? 'PE' : 'CE'), stored: true };
        return send(res, 200, body);
      }
      const stored = readPremium(SCAN_DIR, sessionToday, underlying);
      if (stored && Number(stored.strike) === strike && stored.ce.length >= 2 && stored.pe.length >= 2) {
        const body = { underlying, strike, side: side ?? null, session: stored.session, ce: stored.ce, pe: stored.pe, read: combinedPremiumReadServer(stored.ce, stored.pe, side === 'PE' ? 'PE' : 'CE'), stored: true };
        return send(res, 200, body);
      }
      const memoKey = `${underlying}|${strike}|${side}|${expiryQ ?? ''}`;
      const memo = chainResponseMemo.get('pm:' + memoKey);
      if (memo && Date.now() - memo.at < 30_000) return send(res, 200, memo.body);
      const masterCsv = path.join(ROOT, 'data', '.dhan-master.csv');
      const session = expiryQ ?? new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);
      const legs = {};
      for (const leg of ['CE', 'PE']) {
        const row = optionRowFor(masterCsv, underlying, strike, leg, session);
        if (!row) continue;
        const candles = await provider.chartsIntraday({ securityId: row.securityId, exchangeSegment: row.exchangeSegment, instrument: row.instrument, fromDate: session, toDate: session });
        legs[leg] = candles.map(c2 => ({ at: c2.at, close: c2.close }));
      }
      const ce = legs.CE ?? []; const pe = legs.PE ?? [];
      const read = ce.length >= 2 && pe.length >= 2 ? combinedPremiumReadServer(ce, pe, side === 'PE' ? 'PE' : 'CE') : null;
      const body = { underlying, strike, side: side ?? null, session, ce, pe, read };
      chainResponseMemo.set('pm:' + memoKey, { at: Date.now(), body });
      return send(res, 200, body);
    } catch (error) {
      return send(res, 500, { error: String(error?.message || error).slice(0, 80) });
    }
  }

  // ATM variant for Order Flow tiles (no traded strike in the symbol): resolve
  // the nearest listed strike to the live spot, then both legs from Dhan.
  const atmMatch = p.match(/^\/api\/option-premium\/([A-Z0-9&.-]+)\/ATM\/(CE|PE)$/);
  if (atmMatch) {
    try {
      const [, underlying, side] = atmMatch;
      // Disk-first (warm sweep): instant serve, popups never queue on Dhan.
      const sessionNow = getLatestTradingSessionDate(new Date());
      const stored = readPremium(SCAN_DIR, sessionNow, underlying);
      if (stored?.ce?.length >= 2 && stored?.pe?.length >= 2) {
        const read = combinedPremiumReadServer(stored.ce, stored.pe, side === 'PE' ? 'PE' : 'CE');
        const vwap = await vwapFromPremiumStore(underlying, side);
        const body = { underlying, strike: stored.strike, side: side ?? null, session: stored.session, ce: stored.ce, pe: stored.pe, read, vwap, stored: true };
        return send(res, 200, body);
      }
      // Pre-open seeding (owner 2026-12-18 "9 baje dono charts loaded"): today's
      // curve empty → last completed session's stored curve, charts render from
      // 09:00 and live data swaps in once the opening burst starts.
      const seeded = readPremiumCurveAnyDay(SCAN_DIR, sessionNow, underlying, stored?.strike ?? 0);
      if (seeded) {
        const read = combinedPremiumReadServer(seeded.ce, seeded.pe, side === 'PE' ? 'PE' : 'CE');
        const body = { underlying, strike: stored?.strike ?? 0, side: side ?? null, session: seeded.day, ce: seeded.ce, pe: seeded.pe, read, stored: true, seeded: true };
        return send(res, 200, body);
      }
      const memoKey = `${underlying}|ATM|${side}`;
      const memo = chainResponseMemo.get('pm:' + memoKey);
      if (memo && Date.now() - memo.at < 30_000) return send(res, 200, memo.body);
      const masterCsv = path.join(ROOT, 'data', '.dhan-master.csv');
      const spotItem = state.latest?.series?.find(item => item.s === underlying);
      const spot = Number(spotItem?.sp);
      const strikes = optionStrikesFor(masterCsv, underlying);
      if (!Number.isFinite(spot) || !strikes?.length) return send(res, 404, { error: `no spot/strikes for ${underlying}` });
      const atmStrike = strikes.reduce((best, s) => (Math.abs(s - spot) < Math.abs(best - spot) ? s : best), strikes[0]);
      const session = new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);
      const legs = {};
      for (const leg of ['CE', 'PE']) {
        const row = optionRowFor(masterCsv, underlying, atmStrike, leg, session);
        if (!row) continue;
        const candles = await provider.chartsIntraday({ securityId: row.securityId, exchangeSegment: row.exchangeSegment, instrument: row.instrument, fromDate: session, toDate: session });
        legs[leg] = candles.map(c2 => ({ at: c2.at, close: c2.close }));
      }
      const ce = legs.CE ?? []; const pe = legs.PE ?? [];
      const read = ce.length >= 2 && pe.length >= 2 ? combinedPremiumReadServer(ce, pe, side === 'PE' ? 'PE' : 'CE') : null;
      const body = { underlying, strike: atmStrike, side: side ?? null, session, ce, pe, read, atm: true };
      chainResponseMemo.set('pm:' + memoKey, { at: Date.now(), body });
      return send(res, 200, body);
    } catch (error) {
      return send(res, 500, { error: String(error?.message || error).slice(0, 80) });
    }
  }

  if (p === '/api/vix') {
    const vix = typeof provider.vixQuote === 'function' ? await provider.vixQuote() : null;
    return send(res, 200, vix ?? { value: null });
  }

  if (p === '/api/status') {
    // Day-panel payload (owner 2026-12-31 dashboard): today's R stats from the
    // observations store + advisor gate counters + capture health. The 1MB+
    // observations read is memoized for 30s — /api/status is polled cheaply.
    try {
      if (!state.dayStatsAt || Date.now() - state.dayStatsAt > 30_000) {
        const session = getLatestTradingSessionDate(new Date(now()));
        const cards = loadObservations(path.join(DATA_DIR, 'observations.json')) ?? [];
        state.dayStats = computeDayStats(cards, String(session).slice(0, 10), gateStats);
        state.dayStats.minutes = (readMinutes(session) ?? []).length;
        state.dayStats.passMs = [...(state.passMs ?? [])];
        state.dayStatsAt = Date.now();
      }
    } catch { /* day panel is additive — never break /api/status */ }
    return send(res, 200, withCaptureStatus({
      provider: { id: provider.id, label: provider.label, alwaysLive: Boolean(provider.alwaysLive), usage: provider.getUsage?.() ?? null },
      ready: state.ready, clock: now(), session: getLatestTradingSessionDate(new Date(now())),
      market: state.latest ? { at: state.latest.t, date: state.latest.date, series: state.latest.series.length, nextExpiry: state.latest.series.filter(item => item?.next).length } : null,
      lastBuild: state.lastBuild && { at: state.lastBuild.at, series: state.lastBuild.series, failed: state.lastBuild.failed },
      lastError: state.lastError && { at: state.lastError.at, message: state.lastError.message }, universe: universe.length,
      day: state.dayStats ?? null,
    }, capture));
  }

  if (p === '/api/market') {
    if (!state.latestJson) return send(res, 503, { error: state.lastError?.message ?? 'The first market file is still being built.' }, 'application/json', { 'Retry-After': '5' });
    return send(res, 200, state.latestJson);
  }

  if (p === '/api/stream/spots') {
    // Server-sent events: the provider's in-memory feed readings (ticks the
    // sockets already received) pushed every 3s. Query params name the extra
    // contracts to track: symbols=A,B and options=SYM|strike|SIDE|expiry,…
    const streamSymbols = (url.searchParams.get('symbols') ?? '').split(',').filter(part => REPLAY_SYMBOL.test(part)).slice(0, 12);
    const streamOptions = (url.searchParams.get('options') ?? '').split(',').filter(Boolean).slice(0, 200).map(entry => {
      const [symbol, strike, side, expiry] = entry.split('|');
      return { symbol, strike: Number(strike), side: side === 'PE' ? 'PE' : 'CE', expiry };
    }).filter(option => option.symbol && Number.isFinite(option.strike));
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const push = () => {
      try {
        // Pin the requested contracts so the feed keeps ticking them even when
        // the ±15 rebalance window drifts away from a card's strike.
        provider.trackOptions?.(streamOptions);
        const ticks = provider.ticksFor?.({ symbols: streamSymbols, options: streamOptions }) ?? { futures: {}, options: {} };
        res.write(`data: ${JSON.stringify({ t: now(), spots: provider.spots?.() ?? {}, futures: ticks.futures, optionTicks: ticks.options })}\n\n`);
      }
      catch (error) { console.warn('dhan: stream/spots tick push failed:', String(error?.message || error)); }
    };
    push();
    const timer = setInterval(push, 3000);
    req.on('close', () => clearInterval(timer));
    return;
  }

  const replayManifestPath = p.match(/^\/api\/replay\/([^/]+)\/manifest$/);
  if (replayManifestPath) {
    const date = replayManifestPath[1];
    if (!validReplayDate(date)) return send(res, 400, { error: 'Invalid replay session date.' });
    const manifest = replayManifest(date);
    if (manifest?.invalid) return send(res, 503, { error: 'Stored replay manifest is invalid.', code: 'REPLAY_MANIFEST_INVALID' });
    return manifest ? send(res, 200, manifest) : send(res, 404, { error: 'No replay session for that date.' });
  }

  const replayFuturesPath = p.match(/^\/api\/replay\/([^/]+)\/futures\/([^/]+)$/);
  if (replayFuturesPath) {
    const date = replayFuturesPath[1];
    const symbol = replayFuturesPath[2].toUpperCase();
    if (!validReplayDate(date)) return send(res, 400, { error: 'Invalid replay session date.' });
    if (!REPLAY_SYMBOL.test(symbol) || !bySymbol.has(symbol)) return send(res, 400, { error: 'Invalid replay underlying.' });
    const asOf = url.searchParams.get('asOf');
    const cursor = asOf && replayCursor(date, asOf);
    if (!cursor) return send(res, 400, { error: 'asOf must be a market-session time in HHMM.' });
    let result;
    try { result = readFutures(SCAN_DIR, date, symbol); }
    catch (error) {
      if (error instanceof ReplayDataError) return send(res, 503, { error: 'Stored replay futures are invalid.', code: 'REPLAY_FUTURES_INVALID' });
      throw error;
    }
    if (!result) return send(res, 404, { error: `No persisted futures for ${symbol} on ${date}.` });
    return send(res, 200, truncateFutures(result, cursor));
  }

  const strikesPath = p.match(/^\/api\/strikes\/([^/]+)$/);
  if (strikesPath) {
    const symbols = strikesPath[1].toUpperCase().split(',').filter(part => REPLAY_SYMBOL.test(part) && bySymbol.has(part)).slice(0, 4);
    if (!symbols.length) return send(res, 400, { error: 'Invalid underlying.' });
    const date = url.searchParams.get('date') ?? getLatestTradingSessionDate(new Date(now()));
    if (!validReplayDate(date)) return send(res, 400, { error: 'Invalid session date.' });
    const asOf = url.searchParams.get('asOf');
    const cursor = asOf ? replayCursor(date, asOf) : null;
    if (asOf && !cursor) return send(res, 400, { error: 'asOf must be a market-session time in HHMM.' });
    try {
      const payload = await strikeFlowFor(symbols, date, cursor);
      return payload ? send(res, 200, payload, 'application/json', { 'Cache-Control': 'public, max-age=60' }) : send(res, 404, { error: `No stored chain minutes for ${symbols.join('+')} on ${date}.` });
    }
    catch (error) { return sendArchiveReadError(res, error); }
  }

  if (p.startsWith('/api/replay/')) return send(res, 400, { error: 'Invalid replay request.' });

  const minute = p.match(/^\/api\/market\/(\d{4}-\d{2}-\d{2})\/(\d{4})$/);
  if (minute) {
    const day = path.join(SCAN_DIR, minute[1]);
    const file = path.join(day, `${minute[2]}.json`);
    try {
      const archivedMinute = await readArchiveMinuteFallback(SCAN_DIR, archive, minute[1], minute[2]);
      if (archivedMinute !== null) return send(res, 200, archivedMinute, 'application/json', { 'Cache-Control': 'public, max-age=86400' });
    }
    catch (error) { return sendArchiveReadError(res, error); }
    return fs.existsSync(file) ? serveFile(res, file, 'public, max-age=86400') : send(res, 404, { error: 'No such minute.' });
  }

  const futures = p.match(/^\/api\/futures\/([A-Za-z0-9&._-]{1,40})$/);
  if (futures) {
    const symbol = futures[1].toUpperCase();
    // Only the current session: the page never asks for another, and no visitor can spend the provider's quota on history.
    const current = getLatestTradingSessionDate(new Date(now()));
    const session = url.searchParams.get('session') ?? current;
    if (!bySymbol.has(symbol)) return send(res, 404, { error: 'Unknown underlying.' });
    try {
      const archivedFutures = await readArchiveFuturesFallback(SCAN_DIR, archive, session, symbol);
      if (archivedFutures !== null) return send(res, 200, archivedFutures);
    } catch (error) {
      if (error?.code === 'ARCHIVE_MISSING' && session === current) {
        // Preserve the normal current-session provider path when no raw/archive data exists yet.
      } else return sendArchiveReadError(res, error);
    }
    if (session !== current) return send(res, 400, { error: `Only the current session (${current}) is served.` });
    try {
      return send(res, 200, await futuresFor(symbol, session));
    } catch (error) {
      log(`futures ${symbol} failed:`, error?.message || error);
      return send(res, 502, { error: 'The data provider did not answer for this underlying.' });
    }
  }

  if (p === '/underlyings.json') return serveFile(res, path.join(ROOT, 'public/underlyings.json'), 'public, max-age=3600');
  if (p === '/api/orb') {
    const at = now();
    const session = state.latest?.date ?? getLatestTradingSessionDate(new Date(at));
    const cached = orbState.last && orbState.last.session === session && Number.isFinite(orbState.last.at) && at - orbState.last.at < 60_000;
    let scan = cached ? orbState.last : null;
    if (!scan) {
      if (!state.latest) return send(res, 503, { error: 'The first market file is still being built.' }, 'application/json', { 'Retry-After': '5' });
      scan = computeOrb(at, state.latest);
    }
    return send(res, 200, { at: scan.at, session: scan.session, leading: scan.leading, counts: scan.counts, rows: scan.rows });
  }

  if (p === '/api/participation') {
    if (!state.latest) return send(res, 503, { error: 'The first market file is still being built.' }, 'application/json', { 'Retry-After': '5' });
    const limit = Math.max(0, Math.min(300, Number(url.searchParams.get('limit')) || 0));
    const result = participation(state.latest.series, { limit });
    return send(res, 200, { at: result.at, session: state.latest.date, totals: result.totals, rows: result.rows });
  }

  if (p === '/api/pcr') {
    if (!state.latest) return send(res, 503, { error: 'The first market file is still being built.' }, 'application/json', { 'Retry-After': '5' });
    const ts = Number.isFinite(state.latest.at) ? state.latest.at : now();
    return send(res, 200, pcrSnapshot(state.latest.series, ts, (symbol, at) => pcrHistory.shiftFor(symbol, at)));
  }

  if (p === '/api/observations') return send(res, 200, { cards: loadObservations(path.join(DATA_DIR, 'observations.json')) });

  if (p === '/api/morning-scan') {
    const nowIst = new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);
    const file = path.join(DATA_DIR, 'morning-scan', `${nowIst}.json`);
    try { return send(res, 200, JSON.parse(fs.readFileSync(file, 'utf8'))); }
    catch { return send(res, 200, { date: nowIst, fires: [], note: 'scan not run yet today' }); }
  }

  // The built page; any other path is the page itself (its router is in memory).
  if (fs.existsSync(DIST)) {
    const file = inside(DIST, p === '/' ? 'index.html' : p.slice(1));
    if (file && fs.existsSync(file) && fs.statSync(file).isFile()) return serveFile(res, file, p.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
    return serveFile(res, path.join(DIST, 'index.html'));
  }
  send(res, 404, { error: 'Not found. Run `npm run build` to serve the page from here, or `npm run dev`.' });
}

// Start from the file on disk so a restart serves at once.
try {
  state.latestJson = fs.readFileSync(path.join(SCAN_DIR, 'latest.json'), 'utf8');
  state.latest = JSON.parse(state.latestJson);
} catch { /* first run */ }

const LOOPBACK = ['127.0.0.1', '::1', 'localhost'];
server.listen(PORT, HOST, async () => {
  log(`Order Flow on http://${HOST.includes(':') ? `[${HOST}]` : HOST}:${PORT} · provider: ${provider.label} (${provider.id}) · ${universe.length} underlyings${AUTH ? ' · password on' : ''}`);
  if (!LOOPBACK.includes(HOST) && !AUTH) log('WARNING: listening beyond this machine with no password. Set MF_BASIC_AUTH=user:password, or put the server behind a proxy that signs people in.');
  if (process.env.TELEGRAM_BOT_TOKEN) {
    try {
      const token = process.env.TELEGRAM_BOT_TOKEN;
      let telegramTaskActive = false;
      const subscriberPoll = async () => {
        if (telegramTaskActive) return;
        telegramTaskActive = true;
        try {
          const pollNow = Date.now();
          await pollCommands({
            token,
            statePath: SUBSCRIBERS_PATH,
            now: pollNow,
            log,
            send: sendTelegram,
            ownerChatId: process.env.TELEGRAM_CHAT_ID,
            handleLive: (symbol, side) => {
              if (!bySymbol.has(symbol)) return liveErrorMessage(symbol, 'unknown or unsupported symbol.');
              const market = state.latest;
              if (!market?.series?.some(series => series?.s === symbol)) return liveErrorMessage(symbol, 'no captured snapshot is available yet.');
              let spotReading = null;
              let futureReading = null;
              try { spotReading = provider.spots?.()?.[symbol] ?? null; } catch { /* use the captured market spot */ }
              try { futureReading = provider.ticksFor?.({ symbols: [symbol] })?.futures?.[symbol] ?? null; } catch { /* report unavailable cache */ }
              return liveSnapshotMessage({ symbol, side, market, spotReading, futureReading });
            },
            handleJournal: () => formatJournalMessage(
              loadObservations(path.join(DATA_DIR, 'observations.json')),
              marketParts(Date.now()).dateKey,
            ),
            handleObs: symbol => obsSnapshotMessage({
              symbol,
              observations: loadObservations(path.join(DATA_DIR, 'observations.json')),
            }),
            handleOi: (symbol, strike) => oiSnapshotMessage({ symbol, strike, market: state.latest }),
            isKnownSymbol: symbol => bySymbol.has(symbol),
          });
          const observations = loadObservations(path.join(DATA_DIR, 'observations.json'));
          const watchedSymbols = [...new Set(loadSubscribers(SUBSCRIBERS_PATH).subscribers
            .flatMap(subscriber => (subscriber.alerts ?? []))
            .filter(alert => alert.type === 'buildup')
            .map(alert => alert.symbol))];
          await flushScheduledDigests({
            digestState: alertDigestState,
            now: pollNow,
            broadcastChatIds: activeChatIds(loadSubscribers(SUBSCRIBERS_PATH)),
            observations,
            watchedSymbols,
            planMarket: state.latest,
            ownerChatId: process.env.TELEGRAM_CHAT_ID ?? null,
            send: sendTelegram,
            log,
          });
          const weeklyDate = weeklyReviewDue(pollNow, alertDigestState.weeklyReviewSentDay ?? null);
          if (weeklyDate) {
            alertDigestState.weeklyReviewSentDay = weeklyDate;
            const weeklyMessage = weeklyReviewMessage(observations, pollNow);
            if (weeklyMessage) await sendOwnerAndSubscribers(weeklyMessage);
          }
        } catch (error) {
          log('telegram background task failed:', String(error?.message || error));
        } finally {
          telegramTaskActive = false;
        }
      };
      const timer = setInterval(() => { void subscriberPoll(); }, 5000);
      timer.unref();
    } catch (error) {
      log('telegram polling did not start:', String(error?.message || error));
    }
  }
  try {
    await provider.init?.();
    state.ready = true;
    let mcxTaskErrorLogged = false;
    const runMcxWatch = async () => {
      const pollAt = Date.now();
      const poll = await mcxWatchPoll(pollAt, {
        dataDir: DATA_DIR,
        sendLevels: sendOwnerAndSubscribers,
        log,
        // LIVE TICKS FIRST (C4): the 6 MCX futures ride the provider WS —
        // read the built session series instead of burning REST quote quota.
        quoteSource: () => {
          const series = state.latestJson?.series ?? [];
          const live = {};
          for (const item of series) {
            if (item?.exchange !== 'MCX' || !item?.s) continue;
            const rows = Array.isArray(item.r) ? item.r : [];
            const last = rows.at(-1);
            live[String(item.securityId ?? '')] = {
              lastPrice: Number(item.sp),
              previousClose: Number(item.pc),
              oi: Number.isFinite(last?.[4]) ? last[4] : undefined,
              high: undefined,
              low: undefined,
            };
          }
          return live;
        },
      });
      await mcxEveningBrief(pollAt, {
        dataDir: DATA_DIR,
        quotes: poll?.quotes ?? {},
        sendOwner: sendTelegram,
        log,
      });
    };
    const safeMcxWatch = () => {
      void runMcxWatch().catch(error => {
        if (mcxTaskErrorLogged) return;
        mcxTaskErrorLogged = true;
        log('mcx: background poll stopped after unexpected error:', String(error?.message || error));
      });
    };
    safeMcxWatch();
    const mcxWatchTimer = setInterval(safeMcxWatch, 60_000);
    mcxWatchTimer.unref?.();
  } catch (error) {
    state.lastError = { at: Date.now(), message: `Provider failed to start: ${error?.message || error}` };
    log(state.lastError.message);
    return;
  }
  void futuresWarmPass();
  await build();
  schedule();
  capture.start();

  // Owner's 6-step morning scan — SHADOW build of the backtested config
  // (scripts/morningScanBacktest.mjs v3: +12.40R / 15 trades, Nov 13–Dec 4).
  // Fires once per weekday inside the 10:30–10:45 IST window: owner-only
  // [SCAN] telegram + server/data/morning-scan/<date>.json + /api/morning-scan.
  // Never touches cards, the journal, or subscribers.
  let morningScanSentDate = null;
  const morningScanTick = async () => {
    try {
      const nowIst = new Date(Date.now() + 19_800_000);
      const weekday = nowIst.getUTCDay() >= 1 && nowIst.getUTCDay() <= 5;
      const minute = nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes();
      const date = nowIst.toISOString().slice(0, 10);
      const inWindow = weekday && minute >= 630 && minute <= 645; // 10:30–10:45
      if (!inWindow || morningScanSentDate === date) return;
      const scanDir = path.join(DATA_DIR, 'dhan', date);
      if (!fs.existsSync(scanDir)) return;
      const hhmmFiles = fs.readdirSync(scanDir).filter(f => /^\d{4}\.json$/.test(f)).sort();
      const latest = hhmmFiles.filter(f => f.slice(0, 4) <= `${String(nowIst.getUTCHours()).padStart(2, '0')}${String(nowIst.getUTCMinutes()).padStart(2, '0')}`).at(-1);
      const open = hhmmFiles.find(f => f.slice(0, 4) >= '0915') ?? hhmmFiles[0];
      if (!latest || !open) return;
      const snapshot = JSON.parse(fs.readFileSync(path.join(scanDir, latest), 'utf8'));
      const openSnapshot = JSON.parse(fs.readFileSync(path.join(scanDir, open), 'utf8'));
      const readFutDaily = symbol => fs.readFileSync(path.join(DATA_DIR, 'fut-daily', `${symbol}.json`), 'utf8');
      const scan = runMorningScan({ date, snapshot, openSnapshot, readFutDaily });
      const record = { date, at: Date.now(), trigger: latest, ...scan };
      fs.mkdirSync(path.join(DATA_DIR, 'morning-scan'), { recursive: true });
      fs.writeFileSync(path.join(DATA_DIR, 'morning-scan', `${date}.json`), JSON.stringify(record, null, 1));
      morningScanSentDate = date;
      log(`morning scan: ${scan.fires.length} fire(s) · NIFTY ${scan.niftySide} (${scan.niftyPct}%)`);
      const message = scanMessage(scan, date, `${latest.slice(0, 2)}:${latest.slice(2)} IST`);
      const ownerChatId = process.env.TELEGRAM_CHAT_ID == null ? null : String(process.env.TELEGRAM_CHAT_ID);
      if (ownerChatId) {
        const result = await sendTelegram(message, { chatId: ownerChatId });
        if (!result?.sent) log(`morning scan telegram not sent (${result?.reason ?? 'unknown'})`);
      } else log('morning scan telegram skipped — owner chat not configured');
    } catch (error) {
      log('morning scan failed:', String(error?.message || error));
    }
  };
  const morningScanTimer = setInterval(() => { void morningScanTick(); }, 60_000);
  morningScanTimer.unref?.();
});
