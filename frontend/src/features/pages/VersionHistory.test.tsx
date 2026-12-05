import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { LazyMotion, domAnimation } from 'framer-motion';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { RestoreCarrierWarning } from '@compendiq/contracts';
import { VersionHistory } from './VersionHistory';
import { restoreCarrierWarningText } from './restore-carrier-warning';
import { useAuthStore } from '../../stores/auth-store';

// #1623: the panel reads `confluenceEnabled` off the ['settings'] query, so the
// stub has to be settable per test. vi.hoisted because vi.mock's factory is
// hoisted above ordinary top-level consts.
const { settingsRef } = vi.hoisted(() => ({
  settingsRef: { current: {} as Record<string, unknown> },
}));
vi.mock('../../shared/hooks/use-settings', () => ({
  useSettings: () => ({ data: settingsRef.current }),
}));

function createWrapper(externalQueryClient?: QueryClient) {
  const queryClient = externalQueryClient ?? new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <LazyMotion features={domAnimation}>
            {children}
          </LazyMotion>
        </MemoryRouter>
      </QueryClientProvider>
    );
  };
}

function mockVersionsResponse() {
  return new Response(
    JSON.stringify({
      versions: [
        {
          versionNumber: 3,
          source: 'local',
          title: 'Page v3',
          editedAt: '2026-03-05T10:00:00Z',
          syncedAt: '2026-03-05T10:00:00Z',
          author: null,
          message: null,
          isCurrent: true,
        },
        {
          versionNumber: 2,
          source: 'local',
          title: 'Page v2',
          editedAt: '2026-03-04T10:00:00Z',
          syncedAt: '2026-03-04T10:00:00Z',
          author: 'alice',
          message: 'Updated intro',
          isCurrent: false,
        },
        {
          versionNumber: 1,
          source: 'local',
          title: 'Page v1',
          editedAt: null,
          syncedAt: '2026-03-03T10:00:00Z',
          author: null,
          message: null,
          isCurrent: false,
        },
      ],
      pageId: 'page-1',
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );
}

describe('VersionHistory', () => {
  beforeEach(() => {
    settingsRef.current = {
      confluenceUrl: 'https://confluence.example.com',
      confluenceEnabled: true,
    };
    useAuthStore.getState().setAuth('test-token', {
      id: '1',
      username: 'testuser',
      role: 'user',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useAuthStore.getState().clearAuth();
  });

  it('renders the History toolbar button', () => {
    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    expect(screen.getByText('History')).toBeInTheDocument();
    expect(screen.getByTitle('Version history')).toBeInTheDocument();
  });

  it('opens dialog and shows versions when clicked', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockVersionsResponse());

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    // Click the toolbar button to open dialog
    fireEvent.click(screen.getByText('History'));

    // Dialog title should appear
    expect(screen.getByText('Version History')).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('v3')).toBeInTheDocument();
      expect(screen.getByText('v2')).toBeInTheDocument();
      expect(screen.getByText('v1')).toBeInTheDocument();
    });
  });

  it('shows Current badge for current version', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockVersionsResponse());

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      expect(screen.getByText('Current')).toBeInTheDocument();
    });
  });

  it('shows version count badge in dialog', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockVersionsResponse());

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      expect(screen.getByText('3')).toBeInTheDocument();
    });
  });

  it('shows empty state when no versions', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ versions: [], pageId: 'page-1' }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      expect(screen.getByText(/No version history available/)).toBeInTheDocument();
    });
  });

  it('empty-state copy describes lazy-on-open import, not sync (#763 regression)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ versions: [], pageId: 'page-1' }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      expect(screen.getByText(/No version history available/)).toBeInTheDocument();
    });
    // The stale post-#728 copy must be gone — backfill is lazy-on-open, syncing cannot help.
    expect(screen.queryByText(/saved during sync/i)).not.toBeInTheDocument();
    // The new copy explains the lazy import and the PAT requirement.
    expect(screen.getByText(/imported\s+from Confluence when this dialog opens/i)).toBeInTheDocument();
    expect(screen.getByText(/Confluence PAT/i)).toBeInTheDocument();
  });

  it('renders the error branch (with reason + retry) instead of the empty state on a failed request (#763)', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Access denied to this space' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValue(mockVersionsResponse());

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      expect(screen.getByText('Failed to load version history.')).toBeInTheDocument();
    });
    // The backend reason is surfaced, and the error is NOT masked as "no data".
    expect(screen.getByText(/Access denied to this space \(HTTP 403\)/)).toBeInTheDocument();
    expect(screen.queryByText(/No version history available/)).not.toBeInTheDocument();

    // Retry refetches and renders the list.
    fireEvent.click(screen.getByText('Retry'));
    await waitFor(() => {
      expect(screen.getByText('v3')).toBeInTheDocument();
    });
    expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps the loaded list and shows an inline notice when a background refetch fails (#763 review follow-up)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockVersionsResponse())
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'upstream hiccup' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValue(mockVersionsResponse());

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper(queryClient) },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v3')).toBeInTheDocument());

    // Simulate a background refetch that fails — same path as the
    // invalidateQueries after a restore or a window-focus refetch.
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['pages', 'page-1', 'versions'], exact: true });
    });

    // The observer notifies asynchronously after refetchQueries resolves.
    await waitFor(() => {
      expect(screen.getByText(/Could not refresh version history/)).toBeInTheDocument();
    });
    // The loaded list survives; the full-panel error does NOT replace it.
    expect(screen.getByText('v3')).toBeInTheDocument();
    expect(screen.queryByText('Failed to load version history.')).not.toBeInTheDocument();

    // The inline Retry recovers and clears the notice.
    fireEvent.click(screen.getByText('Retry'));
    await waitFor(() => {
      expect(screen.queryByText(/Could not refresh version history/)).not.toBeInTheDocument();
    });
    expect(screen.getByText('v3')).toBeInTheDocument();
  });

  it('shows the no-credentials hint alongside the list when backfillStatus is skipped_no_credentials (#763)', async () => {
    const base = JSON.parse(await mockVersionsResponse().text());
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ ...base, backfillStatus: 'skipped_no_credentials' }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      expect(screen.getByText('v3')).toBeInTheDocument();
    });
    // The list still renders, with a hint pointing the user at Settings → Confluence.
    expect(screen.getByText(/no Confluence credentials/i)).toBeInTheDocument();
    expect(screen.getByText(/Settings → Confluence/)).toBeInTheDocument();
  });

  it('prefers the server-provided backfillDetail and shows a failed-import hint (#763)', async () => {
    const base = JSON.parse(await mockVersionsResponse().text());
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ...base,
          backfillStatus: 'failed',
          backfillDetail: 'Importing historical versions from Confluence failed — the list below may be incomplete.',
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      expect(screen.getByText('v3')).toBeInTheDocument();
    });
    expect(screen.getByText(/may be incomplete/i)).toBeInTheDocument();
  });

  it('shows no backfill hint when backfillStatus is ok (#763)', async () => {
    const base = JSON.parse(await mockVersionsResponse().text());
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ ...base, backfillStatus: 'ok' }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      expect(screen.getByText('v3')).toBeInTheDocument();
    });
    expect(screen.queryByText(/could not be imported/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/may be incomplete/i)).not.toBeInTheDocument();
  });

  it('states plainly that the import is off — and asks for no credential — when backfillStatus is skipped_confluence_off (#1623)', async () => {
    const base = JSON.parse(await mockVersionsResponse().text());
    settingsRef.current = { confluenceUrl: 'https://confluence.example.com', confluenceEnabled: false };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ...base,
          backfillStatus: 'skipped_confluence_off',
          // A credential prompt on the wire must not reach this surface: for
          // this status the panel owns the copy.
          backfillDetail: 'Add your Confluence URL and PAT in Settings → Confluence.',
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      expect(screen.getByText('v3')).toBeInTheDocument();
    });
    expect(screen.getByText(/Confluence integration is off/i)).toBeInTheDocument();
    // Nothing anywhere in the dialog asks for a PAT or names a credential gap.
    expect(document.body.textContent).not.toContain('PAT');
    expect(screen.queryByText(/no Confluence credentials/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Add your/i)).not.toBeInTheDocument();
  });

  it('empty history for an integration-off user says versions are recorded on edit, not that a PAT is needed (#1623)', async () => {
    settingsRef.current = { confluenceUrl: null, confluenceEnabled: false };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ versions: [], pageId: 'page-1' }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      expect(screen.getByText(/No version history available/)).toBeInTheDocument();
    });
    expect(screen.getByText(/recorded here\s+each time this page is edited/i)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('PAT');
  });

  it('a versions response cached before the toggle cannot ask an integration-off user for a PAT (#1623)', async () => {
    // staleTime on ['pages', id, 'versions'] is 5 minutes, so the status the
    // server sent while Confluence was still on outlives the toggle.
    const base = JSON.parse(await mockVersionsResponse().text());
    settingsRef.current = { confluenceUrl: 'https://confluence.example.com', confluenceEnabled: false };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ ...base, backfillStatus: 'skipped_no_credentials' }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      expect(screen.getByText('v3')).toBeInTheDocument();
    });
    expect(screen.getByText(/Confluence integration is off/i)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('PAT');
  });

  it('shows loading state in dialog', async () => {
    vi.spyOn(globalThis, 'fetch').mockReturnValue(
      new Promise(() => {}),
    );

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      expect(screen.getByText('Loading versions...')).toBeInTheDocument();
    });
  });

  it('renders a custom trigger via renderTrigger and reflects open state', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockVersionsResponse());

    render(
      <VersionHistory
        pageId="page-1"
        model="qwen3.5"
        renderTrigger={(open) => (
          <button>{open ? 'History open' : 'Open history'}</button>
        )}
      />,
      { wrapper: createWrapper() },
    );

    // Default trigger text must NOT be present when a custom trigger is supplied
    expect(screen.queryByTitle('Version history')).not.toBeInTheDocument();
    const trigger = screen.getByText('Open history');
    expect(trigger).toBeInTheDocument();

    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.getByText('History open')).toBeInTheDocument();
    });
  });

  it('shows a Restore action on older versions but not the current one', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockVersionsResponse());

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      expect(screen.getByText('v3')).toBeInTheDocument();
    });

    // 3 versions; current (v3) has no restore → 2 restore buttons.
    const restoreButtons = screen.getAllByTitle('Restore this version');
    expect(restoreButtons).toHaveLength(2);
  });

  it('restores a version through the ConfirmDialog: POSTs to the restore endpoint with the current version guard', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/restore')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 1,
              title: 'Page v2',
              version: 4,
              restoredFrom: 2,
              source: 'confluence',
              pushedToConfluence: true,
            }),
            { headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(mockVersionsResponse());
    });

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v2')).toBeInTheDocument());

    // Restore buttons are ordered top→bottom: v2 then v1 (v3 is current).
    const restoreButtons = screen.getAllByTitle('Restore this version');
    fireEvent.click(restoreButtons[0]!);

    // ConfirmDialog replaces native confirm(). The copy must reflect the
    // backend reality (pages-versions.ts): Confluence-style non-destructive
    // restore — current content is replaced but stays in version history.
    expect(await screen.findByText('Restore v2 (Local)?')).toBeInTheDocument();
    expect(screen.getByText(/saved as a new version/i)).toBeInTheDocument();
    expect(screen.getByText(/stays in version history/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));

    await waitFor(() => {
      const restoreCall = fetchSpy.mock.calls.find(
        ([input]) => (typeof input === 'string' ? input : String(input)).includes('/restore'),
      );
      expect(restoreCall).toBeDefined();
      const [url, options] = restoreCall as [string, RequestInit];
      expect(url).toContain('/pages/page-1/versions/2/restore?source=local');
      expect(options.method).toBe('POST');
      // Optimistic guard: the current live version (3) is sent.
      expect(JSON.parse(options.body as string)).toEqual({ version: 3 });
    });
  });

  it('does not POST when the restore dialog is cancelled, and keeps the history dialog open', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockVersionsResponse());

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v2')).toBeInTheDocument());

    fireEvent.click(screen.getAllByTitle('Restore this version')[0]!);
    await screen.findByTestId('confirm-dialog');

    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));

    await waitFor(() => {
      expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
    });
    // The outer Version History dialog must survive the nested cancel.
    expect(screen.getByText('Version History')).toBeInTheDocument();

    const restoreCall = fetchSpy.mock.calls.find(
      ([input]) => (typeof input === 'string' ? input : String(input)).includes('/restore'),
    );
    expect(restoreCall).toBeUndefined();
  });

  it('keeps same-number Local and Confluence entries distinct in preview, diff, and restore', async () => {
    const entry = { versionNumber: 6, editedAt: null, syncedAt: null, author: null, message: null };
    const list = [
      { ...entry, source: 'local', title: 'Local edit', isCurrent: true },
      { ...entry, source: 'confluence', title: 'Confluence version', isCurrent: false },
    ];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      let body: unknown = { versions: list, pageId: 'page-1' };
      if (url.includes('/versions/6?')) {
        const version = url.endsWith('=local') ? list[0] : list[1];
        body = { ...version, confluenceId: 'page-1', bodyHtml: `<p>${version!.title} body</p>`, bodyText: `${version!.title} body` };
      }
      if (url.includes('/semantic-diff')) body = { diff: 'Version comparison' };
      if (url.includes('/restore')) body = { id: 1, title: 'Confluence version', version: 7, restoredFrom: 6, pushedToConfluence: true };
      return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    });

    render(<VersionHistory pageId="page-1" />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByText('History'));
    expect(await screen.findByText('Confluence')).toBeInTheDocument();
    expect(screen.getByText('Local')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Preview version 6 (Local)' }));
    await screen.findByText('Version 6 Preview · Local');
    fireEvent.click(screen.getByRole('button', { name: 'Preview version 6 (Confluence)' }));
    await screen.findByText('Version 6 Preview · Confluence');

    expect(screen.getByRole('button', { name: 'Compare version 6 (Local) with version 6 (Confluence)' }))
      .toHaveAttribute('title', 'Compare with version 6 (Confluence)');
    const semanticDiff = screen.getByRole('button', { name: 'AI semantic diff for version 6 (Local) and version 6 (Confluence)' });
    expect(semanticDiff).toHaveAttribute('title', 'AI semantic diff with version 6 (Confluence)');
    fireEvent.click(semanticDiff);
    await screen.findByText('Version comparison');
    const request = fetchSpy.mock.calls.find(([url]) => String(url).includes('/semantic-diff'));
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({
      v1: { versionNumber: 6, source: 'confluence' },
      v2: { versionNumber: 6, source: 'local' },
    });
    const urls = fetchSpy.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual(expect.arrayContaining([
      expect.stringContaining('/versions/6?source=local'),
      expect.stringContaining('/versions/6?source=confluence'),
    ]));

    fireEvent.click(screen.getByRole('button', { name: 'Restore version 6 (Confluence)' }));
    await screen.findByText('Restore v6 (Confluence)?');
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));
    await waitFor(() => {
      const restore = fetchSpy.mock.calls.find(([url]) => String(url).includes('/restore'));
      expect(String(restore?.[0])).toContain('/versions/6/restore?source=confluence');
      expect(JSON.parse(String(restore?.[1]?.body))).toEqual({ version: 6 });
    });
  });

  it('requests a semantic diff without a model prop (server resolves the use-case)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/semantic-diff')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ diff: 'Section A changed.', v1: 1, v2: 2, pageId: 'page-1' }),
            { headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(mockVersionsResponse());
    });

    // No `model` prop — matches how ArticleRightPane renders VersionHistory.
    render(
      <VersionHistory pageId="page-1" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v2')).toBeInTheDocument());

    // Sparkles = AI semantic diff (present on non-oldest versions).
    fireEvent.click(screen.getByTitle('AI semantic diff with version 2 (Local)'));

    await waitFor(() => {
      const diffCall = fetchSpy.mock.calls.find(
        ([input]) => (typeof input === 'string' ? input : String(input)).includes('/semantic-diff'),
      );
      expect(diffCall).toBeDefined();
      const [, options] = diffCall as [string, RequestInit];
      expect(options.method).toBe('POST');
      const body = JSON.parse(options.body as string);
      // v1/v2 are sent; model is undefined (omitted from JSON) so the backend
      // resolves the chat use-case instead of forcing a hardcoded model.
      expect(body.v1).toEqual({ versionNumber: 2, source: 'local' });
      expect(body.v2).toEqual({ versionNumber: 3, source: 'local' });
      expect(body.model).toBeUndefined();
    });
  });

  it('text compare shows a change added in the newer version as an addition, not a deletion (#948)', async () => {
    // GET /pages/:id/versions returns versions newest-first, so at row i,
    // versions[i + 1] is the OLDER version. Comparing the newer (v3) against
    // the previous (v2) must color content that only exists in the newer
    // version as an ADDITION — the regression rendered it as a deletion.
    const detail = (versionNumber: number, bodyText: string) =>
      new Response(
        JSON.stringify({
          confluenceId: null,
          versionNumber,
          source: 'local',
          title: `Page v${versionNumber}`,
          bodyHtml: `<p>${bodyText}</p>`,
          bodyText,
          isCurrent: versionNumber === 3,
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );

    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      // Version detail endpoints include the source query parameter.
      if (/\/versions\/3\?source=local$/.test(url)) return Promise.resolve(detail(3, 'The happy cat'));
      if (/\/versions\/2\?source=local$/.test(url)) return Promise.resolve(detail(2, 'The cat'));
      return Promise.resolve(mockVersionsResponse());
    });

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v3')).toBeInTheDocument());

    // First compare button = compare current (v3) with previous (v2).
    fireEvent.click(screen.getByTitle('Compare with version 2 (Local)'));

    // Wait for the unified diff (both version details resolved).
    const unified = await screen.findByTestId('unified-diff');

    // "happy" only exists in the newer version → it is an addition.
    const addedSpan = within(unified).getByText((_, el) =>
      el?.tagName === 'SPAN' && (el.textContent ?? '').trim() === 'happy',
    );
    expect(addedSpan.className).toContain('text-success');
    expect(addedSpan.className).not.toContain('line-through');

    // Purely additive change: additions > 0, deletions == 0. The inverted bug
    // reported the opposite (+0 / -N).
    expect(screen.getByText('-0')).toBeInTheDocument();
    expect(screen.queryByText('+0')).not.toBeInTheDocument();
  });

  it('exposes an accessible name on the comparison close button (#939)', async () => {
    const detail = (versionNumber: number, bodyText: string) =>
      new Response(
        JSON.stringify({
          confluenceId: null,
          versionNumber,
          source: 'local',
          title: `Page v${versionNumber}`,
          bodyHtml: `<p>${bodyText}</p>`,
          bodyText,
          isCurrent: versionNumber === 3,
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );

    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (/\/versions\/3\?source=local$/.test(url)) return Promise.resolve(detail(3, 'The happy cat'));
      if (/\/versions\/2\?source=local$/.test(url)) return Promise.resolve(detail(2, 'The cat'));
      return Promise.resolve(mockVersionsResponse());
    });

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v3')).toBeInTheDocument());

    fireEvent.click(screen.getByTitle('Compare with version 2 (Local)'));
    await screen.findByTestId('unified-diff');

    expect(screen.getByRole('button', { name: 'Close comparison' })).toBeInTheDocument();
  });

  it('closes dialog via close button', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ versions: [], pageId: 'page-1' }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    expect(screen.getByText('Version History')).toBeInTheDocument();

    // Click the close button
    fireEvent.click(screen.getByLabelText('Close'));

    await waitFor(() => {
      expect(screen.queryByText('Version History')).not.toBeInTheDocument();
    });
  });

  it('shows author name for versions with Confluence edit metadata (#722)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockVersionsResponse());

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      // v2 has author 'alice' in the mock
      expect(screen.getByText('alice')).toBeInTheDocument();
    });
  });

  it('shows commit message for versions with Confluence edit metadata (#722)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockVersionsResponse());

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      // v2 has message 'Updated intro' in the mock
      expect(screen.getByText(/Updated intro/)).toBeInTheDocument();
    });
  });

  it('shows Synced prefix for rows without editedAt (#724)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockVersionsResponse());

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));

    await waitFor(() => {
      // v1 has editedAt:null, syncedAt:'2026-03-03T10:00:00Z' → shows "Synced ..."
      expect(screen.getByText(/Synced/)).toBeInTheDocument();
    });
  });

  it('applies enlarged modal styling classes (#1404)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockVersionsResponse());

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.className).toContain('max-w-5xl');
    expect(dialog.className).toContain('max-h-[90vh]');
    expect(dialog.className).toContain('w-[96vw]');
    expect(dialog.className).toContain('sm:w-[92vw]');
  });

  it('renders formatted rich document preview using ArticleViewer by default (#1404)', async () => {
    const detailV2 = new Response(
      JSON.stringify({
        confluenceId: 'conf-123',
        versionNumber: 2,
        source: 'local',
        title: 'Page v2',
        bodyHtml: '<h2>System Architecture</h2><p>Overview of the <strong>services</strong>.</p>',
        bodyText: 'System Architecture\nOverview of the services.',
        author: 'alice',
        message: 'Updated architecture',
        isCurrent: false,
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/versions/2')) return Promise.resolve(detailV2);
      return Promise.resolve(mockVersionsResponse());
    });

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v2')).toBeInTheDocument());

    // Click preview button on v2
    const previewButtons = screen.getAllByTitle('Preview version');
    fireEvent.click(previewButtons[1]!); // row for v2

    await waitFor(() => {
      expect(screen.getByText('Version 2 Preview · Local')).toBeInTheDocument();
      expect(screen.getByText('by alice')).toBeInTheDocument();
      expect(screen.getByText('“Updated architecture”')).toBeInTheDocument();
    });

    // Formatted toggle button should be pressed by default
    const formattedBtn = screen.getByRole('button', { name: /formatted/i });
    expect(formattedBtn).toHaveAttribute('aria-pressed', 'true');
    expect(formattedBtn.className).toContain('text-action');

    // Content rendered inside ArticleViewer (heading and bold text)
    expect(await screen.findByRole('heading', { level: 2, name: /system architecture/i })).toBeInTheDocument();
    expect(screen.getByText('services')).toBeInTheDocument();
  });

  it('toggles between Formatted view and Raw Text view (#1404)', async () => {
    const detailV2 = new Response(
      JSON.stringify({
        confluenceId: 'conf-123',
        versionNumber: 2,
        source: 'local',
        title: 'Page v2',
        bodyHtml: '<h3>Database Schema</h3><p>PostgreSQL 16 with pgvector.</p>',
        bodyText: 'Database Schema\nPostgreSQL 16 with pgvector.',
        author: 'alice',
        isCurrent: false,
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/versions/2')) return Promise.resolve(detailV2);
      return Promise.resolve(mockVersionsResponse());
    });

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v2')).toBeInTheDocument());

    fireEvent.click(screen.getAllByTitle('Preview version')[1]!);
    await screen.findByRole('heading', { level: 3, name: /database schema/i });

    // Switch to Raw Text view
    const rawTextBtn = screen.getByRole('button', { name: /raw text/i });
    fireEvent.click(rawTextBtn);

    expect(rawTextBtn).toHaveAttribute('aria-pressed', 'true');
    const formattedBtn = screen.getByRole('button', { name: /formatted/i });
    expect(formattedBtn).toHaveAttribute('aria-pressed', 'false');

    // In Raw Text view, <pre> is rendered
    expect(screen.getByText(/PostgreSQL 16 with pgvector/)).toBeInTheDocument();

    // Switch back to Formatted view
    fireEvent.click(formattedBtn);
    expect(formattedBtn).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByRole('heading', { level: 3, name: /database schema/i })).toBeInTheDocument();
  });

  it('marks changes from the previous version in Formatted and Raw Text previews', async () => {
    const detail = (versionNumber: number, bodyHtml: string | null, bodyText: string) => new Response(
      JSON.stringify({
        confluenceId: null,
        versionNumber,
        source: 'local',
        title: `Page v${versionNumber}`,
        bodyHtml,
        bodyText,
        isCurrent: false,
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/versions/2')) {
        return Promise.resolve(detail(
          2,
          '<h3>Deployment</h3><p>Use the <strong>new</strong> service.</p>',
          'Deployment\nUse the new service.',
        ));
      }
      if (url.includes('/versions/1')) {
        return Promise.resolve(detail(
          1,
          null,
          'Deployment\nUse the old service.',
        ));
      }
      return Promise.resolve(mockVersionsResponse());
    });

    render(<VersionHistory pageId="page-1" />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v2')).toBeInTheDocument());
    fireEvent.click(screen.getAllByTitle('Preview version')[1]!);

    const formatted = await screen.findByTestId('version-formatted-diff');
    expect([...formatted.querySelectorAll('ins')].some((node) => node.textContent?.includes('new'))).toBe(true);
    expect([...formatted.querySelectorAll('del')].some((node) => node.textContent?.includes('old'))).toBe(true);
    expect(formatted.querySelector('strong')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /raw text/i }));
    const raw = await screen.findByTestId('version-raw-diff');
    expect(raw.querySelector('ins')).toHaveTextContent('new');
    expect(raw.querySelector('del')).toHaveTextContent('old');
  });

  it('explains when the oldest version has no predecessor to compare', async () => {
    const detailV1 = new Response(
      JSON.stringify({
        confluenceId: null,
        versionNumber: 1,
        source: 'local',
        title: 'Page v1',
        bodyHtml: '<p>First version.</p>',
        bodyText: 'First version.',
        isCurrent: false,
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );
    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/versions/1')) return Promise.resolve(detailV1);
      return Promise.resolve(mockVersionsResponse());
    });

    render(<VersionHistory pageId="page-1" />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v1')).toBeInTheDocument());
    fireEvent.click(screen.getAllByTitle('Preview version')[2]!);

    expect(await screen.findByText('No previous version to compare.')).toBeInTheDocument();
  });

  it('falls back gracefully to plain text when bodyHtml is null (#1404)', async () => {
    const detailV1 = new Response(
      JSON.stringify({
        confluenceId: null,
        versionNumber: 1,
        source: 'local',
        title: 'Page v1',
        bodyHtml: null,
        bodyText: 'Plain text historical body without HTML.',
        isCurrent: false,
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/versions/1')) return Promise.resolve(detailV1);
      return Promise.resolve(mockVersionsResponse());
    });

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v1')).toBeInTheDocument());

    fireEvent.click(screen.getAllByTitle('Preview version')[2]!);

    await waitFor(() => {
      expect(screen.getByText('Version 1 Preview · Local')).toBeInTheDocument();
      expect(screen.getByText(/Plain text historical body without HTML\./)).toBeInTheDocument();
    });
  });

  it('shows fallback message when both bodyHtml and bodyText are null (#1404)', async () => {
    const detailV1 = new Response(
      JSON.stringify({
        confluenceId: null,
        versionNumber: 1,
        source: 'local',
        title: 'Page v1',
        bodyHtml: null,
        bodyText: null,
        isCurrent: false,
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/versions/1')) return Promise.resolve(detailV1);
      return Promise.resolve(mockVersionsResponse());
    });

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v1')).toBeInTheDocument());

    fireEvent.click(screen.getAllByTitle('Preview version')[2]!);

    // In raw mode or empty fallback
    const rawBtn = await screen.findByRole('button', { name: /raw text/i });
    fireEvent.click(rawBtn);
    expect(screen.getByText('No content available')).toBeInTheDocument();
  });

  it('shows loading spinner while historical version detail is loading (#1404)', async () => {
    let resolveDetail: (res: Response) => void;
    const detailPromise = new Promise<Response>((resolve) => {
      resolveDetail = resolve;
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/versions/2')) return detailPromise;
      return Promise.resolve(mockVersionsResponse());
    });

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v2')).toBeInTheDocument());

    fireEvent.click(screen.getAllByTitle('Preview version')[1]!);

    // Spinner should appear while loading
    expect(await screen.findByText('Loading version preview...')).toBeInTheDocument();

    // Now resolve detail
    act(() => {
      resolveDetail!(
        new Response(
          JSON.stringify({
            confluenceId: null,
            versionNumber: 2,
            source: 'local',
            title: 'Page v2',
            bodyHtml: '<p>Loaded content</p>',
            bodyText: 'Loaded content',
            isCurrent: false,
          }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
      );
    });

    await waitFor(() => {
      expect(screen.queryByText('Loading version preview...')).not.toBeInTheDocument();
      expect(screen.getByText('Version 2 Preview · Local')).toBeInTheDocument();
    });
  });

  it('allows restoring a version directly from the preview header (#1404)', async () => {
    const detailV2 = new Response(
      JSON.stringify({
        confluenceId: null,
        versionNumber: 2,
        source: 'local',
        title: 'Page v2',
        bodyHtml: '<p>V2 body</p>',
        bodyText: 'V2 body',
        isCurrent: false,
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/versions/2/restore')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 1,
              title: 'Page v2',
              version: 4,
              restoredFrom: 2,
              source: 'local',
              pushedToConfluence: false,
            }),
            { headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.includes('/versions/2')) return Promise.resolve(detailV2);
      return Promise.resolve(mockVersionsResponse());
    });

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v2')).toBeInTheDocument());

    fireEvent.click(screen.getAllByTitle('Preview version')[1]!);
    await screen.findByText('Version 2 Preview · Local');

    // Click "Restore this version" inside the preview header
    const restoreInPreview = screen.getByText('Restore this version');
    fireEvent.click(restoreInPreview);

    // ConfirmDialog opens
    expect(await screen.findByText('Restore v2 (Local)?')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));

    await waitFor(() => {
      expect(screen.queryByText('Version 2 Preview · Local')).not.toBeInTheDocument();
    });
  });

  it('compacts timeline list when a preview is active (#1404)', async () => {
    const detailV2 = new Response(
      JSON.stringify({
        confluenceId: null,
        versionNumber: 2,
        source: 'local',
        title: 'Page v2',
        bodyHtml: '<p>V2 body</p>',
        bodyText: 'V2 body',
        isCurrent: false,
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/versions/2')) return Promise.resolve(detailV2);
      return Promise.resolve(mockVersionsResponse());
    });

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v2')).toBeInTheDocument());

    expect(document.querySelector('.max-h-72')).toBeInTheDocument();

    // Select version 2 to preview
    fireEvent.click(screen.getAllByTitle('Preview version')[1]!);
    await screen.findByText('Version 2 Preview · Local');

    // Timeline should now have max-h-48 class
    expect(document.querySelector('.max-h-48')).toBeInTheDocument();
    expect(document.querySelector('.max-h-72')).not.toBeInTheDocument();
  });

  it('hides Restore in both the list and the version preview header when the article is frozen', async () => {
    const detailV2 = new Response(
      JSON.stringify({
        confluenceId: null,
        versionNumber: 2,
        source: 'local',
        title: 'Page v2',
        bodyHtml: '<p>V2 body</p>',
        bodyText: 'V2 body',
        isCurrent: false,
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/versions/2')) return Promise.resolve(detailV2);
      return Promise.resolve(mockVersionsResponse());
    });

    render(
      <VersionHistory pageId="page-1" model="qwen3.5" restoreAllowed={false} />,
      { wrapper: createWrapper() },
    );

    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v2')).toBeInTheDocument());
    expect(screen.queryByTitle('Restore this version')).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByTitle('Preview version')[1]!);
    await screen.findByText('Version 2 Preview · Local');
    expect(screen.queryByTitle('Restore this version')).not.toBeInTheDocument();
  });
});

// #2146: a restore sent to Confluence may be missing details Confluence held for that version.
describe('VersionHistory restore warning (#2146)', () => {
  beforeEach(() => {
    settingsRef.current = { confluenceUrl: 'https://confluence.example.com', confluenceEnabled: true };
    useAuthStore.getState().setAuth('test-token', { id: '1', username: 'testuser', role: 'user' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useAuthStore.getState().clearAuth();
  });

  async function restoreWith(carrierWarning: unknown) {
    const success = vi.spyOn(toast, 'success').mockImplementation(() => 'toast');
    const warning = vi.spyOn(toast, 'warning').mockImplementation(() => 'toast');
    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (!url.includes('/restore')) return Promise.resolve(mockVersionsResponse());
      return Promise.resolve(new Response(
        JSON.stringify({
          id: 1, title: 'Page v2', version: 4, restoredFrom: 2, source: 'confluence', pushedToConfluence: true,
          ...(carrierWarning === undefined ? {} : { carrierWarning }),
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ));
    });
    render(<VersionHistory pageId="page-1" model="qwen3.5" />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByText('History'));
    await waitFor(() => expect(screen.getByText('v2')).toBeInTheDocument());
    fireEvent.click(screen.getAllByTitle('Restore this version')[0]!);
    fireEvent.click(await screen.findByTestId('confirm-dialog-confirm'));
    await waitFor(() => expect(success.mock.calls.length + warning.mock.calls.length).toBe(1));
    return { success, warning };
  }

  const HEADLINE = 'Restored v2 as v4 (pushed to Confluence).';

  it('keeps the plain success toast when the reply carries no warning', async () => {
    const { success, warning } = await restoreWith(undefined);
    expect(success.mock.calls).toEqual([[HEADLINE]]);
    expect(warning).not.toHaveBeenCalled();
  });

  it('shows one warning toast that still states the restore result, and names what was left out with its count', async () => {
    const { success, warning } = await restoreWith({
      status: 'partial', reason: 'unmatched', details: [{ kind: 'link', count: 2 }, { kind: 'macro.code', count: 1 }],
    });
    expect(success).not.toHaveBeenCalled();
    expect(warning.mock.calls).toEqual([[HEADLINE, {
      description: 'Some details Confluence holds for this version could not be matched to it and were left as saved: '
        + 'link targets (2), code block titles and options (1). Check them in Confluence.',
      duration: 20_000,
      closeButton: true,
      // Both lines in body ink; the icon keeps the warning hue.
      classNames: { title: 'text-foreground!', description: 'text-foreground!' },
    }]]);
  });

  it('claims no kind and no count when the version could not be checked', async () => {
    const { success, warning } = await restoreWith({ status: 'unverified', reason: 'no_provenance', details: [] });
    expect(success).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledTimes(1);
    const [headline, options] = warning.mock.calls[0]!;
    expect(headline).toBe(HEADLINE);
    const description = String((options as { description: string }).description);
    expect(description).toBe(
      'This version was saved without a record of its Confluence source, so it could not be checked. '
      + 'It was restored exactly as saved. If an older sync did not store some details of this version, '
      + 'they are not in it; compare the page in Confluence.',
    );
    expect(description).not.toMatch(/\d/);
  });

  it('still shows one honest toast for a reason or a kind a newer backend sends', async () => {
    const unknownReason = await restoreWith({ status: 'unverified', reason: 'checked_elsewhere', details: [] });
    expect(String((unknownReason.warning.mock.calls[0]![1] as { description: string }).description))
      .toMatch(/^This version could not be checked against Confluence\. It was restored exactly as saved\./);
  });
});

describe('restoreCarrierWarningText (#2146)', () => {
  it.each([
    ['no_provenance', 'saved without a record of its Confluence source'],
    ['provenance_mismatch', 'differs from what Confluence holds for it'],
    ['evidence_unavailable', 'could not be read'],
    ['evidence_unreadable', 'could not be used to check it'],
    ['too_large', 'too large to check'],
    ['unsupported_content', 'draw.io diagram'],
  ] as const)('gives %s its own first sentence and the same consequence, naming no kind and no number', (reason, phrase) => {
    const text = restoreCarrierWarningText({ status: 'unverified', reason, details: [] });
    expect(text).toContain(phrase);
    expect(text).toContain('It was restored exactly as saved.');
    expect(text).not.toMatch(/\d/);
    // Nothing is known about what an unchecked version lacks (journey D2).
    expect(text).not.toMatch(/macro|option|emoticon|link|code block|status|table of contents/i);
  });

  it('names every kind in the user’s words, in the order given', () => {
    const warning: RestoreCarrierWarning = {
      status: 'partial',
      reason: 'unmatched',
      details: [
        { kind: 'macro.code', count: 1 }, { kind: 'macro.status', count: 2 }, { kind: 'macro.toc', count: 3 },
        { kind: 'link', count: 4 }, { kind: 'emoticon', count: 5 },
      ],
    };
    expect(restoreCarrierWarningText(warning)).toContain(
      'code block titles and options (1), status options (2), table of contents options (3), link targets (4), emoticons (5).',
    );
  });

  it('counts a kind it does not know under a plain name instead of dropping it', () => {
    const warning = { status: 'partial', reason: 'unmatched', details: [{ kind: 'macro.panel', count: 2 }] } as unknown as RestoreCarrierWarning;
    expect(restoreCarrierWarningText(warning)).toContain('other details (2)');
  });
});
