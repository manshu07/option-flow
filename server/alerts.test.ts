import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAlertDigestState, evaluateAlerts, flushScheduledDigests, nextDayPlanMessage, runAlerts } from './alerts.mjs';

const NOW = Date.parse('2026-11-16T04:17:00Z'); // 09:47 IST
const MINUTE = 60_000;

function market(rows: number[][], spot = 25_048, prevClose = 25_144): unknown {
  return {
    date: '2026-11-16',
    series: [{ s: 'NIFTY', k: 'index', e: '2026-11-26', t: NOW, sp: spot, pc: prevClose, r: rows }],
  };
}

const rows: number[][] = [
  [25_100, 1, 90, 80, 1_400_000, 900_000, 50_000], // PE OI day +55%
  [25_200, 0, 120, 110, 700_000, 650_000, 30_000], // CE OI day +7%
  [24_800, 0, 15, 14, 20_000, 19_000, 5_000], // dust strike
];
const tempDirs: string[] = [];

function tempRules() {
  const dir = mkdtempSync(join(tmpdir(), 'order-flow-wall-shift-'));
  tempDirs.push(dir);
  const path = join(dir, 'alerts.json');
  writeFileSync(path, JSON.stringify({ rules: [] }));
  return path;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const rules = [
  { id: 'nifty-level', type: 'level', symbol: 'NIFTY', below: 25_054, above: 25_246, label: 'NIFTY level' },
  { id: 'nifty-buildup', type: 'buildup', symbol: 'NIFTY', label: 'NIFTY' },
  { id: 'nifty-oi-spike', type: 'oi-spike', symbol: 'NIFTY', oiChangePctMin: 30, oiMin: 500_000, top: 3, label: 'NIFTY OI spikes' },
];

describe('evaluateAlerts', () => {
  it('fires level and oi-spike alerts; buildup needs the day price floor', () => {
    const state = new Map();
    // Spot 25048 vs prev 25144 = −0.38%: under the 0.5% day price floor, so
    // the board's own semantics correctly hold the build-up back.
    const messages = evaluateAlerts(market(rows), rules, state, NOW);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain('NIFTY level');
    expect(messages[0]).toContain('25048');
    expect(messages[1]).toContain('25100PE +56%'); // (1.4M − 0.9M) / 0.9M, rounded
  });

  it('holds the 10-minute cooldown for level, and fires again after it passes', () => {
    const state = new Map();
    evaluateAlerts(market(rows), rules, state, NOW);
    expect(evaluateAlerts(market(rows), rules, state, NOW + 5 * MINUTE)).toHaveLength(0); // level + oi-spike both held
    const later = evaluateAlerts(market(rows), rules, state, NOW + 11 * MINUTE);
    expect(later).toHaveLength(1); // the level again; oi-spike stays once-per-day
    expect(later[0]).toContain('NIFTY level');
  });

  it('fires the oi-spike once per session date even across cooldown windows', () => {
    const state = new Map();
    evaluateAlerts(market(rows), rules, state, NOW);
    const second = evaluateAlerts(market(rows), rules, state, NOW + 20 * MINUTE);
    expect(second.every(text => !text.includes('OI spikes'))).toBe(true);
  });

  it('stays silent when moves are inside the noise floors', () => {
    const quietRows: number[][] = [[25_100, 1, 90, 89, 1_005_000, 1_000_000, 50_000]];
    const state = new Map();
    const messages = evaluateAlerts(market(quietRows, 25_148, 25_144), rules, state, NOW);
    expect(messages).toHaveLength(0);
  });

  it('builds a top-movers digest ranked by day change with chain OI added', () => {
    const state = new Map();
    const moversMarket = {
      date: '2026-11-16',
      series: [
        { s: 'POWERINDIA', sp: 33_500, pc: 29_900, r: [[1, 0, 100, 90, 2_200_000, 200_000, 1]] },
        { s: 'MANAPPURAM', sp: 304, pc: 307.25, r: [[1, 1, 100, 90, 3_600_000, 3_000_000, 1]] },
        { s: 'SONACOMS', sp: 918, pc: 919, r: [[1, 0, 100, 90, 100_000, 100_000, 1]] },
      ],
    };
    const messages = evaluateAlerts(moversMarket, [{ id: 'digest', type: 'top-movers', top: 2, cooldownMin: 30 }], state, NOW);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('TOP MOVERS');
    expect(messages[0]).toContain('POWERINDIA +12.04%');
    expect(messages[0]).toContain('MANAPPURAM -1.06%');
    // repeat within the 30-minute cooldown stays silent
    expect(evaluateAlerts(moversMarket, [{ id: 'digest', type: 'top-movers', top: 2, cooldownMin: 30 }], state, NOW + 5 * MINUTE)).toHaveLength(0);
  });

  it('fires only inside the 09:30-15:00 IST alert window', () => {
    const state = new Map();
    // 07:30 IST — before the window
    expect(evaluateAlerts(market(rows), rules, state, Date.parse('2026-11-16T02:00:00Z'))).toHaveLength(0);
    // 15:45 IST — after the last fire
    expect(evaluateAlerts(market(rows), rules, state, Date.parse('2026-11-16T10:15:00Z'))).toHaveLength(0);
    // 09:47 IST — inside
    expect(evaluateAlerts(market(rows), rules, state, Date.parse('2026-11-16T04:17:00Z')).length).toBeGreaterThan(0);
  });

  it('skips rules for symbols the market file does not carry', () => {
    const state = new Map();
    const messages = evaluateAlerts(market(rows), [{ id: 'x', type: 'level', symbol: 'BANKNIFTY', below: 50_000 }], state, NOW);
    expect(messages).toHaveLength(0);
  });
});

describe('15:45 subscriber EOD report', () => {
  const close = Date.parse('2026-11-16T10:15:00Z'); // 15:45 IST

  it('combines daily movers, build-ups, levels, journal outcomes, and numeric tally', async () => {
    const digestState = createAlertDigestState();
    digestState.dayKey = '2026-11-16';
    digestState.dailyEvents.set('top-movers:movers', {
      rule: { id: 'movers', type: 'top-movers' },
      items: ['• 1. <b>POWERINDIA</b> +12.04% OI+2.0M'],
    });
    digestState.dailyEvents.set('buildup:tmpv', {
      rule: { id: 'tmpv', type: 'buildup' },
      items: ['• <b>TMPV</b> +5.16% · OI +2.9M · long'],
    });
    digestState.dailyEvents.set('level:nifty', {
      rule: { id: 'nifty', type: 'level' },
      items: ['• <b>NIFTY above Friday high</b> spot 25246'],
    });
    const observations = [
      { date: '2026-11-16', symbol: 'TMPV', strike: 265, side: 'PE', quality: 0.99, outcome: { status: 'tgt1', r: 1.22 } },
      { date: '2026-11-16', symbol: 'BANKNIFTY', strike: 61600, side: 'CE', quality: 0.88, outcome: { status: 'sl', r: -1 } },
      { date: '2026-11-16', symbol: 'SONACOMS', strike: 920, side: 'CE', quality: 0.91 },
    ];
    const send = vi.fn(async (_text: string, _options?: { chatId: number; parseMode: string; retry: boolean }) => ({ sent: true }));

    const result = await flushScheduledDigests({ digestState, now: close, broadcastChatIds: [456], observations, send });

    expect(result).toMatchObject({ sent: 1, messages: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    const [message, options] = send.mock.calls[0];
    expect(options).toMatchObject({ chatId: 456, parseMode: 'HTML', retry: true });
    expect(message).toContain('<b>Top movers</b>');
    expect(message).toContain('<b>Build-ups</b>');
    expect(message).toContain('<b>Levels touched</b>');
    expect(message).toContain('<b>Journal</b>');
    expect(message).toContain('Status: TGT1 done');
    expect(message).toContain('Status: SL hit');
    expect(message).toContain('not investment advice');
    expect(message).not.toContain('0.99');
    expect(message.length).toBeLessThan(900);
  });

  it('splits a long EOD report into report and journal messages under 900 chars', async () => {
    const digestState = createAlertDigestState();
    digestState.dayKey = '2026-11-16';
    for (let index = 0; index < 12; index++) {
      const id = `build-${index}`;
      digestState.dailyEvents.set(`buildup:${id}`, {
        rule: { id, type: 'buildup' },
        items: [`• <b>${'SYMBOL'.repeat(5)}${index}</b> +5.16% · OI +2.9M · long`],
      });
    }
    const observations = Array.from({ length: 30 }, (_, index) => ({
      date: '2026-11-16',
      symbol: `OBSERVATION${index}`,
      strike: 100 + index,
      side: 'CE',
      outcome: { status: index % 2 ? 'sl' : 'tgt1', r: index % 2 ? -1 : 1.22 },
    }));
    const sent: string[] = [];
    const send = vi.fn(async (text: string) => { sent.push(text); return { sent: true }; });

    const result = await flushScheduledDigests({ digestState, now: close, broadcastChatIds: [457], observations, send });

    expect(result).toMatchObject({ sent: 2, messages: 2 });
    expect(sent).toHaveLength(2);
    expect(sent.every(text => text.length < 900 && text.includes('not investment advice'))).toBe(true);
    expect(sent[0]).toContain('<b>Build-ups</b>');
    expect(sent[1]).toContain('<b>Journal</b>');
  });
});

describe('OI wall-shift digest', () => {
  it('captures day baselines, detects strike/OI movement, and delivers only in a digest to subscribers', async () => {
    const rulesPath = tempRules();
    const digestState = createAlertDigestState();
    const alertState = new Map();
    const sent: Array<{ text: string; options?: { chatId?: number; parseMode?: string; retry?: boolean } }> = [];
    const send = vi.fn(async (text: string, options?: { chatId?: number; parseMode?: string; retry?: boolean }) => {
      sent.push({ text, options });
      return { sent: true };
    });
    const marketAt = (at: number, rows: number[][]) => ({
      date: '2026-11-16',
      t: at,
      series: [{ s: 'NIFTY', sp: 100, pc: 100, r: rows }],
    });
    const baseline = [
      [110, 0, 10, 9, 1_000, 900, 1],
      [120, 0, 10, 9, 800, 700, 1],
      [90, 1, 10, 9, 1_000, 900, 1],
      [80, 1, 10, 9, 900, 800, 1],
    ];
    const moved = [
      [110, 0, 10, 9, 900, 900, 1],
      [120, 0, 10, 9, 1_200, 700, 1],
      [90, 1, 10, 9, 700, 900, 1],
      [80, 1, 10, 9, 500, 800, 1],
    ];

    await runAlerts(marketAt(NOW, baseline), { rulesPath, state: alertState, digestState, now: NOW, send, broadcastChatIds: [701] });
    expect(send).not.toHaveBeenCalled();
    expect(digestState.wallBaselines.get('NIFTY')).toMatchObject({ ce: { strike: 110, oi: 1000 }, pe: { strike: 90, oi: 1000 } });

    await runAlerts(marketAt(NOW + 10 * MINUTE, moved), { rulesPath, state: alertState, digestState, now: NOW + 10 * MINUTE, send, broadcastChatIds: [701] });
    expect(send).toHaveBeenCalledTimes(1); // owner keeps the combined immediate path
    expect(sent[0].options?.chatId).toBeUndefined();
    expect(sent[0].text).toContain('CE wall moved 110→120');
    expect(sent[0].text).toContain('PE wall OI −30%');
    expect(digestState.pending.size).toBe(1);

    await flushScheduledDigests({ digestState, now: Date.parse('2026-11-16T10:15:00Z'), broadcastChatIds: [701], send });
    expect(send).toHaveBeenCalledTimes(2);
    expect(sent[1].text).toContain('<b>Support/Resistance moved</b>');
    expect(sent[1].options).toMatchObject({ chatId: 701, parseMode: 'HTML', retry: true });
    expect(sent[1].text).toContain('not investment advice');
  });
});

describe('gamma unwind digest', () => {
  it('baselines the first top-three gamma strikes and emits a once-only 25% OI shed line', async () => {
    vi.stubEnv('GAMMA_SYMBOLS', 'NIFTY');
    vi.stubEnv('GAMMA_RISK_FREE', '0.065');
    vi.stubEnv('TELEGRAM_CHAT_ID', '999999');
    const rulesPath = tempRules();
    const digestState = createAlertDigestState();
    const state = new Map();
    const send: Array<{ text: string; options?: { chatId?: number; parseMode?: string; retry?: boolean } }> = [];
    const sendMock = vi.fn(async (text: string, options?: { chatId?: number; parseMode?: string; retry?: boolean }) => {
      send.push({ text, options });
      return { sent: true };
    });
    const spot = 25_000;
    const strikeList = [24_000, 24_500, 24_950, 25_000, 25_050, 25_500, 26_000];
    const baseRows = strikeList.flatMap(strike => [0, 1].map(side => {
      const intrinsic = side === 0 ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
      const premium = intrinsic + Math.max(5, intrinsic * 0.05);
      const oi = strike === 25_000 && side === 0 ? 500_000
        : strike === 25_000 && side === 1 ? 400_000
          : (strike === 24_000 && side === 1) || (strike === 26_000 && side === 0) ? 1_000_000
            : 100_000;
      return [strike, side, premium, Math.max(0.1, premium - 1), oi, oi * 0.9, 1000, 900, premium, 20];
    }));
    const marketAt = (t: number, rows: number[][]) => ({
      date: '2026-11-16',
      t,
      series: [{ s: 'NIFTY', t, sp: spot, pc: 24_900, atm: 25_000, e: '2026-11-19', lot: 50, r: rows }],
    });
    const baseMarket = marketAt(NOW, baseRows);

    await runAlerts(baseMarket, { rulesPath, state, digestState, now: NOW, send: sendMock, broadcastChatIds: [711] });
    const baseline = digestState.gammaUnwindBaselines.get('NIFTY');
    expect(baseline).toHaveLength(3);
    const target = baseline.find((row: { strike: number; side: string }) => !(row.strike === 24_000 && row.side === 'PE') && !(row.strike === 26_000 && row.side === 'CE'));
    expect(target).toBeTruthy();

    const currentRows = baseRows.map(row => row[0] === target.strike && row[1] === (target.side === 'CE' ? 0 : 1)
      ? [row[0], row[1], row[2], row[3], Math.floor(target.oi * 0.69), row[5], row[6], row[7], row[8], row[9]]
      : row);
    await runAlerts(marketAt(NOW + 60_000, currentRows), { rulesPath, state, digestState, now: NOW + 60_000, send: sendMock, broadcastChatIds: [711] });
    expect(sendMock).not.toHaveBeenCalled(); // unwind is digest-only, not instant
    expect(digestState.pending.size).toBe(1);
    await runAlerts(marketAt(NOW + 2 * 60_000, currentRows), { rulesPath, state, digestState, now: NOW + 2 * 60_000, send: sendMock, broadcastChatIds: [711] });
    expect(digestState.gammaUnwindFired.size).toBe(1);
    expect(digestState.pending.size).toBe(1);

    await flushScheduledDigests({ digestState, now: Date.parse('2026-11-16T10:15:00Z'), broadcastChatIds: [711], send: sendMock });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(send[0].text).toContain('Big exit: <b>NIFTY');
    expect(send[0].text).toContain('OI');
    expect(send[0].text).toContain('not investment advice');
    expect(send[0].options).toMatchObject({ chatId: 711, parseMode: 'HTML', retry: true });
  });
});

describe('subscriber observation digest section', () => {
  const cards = [
    { date: '2026-11-17', at: NOW - 40 * MINUTE, symbol: 'DELHIVERY', strike: 455, side: 'CE', expiry: '2026-11-23', entry: 8.15, sl: 4.48, tgt1: 12.63, tgt2: 15.49, quality: 0.93 },
    { date: '2026-11-17', at: NOW - 10 * MINUTE, symbol: 'TMPV', strike: 265, side: 'PE', expiry: '2026-11-23', entry: 5.95, sl: 3.27, tgt1: 9.22, tgt2: 11.31, quality: 0.93 },
    { date: '2026-11-17', at: NOW - 5 * MINUTE, symbol: 'PNB', strike: 151, side: 'CE', expiry: '2026-11-23', entry: 2.09, sl: 1.15, tgt1: 3.24, tgt2: 3.97, quality: 0.9 },
    { date: '2026-11-17', at: NOW - 2 * MINUTE, symbol: 'ITC', strike: 292.5, side: 'PE', expiry: '2026-11-23', entry: 3, sl: 1.65, tgt1: 4.65, tgt2: 5.7, quality: 0.9 },
    { date: '2026-11-17', at: NOW - MINUTE, symbol: 'OLD', strike: 100, side: 'CE', expiry: '2026-11-23', entry: 5, sl: 2.75, tgt1: 7.75, tgt2: 9.5, outcome: { status: 'open' } }
  ];

  it('takes the three newest fresh cards and never leaks attribution', async () => {
    const { observationDigestLines } = await import('./alerts.mjs');
    const lines = observationDigestLines(cards, NOW - 60 * MINUTE);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('ITC 292.5PE');
    expect(lines[1]).toContain('PNB 151CE');
    expect(lines[2]).toContain('TMPV 265PE');
    const text = lines.join('\n');
    expect(text).not.toMatch(/jev|quality|watch|advisor|model/i);
    expect(text).toContain('23-Nov (6 DTE)');
    expect(text).toContain('entry ₹5.95');
  });

  it('appends an Observations section before the footer in the digest', async () => {
    const sent: { text: string; chatId?: number }[] = [];
    const digestState = createAlertDigestState() as any;
    digestState.lastDigestAt = NOW - 60 * MINUTE;
    const result = await flushScheduledDigests({
      digestState,
      now: Date.parse('2026-11-16T10:15:00Z'), // 15:45 IST — EOD digest slot
      broadcastChatIds: [711],
      observations: cards,
      send: async (text: string, options?: { chatId?: number }) => { sent.push({ text, chatId: options?.chatId }); return { sent: true }; },
      log: () => {},
    });
    expect(result.sent).toBe(1);
    expect(sent[0].text).toContain('Observations');
    expect(sent[0].text).toContain('ITC 292.5PE');
    expect(sent[0].text).not.toMatch(/jev|quality|watch/i);
    expect(sent[0].text.trimEnd().endsWith('to opt out')).toBe(true);
    expect(digestState.lastDigestAt).toBe(Date.parse('2026-11-16T10:15:00Z'));
  });
});

describe('next-day watchlist', () => {
  const planRows: number[][] = [
    [26_000, 0, 210, 200, 1_800_000, 1_200_000, 80_000], // CE wall above spot
    [25_000, 1, 95, 85, 1_500_000, 900_000, 60_000], // PE wall below spot
  ];
  const planMarket = () => ({
    date: '2026-11-16',
    series: [{ s: 'NIFTY', k: 'index', e: '2026-11-26', t: NOW, sp: 25_400, pc: 25_144, r: planRows }],
  });
  const buildupEvents = () => new Map([
    ['buildup:nifty-buildup', { rule: { type: 'buildup', id: 'nifty-buildup', symbol: 'NIFTY' }, items: [] }],
  ]);

  it('renders bias, close, OI and walls for fired build-up symbols with the next session date', () => {
    const message = nextDayPlanMessage(planMarket(), buildupEvents());
    expect(message).toContain('🎯 <b>Next-day watchlist</b> · 2026-11-17');
    expect(message).toContain('<b>NIFTY</b> — Buy side');
    expect(message).toContain('R1 26000 · R2 — · S1 25000 · S2 — · watch 26000 CE');
    expect(message).toContain('R = ceiling (CE OI)');
    expect(message).toContain('📊 educational market-data digest');
    expect(message).not.toMatch(/jev|quality|advisor|watch probability/i);
  });

  it('falls back to top movers when the fired symbol has no series — the plan is never a one-line fragment', () => {
    const unknown = new Map([['buildup:x', { rule: { type: 'buildup', id: 'x', symbol: 'NOBODY' }, items: [] }]]);
    // Owner 2026-12-01: a day with one unknown fired symbol still owes a full
    // plan — the un-fired top movers pad the list instead of returning null.
    const plan = nextDayPlanMessage(planMarket(), unknown);
    expect(plan).toContain('<b>NIFTY</b>');
    const fallback = nextDayPlanMessage(planMarket(), new Map());
    expect(fallback).toContain('<b>NIFTY</b>');
    expect(nextDayPlanMessage(null, buildupEvents())).toBeNull();
  });

  it('sends the plan as the last message to subscribers and once to the owner chat', async () => {
    const sent: { text: string; chatId?: number }[] = [];
    const digestState = createAlertDigestState() as any;
    digestState.dailyEvents.set('buildup:nifty-buildup', { rule: { type: 'buildup', id: 'nifty-buildup', symbol: 'NIFTY' }, items: [] });
    const result = await flushScheduledDigests({
      digestState,
      now: Date.parse('2026-11-16T10:15:00Z'), // 15:45 IST
      broadcastChatIds: [711],
      observations: [],
      planMarket: planMarket(),
      ownerChatId: '999',
      send: async (text: string, options?: { chatId?: number }) => { sent.push({ text, chatId: options?.chatId }); return { sent: true }; },
      log: () => {},
    });
    const plans = sent.filter(item => item.text.includes('Next-day watchlist'));
    expect(plans).toHaveLength(2); // subscriber 711 + owner 999
    expect(plans[0].chatId).toBe(711);
    expect(plans[1].chatId).toBe(999);
    expect(plans[0].text).toContain('NIFTY');
    expect(result.messages).toBeGreaterThanOrEqual(2); // EOD body + plan
  });
});
