import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { query, runMigrations } from '../../postgres.js';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../../../test-db-helper.js';

const available = await isDbAvailable();

const MIGRATION = '164_body_text_backfill_outcomes.sql';
const TABLES = [
  'body_text_backfill_failed_attempts',
  'body_text_backfill_list_coverage',
  'body_text_backfill_page_outcomes',
];
const ATTEMPT = '0b0e7a52-6a55-4a43-9a53-3f5c1f6b8a01';

/**
 * T2.9 (#2115): migration 164 on an empty database (the suite's own setup)
 * and on one migrated at `dev` — the same schema without the three tables and
 * without the migration's record, holding pages and a job state — then
 * upgraded by the real runner.
 */
describe.skipIf(!available)('migration 164 body_text backfill outcomes (#2115)', () => {
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await teardownTestDb(); });
  beforeEach(async () => { await truncateAllTables(); });

  async function shape() {
    const columns = await query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
      `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ANY($1::text[])
        ORDER BY table_name, ordinal_position`,
      [TABLES],
    );
    const indexes = await query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = ANY($1::text[]) ORDER BY indexname`,
      [TABLES],
    );
    return { columns: columns.rows, indexes: indexes.rows };
  }

  async function insertPage(): Promise<number> {
    const result = await query<{ id: number }>(
      `INSERT INTO pages (source, title, body_html, body_text, version) VALUES ('standalone', 'Kept', '<p>b</p>', 'b', 1) RETURNING id`,
    );
    return result.rows[0]!.id;
  }

  const outcome = (pageId: number, overrides: Record<string, unknown> = {}) => {
    const row = {
      page_id: pageId, reason: 'page_too_large', pass: 1, copies: 201, corrected_bytes: '2010',
      basis: '{"kind":"size","affectedCopies":201,"correctedBytes":2010}', ...overrides,
    };
    return query(
      `INSERT INTO body_text_backfill_page_outcomes (page_id, reason, pass, copies, corrected_bytes, basis, decided_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())`,
      [row.page_id, row.reason, row.pass, row.copies, row.corrected_bytes, row.basis],
    );
  };

  const attempt = (overrides: Record<string, unknown> = {}) => {
    const row = { attempt_id: ATTEMPT, code: 'parser_heap_limit', phase: 'scan', ...overrides };
    return query(
      `INSERT INTO body_text_backfill_failed_attempts (attempt_id, code, phase, failed_at, recorded_at)
       VALUES ($1, $2, $3, NOW() + interval '1 hour', NOW())`,
      [row.attempt_id, row.code, row.phase],
    );
  };

  it('on an empty database: recorded, three tables with the designed columns, no text column of a page, one index beside the keys', async () => {
    expect((await query('SELECT 1 FROM _migrations WHERE name = $1', [MIGRATION])).rowCount).toBe(1);
    const { columns, indexes } = await shape();
    expect(columns).toEqual([
      { table_name: 'body_text_backfill_failed_attempts', column_name: 'attempt_id', data_type: 'uuid', is_nullable: 'NO' },
      { table_name: 'body_text_backfill_failed_attempts', column_name: 'code', data_type: 'text', is_nullable: 'NO' },
      { table_name: 'body_text_backfill_failed_attempts', column_name: 'phase', data_type: 'text', is_nullable: 'NO' },
      { table_name: 'body_text_backfill_failed_attempts', column_name: 'failed_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
      { table_name: 'body_text_backfill_failed_attempts', column_name: 'recorded_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
      { table_name: 'body_text_backfill_list_coverage', column_name: 'singleton', data_type: 'boolean', is_nullable: 'NO' },
      { table_name: 'body_text_backfill_list_coverage', column_name: 'state_md5', data_type: 'text', is_nullable: 'NO' },
      { table_name: 'body_text_backfill_list_coverage', column_name: 'since_pass', data_type: 'integer', is_nullable: 'YES' },
      { table_name: 'body_text_backfill_list_coverage', column_name: 'scanned_pass', data_type: 'integer', is_nullable: 'YES' },
      { table_name: 'body_text_backfill_page_outcomes', column_name: 'page_id', data_type: 'integer', is_nullable: 'NO' },
      { table_name: 'body_text_backfill_page_outcomes', column_name: 'reason', data_type: 'text', is_nullable: 'NO' },
      { table_name: 'body_text_backfill_page_outcomes', column_name: 'pass', data_type: 'integer', is_nullable: 'NO' },
      { table_name: 'body_text_backfill_page_outcomes', column_name: 'copies', data_type: 'integer', is_nullable: 'NO' },
      { table_name: 'body_text_backfill_page_outcomes', column_name: 'corrected_bytes', data_type: 'bigint', is_nullable: 'YES' },
      { table_name: 'body_text_backfill_page_outcomes', column_name: 'basis', data_type: 'jsonb', is_nullable: 'NO' },
      { table_name: 'body_text_backfill_page_outcomes', column_name: 'decided_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
    ]);
    expect(indexes.map((index) => index.indexname)).toEqual([
      'body_text_backfill_failed_attempts_pkey', 'body_text_backfill_list_coverage_pkey',
      'body_text_backfill_page_outcomes_pkey', 'body_text_backfill_page_outcomes_reason_idx',
    ]);
    expect(indexes[3]!.indexdef).toContain('(reason, page_id)');
  });

  it('on a database migrated at dev: the upgrade creates the same three tables and leaves pages and the job state as they were', async () => {
    const reference = await shape();
    const pageId = await insertPage();
    await query(
      `INSERT INTO admin_settings (setting_key, setting_value, updated_at) VALUES ('body_text_backfill_1735', $1, NOW())`,
      ['{"v":1,"status":"done","written":"by dev"}'],
    );
    const before = {
      page: (await query('SELECT * FROM pages WHERE id = $1', [pageId])).rows,
      state: (await query(`SELECT * FROM admin_settings WHERE setting_key = 'body_text_backfill_1735'`)).rows,
    };
    try {
      for (const table of TABLES) await query(`DROP TABLE ${table}`);
      await query('DELETE FROM _migrations WHERE name = $1', [MIGRATION]);
      expect((await shape()).columns).toEqual([]);
      await runMigrations();
    } finally {
      // Whatever happened above, the next file finds the migrated schema.
      await runMigrations();
    }
    expect((await query('SELECT 1 FROM _migrations WHERE name = $1', [MIGRATION])).rowCount).toBe(1);
    expect(await shape()).toEqual(reference);
    expect({
      page: (await query('SELECT * FROM pages WHERE id = $1', [pageId])).rows,
      state: (await query(`SELECT * FROM admin_settings WHERE setting_key = 'body_text_backfill_1735'`)).rows,
    }).toEqual(before);
    for (const table of TABLES) expect((await query(`SELECT 1 FROM ${table}`)).rowCount).toBe(0);
  });

  it('an outcome row is one per page, removed with the page, and refused for a page that does not exist', async () => {
    const pageId = await insertPage();
    await outcome(pageId);
    await expect(outcome(pageId)).rejects.toMatchObject({ code: '23505' });
    await expect(outcome(pageId + 1000)).rejects.toMatchObject({ code: '23503' });
    await query('DELETE FROM pages WHERE id = $1', [pageId]);
    expect((await query('SELECT 1 FROM body_text_backfill_page_outcomes')).rowCount).toBe(0);
  });

  it.each([
    ['a single-copy reason', { reason: 'oversized' }],
    ['pass 0', { pass: 0 }],
    ['negative copies', { copies: -1 }],
    ['negative bytes', { corrected_bytes: '-1' }],
  ])('an outcome row with %s is refused by its CHECK', async (_label, overrides) => {
    await expect(outcome(await insertPage(), overrides)).rejects.toMatchObject({ code: '23514' });
  });

  it('an outcome row without bytes (every reason but page_too_large) and with 0 copies is accepted', async () => {
    const pageId = await insertPage();
    await outcome(pageId, { reason: 'paired_exempt', copies: 0, corrected_bytes: null, basis: '{"kind":"published_text"}' });
    expect((await query('SELECT corrected_bytes FROM body_text_backfill_page_outcomes')).rows).toEqual([{ corrected_bytes: null }]);
  });

  it('the coverage table holds one row', async () => {
    await query(`INSERT INTO body_text_backfill_list_coverage (state_md5) VALUES ('a')`);
    await expect(query(`INSERT INTO body_text_backfill_list_coverage (state_md5) VALUES ('b')`)).rejects.toMatchObject({ code: '23505' });
    await expect(query(`INSERT INTO body_text_backfill_list_coverage (singleton, state_md5) VALUES (FALSE, 'b')`))
      .rejects.toMatchObject({ code: '23514' });
    expect((await query('SELECT singleton, since_pass, scanned_pass FROM body_text_backfill_list_coverage')).rows)
      .toEqual([{ singleton: true, since_pass: null, scanned_pass: null }]);
  });

  it('a failed-attempt row is one per attempt and may carry a failure time later than its recording time', async () => {
    await attempt();
    await expect(attempt()).rejects.toMatchObject({ code: '23505' });
    const row = (await query<{ later: boolean }>(
      'SELECT failed_at > recorded_at AS later FROM body_text_backfill_failed_attempts',
    )).rows[0]!;
    expect(row.later).toBe(true);
  });

  it.each([
    ['a code with a space', { code: 'duplicate key' }],
    ['a code with punctuation', { code: 'sql-23505' }],
    ['an empty code', { code: '' }],
    ['a code of 65 characters', { code: 'a'.repeat(65) }],
    ['a phase with a digit', { phase: 'scan2' }],
    ['a phase in capitals', { phase: 'Scan' }],
    ['an empty phase', { phase: '' }],
    ['a phase of 33 characters', { phase: 'a'.repeat(33) }],
  ])('a failed-attempt row with %s is refused by its CHECK', async (_label, overrides) => {
    await expect(attempt(overrides)).rejects.toMatchObject({ code: '23514' });
  });

  it('accepts the longest code and phase and a code made by the job from an SQLSTATE', async () => {
    await attempt({ code: 'a'.repeat(64), phase: 'a'.repeat(32) });
    await attempt({ attempt_id: '7c4c9f0e-2f5d-4e0b-8d5a-9a0b1c2d3e4f', code: 'sql_P0001', phase: 'run' });
    expect((await query('SELECT 1 FROM body_text_backfill_failed_attempts')).rowCount).toBe(2);
  });
});
