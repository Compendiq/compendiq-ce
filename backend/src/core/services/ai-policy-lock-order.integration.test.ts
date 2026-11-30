/**
 * #1981 — a policy write that purges derived AI state takes `page_embeddings`
 * before `pages`, the order every #1116 shadow-migration DDL block locks them
 * in (`LOCK TABLE page_embeddings, pages IN ACCESS EXCLUSIVE MODE`). Real
 * PostgreSQL; the DDL side is a second connection taking the same locks one
 * at a time, so each step can be observed.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import {
  isDbAvailable,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
  waitForDatabaseCondition,
} from '../../test-db-helper.js';
import { PAGE_LIFECYCLE_LOCK_KEY } from '../db/advisory-locks.js';
import { getPool, query } from '../db/postgres.js';
import { _resetAiPolicyActivationForTests, setAiPolicyEnforcementForTest } from './ai-policy-activation.js';
import { updatePageAiPolicies, type AiPolicyMutationResult } from './ai-policy-service.js';

const dbAvailable = await isDbAvailable();

describe.skipIf(!dbAvailable)('AI-policy write lock order against the #1116 DDL (#1981)', () => {
  beforeAll(setupTestDb);
  beforeEach(async () => {
    await truncateAllTables();
    await setAiPolicyEnforcementForTest(true);
  });
  afterAll(async () => {
    _resetAiPolicyActivationForTests();
    await teardownTestDb();
  });

  /** A visible, editable standalone page its owner may restrict, with one embedded chunk. */
  async function seedEmbeddedPage(): Promise<{ owner: string; pageId: number }> {
    const owner = randomUUID();
    await query(`INSERT INTO users (id, username, email, password_hash, role)
      VALUES ($1::uuid, $1::text, $1::text || '@test.invalid', 'x', 'user')`, [owner]);
    const page = await query<{ id: number }>(
      `INSERT INTO pages (title, version, source, visibility, created_by_user_id, ai_policy,
                          body_html, body_text, embedding_status, embedding_dirty, embedded_at)
       VALUES ('Lock order', 1, 'standalone', 'shared', $1, 'all',
               '<p>Lock order</p>', 'Lock order', 'embedded', FALSE, NOW())
       RETURNING id`,
      [owner],
    );
    const pageId = page.rows[0]!.id;
    await query(
      `INSERT INTO page_embeddings (page_id, chunk_index, chunk_text, embedding, metadata)
       VALUES ($1, 0, 'Lock order', $2::vector, '{}'::jsonb)`,
      [pageId, `[${new Array(1024).fill(0.1).join(',')}]`],
    );
    await query(
      'UPDATE pages SET page_avg_embedding = (SELECT AVG(embedding) FROM page_embeddings WHERE page_id = $1) WHERE id = $1',
      [pageId],
    );
    return { owner, pageId };
  }

  async function backendPid(client: PoolClient): Promise<number> {
    return (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  }

  /** Any session of this database currently queued behind `blockerPid`. */
  async function blockedBy(blockerPid: number): Promise<boolean> {
    return (await query<{ blocked: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                       WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))) AS blocked`,
      [blockerPid],
    )).rows[0]!.blocked;
  }

  it('a policy-to-none write queues for page_embeddings before it holds any pages lock', async () => {
    const { owner, pageId } = await seedEmbeddedPage();
    const ddl = await getPool().connect();
    let writing: Promise<AiPolicyMutationResult> | undefined;
    try {
      await ddl.query('BEGIN');
      // The first lock of a #1116 swap/abort/rollback/cleanup/start block.
      await ddl.query('LOCK TABLE page_embeddings IN ACCESS EXCLUSIVE MODE');
      const ddlPid = await backendPid(ddl);
      writing = updatePageAiPolicies(owner, 'none', [{ pageId, expectedRevision: 0 }]);
      void writing.catch(() => undefined); // asserted below; never an unhandled rejection
      // Observed on the policy transaction itself: an ungranted page_embeddings
      // relation lock, blocked by the DDL, on the backend that holds this
      // page's lifecycle lock (only the policy-write transaction takes it).
      const queued = await waitForDatabaseCondition(async () => (await query<{ queued: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_locks waiting
            WHERE waiting.locktype = 'relation'
              AND waiting.relation = 'page_embeddings'::regclass
              AND NOT waiting.granted
              AND $1 = ANY(pg_blocking_pids(waiting.pid))
              AND EXISTS (SELECT 1 FROM pg_locks held
                           WHERE held.pid = waiting.pid AND held.granted
                             AND held.locktype = 'advisory' AND held.objsubid = 2
                             AND held.classid = $2::oid AND held.objid = $3::oid)
         ) AS queued`,
        [ddlPid, PAGE_LIFECYCLE_LOCK_KEY, pageId],
      )).rows[0]!.queued);
      expect(queued).toBe(true);
      // The DDL's second lock. Granted now only if the queued writer holds no
      // lock on pages; on the old order (pages read and row-locked first) it
      // fails with 55P03, and without NOWAIT the two sides would deadlock.
      await ddl.query('LOCK TABLE pages IN ACCESS EXCLUSIVE MODE NOWAIT');
      await ddl.query('COMMIT');
    } catch (err) {
      await ddl.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      ddl.release();
      // Let a failed run's writer finish before the next test truncates.
      await writing?.catch(() => undefined);
    }

    await expect(writing).resolves.toMatchObject({ ok: true, rows: [{ pageId, policy: 'none' }] });
    const after = await query<{ ai_policy: string; embedding_status: string; avg: boolean; chunks: number }>(
      `SELECT ai_policy, embedding_status, page_avg_embedding IS NOT NULL AS avg,
              (SELECT COUNT(*)::int FROM page_embeddings WHERE page_id = $1) AS chunks
         FROM pages WHERE id = $1`,
      [pageId],
    );
    expect(after.rows[0]).toEqual({ ai_policy: 'none', embedding_status: 'policy_blocked', avg: false, chunks: 0 });
  }, 30_000);

  it('a non-purging change does not wait behind a SHARE lock on page_embeddings (a running CREATE INDEX)', async () => {
    const { owner, pageId } = await seedEmbeddedPage();
    const holder = await getPool().connect();
    let writing: Promise<AiPolicyMutationResult> | undefined;
    let settled = false;
    let blocked = false;
    let settledUnderLock = false;
    try {
      await holder.query('BEGIN');
      // The mode a plain CREATE INDEX (the shadow migration's first HNSW
      // build) holds on page_embeddings for its whole duration.
      await holder.query('LOCK TABLE page_embeddings IN SHARE MODE');
      const holderPid = await backendPid(holder);
      writing = updatePageAiPolicies(owner, 'local_only', [{ pageId, expectedRevision: 0 }]);
      void writing.finally(() => { settled = true; }).catch(() => undefined);
      await waitForDatabaseCondition(async () => settled || (blocked = await blockedBy(holderPid)));
      settledUnderLock = settled;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
      await writing?.catch(() => undefined);
    }

    expect(blocked).toBe(false);
    expect(settledUnderLock).toBe(true);
    await expect(writing).resolves.toMatchObject({ ok: true, rows: [{ pageId, policy: 'local_only' }] });
    const chunks = await query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM page_embeddings WHERE page_id = $1',
      [pageId],
    );
    expect(chunks.rows[0]!.count).toBe(1);
  }, 30_000);
});
