import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';

// `DEFAULT_CONFIG` in email-service.ts is computed when the module is first
// imported, so the environment must be set before any import below runs.
vi.hoisted(() => {
  vi.stubEnv('SMTP_SECURE', 'true');
});

// admin.ts imports the cluster-wide LLM queue setters (Redis cache-bus).
// They are not under test here — keep Redis out of this suite.
vi.mock('../../domains/llm/services/llm-queue.js', () => ({
  setLlmConcurrencyClusterWide: vi.fn().mockResolvedValue(undefined),
  setLlmMaxQueueDepthClusterWide: vi.fn().mockResolvedValue(undefined),
}));

import {
  setupTestDb,
  truncateAllTables,
  teardownTestDb,
  isDbAvailable,
} from '../../test-db-helper.js';
import * as postgres from '../../core/db/postgres.js';
import { reloadSmtpConfigFromDb } from '../../core/services/email-service.js';
import { adminRoutes } from './admin.js';

/**
 * Real-DB regression for #2011: with SMTP_SECURE=true, a partial
 * `PUT /api/admin/smtp` that stores some smtp_* row but never smtp_secure
 * must leave `secure: true` (the environment fallback), on the live GET, after
 * a reload, and after a fresh module initialization (a boot).
 */

const dbAvailable = await isDbAvailable();

describe.skipIf(!dbAvailable)('SMTP secure falls back to SMTP_SECURE without an smtp_secure row (#2011)', () => {
  let app: FastifyInstance;
  let adminId = '';

  beforeAll(async () => {
    await setupTestDb();
    app = Fastify({ logger: false });
    await app.register(sensible);
    app.decorate(
      'requireAdmin',
      async (request: { userId: string; username: string; userRole: string }) => {
        request.userId = adminId;
        request.username = 'smtp_admin';
        request.userRole = 'admin';
      },
    );
    await app.register(adminRoutes, { prefix: '/api' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await teardownTestDb();
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    await truncateAllTables();
    const r = await postgres.query<{ id: string }>(
      `INSERT INTO users (username, password_hash, role)
       VALUES ('smtp_admin', 'fakehash', 'admin') RETURNING id`,
    );
    adminId = r.rows[0]!.id;
  });

  const put = (payload: Record<string, unknown>) =>
    app.inject({ method: 'PUT', url: '/api/admin/smtp', payload });
  const getConfig = async () => (await app.inject({ method: 'GET', url: '/api/admin/smtp' })).json();
  async function smtpRows(): Promise<Record<string, string>> {
    const r = await postgres.query<{ setting_key: string; setting_value: string }>(
      `SELECT setting_key, setting_value FROM admin_settings WHERE setting_key LIKE 'smtp_%'`,
    );
    return Object.fromEntries(r.rows.map((row) => [row.setting_key, row.setting_value]));
  }

  it('keeps secure: true after a partial save, a reload and a fresh module initialization', async () => {
    expect((await put({ host: 'smtp.partial.local' })).statusCode).toBe(200);

    expect(await smtpRows()).toEqual({ smtp_host: 'smtp.partial.local' });
    expect(await getConfig()).toMatchObject({ host: 'smtp.partial.local', secure: true });

    await expect(reloadSmtpConfigFromDb('bus')).resolves.toBe(true);
    expect(await getConfig()).toMatchObject({ host: 'smtp.partial.local', secure: true });

    // A boot: a fresh module instance (same environment) cold-loads the same rows.
    vi.resetModules();
    vi.doMock('../../core/db/postgres.js', () => postgres);
    try {
      const fresh = await import('../../core/services/email-service.js');
      await fresh.initEmailService();
      expect(fresh.getSmtpConfig()).toMatchObject({ host: 'smtp.partial.local', secure: true });
    } finally {
      vi.doUnmock('../../core/db/postgres.js');
    }
    expect(await smtpRows()).toEqual({ smtp_host: 'smtp.partial.local' });
  });

  it('lets a stored smtp_secure row win over the environment, in both directions', async () => {
    expect((await put({ host: 'smtp.partial.local', secure: false })).statusCode).toBe(200);
    expect((await smtpRows()).smtp_secure).toBe('false');
    expect(await getConfig()).toMatchObject({ secure: false });

    expect((await put({ secure: true })).statusCode).toBe(200);
    expect(await getConfig()).toMatchObject({ secure: true });
  });
});
