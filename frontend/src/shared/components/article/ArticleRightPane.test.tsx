import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes } from 'react-router-dom';
import { LazyMotion, domAnimation } from 'framer-motion';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ArticleRightPane } from './ArticleRightPane';
import { apiFetch } from '../../lib/api';
import { formatDateStamp } from '../../lib/format-relative-time';
import { useArticleViewStore } from '../../../stores/article-view-store';
import { useUiStore } from '../../../stores/ui-store';
import { useAiDockStore } from '../../../stores/ai-dock-store';
import { toast } from 'sonner';

const mockNavigate = vi.fn();
const mockDeletePage = vi.fn();
const mockPinPage = vi.fn();
const mockUnpinPage = vi.fn();
const mockExportPdfAsync = vi.fn();
const mockResyncPage = vi.fn();
const mockReembedPage = vi.fn();
const mockRequalityPage = vi.fn();
let resyncIsPending = false;
let reembedIsPending = false;
let requalityIsPending = false;
// What the stubbed `usecase-default?usecase=auto_tag` answers (#2133).
let autoTagAnswer: 'assigned' | 'unassigned' | 'not-found' | 'unavailable' = 'assigned';

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

const mockVerifyPage = vi.fn();
let mockRelocateAllowed = true;

// Feeds `usePageNotes` through the stubbed `apiFetch` below so the collapsed
// rail's open-notes badge can be exercised at zero and at a real count.
let mockNotes: Array<{ id: string; parentId: string | null; resolved: boolean }> = [];

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

const mockPage = {
  id: 'page-1',
  confluenceId: '98765432',
  title: 'Engineering Handbook',
  spaceKey: 'ENG',
  source: 'confluence' as const,
  bodyHtml: '<h1>Intro</h1>',
  bodyText: 'Body',
  version: 7,
  parentId: null,
  labels: ['docs'],
  author: 'simon',
  lastModifiedAt: '2026-03-01T12:00:00Z',
  lastSynced: '2026-03-01T12:00:00Z',
  hasChildren: false,
  embeddingDirty: false,
  embeddingStatus: 'embedded',
  embeddedAt: '2026-03-01T12:00:00Z',
  embeddingError: null,
  qualityScore: 85,
  qualityStatus: 'analyzed' as const,
  qualityCompleteness: 80,
  qualityClarity: 90,
  qualityStructure: 85,
  qualityAccuracy: 82,
  qualityReadability: 88,
  qualitySummary: 'Well-written article',
  qualityAnalyzedAt: '2026-03-01T12:00:00Z',
  qualityError: null,
  verifiedAt: null as string | null,
};

let currentMockPage: typeof mockPage | (typeof mockPage & { confluenceId: null }) = mockPage;

/** #1882: a No-AI article exactly as the server reports it after the policy write. */
const noAiPage = {
  ...mockPage, aiPolicy: 'none', embeddingStatus: 'policy_blocked', summaryStatus: 'policy_blocked',
  qualityStatus: 'policy_blocked', qualityScore: null, aiPolicyBlockReason: 'policy_none',
  aiPolicyBlockedStages: ['embedding', 'summary', 'quality'], aiPolicyRecovering: false,
} as unknown as typeof mockPage;

/** Arbitrary `text-[Npx]` classes under DESIGN.md's 13px chrome floor. */
function arbitraryFontSizesBelow13(root: HTMLElement): string[] {
  return [root, ...root.querySelectorAll('*')].flatMap((el) =>
    [...(el.getAttribute('class') ?? '').matchAll(/text-\[(\d+(?:\.\d+)?)px\]/g)]
      .filter((m) => Number(m[1]) < 13)
      .map((m) => m[0]));
}

vi.mock('../../hooks/use-pages', () => ({
  usePage: () => ({ data: currentMockPage, isLoading: false }),
  useDeletePage: () => ({ mutateAsync: mockDeletePage }),
  usePinnedPages: () => ({ data: { items: [] }, isLoading: false }),
  usePinPage: () => ({ mutate: mockPinPage }),
  useUnpinPage: () => ({ mutate: mockUnpinPage }),
  useResyncPage: () => ({ mutate: mockResyncPage, isPending: resyncIsPending }),
  useReembedPage: () => ({ mutate: mockReembedPage, isPending: reembedIsPending }),
  useRequalityPage: () => ({ mutate: mockRequalityPage, isPending: requalityIsPending }),
}));

vi.mock('../../hooks/use-settings', () => ({
  useSettings: () => ({
    data: { confluenceUrl: 'https://confluence.example.com' },
  }),
}));

// Stub apiFetch so the usecase-default query resolves "configured" (Auto-tag visible).
// RelocateDialog is rendered for real (the pane must hand it the page's own
// `source`); an empty object is a truthy preview and then crashes on
// `accessChange.from`.
vi.mock('../../lib/api', () => ({
  apiFetch: vi.fn(async (url: string) => {
    if (url.includes('usecase-default')) {
      if (autoTagAnswer === 'not-found') throw Object.assign(new Error('Not found'), { statusCode: 404 });
      if (autoTagAnswer === 'unavailable') throw Object.assign(new Error('Unavailable'), { statusCode: 503 });
      if (autoTagAnswer === 'unassigned') {
        return { usecase: 'auto_tag', providerId: null, providerName: null, model: null, vision: null };
      }
      return {
        usecase: 'auto_tag',
        providerId: '11111111-1111-4111-8111-111111111111',
        providerName: 'Local',
        model: 'bge-x',
        vision: null,
      };
    }
    if (url.includes('/relocate/preview')) {
      return {
        pageId: 1,
        title: 'Engineering Handbook',
        source: 'standalone',
        spaceKey: null,
        confluenceId: null,
        target: 'confluence',
        childCount: 0,
        subtreeEffect: null,
        attachmentCount: 0,
        localVersionCount: 0,
        accessChange: {
          from: 'Private article — only tester can read it',
          to: 'Everyone with access to the chosen Confluence space',
          gains: [],
          loses: [],
          truncated: false,
        },
        upstreamDeletion: null,
      };
    }
    if (url.includes('/comments')) return mockNotes;
    return {};
  }),
}));

vi.mock('../../hooks/use-permission', () => ({
  usePermission: (permission: string) => ({
    allowed: permission === 'pages:relocate' ? mockRelocateAllowed : false,
    loading: false,
    error: null,
  }),
}));

vi.mock('../../hooks/use-spaces', () => ({
  useSpaces: () => ({ data: [{ key: 'DEV', name: 'Developer Docs', source: 'confluence' }] }),
}));

vi.mock('../../hooks/use-standalone', () => ({
  useExportPdf: () => ({ mutateAsync: mockExportPdfAsync, isPending: false }),
  useVerifyPage: () => ({ mutateAsync: mockVerifyPage, isPending: false }),
  useLocalSpaces: () => ({ data: [{ key: 'HOME', name: 'Home', source: 'local' }] }),
}));

vi.mock('../../../features/pages/AutoTagger', () => ({
  AutoTagger: ({ pageId, currentLabels }: { pageId: string; currentLabels: string[] }) => (
    <div data-testid="auto-tagger" data-page-id={pageId} data-labels={currentLabels.join(',')} />
  ),
}));

// The pane hosts the assistant as a tab now. DockPanel consumes AiContext and
// the whole AI data stack; this file is about the PANE, so the panel is stubbed
// the same way AutoTagger and the badges are. AiDock.test.tsx covers the panel.
vi.mock('../../../features/ai/dock/DockPanel', () => ({
  DockPanel: () => <div data-testid="dock-panel-stub" />,
}));

vi.mock('../badges/FreshnessBadge', () => ({
  FreshnessBadge: ({ lastModified }: { lastModified: string }) => <span>{lastModified}</span>,
}));

vi.mock('../badges/EmbeddingStatusBadge', () => ({
  EmbeddingStatusBadge: ({
    embeddingStatus,
    onRetry,
  }: {
    embeddingStatus: string;
    onRetry?: () => void;
  }) => (
    <span data-testid="embedding-status-badge">
      {embeddingStatus}
      {onRetry && (
        <button data-testid="mock-embedding-retry-btn" onClick={onRetry}>
          Retry
        </button>
      )}
    </span>
  ),
}));

vi.mock('../badges/QualityScoreBadge', () => ({
  QualityScoreBadge: ({ qualityScore }: { qualityScore: number | null }) => (
    <span data-testid="quality-score-badge">{qualityScore ?? 'N/A'}</span>
  ),
}));

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/pages/page-1']}>
          <LazyMotion features={domAnimation}>
            <Routes>
              <Route path="/pages/:id" element={children} />
            </Routes>
          </LazyMotion>
        </MemoryRouter>
      </QueryClientProvider>
    );
  };
}

describe('ArticleRightPane', () => {
  beforeEach(() => {
    currentMockPage = mockPage;
    mockNavigate.mockReset();
    mockDeletePage.mockReset().mockResolvedValue(undefined);
    mockPinPage.mockReset();
    mockUnpinPage.mockReset();
    mockExportPdfAsync.mockReset();
    mockResyncPage.mockReset();
    mockReembedPage.mockReset();
    mockRequalityPage.mockReset();
    mockVerifyPage.mockReset().mockResolvedValue(undefined);
    mockRelocateAllowed = true;
    mockNotes = [];
    resyncIsPending = false;
    reembedIsPending = false;
    requalityIsPending = false;
    localStorage.clear();
    useUiStore.setState({
      articleSidebarCollapsed: false,
      articleSidebarLaptopExpanded: false,
      articleSidebarWidth: 400,
    });
    useArticleViewStore.setState({ headings: [], editing: false });
    // The dock forces this pane into its rail while open (#1126), so a test
    // that opens it would otherwise change what every later test renders.
    useAiDockStore.setState({ open: false });
    // jsdom's default. `useIsDockWideLayout` reads it via matchMedia, and the
    // pane steps aside entirely below 1100px while the dock is open.
    window.innerWidth = 1280;
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders the expanded pane with header and slim Details inspector', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.getByTestId('article-right-pane')).toBeInTheDocument();
    expect(screen.getByRole('tablist', { name: 'Page context views' })).toBeInTheDocument();
    expect(screen.getByLabelText('Collapse page sidebar')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Details' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { name: 'Source' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Document health' })).toBeInTheDocument();
    expect(screen.getByTestId('document-lifecycle')).not.toHaveAttribute('open');
    // Notes is its own tab now, so the Details column carries no notes region.
    expect(screen.queryByTestId('details-notes-section')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Notes/ })).toBeInTheDocument();
    // Read-mode page actions, danger zone, and duplicate labels moved to the read toolbar.
    expect(screen.queryByTestId('article-actions')).not.toBeInTheDocument();
    expect(screen.queryByTestId('danger-zone')).not.toBeInTheDocument();
    expect(screen.queryByTestId('document-labels')).not.toBeInTheDocument();
  });

  it('orders Details as Source, AI policy, Document lifecycle, Document health', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    const policy = document.querySelector('details[aria-label="Article AI policy"]');
    expect(policy, 'AI policy section must be mounted in Details').not.toBeNull();
    const order = [
      screen.getByTestId('details-source'),
      policy!,
      screen.getByTestId('document-lifecycle'),
      screen.getByTestId('document-health'),
    ];
    for (let i = 1; i < order.length; i += 1) {
      expect(
        order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });

  it('opens on the outline when the page has document structure', () => {
    useArticleViewStore.setState({
      headings: [{ id: 'intro', text: 'Introduction', level: 1 }],
    });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.getByRole('tab', { name: /Outline/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Introduction')).toBeInTheDocument();
    expect(screen.queryByTestId('details-source')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
    expect(screen.getByTestId('details-source')).toBeInTheDocument();
  });

  it('gives outline expand a 24px out-of-flow hit target', () => {
    useArticleViewStore.setState({
      headings: [
        { id: 'intro', text: 'Introduction', level: 1 },
        { id: 'setup', text: 'Setup', level: 2 },
      ],
    });

    render(<ArticleRightPane />, { wrapper: createWrapper() });
    const expand = screen.getByLabelText('Collapse section');
    expect(expand).toHaveAttribute('aria-hidden', 'true');
    expect(expand).toHaveAttribute('tabIndex', '-1');
    expect(expand.className).toMatch(/\bsize-6\b/);
    expect(expand.className).toMatch(/\babsolute\b/);
  });

  it('switches between Outline and Details tabs using Alt+O and Alt+D hotkeys', () => {
    useArticleViewStore.setState({
      headings: [{ id: 'intro', text: 'Introduction', level: 1 }],
    });

    render(<ArticleRightPane />, { wrapper: createWrapper() });
    expect(screen.getByRole('tab', { name: /Outline/ })).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(window, { key: 'd', altKey: true });
    expect(screen.getByRole('tab', { name: 'Details' })).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(window, { key: 'o', altKey: true });
    expect(screen.getByRole('tab', { name: /Outline/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('honors explicit inspector view requests from layout presets', () => {
    useArticleViewStore.setState({
      headings: [{ id: 'intro', text: 'Introduction', level: 1 }],
    });

    const { rerender } = render(
      <ArticleRightPane inspectorViewRequest={{ view: 'details', requestId: 1 }} />,
      { wrapper: createWrapper() },
    );
    expect(screen.getByRole('tab', { name: 'Details' })).toHaveAttribute('aria-selected', 'true');

    rerender(<ArticleRightPane inspectorViewRequest={{ view: 'outline', requestId: 2 }} />);
    expect(screen.getByRole('tab', { name: /Outline/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('collapses to a slim rail when the collapse button is clicked', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByLabelText('Collapse page sidebar'));

    expect(screen.getByTestId('article-right-pane-rail')).toBeInTheDocument();
    expect(screen.queryByTestId('article-right-pane')).not.toBeInTheDocument();
  });

  it('expands from the rail when the expand button is clicked', () => {
    useUiStore.setState({ articleSidebarCollapsed: true });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.getByTestId('article-right-pane-rail')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Expand inspector'));

    expect(screen.getByTestId('article-right-pane')).toBeInTheDocument();
  });

  it('keeps the inspector toggle in the top 48px band when collapsed', () => {
    useUiStore.setState({ articleSidebarCollapsed: true });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    const expand = screen.getByLabelText('Expand inspector');
    const band = expand.parentElement!;
    // Same 48px row, same 8px inset and same 28px control as the expanded tab
    // row, at the rail's first slot — closing must not move the toggle.
    expect(band.className).toContain('h-12');
    expect(band.className).toContain('px-2');
    expect(band.className).toContain('panel-toolbar');
    expect(screen.getByTestId('article-right-pane-rail').firstElementChild).toBe(band);
  });

  it('starts collapsed below xl even when the wide-layout preference is expanded', () => {
    window.innerWidth = 1024;
    useUiStore.setState({
      articleSidebarCollapsed: false,
      articleSidebarLaptopExpanded: false,
    });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.getByTestId('article-right-pane-rail')).toBeInTheDocument();
    expect(screen.queryByTestId('article-right-pane')).not.toBeInTheDocument();
  });

  it('expands on laptop via the laptop-expanded flag, not the wide persist', () => {
    window.innerWidth = 1024;
    useUiStore.setState({
      articleSidebarCollapsed: true,
      articleSidebarLaptopExpanded: false,
    });

    render(<ArticleRightPane />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByLabelText('Expand inspector'));

    expect(useUiStore.getState().articleSidebarLaptopExpanded).toBe(true);
    expect(screen.getByTestId('article-right-pane')).toBeInTheDocument();
  });

  it('hides action buttons when editing is active', () => {
    useArticleViewStore.setState({ editing: true });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.queryByTestId('article-actions')).not.toBeInTheDocument();
    // No "AI Assistant" assertion here any more: that control was removed from
    // Page actions, so asserting its absence would pass whether or not editing
    // hides anything — a green cell testing nothing.
  });

  it('keeps AI-Tagging available in edit mode (#354)', () => {
    useArticleViewStore.setState({ editing: true });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    // The read-mode action panel is hidden, but AI-Tagging is rendered
    // in its own edit-mode wrapper.
    expect(screen.queryByTestId('article-actions')).not.toBeInTheDocument();
    const editPanel = screen.getByTestId('article-actions-edit');
    expect(editPanel).toBeInTheDocument();

    // AutoTagger mock attaches data-* attrs identical to the read-mode case.
    const autoTagger = screen.getByTestId('auto-tagger');
    expect(autoTagger).toBeInTheDocument();
    expect(autoTagger).toHaveAttribute('data-page-id', 'page-1');
  });

  describe('AI-Tagging availability from usecase-default (#2133)', () => {
    afterEach(() => {
      autoTagAnswer = 'assigned';
    });

    it('asks with unassigned=empty and keeps AI-Tagging for an assigned use case', async () => {
      useArticleViewStore.setState({ editing: true });
      vi.mocked(apiFetch).mockClear();

      render(<ArticleRightPane />, { wrapper: createWrapper() });

      await waitFor(() =>
        expect(apiFetch).toHaveBeenCalledWith('/llm/usecase-default?usecase=auto_tag&unassigned=empty'),
      );
      // Let the answer settle: the tagger stays.
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.getByTestId('auto-tagger')).toBeInTheDocument();
    });

    it.each([
      ['a null tuple (200, nothing assigned)', 'unassigned'],
      ['a 404 (older backend)', 'not-found'],
      ['a 503 (resolver failure)', 'unavailable'],
    ] as const)('hides AI-Tagging for %s', async (_name, answer) => {
      autoTagAnswer = answer;
      useArticleViewStore.setState({ editing: true });

      render(<ArticleRightPane />, { wrapper: createWrapper() });

      await waitFor(() => expect(screen.queryByTestId('auto-tagger')).not.toBeInTheDocument());
    });
  });

  it('hides the Version history trigger while editing (#709)', () => {
    useArticleViewStore.setState({ editing: true });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.queryByText('Version history')).not.toBeInTheDocument();
  });

  it('preserves Source and Document health in edit mode', () => {
    useArticleViewStore.setState({ editing: true });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.getByRole('heading', { name: 'Source' })).toBeInTheDocument();
    expect(screen.getByText('Confluence · ENG')).toBeInTheDocument();
    expect(screen.queryByText('v7')).not.toBeInTheDocument();
    expect(screen.getByText('Document health')).toBeInTheDocument();
    expect(screen.getByTestId('embedding-status-badge')).toBeInTheDocument();
    expect(screen.getByTestId('quality-score-badge')).toBeInTheDocument();
  });

  it('renders Version history in the collapsed rail overflow', async () => {
    useUiStore.setState({ articleSidebarCollapsed: true });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByTestId('article-actions-rail'));
    expect(await screen.findByTestId('article-history-rail-btn')).toBeInTheDocument();
    expect(screen.getByLabelText('Version history')).toBeInTheDocument();
  });

  it('does not render a duplicate retry button inside EmbeddingStatusBadge', () => {
    currentMockPage = { ...mockPage, embeddingStatus: 'failed' };
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.queryByTestId('mock-embedding-retry-btn')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('health-remedy-retry-index'));

    expect(mockReembedPage).toHaveBeenCalledTimes(1);
    expect(mockReembedPage.mock.calls[0]![0]).toBe('page-1');
  });

  // #1126: the way in used to navigate to /ai?mode=improve&pageId=…, taking the
  // document off screen to operate on it. It shows the assistant beside the
  // document instead. #1176: and only shows it — it queues no work.
  //
  // The trigger under test is now the TAB. There was also an "AI Assistant"
  // button in Page actions, which this test used to click; it was removed once
  // the assistant became the tab immediately to its left, since it duplicated
  // the tablist one row below it. Both halves that matter are unchanged: no
  // navigation, and nothing starts on open.
  it('shows the assistant in this pane instead of navigating away, and starts nothing', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByTestId('page-context-tab-assistant'));

    expect(screen.getByTestId('page-context-tab-assistant')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  // These two cells asserted the opposite until the assistant became a tab: the
  // pane used to collapse to its rail whenever `dockOpen` was set, because the
  // assistant was a third column that needed the room. There is no column now.
  //
  // Re-adding the OR is not a cosmetic regression. `AppLayout` consumes the flag
  // in an effect — after commit — so the pane starts collapsing, and its width is
  // a framer spring: measured per rAF, it ran 280 → 1 → 280 over ~30 frames on
  // the very keystroke meant to open it. jsdom performs no layout, so that is
  // invisible here; what these cells can pin is the cause, which is whether the
  // pane consults `dockOpen` at all.
  it('does not collapse for the dock flag on a wide layout — the assistant is a tab', () => {
    window.innerWidth = 1400;
    useAiDockStore.setState({ open: true });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.getByTestId('article-right-pane')).toBeInTheDocument();
    expect(screen.queryByTestId('article-right-pane-rail')).not.toBeInTheDocument();
    expect(useUiStore.getState().articleSidebarCollapsed).toBe(false);
  });

  it('expands on its own preference alone, without consulting the dock', () => {
    window.innerWidth = 1400;
    useUiStore.setState({ articleSidebarCollapsed: true });
    useAiDockStore.setState({ open: true });

    render(<ArticleRightPane />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByLabelText('Expand inspector'));

    expect(useUiStore.getState().articleSidebarCollapsed).toBe(false);
    // Untouched: closing the sheet is `AppLayout`'s job and the `.` shortcut's,
    // not something this pane's expand control reaches sideways to do.
    expect(useAiDockStore.getState().open).toBe(true);
  });

  it('steps aside entirely below the wide breakpoint while the dock is open', () => {
    window.innerWidth = 900;
    useAiDockStore.setState({ open: true });

    const { container } = render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(container).toBeEmptyDOMElement();
  });

  it('as a sheet stays expanded even when the dock flag is set', () => {
    window.innerWidth = 500;
    useAiDockStore.setState({ open: true });
    useUiStore.setState({ articleSidebarCollapsed: true });

    render(
      <ArticleRightPane presentation="sheet" />,
      { wrapper: createWrapper() },
    );

    expect(screen.getByTestId('article-right-pane')).toBeInTheDocument();
    expect(screen.queryByTestId('article-right-pane-rail')).not.toBeInTheDocument();
    expect(screen.queryByRole('separator', { name: 'Resize page sidebar' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Close page inspector')).toBeInTheDocument();
  });

  it('as a sheet closes via the header control instead of collapsing to a rail', () => {
    const onRequestClose = vi.fn();
    render(
      <ArticleRightPane presentation="sheet" onRequestClose={onRequestClose} />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByLabelText('Close page inspector'));
    expect(onRequestClose).toHaveBeenCalledOnce();
    expect(useUiStore.getState().articleSidebarCollapsed).toBe(false);
  });

  it('falls back to Details when navigating from a structured page to a heading-free page', async () => {
    useArticleViewStore.setState({
      headings: [{ id: 'intro', text: 'Introduction', level: 1 }],
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [{ path: '/pages/:id', element: <ArticleRightPane /> }],
      { initialEntries: ['/pages/page-1'] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <LazyMotion features={domAnimation}>
          <RouterProvider router={router} />
        </LazyMotion>
      </QueryClientProvider>,
    );
    expect(screen.getByRole('tab', { name: /Outline/ })).toHaveAttribute('aria-selected', 'true');

    await act(async () => {
      await router.navigate('/pages/page-2');
    });
    act(() => {
      useArticleViewStore.getState().setHeadings([]);
    });

    expect(screen.getByRole('tab', { name: 'Details' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('details-source')).toBeInTheDocument();
  });

  it('offers Re-index in Document health and keeps Pull latest off Source', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.queryByTestId('article-resync-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('document-health')).toContainElement(screen.getByTestId('article-reembed-btn'));
  });

  it('routes the rail’s pull through the same confirm', async () => {
    useUiStore.setState({ articleSidebarCollapsed: true });
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByTestId('article-actions-rail'));
    fireEvent.click(screen.getByTestId('article-resync-rail-btn'));

    expect(await screen.findByTestId('confirm-dialog')).toHaveTextContent('Pull the latest version from Confluence?');
    expect(mockResyncPage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));
    expect(mockResyncPage).toHaveBeenCalledTimes(1);
  });

  describe('document health remedies', () => {
    it('renders structured health rows without a redundant summary callout when healthy', () => {
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      expect(screen.queryByTestId('document-health-callout')).not.toBeInTheDocument();
      expect(screen.queryByTestId('document-health-summary')).not.toBeInTheDocument();
      expect(screen.queryByTestId('document-health-actions')).not.toBeInTheDocument();
      expect(screen.getByTestId('health-row-quality')).toContainElement(screen.getByTestId('article-requality-btn'));
      expect(screen.getByTestId('health-row-indexing')).toContainElement(screen.getByTestId('article-reembed-btn'));
      expect(screen.getByTestId('health-row-verification')).toContainElement(screen.getByTestId('verify-btn'));
      expect(screen.getByTestId('health-row-freshness')).toBeInTheDocument();
    });

    it('offers Index now first for an unindexed page and drops the duplicate re-index', () => {
      currentMockPage = { ...mockPage, embeddingStatus: 'not_embedded' };
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      const remedy = screen.getByTestId('health-remedy-index');
      expect(remedy).toHaveTextContent('Index now');
      expect(screen.getByTestId('document-health-actions').firstElementChild).toBe(remedy);
      expect(screen.queryByTestId('article-reembed-btn')).not.toBeInTheDocument();

      fireEvent.click(remedy);
      expect(mockReembedPage).toHaveBeenCalledTimes(1);
      expect(mockReembedPage.mock.calls[0]![0]).toBe('page-1');
    });

    it('offers Retry indexing when indexing failed', () => {
      currentMockPage = { ...mockPage, embeddingStatus: 'failed' };
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByRole('button', { name: 'Retry indexing' }));
      expect(mockReembedPage).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('article-reembed-btn')).not.toBeInTheDocument();
    });

    it('offers Re-check quality as the remedy when analysis failed, without a duplicate', () => {
      currentMockPage = { ...mockPage, qualityStatus: 'failed', qualityScore: null } as unknown as typeof currentMockPage;
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      expect(screen.getAllByRole('button', { name: 'Re-check quality' })).toHaveLength(1);
      expect(screen.queryByTestId('article-requality-btn')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('health-remedy-requality'));
      expect(mockRequalityPage).toHaveBeenCalledTimes(1);
    });

    // #1176: opening the assistant runs nothing and chooses nothing.
    it('opens the Assistant tab for a low score and starts no work', () => {
      currentMockPage = { ...mockPage, qualityScore: 40 };
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByTestId('health-open-assistant'));

      expect(screen.getByTestId('page-context-tab-assistant')).toHaveAttribute('aria-selected', 'true');
      expect(mockReembedPage).not.toHaveBeenCalled();
      expect(mockRequalityPage).not.toHaveBeenCalled();
      expect(mockResyncPage).not.toHaveBeenCalled();
      expect(mockVerifyPage).not.toHaveBeenCalled();
      expect(mockNavigate).not.toHaveBeenCalled();
    });

    // #1882: the server's blocked stages refuse their maintenance action and
    // say why, instead of answering a press with "Nothing to re-embed."
    it('refuses policy-blocked maintenance actions and describes them with the policy reason', () => {
      currentMockPage = noAiPage;
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      const reason = screen.getByTestId('document-health-policy-reason');
      expect(reason).toHaveTextContent('Blocked by policy: this article is No AI allowed');
      for (const testId of ['article-reembed-btn', 'article-requality-btn']) {
        const action = screen.getByTestId(testId);
        // Reachable by keyboard and announced as unavailable, with the reason.
        expect(action).toHaveAttribute('aria-disabled', 'true');
        expect(action).toBeEnabled();
        expect(action).toHaveAccessibleDescription(reason.textContent!);
        fireEvent.click(action);
      }
      expect(mockReembedPage).not.toHaveBeenCalled();
      expect(mockRequalityPage).not.toHaveBeenCalled();
    });

    it('blocks only the stage the server refused', () => {
      currentMockPage = {
        ...mockPage, aiPolicy: 'local_only', embeddingStatus: 'policy_blocked',
        aiPolicyBlockReason: 'provider_not_local', aiPolicyBlockedStages: ['embedding'], aiPolicyRecovering: false,
      } as unknown as typeof currentMockPage;
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      expect(screen.getByTestId('article-reembed-btn')).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByTestId('article-reembed-btn')).toHaveAccessibleDescription(/assigned provider is not declared local/);
      const requality = screen.getByTestId('article-requality-btn');
      expect(requality).not.toHaveAttribute('aria-disabled');
      fireEvent.click(requality);
      expect(mockRequalityPage).toHaveBeenCalledTimes(1);
    });

    it('keeps maintenance live once the server reports nothing blocked (recovering)', () => {
      currentMockPage = {
        ...mockPage, aiPolicyBlockReason: 'policy_changed', aiPolicyBlockedStages: [], aiPolicyRecovering: true,
      } as unknown as typeof currentMockPage;
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByTestId('article-reembed-btn'));
      expect(mockReembedPage).toHaveBeenCalledTimes(1);
    });

    it('holds the 13px floor in Document health', () => {
      currentMockPage = noAiPage;
      render(<ArticleRightPane />, { wrapper: createWrapper() });
      expect(arbitraryFontSizesBelow13(screen.getByTestId('document-health'))).toEqual([]);
    });
  });

  it('counts open notes on the Notes tab and names its panel exactly “Notes”', async () => {
    mockNotes = [{ id: 'n1', parentId: null, resolved: false }];
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    await waitFor(() => expect(screen.getByTestId('page-context-tab-notes')).toHaveTextContent('1'));
    expect(screen.getByTestId('page-context-tab-details')).not.toHaveTextContent('1');
    fireEvent.click(screen.getByTestId('page-context-tab-notes'));
    expect(screen.getByRole('tabpanel', { name: 'Notes' })).toHaveAttribute('id', 'page-context-panel-notes');
  });

  it('mounts the verification status region before anything is recorded', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    const region = screen.getByTestId('verify-announcer');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toBeEmptyDOMElement();
  });

  it('shows when a Confluence page last synced, with the date stamp visible', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    const stamp = formatDateStamp(mockPage.lastSynced);
    expect(screen.getByText('Last synced')).toBeInTheDocument();
    expect(screen.getByTestId('last-synced-exact')).toHaveTextContent(stamp);
    expect(screen.getByTestId('last-synced-exact').closest('dd')).toHaveAttribute(
      'title',
      new Date(mockPage.lastSynced).toLocaleString(),
    );
    // Rendered text, not a tooltip: the pane's entrance animation starts at
    // opacity 0 in jsdom, so this asserts it is not screen-reader-only instead.
    expect(screen.getByTestId('last-synced-exact')).not.toHaveClass('sr-only');
  });

  it('invokes requality mutation when Re-check Quality is clicked', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByTestId('article-requality-btn'));

    expect(mockRequalityPage).toHaveBeenCalledTimes(1);
    expect(mockRequalityPage.mock.calls[0]![0]).toBe('page-1');
  });

  it('renders Re-check Quality for locally-authored pages too', () => {
    currentMockPage = { ...mockPage, confluenceId: null };

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.getByTestId('article-requality-btn')).toBeInTheDocument();
  });

  it('renders rail actions when collapsed and invokes requality from the rail', () => {
    useUiStore.setState({ articleSidebarCollapsed: true });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.getByTestId('article-right-pane-rail')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('article-actions-rail'));
    fireEvent.click(screen.getByTestId('article-requality-rail-btn'));

    expect(mockRequalityPage).toHaveBeenCalledTimes(1);
    expect(mockRequalityPage.mock.calls[0]![0]).toBe('page-1');
  });

  it('hides the rail overflow while editing, but keeps Assistant and Outline', () => {
    useUiStore.setState({ articleSidebarCollapsed: true });
    useArticleViewStore.setState({
      editing: true,
      headings: [{ id: 'intro', text: 'Introduction', level: 1 }],
    });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.getByTestId('article-right-pane-rail')).toBeInTheDocument();
    expect(screen.getByTestId('article-outline-rail-btn')).toBeInTheDocument();
    expect(screen.getByTestId('article-assistant-rail-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('article-actions-rail')).not.toBeInTheDocument();
  });

  describe('collapsed rail hybrid (primary + overflow)', () => {
    function renderRail() {
      useUiStore.setState({ articleSidebarCollapsed: true });
      return render(<ArticleRightPane />, { wrapper: createWrapper() });
    }

    it('is a complementary landmark named Page inspector', () => {
      renderRail();
      const rail = screen.getByTestId('article-right-pane-rail');
      expect(rail.tagName).toBe('ASIDE');
      expect(rail).toHaveAttribute('aria-label', 'Page inspector');
    });

    it('keeps the collapsed rail focused on its controls without a redundant view label', () => {
      renderRail();
      expect(screen.queryByTestId('inspector-rail-current-view')).not.toBeInTheDocument();
      expect(screen.getByTestId('article-details-rail-btn')).toHaveAccessibleName('Page details');
      expect(screen.getByTestId('article-details-rail-btn').className).toMatch(/nm-pill-active/);
      expect(screen.getByTestId('article-details-rail-btn').className).not.toMatch(/text-action/);
    });

    it('holds the collapsed rail on the expanded toolbar row’s 48px with the shared bottom hairline', () => {
      renderRail();
      const chrome = screen.getByTestId('article-right-pane-rail').querySelector('.h-12');
      expect(chrome).toHaveClass('h-12');
      expect(chrome?.className).toMatch(/\bborder-b\b/);
      expect(chrome?.className).toMatch(/\bborder-border\b/);
    });

    it('keeps Assistant above Outline and parks pin and maintenance behind More', () => {
      useArticleViewStore.setState({
        headings: [{ id: 'intro', text: 'Introduction', level: 1 }],
      });
      renderRail();

      const assistant = screen.getByTestId('article-assistant-rail-btn');
      const outline = screen.getByTestId('article-outline-rail-btn');
      expect(screen.getByLabelText('Expand inspector')).toBeInTheDocument();
      expect(assistant.compareDocumentPosition(outline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByLabelText('Pin page')).not.toBeInTheDocument();
      expect(screen.queryByTestId('article-requality-rail-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('article-reembed-rail-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('article-history-rail-btn')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Export PDF')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('article-actions-rail'));

      expect(screen.getAllByTestId('article-assistant-rail-btn')).toHaveLength(1);
      expect(screen.getByLabelText('Pin page')).toBeInTheDocument();
      expect(screen.getByTestId('article-requality-rail-btn')).toBeInTheDocument();
      expect(screen.getByTestId('article-reembed-rail-btn')).toBeInTheDocument();
      expect(screen.getByTestId('article-history-rail-btn')).toBeInTheDocument();
      expect(screen.getByLabelText('Export PDF')).toBeInTheDocument();
      expect(screen.getByText('Maintenance & AI')).toBeInTheDocument();
    });

    it.each([
      ['Установка', 'установка.pdf', 'установка.pdf'],
      ['A guide!', null, 'a-guide.pdf'],
      ['手順書', null, '.pdf'], // The legacy title fallback is nullish, not truthy.
    ])('downloads %s from the rail', async (title, filename, expected) => {
      currentMockPage = { ...mockPage, title: title! };
      const blob = new Blob(['%PDF']);
      mockExportPdfAsync.mockResolvedValue({ blob, filename });
      const createUrl = vi.fn(() => 'blob:test');
      vi.stubGlobal('URL', class extends URL {
        static createObjectURL = createUrl;
        static revokeObjectURL = vi.fn();
      });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

      renderRail();
      fireEvent.click(screen.getByTestId('article-actions-rail'));
      fireEvent.click(screen.getByRole('button', { name: 'Export PDF' }));
      await waitFor(() => expect(click).toHaveBeenCalledOnce());
      expect(click.mock.contexts[0]).toHaveProperty('download', expected);
      expect(createUrl).toHaveBeenCalledWith(blob);
    });

    it('names Re-embed without RAG jargon', async () => {
      renderRail();
      fireEvent.click(screen.getByTestId('article-actions-rail'));

      const reembed = await screen.findByTestId('article-reembed-rail-btn');
      expect(reembed).toHaveAccessibleName(/re-embed for search/i);
      expect(reembed).not.toHaveAccessibleName(/RAG/i);
    });

    it('invokes requality from the overflow, not the open rail', async () => {
      renderRail();
      fireEvent.click(screen.getByTestId('article-actions-rail'));
      fireEvent.click(await screen.findByTestId('article-requality-rail-btn'));

      expect(mockRequalityPage).toHaveBeenCalledTimes(1);
      expect(mockRequalityPage.mock.calls[0]![0]).toBe('page-1');
    });

    // #1882: the rail shows no Details sentence, so its blocked items carry
    // their own visible reason.
    it('refuses blocked overflow maintenance and states the policy reason beside it', async () => {
      currentMockPage = noAiPage;
      renderRail();
      fireEvent.click(screen.getByTestId('article-actions-rail'));

      const note = await screen.findByTestId('article-rail-policy-reason');
      expect(note).toHaveTextContent(
        'Blocked by policy: this article is No AI allowed. Re-embed for search and Re-check quality are unavailable.',
      );
      for (const testId of ['article-reembed-rail-btn', 'article-requality-rail-btn']) {
        const item = screen.getByTestId(testId);
        expect(item).toHaveAttribute('aria-disabled', 'true');
        expect(item).toHaveAccessibleDescription(note.textContent!);
        // Read before the refused item, not discovered after tabbing past it.
        expect(note.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        fireEvent.click(item);
      }
      expect(mockReembedPage).not.toHaveBeenCalled();
      expect(mockRequalityPage).not.toHaveBeenCalled();
      expect(arbitraryFontSizesBelow13(screen.getByTestId('article-rail-overflow'))).toEqual([]);
    });

    it('expands directly onto the Assistant tab from its rail button', () => {
      renderRail();
      fireEvent.click(screen.getByTestId('article-assistant-rail-btn'));

      expect(useUiStore.getState().articleSidebarCollapsed).toBe(false);
      expect(screen.getByTestId('page-context-tab-assistant')).toHaveAttribute(
        'aria-selected',
        'true',
      );
    });

    it('marks Pin as pressed and keeps the shared focus ring', () => {
      renderRail();
      fireEvent.click(screen.getByTestId('article-actions-rail'));
      const pin = screen.getByLabelText('Pin page');
      expect(pin).toHaveAttribute('aria-pressed', 'false');
      expect(pin.className).toMatch(/focus-visible:ring-2/);
    });

    it('paints the first-class rail Assistant mark violet', () => {
      renderRail();
      const trigger = screen.getByTestId('article-assistant-rail-btn');
      const mark = trigger.querySelector('svg');
      expect(mark).not.toBeNull();
      expect(mark!.className.baseVal || mark!.getAttribute('class') || '').toContain(
        'text-status-ai',
      );
    });

    it('closes the outline flyout when focus leaves it for another rail control', async () => {
      useArticleViewStore.setState({
        headings: [{ id: 'intro', text: 'Introduction', level: 1 }],
      });
      renderRail();

      const outline = screen.getByTestId('article-outline-rail-btn');
      const expand = screen.getByLabelText('Expand inspector');
      fireEvent.focus(outline);
      expect(screen.getByTestId('article-outline-flyout')).toBeInTheDocument();

      fireEvent.blur(outline, { relatedTarget: expand });

      await waitFor(() => {
        expect(screen.queryByTestId('article-outline-flyout')).not.toBeInTheDocument();
      });
    });

    it('closes More actions on Escape and restores focus to its trigger', async () => {
      renderRail();
      const trigger = screen.getByTestId('article-actions-rail');
      fireEvent.click(trigger);
      expect(screen.getByTestId('article-rail-overflow')).toBeInTheDocument();

      fireEvent.keyDown(document, { key: 'Escape' });

      await waitFor(() => expect(screen.queryByTestId('article-rail-overflow')).not.toBeInTheDocument());
      expect(document.activeElement).toBe(trigger);
    });

    it('closes More actions when the pointer presses outside it', async () => {
      renderRail();
      fireEvent.click(screen.getByTestId('article-actions-rail'));
      expect(screen.getByTestId('article-rail-overflow')).toBeInTheDocument();

      fireEvent.pointerDown(document.body);

      await waitFor(() => expect(screen.queryByTestId('article-rail-overflow')).not.toBeInTheDocument());
    });

    it('keeps a portalled Version History dialog alive above More actions', async () => {
      renderRail();
      fireEvent.click(screen.getByTestId('article-actions-rail'));
      fireEvent.click(screen.getByTestId('article-history-rail-btn'));
      const dialog = await screen.findByRole('dialog');

      fireEvent.pointerDown(dialog);
      expect(screen.getByTestId('article-rail-overflow')).toBeInTheDocument();

      fireEvent.keyDown(dialog, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      await waitFor(() => expect(screen.queryByTestId('article-rail-overflow')).not.toBeInTheDocument());
    });

    /**
     * Open-notes badge on the collapsed rail: geometry, count, and absence.
     *
     * 3bfd1aa8 ("shrink and reposition Notes badge in collapsed right rail")
     * tucked the badge INSIDE the button's corner (`top-0 right-0`) instead of
     * overhanging it (`-top-1 -right-1`) and shrank it to `h-3.5 min-w-3.5` /
     * `px-0.5`. Nothing pinned that, so a later refactor could silently undo
     * it — which is what these two cases exist to prevent.
     *
     * `text-[11px]` is asserted DELIBERATELY, and is the one dimension that
     * must not shrink further: 3bfd1aa8 also took the badge to `text-[10px]`
     * and ea91c725 ("restore 11px legibility floor on collapsed-rail Notes
     * badge") put it back, because `src/ui-text-legibility.test.ts` holds an
     * 11px floor for functional UI text and fails on the source line that
     * breaks it. So the next person asked to "shrink the badge" fails here
     * rather than helpfully dropping it to 10px and re-breaking the floor.
     */
    it('tucks a sized open-notes badge into the corner of the rail Notes button', async () => {
      mockNotes = [
        { id: 'n1', parentId: null, resolved: false },
        { id: 'n2', parentId: null, resolved: false },
        // Resolved and threaded notes are not "open" and must not be counted.
        { id: 'n3', parentId: null, resolved: true },
        { id: 'n4', parentId: 'n1', resolved: false },
      ];
      renderRail();

      // Waiting on the label, not on the badge, is what makes the count
      // assertion below real: the pre-fetch render also has no badge.
      const button = await screen.findByLabelText('Notes (2 open)');
      const badge = button.querySelector('span');
      expect(badge).not.toBeNull();
      expect(badge).toHaveTextContent('2');
      expect(badge).toHaveClass(
        'absolute',
        'top-0',
        'right-0',
        'h-3.5',
        'min-w-3.5',
        'px-0.5',
        'text-[11px]',
        'rounded-full',
        'bg-action',
        'text-action-foreground',
      );
      // The pre-3bfd1aa8 overhanging, larger badge, spelled out so a revert to
      // it fails on the classes it reintroduces and not only on the ones it drops.
      expect(badge!.className).not.toMatch(/-top-1|-right-1|\bh-4\b|\bmin-w-4\b|\bpx-1\b/);
    });

    it('renders no open-notes badge at all when nothing is open', async () => {
      mockNotes = [];
      renderRail();

      await waitFor(() =>
        expect(apiFetch).toHaveBeenCalledWith(expect.stringContaining('/comments')),
      );
      const button = screen.getByTestId('article-notes-rail-btn');
      expect(button).toHaveAccessibleName('Notes (0 open)');
      // A `0` badge is the failure this pins: the count guard, not the count.
      expect(button.querySelector('span')).toBeNull();
    });
  });

  it('invokes reembed mutation when Re-embed is clicked', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByTestId('article-reembed-btn'));

    expect(mockReembedPage).toHaveBeenCalledTimes(1);
    expect(mockReembedPage.mock.calls[0]![0]).toBe('page-1');
  });

  // #1126: collapsing this pane drops the outline entirely — the rail only ever
  // carried actions. The flyout is what keeps the outline reachable at 40px,
  // which matters now that opening the dock forces the rail.
  describe('rail outline flyout', () => {
    const headings = [
      { id: 'intro', text: 'Introduction', level: 1 },
      { id: 'usage', text: 'Usage', level: 2 },
    ];

    function renderRail() {
      useUiStore.setState({ articleSidebarCollapsed: true });
      useArticleViewStore.setState({ headings });
      return render(<ArticleRightPane />, { wrapper: createWrapper() });
    }

    it('offers no outline trigger when the article has no headings', () => {
      useUiStore.setState({ articleSidebarCollapsed: true });
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      expect(screen.queryByTestId('article-outline-rail-btn')).not.toBeInTheDocument();
    });

    it('reveals the outline on hover', () => {
      renderRail();
      expect(screen.queryByTestId('article-outline-flyout')).not.toBeInTheDocument();

      fireEvent.mouseEnter(screen.getByTestId('article-outline-rail-btn'));

      expect(screen.getByTestId('article-outline-flyout')).toBeInTheDocument();
      expect(screen.getByText('Introduction')).toBeInTheDocument();
      expect(screen.queryByText('2 sections')).not.toBeInTheDocument();
    });

    // WCAG 2.4.7: a hover-only reveal puts the outline out of reach of the
    // keyboard entirely, so focus has to open it too.
    it('reveals the outline on keyboard focus, not only on hover', () => {
      renderRail();

      fireEvent.focus(screen.getByTestId('article-outline-rail-btn'));

      expect(screen.getByTestId('article-outline-flyout')).toBeInTheDocument();
    });

    // WCAG 1.4.13: content on hover or focus must be dismissible.
    it('dismisses on Escape and returns focus to the trigger', async () => {
      renderRail();
      const trigger = screen.getByTestId('article-outline-rail-btn');
      fireEvent.focus(trigger);
      expect(screen.getByTestId('article-outline-flyout')).toBeInTheDocument();

      fireEvent.keyDown(trigger, { key: 'Escape' });

      expect(trigger).toHaveAttribute('aria-expanded', 'false');
      expect(document.activeElement).toBe(trigger);
      // The panel leaves through AnimatePresence, so it unmounts a frame later.
      await waitFor(() => {
        expect(screen.queryByTestId('article-outline-flyout')).not.toBeInTheDocument();
      });
    });

    it('exposes the trigger as an expandable control naming what it opens', () => {
      renderRail();
      const trigger = screen.getByTestId('article-outline-rail-btn');

      expect(trigger).toHaveAttribute('aria-label', 'Outline');
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
      expect(trigger).toHaveAttribute('aria-controls', 'article-outline-flyout');

      fireEvent.click(trigger);
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByTestId('article-outline-flyout')).toHaveAttribute('id', 'article-outline-flyout');
      expect(screen.getByTestId('article-outline-flyout')).toHaveTextContent('Same as the Outline tab');
    });

    it('closes after a click-open when the pointer moves down inside the rail', async () => {
      renderRail();
      const trigger = screen.getByTestId('article-outline-rail-btn');
      fireEvent.click(trigger);
      expect(screen.getByTestId('article-outline-flyout')).toBeInTheDocument();

      fireEvent.pointerMove(screen.getByTestId('article-actions-rail'));

      await waitFor(() => {
        expect(screen.queryByTestId('article-outline-flyout')).not.toBeInTheDocument();
      });
    });

    it('navigates to a heading from inside the flyout', () => {
      const scrollTo = vi.fn();
      const scrollRoot = document.createElement('div');
      scrollRoot.setAttribute('data-scroll-container', '');
      scrollRoot.scrollTo = scrollTo;
      document.body.appendChild(scrollRoot);
      const target = document.createElement('h2');
      target.id = 'usage';
      scrollRoot.appendChild(target);

      renderRail();
      fireEvent.mouseEnter(screen.getByTestId('article-outline-rail-btn'));
      fireEvent.click(screen.getByText('Usage'));

      expect(scrollTo).toHaveBeenCalled();
      scrollRoot.remove();
    });
  });

  it('renders outline headings from the article-view-store', () => {
    useArticleViewStore.setState({
      headings: [
        { id: 'intro', text: 'Introduction', level: 1 },
        { id: 'usage', text: 'Usage', level: 2 },
      ],
    });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.getByText('Introduction')).toBeInTheDocument();
    expect(screen.getByText('Usage')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Outline' })).not.toHaveTextContent('2');
  });

  it('shows empty message when there are no headings', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByRole('tab', { name: 'Outline' }));
    expect(screen.getByText('No outline yet')).toBeInTheDocument();
  });

  // #880: outline rows were clickable <div>s with focus-visible classes but no
  // tabIndex/role/onKeyDown, so keyboard-only and screen-reader users could not
  // reach any heading. Each row is now a focusable role="treeitem" that
  // activates the jump-to-heading on Enter/Space (WCAG 2.1.1).
  describe('outline keyboard navigation (#880)', () => {
    it('exposes each outline row as a focusable treeitem (role + tabIndex 0)', () => {
      useArticleViewStore.setState({
        headings: [{ id: 'intro', text: 'Introduction', level: 1 }],
      });
      render(<ArticleRightPane />, { wrapper: createWrapper() });
      const row = screen.getByText('Introduction').closest('[role="treeitem"]');
      expect(row).not.toBeNull();
      expect(row!.getAttribute('tabindex')).toBe('0');
    });

    it('activates the heading on Enter (scrolls the container and marks the row active)', () => {
      useArticleViewStore.setState({
        headings: [{ id: 'intro', text: 'Introduction', level: 1 }],
      });

      // handleNavigate resolves the scroll container + heading target from the
      // live DOM, so seed both and spy on the scroll it performs.
      const scrollRoot = document.createElement('div');
      scrollRoot.setAttribute('data-scroll-container', '');
      const scrollToSpy = vi.fn();
      scrollRoot.scrollTo = scrollToSpy as unknown as typeof scrollRoot.scrollTo;
      const target = document.createElement('h1');
      target.id = 'intro';
      scrollRoot.appendChild(target);
      document.body.appendChild(scrollRoot);

      render(<ArticleRightPane />, { wrapper: createWrapper() });
      const row = screen.getByText('Introduction').closest('[role="treeitem"]')!;
      fireEvent.keyDown(row, { key: 'Enter' });

      expect(scrollToSpy).toHaveBeenCalled();
      // setActiveId(headingId) ran → the row gets the active treatment.
      const activeRow = screen.getByText('Introduction').closest('[role="treeitem"]')!;
      expect(activeRow.className).toContain('nav-selection');
    });

    it('prevents the default page-scroll on Space', () => {
      useArticleViewStore.setState({
        headings: [{ id: 'intro', text: 'Introduction', level: 1 }],
      });
      render(<ArticleRightPane />, { wrapper: createWrapper() });
      const row = screen.getByText('Introduction').closest('[role="treeitem"]')!;
      const notPrevented = fireEvent.keyDown(row, { key: ' ' });
      expect(notPrevented).toBe(false);
    });

    it('manages roving tabindex and arrow-key navigation across visible nodes', () => {
      useArticleViewStore.setState({
        headings: [
          { id: 'intro', text: 'Introduction', level: 1 },
          { id: 'arch', text: 'Architecture', level: 2 },
          { id: 'deploy', text: 'Deployment', level: 1 },
        ],
      });
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      const intro = screen.getByText('Introduction').closest('[role="treeitem"]')!;
      const arch = screen.getByText('Architecture').closest('[role="treeitem"]')!;
      const deploy = screen.getByText('Deployment').closest('[role="treeitem"]')!;

      // Initially, the first visible node is the roving tab stop
      expect(intro.getAttribute('tabindex')).toBe('0');
      expect(arch.getAttribute('tabindex')).toBe('-1');
      expect(deploy.getAttribute('tabindex')).toBe('-1');

      // ArrowDown moves roving tab stop to next node
      fireEvent.keyDown(intro, { key: 'ArrowDown' });
      expect(arch.getAttribute('tabindex')).toBe('0');

      // ArrowDown again moves to Deployment
      fireEvent.keyDown(arch, { key: 'ArrowDown' });
      expect(deploy.getAttribute('tabindex')).toBe('0');

      // ArrowUp moves back to Architecture
      fireEvent.keyDown(deploy, { key: 'ArrowUp' });
      expect(arch.getAttribute('tabindex')).toBe('0');

      // Home moves to first item (Introduction)
      fireEvent.keyDown(arch, { key: 'Home' });
      expect(intro.getAttribute('tabindex')).toBe('0');

      // End moves to last item (Deployment)
      fireEvent.keyDown(intro, { key: 'End' });
      expect(deploy.getAttribute('tabindex')).toBe('0');
    });
  });

  // #880 (code-review follow-up): outline rows carry role="treeitem" but had no
  // role="tree" ancestor and nested-children wrappers lacked role="group", so
  // every treeitem was orphaned (axe-critical aria-required-parent). The outline
  // list is now a role="tree" and each expanded heading's sub-headings live in a
  // role="group".
  describe('outline ARIA tree semantics (#880)', () => {
    it('exposes the outline list as a labelled ARIA tree', () => {
      useArticleViewStore.setState({
        headings: [{ id: 'intro', text: 'Introduction', level: 1 }],
      });
      render(<ArticleRightPane />, { wrapper: createWrapper() });
      const tree = screen.getByRole('tree');
      expect(tree).toBeInTheDocument();
      expect(tree.getAttribute('aria-label')).toBeTruthy();
    });

    it('wraps nested sub-headings in role="group" with correct aria-level and title', () => {
      // A level-2 heading nests under the preceding level-1 heading; outline
      // branches are expanded by default (collapsedIds is empty).
      useArticleViewStore.setState({
        headings: [
          { id: 'intro', text: 'Introduction', level: 1 },
          { id: 'usage', text: 'Usage', level: 2 },
        ],
      });
      render(<ArticleRightPane />, { wrapper: createWrapper() });
      expect(screen.getByText('Usage')).toBeInTheDocument();
      const group = document.querySelector('[role="group"]');
      expect(group).not.toBeNull();
      expect(group!.querySelector('[role="treeitem"]')).not.toBeNull();

      const introRow = screen.getByText('Introduction').closest('[role="treeitem"]')!;
      const usageRow = screen.getByText('Usage').closest('[role="treeitem"]')!;
      expect(introRow).toHaveAttribute('aria-level', '1');
      expect(usageRow).toHaveAttribute('aria-level', '2');
      expect(screen.getByText('Usage')).toHaveAttribute('title', 'Usage');
    });
  });

  it('renders the source space key without version or type rows', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.getByText('Confluence · ENG')).toBeInTheDocument();
    // Version and Type left the Source section (owner, 2026-11-19): version
    // history is the toolbar's job and page type added no decision.
    expect(screen.queryByText('v7')).not.toBeInTheDocument();
    expect(screen.queryByText('Version')).not.toBeInTheDocument();
    expect(screen.queryByText('Type')).not.toBeInTheDocument();
  });

  it('places a visible resize grip on the pane edge matching the tree resize affordance', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    const pane = screen.getByTestId('article-right-pane');
    const handle = screen.getByRole('separator', { name: 'Resize page sidebar' });
    expect(handle).toHaveAttribute('aria-valuenow', '400');
    expect(handle).toHaveAttribute('aria-valuemin', '400');
    expect(handle).toHaveAttribute('aria-valuemax', '1200');
    expect(handle).toHaveAttribute('tabindex', '0');
    expect(handle.className).toContain('w-2');
    expect(handle.className).toContain('cursor-col-resize');
    expect(pane).toContainElement(handle);
    expect(handle).toContainElement(screen.getByTestId('article-right-pane-resize-grip'));
  });

  it('supports keyboard resizing and double-click reset', () => {
    useUiStore.setState({ articleSidebarWidth: 400 });
    render(<ArticleRightPane />, { wrapper: createWrapper() });
    const handle = screen.getByRole('separator', { name: 'Resize page sidebar' });

    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(useUiStore.getState().articleSidebarWidth).toBe(416);

    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(useUiStore.getState().articleSidebarWidth).toBe(400);

    act(() => {
      useUiStore.setState({ articleSidebarWidth: 1195 });
    });
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(useUiStore.getState().articleSidebarWidth).toBe(1200);

    fireEvent.doubleClick(handle);
    expect(useUiStore.getState().articleSidebarWidth).toBe(400);
  });

  it('resizes when the gutter handle is dragged', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });
    const handle = screen.getByRole('separator', { name: 'Resize page sidebar' });

    fireEvent.mouseDown(handle, { clientX: 500 });
    fireEvent.mouseMove(document, { clientX: 460 });
    expect(useUiStore.getState().articleSidebarWidth).toBe(440);
    fireEvent.mouseUp(document);
  });

  it('renders QualityScoreBadge in properties when quality score is present', () => {
    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.getByTestId('quality-score-badge')).toBeInTheDocument();
    expect(screen.getByTestId('quality-score-badge')).toHaveTextContent('85');
  });

  it('shows private visibility and an unpublished draft on local pages', () => {
    currentMockPage = {
      ...mockPage,
      source: 'standalone',
      visibility: 'private',
      hasDraft: true,
    } as typeof currentMockPage;

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.getByText('Visibility')).toBeInTheDocument();
    expect(screen.getByText('Private')).toBeInTheDocument();
    expect(screen.getByText('Unpublished draft')).toBeInTheDocument();
  });

  // Behaviour change: the collapsed rail offers no Delete control.
  it('the collapsed rail offers no Delete control', () => {
    useUiStore.setState({ articleSidebarCollapsed: true });

    render(<ArticleRightPane />, { wrapper: createWrapper() });

    expect(screen.queryByLabelText('Delete page')).not.toBeInTheDocument();
  });

  describe('verification', () => {
    it('shows Not verified until a stamp exists, then records one', async () => {
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      expect(screen.getByTestId('verification-chip')).toHaveTextContent('Not verified');
      const verifyBtn = screen.getByTestId('verify-btn');
      expect(verifyBtn).toHaveAttribute('aria-busy', 'false');
      expect(verifyBtn).toHaveTextContent('Verify');

      fireEvent.click(verifyBtn);

      await waitFor(() => {
        expect(mockVerifyPage).toHaveBeenCalledWith({ pageId: NaN });
      });
      await waitFor(() => {
        expect(toast.success).toHaveBeenCalledWith('Page verified — next review reminder rescheduled');
      });
    });

    it('renders the last verification date on the chip, with the year', () => {
      currentMockPage = { ...mockPage, verifiedAt: '2026-03-01T12:00:00Z' };
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      // The one date stamp the inspector uses (formatDateStamp): day precision
      // and always the year, so "Verified Mar 1" cannot sit beside an
      // "Indexed 8/24/2026" and read as the newer of the two.
      const expected = new Date('2026-03-01T12:00:00Z').toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
      expect(screen.getByTestId('verification-chip')).toHaveTextContent(`Verified ${expected}`);
      expect(screen.getByTestId('verify-btn')).toHaveTextContent('Re-verify');
    });
  });

  describe('inspector tabs and staging retention', () => {
    it('sets roving tabIndex on inspector tab buttons (0 on active, -1 on inactive)', () => {
      useArticleViewStore.setState({
        headings: [{ id: 'h1', text: 'Section 1', level: 1 }],
      });
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      const assistantTab = screen.getByTestId('page-context-tab-assistant');
      const outlineTab = screen.getByTestId('page-context-tab-outline');
      const detailsTab = screen.getByTestId('page-context-tab-details');
      const notesTab = screen.getByTestId('page-context-tab-notes');

      expect(outlineTab).toHaveAttribute('tabIndex', '0');
      expect(assistantTab).toHaveAttribute('tabIndex', '-1');
      expect(detailsTab).toHaveAttribute('tabIndex', '-1');
      expect(notesTab).toHaveAttribute('tabIndex', '-1');

      fireEvent.click(assistantTab);

      expect(assistantTab).toHaveAttribute('tabIndex', '0');
      expect(outlineTab).toHaveAttribute('tabIndex', '-1');
      expect(detailsTab).toHaveAttribute('tabIndex', '-1');
      expect(notesTab).toHaveAttribute('tabIndex', '-1');
    });

    it('retains the mounted assistant panel with hidden class when switching tabs to preserve staged state', () => {
      useArticleViewStore.setState({
        headings: [{ id: 'h1', text: 'Section 1', level: 1 }],
      });
      const { container } = render(<ArticleRightPane />, { wrapper: createWrapper() });

      // Initially outline is active, assistant panel is not yet mounted
      expect(container.querySelector('#page-context-panel-assistant')).toBeNull();

      // Switch to assistant tab
      fireEvent.click(screen.getByTestId('page-context-tab-assistant'));
      const panel = container.querySelector('#page-context-panel-assistant');
      expect(panel).not.toBeNull();
      expect(panel?.classList.contains('hidden')).toBe(false);

      // Switch back to outline tab
      fireEvent.click(screen.getByTestId('page-context-tab-outline'));
      // Panel remains in DOM but is hidden via CSS to preserve state
      expect(container.querySelector('#page-context-panel-assistant')).not.toBeNull();
      expect(container.querySelector('#page-context-panel-assistant')?.classList.contains('hidden')).toBe(true);
    });

    it('renders and supports tab switching on /pages/new create route', () => {
      useArticleViewStore.setState({
        headings: [],
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const router = createMemoryRouter(
        [{ path: '/pages/new', element: <ArticleRightPane /> }],
        { initialEntries: ['/pages/new'] },
      );

      render(
        <QueryClientProvider client={queryClient}>
          <LazyMotion features={domAnimation}>
            <RouterProvider router={router} />
          </LazyMotion>
        </QueryClientProvider>,
      );

      // On /pages/new with no headings, defaults to Assistant tab
      expect(screen.getByRole('tab', { name: 'Assistant' })).toHaveAttribute('aria-selected', 'true');

      // Click Details tab
      fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
      expect(screen.getByRole('tab', { name: 'Details' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByText('New page draft')).toBeInTheDocument();

      // Click Outline tab
      fireEvent.click(screen.getByRole('tab', { name: /Outline/ }));
      expect(screen.getByRole('tab', { name: /Outline/ })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByText('No outline yet')).toBeInTheDocument();
    });

    it('reports open notes on the Notes tab and opens it with Alt+N', async () => {
      useArticleViewStore.setState({
        headings: [{ id: 'h1', text: 'Section 1', level: 1 }],
      });
      mockNotes = [
        { id: 'n1', parentId: null, resolved: false },
        { id: 'n2', parentId: null, resolved: false },
      ];
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      // Four tabs now: Assistant, Outline, Details, Notes.
      const notesTab = screen.getByTestId('page-context-tab-notes');
      const detailsTab = screen.getByTestId('page-context-tab-details');
      expect(detailsTab).toBeInTheDocument();
      // The open-notes count rides on the Notes tab.
      await waitFor(() => expect(notesTab).toHaveTextContent('2'));

      fireEvent.click(notesTab);
      expect(notesTab).toHaveAttribute('aria-selected', 'true');
      expect(detailsTab).toHaveAttribute('aria-selected', 'false');
      expect(screen.getByTestId('notes-inspector-panel')).toBeInTheDocument();

      // Alt+N reaches the same tab from Outline.
      fireEvent.click(screen.getByTestId('page-context-tab-outline'));
      expect(notesTab).toHaveAttribute('aria-selected', 'false');
      fireEvent.keyDown(window, { key: 'n', altKey: true });
      expect(notesTab).toHaveAttribute('aria-selected', 'true');
    });

    it('highlights the collapsed rail Notes button only when the Notes view is active', () => {
      useArticleViewStore.setState({
        headings: [{ id: 'h1', text: 'Section 1', level: 1 }],
      });
      useUiStore.setState({ articleSidebarCollapsed: false });
      render(<ArticleRightPane />, { wrapper: createWrapper() });

      // Switch to Details, then collapse to rail: Notes button must NOT be active.
      fireEvent.click(screen.getByTestId('page-context-tab-details'));
      act(() => {
        useUiStore.setState({ articleSidebarCollapsed: true });
      });
      expect(screen.getByTestId('article-notes-rail-btn')).not.toHaveClass('nm-pill-active');

      // Click Notes on the collapsed rail (expands to Notes), then collapse again: Notes button IS active.
      fireEvent.click(screen.getByTestId('article-notes-rail-btn'));
      act(() => {
        useUiStore.setState({ articleSidebarCollapsed: true });
      });
      expect(screen.getByTestId('article-notes-rail-btn')).toHaveClass('nm-pill-active');
    });
  });
});
