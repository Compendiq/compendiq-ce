import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import sensible from '@fastify/sensible';
import { ServerResponse } from 'node:http';

// --- Mock: embedding-service ---
const mockGetEmbeddingStatus = vi.fn();
const mockIsProcessingUser = vi.fn();
const mockProcessDirtyPages = vi.fn();
const mockReEmbedAll = vi.fn();
const mockResetFailedEmbeddings = vi.fn();
const mockEmbedPage = vi.fn();
const mockAssertNoShadowMigration = vi.hoisted(() => vi.fn(async (): Promise<void> => {}));
vi.mock('../../domains/llm/services/embedding-service.js', () => ({
  getEmbeddingStatus: (...args: unknown[]) => mockGetEmbeddingStatus(...args),
  processDirtyPages: (...args: unknown[]) => mockProcessDirtyPages(...args),
  reEmbedAll: (...args: unknown[]) => mockReEmbedAll(...args),
  isProcessingUser: (...args: unknown[]) => mockIsProcessingUser(...args),
  resetFailedEmbeddings: (...args: unknown[]) => mockResetFailedEmbeddings(...args),
  embedPage: (...args: unknown[]) => mockEmbedPage(...args),
  assertNoShadowMigration: (...args: unknown[]) => mockAssertNoShadowMigration(...args),
}));

// --- Mock: postgres query ---
const mockQueryFn = vi.fn();
vi.mock('../../core/db/postgres.js', () => ({
  query: (...args: unknown[]) => mockQueryFn(...args),
  getPool: vi.fn().mockReturnValue({}),
  runMigrations: vi.fn(),
  closePool: vi.fn(),
}));

// --- Mock: content-converter ---
vi.mock('../../core/services/content-converter.js', () => ({
  confluenceToHtml: vi.fn().mockReturnValue('<p>content</p>'),
}));

// --- Mock: sync-service ---
vi.mock('../../domains/confluence/services/sync-service.js', () => ({
  getClientForUser: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../core/services/confluence-integration.js', () => ({
  isConfluenceEnabled: vi.fn().mockResolvedValue(true),
}));

// --- Mock: logger ---
vi.mock('../../core/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { llmEmbeddingRoutes } from './llm-embeddings.js';

// =============================================================================
// Test Suite 1: Auth required
// =============================================================================

describe('llm-embeddings routes - auth required', () => {
  let app: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(sensible);

    app.decorate('authenticate', async () => {
      throw app.httpErrors.unauthorized('Missing or invalid token');
    });
    app.decorate('requireAdmin', async () => {
      throw app.httpErrors.forbidden('Admin access required');
    });
    app.decorate('redis', {});

    await app.register(llmEmbeddingRoutes, { prefix: '/api' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('should return 401 for GET /api/embeddings/status without auth', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/embeddings/status',
    });

    expect(response.statusCode).toBe(401);
  });

  it('should return 401 for POST /api/embeddings/process without auth', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/embeddings/process',
    });

    expect(response.statusCode).toBe(401);
  });

  it('should return 401 for POST /api/admin/re-embed without auth', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/re-embed',
    });

    expect(response.statusCode).toBe(401);
  });
});

// =============================================================================
// Test Suite 2: GET /api/embeddings/status
// =============================================================================

describe('GET /api/embeddings/status', () => {
  let app: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(sensible);

    app.decorate('authenticate', async (request: { userId: string }) => {
      request.userId = 'test-user-123';
    });
    app.decorate('requireAdmin', async () => {});
    app.decorate('redis', {});
    app.decorateRequest('userId', '');

    await app.register(llmEmbeddingRoutes, { prefix: '/api' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return embedding status for the authenticated user', async () => {
    const statusData = {
      total: 100,
      embedded: 80,
      pending: 15,
      failed: 5,
      processing: false,
    };
    mockGetEmbeddingStatus.mockResolvedValue(statusData);

    const response = await app.inject({
      method: 'GET',
      url: '/api/embeddings/status',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.total).toBe(100);
    expect(body.embedded).toBe(80);
    expect(body.failed).toBe(5);
    expect(mockGetEmbeddingStatus).toHaveBeenCalledWith('test-user-123');
  });
});

// =============================================================================
// Test Suite 3: POST /api/embeddings/process - SSE conflict check
// =============================================================================

describe('POST /api/embeddings/process - conflict', () => {
  let app: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(sensible);

    app.decorate('authenticate', async (request: { userId: string }) => {
      request.userId = 'test-user-123';
    });
    app.decorate('requireAdmin', async () => {});
    app.decorate('redis', {});
    app.decorateRequest('userId', '');

    await app.register(llmEmbeddingRoutes, { prefix: '/api' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return 409 when embedding is already in progress', async () => {
    mockIsProcessingUser.mockResolvedValue(true);

    const response = await app.inject({
      method: 'POST',
      url: '/api/embeddings/process',
    });

    expect(response.statusCode).toBe(409);
  });
});

// =============================================================================
// #2039 — the terminal gate of the embedding SSE streams
// =============================================================================

describe('embedding SSE terminal gate (#2039)', () => {
  let app: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(sensible);
    app.decorate('authenticate', async (request: { userId: string }) => {
      request.userId = 'gate-user';
    });
    app.decorate('requireAdmin', async () => {});
    app.decorate('redis', {});
    app.decorateRequest('userId', '');
    await app.register(llmEmbeddingRoutes, { prefix: '/api' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockIsProcessingUser.mockResolvedValue(false);
  });

  const events = (body: string) =>
    body.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)) as { type: string });
  const terminals = (list: Array<{ type: string }>) => list.filter((e) => e.type === 'complete' || e.type === 'error');

  it('a callback complete followed by a rejection still ends with one terminal event', async () => {
    mockProcessDirtyPages.mockImplementation(async (_u: string, onProgress: (e: object) => void) => {
      onProgress({ type: 'progress', total: 1, completed: 0, failed: 0, percentage: 0 });
      onProgress({ type: 'complete', total: 1, completed: 1, failed: 0, percentage: 100 });
      throw new Error('late failure');
    });
    const list = events((await app.inject({ method: 'POST', url: '/api/embeddings/process' })).body);
    expect(terminals(list)).toHaveLength(1);
    expect(list.at(-1)!.type).toBe('complete');
  });

  it('a complete whose write throws leaves the gate open: exactly one error reaches the wire', async () => {
    mockProcessDirtyPages.mockImplementation(async (_u: string, onProgress: (e: object) => void) => {
      onProgress({ type: 'complete', total: 1, completed: 1, failed: 0, percentage: 100 });
      return { processed: 1, errors: 0 };
    });
    const realWrite = ServerResponse.prototype.write;
    const spy = vi.spyOn(ServerResponse.prototype, 'write').mockImplementation(function (this: ServerResponse, ...args: unknown[]) {
      if (String(args[0]).includes('"type":"complete"')) throw new Error('write failed');
      return (realWrite as (...a: unknown[]) => boolean).apply(this, args);
    } as typeof ServerResponse.prototype.write);
    try {
      const res = await app.inject({ method: 'POST', url: '/api/embeddings/process' });
      const list = events(res.body);
      expect(list.map((e) => e.type)).toEqual(['started', 'error']);
      expect(list[1]).toEqual({ type: 'error', error: 'Embedding processing failed', done: true });
    } finally {
      spy.mockRestore();
    }
  });

  it('writes after a terminal event are dropped, progress included', async () => {
    mockProcessDirtyPages.mockImplementation(async (_u: string, onProgress: (e: object) => void) => {
      onProgress({ type: 'complete', total: 0, completed: 0, failed: 0, percentage: 100 });
      onProgress({ type: 'progress', total: 1, completed: 0, failed: 0, percentage: 0 });
      return { processed: 0, errors: 0 };
    });
    const list = events((await app.inject({ method: 'POST', url: '/api/embeddings/process' })).body);
    expect(list.map((e) => e.type)).toEqual(['started', 'complete']);
  });

  it.each(['/api/embeddings/process', '/api/embeddings/retry-failed'])(
    '%s: a silent return ends with the generic error and no fabricated counts',
    async (url) => {
      mockResetFailedEmbeddings.mockResolvedValue(2);
      mockProcessDirtyPages.mockResolvedValue({ processed: 0, errors: 0 });
      const list = events((await app.inject({ method: 'POST', url })).body);
      expect(list).toHaveLength(2);
      expect(list[1]).toEqual({ type: 'error', error: 'Embedding processing ended without a result', done: true });
    },
  );

  it('a rejection without a callback ends with exactly one error (control)', async () => {
    mockProcessDirtyPages.mockRejectedValue(new Error('driver detail'));
    const res = await app.inject({ method: 'POST', url: '/api/embeddings/process' });
    const list = events(res.body);
    expect(terminals(list)).toEqual([{ type: 'error', error: 'Embedding processing failed', done: true }]);
    expect(res.body).not.toContain('driver detail');
  });
});

// =============================================================================
// Test Suite 4: POST /api/admin/re-embed - admin only
// =============================================================================

describe('POST /api/admin/re-embed - admin access', () => {
  it('should return 403 when non-admin calls re-embed', async () => {
    const app = Fastify({ logger: false });
    await app.register(sensible);

    app.decorate('authenticate', async (request: { userId: string; userRole: string }) => {
      request.userId = 'regular-user';
      request.userRole = 'user';
    });
    app.decorate('requireAdmin', async () => {
      throw app.httpErrors.forbidden('Admin access required');
    });
    app.decorate('redis', {});
    app.decorateRequest('userId', '');

    await app.register(llmEmbeddingRoutes, { prefix: '/api' });
    await app.ready();

    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/re-embed',
    });

    expect(response.statusCode).toBe(403);
    await app.close();
  });

  it('refuses to the admin\'s face during a shadow migration, instead of logging it (review r9)', async () => {
    // reEmbedAll() is fired-and-forgotten here, so its own guard would throw
    // into a .catch(log) while the admin read "Re-embedding started".
    const app = Fastify({ logger: false });
    await app.register(sensible);
    app.decorate('authenticate', async (request: { userId: string; userRole: string }) => {
      request.userId = 'admin-user';
      request.userRole = 'admin';
    });
    app.decorate('requireAdmin', async () => {});
    app.decorate('redis', {});
    app.decorateRequest('userId', '');
    await app.register(llmEmbeddingRoutes, { prefix: '/api' });
    await app.ready();

    const err = new Error('A shadow migration is in progress') as Error & { statusCode: number };
    err.statusCode = 409;
    mockAssertNoShadowMigration.mockRejectedValueOnce(err);

    const response = await app.inject({ method: 'POST', url: '/api/admin/re-embed' });

    expect(response.statusCode).toBe(409);
    expect(mockReEmbedAll).not.toHaveBeenCalled();
    await app.close();
  });

  it('should start re-embedding when called by admin', async () => {
    const app = Fastify({ logger: false });
    await app.register(sensible);

    app.decorate('authenticate', async (request: { userId: string; userRole: string }) => {
      request.userId = 'admin-user';
      request.userRole = 'admin';
    });
    app.decorate('requireAdmin', async (request: { userId: string; userRole: string }) => {
      request.userId = 'admin-user';
      request.userRole = 'admin';
    });
    app.decorate('redis', {});
    app.decorateRequest('userId', '');

    await app.register(llmEmbeddingRoutes, { prefix: '/api' });
    await app.ready();

    mockReEmbedAll.mockResolvedValue(undefined);

    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/re-embed',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.message).toContain('Re-embedding started');
    await app.close();
  });


});
