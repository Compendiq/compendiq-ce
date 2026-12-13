import { randomUUID } from 'node:crypto';
import pg, { type PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
  isDbAvailable,
  waitWhilePending,
} from '../../test-db-helper.js';
import { getPool, query } from '../db/postgres.js';
import * as loader from '../enterprise/loader.js';
import { logger } from '../utils/logger.js';
import { inTransaction, lockPageLifecycle } from './page-write-admission.js';
import {
  fillVersionBody,
  snapshotLocalVersionBeforeOverwrite,
  upsertVersionMetadata,
} from './version-snapshot.js';
import { runPageVersionsRetention } from './data-retention-service.js';

// Verbatim statement from the base revision: negative control, not a rollout gate.
const LEGACY_DELETE = `
      DELETE FROM page_versions pv
       WHERE pv.id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (
             PARTITION BY page_id
             ORDER BY CASE WHEN source = 'confluence' AND body_html IS NULL
                           THEN edited_at ELSE COALESCE(edited_at, synced_at)
                      END DESC NULLS LAST, version_number DESC, source DESC
           ) AS rn
             FROM page_versions
         ) ranked WHERE rn > $1
       )
         AND NOT EXISTS (
           SELECT 1
             FROM page_baselines baseline
            WHERE baseline.version_snapshot_id = pv.id
         )
    `;

async function page(): Promise<number> {
  const result = await query<{ id: number }>(
    `INSERT INTO pages (space_key, title, source, version, body_html, body_text)
    VALUES ('RET', 'Live page', 'standalone', 1, '<p>live</p>', 'live') RETURNING id`,
  );
  return result.rows[0]!.id;
}

async function version(
  pageId: number,
  n: number,
  age = 200,
  options: {
    source?: 'local' | 'confluence';
    editedAge?: number;
    body?: string | null;
  } = {},
): Promise<string> {
  const result = await query<{ id: string }>(
    `INSERT INTO page_versions
    (page_id, source, version_number, title, body_html, body_text, synced_at, edited_at)
    VALUES ($1, $2, $3, $4, $5, 'history', NOW() - $6 * INTERVAL '1 day',
      CASE WHEN $7::int IS NULL THEN NULL ELSE NOW() - $7 * INTERVAL '1 day' END) RETURNING id`,
    [
      pageId,
      options.source ?? 'local',
      n,
      `v${n}`,
      options.body === undefined ? '<p>history</p>' : options.body,
      age,
      options.editedAge ?? null,
    ],
  );
  return result.rows[0]!.id;
}

async function ids(pageId: number): Promise<string[]> {
  const result = await query<{ id: string }>(
    'SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id',
    [pageId],
  );
  return result.rows.map(r => r.id);
}

async function heartbeat() {
  const result = await query<{ metadata: Record<string, unknown> }>(
    `SELECT metadata FROM audit_log
    WHERE action = 'RETENTION_PRUNED' AND resource_id = 'page_versions' ORDER BY id DESC LIMIT 1`,
  );
  return result.rows[0]!.metadata;
}

async function intent(client: PoolClient, pageId: number): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO page_write_intents (id, runtime_id, kind, page_ids, revisions, recovery_mode, effect)
    SELECT $1, 'retention-fixture', 'page.version_restore', ARRAY[id],
      jsonb_build_object(id::text, jsonb_build_object('contentRevision', content_revision::text,
        'lifecycleRevision', lifecycle_revision::text)), 'remote_conditional',
      jsonb_build_object('effectClass','remote','pageId',id,'confluenceId','fixture',
        'expectedRemoteVersion','1','intendedStateDigest',repeat('0',64),
        'targetVersion',1,'targetSource','local')
      FROM pages WHERE id = $2`,
    [id, pageId],
  );
  return id;
}

async function baseline(client: PoolClient, pageId: number, snapshotId: string) {
  const preparation = randomUUID();
  const baselineId = randomUUID();
  await client.query(
    `INSERT INTO page_write_intents (id, runtime_id, kind, page_ids, revisions,
    recovery_mode, effect, status, settled_at, settlement_reason, settlement_proof)
    SELECT $1, 'retention-fixture', 'baseline.prepare', ARRAY[id], jsonb_build_object(id::text,
      jsonb_build_object('contentRevision', content_revision::text, 'lifecycleRevision', lifecycle_revision::text)),
      'local_verified', jsonb_build_object('effectClass','local','baselineId',$2::text),
      'completed', NOW(), 'effect_committed', '{}'::jsonb FROM pages WHERE id = $3`,
    [preparation, baselineId, pageId],
  );
  await client.query(
    `INSERT INTO page_baselines (id, page_id, original_page_id, page_identity, version,
    content_revision, lifecycle_revision, manifest_digest, manifest, manifest_bytes, title, total_bytes,
    reserved_bytes, prepared_by_name, preparation_intent_id, version_snapshot_id)
    SELECT $1, id, id, '[]'::jsonb, 1, content_revision, lifecycle_revision, $2, '[]'::jsonb,
      convert_to('[]','UTF8'), 'v1', 0, 0, 'Retention test', $3, $4 FROM pages WHERE id = $5`,
    [baselineId, '0'.repeat(64), preparation, snapshotId, pageId],
  );
  return baselineId;
}

/** Pool.query uses callback checkout; lend only the transaction's promise checkout. */
function lendClient(client: PoolClient) {
  const pool = getPool();
  const original = pool.connect.bind(pool);
  let lent = false;
  return vi.spyOn(pool, 'connect').mockImplementation(((...args: unknown[]) => {
    if (args.length || lent) {
      return (original as (...args: unknown[]) => unknown)(...args);
    }
    lent = true;
    return Promise.resolve(client);
  }) as typeof pool.connect);
}

const available = await isDbAvailable();
describe.skipIf(!available)('page version age retention (#2118)', () => {
  beforeAll(async () => {
    await setupTestDb();
  });

  afterAll(async () => {
    await teardownTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    vi.spyOn(loader, 'getEnterpriseLoadState').mockReturnValue('community');
    vi.stubEnv('RETENTION_VERSIONS_MAX', '50');
    vi.stubEnv('RETENTION_PAGE_VERSIONS_DAYS', '90');
    await query(
      `INSERT INTO page_writer_runtimes (runtime_id, deployment_identity, ai_policy_enforcement_version)
      VALUES ('retention-fixture', '{"kind":"test"}'::jsonb, 1)`,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    { row: '7days', env: '365', days: 365 },
    { row: '7.5', env: '365', days: 365 },
    { row: null, env: '7days', days: 90 },
    { row: null, env: '7.5', days: 90 },
  ])('keeps history inside the fallback window for row=$row env=$env', async ({ row, env, days }) => {
    vi.stubEnv('RETENTION_PAGE_VERSIONS_DAYS', env);
    if (row !== null) {
      await query(
        `INSERT INTO admin_settings (setting_key, setting_value)
        VALUES ('page_versions_retention_days', $1)
        ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`,
        [row],
      );
    }
    const p = await page();
    const kept = await version(p, 1, days - 1);
    await version(p, 2, days + 1);

    expect(await runPageVersionsRetention()).toBe(1);
    expect(await ids(p)).toEqual([kept]);
    expect(await heartbeat()).toMatchObject({
      rows_pruned_by_age: 1,
      rows_pruned_by_count: 0,
      retention_days: days,
    });
  });

  it('expires every old body row including the only Local snapshot; preserves row-clock and bodyless exemptions (D1–D5)', async () => {
    const p = await page();
    const old = await version(p, 1, 200, { source: 'confluence', editedAge: 300 });
    const recentImport = await version(p, 2, 1, { source: 'confluence', editedAge: 300 });
    const future = await version(p, 3, 200, { source: 'confluence', editedAge: -10 });
    const bodyless = await version(p, 4, 200, {
      source: 'confluence',
      editedAge: 300,
      body: null,
    });
    const filled = await version(p, 5, 200, {
      source: 'confluence',
      editedAge: 300,
      body: null,
    });
    await fillVersionBody(p, 5, '<p>lazy fill today</p>', 'lazy fill today');
    const recentLocal = await version(p, 6, 10, { editedAge: 400 });
    await version(p, 7, 100);
    const boundary = await version(p, 8, 89);
    await version(p, 9, 91);
    const sole = await page();
    await version(sole, 1, 200);
    const infoLog = vi.spyOn(logger, 'info');

    expect(await runPageVersionsRetention()).toBe(5);
    expect(infoLog).toHaveBeenCalledWith(
      { deleted: 5, maxVersions: 50, retentionDays: 90 },
      'Page versions retention cleanup completed',
    );
    expect(await ids(p)).toEqual([recentImport, future, bodyless, recentLocal, boundary].sort());
    expect(await ids(sole)).toEqual([]);
    expect(
      await query('SELECT title, body_html FROM pages WHERE id = $1', [sole]),
    ).toMatchObject({
      rows: [{ title: 'Live page', body_html: '<p>live</p>' }],
    });
    expect(await heartbeat()).toMatchObject({
      rows_pruned: 5,
      rows_pruned_by_age: 5,
      rows_pruned_by_count: 0,
      retention_days: 90,
    });
    await upsertVersionMetadata(p, 4, 'v4', {
      editedAt: new Date(Date.now() - 300 * 86400000).toISOString(),
      author: null,
      message: null,
    });
    expect(await runPageVersionsRetention()).toBe(0);
    expect(await ids(p)).not.toContain(old);
    expect(await ids(p)).not.toContain(filled);
  });

  it('does not refresh the clock of an identical reused Local overwrite snapshot (D3)', async () => {
    const p = await page();
    await version(p, 1, 100);
    await inTransaction(async c => {
      await lockPageLifecycle(c, [p]);
      await c.query('SELECT id FROM pages WHERE id = $1 FOR UPDATE', [p]);
      await snapshotLocalVersionBeforeOverwrite(
        c,
        {
          id: p,
          version: 1,
          title: 'v1',
          body_html: '<p>history</p>',
          body_text: 'history',
        },
        'local',
      );
    });
    expect(await runPageVersionsRetention()).toBe(1);
    expect(await ids(p)).toEqual([]);
  });

  it('applies either limit, counts overlap once, and count-prunes bodyless rows', async () => {
    vi.stubEnv('RETENTION_VERSIONS_MAX', '1');
    const p = await page();
    await version(p, 1, 200);
    await version(p, 2, 1, { source: 'confluence', editedAge: 300, body: null });
    const newest = await version(p, 3, 1);
    expect(await runPageVersionsRetention()).toBe(2);
    expect(await ids(p)).toEqual([newest]);
    expect(await heartbeat()).toMatchObject({
      rows_pruned: 2,
      rows_pruned_by_age: 0,
      rows_pruned_by_count: 2,
    });
  });

  it.each([
    ['community', undefined, 2],
    ['enterprise', 'enterprise', 1],
    ['failed', 'enterprise_load_failed', 1],
    ['unloaded', 'edition_unknown', 1],
  ] as const)('runs the age rule only for %s; the count cap remains', async (state, skipped, deleted) => {
    vi.mocked(loader.getEnterpriseLoadState).mockReturnValue(state);
    vi.stubEnv('RETENTION_VERSIONS_MAX', '1');
    const p = await page();
    await version(p, 1, 200);
    await version(p, 2, 100);
    expect(await runPageVersionsRetention()).toBe(deleted);
    expect((await heartbeat()).age_rule_skipped).toBe(skipped);
  });

  it('an unreadable strict setting skips only age, not count', async () => {
    vi.stubEnv('RETENTION_VERSIONS_MAX', '1');
    const p = await page();
    await version(p, 1);
    const newest = await version(p, 2, 100);
    const pool = getPool();
    const original = pool.query.bind(pool);
    const spy = vi.spyOn(pool, 'query').mockImplementation(((sql: string, args?: unknown[]) => {
      if (sql.includes('SELECT setting_value') && args?.[0] === 'page_versions_retention_days') {
        return Promise.reject(new Error('unreadable'));
      }
      return original(sql, args);
    }) as typeof pool.query);
    expect(await runPageVersionsRetention()).toBe(1);
    spy.mockRestore();
    expect(await ids(p)).toEqual([newest]);
    expect(await heartbeat()).toMatchObject({
      age_rule_skipped: 'setting_unreadable',
      retention_days: null,
    });
  });

  it('keeps baseline-linked rows and pending-intent pages under both rules (D7)', async () => {
    vi.stubEnv('RETENTION_VERSIONS_MAX', '1');
    const p = await page();
    const protectedRow = await version(p, 1);
    await version(p, 2, 100);
    const q = await page();
    const pendingRow = await version(q, 1);
    await version(q, 2, 100);
    await inTransaction(async c => {
      await lockPageLifecycle(c, [p, q]);
      await baseline(c, p, protectedRow);
      await intent(c, q);
    });
    expect(await runPageVersionsRetention()).toBe(1);
    expect(await ids(p)).toEqual([protectedRow]);
    expect(await ids(q)).toContain(pendingRow);
  });

  it.each(['baseline', 'intent'] as const)('%s wins lifecycle serialization; sweep never unlinks or dispatches', async kind => {
    const p = await page();
    const target = await version(p, 1);
    const writer = await getPool().connect();
    try {
      // The writer holds the lifecycle lock while linking or reserving the target.
      await writer.query('BEGIN');
      await lockPageLifecycle(writer, [p]);
      if (kind === 'baseline') {
        await baseline(writer, p, target);
      } else {
        await intent(writer, p);
      }

      // The sweep skips the busy page without waiting on the writer's transaction.
      expect(await runPageVersionsRetention()).toBe(0);
      expect(await heartbeat()).toMatchObject({ pages_skipped_busy: 1 });
      await writer.query('COMMIT');

      // A fresh sweep sees the committed baseline link or pending reservation.
      expect(await runPageVersionsRetention()).toBe(0);
      expect(await ids(p)).toEqual([target]);
      if (kind === 'baseline') {
        expect(
          (await query('SELECT version_snapshot_id FROM page_baselines')).rows,
        ).toEqual([{ version_snapshot_id: target }]);
      } else {
        expect(
          (await query('SELECT status, remote_effect_started_at FROM page_write_intents')).rows,
        ).toEqual([{ status: 'pending', remote_effect_started_at: null }]);
      }
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
  });

  it.each(['baseline', 'intent'] as const)('sweep wins before %s: target recheck sees deletion, never a dangling reference', async kind => {
    const p = await page();
    const target = await version(p, 1);
    const sweepClient = await getPool().connect();
    const original = sweepClient.query.bind(sweepClient);
    const deleted = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    const spy = vi.spyOn(sweepClient, 'query').mockImplementation((async (sql: string, args?: unknown[]) => {
      if (sql === 'COMMIT') {
        spy.mockRestore();
      }
      const result = await original(sql, args);
      if (sql.includes('RETURNING l.by_count')) {
        deleted.resolve();
        await commit.promise;
      }
      return result;
    }) as typeof sweepClient.query);
    const connect = lendClient(sweepClient);
    const sweep = runPageVersionsRetention();
    let writer: PoolClient | undefined;
    try {
      // The sweep holds the lifecycle and deleted-row locks before COMMIT.
      await Promise.race([
        deleted.promise,
        sweep.then(() => {
          throw new Error('Sweep ended before the delete barrier');
        }),
      ]);
      connect.mockRestore();
      writer = await getPool().connect();
      await writer.query('BEGIN');
      if (kind === 'baseline') {
        // Freeze's try-lock refuses while the sweep owns the lifecycle lock.
        await expect(lockPageLifecycle(writer, [p], { tryLock: true })).rejects.toMatchObject({
          reason: 'freeze_busy',
        });
        await writer.query('ROLLBACK');
      } else {
        // A normal reservation waits behind the sweep's lifecycle lock.
        const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        const reserved = lockPageLifecycle(writer, [p]);
        await waitWhilePending(
          reserved,
          'reservation waiting behind sweep lifecycle lock',
          async () => (
            await query<{ blocked: boolean }>(
              'SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked',
              [pid],
            )
          ).rows[0]!.blocked,
        );
        commit.resolve();
        await reserved;
      }

      // Once the sweep commits, the writer's fresh target check sees deletion.
      commit.resolve();
      expect(await sweep).toBe(1);
      if (kind === 'baseline') {
        await writer.query('BEGIN');
        await lockPageLifecycle(writer, [p]);
      }
      expect(
        (await writer.query('SELECT id FROM page_versions WHERE id = $1', [target])).rows,
      ).toEqual([]);
      if (kind === 'baseline') {
        // Freeze creates its snapshot anew before linking it under the same lock.
        const recreated = (
          await writer.query<{ id: string }>(
            `INSERT INTO page_versions (page_id, source, version_number, title, body_html)
          VALUES ($1, 'local', 1, 'v1', '<p>history</p>') RETURNING id`,
            [p],
          )
        ).rows[0]!.id;
        await baseline(writer, p, recreated);
        await writer.query('COMMIT');
        expect(
          (await query('SELECT version_snapshot_id FROM page_baselines')).rows,
        ).toEqual([{ version_snapshot_id: recreated }]);
      } else {
        // Restore cannot reserve a vanished target, so nothing is dispatched.
        await writer.query('ROLLBACK');
        expect((await query('SELECT id FROM page_write_intents')).rows).toEqual([]);
      }
    } finally {
      commit.resolve();
      await sweep;
      spy.mockRestore();
      connect.mockRestore();
      if (writer) {
        await writer.query('ROLLBACK');
        writer.release();
      }
    }
  });

  // Seeding and draining more than the real 10,000-row batch can outlast
  // the default budget. The held lock, not elapsed time, proves the skip.
  it('limits lockable rows, drains multiple batches, and skips a held row without waiting', async () => {
    const p = await page();
    await query(
      `INSERT INTO page_versions (page_id, source, version_number, title, body_html, synced_at)
      SELECT $1, 'local', n, 'v' || n, '<p>old</p>', NOW() - INTERVAL '200 days' FROM generate_series(1,10051) n`,
      [p],
    );
    const held = (await query<{ id: string }>(
      'SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id LIMIT 1', [p],
    )).rows[0]!.id;
    await inTransaction(async (holder) => {
      // Bound even a broken sweep waiting on this row: never leave the next
      // test's TRUNCATE behind a holder abandoned by the test runner.
      await holder.query(`SET LOCAL idle_in_transaction_session_timeout = '90s'`);
      await holder.query('SELECT id FROM page_versions WHERE id = $1 FOR UPDATE', [held]);
      expect(await runPageVersionsRetention()).toBe(10050);
      expect(await ids(p)).toEqual([held]);
      expect(await heartbeat()).toMatchObject({ rows_pruned: 10050 });
    });

    // The next sweep can remove the row once its holder commits.
    expect(await runPageVersionsRetention()).toBe(1);
  }, 120_000);

  it('retains committed counts and emits a partial heartbeat when a later page fails', async () => {
    const p = await page();
    const q = await page();
    await version(p, 1);
    const remaining = await version(q, 1);
    const errorLog = vi.spyOn(logger, 'error');
    await query(`CREATE FUNCTION retention_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.page_id = ${q} THEN
          RAISE EXCEPTION 'test later statement';
        END IF;
        RETURN OLD;
      END
    $$`);
    await query('CREATE TRIGGER retention_test_fail BEFORE DELETE ON page_versions FOR EACH ROW EXECUTE FUNCTION retention_test_fail()');
    try {
      expect(await runPageVersionsRetention()).toBe(1);
      expect(await ids(p)).toEqual([]);
      expect(await ids(q)).toEqual([remaining]);
      expect(await heartbeat()).toMatchObject({
        rows_pruned: 1,
        rows_pruned_by_age: 1,
        partial: true,
      });
      expect(errorLog).toHaveBeenCalledWith(
        { pageId: q, sqlState: 'P0001' },
        'Page versions retention cleanup failed',
      );
    } finally {
      await query('DROP TRIGGER retention_test_fail ON page_versions');
      await query('DROP FUNCTION retention_test_fail()');
    }
  });

  it('advances discovery across page chunks, including chunks without candidates', async () => {
    await query(
      `INSERT INTO pages (space_key, title, source, version)
      SELECT 'RET', 'chunk ' || n, 'standalone', 1 FROM generate_series(1,1200) n`,
    );
    const last = (await query<{ id: number }>('SELECT max(id) AS id FROM pages')).rows[0]!.id;
    await version(last, 1);
    expect(await runPageVersionsRetention()).toBe(1);
    expect(await ids(last)).toEqual([]);
    expect(await heartbeat()).toMatchObject({ rows_pruned: 1 });
  });

  it.each(['still_beyond_cap', 'promoted', 'age_ineligible', 'bodyless', 'freshly_locked'] as const)(
    'rechecks locked inputs and makes a fresh later decision: %s', async change => {
      vi.stubEnv('RETENTION_VERSIONS_MAX', change === 'age_ineligible' || change === 'bodyless' ? '50' : '1');
      const p = await page();
      const target = await version(p, 1, 200, {
        source: 'confluence',
        editedAge: 300,
        body: change === 'bodyless' ? '<p>history</p>' : undefined,
      });
      await version(p, 2, 1);
      const gate = await getPool().connect();
      const sweeper = await getPool().connect();
      const pid = (await sweeper.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;

      // Hold a test gate so the sweep pauses after taking its deciding snapshot.
      await gate.query('BEGIN');
      await gate.query('SELECT pg_advisory_lock(2118001)');
      const original = sweeper.query.bind(sweeper);
      const spy = vi.spyOn(sweeper, 'query').mockImplementation(((sql: string, args?: unknown[]) => {
        if (sql === 'COMMIT') {
          spy.mockRestore();
        }
        if (!sql.includes('RETURNING l.by_count')) {
          return original(sql, args);
        }
        const gated = sql.replace('), locked AS MATERIALIZED (', `), gate AS MATERIALIZED (
          SELECT pg_advisory_xact_lock(2118001) FROM (SELECT count(*) FROM ranked) counted
        ), locked AS MATERIALIZED (`).replace(
          'FROM page_versions pv JOIN ranked r ON r.id = pv.id',
          'FROM page_versions pv JOIN ranked r ON r.id = pv.id CROSS JOIN gate',
        );
        return original(gated, [...args!.slice(0, 3), 1]);
      }) as typeof sweeper.query);
      const connect = lendClient(sweeper);
      const sweep = runPageVersionsRetention();
      try {
        await waitWhilePending(
          sweep,
          'ranked snapshot blocked on test gate',
          async () => (
            await gate.query<{ blocked: boolean }>(
              'SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked',
              [pid],
            )
          ).rows[0]!.blocked,
        );
        connect.mockRestore();

        // A second connection changes or locks the target after that snapshot.
        if (change === 'freshly_locked') {
          await gate.query('SELECT id FROM page_versions WHERE id = $1 FOR UPDATE', [target]);
        } else {
          await query(
            `UPDATE page_versions SET ${change === 'bodyless' ? 'body_html = NULL' : 'synced_at = NOW() - INTERVAL \'100 days\''}
          ${change === 'promoted' || change === 'age_ineligible' ? ', edited_at = NOW() + INTERVAL \'1 day\'' : ''} WHERE id = $1`,
            [target],
          );
        }

        // Release the query gate without releasing a freshly acquired row lock.
        await gate.query('SELECT pg_advisory_unlock(2118001)');
        if (change !== 'freshly_locked') {
          await gate.query('COMMIT');
        }
        await sweep;
        expect(await ids(p)).toContain(target);

        // The next statement decides again after every row lock has been released.
        await gate.query('COMMIT');
        spy.mockRestore();
        await runPageVersionsRetention();
        expect((await ids(p)).includes(target)).toBe(
          change !== 'still_beyond_cap' && change !== 'freshly_locked',
        );
      } finally {
        await gate.query('SELECT pg_advisory_unlock(2118001)');
        await gate.query('ROLLBACK');
        gate.release();
        await sweep;
        spy.mockRestore();
        connect.mockRestore();
      }
    },
  );

  it('the base-revision statement can delete a pending restore target (negative control)', async () => {
    vi.stubEnv('RETENTION_VERSIONS_MAX', '1');
    const p = await page();
    await version(p, 1);
    await version(p, 2, 1);
    await inTransaction(async c => {
      await lockPageLifecycle(c, [p]);
      await intent(c, p);
    });
    expect(await runPageVersionsRetention()).toBe(0);
    expect((await query(LEGACY_DELETE, [1])).rowCount).toBe(1);
    expect((await query('SELECT status FROM page_write_intents')).rows).toEqual([{ status: 'pending' }]);
  });

  it('the documented session check holds for a new connection, blocked legacy DELETE, and idle-after-rollback until disconnect', async () => {
    const p = await page();
    await version(p, 1);
    await version(p, 2, 1);
    const holder = await getPool().connect();
    const legacy = new pg.Client({ connectionString: process.env.POSTGRES_URL });
    const observer = new pg.Client({ connectionString: process.env.POSTGRES_URL });
    await observer.connect();
    await legacy.connect();
    const legacyPid = legacy.processID;
    const sessions = async () => {
      const result = await observer.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
      WHERE usename = current_user AND pid <> pg_backend_pid() AND pid = $1`,
        [legacyPid],
      );
      return result.rows;
    };
    try {
      // No SQL has been sent on legacy: statement text is not the release criterion.
      expect(await sessions()).toHaveLength(1);

      // Hold the table lock until the observer sees the legacy DELETE waiting.
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE page_versions IN ACCESS EXCLUSIVE MODE');
      await legacy.query('BEGIN');
      const deletion = legacy.query(LEGACY_DELETE, [1]);
      await waitWhilePending(
        deletion,
        'legacy sweep blocked on table lock',
        async () => (
          await observer.query<{ blocked: boolean }>(
            'SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked',
            [legacyPid],
          )
        ).rows[0]!.blocked,
      );
      expect(await sessions()).toHaveLength(1);

      // Even after the DELETE finishes and rolls back, the idle session keeps the hold.
      await holder.query('COMMIT');
      await deletion;
      await legacy.query('ROLLBACK');
      expect(await sessions()).toHaveLength(1);

      // Only disconnecting the legacy session clears the observer's check.
      await legacy.end();
      expect(await sessions()).toHaveLength(0);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await legacy.end().catch(() => undefined);
      await observer.end();
    }
  });
});
