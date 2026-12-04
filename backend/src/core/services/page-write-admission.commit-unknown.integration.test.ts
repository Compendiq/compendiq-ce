/**
 * #2035 — a collaborative Save whose remote phase failed after dispatch.
 * #2132 — a collaborative Save whose owner stopped renewing its dispatch lease.
 *
 * The durable state of a page's own commit, the three latches that raise it
 * while the marker is missing, the owner's marker procedure, and the dispatch
 * lease with its renewer and its durable, serialized loss decision, against
 * real PostgreSQL and Redis. The Save route and the rooms are exercised in
 * `routes/knowledge/pages-collab-commit-unknown.test.ts`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { type AddressInfo, createConnection, createServer, type Socket } from 'node:net';
import pg, { type PoolClient, type QueryResult } from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import type { WebSocket } from 'ws';
import { createClient, type RedisClientType } from 'redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  insertTestRuntime,
  isDbAvailable,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
  waitForDatabaseCondition,
} from '../../test-db-helper.js';
import { isRedisAvailable } from '../../test-redis-helper.js';
import { withPostgresWireFault, type HeldPostgresStatement } from '../../test-pg-wire-fault.js';
import { PAGE_LIFECYCLE_LOCK_KEY } from '../db/advisory-locks.js';
import { getPool, query } from '../db/postgres.js';
import { logger } from '../utils/logger.js';
import { collabDocChannel, createCollabRuntime } from './collab-room-service.js';
import { getRedisClient, setRedisClient } from './redis-cache.js';
import {
  _collabCommitLeaseRenewalsForTest,
  _collabCommitLeaseRenewalStatementForTest,
  _resetCollabCommitUnknownForTest,
  admitPageRuntime,
  collabCommitLeaseRenewDeadlineMs,
  collabCommitLeaseRenewMs,
  collabCommitLeaseTtlMs,
  collabCommitUnknownKey,
  completePageWriteIntent,
  declareCollabCommitUnknown,
  fencePageWriterRuntime,
  getPageWriterRuntimeId,
  isCollabCommitUnknown,
  lockPageLifecycle,
  pageWriteIntentHoldsDrain,
  processCollabCommitLatches,
  readCollabCommitState,
  reconcilePageWriteIntent,
  registerPageWriteIntentReconciler,
  reservePageWriteIntent,
  runPageWriteIntentEffect,
  withCollabCommitKnown,
  withPageLifecycleRead,
  withPageWriteTransaction,
  type CollabCommitLatches,
  type CollabCommitRoomLatch,
  type CollabCommitState,
  type CollabCommitUnknownError,
  type PageWriteIntent,
  type PageWriteIntentPhase,
} from './page-write-admission.js';
import type * as AdmissionModule from './page-write-admission.js';
import type * as CollabModule from './collab-room-service.js';
import type * as PersistModule from './collab-persistence.js';
import type * as PostgresModule from '../db/postgres.js';
import type * as LoggerModule from '../utils/logger.js';

const canRun = await isDbAvailable() && await isRedisAvailable();

type CommitKind = 'collab.commit.confluence' | 'collab.commit.confluence.media';

let redis: RedisClientType;
let previousRedis: RedisClientType | null;
let sequence = 0;

async function insertUser(): Promise<string> {
  sequence += 1;
  const result = await query<{ id: string }>(
    `INSERT INTO users (username, email, password_hash, role)
     VALUES ($1, $2, 'x', 'user') RETURNING id`,
    [`commit-unknown-${sequence}`, `commit-unknown-${sequence}@test.invalid`],
  );
  return result.rows[0]!.id;
}

async function insertPage(): Promise<number> {
  sequence += 1;
  const result = await query<{ id: number }>(
    `INSERT INTO pages
       (confluence_id, title, body_html, body_storage, body_text, version, source, visibility)
     VALUES ($1, 'Commit state', '<p>body</p>', '<p>body</p>', 'body', 4, 'confluence', 'shared')
     RETURNING id`,
    [`cf-commit-unknown-${sequence}`],
  );
  return result.rows[0]!.id;
}

async function reserveCommit(
  pageId: number,
  actorId: string,
  kind: CommitKind = 'collab.commit.confluence',
): Promise<PageWriteIntent> {
  return reservePageWriteIntent({
    pageIds: [pageId],
    kind,
    actorId,
    effect: {
      effectClass: 'remote',
      pageId,
      confluenceId: `cf-${pageId}`,
      expectedRemoteVersion: '4',
      intendedStateDigest: 'a'.repeat(64),
      ...(kind === 'collab.commit.confluence.media'
        ? { images: [{ filename: 'pasted.png', mimeType: 'image/png', size: 4, contentSha256: 'b'.repeat(64) }] }
        : {}),
    },
  });
}

/** The Save's publishing phase starts and fails: pending, dispatched, no terminal result. */
async function failAfterDispatch(intent: PageWriteIntent): Promise<void> {
  await expect(runPageWriteIntentEffect(
    intent,
    { kind: 'remote', completesRemoteWork: true },
    async () => { throw new Error('connection reset after the request was sent'); },
  )).rejects.toThrow('connection reset after the request was sent');
}

async function dispatchedCommit(kind: CommitKind = 'collab.commit.confluence'): Promise<{
  pageId: number;
  intent: PageWriteIntent;
}> {
  const pageId = await insertPage();
  const intent = await reserveCommit(pageId, await insertUser(), kind);
  await failAfterDispatch(intent);
  return { pageId, intent };
}

function durableState(pageId: number) {
  return withPageLifecycleRead(pageId, (client) => readCollabCommitState(client, pageId));
}

async function intentRow(intentId: string) {
  const result = await query<{
    status: string;
    marker: Date | null;
    settled_at: Date | null;
    remote_terminal_result: unknown;
    effect_finished_at: Date | null;
  }>(
    `SELECT status, remote_effect_failed_at AS marker, settled_at, remote_terminal_result, effect_finished_at
       FROM page_write_intents WHERE id = $1`,
    [intentId],
  );
  return result.rows[0]!;
}

/** What a fence of a process with these latches decides for the page. */
async function effectiveState(
  pageId: number,
  room: CollabCommitRoomLatch = { unknownCommitIntentId: null },
  latches?: CollabCommitLatches,
): Promise<'known' | 'unknown'> {
  try {
    await withCollabCommitKnown(pageId, room, (assertKnown) => withPageLifecycleRead(pageId, assertKnown), latches);
    return 'known';
  } catch (error) {
    if (isCollabCommitUnknown(error)) return 'unknown';
    throw error;
  }
}

/** Another process: it does not see this process's set. `sharedLatch` is what its Redis read answers. */
function anotherProcess(
  sharedLatch: CollabCommitLatches['sharedLatchNames'] = processCollabCommitLatches.sharedLatchNames,
): CollabCommitLatches {
  return { locallyUnknown: () => false, sharedLatchNames: sharedLatch };
}

/** The intents the page's Redis latch names, read from Redis itself. */
async function latchMembers(pageId: number): Promise<string[]> {
  return (await redis.sMembers(collabCommitUnknownKey(pageId))).sort();
}

async function settleBySql(intentId: string, status = 'reconciled_not_applied'): Promise<void> {
  await query(
    `UPDATE page_write_intents
        SET status = $2, settled_at = NOW(), settlement_reason = 'test settlement', settlement_proof = '{}'::jsonb
      WHERE id = $1`,
    [intentId, status],
  );
}

interface RedisRelay {
  url: string;
  /** Commands that leave the client are kept here and reach Redis only on `release`. */
  hold: () => void;
  release: () => void;
  /**
   * Every connection is cut and the port stops listening until `comeUp`, so a
   * reconnect is refused and the client keeps what it has queued.
   */
  goDown: () => Promise<void>;
  comeUp: () => Promise<void>;
}

/** A TCP relay in front of the real Redis that can stall or cut a client's connection. */
async function redisRelay(): Promise<RedisRelay> {
  const target = new URL(process.env.REDIS_URL!);
  const pairs = new Set<{ downstream: Socket; upstream: Socket; held: Buffer[] }>();
  let holding = false;
  const server = createServer((downstream) => {
    const upstream = createConnection({ host: target.hostname, port: Number(target.port || 6379) });
    const pair = { downstream, upstream, held: [] as Buffer[] };
    pairs.add(pair);
    const drop = (): void => {
      pairs.delete(pair);
      downstream.destroy();
      upstream.destroy();
    };
    downstream.on('data', (chunk: Buffer) => {
      if (holding) pair.held.push(chunk);
      else upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => { downstream.write(chunk); });
    for (const socket of [downstream, upstream]) {
      socket.on('error', drop);
      socket.on('close', drop);
    }
  });
  const listen = (port: number): Promise<void> => new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const cutConnections = (): void => {
    for (const pair of [...pairs]) {
      pair.downstream.destroy();
      pair.upstream.destroy();
    }
  };
  const stopListening = (): Promise<void> => new Promise<void>((resolve) => {
    if (!server.listening) resolve();
    else server.close(() => resolve());
    cutConnections();
  });
  await listen(0);
  const port = (server.address() as AddressInfo).port;
  onTestFinished(stopListening);
  const url = new URL(process.env.REDIS_URL!);
  url.hostname = '127.0.0.1';
  url.port = String(port);
  return {
    url: url.toString(),
    hold: () => { holding = true; },
    release: () => {
      holding = false;
      for (const pair of pairs) {
        for (const chunk of pair.held.splice(0)) pair.upstream.write(chunk);
      }
    },
    goDown: stopListening,
    comeUp: () => listen(port),
  };
}

/** A Redis client of its own behind the relay; the suite's client is restored afterwards. */
async function relayedClient(relay: RedisRelay): Promise<RedisClientType> {
  const client = createClient({ url: relay.url }) as RedisClientType;
  client.on('error', () => undefined);
  await client.connect();
  // Registered after the relay's own cleanup, so it runs first.
  onTestFinished(async () => {
    setRedisClient(redis);
    client.destroy();
  });
  return client;
}

/**
 * Hold the intent row so the marker UPDATE cannot be recorded. Fences only
 * read that row, so they keep working. Returns the release.
 */
async function blockMarker(intentId: string): Promise<() => Promise<void>> {
  const holder = await getPool().connect();
  await holder.query('BEGIN');
  await holder.query('SELECT 1 FROM page_write_intents WHERE id = $1 FOR UPDATE', [intentId]);
  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  };
  onTestFinished(release);
  return release;
}

function shortMarkerTimings(deadlineMs: number, retryMs: number): void {
  vi.stubEnv('COLLAB_COMMIT_MARKER_DEADLINE_MS', String(deadlineMs));
  vi.stubEnv('COLLAB_COMMIT_MARKER_RETRY_MS', String(retryMs));
}

/**
 * Drop the PostgreSQL answer to the COMMIT of the marker transaction only:
 * the marker commits, but neither CommandComplete nor ReadyForQuery reaches
 * the application. Every other connection passes through untouched.
 */
async function withLostMarkerCommitAcknowledgment(operation: () => Promise<void>): Promise<void> {
  const dropped = await withPostgresWireFault(
    { kind: 'lose-commit-acknowledgment', onConnectionCarrying: 'SET remote_effect_failed_at = NOW()' },
    operation,
  );
  expect(dropped).toBe(true);
}

/*
 * The dispatch lease (#2132). The helpers below read its two columns, hold one chosen statement
 * of one operation, and observe blocking, ownership and the renewer as database or process
 * state; no test waits for a fixed time.
 */

const LOSS_UPDATE = 'SET remote_effect_lease_lost_at = clock_timestamp()';
const RENEWAL_UPDATE = 'SET remote_effect_lease_expires_at = clock_timestamp()';
const MARKER_UPDATE = 'SET remote_effect_failed_at = NOW()';

/** A renewal period no test outlasts: the owner's renewer runs no attempt. */
const NO_RENEWAL_MS = 600_000;

/** An upload of a media Save: a remote phase that completes no remote work. */
const UPLOAD_PHASE: PageWriteIntentPhase<unknown> = { kind: 'remote', completesRemoteWork: false };

/** The publishing phase: its end records the receipt. */
const PUBLISH_PHASE: PageWriteIntentPhase<unknown> = {
  kind: 'remote',
  completesRemoteWork: true,
  terminalResult: () => ({ accepted: true }),
};

type BackendPid = { processID: number };
type ClientWithBackendPid = pg.Client & BackendPid;

async function insertAdmin(): Promise<string> {
  sequence += 1;
  const result = await query<{ id: string }>(
    `INSERT INTO users (username, email, password_hash, role)
     VALUES ($1, $2, 'x', 'admin') RETURNING id`,
    [`commit-unknown-admin-${sequence}`, `commit-unknown-admin-${sequence}@test.invalid`],
  );
  return result.rows[0]!.id;
}

/** A reserved commit of a page of its own: nothing has started. */
async function ownedCommit(
  kind: CommitKind = 'collab.commit.confluence',
): Promise<{ pageId: number; intent: PageWriteIntent }> {
  const pageId = await insertPage();
  const intent = await reserveCommit(pageId, await insertUser(), kind);
  return { pageId, intent };
}

/**
 * The lease timings of these tests. Stubbed before a phase starts, because the renewer reads
 * them on every call. `renewMs: NO_RENEWAL_MS` keeps the owner's renewer out of a test that
 * moves the lease by SQL.
 */
function leaseTimings({ ttlMs = 5_000, renewMs = 500, deadlineMs = 250 } = {}): void {
  vi.stubEnv('COLLAB_COMMIT_LEASE_TTL_MS', String(ttlMs));
  vi.stubEnv('COLLAB_COMMIT_LEASE_RENEW_MS', String(renewMs));
  vi.stubEnv('COLLAB_COMMIT_LEASE_RENEW_DEADLINE_MS', String(deadlineMs));
}

/** The loss decision's deadline is far away: a test that holds or races it must not meet it. */
function generousLossDecision(): void {
  vi.stubEnv('COLLAB_COMMIT_MARKER_DEADLINE_MS', '60000');
}

type RunningPhase = {
  /** `runPageWriteIntentEffect`'s own promise for the phase. */
  outcome: Promise<unknown>;
  /** The operation returns. Resolves once the phase's end (its receipt, for the publishing phase) committed. */
  finish: () => Promise<unknown>;
  /** The operation throws. Rejects with that error. */
  fail: (error: Error) => Promise<unknown>;
};

/** Runs `phase` around an operation that waits for the test; resolves once the phase started and its operation runs. */
async function startPhase(intent: PageWriteIntent, phase: PageWriteIntentPhase<unknown>): Promise<RunningPhase> {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const outcome = runPageWriteIntentEffect(intent, phase, async () => {
    entered.resolve();
    await release.promise;
    return undefined;
  });
  // The test observes the phase through `finish` and `fail`; one that ends otherwise is not unhandled.
  outcome.catch(() => undefined);
  onTestFinished(() => release.resolve());
  await Promise.race([entered.promise, outcome]);
  return {
    outcome,
    finish: () => {
      release.resolve();
      return outcome;
    },
    fail: (error) => {
      release.reject(error);
      return outcome;
    },
  };
}

type LeaseColumns = { expires: string | null; lost: string | null };

/** The two lease columns as PostgreSQL prints them, to the microsecond: equal values compare equal. */
async function leaseColumns(intentId: string): Promise<LeaseColumns> {
  const result = await query<LeaseColumns>(
    `SELECT remote_effect_lease_expires_at::text AS expires, remote_effect_lease_lost_at::text AS lost
       FROM page_write_intents WHERE id = $1`,
    [intentId],
  );
  return result.rows[0]!;
}

/** The committed lease moves behind the database clock. No renewer may run meanwhile. */
async function expireLease(intentId: string): Promise<void> {
  await query(
    "UPDATE page_write_intents SET remote_effect_lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
    [intentId],
  );
}

/** The committed lease is ahead of the database clock. */
async function leaseIsLive(intentId: string): Promise<boolean> {
  const result = await query<{ live: boolean }>(
    'SELECT remote_effect_lease_expires_at > clock_timestamp() AS live FROM page_write_intents WHERE id = $1',
    [intentId],
  );
  return result.rows[0]!.live;
}

/** The refusal a fence of another process (which has no latch of its own) raises for the page, or null when it grants. */
async function refusalOf(
  pageId: number,
  room: CollabCommitRoomLatch = { unknownCommitIntentId: null },
  latches: CollabCommitLatches = anotherProcess(async () => false),
): Promise<CollabCommitUnknownError | null> {
  try {
    await withCollabCommitKnown(pageId, room, (assertKnown) => withPageLifecycleRead(pageId, assertKnown), latches);
    return null;
  } catch (error) {
    if (isCollabCommitUnknown(error)) return error;
    throw error;
  }
}

type LoggerSpy = { mock: { calls: ReadonlyArray<ReadonlyArray<unknown>> } };

/** The calls of a spied logger method that carry `message`. */
function logged(spy: LoggerSpy, message: string): ReadonlyArray<ReadonlyArray<unknown>> {
  return spy.mock.calls.filter((call) => call[1] === message);
}

/** The SQLSTATE of the error each call of a spied logger method carried, when it carried one. */
function sqlstates(spy: LoggerSpy): unknown[] {
  return spy.mock.calls.map((call) => {
    const fields = call[0];
    if (typeof fields !== 'object' || fields === null || !('err' in fields)) return undefined;
    const err = fields.err;
    return typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
  });
}

/**
 * `promise`, or a failure naming `what` when it did not settle within `budgetMs`. A budget, not a
 * wait: the timer fires only when the awaited event never comes, and it names that event.
 */
async function within<T>(budgetMs: number, promise: Promise<T>, what: string): Promise<T> {
  const { promise: expiry, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(`${what}: not observed within ${budgetMs} ms`)), budgetMs);
  try {
    return await Promise.race([promise, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `waitForDatabaseCondition` gives up after 10 s. A barrier further out waits `budgetMs` in the
 * same 25 ms probe: the case's longest database interval plus 30 s. The probe is a real timer on
 * purpose: the condition is the database's own state and clock, which fake timers cannot advance.
 */
async function waitForDatabaseConditionWithin(budgetMs: number, condition: () => Promise<boolean>): Promise<boolean> {
  const deadline = performance.now() + budgetMs;
  do {
    if (await condition()) return true;
    await delay(25);
  } while (performance.now() < deadline);
  return false;
}

/** Whether the database clock passed `instant`, as PostgreSQL printed it, plus `plusMs`. */
async function databaseClockPast(instant: string, plusMs = 0): Promise<boolean> {
  const result = await query<{ past: boolean }>(
    "SELECT clock_timestamp() > $1::timestamptz + $2::integer * interval '1 millisecond' AS past",
    [instant, plusMs],
  );
  return result.rows[0]!.past;
}

type BlockedSession = { pid: number; query: string };

/** The sessions of this database that wait for a lock `holderPid` holds. */
async function sessionsBlockedBy(holderPid: number): Promise<BlockedSession[]> {
  const result = await query<BlockedSession>(
    `SELECT pid, query FROM pg_stat_activity
      WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))
      ORDER BY pid`,
    [holderPid],
  );
  return result.rows;
}

/** A pooled session for one probe. A probe that throws discards it: it may hold an aborted transaction. */
async function withProbe<T>(probe: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  let failure: Error | undefined;
  try {
    return await probe(client);
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
    throw error;
  } finally {
    client.release(failure);
  }
}

/** The page's lifecycle lock is free: a transaction takes it within `lockTimeout`. */
async function pageLifecycleLockFreeWithin(pageId: number, lockTimeout: string): Promise<void> {
  await withProbe(async (probe) => {
    await probe.query('BEGIN');
    await probe.query(`SET LOCAL lock_timeout = '${lockTimeout}'`);
    await lockPageLifecycle(probe, [pageId]);
    await probe.query('ROLLBACK');
  });
}

/** A session of its own on the database, outside the application's pool and its wire proxies. */
async function directClient(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  client.on('error', () => undefined);
  await client.connect();
  onTestFinished(async () => {
    await client.end().catch(() => undefined);
  });
  return client;
}

/** One statement an operation sent through the query gate, with PostgreSQL's answer once it came. */
type SentStatement = {
  client: pg.Client;
  text: string;
  values: readonly unknown[];
  rowCount?: number | null;
  rows?: readonly unknown[];
};

type HeldStatement = { pid: number; statement: SentStatement };

type QueryGate = {
  /** Runs `operation`. The gate sees only the statements that operation sends, and what it starts. */
  run: <T>(operation: () => Promise<T>) => Promise<T>;
  /** One entry per hold, in the order the statements were held. */
  holds: ReadonlyArray<{ reached: Promise<HeldStatement>; resume: () => void }>;
  /** The first hold. */
  reached: Promise<HeldStatement>;
  resume: () => void;
  /** Every statement of the operation, in send order. */
  statements: readonly SentStatement[];
  /** Removes the gate, for a test that builds another. */
  restore: () => void;
};

/**
 * The `pg.Client.prototype.query` gate of `pauseLifecycleLock` in `pages-collab-commit-unknown.test.ts`,
 * bound to one operation through an AsyncLocalStorage. `select` chooses, for each statement the
 * operation sends and from what it sent before, whether to hold it `before` it is sent or `after`
 * PostgreSQL answered it, until `resume`. At most `holdCount` statements are held; `resume` is
 * idempotent and also runs when the test ends, so nothing stays parked.
 */
function gateQueries(
  select: (statement: SentStatement, sent: readonly SentStatement[]) => 'before' | 'after' | null,
  holdCount = 1,
): QueryGate {
  const context = new AsyncLocalStorage<true>();
  const slots = Array.from({ length: holdCount }, () => ({
    reached: Promise.withResolvers<HeldStatement>(),
    resume: Promise.withResolvers<void>(),
  }));
  const statements: SentStatement[] = [];
  let heldSoFar = 0;
  const sendQuery = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
    const [text, values] = args;
    if (!context.getStore() || typeof text !== 'string') return sendQuery.apply(this, args);
    const statement: SentStatement = { client: this, text, values: Array.isArray(values) ? values : [] };
    const hold = heldSoFar < holdCount ? select(statement, statements) : null;
    statements.push(statement);
    const send = (): unknown => {
      const answer = sendQuery.apply(this, args);
      if (answer instanceof Promise) {
        void answer.then((result: QueryResult) => {
          statement.rowCount = result.rowCount;
          statement.rows = result.rows;
        }, () => undefined);
      }
      return answer;
    };
    if (hold === null) return send();
    const slot = slots[heldSoFar]!;
    heldSoFar += 1;
    const held: HeldStatement = { pid: (this as ClientWithBackendPid).processID, statement };
    if (hold === 'before') {
      slot.reached.resolve(held);
      return slot.resume.promise.then(send);
    }
    return (send() as Promise<unknown>).then(async (answer) => {
      slot.reached.resolve(held);
      await slot.resume.promise;
      return answer;
    });
  } as never);
  onTestFinished(() => {
    for (const slot of slots) slot.resume.resolve();
  });
  const holds = slots.map((slot) => ({ reached: slot.reached.promise, resume: () => slot.resume.resolve() }));
  return {
    run: (operation) => context.run(true, operation),
    holds,
    reached: holds[0]!.reached,
    resume: holds[0]!.resume,
    statements,
    restore: () => spy.mockRestore(),
  };
}

type ReaderRow = { unknown: boolean; lease_expired: boolean };

/** What each fenced read of the operation answered, in order, as the reader's own columns say it. */
function readerAnswers(statements: readonly SentStatement[]): Array<CollabCommitState['state']> {
  return statements
    .filter((statement) => statement.text.includes('lease_expired') && statement.rows !== undefined)
    .map((statement) => {
      const row = statement.rows![0] as ReaderRow | undefined;
      if (!row) return 'none';
      if (row.unknown) return 'unknown';
      return row.lease_expired ? 'lease_expired' : 'in_flight';
    });
}

/** Whether a transaction of the operation read the fenced state and then rolled back without effect. */
function fencedReadRolledBack(sent: readonly SentStatement[]): boolean {
  const reading = new Set<pg.Client>();
  for (const statement of sent) {
    if (statement.text.startsWith('BEGIN')) reading.delete(statement.client);
    else if (statement.text.includes('lease_expired')) reading.add(statement.client);
    else if (statement.text === 'ROLLBACK' && reading.has(statement.client)) return true;
  }
  return false;
}

type LeaseSample = { phase: string; leaseUs: bigint; clockUs: bigint };

/**
 * Reads the lease and `clock_timestamp()` in one statement every `everyMs`, and what another
 * process reads for the page at each sample. Every lease write sets `clock_timestamp() + T`, so a
 * value minus T is the statement time of the write that produced it. For consecutive distinct
 * values v < v', continuity needs v' - T < v: the write behind v', and every unsampled write
 * before it, ran before v expired. Every sample must also show the lease ahead of the clock. The
 * statement-time sampler is no proof of commit-time continuity; the other process's reads are.
 * The first violation stays in `failure()`.
 */
function leaseSampler(options: { pageId: number; intentId: string; ttlMs: number; everyMs: number }) {
  const ttlUs = BigInt(options.ttlMs) * 1000n;
  const samples: LeaseSample[] = [];
  let phase = 'start';
  let stopped = false;
  let failure: string | undefined;
  let previous: bigint | undefined;

  const sampleOnce = async (): Promise<void> => {
    const row = (await query<{ lease_us: string; clock_us: string }>(
      `SELECT round(extract(epoch FROM remote_effect_lease_expires_at) * 1000000)::bigint::text AS lease_us,
              round(extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text AS clock_us
         FROM page_write_intents WHERE id = $1`,
      [options.intentId],
    )).rows[0]!;
    const sample: LeaseSample = { phase, leaseUs: BigInt(row.lease_us), clockUs: BigInt(row.clock_us) };
    samples.push(sample);
    if (sample.leaseUs <= sample.clockUs) failure ??= `${phase}: the lease is not ahead of the database clock`;
    if (previous !== undefined && sample.leaseUs !== previous) {
      if (sample.leaseUs < previous) failure ??= `${phase}: the lease moved back`;
      else if (sample.leaseUs - ttlUs >= previous) failure ??= `${phase}: a lease write came after the previous lease expired`;
    }
    previous = sample.leaseUs;
    const durable = await durableState(options.pageId);
    if (durable.state !== 'in_flight') failure ??= `${phase}: another process read ${durable.state}`;
    if (await effectiveState(options.pageId, undefined, anotherProcess()) !== 'known') {
      failure ??= `${phase}: another process refused`;
    }
  };
  const sampling = (async (): Promise<void> => {
    while (!stopped && failure === undefined) {
      try {
        await sampleOnce();
      } catch (error) {
        failure ??= `${phase}: sampling failed: ${String(error)}`;
      }
      // Real time on purpose: the cadence of the sampler is a period of the database clock.
      if (!stopped && failure === undefined) await delay(options.everyMs);
    }
  })();
  return {
    label: (next: string): void => { phase = next; },
    failure: (): string | undefined => failure,
    samples: (): readonly LeaseSample[] => samples,
    stop: async (): Promise<void> => {
      stopped = true;
      await sampling;
    },
  };
}

type Replica = {
  admission: typeof AdmissionModule;
  collab: typeof CollabModule;
  persist: typeof PersistModule;
  pg: typeof PostgresModule;
  logger: typeof LoggerModule.logger;
  runtime: CollabModule.CollabRuntime;
  runtimeId: string;
};

/**
 * A second process on the same database: fresh module instances with their own runtime id,
 * pool, local admissions and gate, so a runtime this test quiesces reaches nothing else (the
 * `replica()` of `page-write-quiescence.integration.test.ts`). Call it before stubbing any
 * environment: it restores the environment.
 */
async function replica(): Promise<Replica> {
  // Constants are read at module load: set them first, restore them after.
  vi.stubEnv('COLLAB_EMPTY_ROOM_GRACE_MS', '600000');
  // Dynamic on purpose: each replica needs fresh module instances.
  vi.resetModules();
  const postgres = await import('../db/postgres.js');
  const redisCache = await import('./redis-cache.js');
  const admission = await import('./page-write-admission.js');
  const collab = await import('./collab-room-service.js');
  const persist = await import('./collab-persistence.js');
  const { logger: replicaLogger } = await import('../utils/logger.js');
  vi.resetModules();
  vi.unstubAllEnvs();
  redisCache.setRedisClient(redis);
  const runtime = await collab.createCollabRuntime(redis, `lease-replica-${randomUUID()}`);
  const created: Replica = {
    admission,
    collab,
    persist,
    pg: postgres,
    logger: replicaLogger,
    runtime,
    runtimeId: await admission.getPageWriterRuntimeId(),
  };
  onTestFinished(async () => {
    await created.runtime.close();
    await created.pg.closePool();
  });
  return created;
}

/** A socket that records what is sent to it. */
function recordingWs(): { ws: WebSocket; sent: Uint8Array[] } {
  const sent: Uint8Array[] = [];
  const ws = {
    readyState: 1,
    send(data: Uint8Array): void {
      sent.push(data);
    },
    close(): void {},
  } as unknown as WebSocket;
  return { ws, sent };
}

let collabReconcilerRegistered = false;

/** Recovery looks the kind's trusted reconciler up before it checks the fence; this one is never reached. */
function ensureCollabReconcilerRegistered(): void {
  if (collabReconcilerRegistered) return;
  registerPageWriteIntentReconciler('collab.commit.confluence', async () => {
    throw new Error('A recovery that is not fenced must not reach its reconciler');
  });
  collabReconcilerRegistered = true;
}

describe.skipIf(!canRun)('unknown collaborative commit — real PostgreSQL and Redis (#2035)', () => {
  beforeAll(async () => {
    await setupTestDb();
    previousRedis = getRedisClient();
    redis = createClient({ url: process.env.REDIS_URL }) as RedisClientType;
    await redis.connect();
    setRedisClient(redis);
  });

  beforeEach(async () => {
    await truncateAllTables();
    await withPageWriteTransaction([], async () => undefined);
  });

  afterEach(async () => {
    await _resetCollabCommitUnknownForTest();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    const leftover = await redis.keys('collab:commit-unknown:*');
    if (leftover.length > 0) await redis.del(leftover);
  });

  afterAll(async () => {
    setRedisClient(previousRedis);
    await redis.quit();
    await teardownTestDb();
  });

  describe('durable state', () => {
    it('is none unless exactly this page has a dispatched collaborative commit without a terminal result', async () => {
      const actor = await insertUser();
      const pageId = await insertPage();
      expect(await durableState(pageId)).toEqual({ state: 'none' });

      // Reserved, never dispatched.
      const reserved = await reserveCommit(pageId, actor);
      expect(await durableState(pageId)).toEqual({ state: 'none' });

      // Another page's failed commit says nothing about this page.
      const other = await dispatchedCommit();
      expect(await durableState(other.pageId)).toMatchObject({ state: 'in_flight', intentId: other.intent.id });
      expect(await durableState(pageId)).toEqual({ state: 'none' });

      // A terminal result was recorded: the outcome is known to the durable row.
      await runPageWriteIntentEffect(
        reserved,
        { kind: 'remote', completesRemoteWork: true, terminalResult: () => ({ accepted: true }) },
        async () => undefined,
      );
      expect((await intentRow(reserved.id)).remote_terminal_result).toEqual({ accepted: true });
      expect(await durableState(pageId)).toEqual({ state: 'none' });
    });

    it('is none for a foreign pending intent of the page, dispatched or not', async () => {
      const actor = await insertUser();
      const pageId = await insertPage();
      const foreign = await reservePageWriteIntent({
        pageIds: [pageId],
        kind: 'pages.update.confluence',
        actorId: actor,
        effect: { effectClass: 'remote' },
      });
      expect(await durableState(pageId)).toEqual({ state: 'none' });
      await expect(runPageWriteIntentEffect(
        foreign,
        { kind: 'remote', completesRemoteWork: true },
        async () => { throw new Error('ordinary save lost its response'); },
      )).rejects.toThrow('ordinary save lost its response');
      expect(await durableState(pageId)).toEqual({ state: 'none' });
    });

    it.each(['collab.commit.confluence', 'collab.commit.confluence.media'] as const)(
      'is in_flight for a %s whose remote phase is running under an active owner',
      async (kind) => {
        const pageId = await insertPage();
        const intent = await reserveCommit(pageId, await insertUser(), kind);
        let during: unknown;
        await runPageWriteIntentEffect(intent, { kind: 'remote', completesRemoteWork: false }, async () => {
          during = await durableState(pageId);
        });
        expect(during).toEqual({ state: 'in_flight', intentId: intent.id });
      },
    );

    it.each([
      ['the owner marked the remote phase failed', async (intent: PageWriteIntent) => {
        await declareCollabCommitUnknown(intent, () => undefined).record();
      }],
      ['a recovery claimed the intent', async (intent: PageWriteIntent) => {
        await query('UPDATE page_write_intents SET recovery_started_at = NOW() WHERE id = $1', [intent.id]);
      }],
      ['the owning runtime is fenced', async (intent: PageWriteIntent) => {
        const fenced = await insertTestRuntime({ fenced: true });
        await query('UPDATE page_write_intents SET runtime_id = $2 WHERE id = $1', [intent.id, fenced]);
      }],
      ['the owning runtime is quiesced', async (intent: PageWriteIntent) => {
        const quiesced = await insertTestRuntime({ quiesced: true });
        await query('UPDATE page_write_intents SET runtime_id = $2 WHERE id = $1', [intent.id, quiesced]);
      }],
    ])('is unknown once %s', async (_cause, apply) => {
      const { pageId, intent } = await dispatchedCommit();
      // Without the marker the failed Save still reads like one in flight.
      expect(await durableState(pageId)).toEqual({ state: 'in_flight', intentId: intent.id });
      await apply(intent);
      expect(await durableState(pageId)).toEqual({ state: 'unknown', intentId: intent.id });
    });

    it.each(['reconciled_applied', 'reconciled_not_applied', 'cancelled'])(
      'is none again once the marked intent is %s',
      async (status) => {
        const { pageId, intent } = await dispatchedCommit();
        await declareCollabCommitUnknown(intent, () => undefined).record();
        expect(await durableState(pageId)).toMatchObject({ state: 'unknown' });
        await query(
          `UPDATE page_write_intents
              SET status = $2, settled_at = NOW(), settlement_reason = 'test settlement',
                  settlement_proof = '{}'::jsonb
            WHERE id = $1`,
          [intent.id, status],
        );
        expect(await durableState(pageId)).toEqual({ state: 'none' });
        // The marker stays on the settled row; nothing reads it there.
        expect((await intentRow(intent.id)).marker).not.toBeNull();
      },
    );

    it('keeps overlapping Saves on one runtime apart: only the failed one is unknown', async () => {
      const actor = await insertUser();
      const failed = await dispatchedCommit();
      const healthyPageId = await insertPage();
      const healthy = await reserveCommit(healthyPageId, actor);
      shortMarkerTimings(150, 60_000);
      const release = await blockMarker(failed.intent.id);

      await runPageWriteIntentEffect(healthy, { kind: 'remote', completesRemoteWork: false }, async () => {
        // Declared, marker not recorded yet: this process's set names the failed intent only.
        await declareCollabCommitUnknown(failed.intent, () => undefined).record();
        expect((await intentRow(failed.intent.id)).marker).toBeNull();
        expect(await effectiveState(failed.pageId)).toBe('unknown');
        expect(await durableState(healthyPageId)).toEqual({ state: 'in_flight', intentId: healthy.id });
        expect(await effectiveState(healthyPageId)).toBe('known');
      });
      await release();
    });
  });

  describe('effective state', () => {
    it('raises a commit in flight to unknown through each latch that names the same intent, and through no other', async () => {
      const { pageId, intent } = await dispatchedCommit();
      const noSharedLatch = anotherProcess(async () => false);
      expect(await durableState(pageId)).toEqual({ state: 'in_flight', intentId: intent.id });
      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, noSharedLatch)).toBe('known');

      // The room latch.
      const latched = { unknownCommitIntentId: intent.id };
      expect(await effectiveState(pageId, latched, noSharedLatch)).toBe('unknown');
      expect(latched.unknownCommitIntentId).toBe(intent.id);
      const foreignLatch: CollabCommitRoomLatch = { unknownCommitIntentId: randomUUID() };
      expect(await effectiveState(pageId, foreignLatch, noSharedLatch)).toBe('known');
      // A latch for another intent is cleared by the durable read.
      expect(foreignLatch.unknownCommitIntentId).toBeNull();

      // The Redis latch, read by a process that has neither other latch.
      await redis.sAdd(collabCommitUnknownKey(pageId), randomUUID());
      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, anotherProcess())).toBe('known');
      await redis.sAdd(collabCommitUnknownKey(pageId), intent.id);
      const room: CollabCommitRoomLatch = { unknownCommitIntentId: null };
      expect(await effectiveState(pageId, room, anotherProcess())).toBe('unknown');
      // A positive read stays as the room latch: the key itself is no longer needed.
      expect(room.unknownCommitIntentId).toBe(intent.id);
      await redis.del(collabCommitUnknownKey(pageId));
      expect(await effectiveState(pageId, room, anotherProcess())).toBe('unknown');

      // The owner's process-local set.
      const release = await blockMarker(intent.id);
      shortMarkerTimings(150, 60_000);
      const declaration = declareCollabCommitUnknown(intent, () => undefined);
      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, {
        locallyUnknown: processCollabCommitLatches.locallyUnknown,
        sharedLatchNames: async () => false,
      })).toBe('unknown');
      await declaration.record();
      await release();

      // Settlement ends every latch: the durable read shows no such intent.
      await query(
        `UPDATE page_write_intents
            SET status = 'cancelled', settled_at = NOW(), settlement_reason = 'test settlement',
                settlement_proof = '{}'::jsonb
          WHERE id = $1`,
        [intent.id],
      );
      await redis.sAdd(collabCommitUnknownKey(pageId), intent.id);
      expect(await effectiveState(pageId, room)).toBe('known');
      expect(room.unknownCommitIntentId).toBeNull();
    });

    it('reads the Redis key outside every transaction and only for a commit in flight without another latch', async () => {
      const pageId = await insertPage();
      const actor = await insertUser();
      const sharedLatch = vi.fn<CollabCommitLatches['sharedLatchNames']>(async (lockedPageId) => {
        // The fenced transaction has ended: its page lifecycle lock is free.
        const probe = await getPool().connect();
        try {
          await probe.query('BEGIN');
          await probe.query("SET LOCAL lock_timeout = '2s'");
          await lockPageLifecycle(probe, [lockedPageId]);
          await probe.query('ROLLBACK');
        } finally {
          probe.release();
        }
        return false;
      });
      const latches = anotherProcess(sharedLatch);

      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, latches)).toBe('known');
      expect(sharedLatch).not.toHaveBeenCalled();

      const intent = await reserveCommit(pageId, actor);
      await failAfterDispatch(intent);
      let applied = 0;
      await withCollabCommitKnown(pageId, { unknownCommitIntentId: null }, (assertKnown) =>
        withPageLifecycleRead(pageId, async (client) => {
          await assertKnown(client);
          applied += 1;
        }), latches);
      // One lookup, and the step ran once: the first transaction ended without an effect.
      expect(sharedLatch).toHaveBeenCalledTimes(1);
      expect(applied).toBe(1);

      // A room latch decides without a lookup.
      expect(await effectiveState(pageId, { unknownCommitIntentId: intent.id }, latches)).toBe('unknown');
      expect(sharedLatch).toHaveBeenCalledTimes(1);

      // So does a durable `unknown`.
      await declareCollabCommitUnknown(intent, () => undefined).record();
      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, latches)).toBe('unknown');
      expect(sharedLatch).toHaveBeenCalledTimes(1);
    });

    it('binds a Redis answer to the intent it was read for: a changed intent starts over', async () => {
      const actor = await insertUser();
      const pageId = await insertPage();
      const first = await reserveCommit(pageId, actor);
      await failAfterDispatch(first);
      let second: PageWriteIntent | undefined;
      const sharedLatch = vi.fn<CollabCommitLatches['sharedLatchNames']>(async (_pageId, askedFor) => {
        if (second) return false;
        // Between the two transactions the first Save settles and a later one is dispatched.
        await query(
          `UPDATE page_write_intents
              SET status = 'reconciled_not_applied', settled_at = NOW(), settlement_reason = 'test settlement',
                  settlement_proof = '{}'::jsonb
            WHERE id = $1`,
          [first.id],
        );
        second = await reserveCommit(pageId, actor);
        await failAfterDispatch(second);
        // The latch still names the first, settled intent, which is what was asked for.
        expect(askedFor).toBe(first.id);
        return true;
      });
      const room: CollabCommitRoomLatch = { unknownCommitIntentId: null };

      expect(await effectiveState(pageId, room, anotherProcess(sharedLatch))).toBe('known');

      // The positive answer for the first intent latched nothing for the second.
      expect(sharedLatch).toHaveBeenCalledTimes(2);
      expect(room.unknownCommitIntentId).toBeNull();
      expect(await durableState(pageId)).toEqual({ state: 'in_flight', intentId: second!.id });
    });

    it.each([
      ['never answers', (relay: RedisRelay) => relay.hold()],
      ['is unreachable', (relay: RedisRelay) => relay.goDown()],
    ])('reads no latch when Redis %s, within its 250 ms bound', async (_name, breakConnection) => {
      const { pageId, intent } = await dispatchedCommit();
      await redis.sAdd(collabCommitUnknownKey(pageId), intent.id);
      const relay = await redisRelay();
      const unreliable = await relayedClient(relay);
      setRedisClient(unreliable);
      // The latch is there and this process reads it while its connection works.
      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, anotherProcess())).toBe('unknown');
      await breakConnection(relay);
      const started = performance.now();

      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, anotherProcess())).toBe('known');

      expect(performance.now() - started).toBeLessThan(2_000);
    });
  });

  describe('owner procedure', () => {
    it('latches the process first, then records the marker exactly once and changes nothing else', async () => {
      const { pageId, intent } = await dispatchedCommit();
      const before = await intentRow(intent.id);
      const cue = vi.fn();

      const declaration = declareCollabCommitUnknown(intent, cue);
      // Synchronously: the durable row still reads `in_flight`, this process already fences.
      expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(true);
      expect(await durableState(pageId)).toEqual({ state: 'in_flight', intentId: intent.id });
      expect(await effectiveState(pageId)).toBe('unknown');

      await declaration.record();
      const marked = await intentRow(intent.id);
      expect(marked.marker).toBeInstanceOf(Date);
      expect(marked).toMatchObject({
        status: 'pending',
        settled_at: null,
        remote_terminal_result: null,
        effect_finished_at: before.effect_finished_at,
      });
      expect(await durableState(pageId)).toEqual({ state: 'unknown', intentId: intent.id });
      // The proven marker answers for itself; no Redis key was needed.
      expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(false);
      expect(await latchMembers(pageId)).toEqual([]);
      expect(cue).not.toHaveBeenCalled();
      declaration.announce();
      expect(cue).toHaveBeenCalledTimes(1);

      // A repeat matches nothing and proves the same committed row.
      await declareCollabCommitUnknown(intent, cue).record();
      expect((await intentRow(intent.id)).marker).toEqual(marked.marker);
    });

    it('records nothing and publishes no cue for an intent whose remote effect never started', async () => {
      const pageId = await insertPage();
      const intent = await reserveCommit(pageId, await insertUser());
      const cue = vi.fn();

      const declaration = declareCollabCommitUnknown(intent, cue);
      await declaration.record();
      declaration.announce();

      expect((await intentRow(intent.id)).marker).toBeNull();
      expect(cue).not.toHaveBeenCalled();
      expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(false);
      expect(await effectiveState(pageId)).toBe('known');
    });

    it('records nothing after a durable terminal result', async () => {
      const pageId = await insertPage();
      const intent = await reserveCommit(pageId, await insertUser());
      await runPageWriteIntentEffect(
        intent,
        { kind: 'remote', completesRemoteWork: true, terminalResult: () => ({ accepted: true }) },
        async () => undefined,
      );
      const cue = vi.fn();

      const declaration = declareCollabCommitUnknown(intent, cue);
      await declaration.record();
      declaration.announce();

      expect((await intentRow(intent.id)).marker).toBeNull();
      expect(cue).not.toHaveBeenCalled();
      expect(await durableState(pageId)).toEqual({ state: 'none' });
    });

    it('proves a marker whose COMMIT acknowledgment was lost', async () => {
      const { pageId, intent } = await dispatchedCommit();
      shortMarkerTimings(2_000, 60_000);

      await withLostMarkerCommitAcknowledgment(async () => {
        await declareCollabCommitUnknown(intent, () => undefined).record();
        // Proven by the read of the committed row, in the same attempt: no retry is pending.
        expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(false);
      });

      expect((await intentRow(intent.id)).marker).toBeInstanceOf(Date);
      expect(await durableState(pageId)).toEqual({ state: 'unknown', intentId: intent.id });
      expect(await latchMembers(pageId)).toEqual([]);
    });

    it('abandons a stalled attempt at its deadline instead of waiting for it', async () => {
      const { pageId, intent } = await dispatchedCommit();
      shortMarkerTimings(200, 60_000);
      // Every pooled connection is taken, so the attempt cannot even check one
      // out; the pool itself would wait 5 s for each.
      const pool = getPool();
      const taken: PoolClient[] = [];
      while (pool.totalCount < pool.options.max || pool.idleCount > 0) taken.push(await pool.connect());
      const releaseAll = (): void => { for (const client of taken.splice(0)) client.release(); };
      onTestFinished(releaseAll);
      const started = performance.now();

      await declareCollabCommitUnknown(intent, () => undefined).record();

      // Three attempts, each a marker transaction and a proof read of 200 ms.
      expect(performance.now() - started).toBeLessThan(4_000);
      expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(true);
      // Without the marker another process learns of it from Redis.
      expect(await latchMembers(pageId)).toEqual([intent.id]);
      releaseAll();
      expect((await intentRow(intent.id)).marker).toBeNull();
    });

    it('keeps retrying an unrecorded marker with a cue per retry, and cleans up after a late success', async () => {
      const { pageId, intent } = await dispatchedCommit();
      shortMarkerTimings(150, 100);
      const release = await blockMarker(intent.id);
      const cue = vi.fn();

      const declaration = declareCollabCommitUnknown(intent, cue);
      await declaration.record();
      expect((await intentRow(intent.id)).marker).toBeNull();
      expect(await latchMembers(pageId)).toEqual([intent.id]);
      // The owner is fenced from its set; a process that reads the key is fenced
      // too; one that cannot read it sees a Save in flight until the marker commits.
      expect(await effectiveState(pageId)).toBe('unknown');
      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, anotherProcess())).toBe('unknown');
      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, anotherProcess(async () => false)))
        .toBe('known');
      expect(cue).not.toHaveBeenCalled();
      declaration.announce();
      expect(cue).toHaveBeenCalledTimes(1);

      // The failure persists: every background retry repeats the cue and changes nothing.
      await vi.waitFor(() => expect(cue.mock.calls.length).toBeGreaterThanOrEqual(4), { timeout: 10_000 });
      expect(await intentRow(intent.id)).toMatchObject({ status: 'pending', marker: null });
      expect(await latchMembers(pageId)).toEqual([intent.id]);
      expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(true);

      await release();
      await vi.waitFor(async () => {
        expect((await intentRow(intent.id)).marker).toBeInstanceOf(Date);
      }, { timeout: 10_000 });
      // The process latch goes last, after the compare-and-delete of the key
      // and directly before the one cue that follows a late success.
      await vi.waitFor(() => {
        expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(false);
      }, { timeout: 5_000 });
      expect(await latchMembers(pageId)).toEqual([]);
      expect(await durableState(pageId)).toEqual({ state: 'unknown', intentId: intent.id });
      const cuesAtSuccess = cue.mock.calls.length;
      // Real clock on purpose: the retries run on the platform timer against
      // real PostgreSQL. Three retry periods pass without another attempt.
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(cue.mock.calls.length).toBe(cuesAtSuccess);
      expect((await intentRow(intent.id)).status).toBe('pending');
    });

    it('reclaims the members of settled and unknown intents when an owner\'s marker work ends, and leaves the current intent\'s latch in place', async () => {
      const actor = await insertUser();
      const pageId = await insertPage();
      // An earlier Save of the page failed and latched; it was reconciled
      // while its owner could not remove the member.
      const earlier = await reserveCommit(pageId, actor);
      await failAfterDispatch(earlier);
      await settleBySql(earlier.id);
      const neverAnIntent = randomUUID();
      await redis.sAdd(collabCommitUnknownKey(pageId), [earlier.id, neverAnIntent, 'not-an-intent-id']);
      // The page's current Save failed too, and its marker cannot be recorded yet.
      const current = await reserveCommit(pageId, actor);
      await failAfterDispatch(current);
      shortMarkerTimings(150, 60_000);
      await blockMarker(current.id);
      await declareCollabCommitUnknown(current, () => undefined).record();
      expect(await latchMembers(pageId)).toEqual(
        [earlier.id, neverAnIntent, 'not-an-intent-id', current.id].sort(),
      );

      // The earlier Save's owner gets back to its marker and finds the intent settled.
      await declareCollabCommitUnknown(earlier, () => undefined).record();

      await vi.waitFor(async () => {
        expect(await latchMembers(pageId)).toEqual([current.id]);
      }, { timeout: 5_000 });
      // The delayed marker cost the current intent nothing: another process still reads its latch.
      expect((await intentRow(current.id)).marker).toBeNull();
      expect(await durableState(pageId)).toEqual({ state: 'in_flight', intentId: current.id });
      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, anotherProcess())).toBe('unknown');
    });

    it('reclaims a bounded number of stale members per marker, also when the marker is recorded at once', async () => {
      const { pageId, intent } = await dispatchedCommit();
      const stale = Array.from({ length: 100 }, () => randomUUID());
      await redis.sAdd(collabCommitUnknownKey(pageId), stale);

      // The marker commits on the first attempt: this owner never wrote a member of its own.
      await declareCollabCommitUnknown(intent, () => undefined).record();
      // The reset waits for the reclamation that followed the marker.
      await _resetCollabCommitUnknownForTest();

      expect((await intentRow(intent.id)).marker).toBeInstanceOf(Date);
      expect(await redis.sCard(collabCommitUnknownKey(pageId))).toBe(68);
    });

    it('retires an orphaned finished upload phase only once the marker is proven', async () => {
      const pageId = await insertPage();
      const intent = await reserveCommit(pageId, await insertUser(), 'collab.commit.confluence.media');
      await runPageWriteIntentEffect(intent, { kind: 'remote', completesRemoteWork: false }, async () => undefined);
      // A finished upload keeps its continuation: the runtime's drain waits for it.
      expect(pageWriteIntentHoldsDrain(intent.id)).toBe(true);
      shortMarkerTimings(150, 100);
      const release = await blockMarker(intent.id);

      // The next phase was refused and never ran; the marker cannot be recorded yet.
      await declareCollabCommitUnknown(intent, () => undefined).record();
      expect((await intentRow(intent.id)).marker).toBeNull();
      expect(pageWriteIntentHoldsDrain(intent.id)).toBe(true);

      await release();
      await vi.waitFor(() => expect(pageWriteIntentHoldsDrain(intent.id)).toBe(false), { timeout: 10_000 });
      const row = await intentRow(intent.id);
      expect(row.marker).toBeInstanceOf(Date);
      // Nothing was settled, and the original runtime cannot issue the next phase.
      expect(row.status).toBe('pending');
      const reissued = vi.fn(async () => undefined);
      await expect(runPageWriteIntentEffect(intent, { kind: 'remote', completesRemoteWork: true }, reissued))
        .rejects.toMatchObject({ statusCode: 409, reason: 'intent_outcome_unknown' });
      expect(reissued).not.toHaveBeenCalled();
    });

    it('never touches a running effect', async () => {
      const pageId = await insertPage();
      const intent = await reserveCommit(pageId, await insertUser(), 'collab.commit.confluence.media');
      const finished = vi.fn();

      await runPageWriteIntentEffect(intent, { kind: 'remote', completesRemoteWork: false }, async () => {
        await declareCollabCommitUnknown(intent, () => undefined).record();
        expect((await intentRow(intent.id)).marker).toBeInstanceOf(Date);
        expect(pageWriteIntentHoldsDrain(intent.id)).toBe(true);
        finished();
      });

      // The running phase completed as its own gate decides.
      expect(finished).toHaveBeenCalledTimes(1);
      expect(pageWriteIntentHoldsDrain(intent.id)).toBe(true);
      expect((await intentRow(intent.id)).effect_finished_at).toBeInstanceOf(Date);
    });

    it('writes no marker on a fenced or quiesced epoch, whose row already reads as unknown', async () => {
      const { pageId, intent } = await dispatchedCommit();
      // The owning epoch was fenced while its Save was still pending.
      const fenced = await insertTestRuntime({ fenced: true });
      await query('UPDATE page_write_intents SET runtime_id = $2 WHERE id = $1', [intent.id, fenced]);
      const cue = vi.fn();

      const declaration = declareCollabCommitUnknown({ ...intent, runtimeId: fenced }, cue);
      await declaration.record();

      expect((await intentRow(intent.id)).marker).toBeNull();
      expect(await durableState(pageId)).toEqual({ state: 'unknown', intentId: intent.id });
      expect(await waitForDatabaseCondition(async () => !processCollabCommitLatches.locallyUnknown(intent.id)))
        .toBe(true);
    });

    it('publishes no cue before the gate opens, not from a background retry either, and announces a marker proven meanwhile', async () => {
      const { intent } = await dispatchedCommit();
      shortMarkerTimings(150, 50);
      const release = await blockMarker(intent.id);
      const cue = vi.fn();
      const warn = vi.spyOn(logger, 'warn');
      const failedAttempts = (): number => warn.mock.calls
        .filter((call) => call[1] === 'collab.commit_unknown_marker_failed').length;

      // The route has not attempted its request-admission release yet.
      const declaration = declareCollabCommitUnknown(intent, cue);
      await declaration.record();
      expect(failedAttempts()).toBe(3);
      // Background retries run and fail meanwhile.
      await vi.waitFor(() => expect(failedAttempts()).toBeGreaterThanOrEqual(6), { timeout: 10_000 });
      expect(cue).not.toHaveBeenCalled();

      // A retry proves the marker while the gate is still closed.
      await release();
      await vi.waitFor(() => {
        expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(false);
      }, { timeout: 10_000 });
      expect((await intentRow(intent.id)).marker).toBeInstanceOf(Date);
      expect(cue).not.toHaveBeenCalled();

      declaration.announce();
      expect(cue).toHaveBeenCalledTimes(1);
    });

    it('keeps a later intent\'s latch when an earlier intent\'s write reaches Redis late', async () => {
      const relay = await redisRelay();
      const stalled = await relayedClient(relay);
      const actor = await insertUser();
      const pageId = await insertPage();
      const first = await reserveCommit(pageId, actor);
      await failAfterDispatch(first);
      shortMarkerTimings(150, 60_000);
      const releaseFirst = await blockMarker(first.id);

      // The first owner's Redis connection stalls: its latch write leaves the
      // client, gets no further, and is abandoned at its deadline.
      setRedisClient(stalled);
      relay.hold();
      await declareCollabCommitUnknown(first, () => undefined).record();
      expect(await latchMembers(pageId)).toEqual([]);

      // That Save is settled. A later Save of the page fails on another
      // runtime, whose Redis connection works, and latches its own intent.
      await releaseFirst();
      await settleBySql(first.id);
      setRedisClient(redis);
      const second = await reserveCommit(pageId, actor);
      await failAfterDispatch(second);
      await blockMarker(second.id);
      await declareCollabCommitUnknown(second, () => undefined).record();
      expect(await latchMembers(pageId)).toEqual([second.id]);

      // Now the first owner's write arrives.
      relay.release();
      await vi.waitFor(async () => {
        expect(await latchMembers(pageId)).toContain(first.id);
      }, { timeout: 5_000 });

      // It replaced nothing: a pod that missed the cue still reads the later intent's latch.
      expect(await latchMembers(pageId)).toContain(second.id);
      expect(await durableState(pageId)).toEqual({ state: 'in_flight', intentId: second.id });
      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, anotherProcess())).toBe('unknown');
    });

    it('sends neither a latch write nor a cue that expired while Redis was unreachable once it reconnects', async () => {
      const relay = await redisRelay();
      const unreachable = await relayedClient(relay);
      const runtime = await createCollabRuntime(unreachable, 'commit-unknown-unreachable-redis');
      onTestFinished(() => runtime.close());
      const { pageId, intent } = await dispatchedCommit();
      const received: string[] = [];
      const listener = redis.duplicate() as RedisClientType;
      await listener.connect();
      onTestFinished(async () => { await listener.quit(); });
      await listener.subscribe(collabDocChannel(pageId), (message) => { received.push(message); });
      shortMarkerTimings(150, 60_000);
      const release = await blockMarker(intent.id);
      const warn = vi.spyOn(logger, 'warn');
      const logged = (message: string): boolean => warn.mock.calls.some((call) => call[1] === message);

      setRedisClient(unreachable);
      await relay.goDown();
      await vi.waitFor(() => expect(unreachable.isReady).toBe(false), { timeout: 5_000 });
      // Both commands wait in the client's queue for the reconnect, and both expire there.
      const declaration = declareCollabCommitUnknown(
        intent,
        () => runtime.announceCommitUnknown(pageId, intent.id),
      );
      await declaration.record();
      expect(logged('collab.commit_unknown_latch_failed')).toBe(true);
      declaration.announce();
      await vi.waitFor(() => {
        expect(logged('collab.commit_unknown_cue_unpublished')).toBe(true);
      }, { timeout: 5_000 });

      // The Save is settled and its declaration withdrawn before Redis is back.
      await release();
      await settleBySql(intent.id);
      await _resetCollabCommitUnknownForTest();
      await relay.comeUp();
      await vi.waitFor(() => expect(unreachable.isReady).toBe(true), { timeout: 10_000 });
      // Whatever was still queued has been sent before this answer.
      await unreachable.ping();
      await redis.publish(collabDocChannel(pageId), 'after-reconnect');
      await vi.waitFor(() => expect(received).toContain('after-reconnect'), { timeout: 5_000 });

      expect(await latchMembers(pageId)).toEqual([]);
      expect(received).toEqual(['after-reconnect']);
    });

    it('fences a retry that is running when the declarations are reset', async () => {
      const { intent } = await dispatchedCommit();
      shortMarkerTimings(150, 50);
      const release = await blockMarker(intent.id);
      const cue = vi.fn();
      const declaration = declareCollabCommitUnknown(intent, cue);
      await declaration.record();
      // A background attempt waits long enough for the reset to find it in flight.
      vi.stubEnv('COLLAB_COMMIT_MARKER_DEADLINE_MS', '2000');
      declaration.announce();
      // A background retry published its cue and now waits for the marker.
      await vi.waitFor(() => expect(cue.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 10_000 });
      const cuesAtReset = cue.mock.calls.length;

      // The reset is requested while that attempt is in flight; the attempt
      // then gets through, and the reset waits for it.
      const reset = _resetCollabCommitUnknownForTest();
      await release();
      await reset;

      // The withdrawn retry announced nothing and scheduled nothing.
      expect(cue.mock.calls.length).toBe(cuesAtReset);
      expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(false);
      expect((await intentRow(intent.id)).marker).toBeInstanceOf(Date);
    });
  });

  describe('dispatch lease (#2132)', () => {
    it('reads in_flight while the lease is live, lease_expired once the database clock passed it, and unknown only once a loss is recorded', async () => {
      const { pageId, intent } = await dispatchedCommit();
      const moveLease = (offset: string): Promise<unknown> => query(
        'UPDATE page_write_intents SET remote_effect_lease_expires_at = clock_timestamp() + $2::interval WHERE id = $1',
        [intent.id, offset],
      );
      const inFlight = { state: 'in_flight', intentId: intent.id };
      const expired = { state: 'lease_expired', intentId: intent.id };
      const unknown = { state: 'unknown', intentId: intent.id };

      await moveLease('1 hour');
      expect(await durableState(pageId)).toEqual(inFlight);

      // The database clock passes the lease: the state turns, and reading it records nothing.
      await moveLease('1 second');
      const nearFuture = (await leaseColumns(intent.id)).expires!;
      expect(await waitForDatabaseConditionWithin(30_000, () => databaseClockPast(nearFuture))).toBe(true);
      expect(await durableState(pageId)).toEqual(expired);
      await moveLease('-1 year');
      expect(await durableState(pageId)).toEqual(expired);
      expect((await leaseColumns(intent.id)).lost).toBeNull();

      // Only a recorded loss makes it unknown, whatever the lease says afterwards.
      await query('UPDATE page_write_intents SET remote_effect_lease_lost_at = clock_timestamp() WHERE id = $1', [intent.id]);
      expect(await durableState(pageId)).toEqual(unknown);
      await moveLease('1 hour');
      expect(await durableState(pageId)).toEqual(unknown);
    });

    it('reads a NULL lease (a dispatch by a process without #2132) as in_flight however old it is', async () => {
      const warn = vi.spyOn(logger, 'warn');
      const { pageId, intent } = await dispatchedCommit();
      await query(
        `UPDATE page_write_intents
            SET remote_effect_lease_expires_at = NULL,
                effect_started_at = clock_timestamp() - interval '10 years',
                remote_effect_started_at = clock_timestamp() - interval '10 years'
          WHERE id = $1`,
        [intent.id],
      );

      expect(await durableState(pageId)).toEqual({ state: 'in_flight', intentId: intent.id });
      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, anotherProcess(async () => false)))
        .toBe('known');
      // No loss decision ran: nothing was recorded.
      expect(await leaseColumns(intent.id)).toEqual({ expires: null, lost: null });
      expect(logged(warn, 'collab.commit_lease_lost')).toHaveLength(0);
    });

    it('an expired lease refuses nothing by itself: the fence records the loss under the deciding runtime and page locks, then refuses, and only that decision carries leaseLossRecorded', async () => {
      generousLossDecision();
      const warn = vi.spyOn(logger, 'warn');
      const { pageId, intent } = await dispatchedCommit();
      await expireLease(intent.id);
      const runtimeId = await getPageWriterRuntimeId();

      // The state alone refuses nothing, and reading it records nothing.
      expect(await durableState(pageId)).toEqual({ state: 'lease_expired', intentId: intent.id });
      expect((await leaseColumns(intent.id)).lost).toBeNull();

      // The first decision runs the loss decision. Held just before its UPDATE, the
      // locks it takes are visible from another session.
      const gate = gateQueries((statement) => (statement.text.includes(LOSS_UPDATE) ? 'before' : null));
      const first = gate.run(() => refusalOf(pageId));
      first.catch(() => undefined);
      await within(30_000, gate.reached, 'the loss UPDATE is held');
      await withProbe(async (probe) => {
        await probe.query('BEGIN');
        const lifecycle = await probe.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock($1, $2) AS acquired',
          [PAGE_LIFECYCLE_LOCK_KEY, pageId],
        );
        expect(lifecycle.rows[0]!.acquired).toBe(false);
        await probe.query('ROLLBACK');
        await probe.query('BEGIN');
        await expect(probe.query('SELECT 1 FROM page_writer_runtimes WHERE runtime_id = $1 FOR UPDATE NOWAIT', [runtimeId]))
          .rejects.toMatchObject({ code: '55P03' });
        await probe.query('ROLLBACK');
      });
      expect((await leaseColumns(intent.id)).lost).toBeNull();
      gate.resume();

      expect(await first).toMatchObject({
        statusCode: 409,
        reason: 'collab_commit_unknown',
        intentId: intent.id,
        leaseLossRecorded: true,
      });
      const recorded = await leaseColumns(intent.id);
      expect(recorded.lost).not.toBeNull();
      const ordered = await query<{ ordered: boolean }>(
        'SELECT remote_effect_lease_lost_at >= remote_effect_lease_expires_at AS ordered FROM page_write_intents WHERE id = $1',
        [intent.id],
      );
      expect(ordered.rows[0]!.ordered).toBe(true);
      expect(logged(warn, 'collab.commit_lease_lost')).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ pageId, intentId: intent.id }),
        'collab.commit_lease_lost',
      );

      // A later decision refuses too, but it did not record anything.
      expect(await refusalOf(pageId)).toMatchObject({ intentId: intent.id, leaseLossRecorded: false });
      expect(await leaseColumns(intent.id)).toEqual(recorded);
      expect(logged(warn, 'collab.commit_lease_lost')).toHaveLength(1);
    });

    it('a lease renewed between the expired read and the loss decision is not lost, and the fence grants', async () => {
      generousLossDecision();
      const warn = vi.spyOn(logger, 'warn');
      const { pageId, intent } = await dispatchedCommit();
      await expireLease(intent.id);

      const gate = gateQueries((statement) => (statement.text.includes(LOSS_UPDATE) ? 'before' : null));
      const deciding = gate.run(() => refusalOf(pageId));
      deciding.catch(() => undefined);
      await within(30_000, gate.reached, 'the loss UPDATE is held');
      // The renewal commits on another connection while the decision waits.
      const renewal = _collabCommitLeaseRenewalStatementForTest(intent);
      await withProbe(async (renewer) => {
        await renewer.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        expect((await renewer.query(renewal.text, renewal.values)).rowCount).toBe(1);
        await renewer.query('COMMIT');
      });
      const renewed = await leaseColumns(intent.id);
      expect(await leaseIsLive(intent.id)).toBe(true);
      gate.resume();

      expect(await deciding).toBeNull();
      // The UPDATE found a live lease and matched nothing. The re-read answers in_flight; the
      // ordinary shared-latch round of an in_flight Save then reads it once more and grants.
      expect(gate.statements.find((statement) => statement.text.includes(LOSS_UPDATE))?.rowCount).toBe(0);
      expect(readerAnswers(gate.statements)).toEqual(['lease_expired', 'in_flight', 'in_flight']);
      expect(await leaseColumns(intent.id)).toEqual({ expires: renewed.expires, lost: null });
      expect(logged(warn, 'collab.commit_lease_lost')).toHaveLength(0);
      expect(await durableState(pageId)).toEqual({ state: 'in_flight', intentId: intent.id });
    });

    it('a recorded loss is final: a lease moved past the clock, a renewal, a later phase start and a receipt leave the state unknown, and clearing or changing the loss is refused', async () => {
      generousLossDecision();
      leaseTimings({ renewMs: NO_RENEWAL_MS });
      const { pageId, intent } = await ownedCommit('collab.commit.confluence.media');
      const upload = await startPhase(intent, UPLOAD_PHASE);
      await expireLease(intent.id);
      expect(await refusalOf(pageId)).toMatchObject({ leaseLossRecorded: true });
      const unknown = { state: 'unknown', intentId: intent.id };
      const recorded = await leaseColumns(intent.id);

      // The lease moves past the clock again: a backward clock step after the loss.
      await query(
        "UPDATE page_write_intents SET remote_effect_lease_expires_at = clock_timestamp() + interval '1 hour' WHERE id = $1",
        [intent.id],
      );
      const moved = await leaseColumns(intent.id);
      expect(moved.lost).toBe(recorded.lost);
      expect(moved.expires).not.toBe(recorded.expires);
      expect(await durableState(pageId)).toEqual(unknown);

      // A renewal matches nothing.
      const renewal = _collabCommitLeaseRenewalStatementForTest(intent);
      expect((await query(renewal.text, renewal.values)).rowCount).toBe(0);
      expect(await leaseColumns(intent.id)).toEqual(moved);
      expect(await durableState(pageId)).toEqual(unknown);

      // The Save is not stopped: the upload ends, the next phase starts, and neither writes a lease.
      await upload.finish();
      const publish = await startPhase(intent, PUBLISH_PHASE);
      expect(await leaseColumns(intent.id)).toEqual(moved);
      expect(await durableState(pageId)).toEqual(unknown);

      // Its receipt is recorded and the state stays unknown.
      await publish.finish();
      expect((await intentRow(intent.id)).remote_terminal_result).toEqual({ accepted: true });
      expect(await leaseColumns(intent.id)).toEqual(moved);
      expect(await durableState(pageId)).toEqual(unknown);

      // The loss itself is final.
      const finalLoss = { code: '55000', message: 'collab_commit_lease_loss_final' };
      await expect(query('UPDATE page_write_intents SET remote_effect_lease_lost_at = NULL WHERE id = $1', [intent.id]))
        .rejects.toMatchObject(finalLoss);
      await expect(query(
        'UPDATE page_write_intents SET remote_effect_lease_lost_at = clock_timestamp() WHERE id = $1',
        [intent.id],
      )).rejects.toMatchObject(finalLoss);
      expect(await leaseColumns(intent.id)).toEqual(moved);
      expect(await durableState(pageId)).toEqual(unknown);
    });

    it('a loss decision that cannot complete answers 503 collab_state_unavailable and latches nothing', async () => {
      const warn = vi.spyOn(logger, 'warn');
      const { pageId, intent } = await dispatchedCommit();
      await expireLease(intent.id);
      shortMarkerTimings(300, NO_RENEWAL_MS);
      const release = await blockMarker(intent.id);
      const room: CollabCommitRoomLatch = { unknownCommitIntentId: null };

      // The reader's plain SELECT is not blocked; the loss UPDATE fails by lock timeout or by the
      // client deadline, and which one is not asserted.
      await expect(refusalOf(pageId, room)).rejects.toMatchObject({
        statusCode: 503,
        reason: 'collab_state_unavailable',
      });

      expect(room.unknownCommitIntentId).toBeNull();
      expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(false);
      expect(await latchMembers(pageId)).toEqual([]);
      expect((await leaseColumns(intent.id)).lost).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ pageId, intentId: intent.id }),
        'collab.commit_lease_decision_failed',
      );

      // Nothing was decided: once the row is free the next decision records the loss.
      await release();
      generousLossDecision();
      expect(await refusalOf(pageId, room)).toMatchObject({ leaseLossRecorded: true });
      expect((await leaseColumns(intent.id)).lost).not.toBeNull();
    });

    it('the first remote phase writes the lease in its dispatch statement; a later media phase refreshes it while no loss exists and starts normally after a loss; other kinds get none', async () => {
      generousLossDecision();
      leaseTimings({ renewMs: NO_RENEWAL_MS });
      const ttlMs = collabCommitLeaseTtlMs();
      const { pageId, intent } = await ownedCommit('collab.commit.confluence.media');

      // The first remote phase: its dispatch statement carries the lease. The value minus T is the
      // time of that statement: not before its transaction began, and in the past.
      const first = await startPhase(intent, UPLOAD_PHASE);
      const dispatch = await query<{ live: boolean; written: boolean; sinceDispatch: boolean }>(
        `SELECT remote_effect_lease_expires_at > clock_timestamp() AS live,
                remote_effect_lease_expires_at - $2::integer * interval '1 millisecond' <= clock_timestamp() AS written,
                remote_effect_lease_expires_at - $2::integer * interval '1 millisecond' >= remote_effect_started_at
                  AS "sinceDispatch"
           FROM page_write_intents WHERE id = $1`,
        [intent.id, ttlMs],
      );
      expect(dispatch.rows[0]).toEqual({ live: true, written: true, sinceDispatch: true });
      expect((await leaseColumns(intent.id)).lost).toBeNull();
      await first.finish();

      // A later media phase refreshes it while no loss exists.
      await expireLease(intent.id);
      const expired = (await leaseColumns(intent.id)).expires;
      const second = await startPhase(intent, UPLOAD_PHASE);
      expect(await leaseIsLive(intent.id)).toBe(true);
      expect((await leaseColumns(intent.id)).expires).not.toBe(expired);
      await second.finish();

      // After a loss the next phase starts normally and writes no lease.
      await expireLease(intent.id);
      expect(await refusalOf(pageId)).toMatchObject({ leaseLossRecorded: true });
      const lost = await leaseColumns(intent.id);
      const third = await startPhase(intent, PUBLISH_PHASE);
      expect(await leaseColumns(intent.id)).toEqual(lost);
      await third.finish();
      expect(await leaseColumns(intent.id)).toEqual(lost);

      // Other kinds get none: an ordinary Save is a remote effect too.
      const foreign = await reservePageWriteIntent({
        pageIds: [await insertPage()],
        kind: 'pages.update.confluence',
        actorId: await insertUser(),
        effect: { effectClass: 'remote' },
      });
      const ordinary = await startPhase(foreign, PUBLISH_PHASE);
      expect((await leaseColumns(foreign.id)).expires).toBeNull();
      expect(_collabCommitLeaseRenewalsForTest().running).not.toContain(foreign.id);
      await ordinary.finish();
      expect((await leaseColumns(foreign.id)).expires).toBeNull();
    });

    it('renews continuously while a phase runs and between media phases, and stops at the terminal result', async () => {
      leaseTimings();
      const ttlMs = collabCommitLeaseTtlMs();
      const { pageId, intent } = await ownedCommit('collab.commit.confluence.media');
      const upload = await startPhase(intent, UPLOAD_PHASE);
      const sampler = leaseSampler({ pageId, intentId: intent.id, ttlMs, everyMs: collabCommitLeaseRenewMs() / 2 });
      onTestFinished(() => sampler.stop());

      /** The phase is held until the database clock passed v0 + 3T, v0 being the lease its start wrote. */
      const holdThreeLeasePeriods = async (phase: string): Promise<void> => {
        sampler.label(phase);
        const v0 = (await leaseColumns(intent.id)).expires!;
        // The sampler ends the wait at its first violation.
        const reached = await waitForDatabaseConditionWithin(
          3 * ttlMs + 30_000,
          async () => sampler.failure() !== undefined || await databaseClockPast(v0, 3 * ttlMs),
        );
        expect(sampler.failure(), phase).toBeUndefined();
        expect(reached, phase).toBe(true);
      };

      await holdThreeLeasePeriods('phase 1');
      await upload.finish();
      // Between the phases the chain keeps running.
      expect(_collabCommitLeaseRenewalsForTest().running).toContain(intent.id);
      const publish = await startPhase(intent, PUBLISH_PHASE);
      await holdThreeLeasePeriods('phase 2');
      // The receipt ends the in-flight state, so the samples end before it.
      await sampler.stop();
      expect(sampler.failure()).toBeUndefined();
      for (const phase of ['phase 1', 'phase 2']) {
        const values = new Set(sampler.samples().filter((sample) => sample.phase === phase).map((sample) => sample.leaseUs));
        expect(values.size, `${phase}: distinct lease values`).toBeGreaterThanOrEqual(3);
      }

      await publish.finish();
      expect(_collabCommitLeaseRenewalsForTest().running).not.toContain(intent.id);
      await vi.waitFor(() => expect(_collabCommitLeaseRenewalsForTest().inFlight).toBe(0), { timeout: 10_000 });
      const stopped = (await leaseColumns(intent.id)).expires!;
      expect(await waitForDatabaseConditionWithin(ttlMs + 30_000, () => databaseClockPast(stopped))).toBe(true);
      expect((await leaseColumns(intent.id)).expires).toBe(stopped);
    }, 120_000);

    it('stops renewing when the remote phase fails or the owner declares the outcome unknown', async () => {
      leaseTimings();
      const ttlMs = collabCommitLeaseTtlMs();
      /** The chain was renewing: the lease advanced at least once. */
      const renewsOnce = async (intentId: string): Promise<void> => {
        const first = (await leaseColumns(intentId)).expires;
        expect(await waitForDatabaseConditionWithin(
          30_000,
          async () => (await leaseColumns(intentId)).expires !== first,
        )).toBe(true);
      };
      /** Once no attempt is in flight, the value stays in the column through a barrier past it. */
      const staysThroughItsExpiry = async (intentId: string): Promise<void> => {
        await vi.waitFor(() => expect(_collabCommitLeaseRenewalsForTest().inFlight).toBe(0), { timeout: 10_000 });
        const stopped = (await leaseColumns(intentId)).expires!;
        expect(await waitForDatabaseConditionWithin(ttlMs + 30_000, () => databaseClockPast(stopped))).toBe(true);
        expect((await leaseColumns(intentId)).expires).toBe(stopped);
      };

      // The remote phase fails: it is never reissued, so nothing renews for it.
      const failing = await ownedCommit();
      const phase = await startPhase(failing.intent, PUBLISH_PHASE);
      expect(_collabCommitLeaseRenewalsForTest().running).toContain(failing.intent.id);
      await renewsOnce(failing.intent.id);
      await expect(phase.fail(new Error('connection reset after the request was sent')))
        .rejects.toThrow('connection reset after the request was sent');
      expect(_collabCommitLeaseRenewalsForTest().running).not.toContain(failing.intent.id);
      await staysThroughItsExpiry(failing.intent.id);

      // An orphaned upload continuation: the next phase never runs and the owner declares the
      // outcome unknown. No marker is recorded, so a chain that kept running would still renew.
      const orphaned = await ownedCommit('collab.commit.confluence.media');
      const upload = await startPhase(orphaned.intent, UPLOAD_PHASE);
      await upload.finish();
      expect(_collabCommitLeaseRenewalsForTest().running).toContain(orphaned.intent.id);
      await renewsOnce(orphaned.intent.id);
      declareCollabCommitUnknown(orphaned.intent, () => undefined);
      expect(_collabCommitLeaseRenewalsForTest().running).not.toContain(orphaned.intent.id);
      await staysThroughItsExpiry(orphaned.intent.id);
    }, 90_000);

    it('a renewal attempt on a held intent row fails, is retried, and never blocks the marker or the loss decision', async () => {
      leaseTimings();
      const warn = vi.spyOn(logger, 'warn');
      const { pageId, intent } = await ownedCommit();
      const running = await startPhase(intent, PUBLISH_PHASE);
      const release = await blockMarker(intent.id);
      // Held: no renewal can commit from here on.
      const heldLease = (await leaseColumns(intent.id)).expires;

      // The attempts fail on the held row and are retried.
      await vi.waitFor(
        () => expect(logged(warn, 'collab.commit_lease_renewal_failed').length).toBeGreaterThanOrEqual(2),
        { timeout: 30_000 },
      );
      expect((await leaseColumns(intent.id)).expires).toBe(heldLease);
      // They hold no page lock: the marker and the loss decision take the lifecycle lock before the intent row.
      await pageLifecycleLockFreeWithin(pageId, '10s');

      // Released: the next attempt advances the value.
      await release();
      expect(await waitForDatabaseConditionWithin(
        30_000,
        async () => (await leaseColumns(intent.id)).expires !== heldLease,
      )).toBe(true);

      // The marker attempt is then recorded and proven, and the declaration ends the chain.
      await declareCollabCommitUnknown(intent, () => undefined).record();
      expect((await intentRow(intent.id)).marker).toBeInstanceOf(Date);
      expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(false);
      expect(_collabCommitLeaseRenewalsForTest().running).not.toContain(intent.id);
      expect(sqlstates(warn)).not.toContain('40P01');
      await running.finish();
    });

    it.each(['renewal first', 'loss first'] as const)(
      'a renewal and a loss decision race on an already expired committed lease: %s wins and the other matches nothing',
      async (winner) => {
        vi.stubEnv('COLLAB_COMMIT_MARKER_DEADLINE_MS', '60000');
        leaseTimings({ renewMs: NO_RENEWAL_MS });
        const { pageId, intent } = await dispatchedCommit();
        await expireLease(intent.id);
        const expired = await leaseColumns(intent.id);
        const renewal = _collabCommitLeaseRenewalStatementForTest(intent);
        // The renewal runs in a transaction of the test's own, on a session of its own.
        const renewer = await getPool().connect();
        onTestFinished(() => renewer.release(true));
        await renewer.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        await renewer.query("SET LOCAL lock_timeout = '30s'");
        const renewerPid = (renewer as PoolClient & BackendPid).processID;

        if (winner === 'renewal first') {
          expect((await renewer.query(renewal.text, renewal.values)).rowCount).toBe(1);
          const renewedLease = (await renewer.query<{ expires: string }>(
            'SELECT remote_effect_lease_expires_at::text AS expires FROM page_write_intents WHERE id = $1',
            [intent.id],
          )).rows[0]!.expires;
          // A fresh decision reads the committed, expired lease and its loss UPDATE waits behind the renewal.
          const deciding = refusalOf(pageId, { unknownCommitIntentId: null }, anotherProcess());
          deciding.catch(() => undefined);
          let waiting: BlockedSession[] = [];
          expect(await waitForDatabaseConditionWithin(30_000, async () => {
            waiting = await sessionsBlockedBy(renewerPid);
            return waiting.length === 1;
          })).toBe(true);
          expect(waiting[0]!.query).toContain(LOSS_UPDATE);

          await renewer.query('COMMIT');
          // The UPDATE re-evaluated its WHERE on the renewed row and matched nothing.
          expect(await deciding).toBeNull();
          expect(await leaseColumns(intent.id)).toEqual({ expires: renewedLease, lost: null });
          expect(await durableState(pageId)).toEqual({ state: 'in_flight', intentId: intent.id });
        } else {
          // The loss decision's UPDATE returned its row; its COMMIT is held.
          const gate = gateQueries((statement, sent) => (
            statement.text === 'COMMIT'
            && sent.some((previous) => previous.client === statement.client && previous.text.includes(LOSS_UPDATE))
              ? 'before' : null));
          const deciding = gate.run(() => refusalOf(pageId, { unknownCommitIntentId: null }, anotherProcess()));
          deciding.catch(() => undefined);
          const lossCommit = await within(30_000, gate.reached, 'the loss COMMIT is held');
          // The renewal waits behind the loss.
          const renewing = renewer.query(renewal.text, renewal.values);
          renewing.catch(() => undefined);
          expect(await waitForDatabaseConditionWithin(30_000, async () => (
            await query<{ blockers: number[] }>('SELECT pg_blocking_pids($1) AS blockers', [renewerPid])
          ).rows[0]!.blockers.includes(lossCommit.pid))).toBe(true);

          gate.resume();
          // It re-evaluated its WHERE on the lost row and matched nothing.
          expect((await renewing).rowCount).toBe(0);
          await renewer.query('COMMIT');
          expect(await deciding).toMatchObject({ leaseLossRecorded: true });
          const after = await leaseColumns(intent.id);
          expect(after.lost).not.toBeNull();
          expect(after.expires).toBe(expired.expires);
          // A fresh decision refuses, and it recorded nothing.
          expect(await refusalOf(pageId, { unknownCommitIntentId: null }, anotherProcess()))
            .toMatchObject({ intentId: intent.id, leaseLossRecorded: false });
        }
      },
      60_000,
    );

    it('a receipt after a recorded loss keeps the Save unknown until it settles; a receipt with no prior loss reads none', async () => {
      generousLossDecision();
      leaseTimings({ renewMs: NO_RENEWAL_MS });

      // No prior loss: a receipt after the lease expired, with no decision in between, is
      // #2035's receipt-first. The page reads none.
      const received = await ownedCommit();
      const receiving = await startPhase(received.intent, PUBLISH_PHASE);
      await expireLease(received.intent.id);
      await receiving.finish();
      expect(await durableState(received.pageId)).toEqual({ state: 'none' });
      expect(await refusalOf(received.pageId)).toBeNull();
      expect((await leaseColumns(received.intent.id)).lost).toBeNull();

      // The loss comes first: the receipt is still recorded, and the Save stays unknown.
      const { pageId, intent } = await ownedCommit();
      const owner = await startPhase(intent, PUBLISH_PHASE);
      await expireLease(intent.id);
      expect(await refusalOf(pageId)).toMatchObject({ leaseLossRecorded: true });
      await owner.finish();
      expect((await intentRow(intent.id)).remote_terminal_result).toEqual({ accepted: true });
      expect(await durableState(pageId)).toEqual({ state: 'unknown', intentId: intent.id });
      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, anotherProcess(async () => false)))
        .toBe('unknown');

      // Completion settles it.
      await completePageWriteIntent(intent, async () => undefined);
      expect((await intentRow(intent.id)).status).toBe('completed');
      expect(await durableState(pageId)).toEqual({ state: 'none' });
    });

    it('a lost lease settles, cancels and releases nothing; recovery still requires a server-proven fence; a no-start fence still refuses the started intent', async () => {
      generousLossDecision();
      const actor = await insertUser();
      const admin = await insertAdmin();
      const pageId = await insertPage();
      const runtimeId = await getPageWriterRuntimeId();
      const admission = await admitPageRuntime(pageId, actor, 'collab_room');
      const intent = await reserveCommit(pageId, actor);
      await failAfterDispatch(intent);
      await expireLease(intent.id);
      // Everything a lost lease must leave alone, as it is now: the intent, its admission and its runtime.
      const snapshot = async () => ({
        intent: await intentRow(intent.id),
        admissions: (await query<{ id: string; released_at: Date | null }>(
          'SELECT id, released_at FROM page_runtime_admissions WHERE page_id = $1',
          [pageId],
        )).rows,
        runtime: (await query<{ row: unknown }>(
          'SELECT to_jsonb(r) AS row FROM page_writer_runtimes r WHERE runtime_id = $1',
          [runtimeId],
        )).rows[0]!.row,
        state: await durableState(pageId),
      });
      const before = await snapshot();
      expect(before.admissions).toEqual([{ id: admission.id, released_at: null }]);
      expect(before.intent).toMatchObject({ status: 'pending', settled_at: null });

      expect(await refusalOf(pageId)).toMatchObject({ leaseLossRecorded: true });
      // Nothing was settled, cancelled or released: only the state changed.
      const lost = { ...before, state: { state: 'unknown', intentId: intent.id } };
      expect(await snapshot()).toEqual(lost);

      // A lost lease is no fence: recovery still needs the server-proven fence of the owner.
      ensureCollabReconcilerRegistered();
      await expect(reconcilePageWriteIntent(intent.id, { actorId: admin, reason: 'Reconcile the Save whose lease was lost' }))
        .rejects.toMatchObject({ statusCode: 409, reason: 'runtime_not_safely_fenced' });
      expect(await snapshot()).toEqual(lost);

      // A fence from durable no-start evidence still refuses a runtime whose intent started.
      await expect(fencePageWriterRuntime({
        runtimeId,
        actorId: admin,
        reason: 'Fence the runtime whose Save lost its lease',
        mode: 'durable_no_started_effects',
      })).rejects.toMatchObject({ statusCode: 409, reason: 'runtime_effects_started' });
      expect(await snapshot()).toEqual(lost);
    });

    it.each(['renewal', 'marker'] as const)(
      'a bounded %s transaction whose client vanished after its UPDATE is ended by the server, which frees its locks',
      async (attempt) => {
        const directUrl = process.env.POSTGRES_URL!;
        // The attempt's deadline is also the server's idle timeout; it leaves a loaded machine time to queue the waiters.
        const deadlineMs = 5_000;
        leaseTimings({ ttlMs: 30_000, renewMs: 200, deadlineMs });
        shortMarkerTimings(deadlineMs, NO_RENEWAL_MS);
        const warn = vi.spyOn(logger, 'warn');
        const { pageId, intent } = attempt === 'renewal' ? await ownedCommit() : await dispatchedCommit();
        const observer = await directClient(directUrl);
        const held = Promise.withResolvers<HeldPostgresStatement>();
        /** What the held UPDATE would have changed, as the committed row shows it. */
        const intentNow = async (): Promise<{ expires: string | null; marked: boolean }> => {
          const result = await observer.query<{ expires: string | null; marked: boolean }>(
            `SELECT remote_effect_lease_expires_at::text AS expires, remote_effect_failed_at IS NOT NULL AS marked
               FROM page_write_intents WHERE id = $1`,
            [intent.id],
          );
          return result.rows[0]!;
        };

        const fired = await withPostgresWireFault(
          {
            kind: 'hold-after-statement',
            containing: attempt === 'renewal' ? RENEWAL_UPDATE : MARKER_UPDATE,
            onHeld: (statement) => held.resolve(statement),
          },
          async () => {
            let phase: RunningPhase | undefined;
            let recording: Promise<void> | undefined;
            if (attempt === 'renewal') phase = await startPhase(intent, PUBLISH_PHASE);
            else recording = declareCollabCommitUnknown(intent, () => undefined).record();
            const statement = await within(30_000, held.promise, 'the UPDATE was answered and its connection held');
            // What follows a vanished attempt must not take the row again by itself.
            vi.stubEnv('COLLAB_COMMIT_LEASE_RENEW_MS', String(NO_RENEWAL_MS));
            const before = await intentNow();
            expect(before.marked).toBe(false);

            // The session is idle in its transaction and holds its locks: waiters queue behind it.
            const queued: Array<{ client: pg.Client; granted: Promise<unknown> }> = [];
            const queue = async (sql: string, values: unknown[]): Promise<void> => {
              const client = await directClient(directUrl);
              await client.query('BEGIN');
              await client.query("SET LOCAL lock_timeout = '30s'");
              const pid = (client as ClientWithBackendPid).processID;
              const granted = client.query(sql, values);
              granted.catch(() => undefined);
              queued.push({ client, granted });
              expect(await waitForDatabaseConditionWithin(deadlineMs, async () => (
                await observer.query<{ blockers: number[] }>('SELECT pg_blocking_pids($1) AS blockers', [pid])
              ).rows[0]!.blockers.includes(statement.backendPid))).toBe(true);
            };
            await queue('SELECT 1 FROM page_write_intents WHERE id = $1 FOR UPDATE', [intent.id]);
            if (attempt === 'marker') await queue('SELECT pg_advisory_xact_lock($1, $2)', [PAGE_LIFECYCLE_LOCK_KEY, pageId]);

            // The client is gone; the server alone ends the session, at its idle timeout.
            await within(deadlineMs + 30_000, statement.serverClosed, 'the server ended the held session');
            expect(await waitForDatabaseConditionWithin(10_000, async () => (
              await observer.query<{ sessions: number }>(
                'SELECT count(*)::int AS sessions FROM pg_stat_activity WHERE pid = $1',
                [statement.backendPid],
              )
            ).rows[0]!.sessions === 0)).toBe(true);
            for (const waiter of queued) {
              await within(30_000, waiter.granted, 'the waiter was granted its lock');
              await waiter.client.query('ROLLBACK');
            }

            if (attempt === 'renewal') {
              // The row holds the value from before the attempt: its UPDATE never committed.
              expect((await intentNow()).expires).toBe(before.expires);
              await vi.waitFor(
                () => expect(logged(warn, 'collab.commit_lease_renewal_failed').length).toBeGreaterThanOrEqual(1),
                { timeout: 30_000 },
              );
              await phase!.finish();
            } else {
              // A later attempt's proof read decides: the marker is recorded, and only then is it proven.
              await recording;
              expect(await waitForDatabaseConditionWithin(30_000, async () => (await intentNow()).marked)).toBe(true);
              expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(false);
              expect(logged(warn, 'collab.commit_unknown_marker_failed').length).toBeGreaterThanOrEqual(1);
            }
          },
        );
        expect(fired).toBe(true);
      },
      90_000,
    );

    it('keeps the schedule margin: deadline < renew, renew + deadline ≤ ttl / 3 for the defaults', () => {
      vi.stubEnv('COLLAB_COMMIT_LEASE_TTL_MS', undefined);
      vi.stubEnv('COLLAB_COMMIT_LEASE_RENEW_MS', undefined);
      vi.stubEnv('COLLAB_COMMIT_LEASE_RENEW_DEADLINE_MS', undefined);
      const ttlMs = collabCommitLeaseTtlMs();
      const renewMs = collabCommitLeaseRenewMs();
      const deadlineMs = collabCommitLeaseRenewDeadlineMs();

      expect(deadlineMs).toBeLessThan(renewMs);
      expect(renewMs + deadlineMs).toBeLessThanOrEqual(ttlMs / 3);
    });

    it('a deciding runtime that acknowledged quiescence between its decision rounds records no loss; an active peer still does', async () => {
      const peer = await replica();
      generousLossDecision();
      const admin = await insertAdmin();
      const writer = await insertUser();
      const { pageId, intent } = await dispatchedCommit();
      await expireLease(intent.id);
      const warn = vi.spyOn(peer.logger, 'warn');
      const tab = recordingWs();

      // The replica's first writable join reads lease_expired and rolls its admission transaction
      // back; its next bounded transaction, the loss decision, is held at its BEGIN.
      const gate = gateQueries((statement, sent) => (
        statement.text.startsWith('BEGIN') && fencedReadRolledBack(sent) ? 'before' : null));
      const join = gate.run(() => peer.runtime.attachSocket(pageId, { id: 'w1', ws: tab.ws, userId: writer, writable: true }));
      join.catch(() => undefined);
      await within(30_000, gate.reached, "the replica's loss decision is held at its BEGIN");
      expect(readerAnswers(gate.statements)).toEqual(['lease_expired']);

      // Between its decision rounds the replica acknowledges quiescence: no admission or effect is left.
      const acknowledgment = await peer.admission.quiescePageWriterRuntime({
        actorId: admin,
        reason: 'Retire this runtime between its decision rounds',
      });
      expect(acknowledgment).toMatchObject({ runtimeId: peer.runtimeId });
      gate.resume();

      // The loss decision finds its own runtime retired: it records nothing and the join fails transiently.
      await expect(join).rejects.toMatchObject({ statusCode: 503, reason: 'collab_state_unavailable' });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ pageId, intentId: intent.id, err: expect.objectContaining({ reason: 'runtime_quiesced' }) }),
        'collab.commit_lease_decision_failed',
      );
      expect(tab.sent.some((frame) => Buffer.from(frame).toString('utf8').includes('writable_admission'))).toBe(false);
      expect((await leaseColumns(intent.id)).lost).toBeNull();

      // An active peer still records the loss, and refuses.
      expect(await refusalOf(pageId)).toMatchObject({ intentId: intent.id, leaseLossRecorded: true });
      expect((await leaseColumns(intent.id)).lost).not.toBeNull();
    });

    it('a receipt or a later phase start that commits between the expired read and the loss decision wins: no loss is recorded and the decision re-reads the competing outcome', async () => {
      generousLossDecision();
      leaseTimings({ renewMs: NO_RENEWAL_MS });
      const warn = vi.spyOn(logger, 'warn');
      /**
       * A decision whose expired read rolled back and whose recorder has sent nothing yet. The
       * `competitor` commits meanwhile, on connections of its own, through the production functions.
       */
      const decideAround = async (pageId: number, competitor: () => Promise<void>) => {
        const gate = gateQueries((statement, sent) => (
          statement.text.startsWith('BEGIN') && fencedReadRolledBack(sent) ? 'before' : null));
        try {
          const deciding = gate.run(() => refusalOf(pageId));
          deciding.catch(() => undefined);
          await within(30_000, gate.reached, 'the decision is held before its recorder');
          await competitor();
          gate.resume();
          const refusal = await deciding;
          return {
            refusal,
            answers: readerAnswers(gate.statements),
            lossRows: gate.statements.find((statement) => statement.text.includes(LOSS_UPDATE))?.rowCount,
          };
        } finally {
          gate.restore();
        }
      };

      // A receipt: the owner's operation returns and its receipt commits.
      const received = await ownedCommit();
      const receiving = await startPhase(received.intent, PUBLISH_PHASE);
      await expireLease(received.intent.id);
      const receipt = await decideAround(received.pageId, async () => {
        await receiving.finish();
        expect((await intentRow(received.intent.id)).remote_terminal_result).toEqual({ accepted: true });
      });
      expect(receipt.refusal).toBeNull();
      expect(receipt.lossRows).toBe(0);
      expect(receipt.answers).toEqual(['lease_expired', 'none']);
      expect((await leaseColumns(received.intent.id)).lost).toBeNull();

      // A later phase start: the upload ends and the next phase starts, which refreshes the lease.
      const media = await ownedCommit('collab.commit.confluence.media');
      const upload = await startPhase(media.intent, UPLOAD_PHASE);
      await expireLease(media.intent.id);
      const expired = (await leaseColumns(media.intent.id)).expires;
      const next: RunningPhase[] = [];
      const phaseStart = await decideAround(media.pageId, async () => {
        await upload.finish();
        next.push(await startPhase(media.intent, PUBLISH_PHASE));
        expect(await leaseIsLive(media.intent.id)).toBe(true);
        expect((await leaseColumns(media.intent.id)).expires).not.toBe(expired);
      });
      expect(phaseStart.refusal).toBeNull();
      expect(phaseStart.lossRows).toBe(0);
      // The re-read answers in_flight, and the shared-latch round of an in_flight Save follows it.
      expect(phaseStart.answers).toEqual(['lease_expired', 'in_flight', 'in_flight']);
      expect((await leaseColumns(media.intent.id)).lost).toBeNull();
      expect(logged(warn, 'collab.commit_lease_lost')).toHaveLength(0);
      await next[0]!.finish();
    });

    it('a recorder that already holds the page lifecycle lock is ordered first: the receipt waits, the loss commits, and the Save stays unknown after the receipt', async () => {
      generousLossDecision();
      leaseTimings({ renewMs: NO_RENEWAL_MS });
      const warn = vi.spyOn(logger, 'warn');
      const { pageId, intent } = await ownedCommit();
      const owner = await startPhase(intent, PUBLISH_PHASE);
      await expireLease(intent.id);

      // The recorder's own lock statement is answered: it holds the lock and has sent nothing more.
      const gate = gateQueries((statement, sent) => (
        statement.text === 'SELECT pg_advisory_xact_lock($1, $2)'
        && statement.values[0] === PAGE_LIFECYCLE_LOCK_KEY
        && statement.values[1] === pageId
        && fencedReadRolledBack(sent)
          ? 'after' : null));
      const deciding = gate.run(() => refusalOf(pageId));
      deciding.catch(() => undefined);
      const recorder = await within(30_000, gate.reached, 'the recorder holds the page lifecycle lock');

      // The owner's receipt starts and waits behind it.
      const receipt = owner.finish();
      receipt.catch(() => undefined);
      let waiting: BlockedSession[] = [];
      expect(await waitForDatabaseConditionWithin(30_000, async () => {
        waiting = await sessionsBlockedBy(recorder.pid);
        return waiting.length === 1;
      })).toBe(true);
      expect(waiting[0]!.query).toContain('pg_advisory_xact_lock');
      expect((await intentRow(intent.id)).remote_terminal_result).toBeNull();
      expect((await leaseColumns(intent.id)).lost).toBeNull();
      gate.resume();

      // The loss commits first; the receipt then commits and does not undo it.
      expect(await deciding).toMatchObject({ intentId: intent.id, leaseLossRecorded: true });
      await receipt;
      expect((await intentRow(intent.id)).remote_terminal_result).toEqual({ accepted: true });
      expect((await leaseColumns(intent.id)).lost).not.toBeNull();
      expect(await durableState(pageId)).toEqual({ state: 'unknown', intentId: intent.id });
      expect(await effectiveState(pageId, { unknownCommitIntentId: null }, anotherProcess(async () => false)))
        .toBe('unknown');
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ pageId, intentId: intent.id }),
        'collab.commit_lease_lost',
      );

      // Until the Save settles.
      await settleBySql(intent.id);
      expect(await durableState(pageId)).toEqual({ state: 'none' });
    });

    it('a marker attempt whose COMMIT is delayed past its deadline is decided by its proof read, whichever timeout ends it', async () => {
      // The deadline leaves the first attempt time to reach its COMMIT on a loaded machine.
      shortMarkerTimings(2_000, 100);
      const warn = vi.spyOn(logger, 'warn');
      const { pageId, intent } = await dispatchedCommit();

      // The JS send of the first marker transaction's COMMIT is held. The second attempt is held at
      // its BEGIN, so that the state after the first can be looked at.
      const gate = gateQueries((statement, sent) => {
        if (
          statement.text === 'COMMIT'
          && sent.some((previous) => previous.client === statement.client && previous.text.includes(MARKER_UPDATE))
        ) return 'before';
        const begins = sent.filter((previous) => previous.text.startsWith('BEGIN')).length;
        return statement.text.startsWith('BEGIN') && begins === 2 ? 'before' : null;
      }, 2);
      const declaration = declareCollabCommitUnknown(intent, () => undefined);
      const recording = gate.run(() => declaration.record());
      await within(30_000, gate.holds[0]!.reached, 'the first marker COMMIT is held');

      // The deadline ends the attempt; the proof read finds no marker, and the attempt counts as failed.
      await vi.waitFor(() => expect(logged(warn, 'collab.commit_unknown_marker_failed')).toHaveLength(1), { timeout: 30_000 });
      await within(30_000, gate.holds[1]!.reached, 'the second marker attempt is held at its BEGIN');
      // Whichever timeout ended it, no lock is left held, the row is not marked and the declaration is open.
      await pageLifecycleLockFreeWithin(pageId, '10s');
      expect((await intentRow(intent.id)).marker).toBeNull();
      expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(true);

      // The delayed COMMIT is finally sent, on a connection that is gone: it marks nothing.
      gate.holds[0]!.resume();
      await pageLifecycleLockFreeWithin(pageId, '10s');
      expect((await intentRow(intent.id)).marker).toBeNull();
      expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(true);

      // A later attempt records the marker; the proof read shows it and the process latch is released.
      gate.holds[1]!.resume();
      await recording;
      expect((await intentRow(intent.id)).marker).toBeInstanceOf(Date);
      expect(processCollabCommitLatches.locallyUnknown(intent.id)).toBe(false);
      expect(logged(warn, 'collab.commit_unknown_marker_failed')).toHaveLength(1);
    });
  });
});
