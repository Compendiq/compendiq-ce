/**
 * The pass request on the wire (#2116; PR #2178 review A, finding A7): how
 * many POSTs one request sends, counted on `fetch` itself, with the real
 * authenticated request helper and its 401 refresh behind it. The panel's
 * own tests (`BodyTextBackfillPanel.test.tsx`) cover what each answer shows.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { apiFetch } from '../../../shared/lib/api';
import { requestBodyTextBackfillPass } from './body-text-backfill-api';

let storeState: Record<string, unknown> = {};

vi.mock('../../../stores/auth-store', () => ({
  useAuthStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector(storeState),
    { getState: () => storeState },
  ),
  // Read by refreshAccessTokenOnce (#2179); no sign-out ended this session.
  isSessionBarrierUp: () => false,
}));


const USER = { id: '00000000-0000-4000-8000-000000000001', username: 'admin', role: 'admin' };
const OTHER = { id: '00000000-0000-4000-8000-000000000002', username: 'other', role: 'admin' };
const PASS_URL = '/api/admin/body-text-backfill/pass';
const REFRESH_URL = '/api/auth/refresh';
const SESSION_URL = '/api/settings';
const SETTINGS = { hasConfluencePat: false, selectedSpaces: [], confluenceEnabled: true, theme: 'graphite' };

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

interface Sent { url: string; method: string; authorization: string | null }

/** Routes every `fetch` by URL; each handler sees how often its URL was called before. */
function network(handlers: Record<string, (nth: number) => Response | Promise<Response>>): Sent[] {
  const sent: Sent[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = String(input);
    const nth = sent.filter((request) => request.url === url).length;
    sent.push({ url, method: init?.method ?? 'GET', authorization: new Headers(init?.headers).get('Authorization') });
    const handler = handlers[url];
    if (!handler) return Promise.reject(new Error(`unexpected request ${url}`));
    return Promise.resolve(handler(nth));
  });
  return sent;
}

const to = (sent: Sent[], url: string) => sent.filter((request) => request.url === url);

beforeEach(() => {
  storeState = {
    accessToken: 'valid-token', user: USER, isAuthenticated: true,
    setAuth: (accessToken: string, user: unknown) => { storeState = { ...storeState, accessToken, user }; },
    clearAuth: () => { storeState = { ...storeState, accessToken: null, user: null, isAuthenticated: false }; },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('requestBodyTextBackfillPass sends the POST exactly once', () => {
  it('202: one POST with the session\'s bearer, after the session check', async () => {
    const sent = network({
      [SESSION_URL]: () => json(200, SETTINGS),
      [PASS_URL]: () => json(202, { started: true, pass: 4 }),
    });
    expect(await requestBodyTextBackfillPass()).toEqual({ kind: 'started', pass: 4 });
    expect(to(sent, PASS_URL)).toEqual([{ url: PASS_URL, method: 'POST', authorization: 'Bearer valid-token' }]);
    expect(sent.map((request) => request.url)).toEqual([SESSION_URL, PASS_URL]);
  });

  it('a 401 on the POST with a refresh available is not sent again: one POST, no refresh on its behalf, and never a success', async () => {
    const sent = network({
      [SESSION_URL]: () => json(200, SETTINGS),
      // A second POST would be accepted: the count below shows none was sent.
      [PASS_URL]: (nth) => (nth === 0 ? new Response('Unauthorized', { status: 401 }) : json(202, { started: true, pass: 4 })),
      [REFRESH_URL]: () => json(200, { accessToken: 'new-token', user: USER }),
    });
    const answer = await requestBodyTextBackfillPass();
    expect(to(sent, PASS_URL)).toHaveLength(1);
    expect(to(sent, REFRESH_URL)).toHaveLength(0);
    expect(answer.kind).toBe('error');
    expect(answer).toEqual({ kind: 'error', message: expect.stringMatching(/session/i) });
    // The session itself is left to the next ordinary request.
    expect(storeState.accessToken).toBe('valid-token');
  });

  it('an expired session is refreshed by the session check, before the POST: the one POST carries the new bearer', async () => {
    const sent = network({
      [SESSION_URL]: (nth) => (nth === 0 ? new Response('Unauthorized', { status: 401 }) : json(200, SETTINGS)),
      [REFRESH_URL]: () => json(200, { accessToken: 'new-token', user: USER }),
      [PASS_URL]: () => json(202, { started: true, pass: 5 }),
    });
    expect(await requestBodyTextBackfillPass()).toEqual({ kind: 'started', pass: 5 });
    expect(to(sent, REFRESH_URL)).toHaveLength(1);
    expect(to(sent, PASS_URL)).toEqual([{ url: PASS_URL, method: 'POST', authorization: 'Bearer new-token' }]);
  });

  it.each([
    ['the session check fails', () => new Response('Bad gateway', { status: 502 })],
    ['the session check answers something that is not this application\'s settings', () => json(200, { ok: true })],
    ['the session check answers a sign-in page', () => new Response('<html>Sign in</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })],
  ])('nothing is sent when %s', async (_label, session) => {
    const sent = network({ [SESSION_URL]: session, [PASS_URL]: () => json(202, { started: true, pass: 4 }) });
    const answer = await requestBodyTextBackfillPass();
    expect(to(sent, PASS_URL)).toHaveLength(0);
    expect(answer).toEqual({ kind: 'error', message: 'Your session could not be confirmed, so nothing was sent. Try again.' });
  });

  it('nothing is sent when the session is gone, or belongs to another account by the time the check has answered', async () => {
    const gone = network({
      [SESSION_URL]: () => new Response('Unauthorized', { status: 401 }),
      [REFRESH_URL]: () => new Response('Invalid', { status: 401 }),
      [PASS_URL]: () => json(202, { started: true, pass: 4 }),
    });
    expect((await requestBodyTextBackfillPass()).kind).toBe('error');
    expect(to(gone, PASS_URL)).toHaveLength(0);
    vi.restoreAllMocks();

    storeState = { ...storeState, accessToken: 'valid-token', user: USER, isAuthenticated: true };
    const switched = network({
      [SESSION_URL]: () => {
        storeState = { ...storeState, accessToken: 'other-token', user: OTHER };
        return json(200, SETTINGS);
      },
      [PASS_URL]: () => json(202, { started: true, pass: 4 }),
    });
    expect((await requestBodyTextBackfillPass()).kind).toBe('error');
    expect(to(switched, PASS_URL)).toHaveLength(0);
  });

  it('an indeterminate answer (the connection fails after the POST was sent) is one POST and an error that says to check the status', async () => {
    const sent = network({
      [SESSION_URL]: () => json(200, SETTINGS),
      [PASS_URL]: (nth) => (nth === 0 ? Promise.reject(new TypeError('Failed to fetch')) : json(202, { started: true, pass: 4 })),
    });
    const answer = await requestBodyTextBackfillPass();
    expect(to(sent, PASS_URL)).toHaveLength(1);
    expect(answer).toEqual({
      kind: 'error',
      message: 'The request was sent, but no answer arrived. A pass may have started: check the status before requesting again.',
    });
  });

  it.each([
    [502, new Response('<html>Bad gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } })],
    [504, new Response('', { status: 504 })],
    [200, json(200, { started: true, pass: 4 })],
    [202, json(202, { started: 'yes' })],
    [202, new Response('not json', { status: 202, headers: { 'Content-Type': 'application/json' } })],
  ])('an answer the contract does not know (HTTP %i) is one POST and an error, never a success', async (_status, response) => {
    const sent = network({ [SESSION_URL]: () => json(200, SETTINGS), [PASS_URL]: () => response });
    const answer = await requestBodyTextBackfillPass();
    expect(to(sent, PASS_URL)).toHaveLength(1);
    expect(answer.kind).toBe('error');
  });

  it.each([
    [409, { code: 'pass_not_started', reason: 'lease_held' }, { kind: 'not_started', reason: 'lease_held' }],
    [503, { code: 'pass_not_started', reason: 'pool_unavailable' }, { kind: 'not_started', reason: 'pool_unavailable' }],
    [503, { code: 'pass_unknown', reason: 'still_deciding' }, { kind: 'unknown', reason: 'still_deciding' }],
    [429, { statusCode: 429, error: 'Too Many Requests', message: 'Rate limit exceeded, retry in 1 minute' },
      { kind: 'error', message: 'Rate limit exceeded, retry in 1 minute' }],
    [403, { statusCode: 403, error: 'Forbidden', message: 'Admin access required' }, { kind: 'error', message: 'Admin access required' }],
  ])('HTTP %i %j is read as it is, from one POST', async (status, body, expected) => {
    const sent = network({ [SESSION_URL]: () => json(200, SETTINGS), [PASS_URL]: () => json(status, body) });
    expect(await requestBodyTextBackfillPass()).toEqual(expected);
    expect(to(sent, PASS_URL)).toHaveLength(1);
  });

  it.each([
    // The two pairings of the review, then the other ways a status and a refusal can disagree.
    [503, { code: 'pass_not_started', reason: 'lease_held' }],
    [409, { code: 'pass_unknown', reason: 'still_deciding' }],
    [409, { code: 'pass_not_started', reason: 'pool_unavailable' }],
    [409, { code: 'pass_unknown', reason: 'reconciliation_failed' }],
    [500, { code: 'pass_not_started', reason: 'lease_held' }],
    [502, { code: 'pass_unknown', reason: 'still_deciding' }],
  ])('a refusal under a status the server never sends it with (HTTP %i %j) is not read as that refusal: one POST and the unrecognised-answer error (PR review R2-A4)', async (status, body) => {
    const sent = network({
      [SESSION_URL]: () => json(200, SETTINGS),
      // A second POST would be accepted: the count below shows none was sent.
      [PASS_URL]: (nth) => (nth === 0 ? json(status, body) : json(202, { started: true, pass: 4 })),
    });
    expect(await requestBodyTextBackfillPass()).toEqual({
      kind: 'error', message: `The request failed (HTTP ${status}). Check the status before requesting again.`,
    });
    expect(to(sent, PASS_URL)).toHaveLength(1);
  });

  it('the refresh on 401 of every other request is as it was', async () => {
    const sent = network({
      '/api/admin/body-text-backfill': (nth) => (nth === 0 ? new Response('Unauthorized', { status: 401 }) : json(200, { ok: true })),
      [REFRESH_URL]: () => json(200, { accessToken: 'new-token', user: USER }),
    });
    expect(await apiFetch('/admin/body-text-backfill')).toEqual({ ok: true });
    expect(to(sent, '/api/admin/body-text-backfill').map((request) => request.authorization)).toEqual(['Bearer valid-token', 'Bearer new-token']);
  });
});
