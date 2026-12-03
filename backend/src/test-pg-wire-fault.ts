import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { closePool } from './core/db/postgres.js';

/** What `hold-after-statement` observed of the connection it holds. */
export type HeldPostgresStatement = {
  /** The PostgreSQL backend that executed the statement (from its BackendKeyData). */
  backendPid: number;
  /** Resolves once PostgreSQL closed the server side of that connection. */
  serverClosed: Promise<void>;
};

/**
 * One real PostgreSQL wire fault for a test (#2013, #2035, #2127, #2132). The
 * app's own pool connects through a loopback TCP proxy while `operation`
 * runs; the driver and the server produce every effect, and no query result
 * is fabricated.
 */
export type PostgresWireFault =
  /**
   * PostgreSQL executes the COMMIT of the connection that carried
   * `onConnectionCarrying`, but its acknowledgment never reaches the client:
   * the proxy drops that CommandComplete and cuts both sockets.
   */
  | { kind: 'lose-commit-acknowledgment'; onConnectionCarrying: string }
  /** Cuts a connection instead of forwarding the statement that contains `containing`. */
  | { kind: 'cut-before-statement'; containing: string }
  /**
   * Forwards the client message that contains `containing`, up to its Sync,
   * and PostgreSQL's answer, then nothing more from that client: its COMMIT
   * never arrives. When the client closes its side the server side stays
   * open, which is how a client that vanished without a FIN looks to
   * PostgreSQL. `onHeld` runs once the server answered the statement and
   * waits in its open transaction.
   */
  | { kind: 'hold-after-statement'; containing: string; onHeld: (held: HeldPostgresStatement) => void };

const MESSAGE_BACKEND_KEY_DATA = 0x4b;
const MESSAGE_READY_FOR_QUERY = 0x5a;
const MESSAGE_COMMAND_COMPLETE = 0x43;
const MESSAGE_SYNC = 0x53;
const MESSAGE_QUERY = 0x51;

/**
 * Splits a stream of PostgreSQL protocol messages. The client's first message
 * (StartupMessage) has no type byte; every later one, and every server
 * message, has one.
 */
function messageFramer(untypedFirst: boolean): (chunk: Buffer) => Buffer[] {
  let buffered: Buffer = Buffer.alloc(0);
  let untyped = untypedFirst;
  return (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    const messages: Buffer[] = [];
    for (;;) {
      const header = untyped ? 4 : 5;
      if (buffered.length < header) break;
      const size = untyped ? buffered.readUInt32BE(0) : 1 + buffered.readUInt32BE(1);
      if (buffered.length < size) break;
      messages.push(buffered.subarray(0, size));
      buffered = buffered.subarray(size);
      untyped = false;
    }
    return messages;
  };
}

/** `application_name` of a StartupMessage, '' when the client sent none. */
function startupApplicationName(startup: Buffer): string {
  const fields = startup.subarray(8).toString('utf8').split('\0');
  for (let index = 0; index + 1 < fields.length; index += 2) {
    if (fields[index] === 'application_name') return fields[index + 1] ?? '';
  }
  return '';
}

function proxyUrlFor(directUrl: string, port: number): string {
  const url = new URL(directUrl);
  url.hostname = '127.0.0.1';
  url.port = String(port);
  return url.toString();
}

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
  const marker = Buffer.from(fault.kind === 'lose-commit-acknowledgment' ? fault.onConnectionCarrying : fault.containing);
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
    let backendPid: number | null = null;
    /** `hold-after-statement`: the statement went out; nothing more from the client follows it. */
    let holding = false;
    let heldAnswered = false;
    // Executor form: the backend's lib (ES2022) has no `Promise.withResolvers`.
    const serverClosed = new Promise<void>((resolve) => { upstream.once('close', () => resolve()); });
    const clientMessages = messageFramer(true);
    // The marker may straddle two chunks: keep the end of the previous one.
    let tail: Buffer = Buffer.alloc(0);
    downstream.on('data', (chunk: Buffer) => {
      if (fault.kind === 'hold-after-statement') {
        if (holding) return;
        const forward: Buffer[] = [];
        for (const message of clientMessages(chunk)) {
          forward.push(message);
          if (!fired && message.includes(marker)) {
            fired = true;
            carriesMarker = true;
          }
          if (carriesMarker && (message[0] === MESSAGE_SYNC || message[0] === MESSAGE_QUERY)) {
            holding = true;
            break;
          }
        }
        if (forward.length > 0) upstream.write(Buffer.concat(forward));
        return;
      }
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
    const serverMessages = messageFramer(false);
    upstream.on('data', (chunk: Buffer) => {
      for (const message of serverMessages(chunk)) {
        if (message[0] === MESSAGE_BACKEND_KEY_DATA) backendPid = message.readInt32BE(5);
        // CommandComplete proves PostgreSQL committed; the client never sees it.
        if (
          fault.kind === 'lose-commit-acknowledgment' && carriesMarker && !fired
          && message[0] === MESSAGE_COMMAND_COMPLETE && message.subarray(5).toString() === 'COMMIT\0'
        ) {
          cut();
          return;
        }
        if (!downstream.destroyed) downstream.write(message);
        if (
          fault.kind === 'hold-after-statement' && holding && !heldAnswered
          && message[0] === MESSAGE_READY_FOR_QUERY && backendPid !== null
        ) {
          heldAnswered = true;
          fault.onHeld({ backendPid, serverClosed });
        }
      }
    });
    downstream.on('error', () => { if (!holding) upstream.destroy(); });
    upstream.on('error', () => downstream.destroy());
    downstream.on('close', () => {
      sockets.delete(downstream);
      // A held connection's server side outlives its client.
      if (!holding) upstream.destroy();
    });
    upstream.on('close', () => {
      sockets.delete(upstream);
      downstream.destroy();
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  if (address === null || typeof address === 'string') throw new Error('The wire-fault proxy has no TCP port');
  try {
    await closePool();
    process.env.POSTGRES_URL = proxyUrlFor(directUrl, address.port);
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

/** A proxy in front of PostgreSQL for one other process, which a test can partition (#2132). */
export type PostgresWireProxy = {
  /** `POSTGRES_URL` for the process behind the proxy. */
  url: string;
  /**
   * From now on nothing passes in either direction on any existing
   * connection, and every new connection is accepted and held without a
   * connection to PostgreSQL. Every socket stays open.
   */
  partition: () => void;
  /** New connections are forwarded again; connections held so far stay held, and the client replaces them. */
  restore: () => void;
  /** What happened while partitioned, as the proxy saw it. */
  stats: {
    acceptedWhilePartitioned: number;
    /** `application_name` of each connection accepted while partitioned, '' when the client sent none. */
    applicationsAcceptedWhilePartitioned: string[];
    bytesForwardedUpstreamWhilePartitioned: number;
  };
  close: () => Promise<void>;
};

export async function startPostgresWireProxy(directUrl = process.env.POSTGRES_URL!): Promise<PostgresWireProxy> {
  const upstreamUrl = new URL(directUrl);
  const sockets = new Set<Socket>();
  let partitioned = false;
  const held = new Set<Socket>();
  const stats: PostgresWireProxy['stats'] = {
    acceptedWhilePartitioned: 0,
    applicationsAcceptedWhilePartitioned: [],
    bytesForwardedUpstreamWhilePartitioned: 0,
  };
  const track = (socket: Socket): void => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => { sockets.delete(socket); });
  };
  const proxy = createServer((downstream) => {
    track(downstream);
    if (partitioned) {
      // Accepted, never connected upstream: only its StartupMessage is read, to name it.
      stats.acceptedWhilePartitioned += 1;
      held.add(downstream);
      const startup = messageFramer(true);
      let named = false;
      downstream.on('data', (chunk: Buffer) => {
        if (named) return;
        const first = startup(chunk)[0];
        if (!first) return;
        named = true;
        stats.applicationsAcceptedWhilePartitioned.push(startupApplicationName(first));
      });
      return;
    }
    const upstream = createConnection({ host: upstreamUrl.hostname, port: Number(upstreamUrl.port || 5432) });
    track(upstream);
    downstream.on('data', (chunk: Buffer) => {
      if (held.has(downstream)) return;
      if (partitioned) stats.bytesForwardedUpstreamWhilePartitioned += chunk.length;
      upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      if (!held.has(downstream)) downstream.write(chunk);
    });
    // A held connection keeps both sockets open whatever either side does.
    downstream.on('close', () => { if (!held.has(downstream)) upstream.destroy(); });
    upstream.on('close', () => { if (!held.has(downstream)) downstream.destroy(); });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  if (address === null || typeof address === 'string') throw new Error('The partition proxy has no TCP port');
  return {
    url: proxyUrlFor(directUrl, address.port),
    partition: () => {
      partitioned = true;
      for (const socket of sockets) held.add(socket);
    },
    restore: () => { partitioned = false; },
    stats,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      proxy.close();
      await once(proxy, 'close');
    },
  };
}
