import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, renderHook, act } from '@testing-library/react';
import { applyGuidePatch, guideFixture, guideUser, installGuideLocks } from '../../guide-test-utils';
import { useGuideSession } from './use-onboarding';
import { useKeyboardShortcutsStore } from '../../stores/keyboard-shortcuts-store';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { createElement } from 'react';
import { useClearCacheOnLogout } from './useClearCacheOnLogout';
import { useAuthStore } from '../../stores/auth-store';
import { useUiStore } from '../../stores/ui-store';
import { logoutApi } from '../lib/api';

function Probe() {
  useClearCacheOnLogout();
  return null;
}

function renderProbe(queryClient: QueryClient) {
  return render(
    createElement(QueryClientProvider, { client: queryClient }, createElement(Probe)),
  );
}

describe('useClearCacheOnLogout', () => {
  beforeEach(() => {
    // Start every test from a clean, logged-out store.
    useAuthStore.getState().clearAuth();
  });

  afterEach(() => {
    useAuthStore.getState().clearAuth();
  });

  it('clears cached page and permission data on logout (authenticated -> unauthenticated)', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(['pages', { page: 1 }], { items: [{ title: 'SECRET' }] });
    queryClient.setQueryData(['permissions', 'manage', 'space', 'SECRET'], { allowed: true });

    // Authenticated before the hook mounts, so the clearAuth below is a real
    // authenticated -> unauthenticated store transition.
    act(() => {
      useAuthStore.getState().setAuth('tok', { id: '1', username: 'a', role: 'admin' });
    });

    renderProbe(queryClient);

    // Sanity: cache is populated while the user is logged in.
    expect(queryClient.getQueryData(['pages', { page: 1 }])).toBeDefined();
    expect(queryClient.getQueryData(['permissions', 'manage', 'space', 'SECRET'])).toBeDefined();

    // Logout should wipe the in-memory cache so the next user in this tab
    // cannot read the previous user's data or cached permission results.
    act(() => {
      useAuthStore.getState().clearAuth();
    });

    expect(queryClient.getQueryData(['pages', { page: 1 }])).toBeUndefined();
    expect(queryClient.getQueryData(['permissions', 'manage', 'space', 'SECRET'])).toBeUndefined();
  });

  it('does not clear pre-existing cache when mounted while already logged out', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(['pages', { page: 1 }], { items: [{ title: 'PRELOGIN' }] });

    // The store is logged out (beforeEach) BEFORE the hook mounts, so there is
    // no authenticated -> unauthenticated transition after it subscribes, and
    // a correct implementation must leave the cache intact. A naive
    // `if (!isAuthenticated) queryClient.clear()` on mount would wipe this
    // pre-login data and fail here.
    renderProbe(queryClient);

    expect(queryClient.getQueryData(['pages', { page: 1 }])).toEqual({
      items: [{ title: 'PRELOGIN' }],
    });
  });

  it('does not clear the cache on a token refresh within a live session', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(['pages', { page: 1 }], { items: [{ title: 'SECRET' }] });

    act(() => {
      useAuthStore.getState().setAuth('tok', { id: '1', username: 'a', role: 'admin' });
    });

    renderProbe(queryClient);

    // Token refresh: setAuth fires again but isAuthenticated stays true.
    act(() => {
      useAuthStore.getState().setAuth('tok2', { id: '1', username: 'a', role: 'admin' });
    });

    expect(queryClient.getQueryData(['pages', { page: 1 }])).toEqual({
      items: [{ title: 'SECRET' }],
    });
  });

  // #885 via #1881: a tab of the other build ended A's session and B signed
  // in there; this tab never saw a logout and refreshes straight into B.
  it('wipes the previous account on a refresh into a DIFFERENT account, and mounted views refetch as the new one', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['permissions', 'manage', 'space', 'SECRET'], { allowed: true });
    act(() => {
      useAuthStore.getState().setAuth('tok', { id: '1', username: 'alice', role: 'admin' });
    });
    function PagesView() {
      useClearCacheOnLogout();
      const { data } = useQuery({
        queryKey: ['pages', 'mine'],
        queryFn: async () => `pages of ${useAuthStore.getState().user?.username}`,
        staleTime: Infinity,
      });
      return createElement('p', null, data ?? 'loading');
    }
    const view = render(createElement(QueryClientProvider, { client: queryClient }, createElement(PagesView)));
    await view.findByText('pages of alice');

    act(() => {
      useAuthStore.getState().setAuth('tok-b', { id: '2', username: 'bob', role: 'user' });
    });

    expect(queryClient.getQueryData(['permissions', 'manage', 'space', 'SECRET'])).toBeUndefined();
    await view.findByText('pages of bob');
    expect(view.queryByText('pages of alice')).toBeNull();
  });

  // The remembered New Page space lives in localStorage, not the query cache,
  // so `queryClient.clear()` would leave the previous user's space key behind
  // for whoever logs in next in the same tab (#1122).
  it('forgets remembered Confluence and Library spaces on logout', () => {
    localStorage.setItem('compendiq:last-confluence-space', 'DEV');
    localStorage.setItem('compendiq:library-recent-spaces', '["DEV","OPS"]');

    act(() => {
      useAuthStore.getState().setAuth('tok', { id: '1', username: 'a', role: 'admin' });
    });
    renderProbe(new QueryClient());
    expect(localStorage.getItem('compendiq:last-confluence-space')).toBe('DEV');
    expect(localStorage.getItem('compendiq:library-recent-spaces')).toBe('["DEV","OPS"]');

    act(() => {
      useAuthStore.getState().clearAuth();
    });

    expect(localStorage.getItem('compendiq:last-confluence-space')).toBeNull();
    expect(localStorage.getItem('compendiq:library-recent-spaces')).toBeNull();
  });

  // The sidebar tree's selected space is persisted in `compendiq-ui`, which is
  // shared by every account in the browser.
  it("does not start the next account in the previous account's sidebar space", async () => {
    act(() => {
      useAuthStore.getState().setAuth('tok-a', { id: 'user-a', username: 'alice', role: 'user' });
    });
    renderProbe(new QueryClient());
    act(() => {
      useUiStore.getState().setTreeSidebarSpaceKey('ALICE-PRIVATE');
    });
    expect(localStorage.getItem('compendiq-ui')).toContain('ALICE-PRIVATE');

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    await act(async () => {
      await logoutApi();
    });
    vi.restoreAllMocks();
    act(() => {
      useAuthStore.getState().setAuth('tok-b', { id: 'user-b', username: 'bob', role: 'user' });
    });

    expect(useUiStore.getState().treeSidebarSpaceKey).toBeUndefined();
    expect(localStorage.getItem('compendiq-ui')).not.toContain('ALICE-PRIVATE');
  });

  it.each(['logout', 'switch', 'relogin'].flatMap(transition =>
    ['before send', '401', 'success'].map(stage => ({ transition, stage })),
  ))('isolates a guide save at $stage across $transition', async ({ transition, stage }) => {
    const user = { id: guideUser, username: 'reader', role: 'user' } as const;
    const successor = transition === 'switch' ? { ...user, id: crypto.randomUUID() } : user;
    useAuthStore.getState().setAuth('initial', user);
    const client = new QueryClient();
    const { result } = renderHook(() => {
      useClearCacheOnLogout();
      return useGuideSession();
    }, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const settings = guideFixture();
    installGuideLocks(async (_, work) => {
      if (stage === 'before send') {
        entered.resolve();
        await release.promise;
      }
      return work();
    });
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      if (!init?.body) return Response.json(settings);
      entered.resolve();
      await release.promise;
      return stage === '401' ? Response.json({}, { status: 401 })
        : Response.json(applyGuidePatch(settings, String(init.body)));
    });
    try {
      const origin = result.current!;
      act(() => {
        useKeyboardShortcutsStore.getState().open();
        origin.reopen();
      });
      await entered.promise;
      await act(async () => {
        if (transition !== 'switch') useAuthStore.getState().clearAuth();
        if (transition !== 'logout') useAuthStore.getState().setAuth('new-login', successor);
        release.resolve();
      });
      expect(fetch.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET', new Headers(init?.headers).get('Authorization')]))
        .toEqual([['/api/settings', 'GET', 'Bearer initial'],
          ...(stage === 'before send' ? [] : [['/api/settings', 'PUT', 'Bearer initial']])]);
      expect(useAuthStore.getState().accessToken).toBe(transition === 'logout' ? null : 'new-login');
      expect(origin.signal.aborted).toBe(true);
      expect(result.current).not.toBe(origin);
      expect(result.current?.snapshot().state ?? 'idle').toBe('idle');
      expect(useKeyboardShortcutsStore.getState().isOpen).toBe(false);
      expect(client.getQueryData(['settings'])).toBeUndefined();
    } finally {
      release.resolve();
      fetch.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
