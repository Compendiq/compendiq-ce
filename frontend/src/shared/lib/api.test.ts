import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockSetAuth = vi.fn();
const mockClearAuth = vi.fn();
const mockEndSessionLocally = vi.fn();
let storeState: Record<string, unknown> = {};

vi.mock('../../stores/auth-store', () => ({
  useAuthStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector(storeState),
    {
      getState: () => storeState,
    },
  ),
  // The foreign-session rules (#2179) run against the real store in
  // logout-account-binding.test.ts; here no other account is persisted.
  readPersistedSignedInUserId: () => null,
  isSessionBarrierUp: () => false,
  endSessionLocally: () => mockEndSessionLocally(),
}));

/** Runs while the auth-cookie lock is being awaited, before `logoutApi`'s locked work. */
let duringLockWait: (() => void) | null = null;
vi.mock('./auth-cookie-lock', () => ({
  withAuthCookieLock: async <T,>(work: () => Promise<T>): Promise<T> => {
    await Promise.resolve();
    duringLockWait?.();
    return work();
  },
}));

// Import after mocks are set up
const { apiFetch, logoutApi, ApiError, RefreshUnavailableError } = await import('./api');
const { beginDraftEdit, persistDraft, readDraft } = await import('./editor-drafts');
const { readRecentSearches, rememberRecentSearch } = await import('./recent-searches');

const USER = { id: '00000000-0000-4000-8000-000000000001', username: 'test', role: 'user' };

/** Build a JWT whose payload carries the given `exp` (seconds since epoch). */
function makeJwt(exp: number): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = btoa(JSON.stringify({ exp }));
  return `${header}.${payload}.sig`;
}

/** The backend's retry-safe busy 503 body. */
function busyResponse(code: string): Response {
  return new Response(
    JSON.stringify({ statusCode: 503, error: 'Service Unavailable', message: 'busy', code }),
    { status: 503, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('apiFetch', () => {
  beforeEach(() => {
    storeState = {
      accessToken: 'valid-token',
      user: USER,
      isAuthenticated: true,
      setAuth: mockSetAuth,
      clearAuth: mockClearAuth,
    };
    mockSetAuth.mockClear();
    mockClearAuth.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends Authorization header when access token exists', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await apiFetch('/test');

    expect(globalThis.fetch).toHaveBeenCalledWith(
      '/api/test',
      expect.objectContaining({
        headers: expect.any(Headers),
      }),
    );
    const call = vi.mocked(globalThis.fetch).mock.calls[0];
    const headers = call[1]?.headers as Headers;
    expect(headers.get('Authorization')).toBe('Bearer valid-token');
  });

  it('attempts token refresh on 401 even when accessToken is null', async () => {
    storeState.accessToken = null;

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      // First call: 401 (no token sent)
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      // Refresh call: success
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ accessToken: 'new-token', user: USER }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
      )
      // Retry call: success
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: 'ok' }), {
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const result = await apiFetch('/test');

    expect(result).toEqual({ data: 'ok' });
    // Should have called refresh endpoint
    expect(fetchSpy).toHaveBeenCalledWith('/api/auth/refresh', expect.objectContaining({ method: 'POST' }));
    // Should have set auth with new token
    expect(mockSetAuth).toHaveBeenCalledWith('new-token', USER);
  });

  it('clears auth and throws when refresh fails on 401', async () => {
    storeState.accessToken = null;

    vi.spyOn(globalThis, 'fetch')
      // First call: 401
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      // Refresh call: fail
      .mockResolvedValueOnce(new Response('Invalid', { status: 401 }));

    await expect(apiFetch('/test')).rejects.toThrow('Session expired');
    expect(mockClearAuth).toHaveBeenCalled();
  });

  it('retries a retry-safe busy refresh with backoff and keeps the session until it succeeds', async () => {
    vi.useFakeTimers();
    storeState.accessToken = null;
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      .mockResolvedValueOnce(busyResponse('refresh_busy'))
      .mockResolvedValueOnce(busyResponse('refresh_busy'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ accessToken: 'new-token', user: USER }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: 'ok' }), { headers: { 'Content-Type': 'application/json' } }),
      );
    const refreshCalls = () => fetchSpy.mock.calls.filter(([url]) => url === '/api/auth/refresh').length;

    const result = apiFetch('/test');
    await vi.advanceTimersByTimeAsync(999);
    expect(refreshCalls()).toBe(1);
    await vi.advanceTimersByTimeAsync(3_001);

    await expect(result).resolves.toEqual({ data: 'ok' });
    expect(refreshCalls()).toBe(3);
    expect(mockSetAuth).toHaveBeenCalledWith('new-token', USER);
    expect(mockClearAuth).not.toHaveBeenCalled();
  });

  it('surfaces a 503 without clearing auth when the refresh stays busy', async () => {
    vi.useFakeTimers();
    storeState.accessToken = null;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      String(input) === '/api/auth/refresh'
        ? busyResponse('refresh_busy')
        : new Response('Unauthorized', { status: 401 }),
    );

    const result = apiFetch('/test');
    const settled = expect(result).rejects.toBeInstanceOf(RefreshUnavailableError);
    await vi.advanceTimersByTimeAsync(4_000);

    await settled;
    await expect(result).rejects.toMatchObject({ statusCode: 503 });
    expect(fetchSpy.mock.calls.filter(([url]) => url === '/api/auth/refresh')).toHaveLength(3);
    expect(mockClearAuth).not.toHaveBeenCalled();
  });

  // After a lost response or a proxy error the rotation may have committed;
  // presenting the cookie again would count as token reuse.
  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['an unmarked 503', () => Promise.resolve(new Response('<html>Bad gateway</html>', { status: 503 }))],
    ['a 502', () => Promise.resolve(new Response('bad gateway', { status: 502 }))],
  ])('does not retry the refresh after %s and keeps the session', async (_label, refresh) => {
    storeState.accessToken = null;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) =>
      String(input) === '/api/auth/refresh'
        ? refresh()
        : Promise.resolve(new Response('Unauthorized', { status: 401 })),
    );

    await expect(apiFetch('/test')).rejects.toBeInstanceOf(RefreshUnavailableError);
    expect(fetchSpy.mock.calls.filter(([url]) => url === '/api/auth/refresh')).toHaveLength(1);
    expect(mockClearAuth).not.toHaveBeenCalled();
  });

  // #1881: the legacy-client marker. The backend refuses session issuance
  // to a browser that does not carry it once enforcement is on, so every
  // request — and the refresh in particular — must identify this bundle.
  it('marks every request and the refresh it triggers as policy-aware', async () => {
    storeState.accessToken = null;
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ accessToken: 'new-token', user: USER }),
        { headers: { 'Content-Type': 'application/json' } },
      ))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
        headers: { 'Content-Type': 'application/json' },
      }));

    await apiFetch('/test', { headers: { 'X-Custom': 'kept' } });

    const [first, refresh, retry] = fetchSpy.mock.calls;
    expect(first?.[0]).toBe('/api/test');
    expect((first?.[1]?.headers as Headers).get('X-Compendiq-Client-Protocol')).toBe('1');
    expect((first?.[1]?.headers as Headers).get('X-Custom')).toBe('kept');
    expect(refresh?.[0]).toBe('/api/auth/refresh');
    expect((refresh?.[1]?.headers as Headers).get('X-Compendiq-Client-Protocol')).toBe('1');
    expect((retry?.[1]?.headers as Headers).get('X-Compendiq-Client-Protocol')).toBe('1');
  });

  // A policy-aware bundle only sees this through a header-stripping proxy,
  // and an old tab sees it after a deployment turned enforcement on. Either
  // way the cookie was never presented to the rotation, the session is not
  // gone, and the fix is a reload — so it is reported as exactly that.
  it('maps a 409 client_reload_required on refresh to the reload message, keeps auth and does not retry', async () => {
    storeState.accessToken = null;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      String(input) === '/api/auth/refresh'
        ? new Response(JSON.stringify({ error: 'client_reload_required' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        })
        : new Response('Unauthorized', { status: 401 }),
    );

    const failure = apiFetch('/test');
    await expect(failure).rejects.toBeInstanceOf(RefreshUnavailableError);
    await expect(failure).rejects.toMatchObject({
      retrySafe: false,
      message: 'This page is out of date. Reload to continue.',
    });
    expect(mockClearAuth).not.toHaveBeenCalled();
    expect(mockSetAuth).not.toHaveBeenCalled();

    // Fenced like every other indeterminate outcome: the next caller on the
    // same auth state does not replay the cookie.
    await expect(apiFetch('/again')).rejects.toMatchObject({
      message: 'This page is out of date. Reload to continue.',
    });
    expect(fetchSpy.mock.calls.filter(([url]) => url === '/api/auth/refresh')).toHaveLength(1);
  });

  it('still treats an ordinary 409 on refresh as a gone session', async () => {
    storeState.accessToken = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      String(input) === '/api/auth/refresh'
        ? new Response(JSON.stringify({ error: 'Conflict', message: 'nope' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        })
        : new Response('Unauthorized', { status: 401 }),
    );

    await expect(apiFetch('/test')).rejects.toThrow('Session expired');
    expect(mockClearAuth).toHaveBeenCalled();
  });

  it('deduplicates concurrent refresh calls on multiple 401s', async () => {
    storeState.accessToken = 'expired-token';

    let refreshCallCount = 0;
    // Track per-path call counts to distinguish initial vs retry calls
    const callCounts = new Map<string, number>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

      if (url === '/api/auth/refresh') {
        refreshCallCount++;
        await new Promise((r) => setTimeout(r, 10));
        // Update store so retry calls pick up the new token
        storeState.accessToken = 'refreshed-token';
        return new Response(
          JSON.stringify({ accessToken: 'refreshed-token', user: USER }),
          { headers: { 'Content-Type': 'application/json' } },
        );
      }

      // Track call count per path
      const count = (callCounts.get(url) ?? 0) + 1;
      callCounts.set(url, count);

      // First call to each path returns 401; retry (count 2) succeeds
      if (count === 1) {
        return new Response('Unauthorized', { status: 401 });
      }

      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    });

    // Fire 5 concurrent requests — all will get 401 and try to refresh
    const results = await Promise.all([
      apiFetch('/a'),
      apiFetch('/b'),
      apiFetch('/c'),
      apiFetch('/d'),
      apiFetch('/e'),
    ]);

    // All should succeed
    results.forEach((r) => expect(r).toEqual({ ok: true }));

    // Only ONE refresh call should have been made (deduplication)
    expect(refreshCallCount).toBe(1);
  });

  it('proactively refreshes an already-expired JWT before firing the request', async () => {
    // Token expired 60s ago — the "401 storm" scenario on session resume.
    storeState.accessToken = makeJwt(Math.floor(Date.now() / 1000) - 60);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === '/api/auth/refresh') {
          return new Response(
            JSON.stringify({
              accessToken: 'fresh-token',
              user: USER,
            }),
            { headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'Content-Type': 'application/json' },
        });
      },
    );

    const result = await apiFetch('/data');

    expect(result).toEqual({ ok: true });
    // The FIRST network call must be the proactive refresh, not /api/data.
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/auth/refresh');
    // /api/data must be fetched exactly once, carrying the refreshed token.
    const dataCalls = fetchSpy.mock.calls.filter((c) => c[0] === '/api/data');
    expect(dataCalls).toHaveLength(1);
    expect((dataCalls[0][1]?.headers as Headers).get('Authorization')).toBe('Bearer fresh-token');
    // Auth store received the fresh token.
    expect(mockSetAuth).toHaveBeenCalledWith('fresh-token', USER);
  });

  it('attempts refresh on 401 when accessToken exists but expired', async () => {
    storeState.accessToken = 'expired-token';

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ accessToken: 'refreshed', user: USER }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ result: 'success' }), {
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const result = await apiFetch('/data');
    expect(result).toEqual({ result: 'success' });
    expect(mockSetAuth).toHaveBeenCalledWith('refreshed', expect.any(Object));
  });

  // ── Response decoding: what the user is left holding when it goes wrong ────
  // Every call in the app goes through here, so these cover the ordinary
  // successes as well as the failures that produced an undiagnosable toast
  // (#1178).

  describe('success path', () => {
    it('returns the parsed body for a JSON response', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ id: 7, title: 'Page' }), {
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await expect(apiFetch('/pages/7')).resolves.toEqual({ id: 7, title: 'Page' });
    });

    it('resolves to undefined when the response is not JSON', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('plain text', { headers: { 'Content-Type': 'text/plain' } }),
      );

      await expect(apiFetch('/thing')).resolves.toBeUndefined();
    });

    it('resolves to undefined for a 204, which carries no body to parse', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(null, { status: 204, headers: { 'Content-Type': 'application/json' } }),
      );

      await expect(apiFetch('/pages/7')).resolves.toBeUndefined();
    });

    it('reports an empty JSON body as an ApiError, not a raw SyntaxError', async () => {
      // A 200 that promises JSON and delivers nothing. `res.json()` rejects
      // with a SyntaxError that is not an ApiError, so every caller's
      // `err instanceof ApiError` check misses and the toast shows a parser
      // message — or nothing at all.
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );

      const err = await apiFetch('/pages/7').catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.statusCode).toBe(200);
      expect(err.message).toMatch(/empty|malformed/i);
    });

    it('reports a malformed JSON body as an ApiError', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('<html>oops</html>', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await expect(apiFetch('/pages/7')).rejects.toBeInstanceOf(ApiError);
    });

    it.each([
      [200, 'application/json'],
      [201, 'application/json'],
      [206, 'application/json'],
      [200, 'application/octet-stream'],
      [201, 'application/octet-stream'],
      [206, 'application/octet-stream'],
    ])('preserves HTTP %s when reading a %s body fails after headers', async (status, contentType) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('Body connection lost')); },
      }), { status, headers: { 'Content-Type': contentType } }));

      await expect(apiFetch('/pages/7', { method: 'PUT' })).rejects.toMatchObject({
        name: 'ApiError',
        statusCode: status,
        message: `The server returned an empty or malformed response (HTTP ${status}). Please try again.`,
      });
    });

    it('still returns the binary bytes when the octet-stream body is readable', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
        new Uint8Array([0, 255, 17, 128]),
        { headers: { 'Content-Type': 'application/octet-stream' } },
      ));

      const blob = await apiFetch<Blob>('/models/client-assets/model/weights.bin');
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([0, 255, 17, 128]));
    });

    it('does not attach a successful status to a pre-response transport failure', async () => {
      const failure = new TypeError('Failed to fetch');
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(failure);

      await expect(apiFetch('/pages/7', { method: 'PUT' })).rejects.toBe(failure);
    });
  });

  describe('error path', () => {
    it("surfaces the backend's own message verbatim", async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ message: 'Markdown too large (max ~1MB)' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const err = await apiFetch('/pages/import/preview').catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.statusCode).toBe(400);
      expect(err.message).toBe('Markdown too large (max ~1MB)');
    });

    it('forwards allow-listed collab codes and Confluence version fields (#1448)', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            message: 'This page was modified in Confluence.',
            code: 'confluence_modified',
            remoteVersion: 9,
            localVersion: 7,
            statusCode: 409,
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const err = await apiFetch('/pages/1/collab/commit').catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.statusCode).toBe(409);
      expect(err.code).toBe('confluence_modified');
      expect(err.remoteVersion).toBe(9);
      expect(err.localVersion).toBe(7);
    });

    it('names the status when the error body is JSON without a message', async () => {
      // The one branch that could ever emit the bare 'Request failed' — which
      // took a full code audit to identify, because the string named nothing.
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ error: 'Bad Gateway' }), {
          status: 502,
          statusText: '',
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const err = await apiFetch('/pages').catch((e) => e);
      expect(err.message).toContain('502');
    });

    it('names the status for an HTML error page from the edge proxy', async () => {
      // What nginx returns above client_max_body_size: an HTML 413 that
      // Fastify never saw, so none of the app's error contract applies.
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('<html><body><center>nginx</center></body></html>', {
          status: 413,
          statusText: 'Request Entity Too Large',
          headers: { 'Content-Type': 'text/html' },
        }),
      );

      const err = await apiFetch('/pages/import/preview').catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.statusCode).toBe(413);
      expect(err.message).toContain('413');
      expect(err.message).toContain('Request Entity Too Large');
    });

    it('names the status when there is no body and no reason phrase', async () => {
      // HTTP/2 has no reason phrase, so statusText is always '' — and the old
      // `body.message ?? …` let that empty string through as the message.
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(null, { status: 500, statusText: '' }),
      );

      const err = await apiFetch('/pages').catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.message.trim().length).toBeGreaterThan(0);
      expect(err.message).toContain('500');
    });
  });
});

describe('logoutApi', () => {
  beforeEach(() => {
    storeState = {
      accessToken: 'my-token',
      user: { id: '1', username: 'test', role: 'user' },
      isAuthenticated: true,
      setAuth: mockSetAuth,
      clearAuth: mockClearAuth,
    };
    mockSetAuth.mockClear();
    mockClearAuth.mockClear();
    mockEndSessionLocally.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls backend logout and clears auth', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ message: 'Logged out' }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await logoutApi();

    expect(fetchSpy).toHaveBeenCalledWith('/api/auth/logout', expect.objectContaining({
      method: 'POST',
      credentials: 'include',
      headers: expect.any(Headers),
    }));
    const headers = fetchSpy.mock.calls[0]?.[1]?.headers as Headers;
    expect(headers.get('Authorization')).toBe('Bearer my-token');
    // #1881: logout identifies the bundle like every other session route.
    expect(headers.get('X-Compendiq-Client-Protocol')).toBe('1');
    expect(mockClearAuth).toHaveBeenCalled();
  });

  it('clears auth even when backend call fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network error'));

    await logoutApi();

    expect(mockClearAuth).toHaveBeenCalled();
  });

  it('keeps the session and rejects when the server could not revoke anything (marked 503)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(busyResponse('logout_busy'));

    await expect(logoutApi()).rejects.toMatchObject({
      statusCode: 503,
      message: 'Sign-out did not complete. Please try again.',
    });
    expect(mockClearAuth).not.toHaveBeenCalled();
  });

  // GHSA-r652-53hc-h6jh: sign-out discards local editor drafts and recent
  // searches, but only once it has actually completed — a busy 503 keeps the
  // session and both.
  it('keeps local drafts and recent searches on the marked 503 and discards them once sign-out completes', async () => {
    localStorage.clear();
    const pending = beginDraftEdit('page-7');
    if (!pending) throw new Error('expected a signed-in draft scope');
    persistDraft(pending, () => '<p>unsaved</p>');
    rememberRecentSearch('quarterly numbers');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(busyResponse('logout_busy'));
    await expect(logoutApi()).rejects.toMatchObject({ statusCode: 503 });
    expect(readDraft('page-7')).toBe('<p>unsaved</p>');
    expect(readRecentSearches()).toEqual(['quarterly numbers']);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 204 }));
    await logoutApi();
    expect(readDraft('page-7')).toBeNull();
    expect(readRecentSearches()).toEqual([]);
  });

  it('clears auth on an unmarked 503 from a proxy', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>Unavailable</html>', { status: 503 }));

    await logoutApi();

    expect(mockClearAuth).toHaveBeenCalled();
  });

  it('still clears auth on other logout failures', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('boom', { status: 500 }));

    await logoutApi();

    expect(mockClearAuth).toHaveBeenCalled();
  });

  it('sends request without Authorization when no token', async () => {
    storeState.accessToken = null;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ message: 'Logged out' }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await logoutApi();

    expect(fetchSpy).toHaveBeenCalledWith('/api/auth/logout', expect.objectContaining({
      method: 'POST',
      credentials: 'include',
      headers: expect.any(Headers),
    }));
    const headers = fetchSpy.mock.calls[0]?.[1]?.headers as Headers;
    expect(headers.has('Authorization')).toBe(false);
    expect(headers.get('X-Compendiq-Client-Protocol')).toBe('1');
    expect(mockClearAuth).toHaveBeenCalled();
  });

  // #2154: an attempt acts only while the tab still shows the account that
  // asked. Another account can reach the tab while the lock is awaited or the
  // response is read; nothing may then be sent or cleared for it.
  describe('bound to the account that asked (#2154)', () => {
    const ASKING = { id: '1', username: 'test', role: 'user' };
    const OTHER = { id: '2', username: 'other', role: 'user' };
    const showOtherAccount = () => {
      storeState = { ...storeState, accessToken: 'other-token', user: OTHER };
    };

    beforeEach(() => {
      localStorage.clear();
      // The other account's local draft and recent search, as the tab holds them once it adopted it.
      showOtherAccount();
      const pending = beginDraftEdit('page-9');
      if (!pending) throw new Error('expected a signed-in draft scope');
      persistDraft(pending, () => '<p>other draft</p>');
      rememberRecentSearch('other terms');
      storeState = { ...storeState, accessToken: 'my-token', user: ASKING };
    });

    afterEach(() => {
      duringLockWait = null;
    });

    function expectOtherAccountUntouched() {
      expect(mockClearAuth).not.toHaveBeenCalled();
      expect(storeState.user).toEqual(OTHER);
      expect(readDraft('page-9')).toBe('<p>other draft</p>');
      expect(readRecentSearches()).toEqual(['other terms']);
    }

    /** A response whose body is read asynchronously; the other account arrives during that read. */
    function responseSwitchingAccountWhileRead(status: number, body: unknown): Response {
      return {
        status,
        ok: status < 400,
        json: async () => {
          await Promise.resolve();
          showOtherAccount();
          if (body === undefined) throw new SyntaxError('Unexpected token <');
          return body;
        },
      } as unknown as Response;
    }

    it('sends nothing and clears nothing when the other account arrived while the cookie lock was awaited', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
      duringLockWait = showOtherAccount;

      await expect(logoutApi(ASKING.id)).resolves.toBe('account_changed');

      expect(fetchSpy).not.toHaveBeenCalled();
      expectOtherAccountUntouched();
    });

    it('reports the attempt void, instead of the refusal, when the other account arrived while the marked 503 was read', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(responseSwitchingAccountWhileRead(503, {
        statusCode: 503,
        error: 'ServiceUnavailableError',
        message: 'Sign-out did not complete. Please try again.',
        code: 'logout_busy',
      }));

      await expect(logoutApi(ASKING.id)).resolves.toBe('account_changed');

      expectOtherAccountUntouched();
    });

    it('clears nothing for the other account when it arrived while an unmarked 503 was read', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(responseSwitchingAccountWhileRead(503, undefined));

      await expect(logoutApi(ASKING.id)).resolves.toBe('account_changed');

      expectOtherAccountUntouched();
    });

    it('signs out when the tab still shows the account that asked, naming it in the request (#2179)', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

      await expect(logoutApi(ASKING.id)).resolves.toBe('signed_out');

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const init = fetchSpy.mock.calls[0]?.[1];
      expect((init?.headers as Headers).get('Authorization')).toBe('Bearer my-token');
      expect((init?.headers as Headers).get('Content-Type')).toBe('application/json');
      expect(init?.body).toBe(JSON.stringify({ expectedUserId: ASKING.id }));
      expect(mockClearAuth).toHaveBeenCalledTimes(1);
      expect(mockEndSessionLocally).not.toHaveBeenCalled();
    });

    it('ends only this tab\'s session on the marked account-mismatch refusal (#2179)', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
        JSON.stringify({ statusCode: 409, error: 'Conflict', message: 'refused', code: 'logout_account_mismatch' }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      ));

      await expect(logoutApi(ASKING.id)).resolves.toBe('signed_out_locally');

      expect(mockEndSessionLocally).toHaveBeenCalledTimes(1);
      expect(mockClearAuth).not.toHaveBeenCalled();
      expect(localStorage.getItem('compendiq-draft-signout-epoch')).toBeNull();
    });
  });
});

// #1116 review r3: several admin routes answer {error: <human text>} rather
// than the app's global {error: NAME, message: text} shape — the refusal text
// must still reach the toast instead of a bare status line.
describe('failureMessage error-field fallback (#1116 r3)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('surfaces a prose {error} body when {message} is absent', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'The backfill job is still running or queued — wait for it to finish before re-running', statusCode: 409 }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(apiFetch('/admin/embedding/shadow-migration/backfill', { method: 'POST' })).rejects.toThrow(
      /still running or queued/,
    );
  });

  it('does not mistake a single-token error NAME for a message', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'InternalServerError', statusCode: 500 }), {
        status: 500,
        statusText: '',
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(apiFetch('/whatever')).rejects.toThrow(/Request failed \(HTTP 500\)/);
  });

  it('does not attempt token refresh on /auth/login or /auth/register 401 and preserves server message', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ message: 'Invalid username or password' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(
      apiFetch('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: 'alice', password: 'wrong' }),
      }),
    ).rejects.toThrow('Invalid username or password');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('/api/auth/login');
  });

  it('does not force Content-Type: application/json for FormData bodies', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const formData = new FormData();
    formData.append('name', 'test');

    await apiFetch('/upload', { method: 'POST', body: formData });

    const sentHeaders = fetchSpy.mock.calls[0]?.[1]?.headers as Headers;
    expect(sentHeaders.has('Content-Type')).toBe(false);
  });
});

