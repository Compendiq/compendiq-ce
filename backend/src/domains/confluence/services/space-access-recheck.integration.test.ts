/**
 * A user's own space selection ends with their Confluence access.
 *
 * Drives `syncUser` / `runScheduledSync` through a real `ConfluenceClient`
 * against an in-process HTTP fixture, with real PostgreSQL and Redis, and reads
 * the result back through `GET /api/pages/:id` and the RBAC helpers that search
 * and AI answers use.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { createClient, type RedisClientType } from 'redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../../test-db-helper.js';
import { isRedisAvailable } from '../../../test-redis-helper.js';
import { query } from '../../../core/db/postgres.js';
import { setRedisClient } from '../../../core/services/redis-cache.js';
import { filterAccessiblePages, getUserAccessibleSpaces } from '../../../core/services/rbac-service.js';
import { encryptPat } from '../../../core/utils/crypto.js';
import { buildKnowledgeTestApp } from '../../../routes/knowledge/pages.test-helpers.js';
import { pagesCrudRoutes } from '../../../routes/knowledge/pages-crud.js';
import { resetRateLimiter, setRateLimit } from './confluence-rate-limiter.js';
import { getSyncStatus, runScheduledSync, syncUser } from './sync-service.js';

const [dbAvailable, redisAvailable] = await Promise.all([isDbAvailable(), isRedisAvailable()]);

/** Spaces in the listing, and the answer of GET /space/{key} (default: 200 if listed, else 404). */
const listed = new Set<string>();
const spaceStatus = new Map<string, number>();
/** Non-null: the listing itself answers with this status. */
let listingStatus: number | null = null;
let duringListing: (() => Promise<void>) | null = null;

function json(response: ServerResponse, statusCode: number, body: unknown): void {
  response.statusCode = statusCode;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(body));
}

function paged(results: unknown[]) {
  return { results, start: 0, limit: Math.max(results.length, 1), size: results.length, _links: {} };
}

async function answer(path: string, response: ServerResponse): Promise<void> {
  if (path === '/rest/api/space') {
    await duringListing?.();
    if (listingStatus !== null) return json(response, listingStatus, { message: 'refused' });
    return json(response, 200, paged([...listed].map((key) => ({ key, name: key, type: 'global', status: 'current' }))));
  }
  const space = /^\/rest\/api\/space\/([^/]+)$/.exec(path);
  if (space) {
    const key = decodeURIComponent(space[1]!);
    return json(response, spaceStatus.get(key) ?? (listed.has(key) ? 200 : 404), { key });
  }
  if (path === '/rest/api/content' || path === '/rest/api/content/search') return json(response, 200, paged([]));
  // Pages exist upstream while their space is listed; seedPage uses the key as id.
  const page = /^\/rest\/api\/content\/([^/]+)$/.exec(path);
  if (page && listed.has(page[1]!)) return json(response, 200, { id: page[1], type: 'page', status: 'current' });
  return json(response, 404, { message: 'Fixture route not found' });
}

const fixture: Server = createServer((request, response) => {
  void answer(new URL(request.url ?? '/', 'http://fixture.test').pathname, response);
});

let baseUrl = '';
let redis: RedisClientType;
let app: FastifyInstance;
let currentUserId = '';
let editorRoleId = 0;

async function seedUser(opts: { selected?: string[]; adminGranted?: string[]; enabled?: boolean } = {}): Promise<string> {
  const user = await query<{ id: string }>(
    `INSERT INTO users (username, email, password_hash, role)
     VALUES (gen_random_uuid()::text, gen_random_uuid()::text || '@test', 'x', 'user') RETURNING id`,
  );
  const userId = user.rows[0]!.id;
  await query(
    `INSERT INTO user_settings (user_id, confluence_url, confluence_pat, confluence_enabled) VALUES ($1, $2, $3, $4)`,
    [userId, baseUrl, encryptPat('pat'), opts.enabled ?? true],
  );
  for (const key of opts.selected ?? []) {
    await query(
      `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id, confluence_verified_at)
       VALUES ($1, 'user', $2, $3, NOW() - INTERVAL '10 days')`,
      [key, userId, editorRoleId],
    );
  }
  for (const key of opts.adminGranted ?? []) {
    await query(
      `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id) VALUES ($1, 'user', $2, $3)`,
      [key, userId, editorRoleId],
    );
  }
  return userId;
}

async function seedPage(spaceKey: string): Promise<number> {
  const page = await query<{ id: number }>(
    `INSERT INTO pages (confluence_id, space_key, title, body_storage, body_html, body_text, version, source, last_synced)
     VALUES ($1, $1, 'Secret', '<p>s</p>', '<p>s</p>', 's', 1, 'confluence', NOW()) RETURNING id`,
    [spaceKey],
  );
  return page.rows[0]!.id;
}

async function pageStatus(userId: string, pageId: number): Promise<number> {
  currentUserId = userId;
  return (await app.inject({ method: 'GET', url: `/api/pages/${pageId}` })).statusCode;
}

async function runSync(userId: string): Promise<void> {
  await syncUser(userId);
  // Post-sync embedding is fire-and-forget; let it settle before the next step.
  await vi.waitFor(async () => {
    expect((await getSyncStatus(userId)).status).toBe('idle');
  }, { timeout: 10_000 });
}

/** Pretend the first failed check was this long ago. */
async function ageGrace(userId: string, interval: string): Promise<void> {
  const aged = await query(
    `UPDATE space_role_assignments SET confluence_unverified_since = NOW() - $2::interval
      WHERE principal_id = $1 AND confluence_unverified_since IS NOT NULL`,
    [userId, interval],
  );
  expect(aged.rowCount).toBeGreaterThan(0);
}

async function pending(userId: string): Promise<string[]> {
  const rows = await query<{ space_key: string }>(
    `SELECT space_key FROM space_role_assignments
      WHERE principal_id = $1 AND confluence_unverified_since IS NOT NULL ORDER BY space_key`,
    [userId],
  );
  return rows.rows.map((row) => row.space_key);
}

async function spaces(userId: string): Promise<string[]> {
  return (await getUserAccessibleSpaces(userId)).sort();
}

describe.skipIf(!dbAvailable || !redisAvailable)('space access follows Confluence', () => {
  beforeAll(async () => {
    await setupTestDb();
    const listening = Promise.withResolvers<void>();
    fixture.listen(0, '127.0.0.1', listening.resolve);
    await listening.promise;
    const address = fixture.address();
    if (!address || typeof address === 'string') throw new Error('Confluence fixture did not bind TCP');
    baseUrl = `http://127.0.0.1:${address.port}`;
    redis = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false, connectTimeout: 1_000 } });
    redis.on('error', () => undefined);
    await redis.connect();
    setRedisClient(redis);
    app = await buildKnowledgeTestApp(() => currentUserId, async (instance) => {
      instance.redis = redis;
      await instance.register(pagesCrudRoutes, { prefix: '/api' });
    });
  });

  beforeEach(async () => {
    listed.clear();
    listed.add('DOCS').add('TEAM');
    spaceStatus.clear();
    listingStatus = null;
    duringListing = null;
    setRateLimit(600);
    resetRateLimiter();
    await truncateAllTables();
    await redis.flushDb();
    await query(`INSERT INTO spaces (space_key, space_name) VALUES ('DOCS', 'DOCS'), ('TEAM', 'TEAM')`);
    const role = await query<{ id: number }>(
      `INSERT INTO roles (name, display_name, permissions) VALUES ('editor', 'Editor', ARRAY['read', 'edit']) RETURNING id`,
    );
    editorRoleId = role.rows[0]!.id;
  });

  afterEach(() => {
    setRateLimit(60);
    resetRateLimiter();
  });

  afterAll(async () => {
    await app?.close();
    setRedisClient(null);
    if (redis?.isOpen) await redis.quit();
    fixture.closeAllConnections();
    fixture.close();
    await teardownTestDb();
  });

  it('ends a lost space at the next sync for page views, search and AI answers, and keeps the rest', async () => {
    const userId = await seedUser({ selected: ['DOCS', 'TEAM'] });
    const docs = await seedPage('DOCS');
    const team = await seedPage('TEAM');
    expect(await pageStatus(userId, team)).toBe(200); // also fills the caches
    listed.delete('TEAM');

    await runSync(userId);

    expect(await spaces(userId)).toEqual(['DOCS']);
    expect(await pageStatus(userId, team)).not.toBe(200);
    expect(await pageStatus(userId, docs)).toBe(200);
    expect([...await filterAccessiblePages(userId, [docs, team])]).toEqual([docs]);
    const audit = await query<{ action: string; user_id: string | null; metadata: Record<string, unknown> }>(
      `SELECT action, user_id, metadata FROM audit_log WHERE resource_id = 'TEAM' ORDER BY action`,
    );
    expect(audit.rows.map((row) => row.action)).toEqual(['ROLE_REVOKED', 'SPACE_ACCESS_REVOKED']);
    expect(audit.rows[0]).toMatchObject({
      user_id: null, metadata: { principalId: userId, reason: 'confluence_access_lost' },
    });
  });

  it('settles to idle when the last space is lost', async () => {
    const userId = await seedUser({ selected: ['TEAM'] });
    listed.delete('TEAM');
    await runSync(userId);
    expect(await spaces(userId)).toEqual([]);
  });

  it('never removes administrator or group grants', async () => {
    const userId = await seedUser({ selected: ['DOCS'], adminGranted: ['TEAM'] });
    const group = await query<{ id: number }>(`INSERT INTO groups (name) VALUES ('ops') RETURNING id`);
    await query('INSERT INTO group_memberships (group_id, user_id) VALUES ($1, $2)', [group.rows[0]!.id, userId]);
    await query(
      `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id) VALUES ('DOCS', 'group', $1, $2)`,
      [String(group.rows[0]!.id), editorRoleId],
    );
    listed.clear();

    await runSync(userId);

    // The own DOCS selection is gone; the group still grants the space.
    expect(await spaces(userId)).toEqual(['DOCS', 'TEAM']);
    const own = await query(`SELECT 1 FROM space_role_assignments WHERE space_key = 'DOCS' AND principal_type = 'user'`);
    expect(own.rowCount).toBe(0);
  });

  it('keeps a space the listing skipped but Confluence still shows', async () => {
    const userId = await seedUser({ selected: ['TEAM'] });
    listed.delete('TEAM');
    spaceStatus.set('TEAM', 200);
    await runSync(userId);
    expect(await spaces(userId)).toEqual(['TEAM']);
    expect(await pending(userId)).toEqual([]);
  });

  it.each([500, 403])('starts the grace period only for the space whose own check answered %i', async (status) => {
    const userId = await seedUser({ selected: ['DOCS', 'TEAM'] });
    listed.delete('TEAM');
    spaceStatus.set('TEAM', status);
    await runSync(userId);
    expect(await spaces(userId)).toEqual(['DOCS', 'TEAM']);
    expect(await pending(userId)).toEqual(['TEAM']);

    await ageGrace(userId, '73 hours');
    await runSync(userId);
    expect(await spaces(userId)).toEqual(['DOCS']);
  });

  it.each([['an outage', 500], ['a rejected token', 401]])('keeps access for three days after %s, then ends it', async (_name, status) => {
    const userId = await seedUser({ selected: ['DOCS'], adminGranted: ['TEAM'] });
    listingStatus = status;

    await runScheduledSync();
    expect(await spaces(userId)).toEqual(['DOCS', 'TEAM']);

    await ageGrace(userId, '71 hours');
    await runScheduledSync();
    expect(await spaces(userId)).toEqual(['DOCS', 'TEAM']);

    await ageGrace(userId, '73 hours');
    await runScheduledSync();
    expect(await spaces(userId)).toEqual(['TEAM']);
  });

  it('starts the grace period when the stored token cannot be read', async () => {
    const userId = await seedUser({ selected: ['DOCS'] });
    await query(`UPDATE user_settings SET confluence_pat = 'not-encrypted' WHERE user_id = $1`, [userId]);
    await expect(syncUser(userId)).rejects.toThrow();
    expect(await pending(userId)).toEqual(['DOCS']);
  });

  it('clears the countdown as soon as Confluence answers, even after more than three days', async () => {
    const userId = await seedUser({ selected: ['DOCS'] });
    listingStatus = 500;
    await runScheduledSync();
    await ageGrace(userId, '10 days');
    listingStatus = null;

    await runScheduledSync();

    expect(await spaces(userId)).toEqual(['DOCS']);
    expect(await pending(userId)).toEqual([]);
  });

  it('keeps a selection saved while the listing was on its way', async () => {
    const userId = await seedUser({ selected: ['TEAM'] });
    listed.delete('TEAM');
    duringListing = async () => {
      await query('UPDATE space_role_assignments SET confluence_verified_at = NOW() WHERE principal_id = $1', [userId]);
    };
    await runSync(userId);
    expect(await spaces(userId)).toEqual(['TEAM']);
  });

  it('leaves standalone users alone', async () => {
    const userId = await seedUser({ selected: ['TEAM'], enabled: false });
    await query(
      `UPDATE space_role_assignments SET confluence_unverified_since = NOW() - INTERVAL '30 days' WHERE principal_id = $1`,
      [userId],
    );
    listed.clear();
    await syncUser(userId);
    await runScheduledSync();
    expect(await spaces(userId)).toEqual(['TEAM']);
  });
});
