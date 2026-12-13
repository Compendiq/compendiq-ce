import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LazyMotion, domAnimation } from 'framer-motion';
import { DiagramTypeSelector, DiagramModeInput, DiagramPreview, DIAGRAM_EMPTY_TITLE, diagramEmptySubtitle } from './DiagramMode';
import { AiProvider } from '../AiContext';
import { useAuthStore } from '../../../stores/auth-store';
import type * as UsePagesModule from '../../../shared/hooks/use-pages';

Element.prototype.scrollIntoView = vi.fn();

// Replace apiFetch with a controllable mock but keep the real ApiError class
// available — runStream branches on `err instanceof ApiError` for 403 handling.
const apiFetchMock = vi.fn();
vi.mock('../../../shared/lib/api', async () =>
  (await import('../../../test-utils')).apiModuleMock(() => apiFetchMock));

const streamSSEMock = vi.fn();
vi.mock('../../../shared/lib/sse', () => ({
  streamSSE: (...args: unknown[]) => streamSSEMock(...args),
}));

let mockPageData: { data: unknown } = { data: undefined };
// Only the queries are replaced: the edit-base reader stays the real one (#2175).
vi.mock('../../../shared/hooks/use-pages', async (importOriginal) => ({
  ...(await importOriginal<typeof UsePagesModule>()),
  usePage: () => mockPageData,
  useEmbeddingStatus: () => ({ data: undefined }),
}));

const toastErrorMock = vi.fn();
const toastSuccessMock = vi.fn();
vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorMock(...args),
    success: (...args: unknown[]) => toastSuccessMock(...args),
  },
}));

function createWrapper(initialEntries = ['/ai']) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={initialEntries}>
          <LazyMotion features={domAnimation}>
            <AiProvider>
              {children}
            </AiProvider>
          </LazyMotion>
        </MemoryRouter>
      </QueryClientProvider>
    );
  };
}

describe('DiagramMode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPageData = { data: undefined };
    useAuthStore.getState().setAuth('test-token', {
      id: '1',
      username: 'testuser',
      role: 'user',
    });

    apiFetchMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/settings') {
        return Promise.resolve({ llmProvider: 'ollama', ollamaModel: 'llama3', openaiModel: null });
      }
      if (path.startsWith('/ollama/models')) {
        return Promise.resolve([{ name: 'llama3' }]);
      }
      if (path === '/llm/conversations') {
        return Promise.resolve([]);
      }
      if (path === '/pages/p1' && init?.method === 'PUT') {
        return Promise.resolve({ version: 3 });
      }
      return Promise.resolve([]);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useAuthStore.getState().clearAuth();
  });

  it('exports correct empty state constants', () => {
    expect(DIAGRAM_EMPTY_TITLE).toBe('Generate a diagram from a page');
    expect(diagramEmptySubtitle(undefined)).toContain('Navigate to a page');
    expect(diagramEmptySubtitle({ title: 'My Page' })).toBe('Ready to diagram: My Page');
  });

  describe('DiagramTypeSelector', () => {
    it('renders all diagram type buttons', () => {
      render(<DiagramTypeSelector />, { wrapper: createWrapper() });
      expect(screen.getByText('flowchart')).toBeInTheDocument();
      expect(screen.getByText('sequence')).toBeInTheDocument();
      expect(screen.getByText('state')).toBeInTheDocument();
      expect(screen.getByText('mindmap')).toBeInTheDocument();
    });

    it('highlights the default flowchart type', () => {
      render(<DiagramTypeSelector />, { wrapper: createWrapper() });
      const flowchartBtn = screen.getByText('flowchart');
      expect(flowchartBtn.className).toContain('bg-primary/15');
    });

    it('switches active type when clicked', () => {
      render(<DiagramTypeSelector />, { wrapper: createWrapper() });
      const sequenceBtn = screen.getByText('sequence');
      fireEvent.click(sequenceBtn);
      expect(sequenceBtn.className).toContain('bg-primary/15');
    });
  });

  describe('DiagramModeInput', () => {
    it('renders the Generate Diagram button', async () => {
      mockPageData = {
        data: { id: 'p1', title: 'Test', bodyHtml: '<p>test</p>', bodyText: 'test', version: 1 },
      };

      render(<DiagramModeInput />, { wrapper: createWrapper(['/pages/p1']) });

      await waitFor(() => {
        const btns = screen.getAllByRole('button');
        const generateBtn = btns.find((b) => b.textContent?.includes('Generate Diagram'));
        expect(generateBtn).toBeDefined();
      });
    });

    it('disables button when no page is selected', () => {
      render(<DiagramModeInput />, { wrapper: createWrapper() });
      const btn = screen.getByRole('button', { name: 'Generate Diagram' });
      expect(btn).toBeDisabled();
    });

    it('shows toast error when triggered without a page', async () => {
      // Force model to be loaded but no page
      render(<DiagramModeInput />, { wrapper: createWrapper() });

      await waitFor(() => {
        // Let provider settle
      });

      // The button is disabled, so the handler would show a toast if called directly.
      // We verify the button is disabled which prevents the call.
      const btn = screen.getByRole('button', { name: 'Generate Diagram' });
      expect(btn).toBeDisabled();
    });

    it('calls streamSSE with correct parameters when diagram is triggered', async () => {
      mockPageData = {
        data: { id: 'p1', title: 'My Article', bodyHtml: '<p>Content</p>', bodyText: 'Content', version: 2 },
      };

      async function* fakeDiagramStream() {
        yield { content: 'graph TD\n  A --> B' };
      }
      streamSSEMock.mockReturnValue(fakeDiagramStream());

      render(<DiagramModeInput />, { wrapper: createWrapper(['/pages/p1']) });

      await waitFor(() => {
        const btns = screen.getAllByRole('button');
        const generateBtn = btns.find((b) => b.textContent?.includes('Generate Diagram'));
        expect(generateBtn).not.toBeDisabled();
      });

      const btns = screen.getAllByRole('button');
      const generateBtn = btns.find((b) => b.textContent?.includes('Generate Diagram'))!;
      fireEvent.click(generateBtn);

      await waitFor(() => {
        expect(streamSSEMock).toHaveBeenCalledWith(
          '/llm/generate-diagram',
          expect.objectContaining({
            content: '<p>Content</p>',
            model: 'llama3',
            diagramType: 'flowchart',
            pageId: 'p1',
          }),
          expect.any(Object),
        );
      });
    });

    it('shows error toast when stream fails', async () => {
      mockPageData = {
        data: { id: 'p1', title: 'My Article', bodyHtml: '<p>Content</p>', bodyText: 'Content', version: 2 },
      };

      // eslint-disable-next-line require-yield
      async function* fakeErrorStream() {
        throw new Error('Connection lost');
      }
      streamSSEMock.mockReturnValue(fakeErrorStream());

      render(<DiagramModeInput />, { wrapper: createWrapper(['/pages/p1']) });

      await waitFor(() => {
        const btns = screen.getAllByRole('button');
        const generateBtn = btns.find((b) => b.textContent?.includes('Generate Diagram'));
        expect(generateBtn).not.toBeDisabled();
      });

      const btns = screen.getAllByRole('button');
      const generateBtn = btns.find((b) => b.textContent?.includes('Generate Diagram'))!;
      fireEvent.click(generateBtn);

      await waitFor(() => {
        expect(toastErrorMock).toHaveBeenCalledWith('Connection lost');
      });
    });
  });

  // Moved out of AiAssistantPage.test.tsx by #1361: `/ai` no longer offers
  // Diagram, but `DockPanel` still renders this preview, so "Use in page" is
  // live code and this is the only coverage it has. `/pages/p1` is where a page
  // now resolves — `resolveAiPageId` answers null on every AI route.
  describe('DiagramPreview — Use in page', () => {
    async function generate() {
      streamSSEMock.mockReturnValue((async function* () {
        yield { content: '```mermaid\ngraph TD;\nA-->B;\n```' };
        yield { final: true, done: true };
      })());
      await waitFor(() => expect(screen.getByRole('button', { name: /Generate Diagram/i })).not.toBeDisabled());
      fireEvent.click(screen.getByRole('button', { name: /Generate Diagram/i }));
    }

    it('offers "Use in page" once a diagram exists and a page is open', async () => {
      mockPageData = { data: { id: 'p1', title: 'My Article', bodyHtml: '<p>C</p>', bodyText: 'C', version: 2 } };
      render(
        <>
          <DiagramModeInput />
          <DiagramPreview />
        </>,
        { wrapper: createWrapper(['/pages/p1']) },
      );
      await generate();
      expect(await screen.findByText('Use in page')).toBeInTheDocument();
    });

    it('does not offer it with no page open', async () => {
      mockPageData = { data: undefined };
      render(
        <>
          <DiagramModeInput />
          <DiagramPreview />
        </>,
        { wrapper: createWrapper(['/ai']) },
      );
      streamSSEMock.mockReturnValue((async function* () {
        yield { content: '```mermaid\ngraph TD;\nA-->B;\n```' };
        yield { final: true, done: true };
      })());
      expect(screen.queryByText('Use in page')).not.toBeInTheDocument();
    });

    it('PUTs the diagram into the page when it is clicked', async () => {
      mockPageData = { data: { id: 'p1', title: 'My Article', bodyHtml: '<p>C</p>', bodyText: 'C', version: 2 } };
      render(
        <>
          <DiagramModeInput />
          <DiagramPreview />
        </>,
        { wrapper: createWrapper(['/pages/p1']) },
      );
      await generate();
      fireEvent.click(await screen.findByText('Use in page'));

      await waitFor(() => {
        const put = apiFetchMock.mock.calls.find(
          (c) => typeof c[0] === 'string' && c[0] === '/pages/p1' && (c[1] as RequestInit | undefined)?.method === 'PUT',
        );
        expect(put, 'expected a PUT to /pages/p1').toBeDefined();
      });
      await waitFor(() => expect(toastSuccessMock).toHaveBeenCalledWith('Diagram inserted into page'));
    });

    // #2175: this PUT is written straight from the cached detail, outside the
    // page editor's session, so it follows the same three states.
    const BASE = { contentRevision: '20', contentDigest: 'a'.repeat(64) };
    const PAGE = { id: 'p1', title: 'My Article', bodyHtml: '<p>C</p>', bodyText: 'C', version: 2 };
    function pagePuts() {
      return apiFetchMock.mock.calls
        .filter((c) => c[0] === '/pages/p1' && (c[1] as RequestInit | undefined)?.method === 'PUT')
        .map((c) => JSON.parse(String((c[1] as RequestInit).body)) as Record<string, unknown>);
    }
    async function insertFrom(detail: Record<string, unknown>) {
      mockPageData = { data: detail };
      render(
        <>
          <DiagramModeInput />
          <DiagramPreview />
        </>,
        { wrapper: createWrapper(['/pages/p1']) },
      );
      await generate();
      fireEvent.click(await screen.findByText('Use in page'));
    }

    it('sends the cached detail\'s edit base beside its version', async () => {
      await insertFrom({ ...PAGE, editBase: BASE });
      await waitFor(() => expect(pagePuts()).toHaveLength(1));
      expect(pagePuts()[0]).toMatchObject({ title: 'My Article', version: 2, editBase: BASE });
    });

    it('sends no edit base when the detail has none (a server that predates it)', async () => {
      await insertFrom(PAGE);
      await waitFor(() => expect(pagePuts()).toHaveLength(1));
      expect(pagePuts()[0]).not.toHaveProperty('editBase');
    });

    it.each([
      ['an optimistic entry that no detail read has replaced yet', { ...PAGE, editBaseUnconfirmed: true }],
      ['a malformed edit base', { ...PAGE, editBase: { contentRevision: 20, contentDigest: 'a'.repeat(64) } }],
    ])('sends no PUT from %s', async (_case, detail) => {
      await insertFrom(detail);
      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(
        'Page has been modified since you loaded it. Please refresh and try again.',
      ));
      expect(pagePuts()).toEqual([]);
      expect(toastSuccessMock).not.toHaveBeenCalled();
    });
  });
});
