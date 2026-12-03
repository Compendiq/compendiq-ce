import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { closePool } from './core/db/postgres.js';

/**
 * One real PostgreSQL wire fault for a test (#2013, #2035, #2127). The app's
 * own pool connects through a loopback TCP proxy while `operation` runs; the
 * driver and the server produce every effect, and no query result is
 * fabricated.
 */
export type PostgresWireFault =
  /**
   * PostgreSQL executes the COMMIT of the connection that carried
   * `onConnectionCarrying`, but its acknowledgment never reaches the client:
   * the proxy drops that CommandComplete and cuts both sockets.
   */
  | { kind: 'lose-commit-acknowledgment'; onConnectionCarrying: string }
  /** Cuts a connection instead of forwarding the statement that contains `containing`. */
  | { kind: 'cut-before-statement'; containing: string };

/**
 * Runs `operation` with the app's pool (`getPool()`) connected through a
 * proxy that injects `fault` once, then restores the pool and `POSTGRES_URL`.
 * Connections that do not match pass through untouched. Resolves whether the
 * fault fired.
 */
export async function withPostgresWireFault(
  fault: PostgresWireFault,
  operation: () => Promise<unknown>,
): Promise<boolean> {
  const directUrl = process.env.POSTGRES_URL!;
  const upstreamUrl = new URL(directUrl);
  const marker = Buffer.from(fault.kind === 'cut-before-statement' ? fault.containing : fault.onConnectionCarrying);
  const sockets = new Set<Socket>();
  let fired = false;
  const proxy = createServer((downstream) => {
    const upstream = createConnection({ host: upstreamUrl.hostname, port: Number(upstreamUrl.port || 5432) });
    sockets.add(downstream);
    sockets.add(upstream);
    const cut = () => {
      fired = true;
      downstream.destroy();
      upstream.destroy();
    };
    let carriesMarker = false;
    // The marker may straddle two chunks: keep the end of the previous one.
    let tail: Buffer = Buffer.alloc(0);
    downstream.on('data', (chunk: Buffer) => {
      const seen = Buffer.concat([tail, chunk]);
      tail = seen.subarray(Math.max(0, seen.length - (marker.length - 1)));
      if (!fired && seen.includes(marker)) {
        if (fault.kind === 'cut-before-statement') {
          cut();
          return;
        }
        carriesMarker = true;
      }
      upstream.write(chunk);
    });
    let buffered: Buffer = Buffer.alloc(0);
    upstream.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 5) {
        const size = 1 + buffered.readUInt32BE(1);
        if (buffered.length < size) break;
        const message = buffered.subarray(0, size);
        buffered = buffered.subarray(size);
        // CommandComplete proves PostgreSQL committed; the client never sees it.
        if (carriesMarker && !fired && message[0] === 0x43 && message.subarray(5).toString() === 'COMMIT\0') {
          cut();
          return;
        }
        downstream.write(message);
      }
    });
    downstream.on('error', () => upstream.destroy());
    upstream.on('error', () => downstream.destroy());
    downstream.on('close', () => { sockets.delete(downstream); upstream.destroy(); });
    upstream.on('close', () => { sockets.delete(upstream); downstream.destroy(); });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  if (address === null || typeof address === 'string') throw new Error('The wire-fault proxy has no TCP port');
  const proxyUrl = new URL(directUrl);
  proxyUrl.hostname = '127.0.0.1';
  proxyUrl.port = String(address.port);
  try {
    await closePool();
    process.env.POSTGRES_URL = proxyUrl.toString();
    try {
      await operation();
    } finally {
      await closePool();
      process.env.POSTGRES_URL = directUrl;
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    proxy.close();
    await once(proxy, 'close');
  }
  return fired;
}
