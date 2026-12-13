import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import sensible from '@fastify/sensible';
import { ZodError } from 'zod';
import { adminRoutes } from './admin.js';
import * as enterpriseLoader from '../../core/enterprise/loader.js';

// Mock external dependencies. Passthrough keeps the real encryptPat/decryptPat
// (used by PUT /admin/smtp to encrypt smtp_pass at rest, #738) while stubbing
// the key-rotation entry point.
vi.mock('../../core/utils/crypto.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/utils/crypto.js')>();
  return {
    ...actual,
    // #1761 — spy-wrapped so a test can make encryption fail once.
    encryptPat: vi.fn(actual.encryptPat),
    reEncryptPat: vi.fn().mockReturnValue(null),
  };
});

vi.mock('../../core/services/audit-service.js', () => ({
  getAuditLog: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, limit: 50 }),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

// Mock error tracker
vi.mock('../../core/services/error-tracker.js', () => ({
  listErrors: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, limit: 50 }),
  resolveError: vi.fn().mockResolvedValue(true),
  getErrorSummary: vi.fn().mockResolvedValue({
    last24h: [{ errorType: 'Error', count: 5, lastOccurrence: new Date().toISOString() }],
    last7d: [],
    last30d: [],
    unresolvedCount: 3,
  }),
  trackError: vi.fn().mockResolvedValue(undefined),
}));

// Mock the database
vi.mock('../../core/db/postgres.js', () => ({
  query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
  getPool: vi.fn().mockReturnValue({}),
  runMigrations: vi.fn(),
  closePool: vi.fn(),
}));

vi.mock('../../core/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

// issue #743 — mock nodemailer at the boundary so the SMTP route tests can
// assert which credentials reach the live transport.
vi.mock('nodemailer', () => {
  const sendMail = vi.fn().mockResolvedValue({ messageId: 'test-123' });
  const close = vi.fn();
  return {
    default: {
      createTransport: vi.fn().mockReturnValue({ sendMail, close }),
    },
  };
});

// LLM provider + per-use-case assignment routes have moved to
// `/admin/llm-providers` + `/admin/llm-usecases` — see the dedicated tests in
// `backend/src/routes/llm/llm-providers.test.ts` and `.../llm-usecases.test.ts`.
// Here we only need to stub `getEmbeddingDimensions` which is read by
// `GET /admin/settings` for the `embeddingDimensions` response field.
vi.mock('../../core/services/admin-settings-service.js', () => ({
  getEmbeddingDimensions: vi.fn().mockResolvedValue(1024),
  getAdminAccessDeniedRetentionDays: vi.fn().mockResolvedValue(90),
  getWebhookDeliveriesRetentionDays: vi.fn().mockResolvedValue(90),
  getJobHistoryRetentionDays: vi.fn().mockResolvedValue(90),
  getNotificationsReadRetentionDays: vi.fn().mockResolvedValue(90),
  getPageVersionsRetentionDays: vi.fn().mockResolvedValue(90),
  // Worker batch sizes — the real row → default cascade is covered in
  // `admin-retrieval-settings.test.ts` against the real service.
  getWorkerBatchSize: vi.fn().mockResolvedValue(5),
  // #113 Phase B-3 — synchronous cluster-wide cached getters used by the
  // GET /admin/settings response builder. Test-default values mirror the
  // hardcoded defaults in `admin-settings-service.ts`.
  getLlmConcurrency: vi.fn().mockReturnValue(4),
  getLlmMaxQueueDepth: vi.fn().mockReturnValue(50),
  // #1118 — retrieval knobs. Stubbed at their reader defaults here because
  // this file's subject is the surrounding settings surface. The knobs' own
  // read/write/invalidate behaviour is exercised against the REAL service in
  // `admin-retrieval-settings.test.ts`, which is what makes the cache
  // invalidation assertion there mean something.
  getRagFetchWidth: vi.fn().mockResolvedValue(10),
  getRagRerankCandidates: vi.fn().mockResolvedValue(30),
  getRagConfidenceThreshold: vi.fn().mockResolvedValue(0),
  getRagConfidenceThresholdRerank: vi.fn().mockResolvedValue(0),
  getRagContextCharsPerPage: vi.fn().mockResolvedValue(6000),
  getRagPinIdentifiersEnabled: vi.fn().mockResolvedValue(true),
  getRagMmrConfig: vi.fn().mockResolvedValue({ enabled: false, lambda: 0.7 }),
  getRagRankingPriorWeight: vi.fn().mockResolvedValue(0),
  // #1115 P2 — the image-index intake knobs, at their reader defaults for the
  // same reason as the nine above.
  getRagImagesPerPageMax: vi.fn().mockResolvedValue(20),
  getRagImageIndexExternal: vi.fn().mockResolvedValue(true),
  invalidateRagImageIntakeCache: vi.fn(),
  getRagAnswerMaxImages: vi.fn().mockResolvedValue(2),
  invalidateRagAnswerMaxImagesCache: vi.fn(),
  // #1615 — the image-analysis output-token ceiling, at its reader default.
  // Its own row → default cascade and PUT invalidation are exercised against
  // the real service in `admin-retrieval-settings.test.ts`.
  getImageAnalysisMaxOutputTokens: vi.fn().mockResolvedValue(8192),
  invalidateImageAnalysisMaxOutputTokensCache: vi.fn(),
  // #1285 — the ef_search floor, likewise at its reader default. Its own
  // row → env-bootstrap → 100 cascade is exercised against the real service.
  // Review r1: the GET reads the SOURCE too, so the panel can tell an
  // instance running on the env var from one holding a saved row.
  resolveRagEfSearch: vi.fn().mockResolvedValue({ value: 100, source: 'default' }),
  invalidateRagEfSearchCache: vi.fn(),
  noteRagEfSearchRowSaved: vi.fn(),
  invalidateRagFetchWidthCache: vi.fn(),
  invalidateRagRerankCandidatesCache: vi.fn(),
  invalidateRagConfidenceThresholdCache: vi.fn(),
  invalidateRagContextCharsCache: vi.fn(),
  invalidateRagPinIdentifiersCache: vi.fn(),
  invalidateRagMmrCache: vi.fn(),
  invalidateRagRankingPriorCache: vi.fn(),
}));

// #113 Phase B-3 — `setLlmConcurrencyClusterWide` / `setLlmMaxQueueDepthClusterWide`
// are imported by the PUT /admin/settings handler. Mock to no-ops so the
// tests don't try to UPSERT or publish through the cache-bus during the
// route-level assertions.
vi.mock('../../domains/llm/services/llm-queue.js', () => ({
  setLlmConcurrencyClusterWide: vi.fn().mockResolvedValue(undefined),
  setLlmMaxQueueDepthClusterWide: vi.fn().mockResolvedValue(undefined),
}));

// #1757 — spy-wrapped passthroughs so the PUT /admin/smtp tests can check the
// handler's order (persist → apply → reload → audit → publish) and the
// cluster signal, while the real email-service and (inactive) bus still run.
vi.mock('../../core/services/email-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/services/email-service.js')>();
  return {
    ...actual,
    updateSmtpConfig: vi.fn(actual.updateSmtpConfig),
    reloadSmtpConfigFromDb: vi.fn(actual.reloadSmtpConfigFromDb),
  };
});
vi.mock('../../core/services/redis-cache-bus.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/services/redis-cache-bus.js')>();
  return { ...actual, publish: vi.fn(actual.publish) };
});

import nodemailer from 'nodemailer';
import { listErrors, resolveError, getErrorSummary } from '../../core/services/error-tracker.js';
import { decryptPat, encryptPat, isEncryptedSecretFormat, reEncryptPat } from '../../core/utils/crypto.js';
import { query as mockQuery } from '../../core/db/postgres.js';
import { _resetStreamCapCache } from '../../core/services/sse-stream-limiter.js';
import { _resetCache as _resetRateLimitsCache } from '../../core/services/rate-limit-service.js';
import {
  getAdminAccessDeniedRetentionDays as mockGetAdminAccessDeniedRetentionDays,
  getJobHistoryRetentionDays as mockGetJobHistoryRetentionDays,
  getNotificationsReadRetentionDays as mockGetNotificationsReadRetentionDays,
} from '../../core/services/admin-settings-service.js';
import { logAuditEvent } from '../../core/services/audit-service.js';
import { reloadSmtpConfigFromDb, updateSmtpConfig } from '../../core/services/email-service.js';
import { publish } from '../../core/services/redis-cache-bus.js';

describe('Admin routes', () => {
  let app: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(sensible);

    // Match production error handler for Zod validation errors
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof ZodError) {
        reply.status(400).send({
          error: 'ValidationError',
          message: error.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join('; '),
          statusCode: 400,
        });
        return;
      }
      reply.status(error.statusCode ?? 500).send({ error: error.message, statusCode: error.statusCode ?? 500 });
    });

    // Decorate with mock auth
    app.decorate('authenticate', async (request: { userId: string; username: string; userRole: string }) => {
      request.userId = 'admin-user-id';
      request.username = 'admin';
      request.userRole = 'admin';
    });
    app.decorate('requireAdmin', async (request: { userId: string; username: string; userRole: string }) => {
      request.userId = 'admin-user-id';
      request.username = 'admin';
      request.userRole = 'admin';
    });

    await app.register(adminRoutes, { prefix: '/api' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // Reset in-module caches that read from admin_settings so each test sees
    // a fresh mocked `query()` result.
    _resetStreamCapCache();
    _resetRateLimitsCache();
  });

  // ========================
  // Error monitoring routes
  // ========================

  describe('GET /api/admin/errors', () => {
    it('should return paginated errors', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/errors?page=1&limit=10',
      });

      expect(response.statusCode).toBe(200);
      expect(listErrors).toHaveBeenCalledWith({
        page: 1,
        limit: 10,
        errorType: undefined,
        resolved: undefined,
      });
    });

    it('should filter by error type', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/errors?errorType=TypeError',
      });

      expect(response.statusCode).toBe(200);
      expect(listErrors).toHaveBeenCalledWith(
        expect.objectContaining({ errorType: 'TypeError' }),
      );
    });

    it('should filter by resolved status', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/errors?resolved=false',
      });

      expect(response.statusCode).toBe(200);
      expect(listErrors).toHaveBeenCalledWith(
        expect.objectContaining({ resolved: false }),
      );
    });
  });

  describe('PUT /api/admin/errors/:id/resolve', () => {
    it('should resolve an error', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/errors/some-uuid/resolve',
      });

      expect(response.statusCode).toBe(200);
      expect(resolveError).toHaveBeenCalledWith('some-uuid');
      expect(JSON.parse(response.body).message).toBe('Error marked as resolved');
    });

    it('should return 404 for non-existent error', async () => {
      (resolveError as ReturnType<typeof vi.fn>).mockResolvedValue(false);

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/errors/nonexistent-id/resolve',
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe('GET /api/admin/errors/summary', () => {
    it('should return error summary', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/errors/summary',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body).toHaveProperty('last24h');
      expect(body).toHaveProperty('last7d');
      expect(body).toHaveProperty('last30d');
      expect(body).toHaveProperty('unresolvedCount');
      expect(body.unresolvedCount).toBe(3);
      expect(getErrorSummary).toHaveBeenCalled();
    });
  });

  // ========================
  // Label management routes
  // ========================

  describe('GET /api/admin/labels', () => {
    it('should return all labels with counts', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({
        rows: [
          { label: 'architecture', page_count: 5 },
          { label: 'howto', page_count: 12 },
        ],
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/labels',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body).toEqual([
        { name: 'architecture', pageCount: 5 },
        { name: 'howto', pageCount: 12 },
      ]);
    });

    it('should return empty array when no labels exist', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [] });

      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/labels',
      });

      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toEqual([]);
    });
  });

  describe('PUT /api/admin/labels/rename', () => {
    it('should reject when oldName equals newName', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/labels/rename',
        payload: { oldName: 'same', newName: 'same' },
      });

      expect(response.statusCode).toBe(400);
    });

    it('should reject when names are missing', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/labels/rename',
        payload: {},
      });

      expect(response.statusCode).toBe(400);
    });
  });

  // ========================
  // Admin settings routes (draw.io URL)
  // ========================

  describe('GET /api/admin/settings - drawioEmbedUrl', () => {
    it('returns drawioEmbedUrl as null when not configured', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({
        rows: [
          { setting_key: 'embedding_chunk_size', setting_value: '500' },
          { setting_key: 'embedding_chunk_overlap', setting_value: '50' },
        ],
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/settings',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.drawioEmbedUrl).toBeNull();
      expect(body.embeddingChunkSize).toBe(500);
      expect(body.embeddingChunkOverlap).toBe(50);
    });

    it('returns drawioEmbedUrl when configured', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({
        rows: [
          { setting_key: 'embedding_chunk_size', setting_value: '500' },
          { setting_key: 'embedding_chunk_overlap', setting_value: '50' },
          { setting_key: 'drawio_embed_url', setting_value: 'https://my-drawio.internal' },
        ],
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/settings',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.drawioEmbedUrl).toBe('https://my-drawio.internal');
    });
  });

  // LLM provider + per-use-case-assignment routes moved to
  // /admin/llm-providers and /admin/llm-usecases — tested in dedicated files.

  describe('GET /api/admin/settings - llmMaxConcurrentStreamsPerUser (#268)', () => {
    it('returns the configured cap when the admin_settings row is present', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockImplementation(
        async (sql: string, params?: unknown[]) => {
          if (
            typeof sql === 'string'
            && sql.includes('SELECT setting_value FROM admin_settings')
            && params?.[0] === 'llm_max_concurrent_streams_per_user'
          ) {
            return { rows: [{ setting_value: '7' }] };
          }
          // Default response for the multi-key admin-settings SELECT.
          return { rows: [] };
        },
      );

      const response = await app.inject({ method: 'GET', url: '/api/admin/settings' });
      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.llmMaxConcurrentStreamsPerUser).toBe(7);
    });

    it('returns the hard default (3) when the admin_settings row is absent', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [] });

      const response = await app.inject({ method: 'GET', url: '/api/admin/settings' });
      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.llmMaxConcurrentStreamsPerUser).toBe(3);
    });
  });

  describe('PUT /api/admin/settings - llmMaxConcurrentStreamsPerUser (#268)', () => {
    it('upserts the cap via admin_settings and invalidates the cache', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { llmMaxConcurrentStreamsPerUser: 5 },
      });

      expect(response.statusCode).toBe(200);

      // Verify the key+value were written as an INSERT … ON CONFLICT upsert.
      const calls = (mockQuery as ReturnType<typeof vi.fn>).mock.calls as Array<[string, ...unknown[]]>;
      const upsert = calls.find(([sql, params]) =>
        typeof sql === 'string'
        && sql.includes('INSERT INTO admin_settings')
        && Array.isArray(params)
        && (params as unknown[])[0] === 'llm_max_concurrent_streams_per_user'
        && (params as unknown[])[1] === '5',
      );
      expect(upsert).toBeDefined();
    });

    it('rejects values outside [1, 20]', async () => {
      const low = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { llmMaxConcurrentStreamsPerUser: 0 },
      });
      expect(low.statusCode).toBe(400);

      const high = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { llmMaxConcurrentStreamsPerUser: 21 },
      });
      expect(high.statusCode).toBe(400);
    });

    it('rejects non-integer values', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { llmMaxConcurrentStreamsPerUser: 3.5 },
      });
      expect(response.statusCode).toBe(400);
    });
  });

  // #113 Phase B-3 — cluster-wide LLM queue settings
  describe('GET /api/admin/settings - llmConcurrency / llmMaxQueueDepth (#113 Phase B-3)', () => {
    it('returns the values produced by the cluster-wide cached getters', async () => {
      const { getLlmConcurrency, getLlmMaxQueueDepth } = await import(
        '../../core/services/admin-settings-service.js'
      );
      (getLlmConcurrency as ReturnType<typeof vi.fn>).mockReturnValueOnce(12);
      (getLlmMaxQueueDepth as ReturnType<typeof vi.fn>).mockReturnValueOnce(250);

      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [] });
      const response = await app.inject({ method: 'GET', url: '/api/admin/settings' });
      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.llmConcurrency).toBe(12);
      expect(body.llmMaxQueueDepth).toBe(250);
    });

    it('falls back to the default getter values (4 / 50) when nothing is configured', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [] });
      const response = await app.inject({ method: 'GET', url: '/api/admin/settings' });
      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.llmConcurrency).toBe(4);
      expect(body.llmMaxQueueDepth).toBe(50);
    });
  });

  describe('PUT /api/admin/settings - llmConcurrency / llmMaxQueueDepth (#113 Phase B-3)', () => {
    it('routes llmConcurrency through setLlmConcurrencyClusterWide (DB UPSERT + cache-bus publish)', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });
      const { setLlmConcurrencyClusterWide } = await import(
        '../../domains/llm/services/llm-queue.js'
      );

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { llmConcurrency: 10 },
      });

      expect(response.statusCode).toBe(200);
      expect(setLlmConcurrencyClusterWide).toHaveBeenCalledWith(10);
    });

    it('routes llmMaxQueueDepth through setLlmMaxQueueDepthClusterWide', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });
      const { setLlmMaxQueueDepthClusterWide } = await import(
        '../../domains/llm/services/llm-queue.js'
      );

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { llmMaxQueueDepth: 75 },
      });

      expect(response.statusCode).toBe(200);
      expect(setLlmMaxQueueDepthClusterWide).toHaveBeenCalledWith(75);
    });

    it('does NOT call the cluster-wide setters when the field is omitted', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });
      const { setLlmConcurrencyClusterWide, setLlmMaxQueueDepthClusterWide } = await import(
        '../../domains/llm/services/llm-queue.js'
      );
      (setLlmConcurrencyClusterWide as ReturnType<typeof vi.fn>).mockClear();
      (setLlmMaxQueueDepthClusterWide as ReturnType<typeof vi.fn>).mockClear();

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { rateLimitGlobal: 5000 },
      });

      expect(response.statusCode).toBe(200);
      expect(setLlmConcurrencyClusterWide).not.toHaveBeenCalled();
      expect(setLlmMaxQueueDepthClusterWide).not.toHaveBeenCalled();
    });

    it('rejects llmConcurrency outside [1, 100]', async () => {
      const low = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { llmConcurrency: 0 },
      });
      expect(low.statusCode).toBe(400);

      const high = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { llmConcurrency: 101 },
      });
      expect(high.statusCode).toBe(400);
    });

    it('rejects llmMaxQueueDepth outside [1, 1000]', async () => {
      const low = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { llmMaxQueueDepth: 0 },
      });
      expect(low.statusCode).toBe(400);

      const high = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { llmMaxQueueDepth: 1001 },
      });
      expect(high.statusCode).toBe(400);
    });

    it('rejects non-integer llmConcurrency', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { llmConcurrency: 4.5 },
      });
      expect(response.statusCode).toBe(400);
    });
  });

  describe('PUT /api/admin/settings - drawioEmbedUrl only (no re-embedding)', () => {
    it('saves drawioEmbedUrl and does NOT trigger embedding_dirty update', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { drawioEmbedUrl: 'https://my-drawio.internal' },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.message).toBe('Admin settings updated');

      // Verify that no UPDATE pages SET embedding_dirty query was made
      const calls = (mockQuery as ReturnType<typeof vi.fn>).mock.calls as Array<[string, ...unknown[]]>;
      const embeddingDirtyCall = calls.find(([sql]) =>
        typeof sql === 'string' && sql.includes('embedding_dirty'),
      );
      expect(embeddingDirtyCall).toBeUndefined();
    });

    it('rejects invalid URL for drawioEmbedUrl', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { drawioEmbedUrl: 'not-a-valid-url' },
      });

      expect(response.statusCode).toBe(400);
    });

    it('rejects empty string for drawioEmbedUrl (use null to clear)', async () => {
      // Prior contract silently accepted '' and treated it as clear; the new
      // tri-state contract requires callers to send explicit null instead.
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { drawioEmbedUrl: '' },
      });

      expect(response.statusCode).toBe(400);
    });

    it('clears drawioEmbedUrl when explicit null is sent', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { drawioEmbedUrl: null },
      });

      expect(response.statusCode).toBe(200);

      // The handler must issue a DELETE against admin_settings for drawio_embed_url.
      const calls = (mockQuery as ReturnType<typeof vi.fn>).mock.calls as Array<[string, ...unknown[]]>;
      const deleteCall = calls.find(([sql]) =>
        typeof sql === 'string'
        && sql.includes('DELETE FROM admin_settings')
        && sql.includes('drawio_embed_url'),
      );
      expect(deleteCall).toBeDefined();

      // And must NOT queue an upsert for the same key — the if/else branch is
      // mutually exclusive, so both paths executing would indicate a regression.
      const upsertCall = calls.find(([sql, ...params]) =>
        typeof sql === 'string'
        && sql.includes('INSERT INTO admin_settings')
        && params.some((p) => p === 'drawio_embed_url'),
      );
      expect(upsertCall).toBeUndefined();
    });
  });

  describe('PUT /api/admin/settings - embeddingChunkSize + drawioEmbedUrl (re-embedding triggered)', () => {
    it('triggers embedding_dirty update when chunk settings change alongside drawioEmbedUrl', async () => {
      // Mock responses: first for the current chunk values fetch, then for the upserts, then for the dirty update
      (mockQuery as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // upsert chunk size
        .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // upsert drawio url
        .mockResolvedValueOnce({ rows: [], rowCount: 100 }); // UPDATE pages SET embedding_dirty = TRUE

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { embeddingChunkSize: 512, drawioEmbedUrl: 'https://my-drawio.internal' },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      // When chunk settings change, the re-embedding message should be returned
      expect(body.message).toBe('Admin settings updated, all pages queued for re-embedding');

      // Verify that UPDATE pages SET embedding_dirty WAS called
      const calls = (mockQuery as ReturnType<typeof vi.fn>).mock.calls as Array<[string, ...unknown[]]>;
      const embeddingDirtyCall = calls.find(([sql]) =>
        typeof sql === 'string' && sql.includes('embedding_dirty'),
      );
      expect(embeddingDirtyCall).toBeDefined();
    });
  });

  describe('PUT /api/admin/settings - chunk changes during a shadow migration (#1116 r8/r9)', () => {
    it('refuses with 409 and writes NOTHING when a migration is in progress', async () => {
      // A chunk change dirties the whole corpus; during a migration's
      // `swapped` phase the rollback that deletes NULL-vector rows would then
      // empty it. Refusing AFTER the settings upsert would be its own bug —
      // the new chunk size persisted with the corpus never re-chunked.
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({
        rows: [{ setting_value: JSON.stringify({ status: 'swapped', providerId: 'p', model: 'm', dimensions: 8, columnType: 'vector(8)', indexed: true, startedAt: '2026-08-06T00:00:00.000Z' }) }],
        rowCount: 1,
      });

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { embeddingChunkSize: 512 },
      });

      expect(response.statusCode).toBe(409);
      const calls = (mockQuery as ReturnType<typeof vi.fn>).mock.calls as Array<[string, ...unknown[]]>;
      expect(calls.find(([sql]) => typeof sql === 'string' && sql.includes('embedding_dirty'))).toBeUndefined();
      expect(calls.find(([sql]) => typeof sql === 'string' && /INSERT INTO admin_settings/i.test(sql))).toBeUndefined();
    });
  });

  // ─── Plan §2.7 / §4.5 RED #11 — reembedHistoryRetention wiring ──────────
  describe('reembedHistoryRetention (issue #257)', () => {
    it('GET /api/admin/settings returns 150 when no row is stored (default)', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({
        rows: [
          { setting_key: 'embedding_chunk_size', setting_value: '500' },
          { setting_key: 'embedding_chunk_overlap', setting_value: '50' },
        ],
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/settings',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.reembedHistoryRetention).toBe(150);
    });

    it('GET /api/admin/settings reflects the persisted admin_settings row', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({
        rows: [
          { setting_key: 'embedding_chunk_size', setting_value: '500' },
          { setting_key: 'embedding_chunk_overlap', setting_value: '50' },
          { setting_key: 'reembed_history_retention', setting_value: '500' },
        ],
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/settings',
      });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).reembedHistoryRetention).toBe(500);
    });

    it('PUT /api/admin/settings persists reembedHistoryRetention via UPSERT', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { reembedHistoryRetention: 500 },
      });

      expect(response.statusCode).toBe(200);
      const calls = (mockQuery as ReturnType<typeof vi.fn>).mock.calls as Array<[string, ...unknown[]]>;
      const upsert = calls.find(([sql, args]) =>
        typeof sql === 'string' &&
        sql.includes('INSERT INTO admin_settings') &&
        Array.isArray(args) &&
        args[0] === 'reembed_history_retention',
      );
      expect(upsert).toBeTruthy();
      // Persisted as text — the value is stringified.
      expect((upsert![1] as unknown[])[1]).toBe('500');
    });

    it('PUT rejects values below 10 with 400 (validated by Zod)', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { reembedHistoryRetention: 5 },
      });
      expect(response.statusCode).toBe(400);
    });

    it('PUT rejects values above 10000 with 400', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { reembedHistoryRetention: 10_001 },
      });
      expect(response.statusCode).toBe(400);
    });
  });

  // ─── #1797 — webhookDeliveriesRetentionDays wiring ──────────────────────
  describe('webhookDeliveriesRetentionDays (issue #1797)', () => {
    it('GET /api/admin/settings returns the getter value (90 default)', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [] });

      const response = await app.inject({ method: 'GET', url: '/api/admin/settings' });

      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).webhookDeliveriesRetentionDays).toBe(90);
    });

    it('PUT /api/admin/settings persists webhookDeliveriesRetentionDays via UPSERT', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { webhookDeliveriesRetentionDays: 45 },
      });

      expect(response.statusCode).toBe(200);
      const calls = (mockQuery as ReturnType<typeof vi.fn>).mock.calls as Array<[string, ...unknown[]]>;
      const upsert = calls.find(([sql, args]) =>
        typeof sql === 'string' &&
        sql.includes('INSERT INTO admin_settings') &&
        Array.isArray(args) &&
        args[0] === 'webhook_deliveries_retention_days',
      );
      expect(upsert).toBeTruthy();
      expect((upsert![1] as unknown[])[1]).toBe('45');
    });

    it.each([6, 3651, 30.5])('PUT rejects %s with 400 (validated by Zod)', async (value) => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { webhookDeliveriesRetentionDays: value },
      });
      expect(response.statusCode).toBe(400);
    });
  });

  describe('page version age retention (#2118)', () => {
    it.each([
      ['community', 'active', undefined],
      ['enterprise', 'inactive', 'enterprise'],
      ['failed', 'inactive', 'enterprise_load_failed'],
      ['unloaded', 'inactive', 'edition_unknown'],
    ] as const)('GET discloses process eligibility for %s', async (state, rule, reason) => {
      const spy = vi.spyOn(enterpriseLoader, 'getEnterpriseLoadState').mockReturnValue(state);
      try {
        const response = await app.inject({ method: 'GET', url: '/api/admin/settings' });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ pageVersionsRetentionDays: 90, pageVersionsAgeRule: rule });
        expect(response.json().pageVersionsAgeRuleReason).toBe(reason);
      } finally { spy.mockRestore(); }
    });
    it('PUT confirms exactly the submitted value after persisting it', async () => {
      const response = await app.inject({
        method: 'PUT', url: '/api/admin/settings', payload: { pageVersionsRetentionDays: 120 },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().applied).toEqual({ pageVersionsRetentionDays: 120 });
      expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO admin_settings'),
        ['page_versions_retention_days', '120']);
    });
    it.each([0, 6, 3651, 1.5])('PUT refuses invalid %s', async value => {
      const response = await app.inject({
        method: 'PUT', url: '/api/admin/settings', payload: { pageVersionsRetentionDays: value },
      });
      expect(response.statusCode).toBe(400);
    });
  });

  // ─── #1760 — jobHistoryRetentionDays / notificationsReadRetentionDays wiring ──
  describe.each([
    {
      field: 'jobHistoryRetentionDays',
      key: 'job_history_retention_days',
      getter: mockGetJobHistoryRetentionDays,
    },
    {
      field: 'notificationsReadRetentionDays',
      key: 'notifications_read_retention_days',
      getter: mockGetNotificationsReadRetentionDays,
    },
  ])('$field (issue #1760)', ({ field, key, getter }) => {
    it('GET /api/admin/settings returns the getter value', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [] });
      (getter as ReturnType<typeof vi.fn>).mockResolvedValueOnce(120);

      const response = await app.inject({ method: 'GET', url: '/api/admin/settings' });

      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)[field]).toBe(120);
    });

    it('GET /api/admin/settings returns 90 by default', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [] });

      const response = await app.inject({ method: 'GET', url: '/api/admin/settings' });

      expect(JSON.parse(response.body)[field]).toBe(90);
    });

    it('PUT /api/admin/settings persists the field via UPSERT', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { [field]: 7 },
      });

      expect(response.statusCode).toBe(200);
      const calls = (mockQuery as ReturnType<typeof vi.fn>).mock.calls as Array<[string, ...unknown[]]>;
      const upsert = calls.find(([sql, args]) =>
        typeof sql === 'string' &&
        sql.includes('INSERT INTO admin_settings') &&
        Array.isArray(args) &&
        args[0] === key,
      );
      expect(upsert).toBeTruthy();
      expect((upsert![1] as unknown[])[1]).toBe('7');
    });

    it.each([6, 3651, 30.5])('PUT rejects %s with 400 (validated by Zod)', async (value) => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { [field]: value },
      });
      expect(response.statusCode).toBe(400);
    });
  });

  // ─── #264 — adminAccessDeniedRetentionDays wiring ───────────────────────
  describe('adminAccessDeniedRetentionDays (issue #264)', () => {
    it('GET /api/admin/settings returns the value produced by the getter (90 default)', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [] });
      (mockGetAdminAccessDeniedRetentionDays as ReturnType<typeof vi.fn>).mockResolvedValueOnce(90);

      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/settings',
      });

      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).adminAccessDeniedRetentionDays).toBe(90);
    });

    it('GET /api/admin/settings reflects a custom getter value (e.g. 30 after admin-PUT)', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [] });
      (mockGetAdminAccessDeniedRetentionDays as ReturnType<typeof vi.fn>).mockResolvedValueOnce(30);

      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/settings',
      });

      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).adminAccessDeniedRetentionDays).toBe(30);
    });

    it('PUT /api/admin/settings persists adminAccessDeniedRetentionDays via UPSERT', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { adminAccessDeniedRetentionDays: 30 },
      });

      expect(response.statusCode).toBe(200);
      const calls = (mockQuery as ReturnType<typeof vi.fn>).mock.calls as Array<[string, ...unknown[]]>;
      const upsert = calls.find(([sql, args]) =>
        typeof sql === 'string' &&
        sql.includes('INSERT INTO admin_settings') &&
        Array.isArray(args) &&
        args[0] === 'admin_access_denied_retention_days',
      );
      expect(upsert).toBeTruthy();
      // Persisted as text — the value is stringified.
      expect((upsert![1] as unknown[])[1]).toBe('30');
    });

    it('PUT rejects values below 7 with 400 (validated by Zod)', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { adminAccessDeniedRetentionDays: 6 },
      });
      expect(response.statusCode).toBe(400);
    });

    it('PUT rejects values above 3650 with 400', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { adminAccessDeniedRetentionDays: 3651 },
      });
      expect(response.statusCode).toBe(400);
    });

    it('PUT rejects non-integer values with 400', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { adminAccessDeniedRetentionDays: 30.5 },
      });
      expect(response.statusCode).toBe(400);
    });
  });

  // #1757 — PUT /admin/smtp re-reads the smtp_* rows after its upsert, so the
  // SMTP suites that check the live configuration back the mocked `query`
  // with a small in-memory admin_settings: the upsert stores its rows and the
  // reload's SELECT returns them.
  const smtpSettingsStore = () => {
    const rows = new Map<string, string>();
    const impl = async (sql: unknown, params?: unknown[]) => {
      if (typeof sql === 'string' && sql.includes('INSERT INTO admin_settings')) {
        const [keys, values] = params as [string[], string[]];
        keys.forEach((key, i) => rows.set(key, values[i]!));
        return { rows: [], rowCount: keys.length };
      }
      if (typeof sql === 'string' && sql.includes(`LIKE 'smtp_%'`)) {
        const result = [...rows].map(([setting_key, setting_value]) => ({ setting_key, setting_value }));
        return { rows: result, rowCount: result.length };
      }
      return { rows: [], rowCount: 0 };
    };
    return { rows, impl };
  };

  // ========================
  // SMTP settings — masked password sentinel (issue #743)
  // ========================
  // GET /admin/smtp masks the password as '••••••••'; the admin UI round-trips
  // that value on save. The mask must never reach the live transport nor be
  // persisted to admin_settings.
  describe('PUT /api/admin/smtp - masked password sentinel (#743)', () => {
    const SMTP_MASK = '••••••••';

    it('keeps the real password on the live transport when the masked sentinel is round-tripped', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockImplementation(smtpSettingsStore().impl);

      // 1. Admin saves real credentials.
      let response = await app.inject({
        method: 'PUT',
        url: '/api/admin/smtp',
        payload: {
          host: 'smtp.test.local',
          port: 587,
          secure: false,
          user: 'mailer',
          pass: 'real-secret-password',
          from: 'noreply@test.local',
          enabled: true,
        },
      });
      expect(response.statusCode).toBe(200);

      // 2. GET returns the masked password, which the UI round-trips on the
      //    next save (here: changing the port).
      const getResponse = await app.inject({ method: 'GET', url: '/api/admin/smtp' });
      expect(getResponse.statusCode).toBe(200);
      expect(JSON.parse(getResponse.body).pass).toBe(SMTP_MASK);

      response = await app.inject({
        method: 'PUT',
        url: '/api/admin/smtp',
        payload: {
          host: 'smtp.test.local',
          port: 2525,
          secure: false,
          user: 'mailer',
          pass: SMTP_MASK,
          from: 'noreply@test.local',
          enabled: true,
        },
      });
      expect(response.statusCode).toBe(200);

      // 3. The transport created for the next send must use the real
      //    password — not the literal mask.
      const testResponse = await app.inject({
        method: 'POST',
        url: '/api/admin/smtp/test',
        payload: { to: 'admin@test.local' },
      });
      expect(testResponse.statusCode).toBe(200);
      expect(JSON.parse(testResponse.body).success).toBe(true);

      const createCalls = (nodemailer.createTransport as ReturnType<typeof vi.fn>).mock.calls;
      expect(createCalls.length).toBeGreaterThan(0);
      const transportOptions = createCalls[createCalls.length - 1][0] as {
        port: number;
        auth?: { user: string; pass: string };
      };
      expect(transportOptions.port).toBe(2525);
      expect(transportOptions.auth?.pass).toBe('real-secret-password');
    });

    it('does not persist the masked sentinel to admin_settings', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/smtp',
        payload: { host: 'smtp.other.local', pass: SMTP_MASK, enabled: true },
      });
      expect(response.statusCode).toBe(200);

      const calls = (mockQuery as ReturnType<typeof vi.fn>).mock.calls as Array<[string, unknown[]]>;
      const upsert = calls.find(([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO admin_settings'));
      expect(upsert).toBeDefined();
      const persistedKeys = upsert?.[1][0] as string[];
      expect(persistedKeys).toContain('smtp_host');
      expect(persistedKeys).not.toContain('smtp_pass');
    });

    it('persists a real (non-masked) password to admin_settings', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/smtp',
        payload: { pass: 'brand-new-password' },
      });
      expect(response.statusCode).toBe(200);

      const calls = (mockQuery as ReturnType<typeof vi.fn>).mock.calls as Array<[string, unknown[]]>;
      const upsert = calls.find(([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO admin_settings'));
      expect(upsert).toBeDefined();
      const persistedKeys = upsert?.[1][0] as string[];
      const persistedValues = upsert?.[1][1] as string[];
      expect(persistedKeys).toContain('smtp_pass');
      // issue #738 — smtp_pass is now encrypted at rest, so the persisted
      // value is a versioned ciphertext that decrypts to the real password,
      // never the plaintext itself.
      const stored = persistedValues[persistedKeys.indexOf('smtp_pass')];
      expect(stored).not.toBe('brand-new-password');
      expect(isEncryptedSecretFormat(stored)).toBe(true);
      expect(decryptPat(stored)).toBe('brand-new-password');
    });
  });

  // ========================
  // SMTP settings — smtp_pass encrypted at rest (issue #738)
  // ========================
  describe('PUT /api/admin/smtp - smtp_pass encrypted at rest (#738)', () => {
    const findAdminSettingsUpsert = () => {
      const calls = (mockQuery as ReturnType<typeof vi.fn>).mock.calls as Array<[string, unknown[]]>;
      return calls.find(([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO admin_settings'));
    };

    it('persists smtp_pass encrypted, never plaintext', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/smtp',
        payload: { host: 'smtp.test.local', pass: 'super-secret-smtp', enabled: true },
      });
      expect(response.statusCode).toBe(200);

      const upsert = findAdminSettingsUpsert();
      expect(upsert).toBeDefined();
      const [, params] = upsert!;
      const keys = params[0] as string[];
      const values = params[1] as string[];
      const stored = values[keys.indexOf('smtp_pass')];

      expect(stored).not.toBe('super-secret-smtp');
      expect(stored).toMatch(/^h\d+:/); // versioned encryptPat format
      expect(decryptPat(stored)).toBe('super-secret-smtp');
    });

    it('persists an empty smtp_pass as an empty string so admins can clear it', async () => {
      (mockQuery as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [], rowCount: 0 });

      const response = await app.inject({
        method: 'PUT',
        url: '/api/admin/smtp',
        payload: { pass: '' },
      });
      expect(response.statusCode).toBe(200);

      const upsert = findAdminSettingsUpsert();
      expect(upsert).toBeDefined();
      const [, params] = upsert!;
      const keys = params[0] as string[];
      const values = params[1] as string[];
      expect(values[keys.indexOf('smtp_pass')]).toBe('');
    });
  });

  // ========================
  // SMTP settings — persist before apply (issue #1761)
  // ========================
  // A failed save must leave the live configuration untouched; a successful
  // one must make the live configuration match the persisted rows.
  describe('PUT /api/admin/smtp - persist before apply (#1761)', () => {
    const mockedQuery = mockQuery as ReturnType<typeof vi.fn>;
    const mockedCreateTransport = nodemailer.createTransport as ReturnType<typeof vi.fn>;
    const isUpsert = (sql: unknown) => typeof sql === 'string' && sql.includes('INSERT INTO admin_settings');
    const findUpsert = () =>
      (mockedQuery.mock.calls as Array<[string, unknown[]]>).find(([sql]) => isUpsert(sql));

    const previous = {
      host: 'smtp.previous.local',
      port: 587,
      secure: false,
      user: 'previous-user',
      pass: 'previous-secret',
      from: 'previous@test.local',
      enabled: true,
    };

    const put = (payload: Record<string, unknown>) =>
      app.inject({ method: 'PUT', url: '/api/admin/smtp', payload });
    const getConfig = async () => JSON.parse((await app.inject({ method: 'GET', url: '/api/admin/smtp' })).body);

    // Establishes the "previous" live configuration through the route itself.
    beforeEach(async () => {
      const store = smtpSettingsStore();
      mockedQuery.mockImplementation(store.impl);
      // Move away first so applying `previous` always drops any cached transport.
      expect((await put({ ...previous, host: 'smtp.reset.local' })).statusCode).toBe(200);
      expect((await put(previous)).statusCode).toBe(200);
      vi.clearAllMocks();
      mockedQuery.mockImplementation(store.impl);
    });

    const sendTestMail = async () => {
      const res = await app.inject({ method: 'POST', url: '/api/admin/smtp/test', payload: { to: 'admin@test.local' } });
      expect(res.statusCode).toBe(200);
      return mockedCreateTransport.mock.calls.map((c) => (c[0] as { host: string }).host);
    };

    it('answers 500 and keeps the live configuration and transport when the upsert rejects', async () => {
      mockedQuery.mockImplementation(async (sql: unknown) => {
        if (isUpsert(sql)) throw new Error('admin_settings write rejected');
        return { rows: [], rowCount: 0 };
      });

      const res = await put({ host: 'smtp.rejected.local', port: 2525, enabled: false });
      expect(res.statusCode).toBe(500);

      const config = await getConfig();
      expect(config.host).toBe(previous.host);
      expect(config.port).toBe(previous.port);
      expect(config.enabled).toBe(true);

      // The transport built for the next send uses the previous host.
      expect(await sendTestMail()).toEqual([previous.host]);
    });

    it('keeps the live configuration when encrypting the password fails', async () => {
      (encryptPat as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
        throw new Error('encryption unavailable');
      });

      const res = await put({ host: 'smtp.rejected.local', pass: 'new-secret', enabled: false });
      expect(res.statusCode).toBe(500);
      expect(findUpsert()).toBeUndefined();

      const config = await getConfig();
      expect(config.host).toBe(previous.host);
      expect(config.enabled).toBe(true);
      expect(await sendTestMail()).toEqual([previous.host]);
    });

    it('makes the live configuration equal the persisted rows after a successful save', async () => {
      const next = {
        host: 'smtp.next.local',
        port: 2525,
        secure: true,
        user: 'next-user',
        pass: 'next-secret',
        from: 'next@test.local',
        enabled: false,
      };
      const res = await put(next);
      expect(res.statusCode).toBe(200);

      const upsert = findUpsert();
      expect(upsert).toBeDefined();
      const keys = upsert![1][0] as string[];
      const values = upsert![1][1] as string[];
      const row = (key: string) => values[keys.indexOf(key)];

      const config = await getConfig();
      expect(row('smtp_host')).toBe(config.host);
      expect(Number(row('smtp_port'))).toBe(config.port);
      expect(row('smtp_secure') === 'true').toBe(config.secure);
      expect(row('smtp_user')).toBe(config.user);
      expect(row('smtp_from')).toBe(config.from);
      expect(row('smtp_enabled') === 'true').toBe(config.enabled);
      expect(decryptPat(row('smtp_pass'))).toBe(next.pass);
      expect(config.pass).toBe('••••••••');
      expect(config).toMatchObject({ host: next.host, port: next.port, secure: next.secure, enabled: next.enabled });
    });

    it('answers 200 for an empty body without an upsert and leaves the configuration unchanged', async () => {
      const res = await put({});
      expect(res.statusCode).toBe(200);
      expect(findUpsert()).toBeUndefined();

      const config = await getConfig();
      expect(config).toMatchObject({
        host: previous.host,
        port: previous.port,
        secure: previous.secure,
        user: previous.user,
        from: previous.from,
        enabled: previous.enabled,
      });
    });
  });

  // ========================
  // SMTP settings — every replica reloads after a save (issue #1757)
  // ========================
  // After a committed save the handler re-reads the rows, writes the audit row
  // and only then signals the other replicas, without waiting for the signal.
  describe('PUT /api/admin/smtp - reload and replica signal (#1757)', () => {
    const mockedQuery = mockQuery as ReturnType<typeof vi.fn>;
    const mockedPublish = publish as ReturnType<typeof vi.fn>;
    const isUpsert = (sql: unknown) => typeof sql === 'string' && sql.includes('INSERT INTO admin_settings');
    const isSmtpSelect = (sql: unknown) => typeof sql === 'string' && sql.includes(`LIKE 'smtp_%'`);
    const queryCallOrder = (match: (sql: unknown) => boolean) =>
      mockedQuery.mock.invocationCallOrder.filter((_, i) => match(mockedQuery.mock.calls[i]![0]));

    const put = (payload: Record<string, unknown>) =>
      app.inject({ method: 'PUT', url: '/api/admin/smtp', payload });
    const getConfig = async () => JSON.parse((await app.inject({ method: 'GET', url: '/api/admin/smtp' })).body);

    let store: ReturnType<typeof smtpSettingsStore>;
    beforeEach(() => {
      store = smtpSettingsStore();
      mockedQuery.mockImplementation(store.impl);
    });

    it('signals the other replicas after a successful save, with an empty payload', async () => {
      const res = await put({ host: 'smtp.saved.local', pass: 'saved-secret', enabled: true });

      expect(res.statusCode).toBe(200);
      expect(mockedPublish).toHaveBeenCalledTimes(1);
      expect(mockedPublish).toHaveBeenCalledWith('smtp:config:changed', {});
      expect(reloadSmtpConfigFromDb).toHaveBeenCalledWith('writer');
    });

    it('neither reloads nor signals when the upsert fails', async () => {
      mockedQuery.mockImplementation(async (sql: unknown, params?: unknown[]) => {
        if (isUpsert(sql)) throw new Error('admin_settings write rejected');
        return store.impl(sql, params);
      });

      const res = await put({ host: 'smtp.rejected.local', enabled: true });

      expect(res.statusCode).toBe(500);
      expect(reloadSmtpConfigFromDb).not.toHaveBeenCalled();
      expect(queryCallOrder(isSmtpSelect)).toEqual([]);
      expect(logAuditEvent).not.toHaveBeenCalled();
      expect(mockedPublish).not.toHaveBeenCalled();
    });

    it('neither reloads nor signals for an empty patch, which writes no row', async () => {
      const res = await put({});

      expect(res.statusCode).toBe(200);
      expect(queryCallOrder(isUpsert)).toEqual([]);
      expect(reloadSmtpConfigFromDb).not.toHaveBeenCalled();
      expect(queryCallOrder(isSmtpSelect)).toEqual([]);
      expect(mockedPublish).not.toHaveBeenCalled();
    });

    it('persists, applies, reloads, audits and only then signals', async () => {
      const heldRead = Promise.withResolvers<void>();
      mockedQuery.mockImplementation(async (sql: unknown, params?: unknown[]) => {
        if (isSmtpSelect(sql)) await heldRead.promise;
        return store.impl(sql, params);
      });

      const response = put({ host: 'smtp.ordered.local', port: 2525, enabled: true });
      await vi.waitFor(() => expect(queryCallOrder(isSmtpSelect)).toHaveLength(1));
      // The reload is awaited: nothing after it has run while its read is held.
      expect(logAuditEvent).not.toHaveBeenCalled();
      expect(mockedPublish).not.toHaveBeenCalled();
      heldRead.resolve();
      expect((await response).statusCode).toBe(200);

      const [upsertAt] = queryCallOrder(isUpsert);
      const [applyAt] = (updateSmtpConfig as ReturnType<typeof vi.fn>).mock.invocationCallOrder;
      const [reloadAt] = (reloadSmtpConfigFromDb as ReturnType<typeof vi.fn>).mock.invocationCallOrder;
      const [rereadAt] = queryCallOrder(isSmtpSelect);
      const [auditAt] = (logAuditEvent as ReturnType<typeof vi.fn>).mock.invocationCallOrder;
      const [publishAt] = mockedPublish.mock.invocationCallOrder;
      expect([upsertAt, applyAt, reloadAt, rereadAt, auditAt, publishAt].every((n) => n !== undefined)).toBe(true);
      expect(upsertAt!).toBeLessThan(applyAt!);
      expect(applyAt!).toBeLessThan(reloadAt!);
      expect(reloadAt!).toBeLessThan(rereadAt!);
      expect(rereadAt!).toBeLessThan(auditAt!);
      expect(auditAt!).toBeLessThan(publishAt!);
    });

    it('answers and writes the audit row while the signal never settles (Redis outage)', async () => {
      mockedPublish.mockReturnValueOnce(new Promise<void>(() => { /* offline queue: never settles */ }));

      const res = await put({ host: 'smtp.outage.local', enabled: true });

      expect(res.statusCode).toBe(200);
      expect(logAuditEvent).toHaveBeenCalledWith(
        'admin-user-id', 'ADMIN_ACTION', 'admin_settings', undefined, { action: 'update_smtp_settings' }, expect.anything(),
      );
      expect(mockedPublish).toHaveBeenCalledTimes(1);
      expect((await getConfig()).host).toBe('smtp.outage.local');
    });

    it('keeps the locally applied save and still signals when the re-read fails', async () => {
      mockedQuery.mockImplementation(async (sql: unknown, params?: unknown[]) => {
        if (isSmtpSelect(sql)) throw new Error('connection lost');
        return store.impl(sql, params);
      });

      const res = await put({ host: 'smtp.local-apply.local', port: 2626, enabled: true });

      expect(res.statusCode).toBe(200);
      expect(await getConfig()).toMatchObject({ host: 'smtp.local-apply.local', port: 2626, enabled: true });
      expect(mockedPublish).toHaveBeenCalledWith('smtp:config:changed', {});
    });

    it('keeps the save when an older in-flight reload puts the pre-save rows back and the re-read fails', async () => {
      expect((await put({ host: 'smtp.before.local', port: 587, enabled: false })).statusCode).toBe(200);
      vi.clearAllMocks();

      // An older reload (a peer's bus event) read the rows before this save and
      // answers only after it; the writer's own re-read then fails.
      const heldOlderRead = Promise.withResolvers<void>();
      let smtpSelects = 0;
      mockedQuery.mockImplementation(async (sql: unknown, params?: unknown[]) => {
        if (!isSmtpSelect(sql)) return store.impl(sql, params);
        smtpSelects += 1;
        if (smtpSelects > 1) throw new Error('connection lost');
        const preSaveRows = await store.impl(sql, params);
        await heldOlderRead.promise;
        return preSaveRows;
      });
      const olderReload = reloadSmtpConfigFromDb('bus');
      await vi.waitFor(() => expect(smtpSelects).toBe(1));

      const response = put({ host: 'smtp.after.local', port: 2727, enabled: true });
      await vi.waitFor(() => expect(reloadSmtpConfigFromDb).toHaveBeenCalledWith('writer'));
      heldOlderRead.resolve();

      expect(await olderReload).toBe(true); // applied the pre-save rows
      expect((await response).statusCode).toBe(200);
      expect(smtpSelects).toBe(2);
      expect(await getConfig()).toMatchObject({ host: 'smtp.after.local', port: 2727, enabled: true });
    });
  });

  // ========================
  // Encryption-key rotation must sweep admin_settings.smtp_pass too —
  // otherwise the documented procedure (rotate, remove old key) strands the
  // ciphertext and SMTP auth fails silently (#762 review follow-up).
  // ========================
  describe('POST /api/admin/rotate-encryption-key - admin_settings.smtp_pass sweep (#762 review)', () => {
    const mockedReEncryptPat = reEncryptPat as ReturnType<typeof vi.fn>;
    // Structurally valid h0 ciphertext (passes the real isEncryptedSecretFormat).
    const storedCipher = `h0:${'a'.repeat(32)}:${'b'.repeat(32)}:cc`;

    const mockRotationQueries = (smtpValue: string | undefined, updateRowCount = 1) => {
      (mockQuery as ReturnType<typeof vi.fn>).mockImplementation(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('FROM user_settings')) {
          return { rows: [], rowCount: 0 };
        }
        if (typeof sql === 'string' && sql.trimStart().startsWith('SELECT') && sql.includes(`'smtp_pass'`)) {
          return smtpValue === undefined
            ? { rows: [], rowCount: 0 }
            : { rows: [{ setting_value: smtpValue }], rowCount: 1 };
        }
        return { rows: [], rowCount: updateRowCount };
      });
    };

    const findSmtpPassUpdate = () => {
      const calls = (mockQuery as ReturnType<typeof vi.fn>).mock.calls as Array<[string, unknown[]]>;
      return calls.find(([sql]) =>
        typeof sql === 'string' && sql.includes('UPDATE admin_settings') && sql.includes(`'smtp_pass'`),
      );
    };

    it('re-encrypts smtp_pass with the latest key, conditional on the value read, and reports it as rotated', async () => {
      mockRotationQueries(storedCipher);
      mockedReEncryptPat.mockReturnValueOnce('h1:new-cipher');

      const response = await app.inject({ method: 'POST', url: '/api/admin/rotate-encryption-key' });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ rotated: 1, skipped: 0, errors: 0, total: 1 });

      const update = findSmtpPassUpdate();
      expect(update).toBeDefined();
      const [sql, params] = update!;
      // Lost-update guard: a concurrent PUT /admin/smtp must never be
      // clobbered with a re-encryption of the OLD password.
      expect(sql).toContain('setting_value = $2');
      expect(params).toEqual(['h1:new-cipher', storedCipher]);
    });

    it('counts smtp_pass as skipped when already on the latest key (reEncryptPat → null)', async () => {
      mockRotationQueries(storedCipher);
      mockedReEncryptPat.mockReturnValueOnce(null);

      const response = await app.inject({ method: 'POST', url: '/api/admin/rotate-encryption-key' });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ rotated: 0, skipped: 1, errors: 0, total: 1 });
      expect(findSmtpPassUpdate()).toBeUndefined();
    });

    it('counts smtp_pass as skipped when the conditional UPDATE matches 0 rows (concurrent change)', async () => {
      mockRotationQueries(storedCipher, 0);
      mockedReEncryptPat.mockReturnValueOnce('h1:new-cipher');

      const response = await app.inject({ method: 'POST', url: '/api/admin/rotate-encryption-key' });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ rotated: 0, skipped: 1, errors: 0, total: 1 });
    });

    it('encrypts a legacy plaintext smtp_pass outright during the sweep', async () => {
      mockRotationQueries('plain-old-secret');

      const response = await app.inject({ method: 'POST', url: '/api/admin/rotate-encryption-key' });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ rotated: 1, skipped: 0, errors: 0, total: 1 });

      const update = findSmtpPassUpdate();
      expect(update).toBeDefined();
      const [sql, params] = update!;
      expect(sql).toContain('setting_value = $2');
      expect((params as string[])[1]).toBe('plain-old-secret');
      expect((params as string[])[0]).toMatch(/^h\d+:/);
      expect(decryptPat((params as string[])[0]!)).toBe('plain-old-secret');
    });

    it('reports an error when smtp_pass re-encryption throws, without failing the request', async () => {
      mockRotationQueries(storedCipher);
      mockedReEncryptPat.mockImplementationOnce(() => {
        throw new Error('key version 0 not found');
      });

      const response = await app.inject({ method: 'POST', url: '/api/admin/rotate-encryption-key' });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ rotated: 0, skipped: 0, errors: 1, total: 1 });
    });

    it('does not count an absent or empty smtp_pass row', async () => {
      mockRotationQueries(undefined);
      const absent = await app.inject({ method: 'POST', url: '/api/admin/rotate-encryption-key' });
      expect(JSON.parse(absent.body)).toMatchObject({ rotated: 0, skipped: 0, errors: 0, total: 0 });

      mockRotationQueries('');
      const empty = await app.inject({ method: 'POST', url: '/api/admin/rotate-encryption-key' });
      expect(JSON.parse(empty.body)).toMatchObject({ rotated: 0, skipped: 0, errors: 0, total: 0 });
    });
  });
});

describe('Admin routes - non-admin access guard', () => {
  let nonAdminApp: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    nonAdminApp = Fastify({ logger: false });
    await nonAdminApp.register(sensible);

    nonAdminApp.setErrorHandler((error, _request, reply) => {
      reply.status(error.statusCode ?? 500).send({ error: error.message, statusCode: error.statusCode ?? 500 });
    });

    // Simulate a non-admin user: authenticate populates the request, requireAdmin rejects
    nonAdminApp.decorate('authenticate', async (request: { userId: string; username: string; userRole: string }) => {
      request.userId = 'regular-user-id';
      request.username = 'regular';
      request.userRole = 'user';
    });
    nonAdminApp.decorate('requireAdmin', async (request: { userId: string; username: string; userRole: string }, reply: { code: (n: number) => { send: (body: unknown) => void } }) => {
      request.userId = 'regular-user-id';
      request.username = 'regular';
      request.userRole = 'user';
      reply.code(403).send({ error: 'Admin access required', statusCode: 403 });
    });

    await nonAdminApp.register(adminRoutes, { prefix: '/api' });
    await nonAdminApp.ready();
  });

  afterAll(async () => {
    await nonAdminApp.close();
  });

  it('should reject non-admin users on GET /api/admin/settings with 403', async () => {
    const response = await nonAdminApp.inject({
      method: 'GET',
      url: '/api/admin/settings',
    });

    expect(response.statusCode).toBe(403);
    const body = JSON.parse(response.body);
    expect(body.error).toBe('Admin access required');
  });

  it('should reject non-admin users on PUT /api/admin/settings with 403', async () => {
    const response = await nonAdminApp.inject({
      method: 'PUT',
      url: '/api/admin/settings',
      payload: { llmProvider: 'openai' },
    });

    expect(response.statusCode).toBe(403);
    const body = JSON.parse(response.body);
    expect(body.error).toBe('Admin access required');
  });
});
