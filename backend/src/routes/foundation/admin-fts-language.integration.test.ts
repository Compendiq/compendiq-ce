import sensible from '@fastify/sensible';
import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { query } from '../../core/db/postgres.js';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../test-db-helper.js';
import { adminRoutes } from './admin.js';

const dbAvailable = await isDbAvailable();

describe.skipIf(!dbAvailable)('PUT /api/admin/settings — keyword language rebuild (#2183)', () => {
  const app = Fastify({ logger: false });
  let adminId: string;
  beforeAll(async () => {
    await setupTestDb();
    await app.register(sensible);
    app.decorate('requireAdmin', async (request: { userId: string }) => { request.userId = adminId; });
    await app.register(adminRoutes, { prefix: '/api' });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await teardownTestDb();
  });
  beforeEach(async () => {
    await truncateAllTables();
    const admin = await query<{ id: string }>(`INSERT INTO users (username, password_hash, role)
      VALUES ('fts_admin', 'x', 'admin') RETURNING id`);
    adminId = admin.rows[0]!.id;
    await query(`INSERT INTO admin_settings (setting_key, setting_value) VALUES ('fts_language', 'simple')`);
    await query(`INSERT INTO pages (source, title, body_text, deleted_at)
      VALUES ('standalone', 'demo', 'walking <running>', NULL), ('standalone', 'demo', 'walking <running>', now())`);
    await query(`INSERT INTO page_embeddings (page_id, chunk_index, chunk_text, embedding, metadata)
      SELECT id, 0, body_text, array_fill(0::real, ARRAY[1024])::vector, '{}'::jsonb FROM pages`);
  });

  const save = (ftsLanguage: string) => app.inject({
    method: 'PUT', url: '/api/admin/settings', payload: { ftsLanguage },
  });
  const snapshot = async () => (await query<{
    language: string; trashed: boolean; page: string; chunk: string; revision: string;
  }>(`
    SELECT setting_value AS language, p.deleted_at IS NOT NULL AS trashed,
           p.tsv::text AS page, e.chunk_tsv::text AS chunk, p.content_revision::text AS revision
    FROM pages p JOIN page_embeddings e ON e.page_id = p.id
    CROSS JOIN admin_settings WHERE setting_key = 'fts_language' ORDER BY p.id`)).rows;

  it('refreshes live and trashed pages, but only ordinary chunk words, including on explicit same-language PUT', async () => {
    const before = await snapshot();
    // Simulate a row changed independently of the corpus during deployment.
    await query(`UPDATE admin_settings SET setting_value = 'english' WHERE setting_key = 'fts_language'`);
    const response = await save('english');
    expect(response.statusCode, response.body).toBe(200);
    expect(await snapshot()).toEqual([false, true].map((trashed, index) => ({
      language: 'english', trashed, page: "'demo':1 'run' 'walk':2", chunk: "'walk':1", revision: before[index]!.revision,
    })));
  });

  it('rolls back the language and vectors if the original document cannot be indexed in the new language', async () => {
    expect((await save('english')).statusCode).toBe(200);
    const before = await snapshot();
    await query(`WITH words AS (
      SELECT 'a' || translate(lpad(n::text, 6, '0'), '0123456789', 'abcdefghij') || 'x' AS word
      FROM generate_series(1, 60000) n
    ) INSERT INTO pages (source, title, body_text, deleted_at)
      SELECT 'standalone', 'legacy', string_agg(word || ' ' || word || 's', ' '), now() FROM words`);
    const response = await save('simple');
    expect(response.statusCode, response.body).toBe(503);
    expect(response.body).not.toContain('tsvector');
    expect(await snapshot()).toEqual(before);
  });
});
