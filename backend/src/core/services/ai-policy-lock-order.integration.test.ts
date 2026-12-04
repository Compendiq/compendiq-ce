/**
 * #1981, #2153 — a transaction that can purge derived AI state takes
 * `page_embeddings` as its FIRST lock, the table every #1116 shadow-migration
 * DDL block locks first (`LOCK TABLE page_embeddings, pages IN ACCESS
 * EXCLUSIVE MODE`). Real PostgreSQL; the DDL side is a second connection
 * taking the same locks one at a time, so each step can be observed.
 *
 * Core owners and the lock-manager facts the rule rests on. The label,
 * recovery, sync and Notion owners are in
 * `ai-policy-purge-lock-order.writers.integration.test.ts`, the page routes in
 * `routes/knowledge/pages-crud.ai-policy-lock-order.http.test.ts`.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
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
import { reconcileDeferredIngestionPolicy } from './ai-policy-deferred-ingestion.js';
import { lockDerivedAiPurgeGuard } from './ai-policy-purge-guard.js';
import {
  AI_POLICY_LOCK_NAMESPACE,
  purgeDerivedAiState,
  purgeDerivedAiStateForPages,
  updatePageAiPolicies,
  type AiPolicyMutationResult,
} from './ai-policy-service.js';
import {
  completePageWriteIntent,
  reservePageWriteIntent,
  runPageWriteIntentEffect,
  withAiPolicyWriteTransaction,
  withPageHierarchyWriteTransaction,
  withPageWriteTransaction,
} from './page-write-admission.js';
import {
  backendPid,
  blockedBy,
  derivedState,
  DYNAMIC_FIRST_LOCK,
  embeddingChunks,
  expectFirstLockWitness,
  GUARD_STATEMENT,
  heldLocks,
  KNOWN_TARGET_FIRST_LOCK,
  ownVectorLocks,
  PURGED,
  runUnderHeldLock,
  seedEmbedding,
  vectorWaiterBlockedBy,
} from './ai-policy-lock-order.test-helpers.js';
import { captureEmbeddingArticle, settleEmbeddingArticle } from '../../domains/llm/services/embedding-article-stage.js';

const dbAvailable = await isDbAvailable();

const DDL_LOCK = 'LOCK TABLE page_embeddings, pages IN ACCESS EXCLUSIVE MODE';
const VECTORS_ALONE = 'LOCK TABLE page_embeddings IN ACCESS EXCLUSIVE MODE';
const INDEX_BUILD = 'LOCK TABLE page_embeddings IN SHARE MODE';

describe.skipIf(!dbAvailable)('AI-policy purge lock order against the #1116 DDL (#1981, #2153)', () => {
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
  async function seedEmbeddedPage(options: { notion?: boolean } = {}): Promise<{ owner: string; pageId: number; notionId: string }> {
    const owner = randomUUID();
    const notionId = randomUUID().replace(/-/g, '');
    await query(`INSERT INTO users (id, username, email, password_hash, role)
      VALUES ($1::uuid, $1::text, $1::text || '@test.invalid', 'x', 'user')`, [owner]);
    const page = await query<{ id: number }>(
      `INSERT INTO pages (title, version, source, visibility, created_by_user_id, ai_policy, space_key,
                          body_html, body_text, notion_page_id)
       VALUES ('Lock order', 1, 'standalone', 'shared', $1, 'all', 'DEV',
               '<p>Lock order</p>', 'Lock order', $2)
       RETURNING id`,
      [owner, options.notion ? notionId : null],
    );
    const pageId = page.rows[0]!.id;
    await seedEmbedding(pageId);
    return { owner, pageId, notionId };
  }

  /** A deferred `none` observation the reconciliation consumes: a purge no request names. */
  async function pendingNoneObservation(owner: string, notionId: string): Promise<void> {
    await query(
      `INSERT INTO ai_policy_deferred_ingestion (id, source, source_scope, source_id, observed_revision, policy, observed_by)
       VALUES ($1, 'notion', $2, $3, 'r1', 'none', $4)`,
      [randomUUID(), owner, notionId, owner],
    );
  }

  describe('first-lock witness', () => {
    it('a direct policy write to none waits for the vectors in ROW EXCLUSIVE holding nothing (known target, #1981)', async () => {
      const { owner, pageId } = await seedEmbeddedPage();
      const result = await expectFirstLockWitness(
        () => updatePageAiPolicies(owner, 'none', [{ pageId, expectedRevision: 0 }]),
        KNOWN_TARGET_FIRST_LOCK,
      );
      expect(result).toMatchObject({ ok: true, rows: [{ pageId, policy: 'none' }] });
      expect(await derivedState(pageId)).toEqual(PURGED);
    }, 30_000);

    it('deferred reconciliation of a pending none observation waits at the guard holding nothing (decision case)', async () => {
      const { owner, pageId, notionId } = await seedEmbeddedPage({ notion: true });
      await pendingNoneObservation(owner, notionId);
      const consumed = await expectFirstLockWitness(
        () => reconcileDeferredIngestionPolicy({ source: 'notion', sourceScope: owner, sourceId: notionId, pageId, userId: owner }),
        DYNAMIC_FIRST_LOCK,
      );
      expect(consumed).toBe(1);
      expect(await derivedState(pageId)).toEqual(PURGED);
    }, 30_000);

    it('purgeDerivedAiStateForPages waits at the guard before its AI-policy key', async () => {
      const { pageId } = await seedEmbeddedPage();
      const ddl = await getPool().connect();
      const other = await getPool().connect();
      let purging: Promise<void> | undefined;
      try {
        await ddl.query('BEGIN');
        await ddl.query(VECTORS_ALONE);
        const ddlPid = await backendPid(ddl);
        purging = purgeDerivedAiStateForPages([pageId]);
        void purging.catch(() => undefined);
        expect(await waitForDatabaseCondition(async () => (await vectorWaiterBlockedBy(ddlPid)) !== null)).toBe(true);
        const waiter = (await vectorWaiterBlockedBy(ddlPid))!;
        expect({ mode: waiter.mode, statement: waiter.statement, held: waiter.held })
          .toEqual({ mode: 'AccessShareLock', statement: GUARD_STATEMENT, held: [] });
        // While it waits, the page's AI-policy key is free for anyone else.
        await other.query('BEGIN');
        const key = await other.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock($1, $2) AS acquired', [AI_POLICY_LOCK_NAMESPACE, pageId],
        );
        expect(key.rows[0]!.acquired).toBe(true);
        await other.query('COMMIT');
        await ddl.query('LOCK TABLE pages IN ACCESS EXCLUSIVE MODE NOWAIT');
        await ddl.query('COMMIT');
      } catch (err) {
        await other.query('ROLLBACK').catch(() => undefined);
        await ddl.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        other.release();
        ddl.release();
        await purging?.catch(() => undefined);
      }
      await expect(purging).resolves.toBeUndefined();
      expect(await embeddingChunks(pageId)).toBe(0);
    }, 30_000);
  });

  describe('lock-manager mechanism (new API: not runnable on the base)', () => {
    /** A guarded transaction holding its guard and a `pages` row lock. */
    async function guardedWithRow(pageId: number): Promise<PoolClient> {
      const client = await getPool().connect();
      await client.query('BEGIN');
      await lockDerivedAiPurgeGuard(client);
      await client.query('SELECT id FROM pages WHERE id = $1 FOR UPDATE', [pageId]);
      return client;
    }

    /** The DDL statement, issued on its own session; resolves once it is observed queued on page_embeddings. */
    async function queueDdl(ddl: PoolClient): Promise<{ locking: Promise<unknown>; ddlPid: number }> {
      await ddl.query('BEGIN');
      const ddlPid = await backendPid(ddl);
      const locking = ddl.query(DDL_LOCK);
      void locking.catch(() => undefined);
      const queued = await waitForDatabaseCondition(async () => (await query<{ waiting: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = $1 AND locktype = 'relation'
                          AND relation = 'page_embeddings'::regclass AND NOT granted) AS waiting`, [ddlPid],
      )).rows[0]!.waiting);
      expect(queued).toBe(true);
      // Wrapped: an async function returning the promise itself would wait for it.
      return { locking, ddlPid };
    }

    it('(a) a guard holder purges and commits without waiting behind the DDL its guard blocks', async () => {
      const { pageId } = await seedEmbeddedPage();
      const guarded = await guardedWithRow(pageId);
      const ddl = await getPool().connect();
      let locking: Promise<unknown> | undefined;
      try {
        ({ locking } = await queueDdl(ddl));
        // The upgrade to ROW EXCLUSIVE is granted at once: no wait, so no 40P01.
        await purgeDerivedAiState(guarded, [pageId]);
        expect(await heldLocks(await backendPid(guarded))).toContain('relation:page_embeddings:RowExclusiveLock');
        await guarded.query('COMMIT');
        await locking;
        await ddl.query('COMMIT');
      } finally {
        await guarded.query('ROLLBACK').catch(() => undefined);
        guarded.release();
        await locking?.catch(() => undefined);
        await ddl.query('ROLLBACK').catch(() => undefined);
        ddl.release();
      }
      expect(await embeddingChunks(pageId)).toBe(0);
    }, 30_000);

    it('(b) an index build plus a queued DDL: guarded work proceeds or waits holding nothing, never 40P01', async () => {
      const { pageId } = await seedEmbeddedPage();
      const { pageId: otherPageId } = await seedEmbeddedPage();
      const index = await getPool().connect();
      const ddl = await getPool().connect();
      // Both took their guard (and a row of their own) before the DDL queues.
      const reader = await guardedWithRow(otherPageId);
      const purger = await guardedWithRow(pageId);
      const late = await getPool().connect();
      const pending: Array<Promise<unknown>> = [];
      try {
        await index.query('BEGIN');
        await index.query(INDEX_BUILD);
        const indexPid = await backendPid(index);
        const { locking, ddlPid } = await queueDdl(ddl);
        pending.push(locking);

        // Took its guard before the DDL queued and does not purge: completes.
        await reader.query('UPDATE pages SET labels = labels WHERE id = $1', [otherPageId]);
        await reader.query('COMMIT');

        // Purges: its DELETE waits for the index build (SHARE), not for the DDL.
        const purging = purgeDerivedAiState(purger, [pageId]).then(() => purger.query('COMMIT'));
        pending.push(purging);
        expect(await waitForDatabaseCondition(async () => (await query<{ waiting: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'relation' AND l.relation = 'page_embeddings'::regclass
                            AND NOT l.granted AND l.mode = 'RowExclusiveLock' AND $1 = ANY(pg_blocking_pids(l.pid))) AS waiting`,
          [indexPid],
        )).rows[0]!.waiting)).toBe(true);

        // Started while the DDL is queued: waits at its guard, holding nothing.
        await late.query('BEGIN');
        const latePid = await backendPid(late);
        const guarding = lockDerivedAiPurgeGuard(late).then(() => late.query('COMMIT'));
        pending.push(guarding);
        expect(await waitForDatabaseCondition(async () => (await vectorWaiterBlockedBy(ddlPid))?.pid === latePid)).toBe(true);
        const waiter = (await vectorWaiterBlockedBy(ddlPid))!;
        expect({ mode: waiter.mode, statement: waiter.statement, held: waiter.held })
          .toEqual({ mode: 'AccessShareLock', statement: GUARD_STATEMENT, held: [] });

        await index.query('ROLLBACK');
        await purging;
        await locking;
        await ddl.query('COMMIT');
        await guarding;
      } finally {
        await index.query('ROLLBACK').catch(() => undefined);
        for (const client of [reader, purger, ddl, late]) await client.query('ROLLBACK').catch(() => undefined);
        await Promise.allSettled(pending);
        for (const client of [index, reader, purger, ddl, late]) client.release();
      }
      expect(await embeddingChunks(pageId)).toBe(0);
    }, 30_000);
  });

  it('three parties: a writer queued at its guard holds no lifecycle lock, so a reader of pages never closes a cycle', async () => {
    const { owner, pageId, notionId } = await seedEmbeddedPage({ notion: true });
    await pendingNoneObservation(owner, notionId);
    const ddl = await getPool().connect();
    const third = await getPool().connect();
    let writing: Promise<number> | undefined;
    let ddlPages: Promise<unknown> | undefined;
    try {
      await ddl.query('BEGIN');
      await ddl.query(VECTORS_ALONE);
      const ddlPid = await backendPid(ddl);
      writing = reconcileDeferredIngestionPolicy({ source: 'notion', sourceScope: owner, sourceId: notionId, pageId, userId: owner });
      void writing.catch(() => undefined);
      expect(await waitForDatabaseCondition(async () => (await vectorWaiterBlockedBy(ddlPid)) !== null)).toBe(true);

      // A third session reads pages and takes the writer's page lifecycle lock without waiting.
      await third.query('BEGIN');
      await third.query('SELECT id FROM pages WHERE id = $1', [pageId]);
      const lifecycle = await third.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock($1, $2) AS acquired', [PAGE_LIFECYCLE_LOCK_KEY, pageId],
      );
      expect(lifecycle.rows[0]!.acquired).toBe(true);

      // The DDL's pages lock waits for the reader only, and is granted once it ends.
      ddlPages = ddl.query('LOCK TABLE pages IN ACCESS EXCLUSIVE MODE');
      void ddlPages.catch(() => undefined);
      const thirdPid = await backendPid(third);
      expect(await waitForDatabaseCondition(async () => (await query<{ waiting: boolean }>(
        `SELECT $2 = ANY(pg_blocking_pids($1)) AS waiting`, [ddlPid, thirdPid],
      )).rows[0]!.waiting)).toBe(true);
      await third.query('COMMIT');
      await ddlPages;
      await ddl.query('COMMIT');
    } catch (err) {
      await third.query('ROLLBACK').catch(() => undefined);
      await ddl.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      await ddlPages?.catch(() => undefined);
      third.release();
      ddl.release();
      await writing?.catch(() => undefined);
    }
    await expect(writing).resolves.toBe(1);
    expect(await derivedState(pageId)).toEqual(PURGED);
  }, 30_000);

  describe('no lock on page_embeddings where nothing can purge', () => {
    it('a non-purging policy change does not wait behind a SHARE lock on page_embeddings (a running CREATE INDEX)', async () => {
      const { owner, pageId } = await seedEmbeddedPage();
      const run = await runUnderHeldLock(INDEX_BUILD,
        () => updatePageAiPolicies(owner, 'local_only', [{ pageId, expectedRevision: 0 }]));
      expect(run.blocked).toBe(false);
      expect(run.settledUnderLock).toBe(true);
      await expect(run.outcome).resolves.toMatchObject({ ok: true, rows: [{ pageId, policy: 'local_only' }] });
      expect(await embeddingChunks(pageId)).toBe(1);
    }, 30_000);

    it.each(['all', 'local_only'] as const)(
      'a direct policy write to %s completes while page_embeddings alone is held ACCESS EXCLUSIVE', async (policy) => {
        // `all` on an `all` page is an explicit reassertion: a revisioned write that cannot purge.
        const { owner, pageId } = await seedEmbeddedPage();
        const run = await runUnderHeldLock(VECTORS_ALONE,
          () => updatePageAiPolicies(owner, policy, [{ pageId, expectedRevision: 0 }]));
        expect(run.blocked).toBe(false);
        expect(run.settledUnderLock).toBe(true);
        await expect(run.outcome).resolves.toMatchObject({ ok: true, rows: [{ pageId, policy }] });
      }, 30_000);

    it('the shared transaction helpers without the option take no page_embeddings lock', async () => {
      const { owner, pageId } = await seedEmbeddedPage();
      // The intent is on a page of its own: a pending intent fences the policy write's page.
      const { pageId: intentPageId } = await seedEmbeddedPage();
      const intent = await reservePageWriteIntent({
        pageIds: [intentPageId], kind: 'baseline.prepare', actorId: owner,
        effect: { effectClass: 'local', baselineId: randomUUID() },
      });
      await runPageWriteIntentEffect(intent, { kind: 'local' }, async () => undefined);
      const run = await runUnderHeldLock(VECTORS_ALONE, async () => ({
        write: await withPageWriteTransaction([pageId], ownVectorLocks),
        hierarchy: await withPageHierarchyWriteTransaction(ownVectorLocks),
        policy: await withAiPolicyWriteTransaction([pageId], ownVectorLocks),
        completion: await completePageWriteIntent(intent, ownVectorLocks),
      }));
      expect(run.blocked).toBe(false);
      expect(run.settledUnderLock).toBe(true);
      await expect(run.outcome).resolves.toEqual({ write: [], hierarchy: [], policy: [], completion: [] });
    }, 30_000);
  });

  it('settlement preservation: a direct none write queued for the vectors does not hold up a non-vector settlement (#1981)', async () => {
    const { owner, pageId } = await seedEmbeddedPage();
    await query('UPDATE pages SET embedding_dirty = TRUE WHERE id = $1', [pageId]);
    const article = await captureEmbeddingArticle(pageId, 'Lock order', 'DEV', '<p>Lock order</p>');
    const index = await getPool().connect();
    let writing: Promise<AiPolicyMutationResult> | undefined;
    let settledUnderIndex = false;
    try {
      await index.query('BEGIN');
      await index.query(INDEX_BUILD);
      const indexPid = await backendPid(index);
      writing = updatePageAiPolicies(owner, 'none', [{ pageId, expectedRevision: 0 }]);
      void writing.catch(() => undefined);
      expect(await waitForDatabaseCondition(async () => blockedBy(indexPid))).toBe(true);
      // The real non-inference settlement (no `lockVectorTables`): shared
      // AI-policy key, then the page row. It finishes before SHARE is released.
      const settled = await Promise.race([
        settleEmbeddingArticle(article, async (client) => {
          await client.query(`UPDATE pages SET embedding_status = 'failed', embedding_error = 'settled' WHERE id = $1`, [pageId]);
        }),
        delay(10_000).then(() => 'timed out' as const),
      ]);
      settledUnderIndex = settled === true;
    } finally {
      await index.query('ROLLBACK').catch(() => undefined);
      index.release();
      await writing?.catch(() => undefined);
    }
    expect(settledUnderIndex).toBe(true);
    await expect(writing).resolves.toMatchObject({ ok: true, rows: [{ pageId, policy: 'none' }] });
    expect(await derivedState(pageId)).toEqual(PURGED);
  }, 30_000);
});
