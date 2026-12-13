import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type RedisClientType } from 'redis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { Doc, encodeStateAsUpdate } from 'yjs';
import {
  isDbAvailable,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
  waitForDatabaseCondition,
} from '../../test-db-helper.js';
import { isRedisAvailable } from '../../test-redis-helper.js';
import { getPool, query } from '../../core/db/postgres.js';
import { setRedisClient } from '../../core/services/redis-cache.js';
import { STORAGE_DERIVATION_BASE_CORPUS } from '../../core/services/__fixtures__/storage-derivation-base-corpus.js';
import { setPageBaselineReadinessProvider } from '../../core/services/page-baseline-governance.js';
import {
  freezePage,
  previewPageBaseline,
  setPageBaselineCreationEnabled,
} from '../../core/services/page-baseline-service.js';
import { lockPageLifecycle } from '../../core/services/page-write-admission.js';
import { encryptPat } from '../../core/utils/crypto.js';
import { oracleUrlLinks } from '../../core/services/__fixtures__/storage-oracle.js';
import { htmlToText } from '../../core/services/content-converter.js';
import { LEGACY_CARRIER_FIXTURES } from '../../core/services/__fixtures__/confluence-carrier-legacy.js';
import {
  buildKnowledgeTestApp,
  insertLocalSpace,
  insertStandalonePage,
  insertUser,
} from './pages.test-helpers.js';

const [dbAvailable, redisAvailable] = await Promise.all([isDbAvailable(), isRedisAvailable()]);

type ConfluencePayload = {
  title: string;
  version: { number: number };
  body: { storage: { value: string } };
};

type ConfluenceRequest = { url: string; body: ConfluencePayload };

let app: FastifyInstance;
let redis: RedisClientType;
let confluence: Server;
let confluenceBaseUrl: string;
let currentUserId: string;
let ownerId: string;
let otherUserId: string;
let attachmentsDir: string;
let originalAttachmentsDir: string | undefined;
let confluenceRequests: ConfluenceRequest[] = [];
let remoteVersion = 4;
let strictProviderVersion: number | null = null;
let compactPutReply = false;
let readbackCount = 0;
let publishedPage: (ConfluencePayload & { id: string }) | null = null;

async function readRequestBody(request: IncomingMessage): Promise<ConfluencePayload> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as ConfluencePayload;
}
async function waitForBlockedLifecycleLock(minimumWaiters = 1): Promise<void> {
  const reachedBarrier = await waitForDatabaseCondition(async () => {
    const waiting = await query<{ waiting: number }>(
      `SELECT COUNT(*)::int AS waiting
         FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND wait_event = 'advisory'
          AND query LIKE '%pg_advisory_xact_lock%'`,
    );
    return (waiting.rows[0]?.waiting ?? 0) >= minimumWaiters;
  });
  if (!reachedBarrier) {
    throw new Error('stale draft writer did not reach the lifecycle lock barrier');
  }
}



async function seedStandalone(opts: {
  owner?: string;
  visibility?: 'private' | 'shared';
  title?: string;
  bodyHtml?: string;
  version?: number;
  draftHtml?: string | null;
} = {}): Promise<number> {
  const owner = opts.owner ?? ownerId;
  const pageId = await insertStandalonePage(
    opts.title ?? 'Article',
    opts.visibility ?? 'private',
    owner,
    'LOCAL',
  );
  const bodyHtml = opts.bodyHtml ?? '<p>live content</p>';
  await query(
    `UPDATE pages SET body_html = $2, body_text = 'live content', version = $3,
                      draft_body_html = $4,
                      draft_body_text = CASE WHEN $4::text IS NULL THEN NULL ELSE 'draft content' END,
                      draft_updated_at = CASE WHEN $4::text IS NULL THEN NULL ELSE NOW() END,
                      draft_updated_by = CASE WHEN $4::text IS NULL THEN NULL ELSE $5::uuid END
      WHERE id = $1`,
    [pageId, bodyHtml, opts.version ?? 3, opts.draftHtml ?? null, owner],
  );
  return pageId;
}

async function seedConfluencePage(spaceKey = 'OPS', grant = true): Promise<number> {
  await query(
    `INSERT INTO spaces (space_key, space_name, source, last_synced)
     VALUES ($1, $1, 'confluence', NOW())`,
    [spaceKey],
  );
  if (grant) {
    await query(
      `WITH editor_role AS (
         INSERT INTO roles (name, display_name, permissions)
         VALUES ('draft-editor', 'Draft editor', ARRAY['read', 'write'])
         ON CONFLICT (name) DO UPDATE SET permissions = EXCLUDED.permissions
         RETURNING id
       )
       INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id)
       SELECT $2, 'user', $1, id FROM editor_role`,
      [currentUserId, spaceKey],
    );
  }
  const page = await query<{ id: number }>(
    `INSERT INTO pages
       (confluence_id, source, space_key, title, body_html, body_storage, body_text,
        version, visibility, draft_body_html, draft_body_text, draft_updated_at, draft_updated_by)
     VALUES ('conf-123', 'confluence', $1, 'Confluence Article', '<p>live</p>',
             '<p>live storage</p>', 'live', 3, 'shared', '<p>draft</p>', 'draft', NOW(), $2)
     RETURNING id`,
    [spaceKey, currentUserId],
  );
  await query(
    `INSERT INTO user_settings (user_id, confluence_url, confluence_pat, confluence_enabled)
     VALUES ($1, $2, $3, TRUE)`,
    [currentUserId, confluenceBaseUrl, encryptPat('draft-http-test-pat')],
  );
  return page.rows[0]!.id;
}

async function freeze(pageId: number, actorId: string): Promise<void> {
  setPageBaselineReadinessProvider(async () => ({ ready: true, blockers: [] }));
  const admin = await insertUser(`draft-admin-${randomUUID()}`);
  await query("UPDATE users SET role = 'admin' WHERE id = $1", [admin]);
  await query(
    `INSERT INTO user_settings (user_id, confluence_enabled)
     VALUES ($1, FALSE), ($2, FALSE)
     ON CONFLICT (user_id) DO UPDATE SET confluence_enabled = FALSE`,
    [admin, actorId],
  );
  await setPageBaselineCreationEnabled(admin, true);
  const prepared = await previewPageBaseline(pageId, actorId);
  await freezePage({
    pageId,
    actorId,
    reason: 'Approved draft fixture',
    expectedContentRevision: prepared.contentRevision,
    expectedManifestDigest: prepared.manifestDigest,
    reportedSignatories: [],
  });
}

type StoredPage = {
  title: string;
  body_html: string;
  body_text: string;
  body_storage: string | null;
  version: number;
  draft_body_html: string | null;
  draft_body_text: string | null;
  draft_body_storage: string | null;
  draft_updated_at: Date | null;
  draft_updated_by: string | null;
  embedding_dirty: boolean;
  image_analysis_dirty: boolean;
  local_modified_by: string | null;
  content_revision: string;
};

async function storedPage(pageId: number): Promise<StoredPage> {
  const result = await query<StoredPage>(
    `SELECT title, body_html, body_text, body_storage, version,
            draft_body_html, draft_body_text, draft_body_storage,
            draft_updated_at, draft_updated_by, embedding_dirty,
            image_analysis_dirty, local_modified_by,
            content_revision::text AS content_revision
       FROM pages WHERE id = $1`,
    [pageId],
  );
  return result.rows[0]!;
}

describe.skipIf(!dbAvailable || !redisAvailable)('Draft-while-published routes — real PostgreSQL and Redis', () => {
  beforeAll(async () => {
    await setupTestDb();
    originalAttachmentsDir = process.env.ATTACHMENTS_DIR;
    attachmentsDir = await mkdtemp(join(tmpdir(), 'pages-draft-real-'));
    process.env.ATTACHMENTS_DIR = attachmentsDir;

    confluence = createServer(async (request, response) => {
      if (request.method === 'GET' && request.url?.startsWith('/rest/api/content/conf-123?')) {
        readbackCount += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(publishedPage));
        return;
      }
      if (request.method !== 'PUT' || request.url !== '/rest/api/content/conf-123') {
        response.writeHead(404).end();
        return;
      }
      const body = await readRequestBody(request);
      confluenceRequests.push({ url: request.url, body });
      if (strictProviderVersion !== null && body.version.number !== strictProviderVersion + 1) {
        response.writeHead(409).end(JSON.stringify({ message: 'Confluence requires its next version' }));
        return;
      }
      publishedPage = {
        id: 'conf-123',
        title: body.title,
        version: { number: remoteVersion },
        body: { storage: { value: body.body.storage.value } },
      };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(compactPutReply
        ? { id: publishedPage.id, version: publishedPage.version }
        : publishedPage));
    });
    await new Promise<void>((resolve) => confluence.listen(0, '127.0.0.1', resolve));
    confluenceBaseUrl = `http://127.0.0.1:${(confluence.address() as AddressInfo).port}`;

    redis = createClient({
      url: process.env.REDIS_URL,
      socket: { reconnectStrategy: false, connectTimeout: 1_000 },
    });
    await redis.connect();
    setRedisClient(redis);
    app = await buildKnowledgeTestApp(() => currentUserId, async (instance) => {
      instance.redis = redis;
      // The route graph reads attachment configuration at module load; install
      // the suite sandbox before loading it.
      const { pagesCrudRoutes } = await import('./pages-crud.js');
      await instance.register(pagesCrudRoutes, { prefix: '/api' });
    });
  });

  afterAll(async () => {
    await app.close();
    setPageBaselineReadinessProvider(null);
    if (redis.isOpen) await redis.quit();
    await new Promise<void>((resolve, reject) => confluence.close((error) => error ? reject(error) : resolve()));
    await teardownTestDb();
    await rm(attachmentsDir, { recursive: true, force: true });
    if (originalAttachmentsDir === undefined) delete process.env.ATTACHMENTS_DIR;
    else process.env.ATTACHMENTS_DIR = originalAttachmentsDir;
  });

  beforeEach(async () => {
    await truncateAllTables();
    await redis.flushDb();
    confluenceRequests = [];
    remoteVersion = 4;
    strictProviderVersion = null;
    compactPutReply = false;
    readbackCount = 0;
    publishedPage = null;
    ownerId = await insertUser(`draft-owner-${randomUUID()}`);
    otherUserId = await insertUser(`draft-other-${randomUUID()}`);
    currentUserId = ownerId;
    await insertLocalSpace('LOCAL', ownerId);
  });

  describe('save and read', () => {
    it('stores a draft without changing the published content or version', async () => {
      const pageId = await seedStandalone();
      const response = await app.inject({
        method: 'PUT',
        url: `/api/pages/${pageId}/draft`,
        payload: { title: 'Article', bodyHtml: '<p>new <strong>draft</strong></p>' },
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ id: pageId, hasDraft: true });
      expect(await storedPage(pageId)).toMatchObject({
        body_html: '<p>live content</p>',
        body_text: 'live content',
        version: 3,
        draft_body_html: '<p>new <strong>draft</strong></p>',
        draft_body_text: 'new draft',
        draft_updated_by: ownerId,
      });
    });

    it('allows a non-owner to save and read a draft on a shared standalone page', async () => {
      const pageId = await seedStandalone({ visibility: 'shared' });
      currentUserId = otherUserId;
      const saved = await app.inject({
        method: 'PUT',
        url: `/api/pages/${pageId}/draft`,
        payload: { title: 'Article', bodyHtml: '<p>shared draft</p>' },
      });
      expect(saved.statusCode, saved.body).toBe(200);

      const read = await app.inject({ method: 'GET', url: `/api/pages/${pageId}/draft` });
      expect(read.statusCode, read.body).toBe(200);
      expect(read.json()).toMatchObject({
        id: pageId,
        bodyHtml: '<p>shared draft</p>',
        bodyText: 'shared draft',
        updatedBy: otherUserId,
      });
    });

    it('does not expose or overwrite another user’s private draft', async () => {
      const pageId = await seedStandalone({ draftHtml: '<p>secret draft</p>' });
      currentUserId = otherUserId;

      const read = await app.inject({ method: 'GET', url: `/api/pages/${pageId}/draft` });
      expect(read.statusCode).toBe(404);
      const save = await app.inject({
        method: 'PUT',
        url: `/api/pages/${pageId}/draft`,
        payload: { title: 'Article', bodyHtml: '<p>intruder</p>' },
      });
      expect(save.statusCode).toBe(403);
      expect(await storedPage(pageId)).toMatchObject({ draft_body_html: '<p>secret draft</p>' });
    });

    it('returns 404 for missing pages and pages without drafts', async () => {
      const pageId = await seedStandalone();
      expect((await app.inject({ method: 'GET', url: `/api/pages/${pageId}/draft` })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/api/pages/2147483647/draft' })).statusCode).toBe(404);
    });

    it('validates the save payload before persistence', async () => {
      const pageId = await seedStandalone();
      const response = await app.inject({
        method: 'PUT',
        url: `/api/pages/${pageId}/draft`,
        payload: { bodyHtml: '<p>missing title</p>' },
      });
      expect(response.statusCode).toBe(400);
      expect((await storedPage(pageId)).draft_body_html).toBeNull();
    });
  });

  describe('publish', () => {
    it('snapshots the live version, promotes the draft atomically, clears it, and re-queues indexing', async () => {
      const pageId = await seedStandalone({ draftHtml: '<p>draft content</p>' });
      await query('UPDATE pages SET embedding_dirty = FALSE, image_analysis_dirty = FALSE WHERE id = $1', [pageId]);

      const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ id: pageId, version: 4, published: true });
      expect(await storedPage(pageId)).toMatchObject({
        body_html: '<p>draft content</p>',
        body_text: 'draft content',
        version: 4,
        draft_body_html: null,
        draft_body_text: null,
        draft_body_storage: null,
        draft_updated_at: null,
        draft_updated_by: null,
        embedding_dirty: true,
        image_analysis_dirty: true,
        local_modified_by: ownerId,
      });
      const history = await query<{ version_number: number; body_html: string }>(
        'SELECT version_number, body_html FROM page_versions WHERE page_id = $1',
        [pageId],
      );
      expect(history.rows).toEqual([{ version_number: 3, body_html: '<p>live content</p>' }]);
    });
    it('refreshes another reader’s cached list after publishing a shared draft', async () => {
      const pageId = await seedStandalone({ visibility: 'shared', draftHtml: '<p>shared draft</p>' });
      await query('UPDATE pages SET embedding_dirty = FALSE WHERE id = $1', [pageId]);
      currentUserId = otherUserId;
      const before = await app.inject({ method: 'GET', url: '/api/pages' });
      const beforeItem = before.json<{
        items: Array<{ id: string; embeddingDirty: boolean }>;
      }>().items.find((item) => item.id === String(pageId));
      expect(beforeItem?.embeddingDirty).toBe(false);

      currentUserId = ownerId;
      const published = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });
      expect(published.statusCode, published.body).toBe(200);

      currentUserId = otherUserId;
      const after = await app.inject({ method: 'GET', url: '/api/pages' });
      const afterItem = after.json<{
        items: Array<{ id: string; embeddingDirty: boolean }>;
      }>().items.find((item) => item.id === String(pageId));
      expect(afterItem?.embeddingDirty).toBe(true);
    });


    it('returns 400 when no draft exists and 403 for a private non-owner without changing live content', async () => {
      const noDraft = await seedStandalone();
      expect((await app.inject({ method: 'POST', url: `/api/pages/${noDraft}/draft/publish` })).statusCode).toBe(400);

      const privatePage = await seedStandalone({ draftHtml: '<p>private draft</p>' });
      currentUserId = otherUserId;
      const denied = await app.inject({ method: 'POST', url: `/api/pages/${privatePage}/draft/publish` });
      expect(denied.statusCode).toBe(403);
      expect(await storedPage(privatePage)).toMatchObject({
        body_html: '<p>live content</p>', version: 3, draft_body_html: '<p>private draft</p>',
      });
    });

    it.each([false, true])('publishes a draft with divergent counters: %s', async (diverged) => {
      const pageId = await seedConfluencePage();

      const localVersion = diverged ? 6 : 3;
      const providerVersion = diverged ? 5 : 3;
      remoteVersion = providerVersion + 1;
      strictProviderVersion = providerVersion;
      await query('UPDATE pages SET version = $2, remote_version = $3 WHERE id = $1', [pageId, localVersion, providerVersion]);
      const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ id: pageId, version: localVersion + 1, published: true });
      expect(confluenceRequests).toHaveLength(1);
      expect(confluenceRequests[0]!.body).toMatchObject({
        title: 'Confluence Article',
        version: { number: providerVersion + 1 },
      });
      expect(confluenceRequests[0]!.body.body.storage.value).toContain('draft');
      expect(await storedPage(pageId)).toMatchObject({
        body_html: '<p>draft</p>',
        body_storage: expect.stringContaining('draft'),
        version: localVersion + 1,
        draft_body_html: null,
        local_modified_by: null,
      });
      expect((await query('SELECT remote_version FROM pages WHERE id = $1', [pageId])).rows)
        .toEqual([{ remote_version: providerVersion + 1 }]);
      expect((await query('SELECT source, version_number FROM page_versions WHERE page_id = $1', [pageId])).rows)
        .toEqual([{ source: diverged ? 'local' : 'confluence', version_number: localVersion }]);
      expect((await query('SELECT status FROM page_write_intents WHERE page_ids = ARRAY[$1]::int[]', [pageId])).rows)
        .toEqual([{ status: 'completed' }]);
    });

    it('blocks provider draft publication while manual review is pending without consuming the draft', async () => {
      const pageId = await seedConfluencePage();
      await query('UPDATE pages SET conflict_pending = TRUE WHERE id = $1', [pageId]);
      const before = await storedPage(pageId);
      const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toMatchObject({ reason: 'sync_conflict_pending' });
      expect(await storedPage(pageId)).toEqual(before);
      expect(confluenceRequests).toEqual([]);
      expect((await query(
        'SELECT id FROM page_write_intents WHERE page_ids = ARRAY[$1]::int[] AND status = $2', [pageId, 'pending'],
      )).rows).toEqual([]);
    });

    it('publishes a Confluence draft\'s tasks with the ids Confluence has, and the live body keeps them (#1751)', async () => {
      const pageId = await seedConfluencePage();
      await query('UPDATE pages SET body_storage = $2, draft_body_html = $3 WHERE id = $1', [
        pageId,
        '<p>live storage</p><ac:task-list><ac:task><ac:task-id>7</ac:task-id>'
        + '<ac:task-status>incomplete</ac:task-status><ac:task-body>Ship it</ac:task-body></ac:task></ac:task-list>',
        '<p>draft</p><ul data-type="taskList">'
        + '<li data-checked="false" data-type="taskItem"><label><input type="checkbox"><span></span></label>'
        + '<div><p>Ship it</p></div></li>'
        + '<li data-checked="false" data-type="taskItem"><label><input type="checkbox"><span></span></label>'
        + '<div><p>New task</p></div></li></ul>',
      ]);

      const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });

      expect(response.statusCode, response.body).toBe(200);
      const sent = confluenceRequests[0]!.body.body.storage.value;
      expect([...sent.matchAll(/<ac:task-id>([^<]*)<\/ac:task-id>/g)].map((match) => match[1])).toEqual(['7', '8']);
      // TaskItem's checkbox markup stays in the editor: the task bodies are the content.
      expect(sent).not.toMatch(/<input|<label/);
      // Publication keeps the draft's HTML as the live body: with the ids it was published with.
      const stored = await storedPage(pageId);
      expect([...stored.body_html.matchAll(/data-task-id="([^"]*)"/g)].map((match) => match[1])).toEqual(['7', '8']);
    });

    describe('carriers of a page synced before v0.10.0 (#1953)', () => {
      const LEGACY = LEGACY_CARRIER_FIXTURES.attachmentOwnedLabelInText;
      const DRAFT = LEGACY.legacyHtml.replace('<p>See a.pdf.</p>', '<p>See the file.</p>');

      async function seedLegacyDraft(): Promise<number> {
        const pageId = await seedConfluencePage();
        await query(
          `UPDATE pages SET body_storage = $2, body_html = $3, draft_body_html = $4, draft_body_text = $5 WHERE id = $1`,
          [pageId, LEGACY.storage, LEGACY.legacyHtml, DRAFT, 'File Other here See the file.'],
        );
        return pageId;
      }

      it('publishes a recovered page-owned attachment link with its changed label from one derivation; the live body and text agree', async () => {
        const pageId = await seedLegacyDraft();

        const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });

        expect(response.statusCode, response.body).toBe(200);
        const sent = confluenceRequests[0]!.body.body.storage.value;
        expect(sent).toBe('<p>File <ac:link><ri:attachment ri:filename="a.pdf"><ri:page ri:content-title="Other"></ri:page>'
          + '</ri:attachment></ac:link> here</p><p>See the file.</p>');
        const stored = await storedPage(pageId);
        expect(stored.body_html).toBe('<p>File <a href="#confluence-attachment:a.pdf?page.ri:content-title=Other" data-confluence-link="attachment">'
          + 'a.pdf</a> here</p><p>See the file.</p>');
        expect(stored.body_text).toBe(htmlToText(stored.body_html));
        expect(stored.body_text).toContain('a.pdf');
        expect(stored.draft_body_html).toBeNull();
      });

      it('keeps draft_body_text when nothing was recovered', async () => {
        const pageId = await seedLegacyDraft();
        await query('UPDATE pages SET local_modified_at = NOW() WHERE id = $1', [pageId]);

        const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });

        expect(response.statusCode, response.body).toBe(200);
        expect(confluenceRequests[0]!.body.body.storage.value).toContain('<ri:page ri:content-title="Other"></ri:page></ac:link>');
        expect(await storedPage(pageId)).toMatchObject({ body_html: DRAFT, body_text: 'File Other here See the file.' });
      });

      it('Y7: prepare → seed → reserve leaves the draft a draft and the new lineage in place', async () => {
        const pageId = await seedLegacyDraft();
        const before = await storedPage(pageId);
        const blocker = await getPool().connect();
        try {
          await blocker.query('BEGIN');
          await lockPageLifecycle(blocker, [pageId]);
          const pending = app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });
          await waitForBlockedLifecycleLock();
          await blocker.query(
            `INSERT INTO page_collaborative_docs (page_id, doc_state, state_vector, version, updated_at)
             VALUES ($1, $2, $3, 1, NOW())`,
            [pageId, Buffer.from(encodeStateAsUpdate(new Doc())), Buffer.from([0])],
          );
          await blocker.query('COMMIT');
          const response = await pending;
          expect(response.statusCode, response.body).toBe(409);
          expect(response.json()).toMatchObject({ reason: 'stale_content_revision' });
        } finally {
          await blocker.query('ROLLBACK').catch(() => undefined);
          blocker.release();
        }
        expect(confluenceRequests).toEqual([]);
        expect(await storedPage(pageId)).toEqual(before);
        expect((await query('SELECT 1 FROM page_collaborative_docs WHERE page_id = $1', [pageId])).rowCount).toBe(1);
        expect((await query('SELECT 1 FROM page_write_intents WHERE page_ids = ARRAY[$1]::integer[]', [pageId])).rowCount).toBe(0);
      });
    });

    describe('ri:url links of a published draft (#1955)', () => {
      const STORED_LINK = '<ac:link><ri:url ri:value="/docs/guide" />'
        + '<ac:plain-text-link-body><![CDATA[the guide]]></ac:plain-text-link-body></ac:link>';
      const STORAGE = `<p>See ${STORED_LINK} first.</p>`;
      const CARRIER = '<a href="#confluence-url:%2Fdocs%2Fguide?body=plain">the guide</a>';

      it('publishes the stored link and writes a link the stored page does not hold as its text', async () => {
        const pageId = await seedConfluencePage();
        const draft = `<p>See ${CARRIER} first.</p><p>New <a href="#confluence-url:javascript%3Aalert%281%29?body=plain">click me</a>.</p>`;
        await query('UPDATE pages SET body_storage = $2, draft_body_html = $3 WHERE id = $1', [pageId, STORAGE, draft]);

        const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });

        expect(response.statusCode, response.body).toBe(200);
        expect(confluenceRequests).toHaveLength(1);
        const sent = confluenceRequests[0]!.body.body.storage.value;
        expect(oracleUrlLinks(sent)).toEqual([
          { value: '/docs/guide', link: {}, resource: {}, body: 'plain:the guide', text: 'the guide' },
        ]);
        expect(sent).toBe(
          '<p>See <ac:link><ri:url ri:value="/docs/guide"></ri:url><ac:plain-text-link-body><![CDATA[the guide]]></ac:plain-text-link-body></ac:link> first.</p>'
          + '<p>New click me.</p>',
        );
        // Publication keeps the draft's HTML: the declined carrier stays an inert fragment there.
        expect((await storedPage(pageId)).body_html).toBe(draft);
      });

      it('refuses a draft that would carry a link past the check and leaves it a draft (W3)', async () => {
        const pageId = await seedConfluencePage();
        await query('UPDATE pages SET body_storage = $2, draft_body_html = $3 WHERE id = $1', [
          pageId,
          STORAGE,
          '<p>draft</p><style><ac:link><ri:url ri:value="javascript:alert(1)"></ri:url></ac:link></style>',
        ]);
        const before = await storedPage(pageId);
        const versionsBefore = await query('SELECT COUNT(*)::int AS count FROM page_versions WHERE page_id = $1', [pageId]);

        const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });

        expect(response.statusCode, response.body).toBe(422);
        expect(response.json()).toEqual({ error: 'ConfluenceStorageRefusedError', reason: 'unapproved-link' });
        // Nothing was published, snapshotted, reserved or sent.
        expect(await storedPage(pageId)).toEqual(before);
        expect((await query('SELECT COUNT(*)::int AS count FROM page_versions WHERE page_id = $1', [pageId])).rows)
          .toEqual(versionsBefore.rows);
        expect((await query('SELECT 1 FROM page_write_intents')).rowCount).toBe(0);
        expect(confluenceRequests).toEqual([]);
      });

      // Owner decision D19 (review r5, R24): a draft that would publish a stored #1955 link with another target.
      // #2147 r3: a draft edited from body_html a pre-#2147 reading wrote carries the cut target, of any link kind.
      // The drafts are what confluenceToHtml wrote at 9bb4b1d9 for the stored storage.
      it.each([
        [
          'a stored blog link\'s section (D19)',
          '<p>see <ac:link ac:anchor="See /> here"><ri:blog-post ri:content-title="Authors" ri:space-key="OPS" /></ac:link> now</p>',
          '<p>see <a href="#confluence-blog-post:Authors?ac:anchor=See%20%3E%3C%2Fac%3Alink%3E%20here&amp;ri:space-key=OPS" data-confluence-link="blog-post">Authors</a> now</p>',
        ],
        [
          'a stored anchor cut at a raw `/>` (#2147)',
          '<p>Jump <ac:link ac:anchor="See /> here"><ac:plain-text-link-body><![CDATA[there]]></ac:plain-text-link-body></ac:link> now.</p>',
          '<p>Jump <a href="#confluence-anchor:See%20%3E%3C%2Fac%3Alink%3E%20here" data-confluence-link="anchor">there</a> now.</p>',
        ],
      ])('refuses a draft that would change %s and leaves it a draft, twice', async (_name, stored, draft) => {
        const pageId = await seedConfluencePage();
        await query('UPDATE pages SET body_storage = $2, draft_body_html = $3 WHERE id = $1', [pageId, stored, `${draft}<p>edit</p>`]);
        const before = await storedPage(pageId);
        for (let publish = 0; publish < 2; publish += 1) {
          const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });
          expect(response.statusCode, response.body).toBe(422);
          expect(response.json()).toEqual({ error: 'ConfluenceStorageRefusedError', reason: 'changed-link-target' });
        }
        expect(await storedPage(pageId)).toEqual(before);
        expect((await query('SELECT 1 FROM page_write_intents')).rowCount).toBe(0);
        expect(confluenceRequests).toEqual([]);
      });

      // Review r1, R4: the draft is someone else's stored content for a member the page ACE denies.
      it('answers a space member the page ACE denies as not authorized, before the draft is read for publication (R4)', async () => {
        const pageId = await seedConfluencePage();
        await query('UPDATE pages SET body_storage = $2, draft_body_html = $3, inherit_perms = FALSE WHERE id = $1', [
          pageId,
          STORAGE,
          '<p>draft</p><style><ac:link><ri:url ri:value="javascript:alert(1)"></ri:url></ac:link></style>',
        ]);
        const before = await storedPage(pageId);

        const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });

        expect(response.statusCode, response.body).toBe(403);
        expect(response.json()).toMatchObject({ reason: 'not_authorized' });
        expect(response.body).not.toMatch(/ConfluenceStorageRefusedError|unapproved-link/);
        expect(await storedPage(pageId)).toEqual(before);
        expect((await query('SELECT 1 FROM page_versions WHERE page_id = $1', [pageId])).rowCount).toBe(0);
        expect((await query('SELECT 1 FROM page_write_intents')).rowCount).toBe(0);
        expect(confluenceRequests).toEqual([]);

        // With an entry for them the same draft is refused for what it holds.
        await query(
          `INSERT INTO access_control_entries (resource_type, resource_id, principal_type, principal_id, permission)
           VALUES ('page', $1, 'user', $2, 'edit')`,
          [pageId, ownerId],
        );
        const allowed = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });
        expect(allowed.statusCode, allowed.body).toBe(422);
        expect(allowed.json()).toEqual({ error: 'ConfluenceStorageRefusedError', reason: 'unapproved-link' });
      });

      it('never judges a publication that stays local', async () => {
        const pageId = await seedConfluencePage();
        const draft = '<p>draft</p><style><ac:link><ri:url ri:value="javascript:alert(1)"></ri:url></ac:link></style>';
        await query('UPDATE pages SET body_storage = $2, draft_body_html = $3 WHERE id = $1', [pageId, STORAGE, draft]);
        await query('UPDATE user_settings SET confluence_enabled = FALSE WHERE user_id = $1', [ownerId]);

        const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });

        expect(response.statusCode, response.body).toBe(200);
        expect(await storedPage(pageId)).toMatchObject({ body_html: draft, draft_body_html: null });
        expect(confluenceRequests).toEqual([]);
      });
    });

    // Review r2 B2: with stored tasks whose ids the two profiles give out
    // differently (the restore corpus entry `tasks-list-before-own-body`) and a
    // 33-level chain, draft publish must send what the pre-#1957 writer sent.
    // Ids and wire bytes captured at bff6d4ec (`$EPIC/evidence/1957/capture-r2.mts.txt`).
    it('publishes a corpus page with a 33-level chain with the task ids and bytes of before #1957 (#1957)', async () => {
      const entry = STORAGE_DERIVATION_BASE_CORPUS.find((candidate) => candidate.name === 'tasks-list-before-own-body')!;
      let chain = '';
      for (let level = 33; level >= 1; level -= 1) {
        chain = `<ul data-type="taskList"><li data-type="taskItem" data-checked="false" data-task-id="${100 + level}">`
          + `<p>t${level}</p>${chain}</li></ul>`;
      }
      const pageId = await seedConfluencePage();
      await query('UPDATE pages SET body_storage = $2, body_html = $3, draft_body_html = $4 WHERE id = $1', [
        pageId, entry.previousStorage, entry.storedBodyHtml, `${entry.targetHtml}${chain}`,
      ]);

      const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });

      expect(response.statusCode, response.body).toBe(200);
      const baseIds = ['1', '134', ...Array.from({ length: 33 }, (_, index) => String(101 + index))];
      const sent = confluenceRequests[0]!.body.body.storage.value;
      expect([...sent.matchAll(/<ac:task-id>([^<]*)<\/ac:task-id>/g)].map((match) => match[1])).toEqual(baseIds);
      expect(createHash('sha256').update(sent).digest('hex'))
        .toBe('5a68727a9b4e101795eecc0b0a722cea2f1ff4bc56a97ee32d3e597375023982');
      const stored = await storedPage(pageId);
      expect([...stored.body_html.matchAll(/data-task-id="([^"]*)"/g)].map((match) => match[1])).toEqual(baseIds);
    });

    it('publishes a draft whose tasks nest one level deeper than the 32-level limit as before #1957 (#1957)', async () => {
      const pageId = await seedConfluencePage();
      let storage = '';
      let draft = '';
      for (let level = 33; level >= 1; level -= 1) {
        storage = `<ac:task-list><ac:task><ac:task-id>${level}</ac:task-id><ac:task-status>incomplete</ac:task-status>`
          + `<ac:task-body>t${level}${storage}</ac:task-body></ac:task></ac:task-list>`;
        draft = `<ul data-type="taskList"><li data-checked="false" data-task-id="${level}" data-type="taskItem">`
          + `<label><input type="checkbox"><span></span></label><div><p>t${level}</p>${draft}</div></li></ul>`;
      }
      await query('UPDATE pages SET body_storage = $2, draft_body_html = $3 WHERE id = $1', [
        pageId, `<p>live storage</p>${storage}`, `<p>draft</p>${draft}`,
      ]);

      const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });

      expect(response.statusCode, response.body).toBe(200);
      expect(confluenceRequests).toHaveLength(1);
      const sent = confluenceRequests[0]!.body.body.storage.value;
      expect([...sent.matchAll(/<ac:task-id>([^<]*)<\/ac:task-id>/g)].map((match) => match[1]))
        .toEqual(Array.from({ length: 33 }, (_, index) => String(index + 1)));
      expect(sent.match(/<ac:task-list>/g)).toHaveLength(33);
      const stored = await storedPage(pageId);
      expect(stored.draft_body_html).toBeNull();
      expect([...stored.body_html.matchAll(/data-task-id="([^"]*)"/g)]).toHaveLength(33);
    });

    describe('the order pairing of a page synced before ids were carried (#1751)', () => {
      const STORAGE = '<p>live storage</p><ac:task-list>'
        + '<ac:task><ac:task-id>7</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Ship it</ac:task-body></ac:task>'
        + '<ac:task><ac:task-id>8</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Write docs</ac:task-body></ac:task>'
        + '</ac:task-list>';

      /** TaskItem's markup for `texts`, without data-task-id. */
      function draftTasks(...texts: string[]): string {
        return `<p>draft</p><ul data-type="taskList">${texts.map((text) => '<li data-checked="false" data-type="taskItem">'
          + `<label><input type="checkbox"><span></span></label><div><p>${text}</p></div></li>`).join('')}</ul>`;
      }

      async function publishedTaskIds(liveBodyHtml: string, draftBodyHtml: string): Promise<string[]> {
        const pageId = await seedConfluencePage();
        await query('UPDATE pages SET body_html = $2, body_storage = $3, draft_body_html = $4 WHERE id = $1', [
          pageId, liveBodyHtml, STORAGE, draftBodyHtml,
        ]);
        const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });
        expect(response.statusCode, response.body).toBe(200);
        const sent = confluenceRequests[0]!.body.body.storage.value;
        return [...sent.matchAll(/<ac:task-id>([^<]*)<\/ac:task-id>/g)].map((match) => match[1]!);
      }

      it('gives a draft\'s edited tasks the stored ids in order when the live body carries no id (#1751)', async () => {
        const legacyLive = '<p>live</p><ul data-type="taskList">'
          + '<li data-type="taskItem" data-checked="false">Ship it</li>'
          + '<li data-type="taskItem" data-checked="false">Write docs</li></ul>';
        expect(await publishedTaskIds(legacyLive, draftTasks('Ship it today', 'Write docs'))).toEqual(['7', '8']);
      });

      it('gives the draft tasks that replace every task of a live body that carries ids new ids (#1751)', async () => {
        const carriedLive = '<p>live</p><ul data-type="taskList">'
          + '<li data-type="taskItem" data-checked="false" data-task-id="7">Ship it</li>'
          + '<li data-type="taskItem" data-checked="false" data-task-id="8">Write docs</li></ul>';
        expect(await publishedTaskIds(carriedLive, draftTasks('Alpha', 'Beta'))).toEqual(['9', '10']);
      });
    });

    it('rolls back draft publication when its collaborative snapshot cannot be invalidated', async () => {
      const pageId = await seedConfluencePage();
      const before = await storedPage(pageId);
      const document = new Doc();
      document.getText('draft').insert(0, 'Retained collaboration snapshot');
      const snapshot = Buffer.from(encodeStateAsUpdate(document));
      document.destroy();
      await query(
        'INSERT INTO page_collaborative_docs (page_id, doc_state) VALUES ($1, $2)',
        [pageId, snapshot],
      );
      try {
        await query(`
          CREATE FUNCTION refuse_draft_snapshot_removal() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            RAISE EXCEPTION 'Injected collaboration storage failure';
          END $$;
          CREATE TRIGGER refuse_draft_snapshot_removal
            BEFORE DELETE ON page_collaborative_docs
            FOR EACH ROW EXECUTE FUNCTION refuse_draft_snapshot_removal();
        `);
        const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });
        expect(response.statusCode).toBe(500);
        expect(await storedPage(pageId)).toEqual(before);
        expect((await query('SELECT doc_state FROM page_collaborative_docs WHERE page_id = $1', [pageId])).rows)
          .toEqual([{ doc_state: snapshot }]);
        expect((await query('SELECT id FROM page_write_intents WHERE $1 = ANY(page_ids)', [pageId])).rows)
          .toEqual([]);
        expect((await query('SELECT version_number FROM page_versions WHERE page_id = $1', [pageId])).rows)
          .toEqual([]);
        expect(confluenceRequests).toHaveLength(0);
      } finally {
        await query('DROP TRIGGER IF EXISTS refuse_draft_snapshot_removal ON page_collaborative_docs');
        await query('DROP FUNCTION IF EXISTS refuse_draft_snapshot_removal()');
      }

      const retried = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });
      expect(retried.statusCode, retried.body).toBe(200);
      expect(confluenceRequests).toHaveLength(1);
      expect((await query('SELECT page_id FROM page_collaborative_docs WHERE page_id = $1', [pageId])).rows)
        .toEqual([]);
    });

    it('confirms a compact provider acknowledgment without sending the draft twice', async () => {
      const pageId = await seedConfluencePage();
      compactPutReply = true;
      const response = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ version: 4, published: true });
      expect(confluenceRequests).toHaveLength(1);
      expect(readbackCount).toBe(1);
      expect(await storedPage(pageId)).toMatchObject({
        body_html: '<p>draft</p>', body_storage: expect.stringContaining('draft'),
        version: 4, draft_body_html: null, local_modified_by: null,
      });
    });

    it('publishes a synced draft locally when Confluence was already disabled', async () => {
      const pageId = await seedConfluencePage();
      await query(
        'UPDATE user_settings SET confluence_enabled = FALSE WHERE user_id = $1',
        [ownerId],
      );

      const response = await app.inject({
        method: 'POST',
        url: `/api/pages/${pageId}/draft/publish`,
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ id: pageId, version: 4, published: true });
      expect(await storedPage(pageId)).toMatchObject({
        body_html: '<p>draft</p>',
        body_storage: '<p>live storage</p>',
        version: 4,
        draft_body_html: null,
        local_modified_by: ownerId,
      });
      expect(confluenceRequests).toHaveLength(0);
      const intents = await query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
           FROM page_write_intents`,
      );
      expect(intents.rows[0]!.count).toBe('0');
    });

    it.each([
      {
        change: 'integration mode is disabled',
        mutate: async (client: PoolClient) => {
          await client.query(
            'UPDATE user_settings SET confluence_enabled = FALSE WHERE user_id = $1',
            [ownerId],
          );
        },
      },
      {
        change: 'credentials are revoked',
        mutate: async (client: PoolClient) => {
          await client.query(
            `UPDATE user_settings
                SET confluence_url = NULL, confluence_pat = NULL
              WHERE user_id = $1`,
            [ownerId],
          );
        },
      },
    ])(
      'keeps the authorized local publication and settles its undispatched intent when $change',
      async ({ mutate }) => {
        const pageId = await seedConfluencePage();
        const blocker = await getPool().connect();
        await blocker.query('BEGIN');
        await lockPageLifecycle(blocker, [pageId]);
        try {
          const pending = app.inject({
            method: 'POST',
            url: `/api/pages/${pageId}/draft/publish`,
          });
          await waitForBlockedLifecycleLock();
          await mutate(blocker);
          await blocker.query('COMMIT');

          const response = await pending;
          expect(response.statusCode, response.body).toBe(409);
          expect(await storedPage(pageId)).toMatchObject({
            body_html: '<p>draft</p>',
            body_storage: '<p>live storage</p>',
            version: 4,
            draft_body_html: null,
            local_modified_by: ownerId,
          });
          expect(confluenceRequests).toHaveLength(0);
          const intents = await query<{
            status: string;
            remote_effect_started_at: Date | null;
          }>(
            `SELECT status, remote_effect_started_at
               FROM page_write_intents
              WHERE kind = 'pages.draft.publish.confluence'
                AND $1 = ANY(page_ids)`,
            [pageId],
          );
          expect(intents.rows).toEqual([{
            status: 'cancelled',
            remote_effect_started_at: null,
          }]);
        } catch (caught) {
          await blocker.query('ROLLBACK').catch(() => undefined);
          throw caught;
        } finally {
          blocker.release();
        }
      },
    );

    it('keeps the local publication and settles its undispatched intent when space authority is revoked between phases', async () => {
      const pageId = await seedConfluencePage();
      const blocker = await getPool().connect();
      const interphaseBlocker = await getPool().connect();
      let interphaseLock: Promise<void> | undefined;
      await blocker.query('BEGIN');
      await lockPageLifecycle(blocker, [pageId]);
      try {
        const pending = app.inject({
          method: 'POST',
          url: `/api/pages/${pageId}/draft/publish`,
        });
        await waitForBlockedLifecycleLock();

        await interphaseBlocker.query('BEGIN');
        interphaseLock = lockPageLifecycle(interphaseBlocker, [pageId]);
        await waitForBlockedLifecycleLock(2);
        await blocker.query('COMMIT');
        await interphaseLock;

        expect(await storedPage(pageId)).toMatchObject({
          body_html: '<p>draft</p>',
          body_storage: '<p>live storage</p>',
          version: 4,
          draft_body_html: null,
          local_modified_by: ownerId,
        });
        const pendingIntent = await query<{
          status: string;
          remote_effect_started_at: Date | null;
        }>(
          `SELECT status, remote_effect_started_at
             FROM page_write_intents
            WHERE kind = 'pages.draft.publish.confluence'
              AND $1 = ANY(page_ids)`,
          [pageId],
        );
        expect(pendingIntent.rows).toEqual([{
          status: 'pending',
          remote_effect_started_at: null,
        }]);

        await interphaseBlocker.query(
          `DELETE FROM space_role_assignments
            WHERE principal_type = 'user' AND principal_id = $1 AND space_key = 'OPS'`,
          [ownerId],
        );
        await interphaseBlocker.query('COMMIT');

        const response = await pending;
        expect(response.statusCode, response.body).toBe(403);
        expect(await storedPage(pageId)).toMatchObject({
          body_html: '<p>draft</p>',
          body_storage: '<p>live storage</p>',
          version: 4,
          draft_body_html: null,
          local_modified_by: ownerId,
        });
        expect(confluenceRequests).toHaveLength(0);
        const settledIntent = await query<{
          status: string;
          remote_effect_started_at: Date | null;
        }>(
          `SELECT status, remote_effect_started_at
             FROM page_write_intents
            WHERE kind = 'pages.draft.publish.confluence'
              AND $1 = ANY(page_ids)`,
          [pageId],
        );
        expect(settledIntent.rows).toEqual([{
          status: 'cancelled',
          remote_effect_started_at: null,
        }]);
      } catch (caught) {
        await blocker.query('ROLLBACK').catch(() => undefined);
        await interphaseLock?.catch(() => undefined);
        await interphaseBlocker.query('ROLLBACK').catch(() => undefined);
        throw caught;
      } finally {
        blocker.release();
        interphaseBlocker.release();
      }
    });
  });

  describe('discard and detail', () => {
    it('clears every draft field without changing live content', async () => {
      const pageId = await seedStandalone({ draftHtml: '<p>discard me</p>' });
      const response = await app.inject({ method: 'DELETE', url: `/api/pages/${pageId}/draft` });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ id: pageId, hasDraft: false });
      expect(await storedPage(pageId)).toMatchObject({
        body_html: '<p>live content</p>', version: 3,
        draft_body_html: null, draft_body_text: null, draft_body_storage: null,
        draft_updated_at: null, draft_updated_by: null,
      });
    });

    it('reports draft presence on page detail from persisted state', async () => {
      const withDraft = await seedStandalone({ visibility: 'shared', draftHtml: '<p>draft</p>' });
      const withoutDraft = await seedStandalone({ visibility: 'shared' });
      const present = await app.inject({ method: 'GET', url: `/api/pages/${withDraft}` });
      const absent = await app.inject({ method: 'GET', url: `/api/pages/${withoutDraft}` });
      expect(present.statusCode, present.body).toBe(200);
      expect(present.json()).toMatchObject({ hasDraft: true });
      expect(present.json().draftUpdatedAt).toEqual(expect.any(String));
      expect(absent.statusCode, absent.body).toBe(200);
      expect(absent.json()).toMatchObject({ hasDraft: false, draftUpdatedAt: null });
    });

    it('returns 404 for a missing discard and 403 for a private non-owner', async () => {
      expect((await app.inject({ method: 'DELETE', url: '/api/pages/2147483647/draft' })).statusCode).toBe(404);
      const pageId = await seedStandalone({ draftHtml: '<p>keep</p>' });
      currentUserId = otherUserId;
      expect((await app.inject({ method: 'DELETE', url: `/api/pages/${pageId}/draft` })).statusCode).toBe(403);
      expect((await storedPage(pageId)).draft_body_html).toBe('<p>keep</p>');
    });
  });

  describe('Confluence page space authority', () => {
    it('denies save, read, publish, and discard outside the user’s RBAC spaces without mutating the row or calling Confluence', async () => {
      const pageId = await seedConfluencePage('HR', false);
      const before = await storedPage(pageId);
      const attempts = [
        await app.inject({
          method: 'PUT', url: `/api/pages/${pageId}/draft`,
          payload: { title: 'Denied', bodyHtml: '<p>denied</p>' },
        }),
        await app.inject({ method: 'GET', url: `/api/pages/${pageId}/draft` }),
        await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` }),
        await app.inject({ method: 'DELETE', url: `/api/pages/${pageId}/draft` }),
      ];

      expect(attempts.map((response) => response.statusCode)).toEqual([403, 404, 403, 403]);
      expect(await storedPage(pageId)).toMatchObject(before);
      expect(confluenceRequests).toHaveLength(0);
    });

    it('treats a Confluence page with no space key as inaccessible', async () => {
      const pageId = await seedConfluencePage();
      await query('UPDATE pages SET space_key = NULL WHERE id = $1', [pageId]);
      const response = await app.inject({
        method: 'PUT', url: `/api/pages/${pageId}/draft`,
        payload: { title: 'Denied', bodyHtml: '<p>denied</p>' },
      });
      expect(response.statusCode).toBe(403);
    });
  });

  describe('authority recheck after lifecycle admission', () => {
    it.each([
      { operation: 'save' },
      { operation: 'publish' },
      { operation: 'discard' },
    ] as const)(
      'rejects a stale shared-page $operation after the owner makes the page private',
      async ({ operation }) => {
        const pageId = await seedStandalone({
          visibility: 'shared',
          draftHtml: '<p>retained draft</p>',
        });
        currentUserId = otherUserId;
        const before = await storedPage(pageId);

        const blocker = await getPool().connect();
        await blocker.query('BEGIN');
        await lockPageLifecycle(blocker, [pageId]);
        try {
          const pending = operation === 'save'
            ? app.inject({
                method: 'PUT',
                url: `/api/pages/${pageId}/draft`,
                payload: { title: 'Article', bodyHtml: '<p>stale replacement</p>' },
              })
            : operation === 'publish'
              ? app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` })
              : app.inject({ method: 'DELETE', url: `/api/pages/${pageId}/draft` });

          await waitForBlockedLifecycleLock();
          await blocker.query("UPDATE pages SET visibility = 'private' WHERE id = $1", [pageId]);
          await blocker.query('COMMIT');

          const response = await pending;
          expect(response.statusCode).toBe(403);
          expect(await storedPage(pageId)).toMatchObject({
            body_html: before.body_html,
            version: before.version,
            draft_body_html: before.draft_body_html,
            draft_updated_by: before.draft_updated_by,
            content_revision: before.content_revision,
          });
          expect(confluenceRequests).toHaveLength(0);
        } catch (error) {
          await blocker.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          blocker.release();
        }
      },
    );
  });

  it('uses real frozen lifecycle state to deny save, publish, and discard while retaining the draft and live version', async () => {
    const pageId = await seedStandalone({ draftHtml: '<p>retained draft</p>' });
    await freeze(pageId, ownerId);
    const before = await storedPage(pageId);

    const save = await app.inject({
      method: 'PUT', url: `/api/pages/${pageId}/draft`,
      payload: { title: 'Article', bodyHtml: '<p>new draft</p>' },
    });
    const publish = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });
    const discard = await app.inject({ method: 'DELETE', url: `/api/pages/${pageId}/draft` });

    expect([save.statusCode, publish.statusCode, discard.statusCode]).toEqual([423, 423, 423]);
    expect(await storedPage(pageId)).toMatchObject({
      body_html: before.body_html,
      version: before.version,
      draft_body_html: before.draft_body_html,
      content_revision: before.content_revision,
    });
  });
});
