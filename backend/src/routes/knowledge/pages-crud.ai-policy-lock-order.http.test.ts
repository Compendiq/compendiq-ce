/**
 * #2153 — the page routes' purging transactions take `page_embeddings` as
 * their first lock (ACCESS SHARE, the dynamic owner's guard); an ordinary
 * save takes no lock on `page_embeddings` at all. Real Fastify, PostgreSQL
 * and Redis; Confluence is a loopback HTTP server the real client talks to.
 *
 * The #1116 DDL locks `page_embeddings`, then `pages`, ACCESS EXCLUSIVE. The
 * witness plays it one lock at a time (`ai-policy-lock-order.test-helpers.ts`).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { createClient, type RedisClientType } from 'redis';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { query } from '../../core/db/postgres.js';
import { setRedisClient } from '../../core/services/redis-cache.js';
import { _resetAiPolicyActivationForTests, setAiPolicyEnforcementForTest } from '../../core/services/ai-policy-activation.js';
import { encryptPat } from '../../core/utils/crypto.js';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../test-db-helper.js';
import { isRedisAvailable } from '../../test-redis-helper.js';
import {
  derivedState,
  DYNAMIC_FIRST_LOCK,
  embeddingChunks,
  expectFirstLockWitness,
  PURGED,
  runUnderHeldLock,
  seedEmbedding,
} from '../../core/services/ai-policy-lock-order.test-helpers.js';
import { registerOrdinaryPageWriteReconcilers } from '../../domains/confluence/services/ordinary-page-write-reconciler.js';
import { buildKnowledgeTestApp, insertLocalSpace, insertStandalonePage, insertUser } from './pages.test-helpers.js';
import { pagesCrudRoutes } from './pages-crud.js';

const [dbAvailable, redisAvailable] = await Promise.all([isDbAvailable(), isRedisAvailable()]);

const SPACE = 'LOCKS';
const VECTORS_ALONE = 'LOCK TABLE page_embeddings IN ACCESS EXCLUSIVE MODE';
const INDEX_BUILD = 'LOCK TABLE page_embeddings IN SHARE MODE';

type RemotePage = { title: string; version: number; storage: string; labels: string[] };

/** A loopback Confluence Data Center: pages, page updates, creation and labels. */
const confluence = {
  pages: new Map<string, RemotePage>(),
  /** Every mutation Confluence received, in order. */
  mutations: [] as string[],
  /** Runs after a page update was read and before Confluence answers it. */
  onUpdate: null as null | (() => Promise<void>),
  created: 0,
};

function pageJson(id: string, page: RemotePage) {
  return {
    id, type: 'page', status: 'current', title: page.title,
    version: { number: page.version, when: '2026-12-01T00:00:00.000Z', by: { displayName: 'Author' } },
    body: { storage: { value: page.storage, representation: 'storage' } },
    ancestors: [],
    metadata: { labels: { results: page.labels.map((name) => ({ name })) } },
  };
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) as unknown : null;
}

async function serveConfluence(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://confluence.test');
  const send = (status: number, body: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  const body = await readJson(request);
  const labelPath = /^\/rest\/api\/content\/([^/]+)\/label(?:\/([^/]+))?$/.exec(url.pathname);
  if (labelPath) {
    const page = confluence.pages.get(decodeURIComponent(labelPath[1]!));
    if (!page) return send(404, { message: 'No content found' });
    if (request.method === 'GET') return send(200, { results: page.labels.map((name) => ({ name })) });
    if (request.method === 'POST') {
      const names = (body as Array<{ name: string }>).map((label) => label.name);
      confluence.mutations.push(`add ${names.join(',')}`);
      page.labels.push(...names.filter((name) => !page.labels.includes(name)));
      return send(200, { results: page.labels.map((name) => ({ name })) });
    }
    if (request.method === 'DELETE') {
      const name = decodeURIComponent(labelPath[2]!);
      confluence.mutations.push(`remove ${name}`);
      page.labels = page.labels.filter((label) => label !== name);
      response.writeHead(204).end();
      return;
    }
  }
  if (url.pathname === '/rest/api/content' && request.method === 'POST') {
    const created = body as { title: string; body: { storage: { value: string } } };
    confluence.created += 1;
    const id = `created-${confluence.created}`;
    const page = { title: created.title, version: 1, storage: created.body.storage.value, labels: [] };
    confluence.pages.set(id, page);
    confluence.mutations.push(`create ${id}`);
    return send(200, pageJson(id, page));
  }
  const content = /^\/rest\/api\/content\/([^/]+)$/.exec(url.pathname);
  const page = content ? confluence.pages.get(decodeURIComponent(content[1]!)) : undefined;
  if (!content || !page) return send(404, { message: 'No content found' });
  const id = decodeURIComponent(content[1]!);
  if (request.method === 'GET') return send(200, pageJson(id, page));
  if (request.method === 'PUT') {
    const update = body as { title: string; version: { number: number }; body: { storage: { value: string } } };
    confluence.mutations.push(`update ${id}`);
    await confluence.onUpdate?.();
    if (update.version.number !== page.version + 1) return send(409, { message: 'Version must be incremented' });
    page.title = update.title;
    page.storage = update.body.storage.value;
    page.version = update.version.number;
    return send(200, pageJson(id, page));
  }
  send(404, { message: 'Unexpected request' });
}

describe.skipIf(!(dbAvailable && redisAvailable))('page routes: purge lock order (#2153)', () => {
  let app: FastifyInstance;
  let redis: RedisClientType;
  let userId: string;
  let confluenceUrl: string;
  const server = createServer((request, response) => {
    void serveConfluence(request, response).catch(() => response.destroy());
  });

  beforeAll(async () => {
    await setupTestDb();
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    confluenceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    redis = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false, connectTimeout: 1_000 } });
    await redis.connect();
    setRedisClient(redis);
    app = await buildKnowledgeTestApp(() => userId, async (instance) => {
      instance.redis = redis;
      await instance.register(pagesCrudRoutes, { prefix: '/api' });
    });
    registerOrdinaryPageWriteReconcilers();
  });
  beforeEach(async () => {
    await truncateAllTables();
    await redis.flushDb();
    await setAiPolicyEnforcementForTest(true);
    confluence.pages.clear();
    confluence.mutations = [];
    confluence.onUpdate = null;
    userId = await insertUser(`lock-order-${randomUUID()}`);
  });
  afterAll(async () => {
    _resetAiPolicyActivationForTests();
    await app.close();
    if (redis.isOpen) await redis.quit();
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    await teardownTestDb();
  });

  async function standalone(): Promise<number> {
    await insertLocalSpace('LOCAL', userId);
    const pageId = await insertStandalonePage('Local', 'private', userId, 'LOCAL');
    await seedEmbedding(pageId);
    return pageId;
  }

  /** A synced Confluence page the user edits through Confluence; `admin` holds every authority. */
  async function confluencePage(options: { admin?: boolean; labels?: string[] } = {}): Promise<{ pageId: number; confluenceId: string }> {
    if (options.admin ?? true) await query(`UPDATE users SET role = 'admin' WHERE id = $1`, [userId]);
    await query(`INSERT INTO spaces (space_key, space_name, source, last_synced) VALUES ($1, $1, 'confluence', NOW())
                 ON CONFLICT (space_key) DO NOTHING`, [SPACE]);
    const role = await query<{ id: number }>(
      `INSERT INTO roles (name, display_name, permissions) VALUES ('lock-order-editor', 'Editor', ARRAY['read','write','edit'])
       ON CONFLICT (name) DO UPDATE SET permissions = EXCLUDED.permissions RETURNING id`,
    );
    await query(`INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id) VALUES ($1, 'user', $2, $3)`,
      [SPACE, userId, role.rows[0]!.id]);
    await query(`INSERT INTO user_settings (user_id, confluence_url, confluence_pat, confluence_enabled) VALUES ($1, $2, $3, TRUE)`,
      [userId, confluenceUrl, encryptPat('lock-order-pat')]);
    const confluenceId = `cf-${randomUUID()}`;
    const labels = options.labels ?? ['one'];
    const page = await query<{ id: number }>(
      `INSERT INTO pages (confluence_id, source, space_key, title, body_html, body_storage, body_text, version, remote_version,
                          visibility, labels, inherit_perms, last_synced)
       VALUES ($1, 'confluence', $2, 'Synced', '<p>synced</p>', '<p>synced</p>', 'synced', 3, 3, 'shared', $3, TRUE, NOW())
       RETURNING id`,
      [confluenceId, SPACE, labels],
    );
    confluence.pages.set(confluenceId, { title: 'Synced', version: 3, storage: '<p>synced</p>', labels: [...labels] });
    await seedEmbedding(page.rows[0]!.id);
    return { pageId: page.rows[0]!.id, confluenceId };
  }

  const put = (pageId: number, payload: Record<string, unknown>) =>
    app.inject({ method: 'PUT', url: `/api/pages/${pageId}`, payload: { title: 'Edited', bodyHtml: '<p>edited</p>', ...payload } });

  describe('PUT /pages/:id', () => {
    it('a local save requesting none: guard first, then purged', async () => {
      const pageId = await standalone();
      const response = await expectFirstLockWitness(() => put(pageId, { aiPolicy: 'none', expectedRevision: 0 }), DYNAMIC_FIRST_LOCK);
      expect(response.statusCode).toBe(200);
      expect(await derivedState(pageId)).toEqual(PURGED);
    }, 30_000);

    it.each([{}, { aiPolicy: 'all', expectedRevision: 0 }, { aiPolicy: 'local_only', expectedRevision: 0 }])(
      'a local save %j completes while page_embeddings alone is held ACCESS EXCLUSIVE', async (policy) => {
        const pageId = await standalone();
        const run = await runUnderHeldLock(VECTORS_ALONE, () => put(pageId, policy));
        expect(run.blocked).toBe(false);
        expect(run.settledUnderLock).toBe(true);
        expect((await run.outcome).statusCode).toBe(200);
        expect((await query<{ title: string }>('SELECT title FROM pages WHERE id = $1', [pageId])).rows[0]!.title).toBe('Edited');
      }, 30_000);

    it('a Confluence save requesting none: the completion takes the guard first, then purged', async () => {
      const { pageId } = await confluencePage();
      const response = await expectFirstLockWitness(() => put(pageId, { aiPolicy: 'none', expectedRevision: 0 }), DYNAMIC_FIRST_LOCK);
      expect(response.statusCode, response.body).toBe(200);
      expect(await derivedState(pageId)).toEqual(PURGED);
      expect(confluence.mutations.filter((mutation) => mutation.startsWith('update'))).toHaveLength(1);
    }, 30_000);

    it.each([{}, { aiPolicy: 'all', expectedRevision: 0 }])(
      'a Confluence save %j completes while page_embeddings alone is held ACCESS EXCLUSIVE', async (policy) => {
        const { pageId } = await confluencePage();
        const run = await runUnderHeldLock(VECTORS_ALONE, () => put(pageId, policy));
        expect(run.blocked).toBe(false);
        expect(run.settledUnderLock).toBe(true);
        const response = await run.outcome;
        expect(response.statusCode, response.body).toBe(200);
        expect((await query<{ title: string; version: number }>('SELECT title, version FROM pages WHERE id = $1', [pageId])).rows[0])
          .toEqual({ title: 'Edited', version: 4 });
      }, 30_000);

    it('a Confluence save requesting none whose actor lost authority after dispatch settles its content under an index build', async () => {
      const { pageId, confluenceId } = await confluencePage({ admin: false });
      confluence.onUpdate = async () => {
        await query('DELETE FROM space_role_assignments WHERE principal_id = $1', [userId]);
      };
      const run = await runUnderHeldLock(INDEX_BUILD, () => put(pageId, { aiPolicy: 'none', expectedRevision: 0 }));
      expect(run.blocked).toBe(false);
      expect(run.settledUnderLock).toBe(true);
      const response = await run.outcome;
      // The actor can no longer see the page: concealed, nothing about it confirmed.
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'page_not_found', reason: 'page_not_found', message: 'Page not found' });
      const row = await query<{ title: string; version: number; remote_version: number; ai_policy: string }>(
        'SELECT title, version, remote_version, ai_policy FROM pages WHERE id = $1', [pageId],
      );
      expect(row.rows[0]).toEqual({ title: 'Edited', version: 4, remote_version: 4, ai_policy: 'all' });
      expect(await embeddingChunks(pageId)).toBe(1);
      const intents = await query<{ status: string }>(`SELECT status FROM page_write_intents WHERE kind = 'pages.update.confluence'`);
      expect(intents.rows).toEqual([{ status: 'completed' }]);
      expect(confluence.mutations).toEqual([`update ${confluenceId}`]);
    }, 30_000);
  });

  it('POST /pages creating a Confluence page with none: the publication takes the guard first', async () => {
    await confluencePage();
    const response = await expectFirstLockWitness(() => app.inject({
      method: 'POST', url: '/api/pages',
      payload: { title: 'Created', bodyHtml: '<p>created</p>', spaceKey: SPACE, source: 'confluence', aiPolicy: 'none' },
    }), DYNAMIC_FIRST_LOCK);
    expect(response.statusCode, response.body).toBe(200);
    const created = await query<{ id: number }>(`SELECT id FROM pages WHERE confluence_id = 'created-1'`);
    expect(await derivedState(created.rows[0]!.id)).toMatchObject({ ai_policy: 'none', embedding_status: 'policy_blocked', chunks: 0 });
  }, 30_000);

  describe('bulk label routes', () => {
    it('bulk tag of a local page: guard first', async () => {
      const pageId = await standalone();
      const response = await expectFirstLockWitness(() => app.inject({
        method: 'POST', url: '/api/pages/bulk/tag', payload: { ids: [String(pageId)], addTags: ['ordinary'] },
      }), DYNAMIC_FIRST_LOCK);
      expect(response.json()).toMatchObject({ succeeded: 1, failed: 0 });
      expect((await query<{ labels: string[] }>('SELECT labels FROM pages WHERE id = $1', [pageId])).rows[0]!.labels).toContain('ordinary');
    }, 30_000);

    it('bulk tag of a Confluence page: the completion takes the guard first', async () => {
      const { pageId, confluenceId } = await confluencePage();
      const response = await expectFirstLockWitness(() => app.inject({
        method: 'POST', url: '/api/pages/bulk/tag', payload: { ids: [String(pageId)], addTags: ['ordinary'] },
      }), DYNAMIC_FIRST_LOCK);
      expect(response.json()).toMatchObject({ succeeded: 1, failed: 0 });
      expect(confluence.pages.get(confluenceId)!.labels).toContain('ordinary');
    }, 30_000);

    it('bulk replace-tags of a local page: guard first', async () => {
      const pageId = await standalone();
      const response = await expectFirstLockWitness(() => app.inject({
        method: 'POST', url: '/api/pages/bulk/replace-tags', payload: { ids: [String(pageId)], tags: ['replaced'] },
      }), DYNAMIC_FIRST_LOCK);
      expect(response.json()).toMatchObject({ succeeded: 1, failed: 0 });
    }, 30_000);

    it('bulk replace-tags of a Confluence page: the completion takes the guard first', async () => {
      const { pageId, confluenceId } = await confluencePage();
      const response = await expectFirstLockWitness(() => app.inject({
        method: 'POST', url: '/api/pages/bulk/replace-tags', payload: { ids: [String(pageId)], tags: ['replaced'] },
      }), DYNAMIC_FIRST_LOCK);
      expect(response.json()).toMatchObject({ succeeded: 1, failed: 0 });
      expect(confluence.pages.get(confluenceId)!.labels).toContain('replaced');
    }, 30_000);
  });

  it('bulk re-sync publishing an incoming none label: the decision transaction takes the guard first, then purged', async () => {
    const { pageId, confluenceId } = await confluencePage();
    const remote = confluence.pages.get(confluenceId)!;
    Object.assign(remote, { version: 4, storage: '<p>upstream</p>', labels: ['one', 'no-ai'] });
    const response = await expectFirstLockWitness(() => app.inject({
      method: 'POST', url: '/api/pages/bulk/sync', payload: { ids: [String(pageId)] },
    }), DYNAMIC_FIRST_LOCK);
    expect(response.json()).toMatchObject({ succeeded: 1, failed: 0 });
    expect(await derivedState(pageId)).toEqual(PURGED);
  }, 30_000);
});
