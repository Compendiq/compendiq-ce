import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useArticleActions } from './use-article-actions';

const mockApiFetch = vi.fn();
vi.mock('../lib/api', () => ({ apiFetch: (...args: unknown[]) => mockApiFetch(...args) }));
vi.mock('./use-permission', () => ({ usePermission: () => ({ allowed: false }) }));
vi.mock('./use-pages', () => ({ useResyncPage: () => ({ mutate: vi.fn(), isPending: false }) }));
vi.mock('./use-standalone', () => ({ useExportPdf: () => ({ mutateAsync: vi.fn(), isPending: false }) }));

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
let client: QueryClient;

const AUTO_TAG_PATH = '/llm/usecase-default?usecase=auto_tag&unassigned=empty';

describe('useArticleActions auto-tag availability (#2133)', () => {
  beforeEach(() => {
    mockApiFetch.mockReset();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  it('is visible while loading and stays visible for an assigned use case', async () => {
    mockApiFetch.mockResolvedValue({
      usecase: 'auto_tag',
      providerId: '11111111-1111-4111-8111-111111111111',
      providerName: 'Local',
      model: 'llama3',
      vision: null,
    });
    const { result } = renderHook(() => useArticleActions('1', 'T'), { wrapper });
    expect(result.current.aiAutoTagAvailable).toBe(true);
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledWith(AUTO_TAG_PATH));
    await new Promise((r) => setTimeout(r, 20));
    expect(result.current.aiAutoTagAvailable).toBe(true);
  });

  it.each([
    ['a null tuple', () => Promise.resolve({ usecase: 'auto_tag', providerId: null, providerName: null, model: null, vision: null })],
    ['a 404 (older backend)', async () => { throw Object.assign(new Error('Not found'), { statusCode: 404 }); }],
    ['a 503', async () => { throw Object.assign(new Error('Unavailable'), { statusCode: 503 }); }],
  ])('hides auto-tag for %s', async (_n, answer) => {
    mockApiFetch.mockImplementation(answer);
    const { result } = renderHook(() => useArticleActions('1', 'T'), { wrapper });
    await waitFor(() => expect(result.current.aiAutoTagAvailable).toBe(false));
  });
});
