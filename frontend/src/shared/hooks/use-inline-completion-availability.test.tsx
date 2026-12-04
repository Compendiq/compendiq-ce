import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useInlineCompletionAvailability } from './use-inline-completion-availability';

const fetchMock = vi.fn();

function wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {children}
    </QueryClientProvider>
  );
}

describe('useInlineCompletionAvailability (#1417)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('reports true for an assigned use case', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      usecase: 'inline_completion',
      providerId: '11111111-1111-4111-8111-111111111111',
      providerName: 'Local',
      model: 'fim',
      vision: null,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    const { result } = renderHook(() => useInlineCompletionAvailability(), { wrapper });
    await waitFor(() => expect(result.current.data).toBe(true));
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/llm/usecase-default?usecase=inline_completion&unassigned=empty');
  });

  it('reports false, not an error, for the null tuple of an unassigned use case', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      usecase: 'inline_completion', providerId: null, providerName: null, model: null, vision: null,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    const { result } = renderHook(() => useInlineCompletionAvailability(), { wrapper });
    await waitFor(() => expect(result.current.data).toBe(false));
    expect(result.current.isError).toBe(false);
  });

  it('keeps a 503 (resolver failure) an error rather than reading it as dormant', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'unavailable' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    }));
    const { result } = renderHook(() => useInlineCompletionAvailability(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
  });

  it.each([403, 404])('treats HTTP %s as dormant, not an error', async (status) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ message: 'not available' }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }));
    const { result } = renderHook(() => useInlineCompletionAvailability(), { wrapper });
    await waitFor(() => expect(result.current.data).toBe(false));
    expect(result.current.isError).toBe(false);
  });
});
