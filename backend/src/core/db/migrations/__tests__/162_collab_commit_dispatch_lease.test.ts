import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPool, query } from '../../postgres.js';
import {
  insertTestRuntime,
  isDbAvailable,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
} from '../../../../test-db-helper.js';

const dbAvailable = await isDbAvailable();

const LEASE_CHECK = 'page_write_intents_remote_effect_lease_check';
const LEASE_LOST_CHECK = 'page_write_intents_remote_effect_lease_lost_check';

/**
 * #2132 — `page_write_intents.remote_effect_lease_expires_at` is the dispatch lease of a
 * collaborative Save and `remote_effect_lease_lost_at` the recorded loss of it. Both are
 * additive: existing intents keep reading as before, without a lease.
 */
describe.skipIf(!dbAvailable)('migration 162 collaborative commit dispatch lease (#2132)', () => {
  beforeAll(async () => { await setupTestDb(); });
  beforeEach(async () => { await truncateAllTables(); });
  afterAll(async () => { await teardownTestDb(); });

  async function insertPage(): Promise<number> {
    const page = await query<{ id: number }>(
      `INSERT INTO pages (title, body_html, body_text, source, visibility)
       VALUES ('Lease', '<p>seed</p>', 'seed', 'standalone', 'shared') RETURNING id`,
    );
    return page.rows[0]!.id;
  }

  /**
   * A pending intent as the Save route leaves it: a collaborative commit dispatched or not, or the
   * dispatched remote effect of an ordinary Save.
   */
  async function insertIntent(
    pageId: number,
    runtimeId: string,
    shape: 'dispatched' | 'reserved' | 'ordinary',
    runner: { query: (sql: string, values?: unknown[]) => Promise<unknown> } = getPool(),
  ): Promise<string> {
    const id = crypto.randomUUID();
    const collaborative = shape !== 'ordinary';
    await runner.query(
      `INSERT INTO page_write_intents
         (id, runtime_id, kind, page_ids, revisions, recovery_mode, effect,
          effect_started_at, remote_effect_started_at)
       VALUES ($1, $2, $3, ARRAY[$4]::int[], '{}'::jsonb, $5,
               $6::jsonb, CASE WHEN $7::boolean THEN NOW() END, CASE WHEN $7::boolean THEN NOW() END)`,
      [
        id,
        runtimeId,
        collaborative ? 'collab.commit.confluence' : 'pages.update.confluence',
        pageId,
        collaborative ? 'remote_conditional' : 'remote_terminal_only',
        JSON.stringify(collaborative
          ? {
              effectClass: 'remote',
              pageId,
              confluenceId: 'cf-162',
              expectedRemoteVersion: '4',
              intendedStateDigest: 'a'.repeat(64),
            }
          : { effectClass: 'remote' }),
        shape !== 'reserved',
      ],
    );
    return id;
  }

  it('records two nullable timestamps without a default', async () => {
    const applied = await query<{ name: string }>(
      "SELECT name FROM _migrations WHERE name = '162_collab_commit_dispatch_lease.sql'",
    );
    expect(applied.rows).toHaveLength(1);
    const columns = await query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_name = 'page_write_intents'
          AND column_name IN ('remote_effect_lease_expires_at', 'remote_effect_lease_lost_at')
        ORDER BY column_name`,
    );
    expect(columns.rows).toEqual([
      {
        column_name: 'remote_effect_lease_expires_at',
        data_type: 'timestamp with time zone',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        column_name: 'remote_effect_lease_lost_at',
        data_type: 'timestamp with time zone',
        is_nullable: 'YES',
        column_default: null,
      },
    ]);
  });

  it('applies on a database at 161 and leaves every existing intent without a lease', async () => {
    const pageId = await insertPage();
    const otherPageId = await insertPage();
    const runtimeId = await insertTestRuntime();
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      // The state of a database migrated at the previous level.
      await client.query('DROP TRIGGER page_write_intents_lease_loss_is_final ON page_write_intents');
      await client.query('DROP FUNCTION page_write_intents_lease_loss_is_final()');
      await client.query(`ALTER TABLE page_write_intents DROP CONSTRAINT ${LEASE_LOST_CHECK}`);
      await client.query(`ALTER TABLE page_write_intents DROP CONSTRAINT ${LEASE_CHECK}`);
      await client.query(
        'ALTER TABLE page_write_intents DROP COLUMN remote_effect_lease_lost_at, DROP COLUMN remote_effect_lease_expires_at',
      );
      const dispatched = await insertIntent(pageId, runtimeId, 'dispatched', client);
      const reserved = await insertIntent(otherPageId, runtimeId, 'reserved', client);

      const migration = await readFile(
        new URL('../162_collab_commit_dispatch_lease.sql', import.meta.url), 'utf8',
      );
      await client.query(migration);

      const rows = await client.query<{
        id: string;
        status: string;
        remote_effect_lease_expires_at: Date | null;
        remote_effect_lease_lost_at: Date | null;
      }>(
        `SELECT id, status, remote_effect_lease_expires_at, remote_effect_lease_lost_at
           FROM page_write_intents ORDER BY created_at, id`,
      );
      expect(rows.rows).toHaveLength(2);
      expect(new Set(rows.rows.map((row) => row.id))).toEqual(new Set([dispatched, reserved]));
      for (const row of rows.rows) {
        expect(row).toMatchObject({
          status: 'pending',
          remote_effect_lease_expires_at: null,
          remote_effect_lease_lost_at: null,
        });
      }
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('marks both checks NOT VALID and enforces them for new writes', async () => {
    const runtimeId = await insertTestRuntime();
    const dispatched = await insertIntent(await insertPage(), runtimeId, 'dispatched');
    const reserved = await insertIntent(await insertPage(), runtimeId, 'reserved');
    const ordinary = await insertIntent(await insertPage(), runtimeId, 'ordinary');

    // No scan validated them: every older row has NULL in both columns and satisfies them anyway.
    const checks = await query<{ conname: string; convalidated: boolean }>(
      `SELECT conname, convalidated FROM pg_constraint
        WHERE conrelid = 'page_write_intents'::regclass AND conname IN ($1, $2)
        ORDER BY conname`,
      [LEASE_CHECK, LEASE_LOST_CHECK],
    );
    expect(checks.rows).toEqual([
      { conname: LEASE_CHECK, convalidated: false },
      { conname: LEASE_LOST_CHECK, convalidated: false },
    ]);

    // A lease needs a started remote effect of a collaborative commit.
    const lease = "UPDATE page_write_intents SET remote_effect_lease_expires_at = NOW() + interval '30 seconds' WHERE id = $1";
    await expect(query(lease, [reserved])).rejects.toMatchObject({ code: '23514', constraint: LEASE_CHECK });
    await expect(query(lease, [ordinary])).rejects.toMatchObject({ code: '23514', constraint: LEASE_CHECK });
    const newPageId = await insertPage();
    await expect(query(
      `INSERT INTO page_write_intents
         (id, runtime_id, kind, page_ids, revisions, recovery_mode, effect, remote_effect_lease_expires_at)
       VALUES ($1, $2, 'collab.commit.confluence', ARRAY[$3]::int[], '{}'::jsonb, 'remote_conditional',
               $4::jsonb, NOW() + interval '30 seconds')`,
      [
        crypto.randomUUID(),
        runtimeId,
        newPageId,
        JSON.stringify({
          effectClass: 'remote',
          pageId: newPageId,
          confluenceId: 'cf-162',
          expectedRemoteVersion: '4',
          intendedStateDigest: 'a'.repeat(64),
        }),
      ],
    )).rejects.toMatchObject({ code: '23514', constraint: LEASE_CHECK });

    // A loss needs a lease.
    await expect(query('UPDATE page_write_intents SET remote_effect_lease_lost_at = NOW() WHERE id = $1', [dispatched]))
      .rejects.toMatchObject({ code: '23514', constraint: LEASE_LOST_CHECK });

    // The shapes the columns are for are accepted.
    await query(lease, [dispatched]);
    await query('UPDATE page_write_intents SET remote_effect_lease_lost_at = NOW() WHERE id = $1', [dispatched]);
    const stored = await query<{ leased: boolean; lost: boolean; status: string }>(
      `SELECT remote_effect_lease_expires_at IS NOT NULL AS leased,
              remote_effect_lease_lost_at IS NOT NULL AS lost, status
         FROM page_write_intents WHERE id = $1`,
      [dispatched],
    );
    // Neither column settles anything.
    expect(stored.rows).toEqual([{ leased: true, lost: true, status: 'pending' }]);
  });

  it('refuses changing a recorded loss and allows recording it once', async () => {
    const dispatched = await insertIntent(await insertPage(), await insertTestRuntime(), 'dispatched');
    await query(
      "UPDATE page_write_intents SET remote_effect_lease_expires_at = NOW() - interval '1 second' WHERE id = $1",
      [dispatched],
    );
    const lostAt = async (): Promise<string | null> => (
      await query<{ lost: string | null }>(
        'SELECT remote_effect_lease_lost_at::text AS lost FROM page_write_intents WHERE id = $1',
        [dispatched],
      )
    ).rows[0]!.lost;
    expect(await lostAt()).toBeNull();

    // Recorded once.
    await query('UPDATE page_write_intents SET remote_effect_lease_lost_at = clock_timestamp() WHERE id = $1', [dispatched]);
    const recorded = await lostAt();
    expect(recorded).not.toBeNull();

    // Never cleared and never changed.
    const refused = { code: '55000', message: 'collab_commit_lease_loss_final' };
    await expect(query('UPDATE page_write_intents SET remote_effect_lease_lost_at = NULL WHERE id = $1', [dispatched]))
      .rejects.toMatchObject(refused);
    await expect(query(
      "UPDATE page_write_intents SET remote_effect_lease_lost_at = remote_effect_lease_lost_at + interval '1 second' WHERE id = $1",
      [dispatched],
    )).rejects.toMatchObject(refused);
    expect(await lostAt()).toBe(recorded);

    // A statement that does not name the column never meets the trigger: lease and marker still move.
    await query(
      `UPDATE page_write_intents
          SET remote_effect_lease_expires_at = NOW() + interval '1 hour', remote_effect_failed_at = NOW()
        WHERE id = $1`,
      [dispatched],
    );
    expect(await lostAt()).toBe(recorded);
  });
});
