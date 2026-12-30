import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { ComponentType, ReactNode } from 'react';
import PulsePage from './PulsePage';

/**
 * Deterministic Pulse load-state tests (owner 2026-12-30 live check): the
 * first-load failure must NOT claim a "last good" that does not exist, the
 * loading line must not double with the error line, and a failure WITH data
 * on screen must say the board may be stale.
 */

// Heavy board chrome mocked — these states exercise only the load/error logic.
vi.mock('../market-flow/FlowBoard.tsx', () => ({
  FlowBoard: ({ status }: { status?: ReactNode }) => (
    <div data-testid="mock-board">
      <div data-testid="mock-status">{status}</div>
    </div>
  ),
}));
vi.mock('@/hooks/useFitScrollerHeight', () => ({ useFitScrollerHeight: () => {} }));
vi.mock('@/components/chrome/PageBar', () => ({ PageBar: ({ children }: { children?: ReactNode }) => <div>{children}</div> }));
vi.mock('@/components/chrome/ThemeToggle', () => ({ ThemeToggle: () => <button type="button">theme</button> }));
vi.mock('@/lib/applyTheme', () => ({ applyTheme: () => {} }));

const pulsePayload = {
  date: '2026-12-30', underlying: 'NIFTY', expiry: '2027-01-05', spot: 25000, prevClose: 24900,
  pcr: 1, maxPain: 25000, putWall: 24800, callWall: 25200, straddle: 100,
  iv: 12, ivChange: 0.5, callOiChangeAvg: 46, putOiChangeAvg: 123.3,
  bias: 0, buckets: {}, atmStrike: 25000, upCount: 33, downCount: 32, total: 66,
  contracts: [], gainers: [], decliners: [], vix: { value: 13, changePct: 0.2 },
};

const jsonResponse = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const mount = () => render(<MemoryRouter><PulsePage /></MemoryRouter>);

describe('Pulse load states', () => {
  it('first-load failure: says first load failed + Retry, never claims last good, and no duplicate loading line', async () => {
    vi.mocked(fetch).mockReturnValue(Promise.reject(new Error('timeout')) as unknown as Promise<Response>);
    const { container } = mount();
    await waitFor(() => expect(container.querySelector('.pulse-error')).toBeTruthy());
    const text = container.querySelector('.pulse-error')!.textContent ?? '';
    expect(text).toContain('first load failed');
    expect(text).toContain('Retry now');
    expect(text).not.toContain('last good');
    // The "Reading…" line must not render alongside the failure line.
    expect(container.textContent).not.toContain('Reading NIFTY option chain');
  });

  it('failure with no data → Retry recovers onto live data and clears the error', async () => {
    let calls = 0;
    vi.mocked(fetch).mockImplementation(() => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error('timeout')) as unknown as Promise<Response>;
      return Promise.resolve(jsonResponse(pulsePayload)) as unknown as Promise<Response>;
    });
    const { container } = mount();
    await waitFor(() => expect(container.querySelector('.pulse-error')?.textContent).toContain('first load failed'));
    fireEvent.click(screen.getByText('Retry now'));
    await waitFor(() => expect(screen.getByTestId('mock-board')).toBeTruthy());
    expect(container.querySelector('.pulse-error')).toBeNull();
  });

  it('success renders the as-of/stale status with expiry', async () => {
    vi.mocked(fetch).mockReturnValue(Promise.resolve(jsonResponse(pulsePayload)) as unknown as Promise<Response>);
    mount();
    await waitFor(() => expect(screen.getByTestId('mock-status').textContent).toContain('as of'));
    expect(screen.getByTestId('mock-status').textContent).toContain('NIFTY 2027-01-05');
  });
});
