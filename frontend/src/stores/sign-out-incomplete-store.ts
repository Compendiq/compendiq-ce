import { create } from 'zustand';
import { LOGOUT_BUSY_CODE } from '@compendiq/contracts';
import { ApiError, logoutApi } from '../shared/lib/api';
import { useAuthStore } from './auth-store';

/**
 * "Sign-out did not complete" (#2182).
 *
 * `logoutApi` rejects with the marked `logout_busy` ApiError only when the
 * server did not confirm the sign-out and kept the session. The user is then
 * still signed in, and that has to stay on screen with a Retry until they
 * dismiss it or sign out, across route changes, shell remounts and a reload
 * of the tab. This store owns that state, so no component's lifetime decides
 * it.
 *
 *   idle        nothing to show
 *   pending     the sign-out the user confirmed is out; nothing to show yet
 *   incomplete  the notice is on screen; `retrying` while a Retry is out
 *
 * Every request is an attempt with a number and an owner (the account that
 * confirmed). A settlement counts only while it is the current attempt of the
 * current owner, so a Dismissed, superseded or foreign attempt can neither
 * bring the notice back nor act for another account. A request is never
 * cancelled; its answer is just ignored.
 *
 * The lifecycle owner is the subscription at the bottom of this module. It is
 * installed when the module loads and acts synchronously inside the auth
 * store's transition, so it outlives every layout, route and boot skeleton and
 * never depends on a component unmounting.
 */
export type SignOutNotice =
  | { status: 'idle' }
  | { status: 'pending'; userId: string; attempt: number }
  | { status: 'incomplete'; userId: string; retrying: boolean; attempt: number };

/**
 * Tab-local, non-secret: the id of the account whose sign-out is incomplete.
 * Never a token, never the request in flight, never a reason to retry by
 * itself. It lets the notice survive a reload of this tab only.
 */
export const SIGN_OUT_INCOMPLETE_STORAGE_KEY = 'compendiq-signout-incomplete';

export const useSignOutIncompleteStore = create<{ notice: SignOutNotice }>(() => ({
  notice: { status: 'idle' },
}));

let lastAttempt = 0;

const currentNotice = () => useSignOutIncompleteStore.getState().notice;
const setNotice = (notice: SignOutNotice) => useSignOutIncompleteStore.setState({ notice });

/** The account the document shows, or null for a guest. */
function shownUserId(): string | null {
  const { isAuthenticated, user } = useAuthStore.getState();
  return isAuthenticated ? (user?.id ?? null) : null;
}

function writeIndication(userId: string): void {
  try {
    sessionStorage.setItem(SIGN_OUT_INCOMPLETE_STORAGE_KEY, userId);
  } catch {
    // Best effort: without it the notice just does not survive a reload.
  }
}

function removeIndication(): void {
  try {
    sessionStorage.removeItem(SIGN_OUT_INCOMPLETE_STORAGE_KEY);
  } catch {
    // Best effort: a stale value is never shown to another account (restore).
  }
}

function reset(): void {
  setNotice({ status: 'idle' });
  removeIndication();
}

function settleCompleted(attempt: number): void {
  const notice = currentNotice();
  if (notice.status === 'idle' || notice.attempt !== attempt) return;
  // A completed sign-out has already ended the identity, and the observer
  // below has cleared the state inside that transition; this covers any other
  // resolved outcome, which also leaves nothing to show.
  reset();
}

function settleRefused(attempt: number, userId: string, error: unknown): void {
  const notice = currentNotice();
  if (notice.status === 'idle' || notice.attempt !== attempt) return;
  if (notice.userId !== userId || shownUserId() !== userId) return;

  if (error instanceof ApiError && error.code === LOGOUT_BUSY_CODE) {
    setNotice({ status: 'incomplete', userId, retrying: false, attempt });
    writeIndication(userId);
  } else if (notice.status === 'incomplete') {
    // Nothing new is known about the session: the earlier refusal stands.
    setNotice({ ...notice, retrying: false });
  } else {
    reset();
  }
}

function startAttempt(userId: string, notice: (attempt: number) => SignOutNotice): void {
  const attempt = ++lastAttempt;
  setNotice(notice(attempt));
  logoutApi(userId).then(
    () => settleCompleted(attempt),
    (error: unknown) => settleRefused(attempt, userId, error),
  );
}

const startRetry = (userId: string) =>
  startAttempt(userId, (attempt) => ({ status: 'incomplete', userId, retrying: true, attempt }));

/**
 * The user confirmed "Sign out" for `userId`, the account this tab shows. A
 * second confirmation while a request is out is ignored; one made while the
 * notice is showing is a Retry.
 */
export function requestSignOut(userId: string | null): void {
  if (userId === null) {
    // No account to bind a notice or a Retry to.
    logoutApi(null).catch(() => undefined);
    return;
  }
  const notice = currentNotice();
  if (notice.status !== 'idle') {
    if (notice.userId === userId) {
      if (notice.status === 'incomplete' && !notice.retrying) startRetry(userId);
      return;
    }
    reset();
  }
  startAttempt(userId, (attempt) => ({ status: 'pending', userId, attempt }));
}

/** Retry from the notice; one request at a time, bound to the owner. */
export function retrySignOut(): void {
  const notice = currentNotice();
  if (notice.status !== 'incomplete' || notice.retrying) return;
  startRetry(notice.userId);
}

/**
 * Dismiss the notice. The request of a Retry in flight is not cancelled and a
 * later refusal of it does not bring the notice back.
 */
export function dismissSignOutNotice(): void {
  if (currentNotice().status === 'idle') return;
  reset();
}

// Lifecycle owner: the owner's identity leaving ends the notice. A token
// refresh of the same account keeps it. The comparison is against the account
// shown, not against the previous state, so a batch A -> B -> A is seen as the
// two transitions it is and never resurfaces the notice of the first A.
const stopObservingAuth = useAuthStore.subscribe((state) => {
  const notice = currentNotice();
  if (notice.status === 'idle') return;
  const shown = state.isAuthenticated ? (state.user?.id ?? null) : null;
  if (shown !== notice.userId) reset();
});

// Restore once, against the startup identity: the auth store has booted
// synchronously by now (not a transition, no intermediate state). The same
// account gets its notice back, without a request; anything else, a guest
// included, loses the stale indication.
(function restoreAcrossReload(): void {
  let stored: string | null = null;
  try {
    stored = sessionStorage.getItem(SIGN_OUT_INCOMPLETE_STORAGE_KEY);
  } catch {
    return;
  }
  if (stored === null) return;
  const shown = shownUserId();
  if (shown !== null && stored === shown) {
    setNotice({ status: 'incomplete', userId: shown, retrying: false, attempt: ++lastAttempt });
  } else {
    removeIndication();
  }
})();

import.meta.hot?.dispose(stopObservingAuth);
