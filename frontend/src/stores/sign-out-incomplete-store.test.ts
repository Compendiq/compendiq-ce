import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { StoreApi, UseBoundStore } from 'zustand';
import { LOGOUT_BUSY_CODE } from '@compendiq/contracts';

/**
 * #2182: the lifetime of "sign-out did not complete". Each document is a fresh
 * module graph: a stand-in auth store with the public contract this store
 * depends on (`user`, `isAuthenticated`, `getState`, `subscribe`), booted
 * synchronously at creation like the real one, and a `logoutApi` whose
 * requests the test settles by hand.
 */

const KEY = 'compendiq-signout-incomplete';
const ALICE = { id: 'user-a', username: 'alice', role: 'user' as const };
const BOB = { id: 'user-b', username: 'bob', role: 'user' as const };

type FakeAuth = { user: typeof ALICE | null; isAuthenticated: boolean; accessToken: string | null };
type Outcome = 'signed_out' | 'account_changed';

interface Request {
  userId: string | null;
  resolve: (outcome?: Outcome) => void;
  refuse: () => void;
  fail: (error: Error) => void;
}

async function bootDocument(startup: typeof ALICE | null = ALICE) {
  vi.resetModules();
  const { create } = await import('zustand');
  const auth: UseBoundStore<StoreApi<FakeAuth>> = create<FakeAuth>(() => ({
    user: startup,
    isAuthenticated: startup !== null,
    accessToken: startup ? 'token-1' : null,
  }));
  vi.doMock('./auth-store', () => ({ useAuthStore: auth }));

  const requests: Request[] = [];
  const logoutApi = vi.fn((userId: string | null) =>
    new Promise<Outcome>((resolve, reject) => {
      requests.push({
        userId,
        resolve: (outcome = 'signed_out') => resolve(outcome),
        refuse: () => reject(new ApiError(503, 'Sign-out did not complete. Please try again.', LOGOUT_BUSY_CODE)),
        fail: reject,
      });
    }),
  );
  const actualApi = await vi.importActual<typeof import('../shared/lib/api')>('../shared/lib/api');
  const ApiError = actualApi.ApiError;
  vi.doMock('../shared/lib/api', () => ({ ApiError, logoutApi }));

  const store = await import('./sign-out-incomplete-store');
  const notice = () => store.useSignOutIncompleteStore.getState().notice;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const signIn = (user: typeof ALICE, accessToken = 'token-1') =>
    auth.setState({ user, isAuthenticated: true, accessToken });
  const signOutLocally = () => auth.setState({ user: null, isAuthenticated: false, accessToken: null });
  return { store, notice, settle, auth, logoutApi, requests, signIn, signOutLocally, ApiError };
}

/** Confirms sign-out for Alice and refuses it: the notice is showing. */
async function showNotice(doc: Awaited<ReturnType<typeof bootDocument>>) {
  const request = doc.requests.length;
  doc.store.requestSignOut(ALICE.id);
  doc.requests[request]!.refuse();
  await doc.settle();
  expect(doc.notice()).toMatchObject({ status: 'incomplete', userId: ALICE.id, retrying: false });
}

describe('sign-out incomplete store', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('./auth-store');
    vi.doUnmock('../shared/lib/api');
  });

  it('shows nothing while the confirmed sign-out is out, and the notice once it is refused', async () => {
    const doc = await bootDocument();
    doc.store.requestSignOut(ALICE.id);
    expect(doc.notice()).toMatchObject({ status: 'pending', userId: ALICE.id });
    expect(sessionStorage.getItem(KEY)).toBeNull();

    doc.requests[0]!.refuse();
    await doc.settle();
    expect(doc.notice()).toMatchObject({ status: 'incomplete', userId: ALICE.id, retrying: false });
    expect(sessionStorage.getItem(KEY)).toBe(ALICE.id);
    expect(doc.logoutApi).toHaveBeenCalledTimes(1);
    expect(doc.logoutApi).toHaveBeenCalledWith(ALICE.id);
  });

  it('shows the notice for the marked refusal only', async () => {
    const doc = await bootDocument();
    doc.store.requestSignOut(ALICE.id);
    doc.requests[0]!.fail(new doc.ApiError(503, 'Service temporarily unavailable'));
    await doc.settle();
    expect(doc.notice()).toEqual({ status: 'idle' });

    doc.store.requestSignOut(ALICE.id);
    doc.requests[1]!.fail(new Error('network down'));
    await doc.settle();
    expect(doc.notice()).toEqual({ status: 'idle' });
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it('leaves nothing to show for a resolved outcome, whichever it is', async () => {
    const doc = await bootDocument();
    doc.store.requestSignOut(ALICE.id);
    doc.requests[0]!.resolve('account_changed');
    await doc.settle();
    expect(doc.notice()).toEqual({ status: 'idle' });
  });

  it('survives a long wait: nothing in the store expires it', async () => {
    vi.useFakeTimers();
    try {
      const doc = await bootDocument();
      doc.store.requestSignOut(ALICE.id);
      doc.requests[0]!.refuse();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(doc.notice()).toMatchObject({ status: 'incomplete', userId: ALICE.id });
    } finally {
      vi.useRealTimers();
    }
  });

  describe('Retry', () => {
    it('sends one request for the owner, shows retrying, and keeps one notice through a repeated refusal', async () => {
      const doc = await bootDocument();
      await showNotice(doc);

      doc.store.retrySignOut();
      expect(doc.notice()).toMatchObject({ status: 'incomplete', retrying: true });
      expect(sessionStorage.getItem(KEY)).toBe(ALICE.id);
      expect(doc.logoutApi).toHaveBeenLastCalledWith(ALICE.id);

      doc.requests[1]!.refuse();
      await doc.settle();
      expect(doc.notice()).toMatchObject({ status: 'incomplete', userId: ALICE.id, retrying: false });
      expect(doc.logoutApi).toHaveBeenCalledTimes(2);
    });

    it('ignores a second activation while a request is out', async () => {
      const doc = await bootDocument();
      await showNotice(doc);

      doc.store.retrySignOut();
      doc.store.retrySignOut();
      doc.store.requestSignOut(ALICE.id);
      expect(doc.logoutApi).toHaveBeenCalledTimes(2);
    });

    it('treats a second confirmation of Sign out while the notice shows as a Retry, and ignores one while pending', async () => {
      const doc = await bootDocument();
      doc.store.requestSignOut(ALICE.id);
      doc.store.requestSignOut(ALICE.id);
      expect(doc.logoutApi).toHaveBeenCalledTimes(1);

      doc.requests[0]!.refuse();
      await doc.settle();
      doc.store.requestSignOut(ALICE.id);
      expect(doc.logoutApi).toHaveBeenCalledTimes(2);
      expect(doc.notice()).toMatchObject({ status: 'incomplete', retrying: true });
    });

    it('does nothing when no notice is showing', async () => {
      const doc = await bootDocument();
      doc.store.retrySignOut();
      expect(doc.logoutApi).not.toHaveBeenCalled();
    });

    it('a completed sign-out ends the notice inside the identity change, before the request settles', async () => {
      const doc = await bootDocument();
      await showNotice(doc);
      doc.store.retrySignOut();

      doc.signOutLocally();
      expect(doc.notice()).toEqual({ status: 'idle' });
      expect(sessionStorage.getItem(KEY)).toBeNull();

      doc.requests[1]!.resolve();
      await doc.settle();
      expect(doc.notice()).toEqual({ status: 'idle' });
    });
  });

  describe('Dismiss', () => {
    it('clears the notice and the indication', async () => {
      const doc = await bootDocument();
      await showNotice(doc);
      doc.store.dismissSignOutNotice();
      expect(doc.notice()).toEqual({ status: 'idle' });
      expect(sessionStorage.getItem(KEY)).toBeNull();
    });

    it('does not cancel a retry in flight, and its later refusal does not bring the notice back', async () => {
      const doc = await bootDocument();
      await showNotice(doc);
      doc.store.retrySignOut();
      doc.store.dismissSignOutNotice();

      doc.requests[1]!.refuse();
      await doc.settle();
      expect(doc.notice()).toEqual({ status: 'idle' });
      expect(sessionStorage.getItem(KEY)).toBeNull();
      expect(doc.logoutApi).toHaveBeenCalledTimes(2);
    });

    // The old attempt settles late, after a newer one has begun: refused or
    // completed, it counts for nothing, and the newer attempt survives and
    // still settles on its own.
    it.each([
      ['refusal', (request: Request) => request.refuse()],
      ['success', (request: Request) => request.resolve()],
    ] as const)('a late %s of an old attempt cannot settle a newer one', async (_outcome, settleLate) => {
      const doc = await bootDocument();
      await showNotice(doc);
      doc.store.retrySignOut(); // attempt 2
      const old = doc.requests[1]!;
      doc.store.dismissSignOutNotice();
      doc.store.requestSignOut(ALICE.id); // attempt 3
      expect(doc.requests).toHaveLength(3);
      expect(doc.notice()).toMatchObject({ status: 'pending' });

      settleLate(old);
      await doc.settle();
      expect(doc.notice()).toMatchObject({ status: 'pending' });
      expect(sessionStorage.getItem(KEY)).toBeNull();

      doc.requests[2]!.refuse();
      await doc.settle();
      expect(doc.notice()).toMatchObject({ status: 'incomplete', retrying: false });
      expect(sessionStorage.getItem(KEY)).toBe(ALICE.id);
    });

    it('a late success of an old attempt cannot end a newer Retry that is still out', async () => {
      const doc = await bootDocument();
      doc.store.requestSignOut(ALICE.id); // attempt 1, will be late
      doc.store.dismissSignOutNotice();
      doc.store.requestSignOut(ALICE.id); // attempt 2
      doc.requests[1]!.refuse();
      await doc.settle();
      doc.store.retrySignOut(); // attempt 3
      expect(doc.notice()).toMatchObject({ status: 'incomplete', retrying: true });

      doc.requests[0]!.resolve();
      await doc.settle();
      expect(doc.notice()).toMatchObject({ status: 'incomplete', retrying: true });
      expect(sessionStorage.getItem(KEY)).toBe(ALICE.id);
    });
  });

  describe('account exit', () => {
    it('is cleared synchronously inside the transition when the owner signs out', async () => {
      const doc = await bootDocument();
      await showNotice(doc);
      doc.signOutLocally();
      expect(doc.notice()).toEqual({ status: 'idle' });
      expect(sessionStorage.getItem(KEY)).toBeNull();
    });

    it('is cleared when another account replaces the owner, and nothing is ever sent for the other account', async () => {
      const doc = await bootDocument();
      await showNotice(doc);
      doc.signIn(BOB);
      expect(doc.notice()).toEqual({ status: 'idle' });
      expect(sessionStorage.getItem(KEY)).toBeNull();

      doc.store.retrySignOut();
      expect(doc.logoutApi).toHaveBeenCalledTimes(1);
      expect(doc.logoutApi).not.toHaveBeenCalledWith(BOB.id);
    });

    it('ignores the refusal of an attempt whose owner left while it was out', async () => {
      const doc = await bootDocument();
      doc.store.requestSignOut(ALICE.id);
      doc.signIn(BOB);
      doc.requests[0]!.refuse();
      await doc.settle();
      expect(doc.notice()).toEqual({ status: 'idle' });
      expect(sessionStorage.getItem(KEY)).toBeNull();
      expect(doc.logoutApi).toHaveBeenCalledTimes(1);
    });

    it('a batch A to B to A does not bring a terminated notice back', async () => {
      const doc = await bootDocument();
      await showNotice(doc);
      doc.signIn(BOB);
      doc.signIn(ALICE);
      expect(doc.notice()).toEqual({ status: 'idle' });
      expect(sessionStorage.getItem(KEY)).toBeNull();
    });

    it('keeps the notice through a token refresh of the same account', async () => {
      const doc = await bootDocument();
      await showNotice(doc);
      doc.signIn({ ...ALICE }, 'token-2');
      expect(doc.notice()).toMatchObject({ status: 'incomplete', userId: ALICE.id });
      expect(sessionStorage.getItem(KEY)).toBe(ALICE.id);
    });
  });

  describe('across a reload', () => {
    it('restores the notice for the same account once, without a request', async () => {
      const first = await bootDocument();
      await showNotice(first);

      const reloaded = await bootDocument();
      expect(reloaded.notice()).toMatchObject({ status: 'incomplete', userId: ALICE.id, retrying: false });
      expect(reloaded.logoutApi).not.toHaveBeenCalled();
    });

    it('restores a reload in the middle of a Retry as a notice that is not retrying, without a second request', async () => {
      const first = await bootDocument();
      await showNotice(first);
      first.store.retrySignOut();
      expect(sessionStorage.getItem(KEY)).toBe(ALICE.id);

      const reloaded = await bootDocument();
      expect(reloaded.notice()).toMatchObject({ status: 'incomplete', userId: ALICE.id, retrying: false });
      expect(reloaded.logoutApi).not.toHaveBeenCalled();
    });

    it('does not restore a dismissed notice', async () => {
      const first = await bootDocument();
      await showNotice(first);
      first.store.dismissSignOutNotice();
      const reloaded = await bootDocument();
      expect(reloaded.notice()).toEqual({ status: 'idle' });
    });

    it('does not restore after the sign-out completed', async () => {
      const first = await bootDocument();
      await showNotice(first);
      first.store.retrySignOut();
      first.signOutLocally();
      first.requests[1]!.resolve();
      await first.settle();
      const reloaded = await bootDocument(null);
      expect(reloaded.notice()).toEqual({ status: 'idle' });
    });

    it('never shows a stale indication of A to B, and removes it', async () => {
      sessionStorage.setItem(KEY, ALICE.id);
      const doc = await bootDocument(BOB);
      expect(doc.notice()).toEqual({ status: 'idle' });
      expect(sessionStorage.getItem(KEY)).toBeNull();
    });

    it('removes an indication a guest document boots with', async () => {
      sessionStorage.setItem(KEY, ALICE.id);
      const doc = await bootDocument(null);
      expect(doc.notice()).toEqual({ status: 'idle' });
      expect(sessionStorage.getItem(KEY)).toBeNull();
    });

    it('restores once: a later sign-in of the same account does not read the indication again', async () => {
      const doc = await bootDocument(null);
      sessionStorage.setItem(KEY, ALICE.id);
      doc.signIn(ALICE);
      expect(doc.notice()).toEqual({ status: 'idle' });
    });

    it('writes only the account id, never a token', async () => {
      const doc = await bootDocument();
      await showNotice(doc);
      expect(sessionStorage.getItem(KEY)).toBe(ALICE.id);
      expect(JSON.stringify({ ...sessionStorage })).not.toContain('token-1');
      expect(Object.keys({ ...sessionStorage })).toEqual([KEY]);
    });
  });

  describe('storage that is unavailable or throws', () => {
    it('still shows the notice when the indication cannot be written', async () => {
      const doc = await bootDocument();
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('quota', 'QuotaExceededError');
      });
      await showNotice(doc);
    });

    it('still clears the state when the indication cannot be removed', async () => {
      const doc = await bootDocument();
      await showNotice(doc);
      vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
        throw new DOMException('denied', 'SecurityError');
      });

      doc.store.dismissSignOutNotice();
      expect(doc.notice()).toEqual({ status: 'idle' });

      await showNotice(doc);
      doc.signIn(BOB);
      expect(doc.notice()).toEqual({ status: 'idle' });
    });

    it('boots a guest when the indication cannot be read', async () => {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new DOMException('denied', 'SecurityError');
      });
      const doc = await bootDocument();
      expect(doc.notice()).toEqual({ status: 'idle' });
    });

    it('a stale indication that cannot be removed at boot is still not shown to another account', async () => {
      sessionStorage.setItem(KEY, ALICE.id);
      vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
        throw new DOMException('denied', 'SecurityError');
      });
      const doc = await bootDocument(BOB);
      expect(doc.notice()).toEqual({ status: 'idle' });
    });
  });
});
