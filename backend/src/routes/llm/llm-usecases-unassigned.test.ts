import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => {
    const err = new Error('getaddrinfo ENOTFOUND (mocked)') as NodeJS.ErrnoException;
    err.code = 'ENOTFOUND';
    throw err;
  }),
}));

vi.mock('../../domains/llm/services/model-capabilities.js', () => ({
  getVisionCapability: vi.fn().mockResolvedValue(null),
  refreshVisionCapability: vi.fn().mockResolvedValue({ vision: null, probedAt: '2026-08-01T00:00:00.000Z', probeError: null }),
  readVisionCapabilityDetail: vi.fn().mockResolvedValue(null),
  invalidateProviderCapabilities: vi.fn(),
}));

// Real resolver and real PostgreSQL; the wrapper only lets one test make the
// resolver throw something that is not a "nothing is assigned" answer.
vi.mock('../../domains/llm/services/llm-provider-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../domains/llm/services/llm-provider-resolver.js')>();
  return {
    ...actual,
    resolveUsecase: vi.fn(actual.resolveUsecase),
    resolveInlineCompletionUsecase: vi.fn(actual.resolveInlineCompletionUsecase),
  };
});

import { setupTestDb, truncateAllTables, teardownTestDb, isDbAvailable } from '../../test-db-helper.js';
import { query } from '../../core/db/postgres.js';
import { buildApp } from '../../app.js';
import { generateAccessToken } from '../../core/plugins/auth.js';
import { logger } from '../../core/utils/logger.js';
import * as resolver from '../../domains/llm/services/llm-provider-resolver.js';
import { UsecaseDefaultResponseSchema } from '@compendiq/contracts';

const dbAvailable = await isDbAvailable();

let app: FastifyInstance;
let userToken: string;
let providerId: string;

const NULL_TUPLE = (usecase: string) => ({ usecase, providerId: null, providerName: null, model: null, vision: null });

function get(url: string, token: string | null = userToken) {
  return app.inject({
    method: 'GET',
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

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
  const u = await query<{ id: string }>(
    `INSERT INTO users (username, password_hash, role) VALUES ('probe_user', 'fakehash', 'user') RETURNING id`,
  );
  await query('INSERT INTO user_settings (user_id) VALUES ($1)', [u.rows[0]!.id]);
  userToken = await generateAccessToken({ sub: u.rows[0]!.id, username: 'probe_user', role: 'user' });
});

async function seedDefaultProvider(): Promise<void> {
  const p = await query<{ id: string }>(
    `INSERT INTO llm_providers (name, base_url, auth_type, verify_ssl, default_model, is_default)
     VALUES ('Probe Provider', 'http://a/v1', 'none', true, 'm1', true) RETURNING id`,
  );
  providerId = p.rows[0]!.id;
}

describe.skipIf(!dbAvailable)('GET /api/llm/usecase-default unassigned=empty (#2133)', () => {
  describe('assigned use case', () => {
    it('answers the resolved object with and without the parameter', async () => {
      await seedDefaultProvider();
      const legacy = await get('/api/llm/usecase-default?usecase=chat');
      const optIn = await get('/api/llm/usecase-default?usecase=chat&unassigned=empty');
      expect(legacy.statusCode).toBe(200);
      expect(legacy.json()).toEqual({ usecase: 'chat', providerId, providerName: 'Probe Provider', model: 'm1', vision: null });
      expect(optIn.statusCode).toBe(200);
      expect(optIn.body).toBe(legacy.body);
      expect(UsecaseDefaultResponseSchema.parse(optIn.json())).toMatchObject({ providerId });
    });
  });

  describe('unassigned inheriting use case (no default provider)', () => {
    it('legacy: 404 with the unchanged body', async () => {
      const r = await get('/api/llm/usecase-default?usecase=chat');
      expect(r.statusCode).toBe(404);
      expect(r.json()).toEqual({
        error: 'No provider resolved for use case "chat". Configure one in Settings → AI Models.',
      });
    });

    it('opt-in: 200 with the all-null tuple', async () => {
      const r = await get('/api/llm/usecase-default?usecase=chat&unassigned=empty');
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual(NULL_TUPLE('chat'));
    });
  });

  describe('unassigned non-inheriting use case', () => {
    it('legacy: 404; opt-in: 200 nulls, even when a default provider exists', async () => {
      await seedDefaultProvider();
      const legacy = await get('/api/llm/usecase-default?usecase=inline_completion');
      expect(legacy.statusCode).toBe(404);
      expect(legacy.json()).toEqual({
        error: 'No provider resolved for use case "inline_completion". Configure one in Settings → AI Models.',
      });
      const optIn = await get('/api/llm/usecase-default?usecase=inline_completion&unassigned=empty');
      expect(optIn.statusCode).toBe(200);
      expect(optIn.json()).toEqual(NULL_TUPLE('inline_completion'));
    });

    it('an assigned non-inheriting use case answers the object', async () => {
      await seedDefaultProvider();
      await query(
        `INSERT INTO llm_usecase_assignments (usecase, provider_id, model) VALUES ('inline_completion', $1, 'fim')`,
        [providerId],
      );
      const r = await get('/api/llm/usecase-default?usecase=inline_completion&unassigned=empty');
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ usecase: 'inline_completion', providerId, model: 'fim' });
    });
  });

  describe('resolver failure', () => {
    const SECRET = 'connect ECONNREFUSED 10.9.8.7:5432 password=hunter2';

    it('legacy: 404 exactly as today', async () => {
      vi.mocked(resolver.resolveUsecase).mockRejectedValueOnce(new Error(SECRET));
      const r = await get('/api/llm/usecase-default?usecase=chat');
      expect(r.statusCode).toBe(404);
      expect(r.json()).toEqual({
        error: 'No provider resolved for use case "chat". Configure one in Settings → AI Models.',
      });
    });

    it('opt-in: fixed 503 that carries no driver text, for inheriting and non-inheriting use cases', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      try {
        vi.mocked(resolver.resolveUsecase).mockRejectedValueOnce(new Error(SECRET));
        const chat = await get('/api/llm/usecase-default?usecase=chat&unassigned=empty');
        vi.mocked(resolver.resolveInlineCompletionUsecase).mockRejectedValueOnce(new Error(SECRET));
        const inline = await get('/api/llm/usecase-default?usecase=inline_completion&unassigned=empty');
        for (const r of [chat, inline]) {
          expect(r.statusCode).toBe(503);
          expect(r.body).not.toMatch(/ECONNREFUSED|hunter2|10\.9\.8\.7/);
          expect(r.json()).toEqual({ error: 'The use case could not be resolved right now. Try again shortly.' });
        }
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('rejects an unknown unassigned value with 400 and requires authentication', async () => {
    expect((await get('/api/llm/usecase-default?usecase=chat&unassigned=null')).statusCode).toBe(400);
    expect((await get('/api/llm/usecase-default?usecase=chat&unassigned=empty', null)).statusCode).toBe(401);
  });
});
