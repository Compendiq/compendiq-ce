import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { privilegedClient } from './privileged-client';

// Terminal transport paths of the privileged client against a raw socket
// server that answers exactly the bytes a case needs.

const servers: Server[] = [];

afterEach(async () => {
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
