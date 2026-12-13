import { useQuery } from '@tanstack/react-query';
import {
  BodyTextBackfillPassRefusedSchema,
  BodyTextBackfillPassStartedSchema,
  SettingsResponseSchema,
  bodyTextBackfillPassRefusedStatus,
  type BodyTextBackfillPagesResponse,
  type BodyTextBackfillReason,
  type BodyTextBackfillStatus,
} from '@compendiq/contracts';
import { apiFetch } from '../../../shared/lib/api';
import { withClientProtocol } from '../../../shared/lib/client-protocol';
import { useAuthStore } from '../../../stores/auth-store';

/**
 * Reads and the one write of the "Search text repair" panel (#2115, #2116).
 *
 * Status is a query: it is the only thing the panel polls. The page list is
 * deliberately NOT a query: it is fetched only on the reader's own action and
 * no response is ever cached or brought back (design B §4.4 item 5), so it is
 * a plain function the panel sequences itself.
 */

export const BODY_TEXT_BACKFILL_STATUS_KEY = ['admin', 'body-text-backfill', 'status'] as const;

/** While a pass is running the status is read every 5 s, otherwise every 30 s. */
const POLL_RUNNING_MS = 5_000;
const POLL_IDLE_MS = 30_000;

export function useBodyTextBackfillStatus() {
  return useQuery<BodyTextBackfillStatus>({
    queryKey: BODY_TEXT_BACKFILL_STATUS_KEY,
    queryFn: () => apiFetch<BodyTextBackfillStatus>('/admin/body-text-backfill'),
    retry: false,
    // Not in a background tab (the TanStack default): a hidden panel asks nothing.
    refetchInterval: (query) => (query.state.data?.condition === 'running' ? POLL_RUNNING_MS : POLL_IDLE_MS),
  });
}

export interface BackfillPagesRequest {
  reason: BodyTextBackfillReason | null;
  /** Rows after this page id; `null` asks for the first page. */
  cursor: number | null;
}

/** One list response, whole; the panel never combines two of them. */
export function fetchBodyTextBackfillPages(request: BackfillPagesRequest): Promise<BodyTextBackfillPagesResponse> {
  const params = new URLSearchParams();
  if (request.reason) params.set('reason', request.reason);
  if (request.cursor !== null) params.set('cursor', String(request.cursor));
  const query = params.toString();
  return apiFetch<BodyTextBackfillPagesResponse>(`/admin/body-text-backfill/pages${query ? `?${query}` : ''}`);
}

/**
 * What became of the request's own claim. Everything that is not a typed
 * refusal or the 202 is `error` and is never shown as success.
 */
export type BackfillPassAnswer =
  | { kind: 'started'; pass: number }
  | { kind: 'not_started'; reason: string }
  | { kind: 'unknown'; reason: string }
  | { kind: 'error'; message: string };

/**
 * The authenticated GET the session check sends, and the fields of its
 * answer that prove it came from that endpoint (a sign-in page, an empty 2xx
 * or other JSON does not carry them). The same check as the bulk user
 * import's single dispatch (`BulkUserImportModal`).
 */
const SESSION_CHECK_PATH = '/settings';
const SessionCheckSchema = SettingsResponseSchema.pick({
  hasConfluencePat: true,
  selectedSpaces: true,
  confluenceEnabled: true,
});

const NOT_SENT = 'Your session could not be confirmed, so nothing was sent. Try again.';
const NO_ANSWER = 'The request was sent, but no answer arrived. A pass may have started: check the status before requesting again.';
const SESSION_ENDED = 'Your session ended before the request was accepted. Check the status, then request again.';

/**
 * `POST /api/admin/body-text-backfill/pass`, exactly once: nothing repeats
 * it on any answer (a second POST could claim a second pass).
 *
 * That is why the POST does not go through `apiFetch`, whose 401 handler
 * refreshes the session and sends the request again. Instead an
 * authenticated GET through that helper freshens the session first (it may
 * refresh the token, and may repeat that GET); then the POST is sent once
 * with the bearer of the session as it is at that moment, and its answer is
 * read as it is. A 401 on the POST is an error like any other: the session
 * is left to the next ordinary request.
 */
export async function requestBodyTextBackfillPass(): Promise<BackfillPassAnswer> {
  const accountId = useAuthStore.getState().user?.id;
  let session: unknown;
  try {
    session = await apiFetch(SESSION_CHECK_PATH, { cache: 'no-store', redirect: 'error' });
  } catch {
    session = undefined;
  }
  const live = useAuthStore.getState();
  if (!SessionCheckSchema.safeParse(session).success || !live.accessToken || !accountId || live.user?.id !== accountId) {
    return { kind: 'error', message: NOT_SENT };
  }

  // The one POST. Nothing below sends it again.
  const headers = withClientProtocol();
  headers.set('Authorization', `Bearer ${live.accessToken}`);
  let status: number;
  let body: unknown = null;
  try {
    const res = await fetch('/api/admin/body-text-backfill/pass', {
      method: 'POST', headers, credentials: 'include', redirect: 'error',
    });
    status = res.status;
    const text = await res.text();
    try { body = JSON.parse(text); } catch { body = null; }
  } catch {
    return { kind: 'error', message: NO_ANSWER };
  }

  if (status >= 200 && status < 300) {
    // Only the contract's own 202 is a started pass; no other 2xx is read as one.
    const started = BodyTextBackfillPassStartedSchema.safeParse(body);
    if (status === 202 && started.success) return { kind: 'started', pass: started.data.pass };
    return { kind: 'error', message: 'The answer to the request could not be read. Check the status.' };
  }
  // A refusal is read only under the status the server sends it with: the
  // same body under another status is an answer outside the contract.
  const refusal = BodyTextBackfillPassRefusedSchema.safeParse(body);
  if (refusal.success && status === bodyTextBackfillPassRefusedStatus(refusal.data)) {
    return refusal.data.code === 'pass_unknown'
      ? { kind: 'unknown', reason: refusal.data.reason }
      : { kind: 'not_started', reason: refusal.data.reason };
  }
  if (status === 401) return { kind: 'error', message: SESSION_ENDED };
  // The application's own error body carries a sentence written to be read; anything else does not.
  const message = (body as { message?: unknown } | null)?.message;
  return {
    kind: 'error',
    message: typeof message === 'string' && message.trim() !== ''
      ? message
      : `The request failed (HTTP ${status}). Check the status before requesting again.`,
  };
}
