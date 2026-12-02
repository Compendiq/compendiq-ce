import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NotesInspectorPanel } from './NotesInspectorPanel';
import { CommentForm } from './CommentForm';
import { CommentThread, type Comment } from './CommentThread';

const mockComments: Comment[] = [
  {
    id: 'c-1',
    authorName: 'Alice',
    body: 'Great article!',
    createdAt: new Date().toISOString(),
    resolved: false,
    parentId: null,
    anchorData: {
      quote: 'Important section in article',
    },
    replies: [{
      id: 'r-1',
      authorName: 'Charlie',
      body: 'I agree!',
      createdAt: new Date().toISOString(),
      resolved: false,
      parentId: 'c-1',
    }],
  },
  {
    id: 'c-2',
    authorName: 'Bob',
    body: 'Needs some clarification.',
    createdAt: new Date().toISOString(),
    resolved: true,
    parentId: null,
  },
];

let mockApiFetch: ReturnType<typeof vi.fn>;

vi.mock('../../lib/api', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}));

function renderNotesPanel(pageId: string | null = 'page-1') {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <NotesInspectorPanel pageId={pageId} />
    </QueryClientProvider>,
  );
}

describe('NotesInspectorPanel', () => {
  beforeEach(() => {
    mockApiFetch = vi.fn().mockResolvedValue(mockComments);
  });

  it('renders open and resolved filter tabs', async () => {
    renderNotesPanel();
    await waitFor(() => {
      expect(screen.getByTestId('notes-filter-open')).toHaveTextContent('Open (1)');
      expect(screen.getByTestId('notes-filter-resolved')).toHaveTextContent('Resolved (1)');
    });
  });

  it('applies horizontal inset padding to the Notes header and thread list', async () => {
    renderNotesPanel();

    const panel = await screen.findByTestId('notes-inspector-panel');
    const header = panel.firstElementChild as HTMLElement;
    const list = document.getElementById('notes-threads-list')!;

    expect(header).toHaveClass('px-3', 'py-3');
    expect(list).toHaveClass('px-3');
  });

  it('renders open note threads by default', async () => {
    renderNotesPanel();
    await waitFor(() => {
      expect(screen.getByText('Great article!')).toBeInTheDocument();
      expect(screen.queryByText('Needs some clarification.')).not.toBeInTheDocument();
    });
  });

  it('renders persisted nested replies and their count', async () => {
    renderNotesPanel();
    expect(await screen.findByText('I agree!')).toBeInTheDocument();
    expect(screen.getByTestId('comment-thread-c-1')).toHaveTextContent('1 reply');
  });

  it('lists threads as divided rows, not cards nested in the region', async () => {
    renderNotesPanel();
    const thread = await screen.findByTestId('comment-thread-c-1');
    expect(thread.classList).not.toContain('rounded-lg');
    expect(thread.classList).not.toContain('bg-card');
    expect(thread.classList).not.toContain('border');
    const list = document.getElementById('notes-threads-list')!;
    expect(list.classList).toContain('divide-y');
    expect(list.classList).toContain('divide-border');
    expect(list.classList).not.toContain('space-y-3');
  });

  it('switches to resolved note threads when resolved filter is clicked', async () => {
    renderNotesPanel();
    await waitFor(() => {
      expect(screen.getByTestId('notes-filter-resolved')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('notes-filter-resolved'));
    await waitFor(() => {
      expect(screen.getByText('Needs some clarification.')).toBeInTheDocument();
      expect(screen.queryByText('Great article!')).not.toBeInTheDocument();
    });
  });
  it('supports arrow key navigation on filter tabs and links to tabpanel', async () => {
    renderNotesPanel();
    await waitFor(() => {
      expect(screen.getByTestId('notes-filter-open')).toBeInTheDocument();
    });

    const tablist = screen.getByRole('tablist', { name: 'Filter notes by status' });
    expect(tablist).toBeInTheDocument();
    const openTab = screen.getByRole('tab', { name: /Open/ });
    const resolvedTab = screen.getByRole('tab', { name: /Resolved/ });
    const panel = screen.getByRole('tabpanel');

    expect(openTab).toHaveAttribute('aria-selected', 'true');
    expect(panel).toHaveAttribute('aria-labelledby', 'notes-tab-open');

    // Press ArrowRight to switch to resolved
    fireEvent.keyDown(tablist, { key: 'ArrowRight' });
    expect(resolvedTab).toHaveAttribute('aria-selected', 'true');
    expect(panel).toHaveAttribute('aria-labelledby', 'notes-tab-resolved');

    // Press ArrowLeft to switch back to open
    fireEvent.keyDown(tablist, { key: 'ArrowLeft' });
    expect(openTab).toHaveAttribute('aria-selected', 'true');
    expect(panel).toHaveAttribute('aria-labelledby', 'notes-tab-open');
  });


  it('toggles new note composer form', async () => {
    renderNotesPanel();
    await waitFor(() => {
      expect(screen.getByTestId('add-page-note-btn')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('add-page-note-btn'));
    expect(screen.getByPlaceholderText(/Write a note about this page/)).toBeInTheDocument();
    await screen.findByText('Great article!');
    expect(screen.getByRole('tabpanel')).toBeVisible();
  });

  it('hides empty-list guidance while composing and restores it on cancel', async () => {
    mockApiFetch.mockResolvedValue([]);
    renderNotesPanel();
    const emptyOpen = await screen.findByText('No open notes');
    expect(emptyOpen).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'New note' }));
    expect(screen.getByRole('textbox')).toBeVisible();
    expect(emptyOpen).not.toBeVisible();

    fireEvent.click(screen.getByRole('tab', { name: 'Resolved (0)' }));
    expect(screen.getByText('No resolved notes')).not.toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('No resolved notes')).toBeVisible();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('shows graceful fallback when pageId is null/unsaved', () => {
    renderNotesPanel(null);
    expect(screen.getByText('Notes are available on saved pages')).toBeInTheDocument();
  });

  it('renders error state on API failure and allows retry', async () => {
    mockApiFetch = vi.fn().mockRejectedValueOnce(new Error('Network error'));
    renderNotesPanel('page-err');

    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(screen.getByText('Failed to load notes')).toBeInTheDocument();
      expect(screen.getByText('Network error')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'New note' }));
    expect(screen.getByRole('alert')).toBeVisible();

    mockApiFetch.mockResolvedValueOnce(mockComments);
    fireEvent.click(screen.getByText('Retry'));

    await waitFor(() => {
      expect(screen.getByText('Great article!')).toBeInTheDocument();
    });
  });
});

describe('CommentForm & CommentThread Keyboard & Resilience', () => {
  it('submits form via Cmd+Enter / Ctrl+Enter', async () => {
    const onSubmit = vi.fn();
    render(<CommentForm onSubmit={onSubmit} placeholder="Write a note..." />);

    const textarea = screen.getByTestId('comment-textarea');
    fireEvent.change(textarea, { target: { value: 'Keyboard submit test' } });

    // Meta+Enter (Mac Cmd+Enter)
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
    expect(onSubmit).toHaveBeenCalledWith('Keyboard submit test');
  });

  it('cancels form via Escape key', () => {
    const onCancel = vi.fn();
    render(<CommentForm onSubmit={vi.fn()} onCancel={onCancel} />);

    const textarea = screen.getByTestId('comment-textarea');
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('preserves typed text on async submission failure (prevents data loss)', async () => {
    let rejectPromise: (err: Error) => void;
    const asyncSubmit = vi.fn().mockImplementation(() => {
      return new Promise<void>((_, reject) => {
        rejectPromise = reject;
      });
    });

    render(<CommentForm onSubmit={asyncSubmit} />);
    const textarea = screen.getByTestId('comment-textarea');
    fireEvent.change(textarea, { target: { value: 'Critical feedback that must not be lost' } });

    fireEvent.click(screen.getByTestId('comment-submit'));
    expect(asyncSubmit).toHaveBeenCalled();

    // Simulate async API rejection
    rejectPromise!(new Error('Server error'));
    await waitFor(() => {
      // Value is still in textarea
      expect(textarea).toHaveValue('Critical feedback that must not be lost');
    });
  });

  it('clears typed text when async submission succeeds', async () => {
    const asyncSubmit = vi.fn().mockResolvedValue(undefined);

    render(<CommentForm onSubmit={asyncSubmit} />);
    const textarea = screen.getByTestId('comment-textarea');
    fireEvent.change(textarea, { target: { value: 'Good note' } });

    fireEvent.click(screen.getByTestId('comment-submit'));
    await waitFor(() => {
      expect(textarea).toHaveValue('');
    });
  });

  it('allows keyboard navigation and activation for quote jump button', () => {
    const onJumpToAnchor = vi.fn();
    const commentWithQuote: Comment = {
      id: 'c-quote',
      authorName: 'Dan',
      body: 'Reviewing this snippet',
      createdAt: new Date().toISOString(),
      anchorData: { quote: 'Highlighted text from editor' },
    };

    render(
      <CommentThread
        comment={commentWithQuote}
        onReply={vi.fn()}
        onResolve={vi.fn()}
        onUnresolve={vi.fn()}
        onJumpToAnchor={onJumpToAnchor}
      />,
    );

    const quoteBtn = screen.getByTestId('comment-quote-c-quote');
    expect(quoteBtn.tagName).toBe('BUTTON');

    // Click
    fireEvent.click(quoteBtn);
    expect(onJumpToAnchor).toHaveBeenCalledWith('c-quote');

    // Enter key
    fireEvent.keyDown(quoteBtn, { key: 'Enter' });
    expect(onJumpToAnchor).toHaveBeenCalledTimes(2);

    // Space key
    fireEvent.keyDown(quoteBtn, { key: ' ' });
    expect(onJumpToAnchor).toHaveBeenCalledTimes(3);
  });
});

describe('NotesInspectorPanel timers do not outlive the component (#2055)', () => {
  beforeEach(() => {
    mockApiFetch = vi.fn().mockResolvedValue(mockComments);
  });

  afterEach(() => {
    // test-setup.ts skips its macrotask flush while fake timers are active.
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('does not look up the document after unmount when a comment-select timer is pending', async () => {
    const view = renderNotesPanel();
    await screen.findByTestId('comment-thread-c-1');

    vi.useFakeTimers();
    act(() => {
      window.dispatchEvent(
        new CustomEvent('compendiq:comment-select', { detail: { commentId: 'c-1' } }),
      );
    });
    view.unmount();

    const querySelector = vi.spyOn(document, 'querySelector');
    expect(() => vi.advanceTimersByTime(2000)).not.toThrow();
    expect(
      querySelector.mock.calls.filter(([selector]) => String(selector).includes('comment-thread-')),
    ).toEqual([]);
  });

  it('removes the flash class at unmount and runs no timer callback afterwards', async () => {
    const anchor = document.createElement('span');
    anchor.setAttribute('data-comment-id', 'c-1');
    anchor.scrollIntoView = vi.fn();
    document.body.appendChild(anchor);

    const view = renderNotesPanel();
    const quoteBtn = await screen.findByTestId('comment-quote-c-1');

    vi.useFakeTimers();
    fireEvent.click(quoteBtn);
    expect(anchor).toHaveClass('comment-flash');

    view.unmount();
    expect(anchor).not.toHaveClass('comment-flash');

    // A later jump must be able to replay the highlight: nothing stale may strip it.
    anchor.classList.add('comment-flash');
    vi.advanceTimersByTime(2000);
    expect(anchor).toHaveClass('comment-flash');
  });
});
