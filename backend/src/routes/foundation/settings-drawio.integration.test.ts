import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { query } from '../../core/db/postgres.js';
import { generateAccessToken } from '../../core/plugins/auth.js';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../test-db-helper.js';

async function headersFor(role: 'admin' | 'user') {
  const username = `drawio_${role}`;
  const { rows } = await query<{ id: string }>(
    `INSERT INTO users (username, password_hash, role) VALUES ($1, 'unused', $2) RETURNING id`,
    [username, role],
  );
  const token = await generateAccessToken({ sub: rows[0]!.id, username, role });
  return { authorization: `Bearer ${token}` };
}

describe.skipIf(!await isDbAvailable())('GET /api/settings/drawio-url', () => {
  let app: FastifyInstance;
  const url = '/api/settings/drawio-url';

  beforeAll(async () => {
    await setupTestDb();
    await truncateAllTables();
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await teardownTestDb();
  });

  it('requires authentication', async () => {
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
  });

  it('uses the bundle for missing and blank settings, honors an override and resets on admin clear', async () => {
    const headers = await headersFor('user');
    const admin = await headersFor('admin');
    async function read() {
      const response = await app.inject({ method: 'GET', url, headers });
      expect(response.statusCode).toBe(200);
      return response.json().drawioEmbedUrl;
    }
    async function save(drawioEmbedUrl: string | null) {
      const response = await app.inject({
        method: 'PUT', url: '/api/admin/settings', headers: admin, payload: { drawioEmbedUrl },
      });
      expect(response.statusCode).toBe(200);
    }

    expect(await read()).toBe('');
    await query(`INSERT INTO admin_settings (setting_key, setting_value) VALUES ('drawio_embed_url', '')`);
    expect(await read()).toBe('');
    await query(`UPDATE admin_settings SET setting_value = '   ' WHERE setting_key = 'drawio_embed_url'`);
    expect(await read()).toBe('');

    const override = 'https://diagrams.example.org/editor/';
    await save(override);
    expect(await read()).toBe(override);
    await save(null);
    expect(await read()).toBe('');
    const settings = await app.inject({ method: 'GET', url: '/api/admin/settings', headers: admin });
    expect(settings.json().drawioEmbedUrl).toBeNull();
  });
});
