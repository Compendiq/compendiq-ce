import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CommentsSidebar } from './CommentsSidebar';
import type { Comment } from './CommentThread';

// Mock framer-motion
vi.mock('framer-motion', () => ({
  m: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
    aside: ({ children, ...props }: React.HTMLAttributes<HTMLElement>) => <aside {...props}>{children}</aside>,
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useReducedMotion: () => false,
}));

const mockComments: Comment[] = [
  {
    id: 'c-1',
    authorName: 'Alice',
    body: 'Great article!',
    createdAt: new Date().toISOString(),
    resolved: false,
    parentId: null,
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

function renderSidebar(pageId = 'page-1') {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <CommentsSidebar pageId={pageId} />
    </QueryClientProvider>,
  );
}

describe('CommentsSidebar', () => {
  beforeEach(() => {
    mockApiFetch = vi.fn().mockResolvedValue(mockComments);
  });

  it('renders toggle button', () => {
    renderSidebar();
    expect(screen.getByTestId('comments-toggle')).toBeInTheDocument();
    expect(screen.getByText('Comments')).toBeInTheDocument();
  });

  it('opens sidebar panel when toggle is clicked', async () => {
    renderSidebar();
    fireEvent.click(screen.getByTestId('comments-toggle'));
    await vi.waitFor(() => {
      expect(screen.getByTestId('comments-sidebar')).toBeInTheDocument();
    });
  });

  it('shows comment count on toggle button', async () => {
    renderSidebar();
    // Wait for the query to resolve and show count
    await vi.waitFor(() => {
      // 2 top-level comments (c-1 and c-2, r-1 is a reply)
      expect(screen.getByText('2')).toBeInTheDocument();
    });
  });

  it('shows comment form in sidebar', async () => {
    renderSidebar();
    fireEvent.click(screen.getByTestId('comments-toggle'));
    await vi.waitFor(() => {
      expect(screen.getByTestId('comment-form')).toBeInTheDocument();
    });
  });

  it('closes sidebar when close button is clicked', async () => {
    renderSidebar();
    fireEvent.click(screen.getByTestId('comments-toggle'));
    await vi.waitFor(() => {
      expect(screen.getByTestId('comments-sidebar')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('comments-close'));
    expect(screen.queryByTestId('comments-sidebar')).not.toBeInTheDocument();
  });

  it('renders unresolved threads after loading', async () => {
    renderSidebar();
    fireEvent.click(screen.getByTestId('comments-toggle'));
    await vi.waitFor(() => {
      expect(screen.getByText('Great article!')).toBeInTheDocument();
    });
  });

  it('renders nested replies and their count', async () => {
    renderSidebar();
    fireEvent.click(screen.getByTestId('comments-toggle'));
    expect(await screen.findByText('I agree!')).toBeInTheDocument();
    expect(screen.getByTestId('comment-thread-c-1')).toHaveTextContent('1 reply');
  });

  it('hides resolved threads by default and shows toggle', async () => {
    renderSidebar();
    fireEvent.click(screen.getByTestId('comments-toggle'));
    await vi.waitFor(() => {
      expect(screen.getByTestId('show-resolved-toggle')).toBeInTheDocument();
    });
    expect(screen.getByTestId('show-resolved-toggle')).toHaveTextContent('Show 1 resolved thread');
  });

  it('shows resolved threads when toggle is clicked', async () => {
    renderSidebar();
    fireEvent.click(screen.getByTestId('comments-toggle'));
    await vi.waitFor(() => {
      expect(screen.getByTestId('show-resolved-toggle')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('show-resolved-toggle'));
    expect(screen.getByText('Needs some clarification.')).toBeInTheDocument();
  });

  it('shows empty state when no comments exist', async () => {
    mockApiFetch = vi.fn().mockResolvedValue([]);
    renderSidebar();
    fireEvent.click(screen.getByTestId('comments-toggle'));
    await vi.waitFor(() => {
      expect(screen.getByText('No comments yet')).toBeInTheDocument();
    });
  });
});

describe('CommentsSidebar timers do not outlive the component (#2055)', () => {
  beforeEach(() => {
    mockApiFetch = vi.fn().mockResolvedValue(mockComments);
  });

  afterEach(() => {
    // test-setup.ts skips its macrotask flush while fake timers are active.
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  function dispatch(name: string, commentId: string) {
    act(() => {
      window.dispatchEvent(new CustomEvent(name, { detail: { commentId } }));
    });
  }

  function expectNoThreadLookupAfterUnmount(unmount: () => void) {
    unmount();
    const querySelector = vi.spyOn(document, 'querySelector');
    expect(() => vi.advanceTimersByTime(2000)).not.toThrow();
    expect(
      querySelector.mock.calls.filter(([selector]) => String(selector).includes('comment-thread-')),
    ).toEqual([]);
  }

  it('does not look up the document after unmount when a select-while-open timer is pending', async () => {
    const view = renderSidebar();
    fireEvent.click(screen.getByTestId('comments-toggle'));
    await screen.findByTestId('comment-thread-c-1');

    vi.useFakeTimers();
    dispatch('compendiq:comment-select', 'c-1');
    expectNoThreadLookupAfterUnmount(view.unmount);
  });

  it('does not look up the document after unmount when an open-sidebar timer is pending', async () => {
    const view = renderSidebar();
    await screen.findByText('2');

    vi.useFakeTimers();
    dispatch('compendiq:comment-open-sidebar', 'c-1');
    expectNoThreadLookupAfterUnmount(view.unmount);
  });

  it('removes the flash class at unmount and runs no timer callback afterwards', async () => {
    mockApiFetch = vi.fn().mockResolvedValue([
      { ...mockComments[0], anchorData: { quote: 'Quoted text' } },
    ]);
    const anchor = document.createElement('span');
    anchor.setAttribute('data-comment-id', 'c-1');
    anchor.scrollIntoView = vi.fn();
    document.body.appendChild(anchor);

    const view = renderSidebar();
    fireEvent.click(screen.getByTestId('comments-toggle'));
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
