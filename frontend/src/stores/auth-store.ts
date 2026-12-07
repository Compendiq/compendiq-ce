import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import { AI_POLICY_CLIENT_PROTOCOL_VERSION, AuthResponseSchema } from '@compendiq/contracts';
import { migrateStorageKey } from '../shared/lib/migrate-storage-key';
// Used only at runtime (setAuth, the storage listener), so the import cycle
// (editor-drafts reads this store) never touches an uninitialised binding.
import { forgetDraftSignOut, SIGN_OUT_EPOCH_KEY, signOutEpochAccount } from '../shared/lib/editor-drafts';

/**
 * The persisted auth key and the cross-tab channel carry the client protocol
 * version (#1881). A pre-handshake bundle still open in another tab keeps
 * using the unversioned `compendiq-auth` names, so it can neither adopt this
 * bundle's access tokens (which would outlive its own one-token-lifetime
 * residual) nor sign this bundle's tabs out when the server refuses its
 * session with `client_reload_required`. Bump only together with
 * `AI_POLICY_CLIENT_PROTOCOL_VERSION`.
 */
export const AUTH_STORAGE_KEY = `compendiq-auth:p${AI_POLICY_CLIENT_PROTOCOL_VERSION}`;
const UNVERSIONED_AUTH_STORAGE_KEY = 'compendiq-auth';

// One-time migrations for localStorage key renames
migrateStorageKey('kb-auth', UNVERSIONED_AUTH_STORAGE_KEY);
migrateStorageKey('atlasmind-auth', UNVERSIONED_AUTH_STORAGE_KEY);
adoptUnversionedAuthState();

/**
 * Upgrade path: keep a signed-in user signed in by COPYING the unversioned
 * blob (user + isAuthenticated) to the versioned key once. The unversioned
 * key is left in place on purpose: removing it would fire a `storage` event
 * that signs out every pre-upgrade tab. A blob from before the token stopped
 * being persisted is scrubbed in place too (still signed in, so no legacy
 * tab sees a logout), so no access token stays at rest under either key.
 */
function adoptUnversionedAuthState(): void {
  try {
    if (localStorage.getItem(AUTH_STORAGE_KEY) !== null) return;
    let unversioned = localStorage.getItem(UNVERSIONED_AUTH_STORAGE_KEY);
    if (unversioned === null) return;
    try {
      const parsed = JSON.parse(unversioned) as { state?: Record<string, unknown> };
      if (parsed.state && 'accessToken' in parsed.state) {
        delete parsed.state.accessToken;
        unversioned = JSON.stringify(parsed);
        localStorage.setItem(UNVERSIONED_AUTH_STORAGE_KEY, unversioned);
      }
    } catch {
      // Unparseable: copy as-is; the persist rehydrate treats it as empty.
    }
    localStorage.setItem(AUTH_STORAGE_KEY, unversioned);
  } catch {
    // localStorage unavailable — nothing to adopt
  }
}

// Send-only: this bundle never listens on the unversioned channel, so a
// legacy tab's tokens and (refused-refresh) logouts never reach it.
const unversionedAuthChannel: BroadcastChannel | null =
  typeof BroadcastChannel !== 'undefined'
    ? new BroadcastChannel(UNVERSIONED_AUTH_STORAGE_KEY)
    : null;

/**
 * Tell tabs of a pre-handshake build that this browser's session ended,
 * through both names they listen on. Neither message carries a token. Sent
 * from `clearAuth` on a local authenticated→unauthenticated transition: in
 * this build that only happens on an explicit sign-out or once a refresh
 * resolved null — the shared cookie session is gone either way (a refused
 * refresh, 409, rejects and keeps the session, so it never reaches
 * `clearAuth`). Without it a
 * legacy tab keeps the ended account's session and cached data, and later
 * refreshes into whoever signs in next with no cache wipe (#885).
 */
function announceSignOutToUnversionedTabs(): void {
  try {
    unversionedAuthChannel?.postMessage({ type: 'logout' });
  } catch { /* channel closed — the storage write below still reaches them */ }
  try {
    localStorage.setItem(
      UNVERSIONED_AUTH_STORAGE_KEY,
      JSON.stringify({ state: { user: null, isAuthenticated: false }, version: 1 }),
    );
  } catch { /* storage unavailable */ }
}

/**
 * Zustand persist rehydrates asynchronously. ProtectedRoute's boot skeleton
 * would otherwise paint the guest header for a returning session on every
 * reload until hydration lands. Read the persisted flag synchronously; the
 * store remains source of truth for routing once it has hydrated.
 */
export function peekPersistedSession(): boolean {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { state?: { isAuthenticated?: boolean } };
    return parsed.state?.isAuthenticated === true;
  } catch {
    return false;
  }
}

/** The account id rule of a successful auth response: what a real session carries. */
const UserIdSchema = AuthResponseSchema.shape.user.shape.id;

/**
 * The account a persisted auth blob positively names: exactly
 * `isAuthenticated === true` with a valid user id. An absent, guest,
 * malformed or id-less blob names nobody (null) and is evidence of nothing.
 */
function signedInUserIdOf(raw: string | null): string | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const state = typeof parsed === 'object' && parsed !== null && 'state' in parsed ? parsed.state : null;
  if (typeof state !== 'object' || state === null) return null;
  if (!('isAuthenticated' in state) || state.isAuthenticated !== true || !('user' in state)) return null;
  const { user } = state;
  const id = typeof user === 'object' && user !== null && 'id' in user ? user.id : null;
  const valid = UserIdSchema.safeParse(id);
  return valid.success ? valid.data : null;
}

/**
 * The account the persisted auth blob names right now, or null when it names
 * none or cannot be read (#2179 D4: only a positive answer is evidence that
 * another account holds the browser's published session).
 */
export function readPersistedSignedInUserId(): string | null {
  try {
    return signedInUserIdOf(localStorage.getItem(AUTH_STORAGE_KEY));
  } catch {
    return null;
  }
}

/**
 * The foreign-session barrier of this document (#2179 F1/F2). Raised when a
 * sign-out ended this document's session because another account holds the
 * browser's session; it is never shared and a new document starts without
 * it. While it stands the document stays a guest: its persistence writes
 * nothing (so no later `clearAuth()` can write a guest blob over another
 * account's), it adopts no session from another tab and `api.ts` admits no
 * automatic refresh. Only a deliberate `setAuth` (the login, registration,
 * setup or OIDC page) lowers it; the refresh path never reaches `setAuth`
 * for work admitted before the barrier.
 */
let sessionBarrier = false;

export function isSessionBarrierUp(): boolean {
  return sessionBarrier;
}

/**
 * End this document's session without publishing anything (#2179 F1): raise
 * the barrier, then clear the in-memory session. No blob write, no logout or
 * token broadcast, no draft epoch or marker change. The mounted app reacts to
 * the cleared state as to any session loss. The caller invalidates its
 * outstanding refresh work first, in the same synchronous block.
 */
export function endSessionLocally(): void {
  sessionBarrier = true;
  useAuthStore.setState({ accessToken: null, user: null, isAuthenticated: false });
}

/** `localStorage`, except that nothing is written while the barrier stands. */
function barrierAwareStorage(storage: Storage): StateStorage {
  return {
    getItem: (name) => storage.getItem(name),
    setItem: (name, value) => {
      if (!sessionBarrier) storage.setItem(name, value);
    },
    removeItem: (name) => {
      if (!sessionBarrier) storage.removeItem(name);
    },
  };
}

interface User {
  id: string;
  username: string;
  role: 'user' | 'admin';
}

interface AuthState {
  accessToken: string | null;
  user: User | null;
  isAuthenticated: boolean;
  setAuth: (accessToken: string, user: User) => void;
  clearAuth: () => void;
}

/**
 * Cross-tab auth messages carried over an in-memory BroadcastChannel.
 * The access token is a session secret (CWE-922) and MUST NOT travel through
 * Web Storage — BroadcastChannel keeps it same-origin and in-memory only.
 */
type AuthBroadcast =
  | { type: 'token'; accessToken: string; user: User }
  // `userId` (#2179) names the account whose session ended; older bundles
  // send none.
  | { type: 'logout'; userId?: string };

// Same-origin, in-memory channel for propagating token adoption and logout
// between tabs without ever writing the token to localStorage/sessionStorage.
// Feature-guarded: where BroadcastChannel is unavailable we fall back to the
// retained `storage` event, which still coordinates logout (isAuthenticated
// persists) — each tab then re-mints its own token from the refresh cookie.
const authChannel: BroadcastChannel | null =
  typeof BroadcastChannel !== 'undefined'
    ? new BroadcastChannel(AUTH_STORAGE_KEY)
    : null;

// Re-entrancy guard: while applying a message received from another tab we must
// not re-broadcast it, or two tabs would ping-pong messages forever.
let applyingRemote = false;

function postAuthMessage(msg: AuthBroadcast): void {
  if (applyingRemote) return;
  authChannel?.postMessage(msg);
}

// Run `fn` (a store mutation driven by a remote tab) with the re-entrancy guard
// raised so setAuth/clearAuth do not re-broadcast the change back out.
function applyRemote(fn: () => void): void {
  applyingRemote = true;
  try {
    fn();
  } finally {
    applyingRemote = false;
  }
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      accessToken: null,
      user: null,
      isAuthenticated: false,
      setAuth: (accessToken, user) => {
        // Only a usable session lowers the barrier (#2179 R3): while it
        // stands, a malformed sign-in answer throws here, before the barrier,
        // markers, memory, storage or channels are touched, and the caller
        // shows its error. Without the barrier `setAuth` is unchanged (the
        // refresh path validates its own answer).
        if (sessionBarrier
          && (!AuthResponseSchema.safeParse({ accessToken, user }).success || !accessToken.trim())) {
          throw new Error('The server returned an unusable sign-in response. Please try again.');
        }
        // A deliberate publication of a session ends a foreign-session end
        // of this document (#2179 F2); new refresh work is admitted again.
        sessionBarrier = false;
        // A live session for this user lifts the draft refusal an explicit
        // sign-out left behind — on sign-in and on token refresh alike. A
        // refresh only succeeds while the server session is live (e.g. the
        // sign-out's logout request never reached the server), and drafts are
        // only ever written to this user's own scope. Tabs that adopt this
        // token via the broadcast share the cleared marker.
        forgetDraftSignOut(user.id);
        set({ accessToken, user, isAuthenticated: true });
        // Share the fresh token with other tabs in-memory (never via storage).
        postAuthMessage({ type: 'token', accessToken, user });
      },
      clearAuth: () => {
        const { isAuthenticated: wasAuthenticated, user } = get();
        set({ accessToken: null, user: null, isAuthenticated: false });
        // Only broadcast on a genuine authenticated→unauthenticated transition
        // to avoid a logout-broadcast storm across tabs; a clear applied from
        // another tab (or a legacy tab's explicit sign-out) is not re-sent.
        // The message names the account that ended, read before the clear,
        // so a tab showing another account ignores it (#2179 F3).
        if (wasAuthenticated && !applyingRemote) {
          postAuthMessage(user?.id ? { type: 'logout', userId: user.id } : { type: 'logout' });
          announceSignOutToUnversionedTabs();
        }
      },
    }),
    {
      name: AUTH_STORAGE_KEY,
      // The default storage, except while the foreign-session barrier stands.
      storage: createJSONStorage(() => barrierAwareStorage(window.localStorage)),
      // Bumped 0→1 to strip a legacy on-disk access token on first load after
      // upgrade (see `migrate`).
      version: 1,
      // Persist only non-sensitive state. The access token is deliberately
      // omitted: it lives in memory only and is re-minted from the HttpOnly
      // refresh cookie on reload/new tab via useSessionInit.
      partialize: (state) => ({
        user: state.user,
        isAuthenticated: state.isAuthenticated,
      }),
      // Upgrade path: older installs persisted `accessToken`. Strip it while
      // preserving user + isAuthenticated so upgraded users stay logged in
      // (the token is re-minted from the refresh cookie). Must return the
      // persisted object MINUS accessToken — never undefined/partial.
      migrate: (persisted) => {
        const s = { ...(persisted as Record<string, unknown>) };
        delete s.accessToken;
        return s;
      },
    },
  ),
);

/** The account this document shows, or null for a guest. */
function shownUserId(): string | null {
  const { isAuthenticated, user } = useAuthStore.getState();
  return isAuthenticated ? (user?.id ?? null) : null;
}

/**
 * Cross-tab coordination:
 *
 * 1. BroadcastChannel(AUTH_STORAGE_KEY) — in-memory, same-origin. Carries the
 *    access token (token adoption) and logout between tabs WITHOUT persisting
 *    the token. Received messages are applied with the re-entrancy guard so we
 *    don't echo them back. A logout naming its account (#2179) is ignored by
 *    a tab showing another account and by a guest; one without a name (an
 *    older bundle) is applied as before.
 * 2. `storage` event — retained purely as a logout fallback. Since only
 *    `user` + `isAuthenticated` persist, it can no longer carry a token; it
 *    still fires on logout (blob cleared, or isAuthenticated flips false).
 *
 * While the foreign-session barrier stands (#2179 F2) no session is adopted:
 * no `token` message and no storage-event login.
 */
if (authChannel) {
  authChannel.onmessage = (event: MessageEvent<AuthBroadcast>) => {
    const msg = event.data;
    if (!msg) return;
    if (msg.type === 'token') {
      if (sessionBarrier) return;
      // Memory only — partialize omits accessToken, so nothing is persisted.
      applyRemote(() => useAuthStore.setState({
        accessToken: msg.accessToken,
        user: msg.user,
        isAuthenticated: true,
      }));
    } else if (msg.type === 'logout') {
      // A qualified logout ends only its own account: a tab showing another
      // account ignores it, and a guest has nothing to end (no write).
      if (typeof msg.userId === 'string' && shownUserId() !== msg.userId) return;
      applyRemote(() => useAuthStore.setState({
        accessToken: null,
        user: null,
        isAuthenticated: false,
      }));
    }
  };
}

/**
 * Ignore heuristic for a blob event that turns the persisted session guest or
 * removes it (#2179 F3): the overwritten value (`oldValue`) positively named
 * another account than the one this tab shows. That names the account whose
 * blob was overwritten, not who ordered a logout; it infers no subject, and
 * every other case (absent, guest, malformed, same account) applies as before.
 */
function overwroteAnotherAccount(oldValue: string | null): boolean {
  const overwritten = signedInUserIdOf(oldValue);
  return overwritten !== null && overwritten !== shownUserId();
}

if (typeof window !== 'undefined') {
  const handleStorageEvent = (event: StorageEvent) => {
    // Explicit sign-out in ANY build's tab advances the shared draft
    // sign-out epoch (GHSA-r652; unversioned on purpose). Only `logoutApi`
    // writes it — never a refused refresh — so this is the cross-build
    // sign-out signal a pre-handshake tab can still deliver. An updated
    // sender names its account (`v2:<userId>:<nonce>`, #2179): only a tab
    // showing that account acts on it. A legacy value names nobody and stays
    // a sign-out command for every tab.
    if (event.key === SIGN_OUT_EPOCH_KEY && event.newValue !== null) {
      const account = signOutEpochAccount(event.newValue);
      if (account !== null && account !== shownUserId()) return;
      applyRemote(() => useAuthStore.getState().clearAuth());
      return;
    }
    if (event.key !== AUTH_STORAGE_KEY) return;

    if (event.newValue === null) {
      // localStorage was cleared (logout in another tab). Apply under the
      // re-entrancy guard so clearAuth doesn't re-broadcast a redundant logout.
      if (overwroteAnotherAccount(event.oldValue)) return;
      applyRemote(() => useAuthStore.getState().clearAuth());
      return;
    }

    try {
      const parsed = JSON.parse(event.newValue);
      const synced = parsed?.state;
      if (!synced) return;

      if (!synced.isAuthenticated) {
        // Other tab logged out.
        if (overwroteAnotherAccount(event.oldValue)) return;
        applyRemote(() => useAuthStore.getState().clearAuth());
      } else if (!authChannel && !sessionBarrier && synced.user && !useAuthStore.getState().isAuthenticated) {
        // BroadcastChannel unavailable (e.g. Safari < 15.4): propagate cross-tab
        // LOGIN via the storage event too, so a tab that was logged out reflects
        // a login in another tab without a manual reload. This carries only
        // user + isAuthenticated — never the token — so the token stays null and
        // is re-minted from the HttpOnly refresh cookie by useSessionInit / the
        // 401 interceptor. When BroadcastChannel IS present, login + token
        // adoption go through it and this branch is skipped, so it can never
        // clobber the token the broadcast just adopted.
        applyRemote(() =>
          useAuthStore.setState({ user: synced.user, isAuthenticated: true }),
        );
      }
      // The access token never touches storage.
    } catch {
      // Malformed JSON — ignore
    }
  };

  window.addEventListener('storage', handleStorageEvent);

  import.meta.hot?.dispose(() => {
    window.removeEventListener('storage', handleStorageEvent);
    authChannel?.close();
    unversionedAuthChannel?.close();
  });
}
