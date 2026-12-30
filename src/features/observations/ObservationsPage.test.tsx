import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Card, ObservationsPage, isExpiryPassed } from './ObservationsPage';
import type { ObservationFollowThrough } from './observationModel';
import { normalizeFollowThrough } from './observationModel';

const card = {
  id: 'obs-nifty-25150',
  at: Date.parse('2026-11-16T04:15:00Z'),
  date: '2026-11-16',
  symbol: 'NIFTY',
  bias: 'bullish' as const,
  side: 'CE' as const,
  strike: 25_150,
  expiry: '2026-11-22',
  entry: 1003.2999877929688,
  sl: 551.8149932861328,
  tgt1: 1555.114990234375,
  tgt2: 1906.269989013672,
  tsl: 'after TGT1, trail the stop to entry (cost)',
  support: { strike: 25_100, oi: 2_500_000, changePct: 3.1415926 },
  resistance: { strike: 25_200, oi: 3_500_000, changePct: -1.234567 },
  quality: 0.8,
  strikePickProbability: 0.7,
  oiChangePct: 5,
  pcrAtEntry: 0.874,
  pcrShift: -4.2,
  gamma: {
    gexAtStrike: 1_250_000,
    distanceToFlip: 0.44,
    regime: 'gamma-short' as const,
    flipLevel: 25_180,
    pin: '25250CE',
    notes: ['Wall-based stop sits beyond the gamma flip; dealers may accelerate the move.'],
  },
  disclaimer: 'Educational observation — not trade advice.',
};

type TestCard = Omit<typeof card, 'gamma' | 'pcrAtEntry' | 'pcrShift'> & {
  gamma?: { gexAtStrike: number | null; distanceToFlip: number | null; regime: 'gamma-long' | 'gamma-short' | null; flipLevel: number | null; pin: string | null; notes: string[] } | null;
  pcrAtEntry?: number | null;
  pcrShift?: number | null;
  outcome?: { status?: 'tgt1' | 'sl' | 'open' | 'ambiguous'; followThrough?: ObservationFollowThrough | null };
};
let responseCards: TestCard[];
  const fetchLog: string[] = [];

const evidence = (overrides: Partial<ObservationFollowThrough> = {}): ObservationFollowThrough => ({
  version: 1,
  source: 'raw',
  from: Date.parse('2026-11-16T04:15:00Z'),
  sessionCloseAt: Date.parse('2026-11-16T10:10:00Z'),
  firstAt: Date.parse('2026-11-16T04:16:00Z'),
  lastAt: Date.parse('2026-11-16T10:10:00Z'),
  sampleCount: 355,
  expectedMinutes: 355,
  missingMinutes: 0,
  coverage: 'complete',
  range: { open: 100, high: 220, low: 80, close: 180 },
  touches: { sl: null, tgt1: null, tgt2: null },
  sequence: 'none-observed',
  ...overrides,
});

class MockEventSource {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();
}

const jsonResponse = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-17T04:15:00Z'));
  responseCards = [card, { ...card, id: 'duplicate-id', entry: 999 }];
  vi.stubGlobal('EventSource', MockEventSource);
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    fetchLog.push(url);
    if (url.startsWith('/api/observations')) return Promise.resolve(jsonResponse({ cards: responseCards }));
    if (url === '/api/market') return Promise.resolve(jsonResponse({
      t: Date.parse('2026-11-16T04:15:00Z'),
      series: [{ s: 'NIFTY', sp: 1003.2999877929688, pc: 1_000 }],
    }));
    if (url === '/api/futures/NIFTY') return Promise.resolve(jsonResponse({ months: [{ candles: [] }] }));
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response);
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ObservationsPage cards and table', () => {
  it('shows dated expiry, timestamp age, plain dealer flow, theta, and formatted prices', async () => {
    const { container } = render(<MemoryRouter><ObservationsPage /></MemoryRouter>);

    expect(await screen.findByText('~1003.30')).toBeInTheDocument();
    expect(screen.getAllByText('1003.30').length).toBeGreaterThan(0);
    expect(screen.getByText('551.81')).toBeInTheDocument();
    expect(screen.getByText('1555.11')).toBeInTheDocument();
    expect(screen.getByText('1906.27')).toBeInTheDocument();
    expect(screen.getByText('PCR 0.87 (−4% 15m)')).toBeInTheDocument();
    expect(screen.queryByText('~999.00')).not.toBeInTheDocument();
    expect(screen.getByText(/3\.14%/)).toBeInTheDocument();
    expect(screen.getByText(/-1\.23%/)).toBeInTheDocument();
    expect(screen.getByText('25150CE · 22-Nov (6 DTE)')).toBeInTheDocument();
    expect(screen.getByText('16-Nov · 09:45 IST · 1d ago')).toBeInTheDocument();
    expect(screen.getByText('📐 Dealer flow: TREND below 25,180 — moves can accelerate · pin 25250CE')).toBeInTheDocument();
    expect(screen.getByText('⏳ 6 DTE — theta eats the premium daily; if TGT1 is not hit by 14:30, exit.')).toBeInTheDocument();
    expect(screen.getByText(/Wall-based stop sits beyond the dealer-flow level/)).toBeInTheDocument();
    expect(container.textContent).not.toContain('Γ regime');
    expect(container.textContent?.toLowerCase()).not.toContain('gamma');
    expect(screen.queryByText(/1003\.2999877929688/)).not.toBeInTheDocument();
    // Clock is mocked to 2026-11-17 (see beforeEach): the fixture card
    // (expiry 2026-11-22) is open and UNEXPIRED on that clock — ACTIVE, and
    // no expired segment may appear.
    expect(container.querySelector('.observations__status')).toHaveTextContent('1 ACTIVE (open, unexpired) · 0 aaj ke');
    expect(container.querySelector('.observations__status')).not.toHaveTextContent('EXPIRED');
    expect(screen.getByText('Post-call verification').parentElement).toHaveTextContent('Recorded journal status: —');
    expect(screen.getByText('Post-call evidence unavailable; no sampled verification is attached.')).toBeInTheDocument();
  });

  it('renders complete evidence, TGT2, and the post-SL disclaimer without changing journal status', async () => {
    responseCards = [{ ...card, outcome: {
      status: 'sl',
      followThrough: evidence({
        touches: {
          sl: { at: Date.parse('2026-11-16T05:00:00Z'), after: Date.parse('2026-11-16T05:00:00Z'), source: 'ltp' },
          tgt1: { at: Date.parse('2026-11-16T06:00:00Z'), after: Date.parse('2026-11-16T06:00:00Z'), source: 'ltp' },
          tgt2: { at: Date.parse('2026-11-16T07:00:00Z'), after: Date.parse('2026-11-16T06:30:00Z'), source: 'day-range' },
        },
        sequence: 'sl-first',
      }),
    } }];
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);

    expect(await screen.findByText('Post-call sampled O/H/L/C')).toBeInTheDocument();
    expect(screen.getByText('100.00 / 220.00 / 80.00 / 180.00')).toBeInTheDocument();
    expect(screen.getByText(/Highest target observed: TGT2/)).toBeInTheDocument();
    expect(screen.getByText(/Later target touches are post-SL price movement, not a successful trade/)).toBeInTheDocument();
    expect(screen.getByText(/Touch observed · capture 16-Nov 10:30 IST/)).toBeInTheDocument();
    expect(screen.getByText(/Touch observed · capture 16-Nov 11:30 IST/)).toBeInTheDocument();
    expect(screen.getByText(/Touch observed · range interval \(16-Nov 12:00 IST–16-Nov 12:30 IST\]/)).toBeInTheDocument();
    expect(screen.getByText('Post-call verification').parentElement).toHaveTextContent('Recorded journal status: SL');
  });

  it('labels no-touch levels as not-observed-in-sampled-minutes when coverage is partial/missing', async () => {
    responseCards = [{ ...card, outcome: { status: 'open', followThrough: evidence({ coverage: 'partial', missingMinutes: 3, sampleCount: 352 }) } }];
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    expect(await screen.findByText('Post-call sampled O/H/L/C')).toBeInTheDocument();
    const sec = screen.getByText('Post-call sampled O/H/L/C').closest('section');
    expect(sec?.textContent).toContain('SL Not observed in sampled minutes (coverage partial)');
    expect(sec?.textContent).toContain('TGT1 Not touched — sampled max ₹220 < level');
    expect(sec?.textContent).toContain('TGT2 Not touched — sampled max ₹220 < level');

    cleanup();
    responseCards = [{ ...card, outcome: { status: 'ambiguous', followThrough: evidence({ coverage: 'missing', missingMinutes: 355, sampleCount: 0, firstAt: null, lastAt: null }) } }];
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    const inv = screen.queryByText(/saved report is invalid/);
    console.log('INV:', inv ? 'invalid-fallback rendered' : 'not-rendered');
    await new Promise(r => setTimeout(r, 800));
    console.log('FETCHLOG:', JSON.stringify(fetchLog));
    expect(screen.getByText(/Coverage is missing; 355 minute samples are missing/)).toBeInTheDocument();
    expect(screen.getAllByText(/coverage missing/).length).toBeGreaterThan(0);
  });

  it('states when SL and target order is ambiguous', async () => {
    responseCards = [{ ...card, outcome: { status: 'ambiguous', followThrough: evidence({
      touches: {
        sl: { at: card.at + 120_000, after: card.at + 60_000, source: 'day-range' },
        tgt1: { at: card.at + 120_000, after: card.at + 60_000, source: 'day-range' }, tgt2: null,
      },
      sequence: 'ambiguous',
    }) } }];
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    expect(await screen.findByText('SL/target order unknown; do not infer trade outcome from touch order.')).toBeInTheDocument();
  });

  it('renders a safe fallback for invalid persisted capture times', async () => {
    responseCards = [{ ...card, outcome: { status: 'open', followThrough: evidence({ firstAt: 1e30 }) } }];
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    expect(await screen.findByText('Post-call evidence unavailable; the saved report is invalid.')).toBeInTheDocument();
  });

  it('adds a futures-labelled post-entry row without changing option evidence or the recorded outcome', async () => {
    responseCards = [{ ...card, outcome: { status: 'tgt1', followThrough: evidence({ futures: {
      high: 25_600.25, low: 25_010, from: Date.parse('2026-11-16T09:46:00+05:30'), to: Date.parse('2026-11-16T12:15:00+05:30'),
    } }) } }];
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    expect(await screen.findByText('Futures after entry:')).toBeInTheDocument();
    expect(screen.getByText('H 25600.25 / L 25010.00')).toBeInTheDocument();
    expect(screen.getByText('Post-call sampled O/H/L/C')).toBeInTheDocument();
    expect(screen.getByText('Recorded journal status:', { exact: false }).parentElement).toHaveTextContent('TGT1');
    expect(screen.queryByText(/Spot after entry/)).not.toBeInTheDocument();
  });

  it('adds no futures line for close-only/legacy reports or malformed optional range data', async () => {
    responseCards = [{ ...card, outcome: { status: 'open', followThrough: evidence({ futures: null }) } }];
    const first = render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    await screen.findByText('Post-call sampled O/H/L/C');
    expect(screen.queryByText('Futures after entry:')).not.toBeInTheDocument();
    first.unmount();
    responseCards = [{ ...card, outcome: { status: 'open', followThrough: evidence({ futures: { high: NaN, low: 1, from: card.at, to: card.at + 60_000 } }) } }];
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    expect(await screen.findByText('Post-call sampled O/H/L/C')).toBeInTheDocument();
    expect(screen.queryByText('Futures after entry:')).not.toBeInTheDocument();
  });

  it('strengthens the theta line at two DTE and omits it at twenty DTE', async () => {
    responseCards = [{ ...card, expiry: '2026-11-18' }];
    const first = render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    expect(await screen.findByText('⏳ 2 DTE — expiry-week decay is brutal; treat as a same-day trade only.')).toBeInTheDocument();
    first.unmount();

    responseCards = [{ ...card, expiry: '2026-12-06' }];
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    expect(await screen.findByText('25150CE · 06-Dec (20 DTE)')).toBeInTheDocument();
    expect(screen.queryByText(/theta eats|expiry-week decay/)).not.toBeInTheDocument();
  });

  it('omits the dealer-flow sentence when the Gamma flip is unavailable', async () => {
    responseCards = [{ ...card, gamma: { ...card.gamma, flipLevel: null } }];
    const { container } = render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    await screen.findByText('25150CE · 22-Nov (6 DTE)');
    expect(container.textContent).not.toContain('Dealer flow:');
    expect(container.textContent).not.toContain('Γ regime');
  });

  it('lets the reader choose how many entries a page holds, and remembers it', async () => {
    responseCards = Array.from({ length: 45 }, (_, index) => ({
      ...card,
      id: `size-${index}`,
      symbol: `SZ${String(index).padStart(2, '0')}`,
      at: card.at + index * 60_000,
    }));
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);

    expect(await screen.findByText('1–10 of 45')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: '20' }));
    expect(await screen.findByText('1–20 of 45')).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(20);
    expect(localStorage.getItem('observations.pageSize:v1')).toBe('"20"'); // remembered store keeps JSON

    fireEvent.click(screen.getByRole('radio', { name: '50' }));
    expect(await screen.findByText('1–45 of 45')).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(45);
    // Changing the size returns to the first page.
    fireEvent.click(screen.getByRole('radio', { name: '10' }));
    expect(await screen.findByText('1–10 of 45')).toBeInTheDocument();
  });

  it('searches cards before pagination, resets to page 1, and remembers the query', async () => {
    responseCards = Array.from({ length: 25 }, (_, index) => ({
      ...card,
      id: `search-${index}`,
      symbol: index % 5 === 0 ? `IREDA${index}` : `SYM${String(index).padStart(2, '0')}`,
      at: card.at + index * 60_000,
    }));
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    expect(await screen.findByText('1–10 of 25')).toBeInTheDocument();

    const search = screen.getByRole('searchbox', { name: 'Search observations' });
    fireEvent.change(search, { target: { value: 'ireda' } });
    // 5 IREDA cards survive the search; the count reflects the filtered list.
    expect(await screen.findByText('1–5 of 5')).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(5);
    expect(localStorage.getItem('observations.search:v1')).toBe('"ireda"');

    fireEvent.change(search, { target: { value: 'zzz-no-match' } });
    expect(await screen.findByText('No matches')).toBeInTheDocument();
    expect(screen.queryAllByRole('article')).toHaveLength(0);

    fireEvent.change(search, { target: { value: '' } });
    expect(await screen.findByText('1–10 of 25')).toBeInTheDocument();
  });

  it('renders ten newest cards per page in both views and remembers the table choice', async () => {
    responseCards = Array.from({ length: 21 }, (_, index) => ({
      ...card,
      id: `obs-${index}`,
      symbol: `SYM${String(index).padStart(2, '0')}`,
      at: card.at + index * 60_000,
      ...(index === 20 ? { outcome: { status: 'tgt1' as const } } : {}),
    }));
    const { unmount } = render(<MemoryRouter><ObservationsPage /></MemoryRouter>);

    expect(await screen.findByText('1–10 of 21')).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(10);
    expect(screen.getAllByRole('heading', { level: 3 })[0]).toHaveTextContent('SYM20');
    fireEvent.click(screen.getByRole('button', { name: 'Next ›' }));
    expect(screen.getByText('11–20 of 21')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'Table' }));
    const table = await screen.findByRole('table');
    expect(screen.getByText('1–10 of 21')).toBeInTheDocument();
    expect(within(table).getAllByRole('columnheader').map(header => header.textContent)).toEqual([
      'Time', 'Symbol', 'Contract', 'Expiry', 'DTE', 'Bias', 'Quality', 'CTE', 'PCR', 'Entry', 'SL', 'TGT1', 'TGT2', 'Live opt', 'Flow', 'Status',
    ]);
    expect(within(table).getAllByRole('row')).toHaveLength(11);
    expect(within(table).getByText('16-Nov 10:05')).toBeInTheDocument();
    expect(within(table).getAllByText('Trend')).toHaveLength(10);
    expect(within(table).getAllByText('TGT1').length).toBeGreaterThan(1);
    expect(within(table).getAllByText('0.9 (−4%)')).toHaveLength(10);
    expect(localStorage.getItem('observations-view:v1')).toBe('"table"');

    fireEvent.click(screen.getByRole('button', { name: 'Next ›' }));
    expect(screen.getByText('11–20 of 21')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));
    expect(screen.getByText('1–10 of 21')).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(10);
    fireEvent.click(screen.getByRole('radio', { name: 'Table' }));
    unmount();
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    expect(await screen.findByRole('table')).toBeInTheDocument();
  });

  it('shows an open card on an expired expiry as expired-open, excluded from ACTIVE', async () => {
    // Mock clock is 2026-11-17; this card expired the day BEFORE the clock.
    responseCards = [{ ...card, id: 'obs-nifty-expired', expiry: '2026-11-16' }];
    const { container } = render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    expect(await screen.findByText('~1003.30')).toBeInTheDocument();
    expect(container.querySelector('.observations__status')).toHaveTextContent('0 ACTIVE (open, unexpired) · 1 open on EXPIRED contracts (dead — not tradable)');
  });

  it('filters observations by entry PCR and shows the PCR value/shift in the table', async () => {
    responseCards = [
      { ...card, id: 'pcr-low', symbol: 'PCRLOW', pcrAtEntry: 0.87, pcrShift: -4 },
      { ...card, id: 'pcr-high', symbol: 'PCRHIGH', pcrAtEntry: 1.12, pcrShift: 6 },
      { ...card, id: 'pcr-missing', symbol: 'PCRMISSING', pcrAtEntry: null, pcrShift: null },
    ];
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    expect(await screen.findByText('1–3 of 3')).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(3);

    fireEvent.click(screen.getByRole('radio', { name: 'PCR < 1' }));
    expect(await screen.findByText('1–1 of 1')).toBeInTheDocument();
    expect(screen.getByRole('article')).toHaveTextContent('PCRLOW');
    expect(localStorage.getItem('observations.pcr:v1')).toBe('"lt1"');

    fireEvent.click(screen.getByRole('radio', { name: 'PCR ≥ 1' }));
    expect(await screen.findByText('1–1 of 1')).toBeInTheDocument();
    expect(screen.getByRole('article')).toHaveTextContent('PCRHIGH');

    fireEvent.click(screen.getAllByRole('radio', { name: 'All' }).at(-1)!);
    expect(await screen.findByText('1–3 of 3')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Table' }));
    const table = await screen.findByRole('table');
    expect(within(table).getByText('0.9 (−4%)')).toBeInTheDocument();
    expect(within(table).getByText('1.1 (+6%)')).toBeInTheDocument();
    expect(within(table).getAllByRole('row')[3].querySelectorAll('td')[8]).toHaveTextContent('—');
  });

  it('shows the recent CTE score trail and flip time in the existing chip and CTE table column', async () => {
    const cteCard = {
      ...card,
      id: 'cte-trail',
      symbol: 'NIFTY',
      bias: 'bullish' as const,
      cte: { enough: true, score: -2, max: 10, grade: 'D' as const, action: 'Hold size; trail the stop.' },
      ctePath: [
        { t: Date.parse('2026-11-16T09:45:00+05:30'), score: 9, grade: 'A' },
        { t: Date.parse('2026-11-16T10:00:00+05:30'), score: 5, grade: 'B' },
        { t: Date.parse('2026-11-16T10:05:00+05:30'), score: -2, grade: 'D' },
      ],
    };
    responseCards = [cteCard];
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    await screen.findByText('1–1 of 1');
    const cardChip = screen.getByText(/CTE D -2\/10/);
    expect(cardChip).toHaveTextContent('+9 ↘ +5 ↘ −2');
    expect(cardChip).toHaveAttribute('title', expect.stringContaining('trend flipped 10:05 IST'));

    fireEvent.click(screen.getByRole('radio', { name: 'Table' }));
    const table = await screen.findByRole('table');
    const cteCell = within(table).getByText(/CTE D -2\/10/);
    expect(cteCell.textContent).toBe('CTE D -2/10');
    expect(cteCell.textContent).not.toContain('↘');
    expect(cteCell).toHaveAttribute('title', expect.stringContaining('trend flipped 10:05 IST'));
  });

  it('clubs page cards by symbol, shows counts/statuses in newest-first order and remembers sections', async () => {
    const older = { ...card, id: 'nifty-old', symbol: 'NIFTY', at: card.at + 60_000, outcome: { status: 'tgt1' as const } };
    const newest = { ...card, id: 'nifty-new', symbol: 'NIFTY', at: card.at + 120_000, reEntry: 1, outcome: { status: 'sl' as const } };
    const bank = { ...card, id: 'bank-open', symbol: 'BANKNIFTY', at: card.at + 90_000, outcome: { status: 'open' as const } };
    responseCards = [older, newest, bank];
    const { unmount } = render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    await screen.findByText('1–3 of 3');
    expect(screen.getAllByRole('article')).toHaveLength(3);

    fireEvent.click(screen.getByRole('radio', { name: 'Club by symbol' }));
    const sections = screen.getAllByTestId('observations-club-section');
    expect(sections).toHaveLength(2);
    const nifty = sections[0];
    const bankSection = sections[1];
    expect(nifty).toHaveTextContent('NIFTY');
    expect(nifty).toHaveTextContent('1 SL · 1 TGT1');
    expect(within(nifty).getByTestId('observations-club-count')).toHaveTextContent('(2)');
    expect(within(nifty).getByTestId('observations-club-count')).toHaveClass('obs-card--zone-sl');
    expect(within(nifty).getAllByRole('article')).toHaveLength(2);
    const niftyTimes = within(nifty).getAllByRole('time').map(time => Date.parse(time.getAttribute('datetime') ?? ''));
    expect(niftyTimes).toEqual([newest.at, older.at]);
    expect(bankSection).toHaveTextContent('1 open');
    expect(within(bankSection).getAllByRole('article')).toHaveLength(1);

    fireEvent.click(within(nifty).getByRole('button', { name: /NIFTY/ }));
    expect(within(nifty).getByRole('button', { name: /NIFTY/ })).toHaveAttribute('aria-expanded', 'false');
    expect(within(nifty).queryAllByRole('article')).toHaveLength(0);
    expect(within(nifty).getByTestId('observations-club-count')).toHaveTextContent('(2)');
    expect(localStorage.getItem('observations-club-by-symbol:v1')).toBe('"symbol"');
    expect(JSON.parse(localStorage.getItem('observations-club-sections:v1') ?? '{}')).toMatchObject({ NIFTY: false });

    unmount();
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    await screen.findByText('1–3 of 3');
    const restoredNifty = screen.getAllByTestId('observations-club-section')[0];
    expect(within(restoredNifty).getByTestId('observations-club-count')).toHaveTextContent('(2)');
    expect(within(restoredNifty).queryAllByRole('article')).toHaveLength(0);
  });

  it('memoizes each Card across an unchanged poll and rerenders only the card with changed live inputs', async () => {
    type CardProps = ComponentProps<typeof Card>;
    const cardA = { ...card, id: 'nifty-live', symbol: 'NIFTY', outcome: { status: 'open' as const, followThrough: evidence() } };
    const cardB = { ...card, id: 'bank-live', symbol: 'BANKNIFTY', outcome: { status: 'open' as const, followThrough: evidence() } };
    const optionKey = (item: typeof cardA) => `${item.symbol}|${item.strike}|${item.side}|${item.expiry}`;
    const propsA: CardProps = {
      card: cardA,
      spots: new Map([['NIFTY', { sp: 25_100, pc: 25_000, changePct: 0.4 }]]),
      futuresTicks: { NIFTY: { ltp: 25_110, oi: 100 } },
      optionTicks: { [optionKey(cardA)]: { ltp: 1_003, oi: 10_000 } },
    };
    const propsB: CardProps = {
      card: cardB,
      spots: new Map([['BANKNIFTY', { sp: 55_100, pc: 55_000, changePct: 0.18 }]]),
      futuresTicks: { BANKNIFTY: { ltp: 55_110, oi: 200 } },
      optionTicks: { [optionKey(cardB)]: { ltp: 2_003, oi: 20_000 } },
    };
    const cardRender = vi.spyOn(Card as unknown as { type: (props: CardProps) => unknown }, 'type');
    const tree = (a: CardProps, b: CardProps) => <><Card {...a} /><Card {...b} /></>;
    const cloneProps = (props: CardProps): CardProps => ({
      ...props,
      card: { ...props.card, outcome: JSON.parse(JSON.stringify(props.card.outcome)) },
      spots: new Map([...props.spots].map(([symbol, value]) => [symbol, { ...value }])),
      futuresTicks: Object.fromEntries(Object.entries(props.futuresTicks).map(([symbol, value]) => [symbol, { ...value }])),
      optionTicks: Object.fromEntries(Object.entries(props.optionTicks).map(([key, value]) => [key, { ...value }])),
    });

    const { rerender } = render(tree(propsA, propsB));
    expect(cardRender.mock.calls.map(([props]) => props.card.id)).toEqual([cardA.id, cardB.id]);
    expect(await screen.findAllByRole('article')).toHaveLength(2);
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith('/api/futures/NIFTY', expect.objectContaining({ cache: 'no-store' }));
      expect(fetch).toHaveBeenCalledWith('/api/futures/BANKNIFTY', expect.objectContaining({ cache: 'no-store' }));
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    cardRender.mockClear();

    let currentA = cloneProps(propsA);
    let currentB = cloneProps(propsB);
    rerender(tree(currentA, currentB));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cardRender).not.toHaveBeenCalled();

    currentA = cloneProps(currentA);
    currentA.optionTicks[optionKey(cardA)] = { ltp: 1_004, oi: 10_000 };
    cardRender.mockClear();
    rerender(tree(currentA, currentB));
    await waitFor(() => expect(cardRender).toHaveBeenCalledTimes(1));
    expect(cardRender.mock.calls[0][0].card.id).toBe(cardA.id);

    currentB = cloneProps(currentB);
    currentB.card = { ...currentB.card, outcome: { status: 'sl', followThrough: evidence({ sequence: 'sl-first' }) } };
    cardRender.mockClear();
    rerender(tree(currentA, currentB));
    await waitFor(() => expect(cardRender).toHaveBeenCalledTimes(1));
    expect(cardRender.mock.calls[0][0].card.id).toBe(cardB.id);

    currentA = cloneProps(currentA);
    currentA.spots = new Map([['NIFTY', { sp: 25_101, pc: 25_000, changePct: 0.404 }]]);
    cardRender.mockClear();
    rerender(tree(currentA, currentB));
    await waitFor(() => expect(cardRender).toHaveBeenCalledTimes(1));
    expect(cardRender.mock.calls[0][0].card.id).toBe(cardA.id);

    currentB = cloneProps(currentB);
    currentB.optionTicks[optionKey(cardB)] = { ltp: 2_003, oi: 20_001 };
    cardRender.mockClear();
    rerender(tree(currentA, currentB));
    await waitFor(() => expect(cardRender).toHaveBeenCalledTimes(1));
    expect(cardRender.mock.calls[0][0].card.id).toBe(cardB.id);
  });

  it('exposes the same verification in the existing Status table cell', async () => {
    responseCards = [{ ...card, outcome: { status: 'tgt1', followThrough: evidence({
      touches: { sl: null, tgt1: { at: card.at + 120_000, after: card.at + 120_000, source: 'ltp' }, tgt2: null },
      futures: { high: 25_300, low: 25_200, from: card.at + 60_000, to: card.at + 180_000 },
    }) } }];
    render(<MemoryRouter><ObservationsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('radio', { name: 'Table' }));
    const table = await screen.findByRole('table');
    const statusCell = within(table).getAllByRole('cell').at(-1);
    const details = statusCell?.querySelector('details');
    expect(details).not.toBeNull();
    fireEvent.click(details!.querySelector('summary')!);
    expect(details!.querySelector('.obs-verification__highest')).toHaveTextContent('Highest target observed: TGT1 (legacy journal status is unchanged).');
    expect(within(table).getByText('Futures after entry:')).toBeInTheDocument();
  });
});

describe('isExpiryPassed (IST market-date semantics, owner 2026-12-30)', () => {
  it('marks yesterday strict-earlier expiry as passed, today as NOT passed (boundary)', () => {
    expect(isExpiryPassed('2026-12-29', '2026-12-30')).toBe(true);
    expect(isExpiryPassed('2026-12-30', '2026-12-30')).toBe(false);
  });

  it('handles month/year boundaries via the calendar ordinal', () => {
    expect(isExpiryPassed('2026-11-30', '2026-12-01')).toBe(true);
    expect(isExpiryPassed('2027-01-05', '2026-12-30')).toBe(false);
  });

  it('counts missing or invalid expiry as NOT passed (cannot prove dead — stays honestly active)', () => {
    expect(isExpiryPassed(null, '2026-12-30')).toBe(false);
    expect(isExpiryPassed(undefined, '2026-12-30')).toBe(false);
    expect(isExpiryPassed('', '2026-12-30')).toBe(false);
    expect(isExpiryPassed('not-a-date', '2026-12-30')).toBe(false);
  });
});
