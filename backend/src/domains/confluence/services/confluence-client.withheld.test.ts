import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect, promisify } from 'node:util';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The logger is captured, not silenced: what a failed request logs is part of what is asserted.
vi.mock('../../../core/utils/logger.js', () => {
  const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() };
  return { logger: { ...logger, child: () => logger } };
});

import { logger } from '../../../core/utils/logger.js';
import { SsrfError } from '../../../core/utils/ssrf-guard.js';
import { ConfluenceClient, isTransientError } from './confluence-client.js';
import { getRateLimit, resetRateLimiter, setRateLimit } from './confluence-rate-limiter.js';
import { ConfluenceRedirectError, withoutDriverText } from './confluence-withheld-error.js';

/** Stands in every reply below for a value a restore recovered from the evidence and sent. */
const MARKER = 'MARKER-2146-recovered-value';
const METHODS = ['GET', 'HEAD', 'PUT', 'POST', 'DELETE'] as const;

/** The own properties an error that left a withheld connection may have, at any depth. */
const ALLOWED_PROPERTIES = [
  'stack', 'message', 'name', 'code', 'statusCode', 'cause', 'errors', 'retryAfterMs', 'redirectStatus',
];

/** `error` as the production logger writes it under `err`: pino's own serializer, causes and aggregate members included. */
const logged = (error: unknown): string => JSON.stringify(pino.stdSerializers.err(error as Error));

/** Every error reachable from `error` through `cause` and `errors`. */
function chain(error: unknown, seen = new Set<object>()): object[] {
  if (typeof error !== 'object' || error === null || seen.has(error)) return [];
  seen.add(error);
  const nested = [
    ...('cause' in error ? chain(error.cause, seen) : []),
    ...(error instanceof AggregateError ? error.errors.flatMap((member: unknown) => chain(member, seen)) : []),
  ];
  return [error, ...nested];
}

function expectContentFree(error: unknown): void {
  for (const link of chain(error)) {
    for (const property of Object.getOwnPropertyNames(link)) expect(ALLOWED_PROPERTIES, property).toContain(property);
  }
  for (const rendering of [logged(error), inspect(error, { depth: 10, showHidden: true })]) {
    expect(rendering).not.toContain(MARKER);
  }
}

/**
 * #2146 (review C18) — the rebuilt form of an error the driver raised for a
 * request whose response text is withheld.
 */
describe('withoutDriverText (#2146)', () => {
  const parserError = (): Error => Object.assign(new Error('Response does not match the HTTP/1.1 protocol (Invalid header token)'), {
    name: 'HTTPParserError', data: `Broken Header ${MARKER}\r\n\r\n{}`,
  });
  const socketError = (code: string): Error => Object.assign(new Error(`read ${code}`), {
    code, errno: -54, syscall: 'read', socket: { remoteAddress: '10.0.0.1', bytesRead: 12 },
  });

  it('keeps name, code and status code and drops every other property and the message', () => {
    const rebuilt = withoutDriverText(Object.assign(parserError(), { code: 'HPE_INVALID_HEADER_TOKEN', statusCode: 502 }));

    expect(rebuilt).toMatchObject({ name: 'HTTPParserError', code: 'HPE_INVALID_HEADER_TOKEN', statusCode: 502 });
    expect(rebuilt.message).toBe(
      'Confluence request failed without a readable answer (HTTPParserError HPE_INVALID_HEADER_TOKEN); '
      + 'what the connection reported is not shown for this operation.',
    );
    expect(rebuilt).not.toHaveProperty('data');
    expectContentFree(rebuilt);
  });

  it('keeps the nesting: causes, and an AggregateError with its members', () => {
    const attempts = new AggregateError([socketError('ECONNREFUSED'), socketError('EHOSTUNREACH')], `connect failed ${MARKER}`);
    Object.assign(attempts, { code: 'ECONNREFUSED' });
    const raw = new TypeError(`fetch failed ${MARKER}`, { cause: new Error(`wrapped ${MARKER}`, { cause: attempts }) });

    const rebuilt = withoutDriverText(raw) as Error & { cause: Error & { cause: AggregateError & { code: string } } };

    expect(rebuilt.name).toBe('TypeError');
    expect(rebuilt.cause.cause).toBeInstanceOf(AggregateError);
    expect(rebuilt.cause.cause.code).toBe('ECONNREFUSED');
    expect(rebuilt.cause.cause.errors.map((member: { code: string }) => member.code)).toEqual(['ECONNREFUSED', 'EHOSTUNREACH']);
    // `cause` is an own property that is not enumerable, as the language sets it.
    expect(Object.getOwnPropertyDescriptor(rebuilt, 'cause')).toMatchObject({ enumerable: false });
    expectContentFree(rebuilt);
  });

  it.each([
    ['a name that is not an identifier', { name: `Parser ${MARKER}` }, { name: 'Error' }],
    ['a code that is not a code', { code: `E ${MARKER}` }, { code: undefined }],
    ['a code in lower case', { code: 'econnreset' }, { code: undefined }],
    ['a status code that is no HTTP status', { statusCode: 42 }, { statusCode: undefined }],
    ['a status code that is not a number', { statusCode: MARKER }, { statusCode: undefined }],
  ])('drops %s', (_name, given, expected) => {
    const rebuilt = withoutDriverText(Object.assign(new Error('failed'), given)) as Error & { code?: unknown; statusCode?: unknown };

    expect({ name: rebuilt.name, code: rebuilt.code, statusCode: rebuilt.statusCode }).toMatchObject(expected);
    expectContentFree(rebuilt);
  });

  it('keeps the numeric code of a DOMException', () => {
    const rebuilt = withoutDriverText(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    expect(rebuilt).toMatchObject({ name: 'TimeoutError', code: 23 });
  });

  it('ends at a chain that leads back to itself', () => {
    const first = Object.assign(new Error(`first ${MARKER}`), { code: 'ECONNRESET' }) as Error & { cause?: unknown };
    const second = new Error(`second ${MARKER}`, { cause: first });
    first.cause = second;

    const rebuilt = withoutDriverText(first) as Error & { cause: Error & { cause: Error & { cause?: unknown } } };

    expect(rebuilt.cause.cause).toMatchObject({ code: 'ECONNRESET' });
    expect(rebuilt.cause.cause.cause).toBeUndefined();
    expectContentFree(rebuilt);
  });

  it('rebuilds a value that is not an error', () => {
    for (const thrown of [`refused ${MARKER}`, undefined, null, 7]) {
      const rebuilt = withoutDriverText(thrown);
      expect(rebuilt).toBeInstanceOf(Error);
      expectContentFree(rebuilt);
    }
  });

  // #1916: the retry decision reads codes through causes and aggregate connection attempts, and three codes from a
  // message alone. Whatever it decided for the driver's error it decides for the rebuilt one.
  it.each([
    ['a socket reset', socketError('ECONNRESET')],
    ['a socket timeout', socketError('ETIMEDOUT')],
    ['an undici socket error', Object.assign(new Error('other side closed'), { name: 'SocketError', code: 'UND_ERR_SOCKET', socket: {} })],
    ['an undici connect timeout', Object.assign(new Error('Connect Timeout Error'), { name: 'ConnectTimeoutError', code: 'UND_ERR_CONNECT_TIMEOUT' })],
    ['a refused connection', socketError('ECONNREFUSED')],
    ['a transient code under a cause', new TypeError('fetch failed', { cause: socketError('ECONNRESET') })],
    ['a transient code two causes down', new Error('outer', { cause: new Error('inner', { cause: socketError('ETIMEDOUT') }) })],
    ['aggregate connection attempts', new AggregateError([socketError('ECONNREFUSED'), socketError('ECONNREFUSED')], '')],
    ['aggregate attempts under a cause', new TypeError('fetch failed', { cause: new AggregateError([socketError('EHOSTUNREACH'), socketError('ECONNRESET')], '') })],
    ['a transient code in the message only', new Error('read ECONNRESET')],
    ['ETIMEDOUT in the message only', new Error('connect ETIMEDOUT 10.0.0.1:443')],
    ['a connect timeout in the message only', new Error('UND_ERR_CONNECT_TIMEOUT')],
    ['a transient message under a code that is not transient', Object.assign(new Error('read ECONNRESET'), { code: 'EPIPE' })],
    ['a transient message under a cause', new Error('outer', { cause: new Error('read ECONNRESET') })],
    ['an HTTP parser error', parserError()],
    ['a timeout', new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
    ['an abort', Object.assign(new Error('Request aborted'), { name: 'AbortError', code: 'UND_ERR_ABORTED' })],
    ['a code that is not transient', socketError('EPIPE')],
    ['a plain error', new Error('failed')],
    ['a thrown string that names a transient code', 'ECONNRESET'],
    ['a plain object with a transient code', { code: 'ECONNRESET' }],
  ])('is retried exactly when the driver’s error was: %s', (_name, raw) => {
    const rebuilt = withoutDriverText(raw);
    for (const method of METHODS) expect(isTransientError(rebuilt, method), method).toBe(isTransientError(raw, method));
    expectContentFree(rebuilt);
  });
});

type Scenario = { raw: string } | { status: number; body: string };

/**
 * #2146 (review C18) — a real loopback server that answers with bytes the
 * driver cannot use. The same request is made on the ordinary connection and
 * on the withheld one: the withheld error carries nothing of the reply, and
 * everything a reader decides by is the same.
 */
describe('ConfluenceClient.withResponseTextWithheld: a request the driver ends (#2146)', () => {
  let server: Server;
  let baseUrl = '';
  let scenario: Scenario = { raw: '' };
  let requests: string[] = [];

  const SCENARIOS = {
    'bytes that are not HTTP': { raw: `NOT-HTTP ${MARKER}\r\n\r\n` },
    'a header that is not HTTP': { raw: `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nBroken Header ${MARKER}\r\n\r\n{}` },
    'a body with an invalid chunk': { raw: `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nZZ\r\n${MARKER}\r\n` },
    'a body that is cut off': {
      raw: `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"id":"42","title":"${MARKER}`,
    },
    'a 2xx whose JSON is cut off': { status: 200, body: `{"id":"42","title":"${MARKER}` },
  } satisfies Record<string, Scenario>;

  beforeAll(async () => {
    server = createServer((request, response) => {
      requests.push(request.method ?? '');
      request.resume();
      request.on('end', () => {
        if ('raw' in scenario) {
          request.socket.end(scenario.raw);
          return;
        }
        response.writeHead(scenario.status, { 'content-type': 'application/json' });
        response.end(scenario.body);
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  });

  beforeEach(() => {
    requests = [];
    // The rate change logs a line of its own; the captured lines start after it.
    setRateLimit(600);
    resetRateLimiter();
    vi.clearAllMocks();
  });

  const loggedLines = (): string => JSON.stringify(
    (['info', 'warn', 'error', 'debug', 'trace', 'fatal'] as const).flatMap((level) => vi.mocked(logger[level]).mock.calls),
  );
  type Failure = Error & { code?: unknown; statusCode?: unknown };
  const failure = (run: Promise<unknown>): Promise<Failure> =>
    run.then(() => { throw new Error('The request did not fail'); }, (error: Failure) => error);
  const send = (client: ConfluenceClient, method: 'GET' | 'PUT'): Promise<unknown> =>
    (method === 'PUT' ? client.updatePage('42', 'Runbook', `<p>${MARKER}</p>`, 4) : client.getPage('42'));

  /** One request on each connection: the error, the requests the server saw and the lines the client logged. */
  async function onBoth(method: 'GET' | 'PUT') {
    const ordinaryClient = new ConfluenceClient(baseUrl, 'pat');
    const ordinary = { error: await failure(send(ordinaryClient, method)), requests: [...requests], lines: loggedLines() };
    requests = [];
    vi.clearAllMocks();
    const withheld = {
      error: await failure(send(ordinaryClient.withResponseTextWithheld(), method)), requests: [...requests], lines: loggedLines(),
    };
    return { ordinary, withheld };
  }

  describe.each(Object.entries(SCENARIOS))('%s', (_name, reply) => {
    it.each(['PUT', 'GET'] as const)('a %s leaves without the reply, classified as on the ordinary connection', async (method) => {
      scenario = reply;

      const { ordinary, withheld } = await onBoth(method);

      // Nothing of the reply: not in the error, its causes or any property of them, and not in a log line.
      expectContentFree(withheld.error);
      expect(withheld.lines).not.toContain(MARKER);
      // What a reader decides by is what the ordinary connection gives it.
      expect({ name: withheld.error.name, code: withheld.error.code, statusCode: withheld.error.statusCode })
        .toEqual({ name: ordinary.error.name, code: ordinary.error.code, statusCode: ordinary.error.statusCode });
      for (const each of METHODS) {
        expect(isTransientError(withheld.error, each), each).toBe(isTransientError(ordinary.error, each));
      }
      // The same requests were sent: a PUT once, a GET as often as the ordinary connection retries it.
      expect(withheld.requests).toEqual(ordinary.requests);
      if (method === 'PUT') expect(withheld.requests).toEqual(['PUT']);
    }, 30_000);
  });

  it('retries a GET whose body is cut off as the ordinary connection does, with the fixed text on the retry line', async () => {
    scenario = SCENARIOS['a body that is cut off'];

    const error = await failure(new ConfluenceClient(baseUrl, 'pat').withResponseTextWithheld().getPage('42'));

    expect(requests).toEqual(['GET', 'GET', 'GET']);
    expect(error).toMatchObject({ name: 'SocketError', code: 'UND_ERR_SOCKET' });
    const sentence = 'Confluence request failed without a readable answer (SocketError UND_ERR_SOCKET); '
      + 'what the connection reported is not shown for this operation.';
    expect(error.message).toBe(sentence);
    expect(vi.mocked(logger.warn).mock.calls.map(([fields, message]) => [(fields as { error: string }).error, message])).toEqual([
      [sentence, 'Confluence API transient error, retrying'],
      [sentence, 'Confluence API transient error, retrying'],
    ]);
  }, 30_000);

  it('control: the ordinary connection still carries what it carried', async () => {
    scenario = SCENARIOS['bytes that are not HTTP'];
    const parser = await failure(new ConfluenceClient(baseUrl, 'pat').updatePage('42', 'Runbook', '<p>b</p>', 4));
    expect(parser).toMatchObject({ name: 'HTTPParserError', data: `NOT-HTTP ${MARKER}\r\n\r\n` });
    expect(logged(parser)).toContain(MARKER);

    scenario = SCENARIOS['a body with an invalid chunk'];
    const body = await failure(new ConfluenceClient(baseUrl, 'pat').updatePage('42', 'Runbook', '<p>b</p>', 4));
    expect(body).toMatchObject({ name: 'HTTPParserError', data: `ZZ\r\n${MARKER}\r\n` });

    scenario = SCENARIOS['a body that is cut off'];
    const socket = await failure(new ConfluenceClient(baseUrl, 'pat').updatePage('42', 'Runbook', '<p>b</p>', 4));
    expect(socket).toMatchObject({ name: 'SocketError', code: 'UND_ERR_SOCKET', message: 'other side closed' });
    expect(socket).toHaveProperty('socket');

    scenario = SCENARIOS['a 2xx whose JSON is cut off'];
    const json = await failure(new ConfluenceClient(baseUrl, 'pat').updatePage('42', 'Runbook', '<p>b</p>', 4));
    expect(json.message).toBe(`Confluence API returned non-JSON response (HTTP 200): {"id":"42","title":"${MARKER}`);
  });

  it('a connection that is refused keeps its aggregate attempts', async () => {
    // Nothing listens on port 1; `localhost` is tried on both families.
    const ordinary = await failure(new ConfluenceClient('http://localhost:1', 'pat', { retry: { maxAttempts: 1 } }).getPage('42'));
    const withheld = await failure(
      new ConfluenceClient('http://localhost:1', 'pat', { retry: { maxAttempts: 1 } }).withResponseTextWithheld().getPage('42'),
    );

    expect(chain(withheld).map((link) => (link as Failure).code)).toEqual(chain(ordinary).map((link) => (link as Failure).code));
    expect(withheld instanceof AggregateError).toBe(ordinary instanceof AggregateError);
    for (const method of METHODS) expect(isTransientError(withheld, method), method).toBe(isTransientError(ordinary, method));
    expectContentFree(withheld);
  });

  it('a timeout keeps its name and code', async () => {
    const hanging = createServer(() => undefined);
    await new Promise<void>((resolve) => { hanging.listen(0, '127.0.0.1', resolve); });
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 100);
      return controller.signal;
    });
    try {
      const url = `http://127.0.0.1:${(hanging.address() as AddressInfo).port}`;
      const ordinary = await failure(new ConfluenceClient(url, 'pat').getPage('42'));
      const withheld = await failure(new ConfluenceClient(url, 'pat').withResponseTextWithheld().getPage('42'));

      expect({ name: withheld.name, code: withheld.code }).toEqual({ name: ordinary.name, code: ordinary.code });
      expect(withheld.name).toBe('TimeoutError');
      for (const method of METHODS) expect(isTransientError(withheld, method), method).toBe(isTransientError(ordinary, method));
      expectContentFree(withheld);
    } finally {
      timeout.mockRestore();
      hanging.closeAllConnections();
      await new Promise<void>((resolve) => { hanging.close(() => resolve()); });
    }
  });

  it('the methods that catch and rethrow build their error from the request, not from the reply', async () => {
    scenario = SCENARIOS['bytes that are not HTTP'];
    const withheld = new ConfluenceClient(baseUrl, 'pat').withResponseTextWithheld();

    const versions = await failure(withheld.getPageVersions('42'));
    const restrictions = await failure(withheld.getPageRestrictions('42'));
    const audit = await failure(withheld.getAuditRecords({ startDate: 0 }));

    // The version list and the audit read pass the rebuilt error on; the restriction read names its two paths.
    expect(versions).toMatchObject({ name: 'HTTPParserError' });
    expect(audit).toMatchObject({ name: 'HTTPParserError' });
    expect(restrictions).toMatchObject({ name: 'ConfluenceError', statusCode: 0 });
    for (const error of [versions, restrictions, audit]) expectContentFree(error);
    expect(loggedLines()).not.toContain(MARKER);
  });

  it('a URL the guard refuses is refused as on the ordinary connection, before any request', async () => {
    const ordinary = await failure(new ConfluenceClient('ftp://example.invalid/wiki', 'pat').getPage('42'));
    const withheld = await failure(new ConfluenceClient('ftp://example.invalid/wiki', 'pat').withResponseTextWithheld().getPage('42'));

    expect(ordinary).toBeInstanceOf(SsrfError);
    expect(withheld).toBeInstanceOf(SsrfError);
    expect(withheld.message).toBe(ordinary.message);
    expect(requests).toEqual([]);
  });

  it('does not offer attachment transfers, and sends nothing for one', async () => {
    const withheld = new ConfluenceClient(baseUrl, 'pat').withResponseTextWithheld();
    const refusal = 'Attachment transfers are not available on a Confluence connection whose response text is withheld';

    await expect(withheld.downloadAttachment('/download/attachments/42/a.png')).rejects.toThrow(refusal);
    await expect(withheld.downloadAttachmentToFile('/download/attachments/42/a.png', '/nonexistent/a.png')).rejects.toThrow(refusal);
    await expect(withheld.updateAttachment('42', 'a.png', Buffer.from('x'), 'image/png')).rejects.toThrow(refusal);

    expect(requests).toEqual([]);
    expect(loggedLines()).toBe('[]');
  });
});

const REDIRECT_STATUSES = [301, 302, 303, 307, 308] as const;
const REDIRECT_TARGETS = ['another origin', 'another path of the same origin'] as const;
type RedirectTarget = typeof REDIRECT_TARGETS[number];

/**
 * The page id that makes server A answer `status` with a `Location` to `target`: the reply is decided by the
 * request alone, so the same servers serve this process and the child process below.
 */
const redirecting = (status: number, target: RedirectTarget): string => `r${status}${target === 'another origin' ? 'x' : 's'}`;

/**
 * #2146 (review C20) — the requests of a version restore are bound to the
 * destination that was checked, so none of them follows a redirect. Two real
 * loopback servers: A answers 3xx with a `Location` to B or to another path
 * of its own, and both count what they receive. The marker is in `Location`
 * and in the body of the redirect.
 */
describe('ConfluenceClient: the requests of a restore follow no redirect (#2146)', () => {
  const backendDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  let a: Server;
  let b: Server;
  let aUrl = '';
  let bUrl = '';
  let received: Array<{ server: 'A' | 'B'; method: string; path: string; body: string }> = [];

  const landed = JSON.stringify({ id: 'landed', title: 'Landed', version: { number: 5 }, body: { storage: { value: '<p>landed</p>' } } });

  beforeAll(async () => {
    const serve = (server: 'A' | 'B'): Server => createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      request.on('end', () => {
        const path = request.url ?? '';
        received.push({ server, method: request.method ?? '', path, body: Buffer.concat(chunks).toString('utf8') });
        const redirect = server === 'A' ? /^\/rest\/api\/content\/r(\d{3})([xs])(?:\?|$)/.exec(path) : null;
        if (!redirect) {
          // `s<status>` answers that status; every other resource answers the landed page.
          const plain = /^\/rest\/api\/content\/s(\d{3})(?:\?|$)/.exec(path);
          response.writeHead(plain ? Number(plain[1]) : 200, { 'content-type': 'application/json' });
          response.end(plain ? JSON.stringify({ message: MARKER }) : landed);
          return;
        }
        const location = `${redirect[2] === 'x' ? bUrl : ''}/rest/api/content/landed?from=${MARKER}`;
        response.writeHead(Number(redirect[1]), { location, 'content-type': 'text/html' });
        response.end(`<html><a href="${location}">${MARKER}</a></html>`);
      });
    });
    a = serve('A');
    b = serve('B');
    await new Promise<void>((resolve) => { a.listen(0, '127.0.0.1', resolve); });
    await new Promise<void>((resolve) => { b.listen(0, '127.0.0.1', resolve); });
    aUrl = `http://127.0.0.1:${(a.address() as AddressInfo).port}`;
    bUrl = `http://127.0.0.1:${(b.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const server of [a, b]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    }
  });

  beforeEach(() => {
    received = [];
    setRateLimit(600);
    resetRateLimiter();
    vi.clearAllMocks();
  });

  const loggedLines = (): unknown[][] =>
    (['info', 'warn', 'error', 'debug', 'trace', 'fatal'] as const).flatMap((level) => vi.mocked(logger[level]).mock.calls);
  const failure = (run: Promise<unknown>): Promise<Error> =>
    run.then(() => { throw new Error('The request did not fail'); }, (error: Error) => error);

  const OPERATIONS = {
    'the PUT': { method: 'PUT', run: (client: ConfluenceClient, id: string) => client.updatePage(id, 'Runbook', `<p>${MARKER}</p>`, 4) },
    'the readback': { method: 'GET', run: (client: ConfluenceClient, id: string) => client.getPage(id) },
    'the observation of one version': { method: 'GET', run: (client: ConfluenceClient, id: string) => client.getHistoricalPage(id, 5) },
    'the lazy fill': { method: 'GET', run: (client: ConfluenceClient, id: string) => client.getHistoricalPageBody(id, 2) },
  } as const;

  describe.each(REDIRECT_STATUSES)('a %i', (status) => {
    describe.each(REDIRECT_TARGETS)('to %s', (target) => {
      it.each(Object.entries(OPERATIONS))('%s is refused once with the status only, and the target receives nothing', async (_name, operation) => {
        const id = redirecting(status, target);

        const error = await failure(operation.run(new ConfluenceClient(aUrl, 'pat').withResponseTextWithheld(), id));

        // One request, to A, for the resource that was asked for: not retried, and nothing was sent anywhere else.
        expect(received.map((request) => [request.server, request.method, request.path.split('?')[0]]))
          .toEqual([['A', operation.method, `/rest/api/content/${id}`]]);
        expect(error).toBeInstanceOf(ConfluenceRedirectError);
        expect(error).toMatchObject({ name: 'ConfluenceRedirectError', redirectStatus: status });
        expect(error).not.toHaveProperty('statusCode');
        expect(error.message).toBe(
          `Confluence API error: HTTP ${status}. Confluence answered with a redirect, `
          + 'which is not followed for this operation; where it points is not shown.',
        );
        for (const method of METHODS) expect(isTransientError(error, method), method).toBe(false);
        expectContentFree(error);
        // The one line names the request that was sent and the status: nothing of `Location` or the body.
        expect(loggedLines()).toEqual([[
          { statusCode: status, url: expect.stringMatching(new RegExp(`^${aUrl}/rest/api/content/${id}(\\?|$)`)), responseClass: 'redirect' },
          'Confluence API error',
        ]]);
        for (const hidden of [MARKER, bUrl, 'landed']) expect(JSON.stringify(loggedLines())).not.toContain(hidden);
      });

      it.each([
        ['the withheld connection', true],
        ['the ordinary connection', false],
      ] as const)('the evidence read on %s answers redirect, and the target receives nothing', async (_name, withheld) => {
        const id = redirecting(status, target);
        const client = new ConfluenceClient(aUrl, 'pat');

        const evidence = await (withheld ? client.withResponseTextWithheld() : client)
          .readStorageEvidence(id, 3, { current: false, maxStorageUnits: 1_000 });

        expect(evidence).toEqual({ class: 'redirect' });
        expect(received.map((request) => [request.server, request.method, request.path.split('?')[0]]))
          .toEqual([['A', 'GET', `/rest/api/content/${id}`]]);
        expect(loggedLines()).toEqual([]);
      });

      it.each([
        ['the withheld connection', true],
        ['the ordinary connection', false],
      ] as const)('the probe on %s answers that the address redirects, and the target receives nothing', async (_name, withheld) => {
        const id = redirecting(status, target);
        const client = new ConfluenceClient(aUrl, 'pat');

        const redirected = await (withheld ? client.withResponseTextWithheld() : client).answersWithRedirect(id);

        expect(redirected).toBe(true);
        // One GET of the resource the PUT goes to, without an expansion; nothing is logged.
        expect(received.map((request) => [request.server, request.method, request.path])).toEqual([['A', 'GET', `/rest/api/content/${id}`]]);
        expect(loggedLines()).toEqual([]);
      });
    });
  });

  it.each([200, 401, 403, 404, 429, 500, 503])('the probe answers false for a %i, after one request and without a line', async (status) => {
    const client = new ConfluenceClient(aUrl, 'pat').withResponseTextWithheld();

    await expect(client.answersWithRedirect(status === 200 ? 'landed' : `s${status}`)).resolves.toBe(false);

    // Not retried, whatever the status; the body, which holds the marker, is never read.
    expect(received).toHaveLength(1);
    expect(loggedLines()).toEqual([]);
  });

  it('the probe answers false when no answer arrives: a refused connection, and a deadline', async () => {
    await expect(new ConfluenceClient('http://localhost:1', 'pat').withResponseTextWithheld().answersWithRedirect('42')).resolves.toBe(false);

    const hanging = createServer(() => undefined);
    await new Promise<void>((resolve) => { hanging.listen(0, '127.0.0.1', resolve); });
    try {
      const url = `http://127.0.0.1:${(hanging.address() as AddressInfo).port}`;
      const started = Date.now();
      await expect(new ConfluenceClient(url, 'pat').withResponseTextWithheld().answersWithRedirect('42', 150)).resolves.toBe(false);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      hanging.closeAllConnections();
      await new Promise<void>((resolve) => { hanging.close(() => resolve()); });
    }
    expect(loggedLines()).toEqual([]);
  });

  it('the probe takes one rate-limit token, as every request does', async () => {
    const before = getRateLimit().availableTokens;
    await new ConfluenceClient(aUrl, 'pat').withResponseTextWithheld().answersWithRedirect('landed');
    expect(getRateLimit().availableTokens).toBe(before - 1);
  });

  it('control: the ordinary connection follows the redirect as before, and a PUT takes its body along', async () => {
    const client = new ConfluenceClient(aUrl, 'pat');

    // A 302 on a GET: B answers, and its answer is what the caller gets.
    await expect(client.getPage(redirecting(302, 'another origin'))).resolves.toMatchObject({ id: 'landed' });
    expect(received.map((request) => [request.server, request.method])).toEqual([['A', 'GET'], ['B', 'GET']]);

    received = [];
    // A 307 on a PUT: the request body is sent again, to B.
    await expect(client.updatePage(redirecting(307, 'another origin'), 'Runbook', `<p>${MARKER}</p>`, 4)).resolves.toMatchObject({ id: 'landed' });
    expect(received.map((request) => [request.server, request.method])).toEqual([['A', 'PUT'], ['B', 'PUT']]);
    expect(received[1]!.body).toBe(received[0]!.body);
    expect(received[1]!.body).toContain(MARKER);
  });

  /**
   * The outbound request span records `url.full`, so a followed redirect would export its `Location` as a URL.
   * A child process runs the production instrumentation with an in-memory exporter and the real client against
   * the two servers of this process.
   */
  const SPAN_PROBE = `
import { NodeSDK, tracing } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { buildAutoInstrumentationConfig } from './src/telemetry.ts';

const exporter = new tracing.InMemorySpanExporter();
const processor = new tracing.SimpleSpanProcessor(exporter);
const sdk = new NodeSDK({
  serviceName: 'redirect-span-probe',
  spanProcessors: [processor],
  instrumentations: [getNodeAutoInstrumentations(buildAutoInstrumentationConfig())],
});
sdk.start();

const { ConfluenceClient } = await import('./src/domains/confluence/services/confluence-client.ts');
const { setRateLimit } = await import('./src/domains/confluence/services/confluence-rate-limiter.ts');
setRateLimit(600);
const input = JSON.parse(process.env.PROBE_INPUT);
const ordinary = new ConfluenceClient(input.aUrl, 'pat');
const client = input.withheld ? ordinary.withResponseTextWithheld() : ordinary;
const outcomes = [];
for (const id of input.ids) {
  for (const run of [
    () => client.updatePage(id, 'Runbook', input.body, 4),
    () => client.getPage(id),
    () => client.getHistoricalPage(id, 5),
    () => client.readStorageEvidence(id, 3, { current: false, maxStorageUnits: 1000 }),
    () => client.answersWithRedirect(id).then((redirected) => ({ class: redirected ? 'probe:redirect' : 'probe:other' })),
  ]) {
    outcomes.push(await run().then((value) => value?.class ?? 'resolved', (error) => error.name));
  }
}
await processor.forceFlush();
const spans = exporter.getFinishedSpans().map((span) => ({ name: span.name, kind: span.kind, attributes: span.attributes, events: span.events, status: span.status }));
await sdk.shutdown();
process.stdout.write('\\nPROBE-RESULT ' + JSON.stringify({ outcomes, spans }) + '\\n');
`;

  async function spanProbe(withheld: boolean, ids: string[]) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', SPAN_PROBE],
      {
        cwd: backendDir,
        env: {
          PATH: process.env.PATH, NODE_ENV: 'production',
          PROBE_INPUT: JSON.stringify({ aUrl, withheld, ids, body: `<p>${MARKER}</p>` }),
        },
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    const line = stdout.split('\n').find((candidate) => candidate.startsWith('PROBE-RESULT '));
    if (!line) throw new Error(`The probe printed no result: ${stdout.slice(-2000)}`);
    const result = JSON.parse(line.slice('PROBE-RESULT '.length)) as {
      outcomes: string[];
      spans: Array<{ name: string; attributes: Record<string, unknown> }>;
    };
    // The outbound request spans: the ones that carry a URL.
    const urls = result.spans.map((span) => span.attributes['url.full']).filter((url): url is string => typeof url === 'string');
    return { stdout, outcomes: result.outcomes, urls };
  }

  it('exports one request span per request, to the checked destination, and nothing of the redirect', async () => {
    const ids = REDIRECT_STATUSES.flatMap((status) => REDIRECT_TARGETS.map((target) => redirecting(status, target)));

    const { stdout, outcomes, urls } = await spanProbe(true, ids);

    expect(outcomes).toEqual(ids.flatMap(() => [
      'ConfluenceRedirectError', 'ConfluenceRedirectError', 'ConfluenceRedirectError', 'redirect', 'probe:redirect',
    ]));
    // Five requests per id, each to A for that id; no span names B or the redirect's path.
    expect(urls).toHaveLength(ids.length * 5);
    for (const url of urls) expect(url.startsWith(`${aUrl}/rest/api/content/r`), url).toBe(true);
    for (const hidden of [MARKER, bUrl, 'landed']) expect(stdout).not.toContain(hidden);
    expect(received.filter((request) => request.server === 'B' || request.path.includes('landed'))).toEqual([]);
    expect(received).toHaveLength(ids.length * 5);
  }, 120_000);

  it('control: on the ordinary connection the followed redirect is exported as a request span of its own', async () => {
    const { urls, outcomes } = await spanProbe(false, [redirecting(302, 'another origin')]);

    // The PUT, the readback and the observation land on B; the evidence read and the probe follow on no connection.
    expect(outcomes).toEqual(['resolved', 'resolved', 'resolved', 'redirect', 'probe:redirect']);
    expect(urls.filter((url) => url.startsWith(bUrl))).toHaveLength(3);
    expect(urls.filter((url) => url.includes(MARKER))).toHaveLength(3);
  }, 120_000);
});
