import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { toast } from 'sonner';
import { AiProvider, useAiContext } from '../AiContext';
import { DiagramPreview } from './DiagramMode';
import { pageEditBaseState } from '../../../shared/hooks/use-pages';
import { useAuthStore } from '../../../stores/auth-store';
import { useArticleViewStore } from '../../../stores/article-view-store';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const BASE = { contentRevision: '20', contentDigest: 'a'.repeat(64) };
const CONFLICT = 'Page has been modified since you loaded it. Please refresh and try again.';
const PAGE = { id: '42', title: 'Article', bodyHtml: '<p>Original</p>', bodyText: 'Original', version: 2, editBase: BASE };

// Only diagram generation is outside this response-level test: the provider,
// page query, writer, cache and apiFetch response decoder are all real.
function PreparedDiagram() {
  const { setDiagramCode } = useAiContext();
  return <button onClick={() => setDiagramCode('graph TD; A-->B;')}>Prepare diagram</button>;
}

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.getState().setAuth('test-token', { id: '1', username: 'author', role: 'user' });
  useArticleViewStore.getState().setEditing(false);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAuthStore.getState().clearAuth();
});

function mount(failure: 'malformed JSON' | 'failed body read' | 'failed octet-stream body read' | '409' | 'confluence_modified') {
  let page = PAGE;
  let failReads = false;
  const puts: Array<{ title: string; bodyHtml: string; version: number; editBase: typeof BASE }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === '/api/pages/42' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as (typeof puts)[number];
      puts.push(body);
      if (failure === '409' || failure === 'confluence_modified') {
        return json({ message: CONFLICT, ...(failure === 'confluence_modified' ? { code: failure } : {}) }, 409);
      }
      // The PUT committed. Lose only its successful HTTP response body.
      page = { ...page, ...body, version: page.version + 1, editBase: { contentRevision: '21', contentDigest: 'b'.repeat(64) } };
      if (puts.length > 1) return json({ version: page.version, editBase: page.editBase });
      failReads = true;
      if (failure === 'malformed JSON') {
        return new Response('{"version":', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('Body connection lost')); },
      }), { status: 200, headers: { 'content-type': failure === 'failed octet-stream body read'
        ? 'application/octet-stream' : 'application/json' } });
    }
    if (path === '/api/pages/42') {
      if (failReads) throw new TypeError('Detail unavailable');
      return json(page);
    }
    if (path.startsWith('/api/llm/conversations')) return json([]);
    if (path.startsWith('/api/llm/usecase-default')) {
      return json({ usecase: 'chat', providerId: null, providerName: null, model: null, vision: null });
    }
    if (path === '/api/settings') return json({ llmProvider: 'ollama', ollamaModel: 'llama3' });
    return json({});
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/pages/42']}>
        <AiProvider>
          <PreparedDiagram />
          <DiagramPreview />
        </AiProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Prepare diagram' }));
  return { client, puts, allowReads: () => { failReads = false; }, stored: () => page };
}

describe('DiagramPreview successful response confirmation (#2175)', () => {
  it.each(['malformed JSON', 'failed body read', 'failed octet-stream body read'] as const)(
    'keeps the diagram and sends no second PUT after a committed 200 with %s until a detail reseeds it',
    async (failure) => {
      const { client, puts, allowReads, stored } = mount(failure);
      fireEvent.click(await screen.findByRole('button', { name: 'Use in page' }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
        'The server did not confirm which version was saved. Reload the page before saving again.',
      ));
      await waitFor(() => expect(client.getQueryState(['pages', '42'])?.status).toBe('error'));
      expect(stored().version).toBe(3);
      expect(stored().bodyHtml).toContain('graph TD; A--&gt;B;');
      expect(pageEditBaseState(client.getQueryData<object>(['pages', '42'])!)).toEqual({ status: 'unconfirmed' });
      expect(toast.success).not.toHaveBeenCalled();

      const insert = screen.getByRole('button', { name: 'Use in page' });
      await waitFor(() => expect(insert).toBeEnabled());
      fireEvent.click(insert);
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CONFLICT));
      expect(puts).toHaveLength(1);
      expect(insert).toBeInTheDocument();

      allowReads();
      await act(() => client.refetchQueries({ queryKey: ['pages', '42'] }));
      await waitFor(() => expect(pageEditBaseState(client.getQueryData<object>(['pages', '42'])!).status).toBe('protected'));
      fireEvent.click(insert);
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Diagram inserted into page'));
      expect(puts).toHaveLength(2);
      expect(puts[1]).toMatchObject({ version: 3, editBase: { contentRevision: '21', contentDigest: 'b'.repeat(64) } });
    },
  );

  it.each(['409', 'confluence_modified'] as const)('does not reclassify a real %s rejection', async (failure) => {
    const { puts } = mount(failure);
    fireEvent.click(await screen.findByRole('button', { name: 'Use in page' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CONFLICT));
    const insert = screen.getByRole('button', { name: 'Use in page' });
    await waitFor(() => expect(insert).toBeEnabled());
    fireEvent.click(insert);
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toMatchObject({ version: 2, editBase: BASE });
    expect(toast.success).not.toHaveBeenCalled();
  });
});
