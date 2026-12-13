/**
 * #1984: bulk quality and bulk sync account for every requested id.
 *
 * Real PostgreSQL and Redis through the production route code. The unit is
 * the requested id as submitted: each element of `ids` (repeated, aliased,
 * missing or ambiguous included) lands in exactly one of `succeeded` and
 * `failed`, so their sum is `ids.length`. In filter mode the unit is the
 * resolved row. Confluence is a loopback HTTP server, the only external system.
 * The route's quality trigger is the real worker, held off by a Redis lease the
 * suite owns so queued rows stay `pending`.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { createClient, type RedisClientType } from 'redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getPool, query } from '../../core/db/postgres.js';
import { resolveBulkSelection } from '../../core/services/bulk-page-selection.js';
import { getUserAccessibleSpaces } from '../../core/services/rbac-service.js';
import { acquireWorkerLock, releaseWorkerLock, setRedisClient } from '../../core/services/redis-cache.js';
import { encryptPat } from '../../core/utils/crypto.js';
import {
  isDbAvailable,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
  waitForDatabaseCondition,
} from '../../test-db-helper.js';
import { isRedisAvailable } from '../../test-redis-helper.js';
import { buildKnowledgeTestApp, insertLocalSpace, insertUser } from './pages.test-helpers.js';
import { pagesCrudRoutes } from './pages-crud.js';

const [dbAvailable, redisAvailable] = await Promise.all([isDbAvailable(), isRedisAvailable()]);

const AMBIGUOUS_ID = 777777;
/** A distinctive upstream diagnostic that must never reach the bulk response. */
const UPSTREAM_SENTINEL = 'SECRET-UPSTREAM-DIAGNOSTIC';

let app: FastifyInstance;
let redis: RedisClientType;
let confluence: Server;
let confluenceBaseUrl: string;
let upstreamGets: string[] = [];
let userId: string;
let qualityLease: string | null = null;

async function insertSynced(confluenceId: string, id?: number): Promise<number> {
  const result = await query<{ id: number }>(
    `INSERT INTO pages (id, confluence_id, source, space_key,
                        title, body_text, body_storage, body_html, inherit_perms, version)
     VALUES (COALESCE($3::int, nextval(pg_get_serial_sequence('pages', 'id'))::int),
             $1, 'confluence', 'DEV', $2,
             'text', '<p>x</p>', '<p>x</p>', TRUE, 1)
     RETURNING id`,
    [confluenceId, `Synced ${confluenceId}`, id ?? null],
  );
  return result.rows[0]!.id;
}

/** `confluenceId` set on a standalone row is the historical id of its synced past. */
async function insertStandalone(opts: { id?: number; confluenceId?: string } = {}): Promise<number> {
  const result = await query<{ id: number }>(
    `INSERT INTO pages (id, confluence_id, source, space_key,
                        title, body_text, body_html, created_by_user_id, visibility, version, page_type)
     VALUES (COALESCE($4::int, nextval(pg_get_serial_sequence('pages', 'id'))::int),
             $1, 'standalone', 'LOCAL', $2,
             'text', '<p>x</p>', $3, 'private', 1, 'page')
     RETURNING id`,
    [opts.confluenceId ?? null, `Standalone ${randomUUID()}`, userId, opts.id ?? null],
  );
  return result.rows[0]!.id;
}

async function qualityStatus(id: number): Promise<string | null> {
  const result = await query<{ quality_status: string | null }>(
    'SELECT quality_status FROM pages WHERE id = $1',
    [id],
  );
  return result.rows[0]?.quality_status ?? null;
}

async function settleQuality(ids: number[], status = 'analyzed'): Promise<void> {
  await query(
    "UPDATE pages SET quality_status = $2, quality_score = 90 WHERE id = ANY($1::int[])",
    [ids, status],
  );
}

async function waitForBlockedRowLock(holderPid: number): Promise<void> {
  const reached = await waitForDatabaseCondition(async () => {
    const result = await query<{ waiting: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))
       ) AS waiting`,
      [holderPid],
    );
    return result.rows[0]?.waiting ?? false;
  });
  if (!reached) throw new Error('the bulk request did not reach the held page-row lock');
}

/**
 * Sends the quality request, parks it between resolution (a plain SELECT) and
 * the UPDATE (which waits on the row lock held here), trashes `victim` the way
 * sync's softDeleteVanishedPage does, and lets the request finish. The #1745
 * embed test is the template.
 */
async function qualityWithPageTrashedMidRequest(
  victim: number,
  payload: Record<string, unknown>,
) {
  const blocker = await getPool().connect();
  await blocker.query('BEGIN');
  await blocker.query('SELECT id FROM pages WHERE id = $1 FOR UPDATE', [victim]);
  const holder = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  const pending = app.inject({ method: 'POST', url: '/api/pages/bulk/quality', payload });
  try {
    await waitForBlockedRowLock(holder.rows[0]!.pid);
    await blocker.query('UPDATE pages SET deleted_at = NOW() WHERE id = $1', [victim]);
    await blocker.query('COMMIT');
    return await pending;
  } catch (error) {
    await blocker.query('ROLLBACK').catch(() => undefined);
    await pending.catch(() => undefined);
    throw error;
  } finally {
    blocker.release();
  }
}

const post = (url: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url, payload });

describe.skipIf(!dbAvailable || !redisAvailable)(
  'bulk quality and bulk sync account for every requested id (#1984) — real infrastructure',
  () => {
    beforeAll(async () => {
      await setupTestDb();
      confluence = createServer((request, response) => {
        request.resume();
        const match = (request.url ?? '').match(/^\/rest\/api\/content\/([^/?]+)/);
        const id = match ? decodeURIComponent(match[1]!) : null;
        if (request.method === 'GET' && id) upstreamGets.push(id);
        if (request.method === 'GET' && id?.startsWith('boom-')) {
          // A proxy-style HTML error page with a diagnostic inside the part
          // the client would otherwise copy into its error message.
          response.writeHead(400, { 'content-type': 'text/html' });
          response.end(`<html><body>${UPSTREAM_SENTINEL}</body></html>${'x'.repeat(50_000)}`);
          return;
        }
        if (request.method === 'GET' && id && !id.startsWith('gone-')) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({
            id, title: `Refreshed ${id}`, type: 'page', status: 'current',
            version: { number: 2 },
            body: { storage: { value: '<p>Fresh authored content</p>' } },
            metadata: { labels: { results: [] } },
          }));
          return;
        }
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ message: 'not found upstream' }));
      });
      await new Promise<void>((resolve) => confluence.listen(0, '127.0.0.1', resolve));
      confluenceBaseUrl = `http://127.0.0.1:${(confluence.address() as AddressInfo).port}`;

      redis = createClient({
        url: process.env.REDIS_URL,
        socket: { reconnectStrategy: false, connectTimeout: 1_000 },
      });
      await redis.connect();
      setRedisClient(redis);

      app = await buildKnowledgeTestApp(() => userId, async (instance) => {
        instance.redis = redis;
        await instance.register(pagesCrudRoutes, { prefix: '/api' });
      });
    });

    afterAll(async () => {
      await app.close();
      if (redis.isOpen) await redis.quit();
      confluence.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        confluence.close((error) => (error ? reject(error) : resolve()));
      });
      await teardownTestDb();
    });

    beforeEach(async () => {
      await truncateAllTables();
      await redis.flushDb();
      upstreamGets = [];
      // The route's fire-and-forget quality trigger goes through the real
      // worker. Holding its Redis lease makes processBatch return before it
      // claims any row, so the rows the route queued stay `pending` for the
      // assertions below.
      qualityLease = await acquireWorkerLock('quality-worker', 300, { failClosed: true });
      expect(qualityLease).not.toBeNull();

      userId = await insertUser(`bulk-accounting-${randomUUID()}`);
      await insertLocalSpace('LOCAL', userId);
      await query(
        `INSERT INTO spaces (space_key, space_name, source, last_synced)
         VALUES ('DEV', 'Development', 'confluence', NOW())`,
      );
      const role = await query<{ id: number }>(
        `INSERT INTO roles (name, display_name, permissions)
         VALUES ($1, 'Bulk accounting editor', ARRAY['read', 'comment', 'edit', 'delete'])
         RETURNING id`,
        [`bulk-accounting-${randomUUID()}`],
      );
      await query(
        `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id)
         VALUES ('DEV', 'user', $1, $2)`,
        [userId, role.rows[0]!.id],
      );
      await query(
        `INSERT INTO user_settings (user_id, confluence_url, confluence_pat, confluence_enabled)
         VALUES ($1, $2, $3, TRUE)`,
        [userId, confluenceBaseUrl, encryptPat('bulk-accounting-test-pat')],
      );
    });

    afterEach(async () => {
      if (qualityLease) await releaseWorkerLock('quality-worker', qualityLease);
      qualityLease = null;
    });

    describe('resolveBulkSelection request mapping', () => {
      it('partitions repeated, aliased, missing and ambiguous ids', async () => {
        const aliased = await insertSynced('5000', 5000);
        const repeated = await insertStandalone();
        await insertStandalone({ id: AMBIGUOUS_ID });
        await insertSynced(String(AMBIGUOUS_ID));
        const ids = [
          String(repeated), String(repeated), // repeated valid id
          '5000', '005000', '5000',           // PK, padded alias and own confluence id
          'missing-a', 'missing-a',           // repeated missing
          String(AMBIGUOUS_ID), String(AMBIGUOUS_ID), // repeated ambiguous
        ];

        const resolved = await resolveBulkSelection(
          userId, { ids }, await getUserAccessibleSpaces(userId),
        );

        expect(resolved.requests).toEqual([
          { requestedId: String(repeated), pageId: repeated },
          { requestedId: String(repeated), pageId: repeated },
          { requestedId: '5000', pageId: aliased },
          { requestedId: '005000', pageId: aliased },
          { requestedId: '5000', pageId: aliased },
        ]);
        expect(resolved.notFoundIds).toEqual(['missing-a', 'missing-a']);
        expect(resolved.ambiguousIds).toEqual([String(AMBIGUOUS_ID), String(AMBIGUOUS_ID)]);
        // Resolved occurrences + not found + ambiguous partition `ids`; the
        // physical rows stay unique.
        expect(
          [
            ...resolved.requests!.map((r) => r.requestedId),
            ...resolved.notFoundIds,
            ...resolved.ambiguousIds,
          ].sort(),
        ).toEqual([...ids].sort());
        expect(resolved.rows.map((r) => r.id).sort((a, b) => a - b))
          .toEqual([aliased, repeated].sort((a, b) => a - b));
      });

      it('leaves the mapping absent in filter mode', async () => {
        await insertStandalone();
        const resolved = await resolveBulkSelection(
          userId, { filter: {}, expectedCount: 1 }, await getUserAccessibleSpaces(userId),
        );
        expect(resolved.rows).toHaveLength(1);
        expect(resolved.requests).toBeUndefined();
      });
    });

    describe('POST /pages/bulk/quality', () => {
      it('counts a repeated valid id once per occurrence from one updated row', async () => {
        const page = await insertStandalone();
        await settleQuality([page]);

        const response = await post('/api/pages/bulk/quality', {
          ids: [String(page), String(page), String(page)],
        });

        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toEqual({ succeeded: 3, failed: 0, errors: [] });
        expect(await qualityStatus(page)).toBe('pending');
      });

      it('accounts for every id of a mixed request', async () => {
        const standalone = await insertStandalone();
        const synced = await insertSynced('9001');
        await insertStandalone({ id: AMBIGUOUS_ID });
        await insertSynced(String(AMBIGUOUS_ID));
        const ids = [String(standalone), '9001', String(synced), 'nope', String(AMBIGUOUS_ID)];

        const response = await post('/api/pages/bulk/quality', { ids });

        const body = response.json() as { succeeded: number; failed: number; errors: string[] };
        expect(response.statusCode, response.body).toBe(200);
        expect(body.succeeded + body.failed).toBe(ids.length);
        expect(body.succeeded).toBe(3);
        expect(body.errors).toEqual([
          'Page nope not found',
          expect.stringMatching(new RegExp(`^Page ${AMBIGUOUS_ID}: ambiguous identifier`)),
        ]);
      });

      it('reports a page trashed between resolution and the UPDATE under failed', async () => {
        const keep = await insertStandalone();
        const vanishing = await insertSynced('727272');
        await settleQuality([keep, vanishing]);
        const ids = [String(keep), '727272', 'nope'];

        const response = await qualityWithPageTrashedMidRequest(vanishing, { ids });

        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toEqual({
          succeeded: 1,
          failed: 2,
          errors: ['Page nope not found', 'Page 727272 not found'],
        });
        expect(await qualityStatus(keep)).toBe('pending');
        expect(await qualityStatus(vanishing)).toBe('analyzed');
      });

      it('reports one failure per occurrence for aliases of a row that fails', async () => {
        const vanishing = await insertSynced('727273');
        await settleQuality([vanishing]);
        const ids = ['727273', String(vanishing), '727273'];

        const response = await qualityWithPageTrashedMidRequest(vanishing, { ids });

        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toEqual({
          succeeded: 0,
          failed: 3,
          errors: ['Page 727273 not found', 'Page 727273 not found', 'Page 727273 not found'],
        });
        expect(await qualityStatus(vanishing)).toBe('analyzed');
      });

      it('counts resolved rows in filter mode, including one trashed mid-request', async () => {
        const rows = [await insertSynced('8001'), await insertSynced('8002'), await insertSynced('8003')];
        await settleQuality(rows);

        const response = await qualityWithPageTrashedMidRequest(rows[1]!, {
          filter: { spaceKey: 'DEV' },
          expectedCount: 4, // accepted one-row drift: the selection returns three
        });

        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toEqual({ succeeded: 2, failed: 1, errors: ['Page 8002 not found'] });
        expect(await qualityStatus(rows[0]!)).toBe('pending');
        expect(await qualityStatus(rows[2]!)).toBe('pending');
        expect(await qualityStatus(rows[1]!)).toBe('analyzed');
      });

      it('keeps the count_drift 409 for filter mode', async () => {
        await insertSynced('8101');
        const response = await post('/api/pages/bulk/quality', {
          filter: { spaceKey: 'DEV' },
          expectedCount: 50,
        });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({ error: 'CountDrift', expected: 50, actual: 1 });
      });
    });

    describe('POST /pages/bulk/sync', () => {
      it('accounts for standalone, synced, repeated, missing and ambiguous ids', async () => {
        const standalone = await insertStandalone();
        const synced = await insertSynced('6001');
        await insertStandalone({ id: AMBIGUOUS_ID });
        await insertSynced(String(AMBIGUOUS_ID));
        const ids = [
          String(standalone),
          '6001', String(synced), // one Confluence row requested twice, by two names
          'nope',
          String(AMBIGUOUS_ID),
        ];

        const response = await post('/api/pages/bulk/sync', { ids });

        const body = response.json() as { succeeded: number; failed: number; errors: string[] };
        expect(response.statusCode, response.body).toBe(200);
        expect(body.succeeded + body.failed).toBe(ids.length);
        expect(body.succeeded).toBe(2);
        expect(body.failed).toBe(3);
        expect(body.errors).toHaveLength(3);
        expect(body.errors).toContain('Page nope not found');
        expect(body.errors).toContain(`Page ${standalone}: not a Confluence page, nothing to re-sync`);
        expect(body.errors).toContainEqual(expect.stringMatching(/ambiguous identifier/));
        // One upstream request per physical Confluence row, none for the
        // standalone row or the refused ambiguous id.
        expect(upstreamGets).toEqual(['6001']);
      });

      it('fails every standalone row with its own line and never calls upstream', async () => {
        const a = await insertStandalone();
        const b = await insertStandalone();
        const c = await insertStandalone();
        const ids = [String(a), String(b), String(c), String(a)];

        const response = await post('/api/pages/bulk/sync', { ids });

        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toEqual({
          succeeded: 0,
          failed: 4,
          errors: [a, b, c, a].map((id) => `Page ${id}: not a Confluence page, nothing to re-sync`),
        });
        expect(upstreamGets).toEqual([]);
      });

      it('refuses a standalone row that kept a historical Confluence id before any upstream request', async () => {
        const historical = await insertStandalone({ confluenceId: 'old-6100' });
        const ids = [String(historical), 'old-6100'];

        const response = await post('/api/pages/bulk/sync', { ids });

        const body = response.json() as { succeeded: number; failed: number; errors: string[] };
        expect(response.statusCode, response.body).toBe(200);
        expect(body.succeeded + body.failed).toBe(ids.length);
        expect(body).toMatchObject({ succeeded: 0, failed: 2 });
        expect(upstreamGets).toEqual([]);
      });

      it('reports an upstream failure once per requested occurrence', async () => {
        await insertSynced('gone-6200');
        const synced = await insertSynced('6201');
        const ids = ['gone-6200', 'gone-6200', '6201', String(synced)];

        const response = await post('/api/pages/bulk/sync', { ids });

        const body = response.json() as { succeeded: number; failed: number; errors: string[] };
        expect(response.statusCode, response.body).toBe(200);
        expect(body.succeeded + body.failed).toBe(ids.length);
        expect(body.succeeded).toBe(2);
        expect(body.failed).toBe(2);
        expect(body.errors).toEqual([
          'Page gone-6200: Resource not found',
          'Page gone-6200: Resource not found',
        ]);
        expect([...upstreamGets].sort()).toEqual(['6201', 'gone-6200']);
      });

      it('bounds an upstream failure to its status and keeps the body out of every repeated line', async () => {
        await insertSynced('boom-6300');
        const ids = ['boom-6300', 'boom-6300', 'boom-6300'];

        const response = await post('/api/pages/bulk/sync', { ids });

        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toEqual({
          succeeded: 0,
          failed: 3,
          errors: Array(3).fill('Page boom-6300: Confluence request failed (HTTP 400)'),
        });
        expect(response.body).not.toContain(UPSTREAM_SENTINEL);
        expect(response.body.length).toBeLessThan(500);
        expect(upstreamGets).toEqual(['boom-6300']);
      });

      it('counts resolved rows in filter mode with a mixed result', async () => {
        const standalone = await insertStandalone();
        await insertSynced('7001');
        await insertSynced('gone-7002');

        const response = await post('/api/pages/bulk/sync', { filter: {}, expectedCount: 4 });

        const body = response.json() as { succeeded: number; failed: number; errors: string[] };
        expect(response.statusCode, response.body).toBe(200);
        expect(body.succeeded + body.failed).toBe(3);
        expect(body.succeeded).toBe(1);
        expect(body.errors).toHaveLength(2);
        expect(body.errors).toContain(`Page ${standalone}: not a Confluence page, nothing to re-sync`);
        expect(body.errors).toContain('Page gone-7002: Resource not found');
        expect([...upstreamGets].sort()).toEqual(['7001', 'gone-7002']);
      });

      it('keeps the count_drift 409 and makes no upstream request', async () => {
        await insertSynced('7101');
        const response = await post('/api/pages/bulk/sync', {
          filter: { spaceKey: 'DEV' },
          expectedCount: 50,
        });
        expect(response.statusCode).toBe(409);
        expect(upstreamGets).toEqual([]);
      });
    });
  },
);
