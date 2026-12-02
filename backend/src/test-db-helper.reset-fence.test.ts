import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePool, getPool } from './core/db/postgres.js';
import {
  AbandonedResetError,
  holdLease,
  isDbAvailable,
  runAsResetOwner,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
  waitForDatabaseCondition,
} from './test-db-helper.js';

const dbAvailable = await isDbAvailable();

/** application_name of the app pool under test, so probes see only its backends. */
const POOL_APP = 'reset-fence-pool';
/** Probe objects that make a real TRUNCATE fail with a chosen SQLSTATE, deterministically. */
const ARM_TABLE = 'zz_reset_fence_arm';
const ATTEMPTS_SEQ = 'zz_reset_fence_attempts';
const FAIL_FN = 'zz_reset_fence_fail';

type Outcome = { ok: true } | { ok: false; error: unknown };

/** Observe a promise from the moment it exists: no rejection is ever left unhandled. */
function observe(promise: Promise<unknown>): Promise<Outcome> {
  return promise.then(() => ({ ok: true }), (error: unknown) => ({ ok: false, error }));
}

/**
 * Wait for a server-side `condition` while `operation` is still pending. If
 * the operation settles first, fail at once with its own outcome instead of
 * polling out the bound: an early failure must surface as itself.
 */
async function waitWhilePending(
  operation: Promise<Outcome>, what: string, condition: () => Promise<boolean>,
): Promise<void> {
  let ended: Outcome | undefined;
  void operation.then((outcome) => { ended = outcome; });
  let endedFirst: Outcome | undefined;
  const reached = await waitForDatabaseCondition(async () => {
    endedFirst = ended;
    return endedFirst !== undefined || condition();
  });
  if (endedFirst !== undefined) {
    const outcome: Outcome = endedFirst;
    throw new Error(`expected ${what}, but the operation ended first (${outcome.ok ? 'returned normally' : 'rejected'})`,
      { cause: outcome.ok ? undefined : outcome.error });
  }
  if (!reached) throw new Error(`expected ${what}: not observed within the polling bound`);
}

/**
 * Cleanup keeps going after a failed step — every release, the pool drain and
 * the observer teardown are attempted — and then reports every failure, so a
 * broken release can neither be swallowed nor stop the steps after it.
 */
async function attemptAll(steps: Array<() => unknown>): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try { await step(); } catch (error) { errors.push(error); }
  }
  return errors;
}

function throwCleanupErrors(where: string, errors: unknown[]): void {
  if (errors.length === 0) return;
  const summary = errors.map((e) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e))).join('; ');
  throw new AggregateError(errors, `reset-fence ${where} cleanup failed (${errors.length}): ${summary}`);
}

/**
 * #2056: a `truncateAllTables()` whose owning test Vitest abandoned while the
 * reset ran never returns normally and never sends — or re-sends — its
 * TRUNCATE after the abandonment. A reset that begins after the abort is not
 * fenced. Every case drives the abort itself on real PostgreSQL. The retry
 * decision is exercised with real server errors whose SQLSTATE a BEFORE
 * TRUNCATE trigger chooses, so nothing depends on lock order or on which
 * session PostgreSQL picks as a deadlock victim.
 */
describe.skipIf(!dbAvailable)('truncateAllTables fences a reset its test abandoned (#2056)', () => {
  const incoming = {
    PG_POOL_MAX: process.env.PG_POOL_MAX,
    PGOPTIONS: process.env.PGOPTIONS,
    PGAPPNAME: process.env.PGAPPNAME,
  };
  /** Observer session for the whole file; never part of the pool under test. */
  let other: pg.Client;
  /**
   * 'error' events of this file's own sessions (observer, holders). A lost
   * session is reported as a cleanup error, never as an uncaught exception.
   */
  let sessionErrors: unknown[] = [];
  const onSessionError = (error: unknown) => { sessionErrors.push(error); };
  const reportSessionErrors = () => {
    const errors = sessionErrors;
    sessionErrors = [];
    if (errors.length > 0) throw new AggregateError(errors, 'a session of this file reported an error');
  };
  /**
   * Per-test releases (sessions, leases, spies), run newest first by afterEach
   * on EVERY path — pass, failed assertion, timeout — and BEFORE the pool is
   * drained, so a pool shutdown never waits on a lock or lease a case still holds.
   */
  let releases: Array<() => unknown> = [];
  const release = (fn: () => unknown) => { releases.push(fn); };

  async function session(): Promise<pg.Client> {
    const client = new pg.Client({ connectionString: process.env.POSTGRES_URL, application_name: 'reset-fence-holder' });
    client.on('error', onSessionError);
    await client.connect();
    // Ending the session rolls back its transaction and frees its locks.
    release(() => client.end());
    return client;
  }

  /** A fresh app pool, tagged so the lock probes below only count its backends. */
  async function poolUnderTest(env: { PG_POOL_MAX?: string; PGOPTIONS?: string } = {}): Promise<pg.Pool> {
    await closePool();
    process.env.PGAPPNAME = POOL_APP;
    if (env.PG_POOL_MAX !== undefined) process.env.PG_POOL_MAX = env.PG_POOL_MAX;
    if (env.PGOPTIONS !== undefined) process.env.PGOPTIONS = env.PGOPTIONS;
    return getPool();
  }

  /** TRUNCATE statements dispatched by any pg client during this case. */
  function countTruncateDispatches(): { readonly count: number } {
    const query = vi.spyOn(pg.Client.prototype, 'query');
    release(() => query.mockRestore());
    return {
      get count() {
        return query.mock.calls.filter(([text]) =>
          typeof text === 'string' && text.includes("EXECUTE 'TRUNCATE TABLE '")).length;
      },
    };
  }

  /** Abort `owner` at the exact moment the helper schedules its first retry backoff. */
  function abortWhenBackoffStarts(owner: AbortController): void {
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]
    ) => {
      if (ms === 25) owner.abort(new Error('Hook timed out'));
      return realSetTimeout(fn, ms, ...rest);
    }) as typeof setTimeout);
    release(() => spy.mockRestore());
  }

  /** Make the next `failTimes` resets fail inside their TRUNCATE with SQLSTATE `code`. */
  async function armTruncateFailure(code: string, failTimes: number): Promise<void> {
    await other.query(`ALTER SEQUENCE ${ATTEMPTS_SEQ} RESTART`);
    await other.query(`INSERT INTO ${ARM_TABLE} (code, fail_times) VALUES ($1, $2)`, [code, failTimes]);
    release(() => other.query(`DELETE FROM ${ARM_TABLE}`));
  }

  async function armed(): Promise<number> {
    const { rows } = await other.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${ARM_TABLE}`);
    return rows[0]!.n;
  }

  /** Pool backends of THIS case that wait on a lock held by one of `blockers`. */
  async function poolBackendsBlockedBy(blockers: number[]): Promise<number[]> {
    const { rows } = await other.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = $1
          AND wait_event_type = 'Lock' AND pg_blocking_pids(pid) && $2::int[]
        ORDER BY pid`, [POOL_APP, blockers]);
    return rows.map((r) => r.pid);
  }

  async function usernames(): Promise<string[]> {
    const { rows } = await other.query<{ username: string }>('SELECT username FROM users ORDER BY username');
    return rows.map((r) => r.username);
  }

  async function insertUser(client: pg.Client | pg.Pool, username: string): Promise<void> {
    await client.query(
      `INSERT INTO users (username, email, password_hash, role) VALUES ($1, $1 || '@test', 'x', 'user')`,
      [username]);
  }

  beforeAll(async () => {
    await setupTestDb();
    other = new pg.Client({ connectionString: process.env.POSTGRES_URL, application_name: 'reset-fence-observer' });
    other.on('error', onSessionError);
    await other.connect();
    // A failure injector the helper reaches through its real TRUNCATE: the
    // reset truncates every public table, which fires this table's BEFORE
    // TRUNCATE trigger. The sequence counts attempts outside the (rolled
    // back) transaction; an empty arm table makes the trigger inert.
    await other.query(`DROP TABLE IF EXISTS ${ARM_TABLE}`);
    await other.query(`DROP FUNCTION IF EXISTS ${FAIL_FN}()`);
    await other.query(`DROP SEQUENCE IF EXISTS ${ATTEMPTS_SEQ}`);
    await other.query(`CREATE SEQUENCE ${ATTEMPTS_SEQ}`);
    await other.query(`CREATE TABLE ${ARM_TABLE} (code TEXT NOT NULL, fail_times INTEGER NOT NULL)`);
    await other.query(`CREATE FUNCTION ${FAIL_FN}() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE armed_row RECORD;
      BEGIN
        SELECT code, fail_times INTO armed_row FROM ${ARM_TABLE} LIMIT 1;
        IF FOUND AND nextval('${ATTEMPTS_SEQ}') <= armed_row.fail_times THEN
          RAISE EXCEPTION 'reset fence probe: injected %', armed_row.code USING ERRCODE = armed_row.code;
        END IF;
        RETURN NULL;
      END $$`);
    await other.query(`CREATE TRIGGER ${FAIL_FN} BEFORE TRUNCATE ON ${ARM_TABLE}
      FOR EACH STATEMENT EXECUTE FUNCTION ${FAIL_FN}()`);
  });

  afterAll(async () => {
    throwCleanupErrors('afterAll', await attemptAll([
      () => other.query(`DROP TABLE IF EXISTS ${ARM_TABLE}`),
      () => other.query(`DROP FUNCTION IF EXISTS ${FAIL_FN}()`),
      () => other.query(`DROP SEQUENCE IF EXISTS ${ATTEMPTS_SEQ}`),
      () => other.end(),
      () => teardownTestDb(),
      reportSessionErrors,
    ]));
  });

  beforeEach(async () => { await truncateAllTables(); });

  afterEach(async () => {
    const pending = releases.reverse();
    releases = [];
    throwCleanupErrors('afterEach', await attemptAll([
      ...pending,
      () => {
        for (const [key, value] of Object.entries(incoming)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      },
      () => closePool(),
      // Nothing a case opened may outlive it: no session of the pool under test
      // or of a holder (and so no lock or lease of theirs) is left on the server.
      async () => {
        const drained = await waitForDatabaseCondition(async () => {
          const { rows } = await other.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND application_name IN ($1, 'reset-fence-holder')`, [POOL_APP]);
          return rows[0]!.n === 0;
        });
        if (!drained) throw new Error('a session of this case survived its teardown');
      },
      reportSessionErrors,
    ]));
  });

  it('(a) a reset spanning the abort does not return normally, and the next test\'s fixtures survive', async () => {
    const pool = await poolUnderTest();
    const holder = await session();
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE users IN ACCESS SHARE MODE');

    const stale = new AbortController();
    const fresh = new AbortController();
    // The abandoned hook: its reset is in flight, its next step would seed a fixture.
    const abandoned = observe(runAsResetOwner(stale.signal, async () => {
      await truncateAllTables();
      await insertUser(pool, 'cascade_a');
    }));
    let stalePid = 0;
    await waitWhilePending(abandoned, 'the stale reset waiting on the holder', async () => {
      [stalePid = 0] = await poolBackendsBlockedBy([holder.processID!]);
      return stalePid !== 0;
    });
    stale.abort(new Error('Hook timed out'));

    // The next test seeds the same fixture after its own reset. In THIS lock
    // setup its reset queues behind the stale one (it waits on a table the
    // stale reset already holds, or on the holder); established, not assumed:
    const next = observe(runAsResetOwner(fresh.signal, async () => {
      await truncateAllTables();
      await insertUser(pool, 'cascade_a');
    }));
    await waitWhilePending(next, 'the next reset queued behind the stale reset or the holder', async () =>
      (await poolBackendsBlockedBy([holder.processID!, stalePid])).some((pid) => pid !== stalePid));
    await holder.query('COMMIT');

    const [staleOutcome, nextOutcome] = await Promise.all([abandoned, next]);
    expect(nextOutcome).toEqual({ ok: true });
    expect(staleOutcome).toMatchObject({ ok: false, error: expect.any(AbandonedResetError) });
    expect(await usernames()).toEqual(['cascade_a']);
  });

  it('(b) a reset still waiting for the only pool lease at the abort never truncates, and the lease returns', async () => {
    const pool = await poolUnderTest({ PG_POOL_MAX: '1' });
    const lease = holdLease(await pool.connect());
    let leased = true;
    const returnLease = () => { if (leased) { leased = false; lease.release(); } };
    release(returnLease);
    const dispatches = countTruncateDispatches();

    const owner = new AbortController();
    const reset = observe(runAsResetOwner(owner.signal, () => truncateAllTables()));
    await waitWhilePending(reset, 'the reset waiting for the only lease', async () => pool.waitingCount === 1);
    owner.abort(new Error('Hook timed out'));
    await insertUser(other, 'next_test_fixture'); // the next test, through another connection
    returnLease();

    expect(await reset).toMatchObject({ ok: false, error: expect.any(AbandonedResetError) });
    expect(dispatches.count).toBe(0);
    expect(await usernames()).toEqual(['next_test_fixture']);
    expect({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount })
      .toEqual({ total: 1, idle: 1, waiting: 0 });
    await expect(pool.query('SELECT 1 AS ok')).resolves.toMatchObject({ rows: [{ ok: 1 }] });
  });

  it.each(['40P01', '55P03'])('(c) abort during the %s backoff: no second dispatch, and the error keeps that SQLSTATE', async (code) => {
    await poolUnderTest();
    await armTruncateFailure(code, 1);
    const dispatches = countTruncateDispatches();
    const owner = new AbortController();
    abortWhenBackoffStarts(owner);

    const outcome = await observe(runAsResetOwner(owner.signal, () => truncateAllTables()));
    expect(outcome).toMatchObject({ ok: false, error: expect.any(AbandonedResetError) });
    expect(outcome.ok ? undefined : (outcome.error as Error).cause).toMatchObject({ code });
    expect(dispatches.count).toBe(1);
    expect(await armed()).toBe(1); // nothing truncated it: no attempt after the injected failure ran
  });

  it.each(['40P01', '55P03'])('(c) a reset nobody abandoned retries %s once and then succeeds', async (code) => {
    await poolUnderTest();
    await armTruncateFailure(code, 1);
    const dispatches = countTruncateDispatches();

    expect(await observe(runAsResetOwner(new AbortController().signal, () => truncateAllTables())))
      .toEqual({ ok: true });
    expect(dispatches.count).toBe(2);
    expect(await armed()).toBe(0);
  });

  it('(c) a non-retryable SQLSTATE fails at once, after a single dispatch', async () => {
    await poolUnderTest();
    await armTruncateFailure('22012', 1);
    const dispatches = countTruncateDispatches();

    expect(await observe(runAsResetOwner(new AbortController().signal, () => truncateAllTables())))
      .toMatchObject({ ok: false, error: { code: '22012' } });
    expect(dispatches.count).toBe(1);
  });

  it('(c2) a blocked reset nobody abandoned is not mistaken for success: 55P03 after five dispatches', async () => {
    await poolUnderTest({ PGOPTIONS: '-c lock_timeout=200' });
    const holder = await session();
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE users IN ACCESS SHARE MODE');
    const dispatches = countTruncateDispatches();

    expect(await observe(runAsResetOwner(new AbortController().signal, () => truncateAllTables())))
      .toMatchObject({ ok: false, error: { code: '55P03' } });
    expect(dispatches.count).toBe(5);
  });

  it('(d) a reset that starts after its test was aborted is runner-owned cleanup: it truncates and returns', async () => {
    await insertUser(other, 'left_by_the_timed_out_test');
    const owner = new AbortController();
    owner.abort(new Error('Hook timed out'));

    expect(await observe(runAsResetOwner(owner.signal, () => truncateAllTables()))).toEqual({ ok: true });
    expect(await usernames()).toEqual([]);
  });

  it('(e) a leased connection lost during the reset rejects the reset, escapes nothing, and the pool recovers', async () => {
    const pool = await poolUnderTest({ PG_POOL_MAX: '1' });
    const holder = await session();
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE users IN ACCESS SHARE MODE');
    const query = vi.spyOn(pg.Client.prototype, 'query');
    release(() => query.mockRestore());
    // Anything the lost connection raises outside the reset's own promise.
    const escaped: unknown[] = [];
    const onEscape = (error: unknown) => { escaped.push(error); };
    process.on('uncaughtException', onEscape);
    process.on('unhandledRejection', onEscape);
    release(() => {
      process.off('uncaughtException', onEscape);
      process.off('unhandledRejection', onEscape);
    });

    const reset = observe(runAsResetOwner(new AbortController().signal, () => truncateAllTables()));
    let resetPid = 0;
    await waitWhilePending(reset, 'the reset waiting on the holder', async () => {
      [resetPid = 0] = await poolBackendsBlockedBy([holder.processID!]);
      return resetPid !== 0;
    });
    // Without client_connection_check_interval the orphaned server backend
    // keeps waiting on the lock; end it with the case, before the holder.
    release(() => other.query('SELECT pg_terminate_backend($1)', [resetPid]));

    // Lose the leased connection mid-statement: its socket goes away, as on a
    // network failure (no server error message precedes it).
    const leased = query.mock.contexts[query.mock.calls.findIndex(([text]) =>
      typeof text === 'string' && text.includes("EXECUTE 'TRUNCATE TABLE '"))] as unknown as
      { connection: { stream: { destroy(): void } } };
    leased.connection.stream.destroy();

    const outcome = await reset;
    // A listener-less 'error' is thrown from the socket's close handler; let
    // any such event, or an unhandled rejection, surface before looking.
    for (let turn = 0; turn < 5; turn++) await new Promise((r) => setImmediate(r));
    expect(outcome).toMatchObject({ ok: false, error: { message: 'Connection terminated unexpectedly' } });
    expect(escaped).toEqual([]);
    // The dead client was retired, not returned to the pool; the slot serves again.
    expect({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount })
      .toEqual({ total: 0, idle: 0, waiting: 0 });
    await expect(pool.query('SELECT 1 AS ok')).resolves.toMatchObject({ rows: [{ ok: 1 }] });
  });
});
