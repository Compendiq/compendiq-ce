import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { privilegedClient } from './privileged-client';

// Terminal transport paths of the privileged client against a raw socket
// server that answers exactly the bytes a case needs.

const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    await new Promise<void>(done => server.close(() => done()));
  }
});

/** Accepts one request per connection and hands its socket to `answer` once the request head arrived. */
async function rawServer(answer: (socket: Socket) => void) {
  const closed = Promise.withResolvers<void>();
  const server = createServer((socket) => {
    let head = '';
    socket.on('close', () => closed.resolve());
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      if (head.includes('\r\n\r\n')) return;
      head += chunk.toString('latin1');
      if (head.includes('\r\n\r\n')) answer(socket);
    });
  });
  servers.push(server);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, closed: closed.promise };
}

const read = (origin: string, timeoutMs: number) =>
  privilegedClient(origin, new AbortController().signal)('Listing roles', {
    method: 'GET', path: '/api/roles', bearer: 'unused', expected: 200, timeoutMs, readJson: true,
  }).then(() => null, (error: Error) => error);

// A path the client fails to settle would run into this guard instead of hanging.
const HUNG_TEST_GUARD_MS = 5_000;
// Long enough that these failures cannot be the deadline's doing.
const NOT_THE_DEADLINE_MS = 60_000;

describe('privileged client terminal paths', () => {
  it('fails an unexpected protocol upgrade at once and closes the connection', async () => {
    const { origin, closed } = await rawServer(socket => socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: example\r\n\r\n',
    ));
    const failure = await read(origin, NOT_THE_DEADLINE_MS);
    expect(failure?.message).toBe('Listing roles failed: unexpected status (expected HTTP 200, got 101)');
    await closed;
  }, HUNG_TEST_GUARD_MS);

  it('fails a connection closed before the response was complete', async () => {
    const { origin } = await rawServer(socket => {
      socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"partial');
      socket.destroy();
    });
    const failure = await read(origin, NOT_THE_DEADLINE_MS);
    expect(failure?.message).toBe('Listing roles failed: connection failure');
  }, HUNG_TEST_GUARD_MS);

  it('fails a connection closed without any response', async () => {
    const { origin } = await rawServer(socket => socket.destroy());
    const failure = await read(origin, NOT_THE_DEADLINE_MS);
    expect(failure?.message).toBe('Listing roles failed: connection failure');
  }, HUNG_TEST_GUARD_MS);

  it('settles a body that never ends at the deadline and closes the connection', async () => {
    const { origin, closed } = await rawServer(socket => socket.write(
      'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"partial',
    ));
    const failure = await read(origin, 200);
    expect(failure?.message).toBe('Listing roles failed: timeout');
    await closed;
  }, HUNG_TEST_GUARD_MS);

  it('does not read the body of a response with an unexpected status', async () => {
    const { origin, closed } = await rawServer(socket => socket.write(
      'HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"never-finished',
    ));
    const failure = await read(origin, NOT_THE_DEADLINE_MS);
    expect(failure?.message).toBe('Listing roles failed: unexpected status (expected HTTP 200, got 500)');
    await closed;
  }, HUNG_TEST_GUARD_MS);
});

describe('privileged client response size bound', () => {
  const LIMIT = 16;
  const answer = (body: string) => (socket: Socket) => socket.write(
    `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
  const call = (origin: string, readJson: boolean) =>
    privilegedClient(origin, new AbortController().signal, LIMIT)('The revoke', {
      method: 'DELETE', path: '/api/spaces/S/roles/1', bearer: 'unused', expected: 200, timeoutMs: NOT_THE_DEADLINE_MS, readJson,
    }).then(value => ({ value }), (error: Error) => ({ error }));
  // The only copy the client makes of a body is `Buffer.concat` of the kept chunks.
  const copies = () => vi.spyOn(Buffer, 'concat');

  it('accepts a parsed body of exactly the limit', async () => {
    const body = JSON.stringify('x'.repeat(LIMIT - 2));
    expect(Buffer.byteLength(body)).toBe(LIMIT);
    const { origin } = await rawServer(answer(body));
    const concat = copies();
    expect(await call(origin, true)).toEqual({ value: 'x'.repeat(LIMIT - 2) });
    expect(concat.mock.calls.map(([, total]) => total)).toEqual([LIMIT]);
  }, HUNG_TEST_GUARD_MS);

  it('fails a parsed body one byte over the limit and closes the connection', async () => {
    const { origin, closed } = await rawServer(answer(JSON.stringify('x'.repeat(LIMIT - 1))));
    const concat = copies();
    const { error } = await call(origin, true) as { error?: Error };
    expect(error?.message).toBe('The revoke failed: response too large');
    expect(concat).not.toHaveBeenCalled();
    await closed;
  }, HUNG_TEST_GUARD_MS);

  it('fails a status-only call whose body exceeds the limit, without keeping it', async () => {
    const { origin, closed } = await rawServer(answer('y'.repeat(64 * 1024)));
    const concat = copies();
    const { error } = await call(origin, false) as { error?: Error };
    expect(error?.message).toBe('The revoke failed: response too large');
    expect(concat).not.toHaveBeenCalled();
    await closed;
  }, HUNG_TEST_GUARD_MS);

  it('drains a status-only body under the limit without keeping or copying it', async () => {
    const { origin } = await rawServer(answer('{"message":"ok"}'.slice(0, LIMIT - 1)));
    const concat = copies();
    expect(await call(origin, false)).toEqual({ value: undefined });
    expect(concat).not.toHaveBeenCalled();
  }, HUNG_TEST_GUARD_MS);
});
