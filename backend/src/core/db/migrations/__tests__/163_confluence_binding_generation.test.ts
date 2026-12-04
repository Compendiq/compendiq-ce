import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPool, query } from '../../postgres.js';
import {
  insertTestRuntime, isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables,
} from '../../../../test-db-helper.js';

const available = await isDbAvailable();

/**
 * ee#354 — `pages.confluence_binding_generation` is database-owned on UPDATE:
 * it advances by exactly one on any change of `source` or `confluence_id` and
 * otherwise keeps its value, whatever the statement supplies. Generations are
 * read and seeded as text so no value passes through a JavaScript number.
 */
describe.skipIf(!available)('migration 163 Confluence binding generation (ee#354)', () => {
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await teardownTestDb(); });
  beforeEach(async () => { await truncateAllTables(); });

  async function insertConfluencePage(confluenceId = 'cf-163', generation?: string): Promise<number> {
    const r = await query<{ id: number }>(
      `INSERT INTO pages (source, confluence_id, space_key, title, body_html, body_text, version, remote_version
                          ${generation === undefined ? '' : ', confluence_binding_generation'})
       VALUES ('confluence', $1, 'DOCS', 'Bound', '<p>b</p>', 'b', 3, 3 ${generation === undefined ? '' : ', $2::bigint'})
       RETURNING id`,
      generation === undefined ? [confluenceId] : [confluenceId, generation],
    );
    return r.rows[0]!.id;
  }

  async function state(pageId: number): Promise<{ generation: string; content_revision: string }> {
    const r = await query<{ generation: string; content_revision: string }>(
      `SELECT confluence_binding_generation::text AS generation, content_revision::text
         FROM pages WHERE id = $1`,
      [pageId],
    );
    return r.rows[0]!;
  }

  async function generation(pageId: number): Promise<string> {
    return (await state(pageId)).generation;
  }

  it('is recorded, with the column shapes and the trigger the design names', async () => {
    const applied = await query("SELECT 1 FROM _migrations WHERE name = '163_confluence_binding_generation.sql'");
    expect(applied.rowCount).toBe(1);
    const columns = await query<{ table_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
      `SELECT table_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE (table_name, column_name) IN (('pages', 'confluence_binding_generation'),
                                            ('pending_sync_versions', 'binding_generation'))
        ORDER BY table_name`,
    );
    expect(columns.rows).toEqual([
      { table_name: 'pages', data_type: 'bigint', is_nullable: 'NO', column_default: '0' },
      { table_name: 'pending_sync_versions', data_type: 'bigint', is_nullable: 'YES', column_default: null },
    ]);
    const trigger = await query<{ tgname: string; def: string }>(
      `SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger
        WHERE tgrelid = 'pages'::regclass AND tgname = 'pages_confluence_binding_generation_guard'`,
    );
    expect(trigger.rows[0]?.def).toContain('BEFORE UPDATE OF source, confluence_id, confluence_binding_generation ON public.pages FOR EACH ROW');
    expect(trigger.rows[0]?.def).not.toContain('WHEN');
  });

  it('seeds 0 on an ordinary insert and keeps an explicit insert value', async () => {
    expect(await generation(await insertConfluencePage('cf-a'))).toBe('0');
    expect(await generation(await insertConfluencePage('cf-b', '41'))).toBe('41');
  });

  it('advances by exactly one on a source change, an id change, clearing and restoring the same id', async () => {
    const pageId = await insertConfluencePage();
    await query(`UPDATE pages SET confluence_id = 'cf-163-other' WHERE id = $1`, [pageId]);
    expect(await generation(pageId)).toBe('1');
    await query(`UPDATE pages SET source = 'standalone', confluence_id = NULL WHERE id = $1`, [pageId]);
    expect(await generation(pageId)).toBe('2');
    await query(`UPDATE pages SET source = 'confluence' WHERE id = $1`, [pageId]);
    expect(await generation(pageId)).toBe('3');
    await query(`UPDATE pages SET confluence_id = 'cf-163' WHERE id = $1`, [pageId]);
    expect(await generation(pageId)).toBe('4');
    await query(`UPDATE pages SET confluence_id = NULL WHERE id = $1`, [pageId]);
    expect(await generation(pageId)).toBe('5');
    await query(`UPDATE pages SET confluence_id = 'cf-163' WHERE id = $1`, [pageId]);
    expect(await generation(pageId)).toBe('6');
  });

  it('does not move on a body, title, version or trash update', async () => {
    const pageId = await insertConfluencePage();
    await query(`UPDATE pages SET body_html = '<p>edit</p>', body_text = 'edit' WHERE id = $1`, [pageId]);
    await query(`UPDATE pages SET title = 'Renamed' WHERE id = $1`, [pageId]);
    await query(`UPDATE pages SET version = version + 1, remote_version = 9 WHERE id = $1`, [pageId]);
    await query(`UPDATE pages SET deleted_at = NOW() WHERE id = $1`, [pageId]);
    await query(`UPDATE pages SET deleted_at = NULL WHERE id = $1`, [pageId]);
    expect(await generation(pageId)).toBe('0');
  });

  it('ignores a generation-only UPDATE that rewinds or advances, without moving content_revision', async () => {
    const pageId = await insertConfluencePage('cf-163', '7');
    const before = await state(pageId);
    await query(`UPDATE pages SET confluence_binding_generation = 2 WHERE id = $1`, [pageId]);
    expect(await state(pageId)).toEqual(before);
    await query(`UPDATE pages SET confluence_binding_generation = 99 WHERE id = $1`, [pageId]);
    expect(await state(pageId)).toEqual({ generation: '7', content_revision: before.content_revision });
  });

  it('ignores a rewound generation named with unchanged identity values', async () => {
    const pageId = await insertConfluencePage('cf-163', '7');
    const before = await state(pageId);
    await query(
      `UPDATE pages SET source = 'confluence', confluence_id = 'cf-163', confluence_binding_generation = 0 WHERE id = $1`,
      [pageId],
    );
    expect(await state(pageId)).toEqual(before);
  });

  it('a real rebind with a supplied generation yields OLD + 1', async () => {
    const pageId = await insertConfluencePage('cf-163', '7');
    await query(
      `UPDATE pages SET confluence_id = 'cf-163-new', confluence_binding_generation = 100 WHERE id = $1`,
      [pageId],
    );
    expect(await generation(pageId)).toBe('8');
    await query(
      `UPDATE pages SET confluence_id = 'cf-163', confluence_binding_generation = 3 WHERE id = $1`,
      [pageId],
    );
    expect(await generation(pageId)).toBe('9');
  });

  it('is lossless above 2^53', async () => {
    const pageId = await insertConfluencePage('cf-163', '9007199254740992');
    await query(`UPDATE pages SET confluence_id = 'cf-163-moved' WHERE id = $1`, [pageId]);
    expect(await generation(pageId)).toBe('9007199254740993');
  });

  it('commits no increment from a rolled-back identity change', async () => {
    const pageId = await insertConfluencePage();
    await expect(query(
      `UPDATE pages SET confluence_id = 'cf-163-x', source = 'not-a-source' WHERE id = $1`,
      [pageId],
    )).rejects.toThrow();
    expect(await generation(pageId)).toBe('0');
  });

  it('an identity change on a frozen page fails and moves neither counter', async () => {
    const pageId = await insertConfluencePage();
    const runtimeId = await insertTestRuntime();
    const intent = await query<{ id: string }>(
      `INSERT INTO page_write_intents (runtime_id, kind, page_ids, revisions, recovery_mode, effect)
       VALUES ($1, 'baseline.prepare', ARRAY[$2]::integer[], '{}'::jsonb, 'local_verified', '{"effectClass":"local"}'::jsonb)
       RETURNING id`,
      [runtimeId, pageId],
    );
    const baseline = await query<{ id: string }>(
      `INSERT INTO page_baselines
         (id, page_id, original_page_id, page_identity, version, content_revision, lifecycle_revision,
          manifest_digest, manifest, manifest_bytes, title, labels, total_bytes, reserved_bytes, status,
          prepared_by_name, preparation_intent_id, published_by_name, published_at, provenance, freeze_reason)
       SELECT gen_random_uuid(), p.id, p.id, '[]'::jsonb, p.version, p.content_revision, p.lifecycle_revision,
              repeat('a', 64), '[]'::jsonb, '\\x00'::bytea, p.title, p.labels, 0, 0, 'published',
              'tester', $2, 'tester', NOW(), 'manual_assertion', 'audit'
         FROM pages p WHERE p.id = $1
       RETURNING id`,
      [pageId, intent.rows[0]!.id],
    );
    await query(
      `UPDATE pages SET baseline_id = $2, frozen_version = version, frozen_at = NOW(), frozen_by_name = 'tester',
              freeze_reason = 'audit', freeze_provenance = 'manual_assertion', freeze_reported_signatories = '[]'::jsonb
        WHERE id = $1`,
      [pageId, baseline.rows[0]!.id],
    );
    const before = await state(pageId);

    await expect(query(`UPDATE pages SET confluence_id = 'cf-163-frozen' WHERE id = $1`, [pageId]))
      .rejects.toThrow(/page_is_frozen/);
    await expect(query(`UPDATE pages SET source = 'standalone', confluence_id = NULL WHERE id = $1`, [pageId]))
      .rejects.toThrow(/page_is_frozen/);
    expect(await state(pageId)).toEqual(before);
  });

  it('leaves queue rows that predate it NULL and pages already bound at 0', async () => {
    const pageId = await insertConfluencePage();
    const client = await getPool().connect();
    try {
      // Replay the migration over the pre-163 shapes. Rollback restores the
      // schema for other files sharing this worker database.
      await client.query('BEGIN');
      await client.query(`
        DROP TRIGGER pages_confluence_binding_generation_guard ON pages;
        DROP FUNCTION pages_confluence_binding_generation_guard();
        ALTER TABLE pages DROP COLUMN confluence_binding_generation;
        ALTER TABLE pending_sync_versions DROP COLUMN binding_generation;
      `);
      await client.query(
        `INSERT INTO pending_sync_versions (page_id, confluence_version, body_storage, body_html, body_text, sync_run_id)
         VALUES ($1, 4, '<p>q</p>', '<p>q</p>', 'q', gen_random_uuid())`,
        [pageId],
      );
      await client.query(await readFile(new URL('../163_confluence_binding_generation.sql', import.meta.url), 'utf8'));
      const queued = await client.query<{ binding_generation: string | null }>(
        'SELECT binding_generation::text FROM pending_sync_versions WHERE page_id = $1', [pageId],
      );
      expect(queued.rows).toEqual([{ binding_generation: null }]);
      const page = await client.query<{ generation: string }>(
        'SELECT confluence_binding_generation::text AS generation FROM pages WHERE id = $1', [pageId],
      );
      expect(page.rows).toEqual([{ generation: '0' }]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
