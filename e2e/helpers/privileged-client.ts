import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { Agent, request as httpRequest, type ClientRequestArgs } from 'node:http';
import { isIP } from 'node:net';

// Privileged HTTP for the E2E space-role fixture (`space-role.ts`). Imports
// only Node built-ins, so a bare Node process can load it on its own.

type FailureKind = 'timeout' | 'connection failure' | 'unexpected status' | 'malformed response' | 'response too large' | 'cancelled by release';

/**
 * A privileged failure. Its message is built only from allowlisted parts: the
 * action, the failure kind and the expected and actual status. Response
 * bodies, parser messages and transport errors are never copied, and no raw
 * error is attached as `cause`.
 */
export class PrivilegedRequestError extends Error {
  constructor(action: string, kind: FailureKind, status?: { expected: number; actual: number }) {
    super(`${action} failed: ${kind}${status ? ` (expected HTTP ${status.expected}, got ${status.actual})` : ''}`);
  }
}

/**
 * Name resolution for privileged requests: every address a hostname resolves
 * to must be IPv4 loopback (127.0.0.0/8) or `::1`, so a `localhost` entry
 * pointing elsewhere is refused instead of followed. (Node connects to IP
 * literals without calling it.)
 */
export const loopbackOnlyLookup: NonNullable<ClientRequestArgs['lookup']> = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, '', 0);
    const loopback = ({ address }: LookupAddress) => (isIP(address) === 4 && address.startsWith('127.')) || address === '::1';
    if (addresses.length === 0 || !addresses.every(loopback)) {
      return callback(Object.assign(new Error('non-loopback resolution'), { code: 'ENOTLOOPBACK' }), '', 0);
    }
    if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

export interface PrivilegedCall {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  bearer?: string;
  body?: unknown;
  expected: number;
  /** One deadline for the whole operation: resolution, connection, request, status and the entire body. */
  timeoutMs: number;
  readJson?: boolean;
  /** Abort when the client's `lifecycle` signal aborts. */
  cancellable?: boolean;
}

/** Largest privileged response body accepted, retained or not; more is a `response too large` failure. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

/**
 * Privileged HTTP bound to one validated origin. Kept off Playwright's
 * recorder (no `APIRequestContext`, `request` fixture or page, whose requests,
 * bodies, headers and cookies traces record) and off every process-wide
 * route: a dedicated `http.Agent` without proxy configuration, never the
 * global `fetch` dispatcher or `http.globalAgent`, which Node's
 * environment-proxy mode can send through another host even for a loopback
 * URL; names resolve to loopback only. No redirect is followed (a 3xx is an
 * unexpected status); nothing is logged; no cookie jar. Credentials never
 * enter the request options (some Node versions print those while acquiring a
 * socket); they are set on the request itself before it is sent.
 *
 * Every call settles by its deadline whatever the transport does: the
 * deadline rejects the call and destroys the request. A protocol upgrade, a
 * close before a complete response, and a status other than the expected one
 * are failures; a non-expected response's body is never read. An expected
 * body counts against `maxResponseBytes`; only a `readJson` call keeps its
 * chunks, a status-only call drains them. Everything that can fail runs
 * before the call is settled, so every failure is a sanitized rejection.
 */
export function privilegedClient(origin: string, lifecycle: AbortSignal, maxResponseBytes = MAX_RESPONSE_BYTES) {
  const base = new URL(origin);
  // Own agent: never `http.globalAgent`, and created without `proxyEnv`.
  const agent = new Agent({ keepAlive: false });
  return async function call(action: string, init: PrivilegedCall): Promise<unknown> {
    const url = new URL(init.path, base);
    if (url.origin !== base.origin) throw new PrivilegedRequestError(action, 'connection failure');
    if (init.cancellable && lifecycle.aborted) throw new PrivilegedRequestError(action, 'cancelled by release');
    const payload = init.body === undefined ? undefined : Buffer.from(JSON.stringify(init.body));
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let responded = false;
      // After `settled` is set only non-throwing steps run: clear the timer, deliver, destroy.
      const finish = (outcome: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        outcome();
        req.destroy();
      };
      const fail = (kind: FailureKind, actual?: number) => {
        if (settled) return;
        const error = new PrivilegedRequestError(action, kind, actual === undefined ? undefined : { expected: init.expected, actual });
        finish(() => reject(error));
      };
      // Created synchronously within this call (no `await` precedes it), with no headers in the options.
      const req = httpRequest(url, {
        method: init.method,
        agent,
        lookup: loopbackOnlyLookup,
        signal: init.cancellable ? lifecycle : undefined,
      }, (res) => {
        responded = true;
        if (res.statusCode !== init.expected) return fail('unexpected status', res.statusCode ?? 0);
        // Kept only when the body is parsed; a status-only call drains without retaining.
        const chunks: Buffer[] | undefined = init.readJson ? [] : undefined;
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          size += chunk.length;
          if (size > maxResponseBytes) return fail('response too large');
          chunks?.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          if (!chunks) return finish(() => resolve(undefined));
          let value: unknown;
          try {
            value = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
          } catch {
            return fail('malformed response');
          }
          finish(() => resolve(value));
        });
        res.on('error', () => fail('connection failure'));
        res.on('close', () => fail('connection failure'));
      });
      const deadline = setTimeout(() => fail('timeout'), init.timeoutMs);
      req.on('error', () => fail(init.cancellable && lifecycle.aborted ? 'cancelled by release' : 'connection failure'));
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        fail('unexpected status', res.statusCode ?? 0);
      });
      // A response's own events settle it; this covers a close before any response.
      req.on('close', () => { if (!responded) fail('connection failure'); });
      try {
        if (payload) {
          req.setHeader('content-type', 'application/json');
          req.setHeader('content-length', payload.length);
        }
        if (init.bearer) req.setHeader('authorization', `Bearer ${init.bearer}`);
        req.end(payload);
      } catch {
        fail('connection failure');
      }
    });
  };
}
