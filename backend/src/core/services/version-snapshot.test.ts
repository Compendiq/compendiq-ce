import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import pino from 'pino';
import pg, { type PoolClient } from 'pg';
import { setupTestDb, teardownTestDb, truncateAllTables, isDbAvailable } from '../../test-db-helper.js';
import { getPool, query } from '../db/postgres.js';
import { logger, PINO_REDACT_PATHS } from '../utils/logger.js';
import {
  coResidentStorageDigest,
  fillVersionBody,
  isVersionPlaceholderTitle,
  readCoResidentStorage,
  saveVersionSnapshotByPageId,
  snapshotLocalVersionBeforeOverwrite,
  upsertVersionMetadata,
  utf8Sha256,
} from './version-snapshot.js';
import { runRetentionCleanup } from './data-retention-service.js';

describe('isVersionPlaceholderTitle', () => {
  it.each([
    ['v6', 6, true],
    ['v6', 7, false],
    ['Roadmap', 6, false],
  ] as const)('recognizes %s at version %i as a placeholder only if its number matches', (title, version, expected) => {
    expect(isVersionPlaceholderTitle(title, version)).toBe(expected);
  });
});

const dbAvailable = await isDbAvailable();

/**
 * Seed a minimal standalone page and return its internal `id`.
 */
async function seedPage(): Promise<number> {
  const res = await query<{ id: number }>(
    `INSERT INTO pages (space_key, title, body_html, body_text, version, source, embedding_dirty, embedding_status)
     VALUES ('TEST', 'Test page', '<p>v1</p>', 'v1', 1, 'standalone', FALSE, 'not_embedded')
     RETURNING id`,
  );
  return res.rows[0]!.id;
}

async function baselineFixtureIds(pageId: number): Promise<{ baselineId: string; intentId: string }> {
  await query(
    `INSERT INTO page_writer_runtimes (runtime_id, deployment_identity, ai_policy_enforcement_version)
     VALUES ('baseline-fixture', '{"kind":"test"}'::jsonb, 1)
     ON CONFLICT (runtime_id) DO NOTHING`,
  );
  const result = await query<{ id: string; baseline_id: string }>(
    `WITH ids AS (
       SELECT gen_random_uuid() AS id, gen_random_uuid() AS baseline_id
     )
     INSERT INTO page_write_intents (
       id, runtime_id, kind, page_ids, revisions, recovery_mode,
       effect, status, settled_at, settlement_reason, settlement_proof
     )
     SELECT ids.id, 'baseline-fixture', 'baseline.prepare',
            ARRAY[p.id], jsonb_build_object(
              p.id::text,
              jsonb_build_object(
                'contentRevision', p.content_revision::text,
                'lifecycleRevision', p.lifecycle_revision::text
              )
            ),
            'local_verified',
            jsonb_build_object('effectClass', 'local', 'baselineId', ids.baseline_id::text),
            'completed', NOW(), 'effect_committed', '{}'::jsonb
       FROM ids
       JOIN pages p ON p.id = $1
     RETURNING id, (effect->>'baselineId')::uuid::text AS baseline_id`,
    [pageId],
  );
  return {
    baselineId: result.rows[0]!.baseline_id,
    intentId: result.rows[0]!.id,
  };
}

describe.skipIf(!dbAvailable)('upsertVersionMetadata + fillVersionBody (#722)', () => {
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await teardownTestDb(); });
  beforeEach(async () => { await truncateAllTables(); });

  it('upsertVersionMetadata inserts then updates metadata idempotently', async () => {
    const id = await seedPage();
    await upsertVersionMetadata(id, 3, 'T', { editedAt: '2026-01-02T00:00:00Z', author: 'Ann', message: 'edit' });
    await upsertVersionMetadata(id, 3, 'T', { editedAt: '2026-01-02T00:00:00Z', author: 'Ann', message: 'edit' }); // no dup
    const r = await query(`SELECT author, message FROM page_versions WHERE page_id=$1 AND version_number=3`, [id]);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ author: 'Ann', message: 'edit' });
  });

  it('fillVersionBody fills a null body only', async () => {
    const id = await seedPage();
    await upsertVersionMetadata(id, 2, 'T', { editedAt: null, author: null, message: null });
    await fillVersionBody(id, 2, '<p>hi</p>', 'hi');
    const r = await query(`SELECT body_html FROM page_versions WHERE page_id=$1 AND version_number=2`, [id]);
    expect(r.rows[0]!.body_html).toBe('<p>hi</p>');
  });

  it('stores and fills each namespace independently at the same number', async () => {
    const id = await seedPage();
    await saveVersionSnapshotByPageId(id, 6, 'Local draft', null, null, 'local');
    await upsertVersionMetadata(id, 6, 'v6', { editedAt: null, author: 'Remote author', message: null });
    await fillVersionBody(id, 6, '<p>Remote history</p>', 'Remote history');

    expect((await query(
      'SELECT source, title, body_html FROM page_versions WHERE page_id = $1 AND version_number = 6 ORDER BY source',
      [id],
    )).rows).toEqual([
      { source: 'confluence', title: 'v6', body_html: '<p>Remote history</p>' },
      { source: 'local', title: 'Local draft', body_html: null },
    ]);

    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM pages WHERE id = $1 FOR UPDATE', [id]);
      await snapshotLocalVersionBeforeOverwrite(client, {
        id, version: 6, title: 'Local draft', body_html: '<p>Local draft</p>', body_text: 'Local draft',
      }, 'local');
      await client.query('COMMIT');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    expect((await query(
      'SELECT source, title, body_html FROM page_versions WHERE page_id = $1 AND version_number = 6 ORDER BY source',
      [id],
    )).rows).toEqual([
      { source: 'confluence', title: 'v6', body_html: '<p>Remote history</p>' },
      { source: 'local', title: 'Local draft', body_html: '<p>Local draft</p>' },
    ]);
  });

  it('retention keeps the newest snapshot across both sources and preserves baseline-linked evidence', async () => {
    const id = await seedPage();
    const versions = await query<{ id: string; version_number: number }>(
      `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text, synced_at, edited_at)
       VALUES
         ($1, 'local', 1, 'v1', '<p>v1</p>', 'v1', NOW() - INTERVAL '5 days', NULL),
         ($1, 'confluence', 10, 'v10', '<p>v10</p>', 'v10', NOW() - INTERVAL '1 day', NOW() - INTERVAL '4 days'),
         ($1, 'local', 3, 'v3', '<p>v3</p>', 'v3', NOW() - INTERVAL '3 days', NULL),
         ($1, 'confluence', 11, 'v11', NULL, NULL, NOW(), NULL)
       RETURNING id, version_number`,
      [id],
    );
    const protectedVersion = versions.rows.find((row) => row.version_number === 1)!;
    const page = await query<{ content_revision: string; lifecycle_revision: string }>(
      'SELECT content_revision::text, lifecycle_revision::text FROM pages WHERE id = $1',
      [id],
    );
    const fixture = await baselineFixtureIds(id);
    await query(
      `INSERT INTO page_baselines (
         id, page_id, original_page_id, page_identity, version,
         content_revision, lifecycle_revision, manifest_digest, manifest,
         manifest_bytes, title, total_bytes, reserved_bytes,
         prepared_by_name, preparation_intent_id, version_snapshot_id
       ) VALUES (
         $6, $1, $1, '[]'::jsonb, 1,
         $2::bigint, $3::bigint, $4, '[]'::jsonb,
         convert_to('[]', 'UTF8'), 'v1', 0, 0,
         'Retention test', $7, $5
       )`,
      [
        id,
        page.rows[0]!.content_revision,
        page.rows[0]!.lifecycle_revision,
        '0'.repeat(64),
        protectedVersion.id,
        fixture.baselineId,
        fixture.intentId,
      ],
    );

    const previous = process.env.RETENTION_VERSIONS_MAX;
    process.env.RETENTION_VERSIONS_MAX = '1';
    try {
      await runRetentionCleanup();
    } finally {
      if (previous === undefined) delete process.env.RETENTION_VERSIONS_MAX;
      else process.env.RETENTION_VERSIONS_MAX = previous;
    }

    const retained = await query<{ version_number: number }>(
      'SELECT version_number FROM page_versions WHERE page_id = $1 ORDER BY version_number',
      [id],
    );
    expect(retained.rows.map((row) => row.version_number)).toEqual([1, 3]);
  });
});

/**
 * #2146: `page_versions.source_storage_sha256` says which storage a snapshot's
 * HTML was stored with. Every digest below is written by the code under test
 * and compared with an independently computed value.
 */
describe.skipIf(!dbAvailable)('snapshot storage digest (#2146)', () => {
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await teardownTestDb(); });
  beforeEach(async () => { await truncateAllTables(); });

  const HTML = '<p>Intro</p>';
  const STORAGE = '<p>Intro</p><ac:structured-macro ac:name="toc"/>';

  async function seedConfluencePage(overrides: {
    storage?: string | null;
    html?: string;
    source?: string;
    confluenceId?: string | null;
    locallyModified?: boolean;
  } = {}): Promise<number> {
    const res = await query<{ id: number }>(
      `INSERT INTO pages (confluence_id, space_key, title, body_html, body_storage, body_text, version, remote_version,
                          source, local_modified_at, embedding_dirty, embedding_status)
       VALUES ($1, 'TEST', 'Synced', $2, $3, 'Intro', 4, 4, $4, CASE WHEN $5::boolean THEN NOW() END, FALSE, 'not_embedded')
       RETURNING id`,
      [
        overrides.confluenceId === undefined ? 'cf-2146' : overrides.confluenceId,
        overrides.html ?? HTML,
        overrides.storage === undefined ? STORAGE : overrides.storage,
        overrides.source ?? 'confluence',
        overrides.locallyModified === true,
      ],
    );
    return res.rows[0]!.id;
  }

  async function onClient<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function digestOf(pageId: number, source: string, version: number): Promise<string | null | undefined> {
    const r = await query<{ source_storage_sha256: string | null }>(
      'SELECT source_storage_sha256 FROM page_versions WHERE page_id = $1 AND source = $2 AND version_number = $3',
      [pageId, source, version],
    );
    return r.rows[0]?.source_storage_sha256;
  }

  it.each([
    ['ASCII', '<p>plain</p>'],
    ['two- and three-byte characters', '<p>Grüße, naïve — „Zitat“ 日本語</p>'],
    ['astral characters', '<p>😀 𝒳 🧑🏽‍🚀 \u{10FFFF}</p>'],
    ['the empty string', ''],
    ['line breaks, tabs and a byte-order mark', '\uFEFF<p>a\r\n\tb</p>\n'],
  ])('Node and PostgreSQL agree on the sha256 of %s', async (_name, text) => {
    const pg = await query<{ digest: string }>(
      `SELECT encode(sha256(convert_to($1::text, 'UTF8')), 'hex') AS digest`,
      [text],
    );
    expect(utf8Sha256(text)).toBe(pg.rows[0]!.digest);
    // The same holds for the value as the column returns it, which is what the helper hashes.
    const pageId = await seedConfluencePage({ storage: text, html: text });
    expect(await onClient((client) => coResidentStorageDigest(client, pageId, text))).toBe(utf8Sha256(text));
  });

  it('answers the digest of the storage only for the HTML stored beside it on a lockstep row', async () => {
    const pageId = await seedConfluencePage();
    expect(await onClient((client) => coResidentStorageDigest(client, pageId, HTML))).toBe(utf8Sha256(STORAGE));
    expect(await onClient((client) => readCoResidentStorage(client, pageId)))
      .toEqual({ storageSha256: utf8Sha256(STORAGE), htmlSha256: utf8Sha256(HTML) });
    expect(await onClient((client) => coResidentStorageDigest(client, pageId, '<p>Other</p>'))).toBeNull();
  });

  it.each([
    ['a local modification', { locallyModified: true }],
    ['no storage', { storage: null }],
    ['a standalone page', { source: 'standalone', confluenceId: null }],
    ['a Confluence row without its identity', { confluenceId: null }],
  ] as const)('answers nothing for %s', async (_name, overrides) => {
    const pageId = await seedConfluencePage(overrides);
    expect(await onClient((client) => coResidentStorageDigest(client, pageId, HTML))).toBeNull();
    expect(await onClient((client) => readCoResidentStorage(client, pageId))).toBeNull();
  });

  it('answers nothing while the page holds a collaborative document', async () => {
    const pageId = await seedConfluencePage();
    await query(
      `INSERT INTO page_collaborative_docs (page_id, doc_state, state_vector, version) VALUES ($1, '\\x00', '\\x00', 4)`,
      [pageId],
    );
    expect(await onClient((client) => coResidentStorageDigest(client, pageId, HTML))).toBeNull();
    expect(await onClient((client) => readCoResidentStorage(client, pageId))).toBeNull();
  });

  it('a Confluence snapshot written on a transaction records the digest; an existing row never gains one', async () => {
    const pageId = await seedConfluencePage();
    await query(
      `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
       VALUES ($1, 'confluence', 3, 'Before the feature', $2, 'Intro')`,
      [pageId, HTML],
    );
    await onClient(async (client) => {
      expect(await saveVersionSnapshotByPageId(pageId, 4, 'Synced', HTML, 'Intro', 'confluence', client)).toBe(true);
      expect(await saveVersionSnapshotByPageId(pageId, 3, 'Synced', HTML, 'Intro', 'confluence', client)).toBe(false);
    });
    expect(await digestOf(pageId, 'confluence', 4)).toBe(utf8Sha256(STORAGE));
    expect(await digestOf(pageId, 'confluence', 3)).toBeNull();
  });

  it('records no digest for a Local snapshot, a body-less one, another HTML or a call without a transaction', async () => {
    const pageId = await seedConfluencePage();
    await onClient(async (client) => {
      await saveVersionSnapshotByPageId(pageId, 4, 'Synced', HTML, 'Intro', 'local', client);
      await saveVersionSnapshotByPageId(pageId, 5, 'Synced', null, null, 'confluence', client);
      await saveVersionSnapshotByPageId(pageId, 6, 'Synced', '<p>Other</p>', 'Other', 'confluence', client);
      // No stated source: the namespace is the page's, the digest is not taken.
      await saveVersionSnapshotByPageId(pageId, 7, 'Synced', HTML, 'Intro', undefined, client);
    });
    await saveVersionSnapshotByPageId(pageId, 8, 'Synced', HTML, 'Intro', 'confluence');
    expect(await digestOf(pageId, 'local', 4)).toBeNull();
    for (const version of [5, 6, 7, 8]) expect(await digestOf(pageId, 'confluence', version)).toBeNull();
  });

  it('a snapshot the database refuses is logged with its SQLSTATE only: the failing row stays out of the production log', async () => {
    const BODY = '<p>SENTINEL-2146</p>';
    const pageId = await seedConfluencePage({ html: BODY });
    // A row-bearing failure: PostgreSQL's detail of a CHECK violation is the row, its body and storage digest included.
    await query(`ALTER TABLE page_versions ADD CONSTRAINT snapshot_log_test_refuse CHECK (title <> 'Refused') NOT VALID`);
    const logged = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      await expect(query(
        `INSERT INTO page_versions (page_id, source, version_number, title, body_html, source_storage_sha256)
         VALUES ($1, 'confluence', 9, 'Refused', $2, $3)`,
        [pageId, BODY, utf8Sha256(STORAGE)],
      )).rejects.toMatchObject({
        code: '23514',
        detail: expect.stringMatching(new RegExp(`SENTINEL-2146.*${utf8Sha256(STORAGE)}`, 's')),
      });

      await onClient(async (client) => {
        expect(await saveVersionSnapshotByPageId(pageId, 4, 'Refused', BODY, 'Intro', 'confluence', client)).toBe(false);
        // The savepoint keeps the caller's transaction usable.
        expect(await saveVersionSnapshotByPageId(pageId, 5, 'Synced', BODY, 'Intro', 'confluence', client)).toBe(true);
      });
      expect(await saveVersionSnapshotByPageId(pageId, 6, 'Refused', BODY, 'Intro', 'confluence')).toBe(false);

      expect(logged.mock.calls).toEqual([
        [{ pageId, versionNumber: 4, sqlState: '23514' }, 'Failed to save version snapshot'],
        [{ pageId, versionNumber: 6, sqlState: '23514' }, 'Failed to save version snapshot'],
      ]);
      // The lines as the production logger writes them: pino's own error serializer and redaction.
      const lines: string[] = [];
      const production = pino({ redact: { paths: [...PINO_REDACT_PATHS] } }, { write: (line: string) => { lines.push(line); } });
      for (const [fields, message] of logged.mock.calls) production.error(fields, String(message));
      expect(lines).toHaveLength(2);
      for (const hidden of ['SENTINEL-2146', utf8Sha256(STORAGE), 'Failing row']) expect(lines.join('')).not.toContain(hidden);
    } finally {
      logged.mockRestore();
      await query('ALTER TABLE page_versions DROP CONSTRAINT snapshot_log_test_refuse');
    }
    expect(await digestOf(pageId, 'confluence', 5)).toBe(utf8Sha256(STORAGE));
  });

  /** An error as the production logger writes it under `err`. */
  function productionLine(error: unknown): string {
    const lines: string[] = [];
    pino({ redact: { paths: [...PINO_REDACT_PATHS] } }, { write: (line: string) => { lines.push(line); } })
      .error({ err: error }, 'Request failed');
    return lines.join('');
  }

  it('a metadata import the database refuses on a row that holds a body and its digest rejects without the row', async () => {
    const BODY = '<p>SENTINEL-2146</p>';
    const pageId = await seedConfluencePage({ html: BODY });
    await query(
      `INSERT INTO page_versions (page_id, source, version_number, title, body_html, source_storage_sha256)
       VALUES ($1, 'confluence', 9, 'Synced', $2, $3)`,
      [pageId, BODY, utf8Sha256(STORAGE)],
    );
    // The import inserts a row without a body; what a refusal quotes is the existing row its conflict arm updates.
    await query(
      `CREATE FUNCTION snapshot_metadata_test_refuse() RETURNS trigger AS $$
       BEGIN
         RAISE EXCEPTION 'refused update of %', NEW.body_html USING ERRCODE = '23514', CONSTRAINT = 'snapshot_metadata_test_refuse',
           DETAIL = format('Failing row contains (%s, %s).', NEW.body_html, NEW.source_storage_sha256);
       END;
       $$ LANGUAGE plpgsql`,
    );
    await query(
      `CREATE TRIGGER snapshot_metadata_test_refuse BEFORE UPDATE ON page_versions
         FOR EACH ROW EXECUTE FUNCTION snapshot_metadata_test_refuse()`,
    );
    try {
      const refused = await upsertVersionMetadata(pageId, 9, 'v9', { editedAt: null, author: 'Ann', message: null })
        .then(() => { throw new Error('The import was not refused'); }, (error: unknown) => error);

      expect(refused).toMatchObject({
        name: 'SanitizedDatabaseError', code: '23514', constraint: 'snapshot_metadata_test_refuse',
        message: expect.stringMatching(/^Database statement failed \(SQLSTATE 23514, constraint snapshot_metadata_test_refuse/),
      });
      expect(refused).not.toHaveProperty('detail');
      for (const hidden of ['SENTINEL-2146', utf8Sha256(STORAGE), 'Failing row', 'refused update']) {
        expect(productionLine(refused)).not.toContain(hidden);
      }
    } finally {
      await query('DROP TRIGGER snapshot_metadata_test_refuse ON page_versions');
      await query('DROP FUNCTION snapshot_metadata_test_refuse()');
    }
  });

  it('a Local overwrite snapshot the database refuses rejects without the row', async () => {
    const BODY = '<p>SENTINEL-2146 local edit</p>';
    const pageId = await seedConfluencePage({ html: BODY });
    await query(`ALTER TABLE page_versions ADD CONSTRAINT snapshot_overwrite_test_refuse CHECK (title <> 'Refused') NOT VALID`);
    try {
      const refused = await onClient(async (client) => snapshotLocalVersionBeforeOverwrite(client, {
        id: pageId, version: 4, title: 'Refused', body_html: BODY, body_text: 'SENTINEL-2146 local edit',
      }, 'local').then(() => { throw new Error('The snapshot was not refused'); }, (error: unknown) => error));

      expect(refused).toMatchObject({ name: 'SanitizedDatabaseError', code: '23514', constraint: 'snapshot_overwrite_test_refuse' });
      for (const hidden of ['SENTINEL-2146', 'Failing row']) expect(productionLine(refused)).not.toContain(hidden);
    } finally {
      await query('ALTER TABLE page_versions DROP CONSTRAINT snapshot_overwrite_test_refuse');
    }
  });

  it.each([
    ['ROLLBACK TO SAVEPOINT routine_version_snapshot'],
    ['RELEASE SAVEPOINT routine_version_snapshot'],
  ])('the routine writer’s own cleanup cannot report a row either: %s', async (statement) => {
    // No statement of a real server makes these two fail with a row in the error, so the client is a stand-in:
    // it refuses the snapshot and then the cleanup statement, each with a server error that quotes the row.
    const serverError = (): Error => Object.assign(new pg.DatabaseError('refused SENTINEL-2146', 64, 'error'), {
      code: '23514', detail: 'Failing row contains (SENTINEL-2146).', severity: 'ERROR', routine: 'ExecConstraints',
    });
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql === statement || sql.startsWith('INSERT INTO page_versions')) throw serverError();
        return { rows: [], rowCount: 0 };
      }),
    } as unknown as PoolClient;
    const logged = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      const refused = await saveVersionSnapshotByPageId(1, 4, 'Synced', '<p>b</p>', 'b', 'local', client)
        .then(() => { throw new Error('The cleanup was not refused'); }, (error: unknown) => error);

      expect(refused).toMatchObject({ name: 'SanitizedDatabaseError', code: '23514', routine: 'ExecConstraints' });
      expect(productionLine(refused)).not.toContain('SENTINEL-2146');
      // Whatever the writer logged before its cleanup failed names the SQLSTATE only.
      for (const [fields] of logged.mock.calls) expect(fields).toEqual({ pageId: 1, versionNumber: 4, sqlState: '23514' });
    } finally {
      logged.mockRestore();
    }
  });

  it('the Local overwrite helper records no digest', async () => {
    const pageId = await seedConfluencePage();
    await onClient(async (client) => {
      await client.query('SELECT id FROM pages WHERE id = $1 FOR UPDATE', [pageId]);
      await snapshotLocalVersionBeforeOverwrite(client, {
        id: pageId, version: 4, title: 'Synced', body_html: HTML, body_text: 'Intro',
      }, 'local');
    });
    expect(await digestOf(pageId, 'local', 4)).toBeNull();
  });

  it('a lazy fill records the digest of the storage it converted, and only on the body it fills', async () => {
    const pageId = await seedConfluencePage();
    await upsertVersionMetadata(pageId, 2, 'v2', { editedAt: null, author: null, message: null });
    expect(await digestOf(pageId, 'confluence', 2)).toBeNull();
    await fillVersionBody(pageId, 2, HTML, 'Intro', STORAGE);
    expect(await digestOf(pageId, 'confluence', 2)).toBe(utf8Sha256(STORAGE));
    // A second fill writes neither the body nor the digest.
    await fillVersionBody(pageId, 2, '<p>Other</p>', 'Other', '<p>Other storage</p>');
    expect(await digestOf(pageId, 'confluence', 2)).toBe(utf8Sha256(STORAGE));

    await query(
      `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
       VALUES ($1, 'confluence', 3, 'Body before the feature', $2, 'Intro')`,
      [pageId, HTML],
    );
    await fillVersionBody(pageId, 3, HTML, 'Intro', STORAGE);
    expect(await digestOf(pageId, 'confluence', 3)).toBeNull();

    await upsertVersionMetadata(pageId, 5, 'v5', { editedAt: null, author: null, message: null });
    await fillVersionBody(pageId, 5, HTML, 'Intro');
    expect(await digestOf(pageId, 'confluence', 5)).toBeNull();
  });
});
