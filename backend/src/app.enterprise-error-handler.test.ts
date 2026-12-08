import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { LOGOUT_ACCOUNT_MISMATCH_CODE } from '@compendiq/contracts';
import type * as EnterpriseLoader from './core/enterprise/loader.js';

/**
 * Routes the enterprise plugin registers answer through the app's error
 * handler (compendiq-ee#379). `buildApp()` calls `enterprise.registerRoutes()`
 * during its bootstrap, and a route takes the error handler that exists when
 * Fastify processes its registration (at the next awaited `register`), so the
 * handler has to be installed first.
 * The stub plugin registers its routes in the two ways the real plugin does:
 * directly on the instance it is handed, and inside a plugin loaded with an
 * awaited `register`.
 */

vi.mock('./core/enterprise/loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof EnterpriseLoader>();
  // `vi.mock` factories are hoisted above the static imports, so the module
  // the factory needs is loaded inside it.
  const { noopPlugin } = await import('./core/enterprise/noop.js');
  const routes = (fastify: FastifyInstance, prefix: string) => {
    fastify.get(`${prefix}/validation`, async () => z.object({ name: z.string() }).parse({}));
    fastify.get(`${prefix}/unexpected`, async () => {
      throw new Error('driver text that must not leave the server');
    });
    fastify.get(`${prefix}/public-code`, async () => {
      throw Object.assign(fastify.httpErrors.conflict('Refused.'), { code: LOGOUT_ACCOUNT_MISMATCH_CODE });
    });
    fastify.get(`${prefix}/private-code`, async () => {
      throw Object.assign(fastify.httpErrors.conflict('Refused.'), { code: 'internal_detail' });
    });
  };
  return {
    ...actual,
    loadEnterprisePlugin: async () => ({
      ...noopPlugin,
      registerRoutes: async (fastify: FastifyInstance) => {
        // In this order, as in the real plugin: the registration of a route
        // defined directly is processed when the next awaited `register` runs.
        routes(fastify, '/api/enterprise-probe/direct');
        await fastify.register(async (child) => routes(child, '/api/enterprise-probe/plugin'));
      },
    }),
  };
});

import { buildApp } from './app.js';
import { setupTestDb, teardownTestDb, isDbAvailable } from './test-db-helper.js';

const dbAvailable = await isDbAvailable();

describe.skipIf(!dbAvailable)('routes registered by the enterprise plugin use the app error handler', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await setupTestDb();
    app = await buildApp();
    await app.ready();
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await teardownTestDb();
  });

  describe.each(['direct', 'plugin'])('registered as %s', (form) => {
    const get = async (route: string) => {
      const reply = await app.inject({ method: 'GET', url: `/api/enterprise-probe/${form}/${route}` });
      return { status: reply.statusCode, body: reply.json() };
    };

    it('a ZodError is a 400 ValidationError that names the field', async () => {
      const { status, body } = await get('validation');
      expect(status).toBe(400);
      expect(body).toMatchObject({ error: 'ValidationError', statusCode: 400 });
      expect(body.message).toMatch(/^name: /);
    });

    it('an unexpected error is a 500 without its message', async () => {
      expect(await get('unexpected')).toEqual({
        status: 500,
        body: { error: 'InternalServerError', message: 'Internal Server Error', statusCode: 500 },
      });
    });

    it('an HTTP error keeps its name, its message and a public code', async () => {
      expect(await get('public-code')).toEqual({
        status: 409,
        body: { error: 'ConflictError', message: 'Refused.', statusCode: 409, code: LOGOUT_ACCOUNT_MISMATCH_CODE },
      });
    });

    it('a code that is not public is not sent', async () => {
      expect(await get('private-code')).toEqual({
        status: 409,
        body: { error: 'ConflictError', message: 'Refused.', statusCode: 409 },
      });
    });
  });
});
