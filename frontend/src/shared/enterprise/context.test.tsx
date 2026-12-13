import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { EnterpriseProvider } from './context';
import { useEnterprise } from './use-enterprise';

// Mock the auth store (required by apiFetch)
vi.mock('../../stores/auth-store', () => ({
  useAuthStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) =>
      selector({
        accessToken: 'test-token',
        setAuth: vi.fn(),
        clearAuth: vi.fn(),
      }),
    {
      getState: () => ({
        accessToken: 'test-token',
        setAuth: vi.fn(),
        clearAuth: vi.fn(),
      }),
    },
  ),
}));

function TestConsumer() {
  const { license, isEnterprise, hasFeature, isLoading } = useEnterprise();
  return (
    <div>
      <span data-testid="loading">{String(isLoading)}</span>
      <span data-testid="enterprise">{String(isEnterprise)}</span>
      <span data-testid="license">{license === null ? 'null' : license.tier}</span>
      <span data-testid="has-oidc">{String(hasFeature('oidc_sso'))}</span>
    </div>
  );
}

/**
 * `/admin/license` answers `license`; the public edition lookup answers 404
 * like a backend that predates it (edition unknown → the license is asked).
 */
function mockLicenseFetch(license: Record<string, unknown>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    if (url.includes('/auth/login-page-config')) return new Response(null, { status: 404 });
    return new Response(JSON.stringify(license), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
}

describe('EnterpriseProvider (community mode)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should resolve to community mode when enterprise package is not installed', async () => {
    render(
      <EnterpriseProvider>
        <TestConsumer />
      </EnterpriseProvider>,
    );

    // Initially loading
    expect(screen.getByTestId('loading').textContent).toBe('true');

    // Wait for loading to complete
    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('false');
    });

    expect(screen.getByTestId('enterprise').textContent).toBe('false');
    expect(screen.getByTestId('license').textContent).toBe('null');
    expect(screen.getByTestId('has-oidc').textContent).toBe('false');
  });

  it('hasFeature should return false for all features in community mode', async () => {
    render(
      <EnterpriseProvider>
        <TestConsumer />
      </EnterpriseProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('false');
    });

    expect(screen.getByTestId('has-oidc').textContent).toBe('false');
  });

  it('always fetches /admin/license to determine edition', async () => {
    const fetchSpy = mockLicenseFetch({ edition: 'community', tier: 'community', features: [], valid: false });

    render(
      <EnterpriseProvider>
        <TestConsumer />
      </EnterpriseProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('false');
    });

    expect(fetchSpy.mock.calls.map(([input]) => String(input))).toContain('/api/admin/license');
    expect(screen.getByTestId('enterprise').textContent).toBe('false');
    expect(screen.getByTestId('license').textContent).toBe('community');
  });

  it('isEnterprise is true when backend returns valid non-community edition', async () => {
    mockLicenseFetch({ edition: 'enterprise', tier: 'enterprise', features: ['oidc_sso'], valid: true });

    render(
      <EnterpriseProvider>
        <TestConsumer />
      </EnterpriseProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('false');
    });

    expect(screen.getByTestId('enterprise').textContent).toBe('true');
    expect(screen.getByTestId('license').textContent).toBe('enterprise');
    expect(screen.getByTestId('has-oidc').textContent).toBe('true');
  });
});

describe('EnterpriseProvider shared frontend', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('never requests the bundle URL when the license response is CE-shaped (no canUpdate)', async () => {
    const fetchSpy = mockLicenseFetch({ edition: 'community', tier: 'community', features: [], valid: false });

    render(
      <EnterpriseProvider>
        <TestConsumer />
      </EnterpriseProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('false');
    });

    const urls = fetchSpy.mock.calls.map(([input]) =>
      typeof input === 'string' ? input : input instanceof Request ? input.url : String(input),
    );
    expect(urls).toContain('/api/admin/license');
    expect(urls.some((u) => u.includes('/api/enterprise/frontend.js'))).toBe(false);
  });

  it('enables licensed features without probing for an EE script', async () => {
    const fetchSpy = mockLicenseFetch({
          edition: 'enterprise',
          tier: 'enterprise',
          features: ['oidc_sso'],
          valid: true,
          canUpdate: true,
        });
    render(
      <EnterpriseProvider>
        <TestConsumer />
      </EnterpriseProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('false');
    });

    expect(fetchSpy.mock.calls.map(([url]) => String(url))).not.toContain('/api/enterprise/frontend.js');
    expect(screen.getByTestId('has-oidc').textContent).toBe('true');
    expect(screen.getByTestId('enterprise').textContent).toBe('true');
  });
});

describe('useEnterprise outside provider', () => {
  it('should return default community values', () => {
    render(<TestConsumer />);

    // Without provider, uses default context values
    expect(screen.getByTestId('enterprise').textContent).toBe('false');
    expect(screen.getByTestId('license').textContent).toBe('null');
    expect(screen.getByTestId('has-oidc').textContent).toBe('false');
  });
});
