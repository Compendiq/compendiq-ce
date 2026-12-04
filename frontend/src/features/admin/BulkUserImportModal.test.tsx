import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { BulkUserImportModal } from './BulkUserImportModal';
import { useAuthStore } from '../../stores/auth-store';

// ── Sonner toast mocks ────────────────────────────────────────────────────
const toastSuccess = vi.fn();
const toastError = vi.fn();
vi.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}));

// ── Enterprise hook mock ──────────────────────────────────────────────────
let mockHasFeature: (f: string) => boolean = () => true;
vi.mock('../../shared/enterprise/use-enterprise', () => ({
  useEnterprise: () => ({
    isEnterprise: true,
    hasFeature: (f: string) => mockHasFeature(f),
    ui: null,
    license: null,
    isLoading: false,
  }),
}));

// ── Fixtures ──────────────────────────────────────────────────────────────

const ADMIN = { id: 'admin-1', username: 'admin', role: 'admin' as const };
const OTHER = { id: 'admin-2', username: 'other', role: 'admin' as const };
const LEGACY = '/api/admin/users/bulk/import';
const V2 = '/api/admin/users/bulk/import/v2';

/** The body Fastify answers for an unregistered route (captured from fastify.inject). */
const FASTIFY_V2_NOT_FOUND = {
  message: 'Route POST:/api/admin/users/bulk/import/v2 not found',
  error: 'Not Found',
  statusCode: 404,
};

const SUMMARY = { total: 3, valid: 2, invalid: 1, wouldCreate: 1, wouldUpdate: 1, wouldSkip: 0 };

interface RowOpts { username: string; existing?: 'none' | 'username' | 'email'; initialPassword?: string; sendInvitation?: boolean }

function previewRow({ username, existing = 'none', initialPassword, sendInvitation = true }: RowOpts) {
  return {
    row: {
      username, email: `${username}@corp.com`, role: 'user', sendInvitation,
      ...(initialPassword ? { initialPassword } : {}),
    },
    errors: [],
    existing,
  };
}

/** alice: invited with a generated password; broken: invalid; bob: existing admin. */
const DEFAULT_PREVIEW = {
  rows: [
    previewRow({ username: 'alice' }),
    { row: null, errors: ['email: Invalid email address'], existing: 'none' },
    { ...previewRow({ username: 'bob', existing: 'username' }), row: { ...previewRow({ username: 'bob' }).row, role: 'admin' } },
  ],
  summary: SUMMARY,
};

/** Every valid row has an initial password: the existing route. */
const PASSWORD_ONLY_PREVIEW = {
  rows: [
    previewRow({ username: 'carol', initialPassword: 'Supplied-Pass-1' }),
    previewRow({ username: 'dave', sendInvitation: false, initialPassword: 'Supplied-Pass-2' }),
  ],
  summary: { total: 2, valid: 2, invalid: 0, wouldCreate: 2, wouldUpdate: 0, wouldSkip: 0 },
};

const LEGACY_RESULT = { created: 1, updated: 1, skipped: 0, errors: [] };

function handoverResult(passwords: Array<{ row: number; username: string; temporaryPassword: string }>) {
  return { ...LEGACY_RESULT, created: passwords.length, handoverVersion: 1, temporaryPasswords: passwords };
}

const SAMPLE_CSV =
  'username,email,role\nalice,alice@corp.com,user\nbroken,not-an-email,user\nbob,bob@corp.com,admin\n';

// ── fetch mock ────────────────────────────────────────────────────────────

type Reply = Response | Promise<Response>;

interface Call { url: string; method: string; init?: RequestInit }

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

interface Handlers {
  preview?: () => Reply;
  settings?: () => Reply;
  legacy?: () => Reply;
  v2?: () => Reply;
}

let calls: Call[] = [];

function mockFetch(handlers: Handlers = {}) {
  calls = [];
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as Request).url;
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method, init });
    if (url === '/api/admin/users/bulk/preview' && method === 'POST') {
      return handlers.preview?.() ?? json(200, DEFAULT_PREVIEW);
    }
    if (url === '/api/settings' && method === 'GET') {
      return handlers.settings?.() ?? json(200, SETTINGS_OK);
    }
    if (url === LEGACY && method === 'POST') return handlers.legacy?.() ?? json(200, LEGACY_RESULT);
    if (url === V2 && method === 'POST') return handlers.v2?.() ?? json(200, handoverResult([]));
    return new Response('Not found', { status: 404 });
  });
}

const applyPosts = () => calls.filter((c) => c.method === 'POST' && (c.url === LEGACY || c.url === V2));
const settingsGets = () => calls.filter((c) => c.url === '/api/settings');

// ── Render helpers ────────────────────────────────────────────────────────

function renderModal(opts: { onClose?: () => void; open?: boolean } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  const onClose = opts.onClose ?? vi.fn();
  const ui = (open: boolean) => (
    <QueryClientProvider client={queryClient}>
      <BulkUserImportModal open={open} onClose={onClose} />
    </QueryClientProvider>
  );
  const view = render(ui(opts.open ?? true));
  return { ...view, queryClient, invalidate, onClose, setOpen: (open: boolean) => view.rerender(ui(open)) };
}

/** The Users page shape: a trigger button that owns focus return. */
function Harness({ children }: { children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={ref} type="button" onClick={() => setOpen(true)}>Bulk import</button>
      <BulkUserImportModal open={open} onClose={() => setOpen(false)} returnFocusRef={ref} />
      {children}
    </>
  );
}

function uploadCsv(text: string, file = new File([text], 'users.csv', { type: 'text/csv' })) {
  const input = screen.getByTestId('bulk-import-file-input') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  fireEvent.change(input);
}

async function toPreview(csv = SAMPLE_CSV) {
  uploadCsv(csv);
  await screen.findByTestId('bulk-import-preview');
}

const submit = () => fireEvent.click(screen.getByTestId('bulk-import-submit'));
const pressEscape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

/** The fields of `GET /settings` the session preflight recognises (plus one more, as served). */
const SETTINGS_OK = { hasConfluencePat: false, selectedSpaces: [], confluenceEnabled: true, theme: 'graphite' };

const TABBABLE = 'a[href],button:not([disabled]),input:not([disabled]),select,textarea,[tabindex]';

/**
 * One Tab press without user-event: the keydown goes to the focused element
 * first (so a trap that handles Tab can prevent it), then focus moves to the
 * next tab stop in document order, as the browser does.
 */
function pressTab() {
  const from = document.activeElement as HTMLElement;
  if (!fireEvent.keyDown(from, { key: 'Tab' })) return;
  const stops = [...document.querySelectorAll<HTMLElement>(TABBABLE)]
    .filter((el) => el.tabIndex >= 0 && !el.closest('[aria-hidden=true]'));
  stops.find((el) => from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)?.focus();
}

function expectNoSuccessOutcome() {
  expect(toastSuccess).not.toHaveBeenCalled();
  expect(screen.queryByTestId('bulk-import-result')).not.toBeInTheDocument();
}

describe('BulkUserImportModal', () => {
  beforeEach(() => {
    useAuthStore.getState().setAuth('token-admin-1', ADMIN);
    mockHasFeature = () => true;
    toastSuccess.mockClear();
    toastError.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useAuthStore.getState().clearAuth();
  });

  it('returns null when bulk_user_operations feature is not licensed', () => {
    mockHasFeature = () => false;
    const { container } = renderModal();
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByTestId('bulk-import-modal')).not.toBeInTheDocument();
  });

  it('renders the file picker when feature is licensed and modal is open', () => {
    renderModal();
    expect(screen.getByTestId('bulk-import-modal')).toBeInTheDocument();
    expect(screen.getByTestId('bulk-import-pick')).toBeInTheDocument();
  });

  it('uploads CSV and renders preview rows + summary chips', async () => {
    mockFetch();
    renderModal();
    await toPreview();

    const summary = screen.getByTestId('bulk-import-summary');
    expect(summary).toHaveTextContent('2 valid');
    expect(summary).toHaveTextContent('1 invalid');
    expect(summary).toHaveTextContent('1 new');
    expect(screen.getByTestId('bulk-import-row-1-invalid')).toHaveTextContent('Invalid email');
    // Rows carry the CSV row number: the header is row 1.
    expect(screen.getByTestId('bulk-import-row-0')).toHaveTextContent(/^2alice/);
    expect(screen.getByTestId('bulk-import-row-2')).toHaveTextContent(/^4bob/);
  });

  it('the matching-row count and row status follow the selected mode', async () => {
    mockFetch();
    renderModal();
    await toPreview();
    const summary = screen.getByTestId('bulk-import-summary');

    // Create only (default): a matching row is skipped and reported, never updated.
    expect(summary).toHaveTextContent('1 will be skipped');
    expect(summary).not.toHaveTextContent('will update');
    expect(screen.getByTestId('bulk-import-row-2-dup')).toHaveTextContent('existing username · skipped');
    expect(screen.getByTestId('bulk-import-mode')).toHaveTextContent('skipped and reported; the other rows are still created');

    fireEvent.click(screen.getByTestId('bulk-import-mode-upsert'));
    expect(summary).toHaveTextContent('1 will update');
    expect(summary).not.toHaveTextContent('skipped');
    expect(screen.getByTestId('bulk-import-row-2-dup')).toHaveTextContent('existing username · will update');
  });

  it('a preview row with sendInvitation omitted counts as invited: /v2 is the only dispatch', async () => {
    const withoutFlag = { username: 'frank', email: 'frank@corp.com', role: 'user' };
    mockFetch({
      preview: () => json(200, {
        rows: [{ row: withoutFlag, errors: [], existing: 'none' }],
        summary: { total: 1, valid: 1, invalid: 0, wouldCreate: 1, wouldUpdate: 0, wouldSkip: 0 },
      }),
    });
    renderModal();
    await toPreview();
    submit();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Bulk import complete'));
    expect(applyPosts().map((c) => c.url)).toEqual([V2]);
  });

  it.each([
    ['a malformed preview', () => json(200, { rows: 'not-a-list', summary: SUMMARY })],
    ['a preview row outside the contract', () => json(200, { rows: [{ row: { username: 'x' }, errors: [], existing: 'none' }], summary: SUMMARY })],
    ['a bodyless preview (204)', () => new Response(null, { status: 204 })],
    ['an HTML preview', () => new Response('<html>sign in</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })],
    ['an empty preview', () => json(200, { rows: [], summary: { total: 0, valid: 0, invalid: 0, wouldCreate: 0, wouldUpdate: 0, wouldSkip: 0 } })],
  ])('%s shows a fixed preview error and allows no apply', async (_label, reply) => {
    mockFetch({ preview: reply });
    renderModal();
    uploadCsv(SAMPLE_CSV);
    const failed = await screen.findByTestId('bulk-import-error');
    expect(failed).toHaveTextContent(/cannot read|no rows/);
    expect(failed).not.toHaveTextContent(/not-a-list|sign in/);
    expect(screen.queryByTestId('bulk-import-submit')).not.toBeInTheDocument();
    expect(applyPosts()).toHaveLength(0);
    expect(settingsGets()).toHaveLength(0);
  });

  it('shows inline error on 400 from preview', async () => {
    mockFetch({ preview: () => json(400, { error: 'csv_too_large', message: 'CSV exceeds 50k rows' }) });
    renderModal();
    uploadCsv(SAMPLE_CSV);
    expect(await screen.findByTestId('bulk-import-error')).toHaveTextContent('CSV exceeds 50k rows');
    expect(screen.queryByTestId('bulk-import-requires-enterprise')).not.toBeInTheDocument();
  });

  it('shows "requires Enterprise" when preview route 404s (CE-only mode)', async () => {
    mockFetch({ preview: () => json(404, { error: 'route_not_found' }) });
    renderModal();
    uploadCsv(SAMPLE_CSV);
    expect(await screen.findByTestId('bulk-import-requires-enterprise')).toHaveTextContent('require Enterprise');
  });

  describe('route choice and outcomes', () => {
    it('a file with a generated-password invitation goes to /v2, even when that row exists at preview', async () => {
      mockFetch({
        preview: () => json(200, {
          rows: [
            previewRow({ username: 'erin', existing: 'username' }),
            previewRow({ username: 'carol', initialPassword: 'Supplied-Pass-1' }),
          ],
          summary: { total: 2, valid: 2, invalid: 0, wouldCreate: 1, wouldUpdate: 1, wouldSkip: 0 },
        }),
      });
      renderModal();
      await toPreview();
      fireEvent.click(screen.getByTestId('bulk-import-mode-upsert'));
      submit();

      await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Bulk import complete'));
      expect(applyPosts().map((c) => c.url)).toEqual([V2]);
      const sent = applyPosts()[0]!.init!;
      expect(JSON.parse(sent.body as string)).toEqual({ csv: SAMPLE_CSV, mode: 'upsert' });
      expect(sent.redirect).toBe('error');
      expect(sent.signal).toBeInstanceOf(AbortSignal);
      const headers = new Headers(sent.headers);
      expect(headers.get('Authorization')).toBe('Bearer token-admin-1');
      expect(headers.get('Content-Type')).toBe('application/json');
      expect(headers.get('X-Compendiq-Client-Protocol')).toBe('1');
    });

    it('the session is freshened with one authenticated, uncached GET before the single POST', async () => {
      mockFetch();
      renderModal();
      await toPreview();
      submit();
      await waitFor(() => expect(applyPosts()).toHaveLength(1));
      const preflight = settingsGets();
      expect(preflight).toHaveLength(1);
      expect(preflight[0]!.init?.cache).toBe('no-store');
      expect(preflight[0]!.init?.redirect).toBe('error');
      expect(new Headers(preflight[0]!.init?.headers).get('Authorization')).toBe('Bearer token-admin-1');
      expect(calls.indexOf(preflight[0]!)).toBeLessThan(calls.indexOf(applyPosts()[0]!));
    });

    it('supplied-password-only file → existing route → legacy 200: invalidate, toast, close', async () => {
      mockFetch({ preview: () => json(200, PASSWORD_ONLY_PREVIEW) });
      const { invalidate, onClose } = renderModal();
      await toPreview();
      submit();

      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(applyPosts().map((c) => c.url)).toEqual([LEGACY]);
      expect(toastSuccess).toHaveBeenCalledWith('Bulk import complete');
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['admin', 'users'] });
    });

    it('acknowledged /v2 with an empty list: invalidate, toast, close', async () => {
      mockFetch({ v2: () => json(200, handoverResult([])) });
      const { invalidate, onClose } = renderModal();
      await toPreview();
      submit();
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(toastSuccess).toHaveBeenCalledWith('Bulk import complete');
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['admin', 'users'] });
    });

    it('/v2 answering the framework 404: a refusal, nothing created, no call to the old route', async () => {
      mockFetch({ v2: () => json(404, FASTIFY_V2_NOT_FOUND) });
      const { invalidate, onClose } = renderModal();
      await toPreview();
      submit();

      const refused = await screen.findByTestId('bulk-import-refused');
      expect(refused).toHaveTextContent('nothing was imported');
      expect(applyPosts().map((c) => c.url)).toEqual([V2]);
      expect(invalidate).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.queryByTestId('bulk-import-unknown')).not.toBeInTheDocument();
      expect(screen.getByTestId('bulk-import-submit')).toBeEnabled();
    });

    it('a known 400 limit refusal keeps the preview and names the server reason', async () => {
      mockFetch({
        v2: () => json(400, {
          error: 'too_many_invitations',
          detail: 'This file has 51 invitations; the limit is 50.',
          message: 'This file has 51 invitations; the limit is 50. Split the file or set initialPassword.',
        }),
      });
      renderModal();
      await toPreview();
      submit();
      expect(await screen.findByTestId('bulk-import-refused')).toHaveTextContent('the limit is 50');
      expect(screen.getByTestId('bulk-import-preview')).toBeInTheDocument();
      expect(applyPosts()).toHaveLength(1);
      expect(toastError).not.toHaveBeenCalled();
    });

    it.each([
      ['an expired session (401 envelope)', 401, { error: 'UnauthorizedError', message: 'Invalid or expired token', statusCode: 401 }],
      ['a non-admin (403 envelope)', 403, { error: 'ForbiddenError', message: 'Admin access required', statusCode: 403 }],
      ['the licence gate', 403, { error: 'EnterpriseRequired', message: 'requires an enterprise license', statusCode: 403 }],
      ['a validation refusal with its detail', 400, { error: 'invalid_csv', detail: 'Row 3: email is required' }],
    ])('%s is a refusal: one POST, no replay, no unknown step', async (_label, status, body) => {
      mockFetch({ v2: () => json(status, body) });
      const { invalidate } = renderModal();
      await toPreview();
      submit();
      expect(await screen.findByTestId('bulk-import-refused')).toHaveTextContent(/nothing was imported/i);
      expect(applyPosts()).toHaveLength(1);
      expect(settingsGets()).toHaveLength(1);
      expect(invalidate).not.toHaveBeenCalled();
    });

    it('the old-route reload refusal on the existing route is a refusal', async () => {
      mockFetch({
        preview: () => json(200, PASSWORD_ONLY_PREVIEW),
        legacy: () => json(400, { error: 'client_reload_required', detail: 'reload', message: 'Reload the page, then import again.' }),
      });
      renderModal();
      await toPreview();
      submit();
      expect(await screen.findByTestId('bulk-import-refused')).toHaveTextContent('Reload the page');
      expect(applyPosts().map((c) => c.url)).toEqual([LEGACY]);
    });

    it.each([
      ['/v2', 'the reload refusal, which only the existing route sends', { error: 'client_reload_required', detail: 'reload', message: 'Reload the page.' }],
      ['/v2', 'a bare validation code', { error: 'invalid_request' }],
      ['/v2', 'a validation code with only a gateway message', { error: 'invalid_request', message: 'Bad Request' }],
      ['/v2', 'the limit refusal without its message', { error: 'too_many_invitations', detail: '51 > 50' }],
      ['/v2', 'a bare limit code', { error: 'too_many_invitations' }],
      ['the existing route', 'the limit refusal, which only /v2 sends', { error: 'too_many_invitations', detail: '51 > 50', message: 'Split the file.' }],
      ['the existing route', 'a bare reload code', { error: 'client_reload_required' }],
    ])('%s answering %s is unknown: list invalidated, no retry control', async (route, _label, body) => {
      const legacy = route !== '/v2';
      mockFetch({
        ...(legacy ? { preview: () => json(200, PASSWORD_ONLY_PREVIEW), legacy: () => json(400, body) } : { v2: () => json(400, body) }),
      });
      const { invalidate } = renderModal();
      await toPreview();
      submit();
      expect(await screen.findByTestId('bulk-import-unknown')).toHaveTextContent('accounts may have been created');
      expect(screen.queryByTestId('bulk-import-refused')).not.toBeInTheDocument();
      expect(screen.queryByTestId('bulk-import-submit')).not.toBeInTheDocument();
      expect(applyPosts().map((c) => c.url)).toEqual([legacy ? LEGACY : V2]);
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['admin', 'users'] });
    });

    it.each([
      ['a network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
      ['a 500', () => json(500, { error: 'InternalServerError', message: 'Internal Server Error', statusCode: 500 })],
      ['a non-200 2xx', () => json(201, handoverResult([]))],
      ['an unreadable 4xx (proxy HTML)', () => new Response('<html>Bad gateway</html>', { status: 400, headers: { 'Content-Type': 'text/html' } })],
      ['an unrecognised 4xx', () => json(400, { error: 'something_else', detail: 'x' })],
      ['a 429', () => json(429, { error: 'TooManyRequestsError', message: 'Rate limit exceeded', statusCode: 429 })],
      ['an arbitrary 404', () => json(404, { error: 'Not Found', message: 'Not Found', statusCode: 404 })],
      ['a schema-invalid 200', () => json(200, { ...LEGACY_RESULT, handoverVersion: 1 })],
      ['a valid legacy body from /v2', () => json(200, LEGACY_RESULT)],
    ])('/v2 answering %s is an unknown outcome: no success, no retry, no fallback', async (_label, reply) => {
      mockFetch({ v2: reply });
      const { invalidate } = renderModal();
      await toPreview();
      submit();

      const unknown = await screen.findByTestId('bulk-import-unknown');
      expect(unknown).toHaveTextContent('accounts may have been created');
      expect(unknown).toHaveTextContent('delete that user and create them again');
      expect(unknown).not.toHaveTextContent(/Failed to fetch|Bad gateway|something_else|Unexpected token/);
      expectNoSuccessOutcome();
      expect(applyPosts().map((c) => c.url)).toEqual([V2]);
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['admin', 'users'] });
      expect(toastError).not.toHaveBeenCalled();
    });

    it('a malformed legacy 200 from the existing route is an unknown outcome', async () => {
      mockFetch({ preview: () => json(200, PASSWORD_ONLY_PREVIEW), legacy: () => json(200, { created: 'two' }) });
      const { onClose } = renderModal();
      await toPreview();
      submit();
      expect(await screen.findByTestId('bulk-import-unknown')).toBeInTheDocument();
      expectNoSuccessOutcome();
      expect(applyPosts().map((c) => c.url)).toEqual([LEGACY]);

      // The unknown step holds no passwords and closes without confirmation.
      fireEvent.click(screen.getByTestId('bulk-import-unknown-close'));
      expect(onClose).toHaveBeenCalled();
    });

    it('an over-limit preview says so and blocks Apply', async () => {
      mockFetch({
        preview: () => json(200, {
          ...DEFAULT_PREVIEW,
          invitationHandover: { version: 1, maxInvitationsPerImport: 50, wouldInvite: 51 },
        }),
      });
      renderModal();
      await toPreview();
      expect(screen.getByTestId('bulk-import-over-limit')).toHaveTextContent('at most 50');
      expect(screen.getByTestId('bulk-import-submit')).toBeDisabled();
      submit();
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    });
  });

  describe('single dispatch (R4-01)', () => {
    it('a held preflight with a double click starts one preflight and one POST', async () => {
      const preflight = deferred<Response>();
      mockFetch({ settings: () => preflight.promise });
      renderModal();
      await toPreview();
      submit();
      submit();
      fireEvent.click(screen.getByTestId('bulk-import-submit'));
      expect(settingsGets()).toHaveLength(1);
      expect(applyPosts()).toHaveLength(0);

      await act(async () => { preflight.resolve(json(200, SETTINGS_OK)); });
      await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
      expect(settingsGets()).toHaveLength(1);
      expect(applyPosts()).toHaveLength(1);
    });

    it('an account change during a held preflight sends no POST and shows no unknown warning', async () => {
      const preflight = deferred<Response>();
      mockFetch({ settings: () => preflight.promise });
      renderModal();
      await toPreview();
      submit();
      await waitFor(() => expect(settingsGets()).toHaveLength(1));

      act(() => { useAuthStore.getState().setAuth('token-admin-2', OTHER); });
      await act(async () => { preflight.resolve(json(200, SETTINGS_OK)); });

      await waitFor(() => expect(screen.getByTestId('bulk-import-pick')).toBeInTheDocument());
      expect(applyPosts()).toHaveLength(0);
      expect(screen.queryByTestId('bulk-import-unknown')).not.toBeInTheDocument();
      expect(screen.queryByText(/may have been created/)).not.toBeInTheDocument();
    });

    it.each([
      ['a server error', () => json(500, { error: 'InternalServerError', message: 'Internal Server Error', statusCode: 500 })],
      ['an HTML 200 (a sign-in page)', () => new Response('<html>Sign in</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })],
      ['an empty response', () => new Response(null, { status: 204 })],
      ['unexpected JSON', () => json(200, { ok: true })],
      ['a redirect', () => Promise.reject(new TypeError('Failed to fetch: redirect mode is error'))],
    ])('a preflight answered by %s sends no POST and says nothing was sent', async (_label, reply) => {
      mockFetch({ settings: reply });
      renderModal();
      await toPreview();
      submit();
      expect(await screen.findByTestId('bulk-import-refused')).toHaveTextContent('nothing was sent');
      expect(applyPosts()).toHaveLength(0);
      expect(screen.queryByTestId('bulk-import-unknown')).not.toBeInTheDocument();
      expect(screen.queryByText(/may have been created/)).not.toBeInTheDocument();
      expect(screen.getByTestId('bulk-import-submit')).toBeEnabled();
    });

    it.each([
      ['Back', () => fireEvent.click(screen.getByTestId('bulk-import-back'))],
      ['Close', () => fireEvent.click(screen.getByTestId('bulk-import-close'))],
      ['Escape', () => pressEscape()],
    ])('%s during a pending preflight cancels: zero POSTs even when the preflight settles later', async (label, cancel) => {
      const preflight = deferred<Response>();
      mockFetch({ settings: () => preflight.promise });
      const { onClose } = renderModal();
      await toPreview();
      submit();
      await waitFor(() => expect(settingsGets()).toHaveLength(1));
      expect(screen.getByTestId('bulk-import-applying-note')).toHaveTextContent('Nothing has been sent yet');
      expect(screen.getByTestId('bulk-import-back')).toBeEnabled();
      expect(screen.getByTestId('bulk-import-close')).toBeEnabled();
      const signal = settingsGets()[0]!.init!.signal!;

      cancel();
      expect(signal.aborted).toBe(true);
      if (label === 'Back') expect(screen.getByTestId('bulk-import-pick')).toBeInTheDocument();
      else expect(onClose).toHaveBeenCalled();
      await act(async () => { preflight.resolve(json(200, SETTINGS_OK)); });

      expect(applyPosts()).toHaveLength(0);
      expect(screen.queryByTestId('bulk-import-unknown')).not.toBeInTheDocument();
      expect(toastSuccess).not.toHaveBeenCalled();
    });

    it('a delayed 401 while the account changes: exactly one POST, none as the second account, nothing shown', async () => {
      const apply = deferred<Response>();
      mockFetch({ v2: () => apply.promise });
      const { invalidate } = renderModal();
      await toPreview();
      submit();
      await waitFor(() => expect(applyPosts()).toHaveLength(1));

      act(() => { useAuthStore.getState().setAuth('token-admin-2', OTHER); });
      await act(async () => {
        apply.resolve(json(401, { error: 'UnauthorizedError', message: 'Invalid or expired token', statusCode: 401 }));
      });

      await waitFor(() => expect(screen.getByTestId('bulk-import-pick')).toBeInTheDocument());
      expect(applyPosts()).toHaveLength(1);
      expect(new Headers(applyPosts()[0]!.init!.headers).get('Authorization')).toBe('Bearer token-admin-1');
      expect(calls.some((c) => new Headers(c.init?.headers).get('Authorization') === 'Bearer token-admin-2')).toBe(false);
      expect(screen.queryByTestId('bulk-import-refused')).not.toBeInTheDocument();
      expect(screen.queryByTestId('bulk-import-unknown')).not.toBeInTheDocument();
      expect(invalidate).not.toHaveBeenCalled();
      expect(toastSuccess).not.toHaveBeenCalled();
      expect(toastError).not.toHaveBeenCalled();
    });

    it.each([
      ['Back', () => screen.getByTestId('bulk-import-back')],
      ['Close', () => screen.getByTestId('bulk-import-close')],
      ['Escape', null],
    ] as const)('%s queued at the dispatch boundary cannot abort the sent POST (EE-06)', async (_label, target) => {
      const preflight = deferred<Response>();
      const apply = deferred<Response>();
      let fired = false;
      // The dismissal lands right after the handler has sent the POST and
      // before React commits the dispatched controls: a microtask queued from
      // inside the fetch call, while the preflight render (Back, Close and
      // Escape enabled) is still the committed one.
      const dismiss = () => {
        const control = target?.();
        expect(control?.hasAttribute('disabled') ?? false).toBe(false);
        if (control) fireEvent.click(control);
        else pressEscape();
        fired = true;
      };
      mockFetch({
        settings: () => preflight.promise,
        v2: () => { queueMicrotask(dismiss); return apply.promise; },
      });
      const { onClose } = renderModal();
      await toPreview();
      submit();
      await waitFor(() => expect(settingsGets()).toHaveLength(1));

      preflight.resolve(json(200, SETTINGS_OK));
      await waitFor(() => expect(fired).toBe(true));

      expect(applyPosts()).toHaveLength(1);
      expect(applyPosts()[0]!.init!.signal!.aborted).toBe(false);
      expect(onClose).not.toHaveBeenCalled();

      await act(async () => {
        apply.resolve(json(200, handoverResult([{ row: 2, username: 'alice', temporaryPassword: 'fake-pass-race' }])));
      });
      expect(await screen.findByTestId('bulk-import-result')).toHaveTextContent('fake-pass-race');
      expect(applyPosts()).toHaveLength(1);
    });

    describe('a dismissal queued as the apply response settles (CE-09)', () => {
      beforeEach(() => {
        // jsdom has no scrollIntoView; the discard confirmation calls it (O1).
        Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() });
      });

      /** A response whose body resolves in microtasks only, so the whole handler runs before React commits. */
      function settledResponse(status: number, body: unknown): Response {
        const res = json(status, body);
        const text = JSON.stringify(body);
        Object.defineProperty(res, 'text', { value: () => Promise.resolve(text) });
        return res;
      }

      const DISMISSALS = [
        ['Escape', () => pressEscape()],
        ['an outside click', () => fireEvent.pointerDown(screen.getByTestId('bulk-import-overlay'))],
        ['Close', () => fireEvent.click(screen.getByTestId('bulk-import-close'))],
      ] as const;

      /**
       * Releases the held POST and, after enough microtask hops for the handler
       * to parse the answer and schedule its outcome but before React's commit
       * task, delivers the dismissal. Returns whether the importing screen was
       * still the committed one at that moment.
       */
      async function settleWithDismissal(apply: { resolve: (r: Response) => void }, response: Response, dismiss: () => void) {
        let stillImporting = false;
        apply.resolve(response);
        let hop: Promise<void> = Promise.resolve();
        for (let i = 0; i < 25; i++) hop = hop.then(() => undefined);
        await hop.then(() => {
          stillImporting = screen.queryByTestId('bulk-import-applying-note') !== null;
          dismiss();
        });
        return stillImporting;
      }

      async function toDispatched() {
        const apply = deferred<Response>();
        mockFetch({ v2: () => apply.promise });
        const view = renderModal();
        await toPreview();
        submit();
        await screen.findByText('Importing. The dialog stays open until the server answers.');
        return { apply, ...view };
      }

      it.each(DISMISSALS)('%s as a password response settles: the password stays, a later Escape asks first', async (_label, dismiss) => {
        const { apply, onClose } = await toDispatched();
        const atBoundary = await settleWithDismissal(
          apply,
          settledResponse(200, handoverResult([{ row: 2, username: 'alice', temporaryPassword: 'fake-pass-settle' }])),
          dismiss,
        );
        expect(atBoundary).toBe(true);
        expect(await screen.findByTestId('bulk-import-result')).toHaveTextContent('fake-pass-settle');
        expect(onClose).not.toHaveBeenCalled();
        pressEscape();
        expect(screen.getByTestId('bulk-import-discard-confirm')).toHaveTextContent('cannot be shown again');
        expect(onClose).not.toHaveBeenCalled();
      });

      it.each(DISMISSALS)('%s as an unknown outcome settles: the unknown screen is shown', async (_label, dismiss) => {
        const { apply, onClose } = await toDispatched();
        const atBoundary = await settleWithDismissal(
          apply,
          settledResponse(500, { error: 'InternalServerError', message: 'Internal Server Error', statusCode: 500 }),
          dismiss,
        );
        expect(atBoundary).toBe(true);
        expect(await screen.findByTestId('bulk-import-unknown')).toHaveTextContent('accounts may have been created');
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.click(screen.getByTestId('bulk-import-unknown-close'));
        expect(onClose).toHaveBeenCalledTimes(1);
      });

      it.each(DISMISSALS)('%s as a refusal settles: the refusal is shown', async (_label, dismiss) => {
        const { apply, onClose } = await toDispatched();
        const atBoundary = await settleWithDismissal(
          apply,
          settledResponse(400, { error: 'too_many_invitations', detail: '51 > 50', message: 'This file has 51 invitations; the limit is 50.' }),
          dismiss,
        );
        expect(atBoundary).toBe(true);
        expect(await screen.findByTestId('bulk-import-refused')).toHaveTextContent('the limit is 50');
        expect(onClose).not.toHaveBeenCalled();
      });

      it.each(DISMISSALS)('%s as an acknowledgment without passwords settles: the success toast, then the dialog closes', async (_label, dismiss) => {
        const { apply, onClose } = await toDispatched();
        const atBoundary = await settleWithDismissal(apply, settledResponse(200, handoverResult([])), dismiss);
        expect(atBoundary).toBe(true);
        // The test parent keeps the dialog open, so a dismissal arriving after
        // the import itself closed it may ask to close once more; harmless.
        await waitFor(() => expect(onClose).toHaveBeenCalled());
        expect(toastSuccess).toHaveBeenCalledTimes(1);
        expect(toastSuccess).toHaveBeenCalledWith('Bulk import complete');
      });
    });

    it('Apply is not dismissable: Escape, outside click and close are inert and say why', async () => {
      const apply = deferred<Response>();
      mockFetch({ v2: () => apply.promise });
      const { onClose } = renderModal();
      await toPreview();
      submit();
      await waitFor(() => expect(applyPosts()).toHaveLength(1));

      expect(screen.getByTestId('bulk-import-applying-note')).toHaveTextContent('stays open until the server answers');
      pressEscape();
      fireEvent.pointerDown(screen.getByTestId('bulk-import-overlay'));
      fireEvent.click(screen.getByTestId('bulk-import-close'));
      expect(screen.getByTestId('bulk-import-close')).toBeDisabled();
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId('bulk-import-modal')).toBeInTheDocument();

      await act(async () => { apply.resolve(json(200, handoverResult([]))); });
      await waitFor(() => expect(onClose).toHaveBeenCalled());
    });

    it('unmount aborts the dispatched apply and discards its result', async () => {
      const apply = deferred<Response>();
      mockFetch({ v2: () => apply.promise });
      const { unmount } = renderModal();
      await toPreview();
      submit();
      await waitFor(() => expect(applyPosts()).toHaveLength(1));
      const signal = applyPosts()[0]!.init!.signal!;

      unmount();
      expect(signal.aborted).toBe(true);
      await act(async () => { apply.resolve(json(200, handoverResult([{ row: 2, username: 'alice', temporaryPassword: 'fake-pass-0001' }]))); });
      expect(toastSuccess).not.toHaveBeenCalled();
      expect(document.body).not.toHaveTextContent('fake-pass-0001');
    });

    it('a delayed file read is fenced after close and reopen', async () => {
      mockFetch();
      const { setOpen } = renderModal();
      const read = deferred<string>();
      const file = new File([SAMPLE_CSV], 'users.csv', { type: 'text/csv' });
      Object.defineProperty(file, 'text', { value: () => read.promise });
      uploadCsv(SAMPLE_CSV, file);
      expect(screen.getByTestId('bulk-import-previewing')).toBeInTheDocument();

      setOpen(false);
      setOpen(true);
      await act(async () => { read.resolve(SAMPLE_CSV); });

      expect(screen.getByTestId('bulk-import-pick')).toBeInTheDocument();
      expect(calls.filter((c) => c.url.endsWith('/bulk/preview'))).toHaveLength(0);
    });

    it('a delayed apply is fenced after close and reopen', async () => {
      const apply = deferred<Response>();
      mockFetch({ v2: () => apply.promise });
      const { setOpen } = renderModal();
      await toPreview();
      submit();
      await waitFor(() => expect(applyPosts()).toHaveLength(1));

      setOpen(false);
      setOpen(true);
      await act(async () => {
        apply.resolve(json(200, handoverResult([{ row: 2, username: 'alice', temporaryPassword: 'fake-pass-0002' }])));
      });

      expect(screen.getByTestId('bulk-import-pick')).toBeInTheDocument();
      expect(screen.queryByTestId('bulk-import-result')).not.toBeInTheDocument();
      expect(document.body).not.toHaveTextContent('fake-pass-0002');
    });
  });

  describe('result step', () => {
    const PASSWORDS = [
      { row: 2, username: 'alice', temporaryPassword: 'fake-pass-aaaa' },
      { row: 4, username: '-dash,user', temporaryPassword: 'fake-pass-bbbb' },
    ];

    let blobs: Blob[];
    let revoke: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      blobs = [];
      revoke = vi.fn();
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true, writable: true,
        value: vi.fn((blob: Blob) => { blobs.push(blob); return `blob:test-${blobs.length}`; }),
      });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revoke });
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      // jsdom has no layout and no scrollIntoView; the call is asserted, the
      // resulting scroll position cannot be (it was measured in a browser, O1).
      Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() });
    });

    async function toResult(passwords = PASSWORDS) {
      mockFetch({ v2: () => json(200, handoverResult(passwords)) });
      const view = renderModal();
      await toPreview();
      submit();
      await screen.findByTestId('bulk-import-result');
      return view;
    }

    it('shows counts, the warning and the exact usernames and passwords; nothing reaches a cache or a toast', async () => {
      const { queryClient, invalidate } = await toResult();
      expect(screen.getByTestId('bulk-import-result-counts')).toHaveTextContent('2 created');
      expect(screen.getByTestId('bulk-import-result-warning')).toHaveTextContent('not confirmed as sent');
      const table = screen.getByTestId('bulk-import-result-table');
      expect(table).toHaveTextContent('-dash,user');
      expect(table).toHaveTextContent('fake-pass-aaaa');
      expect(table).toHaveTextContent('fake-pass-bbbb');
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['admin', 'users'] });
      expect(toastSuccess).not.toHaveBeenCalled();

      // Warning and counts are announced; the passwords are not in that live region.
      const status = screen.getByRole('status');
      expect(status).toHaveTextContent('not confirmed as sent');
      expect(status).not.toHaveTextContent('fake-pass');

      const cached = JSON.stringify([
        queryClient.getQueryCache().getAll().map((q) => q.state),
        queryClient.getMutationCache().getAll().map((m) => m.state),
      ]);
      expect(cached).not.toContain('fake-pass');
      expect(cached).not.toContain('alice@corp.com');
      expect(JSON.stringify(window.localStorage)).not.toContain('fake-pass');
      expect(JSON.stringify(window.sessionStorage)).not.toContain('fake-pass');
    });

    it('downloads an RFC 4180 CSV with neutral name, formula-neutralised username and every row', async () => {
      await toResult();
      fireEvent.click(screen.getByTestId('bulk-import-download'));
      expect(blobs).toHaveLength(1);
      const text = await blobs[0]!.text();
      expect(text).toBe(
        'csvRow,username,temporaryPassword\r\n'
        + '2,alice,fake-pass-aaaa\r\n'
        + '4,"\'-dash,user",fake-pass-bbbb\r\n',
      );
      const anchor = vi.mocked(HTMLAnchorElement.prototype.click).mock.contexts[0] as HTMLAnchorElement;
      expect(anchor.download).toBe('compendiq-bulk-import-passwords.csv');
      expect(anchor.download).not.toContain('alice');
    });

    it('the same user carries the same CSV row number in preview, result and download', async () => {
      mockFetch({ v2: () => json(200, handoverResult([{ row: 4, username: 'bob', temporaryPassword: 'fake-pass-bob1' }])) });
      renderModal();
      await toPreview();
      expect(screen.getByTestId('bulk-import-row-2')).toHaveTextContent(/^4bob/);
      submit();
      await screen.findByTestId('bulk-import-result');
      const resultRow = screen.getByRole('cell', { name: 'bob' }).closest('tr')!;
      expect(resultRow.firstElementChild).toHaveTextContent('4');
      fireEvent.click(screen.getByTestId('bulk-import-download'));
      expect((await blobs[0]!.text()).split('\r\n')[1]).toBe('4,bob,fake-pass-bob1');
    });

    it('a 50-row result is keyboard-reachable and downloads completely', async () => {
      const fifty = Array.from({ length: 50 }, (_, i) => ({
        row: i + 2, username: `user${i}`, temporaryPassword: `fake-pass-${String(i).padStart(4, '0')}`,
      }));
      await toResult(fifty);
      const region = screen.getByRole('region', { name: 'Temporary passwords' });
      expect(region).toHaveAttribute('tabindex', '0');
      expect(region.querySelectorAll('tbody tr')).toHaveLength(50);
      // Focus starts on the step heading; one Tab reaches the table region.
      expect(document.activeElement).toHaveTextContent('Hand over 50 temporary passwords');
      pressTab();
      expect(document.activeElement).toBe(region);

      fireEvent.click(screen.getByTestId('bulk-import-download'));
      const lines = (await blobs[0]!.text()).trimEnd().split('\r\n');
      expect(lines).toHaveLength(51);
      expect(lines[50]).toBe('51,user49,fake-pass-0049');
    });

    it('confirm-on-dismiss by keyboard; focus returns to the trigger; close clears passwords and the URL', async () => {
      mockFetch({ v2: () => json(200, handoverResult(PASSWORDS)) });
      const queryClient = new QueryClient();
      render(
        <QueryClientProvider client={queryClient}>
          <Harness />
        </QueryClientProvider>,
      );
      const trigger = screen.getByRole('button', { name: 'Bulk import' });
      fireEvent.click(trigger);
      await toPreview();
      submit();
      await screen.findByTestId('bulk-import-result');
      fireEvent.click(screen.getByTestId('bulk-import-download'));

      // Escape opens the confirmation, focused on the safe default.
      pressEscape();
      const confirm = screen.getByTestId('bulk-import-discard-confirm');
      expect(confirm).toHaveTextContent('cannot be shown again');
      expect(document.activeElement).toBe(screen.getByTestId('bulk-import-discard-cancel'));
      // The whole confirmation is scrolled into the dialog viewport (O1).
      expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(confirm);
      // Escape inside the confirmation cancels it; the step stays.
      pressEscape();
      expect(screen.queryByTestId('bulk-import-discard-confirm')).not.toBeInTheDocument();
      expect(screen.getByTestId('bulk-import-result')).toBeInTheDocument();
      expect(document.activeElement).toBe(screen.getByTestId('bulk-import-done'));

      // Outside clicks do nothing; the close button asks too.
      fireEvent.pointerDown(screen.getByTestId('bulk-import-overlay'));
      expect(screen.getByTestId('bulk-import-result')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('bulk-import-close'));
      expect(screen.getByTestId('bulk-import-discard-confirm')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('bulk-import-discard-cancel'));

      // Done → confirm → discard.
      fireEvent.click(screen.getByTestId('bulk-import-done'));
      fireEvent.click(screen.getByTestId('bulk-import-discard-confirm-btn'));

      await waitFor(() => expect(screen.queryByTestId('bulk-import-modal')).not.toBeInTheDocument());
      expect(document.body).not.toHaveTextContent('fake-pass');
      expect(revoke).toHaveBeenCalledWith('blob:test-1');
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    });
  });
});
