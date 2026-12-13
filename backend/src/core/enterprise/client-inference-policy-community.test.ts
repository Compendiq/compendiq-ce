import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupTestDb, truncateAllTables, teardownTestDb, isDbAvailable } from '../../test-db-helper.js';
import { query } from '../db/postgres.js';
import { buildApp } from '../../app.js';
import { generateAccessToken } from '../plugins/auth.js';
import { ClientInferenceOrgPolicySchema } from '@compendiq/contracts';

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

async function token(role: 'user' | 'admin'): Promise<string> {
  const u = await query<{ id: string }>(
    `INSERT INTO users (username, password_hash, role) VALUES ($1, 'fakehash', $2) RETURNING id`,
    [`ci_policy_${role}`, role],
  );
  await query('INSERT INTO user_settings (user_id) VALUES ($1)', [u.rows[0]!.id]);
  return generateAccessToken({ sub: u.rows[0]!.id, username: `ci_policy_${role}`, role });
}

describe.skipIf(!dbAvailable)('community GET /api/client-inference/policy (#2133)', () => {
  it('answers the inactive policy to an authenticated non-admin user', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/client-inference/policy',
      headers: { authorization: `Bearer ${await token('user')}` },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ active: false, mode: 'allowed', allowedModels: [], enforceWebGpuOnly: false });
    expect(ClientInferenceOrgPolicySchema.safeParse(r.json()).success).toBe(true);
  });

  it('is not public: 401 without a token', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/client-inference/policy' });
    expect(r.statusCode).toBe(401);
  });

  it('leaves GET /api/admin/license admin-only: 401 without a token, 403 for a user, 200 for an admin', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/admin/license' })).statusCode).toBe(401);
    const user = await app.inject({
      method: 'GET', url: '/api/admin/license',
      headers: { authorization: `Bearer ${await token('user')}` },
    });
    expect(user.statusCode).toBe(403);
    const admin = await app.inject({
      method: 'GET', url: '/api/admin/license',
      headers: { authorization: `Bearer ${await token('admin')}` },
    });
    expect(admin.statusCode).toBe(200);
    expect(admin.json()).toMatchObject({ edition: 'community' });
  });
});
