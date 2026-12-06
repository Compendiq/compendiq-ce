/**
 * #2146 (review C11) — the reporting boundary of statements that bind page
 * content, against the errors a real PostgreSQL server reports.
 */
import { inspect } from 'node:util';
import pg from 'pg';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isDbAvailable, setupTestDb, teardownTestDb } from '../../test-db-helper.js';
import { isAiPolicyRuntimeGuardError, AI_POLICY_RUNTIME_GUARD_CONSTRAINT } from '../services/ai-policy-runtime-guard.js';
import { PINO_REDACT_PATHS } from '../utils/logger.js';
import { isDatabaseConnectionUnavailableError } from './database-connection-errors.js';
import { getPool, query } from './postgres.js';
import { rethrowWithoutRowContent, SanitizedDatabaseError, sqlStateOf, withoutRowContent } from './sanitized-database-error.js';

const available = await isDbAvailable();
const SENTINEL = 'SENTINEL-2146';

/** Everything a reporter can read from an error: the production log line, its own properties and its inspection. */
function reportedText(error: unknown): string {
  const lines: string[] = [];
  const production = pino({ redact: { paths: [...PINO_REDACT_PATHS] } }, { write: (line: string) => { lines.push(line); } });
  production.error({ err: error }, 'Request error');
  return [lines.join(''), JSON.stringify(error), inspect(error, { depth: 6, showHidden: true })].join('\n');
}

/** The rejection of `statement`, as the server and driver report it. */
async function rejectionOf(statement: string, params: unknown[] = []): Promise<unknown> {
  return query(statement, params).then(
    () => { throw new Error('The statement was expected to fail'); },
    (error: unknown) => error,
  );
}

describe('sqlStateOf', () => {
  it('answers the SQLSTATE of an error that carries one, and nothing else of it', () => {
    expect(sqlStateOf(Object.assign(new Error(`row holds ${SENTINEL}`), { code: '23514' }))).toBe('23514');
    expect(sqlStateOf(new SanitizedDatabaseError({ code: '57P01' }))).toBe('57P01');
  });

  it.each([
    ['no code', new Error('plain')],
    ['a Node error code', Object.assign(new Error('reset'), { code: 'ECONNRESET' })],
    ['a code that is not a string', { code: 23514 }],
    ['a longer text', { code: `23514 ${SENTINEL}` }],
    ['null', null],
    ['a string', '23514'],
  ])('answers `unknown` for %s', (_name, error) => {
    expect(sqlStateOf(error)).toBe('unknown');
  });
});

describe.skipIf(!available)('errors the server reports leave a content-bearing statement without their text (review C11)', () => {
  beforeAll(async () => {
    await setupTestDb();
    await query('DROP TABLE IF EXISTS sanitized_error_probe');
    await query(
      `CREATE TABLE sanitized_error_probe (
         id INTEGER CONSTRAINT sanitized_error_probe_key UNIQUE,
         body TEXT CONSTRAINT sanitized_error_probe_refuse CHECK (body NOT LIKE '%refused%')
       )`,
    );
    await query(
      `CREATE OR REPLACE FUNCTION sanitized_error_probe_raise(body text, state text, named text) RETURNS void AS $$
       BEGIN
         RAISE EXCEPTION 'raised for %', body
           USING ERRCODE = state, CONSTRAINT = named, DETAIL = 'detail of ' || body, HINT = 'hint of ' || body;
       END;
       $$ LANGUAGE plpgsql`,
    );
  });
  afterAll(async () => {
    await query('DROP FUNCTION IF EXISTS sanitized_error_probe_raise(text, text, text)');
    await query('DROP TABLE IF EXISTS sanitized_error_probe');
    await teardownTestDb();
  });

  it('a CHECK failure keeps its SQLSTATE and constraint name and loses the row', async () => {
    const raw = await rejectionOf('INSERT INTO sanitized_error_probe (id, body) VALUES (1, $1)', [`refused ${SENTINEL}`]);
    // The control: as the driver reports it, the DETAIL is the failing row.
    expect(raw).toBeInstanceOf(pg.DatabaseError);
    expect(reportedText(raw)).toContain(`Failing row contains (1, refused ${SENTINEL})`);

    const sanitized = withoutRowContent(raw);

    if (!(sanitized instanceof SanitizedDatabaseError)) throw new Error('The server error was not replaced');
    expect(sanitized).not.toBeInstanceOf(pg.DatabaseError);
    // Its own properties are the SQLSTATE and the identifiers the server named; the message is built from
    // them alone and nothing of the original is attached.
    expect({ ...sanitized }).toEqual({
      name: 'SanitizedDatabaseError', code: '23514', constraint: 'sanitized_error_probe_refuse',
      schema: 'public', table: 'sanitized_error_probe', routine: 'ExecConstraints',
    });
    expect(sanitized.message).toBe(
      'Database statement failed (SQLSTATE 23514, constraint sanitized_error_probe_refuse, '
      + 'table public.sanitized_error_probe, routine ExecConstraints)',
    );
    expect(sanitized.cause).toBeUndefined();
    for (const hidden of [SENTINEL, 'Failing row', 'refused']) expect(reportedText(sanitized)).not.toContain(hidden);
  });

  it('a raised exception loses its message, detail, hint and context', async () => {
    const raw = await rejectionOf('SELECT sanitized_error_probe_raise($1, $2, $3)', [SENTINEL, 'P0001', 'named_by_the_function']);
    const text = reportedText(raw);
    for (const shown of [`raised for ${SENTINEL}`, `detail of ${SENTINEL}`, `hint of ${SENTINEL}`, 'PL/pgSQL function']) {
      expect(text).toContain(shown);
    }

    const sanitized = withoutRowContent(raw);

    expect(sanitized).toMatchObject({ code: 'P0001', constraint: 'named_by_the_function' });
    for (const hidden of [SENTINEL, 'raised for', 'detail of', 'hint of', 'PL/pgSQL']) {
      expect(reportedText(sanitized)).not.toContain(hidden);
    }
  });

  it('keeps what callers classify on: a unique violation, a statement deadline and the AI policy runtime guard', async () => {
    await query('INSERT INTO sanitized_error_probe (id, body) VALUES (7, $1)', ['first']);
    const duplicate = withoutRowContent(await rejectionOf('INSERT INTO sanitized_error_probe (id, body) VALUES (7, $1)', [SENTINEL]));
    expect(duplicate).toMatchObject({ code: '23505', constraint: 'sanitized_error_probe_key' });
    expect(reportedText(duplicate)).not.toContain('(7)');

    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = '20ms'`);
      const deadline = await client.query('SELECT pg_sleep(5)').then(() => undefined, withoutRowContent);
      expect(deadline).toMatchObject({ code: '57014' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }

    const raw = await rejectionOf('SELECT sanitized_error_probe_raise($1, $2, $3)', [SENTINEL, '55000', AI_POLICY_RUNTIME_GUARD_CONSTRAINT]);
    expect(isAiPolicyRuntimeGuardError(raw)).toBe(true);
    expect(isAiPolicyRuntimeGuardError(withoutRowContent(raw))).toBe(true);
  });

  it('keeps the connection class: the server’s own termination by its SQLSTATE, the driver’s errors untouched', async () => {
    const client = await getPool().connect();
    const connectionErrors: unknown[] = [];
    client.on('error', (error) => { connectionErrors.push(error); });
    try {
      // The server ends this session and says so (57P01) before the socket closes.
      const terminated = await client.query('SELECT pg_terminate_backend(pg_backend_pid())').then(() => undefined, (error: unknown) => error);
      expect(terminated).toBeInstanceOf(pg.DatabaseError);
      expect(isDatabaseConnectionUnavailableError(terminated)).toBe(true);
      const sanitized = withoutRowContent(terminated);
      expect(sanitized).toMatchObject({ name: 'SanitizedDatabaseError', code: '57P01' });
      expect(isDatabaseConnectionUnavailableError(sanitized)).toBe(true);

      // What the driver raises afterwards has no SQLSTATE and is recognized by its exact message: it passes as it is.
      const afterwards = await client.query('SELECT 1').then(() => undefined, (error: unknown) => error);
      expect(afterwards).not.toBeInstanceOf(pg.DatabaseError);
      expect(isDatabaseConnectionUnavailableError(afterwards)).toBe(true);
      expect(withoutRowContent(afterwards)).toBe(afterwards);
    } finally {
      client.release(true);
    }
  });

  it('passes every error the server did not report as the same object', () => {
    const socket = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const driver = new Error('Connection terminated unexpectedly');
    const refusal = Object.assign(new Error('Historical version changed before restore could begin'), { statusCode: 409, reason: 'restore_target_changed' });
    for (const error of [socket, driver, refusal, new SanitizedDatabaseError({ code: '23514' }), 'text', undefined]) {
      expect(withoutRowContent(error)).toBe(error);
    }
    expect(isDatabaseConnectionUnavailableError(withoutRowContent(socket))).toBe(true);
    expect(isDatabaseConnectionUnavailableError(withoutRowContent(driver))).toBe(true);
  });

  it('as a rejection handler the statement still fails, with the sanitized error', async () => {
    const failed = query('INSERT INTO sanitized_error_probe (id, body) VALUES (2, $1)', [`refused ${SENTINEL}`])
      .catch(rethrowWithoutRowContent);
    await expect(failed).rejects.toBeInstanceOf(SanitizedDatabaseError);
    await expect(failed).rejects.toMatchObject({ code: '23514', constraint: 'sanitized_error_probe_refuse' });
    // A statement that succeeds answers what it answered.
    await expect(query('SELECT 1 AS one').catch(rethrowWithoutRowContent)).resolves.toMatchObject({ rows: [{ one: 1 }] });
  });
});
