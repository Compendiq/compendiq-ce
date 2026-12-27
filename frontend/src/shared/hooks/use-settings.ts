import { QueryObserver, queryOptions, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  OnboardingStatePatchSchema,
  SettingsResponseSchema,
  type OnboardingStatePatch,
  type SettingsResponse,
} from '@compendiq/contracts';
import { apiFetch } from '../lib/api';

const settingsQuery = queryOptions({
  queryKey: ['settings'],
  queryFn: ({ signal }) => apiFetch<SettingsResponse>('/settings', { signal }),
  staleTime: 5 * 60 * 1000, // 5 minutes
});

export function useSettings() {
  return useQuery(settingsQuery);
}

// Never use defaulted flags as evidence of a successful write. Older servers
// without the integration switch still have the connected five-step list.
const guideSettings = SettingsResponseSchema.extend({
  confluenceEnabled: SettingsResponseSchema.shape.confluenceEnabled.default(true),
  onboardingState: OnboardingStatePatchSchema.required(),
});

/** A guide operation needs a new read, even on routes with no settings observer. */
export async function reconcileGuide(
  client: QueryClient,
  origin: AbortSignal,
  patch?: OnboardingStatePatch,
): Promise<SettingsResponse> {
  origin.throwIfAborted();
  const previous = client.getQueryData<SettingsResponse>(['settings'])?.onboardingState;
  if (patch) {
    await apiFetch('/settings', {
      method: 'PUT', body: JSON.stringify({ onboardingState: patch }), signal: origin,
    });
    origin.throwIfAborted();
  }

  // Cancel synchronously, without yielding a window for another pre-write
  // request to become the fetchQuery promise. Never invalidate result queries.
  void client.cancelQueries({ queryKey: ['settings'], exact: true });
  const confirmation = client.fetchQuery({
    queryKey: settingsQuery.queryKey,
    networkMode: 'always',
    staleTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const lifetime = AbortSignal.any([signal, origin]);
      lifetime.throwIfAborted();
      const raw = await apiFetch('/settings', { signal: lifetime });
      lifetime.throwIfAborted();
      const settings = guideSettings.parse(raw);
      const state = settings.onboardingState;
      if (
        (patch && Object.entries(patch).some(([key, value]) => state[key as keyof typeof state] !== value))
        || (previous?.completedAt && previous.completedAt !== state.completedAt)
        || (previous?.firstAiQueryMade && !state.firstAiQueryMade)
        || (previous?.pageCreatedOrEdited && !state.pageCreatedOrEdited)
        || (previous?.shortcutsModalViewed && !state.shortcutsModalViewed)
      ) throw new Error('Guide update not confirmed');
      return settings;
    },
  });

  // fetchQuery keeps its queryFn for subsequent invalidations, even an
  // account-switch reset. Restore ordinary options immediately after dispatch
  // and keep the read observed if the initiating route unmounts mid-flight.
  const observer = new QueryObserver(client, { ...settingsQuery, enabled: false });
  const unsubscribe = observer.subscribe(() => {});
  try {
    return await confirmation;
  } finally {
    unsubscribe();
  }
}

/**
 * Shared `PUT /settings` mutation used by the settings panels.
 *
 * Saving Confluence credentials — or flipping the integration itself off or
 * on (#1623) — also invalidates the cached page-versions queries: their
 * `backfillStatus` hint (`skipped_no_credentials`, `skipped_confluence_off`)
 * is cached for 5 minutes, so without this a user who just added a PAT or
 * re-enabled the integration would reopen the version-history dialog and
 * still be told version history is unavailable (#763 follow-up).
 */
export function useUpdateSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiFetch('/settings', { method: 'PUT', body: JSON.stringify(body) }),
    onSuccess: (_data, body) => {
      queryClient.invalidateQueries({ queryKey: ['settings'] });
      if ('confluenceUrl' in body || 'confluencePat' in body || 'confluenceEnabled' in body) {
        // ['pages', <id>, 'versions'] (list) and ['pages', <id>, 'versions', n]
        // (detail) — both depend on the viewer's Confluence integration state.
        queryClient.invalidateQueries({
          predicate: (q) => q.queryKey[0] === 'pages' && q.queryKey[2] === 'versions',
        });
      }
      toast.success('Settings saved');
    },
    onError: (err: Error) => toast.error(err.message),
  });
}
