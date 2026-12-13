import {
  AuthResponseSchema,
  LOGOUT_ACCOUNT_MISMATCH_CODE,
  LOGOUT_BUSY_CODE,
  REFRESH_BUSY_CODE,
  type LogoutRequest,
} from '@compendiq/contracts';
import {
  endSessionLocally,
  isSessionBarrierUp,
  readPersistedSignedInUserId,
  useAuthStore,
} from '../../stores/auth-store';
import { withAuthCookieLock } from './auth-cookie-lock';
import {
  CLIENT_RELOAD_REQUIRED_MESSAGE,
  isClientReloadRequired,
  withClientProtocol,
} from './client-protocol';
import { discardDraftsOnSignOut } from './editor-drafts';
import { discardRecentSearchesOnSignOut } from './recent-searches';

const API_BASE = '/api';

export class ApiError extends Error {
  /**
   * The decoded JSON error body, when the response carried one (#283).
   * Callers that need a typed refusal (article AI policy denial/conflict/
   * label-conflict bodies) parse THIS with the contract schema rather than
   * reconstructing the body from `code`/`reason`. `null` for non-JSON bodies.
   */
  public body: unknown = null;

  /**
   * `reason` (#1615) — the category slug some admin routes send beside
   * `error` (the probe-gated assignment PUTs answer 422 `{ error, reason }`,
   * where `reason` is what a client branches on and `error` is the prose).
   * Additive: routes that send none leave it undefined.
   */
  constructor(
    public statusCode: number,
    message: string,
    public code?: string,
    public remoteVersion?: number,
    public localVersion?: number,
    public reason?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * Refresh is unavailable. Only an exhausted marked-busy response is retry-safe;
 * every other outcome may have consumed the cookie. Callers keep the session.
 */
export class RefreshUnavailableError extends ApiError {
  constructor(
    public readonly retrySafe = false,
    message = retrySafe
      ? 'Your session could not be refreshed right now. Please try again.'
      : 'Your session could not be refreshed safely. Save your work, then reload to try again.',
  ) {
    super(503, message);
    this.name = 'RefreshUnavailableError';
  }
}

/**
 * Automatic refresh work this document gave up (#2179 F2): admitted before a
 * foreign-session end, or asked for while its barrier stands. It sends no
 * further request, publishes nothing and returns no token. Unlike `null` it
 * is no session-loss command: callers clear nothing, and it installs no
 * indeterminate fence.
 */
export class RefreshInvalidatedError extends RefreshUnavailableError {
  constructor() {
    super(false, 'This tab was signed out. Sign in again to continue.');
    this.name = 'RefreshInvalidatedError';
  }
}

/**
 * This document's refresh generation (#2179 F2). A flight captures it at
 * admission and compares it on every lock acquisition (before the sibling
 * shortcut and before dispatch), before publication and before it returns.
 * A foreign-session end replaces it, so nothing admitted earlier can
 * dispatch, publish, return a token or clear the account shown since.
 */
let refreshAdmission: object = {};

/** A snapshot of this document's refresh generation; see `captureRefreshGeneration`. */
export type RefreshGeneration = object;

/**
 * Set by a foreign-session end until a capture sees the barrier lowered, so
 * the barrier is read only in a document where one was raised.
 */
let endedForeignSession = false;

/**
 * Captured once by every consumer of `refreshAccessTokenOnce` at the entry of
 * its operation, before its first await or send (#2179 F2). The consumer
 * checks it before each deferred authenticated send, before a 401 admits a
 * refresh, and again as the first step of the continuation that receives the
 * refresh result, before it uses the token, resends or clears auth: work in
 * flight across a foreign-session end (and a later sign-in) then neither
 * replays under the new account's token nor clears it.
 *
 * A snapshot taken while the foreign-session barrier stands is a fresh object
 * that never matches: that work predates the reopening of admission, so it
 * stays inadmissible after a deliberate sign-in lowers the barrier. The
 * request itself (a sign-in or a public probe) is not affected.
 */
export function captureRefreshGeneration(): RefreshGeneration {
  if (endedForeignSession) {
    if (isSessionBarrierUp()) return {};
    endedForeignSession = false;
  }
  return refreshAdmission;
}

export function isCurrentRefreshGeneration(generation: RefreshGeneration): boolean {
  return generation === refreshAdmission;
}

/** Rejects work of an earlier generation with `RefreshInvalidatedError`. */
export function assertRefreshGeneration(generation: RefreshGeneration): void {
  if (generation !== refreshAdmission) throw new RefreshInvalidatedError();
}

/** Pauses before the second and third attempt after a retry-safe busy 503. */
const REFRESH_RETRY_DELAYS_MS = [1_000, 3_000];

/** The `code` of a JSON error body, read once; null when there is none. */
async function errorCodeOf(res: Response): Promise<string | null> {
  const body: unknown = await res.json().catch(() => null);
  return typeof body === 'object' && body !== null && 'code' in body && typeof body.code === 'string'
    ? body.code
    : null;
}

/**
 * A 503 whose body carries the backend's own `code`, as opposed to a proxy's
 * 503. `refresh_busy` promises a rollback, so a retry is safe;
 * `logout_busy` only says sign-out is not confirmed and the cookie was kept.
 */
async function isMarkedBusy(res: Response, code: string): Promise<boolean> {
  return res.status === 503 && (await errorCodeOf(res)) === code;
}

const REFRESH_BUSY = Symbol('refresh busy');

/**
 * One `POST /auth/refresh`. Resolves the new access token, `null` when the
 * session is gone (401/403 and other non-transient 4xx), or REFRESH_BUSY for
 * the backend's retry-safe busy 503. Rejects with RefreshUnavailableError for
 * every other indeterminate failure without retrying: after a network error,
 * proxy 5xx or unusable success body the rotation may already have committed,
 * and presenting the consumed cookie again would be treated as token reuse.
 *
 * A 409 `client_reload_required` (#1881) is the one determinate refusal that
 * is NOT "session gone": the backend answers it in `onRequest`, before any
 * rotation, because this bundle did not identify itself as policy-aware (a
 * header-stripping proxy, or a tab that outlived a deployment). The cookie is
 * intact and a reloaded page refreshes fine, so this rejects like an
 * unavailable refresh — auth state and drafts kept, no replay until a new
 * auth state or an explicit reload — with the distinct reload message rather
 * than clearing the session into a generic login failure.
 */
async function refreshAttempt(admission: object): Promise<string | null | typeof REFRESH_BUSY> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/auth/refresh`, {
      method: 'POST',
      headers: withClientProtocol(),
      credentials: 'include',
    });
  } catch {
    throw new RefreshUnavailableError();
  }
  if (res.ok) {
    const body: unknown = await res.json().catch(() => {
      throw new RefreshUnavailableError();
    });
    const parsed = AuthResponseSchema.safeParse(body);
    if (!parsed.success || !parsed.data.accessToken.trim()) {
      throw new RefreshUnavailableError();
    }
    // Validate everything before setAuth persists or broadcasts the session.
    const { accessToken, user } = parsed.data;
    // Work admitted before a foreign-session end publishes nothing (#2179).
    assertRefreshGeneration(admission);
    useAuthStore.getState().setAuth(accessToken, user);
    return accessToken;
  }
  if (await isMarkedBusy(res, REFRESH_BUSY_CODE)) return REFRESH_BUSY;
  if (res.status === 409 && isClientReloadRequired(await res.json().catch(() => null))) {
    throw new RefreshUnavailableError(false, CLIENT_RELOAD_REQUIRED_MESSAGE);
  }
  if (res.status >= 500 || res.status === 408 || res.status === 429) throw new RefreshUnavailableError();
  return null;
}

/**
 * Deduplicates concurrent refresh calls. When multiple requests get 401
 * simultaneously (e.g. page load with expired token), only the first
 * triggers an actual refresh; all others await the same promise.
 *
 * Each attempt runs under the browser-wide auth-cookie lock, so tabs sharing
 * the HttpOnly refresh cookie never present it concurrently — the backend
 * treats refresh tokens as single-use and revokes the whole family when one
 * is presented twice. On every acquisition a tab first adopts a token another
 * tab broadcast (auth-store BroadcastChannel) since this refresh began,
 * instead of rotating again; without a broadcast it rotates the
 * already-updated cookie in turn. After the backend's retry-safe busy 503 the
 * lock is released for the backoff, so other tabs (and logout) are not held
 * up and a sibling's successful refresh is adopted on the next attempt.
 *
 * Resolves `null` only when the session is gone (callers then clear auth);
 * rejects with RefreshUnavailableError when the refresh did not complete, in
 * which case callers must keep the session. Work a foreign-session end
 * invalidated rejects with RefreshInvalidatedError instead (#2179 F2).
 */
let pendingRefresh: Promise<string | null> | null = null;
let unavailableRefresh: {
  state: object;
  error: RefreshUnavailableError;
} | null = null;

async function refreshWithBackoff(observedToken: string | null, admission: object): Promise<string | null> {
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await withAuthCookieLock(async () => {
      assertRefreshGeneration(admission);
      const current = useAuthStore.getState().accessToken;
      if (current && current !== observedToken && !isTokenExpired(current)) return current;
      return refreshAttempt(admission);
    });
    // Obsolete work returns neither a token nor `null` (session gone).
    assertRefreshGeneration(admission);
    if (outcome !== REFRESH_BUSY) return outcome;
    const delay = REFRESH_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) throw new RefreshUnavailableError(true);
    const pause = Promise.withResolvers<void>();
    setTimeout(pause.resolve, delay);
    await pause.promise;
  }
}

export function refreshAccessTokenOnce(): Promise<string | null> {
  // A foreign-session end admits no automatic refresh until a deliberate
  // sign-in in this document (#2179 F2).
  if (isSessionBarrierUp()) return Promise.reject(new RefreshInvalidatedError());
  const state = useAuthStore.getState();
  // Retries, polling, focus refetches and reconnects all share this fence.
  // A new auth state (login, logout or sibling token adoption) releases it;
  // elapsed time and a new caller do not prove the cookie is safe to replay.
  if (unavailableRefresh?.state === state) return Promise.reject(unavailableRefresh.error);
  unavailableRefresh = null;
  if (!pendingRefresh) {
    const admission = refreshAdmission;
    const flight: Promise<string | null> = refreshWithBackoff(state.accessToken, admission).catch((error: unknown) => {
      // Invalidated work rejects as such and never installs its fence.
      if (admission !== refreshAdmission) throw new RefreshInvalidatedError();
      // An old flight must not fence a newer session/token adopted meanwhile.
      if (error instanceof RefreshUnavailableError && !error.retrySafe &&
          useAuthStore.getState() === state) {
        unavailableRefresh = { state, error };
      }
      throw error;
    }).finally(() => {
      // Only this flight's own slot: never release a newer flight.
      if (pendingRefresh === flight) pendingRefresh = null;
    });
    pendingRefresh = flight;
  }
  return pendingRefresh;
}

/**
 * Foreign-session end (#2179 F1), in one synchronous block: invalidate this
 * document's outstanding refresh work and enter the barrier, then clear the
 * in-memory session. It publishes no auth or logout effect.
 */
function endForeignSession(): void {
  refreshAdmission = {};
  endedForeignSession = true;
  pendingRefresh = null;
  endSessionLocally();
}

/**
 * Decode a JWT's `exp` claim (client-readable; signature not verified — the
 * backend validates tokens) and report whether it is expired or within a small
 * skew window of expiring. Returns false for non-JWT / malformed tokens so the
 * caller falls back to the reactive 401 path.
 */
function isTokenExpired(token: string): boolean {
  try {
    const payload = token.split('.')[1];
    if (!payload) return false;
    const { exp } = JSON.parse(
      atob(payload.replace(/-/g, '+').replace(/_/g, '/')),
    ) as { exp?: number };
    if (typeof exp !== 'number') return false;
    // Refresh 5s early so a request doesn't expire in flight.
    return Date.now() >= exp * 1000 - 5000;
  } catch {
    return false;
  }
}

export async function apiFetch<T = unknown>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  let { accessToken } = useAuthStore.getState();
  // Taken before the first send: a 401 that arrives after a foreign-session
  // end (and perhaps a new sign-in) admits no refresh, resend or clear.
  const generation = captureRefreshGeneration();

  // Proactive refresh: if the in-memory token is already expired, refresh once
  // (deduped via refreshAccessTokenOnce) BEFORE firing so a burst of concurrent
  // queries on session resume doesn't each round-trip to a guaranteed 401 (the
  // "401 storm"). The reactive 401 handler below stays as a fallback for
  // server-side revocation / clock skew.
  if (accessToken && isTokenExpired(accessToken)) {
    accessToken = await refreshAccessTokenOnce();
    // Same continuation as the clear below and the send that uses the token.
    assertRefreshGeneration(generation);
    if (!accessToken) {
      useAuthStore.getState().clearAuth();
      throw new ApiError(401, 'Session expired');
    }
  }

  // Every SPA request identifies itself as policy-aware (#1881); the backend
  // reads the marker only on the session-issuing routes, which includes the
  // `/auth/login` and `/auth/register` calls that come through here.
  const headers = withClientProtocol(options.headers);
  if (accessToken) {
    headers.set('Authorization', `Bearer ${accessToken}`);
  }
  const isBinaryOrFormBody =
    (typeof FormData !== 'undefined' && options.body instanceof FormData)
    || (typeof Blob !== 'undefined' && options.body instanceof Blob)
    || (typeof URLSearchParams !== 'undefined' && options.body instanceof URLSearchParams);
  if (options.body && !isBinaryOrFormBody && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const request = () => fetch(`${API_BASE}${path}`, { ...options, headers, credentials: 'include' });
  // Login/registration responses replace the refresh cookie. Send them under
  // the auth-cookie lock so a refresh in another tab cannot present the
  // previous cookie concurrently and overwrite the new session's cookie with
  // a successor of the old one.
  const isCredentialAuthRoute = path === '/auth/login' || path === '/auth/register';
  const send = isCredentialAuthRoute
    ? () => withAuthCookieLock(request)
    : request;

  let res = await send();

  // Reactive token refresh on 401 (covers both expired tokens and
  // page-reload where accessToken was cleared from memory but
  // the httpOnly refresh cookie is still present). Never refresh on
  // credential-submitting auth routes where 401 means invalid credentials.
  if (res.status === 401 && !isCredentialAuthRoute) {
    assertRefreshGeneration(generation);
    const newToken = await refreshAccessTokenOnce();
    // Same continuation as the resend or the clear.
    assertRefreshGeneration(generation);
    if (newToken) {
      headers.set('Authorization', `Bearer ${newToken}`);
      res = await send();
    } else {
      useAuthStore.getState().clearAuth();
      throw new ApiError(401, 'Session expired');
    }
  }

  if (!res.ok) {
    const raw = (await res.json().catch(() => null)) as {
      message?: unknown;
      error?: unknown;
      code?: unknown;
      remoteVersion?: unknown;
      localVersion?: unknown;
      reason?: unknown;
    } | null;
    const error = new ApiError(
      res.status,
      messageFromErrorBody(raw, res),
      typeof raw?.code === 'string' ? raw.code : undefined,
      typeof raw?.remoteVersion === 'number' ? raw.remoteVersion : undefined,
      typeof raw?.localVersion === 'number' ? raw.localVersion : undefined,
      typeof raw?.reason === 'string' ? raw.reason : undefined,
    );
    // #283: the article-AI-policy refusals are typed bodies (`{error:
    // 'ai_policy_denied', pageIds}`, `{error: 'ai_policy_conflict', reason,
    // pageIds}`, `{error: 'ai_policy_label_conflict', policies}`) that a
    // caller parses with the contract schemas. Carried verbatim; never
    // interpreted here.
    error.body = raw;
    throw error;
  }

  const contentType = res.headers.get('content-type') ?? '';
  try {
    if (contentType.includes('application/octet-stream') && !isBodyless(res.status)) {
      return (await res.blob()) as T;
    }
    if (contentType.includes('application/json') && !isBodyless(res.status)) {
      return (await res.json()) as T;
    }
  } catch {
    // Headers already confirmed this HTTP status. Preserve it for every body
    // decoder: a broken successful response is not a pre-response transport
    // failure, and a page PUT may already have committed (#2175).
    throw new ApiError(
      res.status,
      `The server returned an empty or malformed response (HTTP ${res.status}). Please try again.`,
    );
  }
  return undefined as T;
}

/** Authenticated binary GET for same-origin client-model assets (#1418). */
export async function apiFetchBlob(path: string, options: RequestInit = {}): Promise<Blob> {
  const blob = await apiFetch<Blob | undefined>(path, options);
  if (blob instanceof Blob) return blob;
  throw new ApiError(500, 'Expected binary asset');
}

/** Statuses that carry no body at all, so there is nothing to parse. */
function isBodyless(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

/**
 * The message a failed response leaves the user holding.
 *
 * A JSON body with a `message` is this app's error contract — surface it
 * verbatim, because it was written to be read. Everything else is a response
 * the app never composed: an HTML error page from the nginx edge, an empty
 * body, a gateway failure. Those used to collapse to `res.statusText` — which
 * names the *proxy's* rule rather than the app's, and is an empty string over
 * HTTP/2, where it slipped past `??` and produced a toast with no text at all
 * — or to a bare `'Request failed'` that took a full code audit to trace to a
 * branch. Both now carry the status code (#1178).
 */
function messageFromErrorBody(
  body: { message?: unknown; error?: unknown } | null,
  res: Response,
): string {
  if (typeof body?.message === 'string' && body.message.trim()) return body.message;
  // Several admin routes answer `{error: <human text>}` (the shadow-migration
  // refusals, provider guards, probe 404s). Surface that text rather than a
  // bare status line — but only when it reads as prose; a single-token error
  // NAME ('InternalServerError') is not a message (#1116 review r3).
  if (typeof body?.error === 'string' && body.error.trim() && /\s/.test(body.error.trim())) {
    // Keep naming the status — the pre-existing contract for message-less
    // bodies — while surfacing the refusal text.
    return `${body.error.trim()} (HTTP ${res.status})`;
  }

  const reason = res.statusText.trim();
  return reason ? `${reason} (HTTP ${res.status})` : `Request failed (HTTP ${res.status})`;
}

/** What a sign-out attempt did. */
export type LogoutOutcome =
  /** Signed out of the account that asked (or the backend call failed); local state cleared. */
  | 'signed_out'
  /** The tab shows another account now; nothing was sent or cleared for it. */
  | 'account_changed'
  /**
   * Another account holds the browser's session (the server refused with
   * `logout_account_mismatch`, or the persisted session names another
   * account): this tab ended its own session without publishing anything
   * (#2179). The account's drafts and recent searches stay in its own scope.
   */
  | 'signed_out_locally';

const ACCOUNT_CHANGED = Symbol('account changed');

/**
 * Call the backend logout endpoint to revoke tokens and clear the refresh cookie,
 * then clear frontend auth state. Frontend state is cleared even if the backend
 * call fails (e.g. network error, proxy error or expired token), except on the
 * backend's marked `logout_busy` 503: sign-out is not confirmed (a deadline
 * revoked nothing; a connection lost at COMMIT may have revoked the session)
 * and the server kept the cookie, so the session stays and this rejects with
 * an ApiError the caller shows, leaving a retry possible. That is the only
 * rejection.
 *
 * The attempt acts only while this tab still shows `expectedUserId`, the
 * account that asked for it (#2154; defaults to the account shown when
 * called). It compares inside the cookie lock before sending, so the bearer
 * token it sends is the one read then, and again after the response body is
 * parsed, with no `await` between that comparison and the cleanup or the
 * rejection. If the account changed, it sends or clears nothing for the
 * account now shown and resolves `account_changed`.
 *
 * The request names that account (#2179): a JSON body
 * `{ expectedUserId }`, so the server refuses with 409
 * `logout_account_mismatch`, and changes nothing, when the bearer or the
 * refresh cookie presented belongs to another account. Without an account
 * the request is the unbound one of old. One request, never a second unbound
 * one, no refresh and no replay. On that refusal, or when the persisted
 * session positively names another account, the tab ends only its own
 * session (`signed_out_locally`): no blob write, no logout broadcast, no
 * draft epoch, nothing discarded, and no automatic refresh until a deliberate
 * sign-in in this tab. A reload boots from the persisted session as before.
 *
 * A completed sign-out also discards the user's local editor drafts and
 * command-palette recent searches, so the next account in this browser cannot
 * be offered them. Other session loss (plain `clearAuth()`) keeps them for the
 * same user's next sign-in.
 */
export async function logoutApi(
  expectedUserId: string | null = useAuthStore.getState().user?.id ?? null,
): Promise<LogoutOutcome> {
  let res: Response | typeof ACCOUNT_CHANGED | null = null;
  try {
    // Logout clears the refresh cookie; keep it from overlapping another
    // tab's refresh of the same cookie.
    res = await withAuthCookieLock(async () => {
      const { accessToken, user } = useAuthStore.getState();
      if ((user?.id ?? null) !== expectedUserId) return ACCOUNT_CHANGED;
      return fetch(`${API_BASE}/auth/logout`, {
        method: 'POST',
        headers: withClientProtocol({
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
          ...(expectedUserId === null ? {} : { 'Content-Type': 'application/json' }),
        }),
        credentials: 'include',
        ...(expectedUserId === null ? {} : { body: JSON.stringify({ expectedUserId } satisfies LogoutRequest) }),
      });
    });
  } catch {
    // Best effort — always clear frontend state below
  }
  if (res === ACCOUNT_CHANGED) return 'account_changed';
  // The body is read once, and only for the two marked refusals.
  const code = res !== null && (res.status === 503 || res.status === 409) ? await errorCodeOf(res) : null;
  // Synchronous from here on: no other account can arrive between this
  // comparison and the cleanup or the rejection.
  if ((useAuthStore.getState().user?.id ?? null) !== expectedUserId) return 'account_changed';
  if (res?.status === 503 && code === LOGOUT_BUSY_CODE) {
    throw new ApiError(503, 'Sign-out did not complete. Please try again.', LOGOUT_BUSY_CODE);
  }
  const persistedUserId = readPersistedSignedInUserId();
  if ((res?.status === 409 && code === LOGOUT_ACCOUNT_MISMATCH_CODE)
    || (persistedUserId !== null && persistedUserId !== expectedUserId)) {
    endForeignSession();
    return 'signed_out_locally';
  }
  discardDraftsOnSignOut(expectedUserId);
  discardRecentSearchesOnSignOut(expectedUserId);
  useAuthStore.getState().clearAuth();
  return 'signed_out';
}
