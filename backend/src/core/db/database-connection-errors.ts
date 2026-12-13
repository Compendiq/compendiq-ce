/**
 * Classifies "this operation could not acquire, or lost, its database
 * connection" (#2013). It is not a database health check: the pool checkout
 * timeout also fires against a healthy server when this process's own pool is
 * exhausted, which is still no connection for the operation at hand.
 *
 * A closed allow-list, checked against pg 8.21 and pg-pool 3.14. An error
 * that carries a string `code` is judged by that code alone; the messages
 * apply only to the code-less errors the driver raises itself, by exact
 * equality. Deliberately NOT included:
 *
 * - the session deadline codes 55P03, 57014 and 25P03: the refresh route's
 *   `refresh_busy` path owns them;
 * - 57P04 (database dropped) and 57P05 (idle session timeout);
 * - the other class 53 codes (53000, 53100 disk full, 53200 out of memory,
 *   53400): only 53300 is a refusal at connect;
 * - class 28 (authentication and authorization) and TLS setup failures: a
 *   misconfiguration, not a transient connection failure;
 * - every other SQLSTATE or error code and every message not listed below.
 *
 * A match says nothing about what the server did before the connection was
 * lost: a connection that dies at COMMIT may or may not have committed.
 * Callers apply this only to errors of their own database operations and
 * decide what an indeterminate outcome means for them.
 */

/** too_many_connections, admin_shutdown, crash_shutdown, cannot_connect_now. */
const CONNECTION_SQLSTATES: ReadonlySet<string> = new Set(['53300', '57P01', '57P02', '57P03']);

/** SQLSTATE class 08, connection exception. */
const CONNECTION_EXCEPTION_CLASS = /^08[0-9A-Z]{3}$/;

/** Node socket and DNS failures. */
const SOCKET_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
]);

const DRIVER_MESSAGES: ReadonlySet<string> = new Set([
  // pg-pool: no client could be checked out within `connectionTimeoutMillis`.
  'timeout exceeded when trying to connect',
  // pg-pool: a new connection did not come up within `connectionTimeoutMillis`.
  'Connection terminated due to connection timeout',
  // pg: the socket closed while the client was in use.
  'Connection terminated unexpectedly',
  // pg: a query on a client whose connection had already failed.
  'Client has encountered a connection error and is not queryable',
]);

/** How far `cause` and `AggregateError.errors` are followed. */
const MAX_DEPTH = 5;

function isConnectionFailure(error: object): boolean {
  const code = 'code' in error ? error.code : undefined;
  if (typeof code === 'string') {
    return SOCKET_CODES.has(code) || CONNECTION_SQLSTATES.has(code) || CONNECTION_EXCEPTION_CLASS.test(code);
  }
  return (
    code === undefined &&
    'message' in error &&
    typeof error.message === 'string' &&
    DRIVER_MESSAGES.has(error.message)
  );
}

function matches(error: unknown, depth: number): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if (isConnectionFailure(error)) return true;
  if (depth === 0) return false;
  if ('cause' in error && matches(error.cause, depth - 1)) return true;
  // Node reports a multi-address connect (`localhost`) as an AggregateError.
  return error instanceof AggregateError && error.errors.some((member) => matches(member, depth - 1));
}

export function isDatabaseConnectionUnavailableError(error: unknown): boolean {
  return matches(error, MAX_DEPTH);
}
