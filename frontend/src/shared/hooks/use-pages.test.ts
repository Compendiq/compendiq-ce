import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import {
  usePages,
  usePageTree,
  usePinPage,
  useUnpinPage,
  useResyncPage,
  useReembedPage,
  useRequalityPage,
  useCreatePage,
  useUpdatePage,
  usePage,
  editBaseAfterSave,
  pageEditBaseState,
  type PageDetail,
  type PageEditBaseState,
  type PinnedPage,
} from './use-pages';
import type { PageFilters } from './use-pages';
import { ApiError } from '../lib/api';
import type * as ApiModule from '../lib/api';

import { useAuthStore } from '../../stores/auth-store';
import { useClearCacheOnLogout } from './useClearCacheOnLogout';
import { serveGuide } from '../../guide-test-utils';

// The hoisted mock loads the real module through Vitest so ApiError retains
// its identity while only the request implementation is replaced.
const apiFetchMock = vi.fn();
vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof ApiModule>()),
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

const MOCK_PAGINATED = {
  items: [],
  total: 0,
  page: 1,
  limit: 20,
  totalPages: 0,
};

const MOCK_TREE = {
  items: [],
  total: 0,
};

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children);
  };
}

function createQueryClientAndWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  return { queryClient, wrapper };
}

const mockPinnedPage: PinnedPage = {
  id: 'page-1',
  spaceKey: 'DEV',
  title: 'Test Page',
  author: 'admin',
  lastModifiedAt: '2025-01-01T00:00:00Z',
  excerpt: 'Test excerpt',
  pinnedAt: '2025-06-01T00:00:00Z',
  pinOrder: 1,
};

afterEach(() => {
  vi.restoreAllMocks();
  apiFetchMock.mockReset();
});

describe('usePages', () => {
  it('should fetch pages with query params', async () => {
    apiFetchMock.mockResolvedValue(MOCK_PAGINATED);

    const { result } = renderHook(
      () => usePages({ spaceKey: 'DEV', search: 'test', page: 1, limit: 20 }),
      { wrapper: createWrapper() },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiFetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/pages?'),
    );

    // Verify all query params are included
    const callUrl = apiFetchMock.mock.calls[0][0] as string;
    expect(callUrl).toContain('spaceKey=DEV');
    expect(callUrl).toContain('search=test');
    expect(callUrl).toContain('page=1');
    expect(callUrl).toContain('limit=20');
  });

  it('should produce a stable query key for identical params across re-renders', async () => {
    apiFetchMock.mockResolvedValue(MOCK_PAGINATED);

    const { queryClient, wrapper } = createQueryClientAndWrapper();

    const filters: PageFilters = { spaceKey: 'DEV', search: 'test', page: 1 };

    // Render with the same primitive values but a new object reference each time
    const { result, rerender } = renderHook(
      ({ params }: { params: PageFilters }) => usePages(params),
      { wrapper, initialProps: { params: { ...filters } } },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // Re-render with a new object reference containing the same values
    rerender({ params: { ...filters } });

    // Wait for any potential refetch to settle
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // There should be exactly ONE cache entry for 'pages', not multiple
    const allQueries = queryClient.getQueryCache().findAll({ queryKey: ['pages'] });
    const pagesListQueries = allQueries.filter(
      (q) => q.queryKey.length === 2 && q.queryKey[0] === 'pages',
    );
    expect(pagesListQueries).toHaveLength(1);

    // apiFetch should have been called only once (no duplicate due to key change)
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
  });

  it('should create a new cache entry when params actually change', async () => {
    apiFetchMock.mockResolvedValue(MOCK_PAGINATED);

    const { queryClient, wrapper } = createQueryClientAndWrapper();

    const { result, rerender } = renderHook(
      ({ params }: { params: PageFilters }) => usePages(params),
      { wrapper, initialProps: { params: { spaceKey: 'DEV', page: 1 } } },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // Change to a different spaceKey -- should create a new cache entry
    rerender({ params: { spaceKey: 'OPS', page: 1 } });

    await waitFor(() => {
      const allQueries = queryClient.getQueryCache().findAll({ queryKey: ['pages'] });
      const pagesListQueries = allQueries.filter(
        (q) => q.queryKey.length === 2 && q.queryKey[0] === 'pages',
      );
      expect(pagesListQueries).toHaveLength(2);
    });

    expect(apiFetchMock).toHaveBeenCalledTimes(2);
  });

  it('should handle empty params without errors', async () => {
    apiFetchMock.mockResolvedValue(MOCK_PAGINATED);

    const { result } = renderHook(() => usePages(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const callUrl = apiFetchMock.mock.calls[0][0] as string;
    expect(callUrl).toBe('/pages');
  });

  it('does not fetch when enabled is false (#874 semantic-mode gate)', async () => {
    apiFetchMock.mockResolvedValue(MOCK_PAGINATED);

    const { result } = renderHook(
      () => usePages({ search: 'kubernetes', enabled: false }),
      { wrapper: createWrapper() },
    );

    // A disabled query never leaves the idle fetchStatus and never calls apiFetch.
    await waitFor(() => expect(result.current.fetchStatus).toBe('idle'));
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('fetches normally when enabled defaults to true', async () => {
    apiFetchMock.mockResolvedValue(MOCK_PAGINATED);

    const { result } = renderHook(
      () => usePages({ search: 'kubernetes' }),
      { wrapper: createWrapper() },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiFetchMock).toHaveBeenCalledWith(expect.stringContaining('search=kubernetes'));
  });
});

describe('usePageTree', () => {
  it('should fetch page tree with spaceKey', async () => {
    apiFetchMock.mockResolvedValue(MOCK_TREE);

    const { result } = renderHook(
      () => usePageTree({ spaceKey: 'DEV' }),
      { wrapper: createWrapper() },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const callUrl = apiFetchMock.mock.calls[0][0] as string;
    expect(callUrl).toContain('/pages/tree?spaceKey=DEV');
  });

  it('should produce a stable query key for identical spaceKey across re-renders', async () => {
    apiFetchMock.mockResolvedValue(MOCK_TREE);

    const { queryClient, wrapper } = createQueryClientAndWrapper();

    const { result, rerender } = renderHook(
      ({ params }: { params: { spaceKey?: string } }) => usePageTree(params),
      { wrapper, initialProps: { params: { spaceKey: 'DEV' } } },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // Re-render with new object reference, same spaceKey value
    rerender({ params: { spaceKey: 'DEV' } });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const treeQueries = queryClient.getQueryCache().findAll({ queryKey: ['pages', 'tree'] });
    expect(treeQueries).toHaveLength(1);
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('usePinPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('optimistically adds a page to pinned list on mutate', async () => {
    // apiFetch resolves after a delay to allow us to check optimistic state
    apiFetchMock.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ message: 'Page pinned', pageId: 'page-2' }), 100)),
    );

    const { wrapper, queryClient } = createQueryClientAndWrapper();

    // Seed the pinned pages cache
    queryClient.setQueryData(['pages', 'pinned'], {
      items: [mockPinnedPage],
      total: 1,
    });

    const { result } = renderHook(() => usePinPage(), { wrapper });

    // Trigger the mutation
    act(() => {
      result.current.mutate('page-2');
    });

    // Check optimistic state: the new page should appear immediately, and
    // FIRST — the server returns `ORDER BY pinned_at DESC`, so a new pin is the
    // newest item. Appending it put it last, which since #1130 means it lands
    // past the dashboard's collapsed cut-off: the card the user just pinned
    // would vanish until the refetch moved it to the top.
    await waitFor(() => {
      const data = queryClient.getQueryData<{ items: PinnedPage[]; total: number }>(['pages', 'pinned']);
      expect(data).toBeDefined();
      expect(data!.items).toHaveLength(2);
      expect(data!.items[0].id).toBe('page-2');
      expect(data!.total).toBe(2);
    });
  });

  it('rolls back on error', async () => {
    apiFetchMock.mockRejectedValue(new Error('Server error'));

    const { wrapper, queryClient } = createQueryClientAndWrapper();

    // Seed the pinned pages cache
    queryClient.setQueryData(['pages', 'pinned'], {
      items: [mockPinnedPage],
      total: 1,
    });

    const { result } = renderHook(() => usePinPage(), { wrapper });

    act(() => {
      result.current.mutate('page-2');
    });

    // Wait for the error to propagate and rollback
    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });

    const data = queryClient.getQueryData<{ items: PinnedPage[]; total: number }>(['pages', 'pinned']);
    expect(data!.items).toHaveLength(1);
    expect(data!.items[0].id).toBe('page-1');
    expect(data!.total).toBe(1);
  });

  it('creates pinned list from empty when no cache exists', async () => {
    apiFetchMock.mockResolvedValue({ message: 'Page pinned', pageId: 'page-1' });

    const { wrapper, queryClient } = createQueryClientAndWrapper();
    // No seeded cache

    const { result } = renderHook(() => usePinPage(), { wrapper });

    act(() => {
      result.current.mutate('page-1');
    });

    // Check optimistic state
    await waitFor(() => {
      const data = queryClient.getQueryData<{ items: PinnedPage[]; total: number }>(['pages', 'pinned']);
      expect(data).toBeDefined();
      expect(data!.items).toHaveLength(1);
      expect(data!.items[0].id).toBe('page-1');
    });
  });
});

describe('useUnpinPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('optimistically removes a page from pinned list on mutate', async () => {
    apiFetchMock.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ message: 'Page unpinned', pageId: 'page-1' }), 100)),
    );

    const { wrapper, queryClient } = createQueryClientAndWrapper();

    queryClient.setQueryData(['pages', 'pinned'], {
      items: [mockPinnedPage],
      total: 1,
    });

    const { result } = renderHook(() => useUnpinPage(), { wrapper });

    act(() => {
      result.current.mutate('page-1');
    });

    // Check optimistic state: the page should be removed immediately
    await waitFor(() => {
      const data = queryClient.getQueryData<{ items: PinnedPage[]; total: number }>(['pages', 'pinned']);
      expect(data).toBeDefined();
      expect(data!.items).toHaveLength(0);
      expect(data!.total).toBe(0);
    });
  });

  it('rolls back on error', async () => {
    apiFetchMock.mockRejectedValue(new Error('Server error'));

    const { wrapper, queryClient } = createQueryClientAndWrapper();

    queryClient.setQueryData(['pages', 'pinned'], {
      items: [mockPinnedPage],
      total: 1,
    });

    const { result } = renderHook(() => useUnpinPage(), { wrapper });

    act(() => {
      result.current.mutate('page-1');
    });

    // Wait for the error to propagate and rollback
    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });

    const data = queryClient.getQueryData<{ items: PinnedPage[]; total: number }>(['pages', 'pinned']);
    expect(data!.items).toHaveLength(1);
    expect(data!.items[0].id).toBe('page-1');
    expect(data!.total).toBe(1);
  });

  it('handles empty cache gracefully', async () => {
    apiFetchMock.mockResolvedValue({ message: 'Page unpinned', pageId: 'page-1' });

    const { wrapper, queryClient } = createQueryClientAndWrapper();
    // No seeded cache

    const { result } = renderHook(() => useUnpinPage(), { wrapper });

    act(() => {
      result.current.mutate('page-1');
    });

    await waitFor(() => {
      const data = queryClient.getQueryData<{ items: PinnedPage[]; total: number }>(['pages', 'pinned']);
      expect(data).toBeDefined();
      expect(data!.items).toHaveLength(0);
      expect(data!.total).toBe(0);
    });
  });
});

// Regression for issue #882: a single-page Re-sync / Re-check-Quality click must
// NOT eagerly refetch every inactive (unmounted) query under the 'pages' prefix.
// The onSuccess handlers used to pair invalidateQueries({ refetchType: 'none' })
// with an unfiltered refetchQueries({ queryKey: ['pages'] }), which — unlike
// invalidateQueries — has no 'active' default and so refetched inactive cache
// entries (other page details, the knowledge graph, version history, tree, etc.),
// fanning one click into N network requests.

/** Seed observer-less, already-fetched cache entries → inactive but isFetched(). */
async function seedInactivePagesQueries(queryClient: QueryClient) {
  await queryClient.fetchQuery({
    queryKey: ['pages', 'other-id'],
    queryFn: () => apiFetchMock('/pages/other-id'),
  });
  await queryClient.fetchQuery({
    queryKey: ['pages', 'graph', 'global', 'x'],
    queryFn: () => apiFetchMock('/pages/graph'),
  });
  await queryClient.fetchQuery({
    queryKey: ['pages', 'v-id', 'versions'],
    queryFn: () => apiFetchMock('/pages/v-id/versions'),
  });
}

describe('useResyncPage', () => {
  it('calls the bulk-sync endpoint and does not refetch inactive pages queries', async () => {
    apiFetchMock.mockResolvedValue({ succeeded: 1, failed: 0, errors: [] });

    const { queryClient, wrapper } = createQueryClientAndWrapper();
    await seedInactivePagesQueries(queryClient);
    apiFetchMock.mockClear();

    const { result } = renderHook(() => useResyncPage(), { wrapper });

    act(() => {
      result.current.mutate('page-1');
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const urls = apiFetchMock.mock.calls.map((c) => c[0]);
    expect(urls).toContain('/pages/bulk/sync');
    // The inactive, unmounted entries must be left stale — not refetched.
    expect(urls).not.toContain('/pages/other-id');
    expect(urls).not.toContain('/pages/graph');
    expect(urls).not.toContain('/pages/v-id/versions');
  });
});

describe('useRequalityPage', () => {
  it('calls the bulk-quality endpoint and does not refetch inactive pages queries', async () => {
    apiFetchMock.mockResolvedValue({ succeeded: 1, failed: 0, errors: [] });

    const { queryClient, wrapper } = createQueryClientAndWrapper();
    await seedInactivePagesQueries(queryClient);
    apiFetchMock.mockClear();

    const { result } = renderHook(() => useRequalityPage(), { wrapper });

    act(() => {
      result.current.mutate('page-1');
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const urls = apiFetchMock.mock.calls.map((c) => c[0]);
    expect(urls).toContain('/pages/bulk/quality');
    expect(urls).not.toContain('/pages/other-id');
    expect(urls).not.toContain('/pages/graph');
    expect(urls).not.toContain('/pages/v-id/versions');
  });
});

describe('useReembedPage', () => {
  // Regression guard documenting the intended difference: useReembedPage is left
  // unchanged because refetchQueries({ queryKey: ['embeddings'] }) matches only the
  // single ['embeddings','status'] query, which it correctly refreshes.
  it('refetches the embeddings status query but not inactive pages queries', async () => {
    apiFetchMock.mockResolvedValue({ succeeded: 1, failed: 0, errors: [] });

    const { queryClient, wrapper } = createQueryClientAndWrapper();
    await seedInactivePagesQueries(queryClient);
    await queryClient.fetchQuery({
      queryKey: ['embeddings', 'status'],
      queryFn: () => apiFetchMock('/embeddings/status'),
    });
    apiFetchMock.mockClear();

    const { result } = renderHook(() => useReembedPage(), { wrapper });

    act(() => {
      result.current.mutate('page-1');
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    await waitFor(() => {
      const urls = apiFetchMock.mock.calls.map((c) => c[0]);
      expect(urls).toContain('/embeddings/status');
    });

    const urls = apiFetchMock.mock.calls.map((c) => c[0]);
    expect(urls).toContain('/pages/bulk/embed');
    expect(urls).not.toContain('/pages/other-id');
    expect(urls).not.toContain('/pages/graph');
    expect(urls).not.toContain('/pages/v-id/versions');
  });
});

/**
 * #1402: "Create or edit a page" is the checklist's fifth milestone, and there
 * is no other signal for it — the row exists whether the page came from the
 * New Page form, a template, a Markdown import or an edit of a synced article.
 * So the two page-writing mutations record it themselves, on their success
 * paths only.
 */
describe('onboarding milestone: create or edit a page (#1402)', () => {
  beforeEach(() => { serveGuide(apiFetchMock); });
  afterEach(() => vi.restoreAllMocks());
  const author = { id: '1', username: 'author', role: 'user' } as const;
  beforeEach(() => useAuthStore.getState().setAuth('first', author));
  afterEach(() => useAuthStore.getState().clearAuth());

  it.each(['create', 'edit'])('does not credit a new login with a deferred %s', async kind => {
    const save = Promise.withResolvers<unknown>();
    apiFetchMock.mockReturnValueOnce(save.promise);
    const { wrapper } = createQueryClientAndWrapper();
    const { result } = renderHook(() => {
      useClearCacheOnLogout();
      return { create: useCreatePage(), edit: useUpdatePage() };
    }, { wrapper });
    const page = { title: 'Draft', bodyHtml: '<p>page</p>' };
    act(() => {
      if (kind === 'edit') result.current.edit.mutate({ ...page, id: '1' });
      else result.current.create.mutate({ ...page, spaceKey: 'DEV' });
    });
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1));
    act(() => {
      useAuthStore.getState().clearAuth();
      useAuthStore.getState().setAuth('next', author);
    });
    await act(async () => save.resolve({ id: 1, title: page.title, version: 2, source: 'standalone' }));
    await waitFor(() => expect(kind === 'edit' ? result.current.edit.isSuccess : result.current.create.isSuccess).toBe(true));
    expect(settingsPuts()).toEqual([]);
  });

  function settingsPuts() {
    return apiFetchMock.mock.calls.filter(
      ([path, init]) =>
        path === '/settings' && (init as { method?: string } | undefined)?.method === 'PUT',
    );
  }

  it('invalidates pages and spaces and marks creation even without a Confluence navigation key', async () => {
    apiFetchMock.mockResolvedValue({ source: 'confluence', id: '91892189', title: 'Draft', version: 1 });
    const { queryClient, wrapper } = createQueryClientAndWrapper();
    queryClient.setQueryData(['pages', 'tree'], MOCK_TREE);
    queryClient.setQueryData(['spaces'], []);
    const { result } = renderHook(() => useCreatePage(), { wrapper });

    act(() => {
      result.current.mutate({ spaceKey: 'ENG', title: 'Draft', bodyHtml: '<p>x</p>' });
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(queryClient.getQueryState(['pages', 'tree'])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(['spaces'])?.isInvalidated).toBe(true);
    await waitFor(() => expect(settingsPuts()).toHaveLength(1));
    expect(JSON.parse((settingsPuts()[0]![1] as { body: string }).body)).toEqual({
      onboardingState: { pageCreatedOrEdited: true },
    });
  });

  it('does not mark it when the create fails', async () => {
    apiFetchMock.mockRejectedValue(new Error('403'));
    const { wrapper } = createQueryClientAndWrapper();
    const { result } = renderHook(() => useCreatePage(), { wrapper });

    act(() => {
      result.current.mutate({ spaceKey: 'ENG', title: 'Draft', bodyHtml: '<p>x</p>' });
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(settingsPuts()).toEqual([]);
  });

  it('marks pageCreatedOrEdited after a successful update', async () => {
    apiFetchMock.mockResolvedValue({ id: 'page-1', title: 'Edited', version: 2 });
    const { wrapper } = createQueryClientAndWrapper();
    const { result } = renderHook(() => useUpdatePage(), { wrapper });

    act(() => {
      result.current.mutate({ id: 'page-1', title: 'Edited', bodyHtml: '<p>y</p>' });
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    await waitFor(() => expect(settingsPuts()).toHaveLength(1));
  });

  it('does not mark it when the update fails — onSettled runs on both paths', async () => {
    apiFetchMock.mockRejectedValue(new Error('409 conflict'));
    const { wrapper } = createQueryClientAndWrapper();
    const { result } = renderHook(() => useUpdatePage(), { wrapper });

    act(() => {
      result.current.mutate({ id: 'page-1', title: 'Edited', bodyHtml: '<p>y</p>' });
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(settingsPuts()).toEqual([]);
  });
});

/**
 * #1746: the version a successful update answers becomes the page editor's
 * next optimistic-concurrency base, so a reply that carries no usable version
 * must fail the save instead of resolving as if the editor knew what it wrote.
 */
describe('useUpdatePage response contract (#1746)', () => {
  it.each([
    ['a reply without a version', { id: 42, title: 'Edited', source: 'standalone' }],
    ['a non-JSON reply (apiFetch resolves undefined)', undefined],
  ])('fails the save on %s', async (_case, reply) => {
    apiFetchMock.mockResolvedValue(reply);
    const { wrapper } = createQueryClientAndWrapper();
    const { result } = renderHook(() => useUpdatePage(), { wrapper });

    act(() => {
      result.current.mutate({ id: '42', title: 'Edited', bodyHtml: '<p>y</p>', version: 1 });
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error?.message).toBe(
      'The server did not confirm which version was saved. Reload the page before saving again.',
    );
  });
});

/**
 * #2175: the reply's `editBase` is for the session that sent the write; the
 * cached detail is never given a base that does not describe its own title
 * and body. Between a save and the next detail read the entry is
 * `unconfirmed`, and no failure turns that into `unprotected`, the state of a
 * server that predates the field.
 */
describe('useUpdatePage edit base (#2175)', () => {
  const BASE_A = { contentRevision: '20', contentDigest: 'a'.repeat(64) };
  const BASE_B = { contentRevision: '21', contentDigest: 'b'.repeat(64) };
  const DETAIL_A = { id: '42', title: 'Title A', bodyHtml: '<p>A</p>', version: 13, labels: [], editBase: BASE_A };
  const SUBMIT = { id: '42', title: ' Title  B ', bodyHtml: '<p>My colour</p>', version: 13, editBase: BASE_A };
  // What Confluence stored for that submission: its own form of both.
  const DETAIL_B = { ...DETAIL_A, title: 'Title B', bodyHtml: '<p>My color</p>', version: 14, editBase: BASE_B };
  const REPLY_B = { id: 42, title: SUBMIT.title, version: 14, source: 'confluence', editBase: BASE_B };
  const UNCONFIRMED: PageEditBaseState = { status: 'unconfirmed' };

  /** `reads` answers the detail GETs in order; once it is exhausted a read never settles. */
  function mount(reads: Array<() => Promise<unknown>>, put: () => Promise<unknown>) {
    const puts: unknown[] = [];
    apiFetchMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/pages/42' && init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)));
        return put();
      }
      if (path === '/pages/42') return (reads.shift() ?? (() => new Promise(() => {})))();
      return Promise.resolve({});
    });
    const { queryClient, wrapper } = createQueryClientAndWrapper();
    const hook = renderHook(() => ({ update: useUpdatePage(), page: usePage('42') }), { wrapper });
    const cached = () => queryClient.getQueryData<PageDetail>(['pages', '42'])!;
    return { puts, cached, ...hook };
  }

  async function loaded(view: ReturnType<typeof mount>) {
    await waitFor(() => expect(view.result.current.page.data).toBeDefined());
  }

  it('sends the edit base with the save and returns the successor the reply names', async () => {
    const view = mount([() => Promise.resolve(DETAIL_A)], () => Promise.resolve(REPLY_B));
    await loaded(view);

    const saved = await act(() => view.result.current.update.mutateAsync(SUBMIT));

    expect(view.puts).toEqual([{ title: SUBMIT.title, bodyHtml: SUBMIT.bodyHtml, version: 13, editBase: BASE_A }]);
    expect(saved).toEqual({ version: 14, editBase: { status: 'protected', base: BASE_B } });
  });

  it.each<[string, Record<string, unknown>, PageEditBaseState]>([
    ['no edit base (a previous-release pod)', {}, { status: 'unprotected' }],
    ['a numeric revision', { editBase: { ...BASE_B, contentRevision: 21 } }, UNCONFIRMED],
    ['an unknown key', { editBase: { ...BASE_B, version: 14 } }, UNCONFIRMED],
    ['null', { editBase: null }, UNCONFIRMED],
  ])('accepts a reply with %s and reports what it says about the next base', async (_case, extra, expected) => {
    const view = mount([() => Promise.resolve(DETAIL_A)], () =>
      Promise.resolve({ id: 42, title: 'Title B', version: 14, source: 'standalone', ...extra }));
    await loaded(view);

    const saved = await act(() => view.result.current.update.mutateAsync(SUBMIT));

    expect(saved).toEqual({ version: 14, editBase: expected });
  });

  it('marks the cached detail unconfirmed while the save is in flight', async () => {
    const put = Promise.withResolvers<unknown>();
    const view = mount([() => Promise.resolve(DETAIL_A)], () => put.promise);
    await loaded(view);
    expect(pageEditBaseState(view.cached())).toEqual({ status: 'protected', base: BASE_A });

    act(() => { view.result.current.update.mutate(SUBMIT); });

    await waitFor(() => expect(view.cached().bodyHtml).toBe(SUBMIT.bodyHtml));
    // The submitted bytes never travel with the base of the content they replaced.
    expect(view.cached().editBase).toBeUndefined();
    expect(pageEditBaseState(view.cached())).toEqual(UNCONFIRMED);
    put.resolve(REPLY_B);
    await waitFor(() => expect(view.result.current.update.isSuccess).toBe(true));
  });

  it('keeps it unconfirmed after a valid successor, until the detail read delivers what the provider stored', async () => {
    const reread = Promise.withResolvers<unknown>();
    const view = mount([() => Promise.resolve(DETAIL_A), () => reread.promise], () => Promise.resolve(REPLY_B));
    await loaded(view);

    await act(() => view.result.current.update.mutateAsync(SUBMIT));

    // BASE_B describes the provider's form, not the submitted bytes still cached.
    expect(view.cached()).toMatchObject({ title: SUBMIT.title, bodyHtml: SUBMIT.bodyHtml });
    expect(pageEditBaseState(view.cached())).toEqual(UNCONFIRMED);

    await act(async () => { reread.resolve(DETAIL_B); });
    await waitFor(() => expect(view.cached()).toEqual(DETAIL_B));
    expect(pageEditBaseState(view.cached())).toEqual({ status: 'protected', base: BASE_B });
  });

  it.each<[string, unknown]>([
    ['a valid successor', REPLY_B],
    ['no successor', { id: 42, title: 'Title B', version: 14, source: 'standalone' }],
    ['a malformed successor', { ...REPLY_B, editBase: { contentRevision: 21 } }],
  ])('stays unconfirmed, never unprotected, when the re-read fails after %s', async (_case, reply) => {
    const view = mount(
      [() => Promise.resolve(DETAIL_A), () => Promise.reject(new Error('offline'))],
      () => Promise.resolve(reply),
    );
    await loaded(view);

    await act(() => view.result.current.update.mutateAsync(SUBMIT));
    await waitFor(() => expect(view.result.current.page.isError).toBe(true));

    expect(view.cached().bodyHtml).toBe(SUBMIT.bodyHtml);
    expect(pageEditBaseState(view.cached())).toEqual(UNCONFIRMED);
  });

  it('rolls back to exactly the entry it replaced on a transport failure, also when the re-read fails', async () => {
    const put = () => Promise.reject(new TypeError('Failed to fetch'));
    const view = mount([() => Promise.resolve(DETAIL_A), () => Promise.reject(new Error('offline'))], put);
    await loaded(view);

    await act(() => view.result.current.update.mutateAsync(SUBMIT).catch(() => undefined));
    await waitFor(() => expect(view.result.current.page.isError).toBe(true));

    // Title, body and base are the ones one detail read delivered together.
    expect(view.cached()).toEqual(DETAIL_A);
    expect(pageEditBaseState(view.cached())).toEqual({ status: 'protected', base: BASE_A });
  });

  it.each([
    ['a 2xx named no version', () => Promise.resolve({ id: 42, title: 'Title B' })],
    ['a successful response was unreadable', () => Promise.reject(new ApiError(200, 'Malformed JSON'))],
  ])('keeps the cache unconfirmed when %s and the re-read fails', async (_case, put) => {
    const view = mount([() => Promise.resolve(DETAIL_A), () => Promise.reject(new Error('offline'))], put);
    await loaded(view);

    await act(() => view.result.current.update.mutateAsync(SUBMIT).catch(() => undefined));
    await waitFor(() => expect(view.result.current.page.isError).toBe(true));

    expect(view.cached()).toMatchObject({ title: SUBMIT.title, bodyHtml: SUBMIT.bodyHtml });
    expect(pageEditBaseState(view.cached())).toEqual(UNCONFIRMED);
  });

  it.each([
    [409, undefined],
    [409, 'confluence_modified'],
    [503, undefined],
  ])('keeps a real HTTP %s rejection (%s) and its pre-write tuple intact', async (status, code) => {
    const error = new ApiError(status, 'Save refused', code);
    const view = mount(
      [() => Promise.resolve(DETAIL_A), () => Promise.reject(new Error('offline'))],
      () => Promise.reject(error),
    );
    await loaded(view);

    await act(() => view.result.current.update.mutateAsync(SUBMIT).catch(() => undefined));
    await waitFor(() => expect(view.result.current.page.isError).toBe(true));

    expect(view.result.current.update.error).toBe(error);
    expect(view.cached()).toEqual(DETAIL_A);
  });

  it('rolls an entry that was already unconfirmed back to unconfirmed', async () => {
    const first = Promise.withResolvers<unknown>();
    let call = 0;
    const view = mount([() => Promise.resolve(DETAIL_A)], () => {
      call += 1;
      return call === 1 ? first.promise : Promise.reject(new TypeError('Failed to fetch'));
    });
    await loaded(view);
    act(() => { view.result.current.update.mutate(SUBMIT); });
    await waitFor(() => expect(view.cached().bodyHtml).toBe(SUBMIT.bodyHtml));

    // A second writer starts from the first one's optimistic entry and fails.
    await act(() => view.result.current.update
      .mutateAsync({ ...SUBMIT, bodyHtml: '<p>second</p>' }).catch(() => undefined));

    expect(view.cached().bodyHtml).toBe(SUBMIT.bodyHtml);
    expect(pageEditBaseState(view.cached())).toEqual(UNCONFIRMED);
    first.resolve(REPLY_B);
  });
});

describe('pageEditBaseState (#2175)', () => {
  const base = { contentRevision: '20', contentDigest: 'a'.repeat(64) };

  it.each<[string, object, PageEditBaseState]>([
    ['no edit base: a server that predates it', { title: 'T' }, { status: 'unprotected' }],
    ['a valid edit base', { editBase: base }, { status: 'protected', base }],
    ['a numeric revision', { editBase: { ...base, contentRevision: 20 } }, { status: 'unconfirmed' }],
    ['an upper-case digest', { editBase: { ...base, contentDigest: 'A'.repeat(64) } }, { status: 'unconfirmed' }],
    ['null', { editBase: null }, { status: 'unconfirmed' }],
    ['the optimistic marker beside a valid base', { editBase: base, editBaseUnconfirmed: true }, { status: 'unconfirmed' }],
    ['the optimistic marker alone', { editBaseUnconfirmed: true }, { status: 'unconfirmed' }],
  ])('%s', (_case, page, expected) => {
    expect(pageEditBaseState(page)).toEqual(expected);
  });
});

describe('editBaseAfterSave (#2175)', () => {
  const sent: PageEditBaseState = { status: 'protected', base: { contentRevision: '20', contentDigest: 'a'.repeat(64) } };
  const successor: PageEditBaseState = { status: 'protected', base: { contentRevision: '21', contentDigest: 'b'.repeat(64) } };
  const unprotected: PageEditBaseState = { status: 'unprotected' };
  const unconfirmed: PageEditBaseState = { status: 'unconfirmed' };

  it.each<[string, PageEditBaseState, PageEditBaseState, PageEditBaseState]>([
    ['protected + valid successor: the successor', sent, successor, successor],
    // Never back on the base from before its own write, never unprotected.
    ['protected + no successor: unconfirmed', sent, unprotected, unconfirmed],
    ['protected + malformed successor: unconfirmed', sent, unconfirmed, unconfirmed],
    ['unprotected + no successor: still the old server', unprotected, unprotected, unprotected],
    ['unprotected + valid successor: protected from now on', unprotected, successor, successor],
    ['unprotected + malformed successor: unconfirmed', unprotected, unconfirmed, unconfirmed],
  ])('%s', (_case, before, reply, expected) => {
    expect(editBaseAfterSave(before, reply)).toEqual(expected);
  });
});
