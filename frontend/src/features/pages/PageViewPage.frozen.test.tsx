/**
 * Protected-write entry points on a frozen article (#277).
 *
 * The article route has more than one way into a content change, and Edit is
 * only the obvious one. These cases cover the paths that are reachable from
 * READ mode — the draw.io overlay, which `DrawioEditor` offers no read-only
 * form of, and the empty-article "Add content" call to action — plus the race
 * the whole design turns on: a freeze that lands while a person already has
 * the diagram open.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { LazyMotion, domAnimation } from 'framer-motion';
import { toast } from 'sonner';
import { PageViewPage } from './PageViewPage';
import { useAuthStore } from '../../stores/auth-store';
import { trashConfirmCopy } from '../../shared/lib/trash-copy';

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const DIAGRAM_HTML =
  '<p>Body</p><div class="confluence-drawio" data-diagram-name="flow"><img alt="flow" src="/api/local-attachments/42/flow.png" /></div>';
const DIAGRAM_XML = '<mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>';

const basePage = {
  id: '42',
  confluenceId: null,
  title: 'Frozen article',
  spaceKey: null,
  pageType: 'page',
  bodyHtml: DIAGRAM_HTML,
  bodyText: 'Body',
  version: 3,
  parentId: null,
  labels: [],
  author: 'me',
  lastModifiedAt: '2026-09-20T12:00:00.000Z',
  lastSynced: '2026-09-20T12:00:00.000Z',
  hasChildren: false,
  descendantCount: 0,
  embeddingDirty: false,
  embeddingStatus: 'embedded',
  embeddedAt: '2026-09-20T12:00:00.000Z',
  embeddingError: null,
  qualityScore: null,
  qualityStatus: null,
  qualityCompleteness: null,
  qualityClarity: null,
  qualityStructure: null,
  qualityAccuracy: null,
  qualityReadability: null,
  qualitySummary: null,
  qualityAnalyzedAt: null,
  qualityError: null,
  summaryHtml: null,
  summaryStatus: undefined,
  summaryGeneratedAt: null,
  summaryModel: null,
  summaryError: null,
  source: 'standalone',
  visibility: 'private',
  createdByUserId: 'self',
  contentRevision: '5',
  lifecycleRevision: '1',
  isFrozen: false,
  canMutateContent: true,
};

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

let currentPage: typeof basePage;
let drawioEmbedUrl: string;
let settingsResponse: Promise<Response> | undefined;
let savedXml: string;
let fetchMock: Mock;
let client: QueryClient;

function renderPage() {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/pages/42']}>
        <LazyMotion features={domAnimation}>
          <Routes>
            <Route path="/pages/:id" element={<PageViewPage />} />
          </Routes>
        </LazyMotion>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  currentPage = { ...basePage };
  drawioEmbedUrl = '';
  settingsResponse = undefined;
  savedXml = DIAGRAM_XML;
  Element.prototype.scrollTo = vi.fn();
  localStorage.clear();
  useAuthStore.getState().setAuth('jwt-test', { id: 'self', username: 'me', role: 'user' });

  fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.startsWith('/api/pages/42?') || url === '/api/pages/42') return json(currentPage);
    if (url === '/api/collab/config') return json({ enabled: false });
    if (url === '/api/local-attachments/42/flow.drawio') return new Response(savedXml);
    if (url === '/api/local-attachments/42/flow.png' && options?.method === 'PUT') {
      savedXml = JSON.parse(String(options.body)).xml;
      return json({});
    }
    if (url.startsWith('/api/local-attachments/')) {
      return new Response(new Blob(['png']), { status: 200 });
    }
    if (url === '/api/settings') return json({
      inlineCompletionEnabled: false,
      clientInferenceEnabled: false,
      clientInferenceAdminEnabled: false,
      clientSpellcheckEnabled: false,
    });
    if (url === '/api/settings/drawio-url') return settingsResponse ?? json({ drawioEmbedUrl });
    if (url === '/api/pages/filters') return json({ authors: [], labels: [] });
    if (url === '/api/pages/pinned') return json({ items: [], total: 0 });
    if (url === '/api/pages/42/connections') return json({ linked: [], section: [], related: [] });
    if (url.startsWith('/api/llm/usecase-default')) return json({ message: 'Not configured' }, 404);
    if (url.startsWith('/api/pages/42/presence')) return new Response(null, { status: 204 });
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('reading-view diagram editing', () => {
  function message(frame: HTMLIFrameElement, event: string, payload = {}) {
    fireEvent(window, new MessageEvent('message', {
      origin: new URL(frame.src).origin,
      source: frame.contentWindow,
      data: JSON.stringify({ event, ...payload }),
    }));
  }

  it.each([
    ['', window.location.origin, '/drawio/'],
    ['https://draw.example.com/custom', 'https://draw.example.com', '/custom/'],
  ])('opens the saved diagram with override "%s" only at the selected origin', async (override, origin, pathname) => {
    drawioEmbedUrl = override;
    renderPage();
    fireEvent.click(await screen.findByTestId('drawio-edit-btn'));

    const frame = await screen.findByTitle<HTMLIFrameElement>('Draw.io Diagram Editor');
    expect(new URL(frame.src)).toMatchObject({ origin, pathname });
    const post = vi.spyOn(frame.contentWindow!, 'postMessage');
    message(frame, 'init');

    expect(post).toHaveBeenCalledWith(JSON.stringify({ action: 'load', xml: DIAGRAM_XML }), origin);
    expect(screen.queryByTestId('drawio-loading')).toBeNull();
  });

  it('waits for the override, keeps unsaved work across a settings refetch and reopens the saved edit at the new URL', async () => {
    const pending = Promise.withResolvers<Response>();
    settingsResponse = pending.promise;
    renderPage();
    fireEvent.click(await screen.findByTestId('drawio-edit-btn'));
    await screen.findByTestId('drawio-loading');
    expect(screen.queryByTestId('drawio-iframe')).toBeNull();
    pending.resolve(json({ drawioEmbedUrl: `${window.location.origin}/drawio/?lang=fr` }));
    const frame = await screen.findByTestId<HTMLIFrameElement>('drawio-iframe');
    const initialUrl = frame.src;
    expect(new URL(initialUrl).searchParams.get('lang')).toBe('fr');
    const post = vi.spyOn(frame.contentWindow!, 'postMessage');
    message(frame, 'init');
    const movedXml = '<mxGraphModel><root><mxCell id="2"><mxGeometry x="481"/></mxCell></root></mxGraphModel>';
    message(frame, 'autosave', { xml: movedXml });

    settingsResponse = undefined;
    drawioEmbedUrl = 'https://blocked.example.org/editor';
    await act(async () => {
      await client.fetchQuery({
        queryKey: ['settings', 'drawio-url'],
        queryFn: async () => (await fetch('/api/settings/drawio-url')).json(),
      });
      await client.invalidateQueries({ queryKey: ['pages', '42'] });
    });
    expect(screen.getByTestId('drawio-iframe')).toBe(frame);
    expect(frame.src).toBe(initialUrl);
    expect(fireEvent(window, new Event('beforeunload', { cancelable: true }))).toBe(false);
    message(frame, 'init');
    expect(post).toHaveBeenCalledTimes(1);
    message(frame, 'save', { xml: movedXml });
    message(frame, 'export', { data: 'data:image/png;base64,cG5n' });
    await waitFor(() => expect(post).toHaveBeenCalledWith('{"action":"exit"}', window.location.origin));
    message(frame, 'exit');
    expect(screen.queryByTestId('drawio-iframe')).toBeNull();

    fireEvent.click(screen.getByTestId('drawio-edit-btn'));
    const next = await screen.findByTestId<HTMLIFrameElement>('drawio-iframe');
    expect(new URL(next.src).origin).toBe('https://blocked.example.org');
    fireEvent.error(next);
    expect(screen.getByRole('alert')).toHaveTextContent('configured draw.io editor');
    fireEvent.click(screen.getByTestId('drawio-close-btn'));
    drawioEmbedUrl = '';
    fireEvent.click(screen.getByTestId('drawio-edit-btn'));
    const reopened = await screen.findByTestId<HTMLIFrameElement>('drawio-iframe');
    const reload = vi.spyOn(reopened.contentWindow!, 'postMessage');
    message(reopened, 'init');
    expect(reload).toHaveBeenCalledWith(JSON.stringify({ action: 'load', xml: movedXml }), window.location.origin);
  });

  it('ignores a lookup from a closed opening and lets the user retry a failed settings read', async () => {
    const pending = Promise.withResolvers<Response>();
    settingsResponse = pending.promise;
    renderPage();
    fireEvent.click(await screen.findByTestId('drawio-edit-btn'));
    await screen.findByTestId('drawio-loading');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('drawio-editor-overlay')).toBeNull();

    settingsResponse = Promise.resolve(json({ message: 'private failure details' }, 503));
    fireEvent.click(screen.getByTestId('drawio-edit-btn'));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('editor settings');
    expect(alert).not.toHaveTextContent(/private|configured|bundled/);
    expect(screen.queryByTestId('drawio-iframe')).toBeNull();
    settingsResponse = undefined;
    fireEvent.click(screen.getByTestId('drawio-retry-btn'));
    const frame = await screen.findByTestId<HTMLIFrameElement>('drawio-iframe');
    message(frame, 'init');
    await act(async () => pending.resolve(json({ drawioEmbedUrl: 'https://stale.example.org/' })));
    expect(screen.getByTestId('drawio-iframe')).toBe(frame);
    expect(new URL(frame.src)).toMatchObject({ origin: window.location.origin, pathname: '/drawio/' });
  });
});

describe('frozen article write guards', () => {
  it('offers no diagram editing affordance on a frozen article', async () => {
    currentPage = { ...basePage, isFrozen: true, frozenVersion: 3, canMutateContent: false };
    renderPage();

    await screen.findByTestId('article-frozen-status');
    // Read mode renders the frozen image, without offering the write-only
    // DrawioEditor. Assert the visible content, not an editor node-view detail.
    expect(await screen.findByRole('img', { name: 'flow' })).toBeVisible();
    await waitFor(() => {
      expect(document.querySelector('[data-testid="drawio-edit-btn"]')).toBeNull();
    });
    expect(screen.queryByRole('button', { name: /edit diagram/i })).toBeNull();
    expect(screen.queryByTestId('edit-page-btn')).toBeNull();
  });

  it('offers no content, icon or trash entry point on a frozen empty article', async () => {
    currentPage = {
      ...basePage,
      bodyHtml: '',
      isFrozen: true,
      frozenVersion: 3,
      canMutateContent: false,
    };
    renderPage();

    await screen.findByTestId('article-frozen-status');
    expect(screen.queryByTestId('add-content-btn')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add icon' })).toBeNull();

    // The trash shortcut answers with the reason instead of a confirm the
    // server would refuse with `page_is_frozen`.
    fireEvent.keyDown(document, { key: 'D', altKey: true, shiftKey: true });
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/frozen/i));
    expect(screen.queryByText(trashConfirmCopy(0).title)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('still offers them on an editable empty article', async () => {
    currentPage = { ...basePage, bodyHtml: '' };
    renderPage();

    expect(await screen.findByTestId('add-content-btn')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add icon' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'D', altKey: true, shiftKey: true });
    expect(await screen.findByRole('dialog')).toHaveTextContent(trashConfirmCopy(0).title);
  });
});
