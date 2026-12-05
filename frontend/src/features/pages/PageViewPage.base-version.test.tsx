import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { LazyMotion, domAnimation } from 'framer-motion';
import { toast } from 'sonner';
import { PageViewPage } from './PageViewPage';
import { useAuthStore } from '../../stores/auth-store';
import { useArticleViewStore } from '../../stores/article-view-store';
import { beginDraftEdit, pageDraftKey, persistDraft } from '../../shared/lib/editor-drafts';
import { pageEditBaseState } from '../../shared/hooks/use-pages';

// #1746: the ordinary (non-collaborative) Save must send the version the
// editing session's content is based on, never whatever the page query last
// refetched. Real PageViewPage, TipTap editor and use-pages hooks; only the
// network (fetch) is stubbed, by a small server that applies the unchanged
// `PUT /pages/:id` rule. No <Toaster/> is mounted here (it lives at the app
// root), so sonner is a spy and a toast action is invoked exactly as a real
// Toaster would when the user activates it.
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }),
}));

const AUTO_SAVE_DELAY_MS = 2000;
const ACCOUNT = { id: '11111111-1111-4111-8111-111111111111', username: 'author_a', role: 'user' as const };
const CONFLICT_MESSAGE = 'Page has been modified since you loaded it. Please refresh and try again.';
const CONFLICT_TOAST = 'Version conflict detected.';

const v1Page = {
  id: '42',
  confluenceId: null,
  title: 'Shared article',
  spaceKey: null,
  pageType: 'page',
  bodyHtml: '<p>ORIGINAL v1</p>',
  bodyText: 'ORIGINAL v1',
  version: 1,
  parentId: null,
  labels: [] as string[],
  author: 'author_a',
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
  visibility: 'shared',
  createdByUserId: ACCOUNT.id,
  lifecycleRevision: '1',
  isFrozen: false,
  canMutateContent: true,
};

type ServerPage = typeof v1Page;
type EditBase = { contentRevision: string; contentDigest: string };
type PutBody = { title: string; bodyHtml: string; version?: number; editBase?: EditBase };

let serverPage: ServerPage;
let puts: PutBody[];
let nextPutOverride: (() => Response) | null;
// #1931: 'refuse' is the pre-existing reserved-label refusal (#283); 'apply'
// is a server that merges the request's adds and removes into the row it
// holds now, like applyLabelChanges, and answers the committed labels.
type LabelPut = { addLabels?: string[]; removeLabels?: string[] };
let labelMode: 'refuse' | 'apply' | 'apply-unacknowledged' | 'apply-malformed';
let labelPuts: LabelPut[];
// Runs when a label write reaches the server, before it is applied: a peer
// write that lands first.
let beforeLabelApply: (() => void) | null;
let fetchMock: Mock;
// #2175. Off = a server that predates `editBase`: every #1746 and #1931 case
// in this file runs against it, so their sessions are version-fenced only.
let serverSendsEditBase: boolean;
// `pages.content_revision`: moves with every write to the row, tags included.
let serverRevision: number;
// What a successful PUT says about the base of the next save: the route's own
// answer, nothing (a previous-release pod handled the PUT) or a broken value.
let putSuccessor: 'valid' | 'absent' | 'malformed';
// A previous-release pod strips the request's `editBase` and tests the version only.
let putIgnoresEditBase: boolean;
// Replaces the detail read's `editBase` when set (a malformed value).
let detailEditBase: { value: unknown } | null;

function serverEditBase(): EditBase {
  return {
    contentRevision: String(serverRevision),
    contentDigest: createHash('sha256').update(serverPage.title).update('\0').update(serverPage.bodyHtml).digest('hex'),
  };
}

function withSuccessor<T extends object>(reply: T): T & { editBase?: unknown } {
  if (!serverSendsEditBase || putSuccessor === 'absent') return reply;
  return putSuccessor === 'valid'
    ? { ...reply, editBase: serverEditBase() }
    : { ...reply, editBase: { contentRevision: serverRevision, contentDigest: 'not-a-digest' } };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

/** A second HTTP client saves: the server row moves on, this tab does not know yet. */
function remoteSave(bodyHtml: string, extra: Partial<ServerPage> = {}) {
  serverPage = { ...serverPage, bodyHtml, bodyText: bodyHtml, version: serverPage.version + 1, ...extra };
  serverRevision += 1;
}

/**
 * An inbound Confluence write with no local edit to snapshot (#2175): the
 * title or body is replaced and the local version number stays where it is.
 */
function inboundOverwrite(bodyHtml: string, extra: Partial<ServerPage> = {}) {
  serverPage = { ...serverPage, bodyHtml, bodyText: bodyHtml, ...extra };
  serverRevision += 1;
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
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
  return { client, ...view };
}

/** What the Details panel shows: ArticleRightPane renders the same ['pages', id] query. */
function cachedVersion(client: QueryClient) {
  return client.getQueryData<{ version: number }>(['pages', '42'])?.version;
}

/** The tab becomes visible again: TanStack refetches the stale page query. */
async function backgroundRefresh(client: QueryClient, expected: number) {
  await act(async () => { window.dispatchEvent(new Event('visibilitychange')); });
  await waitFor(() => expect(cachedVersion(client)).toBe(expected));
}

async function startEditing() {
  fireEvent.click(await screen.findByRole('button', { name: /^Edit/ }));
}

async function editableBody(): Promise<HTMLElement> {
  return waitFor(() => {
    const element = document.querySelector('.ProseMirror');
    if (!(element instanceof HTMLElement)) throw new Error('Editor did not mount');
    expect(element).toHaveAttribute('contenteditable', 'true');
    return element;
  });
}

/** Pastes at the caret (the start of the document), like PageViewPage.drafts.test.tsx. */
async function typeText(text: string) {
  const editor = await editableBody();
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', {
    value: { items: [], files: [], getData: (type: string) => (type === 'text/plain' ? text : '') },
  });
  editor.focus();
  fireEvent(editor, paste);
  await waitFor(() => expect(editor).toHaveTextContent(text));
}

async function clickSave() {
  const save = await screen.findByRole('button', { name: 'Save' });
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(save);
}

async function waitForPuts(count: number) {
  await waitFor(() => expect(puts).toHaveLength(count));
}

/** A draft an earlier tab left behind, written through editor-drafts.ts (never a hand-built key). */
function seedDraft(html: string) {
  const pending = beginDraftEdit(pageDraftKey('42'));
  if (!pending) throw new Error('no signed-in user');
  persistDraft(pending, () => html);
}

async function addTag(tag: string) {
  fireEvent.click(screen.getByTestId('tag-popover-trigger'));
  const input = await screen.findByLabelText('New tag name');
  fireEvent.change(input, { target: { value: tag } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

function conflictToasts() {
  return vi.mocked(toast.error).mock.calls.filter(([message]) => message === CONFLICT_TOAST);
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  Element.prototype.scrollTo = vi.fn();
  localStorage.clear();
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.warning).mockClear();
  vi.mocked(toast.info).mockClear();
  useAuthStore.getState().setAuth('jwt-a', ACCOUNT);
  serverPage = v1Page;
  puts = [];
  nextPutOverride = null;
  labelMode = 'refuse';
  labelPuts = [];
  beforeLabelApply = null;
  serverSendsEditBase = false;
  serverRevision = 20;
  putSuccessor = 'valid';
  putIgnoresEditBase = false;
  detailEditBase = null;
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    if (url === '/api/pages/42' && method === 'GET') {
      return json(serverSendsEditBase
        ? { ...serverPage, editBase: detailEditBase ? detailEditBase.value : serverEditBase() }
        : serverPage);
    }
    if (url === '/api/pages/42' && method === 'PUT') {
      const body = JSON.parse(String(init?.body)) as PutBody;
      puts.push(body);
      if (nextPutOverride) {
        const respond = nextPutOverride;
        nextPutOverride = null;
        return respond();
      }
      // pages-crud.ts local branch, unchanged: an unchanged payload is not
      // version-checked; otherwise only a strictly older version is refused.
      if (body.title === serverPage.title && body.bodyHtml === serverPage.bodyHtml) {
        return json(withSuccessor({ id: 42, title: serverPage.title, version: serverPage.version, source: 'standalone' }));
      }
      if (body.version !== undefined && body.version < serverPage.version) {
        return json({ error: 'Conflict', message: CONFLICT_MESSAGE, statusCode: 409 }, 409);
      }
      // #2175: refused when the revision moved AND the title/body differ.
      if (
        !putIgnoresEditBase && body.editBase
        && body.editBase.contentRevision !== serverEditBase().contentRevision
        && body.editBase.contentDigest !== serverEditBase().contentDigest
      ) {
        return json({ error: 'Conflict', message: CONFLICT_MESSAGE, statusCode: 409 }, 409);
      }
      serverRevision += 1;
      serverPage = {
        ...serverPage,
        title: body.title,
        bodyHtml: body.bodyHtml,
        bodyText: body.bodyHtml,
        version: serverPage.version + 1,
      };
      return json(withSuccessor({ id: 42, title: serverPage.title, version: serverPage.version, source: 'standalone' }));
    }
    if (url === '/api/pages/42/labels' && method === 'PUT' && labelMode !== 'refuse') {
      const body = JSON.parse(String(init?.body)) as LabelPut;
      labelPuts.push(body);
      beforeLabelApply?.();
      const removed = body.removeLabels ?? [];
      const labels = serverPage.labels.filter((l) => !removed.includes(l));
      for (const l of body.addLabels ?? []) if (!labels.includes(l)) labels.push(l);
      serverPage = { ...serverPage, labels };
      serverRevision += 1;
      // A 2xx that does not carry the committed set.
      if (labelMode === 'apply-malformed') return json({ labels: [123] });
      return labelMode === 'apply-unacknowledged' ? json({}) : json({ labels });
    }
    if (url === '/api/pages/42/labels' && method === 'PUT') {
      labelPuts.push(JSON.parse(String(init?.body)) as LabelPut);
      return json({
        error: 'ai_policy_enforcement_unavailable',
        pageIds: [42],
        message: 'AI-policy enforcement is not active on this deployment',
      }, 409);
    }
    if (url === '/api/collab/config') return json({ enabled: false });
    if (url === '/api/settings') return json({
      inlineCompletionEnabled: false,
      clientInferenceEnabled: false,
      clientInferenceAdminEnabled: false,
      clientSpellcheckEnabled: false,
    });
    if (url === '/api/settings/drawio-url') return json({ drawioEmbedUrl: 'https://draw.example.com' });
    if (url === '/api/pages/filters') return json({ authors: [], labels: [] });
    if (url === '/api/pages/pinned') return json({ items: [], total: 0 });
    if (url === '/api/pages/42/connections') return json({ linked: [], section: [], related: [] });
    if (url.startsWith('/api/llm/usecase-default')) return json({ message: 'Not configured' }, 404);
    if (url === '/api/pages/42/presence' && method === 'GET') return new Response(null, { status: 403 });
    if (url.startsWith('/api/pages/42/presence')) return new Response(null, { status: 204 });
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useAuthStore.getState().clearAuth();
  useArticleViewStore.getState().setEditing(false);
  useArticleViewStore.getState().setHeadings([]);
  localStorage.clear();
});

// Each case mounts the real TipTap editor, some twice; allow for a busy runner.
describe("PageViewPage ordinary Save keeps the editing session's base version (#1746)", { timeout: 20_000 }, () => {
  it('sends the version the session started from after a background refetch shows v2, and answers 409 with a Reload action', async () => {
    const { client } = renderPage();
    await startEditing();
    await typeText('LOCAL OLD EDIT');
    remoteSave('<p>REMOTE NEW CONTENT</p>');
    await backgroundRefresh(client, 2);
    // The refetch reached the page query the Details panel reads, and did not
    // replace the open draft.
    expect(await editableBody()).toHaveTextContent('LOCAL OLD EDIT');

    await clickSave();
    await waitForPuts(1);
    expect(puts[0]).toMatchObject({ version: 1 });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CONFLICT_TOAST, expect.objectContaining({
      action: expect.objectContaining({ label: 'Reload' }),
    })));
    expect(toast.success).not.toHaveBeenCalled();
    expect(serverPage).toMatchObject({ version: 2, bodyHtml: '<p>REMOTE NEW CONTENT</p>' });
    expect(await editableBody()).toHaveTextContent('LOCAL OLD EDIT');
  });

  it('keeps the base after a 409, so a repeated Save is refused again once the page has refetched', async () => {
    const { client } = renderPage();
    await startEditing();
    await typeText('LOCAL OLD EDIT');
    remoteSave('<p>REMOTE NEW CONTENT</p>'); // this tab has not seen it yet
    await clickSave();
    await waitForPuts(1);
    expect(puts[0]).toMatchObject({ version: 1 });
    await waitFor(() => expect(conflictToasts()).toHaveLength(1));
    // The update mutation refetches the page after the refused save as well.
    await waitFor(() => expect(cachedVersion(client)).toBe(2));

    await clickSave();
    await waitForPuts(2);
    expect(puts[1]).toMatchObject({ version: 1 });
    await waitFor(() => expect(conflictToasts()).toHaveLength(2));
    expect(serverPage).toMatchObject({ version: 2, bodyHtml: '<p>REMOTE NEW CONTENT</p>' });
  });

  it('keeps the base after confluence_modified', async () => {
    // Only the collaborative commit emits confluence_modified today, and that
    // branch never reads the base. This guards the catch block both branches
    // share, so a confluence_modified reply can never move the ordinary base.
    const { client } = renderPage();
    await startEditing();
    await typeText('LOCAL OLD EDIT');
    remoteSave('<p>REMOTE NEW CONTENT</p>');
    nextPutOverride = () => json({
      error: 'Conflict',
      message: 'This page was modified in Confluence.',
      statusCode: 409,
      code: 'confluence_modified',
      remoteVersion: 9,
      localVersion: 1,
    }, 409);
    await clickSave();
    await waitForPuts(1);
    expect(await screen.findByTestId('confluence-modified-alert')).toBeInTheDocument();
    await waitFor(() => expect(cachedVersion(client)).toBe(2));

    await clickSave();
    await waitForPuts(2);
    expect(puts[1]).toMatchObject({ version: 1 });
    await waitFor(() => expect(conflictToasts()).toHaveLength(1));
    expect(serverPage).toMatchObject({ version: 2, bodyHtml: '<p>REMOTE NEW CONTENT</p>' });
  });

  it('starts a new session at the current version after Open current version', async () => {
    // Passes before #1746 too (the live version equals a new session's base).
    // It fails if the base is captured once per mount and never refreshed.
    const { client } = renderPage();
    await startEditing();
    await typeText('BLOCKED EDIT');
    remoteSave('<p>REMOTE AFTER LIFECYCLE</p>', { lifecycleRevision: '2' });
    await backgroundRefresh(client, 2);
    fireEvent.click(await screen.findByRole('button', { name: 'Open current version' }));
    expect(await screen.findByTestId('confirm-dialog-confirm')).toHaveTextContent('Open current version');
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));

    await startEditing();
    expect(await editableBody()).toHaveTextContent('REMOTE AFTER LIFECYCLE');
    await typeText('SECOND SESSION');
    await clickSave();
    await waitForPuts(1);
    expect(puts[0]).toMatchObject({ version: 2 });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page saved.'));
    expect(serverPage.version).toBe(3);
  });

  it('bases a restored draft on the version shown when Restore draft is chosen', async () => {
    seedDraft('<p>STORED DRAFT</p>');
    const { client } = renderPage();
    await startEditing();
    expect(await screen.findByText('Restore draft?')).toBeInTheDocument();
    remoteSave('<p>REMOTE v2</p>');
    await backgroundRefresh(client, 2);
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));
    expect(await editableBody()).toHaveTextContent('STORED DRAFT');
    remoteSave('<p>REMOTE v3</p>');
    await backgroundRefresh(client, 3);

    await clickSave();
    await waitForPuts(1);
    // Not 1 (the Edit click) and not 3 (the live query): the restore moment.
    expect(puts[0]).toMatchObject({ version: 2 });
    await waitFor(() => expect(conflictToasts()).toHaveLength(1));
    expect(serverPage).toMatchObject({ version: 3, bodyHtml: '<p>REMOTE v3</p>' });
  });

  it('bases Edit published version on the version of the body it seeds', async () => {
    seedDraft('<p>STORED DRAFT</p>');
    const { client } = renderPage();
    await startEditing();
    expect(await screen.findByText('Restore draft?')).toBeInTheDocument();
    remoteSave('<p>REMOTE v2</p>');
    await backgroundRefresh(client, 2);
    fireEvent.click(screen.getByRole('button', { name: 'Edit published version' }));
    expect(await editableBody()).toHaveTextContent('REMOTE v2');
    await typeText('PLUS MINE');
    remoteSave('<p>REMOTE v3</p>');
    await backgroundRefresh(client, 3);

    await clickSave();
    await waitForPuts(1);
    expect(puts[0]).toMatchObject({ version: 2 });
    await waitFor(() => expect(conflictToasts()).toHaveLength(1));
    expect(serverPage).toMatchObject({ version: 3, bodyHtml: '<p>REMOTE v3</p>' });
  });

  it.each(['Restore draft', 'Edit published version'])(
    'keeps a remote rename made while the draft dialog is open when %s is chosen',
    async (choice) => {
      seedDraft('<p>STORED DRAFT</p>');
      const { client } = renderPage();
      await startEditing();
      expect(await screen.findByText('Restore draft?')).toBeInTheDocument();
      remoteSave('<p>REMOTE v2</p>', { title: 'Renamed remotely' });
      await backgroundRefresh(client, 2);
      fireEvent.click(screen.getByRole('button', { name: choice }));
      await typeText('PLUS MINE');

      await clickSave();
      await waitForPuts(1);
      // The title must describe the same page as the base version: the title
      // read at the Edit click would revert the rename without a conflict.
      expect(puts[0]).toMatchObject({ title: 'Renamed remotely', version: 2 });
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page saved.'));
      expect(serverPage).toMatchObject({ version: 3, title: 'Renamed remotely' });
    },
  );

  it('adopts its own successful Save as the base when a refused label write keeps the session open', async () => {
    const { client } = renderPage();
    await startEditing();
    await typeText('LOCAL EDIT');
    await addTag('ops');
    await clickSave();
    await waitForPuts(1);
    expect(puts[0]).toMatchObject({ version: 1 });
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      'Content saved; the label change was not applied. See the tag control for the reason.',
    ));
    expect(serverPage.version).toBe(2);
    expect(await editableBody()).toHaveTextContent('LOCAL EDIT');

    remoteSave('<p>REMOTE v3</p>');
    await backgroundRefresh(client, 3);
    await clickSave();
    await waitForPuts(2);
    // Its own write (2): not the pre-save base (1), not the live query (3).
    expect(puts[1]).toMatchObject({ version: 2 });
    await waitFor(() => expect(conflictToasts()).toHaveLength(1));
    expect(serverPage).toMatchObject({ version: 3, bodyHtml: '<p>REMOTE v3</p>' });
  });

  it('adopts the version the reply names, not base + 1, when an unchanged Save does not bump the page', async () => {
    const { client } = renderPage();
    await startEditing();
    await editableBody();
    await addTag('ops');
    // Title and body untouched: the server writes nothing and answers the
    // current version (1); the refused label write keeps the session open.
    await clickSave();
    await waitForPuts(1);
    expect(puts[0]).toMatchObject({ bodyHtml: '<p>ORIGINAL v1</p>', version: 1 });
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      'Content saved; the label change was not applied. See the tag control for the reason.',
    ));
    expect(serverPage.version).toBe(1);

    remoteSave('<p>REMOTE v2</p>');
    await backgroundRefresh(client, 2);
    await typeText('LATER EDIT');
    await clickSave();
    await waitForPuts(2);
    // base + 1 would send 2 and overwrite the remote v2 without a conflict.
    expect(puts[1]).toMatchObject({ version: 1 });
    await waitFor(() => expect(conflictToasts()).toHaveLength(1));
    expect(serverPage).toMatchObject({ version: 2, bodyHtml: '<p>REMOTE v2</p>' });
  });

  it('reconciles explicitly: Reload leaves edit mode with the draft, and Restore draft then saves against the current version', async () => {
    // Passes before #1746 too: it pins the explicit reconciliation the fix
    // relies on (Reload keeps the draft; the next session saves on top).
    const { client } = renderPage();
    await startEditing();
    await typeText('LOCAL OLD EDIT');
    // Let the editor's debounced autosave write the draft that Reload must keep.
    await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY_MS + 500); });
    remoteSave('<p>REMOTE NEW CONTENT</p>');
    await clickSave();
    await waitForPuts(1);
    expect(puts[0]).toMatchObject({ version: 1 });
    const [, options] = await waitFor(() => {
      const [call] = conflictToasts();
      if (!call) throw new Error('no version-conflict toast');
      return call;
    });
    const { action } = options as { action: { label: string; onClick: (event: unknown) => void } };
    expect(action.label).toBe('Reload');
    act(() => { action.onClick(new MouseEvent('click')); });

    await waitFor(() => expect(document.querySelector('.ProseMirror[contenteditable="true"]')).toBeNull());
    await waitFor(() => expect(cachedVersion(client)).toBe(2));
    await startEditing();
    expect(await screen.findByText('Restore draft?')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));
    expect(await editableBody()).toHaveTextContent('LOCAL OLD EDIT');

    await clickSave();
    await waitForPuts(2);
    expect(puts[1]).toMatchObject({ version: 2 });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page saved.'));
    expect(serverPage.version).toBe(3);
    expect(serverPage.bodyHtml).toContain('LOCAL OLD EDIT');
  });
});

/** Another client, an admin rename or a sync moves the tags; the version does not change. */
function remoteLabels(labels: string[]) {
  serverPage = { ...serverPage, labels };
  serverRevision += 1;
}

/** The tab becomes visible again and the refetch delivers the foreign tag set. */
async function refreshLabels(client: QueryClient, expected: string[]) {
  await act(async () => { window.dispatchEvent(new Event('visibilitychange')); });
  await waitFor(() => expect(client.getQueryData<{ labels: string[] }>(['pages', '42'])?.labels).toEqual(expected));
}

describe("PageViewPage Save sends only the session's own tag delta (#1931)", { timeout: 20_000 }, () => {
  beforeEach(() => { labelMode = 'apply'; });

  it('keeps a tag another client added during the session (ordinary Save, Edit)', async () => {
    const { client } = renderPage();
    await startEditing();
    await typeText('MY EDIT');
    remoteLabels(['team-x']);
    await refreshLabels(client, ['team-x']);

    await clickSave();
    await waitForPuts(1);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page saved.'));
    expect(labelPuts).toEqual([]);
    expect(serverPage.labels).toEqual(['team-x']);
  });

  it('does not put back a tag another client removed during the session', async () => {
    serverPage = { ...serverPage, labels: ['legacy'] };
    const { client } = renderPage();
    await startEditing();
    await typeText('MY EDIT');
    remoteLabels([]);
    await refreshLabels(client, []);

    await clickSave();
    await waitForPuts(1);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page saved.'));
    expect(labelPuts).toEqual([]);
    expect(serverPage.labels).toEqual([]);
  });

  it('keeps both sides when each changed a different tag, and sends only its own', async () => {
    serverPage = { ...serverPage, labels: ['a', 'b'] };
    const { client } = renderPage();
    await startEditing();
    await typeText('MY EDIT');
    await addTag('mine');
    fireEvent.click(screen.getByTestId('remove-tag-a'));
    remoteLabels(['a', 'b', 'peer']);
    await refreshLabels(client, ['a', 'b', 'peer']);

    await clickSave();
    await waitFor(() => expect(labelPuts).toHaveLength(1));
    expect(labelPuts[0]).toEqual({ addLabels: ['mine'], removeLabels: ['a'] });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page saved.'));
    expect([...serverPage.labels].sort()).toEqual(['b', 'mine', 'peer']);
  });

  it('lets the later writer win when both sides touched the same tag', async () => {
    const { client } = renderPage();
    await startEditing();
    await typeText('MY EDIT');
    await addTag('shared');
    // A peer adds the session's own new tag and this tab sees it before Save.
    remoteLabels(['shared']);
    await refreshLabels(client, ['shared']);
    // Then the peer removes it again just before the label write is applied.
    beforeLabelApply = () => remoteLabels([]);

    await clickSave();
    await waitFor(() => expect(labelPuts).toHaveLength(1));
    // The session still sends its own add (a live-cache diff would send none)...
    expect(labelPuts[0]).toEqual({ addLabels: ['shared'], removeLabels: [] });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page saved.'));
    // ...and, applied last, it wins.
    expect(serverPage.labels).toEqual(['shared']);
  });

  it('keeps the session open and the draft intact when a successful label write carries no committed set', async () => {
    labelMode = 'apply-unacknowledged';
    const { client } = renderPage();
    await startEditing();
    await typeText('MY EDIT');
    await addTag('mine');
    remoteLabels(['peer']);
    await refreshLabels(client, ['peer']);

    await clickSave();
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      'Content saved, but the tag change could not be confirmed. The editor stays open; check the tags and save again.',
    ));
    expect(toast.success).not.toHaveBeenCalled();
    expect(await editableBody()).toHaveTextContent('MY EDIT');
    expect(screen.getByTestId('remove-tag-mine')).toBeInTheDocument();
    expect(screen.queryByTestId('remove-tag-peer')).toBeNull();

    // The baseline did not move: the retry sends the same delta.
    await clickSave();
    await waitFor(() => expect(labelPuts).toHaveLength(2));
    expect(labelPuts[1]).toEqual({ addLabels: ['mine'], removeLabels: [] });
  });

  it('never lets a malformed label reply reach the page cache or the open draft, even while the refetch is pending', async () => {
    labelMode = 'apply-malformed';
    const { client } = renderPage();
    await startEditing();
    await typeText('MY EDIT');
    await addTag('mine');
    remoteLabels(['peer']);
    await refreshLabels(client, ['peer']);
    // The refetch the label write triggers never settles in this test.
    const realFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/pages/42' && (init?.method ?? 'GET') === 'GET') return new Promise<Response>(() => {});
      return realFetch(input, init);
    });

    await clickSave();
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      'Content saved, but the tag change could not be confirmed. The editor stays open; check the tags and save again.',
    ));
    // Last valid cached labels, not [123].
    expect(client.getQueryData<{ labels: unknown[] }>(['pages', '42'])?.labels).toEqual(['peer']);
    expect(screen.getByTestId('remove-tag-mine')).toBeInTheDocument();
    expect(await editableBody()).toHaveTextContent('MY EDIT');
  });

  it('does not mark an untouched session dirty after a foreign tag change, and Cancel opens no discard dialog', async () => {
    const { client } = renderPage();
    await startEditing();
    await editableBody();
    remoteLabels(['team-x']);
    await refreshLabels(client, ['team-x']);

    fireEvent.click(screen.getByTestId('cancel-edit-btn'));
    await waitFor(() => expect(document.querySelector('.ProseMirror[contenteditable="true"]')).toBeNull());
    expect(screen.queryByTestId('confirm-dialog-confirm')).toBeNull();
  });

  it('sends no label write when the session changed no tag', async () => {
    serverPage = { ...serverPage, labels: ['a'] };
    renderPage();
    await startEditing();
    await typeText('MY EDIT');
    await clickSave();
    await waitForPuts(1);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page saved.'));
    expect(labelPuts).toEqual([]);
  });

  it.each(['Restore draft', 'Edit published version'])(
    'takes the baseline at the moment %s is chosen, not at the Edit click',
    async (choice) => {
      seedDraft('<p>STORED DRAFT</p>');
      const { client } = renderPage();
      await startEditing();
      expect(await screen.findByText('Restore draft?')).toBeInTheDocument();
      remoteLabels(['p1']);
      await refreshLabels(client, ['p1']);
      fireEvent.click(screen.getByRole('button', { name: choice }));
      await editableBody();
      await addTag('mine');
      remoteLabels(['p1', 'p2']);
      await refreshLabels(client, ['p1', 'p2']);

      await clickSave();
      await waitFor(() => expect(labelPuts).toHaveLength(1));
      // A baseline taken at the Edit click ([]) would also send p1.
      expect(labelPuts[0]).toEqual({ addLabels: ['mine'], removeLabels: [] });
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page saved.'));
      expect([...serverPage.labels].sort()).toEqual(['mine', 'p1', 'p2']);
    },
  );

  it('keeps the baseline and the draft when the server refuses the reserved-label write', async () => {
    labelMode = 'refuse';
    const { client } = renderPage();
    await startEditing();
    await addTag('ops');
    await clickSave();
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      'Content saved; the label change was not applied. See the tag control for the reason.',
    ));
    remoteLabels(['peer']);
    await refreshLabels(client, ['peer']);
    expect(screen.getByTestId('remove-tag-ops')).toBeInTheDocument();

    await clickSave();
    await waitFor(() => expect(labelPuts).toHaveLength(2));
    // Same delta again: neither the baseline nor the draft moved, and the
    // peer's tag is not part of it.
    expect(labelPuts[1]).toEqual(labelPuts[0]);
    expect(labelPuts[1]).toEqual({ addLabels: ['ops'], removeLabels: [] });
  });
});

function cachedPage(client: QueryClient) {
  const page = client.getQueryData<{ bodyHtml: string }>(['pages', '42']);
  if (!page) throw new Error('no cached page detail');
  return page;
}

/** The tab becomes visible again and the refetch delivers the body the server holds now. */
async function refreshUntilBody(client: QueryClient, bodyHtml: string) {
  await act(async () => { window.dispatchEvent(new Event('visibilitychange')); });
  await waitFor(() => expect(cachedPage(client).bodyHtml).toBe(bodyHtml));
}

/** Detail reads stop answering: the refetch a Save triggers is still in flight. */
function holdPageReads(): () => void {
  const answer = fetchMock.getMockImplementation()!;
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === '/api/pages/42' && (init?.method ?? 'GET') === 'GET') await released;
    return answer(input, init);
  });
  return release;
}

async function editorClosed() {
  await waitFor(() => expect(document.querySelector('.ProseMirror[contenteditable="true"]')).toBeNull());
}

const LABEL_REFUSED_TOAST = 'Content saved; the label change was not applied. See the tag control for the reason.';

// #2175: an inbound Confluence write with no local edit replaces the body and
// keeps the local version, so the version fence of #1746 passes a save that
// was based on the replaced content. The session also holds the `editBase`
// of the detail that seeded it, in one of three states (use-pages.ts).
describe("PageViewPage ordinary Save carries the editing session's edit base (#2175)", { timeout: 20_000 }, () => {
  beforeEach(() => { serverSendsEditBase = true; });

  it('sends the base the session started from after a refetch shows the inbound content, and is refused', async () => {
    const base = serverEditBase();
    const { client } = renderPage();
    await startEditing();
    await typeText('LOCAL OLD EDIT');
    inboundOverwrite('<p>CONFLUENCE v9</p>');
    await refreshUntilBody(client, '<p>CONFLUENCE v9</p>');
    // The local number did not move: the version fence alone would pass.
    expect(cachedVersion(client)).toBe(1);

    await clickSave();
    await waitForPuts(1);
    expect(puts[0]).toMatchObject({ version: 1, editBase: base });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CONFLICT_TOAST, expect.objectContaining({
      action: expect.objectContaining({ label: 'Reload' }),
    })));
    expect(toast.success).not.toHaveBeenCalled();
    expect(serverPage).toMatchObject({ version: 1, bodyHtml: '<p>CONFLUENCE v9</p>' });
    expect(await editableBody()).toHaveTextContent('LOCAL OLD EDIT');
  });

  it('keeps the base after a 409, so a repeated Save is refused again', async () => {
    const base = serverEditBase();
    const { client } = renderPage();
    await startEditing();
    await typeText('LOCAL OLD EDIT');
    inboundOverwrite('<p>CONFLUENCE v9</p>');
    await clickSave();
    await waitForPuts(1);
    await waitFor(() => expect(conflictToasts()).toHaveLength(1));
    // The update mutation refetches the page after the refused save as well.
    await waitFor(() => expect(cachedPage(client).bodyHtml).toBe('<p>CONFLUENCE v9</p>'));

    await clickSave();
    await waitForPuts(2);
    expect(puts[1]).toMatchObject({ version: 1, editBase: base });
    await waitFor(() => expect(conflictToasts()).toHaveLength(2));
    expect(serverPage.bodyHtml).toBe('<p>CONFLUENCE v9</p>');
  });

  it("adopts the reply's base when a refused label write keeps the session open, and a tag write elsewhere is no conflict", async () => {
    const { client } = renderPage();
    await startEditing();
    await typeText('FIRST EDIT');
    await addTag('ops');
    await clickSave();
    await waitForPuts(1);
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(LABEL_REFUSED_TOAST));
    // What the server answered for the row it wrote: the next save's base.
    const successor = serverEditBase();

    // Another client's tag moves the revision; the title and body stay.
    remoteLabels(['peer']);
    await refreshLabels(client, ['peer']);
    await typeText('SECOND EDIT');
    await clickSave();
    await waitForPuts(2);
    expect(puts[1]).toMatchObject({ version: 2, editBase: successor });
    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(2));
    expect(serverPage.version).toBe(3);
    expect(serverPage.bodyHtml).toContain('SECOND EDIT');
    expect(conflictToasts()).toEqual([]);

    // Its own second write is the base of the third, which an inbound write then invalidates.
    const second = serverEditBase();
    inboundOverwrite('<p>CONFLUENCE v9</p>');
    await clickSave();
    await waitForPuts(3);
    expect(puts[2]).toMatchObject({ version: 3, editBase: second });
    await waitFor(() => expect(conflictToasts()).toHaveLength(1));
    expect(serverPage.bodyHtml).toBe('<p>CONFLUENCE v9</p>');
  });

  it.each(['Restore draft', 'Edit published version'])(
    'seeds the base from the detail shown when %s is chosen',
    async (choice) => {
      seedDraft('<p>STORED DRAFT</p>');
      const { client } = renderPage();
      await startEditing();
      expect(await screen.findByText('Restore draft?')).toBeInTheDocument();
      inboundOverwrite('<p>CONFLUENCE v9</p>');
      await refreshUntilBody(client, '<p>CONFLUENCE v9</p>');
      const baseAtChoice = serverEditBase();
      fireEvent.click(screen.getByRole('button', { name: choice }));
      await typeText('PLUS MINE');
      inboundOverwrite('<p>CONFLUENCE v10</p>');
      await refreshUntilBody(client, '<p>CONFLUENCE v10</p>');

      await clickSave();
      await waitForPuts(1);
      // Not the base at the Edit click and not the live query's: the choice.
      expect(puts[0]).toMatchObject({ version: 1, editBase: baseAtChoice });
      await waitFor(() => expect(conflictToasts()).toHaveLength(1));
      expect(serverPage.bodyHtml).toBe('<p>CONFLUENCE v10</p>');
    },
  );

  it('saves again from a new session once the page was re-read after its own save', async () => {
    const { client } = renderPage();
    await startEditing();
    await typeText('FIRST EDIT');
    await clickSave();
    await waitForPuts(1);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page saved.'));
    await editorClosed();
    await waitFor(() => expect(pageEditBaseState(cachedPage(client))).toEqual({
      status: 'protected', base: serverEditBase(),
    }));
    const base = serverEditBase();

    await startEditing();
    await typeText('SECOND EDIT');
    await clickSave();
    await waitForPuts(2);
    expect(puts[1]).toMatchObject({ version: 2, editBase: base });
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
    expect(conflictToasts()).toEqual([]);
  });

  describe('a server that predates the field', () => {
    beforeEach(() => { serverSendsEditBase = false; });

    it('omits the edit base and keeps saving on the version alone, also after its own save', async () => {
      renderPage();
      await startEditing();
      await typeText('FIRST EDIT');
      await addTag('ops');
      await clickSave();
      await waitForPuts(1);
      expect(puts[0]).toMatchObject({ version: 1 });
      expect(puts[0]).not.toHaveProperty('editBase');
      await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(LABEL_REFUSED_TOAST));

      await typeText('SECOND EDIT');
      await clickSave();
      await waitForPuts(2);
      expect(puts[1]).toMatchObject({ version: 2 });
      expect(puts[1]).not.toHaveProperty('editBase');
      expect(conflictToasts()).toEqual([]);
    });

    it('takes the base a supporting pod answers for its own save and sends it with the next one', async () => {
      renderPage();
      await startEditing();
      await typeText('FIRST EDIT');
      await addTag('ops');
      // The detail came from a previous-release pod; this PUT reaches a new one.
      serverSendsEditBase = true;
      await clickSave();
      await waitForPuts(1);
      expect(puts[0]).not.toHaveProperty('editBase');
      await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(LABEL_REFUSED_TOAST));
      const successor = serverEditBase();

      await typeText('SECOND EDIT');
      await clickSave();
      await waitForPuts(2);
      expect(puts[1]).toMatchObject({ version: 2, editBase: successor });
    });
  });

  describe('an unconfirmed session sends no content PUT', () => {
    // A → B → A. The session read A, saved B, and the reply named no base for
    // B. An inbound write then restores A at the same local version: the
    // version passes and the base from before the save describes the row
    // again, so resending it would overwrite the inbound content without a
    // conflict. Whatever the next PUT's pod would answer, none is sent.
    it.each([
      ['carries no successor (a previous-release pod handled it)', () => { putSuccessor = 'absent'; putIgnoresEditBase = true; }],
      ['carries a malformed successor', () => { putSuccessor = 'malformed'; }],
    ])('after its own save when the reply %s, even though the label write failed and the editor stays open', async (_case, arrange) => {
      const baseA = serverEditBase();
      const { client } = renderPage();
      await startEditing();
      await typeText('B EDIT');
      await addTag('ops');
      arrange();
      await clickSave();
      await waitForPuts(1);
      expect(puts[0]).toMatchObject({ version: 1, editBase: baseA });
      await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(LABEL_REFUSED_TOAST));
      expect(serverPage.version).toBe(2);

      inboundOverwrite(v1Page.bodyHtml);
      await refreshUntilBody(client, v1Page.bodyHtml);
      await typeText('SECOND EDIT');
      // Let the editor's debounced autosave write the draft that Reload must keep.
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY_MS + 500); });
      await clickSave();

      const [, options] = await waitFor(() => {
        const [call] = conflictToasts();
        if (!call) throw new Error('no reload notice');
        return call;
      });
      expect(puts).toHaveLength(1);
      expect(serverPage).toMatchObject({ version: 2, bodyHtml: v1Page.bodyHtml });
      expect(await editableBody()).toHaveTextContent('SECOND EDIT');
      // Asking again changes nothing.
      await clickSave();
      await waitFor(() => expect(conflictToasts()).toHaveLength(2));
      expect(puts).toHaveLength(1);

      // The explicit reseed: Reload, then Restore draft on the re-read detail.
      putSuccessor = 'valid';
      putIgnoresEditBase = false;
      const { action } = options as { action: { label: string; onClick: (event: unknown) => void } };
      act(() => { action.onClick(new MouseEvent('click')); });
      await editorClosed();
      await waitFor(() => expect(pageEditBaseState(cachedPage(client)).status).toBe('protected'));
      const fresh = serverEditBase();
      await startEditing();
      expect(await screen.findByText('Restore draft?')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));
      expect(await editableBody()).toHaveTextContent('SECOND EDIT');
      await clickSave();
      await waitForPuts(2);
      expect(puts[1]).toMatchObject({ version: 2, editBase: fresh });
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page saved.'));
      expect(serverPage.bodyHtml).toContain('SECOND EDIT');
    });

    it('after a 2xx that names no version, which may have written', async () => {
      renderPage();
      await startEditing();
      await typeText('B EDIT');
      nextPutOverride = () => json({ id: 42, title: 'Shared article', source: 'standalone' });
      await clickSave();
      await waitForPuts(1);
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
        'The server did not confirm which version was saved. Reload the page before saving again.',
      ));

      await clickSave();
      await waitFor(() => expect(conflictToasts()).toHaveLength(1));
      expect(puts).toHaveLength(1);
      expect(await editableBody()).toHaveTextContent('B EDIT');
    });

    it.each<[string, () => Response]>([
      ['malformed JSON', () => new Response('{"version":', {
        status: 200, headers: { 'content-type': 'application/json' },
      })],
      ['failed body read', () => new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('Connection lost while reading body')); },
      }), { status: 200, headers: { 'content-type': 'application/json' } })],
      ['failed octet-stream body read', () => new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('Connection lost while reading binary body')); },
      }), { status: 200, headers: { 'content-type': 'application/octet-stream' } })],
      // A Blob is not a JSON save reply even when its bytes contain valid JSON.
      ['a decoded octet-stream blob', () => new Response('{"version":2}', {
        status: 200, headers: { 'content-type': 'application/octet-stream' },
      })],
      ['an empty octet-stream body', () => new Response(null, {
        status: 200, headers: { 'content-type': 'application/octet-stream' },
      })],
      ['an empty JSON body', () => new Response('', {
        status: 200, headers: { 'content-type': 'application/json' },
      })],
      ['JSON null', () => json(null)],
      ['a JSON array', () => json([])],
      ['a JSON string', () => json('{"version":2}')],
      ['plain text', () => new Response('saved', {
        status: 200, headers: { 'content-type': 'text/plain' },
      })],
      ['an unreadable HTML body', () => new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('HTML body connection lost')); },
      }), { status: 200, headers: { 'content-type': 'text/html' } })],
      ['no content type', () => new Response(new TextEncoder().encode('{"version":2}'), { status: 200 })],
      ['no body (HTTP 204)', () => new Response(null, {
        status: 204, headers: { 'content-type': 'application/json' },
      })],
      ['no body (HTTP 205)', () => new Response(null, {
        status: 205, headers: { 'content-type': 'application/octet-stream' },
      })],
    ])(
      'after a committed PUT answers 2xx with %s, until explicitly reseeded',
      async (_failure, response) => {
        const { client } = renderPage();
        await startEditing();
        await typeText('COMMITTED DRAFT');
        await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY_MS + 500); });
        const release = holdPageReads();
        nextPutOverride = () => {
          // Commit first; only the successful HTTP response is broken.
          const submitted = puts[0]!;
          remoteSave(submitted.bodyHtml, { title: submitted.title });
          return response();
        };
        await clickSave();
        await waitForPuts(1);
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
          'The server did not confirm which version was saved. Reload the page before saving again.',
        ));
        expect(serverPage.version).toBe(2);
        expect(serverPage.bodyHtml).toContain('COMMITTED DRAFT');
        expect(pageEditBaseState(cachedPage(client))).toEqual({ status: 'unconfirmed' });
        expect(await editableBody()).toHaveTextContent('COMMITTED DRAFT');
        expect(labelPuts).toEqual([]);
        expect(toast.success).not.toHaveBeenCalled();
        // Keep a genuinely unsaved draft distinct from the committed body,
        // so Reload must offer Restore draft rather than an identical edit.
        await typeText('UNSAVED AFTER REPLY');
        await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY_MS + 500); });

        await clickSave();
        await waitFor(() => expect(conflictToasts()).toHaveLength(1));
        expect(puts).toHaveLength(1);
        release();
        await waitFor(() => expect(pageEditBaseState(cachedPage(client)).status).toBe('protected'));
        // A background confirmation is not a new editing session.
        await clickSave();
        await waitFor(() => expect(conflictToasts()).toHaveLength(2));
        expect(puts).toHaveLength(1);

        const [, options] = conflictToasts()[1]!;
        const { action } = options as { action: { onClick: (event: unknown) => void } };
        act(() => { action.onClick(new MouseEvent('click')); });
        await editorClosed();
        await startEditing();
        expect(await screen.findByText('Restore draft?')).toBeInTheDocument();
        fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));
        expect(await editableBody()).toHaveTextContent('COMMITTED DRAFT');
        expect(await editableBody()).toHaveTextContent('UNSAVED AFTER REPLY');
        await typeText('AFTER RESEED');
        const fresh = serverEditBase();
        await clickSave();
        await waitForPuts(2);
        expect(puts[1]).toMatchObject({ version: 2, editBase: fresh });
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page saved.'));
        expect(serverPage.bodyHtml).toContain('AFTER RESEED');
      },
    );

    it('keeps the session version and edit base after a transport failure, even if the PUT committed', async () => {
      const base = serverEditBase();
      renderPage();
      await startEditing();
      await typeText('UNKNOWN OUTCOME');
      nextPutOverride = () => {
        remoteSave(puts[0]!.bodyHtml);
        throw new TypeError('Failed to fetch');
      };
      await clickSave();
      await waitForPuts(1);
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to fetch'));
      expect(serverPage.version).toBe(2);
      expect(await editableBody()).toHaveTextContent('UNKNOWN OUTCOME');

      await typeText('LATER EDIT');
      await clickSave();
      await waitForPuts(2);
      expect(puts[1]).toMatchObject({ version: 1, editBase: base });
      await waitFor(() => expect(conflictToasts()).toHaveLength(1));
      expect(serverPage.version).toBe(2);
    });

    // The label write succeeds here, so the session ends normally whatever
    // the content reply said about its successor; the next session is then
    // seeded from a cache entry that still holds the submitted body.
    it.each([
      ['a valid successor', () => undefined],
      ['no successor', () => { putSuccessor = 'absent'; putIgnoresEditBase = true; }],
    ])('when it was seeded from the optimistic entry of a finished save that answered %s, before or after the re-read arrives', async (_case, arrange) => {
      labelMode = 'apply';
      const { client } = renderPage();
      await startEditing();
      await typeText('FIRST EDIT');
      await addTag('ops');
      arrange();
      const release = holdPageReads();
      await clickSave();
      await waitForPuts(1);
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page saved.'));
      expect(conflictToasts()).toEqual([]);
      await editorClosed();
      // The cached detail still holds the submitted body; no base describes it.
      expect(pageEditBaseState(cachedPage(client))).toEqual({ status: 'unconfirmed' });

      await startEditing();
      await typeText('SECOND EDIT');
      await clickSave();
      await waitFor(() => expect(conflictToasts()).toHaveLength(1));
      expect(puts).toHaveLength(1);

      // The re-read makes the cache usable for a new session, not for this one.
      release();
      await waitFor(() => expect(pageEditBaseState(cachedPage(client)).status).toBe('protected'));
      await clickSave();
      await waitFor(() => expect(conflictToasts()).toHaveLength(2));
      expect(puts).toHaveLength(1);
      expect(await editableBody()).toHaveTextContent('SECOND EDIT');
    });

    it('when the detail read carried a malformed edit base', async () => {
      detailEditBase = { value: { contentRevision: 20, contentDigest: 'a'.repeat(64) } };
      renderPage();
      await startEditing();
      await typeText('LOCAL EDIT');
      await clickSave();
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CONFLICT_TOAST, expect.objectContaining({
        action: expect.objectContaining({ label: 'Reload' }),
      })));
      expect(puts).toEqual([]);
      expect(await editableBody()).toHaveTextContent('LOCAL EDIT');
    });
  });
});
