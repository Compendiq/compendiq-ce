import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type {
  BodyTextBackfillCondition,
  BodyTextBackfillFailedAttempt,
  BodyTextBackfillPageOutcome,
  BodyTextBackfillPagesResponse,
  BodyTextBackfillStatus,
} from '@compendiq/contracts';
import { BodyTextBackfillPanel } from './BodyTextBackfillPanel';
import { BODY_TEXT_BACKFILL_STATUS_KEY } from './body-text-backfill-api';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  toast: { success: vi.fn(), message: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock('sonner', () => ({ toast: mocks.toast }));
vi.mock('../../../shared/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../shared/lib/api')>()),
  apiFetch: mocks.apiFetch,
}));

import { ApiError } from '../../../shared/lib/api';
import { useAuthStore } from '../../../stores/auth-store';

/* ─── Fixtures ──────────────────────────────────────────────────────────── */

// Far from the real clock: a panel that read the browser's time would be visibly wrong.
const SERVER_TIME = '2031-03-05T14:10:00.000Z';

const zeroCounters = {
  repaired: 0, current: 0, diverged: 0, no_ampersand: 0, no_text: 0, oversized: 0, unevaluable: 0,
  frozen: 0, baseline_referenced: 0, paired_exempt: 0, identity_conflict: 0, unindexable: 0,
  owners: 0, gone: 0, busy: 0, changed: 0, page_too_large: 0,
};

function state(overrides: Partial<NonNullable<BodyTextBackfillStatus['state']>> = {}): NonNullable<BodyTextBackfillStatus['state']> {
  return {
    status: 'idle', pass: 3, phase: 'scan',
    passStartedAt: '2031-03-05T12:00:00.000Z', firstCompletedAt: null, completedAt: null, nextFullPassAfter: null,
    progress: { cursor: 5120, highWater: 12400 },
    unresolved: { count: 0, overflow: false, sample: [] },
    tooLarge: 0,
    passTotals: { ...zeroCounters, repaired: 4, paired_exempt: 1, page_too_large: 2, oversized: 1 },
    totals: { ...zeroCounters, repaired: 40, paired_exempt: 3, identity_conflict: 1, page_too_large: 2, unevaluable: 5 },
    heartbeatAt: null, leaseExpiresAt: null,
    ...overrides,
  };
}

function status(
  condition: BodyTextBackfillCondition,
  extra: Partial<BodyTextBackfillStatus> = {},
  stateOverrides: Partial<NonNullable<BodyTextBackfillStatus['state']>> = {},
): BodyTextBackfillStatus {
  const running = condition === 'running';
  const stateless = condition === 'not_started' || condition === 'invalid';
  return {
    serverTime: SERVER_TIME,
    condition,
    state: stateless ? null : state({
      status: running ? 'running' : condition === 'done' ? 'done' : condition === 'waiting' ? 'waiting' : 'idle',
      phase: condition === 'retrying' ? 'retry' : 'scan',
      heartbeatAt: running ? '2031-03-05T14:09:00.000Z' : null,
      leaseExpiresAt: running ? '2031-03-05T14:24:00.000Z' : null,
      ...(condition === 'done' ? { completedAt: '2031-03-05T13:00:00.000Z', nextFullPassAfter: '2031-03-06T13:00:00.000Z' } : {}),
      ...(condition === 'waiting' ? { tooLarge: 2, nextFullPassAfter: '2031-03-06T12:00:00.000Z' } : {}),
      ...(condition === 'retrying' ? { unresolved: { count: 2, overflow: false, sample: [1, 2] } } : {}),
      ...stateOverrides,
    }),
    failedAttempts: [],
    schedule: { intervalMinutes: 60, leaseMinutes: 15 },
    ...extra,
  };
}

function attempt(n: number, overrides: Partial<BodyTextBackfillFailedAttempt> = {}): BodyTextBackfillFailedAttempt {
  return {
    attemptId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    code: 'parser_heap_limit',
    phase: 'run',
    failedAt: `2031-03-05T14:0${n}:10.000Z`,
    recordedAt: `2031-03-05T14:0${n}:11.000Z`,
    ...overrides,
  };
}

function row(pageId: number, overrides: Partial<BodyTextBackfillPageOutcome> = {}): BodyTextBackfillPageOutcome {
  return {
    pageId, reason: 'paired_exempt', pass: 3, copies: 2, correctedBytes: 2048,
    basis: { kind: 'witness', witness: 'published', witnessKind: 'text_only_snapshot', member: 'draft' },
    decidedAt: '2031-03-05T12:30:00.000Z', current: true, trashed: false,
    title: `Page ${pageId}`, spaceKey: 'ENG',
    ...overrides,
  };
}

function list(overrides: Partial<BodyTextBackfillPagesResponse> = {}): BodyTextBackfillPagesResponse {
  const items = overrides.items ?? [row(11), row(12)];
  return {
    items, nextCursor: null, total: items.length,
    coverage: { status: 'complete', sincePass: 3, scannedPass: 3 },
    serverTime: SERVER_TIME,
    ...overrides,
  };
}

/** The time the panel prints for a stored instant (same locale rendering as the panel). */
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/* ─── Harness ───────────────────────────────────────────────────────────── */

interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const STATUS_PATH = '/admin/body-text-backfill';
/** The session check that precedes the pass request (an authenticated GET through the request helper). */
const SESSION_PATH = '/settings';
/** The pass request itself goes to `fetch`, once, outside the helper that repeats a request after a 401. */
const PASS_URL = '/api/admin/body-text-backfill/pass';
const ADMIN = { id: '00000000-0000-4000-8000-0000000000aa', username: 'admin', role: 'admin' as const };

interface Api {
  status: () => Promise<unknown>;
  list: (query: URLSearchParams) => Promise<unknown>;
  session: () => Promise<unknown>;
  /** The HTTP answer to the POST. */
  pass: () => Promise<Response>;
}
let api: Api;
let client: QueryClient;
let fetchSpy: MockInstance<typeof fetch>;

const answer = (httpStatus: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status: httpStatus, headers: { 'Content-Type': 'application/json' } });

const listCalls = () => mocks.apiFetch.mock.calls.filter(([p]) => String(p).startsWith('/admin/body-text-backfill/pages'));
const listQuery = (call: unknown[]) => new URLSearchParams(String(call[0]).split('?')[1] ?? '');
/** Every POST of the pass request that reached the network. */
const passCalls = () => fetchSpy.mock.calls.filter(([url]) => url === PASS_URL);

function renderPanel() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <BodyTextBackfillPanel />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** What a poll does: one more status read, with whatever the server answers now. */
async function poll() {
  await act(async () => {
    await client.refetchQueries({ queryKey: BODY_TEXT_BACKFILL_STATUS_KEY });
  });
}

async function ready() {
  await screen.findByTestId('backfill-state-line');
  await screen.findByTestId('backfill-list-count');
}

const stateLine = () => screen.getByTestId('backfill-state-line');
const liveRegion = () => screen.getByTestId('backfill-live-region');
const countLine = () => screen.getByTestId('backfill-list-count');

beforeEach(() => {
  mocks.apiFetch.mockReset();
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
  api = {
    status: () => Promise.resolve(status('done')),
    list: () => Promise.resolve(list()),
    session: () => Promise.resolve({ hasConfluencePat: false, selectedSpaces: [], confluenceEnabled: true }),
    pass: () => Promise.resolve(answer(202, { started: true, pass: 4 })),
  };
  mocks.apiFetch.mockImplementation((path: string) => {
    if (path === STATUS_PATH) return api.status();
    if (path.startsWith('/admin/body-text-backfill/pages')) return api.list(new URLSearchParams(path.split('?')[1] ?? ''));
    if (path === SESSION_PATH) return api.session();
    return Promise.reject(new Error(`unexpected request ${path}`));
  });
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url) => (
    url === PASS_URL ? api.pass() : Promise.reject(new Error(`unexpected fetch ${String(url)}`))
  ));
  useAuthStore.setState({ accessToken: 'admin-token', user: ADMIN, isAuthenticated: true });
});

afterEach(() => {
  vi.useRealTimers();
  fetchSpy.mockRestore();
  useAuthStore.setState({ accessToken: null, user: null, isAuthenticated: false });
});

/* ─── T4.2 states of the status card ────────────────────────────────────── */

describe('status card states (T4.2)', () => {
  it('paints a skeleton while loading and keeps the live region mounted and empty from the first paint', async () => {
    const pending = deferred<unknown>();
    api.status = () => pending.promise;
    renderPanel();
    expect(screen.getByTestId('backfill-status-skeleton')).toBeInTheDocument();
    expect(liveRegion()).toBeEmptyDOMElement();
    pending.resolve(status('done'));
    await screen.findByTestId('backfill-state-line');
    expect(screen.queryByTestId('backfill-status-skeleton')).toBeNull();
  });

  it('read failure with nothing cached: a destructive sentence and a Retry that keeps its focus, then rehomes it', async () => {
    const retry = deferred<unknown>();
    let calls = 0;
    api.status = () => (++calls === 1 ? Promise.reject(new Error('boom')) : retry.promise);
    renderPanel();
    const strip = await screen.findByTestId('backfill-status-retry');
    expect(strip).toHaveTextContent('The job status could not be read');
    expect(screen.queryByTestId('backfill-state-line')).toBeNull();

    const button = within(strip).getByRole('button', { name: 'Retry status read' });
    button.focus();
    fireEvent.click(button);
    // The strip survives the request it started; the control stays focused, pending and focusable.
    const pendingButton = await within(screen.getByTestId('backfill-status-retry')).findByRole('button', { name: 'Retrying…' });
    expect(pendingButton).toHaveAttribute('aria-disabled', 'true');
    expect(pendingButton).not.toBeDisabled();
    expect(pendingButton).toHaveFocus();
    fireEvent.click(pendingButton);
    expect(calls).toBe(2);

    retry.resolve(status('done'));
    await screen.findByTestId('backfill-state-line');
    expect(screen.queryByTestId('backfill-status-retry')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Job status' })).toHaveFocus();
  });

  it('failed refetch keeps the cached values under an amber strip; a successful poll that clears the strip while Retry holds focus lands on the card heading, not <body>', async () => {
    let fail = false;
    api.status = () => (fail ? Promise.reject(new Error('down')) : Promise.resolve(status('done')));
    renderPanel();
    await ready();
    fail = true;
    await poll();
    const strip = await screen.findByTestId('backfill-status-retry');
    expect(strip).toHaveTextContent('The values below are from the last successful read');
    expect(stateLine()).toHaveTextContent('Complete');

    const button = within(strip).getByRole('button', { name: 'Retry status read' });
    button.focus();
    expect(button).toHaveFocus();
    fail = false;
    await poll(); // a background poll, not a retry the hook started
    await waitFor(() => expect(screen.queryByTestId('backfill-status-retry')).toBeNull());
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole('heading', { name: 'Job status' })).toHaveFocus();
  });

  it('polls every 5 s while running and every 30 s otherwise', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.status = () => Promise.resolve(status('running'));
    renderPanel();
    await screen.findByTestId('backfill-state-line');
    const reads = () => mocks.apiFetch.mock.calls.filter(([p]) => p === STATUS_PATH).length;
    expect(reads()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
    expect(reads()).toBe(2);
    api.status = () => Promise.resolve(status('done'));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
    expect(reads()).toBe(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(reads()).toBe(3); // idle: not yet 30 s
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(reads()).toBe(4);
  });
});

/* ─── T4.3 conditions and the failed-attempt notice ─────────────────────── */

describe('the status card is not a busy region while a pass runs (PR review B-2)', () => {
  it('under a fresh running status, and while that status is read again, the card carries no aria-busy and its content stays readable', async () => {
    api.status = () => Promise.resolve(status('running'));
    renderPanel();
    await screen.findByTestId('backfill-state-line');
    const card = screen.getByTestId('backfill-status-card');
    expect(card).not.toHaveAttribute('aria-busy');
    expect(stateLine()).toHaveTextContent(/Running — pass 3/);
    const pending = deferred<unknown>();
    api.status = () => pending.promise;
    void client.refetchQueries({ queryKey: BODY_TEXT_BACKFILL_STATUS_KEY });
    await act(async () => { await Promise.resolve(); });
    expect(card).not.toHaveAttribute('aria-busy');
    pending.resolve(status('running'));
    await act(async () => { await Promise.resolve(); });
    expect(card).not.toHaveAttribute('aria-busy');
  });
});

describe('state line per condition (T4.3)', () => {
  const cases: Array<[BodyTextBackfillCondition, RegExp]> = [
    ['invalid', /Not valid — The stored job state is not valid\. The job will not run until it is repaired/],
    ['running', /Running — pass 3, up to page 5,120 of 12,400/],
    ['stalled', /No progress — pass 3 is claimed, and no backend has reported progress for 15 minutes\. The next hourly run takes it over\./],
    ['paused', /Paused — pass 3 is unfinished at page 5,120; the next hourly run continues it\./],
    ['retrying', /Retrying — pass 3 has 2 pages left to decide/],
    ['waiting', /Waiting — pass 3 is finished, but 2 pages are over the repair limits; the next full pass is due/],
    ['done', /Complete — Every page was examined\. 2 pages exceeded the repair limits and were left unrepaired\./],
    ['not_started', /Not started — no pass has been stored yet\./],
  ];

  it.each(cases)('%s', async (condition, text) => {
    api.status = () => Promise.resolve(status(condition));
    renderPanel();
    await screen.findByTestId('backfill-state-line');
    expect(stateLine().textContent).toMatch(text);
    expect(stateLine()).toHaveAttribute('data-condition', condition);
    // No state line says a run failed; colour is never the only channel (an icon plus a word).
    expect(stateLine().textContent).not.toMatch(/fail/i);
    expect(stateLine().querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });

  it('reports over-limit outcomes on completion even with no pending work, and keeps the actual due time', async () => {
    api.status = () => Promise.resolve(status('done', {}, {
      tooLarge: 0, passTotals: { ...zeroCounters, page_too_large: 1 },
    }));
    renderPanel();
    await ready();
    expect(stateLine()).toHaveTextContent('1 page exceeded the repair limits and was left unrepaired.');
    const facts = screen.getByTestId('backfill-facts');
    expect(facts.querySelector('time[datetime="2031-03-05T13:00:00.000Z"]')).toBeVisible();
    expect(facts.querySelector('time[datetime="2031-03-06T13:00:00.000Z"]')).toBeVisible();
    api.status = () => Promise.resolve(status('done', {}, { pass: 4, passTotals: zeroCounters }));
    await poll();
    await waitFor(() => expect(stateLine()).toHaveTextContent('Every page was examined. Some pages may still need repair.'));
    expect(stateLine()).not.toHaveTextContent('exceeded the repair limits');
  });

  it('explains retry overflow even if over-limit pages were also found', async () => {
    api.status = () => Promise.resolve(status('waiting', {}, { unresolved: { overflow: true, count: 500, sample: [] } }));
    renderPanel();
    await ready();
    expect(stateLine()).toHaveTextContent('too many pages were busy or changed');
  });

  it('paused says nothing about how the last run ended and stalled does not say a backend stopped', async () => {
    api.status = () => Promise.resolve(status('paused', { failedAttempts: [attempt(1)] }));
    renderPanel();
    await screen.findByTestId('backfill-state-line');
    expect(stateLine().textContent).not.toMatch(/last run|ended|stopped|crash/i);
  });

  it('"no heartbeat" is computed from the response, not from the browser clock', async () => {
    api.status = () => Promise.resolve(status('running', {}, { heartbeatAt: '2031-03-05T14:04:30.000Z' }));
    const first = renderPanel();
    await screen.findByTestId('backfill-state-line');
    expect(stateLine()).toHaveTextContent('no heartbeat for 5 min');
    first.unmount();
    // 59 s before serverTime: no notice, however far the browser's clock is from the fixture.
    api.status = () => Promise.resolve(status('running', {}, { heartbeatAt: '2031-03-05T14:09:01.000Z' }));
    renderPanel();
    await screen.findByTestId('backfill-state-line');
    expect(stateLine()).not.toHaveTextContent(/no heartbeat/i);
    expect(stateLine()).toHaveTextContent('Without another heartbeat, the lease expires');
  });
});

describe('lost contact during a repair attempt', () => {
  const first = { pass: 3, startedAt: '2031-03-05T14:01:02.000Z' };
  const second = { pass: 3, startedAt: '2031-03-05T14:08:09.000Z' };

  it('keeps the lease authoritative and announces only newly observed starts without taking focus', async () => {
    api.status = () => Promise.resolve(status('running', { abnormalAttempts: [first] }));
    renderPanel();
    await ready();
    const warning = screen.getByTestId('backfill-abnormal-attempts');
    expect(warning).toHaveTextContent('Lost contact during search text repair');
    expect(warning).toHaveTextContent('Pass 3, attempt started');
    expect(warning.querySelector('time')).toHaveAttribute('datetime', first.startedAt);
    expect(warning).toHaveTextContent('Check the backend logs');
    expect(warning).toHaveTextContent('does not confirm a crash or change the job’s lease');
    expect(stateLine()).toHaveTextContent('Without another heartbeat, the lease expires');
    expect(stateLine().textContent).toContain(clock('2031-03-05T14:24:00.000Z'));
    expect(warning).toHaveTextContent('seven days from the attempt’s start');
    expect(screen.queryByTestId('backfill-failed-attempt')).toBeNull();
    expect(liveRegion()).not.toHaveTextContent('Lost contact');
    const request = screen.getByTestId('backfill-request-pass');
    request.focus();
    expect(request).toHaveAttribute('aria-disabled', 'true');
    const running = stateLine().textContent;
    api.status = () => Promise.resolve(status('running', { abnormalAttempts: [second, first] }));
    await poll();
    await waitFor(() => expect(liveRegion()).toHaveTextContent('Lost contact'));
    expect(liveRegion().textContent).toContain(clock(second.startedAt));
    expect(liveRegion().textContent).not.toContain(clock(first.startedAt));
    expect(stateLine().textContent).toBe(running);
    expect(request).toHaveFocus();
    expect(within(warning).getAllByRole('listitem')).toHaveLength(2);
    api.status = () => Promise.resolve(status('stalled', { abnormalAttempts: [second, first] }));
    await poll();
    await waitFor(() => expect(liveRegion()).toHaveTextContent('No progress'));
    expect(liveRegion()).not.toHaveTextContent('Lost contact');
    expect(request).not.toHaveAttribute('aria-disabled');
    expect(request).toHaveFocus();
    expect(listCalls()).toHaveLength(1);
  });

  it('retains cached evidence on error, then accepts server expiry and restores Retry focus', async () => {
    const old = { pass: 2, startedAt: '2031-02-01T14:01:02.000Z' };
    api.status = () => Promise.resolve(status('running', { abnormalAttempts: [old], failedAttempts: [attempt(2)] }));
    renderPanel();
    await ready();
    api.status = () => Promise.reject(new Error('down'));
    await poll();
    const strip = await screen.findByTestId('backfill-status-retry');
    expect(strip).toHaveTextContent('last successful read');
    expect(screen.getByTestId('backfill-abnormal-attempts')).toHaveTextContent('Pass 2');
    expect(screen.getByTestId('backfill-failed-attempt')).toHaveTextContent('seven days from recording');
    const retry = within(strip).getByRole('button');
    retry.focus();
    api.status = () => Promise.resolve(status('done'));
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId('backfill-abnormal-attempts')).toBeNull());
    expect(screen.queryByTestId('backfill-failed-attempt')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Job status' })).toHaveFocus();
    expect(liveRegion()).toHaveTextContent('Complete');
    expect(liveRegion()).not.toHaveTextContent('Lost contact');
  });
});

describe('failed attempts (T4.3; R5-2, R6-2, R8-2)', () => {
  const allConditions: BodyTextBackfillCondition[] = [
    'invalid', 'not_started', 'running', 'stalled', 'paused', 'retrying', 'waiting', 'done',
  ];

  it.each(allConditions)('a record renders the same notice above the %s line', async (condition) => {
    const withRecord = status(condition, { failedAttempts: [attempt(2)] });
    api.status = () => Promise.resolve(withRecord);
    renderPanel();
    await screen.findByTestId('backfill-state-line');
    const notice = screen.getByTestId('backfill-failed-attempt');
    expect(notice).toHaveTextContent('An attempt failed at');
    expect(notice).toHaveTextContent('The text parser ran out of memory.');
    expect(notice.querySelector('code')).toHaveTextContent('parser_heap_limit');
    expect(notice).toHaveTextContent(`recorded ${clock('2031-03-05T14:02:11.000Z')}`);
    // Directly above the state line, whatever it says.
    expect(notice.compareDocumentPosition(stateLine()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stateLine().textContent).not.toMatch(/fail/i);
  });

  it('the state line is the same with and without a record', async () => {
    api.status = () => Promise.resolve(status('running'));
    const first = renderPanel();
    await screen.findByTestId('backfill-state-line');
    const without = stateLine().textContent;
    first.unmount();
    api.status = () => Promise.resolve(status('running', { failedAttempts: [attempt(2)] }));
    renderPanel();
    await screen.findByTestId('backfill-failed-attempt');
    expect(stateLine().textContent).toBe(without);
  });

  it('rehomes focus when the earlier records expire during a poll', async () => {
    api.status = () => Promise.resolve(status('done', { failedAttempts: [attempt(2), attempt(1)] }));
    renderPanel();
    await ready();
    const summary = screen.getByText('Earlier failed attempts (1)');
    summary.focus();
    expect(summary).toHaveFocus();
    api.status = () => Promise.resolve(status('done', { failedAttempts: [attempt(2)] }));
    await poll();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Job status' })).toHaveFocus());
  });

  it('is the same markup for a record of a minute ago and of a month ago', async () => {
    const shape = (el: HTMLElement) => el.innerHTML.replace(/>[^<]*</g, '><').replace(/ datetime="[^"]*"/g, '');
    api.status = () => Promise.resolve(status('done', { failedAttempts: [attempt(2)] }));
    const first = renderPanel();
    const recent = shape(await screen.findByTestId('backfill-failed-attempt'));
    first.unmount();
    api.status = () => Promise.resolve(status('done', {
      failedAttempts: [attempt(2, { failedAt: '2031-02-03T10:00:00.000Z', recordedAt: '2031-02-03T10:00:01.000Z' })],
    }));
    renderPanel();
    const old = shape(await screen.findByTestId('backfill-failed-attempt'));
    expect(old).toBe(recent);
  });

  it('says nothing that orders the notice against the state, also for a rested done state and for no state row', async () => {
    const words = /\b(before|after|since|newer|older|last written)\b/i;
    for (const response of [
      // T2.7's crossed order: a resting done state beside a record dated in between.
      status('done', { failedAttempts: [attempt(3)] }),
      // The no-state-row case: the record is the only sign that anything was tried.
      status('not_started', { failedAttempts: [attempt(3)] }),
    ]) {
      api.status = () => Promise.resolve(response);
      const { unmount } = renderPanel();
      const notice = await screen.findByTestId('backfill-failed-attempt');
      expect(notice.textContent).not.toMatch(words);
      expect(stateLine().textContent).not.toMatch(words);
      unmount();
    }
  });

  it('shows further records in a details element, latest first; an empty array renders nothing and claims nothing', async () => {
    api.status = () => Promise.resolve(status('done', { failedAttempts: [attempt(5), attempt(4), attempt(2)] }));
    const first = renderPanel();
    const details = await screen.findByTestId('backfill-earlier-failed-attempts');
    expect(details.tagName).toBe('DETAILS');
    expect(within(details).getByText('Earlier failed attempts (2)')).toBeInTheDocument();
    const items = within(details).getAllByRole('listitem');
    expect(items.map((li) => li.querySelector('time')?.getAttribute('datetime'))).toEqual([
      attempt(4).failedAt, attempt(2).failedAt,
    ]);
    // The notice itself is for the record with the latest failure time.
    expect(screen.getByTestId('backfill-failed-attempt').querySelector('time')?.getAttribute('datetime')).toBe(attempt(5).failedAt);
    first.unmount();

    api.status = () => Promise.resolve(status('done', { failedAttempts: [] }));
    renderPanel();
    await screen.findByTestId('backfill-state-line');
    expect(screen.queryByTestId('backfill-failed-attempt')).toBeNull();
    expect(document.body.textContent).not.toMatch(/no (attempt|failure)s?|never failed|did not fail/i);
  });

  it('shows each time next to its own label when the failure time is the later of the two (a fast backend clock)', async () => {
    // Distinct, reversed times: failedAt later than recordedAt.
    const reversed = attempt(2, { failedAt: '2031-03-05T14:05:00.000Z', recordedAt: '2031-03-05T14:02:00.000Z' });
    api.status = () => Promise.resolve(status('done', { failedAttempts: [reversed] }));
    renderPanel();
    const notice = await screen.findByTestId('backfill-failed-attempt');
    const failed = notice.querySelector('time[datetime="2031-03-05T14:05:00.000Z"]');
    const recorded = notice.querySelector('time[datetime="2031-03-05T14:02:00.000Z"]');
    expect(failed?.previousElementSibling?.textContent).toBe('An attempt failed at ');
    expect(failed?.textContent).toContain(clock('2031-03-05T14:05:00.000Z'));
    expect(recorded?.closest('span')?.textContent).toBe(`recorded ${clock('2031-03-05T14:02:00.000Z')}`);
    // Neither value is replaced by the smaller of the two.
    expect(failed?.textContent).not.toContain(clock('2031-03-05T14:02:00.000Z'));
  });

  it('a record whose code the client does not know says to see the backend log', async () => {
    api.status = () => Promise.resolve(status('done', { failedAttempts: [attempt(2, { code: 'something_new' })] }));
    renderPanel();
    const notice = await screen.findByTestId('backfill-failed-attempt');
    expect(notice).toHaveTextContent('See the backend log.');
    expect(notice.querySelector('code')).toHaveTextContent('something_new');
  });
});

/* ─── T4.4 list rows ────────────────────────────────────────────────────── */

describe('list rows (T4.4)', () => {
  it('every row has exactly one link; a trashed row links to Trash and shows no title', async () => {
    api.list = () => Promise.resolve(list({
      items: [
        row(21, { title: 'Release notes', spaceKey: 'ENG' }),
        row(22, { trashed: true, title: null, spaceKey: null }),
      ],
    }));
    renderPanel();
    await ready();
    const rows = screen.getAllByTestId('backfill-row');
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(within(r).getAllByRole('link')).toHaveLength(1);
    expect(within(rows[0]!).getByRole('link', { name: 'Release notes' })).toHaveAttribute('href', '/pages/21');
    expect(within(rows[0]!).getByText('ENG')).toBeInTheDocument();
    const trashed = within(rows[1]!).getByRole('link', { name: 'Open Trash' });
    expect(trashed).toHaveAttribute('href', '/trash');
    expect(rows[1]).toHaveTextContent('Page #22 — in the trash');
    expect(rows[1]).toHaveTextContent('It is listed there only if you created it');
    // No control on any row but the link.
    expect(within(rows[0]!).queryByRole('button')).toBeNull();
  });

  it('names what changes the page per reason and witness kind, and never says a pass repairs it', async () => {
    api.list = () => Promise.resolve(list({
      items: [
        row(31, { basis: { kind: 'witness', witness: '00000000-0000-4000-8000-000000000031', witnessKind: 'baseline_snapshot', member: 'draft' } }),
        row(32, { basis: { kind: 'witness', witness: 'published', witnessKind: 'text_only_snapshot', member: 'draft' } }),
        row(33, { basis: { kind: 'witness', witness: 'published', witnessKind: 'frozen_page_text', member: '00000000-0000-4000-8000-000000000033' } }),
        row(34, { basis: { kind: 'witness', witness: 'draft', witnessKind: 'other_copy', member: 'published' } }),
        row(35, { reason: 'identity_conflict', basis: { kind: 'identity_slot', slot: '00000000-0000-4000-8000-000000000001' } }),
        row(36, { reason: 'unindexable', basis: { kind: 'published_text' } }),
        row(37, { reason: 'page_too_large', copies: 201, correctedBytes: 3_250_000, basis: { kind: 'size', affectedCopies: 201, correctedBytes: 3_250_000 } }),
        row(38, { basis: { kind: 'witness', witness: 'draft', witnessKind: 'frozen_page_text', member: '00000000-0000-4000-8000-000000000038' } }),
      ],
    }));
    renderPanel();
    await ready();
    const remedies = screen.getAllByTestId('backfill-remedy').map((el) => el.textContent ?? '');
    expect(remedies).toHaveLength(8);
    expect(remedies[0]).toContain('linked to a baseline');
    expect(remedies[1]).toContain('version retention removes that version');
    expect(remedies[0]).toContain('permanently exempt');
    expect(remedies[0]).toContain('Neither retention nor a new baseline removes the link');
    expect(remedies[0]).toContain('published search text, not the linked version');
    expect(remedies[0]).toContain('stays listed');
    expect(remedies[2]).toContain('The published page contained the same text');
    expect(remedies[7]).toContain('The draft contained the same text');
    for (const index of [2, 7]) {
      expect(remedies[index]).toContain('cannot change this text while the page is frozen');
      expect(remedies[index]).toContain('If a matching version is linked to a baseline, that version is permanently exempt');
      expect(remedies[index]).toContain('Thawing does not remove a baseline link or guarantee repair');
      expect(remedies[index]).not.toContain('Freezing the page linked a version');
    }
    expect(remedies[3]).toContain('Save the page or the draft');
    expect(remedies[4]).toContain('already occupied');
    // PR review A9: a sync that keeps or queues the local edit does not end it; only one that overwrites the page does.
    expect(remedies[4]).toContain('Open the page and save it; for a Confluence page it also ends when the next sync overwrites the page.');
    expect(remedies[4]).not.toContain('the next sync also ends it');
    expect(remedies[5]).toContain('Shorten the published text');
    for (const text of remedies) {
      expect(text).toMatch(/next pass checks this page again/i);
      expect(text).not.toMatch(/(pass|job|retention|it) (will |would |then )?(repairs?|corrects?|fix(es)?) (the|this) page/i);
      expect(text).not.toMatch(/will be (repaired|corrected|fixed)/i);
    }
  });

  it('a limits row reports where checking stopped, that later copies were not checked, and names the two installation-wide retention settings', async () => {
    api.list = () => Promise.resolve(list({
      items: [row(41, { reason: 'page_too_large', copies: 201, correctedBytes: 3_250_000, basis: { kind: 'size', affectedCopies: 201, correctedBytes: 3_250_000 } })],
    }));
    renderPanel();
    await ready();
    const remedy = screen.getByTestId('backfill-remedy');
    expect(screen.getByTestId('backfill-size-note')).toHaveTextContent(
      'Checking stopped at 201 affected copies and 3.1 MiB of corrected text (limits: 200 copies, 64 MiB). Copies after that point were not checked.',
    );
    expect(remedy).toHaveTextContent(
      'Version retention is not per page: it is set by RETENTION_VERSIONS_MAX and, on Community Edition, the age window page_versions_retention_days. These settings apply to the whole installation. Lowering either can permanently remove eligible versions on other pages.',
    );
    expect(remedy).toHaveTextContent('There is no per-page override');
    expect(remedy).toHaveTextContent('without blocking completion');
    expect(remedy).toHaveTextContent('The next pass checks this page again');
  });

  it('does not round a one-byte excess down to the stated limit', async () => {
    const correctedBytes = 64 * 1_048_576 + 1;
    api.list = () => Promise.resolve(list({ items: [row(42, {
      reason: 'page_too_large', copies: 4, correctedBytes, basis: { kind: 'size', affectedCopies: 4, correctedBytes },
    })] }));
    renderPanel();
    await ready();
    expect(screen.getByTestId('backfill-size-note')).toHaveTextContent(`${correctedBytes.toLocaleString()} bytes`);
  });

  it('marks a row that is not current without hiding it', async () => {
    api.list = () => Promise.resolve(list({ items: [row(51, { current: false, pass: 2 })] }));
    renderPanel();
    await ready();
    expect(screen.getByTestId('backfill-stale-chip')).toHaveTextContent('pass 2 — may be out of date');
  });

  it('the filter asks for its reason without a cursor and names the reasons in plain words', async () => {
    renderPanel();
    await ready();
    expect(listQuery(listCalls()[0]!).toString()).toBe('');
    const select = screen.getByTestId('backfill-filter');
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'All reasons', 'Shares text with a kept copy', 'Version slot occupied', 'Too large to index', 'Over the repair limits',
    ]);
    fireEvent.change(select, { target: { value: 'unindexable' } });
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    expect(listQuery(listCalls()[1]!).get('reason')).toBe('unindexable');
    expect(listQuery(listCalls()[1]!).has('cursor')).toBe(false);
  });

  it('no status hue on counters or reason chips (T4.9)', async () => {
    api.list = () => Promise.resolve(list({ items: [row(61, { spaceKey: 'ENG' })] }));
    renderPanel();
    await ready();
    const hue = /\b(text-(success|warning|destructive)|bg-(success|warning|destructive))\b/;
    expect(screen.getByTestId('backfill-counters').outerHTML).not.toMatch(hue);
    expect(screen.getByTestId('backfill-counters-all').outerHTML).not.toMatch(hue);
    expect(screen.getByText('ENG').className).not.toMatch(hue);
  });
});

/* ─── T4.5 one response on screen ───────────────────────────────────────── */

describe('one list response on screen (T4.5)', () => {
  it('Next replaces rows, count, time and coverage line with the second response, and nothing of the first remains', async () => {
    const second = deferred<unknown>();
    api.list = (q) => (q.has('cursor')
      ? second.promise
      : Promise.resolve(list({
        items: [row(1), row(2)], nextCursor: 2, total: 5,
        coverage: { status: 'unknown', sincePass: null, scannedPass: null },
        serverTime: '2031-03-05T14:10:00.000Z',
      })));
    renderPanel();
    await ready();
    expect(countLine()).toHaveTextContent(`Showing 2 of 5 listed pages · as of ${clock('2031-03-05T14:10:00.000Z')}`);
    expect(screen.getByTestId('backfill-coverage')).toHaveTextContent('This list may not match the pages');
    const next = screen.getByTestId('backfill-next-page');
    fireEvent.click(next);
    // While the request is out the section keeps what it shows and all three controls refuse.
    expect(screen.getByTestId('backfill-list')).toHaveAttribute('aria-busy', 'true');
    for (const id of ['backfill-first-page', 'backfill-next-page', 'backfill-refresh']) {
      expect(screen.getByTestId(id)).toHaveAttribute('aria-disabled', 'true');
    }
    expect(screen.getByText('Page 1')).toBeInTheDocument();
    expect(listQuery(listCalls()[1]!).get('cursor')).toBe('2');

    second.resolve(list({
      items: [row(3)], nextCursor: null, total: 4,
      coverage: { status: 'partial', sincePass: 3, scannedPass: null },
      serverTime: '2031-03-05T14:11:00.000Z',
    }));
    await waitFor(() => expect(screen.getByText('Page 3')).toBeInTheDocument());
    expect(screen.queryByText('Page 1')).toBeNull();
    expect(countLine()).toHaveTextContent(`Showing 1 of 4 listed pages · as of ${clock('2031-03-05T14:11:00.000Z')}`);
    expect(countLine().textContent).not.toContain('of 5');
    expect(screen.getByTestId('backfill-coverage')).toHaveTextContent('A pass is rebuilding this list');
    expect(screen.getByTestId('backfill-coverage')).not.toHaveTextContent('may not match');
  });

  it('First page asks without a cursor; Refresh asks again with the cursor of the page shown', async () => {
    api.list = (q) => Promise.resolve(q.get('cursor') === '2'
      ? list({ items: [row(3)], nextCursor: null, total: 3 })
      : list({ items: [row(1), row(2)], nextCursor: 2, total: 3 }));
    renderPanel();
    await ready();
    fireEvent.click(screen.getByTestId('backfill-next-page'));
    await screen.findByText('Page 3');
    fireEvent.click(screen.getByTestId('backfill-refresh'));
    await waitFor(() => expect(listCalls()).toHaveLength(3));
    expect(listQuery(listCalls()[2]!).get('cursor')).toBe('2');
    await screen.findByText('Page 3');
    fireEvent.click(screen.getByTestId('backfill-first-page'));
    await waitFor(() => expect(listCalls()).toHaveLength(4));
    expect(listQuery(listCalls()[3]!).has('cursor')).toBe(false);
    await screen.findByText('Page 1');
  });

  it('a response without rows and with a total above 0 is not an empty list; First page is the way back and focus stays on the control used', async () => {
    api.list = (q) => Promise.resolve(q.has('cursor')
      ? list({ items: [], nextCursor: null, total: 1 })
      : list({ items: [row(1)], nextCursor: 1, total: 1 }));
    renderPanel();
    await ready();
    const next = screen.getByTestId('backfill-next-page');
    next.focus();
    fireEvent.click(next);
    await waitFor(() => expect(countLine()).toHaveTextContent('No listed page comes after this point any more. 1 page is listed.'));
    expect(countLine().textContent).not.toMatch(/No page is listed\.|No pages with this reason/);
    expect(screen.queryByTestId('backfill-row')).toBeNull();
    expect(screen.getByTestId('backfill-first-page')).not.toHaveAttribute('aria-disabled');
    expect(screen.getByTestId('backfill-next-page')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('backfill-next-page')).toHaveFocus();
    fireEvent.click(screen.getByTestId('backfill-first-page'));
    await screen.findByText('Page 1');
  });

  it('a response with a total of 0 renders the empty text, by coverage', async () => {
    const cases: Array<['complete' | 'partial' | 'unknown', string]> = [
      ['complete', 'No page is listed.'],
      ['partial', 'No page is listed so far.'],
      ['unknown', 'Not known yet: a list appears after the next pass of this version.'],
    ];
    for (const [coverage, text] of cases) {
      api.list = () => Promise.resolve(list({
        items: [], total: 0,
        coverage: { status: coverage, sincePass: coverage === 'unknown' ? null : 3, scannedPass: coverage === 'complete' ? 3 : null },
      }));
      const { unmount } = renderPanel();
      await ready();
      expect(countLine()).toHaveTextContent(text);
      if (coverage === 'unknown') expect(countLine().textContent).not.toContain('No page is listed.');
      unmount();
    }
  });

  it('a filter with a total of 0 says no more than that response\'s coverage allows, with Show all reasons', async () => {
    const copy: Record<string, string> = {
      complete: 'No pages with this reason.',
      partial: 'No pages with this reason so far; a pass is still rebuilding the list.',
      unknown: 'Not known for this reason: the list may not match the pages.',
    };
    for (const coverage of ['complete', 'partial', 'unknown'] as const) {
      api.list = (q) => Promise.resolve(q.has('reason')
        ? list({ items: [], total: 0, coverage: { status: coverage, sincePass: coverage === 'unknown' ? null : 3, scannedPass: null } })
        : list());
      const { unmount } = renderPanel();
      await ready();
      fireEvent.change(screen.getByTestId('backfill-filter'), { target: { value: 'unindexable' } });
      await waitFor(() => expect(countLine()).toHaveTextContent(copy[coverage]!));
      const showAll = screen.getByRole('button', { name: 'Show all reasons' });
      fireEvent.click(showAll);
      await screen.findByText('Page 11');
      expect((screen.getByTestId('backfill-filter') as HTMLSelectElement).value).toBe('');
      unmount();
    }
  });

  it('a failed Next keeps the shown page, its time and its cursor and offers Retry, which repeats the same request', async () => {
    let failNext = true;
    api.list = (q) => (q.has('cursor')
      ? (failNext ? Promise.reject(new Error('no')) : Promise.resolve(list({ items: [row(3)], total: 3 })))
      : Promise.resolve(list({ items: [row(1), row(2)], nextCursor: 2, total: 3 })));
    renderPanel();
    await ready();
    const before = countLine().textContent;
    fireEvent.click(screen.getByTestId('backfill-next-page'));
    const strip = await screen.findByTestId('backfill-list-retry');
    expect(strip).toHaveTextContent('The page shown is unchanged');
    expect(screen.getByText('Page 1')).toBeInTheDocument();
    expect(countLine().textContent).toBe(before);
    // The position did not advance: Next still asks for the rows after the page shown.
    failNext = false;
    fireEvent.click(within(strip).getByRole('button', { name: 'Retry list read' }));
    await screen.findByText('Page 3');
    expect(listQuery(listCalls().at(-1)!).get('cursor')).toBe('2');
    expect(screen.queryByTestId('backfill-list-retry')).toBeNull();
  });

  describe('the reason filter names the response on screen (PR review B-1)', () => {
    const select = () => screen.getByTestId('backfill-filter') as HTMLSelectElement;
    const all = () => list({ items: [row(1), row(2, { reason: 'identity_conflict', basis: { kind: 'identity_slot', slot: '00000000-0000-4000-8000-000000000002' } })], nextCursor: 2, total: 3 });
    const unindexable = () => list({ items: [row(7, { reason: 'unindexable', basis: { kind: 'published_text' } })], total: 1 });
    /** The unfiltered list answers; a request for `unindexable` fails while `failing` is set. */
    function serve(control: { failing: boolean }) {
      api.list = (q) => {
        if (q.get('reason') === 'unindexable') return control.failing ? Promise.reject(new Error('no')) : Promise.resolve(unindexable());
        return Promise.resolve(q.has('cursor') ? list({ items: [row(3)], nextCursor: null, total: 3 }) : all());
      };
    }

    it.each([
      ['Refresh', 'backfill-refresh', 'Page 1'],
      ['Next', 'backfill-next-page', 'Page 3'],
    ])('a filter change that fails, then %s: the list read is the unfiltered one and the filter says so', async (_label, control, shownPage) => {
      const state = { failing: true };
      serve(state);
      renderPanel();
      await ready();
      fireEvent.change(select(), { target: { value: 'unindexable' } });
      await screen.findByTestId('backfill-list-retry');
      // The response on screen is still the unfiltered one, and the filter names it.
      expect(screen.getByText('Page 1')).toBeInTheDocument();
      expect(select().value).toBe('');
      fireEvent.click(screen.getByTestId(control));
      await waitFor(() => expect(screen.queryByTestId('backfill-list-retry')).toBeNull());
      await screen.findByText(shownPage);
      expect(listQuery(listCalls().at(-1)!).has('reason')).toBe(false);
      expect(select().value).toBe('');
    });

    it('while the chosen reason is being read the filter shows the choice; Retry after the failure reads it, and the filter then names it', async () => {
      const state = { failing: true };
      const first = deferred<unknown>();
      let held = true;
      api.list = (q) => {
        if (q.get('reason') !== 'unindexable') return Promise.resolve(all());
        if (held) { held = false; return first.promise; }
        return state.failing ? Promise.reject(new Error('no')) : Promise.resolve(unindexable());
      };
      renderPanel();
      await ready();
      fireEvent.change(select(), { target: { value: 'unindexable' } });
      // In flight: the control shows what was asked, the rows are still the old response (marked busy).
      expect(select().value).toBe('unindexable');
      expect(screen.getByTestId('backfill-list')).toHaveAttribute('aria-busy', 'true');
      expect(screen.getByText('Page 1')).toBeInTheDocument();
      first.reject(new Error('no'));
      const strip = await screen.findByTestId('backfill-list-retry');
      expect(select().value).toBe('');
      state.failing = false;
      fireEvent.click(within(strip).getByRole('button', { name: 'Retry list read' }));
      await screen.findByText('Page 7');
      expect(listQuery(listCalls().at(-1)!).get('reason')).toBe('unindexable');
      expect(select().value).toBe('unindexable');
      // Refresh of that response keeps its reason, in the request and in the control.
      fireEvent.click(screen.getByTestId('backfill-refresh'));
      await waitFor(() => expect(listCalls()).toHaveLength(4));
      expect(listQuery(listCalls().at(-1)!).get('reason')).toBe('unindexable');
      expect(select().value).toBe('unindexable');
    });
  });

  it('a first read that fails shows a destructive sentence and Retry; Retry keeps focus until it settles', async () => {
    const retry = deferred<unknown>();
    let calls = 0;
    api.list = () => (++calls === 1 ? Promise.reject(new Error('no')) : retry.promise);
    renderPanel();
    const strip = await screen.findByTestId('backfill-list-retry');
    expect(strip).toHaveTextContent('The list of unrepaired pages could not be read.');
    const button = within(strip).getByRole('button', { name: 'Retry list read' });
    button.focus();
    fireEvent.click(button);
    const pending = await within(screen.getByTestId('backfill-list-retry')).findByRole('button', { name: 'Retrying…' });
    expect(pending).toHaveFocus();
    expect(pending).toHaveAttribute('aria-disabled', 'true');
    retry.resolve(list());
    await screen.findByText('Page 11');
    expect(document.activeElement).not.toBe(document.body);
  });

  it('status polls of any content change nothing in the list section and send no list request; nor do focus or reconnect', async () => {
    renderPanel();
    await ready();
    const rowsBefore = screen.getByTestId('backfill-list').innerHTML;
    const calls = listCalls().length;
    api.status = () => Promise.resolve(status('running', { failedAttempts: [attempt(2)] }));
    await poll();
    api.status = () => Promise.resolve(status('stalled', { serverTime: '2031-03-05T15:00:00.000Z' }));
    await poll();
    act(() => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getByTestId('backfill-list').innerHTML).toBe(rowsBefore);
    expect(listCalls()).toHaveLength(calls);
  });

  it('an earlier response is never put back: a slow answer for a filter that was replaced is dropped', async () => {
    const slowAll = deferred<unknown>();
    const reason = deferred<unknown>();
    let n = 0;
    api.list = (q) => {
      n += 1;
      if (n === 1) return Promise.resolve(list({ items: [row(1)], total: 1 }));
      return q.has('reason') ? reason.promise : slowAll.promise;
    };
    renderPanel();
    await ready();
    fireEvent.change(screen.getByTestId('backfill-filter'), { target: { value: 'unindexable' } }); // request 2
    fireEvent.change(screen.getByTestId('backfill-filter'), { target: { value: '' } }); // request 3: all reasons again
    slowAll.resolve(list({ items: [row(9)], total: 1 }));
    await screen.findByText('Page 9');
    reason.resolve(list({ items: [row(7)], total: 1 })); // the older answer arrives last
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('Page 7')).toBeNull();
    expect(screen.getByText('Page 9')).toBeInTheDocument();
  });
});

/* ─── T4.6 request a pass ───────────────────────────────────────────────── */

describe('request a new pass (T4.6)', () => {
  const request = () => screen.getByTestId('backfill-request-pass');

  it('202: a toast, one POST, and a status refetch', async () => {
    renderPanel();
    await ready();
    const reads = () => mocks.apiFetch.mock.calls.filter(([p]) => p === STATUS_PATH).length;
    const before = reads();
    fireEvent.click(request());
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith('Pass 4 started'));
    expect(passCalls()).toHaveLength(1);
    expect(passCalls()[0]![1]).toMatchObject({ method: 'POST' });
    expect(new Headers(passCalls()[0]![1]!.headers).get('Authorization')).toBe('Bearer admin-token');
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it.each([
    ['lease_held', 409, 'No new pass was started: the job was claimed by a run. Request again when the status shows it has finished.'],
    ['local_run_active', 409, 'No new pass was started: this backend is inside a run of the job. Request again when the status shows it has finished.'],
  ])('%s is informational: neither a success nor an error', async (reason, httpStatus, sentence) => {
    api.pass = () => Promise.resolve(answer(httpStatus, { code: 'pass_not_started', reason }));
    renderPanel();
    await ready();
    fireEvent.click(request());
    await waitFor(() => expect(mocks.toast.message).toHaveBeenCalledWith(sentence));
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(passCalls()).toHaveLength(1);
  });

  // Each reason under the status the server sends it with (a refusal under another status is not read as one).
  it.each([
    ['state_invalid', 409], ['parent_heap_limit', 409], ['claim_failed', 409],
    ['stopped', 503], ['pool_unavailable', 503], ['connection_lost', 503],
  ] as const)(
    'the other not-started reason %s (HTTP %i) is an error',
    async (reason, httpStatus) => {
      api.pass = () => Promise.resolve(answer(httpStatus, { code: 'pass_not_started', reason }));
      renderPanel();
      await ready();
      fireEvent.click(request());
      await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
      expect(String(mocks.toast.error.mock.calls[0]![0])).toMatch(/^No new pass was started/);
      expect(mocks.toast.success).not.toHaveBeenCalled();
      expect(passCalls()).toHaveLength(1);
    },
  );

  it('pass_unknown renders a persistent notice that ends when the status line next changes; one POST', async () => {
    api.pass = () => Promise.resolve(answer(503, { code: 'pass_unknown', reason: 'reconciliation_failed' }));
    renderPanel();
    await ready();
    fireEvent.click(request());
    const notice = await screen.findByTestId('backfill-pass-unknown');
    expect(notice).toHaveTextContent('The backend could not confirm whether a pass started.');
    expect(notice).toHaveTextContent('Do not request again while a pass is shown as running');
    expect(notice).toHaveTextContent('its lease ends within 15 minutes');
    expect(mocks.toast.success).not.toHaveBeenCalled();
    // The refetch after the answer returns the same line: the notice stays.
    await act(async () => { await Promise.resolve(); });
    await poll();
    expect(screen.getByTestId('backfill-pass-unknown')).toBeInTheDocument();
    // The line changes (a pass is running now): the notice ends.
    api.status = () => Promise.resolve(status('running'));
    await poll();
    await waitFor(() => expect(screen.queryByTestId('backfill-pass-unknown')).toBeNull());
    expect(passCalls()).toHaveLength(1);
  });

  it('an answer that is not a typed refusal is an error, never a success', async () => {
    api.pass = () => Promise.resolve(answer(500, { statusCode: 500, error: 'Internal Server Error', message: 'Internal Server Error' }));
    renderPanel();
    await ready();
    fireEvent.click(request());
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Internal Server Error'));
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(passCalls()).toHaveLength(1);
  });

  it('a 401 on the POST is an error and is not sent again (PR review A7); a lost answer says a pass may have started', async () => {
    api.pass = () => Promise.resolve(new Response('Unauthorized', { status: 401 }));
    renderPanel();
    await ready();
    fireEvent.click(request());
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(
      'Your session ended before the request was accepted. Check the status, then request again.',
    ));
    expect(passCalls()).toHaveLength(1);

    api.pass = () => Promise.reject(new TypeError('Failed to fetch'));
    fireEvent.click(request());
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(
      'The request was sent, but no answer arrived. A pass may have started: check the status before requesting again.',
    ));
    expect(passCalls()).toHaveLength(2);
    expect(mocks.toast.success).not.toHaveBeenCalled();
  });

  it('a session that cannot be confirmed sends nothing', async () => {
    api.session = () => Promise.reject(new ApiError(401, 'Session expired'));
    renderPanel();
    await ready();
    fireEvent.click(request());
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(
      'Your session could not be confirmed, so nothing was sent. Try again.',
    ));
    expect(passCalls()).toHaveLength(0);
  });

  it('a second press while the request is out sends nothing', async () => {
    const pending = deferred<Response>();
    api.pass = () => pending.promise;
    renderPanel();
    await ready();
    fireEvent.click(request());
    await waitFor(() => expect(request()).toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(request());
    pending.resolve(answer(202, { started: true, pass: 4 }));
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalled());
    expect(passCalls()).toHaveLength(1);
  });

  it('is aria-disabled with a visible reason under a fresh running status, and enabled when that status could not be refreshed', async () => {
    api.status = () => Promise.resolve(status('running'));
    renderPanel();
    await screen.findByTestId('backfill-state-line');
    expect(request()).toHaveAttribute('aria-disabled', 'true');
    expect(request()).not.toBeDisabled();
    expect(screen.getByTestId('backfill-request-note')).toHaveTextContent('A pass holds the lease.');
    fireEvent.click(request());
    expect(passCalls()).toHaveLength(0);

    api.status = () => Promise.reject(new Error('down'));
    await poll();
    await screen.findByTestId('backfill-status-retry');
    expect(request()).not.toHaveAttribute('aria-disabled');
    expect(screen.queryByTestId('backfill-request-note')).toBeNull();
    fireEvent.click(request());
    await waitFor(() => expect(passCalls()).toHaveLength(1));
  });
});

/* ─── T4.8 live region ──────────────────────────────────────────────────── */

describe('live region (T4.8)', () => {
  it('announces a changed status line and a new list page, and nothing on a poll that changes nothing', async () => {
    api.status = () => Promise.resolve(status('paused'));
    renderPanel();
    await ready();
    // The first status line is in the document; the first list response is announced.
    expect(liveRegion().textContent).toMatch(/^Showing 2 of 2 listed pages, as of /);
    const initial = liveRegion().textContent;
    await poll();
    expect(liveRegion().textContent).toBe(initial);
    api.status = () => Promise.resolve(status('running'));
    await poll();
    await waitFor(() => expect(liveRegion().textContent).toMatch(/^Running — pass 3/));
    // Progress moving inside the same line is not an announcement.
    api.status = () => Promise.resolve(status('running', {}, { progress: { cursor: 6000, highWater: 12400 } }));
    const running = liveRegion().textContent;
    await poll();
    expect(liveRegion().textContent).toBe(running);
    // A new list page.
    fireEvent.click(screen.getByTestId('backfill-refresh'));
    await waitFor(() => expect(liveRegion().textContent).toMatch(/^Showing 2 of 2 listed pages, as of /));
  });

  it('a page without rows is announced as such', async () => {
    api.list = (q) => Promise.resolve(q.has('cursor')
      ? list({ items: [], total: 1 })
      : list({ items: [row(1)], nextCursor: 1, total: 1 }));
    renderPanel();
    await ready();
    fireEvent.click(screen.getByTestId('backfill-next-page'));
    await waitFor(() => expect(liveRegion().textContent).toMatch(/^No listed page comes after this point any more\. 1 page is listed/));
  });

  it('announces a failed attempt no earlier response of this mount contained, once, with the state line unchanged; focus does not move', async () => {
    api.status = () => Promise.resolve(status('running', { failedAttempts: [] }));
    renderPanel();
    await ready();
    const before = liveRegion().textContent;
    screen.getByTestId('backfill-refresh').focus();

    api.status = () => Promise.resolve(status('running', { failedAttempts: [attempt(2)] }));
    await poll();
    await waitFor(() => expect(liveRegion().textContent).toBe(
      `An attempt failed at ${clock(attempt(2).failedAt)}: The text parser ran out of memory.`,
    ));
    expect(liveRegion().textContent).not.toBe(before);
    expect(screen.getByTestId('backfill-refresh')).toHaveFocus();

    // The same response again: silent (the region keeps what it said; nothing new is added).
    const said = liveRegion().textContent;
    await poll();
    expect(liveRegion().textContent).toBe(said);

    // Two further records in one response: one announcement naming their count and the latest.
    api.status = () => Promise.resolve(status('running', { failedAttempts: [attempt(5), attempt(4), attempt(2)] }));
    await poll();
    await waitFor(() => expect(liveRegion().textContent).toBe(
      `2 attempts failed; the latest at ${clock(attempt(5).failedAt)}: The text parser ran out of memory.`,
    ));
    expect(screen.getByTestId('backfill-refresh')).toHaveFocus();
  });

  it('does not announce the records of the first response, nor a record that leaves the set', async () => {
    api.status = () => Promise.resolve(status('done', { failedAttempts: [attempt(5), attempt(4)] }));
    renderPanel();
    await ready();
    expect(liveRegion().textContent).not.toMatch(/attempt/);
    api.status = () => Promise.resolve(status('done', { failedAttempts: [attempt(5)] }));
    await poll();
    expect(liveRegion().textContent).not.toMatch(/attempt/);
  });
});

/* ─── T4.10 focus ───────────────────────────────────────────────────────── */

describe('focus (T4.10)', () => {
  it.each([
    ['First page', () => screen.getByTestId('backfill-first-page')],
    ['Next', () => screen.getByTestId('backfill-next-page')],
    ['Refresh', () => screen.getByTestId('backfill-refresh')],
    ['a row link', () => within(screen.getAllByTestId('backfill-row')[0]!).getByRole('link')],
    ['the filter', () => screen.getByTestId('backfill-filter')],
  ])('a status poll that changes every field leaves focus on %s', async (_name, target) => {
    api.list = () => Promise.resolve(list({ items: [row(1), row(2)], nextCursor: 2, total: 5 }));
    renderPanel();
    await ready();
    const control = target();
    control.focus();
    expect(control).toHaveFocus();
    const sequence = [
      status('running', { failedAttempts: [attempt(2)] }),
      status('stalled', { failedAttempts: [attempt(3), attempt(2)] }),
      status('done', { failedAttempts: [] }),
      status('invalid'),
      status('not_started', { failedAttempts: [attempt(4)] }),
    ];
    for (const next of sequence) {
      api.status = () => Promise.resolve(next);
      await poll();
      expect(document.activeElement).toBe(control);
    }
  });

  it('after Next to the last page, Next is aria-disabled and still focused', async () => {
    api.list = (q) => Promise.resolve(q.has('cursor')
      ? list({ items: [row(3)], nextCursor: null, total: 3 })
      : list({ items: [row(1), row(2)], nextCursor: 2, total: 3 }));
    renderPanel();
    await ready();
    const next = screen.getByTestId('backfill-next-page');
    next.focus();
    fireEvent.click(next);
    await screen.findByText('Page 3');
    expect(next).toBe(screen.getByTestId('backfill-next-page'));
    expect(next).toHaveAttribute('aria-disabled', 'true');
    expect(next).toHaveFocus();
  });

  it('a response that removes the focused row link sends focus to the count line; a row that survives a Refresh keeps it', async () => {
    let step = 0;
    api.list = () => {
      step += 1;
      if (step === 1) return Promise.resolve(list({ items: [row(1), row(2)], total: 2 }));
      if (step === 2) return Promise.resolve(list({ items: [row(2)], total: 1 })); // Refresh: row 2 survives
      return Promise.resolve(list({ items: [row(5)], total: 1 })); // a response that drops row 2
    };
    renderPanel();
    await ready();
    const links = () => screen.getAllByTestId('backfill-row').map((r) => within(r).getByRole('link'));
    links()[1]!.focus();
    const survivor = links()[1]!;
    fireEvent.click(screen.getByTestId('backfill-refresh'));
    await waitFor(() => expect(screen.queryByText('Page 1')).toBeNull());
    expect(links()[0]).toBe(survivor);
    expect(survivor).toHaveFocus();

    fireEvent.click(screen.getByTestId('backfill-refresh'));
    await screen.findByText('Page 5');
    expect(countLine()).toHaveFocus();
  });

  it('no case ends with focus on <body> after a first-page read, Next or Refresh was used', async () => {
    api.list = (q) => Promise.resolve(q.has('cursor')
      ? list({ items: [row(3)], nextCursor: null, total: 3 })
      : list({ items: [row(1), row(2)], nextCursor: 2, total: 3 }));
    renderPanel();
    await ready();
    for (const id of ['backfill-next-page', 'backfill-refresh', 'backfill-first-page']) {
      const control = screen.getByTestId(id);
      control.focus();
      fireEvent.click(control);
      await waitFor(() => expect(screen.getByTestId('backfill-list')).toHaveAttribute('aria-busy', 'false'));
      expect(document.activeElement).toBe(control);
    }
  });
});

/* ─── T4.11 coverage ────────────────────────────────────────────────────── */

describe('coverage (T4.11)', () => {
  it('unknown with rows: the notice, and the rows marked', async () => {
    api.list = () => Promise.resolve(list({
      items: [row(1, { current: false, pass: 1 })],
      coverage: { status: 'unknown', sincePass: null, scannedPass: null },
    }));
    renderPanel();
    await ready();
    const notice = screen.getByTestId('backfill-coverage');
    expect(notice).toHaveAttribute('role', 'status');
    expect(notice).toHaveTextContent('This list may not match the pages: a backend of an older version has run the job since it was written, or no pass has run on this version. Request a new pass; when it has finished, refresh this list.');
    expect(screen.getByTestId('backfill-stale-chip')).toBeInTheDocument();
    expect(screen.getAllByTestId('backfill-row')).toHaveLength(1);
  });

  it('partial: the rebuilding line; complete: no coverage line at all', async () => {
    api.list = () => Promise.resolve(list({ coverage: { status: 'partial', sincePass: 3, scannedPass: null } }));
    const first = renderPanel();
    await ready();
    expect(screen.getByTestId('backfill-coverage')).toHaveTextContent('A pass is rebuilding this list. Rows from earlier passes are marked.');
    first.unmount();
    api.list = () => Promise.resolve(list());
    renderPanel();
    await ready();
    expect(screen.queryByTestId('backfill-coverage')).toBeNull();
  });
});

/* ─── Counters, details, order ──────────────────────────────────────────── */

describe('counters and reading order', () => {
  it('shows this pass and all passes for the headline counters, with every counter inside a details element', async () => {
    renderPanel();
    await ready();
    const table = screen.getByTestId('backfill-counters');
    const cells = (label: string) => {
      const tr = within(table).getByRole('rowheader', { name: label }).closest('tr')!;
      return within(tr).getAllByRole('cell').map((c) => c.textContent);
    };
    expect(cells('Repaired')).toEqual(['4', '40']);
    expect(cells('Left as is')).toEqual(['1', '4']); // three reasons summed
    expect(cells('Over the repair limits')).toEqual(['2', '2']);
    expect(cells('Single copies skipped')).toEqual(['1', '5']);
    expect(screen.getByTestId('backfill-all-counters').tagName).toBe('DETAILS');
    expect(within(screen.getByTestId('backfill-counters-all')).getAllByRole('row')).toHaveLength(1 + 17);
  });

  it('keeps the keyboard order: request → details → filter → row links → first page → next → refresh', async () => {
    api.status = () => Promise.resolve(status('done', { failedAttempts: [attempt(2), attempt(1)] }));
    renderPanel();
    await ready();
    const panel = screen.getByTestId('body-text-backfill-panel');
    const order = Array.from(panel.querySelectorAll<HTMLElement>('button, summary, select, a[href]'))
      .filter((el) => el.getAttribute('tabindex') !== '-1')
      .map((el) => el.getAttribute('data-testid') ?? el.tagName.toLowerCase());
    expect(order).toEqual([
      'backfill-request-pass', 'summary', 'summary', 'backfill-filter', 'a', 'a',
      'backfill-first-page', 'backfill-next-page', 'backfill-refresh',
    ]);
    expect(screen.getByRole('list', { name: 'Pages left unrepaired' })).toBeInTheDocument();
    for (const id of ['backfill-first-page', 'backfill-next-page', 'backfill-refresh', 'backfill-request-pass']) {
      expect(screen.getByTestId(id)).not.toBeDisabled();
    }
  });
});
