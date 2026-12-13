import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

// A loaded enterprise plugin owns the policy route; the community fallback
// must not be registered next to it (Fastify would refuse a duplicate).
vi.mock('./loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./loader.js')>();
  const { noopPlugin } = await import('./noop.js');
  const plugin = {
    ...noopPlugin,
    version: '9.9.9-test',
    registerRoutes: async (app: FastifyInstance) => {
      app.get('/api/client-inference/policy', { onRequest: [app.authenticate] }, async () => ({
        active: true,
        mode: 'mandated_offline_only',
        allowedModels: ['m'],
        enforceWebGpuOnly: true,
      }));
    },
  };
  return { ...actual, loadEnterprisePlugin: async () => plugin };
});

import { setupTestDb, truncateAllTables, teardownTestDb, isDbAvailable } from '../../test-db-helper.js';
import { query } from '../db/postgres.js';
import { buildApp } from '../../app.js';
import { generateAccessToken } from '../plugins/auth.js';

const dbAvailable = await isDbAvailable();
let app: FastifyInstance;

beforeAll(async () => {
  if (!dbAvailable) return;
  await setupTestDb();
  app = await buildApp();
  await app.ready();
}, 30_000);

afterAll(async () => {
  if (!dbAvailable) return;
  await app?.close();
  await teardownTestDb();
});

beforeEach(async () => {
  if (!dbAvailable) return;
  await truncateAllTables();
});

describe.skipIf(!dbAvailable)('client-inference policy with an enterprise plugin loaded (#2133)', () => {
  it('serves the plugin route, not the community fallback', async () => {
    const u = await query<{ id: string }>(
      `INSERT INTO users (username, password_hash, role) VALUES ('ee_policy_user', 'fakehash', 'user') RETURNING id`,
    );
    await query('INSERT INTO user_settings (user_id) VALUES ($1)', [u.rows[0]!.id]);
    const token = await generateAccessToken({ sub: u.rows[0]!.id, username: 'ee_policy_user', role: 'user' });
    const r = await app.inject({
      method: 'GET', url: '/api/client-inference/policy',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ active: true, mode: 'mandated_offline_only' });
  });
});
