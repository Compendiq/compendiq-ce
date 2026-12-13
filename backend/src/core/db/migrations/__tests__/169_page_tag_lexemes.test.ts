import { readFile } from 'node:fs/promises';
import { FTS_LANGUAGES } from '@compendiq/contracts';
import type { PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPool } from '../../postgres.js';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables, waitWhilePending } from '../../../../test-db-helper.js';

const dbAvailable = await isDbAvailable();
const migration = (name: string) => readFile(new URL(`../${name}.sql`, import.meta.url), 'utf8');

// Eight bytes each; 90k distinct words exceed the positional vector's string
// area (1,080,000 bytes), but not the stripped one's (720,000 bytes).
const words = (count: number, prefix = 'w') =>
  Array.from({ length: count }, (_, i) => prefix + String(i).padStart(7, '0')).join(' ');

// Singular/plural pairs stem together in English but overflow in simple.
const englishOnlyBody = `(
  SELECT string_agg(word || ' ' || word || 's', ' ') FROM (
    SELECT 'a' || translate(lpad(n::text, 6, '0'), '0123456789', 'abcdefghij') || 'x' AS word
    FROM generate_series(1, 60000) n
  ) words
)`;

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

  it.each(['simple', 'ENGLISH'])('upgrades the English indexes and live-only 049 rebuild with legacy trash under %s', async (raw) => {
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
    await client.query(`INSERT INTO pages (user_id, source, title, body_text, deleted_at)
      SELECT users.id, 'standalone', p.* FROM users CROSS JOIN (
        VALUES ('overflow', ${englishOnlyBody} || ' <br>', now()),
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
    // A restored alias resolves in PostgreSQL but the application uses simple.
    await client.query(`UPDATE admin_settings SET setting_value = $1 WHERE setting_key = 'fts_language'`, [raw]);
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

  it('lets a row-locking save finish before scanning, then allows reads but not new row locks', async ({ onTestFinished }) => {
    const writer = await getPool().connect();
    try {
      // A committed row, so the save needs only FOR UPDATE when the migration
      // arrives. An uncommitted INSERT already holds a write-conflicting lock.
      onTestFinished(async () => { await truncateAllTables(); });
      const seeded = await writer.query<{ id: number }>(`INSERT INTO pages (source, title, body_text)
        VALUES ('standalone', 'demo', 'old <running>') RETURNING id`);
      const id = seeded.rows[0]!.id;
      await writer.query('BEGIN');
      await writer.query(`SET LOCAL lock_timeout = '2s'`);
      await writer.query('SELECT id FROM pages WHERE id = $1 FOR UPDATE', [id]);
      await client.query(`INSERT INTO admin_settings (setting_key, setting_value) VALUES ('fts_language', 'english')`);
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const migrating = client.query(await migration('169_page_tag_lexemes'));
      await waitWhilePending(migrating, 'migration waiting at the pages table lock', async () => {
        const wait = await writer.query(`SELECT 1 FROM pg_locks
          WHERE pid = $1 AND relation = 'pages'::regclass AND NOT granted`, [rows[0]!.pid]);
        return wait.rowCount === 1;
      });
      await writer.query(`UPDATE pages SET body_text = 'fast <walking>' WHERE id = $1`, [id]);
      await writer.query('COMMIT');
      await migrating;
      expect((await client.query('SELECT tsv::text FROM pages WHERE id = $1', [id])).rows)
        .toEqual([{ tsv: "'demo':1 'fast':2 'walk'" }]);
      await writer.query('BEGIN');
      await writer.query(`SET LOCAL lock_timeout = '100ms'`);
      expect((await writer.query('SELECT body_text FROM pages WHERE id = $1', [id])).rows)
        .toEqual([{ body_text: 'fast <walking>' }]);
      await expect(writer.query('SELECT id FROM pages WHERE id = $1 FOR SHARE', [id]))
        .rejects.toMatchObject({ code: '55P03' });
    } finally {
      try {
        await writer.query('ROLLBACK');
      } finally {
        writer.release();
      }
    }
  });

  describe('upgrade from 049 as an unprivileged role', () => {
    beforeEach(async () => {
      // All objects and ACLs (including catalog revocations) are local to
      // the outer test transaction and disappear on its ROLLBACK.
      await client.query('CREATE SCHEMA fts_acl AUTHORIZATION pg_signal_backend');
      await client.query('SET LOCAL search_path = fts_acl, pg_catalog');
      await client.query('SET LOCAL ROLE pg_signal_backend');
      await client.query(`CREATE TABLE pages (id integer PRIMARY KEY, title text, body_text text, deleted_at timestamptz)`);
      await client.query(`CREATE TABLE admin_settings (setting_key text PRIMARY KEY, setting_value text, updated_at timestamptz)`);
      await client.query(await migration('049_configurable_fts_language'));
      await client.query(`INSERT INTO pages (id, title, body_text) VALUES (1, 'demo', 'fast <running>')`);
    });

    it.each(['klingon', 'ENGLISH'])('upgrades an empty database without changing the restored value %s', async (raw) => {
      await client.query('DELETE FROM pages');
      await client.query(`UPDATE admin_settings SET setting_value = $1 WHERE setting_key = 'fts_language'`, [raw]);
      await client.query(await migration('169_page_tag_lexemes'));
      expect((await client.query(`SELECT setting_value FROM admin_settings WHERE setting_key = 'fts_language'`)).rows)
        .toEqual([{ setting_value: raw }]);
    });

    it.each([...FTS_LANGUAGES, 'klingon', 'ENGLISH', 'pg_catalog.english', null, undefined])(
      'uses the contract configuration for upgrade, insert and edit with stored value %j',
      async (raw) => {
        // Distinguish every supported stemmer from simple, including on tag-only words.
        const sample = 'running Anwendungen maisons gatos gatti casas huizen husen husene taloissa házakban evlerden машины السيارات caselor';
        const lang = FTS_LANGUAGES.find((name) => name === raw) ?? 'simple';
        await client.query(`UPDATE pages SET title = $1, body_text = '<br>'`, [sample]);
        if (raw === undefined) {
          await client.query(`DELETE FROM admin_settings WHERE setting_key = 'fts_language'`);
        } else {
          await client.query(`UPDATE admin_settings SET setting_value = $1 WHERE setting_key = 'fts_language'`, [raw]);
        }
        await client.query(await migration('169_page_tag_lexemes'));
        const expected = await client.query(`SELECT
          (to_tsvector($1::regconfig, $2) || strip(to_tsvector($1::regconfig, 'br')))::text AS tsv`, [lang, sample]);
        expect((await client.query('SELECT tsv::text FROM pages')).rows).toEqual(expected.rows);
        const inserted = await client.query(`INSERT INTO pages (id, title, body_text)
          VALUES (2, $1, '<br>') RETURNING tsv::text`, [sample]);
        expect(inserted.rows).toEqual(expected.rows);
        const edited = await client.query(`UPDATE pages SET title = 'demo', body_text = $1 WHERE id = 2
          RETURNING tsv::text`, [`<tag name="${sample}">`]);
        const tagOnly = await client.query(`SELECT
          (to_tsvector($1::regconfig, 'demo') || strip(to_tsvector($1::regconfig, $2)))::text AS tsv`,
          [lang, `tag name ${sample}`]);
        expect(edited.rows).toEqual(tagOnly.rows);
        const values = await client.query(`SELECT setting_value FROM admin_settings WHERE setting_key = 'fts_language'`);
        expect(values.rows).toEqual(raw === undefined ? [] : [{ setting_value: raw }]);
      },
    );

    it.each([
      'SELECT ON pg_catalog.pg_ts_config',
      'EXECUTE ON FUNCTION pg_catalog.ts_parse(oid, text)',
      'EXECUTE ON FUNCTION pg_catalog.strpos(text, text)',
      'EXECUTE ON FUNCTION pg_catalog.octet_length(text)',
    ])('keeps migration and writes usable without %s, then enriches on rebuild', async (privilege) => {
      await client.query('SET LOCAL ROLE NONE');
      await client.query(`REVOKE ${privilege} FROM PUBLIC`);
      await client.query('SET LOCAL ROLE pg_signal_backend');
      await client.query(await migration('169_page_tag_lexemes'));
      expect((await client.query('SELECT tsv::text FROM pages')).rows).toEqual([{ tsv: "'demo':1 'fast':2" }]);
      const inserted = await client.query(`INSERT INTO pages (id, title, body_text)
        VALUES (2, 'next', 'slow <walking>') RETURNING tsv::text`);
      expect(inserted.rows).toEqual([{ tsv: "'next':1 'slow':2" }]);
      const edited = await client.query(`UPDATE pages SET body_text = 'walk <br>' WHERE id = 2 RETURNING tsv::text`);
      expect(edited.rows).toEqual([{ tsv: "'next':1 'walk':2" }]);
      await client.query('SET LOCAL ROLE NONE');
      await client.query(`GRANT ${privilege} TO pg_signal_backend`);
      await client.query('SET LOCAL ROLE pg_signal_backend');
      await client.query('UPDATE pages SET tsv = tsv');
      expect((await client.query('SELECT tsv::text FROM pages ORDER BY id')).rows).toEqual([
        { tsv: "'demo':1 'fast':2 'running'" }, { tsv: "'br' 'next':1 'walk':2" },
      ]);
    });

    it('repairs an ordinary missing vector under empty creator defaults', async () => {
      // Global for this creator, not IN SCHEMA (which cannot revoke global
      // defaults). The role switch and default ACL roll back with the test.
      await client.query('ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, pg_signal_backend');
      await client.query(`UPDATE pages SET body_text = 'walking'`);
      await client.query('UPDATE pages SET tsv = NULL');
      await client.query(await migration('169_page_tag_lexemes'));
      expect((await client.query('SELECT tsv::text FROM pages')).rows).toEqual([{ tsv: "'demo':1 'walking':2" }]);
    });

    async function upgradeWithDeniedEntry() {
      // PostgreSQL 17 treats empty defaults as a NULL function ACL, while
      // a nonempty ACL excluding the creator can prevent DDL validation.
      // Revoke after CREATE to exercise actual invocation denial in the DO.
      const sql = await migration('169_page_tag_lexemes');
      const scan = sql.indexOf('\nDO $$');
      await client.query(sql.slice(0, scan));
      await client.query(`REVOKE EXECUTE ON FUNCTION page_search_vector(regconfig, text, text)
        FROM PUBLIC, pg_signal_backend`);
      await client.query(sql.slice(scan));
    }

    it('rebuilds stale bases and skips oversized trash when helper entry is denied during the scan', async () => {
      // 049 accepts the alias and stems running; 169 must use simple even
      // without its helper. The singular/plural pairs fit only with stemming.
      await client.query(`UPDATE admin_settings SET setting_value = 'ENGLISH' WHERE setting_key = 'fts_language'`);
      await client.query(`UPDATE pages SET body_text = 'running <br>'`);
      expect((await client.query('SELECT tsv::text FROM pages')).rows).toEqual([{ tsv: "'demo':1 'run':2" }]);
      await client.query(`INSERT INTO pages (id, title, body_text, deleted_at)
        VALUES (2, 'trash', ${englishOnlyBody}, now())`);
      await client.query('UPDATE pages SET tsv = NULL WHERE id = 2');

      await upgradeWithDeniedEntry();
      expect((await client.query('SELECT tsv::text FROM pages ORDER BY id')).rows)
        .toEqual([{ tsv: "'demo':1 'running':2" }, { tsv: null }]);
      await expect(client.query(`SELECT page_search_vector('simple', 'demo', '<br>')`))
        .rejects.toMatchObject({ code: '42501' });
    });

    it('falls back as the caller when helper entry is refused, without hiding base size errors', async () => {
      await client.query(await migration('169_page_tag_lexemes'));
      await client.query(`REVOKE EXECUTE ON FUNCTION page_search_vector(regconfig, text, text)
        FROM PUBLIC, pg_signal_backend`);
      await client.query('SAVEPOINT denied');
      await expect(client.query(`SELECT page_search_vector('simple', 'demo', '<br>')`))
        .rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO denied');
      const inserted = await client.query(`INSERT INTO pages (id, title, body_text)
        VALUES (2, 'intro <br>', NULL) RETURNING tsv::text`);
      expect(inserted.rows).toEqual([{ tsv: "'intro':1" }]);
      const edited = await client.query(`UPDATE pages SET body_text = 'walking <br>' WHERE id = 2 RETURNING tsv::text`);
      expect(edited.rows).toEqual([{ tsv: "'intro':1 'walking':2" }]);
      await client.query(`UPDATE admin_settings SET setting_value = 'english' WHERE setting_key = 'fts_language'`);
      const rebuilt = await client.query(`UPDATE pages SET tsv = tsv WHERE id = 2 RETURNING tsv::text`);
      expect(rebuilt.rows).toEqual([{ tsv: "'intro':1 'walk':2" }]);
      await client.query(`UPDATE pages SET tsv = to_tsvector('english', title || ' ' || body_text)`);
      expect((await client.query('SELECT tsv::text FROM pages WHERE id = 1')).rows)
        .toEqual([{ tsv: "'demo':1 'fast':2" }]);
      await expect(client.query('UPDATE pages SET body_text = $1 WHERE id = 2', [words(90_000)]))
        .rejects.toMatchObject({ code: '54000', routine: 'make_tsvector' });
    });

    it.each([true, false])('propagates a denied mandatory to_tsvector (helper allowed: %s)', async (allowed) => {
      const upgrade = allowed
        ? async () => client.query(await migration('169_page_tag_lexemes'))
        : upgradeWithDeniedEntry;
      await client.query('SET LOCAL ROLE NONE');
      await client.query('REVOKE EXECUTE ON FUNCTION pg_catalog.to_tsvector(regconfig, text) FROM PUBLIC');
      await client.query('SET LOCAL ROLE pg_signal_backend');
      // Revoke before the first execution: PL/pgSQL can reuse a simple
      // expression's permissions for the rest of the transaction.
      await client.query('SAVEPOINT denied');
      await expect(upgrade()).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO denied');
      await client.query('DELETE FROM pages');
      await upgrade();
      await expect(client.query(`INSERT INTO pages (id, title, body_text) VALUES (1, 'demo', 'new <br>')`))
        .rejects.toMatchObject({ code: '42501' });
    });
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
