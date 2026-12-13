import { useQuery } from '@tanstack/react-query';
import { fetchUsecaseDefault } from '../lib/usecase-default';

/**
 * Assignment availability is separate from the personal enabled preference:
 * an unassigned `inline_completion` use case answers 200 with a null tuple (404 from
 * an older backend) and keeps the editor
 * plugin dormant without probing the provider or showing an error toast.
 */
export function useInlineCompletionAvailability() {
  return useQuery<boolean>({
    queryKey: ['llm', 'usecase-default', 'inline_completion'],
    queryFn: async () => {
      try {
        // `null`: the server says nothing is assigned (200, #2133); a 404 is
        // the same answer from an older backend.
        return (await fetchUsecaseDefault('inline_completion')) !== null;
      } catch (err) {
        // ApiError exposes statusCode; structural reading also survives a
        // cross-realm boundary without weakening the decision to 403/404.
        const status = typeof err === 'object' && err !== null
          ? (err as { statusCode?: unknown }).statusCode
          : undefined;
        if (status === 403 || status === 404) {
          return false;
        }
        throw err;
      }
    },
    retry: false,
    staleTime: 30_000,
  });
}
