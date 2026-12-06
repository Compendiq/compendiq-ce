import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { LOGOUT_ACCOUNT_MISMATCH_CODE, LOGOUT_BUSY_CODE } from '@compendiq/contracts';
import { AUTH_STORAGE_KEY, useAuthStore } from '../../stores/auth-store';
import {
  requestSignOut,
  retrySignOut,
  SIGN_OUT_INCOMPLETE_STORAGE_KEY,
  useSignOutIncompleteStore,
} from '../../stores/sign-out-incomplete-store';
import { ApiError, apiFetch, logoutApi, refreshAccessTokenOnce, RefreshInvalidatedError } from './api';
import { beginDraftEdit, persistDraft, SIGN_OUT_EPOCH_KEY } from './editor-drafts';
import { fetchJson } from './fetch-json';
import { readRecentSearches, rememberRecentSearch } from './recent-searches';
import { streamSSE } from './sse';
import { fetchAuthenticatedBlob } from '../hooks/use-authenticated-src';
import { usePrepareImage } from '../hooks/use-prepare-image';
import { downscaleImage } from './downscale-image';
import type * as DownscaleImage from './downscale-image';
import { loadDrawioSource } from './drawio-source';
import { act, renderHook } from '@testing-library/react';

// Canvas decoding is not available here; the image preparation tests hold
// the downscale step by hand.
vi.mock('./downscale-image', async (importOriginal) => ({
  ...(await importOriginal<typeof DownscaleImage>()),
  downscaleImage: vi.fn(),
}));

/**
 * #2179 (Part 2a): `logoutApi` names its account, a refused sign-out ends
 * only this tab's session (F1), outstanding refresh work of the tab is
 * invalidated behind a barrier (F2). Real auth store with real persistence,
 * real editor drafts and recent searches, the real cookie lock over a faked
 * Web Locks manager; only the network (fetch) is stubbed.
 */

// Requests are granted one at a time, in order, like `navigator.locks`.
// Installed before the first request, so the real lock module picks it.
// `afterRelease` runs once a held lock has been released, just before its
// holder resumes.
let beforeGrant: (() => void) | null = null;
let afterRelease: (() => void) | null = null;
let lockTail: Promise<unknown> = Promise.resolve();
Object.defineProperty(navigator, 'locks', {
  configurable: true,
  value: {
    request<T>(_name: string, callback: () => Promise<T>): Promise<T> {
      const run = lockTail.then(() => {
        const hook = beforeGrant;
        beforeGrant = null;
        hook?.();
        return callback();
      });
      lockTail = run.then(() => undefined, () => undefined);
      return run.then((value) => {
        const hook = afterRelease;
        afterRelease = null;
        hook?.();
        return value;
      });
    },
  },
});
afterAll(() => {
  Reflect.deleteProperty(navigator, 'locks');
});

const A = { id: '11111111-1111-4111-8111-111111111111', username: 'alice', role: 'user' as const };
const B = { id: '22222222-2222-4222-8222-222222222222', username: 'bob', role: 'user' as const };
const UNVERSIONED_AUTH_KEY = 'compendiq-auth';

const signedInBlob = (user: typeof A) => JSON.stringify({ state: { user, isAuthenticated: true }, version: 1 });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
const mismatch = () => json({
  statusCode: 409, error: 'ConflictError', message: 'Sign-out was refused.', code: LOGOUT_ACCOUNT_MISMATCH_CODE,
}, 409);
const logoutBusy = () => json({
  statusCode: 503, error: 'ServiceUnavailableError', message: 'Sign-out did not complete. Please try again.', code: LOGOUT_BUSY_CODE,
}, 503);
const refreshBusy = () => json({ statusCode: 503, message: 'busy', code: 'refresh_busy' }, 503);
const refreshed = (user: typeof A, token: string) => json({ accessToken: token, user });

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;
let fetchMock: Mock<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>;

function stubNetwork(handler: Handler) {
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init));
  vi.stubGlobal('fetch', fetchMock);
}

const callsTo = (path: string) => fetchMock.mock.calls.filter(([url]) => String(url) === path);

/** Every localStorage entry: auth blobs, epoch, markers, drafts, recent searches. */
function storageSnapshot(): Record<string, string | null> {
  const entries: Record<string, string | null> = {};
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i)!;
    entries[key] = localStorage.getItem(key);
  }
  return entries;
}

/** Writes a draft and a recent search for `user` through the real modules, signed in as `user`. */
function seedLocalData(user: typeof A, label: string) {
  useAuthStore.getState().setAuth(`${label}-seed-token`, user);
  const pending = beginDraftEdit('page-1');
  if (!pending) throw new Error('expected a signed-in draft scope');
  persistDraft(pending, () => `<p>${label} draft</p>`);
  rememberRecentSearch(`${label} terms`);
}

/**
 * A's stale tab: A signed in here, both accounts' local data stored, and B's
 * session published by another tab (versioned and unversioned blobs) without
 * this tab having adopted it.
 */
function staleTabWhileBHoldsTheSession() {
  seedLocalData(B, 'bob');
  seedLocalData(A, 'alice');
  useAuthStore.getState().setAuth('a-token', A);
  localStorage.setItem(AUTH_STORAGE_KEY, signedInBlob(B));
  localStorage.setItem(UNVERSIONED_AUTH_KEY, signedInBlob(B));
}

const peers: BroadcastChannel[] = [];

/**
 * Messages delivered on channel `name` while `act` runs, ended by a sentinel
 * posted afterwards from another sender (no fixed delay).
 */
async function heardOn(name: string, act: () => Promise<unknown>): Promise<unknown[]> {
  const listener = new BroadcastChannel(name);
  const sender = new BroadcastChannel(name);
  peers.push(listener, sender);
  const heard: unknown[] = [];
  const sentinel = Promise.withResolvers<void>();
  listener.onmessage = (event: MessageEvent) => {
    const data: unknown = event.data;
    if (typeof data === 'object' && data !== null && 'type' in data && data.type === 'test-sentinel') sentinel.resolve();
    else heard.push(event.data);
  };
  await act();
  sender.postMessage({ type: 'test-sentinel' });
  await sentinel.promise;
  return heard;
}

/** Every store transition, in order. */
function recordTransitions() {
  const log: Array<{ isAuthenticated: boolean; userId: string | null; accessToken: string | null }> = [];
  const stop = useAuthStore.subscribe((state) => {
    log.push({ isAuthenticated: state.isAuthenticated, userId: state.user?.id ?? null, accessToken: state.accessToken });
  });
  return { log, stop };
}

beforeEach(() => {
  // A deliberate sign-in lowers a barrier a previous test left standing.
  useAuthStore.getState().setAuth('reset-token', A);
  useAuthStore.setState({ accessToken: null, user: null, isAuthenticated: false });
  localStorage.clear();
  sessionStorage.clear();
  beforeGrant = null;
  afterRelease = null;
});

afterEach(() => {
  while (peers.length) peers.pop()?.close();
  vi.useRealTimers();
});

describe('logoutApi names its account (#2179 D4)', () => {
  it('sends one bound request: the account as JSON beside the bearer, nothing else', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    stubNetwork(() => json({ message: 'Logged out' }));

    await expect(logoutApi(A.id)).resolves.toBe('signed_out');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/auth/logout');
    const headers = init?.headers as Headers;
    expect(init).toMatchObject({ method: 'POST', credentials: 'include' });
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(headers.get('Authorization')).toBe('Bearer a-token');
    expect(headers.get('X-Compendiq-Client-Protocol')).toBe('1');
    expect(init?.body).toBe(JSON.stringify({ expectedUserId: A.id }));
  });

  it('sends the unbound request of old, without a body, when there is no account', async () => {
    stubNetwork(() => json({ message: 'Logged out' }));

    await expect(logoutApi(null)).resolves.toBe('signed_out');

    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.body).toBeUndefined();
    expect((init?.headers as Headers).has('Content-Type')).toBe(false);
  });

  it.each([
    ['a success', () => json({ message: 'Logged out' })],
    ['the marked mismatch', mismatch],
    ['an unmarked 409', () => json({ statusCode: 409, message: 'other' }, 409)],
    ['the marked busy answer', logoutBusy],
    ['a proxy 500', () => new Response('boom', { status: 500 })],
    ['a network error', () => Promise.reject(new TypeError('network'))],
  ])('sends exactly one request and no refresh after %s', async (_label, answer) => {
    useAuthStore.getState().setAuth('a-token', A);
    stubNetwork((url) => (url === '/api/auth/logout' ? answer() : refreshed(A, 'never')));

    await logoutApi(A.id).catch(() => undefined);
    await refreshAccessTokenOnce().catch(() => undefined);

    expect(callsTo('/api/auth/logout')).toHaveLength(1);
    // Only the explicit refresh above may run, and only where nothing ended the session.
    expect(callsTo('/api/auth/refresh').length).toBeLessThanOrEqual(1);
  });

  it.each([
    ['the marked mismatch', mismatch, 1],
    ['the marked busy answer', logoutBusy, 1],
    ['a success', () => json({ message: 'Logged out' }), 0],
    ['a proxy 500', () => json({ message: 'boom' }, 500), 0],
  ])('reads the body once, and only for the two marked refusals (%s)', async (_label, answer, reads) => {
    useAuthStore.getState().setAuth('a-token', A);
    const response = answer();
    const read = vi.spyOn(response, 'json');
    stubNetwork(() => response);

    await logoutApi(A.id).catch(() => undefined);

    expect(read).toHaveBeenCalledTimes(reads);
  });

  it('ends this tab locally on the marked mismatch, even with no other account persisted', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    const before = storageSnapshot();
    stubNetwork(mismatch);

    await expect(logoutApi(A.id)).resolves.toBe('signed_out_locally');

    expect(useAuthStore.getState()).toMatchObject({ accessToken: null, user: null, isAuthenticated: false });
    expect(storageSnapshot()).toEqual(before);
  });

  it('ends this tab locally on the marked mismatch even when storage cannot be read', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    stubNetwork(mismatch);
    const owner: Pick<Storage, 'getItem'> = Object.hasOwn(localStorage, 'getItem') ? localStorage : Storage.prototype;
    vi.spyOn(owner, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });

    await expect(logoutApi(A.id)).resolves.toBe('signed_out_locally');
  });

  it.each([
    ['an unmarked 409', () => json({ statusCode: 409, code: 'something_else' }, 409)],
    ['a 409 without a JSON body', () => new Response('<html>conflict</html>', { status: 409 })],
    ['a 409 whose body cannot be read', () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('synthetic body failure')); },
    }), { status: 409 })],
  ])('runs the cleanup of old after %s when no other account is persisted', async (_label, answer) => {
    seedLocalData(A, 'alice');
    useAuthStore.getState().setAuth('a-token', A);
    stubNetwork(answer);

    await expect(logoutApi(A.id)).resolves.toBe('signed_out');

    expect(readRecentSearches()).toEqual([]);
    expect(localStorage.getItem(`draft:u:${A.id}:page-1`)).toBeNull();
    expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY)!).state).toEqual({ user: null, isAuthenticated: false });
  });

  it.each([
    ['a success', () => json({ message: 'Logged out' })],
    ['a 204', () => new Response(null, { status: 204 })],
    ['a proxy 500', () => new Response('boom', { status: 500 })],
    ['an unmarked 503', () => new Response('<html>down</html>', { status: 503 })],
    ['an unmarked 409', () => json({ statusCode: 409 }, 409)],
    ['a network error', () => Promise.reject(new TypeError('network'))],
  ])('ends this tab locally after %s when the persisted session names another account', async (_label, answer) => {
    staleTabWhileBHoldsTheSession();
    const before = storageSnapshot();
    stubNetwork(answer);

    await expect(logoutApi(A.id)).resolves.toBe('signed_out_locally');

    expect(storageSnapshot()).toEqual(before);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it.each([
    ['the same account', () => signedInBlob(A)],
    ['a guest', () => JSON.stringify({ state: { user: null, isAuthenticated: false }, version: 1 })],
    ['nothing', () => null],
    ['unparseable text', () => '{not json'],
    ['isAuthenticated "true"', () => JSON.stringify({ state: { user: B, isAuthenticated: 'true' }, version: 1 })],
    ['isAuthenticated 1', () => JSON.stringify({ state: { user: B, isAuthenticated: 1 }, version: 1 })],
    ['a user without an id', () => JSON.stringify({ state: { user: { username: 'bob' }, isAuthenticated: true }, version: 1 })],
    ['an invalid id', () => signedInBlob({ ...B, id: 'bob' })],
  ])('treats a persisted session naming %s as no evidence: the cleanup of old runs', async (_label, blob) => {
    seedLocalData(A, 'alice');
    useAuthStore.getState().setAuth('a-token', A);
    const value = blob();
    if (value === null) localStorage.removeItem(AUTH_STORAGE_KEY);
    else localStorage.setItem(AUTH_STORAGE_KEY, value);
    stubNetwork(() => json({ message: 'Logged out' }));

    await expect(logoutApi(A.id)).resolves.toBe('signed_out');

    expect(readRecentSearches()).toEqual([]);
    expect(localStorage.getItem(`draft:u:${A.id}:page-1`)).toBeNull();
  });

  it('treats an unreadable persisted session as no evidence: the cleanup of old runs', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    localStorage.setItem(AUTH_STORAGE_KEY, signedInBlob(B));
    stubNetwork(() => json({ message: 'Logged out' }));
    const owner: Pick<Storage, 'getItem'> = Object.hasOwn(localStorage, 'getItem') ? localStorage : Storage.prototype;
    const original = owner.getItem;
    vi.spyOn(owner, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (key === AUTH_STORAGE_KEY) throw new DOMException('denied', 'SecurityError');
      return original.call(this, key);
    });
    const peer = await heardOn(AUTH_STORAGE_KEY, async () => {
      await expect(logoutApi(A.id)).resolves.toBe('signed_out');
    });
    expect(peer).toEqual([{ type: 'logout', userId: A.id }]);
  });

  it('keeps the marked busy refusal first: rejects, keeps auth and admission, ignores a foreign blob', async () => {
    staleTabWhileBHoldsTheSession();
    const before = storageSnapshot();
    stubNetwork((url) => (url === '/api/auth/logout' ? logoutBusy() : refreshed(A, 'a-refreshed')));

    const refusal = await logoutApi(A.id).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(ApiError);
    expect(refusal).toMatchObject({ statusCode: 503, code: LOGOUT_BUSY_CODE });
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, accessToken: 'a-token', user: A });
    expect(storageSnapshot()).toEqual(before);
    // Admission unchanged: an automatic refresh still runs.
    await expect(refreshAccessTokenOnce()).resolves.toBe('a-refreshed');
    expect(callsTo('/api/auth/refresh')).toHaveLength(1);
  });

  it('keeps account_changed first: another account arriving while the refusal is read is left alone', async () => {
    staleTabWhileBHoldsTheSession();
    const response = mismatch();
    const body = response.json.bind(response);
    vi.spyOn(response, 'json').mockImplementation(async () => {
      const value: unknown = await body();
      useAuthStore.getState().setAuth('b-token', B);
      return value;
    });
    stubNetwork((url) => (url === '/api/auth/logout' ? response : refreshed(B, 'b-refreshed')));

    await expect(logoutApi(A.id)).resolves.toBe('account_changed');

    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, accessToken: 'b-token', user: B });
    // No barrier was raised for B: its refresh is admitted.
    await expect(refreshAccessTokenOnce()).resolves.toBe('b-refreshed');
  });

  it('keeps account_changed first while the cookie lock is awaited: nothing is sent', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    stubNetwork(mismatch);
    beforeGrant = () => useAuthStore.getState().setAuth('b-token', B);

    await expect(logoutApi(A.id)).resolves.toBe('account_changed');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(useAuthStore.getState().user).toEqual(B);
  });

  it.each([
    ['the foreign-session end', mismatch, 'signed_out_locally'],
    ['the cleanup of old', () => json({ message: 'Logged out' }), 'signed_out'],
  ])('awaits nothing between the final comparison and %s', async (_label, answer, outcome) => {
    useAuthStore.getState().setAuth('a-token', A);
    stubNetwork(answer);
    const { log, stop } = recordTransitions();
    // The persisted-session read comes right after the final comparison. A
    // sign-in queued from it as a microtask lands only after the outcome.
    const owner: Pick<Storage, 'getItem'> = Object.hasOwn(localStorage, 'getItem') ? localStorage : Storage.prototype;
    const original = owner.getItem;
    let queued = false;
    vi.spyOn(owner, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (key === AUTH_STORAGE_KEY && !queued) {
        queued = true;
        queueMicrotask(() => useAuthStore.getState().setAuth('b-token', B));
      }
      return original.call(this, key);
    });
    try {
      await expect(logoutApi(A.id)).resolves.toBe(outcome);
    } finally {
      stop();
    }

    expect(log.map((state) => state.userId)).toEqual([null, B.id]);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: B });
  });
});

describe('a foreign-session end publishes no auth or logout effect (#2179 F1)', () => {
  it('leaves both blobs, the epoch, markers and both accounts\' drafts and searches as they were, and clears memory', async () => {
    staleTabWhileBHoldsTheSession();
    const before = storageSnapshot();
    stubNetwork(mismatch);

    let outcome: unknown;
    const unversioned = await heardOn(UNVERSIONED_AUTH_KEY, async () => {
      const versioned = await heardOn(AUTH_STORAGE_KEY, async () => {
        outcome = await logoutApi(A.id);
      });
      expect(versioned).toEqual([]);
    });

    expect(outcome).toBe('signed_out_locally');
    expect(unversioned).toEqual([]);
    expect(storageSnapshot()).toEqual(before);
    expect(localStorage.getItem(`draft:u:${A.id}:page-1`)).toBe('<p>alice draft</p>');
    expect(localStorage.getItem(`draft:u:${B.id}:page-1`)).toBe('<p>bob draft</p>');
    expect(localStorage.getItem(SIGN_OUT_EPOCH_KEY)).toBeNull();
    expect(useAuthStore.getState()).toMatchObject({ accessToken: null, user: null, isAuthenticated: false });
    expect(callsTo('/api/auth/logout')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a later session end from any consumer writes and announces nothing behind the barrier', async () => {
    staleTabWhileBHoldsTheSession();
    stubNetwork((url) => (url === '/api/auth/logout' ? mismatch() : new Response(null, { status: 401 })));
    await expect(logoutApi(A.id)).resolves.toBe('signed_out_locally');
    const before = storageSnapshot();

    const heard = await heardOn(AUTH_STORAGE_KEY, async () => {
      // Direct consumers (useSessionInit, the fetch helpers) clear like this.
      useAuthStore.getState().clearAuth();
      // The storage listener's clears: a legacy epoch and a removed blob.
      window.dispatchEvent(new StorageEvent('storage', { key: SIGN_OUT_EPOCH_KEY, newValue: '1.5' }));
      window.dispatchEvent(new StorageEvent('storage', { key: AUTH_STORAGE_KEY, newValue: null }));
      // Request helpers meeting a 401: no refresh is admitted, nothing is cleared.
      await expect(apiFetch('/fixture')).rejects.toBeInstanceOf(RefreshInvalidatedError);
      await expect(fetchJson('/fixture')).rejects.toBeInstanceOf(RefreshInvalidatedError);
    });

    expect(heard).toEqual([]);
    expect(storageSnapshot()).toEqual(before);
    expect(callsTo('/api/auth/refresh')).toHaveLength(0);
  });
});

describe('refresh work ends with a foreign-session end (#2179 F2)', () => {
  it('admits no refresh asked for afterwards', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    stubNetwork((url) => (url === '/api/auth/logout' ? mismatch() : refreshed(A, 'never')));
    await logoutApi(A.id);

    await expect(refreshAccessTokenOnce()).rejects.toBeInstanceOf(RefreshInvalidatedError);
    expect(callsTo('/api/auth/refresh')).toHaveLength(0);
  });

  it('a flight in its busy back-off and its joined waiter send nothing more and return no token', async () => {
    vi.useFakeTimers();
    useAuthStore.getState().setAuth('a-token', A);
    stubNetwork((url) => (url === '/api/auth/logout' ? mismatch() : refreshBusy()));
    const flight = refreshAccessTokenOnce();
    const joined = refreshAccessTokenOnce();
    expect(joined).toBe(flight);
    const outcomes = Promise.allSettled([flight, joined]);
    await vi.advanceTimersByTimeAsync(0);
    expect(callsTo('/api/auth/refresh')).toHaveLength(1);

    await expect(logoutApi(A.id)).resolves.toBe('signed_out_locally');
    const before = storageSnapshot();
    await vi.advanceTimersByTimeAsync(10_000);

    for (const outcome of await outcomes) {
      expect(outcome).toMatchObject({ status: 'rejected', reason: expect.any(RefreshInvalidatedError) });
    }
    expect(callsTo('/api/auth/refresh')).toHaveLength(1);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, accessToken: null });
    expect(storageSnapshot()).toEqual(before);
  });

  /**
   * The stated boundary: the cookie lock wraps the logout request, not the
   * reading of its answer. A refresh queued behind it is granted the lock and
   * dispatched while the 409 body is still read, before the end.
   */
  function heldMismatchWithRefreshQueued() {
    const body = Promise.withResolvers<void>();
    const response = mismatch();
    const read = response.json.bind(response);
    vi.spyOn(response, 'json').mockImplementation(async () => {
      await body.promise;
      return read();
    });
    const refresh = Promise.withResolvers<Response>();
    stubNetwork((url) => (url === '/api/auth/logout' ? response : refresh.promise));
    return { releaseBody: body.resolve, answerRefresh: refresh.resolve };
  }

  it('lock handoff: a refresh that publishes another account before the final comparison makes it account_changed', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    const held = heldMismatchWithRefreshQueued();
    const logout = logoutApi(A.id);
    const refresh = refreshAccessTokenOnce();
    await vi.waitFor(() => expect(callsTo('/api/auth/refresh')).toHaveLength(1));

    held.answerRefresh(refreshed(B, 'b-token'));
    await expect(refresh).resolves.toBe('b-token');
    held.releaseBody();

    await expect(logout).resolves.toBe('account_changed');
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: B, accessToken: 'b-token' });
    expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY)!).state.user).toEqual(B);
  });

  it('lock handoff: a refresh dispatched before the end that settles after it is discarded, without null, clearing or a fence', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    const held = heldMismatchWithRefreshQueued();
    const logout = logoutApi(A.id);
    const refresh = refreshAccessTokenOnce().catch((error: unknown) => error);
    await vi.waitFor(() => expect(callsTo('/api/auth/refresh')).toHaveLength(1));

    held.releaseBody();
    await expect(logout).resolves.toBe('signed_out_locally');
    const before = storageSnapshot();
    const { log, stop } = recordTransitions();
    held.answerRefresh(refreshed(B, 'b-token'));
    const settled = await refresh;
    stop();

    expect(settled).toBeInstanceOf(RefreshInvalidatedError);
    expect(log).toEqual([]);
    expect(storageSnapshot()).toEqual(before);
    // No indeterminate fence: after a deliberate sign-in the next refresh runs.
    useAuthStore.getState().setAuth('a-token-2', A);
    stubNetwork(() => refreshed(A, 'a-token-3'));
    await expect(refreshAccessTokenOnce()).resolves.toBe('a-token-3');
  });

  it('an old flight settling late never releases a newer flight', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    const held = heldMismatchWithRefreshQueued();
    const logout = logoutApi(A.id);
    const oldFlight = refreshAccessTokenOnce().catch((error: unknown) => error);
    await vi.waitFor(() => expect(callsTo('/api/auth/refresh')).toHaveLength(1));
    held.releaseBody();
    await expect(logout).resolves.toBe('signed_out_locally');

    useAuthStore.getState().setAuth('a-token-2', A);
    const newFlight = refreshAccessTokenOnce();
    held.answerRefresh(new Response('{', { status: 200 }));
    expect(await oldFlight).toBeInstanceOf(RefreshInvalidatedError);
    // Still the newer flight, not a third one.
    expect(refreshAccessTokenOnce()).toBe(newFlight);
    newFlight.catch(() => undefined);
  });

  it('busy back-off, then the end, then a deliberate sign-in: the old waiter takes no new bearer and clears nothing', async () => {
    vi.useFakeTimers();
    useAuthStore.getState().setAuth('a-token', A);
    stubNetwork((url) => {
      if (url === '/api/auth/logout') return mismatch();
      if (url === '/api/auth/refresh') return refreshBusy();
      return new Response(null, { status: 401 });
    });
    const waiter = apiFetch('/fixture').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(callsTo('/api/auth/refresh')).toHaveLength(1);

    await expect(logoutApi(A.id)).resolves.toBe('signed_out_locally');
    useAuthStore.getState().setAuth('b-token', B);
    const before = storageSnapshot();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await waiter).toBeInstanceOf(RefreshInvalidatedError);
    expect(callsTo('/api/auth/refresh')).toHaveLength(1);
    expect(callsTo('/api/fixture')).toHaveLength(1);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: B, accessToken: 'b-token' });
    expect(storageSnapshot()).toEqual(before);
  });

  it('adopts no token from another tab behind the barrier', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    stubNetwork(mismatch);
    await logoutApi(A.id);
    const { log, stop } = recordTransitions();
    const peer = new BroadcastChannel(AUTH_STORAGE_KEY);
    peers.push(peer);
    peer.postMessage({ type: 'token', accessToken: 'b-token', user: B });
    // From the same sender, after it: a legacy logout a guest still applies.
    peer.postMessage({ type: 'logout' });
    await vi.waitFor(() => expect(log.length).toBeGreaterThan(0));
    stop();

    expect(log.every((state) => !state.isAuthenticated && state.accessToken === null)).toBe(true);
  });

  it('a deliberate sign-in lifts the barrier: it persists and broadcasts as before and refresh is admitted again', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    stubNetwork(mismatch);
    await logoutApi(A.id);

    const heard = await heardOn(AUTH_STORAGE_KEY, async () => {
      useAuthStore.getState().setAuth('a-token-2', A);
    });

    expect(heard).toEqual([{ type: 'token', accessToken: 'a-token-2', user: A }]);
    expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY)!)).toEqual({
      state: { user: A, isAuthenticated: true }, version: 1,
    });
    stubNetwork(() => refreshed(A, 'a-token-3'));
    await expect(refreshAccessTokenOnce()).resolves.toBe('a-token-3');
  });
});

describe('consumers check the refresh generation where they act (#2179 F2, review R2)', () => {
  /** A marked 409 whose body is handed over only when the test says so. */
  function heldMismatch() {
    const body = Promise.withResolvers<unknown>();
    // A Response stand-in: its body promise settles in a known microtask.
    const response = { status: 409, ok: false, json: () => body.promise } as unknown as Response;
    return {
      response,
      release: () => body.resolve({ statusCode: 409, message: 'refused', code: LOGOUT_ACCOUNT_MISMATCH_CODE }),
    };
  }

  it.each([
    ['apiFetch', () => apiFetch('/fixture')],
    ['fetchJson', () => fetchJson('/fixture')],
  ])('%s: a joined waiter whose flight is delivered across the end neither resends nor clears', async (_label, consume) => {
    useAuthStore.getState().setAuth('a-token', A);
    const logout = heldMismatch();
    const refresh = Promise.withResolvers<Response>();
    stubNetwork((url) => {
      if (url === '/api/auth/logout') return logout.response;
      if (url === '/api/auth/refresh') return refresh.promise;
      return new Response(null, { status: 401 });
    });
    const signOut = logoutApi(A.id);
    await vi.waitFor(() => expect(callsTo('/api/auth/logout')).toHaveLength(1));
    const flight = refreshAccessTokenOnce();
    // Registered first, so it observes the flight before the consumer does.
    const delivered = flight.then((token) => ({ token }), (error: unknown) => ({ error }));
    const consumer = consume().catch((error: unknown) => error);
    await vi.waitFor(() => expect(callsTo('/api/fixture')).toHaveLength(1));
    await vi.waitFor(() => expect(callsTo('/api/auth/refresh')).toHaveLength(1));

    // The refresh releases the lock; the refusal's body arrives in that same
    // moment, so the end lands after the flight's last check and before the
    // consumer's continuation.
    afterRelease = logout.release;
    refresh.resolve(refreshed(A, 'a-token-2'));

    // The flight itself passed every check: the end came after them.
    expect(await delivered).toEqual({ token: 'a-token-2' });
    await expect(signOut).resolves.toBe('signed_out_locally');
    // The consumer saw the end before acting: no resend with the token.
    expect(await consumer).toBeInstanceOf(RefreshInvalidatedError);
    expect(callsTo('/api/fixture')).toHaveLength(1);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, accessToken: null });
  });

  it.each([
    ['apiFetch', () => apiFetch('/fixture'), 'invalidated'],
    ['fetchJson', () => fetchJson('/fixture'), 'invalidated'],
    ['streamSSE', () => streamSSE('/fixture', {}).next(), 'invalidated'],
    ['fetchAuthenticatedBlob', () => fetchAuthenticatedBlob('/api/fixture'), 'null'],
  ] as const)('%s: a first 401 that arrives after the end and a new sign-in replays nothing and clears no one', async (_label, consume, expected) => {
    useAuthStore.getState().setAuth('a-token', A);
    const initial = Promise.withResolvers<Response>();
    stubNetwork((url) => {
      if (url === '/api/auth/logout') return mismatch();
      if (url === '/api/auth/refresh') return refreshed(B, 'b-token-2');
      return initial.promise;
    });
    const consumer = (consume() as Promise<unknown>).catch((error: unknown) => error);
    await vi.waitFor(() => expect(callsTo('/api/fixture')).toHaveLength(1));

    await expect(logoutApi(A.id)).resolves.toBe('signed_out_locally');
    useAuthStore.getState().setAuth('b-token', B);
    const before = storageSnapshot();
    const { log, stop } = recordTransitions();
    initial.resolve(new Response(null, { status: 401 }));
    const outcome = await consumer;
    stop();

    if (expected === 'null') expect(outcome).toBeNull();
    else expect(outcome).toBeInstanceOf(RefreshInvalidatedError);
    expect(callsTo('/api/fixture')).toHaveLength(1);
    expect(callsTo('/api/auth/refresh')).toHaveLength(0);
    expect(log).toEqual([]);
    expect(storageSnapshot()).toEqual(before);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: B, accessToken: 'b-token' });
  });

  it('work started behind the barrier stays inadmissible after a deliberate sign-in; new work still refreshes', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    const probe = Promise.withResolvers<Response>();
    let fixtureAnswers = [new Response(null, { status: 401 }), json({ fresh: true })];
    stubNetwork((url) => {
      if (url === '/api/auth/logout') return mismatch();
      if (url === '/api/auth/refresh') return refreshed(A, 'a-token-3');
      if (url === '/api/auth/registration-policy') return probe.promise;
      const [next, ...rest] = fixtureAnswers;
      fixtureAnswers = rest;
      return next!;
    });
    await expect(logoutApi(A.id)).resolves.toBe('signed_out_locally');
    // The sign-in page's probe, started while the barrier stands.
    const started = apiFetch('/auth/registration-policy').catch((error: unknown) => error);
    await vi.waitFor(() => expect(callsTo('/api/auth/registration-policy')).toHaveLength(1));

    useAuthStore.getState().setAuth('a-token-2', A);
    const before = storageSnapshot();
    const { log, stop } = recordTransitions();
    probe.resolve(new Response(null, { status: 401 }));
    const outcome = await started;
    stop();

    expect(outcome).toBeInstanceOf(RefreshInvalidatedError);
    expect(callsTo('/api/auth/registration-policy')).toHaveLength(1);
    expect(callsTo('/api/auth/refresh')).toHaveLength(0);
    expect(log).toEqual([]);
    expect(storageSnapshot()).toEqual(before);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: A, accessToken: 'a-token-2' });

    // Work begun after the sign-in is admitted as before.
    await expect(apiFetch('/fixture')).resolves.toEqual({ fresh: true });
    expect(callsTo('/api/auth/refresh')).toHaveLength(1);
  });

  it.each([
    ['the source is missing', () => new Response(null, { status: 404 })],
    ['the source is not usable XML', () => new Response('not a diagram', { status: 200 })],
  ])('a draw.io load whose source read spans the end sends no fallback request when %s', async (_label, sourceAnswer) => {
    useAuthStore.getState().setAuth('a-token', A);
    const source = Promise.withResolvers<Response>();
    stubNetwork((url) => {
      if (url === '/api/auth/logout') return mismatch();
      if (url === '/api/attachments/7/d.drawio') return source.promise;
      return new Response(null, { status: 401 });
    });
    const loading = loadDrawioSource({
      sourceUrl: '/api/attachments/7/d.drawio',
      previewUrl: '/api/attachments/7/d.png',
    }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(callsTo('/api/attachments/7/d.drawio')).toHaveLength(1));

    await expect(logoutApi(A.id)).resolves.toBe('signed_out_locally');
    useAuthStore.getState().setAuth('b-token', B);
    source.resolve(sourceAnswer());

    expect(await loading).toBeInstanceOf(RefreshInvalidatedError);
    expect(callsTo('/api/attachments/7/d.png')).toHaveLength(0);
    expect(callsTo('/api/auth/refresh')).toHaveLength(0);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: B, accessToken: 'b-token' });
  });

  it('an image prepared across the end is never submitted for the next account', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    const downscaled = Promise.withResolvers<{ blob: Blob; width: number; height: number }>();
    vi.mocked(downscaleImage).mockReturnValueOnce(downscaled.promise);
    stubNetwork((url) => (url === '/api/auth/logout' ? mismatch() : json({ handle: 'never' })));
    const { result } = renderHook(() => usePrepareImage());
    let preparing!: Promise<unknown>;
    act(() => {
      preparing = result.current.prepareImage(new File(['png'], 'a.png', { type: 'image/png' }))
        .catch((error: unknown) => error);
    });

    await expect(logoutApi(A.id)).resolves.toBe('signed_out_locally');
    useAuthStore.getState().setAuth('b-token', B);
    downscaled.resolve({ blob: new Blob(['webp'], { type: 'image/webp' }), width: 1, height: 1 });

    expect(await act(() => preparing)).toBeInstanceOf(RefreshInvalidatedError);
    expect(callsTo('/api/llm/prepare-image')).toHaveLength(0);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: B, accessToken: 'b-token' });
  });
});

describe('only a usable sign-in lowers the barrier (#2179 review R3)', () => {
  it('a malformed sign-in answer throws and leaves the barrier, storage and channels as they were; a valid one works', async () => {
    staleTabWhileBHoldsTheSession();
    stubNetwork((url) => (url === '/api/auth/logout' ? mismatch() : refreshed(A, 'never')));
    await expect(logoutApi(A.id)).resolves.toBe('signed_out_locally');
    const before = storageSnapshot();
    const { log, stop } = recordTransitions();
    const malformed: Array<[string, unknown]> = [
      ['tok', {}],
      ['tok', null],
      ['tok', undefined],
      ['tok', { ...A, id: 'alice' }],
      ['tok', { ...A, role: 'owner' }],
      ['', A],
      [' \t', A],
    ];

    const heard = await heardOn(AUTH_STORAGE_KEY, async () => {
      for (const [token, user] of malformed) {
        // The page's own error handling receives this throw.
        expect(() => useAuthStore.getState().setAuth(token, user as never)).toThrow('unusable sign-in response');
      }
    });
    stop();

    expect(heard).toEqual([]);
    expect(log).toEqual([]);
    expect(storageSnapshot()).toEqual(before);
    // Still behind the barrier: no refresh admitted, no token adopted.
    await expect(refreshAccessTokenOnce()).rejects.toBeInstanceOf(RefreshInvalidatedError);
    expect(callsTo('/api/auth/refresh')).toHaveLength(0);
    const adoption = recordTransitions();
    const peer = new BroadcastChannel(AUTH_STORAGE_KEY);
    peers.push(peer);
    peer.postMessage({ type: 'token', accessToken: 'b-token', user: B });
    peer.postMessage({ type: 'logout' });
    await vi.waitFor(() => expect(adoption.log.length).toBeGreaterThan(0));
    adoption.stop();
    expect(adoption.log.every((state) => !state.isAuthenticated)).toBe(true);

    useAuthStore.getState().setAuth('a-token-2', A);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: A, accessToken: 'a-token-2' });
    expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY)!).state.user).toEqual(A);
  });
});

describe('characterization of limit 1: B holds the cookie but published nothing yet', () => {
  it('A\'s successful sign-out runs the cleanup of old, with its effects on the shared state', async () => {
    seedLocalData(B, 'bob');
    seedLocalData(A, 'alice');
    useAuthStore.getState().setAuth('a-token', A);
    // B signed in elsewhere and holds the cookie; its tab has not published.
    stubNetwork(() => json({ message: 'Logged out' }));

    let outcome: unknown;
    const heard = await heardOn(AUTH_STORAGE_KEY, async () => {
      outcome = await logoutApi(A.id);
    });

    expect(outcome).toBe('signed_out');
    expect(heard).toEqual([{ type: 'logout', userId: A.id }]);
    expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY)!).state).toEqual({ user: null, isAuthenticated: false });
    expect(localStorage.getItem(SIGN_OUT_EPOCH_KEY)).toMatch(new RegExp(`^v2:${A.id}:`));
    expect(localStorage.getItem(`draft:u:${A.id}:page-1`)).toBeNull();
    expect(localStorage.getItem(`draft:u:${B.id}:page-1`)).toBe('<p>bob draft</p>');
  });
});

describe('with the sign-out notice (#2182)', () => {
  const notice = () => useSignOutIncompleteStore.getState().notice;
  const settle = () => vi.waitFor(() => expect(notice()).not.toMatchObject({ retrying: true }));

  it('a marked busy answer keeps auth and the notice; a foreign-session end then clears it', async () => {
    useAuthStore.getState().setAuth('a-token', A);
    stubNetwork(logoutBusy);
    requestSignOut(A.id);
    await vi.waitFor(() => expect(notice()).toMatchObject({ status: 'incomplete', userId: A.id }));
    expect(sessionStorage.getItem(SIGN_OUT_INCOMPLETE_STORAGE_KEY)).toBe(A.id);

    retrySignOut();
    await settle();
    expect(notice()).toMatchObject({ status: 'incomplete', userId: A.id, retrying: false });
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: A, accessToken: 'a-token' });

    stubNetwork(mismatch);
    retrySignOut();
    await vi.waitFor(() => expect(notice()).toEqual({ status: 'idle' }));
    expect(sessionStorage.getItem(SIGN_OUT_INCOMPLETE_STORAGE_KEY)).toBeNull();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(callsTo('/api/auth/logout')).toHaveLength(1);
  });
});

// Last: a fresh module graph, as in a browser without BroadcastChannel.
describe('without BroadcastChannel, behind the barrier', () => {
  it('adopts no storage-event sign-in until a deliberate one', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.resetModules();
    // Dynamic on purpose: the store reads BroadcastChannel when it loads.
    const store = await import('../../stores/auth-store');
    const api = await import('./api');
    store.useAuthStore.getState().setAuth('a-token', A);
    stubNetwork(mismatch);
    await expect(api.logoutApi(A.id)).resolves.toBe('signed_out_locally');

    window.dispatchEvent(new StorageEvent('storage', { key: AUTH_STORAGE_KEY, newValue: signedInBlob(B) }));
    expect(store.useAuthStore.getState()).toMatchObject({ isAuthenticated: false, user: null });

    store.useAuthStore.getState().setAuth('a-token-2', A);
    store.useAuthStore.setState({ accessToken: null, user: null, isAuthenticated: false });
    window.dispatchEvent(new StorageEvent('storage', { key: AUTH_STORAGE_KEY, newValue: signedInBlob(B) }));
    expect(store.useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: B });
  });
});
