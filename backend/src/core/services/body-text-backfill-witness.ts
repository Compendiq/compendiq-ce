import pg, { type PoolClient } from 'pg';
import { BODY_TEXT_BACKFILL_WITNESS_LOCK_KEY } from '../db/advisory-locks.js';
import { logger } from '../utils/logger.js';

const OPEN_ATTEMPTS_KEPT = 10;

// Two-int advisory keys use objsubid 2. Neither a reused PID, another
// database, a waiter nor a shared holder is this attempt's session lock.
const WITNESS_PRESENT = `EXISTS (
  SELECT 1 FROM pg_catalog.pg_locks l
   WHERE l.locktype = 'advisory' AND l.granted AND l.mode = 'ExclusiveLock'
     AND l.database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
     AND l.classid = $1::oid AND l.objsubid = 2
     AND l.objid = a.witness_key::oid AND l.pid = a.witness_pid
)`;

/**
 * One dedicated, idle session per invocation that reaches the claim path.
 * The main pool (even a single slot) stays available to do the work. Losing
 * contact after claim is observable, but never changes write authority.
 */
export class BackfillWitness {
  private session?: { client: pg.Client; closeTimeoutMs: number };
  private identity?: { pid: number; key: number };

  async open(limits: { lockTimeoutMs: number; statementTimeoutMs: number }): Promise<void> {
    const session = new pg.Client({
      connectionString: process.env.POSTGRES_URL,
      connectionTimeoutMillis: limits.lockTimeoutMs,
    }) as pg.Client & { connectionParameters: { query_timeout: unknown } };
    this.session = { client: session, closeTimeoutMs: limits.lockTimeoutMs };
    session.on('error', () => {
      logger.warn({ job: 'body_text_backfill', code: 'witness_disconnected' }, 'Lost backfill observation session');
    });
    await session.connect();
    // pg gives URL options precedence over Client options, but not over
    // per-query deadlines. Use its resolved value (not exposed by @types/pg)
    // so a tighter operator limit wins without reparsing the connection URL.
    const configured = Number(session.connectionParameters.query_timeout);
    const readMs = configured > 0 ? Math.min(configured, limits.statementTimeoutMs) : limits.statementTimeoutMs;
    // PgBouncer rejects statement_timeout as a startup parameter. The
    // client query deadline also covers this first, session-local setting.
    const configure = {
      text: `SELECT set_config('statement_timeout', $1, false)`,
      values: [`${limits.statementTimeoutMs}ms`],
      query_timeout: readMs,
    };
    await session.query(configure);
    const lock = {
      text: `SELECT pg_backend_pid() AS pid, key, pg_try_advisory_lock($1::integer, key) AS acquired
               FROM (SELECT nextval('body_text_backfill_witness_key')::integer AS key) witness`,
      values: [BODY_TEXT_BACKFILL_WITNESS_LOCK_KEY],
      query_timeout: readMs,
    };
    const { rows } = await session.query<{ pid: number; key: number; acquired: boolean }>(lock);
    if (!rows[0]?.acquired) throw new Error('Backfill witness unavailable');
    this.identity = rows[0];
  }

  /** Called under the claim's state-row lock. Recheck after any wait for it. */
  async record(client: PoolClient, attemptId: string, pass: number): Promise<void> {
    const { pid, key } = this.identity!;
    // Prune predecessors only, even if the database clock stepped back.
    await client.query(
      `DELETE FROM body_text_backfill_open_attempts
        WHERE attempt_id IN (SELECT attempt_id FROM body_text_backfill_open_attempts
                              ORDER BY started_at DESC, attempt_id DESC OFFSET $1)`,
      [OPEN_ATTEMPTS_KEPT - 1],
    );
    const result = await client.query(
      `INSERT INTO body_text_backfill_open_attempts (attempt_id, pass, witness_pid, witness_key)
       SELECT $2, $3, a.witness_pid, a.witness_key
         FROM (VALUES ($4::integer, $5::integer)) a(witness_pid, witness_key)
        WHERE ${WITNESS_PRESENT}`,
      [BODY_TEXT_BACKFILL_WITNESS_LOCK_KEY, attemptId, pass, pid, key],
    );
    if (result.rowCount !== 1) throw new Error('Backfill witness unavailable');
  }

  async close(): Promise<void> {
    if (!this.session) return;
    const { client, closeTimeoutMs } = this.session;
    // An idle pg.Client ends only when its peer closes the connection.
    // Force that same close event if the peer never sends its FIN.
    const deadline = setTimeout(() => client.connection.stream.destroy(), closeTimeoutMs);
    try {
      await client.end();
    } finally {
      clearTimeout(deadline);
    }
  }
}

/** Only the attempt's own release or failure record may close it. */
export async function closeBackfillAttempt(client: PoolClient, attemptId: string): Promise<void> {
  await client.query('DELETE FROM body_text_backfill_open_attempts WHERE attempt_id = $1', [attemptId]);
}

/** Revalidate these ids in a fresh snapshot: pg_locks is not an MVCC view. */
export async function missingBackfillWitnesses(reader: Pick<pg.Pool, 'query'>): Promise<string[]> {
  const { rows } = await reader.query<{ attempt_id: string }>(
    `SELECT a.attempt_id FROM body_text_backfill_open_attempts a WHERE NOT ${WITNESS_PRESENT}`,
    [BODY_TEXT_BACKFILL_WITNESS_LOCK_KEY],
  );
  return rows.map((row) => row.attempt_id);
}
