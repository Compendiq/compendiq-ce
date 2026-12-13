import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The logger is captured, not silenced: a read must write nothing at all.
vi.mock('../../../core/utils/logger.js', () => {
  const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() };
  return { logger: { ...logger, child: () => logger } };
});

import { logger } from '../../../core/utils/logger.js';
import {
  ConfluenceClient,
  confluenceDestinationId,
  STORAGE_EVIDENCE_DEADLINE_MS,
  STORAGE_EVIDENCE_MAX_RESPONSE_BYTES,
} from './confluence-client.js';
import { acquireToken, getRateLimit, resetRateLimiter, setRateLimit, tryAcquireToken } from './confluence-rate-limiter.js';

/** A value that must never leave the read: it stands in every response body below. */
const SENTINEL = 'SENTINEL-2146-authored-content';
const MAX_UNITS = 2_097_152;

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

/**
 * #2146 — `readStorageEvidence` against a real loopback HTTP server (undici
 * is not mocked): what it asks for, how each answer is classified, and that
 * the deadline and the cap end a response that never ends on its own.
 */
describe('ConfluenceClient.readStorageEvidence (#2146)', () => {
  let server: Server;
  let baseUrl = '';
  let handler: Handler = () => undefined;
  const requests: Array<{ url: string; authorization: string | undefined }> = [];
  /** Sockets the server saw close before it had ended its response. */
  let abandoned = 0;

  beforeAll(async () => {
    server = createServer((request, response) => {
      requests.push({ url: request.url ?? '', authorization: request.headers.authorization });
      response.on('close', () => { if (!response.writableEnded) abandoned += 1; });
      handler(request, response);
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  });

  beforeEach(() => {
    requests.length = 0;
    abandoned = 0;
    handler = () => undefined;
    vi.clearAllMocks();
    setRateLimit(600);
    resetRateLimiter();
  });

  afterEach(() => {
    // No class, not even a failure, writes a line; so no body text can be in one.
    // (The limiter's own line about the rate these tests set is not the read's.)
    const lines = Object.values(logger)
      .flatMap((method) => (vi.isMockFunction(method) ? method.mock.calls : []))
      .filter((call) => call[1] !== 'Confluence rate limit updated');
    expect(JSON.stringify(lines)).toBe('[]');
    resetRateLimiter();
    setRateLimit(60);
  });

  const client = (): ConfluenceClient => new ConfluenceClient(baseUrl, 'evidence-pat');
  const read = (options: { current?: boolean; deadlineMs?: number; maxResponseBytes?: number; maxStorageUnits?: number } = {}) =>
    client().readStorageEvidence('42', 7, { current: false, maxStorageUnits: MAX_UNITS, ...options });
  const page = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: '42',
    title: SENTINEL,
    version: { number: 7 },
    body: { storage: { value: `<p>${SENTINEL}</p>` } },
    ...overrides,
  });
  const json = (status: number, body: unknown): Handler => (_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

  it('reads one exact historical version with the actor’s token, once', async () => {
    handler = json(200, page());
    await expect(read()).resolves.toEqual({ class: 'ok', storage: `<p>${SENTINEL}</p>` });
    expect(requests).toEqual([{
      url: '/rest/api/content/42?status=historical&version=7&expand=body.storage,version',
      authorization: 'Bearer evidence-pat',
    }]);
  });

  it('asks for the current version without the historical status, and still checks its number', async () => {
    handler = json(200, page());
    await expect(read({ current: true })).resolves.toMatchObject({ class: 'ok' });
    expect(requests.map((request) => request.url)).toEqual(['/rest/api/content/42?expand=body.storage,version']);
    handler = json(200, page({ version: { number: 8 } }));
    await expect(read({ current: true })).resolves.toEqual({ class: 'identity_mismatch' });
  });

  it('admits an empty storage and a storage of exactly the unit bound', async () => {
    handler = json(200, page({ body: { storage: { value: '' } } }));
    await expect(read()).resolves.toEqual({ class: 'ok', storage: '' });
    handler = json(200, page({ body: { storage: { value: 'x'.repeat(64) } } }));
    await expect(read({ maxStorageUnits: 64 })).resolves.toMatchObject({ class: 'ok' });
    await expect(read({ maxStorageUnits: 63 })).resolves.toEqual({ class: 'too_large' });
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [429, 'http_error'],
    [500, 'http_error'],
    [503, 'http_error'],
    [300, 'redirect'],
    [302, 'redirect'],
    [304, 'redirect'],
    [308, 'redirect'],
  ] as const)('classifies HTTP %i as %s after one request, without a retry', async (status, expected) => {
    handler = json(status, { statusCode: status, message: SENTINEL });
    await expect(read()).resolves.toEqual({ class: expected });
    expect(requests).toHaveLength(1);
  });

  it.each([
    ['another page id', page({ id: '43' })],
    ['a numeric page id', page({ id: 42 })],
    ['another version', page({ version: { number: 6 } })],
    ['a version number as text', page({ version: { number: '7' } })],
    ['no version', page({ version: undefined })],
  ])('refuses %s as an identity mismatch', async (_name, body) => {
    handler = json(200, body);
    await expect(read()).resolves.toEqual({ class: 'identity_mismatch' });
  });

  it.each([
    ['a body that is not JSON', `<html>${SENTINEL}</html>`],
    ['an empty body', ''],
    ['JSON null', 'null'],
    ['a page without storage', page({ body: {} })],
    ['a storage that is not text', page({ body: { storage: { value: 7 } } })],
    ['a storage holding U+0000', page({ body: { storage: { value: `<p>${SENTINEL}\u0000</p>` } } })],
  ])('classifies %s as malformed', async (_name, body) => {
    handler = json(200, body);
    await expect(read()).resolves.toEqual({ class: 'malformed' });
  });

  it('refuses a declared length past the cap without reading the body', async () => {
    let wrote = 0;
    handler = (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '4096' });
      const feed = setInterval(() => { wrote += 1; response.write(SENTINEL); }, 5);
      response.on('close', () => clearInterval(feed));
    };
    await expect(read({ maxResponseBytes: 1024 })).resolves.toEqual({ class: 'too_large' });
    expect(wrote).toBeLessThan(40);
    await vi.waitFor(() => expect(abandoned).toBe(1));
  });

  it('stops reading a chunked reply without a length once it passes the cap', async () => {
    let wrote = 0;
    handler = (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      // Endless: only the reader can end this response.
      const feed = setInterval(() => { wrote += 1; response.write(SENTINEL.repeat(8)); }, 2);
      response.on('close', () => clearInterval(feed));
    };
    const started = Date.now();
    await expect(read({ maxResponseBytes: 2048 })).resolves.toEqual({ class: 'too_large' });
    expect(Date.now() - started).toBeLessThan(STORAGE_EVIDENCE_DEADLINE_MS / 2);
    await vi.waitFor(() => expect(abandoned).toBe(1));
    const atClose = wrote;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(wrote).toBe(atClose);
  });

  it('ends at the deadline when the headers never arrive', async () => {
    handler = () => undefined;
    const started = Date.now();
    await expect(read({ deadlineMs: 150 })).resolves.toEqual({ class: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(requests).toHaveLength(1);
    await vi.waitFor(() => expect(abandoned).toBe(1));
  });

  it('ends at the same deadline when the body stalls after the headers', async () => {
    handler = (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write(`{"id":"42","title":"${SENTINEL}"`);
    };
    const started = Date.now();
    await expect(read({ deadlineMs: 150 })).resolves.toEqual({ class: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2_000);
    await vi.waitFor(() => expect(abandoned).toBe(1));
  });

  it('counts the deadline from entry: a slow trickle of a valid body does not extend it', async () => {
    handler = (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      const feed = setInterval(() => response.write(' '), 20);
      response.on('close', () => clearInterval(feed));
    };
    const started = Date.now();
    await expect(read({ deadlineMs: 200 })).resolves.toEqual({ class: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('classifies a dropped connection as a transport failure, once', async () => {
    handler = (request) => { request.socket.destroy(); };
    await expect(read()).resolves.toEqual({ class: 'transport' });
    expect(requests).toHaveLength(1);
  });

  it('sends nothing and queues nothing when no rate limit token is free', async () => {
    handler = json(200, page());
    // Only the clock the token bucket refills by is held; timers stay real. On the wall clock a drained bucket
    // keeps a fraction of a token and holds a whole one again within 100 ms at 600 rpm.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      while (tryAcquireToken()) { /* take every token */ }
      await expect(read()).resolves.toEqual({ class: 'quota_exhausted' });
      expect(requests).toHaveLength(0);
      expect(getRateLimit().queueDepth).toBe(0);
      // Ten token intervals later tokens are free again, and a request parked for one would be sent by the
      // limiter's own timer within 100 ms: nothing was parked.
      vi.setSystemTime(Date.now() + 1_000);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(requests).toHaveLength(0);
      expect(getRateLimit().queueDepth).toBe(0);
      expect(tryAcquireToken()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not overtake a request that is already waiting for a token', async () => {
    handler = json(200, page());
    setRateLimit(1);
    resetRateLimiter();
    expect(tryAcquireToken()).toBe(true);
    const waiter = acquireToken();
    expect(getRateLimit().queueDepth).toBe(1);
    await expect(read()).resolves.toEqual({ class: 'quota_exhausted' });
    expect(requests).toHaveLength(0);
    expect(getRateLimit().queueDepth).toBe(1);
    resetRateLimiter();
    await waiter;
  });

  it('takes exactly one token for a read that is sent', async () => {
    handler = json(200, page());
    setRateLimit(2);
    resetRateLimiter();
    await expect(read()).resolves.toMatchObject({ class: 'ok' });
    expect(tryAcquireToken()).toBe(true);
    expect(tryAcquireToken()).toBe(false);
  });

  it('has bounds that hold the largest storage it may admit', () => {
    // A storage of the unit bound is at most three bytes per unit, and JSON may double it.
    expect(STORAGE_EVIDENCE_MAX_RESPONSE_BYTES).toBeGreaterThanOrEqual(MAX_UNITS * 3 * 2);
    expect(STORAGE_EVIDENCE_DEADLINE_MS).toBe(10_000);
  });
});

/**
 * #2146 — the destination identity is pinned with admitted evidence and
 * compared by a later runtime, so its exact form is frozen.
 */
describe('ConfluenceClient.destinationId (#2146)', () => {
  const id = (stored: string, dockerHost?: string): string | null => {
    if (dockerHost === undefined) vi.stubEnv('CONFLUENCE_DOCKER_HOST', '');
    else vi.stubEnv('CONFLUENCE_DOCKER_HOST', dockerHost);
    try {
      return new ConfluenceClient(stored, 'pat').destinationId;
    } finally {
      vi.unstubAllEnvs();
    }
  };
  const GOLDEN = 'c5611ecd4eb333efa04d0546dc9cb34441246646d81631126495b4a0514a613a';
  const DOT_SEGMENT = 'dfdd7e7aab5d30fe3a20bc7b4ad356b97dc045073c8b74f216c3e63a674bc578';

  it('is the frozen digest of the stored and the effective route of the fixed resource', () => {
    expect(id('https://example.invalid/wiki')).toBe(GOLDEN);
    // The form itself: UTF-8 JSON array, stored route then effective route.
    const route = 'https://example.invalid/wiki/rest/api/content/42';
    expect(createHash('sha256').update(JSON.stringify([route, route]), 'utf8').digest('hex')).toBe(GOLDEN);
    expect(confluenceDestinationId('https://example.invalid/wiki', 'https://example.invalid/wiki')).toBe(GOLDEN);
  });

  it.each([
    'https://example.invalid/wiki/',
    'https://example.invalid/wiki//',
    'https://EXAMPLE.invalid/wiki',
    'https://example.invalid:443/wiki',
  ])('keeps the identity for another spelling of the same route: %s', (stored) => {
    expect(id(stored)).toBe(GOLDEN);
  });

  it('does not depend on the token', () => {
    expect(new ConfluenceClient('https://example.invalid/wiki', 'rotated-pat').destinationId).toBe(GOLDEN);
  });

  it.each([
    ['a dot segment after a doubled slash', 'https://example.invalid/wiki//.', DOT_SEGMENT],
    ['its percent-encoded form', 'https://example.invalid/wiki//%2e', DOT_SEGMENT],
  ])('tells %s apart from the plain path: requests go to another path', (_name, stored, expected) => {
    expect(id(stored)).toBe(expected);
    expect(expected).not.toBe(GOLDEN);
  });

  it.each([
    ['another port', 'https://example.invalid:8443/wiki'],
    ['another scheme', 'http://example.invalid/wiki'],
    ['another host', 'https://other.invalid/wiki'],
    ['another context path', 'https://example.invalid/confluence'],
    ['no context path', 'https://example.invalid'],
  ])('differs for %s', (_name, stored) => {
    const other = id(stored);
    expect(other).toMatch(/^[a-f0-9]{64}$/);
    expect(other).not.toBe(GOLDEN);
  });

  it.each([
    ['a query', 'https://example.invalid/wiki?tenant=one'],
    ['a bare question mark', 'https://example.invalid/wiki?'],
    ['a fragment', 'https://example.invalid/wiki#x'],
    ['a bare hash', 'https://example.invalid/wiki#'],
    ['userinfo', 'https://user:pw@example.invalid/wiki'],
    ['a user name only', 'https://user@example.invalid/wiki'],
    ['a value that is not a URL', 'example.invalid/wiki'],
    ['a scheme that is not HTTP', 'ftp://example.invalid/wiki'],
  ])('has no identity for a connection URL with %s', (_name, stored) => {
    expect(id(stored)).toBeNull();
  });

  it('binds the route requests are actually sent to: one stored localhost URL, three destinations', () => {
    const stored = 'http://localhost:8090/wiki';
    const ids = [id(stored), id(stored, 'wiki-a.invalid'), id(stored, 'wiki-b.invalid')];
    expect(new Set(ids).size).toBe(3);
    for (const value of ids) expect(value).toMatch(/^[a-f0-9]{64}$/);
    // A URL the rewrite does not touch keeps its identity whatever the Docker host is.
    expect(id('https://example.invalid/wiki', 'wiki-a.invalid')).toBe(GOLDEN);
  });
});

/**
 * #2146 (review B2) — the provider calls of a version restore go through
 * `withResponseTextWithheld()`: a refusal can quote what the request sent,
 * and what a restore sends holds what it recovered from the evidence.
 * Against a real loopback HTTP server, like the read above.
 */
describe('ConfluenceClient.withResponseTextWithheld (#2146)', () => {
  let server: Server;
  let baseUrl = '';
  let replies: Array<{ status: number; body: string; headers?: Record<string, string> }> = [];
  let seen = 0;
  const quoting = (status: number): { status: number; body: string } =>
    ({ status, body: JSON.stringify({ statusCode: status, message: `Cannot store ${SENTINEL}` }) });

  beforeAll(async () => {
    server = createServer((_request, response) => {
      const reply = replies[Math.min(seen, replies.length - 1)]!;
      seen += 1;
      response.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
      response.end(reply.body);
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  });

  beforeEach(() => {
    seen = 0;
    vi.clearAllMocks();
    setRateLimit(600);
    resetRateLimiter();
  });

  /** Everything the client logged, at any level, as text. */
  const loggedText = (): string => JSON.stringify(
    (['info', 'warn', 'error', 'debug', 'trace', 'fatal'] as const).flatMap((level) => vi.mocked(logger[level]).mock.calls),
  );
  const failure = (run: Promise<unknown>): Promise<Error & { statusCode?: number; retryAfterMs?: number }> =>
    run.then(() => { throw new Error('The request was not refused'); }, (error: Error) => error);

  it('is the same connection: destination, and itself when asked twice', () => {
    const client = new ConfluenceClient(baseUrl, 'pat');
    const withheld = client.withResponseTextWithheld();
    expect(withheld).not.toBe(client);
    expect(withheld.destinationId).toBe(client.destinationId);
    expect(withheld.withResponseTextWithheld()).toBe(withheld);
  });

  it.each([
    [400, 'Confluence refused the request; what it answered is not shown for this operation.'],
    [409, 'Confluence refused the request; what it answered is not shown for this operation.'],
    [500, 'Confluence could not process the request; what it answered is not shown for this operation.'],
  ])('reports a %i by its status and class, for a write and for a read', async (status, sentence) => {
    replies = [quoting(status)];
    const client = new ConfluenceClient(baseUrl, 'pat').withResponseTextWithheld();

    const written = await failure(client.updatePage('42', 'Runbook', `<p>${SENTINEL}</p>`, 4));
    const read = await failure(client.getPage('42'));

    for (const error of [written, read]) {
      expect(error).toMatchObject({ name: 'ConfluenceError', statusCode: status, message: `Confluence API error: HTTP ${status}. ${sentence}` });
    }
    expect(vi.mocked(logger.error).mock.calls[0]).toEqual([
      { statusCode: status, url: `${baseUrl}/rest/api/content/42`, responseClass: 'http_error' }, 'Confluence API error',
    ]);
    expect(loggedText()).not.toContain(SENTINEL);
    // Neither is retried: one request each.
    expect(seen).toBe(2);
  });

  it('reports a 2xx that is not JSON as malformed', async () => {
    replies = [{ status: 200, body: `<html>Sign in ${SENTINEL}</html>` }];
    const client = new ConfluenceClient(baseUrl, 'pat').withResponseTextWithheld();

    const error = await failure(client.updatePage('42', 'Runbook', '<p>b</p>', 4));

    expect(error).toMatchObject({
      name: 'ConfluenceError', statusCode: 200,
      message: 'Confluence API returned non-JSON response (HTTP 200); what it answered is not shown for this operation.',
    });
    expect(vi.mocked(logger.error).mock.calls).toEqual([[
      { statusCode: 200, url: `${baseUrl}/rest/api/content/42`, responseClass: 'malformed' }, 'Confluence API returned non-JSON response',
    ]]);
    expect(loggedText()).not.toContain(SENTINEL);
  });

  it('retries a rate-limited write as before; the retry line holds the fixed sentence', async () => {
    replies = [{ ...quoting(429), headers: { 'retry-after': '0' } }, { status: 200, body: JSON.stringify({ id: '42', version: { number: 5 } }) }];
    const client = new ConfluenceClient(baseUrl, 'pat').withResponseTextWithheld();

    await expect(client.updatePage('42', 'Runbook', '<p>b</p>', 4)).resolves.toMatchObject({ id: '42' });

    expect(seen).toBe(2);
    expect(vi.mocked(logger.warn).mock.calls).toEqual([[
      expect.objectContaining({
        attempt: 1,
        error: 'Confluence API error: HTTP 429. Confluence refused the request; what it answered is not shown for this operation.',
      }),
      'Confluence API transient error, retrying',
    ]]);
    expect(loggedText()).not.toContain(SENTINEL);
  });

  it.each([
    [401, 'Invalid or expired PAT'],
    [403, 'Insufficient permissions'],
    [404, 'Resource not found'],
  ])('keeps the fixed message of a %i', async (status, message) => {
    replies = [quoting(status)];
    const client = new ConfluenceClient(baseUrl, 'pat');

    const plain = await failure(client.getPage('42'));
    const withheld = await failure(client.withResponseTextWithheld().getPage('42'));

    expect(plain).toMatchObject({ statusCode: status, message });
    expect(withheld).toMatchObject({ statusCode: status, message });
  });

  it('control: the connection it was made from keeps its diagnostics', async () => {
    replies = [quoting(400)];
    const client = new ConfluenceClient(baseUrl, 'pat');
    client.withResponseTextWithheld();

    const error = await failure(client.updatePage('42', 'Runbook', '<p>b</p>', 4));

    expect(error).toMatchObject({ statusCode: 400, message: `Confluence API error: HTTP 400: Cannot store ${SENTINEL}` });
    expect(vi.mocked(logger.error).mock.calls).toEqual([[
      { statusCode: 400, url: `${baseUrl}/rest/api/content/42`, body: quoting(400).body }, 'Confluence API error',
    ]]);
  });
});
