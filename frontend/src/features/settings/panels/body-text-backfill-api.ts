import { useQuery } from '@tanstack/react-query';
import {
  BodyTextBackfillPassRefusedSchema,
  BodyTextBackfillPassStartedSchema,
  type BodyTextBackfillPagesResponse,
  type BodyTextBackfillReason,
  type BodyTextBackfillStatus,
} from '@compendiq/contracts';
import { ApiError, apiFetch } from '../../../shared/lib/api';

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
 * `POST /api/admin/body-text-backfill/pass`, exactly once: the caller never
 * repeats it on any answer (a second POST could claim a second pass).
 */
export async function requestBodyTextBackfillPass(): Promise<BackfillPassAnswer> {
  try {
    const body = await apiFetch<unknown>('/admin/body-text-backfill/pass', { method: 'POST' });
    const started = BodyTextBackfillPassStartedSchema.safeParse(body);
    if (started.success) return { kind: 'started', pass: started.data.pass };
    return { kind: 'error', message: 'The answer to the request could not be read. Check the status.' };
  } catch (err) {
    if (err instanceof ApiError) {
      const refusal = BodyTextBackfillPassRefusedSchema.safeParse(err.body);
      if (refusal.success) {
        return refusal.data.code === 'pass_unknown'
          ? { kind: 'unknown', reason: refusal.data.reason }
          : { kind: 'not_started', reason: refusal.data.reason };
      }
    }
    return { kind: 'error', message: err instanceof Error ? err.message : 'The request failed.' };
  }
}
