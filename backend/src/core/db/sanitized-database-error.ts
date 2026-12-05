/**
 * Reporting boundary for statements that bind page content (#2146).
 *
 * An error the PostgreSQL server reports can hold the row it refused: the
 * DETAIL of a constraint failure lists the row's values, the message of a
 * raised exception and the CONTEXT of a failing function can quote them. The
 * generic request logger and the error record serialize whatever error they
 * are given, so a statement that binds a version's body and storage digest
 * replaces such an error before it leaves the writer.
 *
 * Only errors the server reported (`pg.DatabaseError`) are replaced. Errors
 * the driver or the socket raise hold nothing of a row and pass unchanged,
 * because `isDatabaseConnectionUnavailableError` recognizes the code-less
 * ones by their exact message.
 */
import pg from 'pg';

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** The SQLSTATE of a database error, and nothing else of it; `unknown` when it carries none. */
export function sqlStateOf(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('code' in error)) return 'unknown';
  return typeof error.code === 'string' && SQLSTATE.test(error.code) ? error.code : 'unknown';
}

/**
 * A server-reported database error without the text the server wrote: the
 * SQLSTATE and the constraint name, which callers classify on (connection
 * class, deadlines, serialization, the AI policy runtime guard), and a fixed
 * message. It holds no message, detail, hint, context, query or position of
 * the original, and never the original as `cause`.
 */
export class SanitizedDatabaseError extends Error {
  /** SQLSTATE, under the name the driver uses. */
  readonly code: string | undefined;
  /** The violated or raising constraint: a schema identifier. */
  readonly constraint: string | undefined;

  constructor(code: string | undefined, constraint: string | undefined) {
    super(
      `Database statement failed (SQLSTATE ${code ?? 'unknown'}`
      + `${constraint === undefined ? '' : `, constraint ${constraint}`})`,
    );
    this.name = 'SanitizedDatabaseError';
    this.code = code;
    this.constraint = constraint;
  }
}

/** `error` itself unless the server reported it; then its {@link SanitizedDatabaseError}. */
export function withoutRowContent(error: unknown): unknown {
  if (!(error instanceof pg.DatabaseError)) return error;
  return new SanitizedDatabaseError(
    error.code !== undefined && SQLSTATE.test(error.code) ? error.code : undefined,
    error.constraint,
  );
}

/**
 * The rejection handler of a statement that binds page content:
 * `await client.query(sql, params).catch(rethrowWithoutRowContent)`. The
 * statement still fails where it failed, so the caller's rollback, savepoint
 * and unknown-COMMIT handling see a failure as before.
 */
export function rethrowWithoutRowContent(error: unknown): never {
  throw withoutRowContent(error);
}
