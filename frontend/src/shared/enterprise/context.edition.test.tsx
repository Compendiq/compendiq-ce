import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { EnterpriseProvider } from './context';
import { useEnterprise } from './use-enterprise';
import { _resetForTesting, _setScriptLoaderForTesting } from './loader';
import { useAuthStore } from '../../stores/auth-store';

/**
 * #2133: on a community deployment the license route is admin-only, so a
 * logged-out or non-admin caller can only be refused and the browser logs the
 * refusal. The provider reads the public deployment edition first and does not
 * send the request in exactly that case.
 */
function TestConsumer() {
  const { license, isEnterprise, isLoading } = useEnterprise();
  return (
    <div>
      <span data-testid="loading">{String(isLoading)}</span>
      <span data-testid="enterprise">{String(isEnterprise)}</span>
      <span data-testid="license">{license === null ? 'null' : license.tier}</span>
    </div>
  );
}

const COMMUNITY_LICENSE = { edition: 'community', tier: 'community', features: [], valid: true };
const EE_LICENSE = { edition: 'enterprise', tier: 'enterprise', features: ['oidc_sso'], valid: true };

type ConfigAnswer =
  | { kind: 'edition'; edition: 'community' | 'enterprise' | undefined }
  | { kind: 'status'; status: number }
  | { kind: 'deferred' };

interface Harness {
  urls: string[];
  licenseCalls: () => number;
  configCalls: () => number;
  resolveConfig: (edition: 'community' | 'enterprise') => void;
}

function installFetch(config: ConfigAnswer, license: Record<string, unknown>): Harness {
  const urls: string[] = [];
  let release: (r: Response) => void = () => {};
  const gate = new Promise<Response>((resolve) => {
    release = resolve;
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    urls.push(url);
    if (url.includes('/auth/refresh')) return new Response(null, { status: 401 });
    if (url.includes('/auth/login-page-config')) {
      if (config.kind === 'deferred') return gate;
      if (config.kind === 'status') return new Response(null, { status: config.status });
      return json(config.edition ? { variant: 'local-loop', edition: config.edition } : { variant: 'local-loop' });
    }
    if (url.includes('/admin/license')) {
      const { accessToken, user } = useAuthStore.getState();
      if (!accessToken) return new Response(null, { status: 401 });
      if (user?.role !== 'admin') return new Response(null, { status: 403 });
      return json(license);
    }
    return new Response(null, { status: 404 });
  });
  return {
    urls,
    licenseCalls: () => urls.filter((u) => u.includes('/admin/license')).length,
    configCalls: () => urls.filter((u) => u.includes('/auth/login-page-config')).length,
    resolveConfig: (edition) => release(json({ variant: 'local-loop', edition })),
  };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function login(role: 'user' | 'admin', token = `${role}-token`) {
  act(() => {
    useAuthStore.getState().setAuth(token, { id: '1', username: role, role });
  });
}

async function settled() {
  await waitFor(() => expect(screen.getByTestId('loading').textContent).toBe('false'));
}

function mount() {
  return render(
    <EnterpriseProvider>
      <TestConsumer />
    </EnterpriseProvider>,
  );
}

describe('EnterpriseProvider deployment edition (#2133)', () => {
  beforeEach(() => {
    _resetForTesting();
    _setScriptLoaderForTesting(() => Promise.reject(new Error('not available')));
    useAuthStore.getState().clearAuth();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useAuthStore.getState().clearAuth();
  });

  it('community, logged out: no license request, state as a 401 sets it', async () => {
    const h = installFetch({ kind: 'edition', edition: 'community' }, COMMUNITY_LICENSE);
    mount();
    await settled();
    expect(h.licenseCalls()).toBe(0);
    expect(screen.getByTestId('license').textContent).toBe('null');
    expect(screen.getByTestId('enterprise').textContent).toBe('false');
  });

  it('community, non-admin: no license request', async () => {
    login('user');
    const h = installFetch({ kind: 'edition', edition: 'community' }, COMMUNITY_LICENSE);
    mount();
    await settled();
    expect(h.licenseCalls()).toBe(0);
    expect(screen.getByTestId('license').textContent).toBe('null');
  });

  it('community, admin: the license is requested as today', async () => {
    login('admin');
    const h = installFetch({ kind: 'edition', edition: 'community' }, COMMUNITY_LICENSE);
    mount();
    await settled();
    expect(h.licenseCalls()).toBe(1);
    expect(screen.getByTestId('license').textContent).toBe('community');
  });

  it.each([
    ['logged out', null],
    ['non-admin', 'user'],
  ] as const)('enterprise, %s: the license is still requested (a lapsed licence stays visible)', async (_n, role) => {
    if (role) login(role);
    const h = installFetch({ kind: 'edition', edition: 'enterprise' }, EE_LICENSE);
    mount();
    await settled();
    expect(h.licenseCalls()).toBe(1);
  });

  it('a backend without the edition field: the license is requested', async () => {
    const h = installFetch({ kind: 'edition', edition: undefined }, COMMUNITY_LICENSE);
    mount();
    await settled();
    expect(h.licenseCalls()).toBe(1);
  });

  it('a failed edition lookup: the license is requested, and the lookup is retried on the next run', async () => {
    const h = installFetch({ kind: 'status', status: 500 }, COMMUNITY_LICENSE);
    mount();
    await settled();
    expect(h.licenseCalls()).toBe(1);
    expect(h.configCalls()).toBe(1);
    login('user');
    await waitFor(() => expect(h.configCalls()).toBe(2));
    await waitFor(() => expect(h.licenseCalls()).toBe(2));
  });

  it('an administrator mount makes no edition lookup and one license request (CE and EE)', async () => {
    for (const [edition, license] of [['community', COMMUNITY_LICENSE], ['enterprise', EE_LICENSE]] as const) {
      _resetForTesting();
      _setScriptLoaderForTesting(() => Promise.reject(new Error('not available')));
      login('admin');
      const h = installFetch({ kind: 'edition', edition }, license);
      const view = mount();
      await settled();
      expect(h.configCalls()).toBe(0);
      expect(h.licenseCalls()).toBe(1);
      view.unmount();
      vi.restoreAllMocks();
    }
  });

  it('an admin demoted in the same session looks the edition up and, on CE, sends no license request', async () => {
    login('admin');
    const h = installFetch({ kind: 'edition', edition: 'community' }, COMMUNITY_LICENSE);
    mount();
    await settled();
    expect(h.configCalls()).toBe(0);
    expect(h.licenseCalls()).toBe(1);
    login('user', 'admin-token');
    await waitFor(() => expect(h.configCalls()).toBe(1));
    await waitFor(() => expect(screen.getByTestId('license').textContent).toBe('null'));
    expect(h.licenseCalls()).toBe(1);
  });

  it.each([['unknown', undefined], ['known', 'community' as const]])(
    'a non-admin promoted to admin requests the license without a new lookup (edition %s)',
    async (_n, edition) => {
      login('user');
      const h = installFetch({ kind: 'edition', edition }, COMMUNITY_LICENSE);
      mount();
      await settled();
      expect(h.configCalls()).toBe(1);
      login('admin', 'user-token');
      await waitFor(() => expect(screen.getByTestId('license').textContent).toBe('community'));
      expect(h.configCalls()).toBe(1);
      expect(h.licenseCalls()).toBe(edition === undefined ? 2 : 1);
    },
  );

  it('reads the edition once per page load across token changes', async () => {
    const h = installFetch({ kind: 'edition', edition: 'community' }, COMMUNITY_LICENSE);
    mount();
    await settled();
    login('admin');
    await waitFor(() => expect(h.licenseCalls()).toBe(1));
    login('admin', 'rotated');
    await waitFor(() => expect(h.licenseCalls()).toBe(2));
    expect(h.configCalls()).toBe(1);
  });

  it('login during the lookup: only the run for the admin session sends the license request', async () => {
    const h = installFetch({ kind: 'deferred' }, COMMUNITY_LICENSE);
    mount();
    await waitFor(() => expect(h.configCalls()).toBe(1));
    login('admin');
    await act(async () => {
      h.resolveConfig('community');
    });
    await settled();
    await waitFor(() => expect(screen.getByTestId('license').textContent).toBe('community'));
    expect(h.licenseCalls()).toBe(1);
    // One lookup serves both runs.
    expect(h.configCalls()).toBe(1);
  });

  it('logout during the lookup: the superseded run sends nothing and sets nothing', async () => {
    login('user');
    const h = installFetch({ kind: 'deferred' }, COMMUNITY_LICENSE);
    mount();
    await waitFor(() => expect(h.configCalls()).toBe(1));
    act(() => {
      useAuthStore.getState().clearAuth();
    });
    await act(async () => {
      h.resolveConfig('community');
    });
    await settled();
    expect(h.licenseCalls()).toBe(0);
    expect(screen.getByTestId('license').textContent).toBe('null');
  });

  it('promotion during the lookup: the superseded run sends nothing, the admin run sends one request', async () => {
    login('user');
    const h = installFetch({ kind: 'deferred' }, COMMUNITY_LICENSE);
    mount();
    await waitFor(() => expect(h.configCalls()).toBe(1));
    login('admin', 'user-token');
    await waitFor(() => expect(screen.getByTestId('license').textContent).toBe('community'));
    expect(h.licenseCalls()).toBe(1);
    await act(async () => {
      h.resolveConfig('community');
    });
    expect(h.licenseCalls()).toBe(1);
    expect(h.configCalls()).toBe(1);
  });

  it('role change after load: a promoted user requests the license, a demoted admin drops it', async () => {
    login('user');
    const h = installFetch({ kind: 'edition', edition: 'community' }, COMMUNITY_LICENSE);
    mount();
    await settled();
    expect(h.licenseCalls()).toBe(0);
    login('admin', 'user-token');
    await waitFor(() => expect(screen.getByTestId('license').textContent).toBe('community'));
    expect(h.licenseCalls()).toBe(1);
    login('user', 'user-token');
    await waitFor(() => expect(screen.getByTestId('license').textContent).toBe('null'));
    expect(h.licenseCalls()).toBe(1);
  });
});
