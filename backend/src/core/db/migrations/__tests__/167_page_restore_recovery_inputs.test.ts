import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { query } from '../../postgres.js';
import {
  insertTestRuntime, isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables,
} from '../../../../test-db-helper.js';

const available = await isDbAvailable();

const DIGEST = 'a'.repeat(64);
/** One byte past the evidence bound: 3 bytes per UTF-16 unit of the matcher's 2,097,152-unit limit. */
const EVIDENCE_MAX_BYTES = 6_291_456;

/**
 * #2146 — migration 167: the storage digest of a history snapshot and the
 * inputs a Confluence-mode restore pins with its intent.
 */
describe.skipIf(!available)('migration 167 page restore recovery inputs (#2146)', () => {
  let runtimeId = '';
  let pageId = 0;

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await teardownTestDb(); });
  beforeEach(async () => {
    await truncateAllTables();
    runtimeId = await insertTestRuntime();
    const page = await query<{ id: number }>(
      `INSERT INTO pages (source, confluence_id, space_key, title, body_html, body_text, version, remote_version)
       VALUES ('confluence', 'cf-167', 'DOCS', 'Pinned', '<p>b</p>', 'b', 3, 3) RETURNING id`,
    );
    pageId = page.rows[0]!.id;
  });

  async function insertIntent(): Promise<string> {
    const id = randomUUID();
    await query(
      `INSERT INTO page_write_intents (id, runtime_id, kind, page_ids, revisions, recovery_mode, effect)
       SELECT $1, $2, 'page.version_restore', ARRAY[p.id],
              jsonb_build_object(p.id::text, jsonb_build_object(
                'contentRevision', p.content_revision::text, 'lifecycleRevision', p.lifecycle_revision::text)),
              'remote_conditional',
              jsonb_build_object('effectClass', 'remote', 'pageId', p.id, 'confluenceId', p.confluence_id,
                                 'expectedRemoteVersion', '3', 'intendedStateDigest', $4::text)
         FROM pages p WHERE p.id = $3`,
      [id, runtimeId, pageId, DIGEST],
    );
    return id;
  }

  async function pinCount(intentId: string): Promise<number> {
    const result = await query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM page_restore_recovery_inputs WHERE intent_id = $1',
      [intentId],
    );
    return Number(result.rows[0]!.count);
  }

  function insertSnapshot(source: 'confluence' | 'local', bodyHtml: string | null, digest: string | null) {
    return query(
      `INSERT INTO page_versions (page_id, source, version_number, title, body_html, source_storage_sha256)
       VALUES ($1, $2, 1, 'v1', $3, $4)`,
      [pageId, source, bodyHtml, digest],
    );
  }

  it('is recorded and adds a nullable digest column that existing snapshots leave empty', async () => {
    const applied = await query("SELECT 1 FROM _migrations WHERE name = '167_page_restore_recovery_inputs.sql'");
    expect(applied.rowCount).toBe(1);
    const column = await query<{ data_type: string; is_nullable: string; column_default: string | null }>(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'page_versions' AND column_name = 'source_storage_sha256'`,
    );
    expect(column.rows).toEqual([{ data_type: 'text', is_nullable: 'YES', column_default: null }]);
    await query(
      `INSERT INTO page_versions (page_id, source, version_number, title, body_html) VALUES ($1, 'confluence', 1, 'v1', '<p>x</p>')`,
      [pageId],
    );
    const stored = await query<{ source_storage_sha256: string | null }>(
      'SELECT source_storage_sha256 FROM page_versions WHERE page_id = $1',
      [pageId],
    );
    expect(stored.rows).toEqual([{ source_storage_sha256: null }]);
  });

  it('adds the digest CHECK under its own name without validating the existing rows, and enforces it for new and updated ones', async () => {
    // NOT VALID: adding it did not scan `page_versions` under the DDL lock. Every older row holds NULL and satisfies it.
    const check = await query<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint
        WHERE conrelid = 'page_versions'::regclass AND conname = 'page_versions_source_storage_sha256_check'`,
    );
    expect(check.rows).toEqual([{ convalidated: false }]);

    await expect(insertSnapshot('local', '<p>x</p>', DIGEST))
      .rejects.toMatchObject({ code: '23514', constraint: 'page_versions_source_storage_sha256_check' });
    await expect(insertSnapshot('confluence', '<p>x</p>', null)).resolves.toMatchObject({ rowCount: 1 });
    await expect(query(`UPDATE page_versions SET source_storage_sha256 = 'not a digest' WHERE page_id = $1`, [pageId]))
      .rejects.toMatchObject({ code: '23514', constraint: 'page_versions_source_storage_sha256_check' });
    await expect(query('UPDATE page_versions SET source_storage_sha256 = $2 WHERE page_id = $1', [pageId, DIGEST]))
      .resolves.toMatchObject({ rowCount: 1 });
  });

  it('accepts a digest only as 64 lower-case hex digits on a Confluence snapshot that has a body', async () => {
    await expect(insertSnapshot('confluence', '<p>x</p>', 'A'.repeat(64))).rejects.toMatchObject({ code: '23514' });
    await expect(insertSnapshot('confluence', '<p>x</p>', 'a'.repeat(63))).rejects.toMatchObject({ code: '23514' });
    await expect(insertSnapshot('local', '<p>x</p>', DIGEST)).rejects.toMatchObject({ code: '23514' });
    await expect(insertSnapshot('confluence', null, DIGEST)).rejects.toMatchObject({ code: '23514' });
    await expect(insertSnapshot('confluence', '', DIGEST)).resolves.toMatchObject({ rowCount: 1 });
  });

  it('pins inputs without evidence, and evidence only as a complete, bounded set', async () => {
    const insertPin = (columns: Record<string, unknown>) => {
      const names = Object.keys(columns);
      return (async () => query(
        `INSERT INTO page_restore_recovery_inputs (intent_id, ${names.join(', ')})
         VALUES ($1, ${names.map((_, index) => `$${index + 2}`).join(', ')})`,
        [await insertIntent(), ...Object.values(columns)],
      ))();
    };
    const evidence = {
      legacy_tasks: false, evidence_version: 2, evidence_storage: '<p>s</p>', evidence_destination_sha256: DIGEST,
    };
    // The live storage is pinned whole: it has no bound of its own.
    await expect(insertPin({ legacy_tasks: true, previous_storage: 'x'.repeat(EVIDENCE_MAX_BYTES + 1) }))
      .resolves.toMatchObject({ rowCount: 1 });
    await expect(insertPin({ legacy_tasks: false })).resolves.toMatchObject({ rowCount: 1 });
    await expect(insertPin({ ...evidence, evidence_space_key: 'DOCS' })).resolves.toMatchObject({ rowCount: 1 });
    await expect(insertPin({ ...evidence, evidence_storage: 'x'.repeat(EVIDENCE_MAX_BYTES) }))
      .resolves.toMatchObject({ rowCount: 1 });

    await expect(insertPin({ previous_storage: null })).rejects.toMatchObject({ code: '23502' });
    await expect(insertPin({ ...evidence, evidence_storage: 'x'.repeat(EVIDENCE_MAX_BYTES + 1) }))
      .rejects.toMatchObject({ code: '23514' });
    // Three-byte characters count as bytes, not as characters.
    await expect(insertPin({ ...evidence, evidence_storage: '€'.repeat(EVIDENCE_MAX_BYTES / 3 + 1) }))
      .rejects.toMatchObject({ code: '23514' });
    await expect(insertPin({ ...evidence, evidence_version: 0 })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPin({ ...evidence, evidence_version: null })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPin({ ...evidence, evidence_destination_sha256: null })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPin({ ...evidence, evidence_destination_sha256: 'not-a-digest' })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPin({ legacy_tasks: false, evidence_version: 2 })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPin({ legacy_tasks: false, evidence_space_key: 'DOCS' })).rejects.toMatchObject({ code: '23514' });
  });

  it('refuses a pin without an intent and a second pin of one intent', async () => {
    await expect(query(
      'INSERT INTO page_restore_recovery_inputs (intent_id, legacy_tasks) VALUES ($1, FALSE)',
      [randomUUID()],
    )).rejects.toMatchObject({ code: '23503' });
    const intentId = await insertIntent();
    await query('INSERT INTO page_restore_recovery_inputs (intent_id, legacy_tasks) VALUES ($1, FALSE)', [intentId]);
    await expect(query(
      'INSERT INTO page_restore_recovery_inputs (intent_id, legacy_tasks) VALUES ($1, TRUE)',
      [intentId],
    )).rejects.toMatchObject({ code: '23505' });
  });

  it.each(['completed', 'cancelled', 'reconciled_applied', 'reconciled_not_applied'])(
    'removes the pin when its intent settles as %s, in the settling transaction',
    async (status) => {
      const intentId = await insertIntent();
      const other = await insertIntent();
      for (const id of [intentId, other]) {
        await query(
          `INSERT INTO page_restore_recovery_inputs (intent_id, previous_storage, legacy_tasks) VALUES ($1, '<p>live</p>', FALSE)`,
          [id],
        );
      }
      await query(
        `UPDATE page_write_intents
            SET status = $2, settled_at = NOW(), settlement_reason = 'test_settled', settlement_proof = '{}'::jsonb
          WHERE id = $1`,
        [intentId, status],
      );
      expect(await pinCount(intentId)).toBe(0);
      expect(await pinCount(other)).toBe(1);
    },
  );

  it('keeps the pin while its intent stays pending, whatever else the row records', async () => {
    const intentId = await insertIntent();
    await query('INSERT INTO page_restore_recovery_inputs (intent_id, legacy_tasks) VALUES ($1, TRUE)', [intentId]);
    await query(
      `UPDATE page_write_intents
          SET effect_started_at = NOW(), remote_effect_started_at = NOW(), recovery_started_at = NOW(), status = 'pending'
        WHERE id = $1`,
      [intentId],
    );
    expect(await pinCount(intentId)).toBe(1);
  });

  it('keeps the pin when the settling transaction rolls back, and drops it with a deleted intent', async () => {
    const intentId = await insertIntent();
    await query('INSERT INTO page_restore_recovery_inputs (intent_id, legacy_tasks) VALUES ($1, TRUE)', [intentId]);
    // The settlement constraint refuses this statement after the trigger would have fired.
    await expect(query(`UPDATE page_write_intents SET status = 'completed' WHERE id = $1`, [intentId]))
      .rejects.toMatchObject({ code: '23514' });
    expect(await pinCount(intentId)).toBe(1);
    await query('DELETE FROM page_write_intents WHERE id = $1', [intentId]);
    expect(await pinCount(intentId)).toBe(0);
  });
});
