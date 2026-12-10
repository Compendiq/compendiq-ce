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
import type * as EnterpriseLoader from '../../core/enterprise/loader.js';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { query } from '../../core/db/postgres.js';
import { PAGE_LIFECYCLE_LOCK_KEY } from '../../core/db/advisory-locks.js';
import { AI_POLICY_LOCK_NAMESPACE, updatePageAiPolicies } from '../../core/services/ai-policy-service.js';
import { reservePolicyLabelSynchronization, type PolicyLabelWrite } from '../../core/services/policy-label-synchronization.js';
import { reconcilePageWriteIntent, withPageWriteTransaction } from '../../core/services/page-write-admission.js';
import { setRedisClient } from '../../core/services/redis-cache.js';
import { _resetAiPolicyActivationForTests, setAiPolicyEnforcementForTest } from '../../core/services/ai-policy-activation.js';
import { encryptPat } from '../../core/utils/crypto.js';
import { insertTestRuntime, isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../test-db-helper.js';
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
import {
  createJournal, creation, debts, evidence, expectLifecycleGranted, frozenCreate, policy, receipt,
  reserveChildId, seedSyncFirst, waiter, withGates, type Parent,
} from './confluence-creation-witness.test-helpers.js';

// Observe the real held-client evidence contract. The sink commits (or rolls back)
// on the publisher's connection, not in a spy after the transaction.
vi.mock('../../core/enterprise/loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof EnterpriseLoader>();
  return { ...actual, getEnterprisePlugin: () => ({
    ...actual.getEnterprisePlugin(),
    persistAiPolicyChange: async (client: PoolClient, payload: unknown) => {
      await client.query('INSERT INTO creation_policy_evidence VALUES ($1::jsonb)', [JSON.stringify(payload)]);
    },
  }) };
});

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
  onCreate: null as null | (() => Promise<void>),
  compactCreateReply: false,
  contentReads: [] as string[],
  labelRequests: [] as string[],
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
    confluence.labelRequests.push(`${request.method} ${decodeURIComponent(labelPath[1]!)}`);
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
    await confluence.onCreate?.();
    return send(200, confluence.compactCreateReply ? { id, title: page.title, version: { number: 1 } } : pageJson(id, page));
  }
  const content = /^\/rest\/api\/content\/([^/]+)$/.exec(url.pathname);
  if (!content) return send(404, { message: 'Unexpected request' });
  const id = decodeURIComponent(content[1]!);
  if (request.method === 'GET') confluence.contentReads.push(id);
  const page = confluence.pages.get(id);
  if (!page) return send(404, { message: 'No content found' });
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
    await query('CREATE TABLE IF NOT EXISTS creation_policy_evidence (payload jsonb NOT NULL)');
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
    confluence.onCreate = null;
    confluence.created = 0;
    confluence.contentReads = [];
    confluence.labelRequests = [];
    confluence.compactCreateReply = false;
    userId = await insertUser(`lock-order-${randomUUID()}`);
  });
  afterAll(async () => {
    _resetAiPolicyActivationForTests();
    await app.close();
    if (redis.isOpen) await redis.quit();
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    await query('DROP TABLE IF EXISTS creation_policy_evidence');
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

  describe('Confluence creation lock witnesses (#2180)', () => {
    type Owner = 'foreground' | 'recovery';
    const post = (parent: Parent | null) => app.inject({
      method: 'POST', url: '/api/pages',
      payload: { source: 'confluence', spaceKey: SPACE, title: creation.title, bodyHtml: creation.storage,
        labels: ['creator'], aiPolicy: 'none', ...(parent && { parentId: String(parent.pageId) }) },
    });

    async function prepare(owner: Owner, parent: Parent | null) {
      if (owner === 'foreground') return async () => {
        const response = await post(parent);
        expect(response.statusCode, response.body).toBe(200);
        return response.json().synchronization;
      };
      confluence.pages.set(creation.raw, { title: creation.title, version: 1, storage: creation.storage, labels: [] });
      const id = await frozenCreate(userId, parent);
      const admin = await insertUser(`recover-${randomUUID()}`);
      await query("UPDATE users SET role='admin' WHERE id=$1", [admin]);
      return async () => {
        await expect(reconcilePageWriteIntent(id, { actorId: admin, reason: 'Verify acknowledged creation' }))
          .resolves.toEqual({ intentId: id, status: 'reconciled_applied' });
        return undefined;
      };
    }

    function expectProvider(owner: Owner, labelRequests: string[] = []) {
      expect(confluence.created).toBe(owner === 'foreground' ? 1 : 0);
      expect(confluence.contentReads).toEqual(owner === 'recovery' ? [creation.raw] : []);
      expect(confluence.labelRequests).toEqual(labelRequests.map(method => `${method} ${creation.raw}`));
    }

    describe.each(['foreground', 'recovery'] as const)('%s publication', (owner) => {
      it.each(['tighten', 'already sufficient'] as const)(
        '%s: locks the lower child before parent/journal, then AI key before the competing setter', async (action) => {
          const child = await reserveChildId();
          const parent = await confluencePage();
          expect(child).toBeLessThan(parent.pageId);
          const tightens = action === 'tighten';
          await seedSyncFirst(child, parent, tightens ? 'all' : 'none');
          const publish = await prepare(owner, parent);
          if (!tightens) {
            // No new restriction is being imposed; fresh-only checks must not run.
            if (owner === 'foreground') confluence.onCreate = () => setAiPolicyEnforcementForTest(false);
            else await setAiPolicyEnforcementForTest(false);
          }
          await withGates(async (gate, pid, track) => {
            for (const key of [PAGE_LIFECYCLE_LOCK_KEY, AI_POLICY_LOCK_NAMESPACE]) {
              await gate.query('SELECT pg_advisory_lock($1,$2)', [key, child]);
            }
            const publishing = track(publish());
            const publisherPid = await waiter(publishing, pid, PAGE_LIFECYCLE_LOCK_KEY, child);
            // These independent transactions must succeed now, not after releasing the child.
            expect((await query('SELECT pg_try_advisory_xact_lock($1,$2) AS free', [PAGE_LIFECYCLE_LOCK_KEY, parent.pageId])).rows)
              .toEqual([{ free: true }]);
            const before = await createJournal(true);
            expect(before).toMatchObject({ page_ids: [parent.pageId], actor_id: userId, status: 'pending',
              claimed: owner === 'recovery', receipt });
            await gate.query('SELECT pg_advisory_unlock($1,$2)', [PAGE_LIFECYCLE_LOCK_KEY, child]);
            expect(await waiter(publishing, pid, AI_POLICY_LOCK_NAMESPACE, child)).toBe(publisherPid);
            await expectLifecycleGranted(publisherPid, child);
            const setter = track(Promise.resolve(app.inject({ method: 'PUT', url: `/api/pages/${child}/ai-policy`,
              payload: { aiPolicy: 'all', expectedRevision: tightens ? 0 : 1 } })));
            await waiter(setter, publisherPid, PAGE_LIFECYCLE_LOCK_KEY, child);
            await gate.query('SELECT pg_advisory_unlock($1,$2)', [AI_POLICY_LOCK_NAMESPACE, child]);
            const [sync, refused] = await Promise.all([publishing, setter]);
            if (owner === 'foreground') expect(sync).toEqual({ status: 'complete', pendingIntentIds: [] });
            expect(refused.statusCode, refused.body).toBe(409);
            expect(refused.json()).toMatchObject({ reason: 'stale_revision', pageIds: [child] });
            expect(await createJournal()).toEqual({ ...before, status: owner === 'foreground' ? 'completed' : 'reconciled_applied' });
          });
          const labels = tightens ? ['walker', 'creator', 'no-ai'] : ['walker', 'no-ai'];
          const revision = tightens ? 1 : 0;
          expect(await policy(child)).toEqual({ ai_policy: 'none', revision, labels });
          expect(await derivedState(child)).toEqual(PURGED);
          expect(await evidence()).toMatchObject(tightens ? [{ type: 'policy_change', actor: { kind: 'user', id: userId },
            changes: [{ pageId: child, oldPolicy: 'all', newPolicy: 'none', oldRevision: 0, newRevision: 1 }] }] : []);
          expect(await debts()).toMatchObject([{ kind: 'pages.create.labels', actor_id: userId, page_ids: [child],
            status: owner === 'foreground' ? 'completed' : 'pending', effect: { policyRevision: String(revision), targetLabels: labels } }]);
          expectProvider(owner, owner === 'foreground' ? ['GET', 'POST', 'GET'] : []);
        }, 30_000);

      it('retains a newer relaxation and its exact deferred debt when the setter wins the root race', async () => {
        await confluencePage();
        const child = await reserveChildId();
        await seedSyncFirst(child, null, 'local_only');
        const publish = await prepare(owner, null);
        const setterActor = await insertUser(`setter-${randomUUID()}`);
        await query("UPDATE users SET role='admin' WHERE id=$1", [setterActor]);
        // TRUNCATE removed this process epoch too. Commit its registration before
        // the race; otherwise the publisher queues on the setter's first INSERT
        // into page_writer_runtimes and never reaches the child's lifecycle.
        await withPageWriteTransaction([], c =>
          c.query('INSERT INTO user_settings(user_id,confluence_enabled) VALUES ($1,true)', [setterActor]));
        await withGates(async (gate, pid, track) => {
          await gate.query('SELECT pg_advisory_lock($1,$2)', [AI_POLICY_LOCK_NAMESPACE, child]);
          // The production setter's committed reservation; its remote delivery is deliberately outstanding.
          let ownerDebt: PolicyLabelWrite | null | undefined;
          const setter = track(updatePageAiPolicies(setterActor, 'all', [{ pageId: child, expectedRevision: 1 }], async c => {
            ownerDebt = await reservePolicyLabelSynchronization(c, setterActor, child);
          }));
          const setterPid = await waiter(setter, pid, AI_POLICY_LOCK_NAMESPACE, child);
          await expectLifecycleGranted(setterPid, child);
          const publishing = track(publish());
          await waiter(publishing, setterPid, PAGE_LIFECYCLE_LOCK_KEY, child);
          const before = await createJournal(true);
          expect(before).toMatchObject({ page_ids: [], receipt, status: 'pending', claimed: owner === 'recovery' });
          await gate.query('SELECT pg_advisory_unlock($1,$2)', [AI_POLICY_LOCK_NAMESPACE, child]);
          expect(await setter).toEqual({ ok: true, rows: [{ pageId: child, policy: 'all', revision: 2 }] });
          const sync = await publishing;
          expect(ownerDebt).toBeTruthy();
          if (owner === 'foreground') expect(sync).toEqual({ status: 'pending', pendingIntentIds: [ownerDebt!.intent.id] });
          expect(await debts()).toMatchObject([{ id: ownerDebt!.intent.id, runtime_id: ownerDebt!.intent.runtimeId,
            actor_id: setterActor, revisions: ownerDebt!.intent.revisions, status: 'pending', remote_terminal_result: null,
            effect: { policyRevision: '2', targetLabels: ['walker', 'all-ai'] } }]);
          expect(await createJournal()).toEqual({ ...before, status: owner === 'foreground' ? 'completed' : 'reconciled_applied' });
        });
        expect(await policy(child)).toEqual({ ai_policy: 'all', revision: 2, labels: ['walker', 'all-ai'] });
        expect(await embeddingChunks(child)).toBe(1);
        expect(await evidence()).toMatchObject([{ type: 'policy_change', actor: { kind: 'user', id: setterActor },
          changes: [{ pageId: child, oldPolicy: 'local_only', newPolicy: 'all', oldRevision: 1, newRevision: 2 }] }]);
        expectProvider(owner);
      }, 30_000);

      it('an exact no-op needs no current creation permission and preserves the generated-label owner', async () => {
        await confluencePage({ admin: false });
        const child = await reserveChildId();
        await seedSyncFirst(child, null, 'none');
        const generator = await insertUser(`generator-${randomUUID()}`);
        const runtime = await insertTestRuntime({ fenced: true });
        await query(`INSERT INTO page_write_intents(id,runtime_id,kind,actor_id,page_ids,revisions,recovery_mode,
            effect,effect_started_at,remote_effect_started_at,remote_effects_completed_at,remote_terminal_result)
          SELECT gen_random_uuid(),$1,'page.labels',$2,ARRAY[id],
            jsonb_build_object(id::text,jsonb_build_object('contentRevision',content_revision::text,'lifecycleRevision',lifecycle_revision::text)),
            'remote_terminal_only',$4,now(),now(),now(),'{"accepted":true}'::jsonb FROM pages WHERE id=$3`,
        [runtime, generator, child, JSON.stringify({ effectClass: 'remote', pageId: child, confluenceId: creation.raw,
          priorLabels: ['walker','no-ai'], targetLabels: ['walker','generated','no-ai'],
          autoTagStage: { usecase: 'auto_tag', userId: generator, model: 'test-model' } })]);
        const before = await debts();
        expect(before).toMatchObject([{ kind: 'page.labels', status: 'pending', runtime_id: runtime, actor_id: generator }]);
        const publish = await prepare(owner, null);
        const revoke = async () => { await query(`UPDATE roles SET permissions=ARRAY['read'] WHERE name='lock-order-editor'`); };
        if (owner === 'foreground') confluence.onCreate = revoke;
        else await revoke();
        const sync = await publish();
        if (owner === 'foreground') expect(sync).toEqual({ status: 'pending', pendingIntentIds: [before[0]!.id] });
        expect(await debts()).toEqual(before);
        expect(await evidence()).toEqual([]);
        expect(await policy(child)).toEqual({ ai_policy: 'none', revision: 0, labels: ['walker', 'no-ai'] });
        expect(await createJournal()).toMatchObject({ receipt, status: owner === 'foreground' ? 'completed' : 'reconciled_applied' });
        expectProvider(owner);
      });

      it.each(['commit', 'rollback'] as const)('policy, evidence, purge and label debt share the settlement %s', async outcome => {
        await confluencePage();
        const child = await reserveChildId();
        await seedSyncFirst(child, null);
        const publish = await prepare(owner, null);
        const settlementKey = 2_180_170;
        await query(`CREATE FUNCTION witness_creation_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM pg_advisory_xact_lock(${settlementKey}, ${child});
            ${outcome === 'rollback' ? "RAISE EXCEPTION 'settlement refused by test' USING CONSTRAINT='fail_creation_settlement';" : ''}
            RETURN NEW;
          END $$`);
        try {
          await query(`CREATE TRIGGER fail_creation_settlement BEFORE UPDATE ON page_write_intents FOR EACH ROW
            WHEN (NEW.kind='pages.create.confluence' AND NEW.status IN ('completed','reconciled_applied'))
            EXECUTE FUNCTION witness_creation_settlement()`);
          await withGates(async (gate, pid, track) => {
            await gate.query('SELECT pg_advisory_lock($1,$2)', [settlementKey, child]);
            const run = track((async () => {
              if (outcome === 'commit') await publish();
              else if (owner === 'recovery') {
                const journal = await createJournal();
                await expect(reconcilePageWriteIntent(journal.id, { actorId: userId, reason: 'Recover into refused settlement' }))
                  .rejects.toMatchObject({ code: 'P0001', constraint: 'fail_creation_settlement' });
              } else {
                const response = await post(null);
                expect(response.statusCode, response.body).toBe(500);
              }
            })());
            await waiter(run, pid, settlementKey, child);
            expect(await createJournal()).toMatchObject({ status: 'pending', actor_id: userId, receipt });
            expect(await evidence()).toEqual([]);
            expect(await debts()).toEqual([]);
            expect(await embeddingChunks(child)).toBe(1);
            expect(await policy(child)).toEqual({ ai_policy: 'all', revision: 0, labels: ['walker', 'all-ai'] });
            await gate.query('SELECT pg_advisory_unlock($1,$2)', [settlementKey, child]);
            await run;
          });
        } finally {
          await query('DROP FUNCTION witness_creation_settlement() CASCADE');
        }
        if (outcome === 'commit') {
          expect(await createJournal()).toMatchObject({ status: owner === 'foreground' ? 'completed' : 'reconciled_applied', receipt });
          expect(await policy(child)).toEqual({ ai_policy: 'none', revision: 1, labels: ['walker', 'creator', 'no-ai'] });
          expect(await derivedState(child)).toEqual(PURGED);
          expect(await debts()).toMatchObject([{ actor_id: userId, kind: 'pages.create.labels', page_ids: [child],
            effect: { targetLabels: ['walker', 'creator', 'no-ai'], policyRevision: '1' } }]);
          expect(await evidence()).toMatchObject([{ actor: { kind: 'user', id: userId },
            changes: [{ pageId: child, oldPolicy: 'all', newPolicy: 'none', oldRevision: 0, newRevision: 1 }] }]);
          expectProvider(owner, owner === 'foreground' ? ['GET', 'POST', 'GET'] : []);
          return;
        }
        expect(await createJournal()).toMatchObject({ status: 'pending', actor_id: userId, receipt });
        expect(await policy(child)).toEqual({ ai_policy: 'all', revision: 0, labels: ['walker', 'all-ai'] });
        expect(await derivedState(child)).toEqual({ ai_policy: 'all', embedding_status: 'embedded', avg: true, chunks: 1 });
        expect(await evidence()).toEqual([]);
        expect(await debts()).toEqual([]);
        expectProvider(owner);
      });
    });

    it.each(['rollout closed', 'edit permission revoked'] as const)('fresh foreground refusal after POST: %s', async (why) => {
      await confluencePage({ admin: false });
      confluence.onCreate = why === 'rollout closed' ? () => setAiPolicyEnforcementForTest(false) : async () => {
        await query(`UPDATE roles SET permissions=ARRAY['read'] WHERE name='lock-order-editor'`);
      };
      const result = await post(null);
      expect(result.statusCode, result.body).toBe(why === 'rollout closed' ? 409 : 403);
      expect(result.json().error).toBe(why === 'rollout closed' ? 'ai_policy_enforcement_unavailable' : 'ai_policy_denied');
      expect(await createJournal()).toMatchObject({ status: 'pending', receipt });
      expect((await query('SELECT id FROM pages WHERE confluence_id=$1', [creation.raw])).rows).toEqual([]);
      expect(await evidence()).toEqual([]);
      expect(await debts()).toEqual([]);
      expectProvider('foreground');
    });

    it.each([
      { confluenceId: 'different-key', observedConfluenceId: 'different-key' }, { accepted: false },
      { expectedVersion: 2, version: 2 }, { expectedVersion: null }, { version: 2 },
      { observedConfluenceId: 'different-key' }, { titleSha256: '0'.repeat(64) }, { storageSha256: '0'.repeat(64) },
    ])('refuses contradictory durable foreground evidence: %j', async change => {
      await confluencePage();
      const child = await reserveChildId();
      await seedSyncFirst(child, null);
      await withGates(async (gate, pid, track) => {
        await gate.query('SELECT pg_advisory_lock($1,$2)', [PAGE_LIFECYCLE_LOCK_KEY, child]);
        const posting = track(Promise.resolve(post(null)));
        await waiter(posting, pid, PAGE_LIFECYCLE_LOCK_KEY, child);
        const journal = await createJournal(true);
        expect(journal).toMatchObject({ status: 'pending', receipt });
        const other = { ...receipt, ...change };
        await query('UPDATE page_write_intents SET remote_terminal_result=$2 WHERE id=$1', [journal.id, JSON.stringify(other)]);
        await gate.query('SELECT pg_advisory_unlock($1,$2)', [PAGE_LIFECYCLE_LOCK_KEY, child]);
        const refused = await posting;
        expect(refused.statusCode, refused.body).toBe(409);
        expect(refused.json()).toMatchObject({ reason: 'intent_terminal_evidence_mismatch' });
        expect(await createJournal()).toEqual({ ...journal, receipt: other });
      });
      expect(await policy(child)).toEqual({ ai_policy: 'all', revision: 0, labels: ['walker', 'all-ai'] });
      expect(await embeddingChunks(child)).toBe(1);
      expect(await debts()).toEqual([]);
      expect(await evidence()).toEqual([]);
      expectProvider('foreground');
    });

    it('publishes an honest compact POST receipt without inventing a storage observation or reading the page', async () => {
      await confluencePage();
      confluence.compactCreateReply = true;
      const result = await post(null);
      expect(result.statusCode, result.body).toBe(200);
      expect((await createJournal()).receipt).toEqual({
        accepted: true, confluenceId: creation.raw, observedConfluenceId: creation.raw,
        expectedVersion: 1, version: 1, titleSha256: receipt.titleSha256,
      });
      expect((await query('SELECT body_storage, ai_policy FROM pages WHERE confluence_id=$1', [creation.raw])).rows)
        .toEqual([{ body_storage: creation.storage, ai_policy: 'none' }]);
      expectProvider('foreground', ['GET', 'POST', 'GET']);
    });

    it.each(['bytes', 'source', 'parent', 'receipt', 'unknown'] as const)('recovery refuses a conflicting %s without publication', async fault => {
      const parent = await confluencePage();
      const child = await reserveChildId();
      await seedSyncFirst(child, parent);
      if (fault === 'bytes') await query("UPDATE pages SET body_html='<p>different</p>' WHERE id=$1", [child]);
      if (fault === 'source') await query("UPDATE pages SET source='standalone' WHERE id=$1", [child]);
      if (fault === 'parent') await query('UPDATE pages SET parent_id=NULL WHERE id=$1', [child]);
      confluence.pages.set(creation.raw, { version: 1, title: creation.title, storage: creation.storage, labels: [] });
      const terminal = fault === 'receipt' ? { ...receipt, observedConfluenceId: 'other' } : fault === 'unknown' ? null : receipt;
      const id = await frozenCreate(userId, parent, terminal);
      await expect(reconcilePageWriteIntent(id, { actorId: userId, reason: 'Do not settle without matching evidence' }))
        .rejects.toMatchObject({ statusCode: 409, reason: fault === 'unknown' ? 'intent_outcome_unrecoverable'
          : fault === 'receipt' ? 'intent_terminal_result_invalid' : 'intent_local_identity_changed' });
      expect(await createJournal()).toMatchObject({ id, status: 'pending', receipt: terminal });
      expect(await policy(child)).toEqual({ ai_policy: 'all', revision: 0, labels: ['walker', 'all-ai'] });
      expect(await embeddingChunks(child)).toBe(1);
      expect(await debts()).toEqual([]);
      expect(await evidence()).toEqual([]);
      expect(confluence.created).toBe(0);
      expect(confluence.contentReads).toEqual(fault === 'receipt' || fault === 'unknown' ? [] : [creation.raw]);
      expect(confluence.labelRequests).toEqual([]);
    });
  });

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
