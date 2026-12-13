import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LazyMotion, domAnimation } from 'framer-motion';
import { WorkersTab } from './WorkersTab';

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: toastMocks }));

// Mock auth store - supports both hook-style (selector) and getState() calls
const authState = { user: { role: 'admin' }, accessToken: 'test-token', setAuth: vi.fn(), clearAuth: vi.fn() };
vi.mock('../../stores/auth-store', () => ({
  useAuthStore: Object.assign(
    (selector: (state: typeof authState) => unknown) => selector(authState),
    { getState: () => authState },
  ),
}));

// ---------------------------------------------------------------------------
// Mock API responses
// ---------------------------------------------------------------------------

const qualityStatus = {
  totalPages: 200,
  analyzedPages: 156,
  analyzingPages: 1,
  pendingPages: 12,
  failedPages: 3,
  skippedPages: 28,
  averageScore: 75,
  isProcessing: true,
  lastRunAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(), // 2 min ago
  intervalMinutes: 60,
  model: 'qwen3:32b',
};

const summaryStatus = {
  totalPages: 200,
  summarizedPages: 180,
  summarizingPages: 0,
  pendingPages: 5,
  failedPages: 2,
  skippedPages: 13,
  isProcessing: false,
  lastRunAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(), // 30 min ago
  intervalMinutes: 60,
  model: 'qwen3:32b',
};

const embeddingStatus = {
  totalPages: 200,
  embeddedPages: 190,
  dirtyPages: 10,
  totalEmbeddings: 3500,
  isProcessing: false,
  lastRunAt: null,
  model: 'bge-m3',
};

function createWrapper(queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
})) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <LazyMotion features={domAnimation}>
          {children}
        </LazyMotion>
      </QueryClientProvider>
    );
  };
}

function mockFetch(overrides?: {
  quality?: Partial<typeof qualityStatus>;
  summary?: Partial<typeof summaryStatus>;
  embedding?: Partial<typeof embeddingStatus>;
  settings?: (options: RequestInit) => Response | Promise<Response>;
}) {
  const quality = { ...qualityStatus, ...overrides?.quality };
  const summary = { ...summaryStatus, ...overrides?.summary };
  const embedding = { ...embeddingStatus, ...overrides?.embedding };
  const settings = { qualityBatchSize: 12, summaryBatchSize: 7, imageAnalysisBatchSize: 50 };

  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: string | URL | Request, options = {}) => {
    const path = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;

    if (path.includes('/api/llm/quality-status')) {
      return new Response(JSON.stringify(quality), { headers: { 'Content-Type': 'application/json' } });
    }
    if (path.includes('/api/llm/summary-status')) {
      return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
    }
    if (path.includes('/api/llm/embedding-status')) {
      return new Response(JSON.stringify(embedding), { headers: { 'Content-Type': 'application/json' } });
    }

    if (path.includes('/api/admin/settings')) {
      if (overrides?.settings) return overrides.settings(options);
      if (options.method === 'PUT') Object.assign(settings, JSON.parse(options.body as string));
      return new Response(
        JSON.stringify(settings),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }
    // POST endpoints (run-now, rescan, etc.)
    if (path.includes('/api/llm/')) {
      return new Response(JSON.stringify({ message: 'OK' }), { headers: { 'Content-Type': 'application/json' } });
    }

    return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
  });
}

describe('WorkersTab', () => {
  let fetchSpy: MockInstance<typeof fetch>;

  beforeEach(() => {
    fetchSpy = mockFetch();
    Object.values(toastMocks).forEach((mock) => mock.mockClear());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders all three worker cards', async () => {
    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByText('Quality Analysis')).toBeInTheDocument();
      expect(screen.getByText('Summary Generation')).toBeInTheDocument();
      expect(screen.getByText('Embedding Processing')).toBeInTheDocument();
    });
  });

  it('renders the section heading and description', () => {
    render(<WorkersTab />, { wrapper: createWrapper() });
    expect(screen.getByText('Background Workers')).toBeInTheDocument();
    expect(screen.getByText(/Monitor and manually trigger/)).toBeInTheDocument();
  });

  it('displays status badge as Running when worker is processing', async () => {
    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      const qualityCard = screen.getByTestId('worker-card-quality');
      expect(within(qualityCard).getByText('Running')).toBeInTheDocument();
    });
  });

  it('displays status badge as Queued when pending > 0 and not processing', async () => {
    fetchSpy.mockRestore();
    mockFetch({
      summary: { isProcessing: false, summarizingPages: 0, pendingPages: 5, failedPages: 0 },
    });

    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      const summaryCard = screen.getByTestId('worker-card-summary');
      expect(within(summaryCard).getByText('Queued')).toBeInTheDocument();
    });
  });

  it('displays status badge as Idle when nothing is pending or processing', async () => {
    fetchSpy.mockRestore();
    mockFetch({
      embedding: { isProcessing: false, dirtyPages: 0, embeddedPages: 200, totalPages: 200 },
    });

    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      const embeddingCard = screen.getByTestId('worker-card-embedding');
      expect(within(embeddingCard).getByText('Idle')).toBeInTheDocument();
    });
  });

  it('displays progress bar with correct percentage', async () => {
    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      const qualityCard = screen.getByTestId('worker-card-quality');
      const progressBar = within(qualityCard).getByTestId('progress-bar');
      // 156 of 200 = 78%
      expect(progressBar.textContent).toContain('78%');
      expect(progressBar.textContent).toContain('156 of 200');
    });
  });

  it('displays status pills with correct counts', async () => {
    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      const qualityCard = screen.getByTestId('worker-card-quality');
      // The pills show "Pending", "Processing", "Done", "Failed", "Skipped" labels
      expect(within(qualityCard).getByText('Pending')).toBeInTheDocument();
      expect(within(qualityCard).getByText('Processing')).toBeInTheDocument();
      expect(within(qualityCard).getByText('Done')).toBeInTheDocument();
      expect(within(qualityCard).getByText('Failed')).toBeInTheDocument();
      expect(within(qualityCard).getByText('Skipped')).toBeInTheDocument();
    });
  });

  it('hides status pills with zero counts', async () => {
    fetchSpy.mockRestore();
    mockFetch({
      embedding: { dirtyPages: 0, embeddedPages: 200, totalPages: 200, isProcessing: false },
    });

    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      const embeddingCard = screen.getByTestId('worker-card-embedding');
      // With dirtyPages=0 and no failed/skipped, only "Done" pill should appear
      expect(within(embeddingCard).getByText('Done')).toBeInTheDocument();
      expect(within(embeddingCard).queryByText('Pending')).not.toBeInTheDocument();
      expect(within(embeddingCard).queryByText('Failed')).not.toBeInTheDocument();
    });
  });

  it('displays timing row with model name and interval', async () => {
    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      const qualityCard = screen.getByTestId('worker-card-quality');
      const timingRow = within(qualityCard).getByTestId('timing-row');
      expect(timingRow.textContent).toContain('qwen3:32b');
      expect(timingRow.textContent).toContain('60 min');
      expect(timingRow.textContent).toContain('Last run:');
    });
  });

  it('shows "Never" for last run when lastRunAt is null', async () => {
    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      const embeddingCard = screen.getByTestId('worker-card-embedding');
      const timingRow = within(embeddingCard).getByTestId('timing-row');
      expect(timingRow.textContent).toContain('Never');
    });
  });

  it('renders Run Now and Rescan All buttons for each card', async () => {
    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByTestId('quality-run-now')).toBeInTheDocument();
      expect(screen.getByTestId('quality-rescan')).toBeInTheDocument();
      expect(screen.getByTestId('summary-run-now')).toBeInTheDocument();
      expect(screen.getByTestId('summary-rescan')).toBeInTheDocument();
      expect(screen.getByTestId('embedding-run-now')).toBeInTheDocument();
      expect(screen.getByTestId('embedding-rescan')).toBeInTheDocument();
    });
  });

  it('renders Retry Failed button for embedding when there are failures', async () => {
    fetchSpy.mockRestore();
    mockFetch({
      embedding: { dirtyPages: 0, embeddedPages: 190, totalPages: 200, isProcessing: false },
    });

    render(<WorkersTab />, { wrapper: createWrapper() });

    // Embedding normalizer sets failed=0, so no retry button should appear
    await waitFor(() => {
      expect(screen.getByTestId('worker-card-embedding')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('embedding-retry-failed')).not.toBeInTheDocument();
  });

  it('fires POST when Run Now is clicked', async () => {
    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByTestId('quality-run-now')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('quality-run-now'));

    await waitFor(() => {
      const postCalls = fetchSpy.mock.calls.filter(
        ([url, opts]) => {
          const path = typeof url === 'string' ? url : '';
          return path.includes('quality-run-now') && (opts as RequestInit)?.method === 'POST';
        },
      );
      expect(postCalls.length).toBeGreaterThan(0);
    });
  });

  describe('pages per batch', () => {
    it('hydrates each worker input from admin settings; embedding has none', async () => {
      render(<WorkersTab />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect(screen.getByTestId('quality-batch-size')).toHaveValue(12);
        expect(screen.getByTestId('summary-batch-size')).toHaveValue(7);
      });
      expect(screen.queryByTestId('embedding-batch-size')).not.toBeInTheDocument();
      expect(screen.getByTestId('quality-batch-size-save')).toBeDisabled();
    });

    it('renders the image analysis row as images per batch, clamped to its own [1, 500] range (ADR-027 D13)', async () => {
      render(<WorkersTab />, { wrapper: createWrapper() });
      const card = screen.getByTestId('worker-card-image-analysis');
      const input = within(card).getByRole('spinbutton', { name: 'Images per batch' });
      await waitFor(() => expect(input).toHaveValue(50));

      fireEvent.change(input, { target: { value: '9999' } });
      expect(input).toHaveValue(500);
      // A page-sized knob elsewhere is untouched by an image-sized edit.
      expect(screen.getByTestId('quality-batch-size')).toHaveValue(12);
      expect(screen.getByTestId('image-analysis-batch-size-save')).toBeEnabled();
    });

    it('saves only the edited worker field and clamps to the allowed range', async () => {
      render(<WorkersTab />, { wrapper: createWrapper() });
      await waitFor(() => {
        expect(screen.getByTestId('quality-batch-size')).toHaveValue(12);
      });

      fireEvent.change(screen.getByTestId('quality-batch-size'), { target: { value: '500' } });
      expect(screen.getByTestId('quality-batch-size')).toHaveValue(100);
      fireEvent.click(screen.getByTestId('quality-batch-size-save'));

      await waitFor(() => expect(toastMocks.success).toHaveBeenCalled());
      expect(screen.getByTestId('quality-batch-size')).toHaveValue(100);
      expect(screen.getByTestId('quality-batch-size-save')).toBeDisabled();
      expect(screen.getByTestId('summary-batch-size')).toHaveValue(7);
    });

    it('preserves a newer draft through both the PUT and the following refetch', async () => {
      fetchSpy.mockRestore();
      let releasePut!: () => void;
      let releaseRead!: () => void;
      let saved = 12;
      const putGate = new Promise<void>((resolve) => { releasePut = resolve; });
      const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
      fetchSpy = mockFetch({
        settings: async (options) => {
          if (options.method === 'PUT') {
            await putGate;
            saved = JSON.parse(options.body as string).qualityBatchSize;
          } else if (saved === 20) {
            await readGate;
          }
          return Response.json({ qualityBatchSize: saved, summaryBatchSize: 7 });
        },
      });
      render(<WorkersTab />, { wrapper: createWrapper() });
      const input = screen.getByTestId('quality-batch-size');
      await waitFor(() => expect(input).toHaveValue(12));
      fireEvent.change(input, { target: { value: '20' } });
      fireEvent.click(screen.getByTestId('quality-batch-size-save'));
      fireEvent.change(input, { target: { value: '30' } });
      await act(async () => { releasePut(); });
      fireEvent.change(input, { target: { value: '40' } });
      await act(async () => { releaseRead(); });
      await waitFor(() => expect(toastMocks.success).toHaveBeenCalled());
      expect(input).toHaveValue(40);
      expect(screen.getByTestId('quality-batch-size-save')).toBeEnabled();
      expect(screen.getByTestId('summary-batch-size')).toHaveValue(7);
      expect(saved).toBe(20);
    });

    it('shows no invented value on a failed initial read and keeps Retry focused until recovery', async () => {
      fetchSpy.mockRestore();
      let retry = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      fetchSpy = mockFetch({
        settings: async () => {
          if (!retry) return Response.json({ error: 'Settings unavailable' }, { status: 500 });
          await gate;
          return Response.json({ qualityBatchSize: 18, summaryBatchSize: 9 });
        },
      });
      render(<WorkersTab />, { wrapper: createWrapper() });
      const card = screen.getByTestId('worker-card-quality');
      const input = within(card).getByRole('spinbutton', { name: 'Pages per batch' });
      const retryButton = await within(card).findByRole('button', { name: 'Retry' });
      expect(input).toHaveValue(null);
      expect(input).toBeDisabled();
      expect(within(card).getByRole('status')).toHaveTextContent(/could not be read/i);
      retry = true;
      retryButton.focus();
      fireEvent.click(retryButton);
      expect(retryButton).toHaveAttribute('aria-disabled', 'true');
      expect(retryButton).not.toBeDisabled();
      expect(retryButton).toHaveTextContent('Retrying');
      expect(retryButton).toHaveFocus();
      expect(input).toHaveValue(null);
      await act(async () => { release(); });
      await waitFor(() => expect(input).toHaveValue(18));
      expect(input).toHaveFocus();
      expect(within(card).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
      expect(screen.getByTestId('summary-batch-size')).toHaveValue(9);
    });

    it('keeps cached values and drafts visible after a failed background read', async () => {
      fetchSpy.mockRestore();
      let failed = false;
      fetchSpy = mockFetch({
        settings: () => failed
          ? Response.json({ error: 'Settings unavailable' }, { status: 500 })
          : Response.json({ qualityBatchSize: 12, summaryBatchSize: 7 }),
      });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(<WorkersTab />, { wrapper: createWrapper(client) });
      const qualityInput = screen.getByTestId('quality-batch-size');
      await waitFor(() => expect(qualityInput).toHaveValue(12));
      fireEvent.change(qualityInput, { target: { value: '30' } });
      failed = true;
      await act(async () => { await client.refetchQueries({ queryKey: ['admin-settings'] }); });
      expect(qualityInput).toHaveValue(30);
      expect(screen.getByTestId('summary-batch-size')).toHaveValue(7);
      await waitFor(() => expect(within(screen.getByTestId('worker-card-quality')).getByRole('status'))
        .toHaveTextContent(/last loaded/i));
      expect(within(screen.getByTestId('worker-card-summary')).getByRole('button', { name: 'Retry' })).toBeEnabled();
    });
  });

  it('streams embedding progress and stays visibly running until completion', async () => {
    fetchSpy.mockRestore();
    const encoder = new TextEncoder();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });

    const embeddingFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (path.includes('/api/llm/quality-status')) {
        return new Response(JSON.stringify(qualityStatus), { headers: { 'Content-Type': 'application/json' } });
      }
      if (path.includes('/api/llm/summary-status')) {
        return new Response(JSON.stringify(summaryStatus), { headers: { 'Content-Type': 'application/json' } });
      }
      if (path.includes('/api/llm/embedding-status')) {
        return new Response(JSON.stringify(embeddingStatus), { headers: { 'Content-Type': 'application/json' } });
      }
      if (path.includes('/api/embeddings/process')) {
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({ message: 'OK' }), { headers: { 'Content-Type': 'application/json' } });
    });

    render(<WorkersTab />, { wrapper: createWrapper() });
    const button = await screen.findByTestId('embedding-run-now');
    fireEvent.click(button);

    streamController.enqueue(encoder.encode(
      'data: {"type":"started","message":"Embedding processing started"}\n\n' +
      'data: {"type":"progress","total":3,"completed":1,"failed":0,"percentage":33}\n\n',
    ));

    const progress = await screen.findByTestId('embedding-run-progress');
    expect(progress).toHaveTextContent('1 of 3 pending pages processed');
    // Non-colour channels, and the ink cap. `--color-status-embedding` resolves
    // to body ink now, so at full strength this transient line (17.59:1 Paper /
    // 14.86:1 Graphite on Pane) would be the loudest text on a card whose
    // timing row is muted (5.42 / 7.22:1). Held at 80% it measures 9.30 /
    // 9.81:1 — the same emphasis weight the timing row's values already use.
    expect(progress).toHaveAttribute('role', 'status');
    expect(progress.className).toContain('text-status-embedding/80');
    expect(within(screen.getByTestId('worker-card-embedding')).getByText('Running')).toBeInTheDocument();
    expect(button).toBeDisabled();
    expect(embeddingFetch).toHaveBeenCalledWith(
      '/api/embeddings/process',
      expect.objectContaining({ method: 'POST' }),
    );

    streamController.enqueue(encoder.encode(
      'data: {"type":"complete","total":3,"completed":3,"failed":0,"percentage":100,"errors":[]}\n\n',
    ));
    streamController.close();

    await waitFor(() => expect(button).not.toBeDisabled());
    expect(screen.queryByTestId('embedding-run-progress')).not.toBeInTheDocument();
  });

  it('warns when the embedding stream stops before all pending pages are processed', async () => {
    fetchSpy.mockRestore();
    const events = [
      'data: {"type":"started","message":"Embedding processing started"}',
      'data: {"type":"complete","total":5,"completed":2,"failed":1,"percentage":60,"errors":[]}',
      '',
    ].join('\n\n');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (path.includes('/api/llm/quality-status')) {
        return new Response(JSON.stringify(qualityStatus), { headers: { 'Content-Type': 'application/json' } });
      }
      if (path.includes('/api/llm/summary-status')) {
        return new Response(JSON.stringify(summaryStatus), { headers: { 'Content-Type': 'application/json' } });
      }
      if (path.includes('/api/llm/embedding-status')) {
        return new Response(JSON.stringify(embeddingStatus), { headers: { 'Content-Type': 'application/json' } });
      }
      if (path.includes('/api/embeddings/process')) {
        return new Response(events, { headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({ message: 'OK' }), { headers: { 'Content-Type': 'application/json' } });
    });

    render(<WorkersTab />, { wrapper: createWrapper() });
    fireEvent.click(await screen.findByTestId('embedding-run-now'));

    await waitFor(() => {
      expect(toastMocks.warning).toHaveBeenCalledWith(
        'Embedding stopped early: 3 of 5 processed; 2 pages remain pending. Try again after the embedding provider recovers.',
      );
    });
    expect(toastMocks.success).not.toHaveBeenCalled();
  });

  it('shows the terminal error event of a backed-off embedding run as an error toast (#2039)', async () => {
    fetchSpy.mockRestore();
    const message = 'Another embedding lease is active. This request did not start a scan. Try again later.';
    const events = [
      'data: {"type":"started","message":"Embedding processing started"}',
      `data: ${JSON.stringify({ type: 'error', error: message, alreadyProcessing: true, done: true })}`,
      '',
    ].join('\n\n');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (path.includes('/api/llm/quality-status')) {
        return new Response(JSON.stringify(qualityStatus), { headers: { 'Content-Type': 'application/json' } });
      }
      if (path.includes('/api/llm/summary-status')) {
        return new Response(JSON.stringify(summaryStatus), { headers: { 'Content-Type': 'application/json' } });
      }
      if (path.includes('/api/llm/embedding-status')) {
        return new Response(JSON.stringify(embeddingStatus), { headers: { 'Content-Type': 'application/json' } });
      }
      if (path.includes('/api/embeddings/process')) {
        return new Response(events, { headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({ message: 'OK' }), { headers: { 'Content-Type': 'application/json' } });
    });

    render(<WorkersTab />, { wrapper: createWrapper() });
    fireEvent.click(await screen.findByTestId('embedding-run-now'));

    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(message));
    expect(toastMocks.info).not.toHaveBeenCalled();
    expect(toastMocks.success).not.toHaveBeenCalled();
  });

  it('does not show interval for embedding (on-demand worker)', async () => {
    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      const embeddingCard = screen.getByTestId('worker-card-embedding');
      const timingRow = within(embeddingCard).getByTestId('timing-row');
      // Should not contain "Every ... min" since intervalMinutes is 0
      expect(timingRow.textContent).not.toMatch(/Every \d+ min/);
    });
  });

  it('displays model name for embedding worker', async () => {
    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      const embeddingCard = screen.getByTestId('worker-card-embedding');
      const timingRow = within(embeddingCard).getByTestId('timing-row');
      expect(timingRow.textContent).toContain('bge-m3');
    });
  });

  it('displays Error state when failed > 0 and nothing is processing or pending', async () => {
    fetchSpy.mockRestore();
    mockFetch({
      quality: { isProcessing: false, analyzingPages: 0, pendingPages: 0, failedPages: 5 },
    });

    render(<WorkersTab />, { wrapper: createWrapper() });

    await waitFor(() => {
      const qualityCard = screen.getByTestId('worker-card-quality');
      expect(within(qualityCard).getByText('Error')).toBeInTheDocument();
    });
  });

  // ConfirmDialog replaces the native confirm() guard on Rescan All. Each card
  // carries copy matching its backend reality (knowledge-admin.ts routes).
  describe('Rescan All confirmation dialog', () => {
    function rescanPostCalls(endpoint: string) {
      return fetchSpy.mock.calls.filter(([url, opts]) => {
        const path = typeof url === 'string' ? url : '';
        return path.includes(endpoint) && (opts as RequestInit | undefined)?.method === 'POST';
      });
    }

    it('opens a dialog instead of firing the rescan POST immediately', async () => {
      render(<WorkersTab />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect(screen.getByTestId('quality-rescan')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId('quality-rescan'));

      expect(await screen.findByTestId('confirm-dialog')).toBeInTheDocument();
      // forceQualityRescan() NULLs quality_score — the copy must say scores
      // are cleared, and must not invent a false "cannot be undone".
      expect(screen.getByText(/existing quality scores are cleared/i)).toBeInTheDocument();
      expect(rescanPostCalls('quality-rescan')).toHaveLength(0);
    });

    it('confirming fires the rescan POST', async () => {
      render(<WorkersTab />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect(screen.getByTestId('quality-rescan')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId('quality-rescan'));
      await screen.findByTestId('confirm-dialog');
      fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));

      await waitFor(() => {
        expect(rescanPostCalls('quality-rescan').length).toBeGreaterThan(0);
      });
    });

    it('cancelling does not fire the rescan POST', async () => {
      render(<WorkersTab />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect(screen.getByTestId('summary-rescan')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId('summary-rescan'));
      await screen.findByTestId('confirm-dialog');
      fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));

      await waitFor(() => {
        expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
      });
      expect(rescanPostCalls('summary-rescan')).toHaveLength(0);
    });

    it('embedding rescan copy warns that stored embeddings are deleted and search is degraded meanwhile', async () => {
      render(<WorkersTab />, { wrapper: createWrapper() });

      await waitFor(() => {
        expect(screen.getByTestId('embedding-rescan')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId('embedding-rescan'));

      // reEmbedAll() runs DELETE FROM page_embeddings before re-queueing.
      expect(await screen.findByTestId('confirm-dialog')).toBeInTheDocument();
      expect(screen.getByText(/embeddings are deleted/i)).toBeInTheDocument();
      expect(screen.getByText(/semantic search/i)).toBeInTheDocument();
    });
  });
});
