import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { NewPagePage } from './NewPagePage';
import { useAuthStore } from '../../stores/auth-store';
import { beginDraftEdit, persistDraft, readDraft } from '../../shared/lib/editor-drafts';
import { logoutApi } from '../../shared/lib/api';

// Toast is the only channel a failed import has — an assertion that the editor
// was left alone says nothing about whether the user was told why (#1178).
const { mockToastError, mockToastSuccess } = vi.hoisted(() => ({
  mockToastError: vi.fn(),
  mockToastSuccess: vi.fn(),
}));
vi.mock('sonner', () => ({
  toast: { error: mockToastError, success: mockToastSuccess },
}));

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

const mockCreateMutateAsync = vi.fn();
vi.mock('../../shared/hooks/use-pages', () => ({
  useCreatePage: () => ({
    mutateAsync: mockCreateMutateAsync,
    isPending: false,
  }),
  usePageTree: () => ({
    data: {
      items: [
        { id: 'page-1', spaceKey: 'DEV', title: 'Getting Started', parentId: null, labels: [], lastModifiedAt: '2026-03-01T00:00:00Z', embeddingDirty: false },
        { id: 'page-2', spaceKey: 'DEV', title: 'Installation', parentId: 'page-1', labels: [], lastModifiedAt: '2026-03-01T00:00:00Z', embeddingDirty: false },
      ],
      total: 2,
    },
    isLoading: false,
  }),
}));

// Mutable so a test can model an instance with no Confluence spaces at all
// (Confluence unconfigured, or configured but nothing synced yet) — the case
// the #1122 preselection has to fall back from. `undefined` models a query
// that has not answered yet (#1747 location restore).
const { spacesState, localSpacesState } = vi.hoisted(() => ({
  spacesState: {
    confluence: [
      { key: 'DEV', name: 'Development', homepageId: null, lastSynced: '2026-03-01T00:00:00Z', pageCount: 10 },
      { key: 'OPS', name: 'Operations', homepageId: null, lastSynced: '2026-03-01T00:00:00Z', pageCount: 5 },
    ] as { key: string; name: string; homepageId: null; lastSynced: string; pageCount: number }[] | undefined,
  },
  localSpacesState: {
    items: undefined as {
      key: string; name: string; source: 'local'; description: null; icon: null;
      pageCount: number; createdBy: null; createdAt: string;
    }[] | undefined,
  },
}));

const DEFAULT_CONFLUENCE_SPACES = [
  { key: 'DEV', name: 'Development', homepageId: null, lastSynced: '2026-03-01T00:00:00Z', pageCount: 10 },
  { key: 'OPS', name: 'Operations', homepageId: null, lastSynced: '2026-03-01T00:00:00Z', pageCount: 5 },
];

const DEFAULT_LOCAL_SPACES = [
  { key: '__local__', name: 'Default Local Space', source: 'local' as const, description: null, icon: null, pageCount: 0, createdBy: null, createdAt: '2026-01-01T00:00:00Z' },
  { key: 'notes', name: 'My Notes', source: 'local' as const, description: null, icon: null, pageCount: 3, createdBy: null, createdAt: '2026-01-01T00:00:00Z' },
];

/** The local space the #1747 acceptance criteria name. */
const LOCAL_SPACE = { key: 'LOCAL', name: 'Local Space', source: 'local' as const, description: null, icon: null, pageCount: 0, createdBy: null, createdAt: '2026-01-01T00:00:00Z' };

/** What `GET /api/spaces` appends for an RBAC-assigned space with nothing synced. */
function unsyncedSpace(key: string) {
  return { key, name: key, homepageId: null, lastSynced: null, pageCount: 0 };
}

vi.mock('../../shared/hooks/use-spaces', () => ({
  useSpaces: () => ({ data: spacesState.confluence }),
}));

vi.mock('../../shared/hooks/use-settings', () => ({
  useSettings: () => ({
    data: {
      inlineCompletionEnabled: true,
      inlineCompletionDelay: 'balanced',
      inlineCompletionMode: 'full',
      inlineCompletionCodeOnly: false,
    },
  }),
}));

vi.mock('../../shared/hooks/use-inline-completion-availability', () => ({
  useInlineCompletionAvailability: () => ({ data: true }),
}));

const { editorHtml, editorCallbacks, mockSetContent, mockEditorInstance, mockUseTemplateMutateAsync, mockCreateTemplateMutateAsync, mockImportMutateAsync, templatesState } = vi.hoisted(() => {
  // Live HTML the fake editor owns. setContent (template apply) and the
  // textarea's onChange (typing) both write here; getHTML reads it — mirroring
  // the real Editor now that the body is read off the instance, not synced to
  // parent state per keystroke (#954).
  const html = { current: '' };
  const setContent = vi.fn((content: string) => { html.current = content; });
  return {
    editorHtml: html,
    // The onChange the page last handed the editor, for signals that change
    // no content (Vim's :w calls it too).
    editorCallbacks: { onChange: undefined as ((dirty: boolean) => void) | undefined },
    mockSetContent: setContent,
    mockEditorInstance: {
      commands: { setContent },
      getHTML: () => html.current,
      getJSON: () => ({ type: 'doc', content: html.current ? [{ type: 'paragraph' }] : [] }),
    },
    mockUseTemplateMutateAsync: vi.fn(),
    mockCreateTemplateMutateAsync: vi.fn(),
    mockImportMutateAsync: vi.fn(),
    templatesState: { items: [] as {
      id: number;
      title: string;
      category: string | null;
      isGlobal?: boolean;
      description?: string | null;
      icon?: string | null;
    }[] },
  };
});

vi.mock('../../shared/hooks/use-standalone', () => ({
  // GET /api/templates returns a bare array — mirror the real wire shape.
  useTemplates: () => ({ data: templatesState.items, isLoading: false }),
  useUseTemplate: () => ({ mutateAsync: mockUseTemplateMutateAsync, isPending: false }),
  useCreateTemplate: () => ({ mutateAsync: mockCreateTemplateMutateAsync, isPending: false }),
  useImportMarkdown: () => ({ mutateAsync: mockImportMutateAsync, isPending: false }),
  useLocalSpaces: () => ({ data: localSpacesState.items }),
}));

// Mock Editor to avoid complex TipTap setup. It reports a fake editor
// instance via onEditorReady (like the real Editor does once TipTap is up)
// so the template flow can insert content into the "live" editor.
vi.mock('../../shared/components/article/Editor', async () => {
  const { useEffect } = await import('react');
  return {
    Editor: ({ onChange, onEditorReady }: { content: string; onChange?: (dirty: boolean) => void; placeholder: string; draftKey: string; onEditorReady?: (editor: unknown) => void }) => {
      useEffect(() => {
        onEditorReady?.(mockEditorInstance);
        return () => onEditorReady?.(null);
      }, [onEditorReady]);
      editorCallbacks.onChange = onChange;
      return (
        <textarea
          data-testid="mock-editor"
          onChange={(e) => {
            // Typing writes the live HTML the fake instance serves via getHTML,
            // then signals dirty (the parent no longer receives the HTML).
            editorHtml.current = e.target.value;
            onChange?.(true);
          }}
        />
      );
    },
    EditorToolbar: ({ pageProperty, actions }: { pageProperty?: React.ReactNode; actions?: React.ReactNode }) => (
      <div data-testid="editor-toolbar-mock">
        {pageProperty}
        {actions}
      </div>
    ),
    EditorContextToolbars: () => null,
    TableContextToolbar: () => null,
    LayoutContextToolbar: () => null,
    ColumnContextToolbar: () => null,
  };
});

vi.mock('../../shared/components/feedback/FeatureErrorBoundary', () => ({
  FeatureErrorBoundary: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          {children}
        </MemoryRouter>
      </QueryClientProvider>
    );
  };
}

/**
 * The form opens on Confluence with a space already chosen since #1122, so a
 * test about local-space behaviour has to switch type first — which, by design,
 * clears the preselected space.
 */
async function switchToLocal() {
  await waitFor(() => {
    expect(screen.getByTestId('article-type-confluence')).toHaveAttribute('aria-pressed', 'true');
  });
  fireEvent.click(screen.getByTestId('article-type-local'));
}

async function selectLocalSpace(key: string) {
  await switchToLocal();
  fireEvent.change(screen.getByTestId('space-selector'), { target: { value: key } });
}

describe('NewPagePage', () => {
  beforeEach(() => {
    mockNavigate.mockClear();
    mockCreateMutateAsync.mockClear();
    mockSetContent.mockClear();
    mockUseTemplateMutateAsync.mockReset();
    mockCreateTemplateMutateAsync.mockReset();
    mockImportMutateAsync.mockReset();
    mockToastError.mockClear();
    mockToastSuccess.mockClear();
    templatesState.items.length = 0;
    editorHtml.current = '';
    spacesState.confluence = [...DEFAULT_CONFLUENCE_SPACES];
    localSpacesState.items = [...DEFAULT_LOCAL_SPACES];
    localStorage.clear();
  });

  // ── Import Markdown loads the editor instead of saving (#1133) ────────────
  // It used to POST to a route that created the page outright, always under the
  // hardcoded `_standalone` space, then navigate to the read-only view — so the
  // space picked in this very form was ignored and the user never saw the
  // content before it was saved.

  describe('import markdown (#1133)', () => {
    function importFile(name = 'note.md') {
      const input = screen.getByTestId('import-markdown-input');
      fireEvent.change(input, { target: { files: [new File(['# hi'], name, { type: 'text/markdown' })] } });
    }

    it('loads the converted body into the editor and saves nothing', async () => {
      mockImportMutateAsync.mockResolvedValue({
        title: 'note', bodyHtml: '<h1>hi</h1>', labels: [],
      });
      render(<NewPagePage />, { wrapper: createWrapper() });

      importFile();

      await waitFor(() => expect(mockSetContent).toHaveBeenCalledWith('<h1>hi</h1>', { emitUpdate: true }));
      // No page was created, so there is nowhere to navigate to — the user
      // stays in the form to review and choose where it goes.
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(mockCreateMutateAsync).not.toHaveBeenCalled();
    });

    it('fills the title from the import when the field is empty', async () => {
      mockImportMutateAsync.mockResolvedValue({
        title: 'Front-Matter Title', bodyHtml: '<p>x</p>', labels: [],
      });
      render(<NewPagePage />, { wrapper: createWrapper() });

      importFile();

      await waitFor(() => expect(screen.getByTestId('title-input')).toHaveValue('Front-Matter Title'));
    });

    it('replaces a title an earlier import wrote when a second file is imported', async () => {
      mockImportMutateAsync.mockResolvedValueOnce({
        title: 'First File', bodyHtml: '<p>one</p>', labels: [],
      });
      render(<NewPagePage />, { wrapper: createWrapper() });

      importFile('first.md');
      await waitFor(() => expect(screen.getByTestId('title-input')).toHaveValue('First File'));

      mockImportMutateAsync.mockResolvedValueOnce({
        title: 'Second File', bodyHtml: '<p>two</p>', labels: [],
      });
      importFile('second.md');
      await waitFor(() => expect(mockImportMutateAsync).toHaveBeenCalledTimes(2));

      await waitFor(() => expect(screen.getByTestId('title-input')).toHaveValue('Second File'));
    });

    it('does not overwrite a title the user has already typed', async () => {
      mockImportMutateAsync.mockResolvedValue({
        title: 'Front-Matter Title', bodyHtml: '<p>x</p>', labels: [],
      });
      render(<NewPagePage />, { wrapper: createWrapper() });
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'My own title' } });

      importFile();

      await waitFor(() => expect(mockImportMutateAsync).toHaveBeenCalled());
      expect(screen.getByTestId('title-input')).toHaveValue('My own title');
    });

    // The bug, stated as a test: the create that follows an import must carry
    // the space the form is showing, not '_standalone'.
    it('creates the imported page in the selected Confluence space', async () => {
      mockImportMutateAsync.mockResolvedValue({
        title: 'note', bodyHtml: '<h1>hi</h1>', labels: [],
      });
      mockCreateMutateAsync.mockResolvedValueOnce({ id: 'new-id', title: 'note', version: 1 });
      render(<NewPagePage />, { wrapper: createWrapper() });
      await waitFor(() => {
        expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('DEV');
      });

      importFile();
      await waitFor(() => expect(mockSetContent).toHaveBeenCalled());

      fireEvent.click(screen.getByText('Create Page'));

      await waitFor(() => {
        expect(mockCreateMutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ spaceKey: 'DEV', title: 'note', bodyHtml: '<h1>hi</h1>' }),
        );
      });
      expect(mockCreateMutateAsync).not.toHaveBeenCalledWith(
        expect.objectContaining({ spaceKey: '_standalone' }),
      );
    });

    it('creates the imported page in a selected local space, with its visibility', async () => {
      mockImportMutateAsync.mockResolvedValue({
        title: 'note', bodyHtml: '<h1>hi</h1>', labels: [],
      });
      mockCreateMutateAsync.mockResolvedValueOnce({ id: 'new-id', title: 'note', version: 1 });
      render(<NewPagePage />, { wrapper: createWrapper() });
      await selectLocalSpace('notes');

      importFile();
      await waitFor(() => expect(mockSetContent).toHaveBeenCalled());

      fireEvent.click(screen.getByText('Create Page'));

      await waitFor(() => {
        expect(mockCreateMutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ spaceKey: 'notes', visibility: 'private' }),
        );
      });
    });

    // Labels ride along with the create. They used to be applied afterwards via
    // PUT /pages/:id/labels, keyed on the id POST /pages returns — which for a
    // Confluence create is the *Confluence content id*. That id is numeric, and
    // the labels route reads a numeric id as a database primary key, so the
    // follow-up labelled whatever local page held that pk, or nothing at all.
    it('sends front-matter labels with the create, not as a follow-up call', async () => {
      mockImportMutateAsync.mockResolvedValue({
        title: 'note', bodyHtml: '<p>x</p>', labels: ['api', 'guide'],
      });
      // The shape a Confluence create really returns: a Confluence content id.
      mockCreateMutateAsync.mockResolvedValueOnce({ id: '688130', title: 'note', version: 1 });
      render(<NewPagePage />, { wrapper: createWrapper() });
      await waitFor(() => {
        expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('DEV');
      });

      importFile();
      await waitFor(() => expect(mockSetContent).toHaveBeenCalled());
      fireEvent.click(screen.getByText('Create Page'));

      await waitFor(() => {
        expect(mockCreateMutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ spaceKey: 'DEV', labels: ['api', 'guide'] }),
        );
      });
    });

    it('omits labels entirely when the file declared none', async () => {
      mockImportMutateAsync.mockResolvedValue({ title: 'note', bodyHtml: '<p>x</p>', labels: [] });
      mockCreateMutateAsync.mockResolvedValueOnce({ id: 42, title: 'note', version: 1 });
      render(<NewPagePage />, { wrapper: createWrapper() });
      await waitFor(() => {
        expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('DEV');
      });

      importFile();
      await waitFor(() => expect(mockSetContent).toHaveBeenCalled());
      fireEvent.click(screen.getByText('Create Page'));

      await waitFor(() => expect(mockCreateMutateAsync).toHaveBeenCalled());
      expect(mockCreateMutateAsync.mock.calls[0][0]).not.toHaveProperty('labels');
    });

    // Applying a template replaces the imported body, so carrying the discarded
    // file's front-matter labels onto the new page is wrong.
    it('drops pending labels when a template replaces the imported body', async () => {
      mockImportMutateAsync.mockResolvedValue({
        title: 'note', bodyHtml: '<p>imported</p>', labels: ['api'],
      });
      templatesState.items.push({ id: 1, title: 'Meeting Notes', category: null });
      mockUseTemplateMutateAsync.mockResolvedValueOnce({ bodyJson: null, bodyHtml: '<p>Template body</p>' });
      mockCreateMutateAsync.mockResolvedValueOnce({ id: 42, title: 'note', version: 1 });
      render(<NewPagePage />, { wrapper: createWrapper() });
      await waitFor(() => {
        expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('DEV');
      });

      importFile();
      await waitFor(() => expect(mockSetContent).toHaveBeenCalled());

      fireEvent.click(screen.getByTestId('use-template-btn'));
      fireEvent.click(screen.getByText('Meeting Notes'));
      await waitFor(() => {
        expect(screen.queryByTestId('template-gallery-modal')).not.toBeInTheDocument();
      });

      fireEvent.click(screen.getByText('Create Page'));
      await waitFor(() => expect(mockCreateMutateAsync).toHaveBeenCalled());
      expect(mockCreateMutateAsync.mock.calls[0][0]).not.toHaveProperty('labels');
    });

    it('strips a .markdown extension as well as .md', async () => {
      mockImportMutateAsync.mockResolvedValue({ title: 'note', bodyHtml: '<p>x</p>', labels: [] });
      render(<NewPagePage />, { wrapper: createWrapper() });

      importFile('release-notes.markdown');

      await waitFor(() => {
        expect(mockImportMutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ title: 'release-notes' }),
        );
      });
    });

    it('reports a failed conversion without touching the editor', async () => {
      mockImportMutateAsync.mockRejectedValue(new Error('Markdown too large (max ~1MB)'));
      render(<NewPagePage />, { wrapper: createWrapper() });

      importFile();

      await waitFor(() => expect(mockImportMutateAsync).toHaveBeenCalled());
      expect(mockSetContent).not.toHaveBeenCalled();
      expect(mockNavigate).not.toHaveBeenCalled();
      // The reason has to reach the user. Asserting only that nothing changed
      // is what made this class of failure so hard to diagnose (#1178): the
      // test passed just as happily when the toast said nothing usable.
      await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('Markdown too large (max ~1MB)'));
      expect(mockToastSuccess).not.toHaveBeenCalled();
    });

    // ── Oversize files are refused here, not by a 413 the user cannot read ───
    // #1178: there was no size guard at all, so an oversize file round-tripped
    // to the edge and came back as nginx's HTML "Request Entity Too Large".

    /** A file whose `size` and text are both `chars` characters of ASCII. */
    function importOversizeFile(chars: number) {
      const input = screen.getByTestId('import-markdown-input');
      const file = new File(['x'.repeat(chars)], 'big.md', { type: 'text/markdown' });
      fireEvent.change(input, { target: { files: [file] } });
    }

    it('refuses a file past the character limit, naming the limit', async () => {
      render(<NewPagePage />, { wrapper: createWrapper() });

      importOversizeFile(1_000_001);

      await waitFor(() => expect(mockToastError).toHaveBeenCalled());
      const message = mockToastError.mock.calls[0][0] as string;
      expect(message).toContain('1,000,000');
      expect(message).toMatch(/character/i);
      // No round-trip: the point is to fail before the request.
      expect(mockImportMutateAsync).not.toHaveBeenCalled();
      expect(mockSetContent).not.toHaveBeenCalled();
    });

    it('refuses a file too large to be worth reading, without reading it', async () => {
      render(<NewPagePage />, { wrapper: createWrapper() });

      // 1,000,000 characters is at most ~3 MB of UTF-8, so anything past 4 MB
      // cannot be under the character limit — refuse it on bytes rather than
      // pulling it into memory to count.
      importOversizeFile(4 * 1_000_000 + 1);

      await waitFor(() => expect(mockToastError).toHaveBeenCalled());
      expect(mockToastError.mock.calls[0][0]).toMatch(/too large|MB/i);
      expect(mockImportMutateAsync).not.toHaveBeenCalled();
    });

    it('accepts a file at the character limit', async () => {
      mockImportMutateAsync.mockResolvedValue({ title: 'big', bodyHtml: '<p>x</p>', labels: [] });
      render(<NewPagePage />, { wrapper: createWrapper() });

      importOversizeFile(1_000_000);

      await waitFor(() => expect(mockImportMutateAsync).toHaveBeenCalled());
      expect(mockToastError).not.toHaveBeenCalled();
    });
  });

  it('renders the page form fields and title placeholder', () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    expect(screen.getByTestId('title-input')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Untitled page')).toBeInTheDocument();
  });

  it('exposes a labeled Cancel as the exit from the create form (#939)', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    expect(await screen.findByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('renders both article type toggle buttons', () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    expect(screen.getByTestId('article-type-local')).toBeInTheDocument();
    expect(screen.getByTestId('article-type-confluence')).toBeInTheDocument();
  });

  it('exposes aria-pressed on the article type toggle buttons (#955)', async () => {
    // These are toggle buttons — screen-reader users need aria-pressed to know
    // which type is currently selected. Default is Confluence since #1122.
    render(<NewPagePage />, { wrapper: createWrapper() });
    await waitFor(() => {
      expect(screen.getByTestId('article-type-confluence')).toHaveAttribute('aria-pressed', 'true');
    });
    expect(screen.getByTestId('article-type-local')).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(screen.getByTestId('article-type-local'));
    expect(screen.getByTestId('article-type-local')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('article-type-confluence')).toHaveAttribute('aria-pressed', 'false');
  });

  it('exposes aria-pressed on the visibility toggle buttons (#955)', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    // Visibility picker only renders once a LOCAL space is selected, and the
    // form now opens on Confluence (#1122).
    await selectLocalSpace('__local__');
    await waitFor(() => {
      expect(screen.getByTestId('visibility-picker')).toBeInTheDocument();
    });
    // Default visibility is Private.
    expect(screen.getByTestId('visibility-private')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('visibility-shared')).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(screen.getByTestId('visibility-shared'));
    expect(screen.getByTestId('visibility-private')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('visibility-shared')).toHaveAttribute('aria-pressed', 'true');
  });

  // ── Confluence preselected by default (#1122) ─────────────────────────────
  // The form used to open on Local with an empty picker, so the common case
  // (most articles are authored in Confluence) cost two extra clicks and the
  // rare one cost none.

  describe('default source (#1122)', () => {
    it('opens on Confluence with a space already selected', async () => {
      render(<NewPagePage />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect(screen.getByTestId('article-type-confluence')).toHaveAttribute('aria-pressed', 'true');
      });
      // Alphabetical by name, which is the order GET /api/spaces returns.
      expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('DEV');
      // …and the location picker is live immediately, so the user can see
      // where the page is about to go.
      expect(screen.getByTestId('location-picker-section')).toBeInTheDocument();
    });

    it('preselects the Confluence space the user last created in', async () => {
      localStorage.setItem('compendiq:last-confluence-space', 'OPS');

      render(<NewPagePage />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('OPS');
      });
    });

    // The remembered key is per-browser, not per-user, and a space can be
    // unsynced or a role revoked between visits. Preselecting a space the user
    // cannot reach would put them in front of a picker whose value is not even
    // an option — and a create that 403s.
    it('ignores a remembered space the user can no longer reach', async () => {
      localStorage.setItem('compendiq:last-confluence-space', 'GONE');

      render(<NewPagePage />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('DEV');
      });
    });

    it('records the space after a successful Confluence create', async () => {
      mockCreateMutateAsync.mockResolvedValueOnce({ id: 'new-id', title: 'T', version: 1 });
      render(<NewPagePage />, { wrapper: createWrapper() });
      await waitFor(() => {
        expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('DEV');
      });

      fireEvent.change(screen.getByTestId('space-selector'), { target: { value: 'OPS' } });
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'My Page' } });
      fireEvent.click(screen.getByText('Create Page'));

      await waitFor(() => {
        expect(localStorage.getItem('compendiq:last-confluence-space')).toBe('OPS');
      });
    });

    // Remembering a browsed-to space would make the next visit preselect a
    // space the user never actually used — and if the create failed because
    // they could not write there, it would keep doing so.
    it('does not record the space when the create fails', async () => {
      mockCreateMutateAsync.mockRejectedValueOnce(new Error('Access denied to this space'));
      render(<NewPagePage />, { wrapper: createWrapper() });
      await waitFor(() => {
        expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('DEV');
      });

      fireEvent.change(screen.getByTestId('space-selector'), { target: { value: 'OPS' } });
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'My Page' } });
      fireEvent.click(screen.getByText('Create Page'));

      await waitFor(() => expect(mockCreateMutateAsync).toHaveBeenCalled());
      expect(localStorage.getItem('compendiq:last-confluence-space')).toBeNull();
    });

    it('does not record a local space', async () => {
      mockCreateMutateAsync.mockResolvedValueOnce({ id: 'new-id', title: 'T', version: 1 });
      render(<NewPagePage />, { wrapper: createWrapper() });

      await selectLocalSpace('notes');
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'My Page' } });
      fireEvent.click(screen.getByText('Create Page'));

      await waitFor(() => expect(mockCreateMutateAsync).toHaveBeenCalled());
      expect(localStorage.getItem('compendiq:last-confluence-space')).toBeNull();
    });

    // Confluence unconfigured, or configured but nothing synced yet: there is
    // no Confluence space to preselect, so the form must stay exactly as it
    // was rather than landing on a type with an empty picker.
    // `GET /api/spaces` appends RBAC-assigned-but-unsynced keys with
    // `source: 'confluence'` and `lastSynced: null` (spaces.ts,
    // `unsyncedSelections`), so "nothing synced" does NOT mean "no Confluence
    // space". They are valid create targets — POST /api/pages writes straight
    // to Confluence — but a space the user demonstrably works in is a better
    // guess, so a synced one wins.
    it('prefers a synced Confluence space over an assigned-but-unsynced one', async () => {
      spacesState.confluence = [unsyncedSpace('AAA'), ...DEFAULT_CONFLUENCE_SPACES];

      render(<NewPagePage />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('DEV');
      });
    });

    it('falls back to an unsynced Confluence space when that is all there is', async () => {
      spacesState.confluence = [unsyncedSpace('AAA'), unsyncedSpace('BBB')];

      render(<NewPagePage />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect(screen.getByTestId('article-type-confluence')).toHaveAttribute('aria-pressed', 'true');
      });
      expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('AAA');
    });

    // A remembered space still wins over both — the user chose it.
    it('still honours a remembered space even when it is unsynced', async () => {
      localStorage.setItem('compendiq:last-confluence-space', 'BBB');
      spacesState.confluence = [unsyncedSpace('BBB'), ...DEFAULT_CONFLUENCE_SPACES];

      render(<NewPagePage />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('BBB');
      });
    });

    it('stays on Local when there is no Confluence space', async () => {
      spacesState.confluence = [];

      render(<NewPagePage />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect(screen.getByTestId('article-type-local')).toHaveAttribute('aria-pressed', 'true');
      });
      expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('');
      expect(screen.queryByTestId('location-picker-section')).not.toBeInTheDocument();
    });

    it('leaves the user on Local once they have chosen it', async () => {
      render(<NewPagePage />, { wrapper: createWrapper() });
      await switchToLocal();

      // A late re-render must not drag them back to Confluence.
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'Typing' } });
      await waitFor(() => {
        expect(screen.getByTestId('title-input')).toHaveValue('Typing');
      });
      expect(screen.getByTestId('article-type-local')).toHaveAttribute('aria-pressed', 'true');
      expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('');
    });
  });

  it('shows space selector always visible', () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    // Space selector is always shown regardless of article type
    expect(screen.getByTestId('space-selector')).toBeInTheDocument();
  });

  it('shows space selector when Confluence article type is selected', () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('article-type-confluence'));
    expect(screen.getByTestId('space-selector')).toBeInTheDocument();
  });

  it('shows local space options when Local type is active', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    await switchToLocal();
    const selector = screen.getByTestId('space-selector');
    expect(selector).toContainElement(screen.getByRole('option', { name: 'Default Local Space' }));
    expect(selector).toContainElement(screen.getByRole('option', { name: 'My Notes' }));
  });

  it('shows confluence space options when Confluence type is active', () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('article-type-confluence'));
    const selector = screen.getByTestId('space-selector');
    expect(selector).toContainElement(screen.getByRole('option', { name: 'Development' }));
    expect(selector).toContainElement(screen.getByRole('option', { name: 'Operations' }));
  });

  it('shows location picker when a Confluence space is selected', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });

    // Switch to Confluence mode
    fireEvent.click(screen.getByTestId('article-type-confluence'));

    // Select a space
    const spaceSelect = screen.getByTestId('space-selector');
    fireEvent.change(spaceSelect, { target: { value: 'DEV' } });

    // Location picker section should appear
    await waitFor(() => {
      expect(screen.getByTestId('location-picker-section')).toBeInTheDocument();
    });
  });

  it('does not show location picker when no space is selected', async () => {
    // Reach the no-space state honestly. Clicking the already-pressed
    // Confluence toggle would also clear it, but only because of a bug — see
    // the idempotence test below.
    spacesState.confluence = [];
    render(<NewPagePage />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByTestId('article-type-local')).toHaveAttribute('aria-pressed', 'true');
    });
    expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('');
    expect(screen.queryByTestId('location-picker-section')).not.toBeInTheDocument();
  });

  // Moving the reset out of `useEffect(..., [articleType])` into the click
  // handler dropped an implicit condition: React bails out of
  // `setArticleType(sameValue)`, so the effect never re-ran for a click on the
  // already-pressed button. Without an explicit guard the handler throws away
  // a space and parent the user has already chosen.
  it('clicking the already-active type toggle keeps the selected space', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    await waitFor(() => {
      expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('DEV');
    });
    expect(screen.getByTestId('location-picker-section')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('article-type-confluence'));

    expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('DEV');
    expect(screen.getByTestId('location-picker-section')).toBeInTheDocument();
  });

  it('does not show location picker for local articles until a space is selected', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    // Switching type clears the space, so there is nothing to locate within.
    await switchToLocal();
    expect(screen.queryByTestId('location-picker-section')).not.toBeInTheDocument();
  });

  it('shows location picker for local articles after selecting a local space', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    await selectLocalSpace('__local__');
    await waitFor(() => {
      expect(screen.getByTestId('location-picker-section')).toBeInTheDocument();
    });
  });

  it('shows visibility picker when a local space is selected', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    await selectLocalSpace('__local__');
    await waitFor(() => {
      expect(screen.getByTestId('visibility-picker')).toBeInTheDocument();
    });
  });

  it('does not show visibility picker when a confluence space is selected', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('article-type-confluence'));
    fireEvent.change(screen.getByTestId('space-selector'), { target: { value: 'DEV' } });
    await waitFor(() => {
      expect(screen.queryByTestId('visibility-picker')).not.toBeInTheDocument();
    });
  });

  it('switching article type resets spaceKey (location picker disappears)', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });

    // Select a local space
    await selectLocalSpace('__local__');
    await waitFor(() => {
      expect(screen.getByTestId('location-picker-section')).toBeInTheDocument();
    });

    // Switch to confluence — spaceKey should reset
    fireEvent.click(screen.getByTestId('article-type-confluence'));
    await waitFor(() => {
      expect(screen.queryByTestId('location-picker-section')).not.toBeInTheDocument();
    });
  });

  it('create button is disabled when no space selected', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    // A space is preselected on open (#1122), so reach the no-space state the
    // way a user does: switch type, which clears it.
    await switchToLocal();
    fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'My Page' } });
    const createBtn = screen.getByText('Create Page');
    expect(createBtn.closest('button')).toBeDisabled();
  });

  it('create button is enabled after title and space are both set', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'My Page' } });
    await selectLocalSpace('__local__');
    await waitFor(() => {
      const createBtn = screen.getByText('Create Page');
      expect(createBtn.closest('button')).not.toBeDisabled();
    });
  });

  it('disables Create Page button when title is empty', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    await waitFor(() => {
      expect((screen.getByTestId('space-selector') as HTMLSelectElement).value).toBe('DEV');
    });
    const createBtn = screen.getByText('Create Page').closest('button')!;
    expect(createBtn).toBeDisabled();
  });

  it('enables Create Page button when title and space are present', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'My Page' } });
    await selectLocalSpace('__local__');
    await waitFor(() => {
      expect(screen.getByText('Create Page').closest('button')).not.toBeDisabled();
    });
  });

  it('renders starter action buttons when the page is empty', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    expect(screen.getByTestId('new-page-starter-zone')).toBeInTheDocument();
    expect(screen.getByTestId('starter-template-btn')).toBeInTheDocument();
    expect(screen.getByTestId('starter-import-btn')).toBeInTheDocument();
    expect(screen.getByTestId('starter-notion-btn')).toBeInTheDocument();
    expect(screen.getByTestId('starter-ai-btn')).toBeInTheDocument();
  });

  it('opens the Notion import wizard from the starter without touching Markdown import', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    expect(screen.queryByTestId('notion-import-dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('starter-notion-btn'));
    expect(await screen.findByTestId('notion-import-dialog')).toBeInTheDocument();
    expect(mockImportMutateAsync).not.toHaveBeenCalled();
    expect(mockCreateMutateAsync).not.toHaveBeenCalled();
  });

  it('opens AI assistant create modal from starter button', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    expect(screen.queryByTestId('new-page-ai-btn')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('starter-ai-btn'));
    expect(await screen.findByTestId('ai-draft-modal')).toBeInTheDocument();
    expect(screen.getByTestId('skill-spec')).toBeInTheDocument();
    expect(screen.getByTestId('skill-guide')).toBeInTheDocument();
    expect(screen.getByTestId('skill-notes')).toBeInTheDocument();
    expect(screen.getByTestId('skill-postmortem')).toBeInTheDocument();
  });

  it('generates a draft using AI assistant create modal via authenticated SSE', async () => {
    useAuthStore.setState({ accessToken: 'test-jwt-token' });
    const encoder = new TextEncoder();
    const sseBody = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"content":"# Distributed Cache Service\\n\\n## Overview\\n\\nReal AI draft."}\n\n'
            + 'data: {"done":true}\n\n',
          ),
        );
        controller.close();
      },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );

    render(<NewPagePage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('starter-ai-btn'));
    expect(await screen.findByTestId('ai-draft-modal')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('skill-spec'));
    fireEvent.change(screen.getByTestId('ai-prompt-input'), { target: { value: 'Distributed Cache Service' } });
    fireEvent.click(screen.getByTestId('ai-generate-submit-btn'));

    await waitFor(() => {
      expect(screen.queryByTestId('ai-draft-modal')).not.toBeInTheDocument();
      expect(mockSetContent).toHaveBeenCalled();
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/llm/generate',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-jwt-token',
        }),
      }),
    );
    fetchSpy.mockRestore();
  });

  it('shows an inline error and keeps the modal open when AI draft generation fails', async () => {
    useAuthStore.setState({ accessToken: 'test-jwt-token' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'LLM provider unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    render(<NewPagePage />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByTestId('starter-ai-btn'));
    expect(await screen.findByTestId('ai-draft-modal')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('ai-prompt-input'), { target: { value: 'My custom prompt' } });
    fireEvent.click(screen.getByTestId('ai-generate-submit-btn'));

    const alert = await screen.findByTestId('ai-draft-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('LLM provider unavailable');
    expect(screen.getByTestId('ai-draft-modal')).toBeInTheDocument();
    expect(screen.getByTestId('ai-prompt-input')).toHaveValue('My custom prompt');
    expect(mockSetContent).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });


  it('submit uses the selected local spaceKey (not hardcoded __local__)', async () => {
    mockCreateMutateAsync.mockResolvedValueOnce({ id: 'new-page-id', title: 'My Notes Page', version: 1 });

    render(<NewPagePage />, { wrapper: createWrapper() });

    // Select the "My Notes" local space
    await selectLocalSpace('notes');
    fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'My Notes Page' } });

    fireEvent.click(screen.getByText('Create Page'));

    await waitFor(() => {
      expect(mockCreateMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          spaceKey: 'notes',
          title: 'My Notes Page',
        }),
      );
    });
  });

  it('creates a page with parentId when location is selected', async () => {
    mockCreateMutateAsync.mockResolvedValueOnce({ id: 'new-page-id', title: 'Child', version: 1 });

    render(<NewPagePage />, { wrapper: createWrapper() });

    // Switch to Confluence mode and select space
    fireEvent.click(screen.getByTestId('article-type-confluence'));
    fireEvent.change(screen.getByTestId('space-selector'), { target: { value: 'DEV' } });

    // Wait for location picker
    await waitFor(() => {
      expect(screen.getByTestId('location-picker-section')).toBeInTheDocument();
    });

    // Open the location picker
    fireEvent.click(screen.getByLabelText('Select page location'));

    // Wait for tree to render
    await waitFor(() => {
      expect(screen.getByText('Getting Started')).toBeInTheDocument();
    });

    // Select "Getting Started" as parent
    fireEvent.click(screen.getByText('Getting Started'));
    fireEvent.click(screen.getByText('Confirm'));

    // Fill in title
    fireEvent.change(screen.getByPlaceholderText('Untitled page'), { target: { value: 'Child Page' } });

    // Add editor content
    fireEvent.change(screen.getByTestId('mock-editor'), { target: { value: '<p>Content</p>' } });

    // Create the page
    fireEvent.click(screen.getByText('Create Page'));

    await waitFor(() => {
      expect(mockCreateMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          spaceKey: 'DEV',
          title: 'Child Page',
          parentId: 'page-1',
        }),
      );
    });
  });

  it('resets parentId when space changes', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });

    // Switch to Confluence
    fireEvent.click(screen.getByTestId('article-type-confluence'));

    // Select DEV space
    fireEvent.change(screen.getByTestId('space-selector'), { target: { value: 'DEV' } });

    await waitFor(() => {
      expect(screen.getByTestId('location-picker-section')).toBeInTheDocument();
    });

    // Open picker, select a parent
    fireEvent.click(screen.getByLabelText('Select page location'));
    await waitFor(() => {
      expect(screen.getByText('Getting Started')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('Getting Started'));
    fireEvent.click(screen.getByText('Confirm'));

    // Now change the space
    fireEvent.change(screen.getByTestId('space-selector'), { target: { value: 'OPS' } });

    // The breadcrumb should reset to Root level
    await waitFor(() => {
      expect(screen.getByText('Root')).toBeInTheDocument();
    });
  });

  describe('template gallery', () => {
    it('inserts the selected template into the live editor via setContent', async () => {
      templatesState.items.push({ id: 1, title: 'Meeting Notes', category: 'General' });
      mockUseTemplateMutateAsync.mockResolvedValueOnce({ bodyJson: null, bodyHtml: '<p>Template body</p>' });

      render(<NewPagePage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByTestId('use-template-btn'));
      fireEvent.click(screen.getByText('Meeting Notes'));

      // The template HTML must reach the TipTap editor itself — bodyHtml state
      // alone is invisible (Editor mounts with content="") and gets overwritten
      // by the first keystroke's onUpdate.
      await waitFor(() => {
        expect(mockSetContent).toHaveBeenCalledWith('<p>Template body</p>', { emitUpdate: true });
      });
      expect(screen.queryByTestId('template-gallery-modal')).not.toBeInTheDocument();
    });

    it('exposes the template gallery with role="dialog" for assistive tech', async () => {
      templatesState.items.push({ id: 1, title: 'Meeting Notes', category: 'General' });

      render(<NewPagePage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByTestId('use-template-btn'));

      expect(await screen.findByRole('dialog')).toBeInTheDocument();
    });

    it('closes the template gallery on Escape', async () => {
      templatesState.items.push({ id: 1, title: 'Meeting Notes', category: 'General' });

      render(<NewPagePage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByTestId('use-template-btn'));

      const dialog = await screen.findByRole('dialog');
      fireEvent.keyDown(dialog, { key: 'Escape' });

      await waitFor(() => {
        expect(screen.queryByTestId('template-gallery-modal')).not.toBeInTheDocument();
      });
    });

    it('includes the applied template content in the create payload', async () => {
      templatesState.items.push({ id: 1, title: 'Meeting Notes', category: null });
      mockUseTemplateMutateAsync.mockResolvedValueOnce({ bodyJson: null, bodyHtml: '<p>Template body</p>' });
      mockCreateMutateAsync.mockResolvedValueOnce({ id: 'new-page-id', title: 'From Template', version: 1 });

      render(<NewPagePage />, { wrapper: createWrapper() });

      fireEvent.click(screen.getByTestId('use-template-btn'));
      fireEvent.click(screen.getByText('Meeting Notes'));
      await waitFor(() => {
        expect(screen.queryByTestId('template-gallery-modal')).not.toBeInTheDocument();
      });

      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'From Template' } });
      await selectLocalSpace('__local__');
      fireEvent.click(screen.getByText('Create Page'));

      await waitFor(() => {
        expect(mockCreateMutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ bodyHtml: '<p>Template body</p>' }),
        );
      });
    });

    it('groups templates into Shared and Mine and shows icon plus description', async () => {
      templatesState.items.push(
        { id: 1, title: 'Meeting Notes', category: 'meetings', isGlobal: true, description: 'Agenda and decisions', icon: '📅' },
        { id: 2, title: 'My standup', category: 'notes', isGlobal: false, description: 'Personal daily notes', icon: '✅' },
      );

      render(<NewPagePage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByTestId('use-template-btn'));

      expect(await screen.findByText('Shared templates')).toBeInTheDocument();
      expect(screen.getByText('My templates')).toBeInTheDocument();
      expect(screen.getByText('Agenda and decisions')).toBeInTheDocument();
      expect(screen.getByText('Personal daily notes')).toBeInTheDocument();
      expect(screen.getByText('📅')).toBeInTheDocument();
      expect(screen.getByText('✅')).toBeInTheDocument();
      expect(screen.getByText('Shared')).toBeInTheDocument();
      expect(screen.getByText('Mine')).toBeInTheDocument();
    });

    it('offers Save current as template when the live editor body is non-empty', async () => {
      mockCreateTemplateMutateAsync.mockResolvedValueOnce({ id: 9, title: 'From editor' });
      render(<NewPagePage />, { wrapper: createWrapper() });

      fireEvent.change(screen.getByTestId('mock-editor'), { target: { value: '<p>Live body</p>' } });
      fireEvent.click(screen.getByTestId('use-template-btn'));

      fireEvent.click(await screen.findByTestId('save-current-as-template-btn'));
      fireEvent.change(screen.getByTestId('save-template-title-input'), { target: { value: 'From editor' } });
      fireEvent.click(screen.getByTestId('save-template-submit-btn'));

      await waitFor(() => {
        expect(mockCreateTemplateMutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({
            title: 'From editor',
            bodyHtml: '<p>Live body</p>',
            bodyJson: expect.any(String),
          }),
        );
      });
    });

    it('hides Save current as template when the editor is empty', async () => {
      render(<NewPagePage />, { wrapper: createWrapper() });
      fireEvent.click(screen.getByTestId('use-template-btn'));
      expect(await screen.findByTestId('template-gallery-modal')).toBeInTheDocument();
      expect(screen.queryByTestId('save-current-as-template-btn')).not.toBeInTheDocument();
    });

    it('prefills template title from current page title when saving current as template', async () => {
      render(<NewPagePage />, { wrapper: createWrapper() });

      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'My Incident Postmortem' } });
      fireEvent.change(screen.getByTestId('mock-editor'), { target: { value: '<p>Some notes</p>' } });
      fireEvent.click(screen.getByTestId('use-template-btn'));

      fireEvent.click(await screen.findByTestId('save-current-as-template-btn'));
      const titleInput = screen.getByTestId('save-template-title-input') as HTMLInputElement;
      expect(titleInput.value).toBe('My Incident Postmortem');
    });
  });

  it('keeps Cancel and the identity row in the sticky header', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    const sticky = await screen.findByTestId('new-page-sticky-header');
    expect(sticky).toContainElement(screen.getByTestId('cancel-new-page-btn'));
    expect(sticky).toContainElement(screen.getByTestId('article-type-toggle'));
    expect(sticky).toContainElement(screen.getByTestId('space-selector'));
    expect(sticky).not.toContainElement(screen.getByTestId('title-input'));
  });

  it('Cancel leaves the create form without creating', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    fireEvent.click(await screen.findByTestId('cancel-new-page-btn'));
    expect(mockNavigate).toHaveBeenCalledWith('/pages');
    expect(mockCreateMutateAsync).not.toHaveBeenCalled();
  });

  it('renders template and import actions as compact icon buttons beside tag popover', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });
    const templateBtn = await screen.findByTestId('use-template-btn');
    const importBtn = await screen.findByTestId('import-markdown-btn');
    const tagTrigger = await screen.findByTestId('tag-popover-trigger');

    expect(templateBtn).toHaveClass('nm-icon-button');
    expect(importBtn).toHaveClass('nm-icon-button');
    expect(tagTrigger).toHaveClass('nm-icon-button');
  });

  it('applies draft content and title when compendiq:apply-draft event is dispatched', async () => {
    render(<NewPagePage />, { wrapper: createWrapper() });

    window.dispatchEvent(
      new CustomEvent('compendiq:apply-draft', {
        detail: {
          markdown: '# Architecture Spec\n\nContent here',
          html: '<h1>Architecture Spec</h1><p>Content here</p>',
          title: 'Architecture Spec',
        },
      }),
    );

    await waitFor(() => {
      expect(mockSetContent).toHaveBeenCalledWith('<h1>Architecture Spec</h1><p>Content here</p>', { emitUpdate: true });
      expect(screen.getByTestId('title-input')).toHaveValue('Architecture Spec');
    });
  });

  // ── Interrupted-create recovery (#1747) ───────────────────────────────────
  // The editor autosaves the body under `new-page`; this page keeps title,
  // space and parent under `new-page:meta`. Both are per-account drafts, so
  // every seed and every read here goes through editor-drafts, never a
  // hand-built storage key.
  describe('interrupted-create recovery (#1747)', () => {
    const ACCOUNT_A = { id: '11111111-1111-4111-8111-111111111111', username: 'author_a', role: 'user' as const };
    const ACCOUNT_B = { id: '22222222-2222-4222-8222-222222222222', username: 'reader_b', role: 'user' as const };
    const BODY_KEY = 'new-page';
    const META_KEY = 'new-page:meta';
    const AUTO_SAVE_DELAY_MS = 2000;
    const AC1_META = JSON.stringify({ title: 'NEW DRAFT TITLE', spaceKey: 'LOCAL', parentId: null });
    const OLD_META = JSON.stringify({ title: 'OLD TITLE', spaceKey: 'OPS', parentId: 'page-2' });

    function signIn(user: typeof ACCOUNT_A) {
      act(() => useAuthStore.getState().setAuth(`jwt-${user.id}`, user));
    }

    function writeDraftAs(user: typeof ACCOUNT_A, key: string, value: string) {
      signIn(user);
      const pending = beginDraftEdit(key);
      if (!pending) throw new Error('expected a signed-in draft scope');
      persistDraft(pending, () => value);
    }

    function readMeta(): unknown {
      const raw = readDraft(META_KEY);
      return raw === null ? null : JSON.parse(raw);
    }

    function storedValuesContaining(text: string): string[] {
      const hits: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && localStorage.getItem(key)?.includes(text)) hits.push(key);
      }
      return hits;
    }

    async function advancePastAutosave() {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY_MS + 500);
      });
    }

    function restoreOffer() {
      return screen.findByRole('dialog', { name: 'Restore draft?' });
    }

    async function confirmRestore() {
      fireEvent.click(within(await restoreOffer()).getByTestId('confirm-dialog-confirm'));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    }

    async function startBlank() {
      fireEvent.click(within(await restoreOffer()).getByTestId('confirm-dialog-cancel'));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    }

    async function settledOnPreselection() {
      await waitFor(() => expect(screen.getByTestId('space-selector')).toHaveValue('DEV'));
    }

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      mockCreateMutateAsync.mockReset();
      localSpacesState.items = [...DEFAULT_LOCAL_SPACES, LOCAL_SPACE];
    });

    afterEach(() => {
      vi.useRealTimers();
      act(() => useAuthStore.getState().clearAuth());
    });

    it('offers the stored draft and restores title, body, LOCAL space and type; a late Confluence preselection does not move it', async () => {
      spacesState.confluence = undefined;
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p>NEW DRAFT BODY</p>');
      writeDraftAs(ACCOUNT_A, META_KEY, AC1_META);
      const { rerender } = render(<NewPagePage />, { wrapper: createWrapper() });

      const dialog = await restoreOffer();
      expect(within(dialog).getByTestId('confirm-dialog-confirm')).toHaveTextContent('Restore draft');
      expect(within(dialog).getByTestId('confirm-dialog-confirm')).toHaveClass('nm-button-primary');
      expect(within(dialog).getByTestId('confirm-dialog-cancel')).toHaveTextContent('Start blank');
      await confirmRestore();

      expect(screen.getByTestId('title-input')).toHaveValue('NEW DRAFT TITLE');
      expect(editorHtml.current).toBe('<p>NEW DRAFT BODY</p>');
      expect(screen.getByTestId('space-selector')).toHaveValue('LOCAL');
      expect(screen.getByTestId('article-type-local')).toHaveAttribute('aria-pressed', 'true');

      // GET /api/spaces answers only now: the #1122 preselection must stay out.
      spacesState.confluence = [...DEFAULT_CONFLUENCE_SPACES];
      rerender(<NewPagePage />);
      await act(async () => {});
      expect(screen.getByTestId('space-selector')).toHaveValue('LOCAL');
      expect(screen.getByTestId('article-type-local')).toHaveAttribute('aria-pressed', 'true');
    });

    it('applies a restored space and parent once the spaces query answers, and creates there', async () => {
      spacesState.confluence = undefined;
      writeDraftAs(ACCOUNT_A, META_KEY, JSON.stringify({ title: 'Ops runbook', spaceKey: 'OPS', parentId: 'page-2' }));
      mockCreateMutateAsync.mockResolvedValueOnce({ id: 'created-1', title: 'Ops runbook', version: 1 });
      const { rerender } = render(<NewPagePage />, { wrapper: createWrapper() });

      await confirmRestore();
      expect(screen.getByTestId('title-input')).toHaveValue('Ops runbook');
      expect(screen.getByTestId('space-selector')).toHaveValue('');

      spacesState.confluence = [...DEFAULT_CONFLUENCE_SPACES];
      rerender(<NewPagePage />);
      // The preselection would have picked DEV; the restored OPS wins.
      await waitFor(() => expect(screen.getByTestId('space-selector')).toHaveValue('OPS'));
      expect(screen.getByTestId('article-type-confluence')).toHaveAttribute('aria-pressed', 'true');

      fireEvent.click(screen.getByTestId('create-page-button'));
      await waitFor(() => expect(mockCreateMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({ spaceKey: 'OPS', parentId: 'page-2', title: 'Ops runbook' }),
      ));
    });

    it.each([
      ['Start blank', () => fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))],
      ['Escape', () => fireEvent.keyDown(screen.getByTestId('confirm-dialog'), { key: 'Escape' })],
    ])('%s starts an empty form and leaves both stored keys unchanged', async (_label, decline) => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p>NEW DRAFT BODY</p>');
      writeDraftAs(ACCOUNT_A, META_KEY, AC1_META);
      render(<NewPagePage />, { wrapper: createWrapper() });

      await restoreOffer();
      decline();
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

      expect(screen.getByTestId('title-input')).toHaveValue('');
      expect(mockSetContent).not.toHaveBeenCalled();
      expect(editorHtml.current).toBe('');
      // An empty form is a fresh visit: the #1122 preselection still applies.
      expect(screen.getByTestId('space-selector')).toHaveValue('DEV');
      await advancePastAutosave();
      expect(readDraft(BODY_KEY)).toBe('<p>NEW DRAFT BODY</p>');
      expect(readDraft(META_KEY)).toBe(AC1_META);

      fireEvent.click(screen.getByTestId('cancel-new-page-btn'));
      expect(mockNavigate).toHaveBeenCalledWith('/pages');
      expect(readDraft(META_KEY)).toBe(AC1_META);
    });

    it.each([
      ['nothing stored', [] as [string, string][]],
      ['an empty-paragraph body', [[BODY_KEY, '<p></p>']] as [string, string][]],
      ['an empty body and a blank-titled meta', [
        [BODY_KEY, ''],
        [META_KEY, JSON.stringify({ title: '   ', spaceKey: 'OPS', parentId: null })],
      ] as [string, string][]],
    ])('opens no restore offer with %s', async (_label, entries) => {
      for (const [key, value] of entries) writeDraftAs(ACCOUNT_A, key, value);
      signIn(ACCOUNT_A);
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('writes new-page:meta as exactly {title, spaceKey, parentId} within the debounce after title, space and parent edits', async () => {
      signIn(ACCOUNT_A);
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();

      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'Draft title' } });
      expect(readDraft(META_KEY)).toBeNull();
      await advancePastAutosave();
      const raw = readDraft(META_KEY);
      expect(raw === null ? null : Object.keys(JSON.parse(raw))).toEqual(['title', 'spaceKey', 'parentId']);
      expect(readMeta()).toEqual({ title: 'Draft title', spaceKey: 'DEV', parentId: null });

      fireEvent.change(screen.getByTestId('space-selector'), { target: { value: 'OPS' } });
      await advancePastAutosave();
      expect(readMeta()).toEqual({ title: 'Draft title', spaceKey: 'OPS', parentId: null });

      fireEvent.click(screen.getByLabelText('Select page location'));
      fireEvent.click(await screen.findByText('Getting Started'));
      fireEvent.click(screen.getByText('Confirm'));
      await advancePastAutosave();
      expect(readMeta()).toEqual({ title: 'Draft title', spaceKey: 'OPS', parentId: 'page-1' });
    });

    it('flushes a pending meta write when the page unmounts inside the debounce window', async () => {
      signIn(ACCOUNT_A);
      const { unmount } = render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'Leaving quickly' } });
      expect(readDraft(META_KEY)).toBeNull();
      unmount();
      expect(readMeta()).toEqual({ title: 'Leaving quickly', spaceKey: 'DEV', parentId: null });
    });

    it('skips a meta write with a blank title, no space and no parent', async () => {
      signIn(ACCOUNT_A);
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      fireEvent.click(screen.getByTestId('article-type-local'));
      expect(screen.getByTestId('space-selector')).toHaveValue('');
      await advancePastAutosave();
      expect(readDraft(META_KEY)).toBeNull();
    });

    it.each([
      { link: { localPageId: 42 }, target: '/pages/42' },
      { link: {}, target: '/' },
      { link: { localPageId: 0 }, target: '/' },
      { link: { localPageId: 2147483648 }, target: '/' },
      { link: { localPageId: 'not-a-key' }, target: '/' },
    ])('opens $target on Confluence success with $link and clears both drafts without resubmitting', async ({ link, target }) => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p></p>');
      writeDraftAs(ACCOUNT_A, META_KEY, JSON.stringify({ title: '', spaceKey: 'OPS', parentId: null }));
      mockCreateMutateAsync.mockResolvedValueOnce({ source: 'confluence', id: '91892189', title: 'Created page', version: 1, ...link });
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();

      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'Created page' } });
      fireEvent.click(screen.getByTestId('create-page-button'));
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith(target));
      expect(mockCreateMutateAsync).toHaveBeenCalledTimes(1);
      expect(mockToastSuccess).toHaveBeenCalledWith('Page created');
      expect(mockToastError).not.toHaveBeenCalled();
      expect(readDraft(BODY_KEY)).toBeNull();
      expect(readDraft(META_KEY)).toBeNull();
      await advancePastAutosave();
      expect(readDraft(BODY_KEY)).toBeNull();
      expect(readDraft(META_KEY)).toBeNull();
    });

    it('a failed create leaves both keys intact; the retry that succeeds removes them', async () => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p>NEW DRAFT BODY</p>');
      writeDraftAs(ACCOUNT_A, META_KEY, AC1_META);
      mockCreateMutateAsync
        .mockRejectedValueOnce(new Error('Access denied to this space'))
        .mockResolvedValueOnce({ source: 'standalone', id: 73, title: 'NEW DRAFT TITLE', version: 1 });
      render(<NewPagePage />, { wrapper: createWrapper() });
      await confirmRestore();

      fireEvent.click(screen.getByTestId('create-page-button'));
      await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('Access denied to this space'));
      expect(readDraft(BODY_KEY)).toBe('<p>NEW DRAFT BODY</p>');
      expect(readDraft(META_KEY)).toBe(AC1_META);
      expect(mockNavigate).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('create-page-button'));
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/pages/73'));
      expect(readDraft(BODY_KEY)).toBeNull();
      expect(readDraft(META_KEY)).toBeNull();
    });

    it.each([
      ['a typed title', () => fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'Half-written' } })],
      ['an edited body', () => fireEvent.change(screen.getByTestId('mock-editor'), { target: { value: '<p>Some text</p>' } })],
      ['a chosen space', () => fireEvent.change(screen.getByTestId('space-selector'), { target: { value: 'OPS' } })],
    ])('Cancel on a form with %s asks "Discard changes?" first', async (_label, dirty) => {
      signIn(ACCOUNT_A);
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      dirty();
      fireEvent.click(screen.getByTestId('cancel-new-page-btn'));
      const dialog = await screen.findByRole('dialog', { name: 'Discard changes?' });
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(within(dialog).getByTestId('confirm-dialog-confirm')).toHaveClass('nm-button-destructive');
      expect(within(dialog).getByTestId('confirm-dialog-cancel')).toHaveTextContent('Keep editing');
    });

    it('"Keep editing" keeps the form and keys; "Discard changes" removes both keys and leaves', async () => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p></p>');
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'Half-written' } });

      fireEvent.click(screen.getByTestId('cancel-new-page-btn'));
      fireEvent.click(within(await screen.findByRole('dialog', { name: 'Discard changes?' })).getByTestId('confirm-dialog-cancel'));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(screen.getByTestId('title-input')).toHaveValue('Half-written');
      expect(mockNavigate).not.toHaveBeenCalled();
      await advancePastAutosave();
      expect(readMeta()).toEqual({ title: 'Half-written', spaceKey: 'DEV', parentId: null });
      expect(readDraft(BODY_KEY)).not.toBeNull();

      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'Half-written, more' } });
      fireEvent.click(screen.getByTestId('cancel-new-page-btn'));
      fireEvent.click(within(await screen.findByRole('dialog', { name: 'Discard changes?' })).getByTestId('confirm-dialog-confirm'));
      expect(mockNavigate).toHaveBeenCalledWith('/pages');
      expect(readDraft(BODY_KEY)).toBeNull();
      expect(readDraft(META_KEY)).toBeNull();
      await advancePastAutosave();
      expect(readDraft(META_KEY)).toBeNull();
    });

    it('Cancel on a clean form (preselected space only) leaves at once', async () => {
      signIn(ACCOUNT_A);
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      fireEvent.click(screen.getByTestId('cancel-new-page-btn'));
      expect(mockNavigate).toHaveBeenCalledWith('/pages');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it("does not offer account A's draft to account B, and B's edits stay in B's scope", async () => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p>NEW DRAFT BODY</p>');
      writeDraftAs(ACCOUNT_A, META_KEY, AC1_META);
      signIn(ACCOUNT_B);
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.getByTestId('title-input')).toHaveValue('');

      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'B title' } });
      await advancePastAutosave();
      expect(readMeta()).toEqual({ title: 'B title', spaceKey: 'DEV', parentId: null });
      signIn(ACCOUNT_A);
      expect(readDraft(META_KEY)).toBe(AC1_META);
      expect(readDraft(BODY_KEY)).toBe('<p>NEW DRAFT BODY</p>');
    });

    it("explicit sign-out removes both of A's keys and drops A's pending meta write", async () => {
      signIn(ACCOUNT_A);
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'A secret title SO42' } });
      await advancePastAutosave();
      // Stands in for the editor's own body autosave (the Editor is mocked here).
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p>A secret body SO42</p>');
      expect(readMeta()).toEqual({ title: 'A secret title SO42', spaceKey: 'DEV', parentId: null });

      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'A secret title SO42 more' } });
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 204 }));
      await act(async () => { await logoutApi(); });
      // Still mounted, like another tab: its debounced write must not land.
      await advancePastAutosave();
      expect(storedValuesContaining('SO42')).toEqual([]);
      signIn(ACCOUNT_A);
      expect(readDraft(BODY_KEY)).toBeNull();
      expect(readDraft(META_KEY)).toBeNull();
    });

    it('restores title and body but leaves the location unset for a space that no longer exists', async () => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p>NEW DRAFT BODY</p>');
      writeDraftAs(ACCOUNT_A, META_KEY, JSON.stringify({ title: 'NEW DRAFT TITLE', spaceKey: 'GONE', parentId: 'page-9' }));
      const { rerender } = render(<NewPagePage />, { wrapper: createWrapper() });
      await confirmRestore();
      expect(screen.getByTestId('title-input')).toHaveValue('NEW DRAFT TITLE');
      expect(editorHtml.current).toBe('<p>NEW DRAFT BODY</p>');
      await waitFor(() => expect(screen.getByTestId('space-selector')).toHaveValue(''));
      expect(screen.queryByTestId('location-picker-section')).not.toBeInTheDocument();
      rerender(<NewPagePage />);
      await act(async () => {});
      expect(screen.getByTestId('space-selector')).toHaveValue('');
    });

    it.each([
      ['not JSON', '{"title": "unterminated'],
      ['no title', JSON.stringify({ spaceKey: 'DEV', parentId: null })],
      ['a non-string title', JSON.stringify({ title: 42, spaceKey: 'DEV', parentId: null })],
      ['a JSON array', '["NEW DRAFT TITLE"]'],
      ['JSON null', 'null'],
    ])('treats a meta value with %s as absent: no offer, no crash', async (_label, raw) => {
      writeDraftAs(ACCOUNT_A, META_KEY, raw);
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.getByTestId('title-input')).toHaveValue('');
    });

    it('restores only the body when the stored meta is malformed', async () => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p>NEW DRAFT BODY</p>');
      writeDraftAs(ACCOUNT_A, META_KEY, '{oops');
      render(<NewPagePage />, { wrapper: createWrapper() });
      await confirmRestore();
      expect(editorHtml.current).toBe('<p>NEW DRAFT BODY</p>');
      expect(screen.getByTestId('title-input')).toHaveValue('');
      await settledOnPreselection();
    });

    it('ignores unknown meta fields instead of treating the draft as malformed', async () => {
      writeDraftAs(ACCOUNT_A, META_KEY, JSON.stringify({ title: 'Kept title', spaceKey: 'OPS', parentId: null, icon: 'x', schema: 2 }));
      render(<NewPagePage />, { wrapper: createWrapper() });
      await confirmRestore();
      expect(screen.getByTestId('title-input')).toHaveValue('Kept title');
      await waitFor(() => expect(screen.getByTestId('space-selector')).toHaveValue('OPS'));
    });

    it('registers no beforeunload listener while the form is dirty', async () => {
      signIn(ACCOUNT_A);
      const addListener = vi.spyOn(window, 'addEventListener');
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'Dirty' } });
      fireEvent.change(screen.getByTestId('space-selector'), { target: { value: 'OPS' } });
      expect(addListener.mock.calls.filter(([type]) => type === 'beforeunload')).toEqual([]);
    });

    // Never a mixed draft: once the page starts a new draft over stored keys,
    // its first edit rewrites both of them together.
    it('after Start blank, the first body edit rewrites both keys as the new draft', async () => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p>OLD BODY</p>');
      writeDraftAs(ACCOUNT_A, META_KEY, OLD_META);
      const { unmount } = render(<NewPagePage />, { wrapper: createWrapper() });
      await startBlank();
      expect(readDraft(BODY_KEY)).toBe('<p>OLD BODY</p>');
      expect(readDraft(META_KEY)).toBe(OLD_META);

      fireEvent.change(screen.getByTestId('mock-editor'), { target: { value: '<p>NEW BODY</p>' } });
      await advancePastAutosave();
      expect(readMeta()).toEqual({ title: '', spaceKey: 'DEV', parentId: null });
      expect(readDraft(BODY_KEY)).toBe('<p>NEW BODY</p>');
      expect(storedValuesContaining('OLD TITLE')).toEqual([]);
      expect(storedValuesContaining('OLD BODY')).toEqual([]);

      unmount();
      editorHtml.current = '';
      render(<NewPagePage />, { wrapper: createWrapper() });
      await confirmRestore();
      expect(screen.getByTestId('title-input')).toHaveValue('');
      expect(editorHtml.current).toBe('<p>NEW BODY</p>');
      await settledOnPreselection();
    });

    it('after Start blank, the first title edit rewrites both keys as the new draft', async () => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p>OLD BODY</p>');
      writeDraftAs(ACCOUNT_A, META_KEY, OLD_META);
      render(<NewPagePage />, { wrapper: createWrapper() });
      await restoreOffer();
      fireEvent.keyDown(screen.getByTestId('confirm-dialog'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'NEW TITLE' } });
      await advancePastAutosave();
      expect(readMeta()).toEqual({ title: 'NEW TITLE', spaceKey: 'DEV', parentId: null });
      expect(readDraft(BODY_KEY)).not.toBeNull();
      expect(storedValuesContaining('OLD TITLE')).toEqual([]);
      expect(storedValuesContaining('OLD BODY')).toEqual([]);
    });

    it('an unoffered stored draft is superseded by the first edit', async () => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p></p>');
      writeDraftAs(ACCOUNT_A, META_KEY, JSON.stringify({ title: '', spaceKey: 'OPS', parentId: 'page-2' }));
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      fireEvent.change(screen.getByTestId('mock-editor'), { target: { value: '<p>NEW BODY</p>' } });
      await advancePastAutosave();
      expect(readMeta()).toEqual({ title: '', spaceKey: 'DEV', parentId: null });
      expect(readDraft(BODY_KEY)).toBe('<p>NEW BODY</p>');
    });

    it('erasing the form back to blank writes the cleared meta instead of keeping the stale title', async () => {
      signIn(ACCOUNT_A);
      const { unmount } = render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'Temp title' } });
      await advancePastAutosave();
      expect(readMeta()).toEqual({ title: 'Temp title', spaceKey: 'DEV', parentId: null });

      fireEvent.click(screen.getByTestId('article-type-local'));
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: '' } });
      await advancePastAutosave();
      expect(readMeta()).toEqual({ title: '', spaceKey: '', parentId: null });

      unmount();
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('leaving inside the debounce window after Start blank still rewrites both keys', async () => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p>OLD BODY</p>');
      writeDraftAs(ACCOUNT_A, META_KEY, OLD_META);
      const { unmount } = render(<NewPagePage />, { wrapper: createWrapper() });
      await startBlank();
      fireEvent.change(screen.getByTestId('mock-editor'), { target: { value: '<p>NEW BODY</p>' } });
      unmount();
      expect(readMeta()).toEqual({ title: '', spaceKey: 'DEV', parentId: null });
      expect(readDraft(BODY_KEY)).toBe('<p>NEW BODY</p>');
    });

    // Timing: the meta write is a trailing 2000 ms debounce, and the pair
    // write over a stored draft keeps its first-edit deadline so the editor's
    // own body write can never land before it (review r1 F1).
    it('waits the full 2000 ms debounce for a meta write and restarts it on each edit', async () => {
      signIn(ACCOUNT_A);
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'One' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(1800); });
      expect(readDraft(META_KEY)).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(readMeta()).toEqual({ title: 'One', spaceKey: 'DEV', parentId: null });

      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'Two' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'Three' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(readMeta()).toEqual({ title: 'One', spaceKey: 'DEV', parentId: null });
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      expect(readMeta()).toEqual({ title: 'Three', spaceKey: 'DEV', parentId: null });
    });

    it('keeps the pair write at its first-edit deadline after Start blank; later edits do not push it back', async () => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p>OLD BODY</p>');
      writeDraftAs(ACCOUNT_A, META_KEY, OLD_META);
      render(<NewPagePage />, { wrapper: createWrapper() });
      await startBlank();
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'N1' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'N2' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(readDraft(META_KEY)).toBe(OLD_META);
      expect(readDraft(BODY_KEY)).toBe('<p>OLD BODY</p>');
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(readMeta()).toEqual({ title: 'N2', spaceKey: 'DEV', parentId: null });
      expect(readDraft(BODY_KEY)).toBe(''); // the live (mocked) editor body
    });

    // Dialog accessibility specific to this page (review r1 F3).
    it.each([
      ['Restore draft', 'confirm-dialog-confirm'],
      ['Start blank', 'confirm-dialog-cancel'],
    ])('Restore draft? is named and described, starts on Start blank and returns focus to the title after %s', async (_label, testId) => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p>NEW DRAFT BODY</p>');
      writeDraftAs(ACCOUNT_A, META_KEY, AC1_META);
      render(<NewPagePage />, { wrapper: createWrapper() });
      const dialog = await screen.findByRole('dialog', { name: 'Restore draft?', description: /unsaved draft of a new page/ });
      await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByTestId('confirm-dialog-cancel')));
      fireEvent.click(within(dialog).getByTestId(testId));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('title-input')));
    });

    it.each([
      ['Keep editing', () => fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))],
      ['Escape', () => fireEvent.keyDown(screen.getByTestId('confirm-dialog'), { key: 'Escape' })],
    ])('Discard changes? starts on Keep editing; %s keeps the form, the keys and the route and returns focus to Cancel', async (_label, close) => {
      signIn(ACCOUNT_A);
      render(<NewPagePage />, { wrapper: createWrapper() });
      await settledOnPreselection();
      fireEvent.change(screen.getByTestId('title-input'), { target: { value: 'Keep me' } });
      await advancePastAutosave();
      const cancel = screen.getByTestId('cancel-new-page-btn');
      cancel.focus();
      fireEvent.click(cancel);
      const dialog = await screen.findByRole('dialog', { name: 'Discard changes?', description: /not been created yet/ });
      await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByTestId('confirm-dialog-cancel')));
      close();
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(screen.getByTestId('title-input')).toHaveValue('Keep me');
      expect(readMeta()).toEqual({ title: 'Keep me', spaceKey: 'DEV', parentId: null });
      await waitFor(() => expect(document.activeElement).toBe(cancel));
    });

    // Vim's :w reports a change without editing anything (review r1 F4).
    it('a save signal without an edit after Start blank does not replace the declined draft', async () => {
      writeDraftAs(ACCOUNT_A, BODY_KEY, '<p>OLD BODY</p>');
      writeDraftAs(ACCOUNT_A, META_KEY, OLD_META);
      render(<NewPagePage />, { wrapper: createWrapper() });
      await startBlank();
      act(() => editorCallbacks.onChange?.(true));
      await advancePastAutosave();
      expect(readDraft(BODY_KEY)).toBe('<p>OLD BODY</p>');
      expect(readDraft(META_KEY)).toBe(OLD_META);

      fireEvent.change(screen.getByTestId('mock-editor'), { target: { value: '<p>NEW BODY</p>' } });
      await advancePastAutosave();
      expect(readDraft(BODY_KEY)).toBe('<p>NEW BODY</p>');
      expect(readMeta()).toEqual({ title: '', spaceKey: 'DEV', parentId: null });
    });
  });
});
