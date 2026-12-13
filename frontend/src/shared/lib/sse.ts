import { useAuthStore } from '../../stores/auth-store';
import { ApiError, assertRefreshGeneration, captureRefreshGeneration, refreshAccessTokenOnce } from './api';

/**
 * Stream SSE events from a POST endpoint.
 * Yields parsed data objects from each SSE line.
 *
 * Pass an AbortSignal to cancel the stream on unmount/navigation.
 */
export async function* streamSSE<T = { content: string; done: boolean }>(
  path: string,
  body: unknown,
  signal?: AbortSignal,
): AsyncGenerator<T> {
  const doFetch = (token: string | null) =>
    fetch(`/api${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      credentials: 'include',
      body: JSON.stringify(body),
      signal,
    });

  const { accessToken } = useAuthStore.getState();
  // Checked before a 401 admits a refresh and again before the resend or clear (#2179).
  const generation = captureRefreshGeneration();
  let res = await doFetch(accessToken);

  // Reactive token refresh on 401 — mirrors apiFetch. The access token may have
  // expired (missed proactive refresh, backgrounded tab, transient failure);
  // refresh via the httpOnly cookie and re-issue the POST once. Safe to retry
  // because nothing has been yielded from the stream yet.
  if (res.status === 401) {
    assertRefreshGeneration(generation);
    const newToken = await refreshAccessTokenOnce();
    assertRefreshGeneration(generation);
    if (newToken) {
      res = await doFetch(newToken);
    } else {
      useAuthStore.getState().clearAuth();
    }
  }

  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({ message: res.statusText }));
    // ApiError (extends Error) keeps the HTTP status so callers can branch on
    // it — e.g. runStream renders a permission explanation for 403 responses.
    throw new ApiError(res.status, errorBody.message ?? errorBody.error ?? `SSE request failed: ${res.status}`,
      typeof errorBody.code === 'string' ? errorBody.code : typeof errorBody.error === 'string' ? errorBody.error : undefined);
  }

  const reader = res.body?.getReader();
  if (!reader) throw new Error('No response body');

  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      if (line.startsWith('data: ')) {
        try {
          yield JSON.parse(line.slice(6)) as T;
        } catch {
          // Skip malformed JSON
        }
      }
    }
  }
}
