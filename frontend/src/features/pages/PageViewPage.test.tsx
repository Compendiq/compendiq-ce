import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Blob as NativeBlob } from 'node:buffer';
import { drawioPngBytes } from '../../shared/lib/drawio-source.test-fixtures';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, createMemoryRouter, RouterProvider } from 'react-router-dom';
import { LazyMotion, domAnimation } from 'framer-motion';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PageViewPage } from './PageViewPage';
import { useAuthStore } from '../../stores/auth-store';
import { useArticleViewStore } from '../../stores/article-view-store';
import { useAiDockStore } from '../../stores/ai-dock-store';
import { apiFetch, ApiError } from '../../shared/lib/api';
import type * as ApiModule from '../../shared/lib/api';
import type * as UsePagesModule from '../../shared/hooks/use-pages';
import { toast } from 'sonner';
import { getClientInferenceManager, resetClientInferenceManager } from '../../shared/lib/client-inference/client-inference-manager';
import type { WorkerRequest, WorkerEvent } from '../../shared/lib/client-inference/worker-protocol';

vi.mock('../../shared/lib/client-inference/device-gpu-profile', () => ({
  probeDeviceGpu: async () => ({ hasWebGPU: true, tier: 'medium', recommendedModelTier: 'compact', adapterName: 'test' }),
}));
vi.mock('../../shared/lib/client-inference/opfs-model-cache', () => ({
  hasOpfsModel: async () => true,
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

const mockNavigate = vi.fn();
const mockUpdatePage = vi.fn();

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

vi.mock('../../shared/components/article/ArticleViewer', async () => {
  const React = await vi.importActual<typeof import('react')>('react');

  return {
    ArticleViewer: ({
      className,
      confluenceUrl,
      content,
      onHeadingsReady,
      onImageClick,
      onEditDiagram,
      pageId,
      confluencePageId,
    }: {
      className?: string;
      confluenceUrl?: string | null;
      content: string;
      onHeadingsReady?: (headings: Array<{ id: string; text: string; level: number }>) => void;
      onImageClick?: (src: string, alt: string) => void;
      onEditDiagram?: (diagramName: string) => void;
      pageId?: string | null;
      confluencePageId?: string | null;
    }) => {
      React.useEffect(() => {
        onHeadingsReady?.([
          { id: 'intro', text: 'Introduction', level: 1 },
          { id: 'usage', text: 'Usage', level: 2 },
        ]);
      }, [onHeadingsReady]);

      return (
        <div className={className} data-testid="article-viewer" data-confluence-url={confluenceUrl ?? ''} data-page-id={pageId ?? ''} data-confluence-page-id={confluencePageId ?? ''}>
          <button onClick={() => onImageClick?.('/api/attachments/page-1/diagram.png', 'Diagram')}>
            Preview image
          </button>
          <button onClick={() => onEditDiagram?.('my-diagram')} data-testid="edit-diagram-trigger">
            Edit diagram
          </button>
          <div dangerouslySetInnerHTML={{ __html: content }} />
        </div>
      );
    },
  };
});


// Configurable draft content so tests can exercise the restore-draft dialog.
let mockDraftContent: string | null = null;
let useRealEditor = false;

vi.mock('../../shared/components/article/Editor', async () => {
  const React = await vi.importActual<typeof import('react')>('react');
  const actual = await vi.importActual<typeof import('../../shared/components/article/Editor')>('../../shared/components/article/Editor');
  const mocks = {
    // Mirrors the real Editor's contract (#954): the body is owned by the
    // editor instance (read via getHTML() on save), NOT pushed to the parent
    // per keystroke. onChange is a cheap boolean dirty signal. The textarea is
    // uncontrolled so typed text persists and is reflected by getHTML().
    Editor: ({
      content,
      onChange,
      onEditorReady,
      ydoc,
    }: {
      content: string;
      onChange?: (dirty: boolean) => void;
      onEditorReady?: (editor: { getHTML: () => string } | null) => void;
      ydoc?: unknown;
    }) => {
      const htmlRef = React.useRef(content);
      React.useEffect(() => {
        // `state.doc.descendants` lets the save path's draw.io drain walk an
        // empty doc (no diagrams) without throwing on the fake instance.
        const instance = {
          getHTML: () => htmlRef.current,
          state: { doc: { descendants: () => {} } },
        };
        onEditorReady?.(instance as never);
        return () => onEditorReady?.(null);
      }, [onEditorReady]);
      return (
        <textarea
          aria-label="Article editor"
          data-has-ydoc={ydoc ? 'true' : 'false'}
          defaultValue={content}
          onChange={(event) => {
            htmlRef.current = event.target.value;
            onChange?.(true);
          }}
        />
      );
    },
    EditorToolbar: ({ actions, pageProperty }: { actions?: React.ReactNode; pageProperty?: React.ReactNode }) => (
      <div data-testid="editor-toolbar-mock">{pageProperty}{actions}</div>
    ),
    EditorContextToolbars: () => null,
    TableContextToolbar: () => null,
    LayoutContextToolbar: () => null,
    ColumnContextToolbar: () => null,
  };
  return { ...mocks, Editor: (props: React.ComponentProps<typeof actual.Editor>) => useRealEditor
    ? <actual.Editor {...props} /> : <mocks.Editor {...props as React.ComponentProps<typeof mocks.Editor>} /> };
});

vi.mock('../../shared/lib/editor-drafts', async () => ({
  ...(await vi.importActual<typeof import('../../shared/lib/editor-drafts')>('../../shared/lib/editor-drafts')),
  readDraft: () => mockDraftContent,
  clearDraft: vi.fn(),
}));

vi.mock('../../shared/components/feedback/FeatureErrorBoundary', () => ({
  FeatureErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../../shared/components/badges/QualityScoreBadge', () => ({
  QualityScoreBadge: () => <span data-testid="quality-score-badge" />,
}));

vi.mock('../../shared/components/article/ArticleSummary', () => ({
  ArticleSummary: () => <div data-testid="article-summary" />,
}));

vi.mock('../../shared/components/feedback/Skeleton', () => ({
  PageViewSkeleton: () => <div data-testid="page-view-skeleton" />,
}));

vi.mock('../../shared/components/TagPopover', () => ({
  TagPopover: ({ tags, onAddTag, onRemoveTag }: { tags?: string[]; onAddTag?: (t: string) => void; onRemoveTag?: (t: string) => void }) => (
    <div data-testid="tag-popover">
      <span data-testid="tag-list">{tags?.join(',')}</span>
      <button data-testid="add-tag-btn" onClick={() => onAddTag?.('tag2')}>Add Tag</button>
      <button data-testid="remove-tag-btn" onClick={() => onRemoveTag?.('tag1')}>Remove Tag</button>
    </div>
  ),
}));


vi.mock('../../shared/components/diagrams/DrawioEditor', () => ({
  DrawioEditor: ({
    onSave,
  }: {
    onSave?: (dataUri: string, xml: string) => void;
  }) => (
    <div data-testid="drawio-editor">
      <button
        data-testid="drawio-save-trigger"
        onClick={() => onSave?.('data:image/png;base64,SAVED', '<mxGraphModel/>')}
      >
        Save diagram
      </button>
    </div>
  ),
}));

vi.mock('../../shared/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof ApiModule>()),
  apiFetch: vi.fn().mockResolvedValue({ linked: [], section: [], related: [] }),
  ApiError: class ApiError extends Error {
    statusCode: number;
    code?: string;
    remoteVersion?: number;
    localVersion?: number;
    constructor(statusCode: number, message: string, code?: string) {
      super(message);
      this.name = 'ApiError';
      this.statusCode = statusCode;
      this.code = code;
    }
  },
}));

const mockSetPresenceEditing = vi.fn();
let mockPresenceViewers: Array<{ userId: string; name: string; role: string; isEditing: boolean }> = [];
vi.mock('./use-presence', () => ({
  usePresence: () => ({
    viewers: mockPresenceViewers,
    selfIsEditing: false,
    setEditing: mockSetPresenceEditing,
  }),
}));


vi.mock('../../shared/hooks/use-standalone', () => ({
  useSubmitFeedback: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useExportPdf: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

let capturedShortcuts: Array<{ key: string; keys: string[]; mod?: boolean; alt?: boolean; shift?: boolean; description: string; category: string; action: () => void }> = [];
vi.mock('../../shared/hooks/use-keyboard-shortcuts', () => ({
  useKeyboardShortcuts: (shortcuts: typeof capturedShortcuts) => {
    capturedShortcuts = shortcuts;
  },
}));

vi.mock('../../shared/hooks/use-authenticated-src', () => ({
  useAuthenticatedSrc: (src: string) => ({ blobSrc: src, loading: false }),
}));

vi.mock('../../shared/hooks/use-settings', () => ({
  useSettings: () => ({
    data: {
      confluenceUrl: 'https://confluence.example.com',
      ollamaModel: 'qwen3.5',
      llmProvider: 'ollama',
      openaiModel: null,
      clientInferenceEnabled: useRealEditor,
      clientInferenceAdminEnabled: useRealEditor,
      inlineCompletionEnabled: true,
      inlineCompletionDelay: 'balanced',
      inlineCompletionMode: 'full',
      inlineCompletionCodeOnly: false,
    },
    isLoading: false,
  }),
}));

vi.mock('../../shared/hooks/use-inline-completion-availability', () => ({
  useInlineCompletionAvailability: () => ({ data: true }),
}));

const mockPage = {
  id: 'page-1',
  confluenceId: '98765432',
  title: 'Engineering Handbook',
  spaceKey: 'ENG',
  pageType: 'page' as const,
  bodyHtml: '<h1 id="intro">Introduction</h1><p>Body</p>',
  bodyText: 'Body',
  version: 7,
  parentId: null,
  labels: ['docs', 'platform'],
  author: 'simon',
  lastModifiedAt: '2026-03-01T12:00:00Z',
  lastSynced: '2026-03-01T12:00:00Z',
  hasChildren: true,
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
  summaryHtml: null,
  summaryStatus: 'pending' as const,
  summaryGeneratedAt: null,
  summaryModel: null,
  summaryError: null,
  source: 'confluence' as string,
  visibility: 'shared' as string,
  createdByUserId: null as string | number | null,
};

let currentMockPage: typeof mockPage | undefined = mockPage;
let mockIsLoading = false;
let mockPageIsError = false;
let mockPageErrorValue: unknown = null;

const mockPinMutate = vi.fn();
const mockUnpinMutate = vi.fn();
const mockDeleteMutateAsync = vi.fn().mockResolvedValue(undefined);
const mockRefetchPage = vi.fn();

// Only the hooks are replaced: the edit-base helpers the page uses at render
// and around Save stay the real ones (#2175).
vi.mock('../../shared/hooks/use-pages', async (importOriginal) => ({
  ...(await importOriginal<typeof UsePagesModule>()),
  usePage: () => ({
    data: mockIsLoading ? undefined : currentMockPage,
    isLoading: mockIsLoading,
    isError: mockPageIsError,
    error: mockPageErrorValue,
    refetch: mockRefetchPage,
    isFetching: false,
  }),
  useUpdatePage: () => ({ mutateAsync: mockUpdatePage, isPending: false }),
  useUpdatePageLabels: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdatePageIcon: () => ({ mutate: vi.fn(), isPending: false }),
  useUploadPageIcon: () => ({ mutateAsync: vi.fn(), isPending: false }),
  usePageFilterOptions: () => ({ data: { authors: [], labels: [] } }),
  usePinnedPages: () => ({ data: { items: [] } }),
  usePinPage: () => ({ mutate: mockPinMutate, isPending: false }),
  useUnpinPage: () => ({ mutate: mockUnpinMutate, isPending: false }),
  useDeletePage: () => ({ mutateAsync: mockDeleteMutateAsync, isPending: false }),
  useResyncPage: () => ({ mutate: vi.fn(), isPending: false }),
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

// scrollArticleToTop() (in PageViewPage) resets scroll synchronously and then
// again inside a double requestAnimationFrame. Await enough real frames (inside
// act) to fully drain that chain, so scroll-reset assertions never race a late
// rAF-scheduled scrollTo under full-file load (#943 flake).
async function flushScrollResetFrames() {
  await act(async () => {
    for (let i = 0; i < 3; i++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  });
}

describe('PageViewPage', () => {
  beforeEach(() => {
    currentMockPage = mockPage;
    mockIsLoading = false;
    mockPageIsError = false;
    mockPageErrorValue = null;
    mockRefetchPage.mockReset();
    capturedShortcuts = [];
    mockNavigate.mockReset();
    // Mirrors useUpdatePage's contract: it resolves the version the PUT wrote
    // and what the reply said about the next base (none: an older server).
    mockUpdatePage.mockReset().mockResolvedValue({
      version: mockPage.version + 1, editBase: { status: 'unprotected' },
    });
    mockPinMutate.mockReset();
    mockUnpinMutate.mockReset();
    mockDeleteMutateAsync.mockReset().mockResolvedValue(undefined);
    mockDraftContent = null;
    mockPresenceViewers = [];
    mockSetPresenceEditing.mockReset();
    vi.mocked(apiFetch).mockClear();
    vi.mocked(apiFetch).mockResolvedValue({ linked: [], section: [], related: [] } as never);
    localStorage.clear();
    Element.prototype.scrollTo = vi.fn();
    useAiDockStore.setState({ open: false });

    useAuthStore.getState().setAuth('token', {
      id: '1',
      username: 'simon',
      role: 'user',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useAuthStore.getState().clearAuth();
    useArticleViewStore.getState().setHeadings([]);
    useArticleViewStore.getState().setEditing(false);
    document.body.innerHTML = '';
  });



  it('clears actual editor ghosts and aborts pending inline on a live page policy transition without losing the draft', async () => {
    useRealEditor = true;
    currentMockPage = { ...mockPage, id: '42', canMutateContent: true, aiPolicy: 'all', aiPolicyRevision: 0 } as typeof mockPage;
    let pendingSignal: AbortSignal | undefined;
    let hold = false;
    let canInfer = true;
    let authorizationRevision = 0;
    const workerMessages: WorkerRequest[] = [];
    class InlineWorker {
      onmessage: ((event: MessageEvent<WorkerEvent>) => void) | null = null;
      postMessage(message: WorkerRequest) {
        workerMessages.push(message);
        queueMicrotask(() => {
          if (message.type === 'load') this.onmessage?.({ data: { id: message.id, type: 'ready', modelId: message.modelId } } as MessageEvent<WorkerEvent>);
          if (message.type === 'complete' && !hold) this.onmessage?.({ data: { id: message.id, type: 'result', text: ' suggestion' } } as MessageEvent<WorkerEvent>);
        });
      }
      terminate() {}
    }
    resetClientInferenceManager();
    vi.stubGlobal('Worker', InlineWorker);
    vi.mocked(apiFetch).mockImplementation(async (path, options) => {
      if (path === '/models/client-assets') return { enabled: true, activeModelId: 'qwen2.5-0.5b-instruct-q4', models: [] } as never;
      if (path === '/client-inference/policy') return { active: false, mode: 'allowed', allowedModels: [], enforceWebGpuOnly: false } as never;
      if (path === '/llm/inline-completion/browser-authorization') {
        if (!canInfer) throw new ApiError(403, 'Forbidden');
        return { authorized: true, pageId: 42, aiPolicy: 'local_only', aiPolicyRevision: authorizationRevision } as never;
      }
      if (path === '/llm/inline-completion') {
        pendingSignal = options?.signal as AbortSignal;
        if (hold) return new Promise(() => {});
        return { completion: ' suggestion', model: 'test', provider: 'test' } as never;
      }
      return { linked: [], section: [], related: [] } as never;
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const Wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/pages/42']}><LazyMotion features={domAnimation}>
        <Routes><Route path='/pages/:id' element={children} /></Routes>
      </LazyMotion></MemoryRouter></QueryClientProvider>;
    const view = render(<PageViewPage />, { wrapper: Wrapper });
    try {
      fireEvent.click(screen.getByText('Edit'));
      await waitFor(() => expect(view.container.querySelector('.tiptap')).not.toBeNull());
      const dom = view.container.querySelector('.tiptap') as HTMLElement;
      const editor = (dom as HTMLElement & { editor: import('@tiptap/core').Editor }).editor;
      act(() => { editor.commands.insertContent(' unsaved draft'); editor.commands.setTextSelection(editor.state.doc.content.size - 1); });
      await getClientInferenceManager().decideComplete({ input: { pageId: 42, prefix: 'warm' },
        signal: new AbortController().signal, assigned: false, withoutServer: true, wordMode: false });
      await waitFor(() => expect(getClientInferenceManager().isReady()).toBe(true));
      const html = editor.getHTML();
      const selection = editor.state.selection.from;
      fireEvent.keyDown(dom, { key: '\\', altKey: true });
      await screen.findByTestId('inline-completion-ghost');
      canInfer = false;
      fireEvent(window, new Event('focus'));
      await waitFor(() => expect(screen.queryByTestId('inline-completion-ghost')).toBeNull());
      const sends = workerMessages.filter((message) => message.type === 'complete').length;
      vi.mocked(apiFetch).mockClear();
      fireEvent.keyDown(dom, { key: '\\', altKey: true });
      await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/llm/inline-completion/browser-authorization', expect.any(Object)));
      expect(workerMessages.filter((message) => message.type === 'complete')).toHaveLength(sends);
      canInfer = true;
      fireEvent.keyDown(dom, { key: '\\', altKey: true });
      await screen.findByTestId('inline-completion-ghost');
      authorizationRevision = 1;
      currentMockPage = { ...currentMockPage!, aiPolicy: 'local_only', aiPolicyRevision: 1 } as typeof mockPage;
      view.rerender(<PageViewPage />);
      await waitFor(() => expect(screen.queryByTestId('inline-completion-ghost')).toBeNull());
      hold = true;
      const before = workerMessages.filter((message) => message.type === 'complete').length;
      fireEvent.keyDown(dom, { key: '\\', altKey: true });
      await waitFor(() => expect(workerMessages.filter((message) => message.type === 'complete')).toHaveLength(before + 1));
      const pendingId = workerMessages.filter((message) => message.type === 'complete').at(-1)!.id;
      currentMockPage = { ...currentMockPage!, aiPolicy: 'none', aiPolicyRevision: 2 } as typeof mockPage;
      view.rerender(<PageViewPage />);
      await waitFor(() => expect(workerMessages).toContainEqual(expect.objectContaining({ type: 'abort', targetId: pendingId })));
      expect(pendingSignal).toBeUndefined();
      expect(editor.getHTML()).toBe(html);
      expect(editor.state.selection.from).toBe(selection);
      expect(editor.isEditable).toBe(true);
    } finally { view.unmount(); useRealEditor = false; resetClientInferenceManager(); vi.unstubAllGlobals(); }
  });

  // ---------- fetch-failure vs. genuine 404 (P1) ----------
  // usePage used to be consumed as { data, isLoading } only, so a 500, a
  // dropped network, and a real 404 all fell into the same "Page not found"
  // screen with no retry — CLAUDE.md already forbids exactly this pattern
  // for usePageTree; this route hadn't gotten the fix.

  it('keeps the "Page not found" copy — with no retry control — for a genuine 404', () => {
    currentMockPage = undefined;
    mockPageIsError = true;
    mockPageErrorValue = new ApiError(404, 'Page not found');
    render(<PageViewPage />, { wrapper: createWrapper() });

    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.queryByTestId('page-load-error')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /try again/i })).not.toBeInTheDocument();
  });

  it('shows a distinct failed-to-load state with retry for a non-404 failure', () => {
    currentMockPage = undefined;
    mockPageIsError = true;
    mockPageErrorValue = new ApiError(500, 'Internal Server Error (HTTP 500)');
    render(<PageViewPage />, { wrapper: createWrapper() });

    expect(screen.getByRole('alert')).toHaveAttribute('data-testid', 'page-load-error');
    expect(screen.getByRole('heading', { name: /couldn.t load this page/i })).toBeInTheDocument();
    expect(screen.getByText('Internal Server Error (HTTP 500)')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Page not found' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(mockRefetchPage).toHaveBeenCalledTimes(1);
  });

  it('shows the same failed-to-load state for a non-ApiError (e.g. a network failure)', () => {
    currentMockPage = undefined;
    mockPageIsError = true;
    mockPageErrorValue = new Error('Failed to fetch');
    render(<PageViewPage />, { wrapper: createWrapper() });

    expect(screen.getByTestId('page-load-error')).toBeInTheDocument();
    expect(screen.getByText(/this page is still there/i)).toBeInTheDocument();
  });

  it('renders the article title as the document heading only', () => {
    render(<PageViewPage />, { wrapper: createWrapper() });

    expect(screen.getAllByText('Engineering Handbook')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Engineering Handbook' })).toBeInTheDocument();
  });

  it('offers Add icon on the title when the page has no mark', () => {
    render(<PageViewPage />, { wrapper: createWrapper() });
    expect(screen.getByRole('button', { name: 'Add icon' })).toBeInTheDocument();
  });

  it('places the page mark to the left of the document title', () => {
    render(<PageViewPage />, { wrapper: createWrapper() });
    const heading = screen.getByRole('heading', { level: 1, name: 'Engineering Handbook' });
    const add = screen.getByRole('button', { name: 'Add icon' });
    expect(heading.parentElement?.className).toMatch(/(?:^|\s)flex(?:\s|$)/);
    expect(add.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('gives the document title the same reduced top inset in read and edit', () => {
    const { unmount } = render(<PageViewPage />, { wrapper: createWrapper() });
    const readShell = screen.getByTestId('article-content-shell');
    expect(readShell.className).toMatch(/(?:^|\s)pt-4(?:\s|$)/);
    expect(readShell.className).not.toMatch(/\bpt-10\b/);
    expect(readShell.className).not.toMatch(/\bsm:pt-12\b/);
    unmount();

    render(<PageViewPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByText('Edit'));
    const title = screen.getByTestId('edit-title-input');
    expect(title.className).toMatch(/(?:^|\s)p-0(?:\s|$)/);
    expect(title.parentElement?.className).toMatch(/(?:^|\s)pt-4(?:\s|$)/);
    expect(title.parentElement?.className).not.toMatch(/\bpy-5\b/);
  });

  it('keeps the title, body and tables in the same 1200px column', () => {
    const { unmount } = render(<PageViewPage />, { wrapper: createWrapper() });
    const readShell = screen.getByTestId('article-content-shell');
    expect(readShell.className).toContain('max-w-[1200px]');
    expect(readShell.className).toMatch(/(?:^|\s)px-5(?:\s|$)/);
    expect(readShell.className).toContain('sm:px-10');
    unmount();

    render(<PageViewPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByText('Edit'));
    const titleBox = screen.getByTestId('edit-title-input').parentElement;
    expect(titleBox?.className).toContain('max-w-[1200px]');
    expect(titleBox?.className).toMatch(/(?:^|\s)px-5(?:\s|$)/);
    expect(titleBox?.className).toContain('sm:px-10');
  });

  describe('feedback widget visibility', () => {
    it('hides "Was this page helpful?" on a standalone page created by the current user', () => {
      // Auth user id is '1' (set in beforeEach).
      currentMockPage = { ...mockPage, source: 'standalone', visibility: 'private', createdByUserId: '1' };
      render(<PageViewPage />, { wrapper: createWrapper() });

      expect(screen.queryByTestId('feedback-widget')).not.toBeInTheDocument();
      expect(screen.queryByText('Was this page helpful?')).not.toBeInTheDocument();
    });

    it('shows the widget on a standalone page created by another user', () => {
      currentMockPage = { ...mockPage, source: 'standalone', visibility: 'shared', createdByUserId: '2' };
      render(<PageViewPage />, { wrapper: createWrapper() });

      expect(screen.getByTestId('feedback-widget')).toBeInTheDocument();
      expect(screen.getByText('Was this page helpful?')).toBeInTheDocument();
    });

    it('shows the widget on Confluence-synced pages', () => {
      currentMockPage = { ...mockPage, source: 'confluence', createdByUserId: null };
      render(<PageViewPage />, { wrapper: createWrapper() });

      expect(screen.getByTestId('feedback-widget')).toBeInTheDocument();
    });
  });

  it('puts Edit and tags on the sticky article bar, not in the 48px header', () => {
    render(<PageViewPage />, { wrapper: createWrapper() });

    const strip = screen.getByTestId('article-read-toolbar');
    expect(strip).toContainElement(screen.getByTestId('edit-page-btn'));
    expect(strip).toContainElement(screen.getByTestId('article-tags-readonly'));
    expect(screen.getByTestId('article-tags-readonly')).toHaveTextContent('docs');
    expect(screen.queryByTestId('tag-popover')).not.toBeInTheDocument();
    expect(screen.getByTestId('edit-page-btn').closest('#app-header-slot')).toBeNull();
    expect(screen.getByTestId('article-read-toolbar').closest('#app-header-slot')).toBeNull();
    expect(screen.queryByTestId('show-in-graph-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('verify-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('move-to-trash-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('relocate-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('page-actions-overflow-btn')).not.toBeInTheDocument();
    // Same chassis as write mode — not a vacant rail and not a title-row chip.
    expect(strip.closest('[data-testid="article-page"]')).not.toBeNull();
    expect(strip.closest('[data-testid="article-scroll"]')).toBeNull();
    expect(strip.className).toContain('w-full');
    expect(strip.className).not.toMatch(/max-w-\[1200px\]/);
  });

  it('keeps the article title in the document, not the header', () => {
    render(<PageViewPage />, { wrapper: createWrapper() });

    const heading = screen.getByRole('heading', { level: 1, name: mockPage.title });
    expect(heading.className).toMatch(/text-3xl/);
    expect(heading.closest('#app-header-slot')).toBeNull();
  });

  it('resets the article scroller when the article route renders', async () => {
    const scrollSpy = vi.spyOn(HTMLElement.prototype, 'scrollTo');

    render(<PageViewPage />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(scrollSpy).toHaveBeenCalledWith({ top: 0, left: 0, behavior: 'auto' });
    });
    expect(screen.getByTestId('article-scroll')).toBeInTheDocument();
  });

  it('opens the lightbox from article media', async () => {
    render(<PageViewPage />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByText('Preview image'));

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Close preview'));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });

  it('moves focus to the close button when the lightbox opens', async () => {
    render(<PageViewPage />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByText('Preview image'));

    const closeButton = await screen.findByLabelText('Close preview');
    await waitFor(() => {
      expect(closeButton).toHaveFocus();
    });
  });

  it('shows save and cancel buttons in edit mode', () => {
    render(<PageViewPage />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByText('Edit'));

    expect(screen.getByText('Save')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(screen.queryByText('Edit')).not.toBeInTheDocument();
  });

  it('saves edited article content', async () => {
    render(<PageViewPage />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByText('Edit'));
    fireEvent.change(screen.getByDisplayValue('Engineering Handbook'), {
      target: { value: 'Updated Engineering Handbook' },
    });
    fireEvent.change(screen.getByLabelText('Article editor'), {
      target: { value: '<p>Updated content</p>' },
    });
    fireEvent.click(screen.getByText('Save'));

    await waitFor(() => {
      expect(mockUpdatePage).toHaveBeenCalledWith({
        id: 'page-1',
        title: 'Updated Engineering Handbook',
        bodyHtml: '<p>Updated content</p>',
        version: 7,
      });
    });
  });

  it('passes confluenceUrl and confluencePageId to ArticleViewer for draw.io edit links', () => {
    render(<PageViewPage />, { wrapper: createWrapper() });

    const viewer = screen.getByTestId('article-viewer');
    expect(viewer).toHaveAttribute('data-confluence-url', 'https://confluence.example.com');
    expect(viewer).toHaveAttribute('data-page-id', 'page-1');
    // confluencePageId should be the Confluence ID, not the internal page ID
    expect(viewer).toHaveAttribute('data-confluence-page-id', '98765432');
  });

  it('syncs headings to article-view-store for the right pane', async () => {
    render(<PageViewPage />, { wrapper: createWrapper() });

    await waitFor(() => {
      const storeHeadings = useArticleViewStore.getState().headings;
      expect(storeHeadings).toHaveLength(2);
      expect(storeHeadings[0].text).toBe('Introduction');
    });
  });

  it('clears stale shared headings when navigating to a heading-free page', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [{ path: '/pages/:id', element: <PageViewPage /> }],
      { initialEntries: ['/pages/page-1'] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <LazyMotion features={domAnimation}>
          <RouterProvider router={router} />
        </LazyMotion>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(useArticleViewStore.getState().headings).toHaveLength(2);
    });

    currentMockPage = {
      ...mockPage,
      id: 'page-2',
      title: 'Heading-free page',
      bodyHtml: '',
    };
    await act(async () => {
      await router.navigate('/pages/page-2');
    });

    await waitFor(() => {
      expect(useArticleViewStore.getState().headings).toEqual([]);
    });
  });

  it('syncs editing state to article-view-store', async () => {
    render(<PageViewPage />, { wrapper: createWrapper() });

    expect(useArticleViewStore.getState().editing).toBe(false);

    fireEvent.click(screen.getByText('Edit'));

    await waitFor(() => {
      expect(useArticleViewStore.getState().editing).toBe(true);
    });
  });

  // ---------- write-mode session cluster ----------
  // Cancel is the compact red 32px X (toolbar-sized, destructive). Save
  // stays the labelled primary. Both keep an accessible name.

  it('renders a small red Cancel and a labelled Save', () => {
    render(<PageViewPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByText('Edit'));

    const cancel = screen.getByTestId('cancel-edit-btn');
    const save = screen.getByTestId('save-page-btn');

    expect(cancel).toHaveAccessibleName('Cancel');
    expect(cancel).not.toHaveTextContent('Cancel');
    expect(cancel.className).toContain('nm-icon-button');
    expect(cancel.className).toContain('nm-action-destructive');
    expect(save).toHaveAccessibleName('Save');
    expect(save).toHaveTextContent('Save');
    expect(save.className).toContain('nm-button-primary');
  });

  it('shows error toast when draw.io attachment fetch returns non-OK status', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 404, statusText: 'Not Found' }),
    );

    render(<PageViewPage />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByTestId('edit-diagram-trigger'));

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('drawio-editor')).not.toBeInTheDocument();
    });

    fetchSpy.mockRestore();
  });

  it('routes local-page diagram edit fetch to /api/local-attachments (#302 Gap 4)', async () => {
    // Standalone/local page: no confluenceId → handleEditDiagram must hit
    // /api/local-attachments, not /api/attachments (which would 404).
    currentMockPage = { ...mockPage, confluenceId: null as unknown as string };

    const fakeResponse = {
      ok: true,
      status: 200,
      text: () => Promise.resolve('<mxfile><diagram id="one"><mxGraphModel/></diagram></mxfile>'),
    } as unknown as Response;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(fakeResponse);

    render(<PageViewPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('edit-diagram-trigger'));

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    const [url] = fetchSpy.mock.calls[0];
    expect(url).toBe('/api/local-attachments/page-1/my-diagram.drawio');
    expect(String(url)).not.toMatch(/\/api\/attachments\//);

    fetchSpy.mockRestore();
  });

  it('routes Confluence-page diagram edit fetch to /api/attachments', async () => {
    const fakeResponse = {
      ok: true,
      status: 200,
      text: () => Promise.resolve('<mxfile><diagram id="one"><mxGraphModel/></diagram></mxfile>'),
    } as unknown as Response;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(fakeResponse);

    render(<PageViewPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('edit-diagram-trigger'));

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    const [url] = fetchSpy.mock.calls[0];
    expect(url).toBe('/api/attachments/98765432/my-diagram.drawio');

    fetchSpy.mockRestore();
  });

  it.each([
    [null, '/api/local-attachments/page-1/my-diagram'],
    ['98765432', '/api/attachments/98765432/my-diagram'],
  ])('falls back to a legacy PNG when source is absent (%s)', async (confluenceId, base) => {
    currentMockPage = { ...mockPage, confluenceId: confluenceId as string };
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ close: vi.fn() }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce({
        ok: true,
        blob: () => Promise.resolve(new NativeBlob([drawioPngBytes()], { type: 'image/png' })),
      } as Response);
    render(<PageViewPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('edit-diagram-trigger'));
    await waitFor(() => expect(screen.getByTestId('drawio-save-trigger')).toBeInTheDocument());
    expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual([`${base}.drawio`, `${base}.png`]);
    fetchSpy.mockRestore();
  });

  it('refuses successful non-diagram source and preview responses in read mode', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ({
      ok: true, status: 200,
      text: async () => '<html>upstream login</html>',
      blob: async () => new NativeBlob(['not a PNG'], { type: 'image/png' }),
    }) as unknown as Response);
    render(<PageViewPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('edit-diagram-trigger'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('editable diagram source'), expect.anything()));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('drawio-editor')).not.toBeInTheDocument();
    fetchSpy.mockRestore();
  });

  it('routes local-page diagram save PUT to /local-attachments (#302 Gap 4)', async () => {
    // Standalone/local page: handleDrawioSave must PUT to /local-attachments.
    currentMockPage = { ...mockPage, confluenceId: null as unknown as string };

    const fakeResponse = {
      ok: true,
      status: 200,
      text: () => Promise.resolve('<mxfile><diagram id="one"><mxGraphModel/></diagram></mxfile>'),
    } as unknown as Response;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(fakeResponse);

    render(<PageViewPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('edit-diagram-trigger'));

    await waitFor(() => {
      expect(screen.getByTestId('drawio-save-trigger')).toBeInTheDocument();
    });

    // Clear mount-time apiFetch calls (e.g. /settings/drawio-url) so the
    // next recorded call is the diagram save.
    vi.mocked(apiFetch).mockClear();
    fireEvent.click(screen.getByTestId('drawio-save-trigger'));

    await waitFor(() => {
      expect(vi.mocked(apiFetch)).toHaveBeenCalled();
    });
    const saveCall = vi
      .mocked(apiFetch)
      .mock.calls.find(([path]) => String(path).includes('my-diagram.png'));
    expect(saveCall).toBeDefined();
    const [path, options] = saveCall!;
    expect(path).toBe('/local-attachments/page-1/my-diagram.png');
    expect(options?.method).toBe('PUT');
    expect(String(path)).not.toMatch(/^\/attachments\//);

    fetchSpy.mockRestore();
  });

  it('routes Confluence-page diagram save PUT to /attachments', async () => {
    const fakeResponse = {
      ok: true,
      status: 200,
      text: () => Promise.resolve('<mxfile><diagram id="one"><mxGraphModel/></diagram></mxfile>'),
    } as unknown as Response;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(fakeResponse);

    render(<PageViewPage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('edit-diagram-trigger'));

    await waitFor(() => {
      expect(screen.getByTestId('drawio-save-trigger')).toBeInTheDocument();
    });

    vi.mocked(apiFetch).mockClear();
    fireEvent.click(screen.getByTestId('drawio-save-trigger'));

    await waitFor(() => {
      expect(vi.mocked(apiFetch)).toHaveBeenCalled();
    });
    const saveCall = vi
      .mocked(apiFetch)
      .mock.calls.find(([path]) => String(path).includes('my-diagram.png'));
    expect(saveCall).toBeDefined();
    const [path, options] = saveCall!;
    expect(path).toBe('/attachments/98765432/my-diagram.png');
    expect(options?.method).toBe('PUT');

    fetchSpy.mockRestore();
  });

  it('shows Edit button for pages with pageType "folder" (folder concept removed)', () => {
    currentMockPage = { ...mockPage, pageType: 'folder' as const };
    render(<PageViewPage />, { wrapper: createWrapper() });
    expect(screen.getByText('Edit')).toBeInTheDocument();
  });

  it('shows empty page placeholder when bodyHtml is empty', () => {
    currentMockPage = { ...mockPage, bodyHtml: '' };
    render(<PageViewPage />, { wrapper: createWrapper() });
    expect(screen.getByText('This page has no content yet.')).toBeInTheDocument();
    expect(screen.getByTestId('add-content-btn')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Connections' })).toBeInTheDocument();
  });

  it('shows empty page placeholder when bodyHtml is whitespace-only', () => {
    currentMockPage = { ...mockPage, bodyHtml: '   \n  ' };
    render(<PageViewPage />, { wrapper: createWrapper() });
    expect(screen.getByText('This page has no content yet.')).toBeInTheDocument();
    expect(screen.getByTestId('add-content-btn')).toBeInTheDocument();
  });

  it('shows empty page placeholder when bodyHtml is just <p></p>', () => {
    currentMockPage = { ...mockPage, bodyHtml: '<p></p>' };
    render(<PageViewPage />, { wrapper: createWrapper() });
    expect(screen.getByText('This page has no content yet.')).toBeInTheDocument();
    expect(screen.getByTestId('add-content-btn')).toBeInTheDocument();
  });

  it('Add content button enters inline edit mode instead of navigating', async () => {
    currentMockPage = { ...mockPage, bodyHtml: '' };
    render(<PageViewPage />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByTestId('add-content-btn'));

    // Should enter edit mode (shows Save/Cancel), not navigate to a non-existent route
    await waitFor(() => {
      expect(screen.getByText('Save')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    });
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('shows article content when bodyHtml has content', () => {
    currentMockPage = { ...mockPage, bodyHtml: '<p>Some content</p>' };
    render(<PageViewPage />, { wrapper: createWrapper() });
    expect(screen.queryByText('This page has no content yet.')).not.toBeInTheDocument();
    expect(screen.getByTestId('article-viewer')).toBeInTheDocument();
  });

  // --- Phase 5: Action shortcuts ---
  it('registers an Alt+P shortcut for pin/unpin', () => {
    render(<PageViewPage />, { wrapper: createWrapper() });
    const pinShortcut = capturedShortcuts.find((s) => s.key === 'Alt+P');
    expect(pinShortcut).toBeDefined();
    expect(pinShortcut!.alt).toBe(true);
    expect(pinShortcut!.keys).toContain('p');
    expect(pinShortcut!.category).toBe('actions');
  });

  it('Alt+P action calls pin mutation', () => {
    render(<PageViewPage />, { wrapper: createWrapper() });
    const pinShortcut = capturedShortcuts.find((s) => s.key === 'Alt+P');
    expect(pinShortcut).toBeDefined();
    pinShortcut!.action();
    expect(mockPinMutate).toHaveBeenCalledWith('page-1', expect.any(Object));
  });

  it('registers an Alt+Shift+D shortcut for delete', () => {
    render(<PageViewPage />, { wrapper: createWrapper() });
    const deleteShortcut = capturedShortcuts.find((s) => s.key === 'Alt+Shift+D');
    expect(deleteShortcut).toBeDefined();
    expect(deleteShortcut!.alt).toBe(true);
    expect(deleteShortcut!.shift).toBe(true);
    expect(deleteShortcut!.category).toBe('actions');
  });

  it('Alt+Shift+D opens the move-to-trash dialog; confirming soft-deletes the page', async () => {
    // Standalone, because the soft-delete copy asserted below is the copy of
    // the soft-delete branch: `mockPage` is Confluence-sourced, and that branch
    // deletes upstream with no Trash to restore from (#1636).
    currentMockPage = { ...mockPage, source: 'standalone' };
    render(<PageViewPage />, { wrapper: createWrapper() });
    const deleteShortcut = capturedShortcuts.find((s) => s.key === 'Alt+Shift+D');
    expect(deleteShortcut).toBeDefined();
    act(() => {
      deleteShortcut!.action();
    });

    // ConfirmDialog replaces native confirm() — copy must reflect the 30-day
    // soft-delete trash, not the old (false) "cannot be undone" claim.
    expect(await screen.findByText('Move page to trash?')).toBeInTheDocument();
    expect(
      screen.getByText('It can be restored from Trash for 30 days, then it is permanently deleted.'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));

    await waitFor(() => {
      expect(mockDeleteMutateAsync).toHaveBeenCalledWith('page-1');
    });
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  /**
   * #1636 — the dialog must name what the trash actually moves. `mockPage` has
   * `hasChildren: true` and no `descendantCount`, so every other test in this
   * file is exercising the unknown-count fallback: it passes only while that
   * fallback is the no-cascade copy.
   *
   * The count is quoted for a STANDALONE page only, because only that branch of
   * `DELETE /pages/:id` trashes a subtree. The Confluence branch is a different
   * action entirely — see below.
   */
  it('names the sub-article count when the page has descendants (#1636)', async () => {
    currentMockPage = { ...mockPage, source: 'standalone', createdByUserId: '1', descendantCount: 3 };
    render(<PageViewPage />, { wrapper: createWrapper() });
    act(() => {
      capturedShortcuts.find((s) => s.key === 'Alt+Shift+D')!.action();
    });

    expect(await screen.findByText('Move page and sub-articles to trash?')).toBeInTheDocument();
    expect(screen.getByText(/^This page has 3 sub-articles\./)).toBeInTheDocument();
    expect(screen.getByTestId('confirm-dialog-confirm')).toHaveTextContent(
      'Move page and 3 sub-articles to trash',
    );

    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument());
  });

  it('uses the singular copy for exactly one sub-article (#1636)', async () => {
    currentMockPage = { ...mockPage, source: 'standalone', createdByUserId: '1', descendantCount: 1 };
    render(<PageViewPage />, { wrapper: createWrapper() });
    act(() => {
      capturedShortcuts.find((s) => s.key === 'Alt+Shift+D')!.action();
    });

    expect(await screen.findByText('Move page and its sub-article to trash?')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-dialog-confirm')).toHaveTextContent(
      'Move page and sub-article to trash',
    );

    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument());
  });

  /**
   * A synced page is not trashed at all: `DELETE /pages/:id` propagates the
   * delete UP to Confluence, and afterwards `GET /pages/trash` filters
   * `source = 'standalone'` while restore refuses anything else — the row never
   * reaches Trash and can never be restored. The N=0 copy this used to render
   * promised a 30-day restore, which is the one sentence no later action could
   * make true.
   */
  it('promises no restore for a Confluence page — its delete goes upstream (#1636)', async () => {
    currentMockPage = { ...mockPage, source: 'confluence', descendantCount: 2 };
    render(<PageViewPage />, { wrapper: createWrapper() });
    act(() => {
      capturedShortcuts.find((s) => s.key === 'Alt+Shift+D')!.action();
    });

    expect(await screen.findByText('Delete page in Confluence permanently?')).toBeInTheDocument();
    expect(
      screen.getByText(
        'This page is synced from Confluence, so deleting it here deletes it in Confluence too. This cannot be undone.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByTestId('confirm-dialog-confirm')).toHaveTextContent('Delete permanently in Confluence');
    // Its real descendants are left live, so naming a cascade would be a lie
    // about the request as much as the restore promise was.
    expect(screen.queryByText(/sub-article/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument());
  });

  it('cancelling the move-to-trash dialog does not delete', async () => {
    render(<PageViewPage />, { wrapper: createWrapper() });
    const deleteShortcut = capturedShortcuts.find((s) => s.key === 'Alt+Shift+D');
    expect(deleteShortcut).toBeDefined();
    act(() => {
      deleteShortcut!.action();
    });

    await screen.findByTestId('confirm-dialog');
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));

    await waitFor(() => {
      expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
    });
    expect(mockDeleteMutateAsync).not.toHaveBeenCalled();
  });

  it('registers an Alt+I shortcut for the AI assistant', () => {
    render(<PageViewPage />, { wrapper: createWrapper() });
    const aiShortcut = capturedShortcuts.find((s) => s.key === 'Alt+I');
    expect(aiShortcut).toBeDefined();
    expect(aiShortcut!.alt).toBe(true);
    expect(aiShortcut!.keys).toContain('i');
    expect(aiShortcut!.category).toBe('actions');
    // The shortcut sheet reads this back to the user, so it has to describe
    // what the key does now: open the assistant, not run an improvement.
    expect(aiShortcut!.description).toBe('AI Assistant');
  });

  // #1126: the third of three assistant call sites. All of them used to navigate
  // to /ai?mode=improve&pageId=…, which took the document off screen in order to
  // operate on it. They now open the dock beside it instead — and since #1176,
  // opening is all they do.
  it('Alt+I action opens the docked assistant without starting a run', () => {
    render(<PageViewPage />, { wrapper: createWrapper() });
    const aiShortcut = capturedShortcuts.find((s) => s.key === 'Alt+I');
    expect(aiShortcut).toBeDefined();
    aiShortcut!.action();
    expect(useAiDockStore.getState().open).toBe(true);
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  // The 48px strip is a sibling of the article scroller, so content cannot
  // travel under it and the workspace scrollbar cannot sit beside it.
  describe('article toolbar sits above the article scroller', () => {
    it('pins the format toolbar outside the scrolling body', async () => {
      render(<PageViewPage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByText('Edit'));

      const toolbar = await screen.findByTestId('editor-toolbar-mock');
      expect(toolbar.closest('[data-testid="article-scroll"]')).toBeNull();
      expect(screen.getByTestId('article-scroll').className).toContain('overflow-y-auto');
    });

    it('renders the format toolbar with Cancel and Save as its session actions', async () => {
      render(<PageViewPage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByText('Edit'));

      const toolbar = await screen.findByTestId('editor-toolbar-mock');
      expect(toolbar).toContainElement(screen.getByTestId('cancel-edit-btn'));
      expect(toolbar).toContainElement(screen.getByTestId('save-page-btn'));
    });
  });

  // Task 5 — drafts read as a personal/private state, not an AI affordance, so
  // the Draft badge must use the neutral private-tier palette (no
  // orange/amber/primary). The Playwright contrast spec in Task 6 will catch
  // the colour combo at run-time; this guards the contract at the unit level.
  it('does not put the Draft badge in the 48px header', () => {
    currentMockPage = { ...mockPage, hasDraft: true } as typeof mockPage;
    try {
      render(<PageViewPage />, { wrapper: createWrapper() });
      expect(screen.queryByTestId('badge-draft')).not.toBeInTheDocument();
    } finally {
      currentMockPage = mockPage;
    }
  });

  // ConfirmDialog replaces the native confirm() draft-restore prompt. Drafts are
  // autosaved to localStorage on this device; restoring is non-destructive, and
  // declining simply opens the editor on the published content (matching the
  // old confirm() semantics — both paths enter edit mode).
  describe('draft restore dialog', () => {
    it('opens a restore-draft dialog instead of entering edit mode when a differing draft exists', async () => {
      mockDraftContent = '<p>Draft content</p>';
      render(<PageViewPage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByText('Edit'));

      expect(await screen.findByText('Restore draft?')).toBeInTheDocument();
      // Honest copy: drafts live in this browser; no false destruction claims.
      expect(screen.getByText(/unsaved draft of this page was found/i)).toBeInTheDocument();
      // Edit mode is NOT entered until the user decides.
      expect(screen.queryByLabelText('Article editor')).not.toBeInTheDocument();

      // Close the portal dialog before teardown — this file's afterEach wipes
      // document.body, which races React's portal unmount if it's still open.
      fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));
      await waitFor(() => {
        expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
      });
    });

    it('confirming restores the draft into the editor', async () => {
      mockDraftContent = '<p>Draft content</p>';
      render(<PageViewPage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByText('Edit'));
      await screen.findByTestId('confirm-dialog');
      fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));

      await waitFor(() => {
        expect(screen.getByLabelText('Article editor')).toHaveValue('<p>Draft content</p>');
      });
    });

    it('cancelling opens the editor on the published content instead', async () => {
      mockDraftContent = '<p>Draft content</p>';
      render(<PageViewPage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByText('Edit'));
      await screen.findByTestId('confirm-dialog');
      fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));

      await waitFor(() => {
        expect(screen.getByLabelText('Article editor')).toHaveValue(mockPage.bodyHtml);
      });
    });

    it('dismissing with Escape stays in view mode and keeps the draft pending', async () => {
      // Escape must mean "do nothing": entering edit mode on the published
      // copy would let autosave start overwriting the stored draft, which is
      // a side effect nobody chose.
      mockDraftContent = '<p>Draft content</p>';
      render(<PageViewPage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByText('Edit'));
      await screen.findByTestId('confirm-dialog');
      fireEvent.keyDown(screen.getByTestId('confirm-dialog'), { key: 'Escape' });

      await waitFor(() => {
        expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
      });
      // Still in view mode — no editor mounted.
      expect(screen.queryByLabelText('Article editor')).not.toBeInTheDocument();

      // The decision was deferred, not made: Edit prompts again.
      fireEvent.click(screen.getByText('Edit'));
      expect(await screen.findByTestId('confirm-dialog')).toBeInTheDocument();

      // Close the portal dialog before teardown (see first test in this block).
      fireEvent.keyDown(screen.getByTestId('confirm-dialog'), { key: 'Escape' });
      await waitFor(() => {
        expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
      });
    });

    it('enters edit mode directly when no draft exists', () => {
      mockDraftContent = null;
      render(<PageViewPage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByText('Edit'));

      expect(screen.getByLabelText('Article editor')).toBeInTheDocument();
      expect(screen.queryByText('Restore draft?')).not.toBeInTheDocument();
    });

    it('enters edit mode directly when the draft matches the published content', () => {
      mockDraftContent = mockPage.bodyHtml;
      render(<PageViewPage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByText('Edit'));

      expect(screen.getByLabelText('Article editor')).toBeInTheDocument();
      expect(screen.queryByText('Restore draft?')).not.toBeInTheDocument();
    });
  });

  // #944 — Cancel in the editor must not silently discard unsaved work. When
  // the working title/body diverges from the persisted page, Cancel opens a
  // destructive discard confirmation instead of dropping out of edit mode.
  // A pristine editor (no edits) still exits immediately.
  describe('cancel discard confirmation', () => {
    it('prompts before discarding when the editor has unsaved changes', async () => {
      render(<PageViewPage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByText('Edit'));
      fireEvent.change(screen.getByLabelText('Article editor'), {
        target: { value: '<p>rewritten</p>' },
      });
      fireEvent.click(screen.getByTestId('cancel-edit-btn'));

      // The discard confirmation appears and the editor stays mounted — the
      // work is NOT thrown away until the user confirms.
      expect(await screen.findByText('Discard changes?')).toBeInTheDocument();
      expect(screen.getByLabelText('Article editor')).toBeInTheDocument();

      // Close the portal dialog before teardown (afterEach wipes document.body).
      fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));
      await waitFor(() => {
        expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
      });
    });

    it('confirming the discard exits edit mode', async () => {
      render(<PageViewPage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByText('Edit'));
      fireEvent.change(screen.getByLabelText('Article editor'), {
        target: { value: '<p>rewritten</p>' },
      });
      fireEvent.click(screen.getByTestId('cancel-edit-btn'));

      await screen.findByText('Discard changes?');
      fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));

      await waitFor(() => {
        expect(screen.queryByLabelText('Article editor')).not.toBeInTheDocument();
      });
      expect(screen.getByText('Edit')).toBeInTheDocument();
    });

    it('keeps editing when the discard dialog is dismissed', async () => {
      render(<PageViewPage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByText('Edit'));
      fireEvent.change(screen.getByLabelText('Article editor'), {
        target: { value: '<p>rewritten</p>' },
      });
      fireEvent.click(screen.getByTestId('cancel-edit-btn'));

      await screen.findByText('Discard changes?');
      fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));

      await waitFor(() => {
        expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
      });
      // Still editing — the work is preserved.
      expect(screen.getByLabelText('Article editor')).toBeInTheDocument();
    });

    it('exits immediately without a prompt when the editor is pristine', async () => {
      render(<PageViewPage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByText('Edit'));
      // No edits made — Cancel should exit straight to view mode.
      fireEvent.click(screen.getByTestId('cancel-edit-btn'));

      await waitFor(() => {
        expect(screen.queryByLabelText('Article editor')).not.toBeInTheDocument();
      });
      expect(screen.queryByText('Discard changes?')).not.toBeInTheDocument();
      expect(screen.getByText('Edit')).toBeInTheDocument();
    });

    it('does not add another AI summary after Edit then Done', async () => {
      render(<PageViewPage />, { wrapper: createWrapper() });
      expect(screen.getAllByTestId('article-summary')).toHaveLength(1);

      fireEvent.click(screen.getByText('Edit'));
      expect(await screen.findByLabelText('Article editor')).toBeInTheDocument();
      expect(screen.queryByTestId('article-summary')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('cancel-edit-btn'));
      await waitFor(() => {
        expect(screen.queryByLabelText('Article editor')).not.toBeInTheDocument();
      });
      expect(screen.getAllByTestId('article-summary')).toHaveLength(1);

      fireEvent.click(screen.getByText('Edit'));
      expect(await screen.findByLabelText('Article editor')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('cancel-edit-btn'));
      await waitFor(() => {
        expect(screen.queryByLabelText('Article editor')).not.toBeInTheDocument();
      });
      expect(screen.getAllByTestId('article-summary')).toHaveLength(1);
    });
  });

  // #872 — The /pages/:id route is not keyed, so React Router keeps a single
  // PageViewPage instance mounted across :id changes. Edit-mode state
  // (editing/editTitle/editHtml) is component-local and was never reset on
  // id change, so navigating mid-edit left page A's title+body loaded while
  // viewing page B — and saving then overwrote page B with page A's content.
  describe('edit-mode reset on route param change (#872)', () => {
    it('resets edit state when the :id param changes mid-edit', async () => {
      // A data router keeps the same PageViewPage instance mounted across
      // param changes (matching production where App.tsx renders one
      // un-keyed <Route path="/pages/:id">). router.navigate() drives the
      // real useParams(), bypassing this file's mocked useNavigate.
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const router = createMemoryRouter(
        [{ path: '/pages/:id', element: <PageViewPage /> }],
        { initialEntries: ['/pages/page-1'] },
      );

      currentMockPage = mockPage; // page A: "Engineering Handbook", version 7
      render(
        <QueryClientProvider client={queryClient}>
          <LazyMotion features={domAnimation}>
            <RouterProvider router={router} />
          </LazyMotion>
        </QueryClientProvider>,
      );

      // Enter edit mode on page A — editor mounts with A's title/body.
      fireEvent.click(screen.getByText('Edit'));
      expect(screen.getByLabelText('Article editor')).toBeInTheDocument();
      expect(screen.getByDisplayValue('Engineering Handbook')).toBeInTheDocument();

      // Navigate to page B while still in edit mode. The instance stays
      // mounted; only the :id param + page data change.
      currentMockPage = {
        ...mockPage,
        id: 'page-2',
        title: 'Runbook',
        bodyHtml: '<p>B</p>',
        version: 3,
      };
      await act(async () => {
        await router.navigate('/pages/page-2');
      });

      // Edit mode must have exited — no stale editor holding page A's body.
      expect(screen.queryByLabelText('Article editor')).not.toBeInTheDocument();
      expect(screen.getByText('Edit')).toBeInTheDocument();

      // Corruption guard: a Ctrl+S after navigation must not push page A's
      // title onto page B. Pre-fix, editing stayed true and Save fired
      // { id: 'page-2', title: 'Engineering Handbook', version: 3 }.
      const saveShortcut = capturedShortcuts.find((s) => s.key === 'Ctrl+S');
      expect(saveShortcut).toBeDefined();
      await act(async () => {
        saveShortcut!.action();
      });
      expect(mockUpdatePage).not.toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Engineering Handbook' }),
      );
    });

    // #872 follow-up — the confirmation dialogs (Discard changes? / Move to
    // trash?) are rendered outside the `editing` branch, so the edit-state
    // reset alone left them open across a route change. A dialog left open
    // then acted against page B's draftKey/id (deleting page B's draft or
    // trashing page B), e.g. after the user hit Cancel then browser-Back.
    it('dismisses an open discard-confirmation dialog when the :id param changes', async () => {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const router = createMemoryRouter(
        [{ path: '/pages/:id', element: <PageViewPage /> }],
        { initialEntries: ['/pages/page-1'] },
      );

      currentMockPage = mockPage; // page A
      render(
        <QueryClientProvider client={queryClient}>
          <LazyMotion features={domAnimation}>
            <RouterProvider router={router} />
          </LazyMotion>
        </QueryClientProvider>,
      );

      // Enter edit mode on page A and dirty it so Cancel opens the discard
      // confirmation (instead of exiting straight to view mode).
      fireEvent.click(screen.getByText('Edit'));
      fireEvent.change(screen.getByLabelText('Article editor'), {
        target: { value: '<p>rewritten page A</p>' },
      });
      fireEvent.click(screen.getByTestId('cancel-edit-btn'));
      expect(await screen.findByText('Discard changes?')).toBeInTheDocument();

      // Navigate to page B while the discard dialog is still open.
      currentMockPage = {
        ...mockPage,
        id: 'page-2',
        title: 'Runbook',
        bodyHtml: '<p>B</p>',
        version: 3,
      };
      await act(async () => {
        await router.navigate('/pages/page-2');
      });

      // The dialog must be dismissed on navigation — otherwise its Discard
      // action would run against page B's draftKey (clearing page B's draft).
      // No dialog means the confirm control is gone, so it cannot act on B.
      expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
      expect(screen.queryByText('Discard changes?')).not.toBeInTheDocument();
      expect(screen.queryByTestId('confirm-dialog-confirm')).not.toBeInTheDocument();
    });

    it('dismisses an open move-to-trash dialog when the :id param changes', async () => {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const router = createMemoryRouter(
        [{ path: '/pages/:id', element: <PageViewPage /> }],
        { initialEntries: ['/pages/page-1'] },
      );

      currentMockPage = mockPage; // page A
      render(
        <QueryClientProvider client={queryClient}>
          <LazyMotion features={domAnimation}>
            <RouterProvider router={router} />
          </LazyMotion>
        </QueryClientProvider>,
      );

      const deleteShortcut = capturedShortcuts.find((s) => s.key === 'Alt+Shift+D');
      expect(deleteShortcut).toBeDefined();
      act(() => {
        deleteShortcut!.action();
      });
      expect(await screen.findByTestId('confirm-dialog')).toBeInTheDocument();

      currentMockPage = {
        ...mockPage,
        id: 'page-2',
        title: 'Runbook',
        bodyHtml: '<p>B</p>',
        version: 3,
      };
      await act(async () => {
        await router.navigate('/pages/page-2');
      });

      // Left open, confirming would trash page B (mutateAsync(id) with the
      // new id). It must be dismissed on navigation instead.
      expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
      expect(mockDeleteMutateAsync).not.toHaveBeenCalled();
    });
  });

  // #943 — In-place refetches of the SAME page (tag add/remove, resync,
  // requality, drawio save → invalidateQueries(['pages', id])) hand React a
  // fresh page object with an unchanged id + version. The scroll-reset effect
  // must key off navigation (id / version), not the page object identity;
  // otherwise every background invalidation yanks the reader's scroll position
  // back to the top of the article. A version bump (a genuinely new revision)
  // still resets, matching navigation semantics.
  describe('scroll position preservation on in-place refetch (#943)', () => {
    it('does not reset scroll when the page object changes but id + version are unchanged', async () => {
      const scrollContainer = document.createElement('div');
      scrollContainer.setAttribute('data-scroll-container', '');
      document.body.appendChild(scrollContainer);
      const scrollSpy = vi.spyOn(scrollContainer, 'scrollTo');

      currentMockPage = mockPage;
      const { rerender } = render(<PageViewPage />, { wrapper: createWrapper() });

      // Initial mount scrolls to top (navigation reset). Wait for it, then DRAIN
      // the reset's double-rAF chain before clearing the spy — otherwise, under
      // full-file load, a late rAF-scheduled scrollTo from the mount reset fires
      // after mockClear and is mis-counted as an in-place-refetch scroll (this
      // was the #943 flake — a test race, not a component bug).
      await waitFor(() => {
        expect(scrollSpy).toHaveBeenCalledWith({ top: 0, left: 0, behavior: 'auto' });
      });
      await flushScrollResetFrames();
      scrollSpy.mockClear();

      // Simulate an optimistic write / invalidation: a brand-new page object
      // with the SAME id and version (e.g. a label was added).
      currentMockPage = {
        ...mockPage,
        labels: [...mockPage.labels, 'newly-added'],
      };
      rerender(<PageViewPage />);

      // Drain a full double-rAF window so any (erroneous) reset would have fired,
      // then assert the scroll container was NOT reset — the reader keeps place.
      await flushScrollResetFrames();
      expect(scrollSpy).not.toHaveBeenCalled();

      scrollContainer.remove();
    });

    it('still resets scroll when the page version changes (a genuine new revision)', async () => {
      const scrollContainer = document.createElement('div');
      scrollContainer.setAttribute('data-scroll-container', '');
      document.body.appendChild(scrollContainer);
      const scrollSpy = vi.spyOn(scrollContainer, 'scrollTo');

      currentMockPage = mockPage;
      const { rerender } = render(<PageViewPage />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect(scrollSpy).toHaveBeenCalledWith({ top: 0, left: 0, behavior: 'auto' });
      });
      scrollSpy.mockClear();

      currentMockPage = { ...mockPage, version: mockPage.version + 1 };
      rerender(<PageViewPage />);

      await waitFor(() => {
        expect(scrollSpy).toHaveBeenCalledWith({ top: 0, left: 0, behavior: 'auto' });
      });

      scrollContainer.remove();
    });
  });

  describe('critique recommendations: toast and tag buffering', () => {
    it('differentiates toast message on save between Confluence and standalone pages', async () => {
      currentMockPage = { ...mockPage, source: 'confluence', confluenceId: '123' };
      render(<PageViewPage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByText('Edit'));
      fireEvent.click(screen.getByText('Save'));

      await waitFor(() => {
        expect(toast.success).toHaveBeenCalledWith('Page saved & synced to Confluence DC.');
      });
    });

    it('buffers tag modifications in edit mode and discards them on cancel', async () => {
      currentMockPage = { ...mockPage, labels: ['tag1'] };
      render(<PageViewPage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByText('Edit'));

      // Initially displays 'tag1' in draft mode
      expect(screen.getByTestId('tag-list')).toHaveTextContent('tag1');

      // Click add-tag-btn which fires onAddTag('tag2')
      fireEvent.click(screen.getByTestId('add-tag-btn'));

      // TagPopover now receives buffered draft labels ('tag1,tag2')
      expect(screen.getByTestId('tag-list')).toHaveTextContent('tag1,tag2');

      // Cancel editing and confirm discard
      fireEvent.click(screen.getByTestId('cancel-edit-btn'));
      const discardBtn = screen.getByRole('button', { name: /discard changes/i });
      fireEvent.click(discardBtn);

      // Returned to view mode: the sticky bar stays, draft labels revert
      // to the published pills (the count-chip lives only in write mode).
      await waitFor(() => {
        expect(screen.getByTestId('article-read-toolbar')).toBeInTheDocument();
        expect(screen.queryByTestId('save-page-btn')).not.toBeInTheDocument();
        expect(screen.getByTestId('article-tags-readonly')).toHaveTextContent('tag1');
        expect(screen.queryByTestId('tag-popover')).not.toBeInTheDocument();
      });
    });

    it('resets FeedbackWidget state when navigating to a different article', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      currentMockPage = { ...mockPage, id: 'page-a' };
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const router = createMemoryRouter(
        [{ path: '/pages/:id', element: <PageViewPage /> }],
        { initialEntries: ['/pages/page-a'] },
      );
      render(
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole('button', { name: /Yes/i }));
      await screen.findByText('Thanks for your feedback!');

      currentMockPage = { ...mockPage, id: 'page-b' };
      await act(async () => {
        await router.navigate('/pages/page-b');
      });

      await waitFor(() => {
        expect(screen.queryByText('Thanks for your feedback!')).not.toBeInTheDocument();
        expect(screen.getByText('Was this page helpful?')).toBeInTheDocument();
      });
    });

  });


});
