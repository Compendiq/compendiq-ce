import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg, { type PoolClient } from 'pg';
import { runMigrations, getPool, closePool, checkConnection } from './core/db/postgres.js';

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'core', 'db', 'migrations');

/** The name Postgres gave 054's inline column CHECK, which every widener rewrites. */
const USECASE_CHECK = 'llm_usecase_assignments_usecase_check';

let initialized = false;
let _dbAvailable: boolean | null = null;

/**
 * Check whether the test PostgreSQL instance is reachable.
 * Result is cached after the first probe.
 */
export async function isDbAvailable(): Promise<boolean> {
  if (_dbAvailable !== null) return _dbAvailable;
  _dbAvailable = await checkConnection();
  return _dbAvailable;
}

/**
 * Wait for observed database state, not a fixed number of cheap SELECTs.
 * Concurrent durable writes can take longer than those SELECTs under CI load.
 * Keep this within the unchanged 30-second test budget and return false so
 * callers can release their held locks before asserting a missing barrier.
 */
export async function waitForDatabaseCondition(condition: () => Promise<boolean>): Promise<boolean> {
  const deadline = performance.now() + 10_000;
  do {
    if (await condition()) return true;
    await delay(25);
  } while (performance.now() < deadline);
  return false;
}

/**
 * Wait for `condition` while `operation` is still running (#2056 fence tests).
 * The first of two events decides the wait: the operation settling, or the
 * one deadline that bounds the whole wait. Each records itself at the moment
 * it happens, only if the other has not; after every await the wait decides
 * from that record, and it is checked again immediately before each probe
 * starts, with no await in between:
 *  - operation first: the wait fails with the operation's own outcome as
 *    `cause`, even while a probe is still in flight, and no further probe
 *    starts — also not the first one, for an operation that had already
 *    settled when the wait began;
 *  - deadline first: the wait fails as not observed in time, also while a
 *    probe never answers, and no further probe starts;
 *  - a probe already started stays observed, so its later answer or
 *    rejection neither counts nor goes unhandled.
 * While neither has happened, a probe that answers true ends the wait, and
 * a probe that rejects fails it with the probe's error.
 */
export async function waitWhilePending(
  operation: Promise<unknown>,
  what: string,
  condition: () => Promise<boolean>,
  { boundMs = 10_000, intervalMs = 25 }: { boundMs?: number; intervalMs?: number } = {},
): Promise<void> {
  type First = { ended: { value: unknown } | { error: unknown } } | 'deadline';
  let first: First | undefined;
  let decide!: () => void;
  const decided = new Promise<void>((resolve) => { decide = resolve; });
  const record = (event: First) => {
    first ??= event;
    decide();
  };
  void operation.then(
    (value) => record({ ended: { value } }),
    (error: unknown) => record({ ended: { error } }),
  );
  const timers: NodeJS.Timeout[] = [];
  timers.push(setTimeout(() => record('deadline'), boundMs));
  const failure = (event: First): Error => {
    if (event === 'deadline') return new Error(`expected ${what}: not observed within ${boundMs} ms`);
    const outcome = event.ended;
    return new Error(`expected ${what}, but the operation ended first (${'error' in outcome ? 'rejected' : 'returned normally'})`,
      { cause: 'error' in outcome ? outcome.error : outcome.value });
  };
  // Read through a call: `first` is set by callbacks between awaits.
  const recorded = (): First | undefined => first;
  try {
    for (;;) {
      // One macrotask turn, so an operation that has already settled is
      // recorded; raced with the record, so a deadline or an operation
      // during the turn ends the wait at once.
      await Promise.race([decided, new Promise<void>((resolve) => setImmediate(resolve))]);
      const beforeProbe = recorded();
      if (beforeProbe !== undefined) throw failure(beforeProbe);
      // No await between that check and the probe.
      const probe = (async () => condition())().then(
        (met) => ({ met }),
        (probeError: unknown) => ({ probeError }),
      );
      const answered = await Promise.race([decided, probe]);
      const afterProbe = recorded();
      if (afterProbe !== undefined) throw failure(afterProbe);
      // `decided` resolves only through record(), which is handled above, so
      // the probe answered.
      const probed = answered as Awaited<typeof probe>;
      if ('probeError' in probed) throw probed.probeError;
      if (probed.met) return;
      await Promise.race([decided, new Promise<void>((resolve) => { timers.push(setTimeout(resolve, intervalMs)); })]);
      const afterPause = recorded();
      if (afterPause !== undefined) throw failure(afterPause);
    }
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
}

/**
 * Every migration that (re)writes `llm_usecase_assignments_usecase_check`,
 * oldest first. DISCOVERED, never listed: the CHECK is 054's inline column
 * constraint, so changing the admitted set means dropping and re-adding the
 * WHOLE list (090 `rerank`, 093 `image_embedding`, 097 `inline_completion`,
 * 115 `image_analysis`, 118 which NARROWS it back by retiring
 * `image_embedding`, and whatever comes next).
 *
 * Exported because `054_llm_providers.test.ts` replays every writer in order
 * to repair the schema its pre-054 simulation destroys: replaying only the one
 * that happened to be current when that file was written would leave the
 * constraint out of step with the schema in either direction. One definition
 * of "which migrations write it" is enough.
 */
export function usecaseCheckMigrations(): string[] {
  return fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .filter((f) => fs.readFileSync(path.join(migrationsDir, f), 'utf8').includes(USECASE_CHECK))
    .sort();
}

const DEFINES_FUNCTION = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([a-z_][a-z0-9_]*)\s*\(/gi;

/**
 * Migrations NEWER than `replayed` that redefine one of the SQL functions
 * `replayed` defines, oldest first (#2053). Replaying a migration reinstalls
 * its own body of every function it defines, and `_migrations` still lists
 * the later rewriter as applied (138 rewrote 136's `ai_policy_apply_label`),
 * so neither the runner nor `setupTestDb` brings the newer body back: product
 * SQL in every later file of the worker then runs the older one. A file that
 * replays a migration replays these after it before handing the database on.
 * DISCOVERED like `usecaseCheckMigrations()`, so the next rewriter is covered
 * without editing a test.
 */
export function laterFunctionRedefinitions(replayed: string): string[] {
  const defined = new Set(
    [...fs.readFileSync(path.join(migrationsDir, replayed), 'utf8').matchAll(DEFINES_FUNCTION)]
      .map((m) => m[1]!.toLowerCase()),
  );
  return fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql') && f > replayed)
    .filter((f) => [...fs.readFileSync(path.join(migrationsDir, f), 'utf8').matchAll(DEFINES_FUNCTION)]
      .some((m) => defined.has(m[1]!.toLowerCase())))
    .sort();
}

/**
 * Restore `llm_usecase_assignments`' use-case CHECK to the NEWEST writer's
 * list.
 *
 * The CHECK is 054's inline column constraint, so every migration that changes
 * the admitted set drops and re-adds the WHOLE list (090 `rerank`, 093
 * `image_embedding`, 097 `inline_completion`, 115 `image_analysis`, 118 which
 * narrows `image_embedding` back out). Files on one worker database share it,
 * `truncateAllTables` cannot undo DDL, and `runMigrations` will not repair it
 * because `_migrations` still lists every writer as applied. So a file that
 * recreates the table from an older DDL, or replays a subset of the writers,
 * or is interrupted between its own narrowing and its own repair, leaves the
 * constraint out of step with the schema — and the next file to assign a use
 * case the stale list refuses fails for a reason that has nothing to do with
 * it (#1104 was the first victim). The list is read from the migration rather
 * than duplicated here, so the next writer is covered without editing this
 * file.
 *
 * Exported as well as called from `setupTestDb`, so the file that inflicts a
 * stale list can also repair it before handing the database on
 * (`097_inline_completion.test.ts` replays 097's DDL in its `beforeEach`).
 */
export async function restoreUsecaseCheck(): Promise<void> {
  const newest = usecaseCheckMigrations().pop();
  if (!newest) return;
  const listed = /CHECK\s*\(\s*usecase\s+IN\s*\(([^)]*)\)/i.exec(
    fs.readFileSync(path.join(migrationsDir, newest), 'utf8'),
  );
  if (!listed) return;
  const names = [...listed[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  const pool = getPool();
  const present = await pool.query<{ exists: string | null }>(
    `SELECT to_regclass('public.llm_usecase_assignments') AS exists`,
  );
  if (!present.rows[0]?.exists) return;
  const { rows } = await pool.query<{ def: string }>(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conname = '${USECASE_CHECK}'`,
  );
  if (rows[0] && names.every((n) => rows[0]!.def.includes(`'${n}'`))) return;
  // A row naming a use case the narrow list refuses would abort the ADD, and
  // content is not what this repairs — every file seeds its own.
  await pool.query('TRUNCATE TABLE llm_usecase_assignments');
  await pool.query(
    `ALTER TABLE llm_usecase_assignments DROP CONSTRAINT IF EXISTS ${USECASE_CHECK}`,
  );
  await pool.query(
    `ALTER TABLE llm_usecase_assignments ADD CONSTRAINT ${USECASE_CHECK}
       CHECK (usecase IN (${names.map((n) => `'${n}'`).join(', ')}))`,
  );
}

export async function setupTestDb(): Promise<void> {
  if (!initialized) {
    await runMigrations();
    initialized = true;
  }
  await restoreUsecaseCheck();
}

const DEADLOCK = '40P01';
const LOCK_NOT_AVAILABLE = '55P03';

/** The test (hooks included) that owns each reset; see `runAsResetOwner`. */
const resetOwners = new AsyncLocalStorage<AbortSignal>();

/**
 * Run `fn` — one test with its hooks; `test-setup.ts` wires this once through
 * `aroundEach` — as the owner of every `truncateAllTables()` it starts. The
 * signal is Vitest's per-test `context.signal`, which Vitest aborts when that
 * test's hook or body times out (or the run is cancelled) and then moves on
 * while the abandoned code keeps running (#2056).
 */
export function runAsResetOwner<T>(signal: AbortSignal, fn: () => T): T {
  return resetOwners.run(signal, fn);
}

/**
 * A reset whose owning test Vitest abandoned while the reset was in progress.
 * Thrown instead of returning, so the abandoned caller does not take its next
 * step (typically seeding fixtures). `cause` is the statement's error when
 * there was one, or the retryable error (40P01/55P03) whose backoff the
 * abandonment interrupted.
 */
export class AbandonedResetError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('truncateAllTables(): its test was abandoned while this reset ran; the caller must not continue', options);
    this.name = 'AbandonedResetError';
  }
}

/**
 * Lease-lifetime error handling for an explicitly checked-out client. pg-pool
 * removes its idle 'error' listener at checkout, and only pool.query()
 * installs one for its own call; a connection lost while the client is leased
 * both rejects the pending statement and emits 'error' on the client, which
 * without a listener is an uncaught exception. Call right after connect().
 * `release()` removes the listener and returns the client exactly once —
 * retired if it saw a transport error, or if the caller asks for that.
 */
export function holdLease(client: PoolClient): { release(retire?: Error | boolean): void } {
  let lost: Error | undefined;
  const onError = (err: Error) => { lost ??= err; };
  client.on('error', onError);
  return {
    release(retire) {
      client.off('error', onError);
      client.release(lost ?? retire);
    },
  };
}

/**
 * Empty every public table except `_migrations` in ONE `TRUNCATE` statement.
 * Sequences are deliberately NOT restarted: ids climb across the files that
 * share a worker database, and tests rely on that.
 *
 * One statement, not one `TRUNCATE … CASCADE` per table: each per-table
 * CASCADE re-walked the FK graph and re-truncated every referencing table
 * (`users` and `pages` fan out to most of the schema), which made this helper
 * 2–4× slower than the single statement. It runs in every DB-backed
 * `beforeEach`, under the 30-second hook budget (`vitest.config.ts`), so that
 * extra work is what a slow runner pays first.
 */
export async function truncateAllTables(): Promise<void> {
  const pool = getPool();
  const sql = `
    DO $$ DECLARE
      tables TEXT;
    BEGIN
      SELECT string_agg(quote_ident(tablename), ', ') INTO tables
        FROM pg_tables WHERE schemaname = 'public' AND tablename != '_migrations';
      IF tables IS NOT NULL THEN
        EXECUTE 'TRUNCATE TABLE ' || tables || ' CASCADE';
      END IF;
      -- Restore mandatory singleton state exactly as a freshly migrated DB has
      -- it. Ordinary users/content remain empty; creation remains disabled.
      IF to_regclass('public.page_baseline_feature_state') IS NOT NULL THEN
        INSERT INTO page_baseline_feature_state (singleton, creation_enabled) VALUES (TRUE, FALSE);
      END IF;
      IF to_regclass('public.page_baseline_capacity') IS NOT NULL THEN
        INSERT INTO page_baseline_capacity (singleton, reserved_bytes) VALUES (TRUE, 0);
      END IF;
      -- #1881: enforcement disabled, no actor. The legacy-client observer is
      -- treated as two days old so the one-lifetime blind window a FRESH
      -- install shows (legacy_client_window_open) does not fire for every
      -- test; window tests set observing_since explicitly.
      IF to_regclass('public.ai_policy_activation_state') IS NOT NULL THEN
        INSERT INTO ai_policy_activation_state (singleton, enabled, observing_since)
        VALUES (TRUE, FALSE, NOW() - interval '2 days');
      END IF;
    END $$;
  `;
  // Parallel files on one worker DB are gone, but a leftover collab persist
  // (or another pooled client in THIS file) can still deadlock TRUNCATE.
  //
  // #2056 — what the fence is, and is not. The owning test is captured
  // before the first await. The fence is a dispatch-time check (below, after
  // each lease and before each retry's statement) plus a post-completion
  // check, on THIS reset only:
  //  - it never sends or re-sends the TRUNCATE after the owner was aborted,
  //    and never returns normally once the owner was aborted mid-reset;
  //  - it does not cancel a statement already submitted (that one runs to
  //    completion in PostgreSQL), does not order transactions across
  //    sockets, and does not contain abandoned work anywhere else in a hook;
  //  - a reset that BEGINS after the abort — runner-owned afterEach cleanup,
  //    a late continuation that cannot be told apart from it, every reset of
  //    a retried attempt (Vitest reuses the aborted signal) — is not fenced
  //    and runs exactly as it always did: the fence does not block
  //    runner-owned cleanup.
  const owner = resetOwners.getStore();
  const fence = owner && !owner.aborted ? owner : undefined;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 25 * attempt));
    let client: PoolClient;
    try {
      client = await pool.connect();
    } catch (err) {
      throw fence?.aborted ? new AbandonedResetError({ cause: err }) : err;
    }
    // Held for the whole lease: a lost connection must not surface as an
    // uncaught 'error' on top of the rejected statement (see holdLease).
    const lease = holdLease(client);
    let abandonedBeforeDispatch = false;
    let failed: unknown;
    try {
      // Dispatch-time check: nothing is awaited between it and client.query(),
      // which hands the statement to an idle client's socket synchronously. A
      // reset abandoned while it waited for this lease, or during the backoff
      // above, therefore never sends its TRUNCATE.
      if (fence?.aborted) abandonedBeforeDispatch = true;
      else await client.query(sql);
    } catch (err) {
      failed = err;
    } finally {
      // A server error leaves the connection usable; anything else retires it.
      lease.release(failed instanceof Error && !(failed instanceof pg.DatabaseError) ? failed : undefined);
    }
    if (abandonedBeforeDispatch) throw new AbandonedResetError({ cause: lastErr });
    // Post-completion check. The statement may already have emptied the
    // tables; whether that happened before or after another session's work
    // depends on PostgreSQL's lock queue, not on this check. What the check
    // guarantees is only that the abandoned caller does not take its next step.
    if (fence?.aborted) throw new AbandonedResetError({ cause: failed });
    if (failed === undefined) return;
    lastErr = failed;
    const code = failed instanceof pg.DatabaseError ? failed.code : undefined;
    if (code !== DEADLOCK && code !== LOCK_NOT_AVAILABLE) throw failed;
  }
  throw lastErr;
}

/**
 * Register a `page_writer_runtimes` fixture at BOTH protocol versions this
 * build enforces (`enforcement_version` #276, `ai_policy_enforcement_version`
 * #1881), active unless told otherwise. Returns the runtime id.
 *
 * `legacy: true` is a pre-#1881 binary: `ai_policy_enforcement_version = 0`
 * (it enforces the protected-writer protocol, version 1, but not the article
 * AI policy protocol). Migration 151 refuses such a row while enforcement is
 * enabled or any restricted page exists, and refuses every tightening while
 * one is active — ask for it only in tests of that door; everywhere else a
 * default fixture keeps the test's own policy writes admissible.
 */
export async function insertTestRuntime(opts: {
  runtimeId?: string;
  legacy?: boolean;
  fenced?: boolean;
  quiesced?: boolean;
  client?: PoolClient;
} = {}): Promise<string> {
  const runtimeId = opts.runtimeId ?? `test-runtime-${randomUUID()}`;
  const runner = opts.client ?? getPool();
  await runner.query(
    `INSERT INTO page_writer_runtimes
       (runtime_id, deployment_identity, enforcement_version, ai_policy_enforcement_version,
        quiesced_at, quiescence_ack, fenced_at, fence_reason, fence_proof)
     VALUES ($1, $2::jsonb, 1, $3,
             CASE WHEN $4::boolean THEN NOW() END,
             CASE WHEN $4::boolean THEN gen_random_uuid() END,
             CASE WHEN $5::boolean THEN NOW() END,
             CASE WHEN $5::boolean THEN 'Test fixture: verified terminated writer' END,
             CASE WHEN $5::boolean THEN '{"kind":"verified_local_termination"}'::jsonb END)
     ON CONFLICT (runtime_id) DO NOTHING`,
    [
      runtimeId,
      JSON.stringify({ host: 'test-fixture', pid: process.pid, startedAt: new Date().toISOString() }),
      opts.legacy ? 0 : 1,
      opts.quiesced === true,
      opts.fenced === true,
    ],
  );
  return runtimeId;
}

/**
 * An ACTIVE pre-#1881 runtime that registered before migration 151 installed
 * the binary door — the upgrade case and the only way such a row can coexist
 * with the switch on or with stored restrictions. Inserted with the
 * registration guard disabled inside one transaction that always ends
 * (rollback on failure), so a failing fixture cannot leave the table's
 * ACCESS EXCLUSIVE lock behind for later tests.
 */
export async function insertPreexistingLegacyRuntime(): Promise<string> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE page_writer_runtimes DISABLE TRIGGER guard_ai_policy_runtime_registration');
    const runtimeId = await insertTestRuntime({ legacy: true, client });
    await client.query('ALTER TABLE page_writer_runtimes ENABLE TRIGGER guard_ai_policy_runtime_registration');
    await client.query('COMMIT');
    return runtimeId;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Fence a fixture runtime the way verified local termination would. */
export async function fenceTestRuntime(runtimeId: string): Promise<void> {
  await getPool().query(
    `UPDATE page_writer_runtimes SET fenced_at = NOW(), fence_reason = 'Test fixture: verified terminated writer',
            fence_proof = '{"kind":"verified_local_termination"}'::jsonb WHERE runtime_id = $1`,
    [runtimeId],
  );
}

export async function teardownTestDb(): Promise<void> {
  await closePool();
  initialized = false;
}
