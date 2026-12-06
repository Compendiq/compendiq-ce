import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { AUTH_STORAGE_KEY, peekPersistedSession, useAuthStore } from './auth-store';

// BroadcastChannel instances created by individual tests. Closed in afterEach
// so a stray async message can't leak into the next test.
const channels: BroadcastChannel[] = [];

describe('auth-store', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    // Reset via setState (not clearAuth) so the reset never broadcasts.
    useAuthStore.setState({
      accessToken: null,
      user: null,
      isAuthenticated: false,
    });
  });

  afterEach(() => {
    while (channels.length) channels.pop()?.close();
    localStorage.clear();
    sessionStorage.clear();
    useAuthStore.setState({
      accessToken: null,
      user: null,
      isAuthenticated: false,
    });
  });

  it('keeps the access token in memory only, never in the persisted blob', () => {
    useAuthStore.getState().setAuth('test-token-123', {
      id: '1',
      username: 'alice',
      role: 'user',
    });

    // In memory.
    expect(useAuthStore.getState().accessToken).toBe('test-token-123');

    // Absent from the persisted localStorage blob; only non-sensitive state persists.
    const stored = JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) || '{}');
    expect(stored.state.accessToken).toBeUndefined();
    expect(stored.state.isAuthenticated).toBe(true);
    expect(stored.state.user.username).toBe('alice');
  });

  it('peeks a persisted session without waiting for rehydrate', () => {
    expect(peekPersistedSession()).toBe(false);
    localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({ state: { isAuthenticated: true, user: { id: '1', username: 'a', role: 'user' } }, version: 1 }),
    );
    expect(peekPersistedSession()).toBe(true);
    localStorage.setItem(AUTH_STORAGE_KEY, 'not-json');
    expect(peekPersistedSession()).toBe(false);
  });

  it('never writes the access or refresh token to localStorage OR sessionStorage', () => {
    const secret = 'super-secret-access-token-xyz';
    useAuthStore.getState().setAuth(secret, {
      id: '1',
      username: 'alice',
      role: 'user',
    });

    const scan = (storage: Storage) => {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key === null) continue;
        expect(storage.getItem(key) ?? '').not.toContain(secret);
      }
    };
    scan(localStorage);
    scan(sessionStorage);

    // Sanity: the token IS available in memory for API calls.
    expect(useAuthStore.getState().accessToken).toBe(secret);
  });

  it('clears in-memory token and persists only logged-out non-sensitive state on logout', () => {
    useAuthStore.getState().setAuth('test-token-123', {
      id: '1',
      username: 'alice',
      role: 'user',
    });

    useAuthStore.getState().clearAuth();

    expect(useAuthStore.getState().accessToken).toBeNull();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().user).toBeNull();

    const stored = JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) || '{}');
    expect(stored.state.accessToken).toBeUndefined();
    expect(stored.state.isAuthenticated).toBe(false);
    expect(stored.state.user).toBeNull();
  });

  it('broadcasts the token to other tabs on setAuth (in-memory, not via storage)', async () => {
    const peer = new BroadcastChannel(AUTH_STORAGE_KEY);
    channels.push(peer);
    const received: Array<Record<string, unknown>> = [];
    peer.onmessage = (e: MessageEvent) => received.push(e.data);

    useAuthStore.getState().setAuth('broadcast-me', {
      id: '1',
      username: 'alice',
      role: 'user',
    });

    await waitFor(() => expect(received.length).toBeGreaterThan(0));
    expect(received[0]).toEqual({
      type: 'token',
      accessToken: 'broadcast-me',
      user: { id: '1', username: 'alice', role: 'user' },
    });
  });

  it('broadcasts logout to other tabs on clearAuth, naming the account read before the clear (#2179)', async () => {
    useAuthStore.getState().setAuth('a-token', {
      id: '1',
      username: 'alice',
      role: 'user',
    });

    // Attach the peer listener AFTER setAuth so it only observes the logout.
    const peer = new BroadcastChannel(AUTH_STORAGE_KEY);
    channels.push(peer);
    const received: Array<Record<string, unknown>> = [];
    peer.onmessage = (e: MessageEvent) => received.push(e.data);

    useAuthStore.getState().clearAuth();

    await waitFor(() => expect(received).toEqual([{ type: 'logout', userId: '1' }]));
  });

  it('does NOT broadcast logout when already unauthenticated (no storm)', async () => {
    // Already logged out from beforeEach.
    const peer = new BroadcastChannel(AUTH_STORAGE_KEY);
    channels.push(peer);
    const received: Array<Record<string, unknown>> = [];
    peer.onmessage = (e: MessageEvent) => received.push(e.data);

    useAuthStore.getState().clearAuth();

    // Give any (unexpected) message time to arrive.
    await new Promise((r) => setTimeout(r, 20));
    expect(received).toEqual([]);
  });

  it('adopts a token broadcast from another tab via BroadcastChannel (not storage)', async () => {
    expect(useAuthStore.getState().isAuthenticated).toBe(false);

    const peer = new BroadcastChannel(AUTH_STORAGE_KEY);
    channels.push(peer);
    peer.postMessage({
      type: 'token',
      accessToken: 'peer-token',
      user: { id: '2', username: 'bob', role: 'user' },
    });

    await waitFor(() =>
      expect(useAuthStore.getState().accessToken).toBe('peer-token'),
    );
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().user?.username).toBe('bob');

    // Adopted in memory only — the token never lands in storage.
    const stored = JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) || '{}');
    expect(stored.state?.accessToken).toBeUndefined();
  });

  it('adopts a logout broadcast from another tab via BroadcastChannel', async () => {
    useAuthStore.getState().setAuth('my-token', {
      id: '1',
      username: 'alice',
      role: 'user',
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(true);

    const peer = new BroadcastChannel(AUTH_STORAGE_KEY);
    channels.push(peer);
    peer.postMessage({ type: 'logout' });

    await waitFor(() =>
      expect(useAuthStore.getState().isAuthenticated).toBe(false),
    );
    expect(useAuthStore.getState().accessToken).toBeNull();
  });

  it('syncs logout across tabs via storage event (fallback path)', () => {
    // Simulate being logged in
    useAuthStore.getState().setAuth('my-token', {
      id: '1',
      username: 'alice',
      role: 'user',
    });

    expect(useAuthStore.getState().isAuthenticated).toBe(true);

    // Simulate another tab clearing localStorage (logout)
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: null,
      }),
    );

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().accessToken).toBeNull();
  });

  it('syncs explicit logout (isAuthenticated=false) across tabs via storage event', () => {
    useAuthStore.getState().setAuth('my-token', {
      id: '1',
      username: 'alice',
      role: 'user',
    });

    // Simulate another tab setting isAuthenticated to false
    const loggedOutState = {
      state: {
        user: null,
        isAuthenticated: false,
      },
      version: 1,
    };
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: JSON.stringify(loggedOutState),
      }),
    );

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().accessToken).toBeNull();
  });

  it('does NOT adopt a token from a storage event (token never travels via storage)', () => {
    // A malicious/legacy blob carrying a token in storage must be ignored:
    // token adoption only happens over the in-memory BroadcastChannel.
    expect(useAuthStore.getState().isAuthenticated).toBe(false);

    const blobWithToken = {
      state: {
        accessToken: 'token-from-storage',
        user: { id: '1', username: 'alice', role: 'user' },
        isAuthenticated: true,
      },
      version: 1,
    };
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: JSON.stringify(blobWithToken),
      }),
    );

    // isAuthenticated=true → no clearAuth, but the token is NOT adopted.
    expect(useAuthStore.getState().accessToken).toBeNull();
  });

  it('ignores storage events for unrelated keys', () => {
    useAuthStore.getState().setAuth('my-token', {
      id: '1',
      username: 'alice',
      role: 'user',
    });

    // Simulate storage event for a different key
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'some-other-key',
        newValue: null,
      }),
    );

    // Should not affect auth state
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().accessToken).toBe('my-token');
  });

  it('handles malformed storage event values gracefully', () => {
    useAuthStore.getState().setAuth('my-token', {
      id: '1',
      username: 'alice',
      role: 'user',
    });

    // Simulate malformed JSON in storage event
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: 'not-valid-json{{{',
      }),
    );

    // Should not crash or change state
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().accessToken).toBe('my-token');
  });

  it('scrubs a legacy persisted access token on rehydrate (upgrade path)', async () => {
    // Simulate an older install that persisted the token at version 0.
    localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        state: {
          accessToken: 'legacy-on-disk-token',
          user: { id: '1', username: 'alice', role: 'user' },
          isAuthenticated: true,
        },
        version: 0,
      }),
    );

    await useAuthStore.persist.rehydrate();

    // User stays logged in (token is re-minted from the refresh cookie later)...
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().user?.username).toBe('alice');
    // ...but the legacy token is gone from memory...
    expect(useAuthStore.getState().accessToken).toBeNull();
    // ...and scrubbed from storage on the migration write-back.
    const stored = JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) || '{}');
    expect(stored.version).toBe(1);
    expect(stored.state.accessToken).toBeUndefined();
    expect(stored.state.isAuthenticated).toBe(true);
    expect(stored.state.user.username).toBe('alice');
  });
});

/**
 * #2179 F3: the versioned logout message and the draft sign-out epoch name
 * the account that ended; a tab showing another account ignores them. The
 * blob event is an ignore heuristic on the overwritten value only.
 */
describe('auth-store — a logout names its account (#2179)', () => {
  const ALICE = { id: '11111111-1111-4111-8111-111111111111', username: 'alice', role: 'user' as const };
  const BOB = { id: '22222222-2222-4222-8222-222222222222', username: 'bob', role: 'user' as const };
  const signedIn = (user: typeof ALICE) => JSON.stringify({ state: { user, isAuthenticated: true }, version: 1 });
  const GUEST = JSON.stringify({ state: { user: null, isAuthenticated: false }, version: 1 });
  const EPOCH_KEY = 'compendiq-draft-signout-epoch';
  const peers: BroadcastChannel[] = [];

  beforeEach(() => {
    localStorage.clear();
    useAuthStore.setState({ accessToken: null, user: null, isAuthenticated: false });
  });

  afterEach(() => {
    while (peers.length) peers.pop()?.close();
    localStorage.clear();
    useAuthStore.setState({ accessToken: null, user: null, isAuthenticated: false });
  });

  /**
   * Every store transition and every auth-blob write, in order, so an effect
   * of a message is caught even when a later one overwrites it.
   */
  function recordEffects() {
    const log: string[] = [];
    const unsubscribe = useAuthStore.subscribe((state) => {
      log.push(`state:${state.isAuthenticated}:${state.user?.id ?? null}:${state.accessToken}`);
    });
    // jsdom's Storage, or the plain stand-in test-setup installs.
    const owner: Pick<Storage, 'setItem'> = Object.hasOwn(localStorage, 'setItem') ? localStorage : Storage.prototype;
    const original = owner.setItem;
    const setItem = vi.spyOn(owner, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      log.push(`write:${key}`);
      return original.call(this, key, value);
    });
    return { log, stop: () => { unsubscribe(); setItem.mockRestore(); } };
  }

  /**
   * Delivers `message` on the versioned channel, then a sentinel token for
   * `sentinelUser` from the same sender; resolves once the sentinel was
   * applied, so `message` has been handled by then.
   */
  async function deliverThenSentinel(message: unknown, sentinelUser: typeof ALICE) {
    const peer = new BroadcastChannel(AUTH_STORAGE_KEY);
    peers.push(peer);
    peer.postMessage(message);
    peer.postMessage({ type: 'token', accessToken: 'sentinel-token', user: sentinelUser });
    await waitFor(() => expect(useAuthStore.getState().accessToken).toBe('sentinel-token'));
  }

  const sentinelEffects = (user: typeof ALICE) => [
    `state:true:${user.id}:sentinel-token`,
    `write:${AUTH_STORAGE_KEY}`,
  ];

  it('ignores a logout naming another account, without any store mutation or write', async () => {
    useAuthStore.getState().setAuth('alice-token', ALICE);
    const effects = recordEffects();
    try {
      await deliverThenSentinel({ type: 'logout', userId: BOB.id }, ALICE);
    } finally {
      effects.stop();
    }
    expect(effects.log).toEqual(sentinelEffects(ALICE));
  });

  it('a guest has nothing to end: a named logout causes no guest-to-guest write', async () => {
    const effects = recordEffects();
    try {
      await deliverThenSentinel({ type: 'logout', userId: BOB.id }, BOB);
    } finally {
      effects.stop();
    }
    expect(effects.log).toEqual(sentinelEffects(BOB));
  });

  it.each([
    ['naming the account it shows', (id: string) => ({ type: 'logout', userId: id })],
    ['naming no account (an older bundle)', () => ({ type: 'logout' })],
  ])('applies a logout %s as before', async (_label, message) => {
    useAuthStore.getState().setAuth('alice-token', ALICE);
    const peer = new BroadcastChannel(AUTH_STORAGE_KEY);
    peers.push(peer);
    const echoed: unknown[] = [];
    peer.onmessage = (event: MessageEvent) => echoed.push(event.data);
    peer.postMessage(message(ALICE.id));

    await waitFor(() => expect(useAuthStore.getState().isAuthenticated).toBe(false));
    expect(useAuthStore.getState()).toMatchObject({ accessToken: null, user: null });
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(GUEST);
    expect(echoed).toEqual([]);
  });

  it('acts on a named sign-out epoch only in a tab showing that account', () => {
    useAuthStore.getState().setAuth('alice-token', ALICE);
    const blob = localStorage.getItem(AUTH_STORAGE_KEY);
    const effects = recordEffects();
    try {
      window.dispatchEvent(new StorageEvent('storage', { key: EPOCH_KEY, newValue: `v2:${BOB.id}:1.5` }));
    } finally {
      effects.stop();
    }
    expect(effects.log).toEqual([]);
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(blob);

    // The epoch is the command; its marker write may have failed (none here).
    window.dispatchEvent(new StorageEvent('storage', { key: EPOCH_KEY, newValue: `v2:${ALICE.id}:1.6` }));
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, accessToken: null });
  });

  it('a guest ignores a named sign-out epoch without writing', () => {
    const effects = recordEffects();
    try {
      window.dispatchEvent(new StorageEvent('storage', { key: EPOCH_KEY, newValue: `v2:${ALICE.id}:1.5` }));
    } finally {
      effects.stop();
    }
    expect(effects.log).toEqual([]);
  });

  it('has no marker listener: a delayed sign-out marker after a same-account sign-in does nothing', () => {
    useAuthStore.getState().setAuth('alice-token', ALICE);
    window.dispatchEvent(new StorageEvent('storage', {
      key: `compendiq-draft-signedout:${ALICE.id}`, newValue: '1',
    }));
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, accessToken: 'alice-token' });
  });

  it('ignores a blob event that overwrote another account, cleared or turned guest', () => {
    useAuthStore.getState().setAuth('alice-token', ALICE);
    for (const newValue of [null, GUEST]) {
      window.dispatchEvent(new StorageEvent('storage', { key: AUTH_STORAGE_KEY, oldValue: signedIn(BOB), newValue }));
    }
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, accessToken: 'alice-token' });
  });

  it.each([
    ['the same account', () => signedIn(ALICE)],
    ['a guest blob', () => GUEST],
    ['no previous value', () => null],
    ['a malformed value', () => '{not json'],
    ['isAuthenticated not exactly true', () => JSON.stringify({ state: { user: BOB, isAuthenticated: 'true' }, version: 1 })],
    ['an invalid account id', () => signedIn({ ...BOB, id: 'bob' })],
  ])('applies a blob event whose overwritten value names %s as before', (_label, oldValue) => {
    for (const newValue of [null, GUEST]) {
      useAuthStore.getState().setAuth('alice-token', ALICE);
      window.dispatchEvent(new StorageEvent('storage', { key: AUTH_STORAGE_KEY, oldValue: oldValue(), newValue }));
      expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, accessToken: null });
    }
  });
});

// The storage-event LOGIN fallback only activates when BroadcastChannel is
// unavailable (e.g. Safari < 15.4). We re-import the store with the global
// removed so its module-level `authChannel` is null and the fallback branch runs.
describe('auth-store — storage login-sync fallback (BroadcastChannel unavailable)', () => {
  const originalBC = globalThis.BroadcastChannel;

  afterEach(() => {
    globalThis.BroadcastChannel = originalBC;
    vi.resetModules();
    localStorage.clear();
  });

  it('propagates cross-tab LOGIN via the storage event (no token) when BroadcastChannel is unavailable', async () => {
    // @ts-expect-error deliberately unset for the no-BroadcastChannel scenario
    globalThis.BroadcastChannel = undefined;
    vi.resetModules();
    const { useAuthStore: freshStore } = await import('./auth-store');

    // Fresh tab starts logged out.
    freshStore.setState({ accessToken: null, user: null, isAuthenticated: false });

    const user = { id: '7', username: 'carol', role: 'user' as const };
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: JSON.stringify({ state: { user, isAuthenticated: true }, version: 1 }),
      }),
    );

    await waitFor(() => expect(freshStore.getState().isAuthenticated).toBe(true));
    expect(freshStore.getState().user).toEqual(user);
    // Login sync carries only user + isAuthenticated — the token stays null and
    // is re-minted from the HttpOnly refresh cookie.
    expect(freshStore.getState().accessToken).toBeNull();
  });

  it('does NOT re-adopt when already authenticated (no clobber of the current token)', async () => {
    // @ts-expect-error deliberately unset for the no-BroadcastChannel scenario
    globalThis.BroadcastChannel = undefined;
    vi.resetModules();
    const { useAuthStore: freshStore } = await import('./auth-store');

    freshStore.setState({
      accessToken: 'live-token',
      user: { id: '1', username: 'alice', role: 'user' },
      isAuthenticated: true,
    });

    window.dispatchEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: JSON.stringify({
          state: { user: { id: '2', username: 'bob', role: 'user' }, isAuthenticated: true },
          version: 1,
        }),
      }),
    );

    // Already authenticated → branch is skipped; the live token is untouched.
    expect(freshStore.getState().accessToken).toBe('live-token');
    expect(freshStore.getState().user?.username).toBe('alice');
  });
});

/**
 * #1881: a pre-handshake bundle still open in another tab speaks the
 * unversioned `compendiq-auth` names. When the server refuses its refresh
 * (409 client_reload_required) it clears its auth and broadcasts a logout;
 * that must not sign out this bundle's tabs, and it must never adopt this
 * bundle's fresh tokens.
 */
describe('auth-store — isolation from pre-#1881 tabs (unversioned names)', () => {
  const legacyName = 'compendiq-auth';
  const legacyChannels: BroadcastChannel[] = [];
  const user = { id: '1', username: 'alice', role: 'user' as const };

  beforeEach(() => {
    localStorage.clear();
    useAuthStore.setState({ accessToken: null, user: null, isAuthenticated: false });
  });

  afterEach(() => {
    while (legacyChannels.length) legacyChannels.pop()?.close();
    localStorage.clear();
    useAuthStore.setState({ accessToken: null, user: null, isAuthenticated: false });
  });

  it('versions the persisted key and the channel name with the client protocol', () => {
    expect(AUTH_STORAGE_KEY).toBe('compendiq-auth:p1');
  });

  it('ignores a legacy tab\'s logout and token broadcasts, and never sends its own token there', async () => {
    useAuthStore.getState().setAuth('current-token', user);
    const legacy = new BroadcastChannel(legacyName);
    const peer = new BroadcastChannel(AUTH_STORAGE_KEY);
    legacyChannels.push(legacy, peer);
    const heardByLegacy: unknown[] = [];
    const heardByPeer: unknown[] = [];
    legacy.onmessage = (event: MessageEvent) => heardByLegacy.push(event.data);
    peer.onmessage = (event: MessageEvent) => heardByPeer.push(event.data);
    // Every state the store passes through, so a legacy logout or token that
    // was applied and then overwritten by the sentinel is still caught.
    const seen: Array<{ accessToken: string | null; isAuthenticated: boolean }> = [];
    const unsubscribe = useAuthStore.subscribe((state) => {
      seen.push({ accessToken: state.accessToken, isAuthenticated: state.isAuthenticated });
    });

    try {
      legacy.postMessage({ type: 'logout' });
      legacy.postMessage({ type: 'token', accessToken: 'legacy-token', user });
      // Sentinels posted after the legacy messages: once both are observed,
      // the earlier legacy deliveries have been dispatched too.
      peer.postMessage({ type: 'token', accessToken: 'sentinel-token', user });
      useAuthStore.getState().setAuth('rotated-token', user);
      await waitFor(() => expect(heardByPeer).toContainEqual({ type: 'token', accessToken: 'rotated-token', user }));
      await waitFor(() => expect(useAuthStore.getState().accessToken).toBe('sentinel-token'));
    } finally {
      unsubscribe();
    }

    expect(seen.some((state) => !state.isAuthenticated)).toBe(false);
    expect(seen.some((state) => state.accessToken === 'legacy-token')).toBe(false);
    expect(heardByLegacy).toEqual([]);
  });

  it('an explicit sign-out in a legacy tab (shared draft sign-out epoch) signs this tab out without echoing it back', () => {
    useAuthStore.getState().setAuth('current-token', user);
    const legacyBlob = JSON.stringify({ state: { user: null, isAuthenticated: false }, version: 0 });
    localStorage.setItem(legacyName, legacyBlob);
    window.dispatchEvent(new StorageEvent('storage', {
      key: 'compendiq-draft-signout-epoch', newValue: `${Date.now()}.0.5`,
    }));
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, accessToken: null });
    // Applied from another tab: not re-announced to the legacy names.
    expect(localStorage.getItem(legacyName)).toBe(legacyBlob);
  });

  it('a local session end reaches legacy tabs on both names they listen on, without a token', async () => {
    useAuthStore.getState().setAuth('current-token', user);
    localStorage.setItem(legacyName, JSON.stringify({ state: { user, isAuthenticated: true }, version: 1 }));
    const legacy = new BroadcastChannel(legacyName);
    legacyChannels.push(legacy);
    const heardByLegacy: unknown[] = [];
    legacy.onmessage = (event: MessageEvent) => heardByLegacy.push(event.data);

    useAuthStore.getState().clearAuth();

    await waitFor(() => expect(heardByLegacy).toEqual([{ type: 'logout' }]));
    expect(JSON.parse(localStorage.getItem(legacyName)!)).toEqual({ state: { user: null, isAuthenticated: false }, version: 1 });
  });

  it('ignores a legacy tab signing out through the unversioned storage key', () => {
    useAuthStore.getState().setAuth('current-token', user);
    window.dispatchEvent(new StorageEvent('storage', { key: legacyName, newValue: null }));
    window.dispatchEvent(new StorageEvent('storage', {
      key: legacyName,
      newValue: JSON.stringify({ state: { user: null, isAuthenticated: false }, version: 1 }),
    }));
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, accessToken: 'current-token' });
  });

  it('adopts an unversioned signed-in blob once on upgrade and leaves the unversioned key for open legacy tabs', async () => {
    const unversioned = JSON.stringify({ state: { user, isAuthenticated: true }, version: 1 });
    localStorage.setItem(legacyName, unversioned);
    // beforeEach's reset of the statically imported store persisted a
    // logged-out blob under the versioned key; a real upgrade has none.
    localStorage.removeItem(AUTH_STORAGE_KEY);
    vi.resetModules();
    // Dynamic on purpose: the adoption runs at module load.
    const fresh = await import('./auth-store');
    expect(localStorage.getItem(fresh.AUTH_STORAGE_KEY)).toBe(unversioned);
    expect(localStorage.getItem(legacyName)).toBe(unversioned);
    expect(fresh.peekPersistedSession()).toBe(true);
  });

  it('scrubs a pre-#1054 access token from the unversioned blob it adopts, keeping both signed in', async () => {
    localStorage.setItem(legacyName, JSON.stringify({
      state: { accessToken: 'stale-jwt', user, isAuthenticated: true }, version: 0,
    }));
    localStorage.removeItem(AUTH_STORAGE_KEY);
    vi.resetModules();
    // Dynamic on purpose: the adoption runs at module load.
    const fresh = await import('./auth-store');
    for (const key of [legacyName, fresh.AUTH_STORAGE_KEY]) {
      const blob = JSON.parse(localStorage.getItem(key)!);
      expect(blob.state.accessToken).toBeUndefined();
      expect(blob.state.isAuthenticated).toBe(true);
    }
  });

  it('never overwrites an existing versioned blob with the unversioned one', async () => {
    const current = JSON.stringify({ state: { user: null, isAuthenticated: false }, version: 1 });
    localStorage.setItem(AUTH_STORAGE_KEY, current);
    localStorage.setItem(legacyName, JSON.stringify({ state: { user, isAuthenticated: true }, version: 1 }));
    vi.resetModules();
    // Dynamic on purpose: the adoption runs at module load.
    const fresh = await import('./auth-store');
    expect(localStorage.getItem(fresh.AUTH_STORAGE_KEY)).toBe(current);
    expect(fresh.peekPersistedSession()).toBe(false);
  });
});
