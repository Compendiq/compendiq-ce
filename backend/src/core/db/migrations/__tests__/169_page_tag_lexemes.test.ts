import { readFile } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPool } from '../../postgres.js';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../../../test-db-helper.js';

const dbAvailable = await isDbAvailable();
const migration = (name: string) => readFile(new URL(`../${name}.sql`, import.meta.url), 'utf8');

// Eight bytes each; 90k distinct words exceed the positional vector's string
// area (1,080,000 bytes), but not the stripped one's (720,000 bytes).
const words = (count: number, prefix = 'w') =>
  Array.from({ length: count }, (_, i) => prefix + String(i).padStart(7, '0')).join(' ');

describe.skipIf(!dbAvailable)('migration 169 — plain-text tags in pages.tsv (#2183)', () => {
  let client: PoolClient;
  beforeAll(async () => {
    await setupTestDb();
    await truncateAllTables();
  });
  afterAll(async () => { await teardownTestDb(); });
  beforeEach(async () => {
    client = await getPool().connect();
    await client.query('BEGIN');
  });
  afterEach(async () => {
    try {
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('upgrades the English indexes and live-only 049 rebuild without losing or blocking on legacy trash', async () => {
    // Replay the actual index history in a transaction-local schema, not a
    // hand-made NULL on the current pages table. Keep 005's user FK; only
    // the unrelated settings table is borrowed from the migrated schema.
    await client.query('CREATE SCHEMA fts_history');
    await client.query('SET LOCAL search_path = fts_history, pg_catalog');
    await client.query('CREATE TABLE admin_settings (LIKE public.admin_settings INCLUDING ALL)');
    for (const name of ['002_users', '005_cached_pages', '028_rename_cached_pages', '029_standalone_columns']) {
      await client.query(await migration(name));
    }
    await client.query(`INSERT INTO users (username, password_hash) VALUES ('owner', 'x')`);
    // The singular and plural stem together in English, not in simple.
    await client.query(`WITH words AS (
        SELECT 'a' || translate(lpad(n::text, 6, '0'), '0123456789', 'abcdefghij') || 'x' AS word
        FROM generate_series(1, 60000) n
      ), pairs AS (SELECT string_agg(word || ' ' || word || 's', ' ') AS body FROM words)
      INSERT INTO pages (user_id, source, title, body_text, deleted_at)
      SELECT users.id, 'standalone', p.* FROM users CROSS JOIN (
        VALUES ('overflow', (SELECT body FROM pairs) || ' <br>', now()),
               ('trash', 'notes <br>', now()), ('plain', 'notes', now()),
               ('live', 'notes <br>', NULL)
      ) p`);
    await client.query(await migration('047_stored_tsvector_column'));
    expect((await client.query(`SELECT tsv IS NOT NULL AS fits FROM pages WHERE title = 'overflow'`)).rows)
      .toEqual([{ fits: true }]);
    await client.query(await migration('049_configurable_fts_language'));
    expect((await client.query('SELECT title, tsv IS NULL AS missing FROM pages ORDER BY id')).rows).toEqual([
      { title: 'overflow', missing: true }, { title: 'trash', missing: true },
      { title: 'plain', missing: true }, { title: 'live', missing: false },
    ]);
    await client.query(await migration('169_page_tag_lexemes'));
    const after = await client.query(`SELECT title, deleted_at IS NOT NULL AS trashed,
        tsv @@ to_tsquery('simple', 'notes') AS ordinary, tsv @@ to_tsquery('simple', 'br') AS tag
      FROM pages ORDER BY id`);
    expect(after.rows).toEqual([
      { title: 'overflow', trashed: true, ordinary: null, tag: null },
      { title: 'trash', trashed: true, ordinary: true, tag: true },
      { title: 'plain', trashed: true, ordinary: true, tag: false },
      { title: 'live', trashed: false, ordinary: true, tag: true },
    ]);
    // The migration-only exception must not weaken the repair job's D9 signal.
    await expect(client.query(`UPDATE pages SET body_text = body_text WHERE title = 'overflow'`))
      .rejects.toMatchObject({ code: '54000', routine: 'make_tsvector' });
  });

  it('replaces stale title and body tag lexemes on each write, even after a legacy language rebuild', async () => {
    const inserted = await client.query(`INSERT INTO pages (source, title, body_text)
      VALUES ('standalone', '<heading>', 'intro </closing>') RETURNING tsv::text`);
    expect(inserted.rows).toEqual([{ tsv: "'closing' 'heading' 'intro':1" }]);
    await client.query(`UPDATE pages SET title = '<running>'`);
    const edited = await client.query(`UPDATE pages SET body_text = 'fast <jumping>' RETURNING tsv::text`);
    expect(edited.rows).toEqual([{ tsv: "'fast':1 'jumping' 'running'" }]);
    await client.query(`INSERT INTO admin_settings (setting_key, setting_value) VALUES ('fts_language', 'english')`);
    const legacy = await client.query(`UPDATE pages SET tsv = to_tsvector(
      $1::regconfig, coalesce(title, '') || ' ' || coalesce(body_text, '')) RETURNING tsv::text`, ['english']);
    expect(legacy.rows).toEqual([{ tsv: "'fast':1 'jump' 'run'" }]);
    const removed = await client.query(`UPDATE pages SET title = 'plain', body_text = NULL RETURNING tsv::text`);
    expect(removed.rows).toEqual([{ tsv: "'plain':1" }]);
  });

  it('keeps ordinary positions exactly, including repeated, shared, capped and saturated lexemes', async () => {
    const body = 'alpha <br> bravo <alpha> alpha <br> <delta epsilon> ' + 'repeat '.repeat(17_000) + 'omega <omega>';
    const result = await client.query(`INSERT INTO pages (source, title, body_text)
      VALUES ('standalone', 'alpha', $1)
      RETURNING ts_delete(tsv, ARRAY['br','delta','epsilon']) = to_tsvector('simple', title || ' ' || body_text) AS unchanged,
                tsv @@ 'br & delta & epsilon'::tsquery AS words,
                tsv @@ 'alpha <2> bravo'::tsquery AS distance,
                tsv @@ 'omega <-> br | delta <-> epsilon | br <2> alpha'::tsquery AS invented`, [body]);
    expect(result.rows).toEqual([{ unchanged: true, words: true, distance: true, invented: false }]);
  });

  it.each(['4MB', '64kB'])('indexes 130,000 tags with work_mem=%s and temp files prohibited', async (memory) => {
    await client.query(`SELECT set_config('work_mem', $1, true), set_config('temp_file_limit', '0', true)`, [memory]);
    const result = await client.query(`INSERT INTO pages (source, title, body_text)
      VALUES ('standalone', '', 'intro ' || repeat('<br> ', 130000)) RETURNING tsv::text`);
    expect(result.rows).toEqual([{ tsv: "'br' 'intro':1" }]);
  });

  it('retains every stripped word of a single tag whose positional vector would overflow', async () => {
    const terms = words(90_000);
    await client.query('SAVEPOINT positional');
    await expect(client.query(`SELECT to_tsvector('simple', $1)`, [terms]))
      .rejects.toMatchObject({ code: '54000', routine: 'make_tsvector' });
    await client.query('ROLLBACK TO positional');
    const result = await client.query(`INSERT INTO pages (source, title, body_text)
      VALUES ('standalone', 'demo', $1)
      RETURNING length(tsv) AS lexemes, tsv @@ 'br & w0000000 & w0089999'::tsquery AS included`,
      [`<property words="${terms}"> <br>`]);
    expect(result.rows).toEqual([{ lexemes: 90_004, included: true }]);
  });

  it('falls back to the exact original on final concat overflow, not a partial or refused write', async () => {
    const ordinary = words(82_000);
    const extra = words(10_000, 'x');
    await client.query('SAVEPOINT combined');
    await expect(client.query(`SELECT to_tsvector('simple', $1) || strip(to_tsvector('simple', $2))`, [ordinary, extra]))
      .rejects.toMatchObject({ code: '54000', routine: 'tsvector_concat' });
    await client.query('ROLLBACK TO combined');
    const body = `${ordinary} <br> <tag words="${extra}">`;
    const result = await client.query(`INSERT INTO pages (source, title, body_text)
      VALUES ('standalone', 'demo', $1)
      RETURNING tsv = to_tsvector('simple', title || ' ' || body_text) AS unchanged`, [body]);
    expect(result.rows).toEqual([{ unchanged: true }]);
  });

  it('applies the 2 MiB budget in bytes to title, separator and body together', async () => {
    const result = await client.query(`INSERT INTO pages (source, title, body_text)
      SELECT 'standalone', 'é', '<br>' || repeat(' ', 2097152 - 7 + n) FROM generate_series(0, 1) n
      RETURNING octet_length(title || ' ' || body_text) AS bytes, tsv @@ 'br'::tsquery AS indexed,
                tsv @@ 'é'::tsquery AS original`);
    expect(result.rows).toEqual([
      { bytes: 2097152, indexed: true, original: true },
      { bytes: 2097153, indexed: false, original: true },
    ]);
  });

  it('declines all extra terms rather than splitting a whitespace-free run beyond a batch', async () => {
    const result = await client.query(`INSERT INTO pages (source, title, body_text)
      VALUES ('standalone', 'intro', '<br> <tag value="' || repeat('x', 32769) || '">') RETURNING tsv::text`);
    expect(result.rows).toEqual([{ tsv: "'intro':1" }]);
  });
});
