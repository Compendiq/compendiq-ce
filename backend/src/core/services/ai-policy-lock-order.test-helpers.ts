/**
 * Lock witnesses for the #1116 DDL order (#1981, #2153). Every #1116 DDL
 * block locks `page_embeddings`, then `pages`, ACCESS EXCLUSIVE. The tests
 * play the DDL on a second connection one lock at a time, so the writer's
 * state between the two can be observed in `pg_locks` and `pg_stat_activity`.
 */
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { expect } from 'vitest';
import type { PoolClient } from 'pg';
import { waitWhilePending } from '../../test-db-helper.js';
import { getPool, query } from '../db/postgres.js';

/** The dynamic owner's first statement (#2153). Spelled out: the tests pin the text. */
export const GUARD_STATEMENT = 'LOCK TABLE page_embeddings IN ACCESS SHARE MODE';
/** The known-target `none` writer's first statement (#1981). */
export const KNOWN_TARGET_STATEMENT = 'LOCK TABLE page_embeddings, pages IN ROW EXCLUSIVE MODE';

export async function backendPid(client: PoolClient): Promise<number> {
  return (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
}

/** Any session of this database currently queued behind `blockerPid`. */
export async function blockedBy(blockerPid: number): Promise<boolean> {
  return (await query<{ blocked: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                     WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))) AS blocked`,
    [blockerPid],
  )).rows[0]!.blocked;
}

export type VectorWaiter = {
  pid: number;
  /** The mode it waits for on `page_embeddings`. */
  mode: string;
  /** Its current statement. */
  statement: string;
  /** Every granted heavyweight lock except its own virtual transaction id. */
  held: string[];
};

/** Every granted heavyweight lock of `pid` except its own virtual transaction id. */
export async function heldLocks(pid: number): Promise<string[]> {
  const held = await query<{ lock: string }>(
    `SELECT locktype || ':' || COALESCE(relation::regclass::text,
              classid::text || '/' || objid::text || '/' || objsubid::text,
              transactionid::text, virtualxid, '') || ':' || mode AS lock
       FROM pg_locks
      WHERE pid = $1 AND granted
        AND NOT (locktype = 'virtualxid' AND virtualxid = virtualtransaction)
      ORDER BY 1`,
    [pid],
  );
  return held.rows.map((row) => row.lock);
}

/**
 * The one backend whose `page_embeddings` relation lock is ungranted and blocked by `blockerPid`.
 *
 * Its statement is read in a second query, after its lock was seen waiting.
 * One statement reads `pg_stat_activity` and `pg_locks` at two moments, so a
 * join of the two could pair the queued lock with the statement the backend
 * ran just before (its `BEGIN`). The backend stays blocked until the caller
 * lets go of `blockerPid`'s lock, so the later read is the waiting statement.
 */
export async function vectorWaiterBlockedBy(blockerPid: number): Promise<VectorWaiter | null> {
  const waiting = await query<{ pid: number; mode: string }>(
    `SELECT l.pid, l.mode
       FROM pg_locks l
      WHERE l.locktype = 'relation' AND l.relation = 'page_embeddings'::regclass
        AND NOT l.granted AND $1 = ANY(pg_blocking_pids(l.pid))`,
    [blockerPid],
  );
  if (waiting.rows.length === 0) return null;
  if (waiting.rows.length > 1) throw new Error(`expected one writer behind the DDL, found ${waiting.rows.length}`);
  const { pid, mode } = waiting.rows[0]!;
  const activity = await query<{ statement: string }>('SELECT query AS statement FROM pg_stat_activity WHERE pid = $1', [pid]);
  // Gone between the two reads (it gave up waiting): not a waiter.
  if (activity.rows.length === 0) return null;
  return { pid, mode, statement: activity.rows[0]!.statement, held: await heldLocks(pid) };
}

export type FirstLock = { mode: 'AccessShareLock' | 'RowExclusiveLock'; statement: string };
export const DYNAMIC_FIRST_LOCK: FirstLock = { mode: 'AccessShareLock', statement: GUARD_STATEMENT };
export const KNOWN_TARGET_FIRST_LOCK: FirstLock = { mode: 'RowExclusiveLock', statement: KNOWN_TARGET_STATEMENT };

/**
 * The first-lock witness (design 5.7). A DDL session holds `page_embeddings`
 * ACCESS EXCLUSIVE; `start` begins the write. The backend that queues on
 * `page_embeddings` behind the DDL must wait in `expected.mode` at
 * `expected.statement` and hold nothing but its virtual transaction id. Then
 * the DDL takes `pages` ACCESS EXCLUSIVE NOWAIT (granted only if the writer
 * holds no `pages` lock; see `takePagesNowait`) and commits, and the write's
 * own outcome is returned.
 */
export async function expectFirstLockWitness<T>(
  start: () => Promise<T>,
  expected: FirstLock,
  /** Asserts which transaction of the operation is the one waiting, while it still waits. */
  onWaiter?: (waiter: VectorWaiter) => Promise<void>,
): Promise<T> {
  const ddl = await getPool().connect();
  let running: Promise<T> | undefined;
  try {
    await ddl.query('BEGIN');
    await ddl.query('LOCK TABLE page_embeddings IN ACCESS EXCLUSIVE MODE');
    const ddlPid = await backendPid(ddl);
    running = start();
    void running.catch(() => undefined); // awaited by the caller; never an unhandled rejection
    let waiter: VectorWaiter | null = null;
    await waitWhilePending(running, 'the write to queue for page_embeddings behind the DDL', async () => {
      waiter = await vectorWaiterBlockedBy(ddlPid);
      return waiter !== null;
    });
    const seen = waiter as unknown as VectorWaiter;
    expect({ mode: seen.mode, statement: seen.statement, held: seen.held })
      .toEqual({ mode: expected.mode, statement: expected.statement, held: [] });
    await onWaiter?.(seen);
    await takePagesNowait(ddl, ddlPid, seen.pid);
    await ddl.query('COMMIT');
  } catch (err) {
    await ddl.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    ddl.release();
    // A failed run's writer finishes before the next test truncates.
    await running?.catch(() => undefined);
  }
  return running!;
}

/**
 * The DDL's second lock, never waiting. A refusal caused by the writer (it
 * holds a `pages` lock) fails at once; one caused by another session (an
 * autovacuum or autoanalyze of `pages` holds SHARE UPDATE EXCLUSIVE) is
 * retried for up to two seconds from a savepoint, so the DDL keeps
 * `page_embeddings` throughout and the writer stays queued behind it.
 */
export async function takePagesNowait(ddl: PoolClient, ddlPid: number, writerPid: number): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    await ddl.query('SAVEPOINT take_pages');
    try {
      await ddl.query('LOCK TABLE pages IN ACCESS EXCLUSIVE MODE NOWAIT');
      return;
    } catch (err) {
      await ddl.query('ROLLBACK TO SAVEPOINT take_pages');
      const holders = await query<{ pid: number; backend_type: string; mode: string }>(
        `SELECT l.pid, a.backend_type, l.mode FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE l.locktype = 'relation' AND l.relation = 'pages'::regclass AND l.granted AND l.pid <> $1`,
        [ddlPid],
      );
      if (attempt >= 40 || holders.rows.some((holder) => holder.pid === writerPid)) {
        throw new Error(`pages lock refused; holders ${JSON.stringify(holders.rows)}`, { cause: err });
      }
      await delay(50);
    }
  }
}

/**
 * Hold `lockSql` on another session while `start` runs. Returns whether the
 * operation settled while the lock was still held, whether anything queued
 * behind the holder, and the operation's outcome after the release.
 */
export async function runUnderHeldLock<T>(
  lockSql: string,
  start: () => Promise<T>,
): Promise<{ settledUnderLock: boolean; blocked: boolean; outcome: Promise<T> }> {
  const holder = await getPool().connect();
  let running: Promise<T> | undefined;
  let settled = false;
  let blocked = false;
  let settledUnderLock = false;
  try {
    await holder.query('BEGIN');
    await holder.query(lockSql);
    const holderPid = await backendPid(holder);
    running = start();
    void running.finally(() => { settled = true; }).catch(() => undefined);
    const deadline = Date.now() + 10_000;
    while (!settled && !(blocked = await blockedBy(holderPid)) && Date.now() < deadline) {
      await delay(25);
    }
    // One more turn so a write that settled with the last probe is recorded.
    await nextTurn();
    settledUnderLock = settled;
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
    await running?.catch(() => undefined);
  }
  return { settledUnderLock, blocked, outcome: running! };
}

/** The relation locks this transaction holds on `page_embeddings` (none for an ordinary write). */
export async function ownVectorLocks(client: Pick<PoolClient, 'query'>): Promise<string[]> {
  const own = await client.query<{ mode: string }>(
    `SELECT mode FROM pg_locks
      WHERE pid = pg_backend_pid() AND locktype = 'relation' AND relation = 'page_embeddings'::regclass
      ORDER BY 1`,
  );
  return own.rows.map((row) => row.mode);
}

export async function embeddingChunks(pageId: number): Promise<number> {
  return (await query<{ count: number }>(
    'SELECT COUNT(*)::int AS count FROM page_embeddings WHERE page_id = $1', [pageId],
  )).rows[0]!.count;
}

/** One embedded chunk plus the materialized average, as a page the embedder finished. */
export async function seedEmbedding(pageId: number): Promise<void> {
  await query(
    `INSERT INTO page_embeddings (page_id, chunk_index, chunk_text, embedding, metadata)
     VALUES ($1, 0, 'Lock order', $2::vector, '{}'::jsonb)`,
    [pageId, `[${new Array(1024).fill(0.1).join(',')}]`],
  );
  await query(
    `UPDATE pages SET page_avg_embedding = (SELECT AVG(embedding) FROM page_embeddings WHERE page_id = $1),
                      embedding_status = 'embedded', embedding_dirty = FALSE, embedded_at = NOW()
      WHERE id = $1`,
    [pageId],
  );
}

/** What a purge leaves (`purgeDerivedAiState`): no chunk, no average, the stage policy-blocked. */
export async function derivedState(pageId: number): Promise<{ ai_policy: string; embedding_status: string; avg: boolean; chunks: number }> {
  return (await query<{ ai_policy: string; embedding_status: string; avg: boolean; chunks: number }>(
    `SELECT ai_policy, embedding_status, page_avg_embedding IS NOT NULL AS avg,
            (SELECT COUNT(*)::int FROM page_embeddings WHERE page_id = $1) AS chunks
       FROM pages WHERE id = $1`,
    [pageId],
  )).rows[0]!;
}

export const PURGED = { ai_policy: 'none', embedding_status: 'policy_blocked', avg: false, chunks: 0 };
