import { queryOptions, replaceEqualDeep, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { SettingsResponse } from '@compendiq/contracts';
import { apiFetch } from '../lib/api';
import { reconcileSettingsGuide } from '../lib/guide-writer';

const settingsQuery = queryOptions({
  queryKey: ['settings'],
  queryFn: ({ signal }) => apiFetch<SettingsResponse>('/settings', { signal }),
  // Reconcile at commit (not at fetch resolution): a guide save may have
  // completed while the ordinary settings read was in flight.
  structuralSharing: (old, next) => replaceEqualDeep(old, reconcileSettingsGuide(
    old as SettingsResponse | undefined, next as SettingsResponse,
  )),
  staleTime: 5 * 60 * 1000, // 5 minutes
});

export function useSettings() {
  return useQuery(settingsQuery);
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
