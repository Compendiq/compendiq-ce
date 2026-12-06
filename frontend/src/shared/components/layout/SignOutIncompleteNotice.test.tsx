import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { LOGOUT_BUSY_CODE } from '@compendiq/contracts';
import { ApiError } from '../../lib/api';
import { useAuthStore } from '../../../stores/auth-store';
import {
  dismissSignOutNotice,
  requestSignOut,
  SIGN_OUT_INCOMPLETE_STORAGE_KEY,
} from '../../../stores/sign-out-incomplete-store';
import { SIGN_OUT_INCOMPLETE_MESSAGE, SignOutIncompleteNotice } from './SignOutIncompleteNotice';

type Outcome = 'signed_out' | 'account_changed';
interface Request {
  userId: string | null;
  resolve: (outcome?: Outcome) => void;
  refuse: () => void;
}

const requests: Request[] = [];
const mockLogoutApi = vi.fn((userId: string | null) =>
  new Promise<Outcome>((resolve, reject) => {
    requests.push({
      userId,
      resolve: (outcome = 'signed_out') => resolve(outcome),
      refuse: () =>
        reject(new ApiError(503, 'Sign-out did not complete. Please try again.', LOGOUT_BUSY_CODE)),
    });
  }),
);

vi.mock('../../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api')>()),
  logoutApi: (userId: string | null) => mockLogoutApi(userId),
}));

const ALICE = { id: 'user-a', username: 'alice', role: 'user' as const };
const BOB = { id: 'user-b', username: 'bob', role: 'user' as const };

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

function GoTo({ to }: { to: string }) {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate(to)}>
      go
    </button>
  );
}

/** The notice in a layout-like frame: an account menu trigger, the main landmark and a route link. */
function renderNotice() {
  const tree = () => (
    <MemoryRouter>
      <button type="button" data-session-menu-trigger>
        alice menu
      </button>
      <button type="button">elsewhere</button>
      <SignOutIncompleteNotice />
      <main id="main-content" tabIndex={-1} />
      <GoTo to="/other" />
    </MemoryRouter>
  );
  const result = render(tree());
  return { ...result, rerenderTree: () => result.rerender(tree()) };
}

const status = () => screen.getByTestId('sign-out-incomplete-status');

/** Confirms sign-out and has the server refuse it: the notice is showing. */
async function showNotice() {
  const index = requests.length;
  act(() => requestSignOut(ALICE.id));
  act(() => requests[index]!.refuse());
  await settle();
  // A newly mounted status node receives its text a moment after mounting.
  await waitFor(() => expect(status()).toHaveTextContent(SIGN_OUT_INCOMPLETE_MESSAGE));
}

describe('SignOutIncompleteNotice', () => {
  beforeEach(() => {
    requests.length = 0;
    mockLogoutApi.mockClear();
    sessionStorage.clear();
    act(() => {
      dismissSignOutNotice();
      useAuthStore.getState().setAuth('token-1', ALICE);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => {
      dismissSignOutNotice();
      useAuthStore.getState().clearAuth();
    });
  });

  it('mounts an empty status node and no controls while there is nothing to show', () => {
    renderNotice();
    expect(status()).toHaveAttribute('role', 'status');
    expect(status()).toBeEmptyDOMElement();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
  });

  it('shows nothing while the confirmed sign-out is still out', () => {
    renderNotice();
    act(() => requestSignOut(ALICE.id));
    expect(status()).toBeEmptyDOMElement();
  });

  it('says that sign-out did not complete and that the user is still signed in, with Retry and Dismiss', async () => {
    renderNotice();
    await showNotice();
    expect(status().textContent).toMatch(/did not complete/i);
    expect(status().textContent).toMatch(/still signed in/i);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });

  it('does not take focus when it appears', async () => {
    renderNotice();
    const elsewhere = screen.getByRole('button', { name: 'elsewhere' });
    elsewhere.focus();
    await showNotice();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('keeps Retry and Dismiss outside the announcement subtree', async () => {
    renderNotice();
    await showNotice();
    expect(within(status()).queryByRole('button')).toBeNull();
    expect(status().contains(screen.getByRole('button', { name: 'Retry' }))).toBe(false);
    // The controls follow the text in reading and tab order.
    expect(status().compareDocumentPosition(screen.getByRole('button', { name: 'Retry' }))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('is still there long after a toast would have gone, and across a route change', async () => {
    vi.useFakeTimers();
    renderNotice();
    act(() => requestSignOut(ALICE.id));
    await act(async () => {
      requests[0]!.refuse();
      await vi.advanceTimersByTimeAsync(0);
    });
    // Visible at once; the status node is still within its settling moment.
    expect(screen.getByText(SIGN_OUT_INCOMPLETE_MESSAGE)).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(status()).toHaveTextContent(SIGN_OUT_INCOMPLETE_MESSAGE);

    fireEvent.click(screen.getByRole('button', { name: 'go' }));
    expect(status()).toHaveTextContent(SIGN_OUT_INCOMPLETE_MESSAGE);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  describe('a notice that exists before the layout mounts (restored after a reload)', () => {
    /** The state the store holds after a reload, without any layout mounted. */
    async function restoreWithoutLayout() {
      act(() => requestSignOut(ALICE.id));
      act(() => requests[0]!.refuse());
      await settle();
    }

    it('shows its content at once but establishes the empty status node first, then updates it once', async () => {
      await restoreWithoutLayout();
      vi.useFakeTimers();
      renderNotice();

      const node = status();
      const insertions: string[] = [];
      new MutationObserver((records) => {
        for (const record of records) insertions.push(record.target.textContent ?? '');
      }).observe(node, { childList: true, characterData: true, subtree: true });

      // First commit: the node is in the document and empty, the strip is fully visible.
      expect(node).toBeEmptyDOMElement();
      expect(screen.getByText(SIGN_OUT_INCOMPLETE_MESSAGE)).toBeInTheDocument();
      expect(screen.getByText(SIGN_OUT_INCOMPLETE_MESSAGE)).toHaveAttribute('aria-hidden', 'true');
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(status()).toBe(node);
      expect(node).toHaveTextContent(SIGN_OUT_INCOMPLETE_MESSAGE);
      expect(await Promise.resolve(insertions)).toEqual([SIGN_OUT_INCOMPLETE_MESSAGE]);
    });

    it('announces nothing more on a Retry, a repeated refusal or an ordinary re-render', async () => {
      await restoreWithoutLayout();
      vi.useFakeTimers();
      const { rerenderTree } = renderNotice();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });

      const node = status();
      const changes: MutationRecord[] = [];
      const observer = new MutationObserver((records) => changes.push(...records));
      observer.observe(node, { childList: true, characterData: true, subtree: true, attributes: true });

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      act(() => requests[1]!.refuse());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      rerenderTree();

      expect(observer.takeRecords()).toEqual([]);
      expect(changes).toEqual([]);
      expect(status()).toBe(node);
      expect(node).toHaveTextContent(SIGN_OUT_INCOMPLETE_MESSAGE);
    });

    it('keeps the buttons outside the status node and the visible text out of the accessibility tree', async () => {
      await restoreWithoutLayout();
      renderNotice();
      expect(status().contains(screen.getByRole('button', { name: 'Retry' }))).toBe(false);
      expect(status().contains(screen.getByRole('button', { name: 'Dismiss' }))).toBe(false);
      expect(document.querySelectorAll('[role="status"], [aria-live]')).toHaveLength(1);
    });
  });

  describe('one live node', () => {
    it('keeps its identity and text across re-renders, a Retry and a repeated refusal', async () => {
      const { rerenderTree } = renderNotice();
      const node = status();
      expect(node).toBeEmptyDOMElement();

      await showNotice();
      expect(status()).toBe(node);
      expect(node.textContent).toBe(SIGN_OUT_INCOMPLETE_MESSAGE);
      expect(document.querySelectorAll('[role="status"], [aria-live]')).toHaveLength(1);

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(status()).toBe(node);
      expect(node.textContent).toBe(SIGN_OUT_INCOMPLETE_MESSAGE);

      act(() => requests[1]!.refuse());
      await settle();
      rerenderTree();
      expect(status()).toBe(node);
      expect(node.textContent).toBe(SIGN_OUT_INCOMPLETE_MESSAGE);
      expect(document.querySelectorAll('[data-testid="sign-out-incomplete-notice"]')).toHaveLength(1);
    });

    it('goes empty again, in the same node, when the notice ends', async () => {
      renderNotice();
      const node = status();
      await showNotice();
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(status()).toBe(node);
      expect(node).toBeEmptyDOMElement();
    });
  });

  describe('Retry', () => {
    it('is a focusable native button that retries for the owner', async () => {
      renderNotice();
      await showNotice();
      const retry = screen.getByRole('button', { name: 'Retry' });
      expect(retry.tagName).toBe('BUTTON');
      expect(retry).not.toHaveAttribute('tabindex', '-1');
      retry.focus();
      expect(document.activeElement).toBe(retry);

      fireEvent.click(retry);
      expect(mockLogoutApi).toHaveBeenCalledTimes(2);
      expect(mockLogoutApi).toHaveBeenLastCalledWith(ALICE.id);
    });

    it('stays focusable with aria-disabled and Retrying… while a request is out, and sends one request for repeated activation', async () => {
      renderNotice();
      await showNotice();
      const retry = screen.getByRole('button', { name: 'Retry' });
      retry.focus();

      fireEvent.click(retry);
      fireEvent.click(retry);
      fireEvent.click(retry);
      expect(mockLogoutApi).toHaveBeenCalledTimes(2);

      const retrying = screen.getByRole('button', { name: 'Retrying…' });
      expect(retrying).toBe(retry);
      expect(retrying).toHaveAttribute('aria-disabled', 'true');
      expect(retrying).not.toBeDisabled();
      expect(document.activeElement).toBe(retrying);
    });

    it('keeps one notice and keeps focus on Retry through a repeated refusal', async () => {
      renderNotice();
      await showNotice();
      const retry = screen.getByRole('button', { name: 'Retry' });
      retry.focus();

      fireEvent.click(retry);
      act(() => requests[1]!.refuse());
      await settle();

      expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'Retry' })).toBe(retry);
      expect(retry).not.toHaveAttribute('aria-disabled');
      expect(document.activeElement).toBe(retry);
      expect(status()).toHaveTextContent(SIGN_OUT_INCOMPLETE_MESSAGE);
    });

    it('does not take focus back when the user moved on while the request was out', async () => {
      renderNotice();
      await showNotice();
      const retry = screen.getByRole('button', { name: 'Retry' });
      retry.focus();
      fireEvent.click(retry);

      const elsewhere = screen.getByRole('button', { name: 'elsewhere' });
      elsewhere.focus();
      act(() => requests[1]!.refuse());
      await settle();
      expect(document.activeElement).toBe(elsewhere);
    });

    it('signs out, ends the notice and sends one request when it succeeds', async () => {
      renderNotice();
      await showNotice();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      act(() => {
        useAuthStore.getState().clearAuth();
        requests[1]!.resolve();
      });
      await settle();
      expect(status()).toBeEmptyDOMElement();
      expect(mockLogoutApi).toHaveBeenCalledTimes(2);
      expect(sessionStorage.getItem(SIGN_OUT_INCOMPLETE_STORAGE_KEY)).toBeNull();
    });
  });

  describe('Dismiss', () => {
    it('moves focus from the strip to the account menu trigger', async () => {
      renderNotice();
      await showNotice();
      const dismiss = screen.getByRole('button', { name: 'Dismiss' });
      dismiss.focus();
      fireEvent.click(dismiss);
      expect(status()).toBeEmptyDOMElement();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'alice menu' }));
    });

    it('falls back to the main landmark when there is no account menu', async () => {
      render(
        <MemoryRouter>
          <SignOutIncompleteNotice />
          <main id="main-content" tabIndex={-1} />
        </MemoryRouter>,
      );
      await showNotice();
      const dismiss = screen.getByRole('button', { name: 'Dismiss' });
      dismiss.focus();
      fireEvent.click(dismiss);
      expect(document.activeElement).toBe(document.getElementById('main-content'));
    });

    it('leaves focus where the user moved it', async () => {
      renderNotice();
      await showNotice();
      const elsewhere = screen.getByRole('button', { name: 'elsewhere' });
      elsewhere.focus();
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(document.activeElement).toBe(elsewhere);
    });

    it('does not bring the notice back when the Retry it dismissed is then refused', async () => {
      renderNotice();
      await showNotice();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      act(() => requests[1]!.refuse());
      await settle();
      expect(status()).toBeEmptyDOMElement();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(mockLogoutApi).toHaveBeenCalledTimes(2);
    });
  });

  describe('account changes', () => {
    it('ends when the account leaves while the strip is on screen, and Retry is gone', async () => {
      renderNotice();
      await showNotice();
      act(() => useAuthStore.getState().clearAuth());
      expect(status()).toBeEmptyDOMElement();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it('ends for another account and sends nothing for it', async () => {
      renderNotice();
      await showNotice();
      act(() => useAuthStore.getState().setAuth('token-b', BOB));
      expect(status()).toBeEmptyDOMElement();
      expect(mockLogoutApi).toHaveBeenCalledTimes(1);
      expect(mockLogoutApi).not.toHaveBeenCalledWith(BOB.id);
    });

    it('ends while the strip is unmounted, and a layout mounted afterwards shows nothing', async () => {
      const first = renderNotice();
      await showNotice();
      first.unmount();
      act(() => useAuthStore.getState().setAuth('token-b', BOB));
      renderNotice();
      expect(status()).toBeEmptyDOMElement();
    });

    it('does not resurface a terminated notice for a batched A, B, A', async () => {
      renderNotice();
      await showNotice();
      act(() => {
        useAuthStore.getState().setAuth('token-b', BOB);
        useAuthStore.getState().setAuth('token-a', ALICE);
      });
      expect(status()).toBeEmptyDOMElement();
    });

    it('keeps the notice through a token refresh of the same account', async () => {
      renderNotice();
      await showNotice();
      act(() => useAuthStore.getState().setAuth('token-2', { ...ALICE }));
      expect(status()).toHaveTextContent(SIGN_OUT_INCOMPLETE_MESSAGE);
    });

    it('ignores the refusal of an attempt that settles after another account arrived', async () => {
      renderNotice();
      act(() => requestSignOut(ALICE.id));
      act(() => useAuthStore.getState().setAuth('token-b', BOB));
      act(() => requests[0]!.refuse());
      await settle();
      expect(status()).toBeEmptyDOMElement();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });
  });
});
