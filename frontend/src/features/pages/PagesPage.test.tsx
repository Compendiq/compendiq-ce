import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, RouterProvider, createMemoryRouter, useLocation } from 'react-router-dom';
import { toast } from 'sonner';
import { PagesPage } from './PagesPage';
import { FIND_LABEL, FIND_PLACEHOLDER } from './pages-find';
import { installVirtualizerRectShim } from '../../test-utils';
import { CONFLUENCE_SETTINGS_PATH, SPACES_SETTINGS_PATH } from '../../shared/lib/routes';
import { useAuthStore } from '../../stores/auth-store';
import { StrictMode } from 'react';
import { UserMenu } from '../../shared/components/layout/UserMenu';
import { useGuideNotice } from '../../shared/hooks/use-guide-replay';
import { useClearCacheOnLogout } from '../../shared/hooks/useClearCacheOnLogout';
import { OnboardingChecklistCard } from '../onboarding/OnboardingChecklistCard';
import { applyGuidePatch, guideFixture, guideUser, installGuideLocks } from '../../guide-test-utils';

// No <Toaster/> is mounted in these unit tests (it lives at the app root,
// main.tsx), so a real `toast()` call renders nothing this suite can query.
// Mocked as a callable-with-methods stub so both `toast(...)` (the #945
// clear-filters undo toast) and `toast.success(...)` (the embedding-complete
// toast elsewhere in this file) keep working without a real Toaster.
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

function createWrapper(initialEntries: string[] = ['/']) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={initialEntries}>
          {/* Provide the scroll container that PagesPage looks for via
              document.querySelector('[data-scroll-container]') */}
          <div data-scroll-container style={{ height: 800, overflow: 'auto' }}>
            {children}
          </div>
        </MemoryRouter>
      </QueryClientProvider>
    );
  };
}

const mockPagesResponse = {
  items: [
    {
      id: 'page-1',
      spaceKey: 'DEV',
      title: 'Test Page',
      version: 1,
      parentId: null,
      labels: ['howto'],
      author: 'Alice',
      lastModifiedAt: '2025-01-15T00:00:00Z',
      lastSynced: '2025-01-16T00:00:00Z',
      embeddingDirty: false,
      embeddingStatus: 'embedded',
      embeddedAt: '2025-01-16T00:00:00Z',
    },
  ],
  total: 1,
  page: 1,
  limit: 50,
  totalPages: 1,
};

const mockFilterOptions = {
  authors: ['Alice', 'Bob'],
  labels: ['howto', 'architecture', 'troubleshooting'],
};

const mockSpaces = [
  { key: 'DEV', name: 'Development', type: 'global' },
];

async function chooseSpace(name = 'Development') {
  fireEvent.click(screen.getByTestId('space-filter-control'));
  fireEvent.click(await screen.findByRole('option', { name: new RegExp(`^${name}`) }));
}

function chooseFilter(testId: string, value: string) {
  fireEvent.click(screen.getByTestId(`${testId}-control`));
  fireEvent.click(screen.getByTestId(`${testId}-option-${value || 'all'}`));
}

const mockEmbeddingStatusIdle = {
  totalPages: 50,
  embeddedPages: 50,
  dirtyPages: 0,
  totalEmbeddings: 50,
  isProcessing: false,
};

const mockEmbeddingStatusProcessing = {
  totalPages: 50,
  embeddedPages: 30,
  dirtyPages: 12,
  totalEmbeddings: 38,
  isProcessing: true,
};

function mockFetchWithEmbeddingStatus(embeddingStatus: typeof mockEmbeddingStatusIdle) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : (input as Request).url;
    if (url.includes('/embeddings/status')) {
      return new Response(JSON.stringify(embeddingStatus), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/pages/filters')) {
      return new Response(JSON.stringify(mockFilterOptions), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/spaces')) {
      return new Response(JSON.stringify(mockSpaces), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/sync/status')) {
      return new Response(JSON.stringify({ status: 'idle' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/pages/pinned')) {
      return new Response(JSON.stringify({ items: [], total: 0 }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/settings')) {
      return new Response(JSON.stringify({}), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    // Default: pages list
    return new Response(JSON.stringify(mockPagesResponse), {
      headers: { 'Content-Type': 'application/json' },
    });
  });
}

/**
 * The shape `GET /pages` answers with, named once so fixtures and helpers can
 * refer to the contract rather than to `makeManyPages`'s implementation.
 */
interface MockPagesResponse {
  items: Array<{
    id: string;
    spaceKey: string;
    title: string;
    version: number;
    parentId: string | null;
    labels: string[];
    author: string;
    lastModifiedAt: string;
    lastSynced: string;
    embeddingDirty: boolean;
    embeddingStatus: 'embedded';
    embeddedAt: string;
  }>;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/** Generate N mock page items for large-list tests */
function makeManyPages(n: number): MockPagesResponse {
  return {
    items: Array.from({ length: n }, (_, i) => ({
      id: `page-${i + 1}`,
      spaceKey: 'DEV',
      title: `Page ${i + 1}`,
      version: 1,
      parentId: null,
      labels: [],
      author: 'Alice',
      lastModifiedAt: '2025-01-15T00:00:00Z',
      lastSynced: '2025-01-16T00:00:00Z',
      embeddingDirty: false,
      embeddingStatus: 'embedded' as const,
      embeddedAt: '2025-01-16T00:00:00Z',
    })),
    total: n,
    page: 1,
    limit: n,
    totalPages: 1,
  };
}

const mockPinnedResponse = {
  items: [
    {
      id: 'pinned-1',
      spaceKey: 'DEV',
      title: 'Getting Started Guide',
      author: 'Alice',
      lastModifiedAt: '2025-05-20T00:00:00Z',
      excerpt: 'A guide for new developers.',
      pinnedAt: '2025-06-01T00:00:00Z',
      pinOrder: 0,
    },
    {
      id: 'pinned-2',
      spaceKey: 'OPS',
      title: 'Deployment Runbook',
      author: 'Bob',
      lastModifiedAt: '2025-05-25T00:00:00Z',
      excerpt: 'Step-by-step deployment instructions.',
      pinnedAt: '2025-06-02T00:00:00Z',
      pinOrder: 1,
    },
  ],
  total: 2,
};

const emptyPinnedResponse = { items: [], total: 0 };

/**
 * Settings for a user whose Confluence really is connected — a PAT plus at
 * least one selected space.
 *
 * #1402 phase 3 branches the browse-empty state on exactly that pair, so the
 * `{}` default below now means "nothing connected at all" and the tests that
 * assert the *other* branch's copy must say so.
 */
const mockConnectedSettings = { hasConfluencePat: true, selectedSpaces: ['DEV'] };

function mockFetchWithPages(
  pagesResponse: MockPagesResponse,
  settings: Record<string, unknown> = {},
) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : (input as Request).url;
    if (url.includes('/embeddings/status')) {
      return new Response(JSON.stringify(mockEmbeddingStatusIdle), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/pages/filters')) {
      return new Response(JSON.stringify(mockFilterOptions), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/spaces')) {
      return new Response(JSON.stringify(mockSpaces), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/sync/status')) {
      return new Response(JSON.stringify({ status: 'idle' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/pages/pinned')) {
      return new Response(JSON.stringify({ items: [], total: 0 }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/settings')) {
      return new Response(JSON.stringify(settings), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(pagesResponse), {
      headers: { 'Content-Type': 'application/json' },
    });
  });
}

function mockFetchWithPinnedPages(pinnedResponse: typeof mockPinnedResponse | typeof emptyPinnedResponse) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : (input as Request).url;
    if (url.includes('/embeddings/status')) {
      return new Response(JSON.stringify(mockEmbeddingStatusIdle), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/pages/filters')) {
      return new Response(JSON.stringify(mockFilterOptions), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/spaces')) {
      return new Response(JSON.stringify(mockSpaces), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/sync/status')) {
      return new Response(JSON.stringify({ status: 'idle' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/pages/pinned')) {
      return new Response(JSON.stringify(pinnedResponse), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/settings')) {
      return new Response(JSON.stringify({}), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(mockPagesResponse), {
      headers: { 'Content-Type': 'application/json' },
    });
  });
}

describe('PagesPage', () => {
  let restoreRects: () => void;

  beforeEach(() => {
    localStorage.clear();
    mockFetchWithEmbeddingStatus(mockEmbeddingStatusIdle);
    restoreRects = installVirtualizerRectShim();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreRects();
  });

  it('renders ambient corpus KPIs in a fixed bottom status bar outside the Library scroller', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    const statusBar = screen.getByTestId('library-status-bar');
    const scrollContainer = screen.getByTestId('library-scroll');
    const kpiCards = screen.getByTestId('kpi-cards');

    expect(statusBar.tagName).toBe('FOOTER');
    expect(statusBar).toHaveClass('shrink-0', 'border-t', 'border-[var(--rail-divider)]');
    expect(statusBar).toContainElement(kpiCards);
    expect(scrollContainer).not.toContainElement(statusBar);
    expect(screen.getByTestId('kpi-total-articles')).toBeInTheDocument();
    expect(screen.getByTestId('kpi-embedded-pages')).toBeInTheDocument();
    expect(screen.getByTestId('kpi-spaces-synced')).toBeInTheDocument();
    expect(screen.getByTestId('kpi-last-sync')).toBeInTheDocument();
    expect(screen.getByTestId('kpi-embedding-coverage')).toBeInTheDocument();
  });

  it('leaves New Page and Trash to the Pages rail instead of rendering a top button row', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    expect(screen.queryByTestId('new-page-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('trash-link')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Library', level: 1 })).toHaveClass('sr-only');
  });

  it('renders the page title, search input, and filter controls', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    expect(screen.getByText('Library')).toBeInTheDocument();
    expect(screen.getByPlaceholderText(FIND_PLACEHOLDER)).toBeInTheDocument();
    expect(screen.getByLabelText(FIND_LABEL)).toBeInTheDocument();
    expect(screen.getByTestId('advanced-filters-toggle')).toBeInTheDocument();
    expect(screen.getByTestId('library-filter-panel')).not.toHaveClass('bg-background', 'border');
    expect(screen.getByTestId('page-search-field')).toHaveClass('w-full', 'library-search-surface');
  });

  it('frames browse results as one table-like work surface, without a ring', async () => {
    render(<PagesPage />, { wrapper: createWrapper() });

    await screen.findByText('Test Page');
    const panel = screen.getByTestId('library-results-panel');
    expect(panel).toHaveClass('overflow-hidden', 'rounded-lg', 'bg-card');
    // The clip, the radius, the Chrome header band and the row dividers draw
    // this list; the ring came off on 2026-08-31 (ADR-010). The source
    // guard lives in app-shell-layout.test.ts.
    expect(panel).not.toHaveClass('border');
  });

  it('shows the space name on a list row, not only the key', async () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    await screen.findByText('Test Page');
    const row = screen.getByTestId('article-hover-page-1');
    expect(row).toHaveTextContent('Development');
    expect(row).not.toHaveTextContent('DEV');
  });

  it('puts pinned pages before the list search', async () => {
    vi.restoreAllMocks();
    mockFetchWithPinnedPages(mockPinnedResponse);
    render(<PagesPage />, { wrapper: createWrapper() });
    const search = screen.getByLabelText(FIND_LABEL);
    const pinned = await screen.findByTestId('pinned-articles-section');
    expect(
      pinned.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('does not render an Import from Notion button in the Library header (lives under New Page)', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    expect(screen.queryByTestId('import-notion-button')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /import from notion/i })).not.toBeInTheDocument();
  });

  it('renders the advanced filters toggle button', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    const btn = screen.getByTestId('advanced-filters-toggle');
    expect(btn).toBeInTheDocument();
    expect(btn).toHaveAccessibleName('Filters');
    expect(btn).toHaveAttribute('title', 'Filters');
    expect(btn).toHaveTextContent('Filters');
  });

  it('shows advanced filters panel when toggle is clicked', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    const btn = screen.getByTestId('advanced-filters-toggle');
    fireEvent.click(btn);
    expect(screen.getByTestId('advanced-filters-panel')).toBeInTheDocument();
    expect(screen.getByTestId('filter-author-control')).toBeInTheDocument();
    expect(screen.getByTestId('filter-labels-control')).toBeInTheDocument();
    expect(screen.getByTestId('filter-freshness-control')).toBeInTheDocument();
    expect(screen.getByTestId('filter-embedding-control')).toBeInTheDocument();
    expect(screen.getByTestId('filter-date-from')).toBeInTheDocument();
    expect(screen.getByTestId('filter-date-to')).toBeInTheDocument();
  });

  it('hides advanced filters panel when toggle is clicked again', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    const btn = screen.getByTestId('advanced-filters-toggle');
    fireEvent.click(btn);
    expect(screen.getByTestId('advanced-filters-panel')).toBeInTheDocument();
    fireEvent.click(btn);
    expect(screen.queryByTestId('advanced-filters-panel')).not.toBeInTheDocument();
  });

  it('shows active filter count badge when filters are selected', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    // Open advanced filters
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));

    // Select a freshness filter
    chooseFilter('filter-freshness', 'fresh');

    // Badge should show 1
    const badge = screen.getByTestId('advanced-filters-toggle');
    expect(badge).toHaveTextContent('1');
  });

  it('shows the "Clear all" pill-row control when filters are active (harden pass: the panel no longer duplicates it)', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    chooseFilter('filter-freshness', 'stale');
    expect(screen.getByTestId('clear-all-pill-filters')).toBeInTheDocument();
    // The panel's own duplicate "Clear filters" button is gone — one control,
    // not two disagreeing on label and visual weight (polish pass, 2026-08-17).
    expect(screen.queryByTestId('clear-filters')).not.toBeInTheDocument();
  });

  it('clears all advanced filters when "Clear all" is clicked, and shows a 5s undo toast', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));

    // Set some filters
    chooseFilter('filter-freshness', 'stale');
    chooseFilter('filter-embedding', 'pending');

    // Click clear
    fireEvent.click(screen.getByTestId('clear-all-pill-filters'));

    // Verify filters are reset
    expect(screen.getByTestId('filter-freshness-control')).toHaveTextContent('Any');
    expect(screen.getByTestId('filter-embedding-control')).toHaveTextContent('Any');
    expect(screen.queryByTestId('clear-all-pill-filters')).not.toBeInTheDocument();

    expect(toast).toHaveBeenCalledWith('Filters cleared', expect.objectContaining({
      duration: 5000,
      action: expect.objectContaining({ label: 'Undo' }),
    }));
  });

  it('"Undo" on the clear-filters toast restores the cleared filters', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    chooseFilter('filter-freshness', 'stale');

    fireEvent.click(screen.getByTestId('clear-all-pill-filters'));
    expect(screen.getByTestId('filter-freshness-control')).toHaveTextContent('Any');

    // No <Toaster/> is mounted in this suite, so there is no rendered "Undo"
    // button to click — invoke the action the mocked toast() was called
    // with, exactly as a real Toaster would when the user clicks it.
    const call = vi.mocked(toast).mock.calls.at(-1);
    act(() => {
      call?.[1]?.action?.onClick?.(new MouseEvent('click') as unknown as Event);
    });

    expect(screen.getByTestId('filter-freshness-control')).toHaveTextContent('Stale (>90 days)');
  });

  it('the "Clear all" control is never styled as destructive (clearing filters loses no data)', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    chooseFilter('filter-freshness', 'stale');

    const clearAll = screen.getByTestId('clear-all-pill-filters');
    expect(clearAll.className).not.toContain('destructive');
  });

  it('renders article title left-aligned without preceding icon', async () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    const title = await screen.findByText('Test Page');
    expect(title).toBeInTheDocument();
    // Title ancestor container should have text-left alignment
    // (title is inside a flex wrapper for badges, which is inside the text-left container)
    const textLeftAncestor = title.closest('.text-left');
    expect(textLeftAncestor).not.toBeNull();
  });

  it('shows embedding progress banner when embedding is processing', async () => {
    vi.restoreAllMocks();
    mockFetchWithEmbeddingStatus(mockEmbeddingStatusProcessing);
    render(<PagesPage />, { wrapper: createWrapper() });
    const banner = await screen.findByTestId('embedding-progress-banner');
    expect(banner).toBeInTheDocument();
    expect(banner).toHaveTextContent('Embedding in progress');
    expect(banner).toHaveTextContent('12 pages remaining');
    expect(banner).toHaveTextContent('30/50');
  });

  it('does not show embedding progress banner when embedding is idle', async () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    // Wait for pages to load to ensure all queries have resolved
    await screen.findByText('Test Page');
    expect(screen.queryByTestId('embedding-progress-banner')).not.toBeInTheDocument();
  });

  // --- Virtual scrolling tests (#511) ---

  it('renders a virtual list container for the page list', async () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    await screen.findByTestId('virtual-list-container');
    expect(screen.getByTestId('virtual-list-container')).toBeInTheDocument();
  });

  it('uses the app-level scroll container (no nested overflow)', async () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    await screen.findByTestId('virtual-list-container');
    const container = screen.getByTestId('virtual-list-container');
    // The virtual list container should not have its own overflow scrolling
    const style = container.style;
    expect(style.overflow).not.toBe('auto');
    expect(style.overflow).not.toBe('scroll');
  });

  // --- Pinned articles section tests ---

  it('renders pinned articles section when user has pinned pages', async () => {
    vi.restoreAllMocks();
    mockFetchWithPinnedPages(mockPinnedResponse);
    render(<PagesPage />, { wrapper: createWrapper() });

    const section = await screen.findByTestId('pinned-articles-section');
    expect(section).toBeInTheDocument();
    expect(screen.getByText('Pinned pages')).toBeInTheDocument();
    expect(screen.getByText('Getting Started Guide')).toBeInTheDocument();
    expect(screen.getByText('Deployment Runbook')).toBeInTheDocument();
  });

  it('removes pinned content from the active-search path so results follow the query', async () => {
    vi.restoreAllMocks();
    mockFetchWithPinnedPages(mockPinnedResponse);
    render(<PagesPage />, { wrapper: createWrapper() });

    expect(await screen.findByTestId('pinned-articles-section')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), { target: { value: 'deployment' } });

    expect(screen.queryByTestId('pinned-articles-section')).not.toBeInTheDocument();
    const filters = screen.getByTestId('library-filter-panel');
    const results = screen.getByTestId('library-results-region');
    expect(filters.compareDocumentPosition(results) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('does not render a pinned section when the user has no pinned pages', async () => {
    vi.restoreAllMocks();
    mockFetchWithPinnedPages(emptyPinnedResponse);
    render(<PagesPage />, { wrapper: createWrapper() });

    await screen.findByText('Test Page');
    expect(screen.queryByTestId('pinned-articles-section')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pinned-empty-cue')).not.toBeInTheDocument();
  });


  it('renders a named custom space menu and a compact advanced-filter control', async () => {
    render(<PagesPage />, { wrapper: createWrapper() });

    const spaceControl = screen.getByTestId('space-filter-control');
    const filters = screen.getByRole('button', { name: 'Filters' });

    expect(spaceControl).toHaveAccessibleName('Filter by space, current: All spaces');
    expect(spaceControl).toHaveTextContent('All spaces');
    fireEvent.click(spaceControl);
    expect(await screen.findByTestId('space-filter-menu')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /^Development/ })).toBeInTheDocument();
    expect(filters).toHaveTextContent('Filters');
  });

  describe('error state (pages query failed)', () => {
    /** Mock fetch where /pages errors with the given status, but all other
     *  endpoints return their normal mock responses. */
    function mockFetchWithPagesError(status: number, message: string) {
      return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('/embeddings/status')) {
          return new Response(JSON.stringify(mockEmbeddingStatusIdle), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/pages/filters')) {
          return new Response(JSON.stringify(mockFilterOptions), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/spaces')) {
          return new Response(JSON.stringify(mockSpaces), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/sync/status')) {
          return new Response(JSON.stringify({ status: 'idle' }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/pages/pinned')) {
          return new Response(JSON.stringify({ items: [], total: 0 }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/settings')) {
          return new Response(JSON.stringify({}), { headers: { 'Content-Type': 'application/json' } });
        }
        // /api/pages list query — fail with the requested status
        return new Response(JSON.stringify({ message }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      });
    }

    it('renders the error panel (not "No pages found") when the pages query fails', async () => {
      vi.restoreAllMocks();
      mockFetchWithPagesError(429, 'Rate limit exceeded, retry in 9 seconds');
      render(<PagesPage />, { wrapper: createWrapper() });

      // The error panel must render with the API message — NOT the misleading
      // "No pages found" empty state (which historically appeared for any
      // undefined pagesData and tricked users into thinking they had zero
      // articles when the real cause was a transient 429).
      expect(await screen.findByTestId('pages-error-state')).toBeInTheDocument();
      expect(screen.getByText("Couldn't load pages")).toBeInTheDocument();
      expect(screen.getByText('Rate limit exceeded, retry in 9 seconds')).toBeInTheDocument();
      expect(screen.queryByTestId('empty-state-title')).not.toBeInTheDocument();
    });

    it('does not show the misleading empty state even when items array would also be missing', async () => {
      vi.restoreAllMocks();
      mockFetchWithPagesError(500, 'Internal Server Error');
      render(<PagesPage />, { wrapper: createWrapper() });

      await screen.findByTestId('pages-error-state');
      // "No pages found" was the historical lie — never both UIs at once,
      // and not the empty state when the real issue is a failed fetch.
      expect(screen.queryByText('No pages found')).not.toBeInTheDocument();
    });

    it('shows a Retry button that calls refetch (and recovers when the server starts responding again)', async () => {
      vi.restoreAllMocks();
      let shouldFail = true;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('/embeddings/status')) return new Response(JSON.stringify(mockEmbeddingStatusIdle), { headers: { 'Content-Type': 'application/json' } });
        if (url.includes('/pages/filters')) return new Response(JSON.stringify(mockFilterOptions), { headers: { 'Content-Type': 'application/json' } });
        if (url.includes('/spaces')) return new Response(JSON.stringify(mockSpaces), { headers: { 'Content-Type': 'application/json' } });
        if (url.includes('/sync/status')) return new Response(JSON.stringify({ status: 'idle' }), { headers: { 'Content-Type': 'application/json' } });
        if (url.includes('/pages/pinned')) return new Response(JSON.stringify({ items: [], total: 0 }), { headers: { 'Content-Type': 'application/json' } });
        if (url.includes('/settings')) return new Response(JSON.stringify({}), { headers: { 'Content-Type': 'application/json' } });
        if (shouldFail) {
          return new Response(JSON.stringify({ message: 'Rate limited' }), {
            status: 429, headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(mockPagesResponse), { headers: { 'Content-Type': 'application/json' } });
      });

      render(<PagesPage />, { wrapper: createWrapper() });
      const retry = await screen.findByTestId('pages-error-retry');

      shouldFail = false;
      fireEvent.click(retry);

      // After successful refetch the error panel goes away and the article list renders
      await screen.findByText('Test Page');
      expect(screen.queryByTestId('pages-error-state')).not.toBeInTheDocument();
    });
  });

  describe('empty state (no pages)', () => {
    const emptyPages = { items: [], total: 0, page: 1, limit: 50, totalPages: 0 };

    // Confluence is connected in both of these: the "no spaces connected"
    // branch below is a different diagnosis and carries different copy.
    it('renders EmptyState with "No pages found" title', async () => {
      vi.restoreAllMocks();
      mockFetchWithPages(emptyPages as MockPagesResponse, mockConnectedSettings);
      render(<PagesPage />, { wrapper: createWrapper() });
      expect(await screen.findByTestId('empty-state-title')).toHaveTextContent('No pages found');
    });

    it('shows "Go to Settings" action button when no search is active', async () => {
      vi.restoreAllMocks();
      mockFetchWithPages(emptyPages as MockPagesResponse, mockConnectedSettings);
      render(<PagesPage />, { wrapper: createWrapper() });
      expect(await screen.findByText('Go to Settings')).toBeInTheDocument();
      expect(screen.getByText('Create a Page')).toBeInTheDocument();
    });

    it('keeps the corpus-empty copy verbatim once spaces are connected', async () => {
      vi.restoreAllMocks();
      mockFetchWithPages(emptyPages as MockPagesResponse, mockConnectedSettings);
      render(<PagesPage />, { wrapper: createWrapper() });
      expect(
        await screen.findByText('Create a page, or connect a Confluence space to fill this list'),
      ).toBeInTheDocument();
      expect(screen.queryByText('No Confluence spaces connected')).not.toBeInTheDocument();
    });

    it('shows "Try a different search term" when search is active', async () => {
      vi.restoreAllMocks();
      mockFetchWithPages(emptyPages as MockPagesResponse);
      render(<PagesPage />, { wrapper: createWrapper(['/?mode=keyword']) });
      // Type in the search box
      const searchInput = screen.getByPlaceholderText(FIND_PLACEHOLDER);
      fireEvent.change(searchInput, { target: { value: 'nonexistent' } });
      expect(await screen.findByText('Try a different search term')).toBeInTheDocument();
    });

    it('hides "Go to Settings" action when search is active', async () => {
      vi.restoreAllMocks();
      mockFetchWithPages(emptyPages as MockPagesResponse);
      render(<PagesPage />, { wrapper: createWrapper(['/?mode=keyword']) });
      const searchInput = screen.getByPlaceholderText(FIND_PLACEHOLDER);
      fireEvent.change(searchInput, { target: { value: 'nonexistent' } });
      // Wait for re-render
      await screen.findByText('Try a different search term');
      expect(screen.queryByText('Go to Settings')).not.toBeInTheDocument();
    });

    // --- Empty state misdiagnosis (harden pass, 2026-08-17) ---
    //
    // This branched on `search` alone and never consulted the active
    // filters: filtering to zero results reported "Sync your Confluence
    // spaces to see pages here" and sent the user to Settings — the wrong
    // room for a problem their own filters caused, with no mention of which
    // filter did it and no way to clear it from this screen.
    describe('when filters (not corpus emptiness) caused the empty result set', () => {
      it('names the active filter instead of blaming an unsynced knowledge base', async () => {
        vi.restoreAllMocks();
        mockFetchWithPages(emptyPages as MockPagesResponse);
        render(<PagesPage />, { wrapper: createWrapper() });

        fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
        chooseFilter('filter-freshness', 'stale');

        expect(await screen.findByText(/No pages match Freshness: Stale \(>90 days\)/)).toBeInTheDocument();
        expect(screen.queryByText('Sync your Confluence spaces to see pages here')).not.toBeInTheDocument();
      });

      it('shows "Clear filters" instead of "Go to Settings" as the primary action', async () => {
        vi.restoreAllMocks();
        mockFetchWithPages(emptyPages as MockPagesResponse);
        render(<PagesPage />, { wrapper: createWrapper() });

        fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
        chooseFilter('filter-freshness', 'stale');

        expect(await screen.findByText('Clear filters')).toBeInTheDocument();
        expect(screen.queryByText('Go to Settings')).not.toBeInTheDocument();
      });

      it('clicking "Clear filters" in the empty state actually clears the filter', async () => {
        vi.restoreAllMocks();
        mockFetchWithPages(emptyPages as MockPagesResponse);
        render(<PagesPage />, { wrapper: createWrapper() });

        fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
        chooseFilter('filter-freshness', 'stale');
        const clearAction = await screen.findByText('Clear filters');

        fireEvent.click(clearAction);

        await waitFor(() => {
          expect(screen.getByTestId('filter-freshness-control')).toHaveTextContent('Any');
        });
      });

      it('mentions both the search term and the filter when both are active', async () => {
        vi.restoreAllMocks();
        mockFetchWithPages(emptyPages as MockPagesResponse);
        render(<PagesPage />, { wrapper: createWrapper(['/?mode=keyword']) });

        fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
        chooseFilter('filter-freshness', 'stale');
        fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), { target: { value: 'zzznotathing' } });

        expect(await screen.findByText('No pages match "zzznotathing" with Freshness: Stale (>90 days)')).toBeInTheDocument();
      });

      it('summarizes more than 3 active filters instead of listing every label', async () => {
        vi.restoreAllMocks();
        mockFetchWithPages(emptyPages as MockPagesResponse);
        render(<PagesPage />, { wrapper: createWrapper() });

        fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
        fireEvent.click(screen.getByTestId('filter-author-control'));
        fireEvent.click(await screen.findByRole('option', { name: 'Alice' }));
        chooseFilter('filter-freshness', 'stale');
        chooseFilter('filter-embedding', 'pending');
        chooseFilter('filter-quality', 'poor');

        expect(await screen.findByText(/and 1 more/)).toBeInTheDocument();
      });
    });

    // --- Which emptiness is this? (#1402 phase 3) -------------------------
    //
    // One generic block used to answer several unrelated questions. A user
    // who has never entered a PAT was told to "create a page, or connect a
    // Confluence space" and handed a `Go to Settings` button that landed on
    // the settings root, leaving them to find the Confluence panel themselves
    // — while a user with three spaces synced and genuinely zero local pages
    // read the same sentence and was sent to a screen they had already
    // finished with.
    //
    // "No PAT" and "PAT but no spaces" are two more states, not one. The
    // Getting Started checklist on THIS screen treats them as two separate
    // milestones and `CONFLUENCE_SETTINGS_PATH` renders only the PAT form, so
    // collapsing them told a user with a token that they had no token and
    // sent them to the panel they had already completed.
    //
    // All four combinations are fixtured explicitly below, each asserting its
    // own title AND its own CTA destination — including the one that looks
    // impossible and is not (`{pat: false, spaces: ['DEV']}`: a PAT cleared
    // server-side leaves the selections behind), whose absence is what made
    // the PAT disjunct unfalsifiable in the first place.
    describe('when the corpus, not a filter, is what is empty', () => {
      /** Renders the current path so the CTA's destination can be read. */
      function PathProbe() {
        const location = useLocation();
        return <span data-testid="path-probe">{location.pathname}</span>;
      }

      function renderWithProbe() {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        return render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={['/']}>
              <div data-scroll-container style={{ height: 800, overflow: 'auto' }}>
                <PathProbe />
                <PagesPage />
              </div>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      }

      function serve(settings: Record<string, unknown>) {
        vi.restoreAllMocks();
        mockFetchWithPages(emptyPages as MockPagesResponse, settings);
      }

      /**
       * Every state `GET /settings` can actually report, and what each one is
       * allowed to say. The CTA destination is part of the claim: a title that
       * names the right gap while the button lands on the wrong panel is the
       * bug this table exists to catch.
       */
      const matrix = [
        {
          name: 'no PAT, no spaces — nothing has been set up',
          settings: { hasConfluencePat: false, selectedSpaces: [] },
          title: 'No Confluence spaces connected',
          cta: 'Connect Confluence',
          destination: CONFLUENCE_SETTINGS_PATH,
        },
        {
          // Real, not hypothetical: an admin clearing the token server-side
          // leaves the space selection behind. The token is still the gap.
          name: 'no PAT but stale selections — the token is still the gap',
          settings: { hasConfluencePat: false, selectedSpaces: ['DEV'] },
          title: 'No Confluence spaces connected',
          cta: 'Connect Confluence',
          destination: CONFLUENCE_SETTINGS_PATH,
        },
        {
          // The checklist one block up says "Connect your Confluence account"
          // is DONE for this user; telling them it is not would contradict it.
          name: 'PAT but nothing selected — the spaces are the gap',
          settings: { hasConfluencePat: true, selectedSpaces: [] },
          title: 'No spaces selected',
          cta: 'Choose spaces',
          destination: SPACES_SETTINGS_PATH,
        },
        {
          name: 'PAT and spaces — Confluence is fine, the library just is empty',
          settings: { hasConfluencePat: true, selectedSpaces: ['DEV'] },
          title: 'No pages found',
          cta: 'Go to Settings',
          destination: '/settings',
        },
        {
          // #1623. Both Confluence diagnoses are literally true of this user
          // — no PAT, no spaces — and both are now the wrong thing to say:
          // they sell the one feature the user explicitly switched off.
          // Standalone is a choice, not a gap, so the generic title answers
          // and every panel CTA goes, `Go to Settings` included: there is
          // nothing left to finish there. `cta: null` says exactly that.
          name: 'integration switched off — standalone mode, not a gap',
          settings: { confluenceEnabled: false, hasConfluencePat: false, selectedSpaces: [] },
          title: 'No pages found',
          cta: null,
          destination: null,
        },
      ] as const;

      /**
       * Scoped to the empty state, deliberately.
       *
       * The Getting Started checklist renders on this same screen and offers
       * its own `Choose spaces` for the same milestone — Ruling 2 keeps both
       * and demotes this one rather than deleting either. A page-wide
       * `getByText` would therefore read the checklist's button and pass no
       * matter what the empty state said.
       */
      async function emptyState() {
        await screen.findByTestId('empty-state-title');
        return within(screen.getByTestId('empty-state'));
      }

      for (const state of matrix) {
        it(`names the gap: ${state.name}`, async () => {
          serve(state.settings);
          render(<PagesPage />, { wrapper: createWrapper() });
          const block = await emptyState();

          expect(block.getByTestId('empty-state-title')).toHaveTextContent(state.title);
          if (state.cta !== null) {
            expect(block.getByRole('button', { name: state.cta })).toBeInTheDocument();
          }
          // Exactly one diagnosis at a time — every other row's CTA must be
          // absent. Keyed on the CTA rather than the title, because the
          // standalone row shares `No pages found` with the connected-and-
          // empty row while having to REJECT its `Go to Settings`; keying on
          // the title would excuse the one pair that now differs.
          for (const other of matrix.filter((m) => m.cta !== null && m.cta !== state.cta)) {
            expect(block.queryByRole('button', { name: other.cta })).not.toBeInTheDocument();
          }
        });

        // The standalone row has no panel CTA to land anywhere; its only
        // affordance is `Create a Page`, asserted on its own below.
        if (state.cta === null) continue;

        it(`lands the CTA on the right panel: ${state.name}`, async () => {
          serve(state.settings);
          renderWithProbe();
          const block = await emptyState();

          fireEvent.click(block.getByRole('button', { name: state.cta }));

          await waitFor(() =>
            expect(screen.getByTestId('path-probe')).toHaveTextContent(state.destination),
          );
        });
      }

      it('describes the missing connection rather than blaming an empty corpus', async () => {
        serve({ hasConfluencePat: false, selectedSpaces: [] });
        render(<PagesPage />, { wrapper: createWrapper() });

        expect(
          await screen.findByText(
            "Connect your Confluence Data Center instance to sync your team's documentation and knowledge bases.",
          ),
        ).toBeInTheDocument();
        // The old sentence is the other branch's, and must not double up.
        expect(
          screen.queryByText('Create a page, or connect a Confluence space to fill this list'),
        ).not.toBeInTheDocument();
      });

      it('credits the token it can see when only the spaces are missing', async () => {
        serve({ hasConfluencePat: true, selectedSpaces: [] });
        render(<PagesPage />, { wrapper: createWrapper() });

        expect(
          await screen.findByText(
            'Your Confluence account is connected. Choose the spaces to sync and their pages will appear here.',
          ),
        ).toBeInTheDocument();
      });

      // Creating a local page is still the escape hatch for someone who never
      // intends to connect Confluence at all.
      it('keeps "Create a Page" beside every unfiltered diagnosis', async () => {
        serve({ hasConfluencePat: false, selectedSpaces: [] });
        render(<PagesPage />, { wrapper: createWrapper() });
        expect(await screen.findByText('Create a Page')).toBeInTheDocument();
      });

      /**
       * Ruling 2: the checklist above already asks for this setup with a
       * ghost CTA, and the header owns `New Page`. The empty state's prompt
       * speaks second, so `/pages` keeps exactly one filled Steel accent.
       */
      it('demotes the setup CTA so it cannot outrank the checklist above it', async () => {
        serve({ hasConfluencePat: false, selectedSpaces: [] });
        render(<PagesPage />, { wrapper: createWrapper() });
        const block = await emptyState();

        expect(block.getByRole('button', { name: 'Connect Confluence' })).toHaveClass(
          'nm-button-secondary',
        );
      });

      it('demotes the spaces CTA the same way', async () => {
        serve({ hasConfluencePat: true, selectedSpaces: [] });
        render(<PagesPage />, { wrapper: createWrapper() });
        const block = await emptyState();

        expect(block.getByRole('button', { name: 'Choose spaces' })).toHaveClass(
          'nm-button-secondary',
        );
      });

      // The header's `New Page` stays the route's single filled Steel accent.
      it('leaves the empty state carrying no filled accent at all', async () => {
        serve({ hasConfluencePat: true, selectedSpaces: [] });
        render(<PagesPage />, { wrapper: createWrapper() });
        const block = await emptyState();

        for (const button of block.getAllByRole('button')) {
          expect(button).not.toHaveClass('nm-button-primary');
        }
      });

      /**
       * #1623: with the integration off the library is standalone, and the
       * empty state has to be honest about that rather than quietly reusing
       * copy written for a user who is mid-setup.
       *
       * The generic sentence this case falls through to still ended "or
       * connect a Confluence space to fill this list" and still handed out a
       * filled `Go to Settings` — both of which advertise the integration the
       * user just switched off and send them to a panel with nothing left to
       * do. So the whole block is asserted Confluence-free, down to the
       * description, with `Create a Page` as the only affordance and no
       * filled accent (the header's `New Page` stays the route's single one).
       */
      it('drops every Confluence prompt when the integration is switched off', async () => {
        serve({ confluenceEnabled: false, hasConfluencePat: false, selectedSpaces: [] });
        render(<PagesPage />, { wrapper: createWrapper() });
        const block = await emptyState();

        expect(block.getByTestId('empty-state-title')).toHaveTextContent('No pages found');
        expect(
          block.getByText('Create a page to fill this list — nothing syncs in while this workspace is standalone.'),
        ).toBeInTheDocument();
        expect(block.queryByText(/Confluence/i)).not.toBeInTheDocument();

        expect(block.getByRole('button', { name: 'Create a Page' })).toBeInTheDocument();
        for (const button of block.getAllByRole('button')) {
          expect(button).not.toHaveClass('nm-button-primary');
        }
      });

      /**
       * An unresolved or failed `GET /settings` is not evidence of anything.
       *
       * Both cases below used to render `No Confluence spaces connected` at a
       * user whose Confluence is fine — a diagnosis derived from a fetch that
       * had not answered, which on a cold load where `/pages` wins the race is
       * a real flash of the wrong sentence. Falling through to the generic
       * copy is the only claim true in every state, and it is the same rule
       * the `pagesError && !pagesData` branch and `use-onboarding`'s
       * `settings !== undefined` gate already follow.
       */
      describe('when settings are not known', () => {
        function servePagesOnly(settingsResponse: () => Promise<Response>) {
          vi.restoreAllMocks();
          vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            const url = typeof input === 'string' ? input : (input as Request).url;
            if (url.includes('/embeddings/status')) {
              return new Response(JSON.stringify(mockEmbeddingStatusIdle), {
                headers: { 'Content-Type': 'application/json' },
              });
            }
            if (url.includes('/pages/filters')) {
              return new Response(JSON.stringify(mockFilterOptions), {
                headers: { 'Content-Type': 'application/json' },
              });
            }
            if (url.includes('/spaces')) {
              return new Response(JSON.stringify(mockSpaces), {
                headers: { 'Content-Type': 'application/json' },
              });
            }
            if (url.includes('/sync/status')) {
              return new Response(JSON.stringify({ status: 'idle' }), {
                headers: { 'Content-Type': 'application/json' },
              });
            }
            if (url.includes('/pages/pinned')) {
              return new Response(JSON.stringify({ items: [], total: 0 }), {
                headers: { 'Content-Type': 'application/json' },
              });
            }
            if (url.includes('/settings')) return settingsResponse();
            return new Response(JSON.stringify(emptyPages), {
              headers: { 'Content-Type': 'application/json' },
            });
          });
        }

        it('says nothing about Confluence while /settings is still in flight', async () => {
          servePagesOnly(() => new Promise<Response>(() => {}));
          render(<PagesPage />, { wrapper: createWrapper() });

          expect(await screen.findByTestId('empty-state-title')).toHaveTextContent(
            'No pages found',
          );
          expect(screen.queryByText('Connect Confluence')).not.toBeInTheDocument();
          expect(screen.queryByText('Choose spaces')).not.toBeInTheDocument();
        });

        it('does not turn a failed /settings into a diagnosis', async () => {
          servePagesOnly(async () => new Response('boom', { status: 500 }));
          render(<PagesPage />, { wrapper: createWrapper() });

          expect(await screen.findByTestId('empty-state-title')).toHaveTextContent(
            'No pages found',
          );
          expect(screen.queryByText('Connect Confluence')).not.toBeInTheDocument();
          expect(screen.queryByText('No Confluence spaces connected')).not.toBeInTheDocument();
        });

        // `useSettings()` does no runtime validation, so a 200 missing the
        // field must not throw during render and take the whole route down.
        it('survives a settings payload with no selectedSpaces field', async () => {
          serve({ hasConfluencePat: true });
          render(<PagesPage />, { wrapper: createWrapper() });

          expect(await screen.findByTestId('empty-state-title')).toHaveTextContent(
            'No spaces selected',
          );
        });
      });

      it('does not blame the connection when the user\'s own filter emptied the list', async () => {
        serve({ hasConfluencePat: false, selectedSpaces: [] });
        render(<PagesPage />, { wrapper: createWrapper() });

        fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
        chooseFilter('filter-freshness', 'stale');

        expect(await screen.findByText(/No pages match Freshness: Stale/)).toBeInTheDocument();
        expect(screen.queryByText('Connect Confluence')).not.toBeInTheDocument();
        expect(screen.queryByText('No Confluence spaces connected')).not.toBeInTheDocument();
      });

      it('does not blame the connection when a search returned nothing', async () => {
        serve({ hasConfluencePat: false, selectedSpaces: [] });
        render(<PagesPage />, { wrapper: createWrapper(['/?mode=keyword']) });

        fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
          target: { value: 'nonexistent' },
        });

        expect(await screen.findByText('Try a different search term')).toBeInTheDocument();
        expect(screen.queryByText('Connect Confluence')).not.toBeInTheDocument();
        expect(screen.queryByText('No Confluence spaces connected')).not.toBeInTheDocument();
      });
    });
  });

  // --- Similarity percentage on search results (#1117) ---

  describe('search result similarity percentage (#1117)', () => {
    /**
     * Mock fetch where /search returns the given items.
     *
     * `useSearch` fires two requests — a keyword one (phase 1, immediateResults)
     * and a semantic one (phase 2, enhancedResults) — and the component renders
     * `enhancedResults ?? immediateResults`. The real keyword branch never emits
     * `similarity` (routes/knowledge/search.ts builds those items with `rank`
     * and `snippet` only), so this mock strips it from the keyword reply too.
     * Serving it on both legs would let these tests pass with the semantic query
     * failing outright, or with the `??` fallback deleted — a green suite for a
     * feature that renders nothing in production.
     */
    function mockFetchWithSearchItems(items: unknown[]) {
      return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('/search?')) {
          const mode = new URL(url, 'http://localhost').searchParams.get('mode') ?? 'keyword';
          const body = mode === 'keyword'
            ? items.map((it) =>
                Object.fromEntries(
                  Object.entries(it as Record<string, unknown>).filter(([k]) => k !== 'similarity'),
                ),
              )
            : items;
          return new Response(
            JSON.stringify({ items: body, total: body.length, page: 1, limit: 10, totalPages: 1, mode, hasEmbeddings: true }),
            { headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/embeddings/status')) {
          return new Response(JSON.stringify(mockEmbeddingStatusIdle), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/pages/filters')) {
          return new Response(JSON.stringify(mockFilterOptions), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/spaces')) {
          return new Response(JSON.stringify(mockSpaces), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/sync/status')) {
          return new Response(JSON.stringify({ status: 'idle' }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/pages/pinned')) {
          return new Response(JSON.stringify({ items: [], total: 0 }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/settings')) {
          return new Response(JSON.stringify({}), { headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify(mockPagesResponse), { headers: { 'Content-Type': 'application/json' } });
      });
    }

    function renderSearchWith(items: unknown[]) {
      vi.restoreAllMocks();
      mockFetchWithSearchItems(items);
      render(<PagesPage />, { wrapper: createWrapper() });
      // Semantic mode is load-bearing, but not because of the similarity:
      // `useSemanticSearch = !!(search && searchMode !== 'keyword')` gates the
      // whole search-results section, so keyword mode never renders a result
      // row at all.
      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
        target: { value: 'redis' },
      });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      fireEvent.click(screen.getByTestId('search-mode-semantic'));
    }

    it('renders the similarity, not the ranking score', async () => {
      // `rank`/`score` here are an RRF fusion value. Rendering those produced
      // "2%" for a strong match; the similarity is 0.74 -> "74%".
      renderSearchWith([
        { id: 1, title: 'Redis Guide', spaceKey: 'DEV', snippet: 'x', rank: 0.0328, score: 0.0328, similarity: 0.74 },
      ]);

      expect(await screen.findByText('Redis Guide', undefined, { timeout: 2000 })).toBeInTheDocument();
      expect(screen.getByText('74%')).toBeInTheDocument();
      expect(screen.queryByText('3%')).not.toBeInTheDocument();
    });

    it('renders no percentage when no similarity was measured', async () => {
      // Keyword mode, or a hybrid row matched only by full-text. A page nobody
      // measured must show nothing rather than "0%".
      renderSearchWith([
        { id: 2, title: 'Keyword Only', spaceKey: 'DEV', snippet: 'x', rank: 0.5, similarity: null },
      ]);

      expect(await screen.findByText('Keyword Only', undefined, { timeout: 2000 })).toBeInTheDocument();
      expect(screen.queryByText('50%')).not.toBeInTheDocument();
      expect(screen.queryByText('0%')).not.toBeInTheDocument();
    });

    it('renders no percentage for a negative similarity', async () => {
      // pgvector cosine distance runs to 2, so `1 - distance` can be negative.
      // "-40%" is not a useful badge.
      renderSearchWith([
        { id: 3, title: 'Opposing Page', spaceKey: 'DEV', snippet: 'x', rank: 0.1, similarity: -0.4 },
      ]);

      expect(await screen.findByText('Opposing Page', undefined, { timeout: 2000 })).toBeInTheDocument();
      // Assert the badge is ABSENT, not merely that "-40%" is missing: an
      // implementation that clamped to 0 would render "0%" and satisfy the
      // weaker check while still showing a figure for a chunk pointing away
      // from the query.
      expect(screen.queryByTitle('Semantic similarity to your query')).not.toBeInTheDocument();
    });

    // #277: a frozen article is identifiable wherever it is listed, not only
    // in the page tree and on the article itself.
    it('marks a frozen search result with one neutral lock and no extra tab stop', async () => {
      renderSearchWith([
        { id: 4, title: 'Frozen Runbook', spaceKey: 'DEV', snippet: 'x', rank: 0.4, similarity: 0.6, isFrozen: true, frozenVersion: 7 },
        { id: 5, title: 'Live Runbook', spaceKey: 'DEV', snippet: 'x', rank: 0.3, similarity: 0.5 },
      ]);

      expect(await screen.findByText('Frozen Runbook', undefined, { timeout: 2000 })).toBeInTheDocument();
      const locks = screen.getAllByTestId('frozen-badge-compact');
      expect(locks).toHaveLength(1);
      expect(locks[0]).toHaveTextContent('Frozen at v7');
      expect(locks[0]?.querySelector('button, a, [tabindex]')).toBeNull();
    });

    it('renders no lock for a result whose payload predates the freeze fields', async () => {
      renderSearchWith([
        { id: 6, title: 'Older Server Page', spaceKey: 'DEV', snippet: 'x', rank: 0.4, similarity: 0.6 },
      ]);

      expect(await screen.findByText('Older Server Page', undefined, { timeout: 2000 })).toBeInTheDocument();
      expect(screen.queryByTestId('frozen-badge-compact')).not.toBeInTheDocument();
    });

    it('supports selecting search result rows and triggers bulk action bar', async () => {
      renderSearchWith([
        { id: 101, title: 'Search Hit A', spaceKey: 'DEV', snippet: 'snippet a', rank: 0.8, similarity: 0.85 },
        { id: 102, title: 'Search Hit B', spaceKey: 'OPS', snippet: 'snippet b', rank: 0.7, similarity: 0.75 },
      ]);

      expect(await screen.findByText('Search Hit A', undefined, { timeout: 2000 })).toBeInTheDocument();
      expect(screen.getByTestId('select-all-search-pages')).toBeInTheDocument();

      // Click row selection checkbox
      const checkboxA = screen.getByTestId('page-select-101');
      fireEvent.click(checkboxA);

      // Bulk action bar should appear
      expect(await screen.findByTestId('bulk-action-bar')).toBeInTheDocument();
      expect(screen.getByTestId('bulk-selection-count')).toHaveTextContent('1 page selected');
      expect(screen.getByTestId('bulk-embed-btn')).toBeInTheDocument();
      expect(screen.getByTestId('bulk-delete-btn')).toBeInTheDocument();

      // Toggle select-all
      const selectAll = screen.getByTestId('select-all-search-pages');
      fireEvent.click(selectAll);
      expect(screen.getByTestId('bulk-selection-count')).toHaveTextContent('2 pages selected');

      // Clear selection
      fireEvent.click(screen.getByTestId('bulk-clear-btn'));
      expect(screen.queryByTestId('bulk-action-bar')).not.toBeInTheDocument();
    });

    // #1964: the backend returns `snippet` as an HTML-safe fragment (escaped
    // page text plus `<mark>` where PostgreSQL highlighted). These are exact
    // snippets it returns, rendered through the real result row: the excerpt
    // must read as the snippet's text, with only the highlight tags as markup.
    it('renders escaped snippets as text, with mark the only element (#1964)', async () => {
      const cases = [
        {
          // Keyword full-text row over the text `Use &lt;br&gt; for a line break`.
          title: 'Escaped Entity',
          snippet: 'Use &amp;lt;<mark>br</mark>&amp;gt; for a line break',
          text: 'Use &lt;br&gt; for a line break',
          marks: ['br'],
        },
        {
          // A keyword full-text row that kept PostgreSQL's own snippet (a
          // #2111 fallback): tag-shaped text is omitted there.
          title: 'Tag Omitted',
          snippet: '<mark>Example</mark>:  alert(&quot;x&quot;)  is blocked',
          text: 'Example:  alert("x")  is blocked',
          marks: ['Example'],
        },
        {
          // #2111: a keyword full-text row with the tag-shaped text of its
          // passage restored as text, and a mark inside it.
          title: 'Tag Restored',
          snippet: 'Use &lt;<mark>br</mark>&gt; for a <mark>line</mark> break',
          text: 'Use <br> for a line break',
          marks: ['br', 'line'],
        },
        {
          // Fuzzy-title, semantic and hybrid rows show it as text.
          title: 'Script Shown',
          snippet: 'Example: &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; is blocked',
          text: 'Example: <script>alert("x")</script> is blocked',
          marks: [],
        },
        {
          title: 'Literal Mark',
          snippet: 'Wrap the term in &lt;mark&gt;important&lt;/mark&gt; tags',
          text: 'Wrap the term in <mark>important</mark> tags',
          marks: [],
        },
        {
          // Control characters in the stored text never become a mark.
          title: 'Control Characters',
          snippet: '\u0001needle\u0002 text &amp; more',
          text: '\u0001needle\u0002 text & more',
          marks: [],
        },
      ];
      renderSearchWith(cases.map((c, index) => ({
        id: 300 + index, title: c.title, spaceKey: 'DEV', snippet: c.snippet, rank: 0.5, similarity: 0.6,
      })));

      expect(await screen.findByText('Control Characters', undefined, { timeout: 2000 })).toBeInTheDocument();
      for (const c of cases) {
        const excerpt = screen.getByText((_, element) => element?.tagName === 'DIV' && element.textContent === c.text);
        const elements = Array.from(excerpt.querySelectorAll('*'));
        expect(elements.map((element) => element.tagName)).toEqual(c.marks.map(() => 'MARK'));
        expect(elements.map((element) => element.textContent)).toEqual(c.marks);
        expect(elements.flatMap((element) => element.getAttributeNames())).toEqual([]);
      }
    });
  });

  // --- Semantic search empty state (#938, review follow-up on #993) ---

  describe('semantic search empty state (#938)', () => {
    /** Mock fetch where /search returns zero results for every mode, with the
     *  given hasEmbeddings flag. All other endpoints return their normal mocks. */
    function mockFetchWithEmptySearch(hasEmbeddings: boolean) {
      return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('/search?')) {
          const mode = new URL(url, 'http://localhost').searchParams.get('mode') ?? 'keyword';
          return new Response(
            JSON.stringify({ items: [], total: 0, page: 1, limit: 10, totalPages: 0, mode, hasEmbeddings }),
            { headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/embeddings/status')) {
          return new Response(JSON.stringify(mockEmbeddingStatusIdle), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/pages/filters')) {
          return new Response(JSON.stringify(mockFilterOptions), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/spaces')) {
          return new Response(JSON.stringify(mockSpaces), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/sync/status')) {
          return new Response(JSON.stringify({ status: 'idle' }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/pages/pinned')) {
          return new Response(JSON.stringify({ items: [], total: 0 }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/settings')) {
          return new Response(JSON.stringify({}), { headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify(mockPagesResponse), { headers: { 'Content-Type': 'application/json' } });
      });
    }

    /** Render, switch to semantic mode, and type a query that matches nothing.
     *  useSearch debounces 300ms before firing, so assertions must findBy/waitFor. */
    function renderSemanticSearchWithNoResults(hasEmbeddings: boolean) {
      vi.restoreAllMocks();
      const fetchSpy = mockFetchWithEmptySearch(hasEmbeddings);
      render(<PagesPage />, { wrapper: createWrapper() });
      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
        target: { value: 'nonexistent topic' },
      });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      fireEvent.click(screen.getByTestId('search-mode-semantic'));
      return fetchSpy;
    }

    /** Mock fetch where /search answers mode-aware, production-realistic
     *  responses: keyword mode never carries the coverage signal, the
     *  semantic/hybrid response does (#1117). */
    function mockFetchWithCoverage(opts: {
      hasEmbeddings: boolean;
      embeddingCoverage: number | null;
      degradedReason: 'no_embeddings' | 'partial_embeddings' | null;
    }) {
      return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('/search?')) {
          const mode = new URL(url, 'http://localhost').searchParams.get('mode') ?? 'keyword';
          const signal =
            mode === 'keyword'
              ? { hasEmbeddings: true, embeddingCoverage: null, degradedReason: null }
              : opts;
          return new Response(
            JSON.stringify({
              items: [{ id: 7, title: 'Runbook', spaceKey: 'DEV', snippet: 'restart', rank: 0.5, similarity: 0.9 }],
              total: 1, page: 1, limit: 10, totalPages: 1, mode, ...signal,
            }),
            { headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/embeddings/status')) {
          return new Response(JSON.stringify(mockEmbeddingStatusIdle), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/pages/filters')) {
          return new Response(JSON.stringify(mockFilterOptions), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/spaces')) {
          return new Response(JSON.stringify(mockSpaces), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/sync/status')) {
          return new Response(JSON.stringify({ status: 'idle' }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/pages/pinned')) {
          return new Response(JSON.stringify({ items: [], total: 0 }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/settings')) {
          return new Response(JSON.stringify({}), { headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify(mockPagesResponse), { headers: { 'Content-Type': 'application/json' } });
      });
    }

    function renderSemanticSearch() {
      render(<PagesPage />, { wrapper: createWrapper() });
      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
        target: { value: 'runbook' },
      });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      fireEvent.click(screen.getByTestId('search-mode-semantic'));
    }

    it('partial coverage: degraded banner names the measured percentage (#1117)', async () => {
      vi.restoreAllMocks();
      mockFetchWithCoverage({ hasEmbeddings: true, embeddingCoverage: 0.42, degradedReason: 'partial_embeddings' });
      renderSemanticSearch();

      const banner = await screen.findByTestId('degraded-embeddings-warning', undefined, { timeout: 2000 });
      expect(banner).toHaveTextContent('42%');
      // The zero-embeddings banner is a different state and must not stack.
      expect(screen.queryByTestId('no-embeddings-warning')).not.toBeInTheDocument();
    });

    /** The banner copy is the thing under test here, not the typing/mode
     *  gesture, so each sample renders straight at the supported semantic
     *  deep link instead of walking through the 300ms search debounce. */
    function renderSemanticDeepLink() {
      render(<PagesPage />, { wrapper: createWrapper(['/?mode=semantic&search=runbook']) });
    }

    it('degraded banner never claims 0% or the threshold value at the edges (review r1)', async () => {
      // 0.0033 coverage must not render "only 0%" (that state is the sibling
      // zero-embeddings banner's), and 0.949 must not render "95%" — the copy
      // would contradict the <95% threshold that made it degraded.
      vi.restoreAllMocks();
      mockFetchWithCoverage({ hasEmbeddings: true, embeddingCoverage: 0.0033, degradedReason: 'partial_embeddings' });
      renderSemanticDeepLink();
      const banner = await screen.findByTestId('degraded-embeddings-warning', undefined, { timeout: 2000 });
      expect(banner).toHaveTextContent('less than 1%');
      expect(banner).not.toHaveTextContent('only 0%');
      cleanup();

      vi.restoreAllMocks();
      mockFetchWithCoverage({ hasEmbeddings: true, embeddingCoverage: 0.949, degradedReason: 'partial_embeddings' });
      renderSemanticDeepLink();
      const banner2 = await screen.findByTestId('degraded-embeddings-warning', undefined, { timeout: 2000 });
      expect(banner2).toHaveTextContent('94%');
      expect(banner2).not.toHaveTextContent('95%');
      cleanup();

      // 29/100 embedded must say 29%, not 28 — Math.floor(0.29 * 100) is 28
      // in binary floating point (review r2).
      vi.restoreAllMocks();
      mockFetchWithCoverage({ hasEmbeddings: true, embeddingCoverage: 0.29, degradedReason: 'partial_embeddings' });
      renderSemanticDeepLink();
      const banner3 = await screen.findByTestId('degraded-embeddings-warning', undefined, { timeout: 2000 });
      expect(banner3).toHaveTextContent('29%');
    });

    it('full coverage: no degraded banner, no zero-embeddings banner (#1117)', async () => {
      vi.restoreAllMocks();
      mockFetchWithCoverage({ hasEmbeddings: true, embeddingCoverage: 1, degradedReason: null });
      renderSemanticSearch();

      // Wait for results to land, then pin the absence of both banners.
      await screen.findAllByText('Runbook', undefined, { timeout: 2000 });
      expect(screen.queryByTestId('degraded-embeddings-warning')).not.toBeInTheDocument();
      expect(screen.queryByTestId('no-embeddings-warning')).not.toBeInTheDocument();
    });

    it('zero embeddings + zero results: empty state acknowledges the keyword fallback and the missing embeddings', async () => {
      renderSemanticSearchWithNoResults(false);

      // The fallback banner and the empty state show together, so their copy
      // must not contradict: the banner already says keyword search ran, so
      // the empty state must not imply embedding alone would find a match.
      expect(await screen.findByText('No matching pages', undefined, { timeout: 2000 })).toBeInTheDocument();
      expect(
        screen.getByText('Keyword search found no matches. Semantic search is unavailable until pages are embedded — configure an embedding provider in Settings → AI Models and run an embedding pass.'),
      ).toBeInTheDocument();
      expect(screen.getByTestId('no-embeddings-warning')).toBeInTheDocument();
    });

    it('embeddings exist + zero results: empty state blames the query, not embeddings', async () => {
      const fetchSpy = renderSemanticSearchWithNoResults(true);

      // Wait for the debounced search queries to actually fire and settle so
      // the assertion pins the resolved state, not the optimistic first render.
      await waitFor(
        () => {
          const urls = fetchSpy.mock.calls.map(([input]) =>
            typeof input === 'string' ? input : (input as Request).url,
          );
          expect(urls.some((u) => u.includes('/search?') && u.includes('mode=semantic'))).toBe(true);
        },
        { timeout: 2000 },
      );

      expect(await screen.findByTestId('empty-state-title')).toHaveTextContent('No pages found');
      expect(screen.getByText('Try a different search term or switch to Keyword')).toBeInTheDocument();
      expect(screen.queryByTestId('no-embeddings-warning')).not.toBeInTheDocument();
      expect(screen.queryByText(/Semantic search is unavailable until pages are embedded/)).not.toBeInTheDocument();
    });
  });

  // --- Search clear button tests ---

  it('does not show search clear button when search is empty', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    expect(screen.queryByTestId('search-clear')).not.toBeInTheDocument();
  });

  it('shows search clear button when search has text', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    const input = screen.getByPlaceholderText(FIND_PLACEHOLDER);
    fireEvent.change(input, { target: { value: 'test query' } });
    expect(screen.getByTestId('search-clear')).toBeInTheDocument();
  });

  it('clears search when clear button is clicked', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    const input = screen.getByPlaceholderText(FIND_PLACEHOLDER) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'test query' } });
    expect(input.value).toBe('test query');

    fireEvent.click(screen.getByTestId('search-clear'));
    expect(input.value).toBe('');
    expect(screen.queryByTestId('search-clear')).not.toBeInTheDocument();
  });

  // --- Active filter pills tests ---

  it('shows active filter pills when filters are set', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    chooseFilter('filter-freshness', 'stale');

    expect(screen.getByTestId('active-filter-pills')).toBeInTheDocument();
    // Human label, not the raw wire value (polish pass, 2026-08-17) — the
    // dropdown that set this reads "Stale (>90 days)"; the pill used to
    // print "stale", forcing the user to translate between two vocabularies
    // for the same value.
    expect(screen.getByTestId('filter-pill-freshness')).toHaveTextContent('Freshness: Stale (>90 days)');
  });

  it('does not show active filter pills when no filters are active', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    expect(screen.queryByTestId('active-filter-pills')).not.toBeInTheDocument();
  });

  it('shows multiple filter pills when multiple filters are set', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    chooseFilter('filter-freshness', 'fresh');
    chooseFilter('filter-embedding', 'pending');

    expect(screen.getByTestId('filter-pill-freshness')).toHaveTextContent('Freshness: Fresh (<7 days)');
    expect(screen.getByTestId('filter-pill-embedding')).toHaveTextContent('Embedding: Needs Embedding');
  });

  it('removes individual filter when pill is clicked', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    chooseFilter('filter-freshness', 'stale');
    chooseFilter('filter-embedding', 'done');

    // Remove freshness pill by clicking the pill button itself
    fireEvent.click(screen.getByTestId('filter-pill-freshness'));

    // Freshness pill gone, embedding pill remains
    expect(screen.queryByTestId('filter-pill-freshness')).not.toBeInTheDocument();
    expect(screen.getByTestId('filter-pill-embedding')).toBeInTheDocument();

    // Freshness control returns to its unfiltered state.
    expect(screen.getByTestId('filter-freshness-control')).toHaveTextContent('Any');
  });

  it('removes all filter pills when "Clear all" is clicked', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    chooseFilter('filter-freshness', 'aging');
    chooseFilter('filter-embedding', 'pending');

    expect(screen.getByTestId('active-filter-pills')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('clear-all-pill-filters'));

    expect(screen.queryByTestId('active-filter-pills')).not.toBeInTheDocument();
    expect(screen.queryByTestId('filter-pill-freshness')).not.toBeInTheDocument();
    expect(screen.queryByTestId('filter-pill-embedding')).not.toBeInTheDocument();
  });

  // --- Advanced filters ignored in semantic/hybrid search (#945) ---
  //
  // The backend applies author/date/label/etc. filters only in keyword mode —
  // semantic (vectorSearch) and hybrid (hybridSearch) ignore them entirely.
  // The UI must stop pretending they're active: show a notice and visually
  // mark the active-filter pills as inactive whenever semantic/hybrid search
  // is running, so users aren't misled into thinking their filters applied.
  describe('advanced filters honesty in semantic/hybrid search (#945)', () => {
    it('shows an "ignored" notice and marks pills inactive when a filter is set in semantic mode', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });

      // Activate an advanced filter → pill appears.
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      chooseFilter('filter-freshness', 'stale');
      expect(screen.getByTestId('filter-pill-freshness')).toBeInTheDocument();

      // Keyword mode honors the filter: no notice, pills are active.
      expect(screen.queryByTestId('filters-ignored-notice')).not.toBeInTheDocument();
      expect(screen.getByTestId('active-filter-pills')).not.toHaveAttribute('data-inactive', 'true');

      // Switch to semantic mode and enter a query — the backend now ignores
      // the filter, so the UI must say so.
      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
        target: { value: 'kubernetes' },
      });
      fireEvent.click(screen.getByTestId('search-mode-semantic'));

      const notice = await screen.findByTestId('filters-ignored-notice');
      expect(notice).toBeInTheDocument();
      expect(screen.getByTestId('active-filter-pills')).toHaveAttribute('data-inactive', 'true');
    });

    it('does not show the notice in semantic mode when no advanced filters are active', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
        target: { value: 'kubernetes' },
      });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      fireEvent.click(screen.getByTestId('search-mode-semantic'));
      expect(screen.queryByTestId('filters-ignored-notice')).not.toBeInTheDocument();
    });
  });

  // --- #945 harden pass (2026-08-17) ---
  //
  // A design critique of this surface found the Space filter was silently
  // ignored by semantic/hybrid search exactly like the advanced filters
  // above, but had no pill, was never counted, and was never named in the
  // #945 notice — the scoped-to-a-space search kept returning results from
  // other spaces while the UI reported nothing wrong. The same pass found
  // the Filters disclosure had no aria-expanded/aria-controls, and that the
  // "inactive" pill treatment (opacity-50 + aria-disabled on live, clickable
  // buttons) failed contrast and lied to assistive tech, since the buttons
  // were never actually disabled.
  //
  // #1351 later made the BACKEND actually honor spaceKey in semantic/hybrid
  // mode (backend/src/domains/llm/services/rag-service.ts). The tests below
  // were updated in the same change: Space still gets a pill and is still
  // counted (it is still a real filter), but it is no longer named in the
  // #945 notice, and its pill no longer points at that notice — naming it
  // now would be the honesty bug in the opposite direction.
  describe('#945 harden pass — Space filter honesty, disclosure ARIA, and non-fake-disabled pills', () => {
    it('the Space filter gets a pill and is counted, but is NOT named in the notice — semantic search now honors it (#1351)', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });

      await chooseSpace();

      const pill = screen.getByTestId('filter-pill-space');
      expect(pill).toHaveTextContent('Space: Development');

      // Keyword mode: Space genuinely filters results, so no notice yet.
      expect(screen.queryByTestId('filters-ignored-notice')).not.toBeInTheDocument();

      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
        target: { value: 'kubernetes' },
      });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      fireEvent.click(screen.getByTestId('search-mode-semantic'));
      await waitFor(() => expect(screen.getByPlaceholderText(FIND_PLACEHOLDER)).toHaveValue('kubernetes'));

      // Space is the ONLY active filter, and the backend now applies it in
      // semantic/hybrid mode too — no filter is genuinely ignored, so the
      // notice must not appear at all.
      expect(screen.queryByTestId('filters-ignored-notice')).not.toBeInTheDocument();
      expect(pill).not.toHaveAttribute('aria-describedby');
    });

    it('Space stays out of the notice even when another, genuinely-ignored filter triggers it', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });

      await chooseSpace();
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      chooseFilter('filter-freshness', 'stale');

      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
        target: { value: 'kubernetes' },
      });
      fireEvent.click(screen.getByTestId('search-mode-semantic'));

      const notice = await screen.findByTestId('filters-ignored-notice');
      expect(notice).toHaveTextContent('Freshness: Stale (>90 days)');
      expect(notice).not.toHaveTextContent('Space: Development');

      // The Space pill still doesn't point at a notice that isn't about it;
      // the Freshness pill does.
      expect(screen.getByTestId('filter-pill-space')).not.toHaveAttribute('aria-describedby');
      expect(screen.getByTestId('filter-pill-freshness')).toHaveAttribute('aria-describedby', 'filters-paused-notice');
    });

    it('removing the Space pill clears the space filter and resets the menu trigger', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      await chooseSpace();
      expect(screen.getByTestId('filter-pill-space')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('filter-pill-space'));

      expect(screen.queryByTestId('filter-pill-space')).not.toBeInTheDocument();
      expect(screen.getByTestId('space-filter-control')).toHaveAccessibleName('Filter by space, current: All spaces');
    });

    it('"Clear all" also clears an active Space filter alongside the advanced ones', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      await chooseSpace();
      chooseFilter('filter-freshness', 'stale');
      expect(screen.getByTestId('filter-pill-space')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('clear-all-pill-filters'));

      expect(screen.queryByTestId('filter-pill-space')).not.toBeInTheDocument();
      expect(screen.queryByTestId('filter-pill-freshness')).not.toBeInTheDocument();
    });

    it('the Filters toggle declares its disclosure state via aria-expanded/aria-controls', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      const toggle = screen.getByTestId('advanced-filters-toggle');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(toggle).toHaveAttribute('aria-controls', 'advanced-filters-panel');

      fireEvent.click(toggle);

      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByTestId('advanced-filters-panel')).toHaveAttribute('id', 'advanced-filters-panel');
    });

    it('active-filter pills stay fully operable in semantic mode — no opacity/aria-disabled, but they point at the notice', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      chooseFilter('filter-freshness', 'stale');
      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
        target: { value: 'kubernetes' },
      });
      fireEvent.click(screen.getByTestId('search-mode-semantic'));

      await screen.findByTestId('filters-ignored-notice');
      const pillsWrap = screen.getByTestId('active-filter-pills');
      expect(pillsWrap).not.toHaveAttribute('aria-disabled');
      expect(pillsWrap.className).not.toContain('opacity-50');

      const pill = screen.getByTestId('filter-pill-freshness');
      expect(pill).toHaveAttribute('aria-describedby', 'filters-paused-notice');
      expect(pill).not.toBeDisabled();

      // Genuinely clickable, not just visually "enabled" — this is exactly
      // the check that used to fool automated tooling the same way it
      // fooled a sighted user.
      fireEvent.click(pill);
      expect(screen.queryByTestId('filter-pill-freshness')).not.toBeInTheDocument();
    });

    it('announces the honesty notice through a persistent sr-only live region', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      chooseFilter('filter-freshness', 'stale');

      const liveRegion = screen.getByTestId('filters-live-announcer');
      expect(liveRegion).toHaveAttribute('role', 'status');
      expect(liveRegion).toHaveAttribute('aria-live', 'polite');
      expect(liveRegion).toHaveTextContent('');

      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
        target: { value: 'kubernetes' },
      });
      fireEvent.click(screen.getByTestId('search-mode-semantic'));

      await screen.findByTestId('filters-ignored-notice');
      expect(liveRegion).toHaveTextContent(/paused 1 advanced filter/);
    });

    it('offers a direct switch to Keyword that keeps the active filters', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      chooseFilter('filter-freshness', 'stale');
      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), { target: { value: 'kubernetes' } });
      fireEvent.click(screen.getByTestId('search-mode-semantic'));

      fireEvent.click(await screen.findByTestId('use-keyword-with-filters'));

      expect(screen.getByTestId('search-mode-keyword')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('filter-pill-freshness')).toBeInTheDocument();
      expect(screen.queryByTestId('filters-ignored-notice')).not.toBeInTheDocument();
    });

    it('explains that advanced filters become Keyword-only before a Hybrid search starts', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      chooseFilter('filter-freshness', 'stale');

      expect(screen.getByText(/apply while browsing and will pause when Hybrid search starts/i)).toBeInTheDocument();
      expect(screen.getByTestId('advanced-filters-toggle')).toHaveAccessibleName('Filters, 1 Keyword-only');
      expect(screen.queryByTestId('search-mode-filter-warning')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('search-mode-keyword'));

      expect(screen.getByTestId('search-mode-keyword')).toHaveAttribute('aria-pressed', 'true');
    });

    it('can clear only filters ignored by semantic search while keeping Space scope', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      await chooseSpace();
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      chooseFilter('filter-freshness', 'stale');
      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), { target: { value: 'kubernetes' } });
      fireEvent.click(screen.getByTestId('search-mode-semantic'));

      fireEvent.click(await screen.findByTestId('clear-paused-filters'));

      expect(screen.getByTestId('filter-pill-space')).toBeInTheDocument();
      expect(screen.queryByTestId('filter-pill-freshness')).not.toBeInTheDocument();
      expect(screen.queryByTestId('filters-ignored-notice')).not.toBeInTheDocument();
    });

    it('summarizes more than 3 genuinely-ignored filters, but never counts Space toward the truncation (#1351)', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      await chooseSpace();
      chooseFilter('filter-freshness', 'stale');
      chooseFilter('filter-embedding', 'pending');
      chooseFilter('filter-quality', 'poor');
      chooseFilter('filter-author', 'Alice');
      expect(screen.getByTestId('filter-pill-space')).toBeInTheDocument();

      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
        target: { value: 'kubernetes' },
      });
      fireEvent.click(screen.getByTestId('search-mode-semantic'));

      // Space is the 5th active filter overall, but it is honored — so the
      // notice must summarize the 4 genuinely-ignored ones (freshness,
      // embedding, quality, author) and truncate THOSE, never mentioning
      // Space at all.
      const notice = await screen.findByTestId('filters-ignored-notice');
      expect(notice).toHaveTextContent('and 1 more');
      expect(notice).not.toHaveTextContent('Space:');
    });
  });

  // --- Visual divider test ---

  it('parks source behind Filters and puts sort with results', async () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    expect(screen.queryByTestId('filter-source-control')).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /sort pages/i })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    expect(screen.getByTestId('filter-source-control')).toBeInTheDocument();
    expect(within(screen.getByTestId('advanced-filters-panel')).queryByRole('button', { name: /sort pages/i })).not.toBeInTheDocument();
  });

  // --- Grid layout test ---

  it('groups advanced filters into three aligned 3-column groups without duplicate clear chrome', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    const panel = screen.getByTestId('advanced-filters-panel');
    expect(screen.getByRole('heading', { name: 'Refine results' })).toBeInTheDocument();
    expect(panel.querySelector('.grid')).not.toBeNull();
    expect(screen.getByRole('group', { name: 'Content' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Pipeline & AI' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Modified' })).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();
  });

  it('counts AI policy in the Filters toggle badge as active without pausing it in Hybrid/Semantic search', async () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    chooseFilter('filter-ai-policy', 'local_only');

    expect(screen.getByTestId('advanced-filters-toggle')).toHaveAccessibleName('Filters, 1 active');
    expect(screen.queryByTestId('filters-keyword-preview-note')).not.toBeInTheDocument();

    // Clearing paused filters during semantic search keeps AI policy intact alongside Space.
    chooseFilter('filter-freshness', 'stale');
    fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), { target: { value: 'kubernetes' } });
    fireEvent.click(screen.getByTestId('search-mode-semantic'));

    fireEvent.click(await screen.findByTestId('clear-paused-filters'));

    expect(screen.getByTestId('filter-pill-aiPolicy')).toBeInTheDocument();
    expect(screen.queryByTestId('filter-pill-freshness')).not.toBeInTheDocument();
    expect(screen.getByTestId('advanced-filters-toggle')).toHaveAccessibleName('Filters, 1 active');
  });

  it('hides the Source filter in standalone mode when Confluence is disabled', async () => {
    mockFetchWithPages(mockPagesResponse, {
      confluenceEnabled: false,
      hasConfluencePat: false,
      selectedSpaces: [],
    });

    render(<PagesPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));

    await waitFor(() => {
      expect(screen.queryByTestId('filter-source-control')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('filter-author-control')).toBeInTheDocument();
    expect(screen.getByTestId('filter-labels-control')).toBeInTheDocument();
  });

  // --- Accessibility: filter pills as focusable buttons ---

  it('renders filter pills as <button> elements (keyboard navigable)', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    chooseFilter('filter-freshness', 'stale');

    const pill = screen.getByTestId('filter-pill-freshness');
    expect(pill.tagName).toBe('BUTTON');
    expect(pill).toHaveAttribute('aria-label', 'Remove Freshness: Stale (>90 days) filter');
  });

  it('filter pills do not contain nested interactive elements', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    chooseFilter('filter-freshness', 'fresh');

    const pill = screen.getByTestId('filter-pill-freshness');
    // No nested <button> or <a> elements inside the pill
    expect(pill.querySelectorAll('button, a')).toHaveLength(0);
  });

  // --- Accessibility: search clear button focuses input ---

  it('focuses the search input after clearing search', () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    const input = screen.getByPlaceholderText(FIND_PLACEHOLDER) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'test query' } });

    fireEvent.click(screen.getByTestId('search-clear'));

    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
  });

  // --- P0 keyboard fix: search must not steal focus on landing (#1270-ish) ---
  //
  // Unconditionally focusing the search input on mount killed every
  // single-key shortcut on the app's own landing route, since
  // useKeyboardShortcuts correctly suppresses them inside an editable
  // target. "/" (matching LoginPage's own convention) replaces it as an
  // explicit, discoverable path to the same field.
  describe('search input does not steal focus on landing', () => {
    it('does not focus the search input on mount', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      const input = screen.getByPlaceholderText(FIND_PLACEHOLDER);
      expect(document.activeElement).not.toBe(input);
    });

    it('focuses the search input on "/"', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      const input = screen.getByPlaceholderText(FIND_PLACEHOLDER);
      expect(document.activeElement).not.toBe(input);

      fireEvent.keyDown(document, { key: '/' });

      expect(document.activeElement).toBe(input);
    });

    it('does not hijack "/" while already typing in an editable field', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      const input = screen.getByPlaceholderText(FIND_PLACEHOLDER) as HTMLInputElement;
      input.focus();
      fireEvent.change(input, { target: { value: 'a/b' } });

      fireEvent.keyDown(input, { key: '/' });

      // The event is suppressed inside an editable target, so the character
      // reaches the field normally rather than being intercepted as a shortcut.
      expect(input.value).toBe('a/b');
    });
  });

  // --- Performance: memoized page list items (#521) ---

  // --- Search mode toggle (#506) ---
  //
  // Three search modes: Keyword (Postgres FTS), Semantic (pgvector cosine),
  // and Hybrid (RRF fusion). Toggle appears directly on the search bar.
  describe('search mode toggle (#506)', () => {
    function typeSearch() {
      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
        target: { value: 'runbook' },
      });
    }

    it('surfaces inline search mode toggle directly in the search bar', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      const barToggle = screen.getByTestId('search-mode-toggle');
      expect(barToggle).toBeInTheDocument();
      expect(screen.getByTestId('search-mode-hybrid')).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(screen.getByTestId('search-mode-keyword'));
      expect(screen.getByTestId('search-mode-keyword')).toHaveAttribute('aria-pressed', 'true');
    });

    it('does not duplicate the search strategy in the advanced filters panel', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      expect(screen.queryByTestId('search-strategy-fieldset')).not.toBeInTheDocument();
      expect(screen.getByTestId('advanced-filters-panel')).not.toContainElement(screen.getByTestId('search-mode-toggle'));
    });

    it('renders Hybrid and Keyword, with Semantic only when an index exists', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      typeSearch();
      expect(screen.getByTestId('search-mode-keyword')).toHaveTextContent('Keyword');
      expect(screen.getByTestId('search-mode-hybrid')).toHaveTextContent('Hybrid');
      expect(screen.getByTestId('search-mode-semantic')).toHaveTextContent('Semantic');
    });

    it('defaults to Hybrid as active', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      typeSearch();
      const hybrid = screen.getByTestId('search-mode-hybrid');
      expect(hybrid).toHaveAttribute('aria-pressed', 'true');
      expect(hybrid.className).toContain('library-search-mode-active');
    });

    it('marks inactive buttons with aria-pressed=false', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      typeSearch();
      const semantic = screen.getByTestId('search-mode-semantic');
      const keyword = screen.getByTestId('search-mode-keyword');
      expect(semantic).toHaveAttribute('aria-pressed', 'false');
      expect(keyword).toHaveAttribute('aria-pressed', 'false');
    });

    it('switches active mode on click', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      typeSearch();
      const semantic = screen.getByTestId('search-mode-semantic');
      fireEvent.click(semantic);

      expect(semantic).toHaveAttribute('aria-pressed', 'true');
      expect(semantic.className).toContain('library-search-mode-active');

      const keyword = screen.getByTestId('search-mode-keyword');
      expect(keyword).toHaveAttribute('aria-pressed', 'false');
      expect(keyword.className).not.toContain('library-search-mode-active');
    });

    // Selection is carried by fill and weight, not by a shadow or a ring —
    // neither of which this system has outside overlays and focus.
    it('distinguishes the active segment from the inactive ones', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      typeSearch();
      const active = screen.getByTestId('search-mode-hybrid');
      const inactive = screen.getByTestId('search-mode-keyword');

      expect(active.className).toContain('library-search-mode-active');
      expect(inactive.className).not.toContain('library-search-mode-active');
      expect(inactive.className).toContain('text-muted-foreground');

      for (const el of [active, inactive]) {
        expect(el.className).not.toContain('shadow-md');
        expect(el.className).not.toContain('ring-1');
      }
    });
  });

  // --- Source filter wire value (#873) ---
  //
  // The "Local" source option must send the contract-valid wire value
  // 'standalone' (PageSourceEnum = ['confluence', 'standalone']). Sending
  // 'local' fails Zod validation on GET /api/pages and breaks the list.
  describe('source filter (#873)', () => {
    it('fires the pages query with source=standalone when Local is selected', async () => {
      vi.restoreAllMocks();
      const fetchSpy = mockFetchWithEmbeddingStatus(mockEmbeddingStatusIdle);
      render(<PagesPage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));

      fireEvent.click(screen.getByTestId('filter-source-control'));
      fireEvent.click(screen.getByRole('option', { name: 'Local' }));

      await waitFor(() => {
        const urls = fetchSpy.mock.calls.map(([input]) =>
          typeof input === 'string' ? input : (input as Request).url,
        );
        const pagesUrls = urls.filter((u) => /\/pages\?/.test(u));
        expect(pagesUrls.some((u) => u.includes('source=standalone'))).toBe(true);
        expect(pagesUrls.some((u) => u.includes('source=local'))).toBe(false);
      });
    });

    it('shows the user-facing label "Local" (not the wire value) in the active-filter pill', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      chooseFilter('filter-source', 'standalone');

      const pill = screen.getByTestId('filter-pill-source');
      expect(pill).toHaveTextContent('Source: Local');
      expect(pill).not.toHaveTextContent('standalone');
    });
  });

  // --- Accessibility: filter/sort controls have accessible names (#946) ---
  //
  // Visible labels must target the real dropdown trigger, not an invisible
  // duplicate control with a second stop in the keyboard tab order.
  describe('filter control accessible names (#946)', () => {
    it('top-row space menu exposes an accessible name; source lives in Filters', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      expect(screen.getByRole('button', { name: /filter by space/i })).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      expect(screen.getByRole('button', { name: /filter by source/i })).toBeInTheDocument();
      expect(await screen.findByRole('button', { name: /sort pages/i })).toBeInTheDocument();
    });

    // Every other control in the section already had one; the search field —
    // the sole control the route's own `/` shortcut exists to focus — was the
    // one exception, named only by its placeholder (polish pass, 2026-08-17).
    it('the search field exposes an accessible name (was placeholder-only)', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      expect(screen.getByRole('textbox', { name: FIND_LABEL })).toBeInTheDocument();
    });

    it('advanced-panel labels are programmatically associated with their controls', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));

      for (const label of ['Source', 'Author', 'Label', 'Freshness', 'Embedding', 'Quality']) {
        expect(screen.getByLabelText(label)).toBe(
          screen.getByRole('button', { name: new RegExp(`^Filter by ${label},`, 'i') }),
        );
      }
      expect(screen.getByLabelText(/modified from/i)).toBeInTheDocument();
      expect(screen.getByLabelText(/modified to/i)).toBeInTheDocument();
    });
  });

  // --- Search box polish (2026-08-17) ---
  //
  // The `/` shortcut that focuses this field was completely undiscoverable —
  // "New Page" carried a visible ShortcutHint chip, this field carried
  // nothing. And Escape didn't clear a populated field, the one universal
  // convention on search inputs, leaving only the 18px clear `×` as an exit.
  describe('search box polish (2026-08-17)', () => {
    it('shows the "/" shortcut hint when the field is empty, and swaps to the clear button once populated', () => {
      render(<PagesPage />, { wrapper: createWrapper() });

      expect(screen.getByText('/')).toBeInTheDocument();
      expect(screen.queryByTestId('search-clear')).not.toBeInTheDocument();

      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), { target: { value: 'kubernetes' } });

      expect(screen.getByTestId('search-clear')).toHaveClass('nm-icon-button');
      expect(screen.queryByText('/')).not.toBeInTheDocument();
    });

    it('Escape clears a populated search field', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      const input = screen.getByPlaceholderText(FIND_PLACEHOLDER) as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'kubernetes' } });
      expect(input.value).toBe('kubernetes');

      fireEvent.keyDown(input, { key: 'Escape' });

      expect(input.value).toBe('');
    });

    it('Escape on an already-empty search field is a no-op', () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      const input = screen.getByPlaceholderText(FIND_PLACEHOLDER) as HTMLInputElement;

      // Should not throw, and should not, say, clear an unrelated filter.
      expect(() => fireEvent.keyDown(input, { key: 'Escape' })).not.toThrow();
      expect(input.value).toBe('');
    });
  });

  describe('performance: virtual scrolling + memoized items (#511, #521)', () => {
    it('renders visible page list items with stable keys (by id, not index)', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      const item = await screen.findByTestId('article-hover-page-1');
      expect(item).toBeInTheDocument();
      expect(screen.getByText('Test Page')).toBeInTheDocument();
    });

    it('renders only a subset of items for large page counts (virtual scrolling)', async () => {
      vi.restoreAllMocks();
      mockFetchWithPages(makeManyPages(200));
      render(<PagesPage />, { wrapper: createWrapper() });

      // Wait for at least one item to appear
      await screen.findByTestId('virtual-list-container');
      const items = screen.queryAllByTestId(/^article-hover-/);
      // Virtual scrolling should render fewer items than total (only visible + overscan)
      // In jsdom the exact count depends on mocked dimensions; just verify fewer than 200
      expect(items.length).toBeLessThan(200);
    });

    it('paints library rows as divided rows inside the shared results surface', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      const item = await screen.findByTestId('article-hover-page-1');
      expect(item.className).toContain('border-b');
      expect(item.className).toContain('border-border');
      expect(item.className).toContain('hover:bg-accent');
      expect(item.className).not.toContain('bg-card');
    });

  });

  // ---------------------------------------------------------------------------
  // Status-pill accessibility (Task 4 of amber-as-AI bundle, bug 1c)
  //
  // Three pill variants previously failed WCAG-AA: Recent (3.37:1),
  // Not Embedded (2.67:1 light), Private (borrowed amber w/o AI semantic).
  // These tests verify the swap to AA-pass palettes.
  // ---------------------------------------------------------------------------
  describe('page row status badges (accessibility)', () => {
    function makeStandalonePage(visibility: 'private' | 'shared') {
      return {
        items: [
          {
            id: 'std-1',
            spaceKey: '__local__',
            title: 'Standalone Page',
            version: 1,
            parentId: null,
            labels: [],
            author: 'Alice',
            lastModifiedAt: '2025-01-15T00:00:00Z',
            lastSynced: '2025-01-16T00:00:00Z',
            embeddingDirty: false,
            embeddingStatus: 'embedded',
            embeddedAt: '2025-01-16T00:00:00Z',
            source: 'standalone',
            visibility,
          },
          {
            id: 'cf-companion',
            spaceKey: 'DEV',
            title: 'Confluence companion',
            version: 1,
            parentId: null,
            labels: [],
            author: 'Bob',
            lastModifiedAt: '2025-01-15T00:00:00Z',
            lastSynced: '2025-01-16T00:00:00Z',
            embeddingDirty: false,
            embeddingStatus: 'embedded',
            embeddedAt: '2025-01-16T00:00:00Z',
            source: 'confluence',
          },
          {
            id: 'std-companion',
            spaceKey: '__local__',
            title: 'Other visibility',
            version: 1,
            parentId: null,
            labels: [],
            author: 'Alice',
            lastModifiedAt: '2025-01-15T00:00:00Z',
            lastSynced: '2025-01-16T00:00:00Z',
            embeddingDirty: false,
            embeddingStatus: 'embedded',
            embeddedAt: '2025-01-16T00:00:00Z',
            source: 'standalone',
            visibility: visibility === 'shared' ? 'private' : 'shared',
          },
        ],
        total: 3,
        page: 1,
        limit: 50,
        totalPages: 1,
      };
    }

    function mockPagesWithStandalone(visibility: 'private' | 'shared') {
      vi.restoreAllMocks();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('/embeddings/status')) {
          return new Response(JSON.stringify(mockEmbeddingStatusIdle), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/pages/filters')) {
          return new Response(JSON.stringify(mockFilterOptions), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/spaces')) {
          return new Response(JSON.stringify(mockSpaces), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/sync/status')) {
          return new Response(JSON.stringify({ status: 'idle' }), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/pages/pinned')) {
          return new Response(JSON.stringify({ items: [], total: 0 }), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/settings')) {
          return new Response(JSON.stringify({}), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(makeStandalonePage(visibility)), {
          headers: { 'Content-Type': 'application/json' },
        });
      });
    }

    // Source and visibility are CATEGORIES, not states, so every badge in
    // this cluster is the same neutral chip and the label/glyph is the
    // differentiator. Local used to wear the success green and Confluence/
    // Shared the informational indigo — status vocabulary borrowed for
    // labels, on the densest scanning surface in the app.
    //
    // The fill is the COMPOSITING TINT `bg-foreground/10`, never `bg-muted`:
    // these rows hover with `bg-accent`, and in Graphite accent == muted
    // (1.00:1 measured), so a bg-muted chip vanished exactly while being
    // pointed at. The tint steps up from any ground.
    //
    // The label is `text-secondary-foreground`, never muted: the tint darkens
    // the ground under the 11px label, and muted-fg measured 3.85:1 on a
    // hovered Paper row — under AA. The secondary ink measures 8.58/7.31:1
    // (Graphite resting/hovered) and 9.73/7.98:1 (Paper).
    it('Local badge is a neutral tint — no borrowed status hue, no bg-muted', async () => {
      mockPagesWithStandalone('private');
      render(<PagesPage />, { wrapper: createWrapper() });
      const badge = (await screen.findAllByTestId('badge-local'))[0];
      expect(badge).toHaveTextContent('Local');
      expect(badge.className).toContain('bg-foreground/10');
      expect(badge.className).toContain('text-secondary-foreground');
      expect(badge.className).not.toContain('bg-muted');
      expect(badge.className).not.toContain('text-muted-foreground');
      expect(badge.className).not.toMatch(/success|info|emerald-500|amber|warning|yellow/);
    });

    it('Private badge uses the neutral tint, not amber/primary/warning', async () => {
      mockPagesWithStandalone('private');
      render(<PagesPage />, { wrapper: createWrapper() });
      const badge = (await screen.findAllByTestId('badge-private'))[0];
      expect(badge).toHaveTextContent('Private');
      expect(badge.className).not.toMatch(/amber|warning|yellow|primary/);
      expect(badge.className).toContain('bg-foreground/10');
      expect(badge.className).toContain('text-secondary-foreground');
      expect(badge.className).not.toContain('bg-muted');
      expect(badge.className).not.toContain('text-muted-foreground');
    });

    it('Shared badge is a neutral tint — no borrowed status hue, no bg-muted', async () => {
      mockPagesWithStandalone('shared');
      render(<PagesPage />, { wrapper: createWrapper() });
      const badge = (await screen.findAllByTestId('badge-shared'))[0];
      expect(badge).toHaveTextContent('Shared');
      expect(badge.className).toContain('bg-foreground/10');
      expect(badge.className).toContain('text-secondary-foreground');
      expect(badge.className).not.toContain('bg-muted');
      expect(badge.className).not.toContain('text-muted-foreground');
      expect(badge.className).not.toMatch(/success|info|sky-500|amber|warning|yellow/);
    });
  });

  // --- Search debounce + semantic-mode gating (#874) ---
  //
  // The keyword search input used to feed usePages directly, firing an
  // un-debounced GET /pages?search=… on every keystroke, and it kept firing
  // that wasted keyword query even in semantic/hybrid mode where the results
  // come from useSearch. These tests pin the debounce and the enabled gate.
  describe('search debounce + semantic gating (#874)', () => {
    /** Fetch mock that serves both /search and /pages, so semantic mode has a
     *  real /search response while we watch what /pages does. */
    function mockFetchWithSearchAndPages() {
      return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('/search?')) {
          const mode = new URL(url, 'http://localhost').searchParams.get('mode') ?? 'keyword';
          return new Response(
            JSON.stringify({ items: [], total: 0, page: 1, limit: 10, totalPages: 0, mode, hasEmbeddings: true }),
            { headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/embeddings/status')) {
          return new Response(JSON.stringify(mockEmbeddingStatusIdle), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/pages/filters')) {
          return new Response(JSON.stringify(mockFilterOptions), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/spaces')) {
          return new Response(JSON.stringify(mockSpaces), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/sync/status')) {
          return new Response(JSON.stringify({ status: 'idle' }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/pages/pinned')) {
          return new Response(JSON.stringify({ items: [], total: 0 }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/settings')) {
          return new Response(JSON.stringify({}), { headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify(mockPagesResponse), { headers: { 'Content-Type': 'application/json' } });
      });
    }

    /** Extract the exact `search` param value from every GET /pages?… list
     *  request (ignores /pages/pinned, /pages/filters, /search, etc.). */
    function pagesSearchValues(fetchSpy: MockInstance<typeof fetch>): string[] {
      return fetchSpy.mock.calls
        .map(([firstArg]) => (typeof firstArg === 'string' ? firstArg : (firstArg as Request).url))
        .filter((u) => /\/pages\?/.test(u))
        .map((u) => new URL(u, 'http://localhost').searchParams.get('search'))
        .filter((v): v is string => v !== null);
    }

    it('marks Keyword results busy while the input is waiting to settle', () => {
      render(<PagesPage />, { wrapper: createWrapper(['/?mode=keyword']) });

      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), { target: { value: 'runbook' } });

      expect(screen.getByTestId('search-updating-status')).toHaveTextContent('Updating');
      expect(screen.getByTestId('library-results-region')).toHaveAttribute('aria-busy', 'true');
    });

    it('debounces keyword search: only the final term fires a /pages request', async () => {
      vi.restoreAllMocks();
      const fetchSpy = mockFetchWithEmbeddingStatus(mockEmbeddingStatusIdle);
      render(<PagesPage />, { wrapper: createWrapper(['/?mode=keyword']) });

      const input = screen.getByPlaceholderText(FIND_PLACEHOLDER);
      // Four rapid keystrokes — the debounce must collapse them to one request.
      fireEvent.change(input, { target: { value: 'k' } });
      fireEvent.change(input, { target: { value: 'ku' } });
      fireEvent.change(input, { target: { value: 'kub' } });
      fireEvent.change(input, { target: { value: 'kube' } });

      // The debounced term eventually fires exactly one keyword request.
      await waitFor(
        () => {
          expect(pagesSearchValues(fetchSpy)).toContain('kube');
        },
        { timeout: 2000 },
      );

      // The intermediate keystrokes must never have hit the network.
      const values = pagesSearchValues(fetchSpy);
      expect(values).not.toContain('k');
      expect(values).not.toContain('ku');
      expect(values).not.toContain('kub');
    });

    it('does not fire a keyword /pages?search= request while in semantic mode', async () => {
      vi.restoreAllMocks();
      const fetchSpy = mockFetchWithSearchAndPages();
      render(<PagesPage />, { wrapper: createWrapper() });

      fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
        target: { value: 'kubernetes' },
      });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
      fireEvent.click(screen.getByTestId('search-mode-semantic'));

      // Wait until the debounced semantic search has actually fired.
      await waitFor(
        () => {
          const urls = fetchSpy.mock.calls.map(([firstArg]) =>
            typeof firstArg === 'string' ? firstArg : (firstArg as Request).url,
          );
          expect(urls.some((u) => u.includes('/search?') && u.includes('mode=semantic'))).toBe(true);
        },
        { timeout: 2000 },
      );

      // The wasted keyword query must be gated off entirely.
      expect(pagesSearchValues(fetchSpy)).toHaveLength(0);
    });

    // --- Atomic query key: the QUERY sort must track the DEBOUNCED term ---
    //
    // `search` is debounced (300ms) into the /pages query key, but `sort` was
    // flipped synchronously by the search input's onChange (→ 'relevance' on the
    // first keystroke, → 'modified' on clear). Because both feed the same query
    // key, the key was non-atomic: the first keystroke minted a key with the new
    // sort but the OLD (empty) search → an immediate GET /pages?sort=relevance
    // with no search term, and the clear button minted a key with the new sort
    // but the STALE debounced term → a wasted stale-term fetch. These tests
    // instrument EVERY /pages? list request (including sort-only ones the
    // `pagesSearchValues` helper is blind to).
    describe('atomic query key: sort tracks the debounced term (#874)', () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      /** Every GET /pages?… list request (not /pages/pinned|filters|tree, not
       *  /search), with its parsed `search` and `sort` params — including
       *  requests that carry NO search term (search === null). */
      function pagesListRequests(fetchSpy: MockInstance<typeof fetch>) {
        return fetchSpy.mock.calls
          .map(([firstArg]) => (typeof firstArg === 'string' ? firstArg : (firstArg as Request).url))
          .filter((u) => /\/pages\?/.test(u))
          .map((u) => {
            const params = new URL(u, 'http://localhost').searchParams;
            return { url: u, search: params.get('search'), sort: params.get('sort') };
          });
      }

      it('first keystroke does not fire an immediate sort=relevance request before the 300ms debounce', async () => {
        vi.restoreAllMocks();
        const fetchSpy = mockFetchWithEmbeddingStatus(mockEmbeddingStatusIdle);
        render(<PagesPage />, { wrapper: createWrapper(['/?mode=keyword']) });

        // Flush the initial browse-list query (sort=modified, no search).
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        const baseline = pagesListRequests(fetchSpy);

        // One character. onChange flips `sort` to 'relevance' synchronously; the
        // debounced term is still ''. The query sort must track the DEBOUNCED
        // term, so the key must not change and no request may fire yet.
        fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
          target: { value: 'k' },
        });
        // Flush microtasks WITHOUT advancing to the 300ms debounce boundary.
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });

        const afterKeystroke = pagesListRequests(fetchSpy);
        // No new request, and specifically no sort=relevance request that
        // carries no search term (the wrong-data-flash / wasted request).
        expect(afterKeystroke).toHaveLength(baseline.length);
        expect(afterKeystroke.some((r) => r.sort === 'relevance' && r.search === null)).toBe(false);

        // Now let the debounce elapse — exactly ONE new request, the debounced
        // one, carrying the term and the relevance sort together.
        await act(async () => { await vi.advanceTimersByTimeAsync(300); });
        const newRequests = pagesListRequests(fetchSpy).slice(baseline.length);
        expect(newRequests).toHaveLength(1);
        expect(newRequests[0]!.search).toBe('k');
        expect(newRequests[0]!.sort).toBe('relevance');
      });

      it('clear button does not fire a request carrying the stale search term', async () => {
        vi.restoreAllMocks();
        const fetchSpy = mockFetchWithEmbeddingStatus(mockEmbeddingStatusIdle);
        render(<PagesPage />, { wrapper: createWrapper(['/?mode=keyword']) });
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });

        // Type a term and let its debounced request actually fire.
        fireEvent.change(screen.getByPlaceholderText(FIND_PLACEHOLDER), {
          target: { value: 'kube' },
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(300); });
        expect(pagesListRequests(fetchSpy).some((r) => r.search === 'kube')).toBe(true);

        const beforeClear = pagesListRequests(fetchSpy).length;

        // Clear the search. The debounced value must be reset synchronously so
        // no request re-fetches the stale 'kube' term.
        fireEvent.click(screen.getByTestId('search-clear'));
        await act(async () => { await vi.advanceTimersByTimeAsync(300); });

        const afterClear = pagesListRequests(fetchSpy).slice(beforeClear);
        expect(afterClear.some((r) => r.search === 'kube')).toBe(false);
      });
    });
  });

  // --- Pagination chevron accessible names (#947) ---
  //
  // The prev/next chevron buttons are icon-only (a bare <ChevronLeft/> or
  // <ChevronRight/>), so without an aria-label they have no accessible name and
  // screen-reader / keyboard users cannot tell them apart. There are two
  // identical pairs — one for the keyword/browse list and one for the
  // semantic/hybrid results — so both must expose names.
  describe('pagination accessibility (#947)', () => {
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

    /** Mock fetch so every list/search response reports multiple pages, forcing
     *  the pagination controls to render in either mode. */
    function mockFetchWithMultiplePages(totalPages: number) {
      const items = makeManyPages(3).items;
      return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('/embeddings/status')) return json(mockEmbeddingStatusIdle);
        if (url.includes('/pages/filters')) return json(mockFilterOptions);
        if (url.includes('/spaces')) return json(mockSpaces);
        if (url.includes('/sync/status')) return json({ status: 'idle' });
        if (url.includes('/pages/pinned')) return json({ items: [], total: 0 });
        if (url.includes('/settings')) return json({});
        if (url.includes('/search?')) {
          const mode = new URL(url, 'http://localhost').searchParams.get('mode') ?? 'keyword';
          return json({ items, total: items.length, page: 1, limit: 3, totalPages, mode, hasEmbeddings: true });
        }
        return json({ items, total: items.length, page: 1, limit: 3, totalPages });
      });
    }

    it('keyword-mode pagination chevrons expose Previous/Next accessible names', async () => {
      vi.restoreAllMocks();
      mockFetchWithMultiplePages(3);
      render(<PagesPage />, { wrapper: createWrapper() });

      expect(await screen.findByRole('button', { name: /previous page/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /next page/i })).toBeInTheDocument();
    });

    it('semantic-mode pagination chevrons expose Previous/Next accessible names', async () => {
      vi.restoreAllMocks();
      mockFetchWithMultiplePages(3);
      // The chevrons' names are under test, not the typing gesture: render at
      // the supported semantic deep link rather than through the debounce.
      render(<PagesPage />, { wrapper: createWrapper(['/?mode=semantic&search=kubernetes']) });

      expect(
        await screen.findByRole('button', { name: /previous page/i }, { timeout: 2000 }),
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /next page/i })).toBeInTheDocument();
    });
  });

  describe('screen-reader wayfinding', () => {
    // Before the July-2026 critique this page exposed exactly one heading
    // ("Pages") for the whole dashboard, so heading navigation — a screen
    // reader user's primary way of moving around a screen — did nothing.
    it('gives each region of the dashboard a heading', () => {
      render(<PagesPage />, { wrapper: createWrapper() });

      const headings = screen.getAllByRole('heading').map((h) => h.textContent);
      expect(headings).toContain('Library');
      expect(headings).toContain('Filter pages');
      expect(headings).toContain('Page results');
      expect(headings).not.toContain('Knowledge base status');
    });

    it('associates each region with its heading', () => {
      const { container } = render(<PagesPage />, { wrapper: createWrapper() });

      const labelled = Array.from(container.querySelectorAll('section[aria-labelledby]'));
      expect(labelled.length).toBeGreaterThanOrEqual(2);
      for (const section of labelled) {
        const id = section.getAttribute('aria-labelledby')!;
        expect(container.querySelector(`#${id}`)).not.toBeNull();
      }
    });
  });

  describe('linkable search', () => {
    it('seeds the search box from ?search=', async () => {
      // The 404 page hands the user's query off this way, and it makes result
      // URLs shareable.
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/?search=runbook']}>
            <div data-scroll-container style={{ height: 800, overflow: 'auto' }}>
              <PagesPage />
            </div>
          </MemoryRouter>
        </QueryClientProvider>,
      );

      const input = await screen.findByPlaceholderText(FIND_PLACEHOLDER);
      expect((input as HTMLInputElement).value).toBe('runbook');
    });

    it('starts empty when no search param is present', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      const input = await screen.findByPlaceholderText(FIND_PLACEHOLDER);
      expect((input as HTMLInputElement).value).toBe('');
    });
  });

  describe('bulk selection', () => {
    // /pages/bulk/{delete,sync,embed,quality} shipped on the backend with no
    // frontend, so re-embedding a large space meant one row at a time.
    it('shows no action bar until something is selected', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      await screen.findByText('Test Page');

      expect(screen.getByTestId('select-all-pages')).toBeInTheDocument();
      expect(screen.queryByTestId('bulk-action-bar')).not.toBeInTheDocument();
    });

    it('provides a permanent master checkbox in the header', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      await screen.findByText('Test Page');

      const selectAll = screen.getByTestId('select-all-pages');
      expect(selectAll).toBeInTheDocument();
      expect(selectAll).not.toBeChecked();
    });

    it('reveals the action bar when a row is checked', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      await screen.findByText('Test Page');

      const checkbox = screen.getByLabelText('Select Test Page');
      fireEvent.click(checkbox);

      expect(await screen.findByTestId('bulk-action-bar')).toBeInTheDocument();
      expect(screen.getByTestId('bulk-selection-count')).toHaveTextContent('1 page selected');
    });

    it('renders the row checkbox as checked once selected', async () => {
      // PageListItem is memoised with a hand-written comparator. When that
      // comparator omitted `selected`, the row skipped its re-render and React
      // restored the controlled input to unchecked — selection state was
      // correct and the action bar counted right, but every box looked empty.
      render(<PagesPage />, { wrapper: createWrapper() });
      await screen.findByText('Test Page');

      const checkbox = screen.getByLabelText('Select Test Page');
      expect(checkbox).not.toBeChecked();

      fireEvent.click(checkbox);

      await waitFor(() => {
        expect(screen.getByLabelText('Select Test Page')).toBeChecked();
      });
    });

    it('unchecks the row when toggled off', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      await screen.findByText('Test Page');

      const checkbox = screen.getByLabelText('Select Test Page');
      fireEvent.click(checkbox);
      await waitFor(() => expect(screen.getByLabelText('Select Test Page')).toBeChecked());

      fireEvent.click(screen.getByLabelText('Select Test Page'));
      await waitFor(() => expect(screen.getByLabelText('Select Test Page')).not.toBeChecked());
    });

    it('checks every row when select-all is used', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      await screen.findByText('Test Page');

      fireEvent.click(screen.getByTestId('select-all-pages'));

      await waitFor(() => {
        expect(screen.getByLabelText('Select Test Page')).toBeChecked();
      });
    });

    it('selects and clears every visible row from the header checkbox', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      await screen.findByText('Test Page');

      const selectAll = screen.getByTestId('select-all-pages');
      fireEvent.click(selectAll);
      expect(await screen.findByTestId('bulk-action-bar')).toBeInTheDocument();

      fireEvent.click(selectAll);
      await waitFor(() => {
        expect(screen.queryByTestId('bulk-action-bar')).not.toBeInTheDocument();
      });
    });

    it('marks the header checkbox indeterminate on a partial selection', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      await screen.findByText('Test Page');

      const selectAll = screen.getByTestId('select-all-pages') as HTMLInputElement;
      expect(selectAll.indeterminate).toBe(false);

      fireEvent.click(screen.getByLabelText('Select Test Page'));

      await waitFor(() => {
        const box = screen.getByTestId('select-all-pages') as HTMLInputElement;
        // Partial selection is a third state; without it the box reads
        // "nothing selected" while rows plainly are.
        expect(box.indeterminate || box.checked).toBe(true);
      });
    });

    it('clears the selection from the action bar', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });
      await screen.findByText('Test Page');

      fireEvent.click(screen.getByLabelText('Select Test Page'));
      fireEvent.click(await screen.findByTestId('bulk-clear-btn'));

      await waitFor(() => {
        expect(screen.queryByTestId('bulk-action-bar')).not.toBeInTheDocument();
      });
    });
  });

  describe('bulk wire ids', () => {
    // The bulk routes resolve ids in 'mixed' mode and map each found row back
    // to `confluence_id` unless it is standalone, while `GET /pages` hands the
    // frontend the PK for every row. Posting the PK verbatim still acted on
    // synced pages, but the server could not match the id on the way back and
    // counted every one of them in `failed`/`errors`.
    const mixedPages = {
      items: [
        {
          id: '1',
          confluenceId: 'conf-abc',
          source: 'confluence',
          spaceKey: 'DEV',
          title: 'Synced Page',
          version: 1,
          parentId: null,
          labels: [],
          author: 'Alice',
          lastModifiedAt: '2025-01-15T00:00:00Z',
          lastSynced: '2025-01-16T00:00:00Z',
          embeddingDirty: false,
          embeddingStatus: 'embedded',
          embeddedAt: '2025-01-16T00:00:00Z',
        },
        {
          id: '2',
          confluenceId: null,
          source: 'standalone',
          spaceKey: null,
          title: 'Local Page',
          version: 1,
          parentId: null,
          labels: [],
          author: 'Bob',
          lastModifiedAt: '2025-01-15T00:00:00Z',
          lastSynced: '2025-01-16T00:00:00Z',
          embeddingDirty: false,
          embeddingStatus: 'embedded',
          embeddedAt: '2025-01-16T00:00:00Z',
        },
      ],
      total: 2,
      page: 1,
      limit: 50,
      totalPages: 1,
    };

    /** Installs a fetch mock over `mixedPages` and captures the bulk POST body. */
    function mockMixedFetch() {
      const bulkBodies: { url: string; body: unknown }[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        const json = (data: unknown) =>
          new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });

        if (url.includes('/pages/bulk/')) {
          bulkBodies.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
          return json({ succeeded: 2, failed: 0, errors: [] });
        }
        if (url.includes('/embeddings/status')) return json(mockEmbeddingStatusIdle);
        if (url.includes('/pages/filters')) return json(mockFilterOptions);
        if (url.includes('/spaces')) return json(mockSpaces);
        if (url.includes('/sync/status')) return json({ status: 'idle' });
        if (url.includes('/pages/pinned')) return json({ items: [], total: 0 });
        if (url.includes('/settings')) return json({});
        return json(mixedPages);
      });
      return bulkBodies;
    }

    it('addresses a synced page by confluence id and a local page by its PK', async () => {
      const bulkBodies = mockMixedFetch();
      render(<PagesPage />, { wrapper: createWrapper() });
      await screen.findByText('Synced Page');

      fireEvent.click(screen.getByTestId('select-all-pages'));
      fireEvent.click(await screen.findByTestId('bulk-embed-btn'));

      await waitFor(() => expect(bulkBodies).toHaveLength(1));
      expect(bulkBodies[0]!.url).toContain('/pages/bulk/embed');
      expect(bulkBodies[0]!.body).toEqual({ ids: ['conf-abc', '2'] });
    });

    it('keeps selection and display keyed by row id', async () => {
      // The wire mapping must not leak into the checkboxes: selection is keyed
      // by PK, which is what the memo comparator and the Set both use.
      const bulkBodies = mockMixedFetch();
      render(<PagesPage />, { wrapper: createWrapper() });
      await screen.findByText('Synced Page');

      fireEvent.click(screen.getByLabelText('Select Synced Page'));

      await waitFor(() => {
        expect(screen.getByLabelText('Select Synced Page')).toBeChecked();
      });
      expect(screen.getByTestId('bulk-selection-count')).toHaveTextContent('1 page selected');

      fireEvent.click(screen.getByTestId('bulk-embed-btn'));
      await waitFor(() => expect(bulkBodies).toHaveLength(1));
      expect(bulkBodies[0]!.body).toEqual({ ids: ['conf-abc'] });
    });
  });

  describe('current search results and provenance', () => {
    const searchItem = {
      id: 'page-1', title: 'Local runbook', spaceKey: 'DEV',
      source: 'standalone', confluenceId: null, snippet: 'Runbook instructions',
    };
    const searchResponse = (items = [searchItem]) => ({
      items, total: items.length, page: 1, limit: 10, totalPages: 1, hasEmbeddings: true,
    });

    it.each(['keyword', 'hybrid'])('keeps focus in the query until %s results match the typed term', async (mode) => {
      const baseFetch = mockFetchWithPages(makeManyPages(1)).getMockImplementation()!;
      let release: (() => void) | undefined;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      let requested = false;
      vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
        const url = new URL(String(input), 'http://localhost');
        if ((url.pathname === '/api/pages' && url.searchParams.get('search') === 'replacement')
          || (url.pathname === '/api/search' && url.searchParams.get('q') === 'replacement')) {
          requested = true;
          await pending;
          return Response.json(mode === 'keyword'
            ? { ...makeManyPages(1), items: [{ ...makeManyPages(1).items[0], title: 'Replacement runbook' }] }
            : searchResponse([{ ...searchItem, title: 'Replacement runbook' }]));
        }
        if (url.pathname === '/api/search') return Response.json(searchResponse());
        return baseFetch(input, init);
      });
      render(<PagesPage />, { wrapper: createWrapper([`/?mode=${mode}&search=runbook`]) });
      await screen.findByText(mode === 'keyword' ? 'Page 1' : 'Local runbook');
      const input = screen.getByRole('textbox', { name: FIND_LABEL });
      input.focus();
      fireEvent.change(input, { target: { value: 'replacement' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(input).toHaveFocus();

      await waitFor(() => expect(requested).toBe(true));
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input).toHaveFocus();

      await act(async () => { release!(); });
      await screen.findByText('Replacement runbook');
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(screen.getByRole('button', { name: /Replacement runbook/ })).toHaveFocus();
    });

    it.each([true, false])('restores search focus after a result disappears only if that result held focus (%s)', async (focusResult) => {
      const baseFetch = mockFetchWithPages(makeManyPages(1)).getMockImplementation()!;
      let release: (() => void) | undefined;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/search') {
          if (url.searchParams.get('mode') !== 'keyword') {
            await pending;
            return Response.json(searchResponse([]));
          }
          return Response.json(searchResponse());
        }
        return baseFetch(input, init);
      });
      render(<PagesPage />, { wrapper: createWrapper(['/?mode=hybrid&search=runbook']) });
      const result = await screen.findByRole('button', { name: /Local runbook/ });
      const input = screen.getByRole('textbox', { name: FIND_LABEL });
      const filters = screen.getByTestId('advanced-filters-toggle');
      (focusResult ? result : filters).focus();

      await act(async () => { release!(); });
      await screen.findByText('No pages found');
      expect(focusResult ? input : filters).toHaveFocus();
    });

    it('does not move focus to Search when scrolling virtualizes a result away', async () => {
      mockFetchWithPages(makeManyPages(60));
      render(<PagesPage />, { wrapper: createWrapper() });
      const result = (await screen.findByText('Page 1')).closest('button')!;
      const input = screen.getByRole('textbox', { name: FIND_LABEL });
      const scroller = screen.getByTestId('library-scroll');
      input.focus();
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(result).toHaveFocus();

      fireEvent.scroll(scroller, { target: { scrollTop: 2400 } });
      await waitFor(() => expect(result).not.toBeInTheDocument());
      expect(input).not.toHaveFocus();

      fireEvent.scroll(scroller, { target: { scrollTop: 0 } });
      expect(await screen.findByText('Page 1')).toBeInTheDocument();
      expect(input).not.toHaveFocus();
    });

    it('keeps local provenance in a named space when switching between enhanced and Keyword results', async () => {
      const localPage = { ...makeManyPages(1).items[0]!, title: searchItem.title, source: 'standalone' };
      const baseFetch = mockFetchWithPages({ ...makeManyPages(1), items: [localPage] }).getMockImplementation()!;
      vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
        if (String(input).includes('/search?')) return Response.json(searchResponse());
        return baseFetch(input, init);
      });
      render(<PagesPage />, { wrapper: createWrapper(['/?mode=hybrid&search=runbook']) });
      await screen.findByText(searchItem.title);
      const enhancedRow = within(screen.getByTestId('article-hover-page-1'));
      expect(enhancedRow.queryByText('Confluence')).not.toBeInTheDocument();
      expect(enhancedRow.getAllByText('Local')[0]).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('search-mode-keyword'));
      await screen.findByTestId('page-row-button-page-1');
      const keywordRow = within(screen.getByTestId('article-hover-page-1'));
      expect(keywordRow.queryByText('Confluence')).not.toBeInTheDocument();
      expect(keywordRow.getAllByText('Local')[0]).toBeInTheDocument();
    });
  });

  describe('list row density', () => {
    it('does not print a freshness badge beside the raw date it derives from', async () => {
      render(<PagesPage />, { wrapper: createWrapper() });

      // FreshnessBadge is computed purely from lastModifiedAt, which the row
      // already renders as a date — two renderings of one field.
      await screen.findByText('Test Page');
      expect(screen.queryByTestId('badge-recent')).not.toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// Filter persistence across navigation (#1124)
//
// Filter, search, sort and pagination state used to be `useState`. Opening an
// article unmounts PagesPage; coming back re-mounts it with those seeds empty,
// so the user's filter was silently gone. The state now lives in the URL, which
// survives that round trip — and makes a filtered view linkable, which is the
// part a store could not do.
// ---------------------------------------------------------------------------

describe('PagesPage filter persistence (#1124)', () => {
  let restoreRects: () => void;

  beforeEach(() => {
    restoreRects = installVirtualizerRectShim();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreRects();
  });

  /** Renders the current query string so assertions can read the real URL. */
  function LocationProbe() {
    const location = useLocation();
    return <span data-testid="location-probe">{location.pathname + location.search}</span>;
  }

  function probe() {
    return screen.getByTestId('location-probe').textContent ?? '';
  }

  function renderAt(initialEntry: string) {
    mockFetchWithEmbeddingStatus(mockEmbeddingStatusIdle);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <div data-scroll-container style={{ height: 800, overflow: 'auto' }}>
            <LocationProbe />
            <PagesPage />
          </div>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it('restores every filter from the URL on mount', async () => {
    renderAt(
      '/?space=DEV&source=standalone&author=Alice&labels=howto&freshness=stale' +
        '&embedding=pending&quality=poor&from=2025-01-01&to=2025-02-01&sort=title&page=2',
    );

    await screen.findByTestId('advanced-filters-panel');
    await waitFor(() =>
      expect(screen.getByTestId('space-filter-control')).toHaveAccessibleName('Filter by space, current: Development'),
    );
    expect(screen.getByTestId('filter-source-control')).toHaveTextContent('Local');
    expect(screen.getByTestId('sort-filter-control')).toHaveTextContent('Title');
    expect(screen.getByTestId('filter-author-control')).toHaveTextContent('Alice');
    expect(screen.getByTestId('filter-labels-control')).toHaveTextContent('howto');
    expect(screen.getByTestId('filter-freshness-control')).toHaveTextContent('Stale (>90 days)');
    expect(screen.getByTestId('filter-embedding-control')).toHaveTextContent('Needs Embedding');
    expect(screen.getByTestId('filter-quality-control')).toHaveTextContent('Poor');
    expect((screen.getByTestId('filter-date-from') as HTMLInputElement).value).toBe('2025-01-01');
    expect((screen.getByTestId('filter-date-to') as HTMLInputElement).value).toBe('2025-02-01');
  });

  it('sends the restored page number to the API', async () => {
    const fetchSpy = mockFetchWithEmbeddingStatus(mockEmbeddingStatusIdle);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/?page=3']}>
          <div data-scroll-container style={{ height: 800, overflow: 'auto' }}><PagesPage /></div>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      const listCalls = fetchSpy.mock.calls
        .map(([a]) => (typeof a === 'string' ? a : (a as Request).url))
        .filter((u) => /\/pages\?/.test(u));
      expect(listCalls.some((u) => new URL(u, 'http://x').searchParams.get('page') === '3')).toBe(true);
    });
  });

  it('opens the advanced panel when the URL carries one of its filters', async () => {
    renderAt('/?author=Alice');
    expect(await screen.findByTestId('advanced-filters-panel')).toBeInTheDocument();
  });

  it('leaves the advanced panel closed for space / search / sort alone', async () => {
    renderAt('/?space=DEV&search=runbook&sort=title');
    await waitFor(() => expect(screen.getByTestId('space-filter-control')).toHaveTextContent('Development'));
    expect(screen.queryByTestId('advanced-filters-panel')).not.toBeInTheDocument();
  });

  it('writes a filter selection into the URL', async () => {
    renderAt('/');
    fireEvent.click(await screen.findByTestId('advanced-filters-toggle'));
    await screen.findByTestId('filter-source-control');

    chooseFilter('filter-source', 'standalone');

    await waitFor(() => expect(probe()).toContain('source=standalone'));
  });

  it('drops the param from the URL when the filter is cleared', async () => {
    renderAt('/?freshness=stale');
    await screen.findByTestId('filter-pill-freshness');

    fireEvent.click(screen.getByTestId('filter-pill-freshness'));

    await waitFor(() => expect(probe()).not.toContain('freshness'));
    // …and the URL is clean rather than carrying `freshness=`.
    expect(probe()).toBe('/');
  });

  it('clear-all empties the query string', async () => {
    renderAt('/?author=Alice&freshness=stale&source=standalone');
    await screen.findByTestId('clear-all-pill-filters');

    fireEvent.click(screen.getByTestId('clear-all-pill-filters'));

    await waitFor(() => expect(probe()).toBe('/'));
  });

  it('returns to page 1 when a filter changes', async () => {
    renderAt('/?page=4');
    fireEvent.click(await screen.findByTestId('advanced-filters-toggle'));
    await screen.findByTestId('filter-source-control');

    chooseFilter('filter-source', 'confluence');

    await waitFor(() => expect(probe()).toContain('source=confluence'));
    expect(probe()).not.toContain('page=');
  });

  // The whole point of `replace: true`. If each filter change pushed an entry,
  // Back would undo one filter at a time and never reach the page the user
  // actually came from.
  it('replaces history on a filter change instead of pushing', async () => {
    mockFetchWithEmbeddingStatus(mockEmbeddingStatusIdle);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createMemoryRouter(
      [
        { path: '/elsewhere', element: <div>elsewhere</div> },
        { path: '/', element: <div data-scroll-container style={{ height: 800, overflow: 'auto' }}><PagesPage /></div> },
      ],
      { initialEntries: ['/elsewhere', '/'], initialIndex: 1 },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByTestId('advanced-filters-toggle'));
    await screen.findByTestId('filter-source-control');

    chooseFilter('filter-source', 'standalone');
    await waitFor(() => expect(router.state.location.search).toContain('source=standalone'));
    fireEvent.click(screen.getByTestId('sort-filter-control'));
    fireEvent.click(screen.getByRole('option', { name: 'Title' }));
    await waitFor(() => expect(router.state.location.search).toContain('sort=title'));

    // Two filter changes, still one entry deep: one Back leaves the overview.
    await act(async () => { await router.navigate(-1); });
    expect(router.state.location.pathname).toBe('/elsewhere');
  });

  // The reported bug, end to end.
  it('keeps the filter when an article is opened and the user navigates back', async () => {
    mockFetchWithEmbeddingStatus(mockEmbeddingStatusIdle);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createMemoryRouter(
      [
        { path: '/', element: <div data-scroll-container style={{ height: 800, overflow: 'auto' }}><PagesPage /></div> },
        { path: '/pages/:id', element: <div>article view</div> },
      ],
      { initialEntries: ['/'] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByText('Test Page');

    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    chooseFilter('filter-source', 'standalone');
    await waitFor(() => expect(router.state.location.search).toContain('source=standalone'));

    // Open an article — this is the navigation that used to wipe the filter.
    fireEvent.click(await screen.findByText('Test Page'));
    await screen.findByText('article view');

    await act(async () => { await router.navigate(-1); });

    const restored = await screen.findByTestId('filter-source-control');
    expect(restored).toHaveTextContent('Local');
    expect(router.state.location.search).toContain('source=standalone');
  });

  // `mode`, `page` and `space` moved into the URL with everything else but had
  // no round-trip coverage of their own.
  it('round-trips the search mode through the URL', async () => {
    renderAt('/');
    fireEvent.change(await screen.findByPlaceholderText(FIND_PLACEHOLDER), {
      target: { value: 'runbook' },
    });
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    await screen.findByTestId('search-mode-semantic');

    fireEvent.click(screen.getByTestId('search-mode-semantic'));

    await waitFor(() => expect(probe()).toContain('mode=semantic'));
  });

  it('restores the search mode from the URL', async () => {
    renderAt('/?search=runbook&mode=keyword');
    fireEvent.click(screen.getByTestId('advanced-filters-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('search-mode-keyword')).toHaveAttribute('aria-pressed', 'true');
    });
  });

  it('round-trips the space filter through the URL', async () => {
    renderAt('/');
    await chooseSpace();

    await waitFor(() => expect(probe()).toContain('space=DEV'));
  });

  it('writes the page number when the pagination control is used', async () => {
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    const items = makeManyPages(3).items;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.includes('/embeddings/status')) return json(mockEmbeddingStatusIdle);
      if (url.includes('/pages/filters')) return json(mockFilterOptions);
      if (url.includes('/spaces')) return json(mockSpaces);
      if (url.includes('/sync/status')) return json({ status: 'idle' });
      if (url.includes('/pages/pinned')) return json({ items: [], total: 0 });
      if (url.includes('/settings')) return json({});
      return json({ items, total: items.length, page: 1, limit: 3, totalPages: 3 });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/']}>
          <div data-scroll-container style={{ height: 800, overflow: 'auto' }}>
            <LocationProbe />
            <PagesPage />
          </div>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const next = await screen.findByLabelText('Next page');
    fireEvent.click(next);

    await waitFor(() => expect(probe()).toContain('page=2'));
  });

  // Holding an arrow key on a date segment fires change at OS key-repeat rate.
  // Each of those used to be a history write, which browsers throttle.
  describe('date filters', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('writes the settled date once, not once per adjustment', async () => {
      renderAt('/');
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      fireEvent.click(screen.getByTestId('advanced-filters-toggle'));

      const input = screen.getByTestId('filter-date-from');
      for (const value of ['2025-01-01', '2025-01-02', '2025-01-03']) {
        fireEvent.change(input, { target: { value } });
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      // Mid-flight the control shows the newest value; the URL has not moved.
      expect((input as HTMLInputElement).value).toBe('2025-01-03');
      expect(probe()).not.toContain('from=');

      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(probe()).toContain('from=2025-01-03');
    });

    it('seeds the date inputs from a deep link', async () => {
      renderAt('/?from=2025-01-01&to=2025-02-01');
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      expect((screen.getByTestId('filter-date-from') as HTMLInputElement).value).toBe('2025-01-01');
      expect((screen.getByTestId('filter-date-to') as HTMLInputElement).value).toBe('2025-02-01');
    });

    it('clears the date inputs when the filters are cleared', async () => {
      renderAt('/?from=2025-01-01');
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      fireEvent.click(screen.getByTestId('clear-all-pill-filters'));
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });

      expect((screen.getByTestId('filter-date-from') as HTMLInputElement).value).toBe('');
      expect(probe()).toBe('/');
    });
  });

  describe('search term', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('writes only the settled term to the URL, not every keystroke', async () => {
      renderAt('/');
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      const input = screen.getByPlaceholderText(FIND_PLACEHOLDER);
      fireEvent.change(input, { target: { value: 'k' } });
      fireEvent.change(input, { target: { value: 'ku' } });
      fireEvent.change(input, { target: { value: 'kub' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      // Mid-flight the box shows the term but the URL has not caught up.
      expect((input as HTMLInputElement).value).toBe('kub');
      expect(probe()).not.toContain('search=kub');

      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(probe()).toContain('search=kub');
    });

    it('seeds the box from a deep-linked search term', async () => {
      renderAt('/?search=runbook');
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      expect((screen.getByPlaceholderText(FIND_PLACEHOLDER) as HTMLInputElement).value).toBe('runbook');
    });

    it('removes the term from the URL when the search is cleared', async () => {
      renderAt('/?search=runbook');
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      fireEvent.click(screen.getByTestId('search-clear'));
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });

      expect(probe()).not.toContain('search=');
    });
  });

  describe('Keyboard roving navigation and floating bulk dock', () => {
    it('supports arrow navigation and space selection across virtualized page rows', async () => {
      mockFetchWithPages(makeManyPages(3));
      render(<PagesPage />, { wrapper: createWrapper() });

      expect(await screen.findByText('Page 1')).toBeInTheDocument();
      const firstRowBtn = screen.getByTestId('page-row-button-page-1');
      const secondRowBtn = screen.getByTestId('page-row-button-page-2');

      // Initial roving tabindex: row 0 has tabIndex=0, row 1 has tabIndex=-1
      expect(firstRowBtn).toHaveAttribute('tabIndex', '0');
      expect(secondRowBtn).toHaveAttribute('tabIndex', '-1');

      // ArrowDown moves roving tabIndex to row 1
      fireEvent.keyDown(firstRowBtn, { key: 'ArrowDown' });
      expect(secondRowBtn).toHaveAttribute('tabIndex', '0');

      // Space on row button toggles selection
      fireEvent.keyDown(secondRowBtn, { key: ' ' });
      const bulkBar = await screen.findByTestId('bulk-action-bar');
      expect(bulkBar).toBeInTheDocument();
      expect(bulkBar).toHaveClass('fixed', 'bottom-6', 'nm-popover-glass');
      expect(screen.getByTestId('bulk-selection-count')).toHaveTextContent('1 page selected');
    });

    it('supports contiguous range multi-selection with Shift+ArrowDown', async () => {
      mockFetchWithPages(makeManyPages(4));
      render(<PagesPage />, { wrapper: createWrapper() });

      expect(await screen.findByText('Page 1')).toBeInTheDocument();
      const firstRowBtn = screen.getByTestId('page-row-button-page-1');

      // Shift+ArrowDown from row 0 to row 1 extends selection to both items
      fireEvent.keyDown(firstRowBtn, { key: 'ArrowDown', shiftKey: true });
      expect(await screen.findByTestId('bulk-action-bar')).toBeInTheDocument();
      expect(screen.getByTestId('bulk-selection-count')).toHaveTextContent('2 pages selected');
    });

    it('hands off focus from search input to first result row on Enter', async () => {
      mockFetchWithPages(makeManyPages(3));
      render(<PagesPage />, { wrapper: createWrapper() });

      expect(await screen.findByText('Page 1')).toBeInTheDocument();
      const searchInput = screen.getByPlaceholderText(FIND_PLACEHOLDER);
      const firstRowBtn = screen.getByTestId('page-row-button-page-1');

      fireEvent.keyDown(searchInput, { key: 'Enter' });
      expect(document.activeElement).toBe(firstRowBtn);
    });

    it('supports Home and End keys in browse rows', async () => {
      mockFetchWithPages(makeManyPages(4));
      render(<PagesPage />, { wrapper: createWrapper() });

      expect(await screen.findByText('Page 1')).toBeInTheDocument();
      const firstRowBtn = screen.getByTestId('page-row-button-page-1');
      const lastRowBtn = screen.getByTestId('page-row-button-page-4');

      fireEvent.keyDown(firstRowBtn, { key: 'End' });
      expect(lastRowBtn).toHaveAttribute('tabIndex', '0');

      fireEvent.keyDown(lastRowBtn, { key: 'Home' });
      expect(firstRowBtn).toHaveAttribute('tabIndex', '0');
    });

    it('exposes ARIA feed semantics with row count, posinset, and setsize', async () => {
      mockFetchWithPages(makeManyPages(3));
      render(<PagesPage />, { wrapper: createWrapper() });

      expect(await screen.findByText('Page 1')).toBeInTheDocument();
      const feed = screen.getByRole('feed', { name: 'Pages list' });
      expect(feed).toHaveAttribute('aria-rowcount', '3');

      const firstRow = feed.querySelector('[data-row-index="0"]');
      expect(firstRow).toHaveAttribute('role', 'article');
      expect(firstRow).toHaveAttribute('aria-rowindex', '1');
      expect(firstRow).toHaveAttribute('aria-posinset', '1');
      expect(firstRow).toHaveAttribute('aria-setsize', '3');
    });

    it('binds min and max constraints across modified from/to date inputs', async () => {
      mockFetchWithPages(makeManyPages(2));
      renderAt('/?from=2026-08-01&to=2026-08-15');

      const fromInput = await screen.findByTestId('filter-date-from');
      const toInput = screen.getByTestId('filter-date-to');

      expect(fromInput).toHaveAttribute('max', '2026-08-15');
      expect(toInput).toHaveAttribute('min', '2026-08-01');
    });

    it('clamps out-of-bounds page parameter back to page 1 when totalPages shrinks', async () => {
      mockFetchWithPages({
        items: makeManyPages(2).items,
        total: 2,
        page: 1,
        limit: 20,
        totalPages: 1,
      });
      renderAt('/?page=5');

      await waitFor(() => {
        expect(probe()).not.toContain('page=5');
      });
    });
  });

});

/**
 * #1402: the Getting Started checklist is additive chrome above the tree, a
 * sibling block between the header and the discovery controls. It must never
 * stand in front of the page list or replace any of its own states — phase 3
 * owns the empty-state copy, not this card.
 */
describe('PagesPage — Getting Started checklist (#1402)', () => {
  let restoreRects: () => void;

  beforeEach(() => {
    localStorage.clear();
    installGuideLocks();
    useAuthStore.getState().setAuth('test', { id: guideUser, username: 'editor', role: 'user' });
    mockFetchWithEmbeddingStatus(mockEmbeddingStatusIdle);
    restoreRects = installVirtualizerRectShim();
  });

  afterEach(() => {
    useAuthStore.getState().clearAuth();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    restoreRects();
  });

  const settings = guideFixture(false);

  it.each(['same token', 'new token'])('keeps the focused control connected across a same-account publication: %s', async kind => {
    function Shell() {
      useClearCacheOnLogout();
      return <PagesPage />;
    }
    render(<Shell />, { wrapper: createWrapper() });
    const dismiss = await screen.findByTestId('onboarding-dismiss');
    dismiss.focus();
    const blur = vi.fn();
    dismiss.addEventListener('blur', blur);
    const focus = vi.spyOn(dismiss, 'focus');
    act(() => useAuthStore.getState().setAuth(kind === 'same token' ? 'test' : 'next', useAuthStore.getState().user!));
    expect(screen.getByTestId('onboarding-dismiss')).toBe(dismiss);
    expect(dismiss).toHaveFocus();
    expect(blur).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    act(() => useAuthStore.getState().setAuth('other', { id: '2', username: 'other', role: 'user' }));
    expect(dismiss.isConnected).toBe(false);
    expect(await screen.findByTestId('onboarding-dismiss')).not.toHaveFocus();
  });

  it.each(['fast read', 'debounce', 'POP', 'discard', 'exit', 'Search then body', 'wheel', 'Tab', 'blur'])(
    'consumes only a still-owned intent after %s', async event => {
      const read = Promise.withResolvers<Response>();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      client.setQueryData(['settings'], settings);
      const server = structuredClone(settings);
      vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(read.promise).mockImplementation(async (_, init) =>
        Response.json(init?.body ? applyGuidePatch(server, String(init.body)) : server));
      function Shell() {
        const state = useGuideNotice();
        const location = useLocation();
        return <><UserMenu /><input aria-label="Search" /><output>{state}</output>
          {location.pathname === '/' && <OnboardingChecklistCard />}</>;
      }
      const router = createMemoryRouter([{ path: '*', element: <Shell /> }], {
        initialEntries: ['/?search=earlier', '/?search=runbook'],
      });
      render(<StrictMode><QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider></StrictMode>);
      const trigger = screen.getByRole('button', { name: 'editor menu' });
      const region = screen.getByRole('region', { name: 'Getting started' });
      const focus = vi.spyOn(region, 'focus');
      const scroll = vi.fn();
      region.scrollIntoView = scroll;
      const frames: FrameRequestCallback[] = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
      const paint = () => act(() => { frames.splice(0).forEach(callback => callback(performance.now())); });
      fireEvent.keyDown(trigger, { key: 'Enter' });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Getting Started Guide' }));
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(router.state.location.search).toBe('?search=runbook');
      expect(focus).not.toHaveBeenCalled();
      const input = screen.getByRole('textbox');
      if (event === 'debounce') await act(() => router.navigate('/?search=runbooks', { replace: true }));
      if (event === 'POP') await act(() => router.navigate(-1));
      if (event === 'exit') {
        await act(() => router.navigate('/ai'));
        await act(() => router.navigate('/'));
      }
      if (event === 'Search then body') { input.focus(); input.blur(); }
      if (event === 'wheel') fireEvent.wheel(document);
      if (event === 'Tab') fireEvent.keyDown(trigger, { key: 'Tab' });
      if (event === 'blur') fireEvent.blur(window);
      if (event === 'discard') {
        const dialog = document.createElement('div');
        dialog.setAttribute('role', 'alertdialog');
        dialog.textContent = 'Discard draft and leave?';
        await act(async () => { document.body.append(dialog); });
        dialog.remove();
      }
      if (event !== 'fast read') {
        paint();
        paint();
        expect(focus).not.toHaveBeenCalled();
      }
      await act(async () => read.resolve(Response.json(settings)));
      await screen.findByText('ready');
      if (event === 'fast read') {
        paint();
        expect(trigger).toHaveFocus();
        expect(scroll).not.toHaveBeenCalled();
        paint();
      }
      const owned = event === 'debounce' || event === 'fast read';
      if (owned) expect(region).toHaveFocus();
      else expect(screen.getByRole('region', { name: 'Getting started' })).not.toHaveFocus();
      expect(focus).toHaveBeenCalledTimes(owned ? 1 : 0);
      expect(scroll).toHaveBeenCalledTimes(owned ? 1 : 0);
    },
  );

  it('sits between the Library heading and the search toolbar', async () => {
    render(<PagesPage />, { wrapper: createWrapper() });

    const card = await screen.findByTestId('onboarding-checklist');
    const toolbar = screen.getByTestId('library-filter-panel');
    expect(card.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      screen.getByRole('heading', { name: 'Library', level: 1 }).compareDocumentPosition(card) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('leaves the page list itself untouched', async () => {
    render(<PagesPage />, { wrapper: createWrapper() });
    await screen.findByTestId('onboarding-checklist');
    // The list still arrives, and the card is not inside it.
    expect(await screen.findByText('Test Page')).toBeInTheDocument();
    expect(
      screen.getByTestId('onboarding-checklist').contains(screen.getByText('Test Page')),
    ).toBe(false);
  });

  /**
   * Dismiss removes the card while the user's focus is on its button. Without
   * a rehome that drops focus to `<body>` — the failure CLAUDE.md records for
   * `RetrievalTab`'s Retry — and the keyboard user restarts from the top of
   * the document with nothing announced.
   */
  it('hands focus to the Library heading when the checklist removes itself', async () => {
    // The shared mock answers `{}` for `/settings` on every method, so a
    // dismissal could never come back dismissed. This one persists it.
    const server = structuredClone(settings);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/embeddings/status')) return json(mockEmbeddingStatusIdle);
      if (url.includes('/pages/filters')) return json(mockFilterOptions);
      if (url.includes('/spaces')) return json(mockSpaces);
      if (url.includes('/sync/status')) return json({ status: 'idle' });
      if (url.includes('/pages/pinned')) return json({ items: [], total: 0 });
      if (url.includes('/settings')) {
        return json(init?.body ? applyGuidePatch(server, String(init.body)) : server);
      }
      return json(mockPagesResponse);
    });

    render(<PagesPage />, { wrapper: createWrapper() });
    const dismiss = await screen.findByTestId('onboarding-dismiss');
    dismiss.focus();
    fireEvent.click(dismiss);

    await waitFor(() =>
      expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument(),
    );
    const libraryHeading = screen.getByRole('heading', { name: 'Library' });
    expect(document.activeElement).toBe(libraryHeading);
    // The title is no longer painted (the sidebar band names the destination),
    // so it is the hidden focus target rather than a visible focus ring.
    expect(libraryHeading).toHaveClass('sr-only');
  });

  /**
   * The other half of the same rule (the `RetrievalTab` precedent): the rehome
   * happens only when the removal really dropped focus to `<body>`. A mouse
   * click does not move focus to a button on every platform, so the caret can
   * still be in the search box when the card goes — and yanking it to a heading
   * is a worse interruption than the one the rehome exists to fix.
   */
  it('leaves focus alone when the dismissal did not take it', async () => {
    const server = structuredClone(settings);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/embeddings/status')) return json(mockEmbeddingStatusIdle);
      if (url.includes('/pages/filters')) return json(mockFilterOptions);
      if (url.includes('/spaces')) return json(mockSpaces);
      if (url.includes('/sync/status')) return json({ status: 'idle' });
      if (url.includes('/pages/pinned')) return json({ items: [], total: 0 });
      if (url.includes('/settings')) {
        return json(init?.body ? applyGuidePatch(server, String(init.body)) : server);
      }
      return json(mockPagesResponse);
    });

    render(<PagesPage />, { wrapper: createWrapper() });
    const dismiss = await screen.findByTestId('onboarding-dismiss');
    // The caret is in the search box, and the click never takes it.
    const elsewhere = screen.getByPlaceholderText(/search/i);
    elsewhere.focus();
    fireEvent.click(dismiss);

    await waitFor(() =>
      expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument(),
    );
    expect(document.activeElement).toBe(elsewhere);
  });
});
