/**
 * Reporting boundary for statements and transactions that hold page content
 * (#2146).
 *
 * An error the PostgreSQL server reports can hold the row it refused: the
 * DETAIL of a constraint failure lists the row's values, the message of a
 * raised exception and the CONTEXT of a failing function can quote them. The
 * generic request logger and the error record serialize whatever error they
 * are given, so such an error is replaced before it leaves the writer: at a
 * statement that binds a version's body and storage digest, and at the exit
 * of a page-write transaction (`inTransaction`).
 *
 * Only errors the server reported (`pg.DatabaseError`) are replaced. Errors
 * the driver or the socket raise hold nothing of a row and pass unchanged,
 * because `isDatabaseConnectionUnavailableError` recognizes the code-less
 * ones by their exact message. The server's full text is in the PostgreSQL
 * server log, which this module does not govern.
 */
import pg from 'pg';

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** The SQLSTATE of a database error, and nothing else of it; `unknown` when it carries none. */
export function sqlStateOf(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('code' in error)) return 'unknown';
  return typeof error.code === 'string' && SQLSTATE.test(error.code) ? error.code : 'unknown';
}

/** What a {@link SanitizedDatabaseError} keeps of the server's error. */
export interface DatabaseErrorIdentifiers {
  /** SQLSTATE, under the name the driver uses. */
  code?: string;
  /** The violated or raising constraint. */
  constraint?: string;
  schema?: string;
  table?: string;
  column?: string;
  dataType?: string;
  /** The server source routine that reported the error. */
  routine?: string;
}

const IDENTIFIERS = ['code', 'constraint', 'schema', 'table', 'column', 'dataType', 'routine'] as const;

function describe(kept: DatabaseErrorIdentifiers): string {
  const table = kept.table === undefined ? undefined : `${kept.schema === undefined ? '' : `${kept.schema}.`}${kept.table}`;
  const parts = [
    `SQLSTATE ${kept.code ?? 'unknown'}`,
    ...(kept.constraint === undefined ? [] : [`constraint ${kept.constraint}`]),
    ...(table === undefined ? [] : [`table ${table}`]),
    ...(kept.column === undefined ? [] : [`column ${kept.column}`]),
    ...(kept.dataType === undefined ? [] : [`type ${kept.dataType}`]),
    ...(kept.routine === undefined ? [] : [`routine ${kept.routine}`]),
  ];
  return `Database statement failed (${parts.join(', ')})`;
}

/**
 * A server-reported database error without the text the server wrote. It
 * keeps the SQLSTATE and the constraint name, which callers classify on
 * (connection class, deadlines, serialization, the AI policy runtime guard),
 * and the schema identifiers and source routine the server named, so a log
 * line still says what failed; its message is built from those alone. It
 * holds no message, detail, hint, context, query or position of the
 * original, and never the original as `cause`.
 */
export class SanitizedDatabaseError extends Error implements DatabaseErrorIdentifiers {
  declare readonly code?: string;
  declare readonly constraint?: string;
  declare readonly schema?: string;
  declare readonly table?: string;
  declare readonly column?: string;
  declare readonly dataType?: string;
  declare readonly routine?: string;

  constructor(kept: DatabaseErrorIdentifiers) {
    super(describe(kept));
    this.name = 'SanitizedDatabaseError';
    // Only what the server named becomes a property: a reporter prints own properties.
    for (const identifier of IDENTIFIERS) {
      const value = kept[identifier];
      if (value !== undefined) Object.defineProperty(this, identifier, { value, enumerable: true });
    }
  }
}

/** `error` itself unless the server reported it; then its {@link SanitizedDatabaseError}. */
export function withoutRowContent(error: unknown): unknown {
  if (!(error instanceof pg.DatabaseError)) return error;
  return new SanitizedDatabaseError({
    code: error.code !== undefined && SQLSTATE.test(error.code) ? error.code : undefined,
    constraint: error.constraint,
    schema: error.schema,
    table: error.table,
    column: error.column,
    dataType: error.dataType,
    routine: error.routine,
  });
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
