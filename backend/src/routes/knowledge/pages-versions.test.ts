import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import sensible from '@fastify/sensible';
import { createClient, type RedisClientType } from 'redis';
import { ZodError } from 'zod';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPool, query } from '../../core/db/postgres.js';
import {
  lockPageLifecycle,
  reconcilePageWriteIntent,
} from '../../core/services/page-write-admission.js';
import { setRedisClient } from '../../core/services/redis-cache.js';
import {
  ALL_STORAGE_DERIVATION_FEATURES,
  encodeStorageDerivationFeatures,
} from '../../core/services/storage-derivation.js';
import { STORAGE_DERIVATION_BASE_CORPUS } from '../../core/services/__fixtures__/storage-derivation-base-corpus.js';
import { LEGACY_CARRIER_FIXTURES } from '../../core/services/__fixtures__/confluence-carrier-legacy.js';
import { encryptPat } from '../../core/utils/crypto.js';
import { confluenceToHtml } from '../../core/services/content-converter.js';
import { oracleUrlLinks } from '../../core/services/__fixtures__/storage-oracle.js';
import {
  AS_SAVED_RESTORE_DERIVATION_FEATURES,
  confluencePagePutDigest,
  deriveVersionRestoreStorage,
} from '../../domains/confluence/services/page-put-intent-reconciler.js';
import { bumpProviderCacheVersion } from '../../domains/llm/services/cache-bus.js';
import {
  isDbAvailable,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
  waitForDatabaseCondition,
} from '../../test-db-helper.js';
import { isRedisAvailable } from '../../test-redis-helper.js';
import { pagesVersionRoutes } from './pages-versions.js';

const [dbAvailable, redisAvailable] = await Promise.all([
  isDbAvailable(),
  isRedisAvailable(),
]);

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function waitForBlockedLifecycleLock(): Promise<void> {
  const reachedBarrier = await waitForDatabaseCondition(async () => {
    const waiting = await query<{ waiting: boolean }>(
      `SELECT EXISTS (
         SELECT 1
           FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND wait_event = 'advisory'
            AND query LIKE '%pg_advisory_xact_lock%'
       ) AS waiting`,
    );
    return waiting.rows[0]?.waiting ?? false;
  });
  if (!reachedBarrier) {
    throw new Error('Version restore did not reach the lifecycle admission barrier');
  }
}

async function waitForRowLockWaiter(blockerPid: number): Promise<void> {
  const reachedBarrier = await waitForDatabaseCondition(async () => {
    const waiting = await query<{ waiting: boolean }>(
      `SELECT EXISTS (
         SELECT 1
           FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND $1 = ANY(pg_blocking_pids(pid))
            AND query LIKE '%FROM pages WHERE id = $1 AND deleted_at IS NULL FOR UPDATE%'
       ) AS waiting`,
      [blockerPid],
    );
    return waiting.rows[0]?.waiting ?? false;
  });
  if (!reachedBarrier) {
    throw new Error('Version restore did not reach the locked live-row read');
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

type SeedPageOptions = {
  source?: 'standalone' | 'confluence';
  confluenceId?: string | null;
  spaceKey?: string | null;
  visibility?: 'private' | 'shared';
  ownerId?: string | null;
  version?: number;
  title?: string;
  bodyHtml?: string;
  bodyText?: string;
  lastModifiedAt?: Date | null;
};

describe.skipIf(!dbAvailable || !redisAvailable)('page version routes with real PostgreSQL and Redis', () => {
  let app: FastifyInstance;
  let redis: RedisClientType;
  let llmServer: Server;
  let llmBaseUrl = '';
  let userId = '';
  let otherUserId = '';
  let recoveryAdminId = '';
  let confluenceBaseUrl = '';
  let confluenceRequests: Array<{
    method: string;
    url: string;
    authorization: string | undefined;
    body?: {
      title: string;
      version: { number: number };
      body: { storage: { value: string } };
    };
  }> = [];
  let compactPutReply = false;
  let readbackStatus = 200;
  let historicalStorage: string | null = null;
  let strictProviderVersion: number | null = null;
  let providerPage: {
    id: string;
    type: string;
    status: string;
    title: string;
    version: { number: number };
    body: { storage: { value: string; representation: string } };
  } | null = null;
  let afterConfluencePut: (() => Promise<void>) | null = null;
  let llmRequests: Array<Record<string, unknown>> = [];
  const ownedRedisKeys = new Set<string>();
  const ownedUserIds = new Set<string>();

  beforeAll(async () => {
    process.env.PAT_ENCRYPTION_KEY ??= 'pages-versions-test-key-32bytes';
    await setupTestDb();
    redis = createClient({
      url: process.env.REDIS_URL,
      socket: { reconnectStrategy: false },
    });
    await redis.connect();
    setRedisClient(redis);

    llmServer = createServer(async (request, response) => {
      if (request.method === 'PUT' && request.url?.startsWith('/rest/api/content/')) {
        const body = JSON.parse(await readRequestBody(request)) as {
          title: string;
          version: { number: number };
          body: { storage: { value: string } };
        };
        const id = request.url.split('?')[0]!.split('/').at(-1)!;
        confluenceRequests.push({
          method: 'PUT',
          url: request.url,
          authorization: request.headers.authorization,
          body,
        });
        if (strictProviderVersion !== null && body.version.number !== strictProviderVersion + 1) {
          sendJson(response, 409, { message: 'Confluence requires its next version' });
          return;
        }
        providerPage = {
          id,
          type: 'page',
          status: 'current',
          title: body.title,
          version: body.version,
          body: { storage: { value: body.body.storage.value, representation: 'storage' } },
        };
        if (afterConfluencePut) await afterConfluencePut();
        sendJson(response, 200, compactPutReply
          ? { id, type: 'page', title: body.title, version: body.version }
          : providerPage);
        return;
      }
      if (request.method === 'GET' && request.url?.startsWith('/rest/api/content/')) {
        confluenceRequests.push({
          method: 'GET',
          url: request.url,
          authorization: request.headers.authorization,
        });
        if (historicalStorage !== null && request.url.includes('status=historical')) {
          // The one historical version, with the identity Confluence answers it with.
          const requested = new URL(request.url, confluenceBaseUrl);
          sendJson(response, 200, {
            id: requested.pathname.split('/').at(-1),
            version: { number: Number(requested.searchParams.get('version')) },
            body: { storage: { value: historicalStorage } },
          });
        } else if (readbackStatus !== 200) {
          sendJson(response, readbackStatus, { message: 'readback refused by fixture' });
        } else if (providerPage) {
          sendJson(response, 200, providerPage);
        } else {
          sendJson(response, 404, { message: 'missing provider page' });
        }
        return;
      }
      if (request.method === 'POST' && request.url === '/v1/chat/completions') {
        llmRequests.push(JSON.parse(await readRequestBody(request)) as Record<string, unknown>);
        sendJson(response, 200, {
          choices: [{ message: { role: 'assistant', content: '- The introduction was expanded.' } }],
          usage: { prompt_tokens: 20, completion_tokens: 7 },
        });
        return;
      }
      sendJson(response, 404, { error: 'unexpected test endpoint' });
    });
    await new Promise<void>((resolve) => llmServer.listen(0, '127.0.0.1', resolve));
    const address = llmServer.address() as AddressInfo;
    llmBaseUrl = `http://127.0.0.1:${address.port}/v1`;
    confluenceBaseUrl = `http://127.0.0.1:${address.port}`;

    app = Fastify({ logger: false });
    await app.register(sensible);
    app.setErrorHandler((error: Error & { statusCode?: number; reason?: string }, _request, reply) => {
      if (error instanceof ZodError) {
        return reply.status(400).send({ error: 'Validation failed' });
      }
      return reply.status(error.statusCode ?? 500).send({ error: error.message, reason: error.reason });
    });
    app.decorate('authenticate', async (request: FastifyRequest, reply: FastifyReply) => {
      const identity = request.headers['x-test-user'];
      if (typeof identity !== 'string') {
        return reply.code(401).send({ error: 'Unauthenticated' });
      }
      request.userId = identity;
    });
    app.decorateRequest('userId', '');
    app.decorate('redis', redis);
    await app.register(pagesVersionRoutes, { prefix: '/api' });
    await app.ready();
  });

  beforeEach(async () => {
    await truncateAllTables();
    await bumpProviderCacheVersion();
    llmRequests = [];
    confluenceRequests = [];
    compactPutReply = false;
    readbackStatus = 200;
    historicalStorage = null;
    providerPage = null;
    strictProviderVersion = null;
    afterConfluencePut = null;
    ownedRedisKeys.clear();
    ownedUserIds.clear();

    const users = await query<{ id: string; username: string }>(
      `INSERT INTO users (username, email, password_hash, role)
       VALUES ('versions-owner', 'versions-owner@test', 'x', 'user'),
              ('versions-other', 'versions-other@test', 'x', 'user'),
              ('versions-recovery', 'versions-recovery@test', 'x', 'admin')
       RETURNING id, username`,
    );
    userId = users.rows.find((row) => row.username === 'versions-owner')!.id;
    otherUserId = users.rows.find((row) => row.username === 'versions-other')!.id;
    recoveryAdminId = users.rows.find((row) => row.username === 'versions-recovery')!.id;
    ownedUserIds.add(userId);
    ownedUserIds.add(otherUserId);
    ownedUserIds.add(recoveryAdminId);
  });

  afterEach(async () => {
    const keys = [
      ...ownedRedisKeys,
      ...[...ownedUserIds].flatMap((id) => [
        `rbac:admin:${id}`,
        `rbac:spaces:${id}`,
        `rbac:global:${id}`,
      ]),
    ];
    if (keys.length > 0) await redis.del(keys);
  });

  afterAll(async () => {
    await app.close();
    await redis.quit();
    llmServer.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      llmServer.close((error) => error ? reject(error) : resolve());
    });
    await teardownTestDb();
  });

  async function seedPage(options: SeedPageOptions = {}): Promise<number> {
    const source = options.source ?? 'standalone';
    const result = await query<{ id: number }>(
      `INSERT INTO pages
         (confluence_id, source, space_key, title, body_storage, body_html, body_text,
          version, remote_version, visibility, created_by_user_id, last_modified_at,
          embedding_dirty, embedding_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $12, $9, $10, $11, FALSE, 'not_embedded')
       RETURNING id`,
      [
        options.confluenceId ?? null,
        source,
        options.spaceKey ?? null,
        options.title ?? 'Current title',
        options.bodyHtml ?? '<p>Current body</p>',
        options.bodyHtml ?? '<p>Current body</p>',
        options.bodyText ?? 'Current body',
        options.version ?? 3,
        options.visibility ?? 'private',
        options.ownerId === undefined ? userId : options.ownerId,
        options.lastModifiedAt === undefined ? new Date('2026-03-01T12:00:00Z') : options.lastModifiedAt,
        source === 'confluence' ? (options.version ?? 3) : null,
      ],
    );
    return result.rows[0]!.id;
  }

  async function seedVersion(
    pageId: number,
    versionNumber: number,
    title: string,
    bodyHtml: string | null,
    bodyText: string | null,
    metadata: { editedAt?: Date | null; author?: string | null; message?: string | null; source?: 'local' | 'confluence' } = {},
  ): Promise<void> {
    await query(
      `INSERT INTO page_versions
         (page_id, source, version_number, title, body_html, body_text, synced_at, edited_at, author, message)
       VALUES ($1, COALESCE($9, (SELECT CASE WHEN source = 'confluence' THEN 'confluence' ELSE 'local' END FROM pages WHERE id = $1)), $2, $3, $4, $5, '2026-03-02T12:00:00Z', $6, $7, $8)`,
      [
        pageId,
        versionNumber,
        title,
        bodyHtml,
        bodyText,
        metadata.editedAt ?? null,
        metadata.author ?? null,
        metadata.message ?? null,
        metadata.source ?? null,
      ],
    );
  }

  async function configureConfluence(spaceKey: string, pat = 'restore-original-pat'): Promise<void> {
    await query(
      `INSERT INTO spaces (space_key, space_name, source, last_synced)
       VALUES ($1, $1, 'confluence', NOW())
       ON CONFLICT (space_key) DO NOTHING`,
      [spaceKey],
    );
    const role = await query<{ id: number }>(
      `INSERT INTO roles (name, display_name, permissions)
       VALUES ('versions-editor', 'Versions editor', ARRAY['read', 'write'])
       ON CONFLICT (name) DO UPDATE SET permissions = EXCLUDED.permissions
       RETURNING id`,
    );
    await query(
      `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id)
       VALUES ($1, 'user', $2, $3)
       ON CONFLICT DO NOTHING`,
      [spaceKey, userId, role.rows[0]!.id],
    );
    await query(
      `INSERT INTO user_settings (user_id, confluence_url, confluence_pat, confluence_enabled)
       VALUES ($1, $2, $3, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET
         confluence_url = EXCLUDED.confluence_url,
         confluence_pat = EXCLUDED.confluence_pat,
         confluence_enabled = TRUE`,
      [userId, confluenceBaseUrl, encryptPat(pat)],
    );
  }

  it.each([
    ['GET', '/api/pages/1/versions', undefined],
    ['GET', '/api/pages/1/versions/1', undefined],
    ['POST', '/api/pages/1/versions/semantic-diff', { v1: 1, v2: 2 }],
    ['POST', '/api/pages/1/versions/1/restore', { version: 2 }],
  ] as const)('requires authentication for %s %s', async (method, url, payload) => {
    const response = await app.inject({ method, url, payload });
    expect(response.statusCode).toBe(401);
  });

  it('lists real local history newest-first, de-duplicates the live version, and keeps null live timestamps', async () => {
    const pageId = await seedPage({ version: 3, lastModifiedAt: null });
    await seedVersion(pageId, 3, 'Duplicate live snapshot', '<p>duplicate</p>', 'duplicate');
    await seedVersion(pageId, 2, 'Earlier title', '<p>Earlier body</p>', 'Earlier body', {
      editedAt: new Date('2026-02-28T10:00:00Z'),
      author: 'Alice',
      message: 'Updated introduction',
    });

    const response = await app.inject({
      method: 'GET',
      url: `/api/pages/${pageId}/versions`,
      headers: { 'x-test-user': userId },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      pageId: String(pageId),
      versions: [
        {
          versionNumber: 3,
          title: 'Current title',
          editedAt: null,
          syncedAt: null,
          isCurrent: true,
        },
        {
          versionNumber: 2,
          title: 'Earlier title',
          editedAt: '2026-02-28T10:00:00.000Z',
          author: 'Alice',
          message: 'Updated introduction',
          isCurrent: false,
        },
      ],
    });
    expect(response.json().backfillStatus).toBeUndefined();
  });

  it('orders both namespaces and hides only the exact live identity', async () => {
    await configureConfluence('OPS');
    await query('UPDATE user_settings SET confluence_enabled = FALSE WHERE user_id = $1', [userId]);
    const pageId = await seedPage({
      source: 'confluence', confluenceId: 'namespace-order', spaceKey: 'OPS', visibility: 'shared',
      ownerId: null, version: 6,
    });
    await query('UPDATE pages SET remote_version = 5 WHERE id = $1', [pageId]);
    await seedVersion(pageId, 6, 'Shadowed local', '<p>Shadow</p>', 'Shadow', { source: 'local' });
    await seedVersion(pageId, 6, 'Confluence six', '<p>Confluence six</p>', 'Confluence six');
    await seedVersion(pageId, 4, 'Local four', '<p>Local four</p>', 'Local four', { source: 'local' });
    await seedVersion(pageId, 4, 'Confluence four', '<p>Confluence four</p>', 'Confluence four');
    await seedVersion(pageId, 2, 'Most recently edited', '<p>Two</p>', 'Two', {
      editedAt: new Date('2026-03-03T12:00:00Z'),
    });
    const headers = { 'x-test-user': userId };
    const url = `/api/pages/${pageId}/versions`;
    const list = await app.inject({ url, headers });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().versions.map(({ source, versionNumber, isCurrent }: {
      source: string; versionNumber: number; isCurrent: boolean;
    }) => [source, versionNumber, isCurrent])).toEqual([
      ['local', 6, true],
      ['confluence', 2, false],
      ['confluence', 6, false],
      ['confluence', 4, false],
      ['local', 4, false],
    ]);
    expect((await app.inject({ url: `${url}/4`, headers })).statusCode).toBe(400);
    expect((await app.inject({ url: `${url}/4?source=other`, headers })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `${url}/4/restore`, headers })).statusCode).toBe(400);
    for (const [ref, title, current] of [
      ['6?source=local', 'Current title', true],
      ['6?source=confluence', 'Confluence six', false],
      ['4?source=local', 'Local four', false],
      ['4?source=confluence', 'Confluence four', false],
    ] as const) {
      const detail = await app.inject({ url: `${url}/${ref}`, headers });
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json()).toMatchObject({ title, isCurrent: current });
    }
    expect(confluenceRequests).toEqual([]);
  });

  it.each([true, false])('restores the sibling of the live version at the same number (integration on: %s)', async (enabled) => {
    await configureConfluence('OPS');
    await query('UPDATE user_settings SET confluence_enabled = $2 WHERE user_id = $1', [userId, enabled]);
    const pageId = await seedPage({
      source: 'confluence', confluenceId: 'namespace-restore', spaceKey: 'OPS', visibility: 'shared',
      ownerId: null, version: 6,
    });
    await seedVersion(pageId, 6, 'Local six', '<p>Local six</p>', 'Local six', { source: 'local' });
    const headers = { 'x-test-user': userId };
    const url = `/api/pages/${pageId}/versions/6/restore`;
    const refused = await app.inject({ method: 'POST', url: `${url}?source=confluence`, headers, payload: { version: 6 } });
    expect(refused.statusCode, refused.body).toBe(400);
    const restored = await app.inject({ method: 'POST', url: `${url}?source=local`, headers, payload: { version: 6 } });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json()).toMatchObject({ title: 'Local six', version: 7, pushedToConfluence: enabled });
    // #2146: a snapshot without a digest asks once whether the address redirects, then sends the PUT.
    expect(confluenceRequests.map(({ method }) => method)).toEqual(enabled ? ['GET', 'PUT'] : []);
    expect((await query(
      'SELECT source, title FROM page_versions WHERE page_id = $1 AND version_number = 6 ORDER BY source', [pageId],
    )).rows).toEqual([{ source: 'confluence', title: 'Current title' }, { source: 'local', title: 'Local six' }]);
  });

  it('answers an unreadable private or out-of-space page exactly like a missing one', async () => {
    const privatePageId = await seedPage();
    await query(
      `INSERT INTO spaces (space_key, space_name)
       VALUES ('SECRET', 'Restricted space')`,
    );
    const restrictedPageId = await seedPage({
      source: 'confluence',
      confluenceId: 'restricted-page',
      spaceKey: 'SECRET',
      visibility: 'shared',
      ownerId: null,
    });

    const missing = await app.inject({
      method: 'GET',
      url: '/api/pages/not-present/versions',
      headers: { 'x-test-user': userId },
    });
    const privateDenied = await app.inject({
      method: 'GET',
      url: `/api/pages/${privatePageId}/versions`,
      headers: { 'x-test-user': otherUserId },
    });
    const spaceDenied = await app.inject({
      method: 'GET',
      url: `/api/pages/${restrictedPageId}/versions`,
      headers: { 'x-test-user': userId },
    });

    expect(missing.statusCode).toBe(200);
    expect(missing.json().versions).toEqual([]);
    expect(privateDenied.statusCode).toBe(200);
    expect(privateDenied.json()).toEqual({ versions: [], pageId: String(privatePageId) });
    expect(spaceDenied.statusCode).toBe(200);
    expect(spaceDenied.json()).toEqual({ versions: [], pageId: String(restrictedPageId) });
  });

  it('returns current and historical detail from persisted rows and reports a missing version', async () => {
    const pageId = await seedPage({ version: 4 });
    await seedVersion(pageId, 2, 'Historical title', '<p>Historical body</p>', 'Historical body');

    const current = await app.inject({
      method: 'GET',
      url: `/api/pages/${pageId}/versions/4`,
      headers: { 'x-test-user': userId },
    });
    const historical = await app.inject({
      method: 'GET',
      url: `/api/pages/${pageId}/versions/2`,
      headers: { 'x-test-user': userId },
    });
    const missing = await app.inject({
      method: 'GET',
      url: `/api/pages/${pageId}/versions/99`,
      headers: { 'x-test-user': userId },
    });

    expect(current.statusCode).toBe(200);
    expect(current.json()).toMatchObject({ versionNumber: 4, bodyHtml: '<p>Current body</p>', isCurrent: true });
    expect(historical.statusCode).toBe(200);
    expect(historical.json()).toMatchObject({
      versionNumber: 2,
      title: 'Historical title',
      bodyHtml: '<p>Historical body</p>',
      isCurrent: false,
    });
    expect(missing.statusCode).toBe(404);
  });

  it('compares historical and live content through the configured HTTP provider without snapshotting the live row', async () => {
    const pageId = await seedPage({ version: 3, bodyHtml: '<p>Expanded introduction</p>', bodyText: 'Expanded introduction' });
    await seedVersion(pageId, 1, 'First title', '<p>Short introduction</p>', 'Short introduction');
    await seedVersion(pageId, 1, 'Provider title', '<p>Different provider text</p>', 'Different provider text', {
      source: 'confluence',
    });
    const provider = await query<{ id: string }>(
      `INSERT INTO llm_providers
         (name, base_url, auth_type, verify_ssl, is_default, default_model)
       VALUES ('versions-diff', $1, 'none', TRUE, TRUE, 'diff-model')
       RETURNING id`,
      [llmBaseUrl],
    );
    await query(
      `INSERT INTO llm_usecase_assignments (usecase, provider_id, model)
       VALUES ('chat', $1, 'diff-model')
       ON CONFLICT (usecase) DO UPDATE SET provider_id = EXCLUDED.provider_id, model = EXCLUDED.model`,
      [provider.rows[0]!.id],
    );
    await bumpProviderCacheVersion();

    const response = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/semantic-diff`,
      headers: { 'x-test-user': userId },
      payload: { v1: { versionNumber: 1, source: 'local' }, v2: { versionNumber: 3, source: 'local' } },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      diff: '- The introduction was expanded.',
      v1: { versionNumber: 1, source: 'local' },
      v2: { versionNumber: 3, source: 'local' },
      pageId: String(pageId),
    });
    expect(llmRequests).toHaveLength(1);
    expect(llmRequests[0]).toMatchObject({ model: 'diff-model' });
    expect(JSON.stringify(llmRequests[0])).toContain('Short introduction');
    expect(JSON.stringify(llmRequests[0])).toContain('Expanded introduction');
    const siblings = await app.inject({
      method: 'POST', url: `/api/pages/${pageId}/versions/semantic-diff`,
      headers: { 'x-test-user': userId },
      payload: { v1: { versionNumber: 1, source: 'local' }, v2: { versionNumber: 1, source: 'confluence' } },
    });
    expect(siblings.statusCode, siblings.body).toBe(200);
    expect(JSON.stringify(llmRequests[1])).toContain('Short introduction');
    expect(JSON.stringify(llmRequests[1])).toContain('Different provider text');

    expect((await query(
      'SELECT version_number, body_html FROM page_versions WHERE page_id = $1 AND version_number = 3',
      [pageId],
    )).rows).toEqual([]);
  });

  it('returns version_not_found when semantic diff names the wrong source for an existing number', async () => {
    const pageId = await seedPage({ version: 3 });
    await seedVersion(pageId, 1, 'Local history', '<p>Local history</p>', 'Local history');
    const response = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/semantic-diff`,
      headers: { 'x-test-user': userId },
      payload: { v1: { versionNumber: 1, source: 'confluence' }, v2: { versionNumber: 3, source: 'local' } },
    });
    expect(response.statusCode, response.body).toBe(404);
    expect(response.json()).toMatchObject({ reason: 'version_not_found' });
    expect(llmRequests).toHaveLength(0);
  });

  it('restores a standalone snapshot transactionally and records the superseded state and audit', async () => {
    const pageId = await seedPage({
      version: 3,
      title: 'Live title',
      bodyHtml: '<p>Live body</p>',
      bodyText: 'Live body',
    });
    await seedVersion(pageId, 1, 'Restored title', '<p>Restored body</p>', 'Restored body');

    const response = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/1/restore`,
      headers: { 'x-test-user': userId },
      payload: { version: 3 },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      id: pageId,
      title: 'Restored title',
      version: 4,
      restoredFrom: 1,
      source: 'standalone',
      pushedToConfluence: false,
    });
    expect((await query(
      `SELECT title, body_html, body_text, version, embedding_dirty,
              local_modified_by::text AS local_modified_by
         FROM pages WHERE id = $1`,
      [pageId],
    )).rows).toEqual([{
      title: 'Restored title',
      body_html: '<p>Restored body</p>',
      body_text: 'Restored body',
      version: 4,
      embedding_dirty: true,
      local_modified_by: userId,
    }]);
    expect((await query(
      `SELECT title, body_html, body_text FROM page_versions
        WHERE page_id = $1 AND version_number = 3`,
      [pageId],
    )).rows).toEqual([{
      title: 'Live title',
      body_html: '<p>Live body</p>',
      body_text: 'Live body',
    }]);
    expect((await query<{ action: string; metadata: Record<string, unknown> }>(
      `SELECT action, metadata FROM audit_log
        WHERE resource_id = $1 AND action = 'PAGE_VERSION_RESTORED'`,
      [String(pageId)],
    )).rows).toEqual([{
      action: 'PAGE_VERSION_RESTORED',
      metadata: expect.objectContaining({ restoredFrom: 1, newVersion: 4, pushedToConfluence: false }),
    }]);
  });

  it('returns 409 and preserves a concurrent edit committed while restore waits for the row lock', async () => {
    const pageId = await seedPage({
      version: 2,
      title: 'Version two',
      bodyHtml: '<p>version two</p>',
      bodyText: 'version two',
    });
    await seedVersion(pageId, 1, 'Version one', '<p>version one</p>', 'version one');

    const blocker = await getPool().connect();
    await blocker.query('BEGIN');
    try {
      const blockerPid = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await blocker.query(
        `UPDATE pages
            SET version = 3,
                title = 'Concurrent edit',
                body_html = '<p>concurrent edit</p>',
                body_text = 'concurrent edit'
          WHERE id = $1`,
        [pageId],
      );

      const pendingRestore = app.inject({
        method: 'POST',
        url: `/api/pages/${pageId}/versions/1/restore`,
        headers: { 'x-test-user': userId },
        payload: { version: 2 },
      });
      await waitForRowLockWaiter(blockerPid.rows[0]!.pid);
      await blocker.query('COMMIT');

      const response = await pendingRestore;
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toMatchObject({
        error: 'Page has been modified since you loaded it. Please refresh and try again.',
      });
      expect((await query(
        'SELECT version, title, body_html, body_text FROM pages WHERE id = $1',
        [pageId],
      )).rows).toEqual([{
        version: 3,
        title: 'Concurrent edit',
        body_html: '<p>concurrent edit</p>',
        body_text: 'concurrent edit',
      }]);
      expect((await query(
        'SELECT version_number FROM page_versions WHERE page_id = $1 ORDER BY version_number',
        [pageId],
      )).rows).toEqual([{ version_number: 1 }]);
    } catch (error) {
      await blocker.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      blocker.release();
    }
  });

  it('keeps restore unconditional when the optional expected version is omitted', async () => {
    const pageId = await seedPage({
      version: 2,
      title: 'Live without guard',
      bodyHtml: '<p>live without guard</p>',
      bodyText: 'live without guard',
    });
    await seedVersion(pageId, 1, 'Restored without guard', '<p>restored</p>', 'restored');

    const response = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/1/restore`,
      headers: { 'x-test-user': userId },
      payload: {},
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      id: pageId,
      title: 'Restored without guard',
      version: 3,
      restoredFrom: 1,
      pushedToConfluence: false,
    });
    expect((await query(
      'SELECT version, title, body_text FROM pages WHERE id = $1',
      [pageId],
    )).rows).toEqual([{
      version: 3,
      title: 'Restored without guard',
      body_text: 'restored',
    }]);
  });

  it('keeps the live title when restoring placeholder-titled history locally', async () => {
    const title = 'Current roadmap';
    const pageId = await seedPage({ version: 7, title });
    await seedVersion(pageId, 6, 'v6', '<p>Historical body</p>', 'Historical body');

    const response = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/6/restore`,
      headers: { 'x-test-user': userId },
      payload: { version: 7 },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ title, version: 8, pushedToConfluence: false });
    expect((await query('SELECT title, body_html FROM pages WHERE id = $1', [pageId])).rows)
      .toEqual([{ title, body_html: '<p>Historical body</p>' }]);
    expect(confluenceRequests).toEqual([]);
  });

  it.each([
    ['a real title', 'Earlier roadmap', false, 'Earlier roadmap'],
    ['a placeholder with a local body', 'v4', false, 'Current roadmap'],
    ['a placeholder with a lazy body', 'v4', true, 'Current roadmap'],
  ] as const)('publishes the correct title through the durable intent for %s', async (_label, historyTitle, lazy, title) => {
    await configureConfluence('OPS');
    const confluenceId = 'restore-title';
    const pageId = await seedPage({
      source: 'confluence', confluenceId, spaceKey: 'OPS', visibility: 'shared',
      ownerId: null, version: 6, title: 'Current roadmap',
      bodyHtml: '<p>Live body</p>', bodyText: 'Live body',
    });
    const storage = '<p>Historical body</p>';
    await seedVersion(pageId, 4, historyTitle, lazy ? null : storage, lazy ? null : 'Historical body');
    await seedVersion(pageId, 6, 'v6', null, null, { author: 'Confluence author' });
    await query('UPDATE pages SET remote_version = 5 WHERE id = $1', [pageId]);
    strictProviderVersion = 5;
    if (lazy) historicalStorage = storage;

    const response = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/4/restore?source=confluence`,
      headers: { 'x-test-user': userId },
      payload: { version: 6 },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ title, version: 7, pushedToConfluence: true });
    // #2146: a row filled in this request is stored with the digest of its storage, so the restore
    // then reads that version once more as evidence, and has nothing to warn about. A row that was
    // stored before the feature has no digest and is sent as saved without an evidence read; its one
    // GET is the redirect probe.
    expect(confluenceRequests.map(({ method }) => method)).toEqual(lazy ? ['GET', 'GET', 'PUT'] : ['GET', 'PUT']);
    expect(response.json().carrierWarning).toEqual(lazy
      ? undefined
      : { status: 'unverified', reason: 'no_provenance', details: [] });
    expect(confluenceRequests.at(-1)?.body).toMatchObject({ title, version: { number: 6 }, body: { storage: { value: storage } } });
    expect((await query('SELECT title, body_html, version, remote_version FROM pages WHERE id = $1', [pageId])).rows)
      .toEqual([{ title, body_html: storage, version: 7, remote_version: 6 }]);
    expect((await query(
      `SELECT title, body_html, body_text, author FROM page_versions
        WHERE page_id = $1 AND version_number = 6 AND source = 'local'`,
      [pageId],
    )).rows).toEqual([{
      title: 'Current roadmap', body_html: '<p>Live body</p>', body_text: 'Live body', author: null,
    }]);
    const intent = await query(
      `SELECT status, effect->>'intendedStateDigest' AS digest FROM page_write_intents
        WHERE kind = 'page.version_restore' AND page_ids = ARRAY[$1]::integer[]`,
      [pageId],
    );
    expect(intent.rows).toEqual([{
      status: 'completed',
      digest: confluencePagePutDigest({ pageId, confluenceId, title, bodyStorage: storage, expectedRemoteVersion: 5 }),
    }]);
  });

  it('blocks a queued manual-review conflict before lazy restore reads or a provider PUT', async () => {
    await configureConfluence('OPS');
    const pageId = await seedPage({
      source: 'confluence', confluenceId: 'restore-conflict-pending', spaceKey: 'OPS', visibility: 'shared',
      ownerId: null, version: 6,
    });
    await query('UPDATE pages SET conflict_pending = TRUE WHERE id = $1', [pageId]);
    await seedVersion(pageId, 4, 'v4', null, null);
    historicalStorage = '<p>Can be fetched</p>';
    const response = await app.inject({
      method: 'POST', url: `/api/pages/${pageId}/versions/4/restore?source=confluence`,
      headers: { 'x-test-user': userId }, payload: { version: 6 },
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error).toContain('Resolve the pending Confluence sync conflict');
    expect(confluenceRequests).toEqual([]);
    expect((await query(
      'SELECT id FROM page_write_intents WHERE page_ids = ARRAY[$1]::int[] AND status = $2', [pageId, 'pending'],
    )).rows).toEqual([]);
  });

  it('uses the local revision to reject a stale Confluence restore before the provider PUT', async () => {
    await configureConfluence('OPS');
    const pageId = await seedPage({
      source: 'confluence', confluenceId: 'restore-stale-local', spaceKey: 'OPS', visibility: 'shared',
      ownerId: null, version: 6, title: 'Current roadmap',
    });
    await query('UPDATE pages SET remote_version = 5 WHERE id = $1', [pageId]);
    await seedVersion(pageId, 4, 'Earlier roadmap', '<p>Historical body</p>', 'Historical body');

    const stale = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/4/restore?source=confluence`,
      headers: { 'x-test-user': userId },
      payload: { version: 5 },
    });

    expect(stale.statusCode).toBe(409);
    // Only the redirect probe (#2146), which precedes the reservation: no PUT.
    expect(confluenceRequests.map(({ method }) => method)).toEqual(['GET']);
    expect((await query('SELECT version, remote_version FROM pages WHERE id = $1', [pageId])).rows)
      .toEqual([{ version: 6, remote_version: 5 }]);
  });

  it('refuses a history row that changed while a placeholder restore waited for admission', async () => {
    await configureConfluence('OPS');
    const title = 'Current roadmap';
    const pageId = await seedPage({
      source: 'confluence', confluenceId: 'restore-title-changed', spaceKey: 'OPS', visibility: 'shared',
      ownerId: null, version: 7, title,
    });
    await seedVersion(pageId, 6, 'v6', '<p>Historical body</p>', 'Historical body');
    const blocker = await getPool().connect();
    try {
      await blocker.query('BEGIN');
      await lockPageLifecycle(blocker, [pageId]);
      const pending = app.inject({
        method: 'POST',
        url: `/api/pages/${pageId}/versions/6/restore?source=confluence`,
        headers: { 'x-test-user': userId },
        payload: { version: 7 },
      });
      await waitForBlockedLifecycleLock();
      // The changed stored title would give the same effective title.
      await blocker.query('UPDATE page_versions SET title = $2 WHERE page_id = $1 AND version_number = 6', [pageId, title]);
      await blocker.query('COMMIT');

      const response = await pending;
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: 'Historical version changed before restore could begin',
        reason: 'restore_target_changed',
      });
      // Only the redirect probe (#2146), which precedes the reservation: no PUT.
      expect(confluenceRequests.map(({ method }) => method)).toEqual(['GET']);
      expect((await query(
        `SELECT status, remote_effect_started_at FROM page_write_intents
          WHERE kind = 'page.version_restore' AND page_ids = ARRAY[$1]::integer[]`,
        [pageId],
      )).rows).toEqual([{ status: 'cancelled', remote_effect_started_at: null }]);
    } catch (err) {
      await blocker.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      blocker.release();
    }
  });

  it('publishes a large Confluence restore exactly, records history, and keeps terminal metadata bounded', async () => {
    await configureConfluence('OPS');
    const pageId = await seedPage({
      source: 'confluence',
      confluenceId: 'restore-large',
      spaceKey: 'OPS',
      visibility: 'shared',
      ownerId: null,
      version: 3,
      title: 'Live before restore',
      bodyHtml: '<p>Live before restore</p>',
      bodyText: 'Live before restore',
    });
    const restoredText = `restored-${'y'.repeat(36_000)}-end`;
    await seedVersion(pageId, 1, 'Large historical title', `<p>${restoredText}</p>`, restoredText);

    const response = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/1/restore?source=confluence`,
      headers: { 'x-test-user': userId },
      payload: { version: 3 },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      id: pageId,
      title: 'Large historical title',
      version: 4,
      restoredFrom: 1,
      pushedToConfluence: true,
    });
    expect((await query(
      'SELECT title, body_text, version FROM pages WHERE id = $1',
      [pageId],
    )).rows).toEqual([{
      title: 'Large historical title',
      body_text: restoredText,
      version: 4,
    }]);
    expect((await query(
      `SELECT title, body_html, body_text
         FROM page_versions WHERE page_id = $1 AND version_number = 3`,
      [pageId],
    )).rows).toEqual([{
      title: 'Live before restore',
      body_html: '<p>Live before restore</p>',
      body_text: 'Live before restore',
    }]);
    const intent = await query<{
      status: string;
      remote_terminal_result: Record<string, unknown>;
    }>(
      `SELECT status, remote_terminal_result
         FROM page_write_intents
        WHERE kind = 'page.version_restore' AND page_ids = ARRAY[$1]::integer[]`,
      [pageId],
    );
    expect(intent.rows[0]?.status).toBe('completed');
    expect(Buffer.byteLength(JSON.stringify(intent.rows[0]?.remote_terminal_result))).toBeLessThan(1024);
    expect(JSON.stringify(intent.rows[0]?.remote_terminal_result)).not.toContain(restoredText.slice(0, 128));
    expect(confluenceRequests.map((entry) => entry.method)).toEqual(['GET', 'PUT']);
  });

  it('restores a Confluence version that holds new tasks (#1751)', async () => {
    // Publication re-derives the restored version's storage and compares its
    // digest with the intent's (page-put-intent-reconciler.ts), so the task ids
    // htmlToConfluence gives the version's new tasks must not vary between calls.
    await configureConfluence('OPS');
    const pageId = await seedPage({
      source: 'confluence',
      confluenceId: 'restore-tasks',
      spaceKey: 'OPS',
      visibility: 'shared',
      ownerId: null,
      version: 3,
      title: 'Live before restore',
      bodyHtml: '<p>Live before restore</p>',
      bodyText: 'Live before restore',
    });
    await seedVersion(
      pageId,
      1,
      'Checklist',
      '<ul data-type="taskList">'
      + '<li data-type="taskItem" data-checked="true"><p>Ship it</p></li>'
      + '<li data-type="taskItem" data-checked="false"><p>Write docs</p></li>'
      + '</ul>',
      'Ship it Write docs',
    );

    const response = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/1/restore?source=confluence`,
      headers: { 'x-test-user': userId },
      payload: { version: 3 },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ id: pageId, version: 4, restoredFrom: 1, pushedToConfluence: true });
    const intent = await query<{ status: string }>(
      `SELECT status FROM page_write_intents
        WHERE kind = 'page.version_restore' AND page_ids = ARRAY[$1]::integer[]`,
      [pageId],
    );
    expect(intent.rows.map((row) => row.status)).toEqual(['completed']);
    expect(confluenceRequests.map((entry) => entry.method)).toEqual(['GET', 'PUT']);
    expect(confluenceRequests[1]?.body?.body.storage.value).toBe(
      '<ac:task-list>'
      + '<ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status>'
      + '<ac:task-body><p>Ship it</p></ac:task-body></ac:task>'
      + '<ac:task><ac:task-id>2</ac:task-id><ac:task-status>incomplete</ac:task-status>'
      + '<ac:task-body><p>Write docs</p></ac:task-body></ac:task>'
      + '</ac:task-list>',
    );
  });

  it('D9 R1 (#1953, #2146): restores a legacy version saved before its storage was recorded byte for byte; today\'s carriers are not copied onto it', async () => {
    await configureConfluence('OPS');
    const pageId = await seedPage({
      source: 'confluence',
      confluenceId: 'restore-legacy-carriers',
      spaceKey: 'OPS',
      visibility: 'shared',
      ownerId: null,
      version: 3,
      title: 'Legacy',
      bodyHtml: LEGACY_CARRIER_FIXTURES.code.legacyHtml,
      bodyText: 'Intro class A {}',
    });
    // Today's storage holds the code block's title and options; the historical version's HTML lacks them.
    await query('UPDATE pages SET body_storage = $2 WHERE id = $1', [pageId, LEGACY_CARRIER_FIXTURES.code.storage]);
    await seedVersion(pageId, 1, 'Legacy', LEGACY_CARRIER_FIXTURES.code.legacyHtml, 'Intro class A {}');

    const response = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/1/restore?source=confluence`,
      headers: { 'x-test-user': userId },
      payload: { version: 3 },
    });

    expect(response.statusCode, response.body).toBe(200);
    // The live row is never evidence for another version, and this snapshot has none of its own:
    // no evidence is read (the GET is the redirect probe), the version is sent as saved, and the
    // answer says it was not verified.
    expect(confluenceRequests.map(({ method }) => method)).toEqual(['GET', 'PUT']);
    expect(confluenceRequests[1]?.body?.body.storage.value).toBe(
      '<p>Intro</p><ac:structured-macro ac:name="code"><ac:parameter ac:name="language">java</ac:parameter>'
      + '<ac:plain-text-body><![CDATA[class A {}]]></ac:plain-text-body></ac:structured-macro>',
    );
    expect(response.json().carrierWarning).toEqual({ status: 'unverified', reason: 'no_provenance', details: [] });
  });

  it('restores a version saved before task ids were carried with the ids Confluence has (#1751)', async () => {
    await configureConfluence('OPS');
    const pageId = await seedPage({
      source: 'confluence',
      confluenceId: 'restore-legacy-tasks',
      spaceKey: 'OPS',
      visibility: 'shared',
      ownerId: null,
      version: 3,
      title: 'Live before restore',
      bodyHtml: '<p>Live before restore</p>',
      bodyText: 'Live before restore',
    });
    await query('UPDATE pages SET body_storage = $2 WHERE id = $1', [
      pageId,
      '<ac:task-list><ac:task><ac:task-id>794464</ac:task-id><ac:task-status>incomplete</ac:task-status>'
      + '<ac:task-body>Ship it</ac:task-body></ac:task></ac:task-list>',
    ]);
    await seedVersion(
      pageId,
      1,
      'Checklist',
      '<ul data-type="taskList">'
      + '<li data-type="taskItem" data-checked="true">Ship it</li>'
      + '<li data-type="taskItem" data-checked="false">Write docs</li>'
      + '</ul>',
      'Ship it Write docs',
    );

    const response = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/1/restore?source=confluence`,
      headers: { 'x-test-user': userId },
      payload: { version: 3 },
    });

    // Publication re-derives the storage with the same stored storage, so the digests match.
    expect(response.statusCode, response.body).toBe(200);
    const sent = confluenceRequests[1]?.body?.body.storage.value ?? '';
    expect([...sent.matchAll(/<ac:task-id>([^<]*)<\/ac:task-id>/g)].map((match) => match[1])).toEqual(['794464', '794465']);
  });

  describe('the order pairing of a page synced before ids were carried (#1751)', () => {
    const STORAGE = '<ac:task-list>'
      + '<ac:task><ac:task-id>794464</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Ship it</ac:task-body></ac:task>'
      + '<ac:task><ac:task-id>12</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Write docs</ac:task-body></ac:task>'
      + '</ac:task-list>';

    /** Restore version 1 (`texts` as tasks without ids) over a live page whose body is `liveBodyHtml`. */
    async function restoredTaskIds(confluenceId: string, liveBodyHtml: string, ...texts: string[]): Promise<string[]> {
      await configureConfluence('OPS');
      const pageId = await seedPage({
        source: 'confluence',
        confluenceId,
        spaceKey: 'OPS',
        visibility: 'shared',
        ownerId: null,
        version: 3,
        title: 'Live before restore',
        bodyHtml: liveBodyHtml,
        bodyText: 'Live before restore',
      });
      await query('UPDATE pages SET body_storage = $2 WHERE id = $1', [pageId, STORAGE]);
      await seedVersion(
        pageId,
        1,
        'Checklist',
        `<ul data-type="taskList">${texts.map((text) => `<li data-type="taskItem" data-checked="false">${text}</li>`).join('')}</ul>`,
        texts.join(' '),
      );

      const response = await app.inject({
        method: 'POST',
        url: `/api/pages/${pageId}/versions/1/restore?source=confluence`,
        headers: { 'x-test-user': userId },
        payload: { version: 3 },
      });

      // The publication decides as the request did, so the digests match.
      expect(response.statusCode, response.body).toBe(200);
      const sent = confluenceRequests[1]?.body?.body.storage.value ?? '';
      return [...sent.matchAll(/<ac:task-id>([^<]*)<\/ac:task-id>/g)].map((match) => match[1]!);
    }

    it('restores edited tasks with the stored ids in order when the live body carries no id (#1751)', async () => {
      const legacyLive = '<ul data-type="taskList">'
        + '<li data-type="taskItem" data-checked="false">Ship it</li>'
        + '<li data-type="taskItem" data-checked="false">Write docs</li></ul>';
      expect(await restoredTaskIds('restore-legacy-pairing', legacyLive, 'Ship it today', 'Write docs'))
        .toEqual(['794464', '12']);
    });

    it('restores tasks that replace every task of a live body that carries ids with new ids (#1751)', async () => {
      const carriedLive = '<ul data-type="taskList">'
        + '<li data-type="taskItem" data-checked="false" data-task-id="794464">Ship it</li>'
        + '<li data-type="taskItem" data-checked="false" data-task-id="12">Write docs</li></ul>';
      expect(await restoredTaskIds('restore-carried-replace', carriedLive, 'Alpha', 'Beta'))
        .toEqual(['794465', '794466']);
    });
  });

  it('recovers a compact acknowledged restore after readback failure without issuing a second PUT', async () => {
    await configureConfluence('OPS');
    const pageId = await seedPage({
      source: 'confluence',
      confluenceId: 'restore-compact',
      spaceKey: 'OPS',
      visibility: 'shared',
      ownerId: null,
      version: 3,
      title: 'Live compact title',
      bodyHtml: '<p>Live compact body</p>',
      bodyText: 'Live compact body',
    });
    await seedVersion(pageId, 1, 'Wrong provider snapshot', '<p>Wrong provider body</p>', 'Wrong provider body');
    await seedVersion(pageId, 1, 'Compact historical', '<p>Compact restored body</p>', 'Compact restored body', { source: 'local' });
    await query('UPDATE pages SET remote_version = 2 WHERE id = $1', [pageId]);
    compactPutReply = true;
    readbackStatus = 403;

    const response = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/1/restore?source=local`,
      headers: { 'x-test-user': userId },
      payload: { version: 3 },
    });
    expect(response.statusCode).toBe(403);
    expect((await query(
      'SELECT title, body_text, version, remote_version FROM pages WHERE id = $1',
      [pageId],
    )).rows).toEqual([{
      title: 'Live compact title',
      body_text: 'Live compact body',
      version: 3,
      remote_version: 2,
    }]);
    const pending = await query<{
      id: string;
      remote_terminal_result: Record<string, unknown>;
      remote_effects_completed_at: Date | null;
    }>(
      `SELECT id, remote_terminal_result, remote_effects_completed_at
         FROM page_write_intents
        WHERE kind = 'page.version_restore' AND page_ids = ARRAY[$1]::integer[] AND status = 'pending'`,
      [pageId],
    );
    expect(pending.rows[0]?.remote_effects_completed_at).toEqual(expect.any(Date));
    expect(JSON.stringify(pending.rows[0]?.remote_terminal_result)).not.toContain('Compact restored body');

    const retiredRuntime = `retired-restore-${Date.now()}`;
    await query(
      `INSERT INTO page_writer_runtimes
         (runtime_id, deployment_identity, fenced_at, fenced_by, fence_reason, fence_proof)
       VALUES ($1, '{"fixture":"retired restore writer"}', NOW(), $2,
               'Fixture confirms the acknowledged restore writer stopped',
               '{"kind":"verified_local_termination"}')`,
      [retiredRuntime, recoveryAdminId],
    );
    await query('UPDATE page_write_intents SET runtime_id = $2 WHERE id = $1', [
      pending.rows[0]!.id,
      retiredRuntime,
    ]);
    readbackStatus = 200;
    await expect(reconcilePageWriteIntent(pending.rows[0]!.id, {
      actorId: recoveryAdminId,
      reason: 'Recover compact acknowledged restore without replaying the provider mutation',
    })).resolves.toEqual({
      intentId: pending.rows[0]!.id,
      status: 'reconciled_applied',
    });
    expect((await query(
      'SELECT title, body_text, version, remote_version FROM pages WHERE id = $1',
      [pageId],
    )).rows).toEqual([{
      title: 'Compact historical',
      body_text: 'Compact restored body',
      version: 4,
      remote_version: 3,
    }]);
    expect((await query(
      `SELECT title, body_html, body_text
         FROM page_versions WHERE page_id = $1 AND version_number = 3 AND source = 'local'`,
      [pageId],
    )).rows).toEqual([{
      title: 'Live compact title',
      body_html: '<p>Live compact body</p>',
      body_text: 'Live compact body',
    }]);
    expect(confluenceRequests.filter((entry) => entry.method === 'PUT')).toHaveLength(1);
  });

  it('records the storage-derivation features of a restore and recovers it with them, without a second PUT (#1953)', async () => {
    // The route derives the storage it sends; publication derives it again
    // from the intent's record, here after the request died on its readback.
    const entry = STORAGE_DERIVATION_BASE_CORPUS.find((candidate) => candidate.name === 'combined-restore-target')!;
    await configureConfluence('OPS');
    const pageId = await seedPage({
      source: 'confluence',
      confluenceId: 'restore-derivation',
      spaceKey: 'OPS',
      visibility: 'shared',
      ownerId: null,
      version: 3,
      title: 'Live derivation title',
      bodyHtml: entry.storedBodyHtml!,
      bodyText: 'Live derivation body',
    });
    await query('UPDATE pages SET body_storage = $2, remote_version = 3 WHERE id = $1', [pageId, entry.previousStorage]);
    await seedVersion(pageId, 1, 'Derivation historical', entry.targetHtml, 'Derivation restored body');
    compactPutReply = true;
    readbackStatus = 403;

    const response = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/1/restore?source=confluence`,
      headers: { 'x-test-user': userId },
      payload: { version: 3 },
    });
    expect(response.statusCode, response.body).toBe(403);

    const derived = deriveVersionRestoreStorage(
      entry.targetHtml,
      { body_storage: entry.previousStorage, body_html: entry.storedBodyHtml },
      ALL_STORAGE_DERIVATION_FEATURES,
    );
    const puts = confluenceRequests.filter((request) => request.method === 'PUT');
    expect(puts).toHaveLength(1);
    expect(puts[0]?.body?.body.storage.value).toBe(derived);
    const pending = await query<{ id: string; effect: Record<string, unknown> }>(
      `SELECT id, effect FROM page_write_intents
        WHERE kind = 'page.version_restore' AND page_ids = ARRAY[$1]::integer[] AND status = 'pending'`,
      [pageId],
    );
    // #2146: a restore that sends the version as saved records every feature but
    // `restore-carriers`, in the same nine keys, and pins the live inputs it derived
    // from beside the intent, without evidence.
    const recorded = encodeStorageDerivationFeatures(AS_SAVED_RESTORE_DERIVATION_FEATURES);
    expect(recorded).toEqual(['cell-align', 'empty-elements', 'link-kinds', 'nested-tasks', 'pinned-inputs']);
    expect(pending.rows[0]!.effect.derivationFeatures).toEqual(recorded);
    expect(Object.keys(pending.rows[0]!.effect).sort()).toEqual([
      'confluenceId', 'derivationFeatures', 'effectClass', 'expectedLocalVersion', 'expectedRemoteVersion',
      'intendedStateDigest', 'pageId', 'targetSource', 'targetVersion',
    ]);
    const pinned = (): Promise<{ rows: Array<Record<string, unknown>> }> => query(
      `SELECT previous_storage, legacy_tasks, evidence_version, evidence_storage, evidence_destination_sha256, evidence_space_key
         FROM page_restore_recovery_inputs WHERE intent_id = $1`,
      [pending.rows[0]!.id],
    );
    expect((await pinned()).rows).toEqual([{
      previous_storage: entry.previousStorage,
      legacy_tasks: expect.any(Boolean),
      evidence_version: null,
      evidence_storage: null,
      evidence_destination_sha256: null,
      evidence_space_key: null,
    }]);

    const retiredRuntime = `retired-restore-derivation-${Date.now()}`;
    await query(
      `INSERT INTO page_writer_runtimes
         (runtime_id, deployment_identity, fenced_at, fenced_by, fence_reason, fence_proof)
       VALUES ($1, '{"fixture":"retired restore writer"}', NOW(), $2,
               'Fixture confirms the acknowledged restore writer stopped',
               '{"kind":"verified_local_termination"}')`,
      [retiredRuntime, recoveryAdminId],
    );
    await query('UPDATE page_write_intents SET runtime_id = $2 WHERE id = $1', [pending.rows[0]!.id, retiredRuntime]);
    readbackStatus = 200;
    await expect(reconcilePageWriteIntent(pending.rows[0]!.id, {
      actorId: recoveryAdminId,
      reason: 'Recover the acknowledged restore with the derivation its intent recorded',
    })).resolves.toEqual({ intentId: pending.rows[0]!.id, status: 'reconciled_applied' });
    expect((await query(
      'SELECT title, body_storage, version, remote_version FROM pages WHERE id = $1',
      [pageId],
    )).rows).toEqual([{
      title: 'Derivation historical',
      body_storage: derived,
      version: 4,
      remote_version: 4,
    }]);
    expect(confluenceRequests.filter((request) => request.method === 'PUT')).toHaveLength(1);
    // Settlement removed the pin.
    expect((await pinned()).rows).toEqual([]);
  });

  describe('ri:url links of a restored version (#1955)', () => {
    const STORED_LINK = '<ac:link><ri:url ri:value="/docs/guide" />'
      + '<ac:plain-text-link-body><![CDATA[the guide]]></ac:plain-text-link-body></ac:link>';
    const STORAGE = `<p>See ${STORED_LINK} first.</p>`;

    async function seedLinked(historicalHtml: string): Promise<number> {
      await configureConfluence('OPS');
      const pageId = await seedPage({
        source: 'confluence',
        confluenceId: 'restore-links',
        spaceKey: 'OPS',
        visibility: 'shared',
        ownerId: null,
        version: 3,
        title: 'Live links title',
        bodyHtml: '<p>See <a href="#confluence-url:%2Fdocs%2Fguide?body=plain" data-confluence-link="url">the guide</a> first.</p>',
        bodyText: 'See the guide first.',
      });
      await query('UPDATE pages SET body_storage = $2, remote_version = 3 WHERE id = $1', [pageId, STORAGE]);
      await seedVersion(pageId, 1, 'Links historical', historicalHtml, 'historical');
      return pageId;
    }

    const restore = (pageId: number) => app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/1/restore?source=confluence`,
      headers: { 'x-test-user': userId },
      payload: { version: 3 },
    });

    it('restores the link the current storage holds and writes a link it no longer holds as text', async () => {
      const pageId = await seedLinked(
        '<p>See <a href="#confluence-url:%2Fdocs%2Fguide?body=plain">the guide</a> first.</p>'
        + '<p>Old <a href="#confluence-url:javascript%3Aalert%281%29?body=plain">legacy tool</a>.</p>',
      );

      const response = await restore(pageId);

      expect(response.statusCode, response.body).toBe(200);
      const puts = confluenceRequests.filter((request) => request.method === 'PUT');
      expect(puts).toHaveLength(1);
      const sent = puts[0]!.body!.body.storage.value;
      expect(oracleUrlLinks(sent)).toEqual([
        { value: '/docs/guide', link: {}, resource: {}, body: 'plain:the guide', text: 'the guide' },
      ]);
      expect(sent).toContain('<p>Old legacy tool.</p>');
    });

    it('refuses a version whose storage would carry a link past the check, before the intent and the PUT (W3)', async () => {
      const pageId = await seedLinked('<p>historical</p><style><ac:link><ri:url ri:value="javascript:alert(1)"></ri:url></ac:link></style>');
      const before = await query('SELECT title, body_html, body_storage, version FROM pages WHERE id = $1', [pageId]);

      const response = await restore(pageId);

      expect(response.statusCode, response.body).toBe(422);
      expect(response.json()).toMatchObject({ reason: 'unapproved-link' });
      expect(confluenceRequests.filter((request) => request.method === 'PUT')).toEqual([]);
      expect((await query('SELECT 1 FROM page_write_intents WHERE page_ids = ARRAY[$1]::integer[]', [pageId])).rowCount).toBe(0);
      expect((await query('SELECT title, body_html, body_storage, version FROM pages WHERE id = $1', [pageId])).rows).toEqual(before.rows);
    });
  });

  describe('stale and unverified link targets of a restored version (#2147)', () => {
    const anchorLink = (value: string): string =>
      `<p><ac:link ac:anchor="${value}"><ac:plain-text-link-body><![CDATA[jump]]></ac:plain-text-link-body></ac:link></p>`;
    const anchorHtml = (encoded: string): string => `<p><a href="#confluence-anchor:${encoded}" data-confluence-link="anchor">jump</a></p>`;
    // The B3-1 chain: the first anchor's raw `/>` cut it to the second anchor's genuine value C2.
    const CHAIN = `${anchorLink('x /> y /> z')}${anchorLink('x &gt;&lt;&#47;ac:link&gt; y /> z')}`;
    /** C2 as confluenceToHtml wrote it at 9bb4b1d9 for the first anchor of CHAIN. */
    const C2_HTML = anchorHtml('x%20%3E%3C%2Fac%3Alink%3E%20y%20%2F%3E%20z');
    const GENUINE = anchorLink('See &gt;&lt;/ac:link&gt; here');
    const GENUINE_HTML = anchorHtml('See%20%3E%3C%2Fac%3Alink%3E%20here');

    async function seedStale(storage: string, historicalHtml: string): Promise<number> {
      await configureConfluence('OPS');
      const pageId = await seedPage({
        source: 'confluence',
        confluenceId: 'restore-stale-links',
        spaceKey: 'OPS',
        visibility: 'shared',
        ownerId: null,
        version: 3,
        title: 'Live stale title',
        bodyHtml: confluenceToHtml(storage),
        bodyText: 'live',
      });
      await query('UPDATE pages SET body_storage = $2, remote_version = 3 WHERE id = $1', [pageId, storage]);
      await seedVersion(pageId, 1, 'Stale historical', historicalHtml, 'historical');
      return pageId;
    }

    const restore = (pageId: number) => app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/1/restore?source=confluence`,
      headers: { 'x-test-user': userId },
      payload: { version: 3 },
    });

    it.each([
      ['a historical row holding the chain\'s C2', CHAIN, C2_HTML, 'changed-link-target'],
      ['a cut anchor the live storage no longer holds', '<p>other</p>', anchorHtml('See%20%3E%3C%2Fac%3Alink%3E%20here'), 'unverified-link-target'],
      ['a genuine escaped anchor the live storage no longer holds', '<p>other</p>', GENUINE_HTML, 'unverified-link-target'],
    ])('refuses %s at reservation, before the intent and the PUT', async (_name, storage, historicalHtml, reason) => {
      const pageId = await seedStale(storage, historicalHtml);
      const before = await query('SELECT title, body_html, body_storage, version FROM pages WHERE id = $1', [pageId]);

      const response = await restore(pageId);

      expect(response.statusCode, response.body).toBe(422);
      expect(response.json()).toMatchObject({ reason });
      expect(confluenceRequests.filter((request) => request.method === 'PUT')).toEqual([]);
      expect((await query('SELECT 1 FROM page_write_intents WHERE page_ids = ARRAY[$1]::integer[]', [pageId])).rowCount).toBe(0);
      expect((await query('SELECT title, body_html, body_storage, version FROM pages WHERE id = $1', [pageId])).rows).toEqual(before.rows);
    });

    it('restores a genuine escaped anchor the live storage holds, byte for byte', async () => {
      const pageId = await seedStale(GENUINE, GENUINE_HTML);

      const response = await restore(pageId);

      expect(response.statusCode, response.body).toBe(200);
      const puts = confluenceRequests.filter((request) => request.method === 'PUT');
      expect(puts.map((put) => put.body!.body.storage.value)).toEqual([GENUINE]);
    });
  });

  it('cancels a restore when its original actor is deactivated during the admission wait', async () => {
    await configureConfluence('OPS');
    const pageId = await seedPage({
      source: 'confluence',
      confluenceId: 'restore-revoked',
      spaceKey: 'OPS',
      visibility: 'shared',
      ownerId: null,
      version: 3,
    });
    await seedVersion(pageId, 1, 'Revoked target', '<p>Revoked target</p>', 'Revoked target');
    const blocker = await getPool().connect();
    await blocker.query('BEGIN');
    await lockPageLifecycle(blocker, [pageId]);
    try {
      const pending = app.inject({
        method: 'POST',
        url: `/api/pages/${pageId}/versions/1/restore?source=confluence`,
        headers: { 'x-test-user': userId },
        payload: { version: 3 },
      });
      await waitForBlockedLifecycleLock();
      await blocker.query('UPDATE users SET deactivated_at = NOW() WHERE id = $1', [userId]);
      await blocker.query('COMMIT');

      const response = await pending;
      expect(response.statusCode).toBe(403);
      // Only the redirect probe (#2146), which precedes the reservation: no PUT.
      expect(confluenceRequests.map(({ method }) => method)).toEqual(['GET']);
      expect((await query(
        `SELECT status FROM page_write_intents
          WHERE kind = 'page.version_restore' AND page_ids = ARRAY[$1]::integer[]`,
        [pageId],
      )).rows).toEqual([{ status: 'cancelled' }]);
    } catch (error) {
      await blocker.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      blocker.release();
    }
  });

  it('uses a PAT rotated while restore waits and re-resolves credentials again for compact readback', async () => {
    await configureConfluence('OPS');
    const pageId = await seedPage({
      source: 'confluence',
      confluenceId: 'restore-rotated-pat',
      spaceKey: 'OPS',
      visibility: 'shared',
      ownerId: null,
      version: 3,
    });
    await seedVersion(pageId, 1, 'Rotated target', '<p>Rotated target body</p>', 'Rotated target body');
    compactPutReply = true;
    afterConfluencePut = async () => {
      await query(
        'UPDATE user_settings SET confluence_pat = $2 WHERE user_id = $1',
        [userId, encryptPat('restore-readback-pat')],
      );
    };
    const blocker = await getPool().connect();
    await blocker.query('BEGIN');
    await lockPageLifecycle(blocker, [pageId]);
    try {
      const pending = app.inject({
        method: 'POST',
        url: `/api/pages/${pageId}/versions/1/restore?source=confluence`,
        headers: { 'x-test-user': userId },
        payload: { version: 3 },
      });
      await waitForBlockedLifecycleLock();
      await blocker.query(
        'UPDATE user_settings SET confluence_pat = $2 WHERE user_id = $1',
        [userId, encryptPat('restore-dispatch-pat')],
      );
      await blocker.query('COMMIT');

      const response = await pending;
      expect(response.statusCode, response.body).toBe(200);
      expect(confluenceRequests.map((entry) => ({
        method: entry.method,
        authorization: entry.authorization,
      }))).toEqual([
        // #2146: the redirect probe precedes the reservation, with the credentials of that moment.
        { method: 'GET', authorization: 'Bearer restore-original-pat' },
        { method: 'PUT', authorization: 'Bearer restore-dispatch-pat' },
        { method: 'GET', authorization: 'Bearer restore-readback-pat' },
      ]);
    } catch (error) {
      await blocker.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      blocker.release();
    }
  });

  it('refuses stale, collaborative, and unauthorized restores without changing authored state', async () => {
    const pageId = await seedPage({ version: 3 });
    await seedVersion(pageId, 1, 'Target', '<p>Target</p>', 'Target');

    const stale = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/1/restore`,
      headers: { 'x-test-user': userId },
      payload: { version: 2 },
    });
    expect(stale.statusCode).toBe(409);

    const collabKey = `collab:active:${pageId}`;
    ownedRedisKeys.add(collabKey);
    await redis.sAdd(collabKey, 'versions-route-test-socket');
    const collaborative = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/1/restore`,
      headers: { 'x-test-user': userId },
      payload: { version: 3 },
    });
    expect(collaborative.statusCode).toBe(409);
    expect(collaborative.json()).toMatchObject({ error: 'Collaborative editing session is active' });

    await redis.del(collabKey);
    const denied = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/1/restore`,
      headers: { 'x-test-user': otherUserId },
      payload: { version: 3 },
    });
    expect(denied.statusCode).toBe(404);

    expect((await query(
      'SELECT title, body_html, version FROM pages WHERE id = $1',
      [pageId],
    )).rows).toEqual([{ title: 'Current title', body_html: '<p>Current body</p>', version: 3 }]);
    expect((await query(
      'SELECT id FROM page_write_intents WHERE page_ids @> ARRAY[$1]::integer[]',
      [pageId],
    )).rows).toEqual([]);
  });

  it('reports current-version and missing-target restore errors without producing history', async () => {
    const pageId = await seedPage({ version: 3 });

    const current = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/3/restore`,
      headers: { 'x-test-user': userId },
      payload: { version: 3 },
    });
    const missing = await app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/99/restore`,
      headers: { 'x-test-user': userId },
      payload: { version: 3 },
    });

    expect(current.statusCode).toBe(400);
    expect(missing.statusCode).toBe(404);
    expect((await query('SELECT id FROM page_versions WHERE page_id = $1', [pageId])).rows).toEqual([]);
  });

  describe('restore of a synced page while the caller has Confluence switched off', () => {
    async function switchIntegration(enabled: boolean): Promise<void> {
      await query('UPDATE user_settings SET confluence_enabled = $2 WHERE user_id = $1', [userId, enabled]);
    }

    async function syncedPage(confluenceId: string, spaceKey: string | null = 'OPS'): Promise<number> {
      const pageId = await seedPage({
        source: 'confluence',
        confluenceId,
        spaceKey,
        visibility: 'shared',
        ownerId: null,
        version: 3,
      });
      await seedVersion(pageId, 1, 'Historical title', '<p>Historical body</p>', 'Historical body');
      return pageId;
    }

    async function restore(pageId: number) {
      return app.inject({
        method: 'POST',
        url: `/api/pages/${pageId}/versions/1/restore?source=confluence`,
        headers: { 'x-test-user': userId },
        payload: { version: 3 },
      });
    }

    async function authoredState(pageId: number) {
      return (await query(
        'SELECT title, body_html, version, local_modified_by::text AS local_modified_by FROM pages WHERE id = $1',
        [pageId],
      )).rows[0];
    }

    const untouched = {
      title: 'Current title',
      body_html: '<p>Current body</p>',
      version: 3,
      local_modified_by: null,
    };

    it('refuses a restricted page without an ACE exactly as the enabled integration does', async () => {
      await configureConfluence('OPS');
      const pageId = await syncedPage('restore-restricted');
      await query('UPDATE pages SET inherit_perms = FALSE WHERE id = $1', [pageId]);

      const enabled = await restore(pageId);
      expect(enabled.statusCode).toBe(404);
      expect(confluenceRequests).toEqual([]);

      await switchIntegration(false);
      const disabled = await restore(pageId);

      expect(disabled.statusCode).toBe(404);
      expect(await authoredState(pageId)).toEqual(untouched);
      expect((await query(
        'SELECT id FROM page_versions WHERE page_id = $1 AND version_number = 3',
        [pageId],
      )).rows).toEqual([]);
    });

    it('refuses a synced page without a space for a caller who holds no role at all', async () => {
      await configureConfluence('OPS');
      await query('DELETE FROM space_role_assignments');
      await switchIntegration(false);
      const pageId = await syncedPage('restore-spaceless', null);

      const response = await restore(pageId);

      expect(response.statusCode).toBe(404);
      expect(await authoredState(pageId)).toEqual(untouched);
    });

    it('restores locally for a space member, and for one holding an ACE on a restricted page', async () => {
      await configureConfluence('OPS');
      await switchIntegration(false);
      const member = await syncedPage('restore-member');
      const restricted = await syncedPage('restore-ace');
      await query('UPDATE pages SET inherit_perms = FALSE WHERE id = $1', [restricted]);
      await query(
        `INSERT INTO access_control_entries (resource_type, resource_id, principal_type, principal_id, permission)
         VALUES ('page', $1, 'user', $2, 'edit')`,
        [restricted, userId],
      );

      for (const pageId of [member, restricted]) {
        const response = await restore(pageId);
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toMatchObject({ version: 4, source: 'confluence', pushedToConfluence: false });
        expect(await authoredState(pageId)).toEqual({
          title: 'Historical title',
          body_html: '<p>Historical body</p>',
          version: 4,
          local_modified_by: userId,
        });
      }
      expect(confluenceRequests).toEqual([]);
    });

    it('re-checks authority inside the write transaction after the space role is revoked', async () => {
      await configureConfluence('OPS');
      await switchIntegration(false);
      const pageId = await syncedPage('restore-revoked-role');
      const blocker = await getPool().connect();
      await blocker.query('BEGIN');
      await lockPageLifecycle(blocker, [pageId]);
      try {
        const pending = restore(pageId);
        await waitForBlockedLifecycleLock();
        await blocker.query('DELETE FROM space_role_assignments WHERE principal_id = $1', [userId]);
        await blocker.query('COMMIT');

        const response = await pending;
        expect(response.statusCode).toBe(403);
      } catch (error) {
        await blocker.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        blocker.release();
      }
      expect(await authoredState(pageId)).toEqual(untouched);
    });
  });
});
