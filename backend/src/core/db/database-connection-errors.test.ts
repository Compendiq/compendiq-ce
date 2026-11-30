import { describe, it, expect } from 'vitest';
import { errors as joseErrors } from 'jose';
import { isDatabaseConnectionUnavailableError } from './database-connection-errors.js';

const coded = (code: string, message = 'driver text') => Object.assign(new Error(message), { code });

/** Wraps `inner` in `levels` plain errors through `cause`. */
function wrapped(inner: unknown, levels: number): unknown {
  let error = inner;
  for (let level = 0; level < levels; level += 1) error = new Error('wrapper', { cause: error });
  return error;
}

describe('isDatabaseConnectionUnavailableError', () => {
  it.each([
    // SQLSTATE class 08, connection exception.
    '08000', '08001', '08003', '08004', '08006', '08007', '08P01',
    // too_many_connections, admin_shutdown, crash_shutdown, cannot_connect_now.
    '53300', '57P01', '57P02', '57P03',
    // Node sockets and DNS.
    'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
  ])('accepts code %s', (code) => {
    expect(isDatabaseConnectionUnavailableError(coded(code))).toBe(true);
  });

  it.each([
    'timeout exceeded when trying to connect',
    'Connection terminated due to connection timeout',
    'Connection terminated unexpectedly',
    'Client has encountered a connection error and is not queryable',
  ])('accepts the code-less driver message "%s"', (message) => {
    expect(isDatabaseConnectionUnavailableError(new Error(message))).toBe(true);
  });

  it.each([
    // Session deadlines: the refresh route's refresh_busy path owns them.
    '55P03', '57014', '25P03',
    // Database dropped, idle session timeout.
    '57P04', '57P05',
    // The rest of class 53: insufficient resources, disk full, out of memory, configuration limit.
    '53000', '53100', '53200', '53400',
    // Class 28: authentication and authorization.
    '28000', '28P01',
    // Other SQLSTATEs.
    '42501', '42703', '23505', '40001', '40P01', 'XX000',
    // TLS setup.
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
    // Other Node codes.
    'EACCES', 'EMFILE', 'ERR_SOCKET_BAD_PORT',
  ])('rejects code %s', (code) => {
    expect(isDatabaseConnectionUnavailableError(coded(code))).toBe(false);
  });

  it.each([
    // The driver's other code-less messages.
    'Connection terminated',
    'Client was closed and is not queryable',
    'timeout expired',
    'Query read timeout',
    'The server does not support SSL connections',
    'There was an error establishing an SSL connection',
    'Cannot use a pool after calling end on the pool',
    // Equality, not containment or case folding.
    'connection terminated unexpectedly',
    'Connection terminated unexpectedly.',
    'Error: Connection terminated unexpectedly',
    // Application outcomes of the refresh and login routes.
    'User not found',
    'Account is deactivated',
    'Refresh token JTI not found',
    'Refresh token reuse detected - family revoked',
    'Refresh session is busy',
  ])('rejects the message "%s"', (message) => {
    expect(isDatabaseConnectionUnavailableError(new Error(message))).toBe(false);
  });

  it('judges a coded error by its code alone, whatever its message says', () => {
    expect(isDatabaseConnectionUnavailableError(coded('57014', 'Connection terminated unexpectedly'))).toBe(false);
    expect(isDatabaseConnectionUnavailableError(coded('28P01', 'timeout exceeded when trying to connect'))).toBe(false);
  });

  it('rejects jose verification errors', () => {
    expect(isDatabaseConnectionUnavailableError(new joseErrors.JWSSignatureVerificationFailed())).toBe(false);
    expect(isDatabaseConnectionUnavailableError(new joseErrors.JWTInvalid('Invalid JWT'))).toBe(false);
    expect(isDatabaseConnectionUnavailableError(new joseErrors.JWSInvalid('Invalid Compact JWS'))).toBe(false);
  });

  it.each([null, undefined, 'ECONNREFUSED', 'Connection terminated unexpectedly', 53300, {}, []])(
    'rejects the non-error value %j',
    (value) => {
      expect(isDatabaseConnectionUnavailableError(value)).toBe(false);
    },
  );

  it('follows `cause`', () => {
    // pg-pool wraps the failed connect of a connection that timed out.
    const poolTimeout = new Error('Connection terminated due to connection timeout', {
      cause: new Error('Connection terminated unexpectedly'),
    });
    expect(isDatabaseConnectionUnavailableError(poolTimeout)).toBe(true);
    expect(isDatabaseConnectionUnavailableError(wrapped(coded('ECONNREFUSED'), 1))).toBe(true);
    expect(isDatabaseConnectionUnavailableError(wrapped(coded('57P01'), 3))).toBe(true);
    expect(isDatabaseConnectionUnavailableError(wrapped(coded('57014'), 2))).toBe(false);
    expect(isDatabaseConnectionUnavailableError(wrapped(new Error('User not found'), 2))).toBe(false);
  });

  it('follows AggregateError members, coded or not', () => {
    // Node's own shape for a refused `localhost` connect: the code on both levels.
    const refused = Object.assign(
      new AggregateError([coded('ECONNREFUSED'), coded('ECONNREFUSED')]),
      { code: 'ECONNREFUSED' },
    );
    expect(isDatabaseConnectionUnavailableError(refused)).toBe(true);
    expect(isDatabaseConnectionUnavailableError(new AggregateError([coded('EACCES'), coded('EHOSTUNREACH')]))).toBe(true);
    expect(isDatabaseConnectionUnavailableError(wrapped(new AggregateError([coded('ETIMEDOUT')]), 1))).toBe(true);
    expect(isDatabaseConnectionUnavailableError(new AggregateError([coded('EACCES'), new Error('User not found')]))).toBe(false);
    expect(isDatabaseConnectionUnavailableError(new AggregateError([]))).toBe(false);
  });

  it('stops at a bounded depth and on a cycle', () => {
    expect(isDatabaseConnectionUnavailableError(wrapped(coded('ECONNREFUSED'), 5))).toBe(true);
    expect(isDatabaseConnectionUnavailableError(wrapped(coded('ECONNREFUSED'), 6))).toBe(false);

    const first: Error & { cause?: unknown } = new Error('first');
    const second = new Error('second', { cause: first });
    first.cause = second;
    expect(isDatabaseConnectionUnavailableError(first)).toBe(false);
  });
});
