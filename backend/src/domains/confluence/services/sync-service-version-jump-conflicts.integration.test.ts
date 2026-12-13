/**
 * #1772 — the version-jump branch of `syncPage` (upstream version ahead of the
 * local Confluence row) must honour the configured local-edit conflict policy,
 * and decide BEFORE the attachment cache is cleaned or anything is downloaded.
 *
 * Real PostgreSQL, the real `ConfluenceClient` against an in-process HTTP
 * fixture (the mocked Confluence boundary), a real attachment cache under a
 * temp ATTACHMENTS_DIR, and the real sync-conflict-policy service loaded from
 * `admin_settings`. The only other stub turns on the Enterprise RAG permission
 * flag so restriction sync is observable.
 *
 * Fixture = finding F9: page synced at v5, Bob saves locally while his
 * integration is off (PUT /api/pages/:id shape: body_html/body_text,
 * version + 1, local markers), then upstream moves to v7.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import sensible from '@fastify/sensible';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { insertTestRuntime, isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../../test-db-helper.js';
import { getPool, query } from '../../../core/db/postgres.js';
import { PAGE_LIFECYCLE_LOCK_KEY } from '../../../core/db/advisory-locks.js';
import { logger } from '../../../core/utils/logger.js';
import { pagesVersionRoutes } from '../../../routes/knowledge/pages-versions.js';
import { attachmentCacheDir } from '../../../core/services/attachment-store.js';
import { setAiPolicyEnforcementForTest } from '../../../core/services/ai-policy-activation.js';
import type * as EnterpriseFeatures from '../../../core/enterprise/features.js';
import type * as EnterpriseLoader from '../../../core/enterprise/loader.js';
import {
  _resetForTests as resetSyncConflictPolicy,
  initSyncConflictPolicyService,
  type SyncConflictPolicy,
} from '../../../core/services/sync-conflict-policy-service.js';
import { ConfluenceClient, type ConfluencePage } from './confluence-client.js';
import { setRateLimit } from './confluence-rate-limiter.js';
import { __internal } from './sync-service.js';
import { unfreezePage } from '../../../core/services/page-baseline-service.js';
import {
  cancelPageWriteIntentBeforeEffect,
  reservePageWriteIntent,
} from '../../../core/services/page-write-admission.js';

// `syncPageRestrictions` is gated on the Enterprise RAG permission flag, which
// the CE no-op plugin always reports off. Turn that one feature on (the loader
// stub of sync-service.integration.test.ts) so every exit can be seen to run
// restriction sync; the fixture answers 404 for restrictions ("none").
vi.mock('../../../core/enterprise/loader.js', async () => {
  const actual = await vi.importActual<typeof EnterpriseLoader>('../../../core/enterprise/loader.js');
  const { ENTERPRISE_FEATURES } = await vi.importActual<typeof EnterpriseFeatures>(
    '../../../core/enterprise/features.js',
  );
  return {
    ...actual,
    isFeatureEnabled: (feature: string) =>
      feature === ENTERPRISE_FEATURES.RAG_PERMISSION_ENFORCEMENT || actual.isFeatureEnabled(feature),
  };
});

// The ordinary Confluence cache captures its root at module initialisation,
// so the fixture root must exist before the production import graph loads.
// `vi.hoisted` runs before static imports, so its built-ins load dynamically here.
const { attachmentsRoot, originalAttachmentsRoot } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const attachmentsRoot = join(tmpdir(), `sync-version-jump-${globalThis.crypto.randomUUID()}`);
  const originalAttachmentsRoot = process.env.ATTACHMENTS_DIR;
  process.env.ATTACHMENTS_DIR = attachmentsRoot;
  return { attachmentsRoot, originalAttachmentsRoot };
});

const canRun = await isDbAvailable();
const SPACE = 'DOCS';
const RUN_1 = '11111111-1111-4111-8111-111111111111';
const RUN_2 = '22222222-2222-4222-8222-222222222222';
const BOB_HTML = '<p>BOB LOCAL EDIT while standalone</p>';
const BOB_TEXT = 'BOB LOCAL EDIT while standalone';
const UPSTREAM_STORAGE = '<p>A upstream v7</p><ac:image><ri:attachment ri:filename="diagram.png" /></ac:image>';

const upstreamPages = new Map<string, ConfluencePage>();
const upstreamFiles = new Map<string, Map<string, string>>();
const requestedPaths: string[] = [];
let beforeAttachmentList: ((confluenceId: string) => Promise<void>) | null = null;
let client: ConfluenceClient;
let actorId: string;
let bobId: string;

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://fixture.test');
  requestedPaths.push(url.pathname);
  if (url.pathname === '/rest/api/content') {
    json(res, 200, { results: [...upstreamPages.values()], _links: {} });
    return;
  }
  const list = url.pathname.match(/^\/rest\/api\/content\/([^/]+)\/child\/attachment$/);
  if (list) {
    const id = decodeURIComponent(list[1]!);
    if (beforeAttachmentList) await beforeAttachmentList(id);
    const files = [...(upstreamFiles.get(id) ?? new Map<string, string>())];
    json(res, 200, {
      results: files.map(([title, bytes], index) => ({
        id: `att-${index + 1}`,
        title,
        mediaType: 'image/png',
        metadata: { mediaType: 'image/png' },
        extensions: { mediaType: 'image/png', fileSize: Buffer.byteLength(bytes) },
        _links: { download: `/download/${encodeURIComponent(id)}/${encodeURIComponent(title)}` },
        version: { number: 1, when: '2026-11-01T00:00:00.000Z' },
      })),
      start: 0, limit: 200, size: files.length, _links: {},
    });
    return;
  }
  const download = url.pathname.match(/^\/download\/([^/]+)\/([^/]+)$/);
  if (download) {
    const bytes = upstreamFiles.get(decodeURIComponent(download[1]!))?.get(decodeURIComponent(download[2]!));
    if (bytes === undefined) { json(res, 404, { message: 'missing fixture attachment' }); return; }
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': Buffer.byteLength(bytes) });
    res.end(bytes);
    return;
  }
  const pageMatch = url.pathname.match(/^\/rest\/api\/content\/([^/]+)$/);
  if (pageMatch) {
    const page = upstreamPages.get(decodeURIComponent(pageMatch[1]!));
    if (page) json(res, 200, page);
    else json(res, 404, { message: 'Not found upstream' });
    return;
  }
  json(res, 404, { message: `unhandled fixture path ${url.pathname}` });
}

const upstream = createServer((req, res) => {
  void handle(req, res).catch((error: unknown) => {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: error instanceof Error ? error.message : String(error) }));
  });
});

async function usePolicy(policy: SyncConflictPolicy): Promise<void> {
  await query(
    `INSERT INTO admin_settings (setting_key, setting_value) VALUES ('sync_conflict_policy', $1)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
    [policy],
  );
  await initSyncConflictPolicyService();
}

/** Page synced at v5 an hour ago. */
async function seedSyncedV5(confluenceId: string): Promise<number> {
  // A synced page starts with image analysis queued. The attachment cleanup
  // re-marks that flag independently of the later content transaction.
  const r = await query<{ id: number }>(
    `INSERT INTO pages
       (source, confluence_id, space_key, title, body_storage, body_html, body_text, version, remote_version, last_synced, image_analysis_dirty)
     VALUES ('confluence', $1, $2, 'Runbook', '<p>A v5</p>', '<p>A v5</p>', 'A v5', 5, 5, NOW() - INTERVAL '1 hour', TRUE)
     RETURNING id`,
    [confluenceId, SPACE],
  );
  return r.rows[0]!.id;
}

/** Bob's standalone save: the columns PUT /api/pages/:id writes. */
async function bobSavesLocally(pageId: number, html = BOB_HTML, text = BOB_TEXT): Promise<void> {
  await query(
    `UPDATE pages SET body_html = $2, body_text = $3, version = version + 1,
            local_modified_at = NOW(), local_modified_by = $4
      WHERE id = $1`,
    [pageId, html, text, bobId],
  );
}

function upstreamPage(confluenceId: string, version = 7, title = 'Runbook'): ConfluencePage {
  return {
    id: confluenceId, title, status: 'current', type: 'page',
    version: { number: version, when: '2026-11-10T10:00:00.000Z', by: { displayName: 'Alice' } },
    body: { storage: { value: UPSTREAM_STORAGE } },
    ancestors: [],
    metadata: { labels: { results: [] } },
  };
}

/** A pasted image that only the local edit knows about, plus a stale upstream file. */
async function seedCache(confluenceId: string): Promise<void> {
  const dir = attachmentCacheDir(confluenceId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'bob-pasted.png'), 'bob pasted bytes');
  await writeFile(join(dir, 'diagram.png'), 'stale v5 bytes');
  upstreamFiles.set(confluenceId, new Map([['diagram.png', 'fresh v7 bytes']]));
}

async function seedCollabDoc(pageId: number): Promise<void> {
  await query(`INSERT INTO page_collaborative_docs (page_id, doc_state) VALUES ($1, '\\x01'::bytea)`, [pageId]);
}

async function cached(confluenceId: string, file: string): Promise<string | null> {
  try { return await readFile(join(attachmentCacheDir(confluenceId), file), 'utf8'); } catch { return null; }
}

async function row(pageId: number) {
  const r = await query<{
    title: string; body_html: string; body_text: string; version: number; remote_version: number;
    content_revision: string; embedding_dirty: boolean; embedding_status: string; image_analysis_dirty: boolean;
    local_modified_at: Date | null; local_modified_by: string | null;
    conflict_pending: boolean; conflict_detected_at: Date | null;
  }>(
    `SELECT title, body_html, body_text, version, remote_version, content_revision::text,
            embedding_dirty, embedding_status, image_analysis_dirty, local_modified_at, local_modified_by,
            conflict_pending, conflict_detected_at
       FROM pages WHERE id = $1`,
    [pageId],
  );
  return r.rows[0]!;
}

async function syncAudits(pageId: number): Promise<Array<{ action: string; metadata: Record<string, unknown> }>> {
  const r = await query<{ action: string; metadata: Record<string, unknown> }>(
    `SELECT action, metadata FROM audit_log
      WHERE resource_type = 'page' AND resource_id = $1
        AND action IN ('SYNC_CONFLICT_DETECTED', 'SYNC_OVERWROTE_LOCAL_EDITS')
      ORDER BY created_at, metadata->>'sync_run_id', action`,
    [String(pageId)],
  );
  return r.rows;
}

async function pending(pageId: number) {
  const r = await query<{ title: string | null; confluence_version: number; body_storage: string; body_html: string; sync_run_id: string }>(
    `SELECT title, confluence_version, body_storage, body_html, sync_run_id FROM pending_sync_versions
      WHERE page_id = $1 ORDER BY detected_at, sync_run_id`,
    [pageId],
  );
  return r.rows;
}

async function snapshots(pageId: number) {
  const r = await query<{ version_number: number; body_html: string | null }>(
    'SELECT version_number, body_html FROM page_versions WHERE page_id = $1 ORDER BY version_number',
    [pageId],
  );
  return r.rows;
}

async function seedHistory(
  pageId: number,
  version: number,
  title: string,
  html: string | null,
  text: string | null,
  source: 'confluence' | 'local' = 'local',
) {
  const result = await query<{ id: string }>(
    `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text, synced_at)
     VALUES ($1, $6, $2, $3, $4, $5, '2020-01-01T00:00:00Z') RETURNING id`,
    [pageId, version, title, html, text, source],
  );
  return result.rows[0]!.id;
}

async function historyRow(snapshotId: string) {
  const result = await query('SELECT * FROM page_versions WHERE id = $1', [snapshotId]);
  return result.rows[0];
}

async function pageBytes(pageId: number): Promise<string> {
  const result = await query<{ bytes: string }>('SELECT to_jsonb(p)::text AS bytes FROM pages p WHERE id = $1', [pageId]);
  return result.rows[0]!.bytes;
}

async function linkBaseline(pageId: number, snapshotId: string) {
  const runtimeId = await insertTestRuntime();
  await query(
    `WITH intent AS (
       INSERT INTO page_write_intents
         (runtime_id, kind, page_ids, revisions, recovery_mode, effect, status, settled_at, settlement_reason, settlement_proof)
       VALUES ($3, 'baseline.prepare', ARRAY[$1]::int[], '{}', 'local_verified',
               '{"effectClass":"local"}', 'completed', NOW(), 'effect_committed', '{}')
       RETURNING id
     )
     INSERT INTO page_baselines (
       id, page_id, original_page_id, page_identity, version, content_revision, lifecycle_revision,
       manifest_digest, manifest, manifest_bytes, title, total_bytes, reserved_bytes,
       prepared_by_name, preparation_intent_id, version_snapshot_id,
       status, published_by_name, published_at, provenance, freeze_reason
     )
     SELECT gen_random_uuid(), p.id, p.id, '[]', p.version, p.content_revision, p.lifecycle_revision,
            repeat('0', 64), '[]', convert_to('[]', 'UTF8'), p.title, 0, 0, 'Test', intent.id, $2,
            'published', 'Test', NOW(), 'authenticated_approval', 'Fixture'
       FROM pages p CROSS JOIN intent WHERE p.id = $1`,
    [pageId, snapshotId, runtimeId],
  );
}

async function snapshotTitles(pageId: number) {
  const r = await query<{ version_number: number; title: string }>(
    'SELECT version_number, title FROM page_versions WHERE page_id = $1 ORDER BY version_number',
    [pageId],
  );
  return r.rows;
}

async function collabDocStored(pageId: number): Promise<boolean> {
  const r = await query<{ present: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM page_collaborative_docs WHERE page_id = $1) AS present',
    [pageId],
  );
  return r.rows[0]!.present;
}

async function runSync(page: ConfluencePage, runId: string) {
  upstreamPages.set(page.id, page);
  const counts = { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 };
  await __internal.syncPage(client, actorId, SPACE, page, new Date(), new Map(), counts, runId);
  return counts;
}

const attachmentList = (confluenceId: string) => `/rest/api/content/${confluenceId}/child/attachment`;
const restrictionFetch = (confluenceId: string) => `/rest/api/content/${confluenceId}/restriction`;

/** Synced through a routine v6 jump, then renamed locally only (PUT shape: title, version + 1, markers). */
async function seedRenamedLocally(confluenceId: string): Promise<number> {
  const id = await seedSyncedV5(confluenceId);
  const v6 = upstreamPage(confluenceId, 6);
  await runSync(v6, RUN_1);
  await query(
    `UPDATE pages SET title = 'Bob local title', version = version + 1,
            local_modified_at = last_synced + INTERVAL '1 second', local_modified_by = $2
      WHERE id = $1`,
    [id, bobId],
  );
  return id;
}

describe.skipIf(!canRun)('#1772 version-jump sync honours the local-edit conflict policy', () => {
  beforeAll(async () => {
    await setupTestDb();
    const listening = Promise.withResolvers<void>();
    upstream.listen(0, '127.0.0.1', listening.resolve);
    await listening.promise;
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('Confluence fixture did not bind TCP');
    client = new ConfluenceClient(`http://127.0.0.1:${address.port}`, 'fixture-pat');
    // Every walk also fetches restrictions; the 60/min default bucket would stall the file.
    setRateLimit(600);
  }, 30_000);

  beforeEach(async () => {
    await truncateAllTables();
    await rm(attachmentsRoot, { recursive: true, force: true });
    await mkdir(attachmentsRoot, { recursive: true });
    upstreamPages.clear();
    upstreamFiles.clear();
    requestedPaths.length = 0;
    beforeAttachmentList = null;
    const users = await query<{ id: string; username: string }>(
      `INSERT INTO users (username, password_hash, role)
       VALUES ('vj-sync-actor', 'unused', 'admin'), ('vj-bob', 'unused', 'user')
       RETURNING id, username`,
    );
    actorId = users.rows.find((u) => u.username === 'vj-sync-actor')!.id;
    bobId = users.rows.find((u) => u.username === 'vj-bob')!.id;
    await query('INSERT INTO user_settings (user_id, confluence_enabled) VALUES ($1, TRUE), ($2, FALSE)', [actorId, bobId]);
    await query(`INSERT INTO spaces (space_key, space_name) VALUES ($1, 'Docs')`, [SPACE]);
  });

  afterEach(() => {
    resetSyncConflictPolicy();
  });

  afterAll(async () => {
    upstream.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    upstream.close((error) => (error ? closed.reject(error) : closed.resolve()));
    await closed.promise;
    await teardownTestDb();
    setRateLimit(60);
    if (originalAttachmentsRoot === undefined) delete process.env.ATTACHMENTS_DIR;
    else process.env.ATTACHMENTS_DIR = originalAttachmentsRoot;
    await rm(attachmentsRoot, { recursive: true, force: true });
  });

  it('compendiq-wins keeps the local edit, audits kept_local and skips cleanup, download and snapshot', async () => {
    await usePolicy('compendiq-wins');
    const id = await seedSyncedV5('vj-keep');
    await bobSavesLocally(id);
    await seedCache('vj-keep');
    await seedCollabDoc(id);
    const page = upstreamPage('vj-keep');
    upstreamPages.set(page.id, page);

    await query(`UPDATE pages SET embedding_dirty = FALSE, image_analysis_dirty = FALSE,
      embedding_status = 'embedded' WHERE id = $1`, [id]);
    const before = await row(id);
    const counts = await runSync(page, RUN_1);

    const after = await row(id);
    expect(after.body_html).toBe(BOB_HTML);
    expect(after.local_modified_at).toEqual(before.local_modified_at);
    expect(after).toMatchObject({
      embedding_dirty: false, embedding_status: 'embedded', image_analysis_dirty: false,
    });
    expect(BigInt(after.content_revision)).toBe(BigInt(before.content_revision) + 1n);
    expect(after).toMatchObject({ body_text: BOB_TEXT, version: 7, remote_version: 7, local_modified_by: bobId, conflict_pending: false });
    expect(after.local_modified_at).not.toBeNull();
    expect(await syncAudits(id)).toEqual([{
      action: 'SYNC_CONFLICT_DETECTED',
      metadata: { confluence_id: 'vj-keep', policy: 'compendiq-wins', resolution: 'kept_local', sync_run_id: RUN_1 },
    }]);
    expect(await pending(id)).toEqual([]);
    expect(await snapshots(id)).toEqual([]);
    expect(await cached('vj-keep', 'bob-pasted.png')).toBe('bob pasted bytes');
    expect(await cached('vj-keep', 'diagram.png')).toBe('stale v5 bytes');
    expect(requestedPaths).not.toContain(attachmentList('vj-keep'));
    expect(requestedPaths).toContain(restrictionFetch('vj-keep'));
    expect(await collabDocStored(id)).toBe(true);
    expect(counts).toEqual({ pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 });
  });

  it('manual-review queues the incoming version and leaves the live row, cache and collab state untouched', async () => {
    await usePolicy('manual-review');
    const id = await seedSyncedV5('vj-queue');
    await bobSavesLocally(id);
    await seedCache('vj-queue');
    await seedCollabDoc(id);
    const page = upstreamPage('vj-queue');
    upstreamPages.set(page.id, page);

    const counts = await runSync(page, RUN_1);

    const queued = await pending(id);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ confluence_version: 7, body_storage: UPSTREAM_STORAGE, sync_run_id: RUN_1 });
    expect(queued[0]!.body_html).toContain('A upstream v7');
    const after = await row(id);
    expect(after).toMatchObject({ body_html: BOB_HTML, body_text: BOB_TEXT, version: 7, remote_version: 7, conflict_pending: true });
    expect(after.conflict_detected_at).not.toBeNull();
    expect(after.local_modified_at).not.toBeNull();
    expect(await syncAudits(id)).toEqual([{
      action: 'SYNC_CONFLICT_DETECTED',
      metadata: { confluence_id: 'vj-queue', policy: 'manual-review', resolution: 'queued_for_review', sync_run_id: RUN_1 },
    }]);
    expect(await snapshots(id)).toEqual([]);
    expect(await cached('vj-queue', 'bob-pasted.png')).toBe('bob pasted bytes');
    expect(await cached('vj-queue', 'diagram.png')).toBe('stale v5 bytes');
    expect(requestedPaths).not.toContain(attachmentList('vj-queue'));
    expect(requestedPaths).toContain(restrictionFetch('vj-queue'));
    expect(await collabDocStored(id)).toBe(true);
    expect(counts).toEqual({ pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 });
  });

  it('confluence-wins overwrites after snapshotting the local version and audits SYNC_OVERWROTE_LOCAL_EDITS', async () => {
    await usePolicy('confluence-wins');
    const id = await seedSyncedV5('vj-overwrite');
    await bobSavesLocally(id);
    await seedCache('vj-overwrite');
    await seedCollabDoc(id);
    const page = upstreamPage('vj-overwrite');
    upstreamPages.set(page.id, page);

    const counts = await runSync(page, RUN_1);

    const after = await row(id);
    expect(after.body_html).toContain('A upstream v7');
    expect(after).toMatchObject({ version: 7, local_modified_at: null, local_modified_by: null });
    expect(await snapshots(id)).toEqual([{ version_number: 6, body_html: BOB_HTML }]);
    expect(await cached('vj-overwrite', 'diagram.png')).toBe('fresh v7 bytes');
    expect(requestedPaths).toContain(attachmentList('vj-overwrite'));
    expect(await collabDocStored(id)).toBe(false);
    expect(counts).toEqual({ pagesCreated: 0, pagesUpdated: 1, pagesDeleted: 0 });
    const audits = await syncAudits(id);
    expect(audits.map((a) => a.action)).toEqual(['SYNC_OVERWROTE_LOCAL_EDITS']);
    expect(audits[0]!.metadata).toMatchObject({ confluence_id: 'vj-overwrite', policy: 'confluence-wins', sync_run_id: RUN_1 });
    const { local_modified_at: localAt, last_synced: syncedAt } = audits[0]!.metadata as { local_modified_at: string; last_synced: string };
    expect(Date.parse(localAt)).toBeGreaterThan(Date.parse(syncedAt));
  });

  it('claims a local placeholder and exposes the local edit as non-current history', async () => {
    await usePolicy('confluence-wins');
    const page = upstreamPage('vj-claim');
    const id = await seedSyncedV5(page.id);
    await bobSavesLocally(id);
    const snapshotId = await seedHistory(id, 6, 'v6', null, null);

    await runSync(page, RUN_1);

    expect(await historyRow(snapshotId)).toMatchObject({
      title: 'Runbook', body_html: BOB_HTML, body_text: BOB_TEXT,
    });
    expect((await historyRow(snapshotId))?.synced_at.getTime()).toBeGreaterThan(Date.parse('2020-01-01'));
    expect(await row(id)).toMatchObject({ version: 7 });
    expect((await syncAudits(id)).map(({ action }) => action)).toEqual(['SYNC_OVERWROTE_LOCAL_EDITS']);

    const app = Fastify();
    try {
      await app.register(sensible);
      app.decorateRequest('userId', '');
      app.decorate('authenticate', async (request: { userId: string }) => { request.userId = actorId; });
      // Read from local history to exercise the already saved snapshot.
      await query('UPDATE user_settings SET confluence_enabled = FALSE WHERE user_id = $1', [actorId]);
      await app.register(pagesVersionRoutes, { prefix: '/api' });
      const list = await app.inject({ url: `/api/pages/${id}/versions` });
      expect(list.statusCode).toBe(200);
      expect(list.json().versions).toContainEqual(expect.objectContaining({ versionNumber: 6, source: 'local', isCurrent: false }));
      const detail = await app.inject({ url: `/api/pages/${id}/versions/6?source=local` });
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject({ title: 'Runbook', bodyHtml: BOB_HTML, bodyText: BOB_TEXT, isCurrent: false });
    } finally {
      await app.close();
    }
  });

  it('refuses a divergent stored version and counts one page failure while the space walk continues', async () => {
    await usePolicy('confluence-wins');
    const page = upstreamPage('vj-divergent');
    upstreamPages.set(page.id, page);
    const other = upstreamPage('vj-next');
    upstreamPages.set(other.id, other);
    const id = await seedSyncedV5(page.id);
    const otherId = await seedSyncedV5(other.id);
    await bobSavesLocally(id);
    const snapshotId = await seedHistory(id, 6, 'Other title', BOB_HTML, BOB_TEXT);
    const before = await pageBytes(id);
    const snapshot = await historyRow(snapshotId);
    const warn = vi.spyOn(logger, 'warn');
    try {
      await __internal.syncSpace(client, actorId, SPACE, undefined, new Date(), new Map(), RUN_1);
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ pagesFailed: 1, total: 2 }), expect.any(String));
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({
        pageId: page.id, localVersion: 6, reason: 'local_edit_snapshot_conflict',
      }), expect.any(String));
    } finally {
      warn.mockRestore();
    }
    expect(await pageBytes(id)).toBe(before);
    expect(await historyRow(snapshotId)).toEqual(snapshot);
    expect(await syncAudits(id)).toEqual([]);
    expect(await row(otherId)).toMatchObject({ version: 7 });
  });

  it('accepts an identical existing snapshot without modifying it', async () => {
    await usePolicy('confluence-wins');
    const page = upstreamPage('vj-identical');
    const id = await seedSyncedV5(page.id);
    await bobSavesLocally(id);
    const snapshotId = await seedHistory(id, 6, 'Runbook', BOB_HTML, BOB_TEXT);
    const snapshot = await historyRow(snapshotId);

    expect((await runSync(page, RUN_1)).pagesUpdated).toBe(1);
    expect(await historyRow(snapshotId)).toEqual(snapshot);
    expect(await snapshots(id)).toHaveLength(1);
  });

  it('refuses a body-less placeholder linked to a baseline', async () => {
    await usePolicy('confluence-wins');
    const page = upstreamPage('vj-baseline');
    const id = await seedSyncedV5(page.id);
    await bobSavesLocally(id);
    const snapshotId = await seedHistory(id, 6, 'v6', null, null);
    await linkBaseline(id, snapshotId);
    const before = await pageBytes(id);
    const snapshot = await historyRow(snapshotId);

    await expect(runSync(page, RUN_1)).rejects.toMatchObject({ reason: 'local_edit_snapshot_conflict' });
    expect(await pageBytes(id)).toBe(before);
    expect(await historyRow(snapshotId)).toEqual(snapshot);
    expect(await syncAudits(id)).toEqual([]);
  });

  it.each(['claim', 'insert', 'snapshot error'] as const)(
    'rolls back the overwrite and history together (%s)',
    async (operation) => {
      await usePolicy('confluence-wins');
      const page = upstreamPage('vj-rollback');
      const id = await seedSyncedV5(page.id);
      await bobSavesLocally(id);
      const snapshotId = operation === 'claim' ? await seedHistory(id, 6, 'v6', null, null) : null;
      const before = await pageBytes(id);
      const snapshot = snapshotId ? await historyRow(snapshotId) : null;
      const target = operation === 'snapshot error' ? 'page_versions' : 'pages';
      const check = operation === 'snapshot error' ? 'version_number <> 6' : 'version <> 7';
      await query(`ALTER TABLE ${target} ADD CONSTRAINT reject_jump_test CHECK (${check}) NOT VALID`);
      try {
        await expect(runSync(page, RUN_1)).rejects.toMatchObject({ code: '23514', constraint: 'reject_jump_test' });
      } finally {
        await query(`ALTER TABLE ${target} DROP CONSTRAINT reject_jump_test`);
      }
      expect(await pageBytes(id)).toBe(before);
      if (snapshotId) {
        expect(await historyRow(snapshotId)).toEqual(snapshot);
      } else {
        expect(await snapshots(id)).toEqual([]);
      }
      expect(await syncAudits(id)).toEqual([]);
    },
  );

  it('updates a routine version jump even if history already holds different content', async () => {
    await usePolicy('confluence-wins');
    const page = upstreamPage('vj-routine-collision', 6);
    const id = await seedSyncedV5(page.id);
    const snapshotId = await seedHistory(id, 5, 'Other title', '<p>Other body</p>', 'Other body', 'confluence');
    const snapshot = await historyRow(snapshotId);

    expect((await runSync(page, RUN_1)).pagesUpdated).toBe(1);
    expect(await row(id)).toMatchObject({ version: 6 });
    expect(await historyRow(snapshotId)).toEqual(snapshot);
    expect(await syncAudits(id)).toEqual([]);
  });

  it.each(['stored', 'collision', 'storage error'] as const)(
    'advances an ahead local counter only when routine history is stored (%s)',
    async (history) => {
      const page = upstreamPage('vj-routine-diverged', 6);
      const id = await seedSyncedV5(page.id);
      await query('UPDATE pages SET version = 7 WHERE id = $1', [id]);
      if (history === 'collision') {
        await seedHistory(id, 7, 'Other title', '<p>Other body</p>', 'Other body');
      }
      if (history === 'storage error') {
        await query('ALTER TABLE page_versions ADD CONSTRAINT reject_routine_snapshot CHECK (version_number <> 7) NOT VALID');
      }
      try {
        expect((await runSync(page, RUN_1)).pagesUpdated).toBe(1);
      } finally {
        if (history === 'storage error') {
          await query('ALTER TABLE page_versions DROP CONSTRAINT reject_routine_snapshot');
        }
      }

      expect(await row(id)).toMatchObject({
        version: history === 'stored' ? 8 : 7, remote_version: 6,
      });
      const expectedBody = history === 'stored' ? '<p>A v5</p>' : '<p>Other body</p>';
      expect(await snapshots(id)).toEqual(history === 'storage error' ? [] : [
        { version_number: 7, body_html: expectedBody },
      ]);
    },
  );

  it.each(['confluence-wins', 'compendiq-wins', 'manual-review'] as const)(
    'without a local edit an upstream version jump stays a routine update with no audit (%s)',
    async (policy) => {
      await usePolicy(policy);
      const cid = `vj-routine-${policy}`;
      const id = await seedSyncedV5(cid);
      await seedCache(cid);
      await seedCollabDoc(id);
      // No local save bumped the row, so a single-step jump v5 → v6 is the version jump here.
      const page = upstreamPage(cid, 6);
      upstreamPages.set(page.id, page);

      const counts = await runSync(page, RUN_1);

      const after = await row(id);
      expect(after.body_html).toContain('A upstream v7');
      expect(after).toMatchObject({ version: 6, local_modified_at: null, conflict_pending: false });
      expect(await syncAudits(id)).toEqual([]);
      expect(await pending(id)).toEqual([]);
      expect(await snapshots(id)).toEqual([{ version_number: 5, body_html: '<p>A v5</p>' }]);
      expect(await cached(cid, 'diagram.png')).toBe('fresh v7 bytes');
      expect(await collabDocStored(id)).toBe(false);
      expect(counts).toEqual({ pagesCreated: 0, pagesUpdated: 1, pagesDeleted: 0 });
    },
  );

  it('a local-edit marker older than last_synced is not a local edit (compendiq-wins applies the jump)', async () => {
    await usePolicy('compendiq-wins');
    const id = await seedSyncedV5('vj-stale-marker');
    await query(`UPDATE pages SET local_modified_at = last_synced - INTERVAL '1 minute', local_modified_by = $2 WHERE id = $1`, [id, bobId]);
    const page = upstreamPage('vj-stale-marker', 6);
    upstreamPages.set(page.id, page);

    await runSync(page, RUN_1);

    expect(await row(id)).toMatchObject({ version: 6, local_modified_at: null });
    expect(await syncAudits(id)).toEqual([]);
  });

  it('compendiq-wins re-evaluates on every run while the body differs: one kept_local audit per run (deliberate steady state)', async () => {
    await usePolicy('compendiq-wins');
    const id = await seedSyncedV5('vj-keep-repeat');
    await bobSavesLocally(id);
    await seedCache('vj-keep-repeat');
    const page = upstreamPage('vj-keep-repeat');
    upstreamPages.set(page.id, page);

    await runSync(page, RUN_1);
    await runSync(page, RUN_2);

    expect((await syncAudits(id)).map((a) => [a.action, a.metadata.resolution, a.metadata.sync_run_id])).toEqual([
      ['SYNC_CONFLICT_DETECTED', 'kept_local', RUN_1],
      ['SYNC_CONFLICT_DETECTED', 'kept_local', RUN_2],
    ]);
    // After the counter advance, the next walk still sees an unpublished body.
    expect(await row(id)).toMatchObject({ body_html: BOB_HTML, version: 7, remote_version: 7 });
    expect(requestedPaths).not.toContain(attachmentList('vj-keep-repeat'));
  });

  it('manual-review stacks one pending version per run while the body differs (deliberate steady state)', async () => {
    await usePolicy('manual-review');
    const id = await seedSyncedV5('vj-queue-repeat');
    await bobSavesLocally(id);
    const page = upstreamPage('vj-queue-repeat');
    upstreamPages.set(page.id, page);

    await runSync(page, RUN_1);
    const renamed = { ...page, title: 'Renamed upstream' };
    upstreamPages.set(page.id, renamed);
    await runSync(renamed, RUN_2);

    expect((await pending(id)).map((p) => [p.confluence_version, p.sync_run_id, p.title])).toEqual([
      [7, RUN_1, page.title], [7, RUN_2, renamed.title],
    ]);
    expect((await syncAudits(id)).map((a) => [a.metadata.resolution, a.metadata.sync_run_id])).toEqual([
      ['queued_for_review', RUN_1],
      ['queued_for_review', RUN_2],
    ]);
    expect(await row(id)).toMatchObject({ body_html: BOB_HTML, version: 7, remote_version: 7, conflict_pending: true });
  });

  it.each(['confluence-wins', 'compendiq-wins', 'manual-review'] as const)(
    'uses the version-jump policy when both sides reach number 6 under %s',
    async (policy) => {
      await usePolicy(policy);
      const id = await seedSyncedV5('vj-equal');
      await bobSavesLocally(id);
      await seedCache('vj-equal');
      await runSync(upstreamPage('vj-equal', 6), RUN_1);

      const after = await row(id);
      expect(after).toMatchObject({ version: policy === 'confluence-wins' ? 7 : 6, remote_version: 6 });
      if (policy === 'confluence-wins') {
        expect(after.body_html).toContain('A upstream');
        expect(await snapshots(id)).toEqual([{ version_number: 6, body_html: BOB_HTML }]);
        expect(requestedPaths).toContain(attachmentList('vj-equal'));
      } else {
        expect(after.body_html).toBe(BOB_HTML);
        expect(await snapshots(id)).toEqual([]);
        expect(requestedPaths).not.toContain(attachmentList('vj-equal'));
      }
      expect(await pending(id)).toHaveLength(policy === 'manual-review' ? 1 : 0);
    },
  );

  it('heals a legacy provider counter down and then back up without lowering the local revision', async () => {
    await usePolicy('compendiq-wins');
    const id = await seedSyncedV5('vj-heal');
    await bobSavesLocally(id);
    await query('UPDATE pages SET remote_version = version WHERE id = $1', [id]);

    await runSync(upstreamPage('vj-heal', 5), RUN_1);
    expect(await row(id)).toMatchObject({ body_html: BOB_HTML, version: 6, remote_version: 5 });
    await runSync(upstreamPage('vj-heal', 6), RUN_2);
    expect(await row(id)).toMatchObject({ body_html: BOB_HTML, version: 6, remote_version: 6 });
    expect(await snapshots(id)).toEqual([]);
  });

  it('leaves the provider counter to a pending publication and retries on the next fetch', async () => {
    const id = await seedSyncedV5('vj-pending-put');
    const intent = await reservePageWriteIntent({
      kind: 'pages.update.confluence',
      pageIds: [id],
      actorId,
      effect: { effectClass: 'remote', confluenceId: 'vj-pending-put', expectedLocalVersion: 5, expectedRemoteVersion: 5 },
    });
    const before = await row(id);

    await runSync(upstreamPage('vj-pending-put', 6), RUN_1);
    expect(await row(id)).toEqual(before);
    expect(await snapshots(id)).toEqual([]);
    expect(requestedPaths).not.toContain(attachmentList('vj-pending-put'));

    await cancelPageWriteIntentBeforeEffect(intent);
    await runSync(upstreamPage('vj-pending-put', 6), RUN_2);
    expect(await row(id)).toMatchObject({ version: 6, remote_version: 6 });
  });

  it('listing restoration cannot unhide a frozen tombstone even without policy debt', async () => {
    const raw = 'frozen-tombstone';
    const id = await seedSyncedV5(raw);
    await query("UPDATE pages SET deleted_at=NOW()-interval '1 day' WHERE id=$1", [id]);
    await linkBaseline(id, await seedHistory(id, 5, 'Runbook', '<p>A v5</p>', 'A v5'));
    await query(
      `UPDATE pages p SET baseline_id=b.id, frozen_version=p.version, frozen_at=NOW(), frozen_by_name='Test',
         freeze_reason='Fixture', freeze_provenance='authenticated_approval', freeze_reported_signatories='[]'
       FROM page_baselines b WHERE p.id=$1 AND b.page_id=p.id`, [id]);
    const before = await pageBytes(id);
    upstreamPages.set(raw, upstreamPage(raw));
    await __internal.detectDeletedPages(client, actorId, SPACE, { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 });
    expect(requestedPaths).toEqual(['/rest/api/content']);
    expect(await pageBytes(id)).toBe(before);
  });

  it('defers a frozen advance, heals an observation at or below local, and retries the advance after thaw', async () => {
    const id = await seedSyncedV5('vj-frozen');
    const snapshotId = await seedHistory(id, 5, 'Runbook', '<p>A v5</p>', 'A v5');
    await linkBaseline(id, snapshotId);
    const { rows: [frozen] } = await query<{ baseline_id: string; lifecycle_revision: string }>(
      `UPDATE pages p SET baseline_id = b.id, frozen_version = p.version, frozen_at = NOW(),
             frozen_by_name = 'Test', freeze_reason = 'Fixture',
             freeze_provenance = 'authenticated_approval', freeze_reported_signatories = '[]'
         FROM page_baselines b WHERE p.id = $1 AND b.page_id = p.id
         RETURNING p.baseline_id, p.lifecycle_revision::text`, [id],
    );
    const before = await row(id);

    await runSync(upstreamPage('vj-frozen', 7), RUN_1);
    expect(await row(id)).toEqual(before);
    await runSync(upstreamPage('vj-frozen', 4), RUN_2);
    expect(await row(id)).toEqual({ ...before, remote_version: 4 });
    expect(await snapshots(id)).toEqual([{ version_number: 5, body_html: '<p>A v5</p>' }]);

    await unfreezePage(id, actorId, {
      reason: 'Resume synchronization',
      expectedBaselineId: frozen!.baseline_id,
      expectedLifecycleRevision: frozen!.lifecycle_revision,
    });
    await runSync(upstreamPage('vj-frozen', 7), RUN_1);
    expect(await row(id)).toMatchObject({ version: 7, remote_version: 7, body_html: expect.stringContaining('A upstream') });
  });

  it('a local save that lands while attachments download is not overwritten by that run; the next run decides on it', async () => {
    await usePolicy('confluence-wins');
    const id = await seedSyncedV5('vj-race');
    await seedCache('vj-race');
    const page = upstreamPage('vj-race');
    upstreamPages.set(page.id, page);
    const raceHtml = '<p>BOB EDIT DURING DOWNLOAD</p>';
    beforeAttachmentList = async (confluenceId) => {
      if (confluenceId === 'vj-race') await bobSavesLocally(id, raceHtml, 'BOB EDIT DURING DOWNLOAD');
    };

    const first = await runSync(page, RUN_1);

    expect((await row(id)).body_html).toBe(raceHtml);
    expect(await row(id)).toMatchObject({ version: 6 });
    expect(await syncAudits(id)).toEqual([]);
    expect(await snapshots(id)).toEqual([]);
    expect(first).toEqual({ pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 });
    expect(requestedPaths).toContain(restrictionFetch('vj-race'));

    beforeAttachmentList = null;
    const second = await runSync(page, RUN_2);

    expect(await row(id)).toMatchObject({ version: 7, local_modified_at: null });
    expect(await snapshots(id)).toContainEqual({ version_number: 6, body_html: raceHtml });
    expect((await syncAudits(id)).map((a) => [a.action, a.metadata.sync_run_id])).toEqual([
      ['SYNC_OVERWROTE_LOCAL_EDITS', RUN_2],
    ]);
    expect(second.pagesUpdated).toBe(1);
  });

  it('a concurrent writer that advances the row past the incoming version wins: no download, no version regression', async () => {
    await usePolicy('confluence-wins');
    const id = await seedSyncedV5('vj-advanced');
    await seedCache('vj-advanced');
    const page = upstreamPage('vj-advanced');
    upstreamPages.set(page.id, page);

    const blocker = await getPool().connect();
    let syncing: Promise<unknown> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [id]);
      syncing = runSync(page, RUN_1);
      await expect.poll(async () => {
        const waiting = await query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        return waiting.rows[0]!.n;
      }, { timeout: 10_000 }).toBeGreaterThan(0);
      await blocker.query(
        `UPDATE pages SET version = 8, remote_version = 8, body_html = '<p>A v8 from another run</p>', body_text = 'A v8 from another run',
                last_synced = NOW(), local_modified_at = NULL, local_modified_by = NULL
          WHERE id = $1`,
        [id],
      );
      await blocker.query('COMMIT');
      await syncing;
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
      await syncing?.catch(() => undefined);
    }

    expect((await row(id)).version).toBe(8);
    expect((await row(id)).body_html).toBe('<p>A v8 from another run</p>');
    expect(requestedPaths).not.toContain(attachmentList('vj-advanced'));
    expect(requestedPaths).toContain(restrictionFetch('vj-advanced'));
    expect(await cached('vj-advanced', 'diagram.png')).toBe('stale v5 bytes');
  });

  it.each([
    ['compendiq-wins', 'kept_local'],
    ['manual-review', 'queued_for_review'],
  ] as const)('a title-only local edit with an equal body is a local edit on a version jump: %s gives %s', async (policy, resolution) => {
    await usePolicy(policy);
    const cid = `vj-title-${policy}`;
    const id = await seedRenamedLocally(cid);
    requestedPaths.length = 0;
    const page = upstreamPage(cid, 8, 'Alice upstream title');
    upstreamPages.set(cid, page);

    const counts = await runSync(page, RUN_2);

    const after = await row(id);
    expect(after).toMatchObject({ title: 'Bob local title', version: 8, remote_version: 8, conflict_pending: policy === 'manual-review' });
    expect(after.local_modified_at).not.toBeNull();
    expect((await syncAudits(id)).map((a) => [a.action, a.metadata.policy, a.metadata.resolution, a.metadata.sync_run_id]))
      .toEqual([['SYNC_CONFLICT_DETECTED', policy, resolution, RUN_2]]);
    expect((await pending(id)).map((p) => [p.confluence_version, p.sync_run_id, p.title]))
      .toEqual(policy === 'manual-review' ? [[8, RUN_2, page.title]] : []);
    expect(requestedPaths).not.toContain(attachmentList(cid));
    expect(requestedPaths).toContain(restrictionFetch(cid));
    expect(counts).toEqual({ pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 });
  });

  it('a title-only local edit with an equal body is overwritten with SYNC_OVERWROTE_LOCAL_EDITS under confluence-wins', async () => {
    await usePolicy('confluence-wins');
    const id = await seedRenamedLocally('vj-title-overwrite');
    const page = upstreamPage('vj-title-overwrite', 8, 'Alice upstream title');
    upstreamPages.set(page.id, page);

    const counts = await runSync(page, RUN_2);

    expect((await syncAudits(id)).map((a) => [a.action, a.metadata.sync_run_id]))
      .toEqual([['SYNC_OVERWROTE_LOCAL_EDITS', RUN_2]]);
    expect(await row(id)).toMatchObject({ title: 'Alice upstream title', version: 8, local_modified_at: null });
    expect(await snapshotTitles(id)).toContainEqual({ version_number: 7, title: 'Bob local title' });
    expect(counts.pagesUpdated).toBe(1);
  });

  it('keeps a title-only local edit when history holds a different title with the same body', async () => {
    await usePolicy('confluence-wins');
    const id = await seedRenamedLocally('vj-title-refused');
    const page = upstreamPage('vj-title-refused', 8, 'Alice upstream title');
    const { body_html, body_text } = await row(id);
    const snapshotId = await seedHistory(id, 7, 'v7', body_html, body_text);
    const snapshot = await historyRow(snapshotId);
    const before = await pageBytes(id);

    await expect(runSync(page, RUN_2)).rejects.toMatchObject({ reason: 'local_edit_snapshot_conflict' });
    expect(await pageBytes(id)).toBe(before);
    expect(await historyRow(snapshotId)).toEqual(snapshot);
    expect(await syncAudits(id)).toEqual([]);
  });

  it.each([false, true])(
    'a local save unchanged from upstream stays routine (history collision: %s)',
    async (historyCollision) => {
      await usePolicy('compendiq-wins');
      const id = await seedSyncedV5('vj-unchanged-save');
      const v6 = upstreamPage('vj-unchanged-save', 6);
      upstreamPages.set(v6.id, v6);
      await runSync(v6, RUN_1);
      // Bob saves without changing title or body (e.g. an edit he reverted).
      await query(
        `UPDATE pages SET version = version + 1,
                local_modified_at = last_synced + INTERVAL '1 second', local_modified_by = $2
          WHERE id = $1`,
        [id, bobId],
      );
      const localBody = (await row(id)).body_html;
      const snapshotId = historyCollision
        ? await seedHistory(id, 7, 'Earlier content', '<p>Earlier content</p>', 'Earlier content')
        : null;
      const before = snapshotId ? await historyRow(snapshotId) : null;
      const page = upstreamPage('vj-unchanged-save', 8);
      upstreamPages.set(page.id, page);

      const counts = await runSync(page, RUN_2);

      expect(await row(id)).toMatchObject({ title: 'Runbook', version: 8, local_modified_at: null });
      if (snapshotId) {
        expect(await historyRow(snapshotId)).toEqual(before);
      } else {
        expect(await snapshots(id)).toContainEqual({ version_number: 7, body_html: localBody });
      }
      expect(await syncAudits(id)).toEqual([]);
      expect(counts.pagesUpdated).toBe(1);
    },
  );

  it('a publication whose collaborative-row delete fails rolls back as a whole: nothing is overwritten or audited (#2034)', async () => {
    await usePolicy('confluence-wins');
    const id = await seedSyncedV5('vj-collab-fault');
    await bobSavesLocally(id);
    const before = await row(id);
    const page = upstreamPage('vj-collab-fault');
    upstreamPages.set(page.id, page);
    await query(`CREATE FUNCTION vj_fail_collab_invalidate() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'collab invalidate fault'; END $$;
      CREATE TRIGGER vj_fail_collab_invalidate BEFORE DELETE ON page_collaborative_docs
      FOR EACH STATEMENT EXECUTE FUNCTION vj_fail_collab_invalidate()`);
    try {
      await expect(runSync(page, RUN_1)).rejects.toThrow('collab invalidate fault');
    } finally {
      await query('DROP TRIGGER vj_fail_collab_invalidate ON page_collaborative_docs; DROP FUNCTION vj_fail_collab_invalidate()');
    }

    // The lineage ends inside the publication transaction: the body, the local
    // edit's history snapshot and the row delete commit together or not at all.
    expect(await row(id)).toEqual(before);
    expect(await snapshots(id)).toEqual([]);
    expect(await syncAudits(id)).toEqual([]);

    // The next walk publishes it, and the overwrite is on record then.
    await runSync(page, RUN_2);
    expect(await row(id)).toMatchObject({ version: 7, local_modified_at: null });
    expect((await syncAudits(id)).map((a) => a.action)).toEqual(['SYNC_OVERWROTE_LOCAL_EDITS']);
  });

  it.each(['compendiq-wins', 'manual-review'] as const)(
    'an upstream-only rename with an equal body and no local edit stays a routine version jump (%s)',
    async (policy) => {
      await usePolicy(policy);
      const cid = `vj-upstream-rename-${policy}`;
      const id = await seedSyncedV5(cid);
      const v6 = upstreamPage(cid, 6);
      upstreamPages.set(cid, v6);
      await runSync(v6, RUN_1);
      const page = upstreamPage(cid, 7, 'Alice renamed upstream');
      upstreamPages.set(cid, page);

      const counts = await runSync(page, RUN_2);

      expect(await row(id)).toMatchObject({
        title: 'Alice renamed upstream', version: 7, local_modified_at: null, conflict_pending: false,
      });
      expect(await syncAudits(id)).toEqual([]);
      expect(await pending(id)).toEqual([]);
      expect(counts.pagesUpdated).toBe(1);
    },
  );

  it('the skip exit still publishes the AI policy the walk observed, so a restrictive label is not lost', async () => {
    await usePolicy('confluence-wins');
    await setAiPolicyEnforcementForTest(true);
    try {
      const id = await seedSyncedV5('vj-race-policy');
      await seedCache('vj-race-policy');
      const page: ConfluencePage = {
        ...upstreamPage('vj-race-policy'),
        metadata: { labels: { results: [{ name: 'no-ai' }] } },
      };
      upstreamPages.set(page.id, page);
      beforeAttachmentList = async (confluenceId) => {
        if (confluenceId === 'vj-race-policy') await bobSavesLocally(id, '<p>EDIT DURING DOWNLOAD</p>', 'EDIT DURING DOWNLOAD');
      };

      const counts = await runSync(page, RUN_1);

      // No content write on the skip exit, but the restrictive label of this walk is applied.
      expect(await row(id)).toMatchObject({ body_html: '<p>EDIT DURING DOWNLOAD</p>', version: 6 });
      expect((await query<{ ai_policy: string }>('SELECT ai_policy FROM pages WHERE id = $1', [id])).rows[0]!.ai_policy)
        .toBe('none');
      expect(counts).toEqual({ pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 });
    } finally {
      await setAiPolicyEnforcementForTest(false);
    }
  });

  it('a row that regains the Confluence id after the upsert took its lifecycle locks is skipped: nothing is published or deleted without its lock (#2034)', async () => {
    await usePolicy('confluence-wins');
    await setAiPolicyEnforcementForTest(true);
    const holder = await getPool().connect();
    let syncing: Promise<{ pagesCreated: number; pagesUpdated: number; pagesDeleted: number }> | undefined;
    try {
      const id = await seedSyncedV5('vj-flip');
      const otherId = await seedSyncedV5('vj-flip-other');
      await seedCollabDoc(id);
      const page: ConfluencePage = {
        ...upstreamPage('vj-flip'),
        metadata: { labels: { results: [{ name: 'no-ai' }] } },
      };
      upstreamPages.set(page.id, page);
      // After the conflict decision the id sits on another row, whose lifecycle
      // lock the upsert transaction therefore waits for.
      beforeAttachmentList = async (confluenceId) => {
        if (confluenceId !== 'vj-flip') return;
        beforeAttachmentList = null;
        await query(`UPDATE pages SET confluence_id = 'vj-flip-parked' WHERE id = $1`, [id]);
        await query(`UPDATE pages SET confluence_id = 'vj-flip' WHERE id = $1`, [otherId]);
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock($1, $2)', [PAGE_LIFECYCLE_LOCK_KEY, otherId]);
      };

      syncing = runSync(page, RUN_1);
      await expect.poll(async () => {
        const waiting = await query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks
            WHERE locktype = 'advisory' AND classid = $1 AND objid = $2 AND objsubid = 2 AND NOT granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          [PAGE_LIFECYCLE_LOCK_KEY, otherId],
        );
        return waiting.rows[0]!.n;
      }, { timeout: 10_000 }).toBe(1);
      // Out-of-protocol SQL (an online installer waits on the binding pin)
      // gives the decided row the key again. It is not the planned PK.
      await query(`UPDATE pages SET confluence_id = 'vj-flip-other' WHERE id = $1`, [otherId]);
      await query(`UPDATE pages SET confluence_id = 'vj-flip' WHERE id = $1`, [id]);
      await holder.query('ROLLBACK');
      await expect(syncing).rejects.toMatchObject({ reason: 'binding_lost' });

      expect(await row(id)).toMatchObject({ body_html: '<p>A v5</p>', version: 5, remote_version: 5 });
      expect(await row(otherId)).toMatchObject({ body_html: '<p>A v5</p>', version: 5, remote_version: 5 });
      expect(await collabDocStored(id)).toBe(true);
      expect(await snapshots(id)).toEqual([]);
      expect(await syncAudits(id)).toEqual([]);
      expect((await query('SELECT policy, applied_at FROM ai_policy_deferred_ingestion WHERE source_id=$1', [page.id])).rows)
        .toEqual([{ policy: 'none', applied_at: null }]);
      // Not even a policy tighten may target a replacement without its
      // lifecycle. The exact-row lookup never locks this row.
      expect((await query<{ ai_policy: string }>('SELECT ai_policy FROM pages WHERE id = $1', [id])).rows[0]!.ai_policy)
        .toBe('all');

      // The next walk holds the row's lock and publishes.
      page.metadata!.labels!.results = [];
      const next = await runSync(page, RUN_2);
      expect(await row(id)).toMatchObject({ version: 7, remote_version: 7 });
      expect((await query('SELECT ai_policy FROM pages WHERE id=$1', [id])).rows[0]!.ai_policy).toBe('none');
      expect(await collabDocStored(id)).toBe(false);
      expect(next.pagesUpdated).toBe(1);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
      await syncing?.catch(() => undefined);
      await setAiPolicyEnforcementForTest(false);
    }
  });

  // #2091 — the same page state (6 local, 5 remote) reached without an upstream
  // version change: the incremental window re-fetches an upstream edit for 24 h,
  // a full walk after a standalone period, and the draw.io retry on every run.
  describe('#2091 version-unchanged overwrite', () => {
    const FIVE_STORAGE = '<p>Confluence five, edited upstream</p>';
    const SENTINEL = 'SENTINEL-2091-MUST-NOT-BE-LOGGED';

    function upstreamV5(confluenceId: string, storage = FIVE_STORAGE, title = 'Runbook'): ConfluencePage {
      return { ...upstreamPage(confluenceId, 5, title), body: { storage: { value: storage } } };
    }

    async function historyRows(pageId: number) {
      const r = await query<{ source: string; version_number: number; title: string | null; body_html: string | null; body_text: string | null }>(
        'SELECT source, version_number, title, body_html, body_text FROM page_versions WHERE page_id = $1 ORDER BY source, version_number',
        [pageId],
      );
      return r.rows;
    }

    /** The page row without the restriction mirror stamp, which a held page legitimately gains. */
    async function heldBytes(pageId: number): Promise<string> {
      const r = await query<{ bytes: string }>(
        `SELECT (to_jsonb(p) - 'restrictions_synced_at')::text AS bytes FROM pages p WHERE id = $1`, [pageId],
      );
      return r.rows[0]!.bytes;
    }

    async function restrictionsMirrored(pageId: number): Promise<boolean> {
      const r = await query<{ done: boolean }>('SELECT restrictions_synced_at IS NOT NULL AS done FROM pages WHERE id = $1', [pageId]);
      return r.rows[0]!.done;
    }

    async function aiPolicy(pageId: number): Promise<string> {
      return (await query<{ ai_policy: string }>('SELECT ai_policy FROM pages WHERE id = $1', [pageId])).rows[0]!.ai_policy;
    }

    /** All logger output of one action, serialized the way a log sink sees it (errors with every own field). */
    async function loggedDuring(action: () => Promise<unknown>): Promise<{ text: string; calls: unknown[][] }> {
      const spies = (['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const).map((level) => vi.spyOn(logger, level));
      try {
        await action();
        const calls = spies.flatMap((spy) => spy.mock.calls as unknown[][]);
        const text = JSON.stringify(calls, (_key, value: unknown) => (
          value instanceof Error
            ? { name: value.name, message: value.message, stack: value.stack, ...value }
            : value
        ));
        return { text, calls };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    }

    it('confluence-wins saves the local edit as Local history and moves the live version past it', async () => {
      await usePolicy('confluence-wins');
      const page = upstreamV5('vu-overwrite');
      const id = await seedSyncedV5(page.id);
      await bobSavesLocally(id);
      await seedCollabDoc(id);
      expect(await row(id)).toMatchObject({ version: 6, remote_version: 5 });

      const counts = await runSync(page, RUN_1);

      expect(await row(id)).toMatchObject({
        body_html: expect.stringContaining('Confluence five'),
        version: 7, remote_version: 5, local_modified_at: null, local_modified_by: null, conflict_pending: false,
      });
      expect(await historyRows(id)).toEqual([
        { source: 'local', version_number: 6, title: 'Runbook', body_html: BOB_HTML, body_text: BOB_TEXT },
      ]);
      expect(counts).toEqual({ pagesCreated: 0, pagesUpdated: 1, pagesDeleted: 0 });
      expect(await collabDocStored(id)).toBe(false);
      const audits = await syncAudits(id);
      expect(audits.map((a) => a.action)).toEqual(['SYNC_OVERWROTE_LOCAL_EDITS']);
      expect(audits[0]!.metadata).toMatchObject({ confluence_id: page.id, policy: 'confluence-wins', sync_run_id: RUN_1 });
      expect(requestedPaths).toContain(restrictionFetch(page.id));

      const app = Fastify();
      try {
        await app.register(sensible);
        app.decorateRequest('userId', '');
        app.decorate('authenticate', async (request: { userId: string }) => { request.userId = actorId; });
        await query('UPDATE user_settings SET confluence_enabled = FALSE WHERE user_id = $1', [actorId]);
        await app.register(pagesVersionRoutes, { prefix: '/api' });
        const list = await app.inject({ url: `/api/pages/${id}/versions` });
        expect(list.statusCode).toBe(200);
        expect(list.json().versions).toContainEqual(expect.objectContaining({ versionNumber: 6, source: 'local', isCurrent: false }));
        const detail = await app.inject({ url: `/api/pages/${id}/versions/6?source=local` });
        expect(detail.json()).toMatchObject({ title: 'Runbook', bodyHtml: BOB_HTML, bodyText: BOB_TEXT, isCurrent: false });
      } finally {
        await app.close();
      }
      // An editor that loaded version 6 now sends a stale version: the route's
      // `version < current` refusal (pages-crud) applies. The PUT itself is
      // covered by the epic's combined scenario, not here.
    });

    it('stores the title the local edit had, not the upstream one', async () => {
      await usePolicy('confluence-wins');
      const page = upstreamV5('vu-title', FIVE_STORAGE, 'Upstream title');
      const id = await seedSyncedV5(page.id);
      await bobSavesLocally(id);
      await query(`UPDATE pages SET title = 'Bob title' WHERE id = $1`, [id]);

      await runSync(page, RUN_1);

      expect(await row(id)).toMatchObject({ title: 'Upstream title', version: 7 });
      expect(await snapshotTitles(id)).toEqual([{ version_number: 6, title: 'Bob title' }]);
    });

    it('claims an unlinked body-less local:6 placeholder', async () => {
      await usePolicy('confluence-wins');
      const page = upstreamV5('vu-claim');
      const id = await seedSyncedV5(page.id);
      await bobSavesLocally(id);
      const snapshotId = await seedHistory(id, 6, 'v6', null, null);

      await runSync(page, RUN_1);

      const claimed = await historyRow(snapshotId);
      expect(claimed).toMatchObject({ title: 'Runbook', body_html: BOB_HTML, body_text: BOB_TEXT });
      expect(claimed.synced_at.getTime()).toBeGreaterThan(Date.parse('2020-01-01'));
      expect(await row(id)).toMatchObject({ version: 7, remote_version: 5 });
    });

    it('accepts an identical existing local:6 without touching it', async () => {
      await usePolicy('confluence-wins');
      const page = upstreamV5('vu-identical');
      const id = await seedSyncedV5(page.id);
      await bobSavesLocally(id);
      const snapshotId = await seedHistory(id, 6, 'Runbook', BOB_HTML, BOB_TEXT);
      const snapshot = await historyRow(snapshotId);

      expect((await runSync(page, RUN_1)).pagesUpdated).toBe(1);

      expect(await historyRow(snapshotId)).toEqual(snapshot);
      expect(await snapshots(id)).toHaveLength(1);
      expect(await row(id)).toMatchObject({ version: 7, remote_version: 5 });
    });

    it('holds a divergent local:6, counts one page failure, still restricts, and the walk continues', async () => {
      await usePolicy('confluence-wins');
      const page = upstreamV5('vu-divergent');
      const sibling = upstreamV5('vu-sibling', '<p>Sibling confluence five</p>');
      upstreamPages.set(page.id, page);
      upstreamPages.set(sibling.id, sibling);
      const id = await seedSyncedV5(page.id);
      const siblingId = await seedSyncedV5(sibling.id);
      await bobSavesLocally(id);
      const snapshotId = await seedHistory(id, 6, 'Other title', BOB_HTML, BOB_TEXT);
      const before = await heldBytes(id);
      const snapshot = await historyRow(snapshotId);

      const logs = await loggedDuring(() => __internal.syncSpace(client, actorId, SPACE, undefined, new Date(), new Map(), RUN_1));

      expect(logs.calls).toContainEqual([
        expect.objectContaining({ pageId: page.id, localVersion: 6, reason: 'local_edit_snapshot_conflict' }),
        expect.any(String),
      ]);
      expect(logs.calls).toContainEqual([expect.objectContaining({ pagesFailed: 1, total: 2 }), expect.any(String)]);
      expect(await heldBytes(id)).toBe(before);
      expect(await row(id)).toMatchObject({ body_html: BOB_HTML, version: 6, local_modified_by: bobId });
      expect(await historyRow(snapshotId)).toEqual(snapshot);
      expect(await syncAudits(id)).toEqual([]);
      expect(await row(siblingId)).toMatchObject({ body_html: expect.stringContaining('Sibling confluence five'), version: 5 });
      expect(requestedPaths).toContain(restrictionFetch(page.id));
      expect(await restrictionsMirrored(id)).toBe(true);
    });

    it('holds a body-less placeholder linked to a baseline the same way', async () => {
      await usePolicy('confluence-wins');
      const page = upstreamV5('vu-baseline');
      const id = await seedSyncedV5(page.id);
      await bobSavesLocally(id);
      const snapshotId = await seedHistory(id, 6, 'v6', null, null);
      await linkBaseline(id, snapshotId);
      const before = await heldBytes(id);
      const snapshot = await historyRow(snapshotId);

      await expect(runSync(page, RUN_1)).rejects.toMatchObject({ reason: 'local_edit_snapshot_conflict' });

      expect(await heldBytes(id)).toBe(before);
      expect(await historyRow(snapshotId)).toEqual(snapshot);
      expect(await syncAudits(id)).toEqual([]);
      expect(requestedPaths).toContain(restrictionFetch(page.id));
    });

    it('a refusal still publishes the restrictive AI policy of this walk', async () => {
      await usePolicy('confluence-wins');
      await setAiPolicyEnforcementForTest(true);
      try {
        const page: ConfluencePage = { ...upstreamV5('vu-policy'), metadata: { labels: { results: [{ name: 'no-ai' }] } } };
        const id = await seedSyncedV5(page.id);
        await bobSavesLocally(id);
        await seedHistory(id, 6, 'Other title', BOB_HTML, BOB_TEXT);

        await expect(runSync(page, RUN_1)).rejects.toMatchObject({ reason: 'local_edit_snapshot_conflict' });

        expect(await aiPolicy(id)).toBe('none');
        expect(await row(id)).toMatchObject({ body_html: BOB_HTML, version: 6 });
        expect(requestedPaths).toContain(restrictionFetch(page.id));
      } finally {
        await setAiPolicyEnforcementForTest(false);
      }
    });

    it.each(['claim', 'insert'] as const)(
      'a SQL failure of the snapshot (%s) holds the page, keeps restriction sync and logs only a fixed class',
      async (operation) => {
        await usePolicy('confluence-wins');
        const page = upstreamV5('vu-sql-failure');
        const id = await seedSyncedV5(page.id);
        await bobSavesLocally(id, `<p>${SENTINEL}</p>`, SENTINEL);
        const snapshotId = operation === 'claim' ? await seedHistory(id, 6, 'v6', null, null) : null;
        const before = await heldBytes(id);
        const snapshot = snapshotId ? await historyRow(snapshotId) : null;
        await query('ALTER TABLE page_versions ADD CONSTRAINT reject_snapshot_2091 CHECK (version_number <> 6) NOT VALID');
        try {
          // The database error itself quotes the row: the test is meaningless if it did not.
          await expect(query(
            `INSERT INTO page_versions (page_id, source, version_number, title, body_html) VALUES ($1, 'confluence', 6, 't', $2)`,
            [id, SENTINEL],
          )).rejects.toMatchObject({ code: '23514', detail: expect.stringContaining(SENTINEL) });

          let failure: unknown;
          const logs = await loggedDuring(async () => {
            failure = await runSync(page, RUN_1).catch((err: unknown) => err);
            requestedPaths.length = 0;
            await __internal.syncSpace(client, actorId, SPACE, undefined, new Date(), new Map(), RUN_2);
          });

          expect(failure).toMatchObject({ reason: 'local_edit_snapshot_failed' });
          expect(String((failure as Error).message)).not.toContain(SENTINEL);
          expect(logs.calls).toContainEqual([
            { pageId: page.id, localVersion: 6, reason: 'local_edit_snapshot_failed', sqlState: '23514' },
            expect.any(String),
          ]);
          expect(logs.text).not.toContain(SENTINEL);
          expect(requestedPaths).toContain(restrictionFetch(page.id));
        } finally {
          await query('ALTER TABLE page_versions DROP CONSTRAINT reject_snapshot_2091');
        }
        expect(await heldBytes(id)).toBe(before);
        if (snapshot) expect(await historyRow(snapshotId!)).toEqual(snapshot);
        else expect(await snapshots(id)).toEqual([]);
        expect(await syncAudits(id)).toEqual([]);
      },
    );

    it.each(['claim', 'insert'] as const)(
      'a failure of the overwrite after the snapshot (%s) rolls the history back with the page',
      async (operation) => {
        await usePolicy('confluence-wins');
        const page = upstreamV5('vu-rollback');
        const id = await seedSyncedV5(page.id);
        await bobSavesLocally(id);
        const snapshotId = operation === 'claim' ? await seedHistory(id, 6, 'v6', null, null) : null;
        const before = await heldBytes(id);
        const snapshot = snapshotId ? await historyRow(snapshotId) : null;
        await query('ALTER TABLE pages ADD CONSTRAINT reject_overwrite_2091 CHECK (version <> 7) NOT VALID');
        try {
          await expect(runSync(page, RUN_1)).rejects.toMatchObject({ code: '23514', constraint: 'reject_overwrite_2091' });
        } finally {
          await query('ALTER TABLE pages DROP CONSTRAINT reject_overwrite_2091');
        }
        expect(await heldBytes(id)).toBe(before);
        if (snapshot) expect(await historyRow(snapshotId!)).toEqual(snapshot);
        else expect(await snapshots(id)).toEqual([]);
        expect(await syncAudits(id)).toEqual([]);
      },
    );

    it('without a local edit the overwrite stays a routine update: no history, level counter, no audit', async () => {
      await usePolicy('confluence-wins');
      const page = upstreamV5('vu-routine');
      const id = await seedSyncedV5(page.id);

      const counts = await runSync(page, RUN_1);

      expect(await row(id)).toMatchObject({ body_html: expect.stringContaining('Confluence five'), version: 5, remote_version: 5 });
      expect(await snapshots(id)).toEqual([]);
      expect(await syncAudits(id)).toEqual([]);
      expect(counts.pagesUpdated).toBe(1);
    });

    it('an equal body with a local rename is unchanged: title kept, no history, nothing updated', async () => {
      await usePolicy('confluence-wins');
      const page = upstreamV5('vu-rename', '<p>A v5</p>');
      const id = await seedSyncedV5(page.id);
      await query(
        `UPDATE pages SET title = 'Bob local title', version = version + 1,
                local_modified_at = last_synced + INTERVAL '1 second', local_modified_by = $2 WHERE id = $1`,
        [id, bobId],
      );

      const counts = await runSync(page, RUN_1);

      expect(await row(id)).toMatchObject({ title: 'Bob local title', version: 6 });
      expect(await snapshots(id)).toEqual([]);
      expect(counts.pagesUpdated).toBe(0);
    });

    it.each(['compendiq-wins', 'manual-review'] as const)('%s with a local edit takes no snapshot', async (policy) => {
      await usePolicy(policy);
      const page = upstreamV5(`vu-${policy}`);
      const id = await seedSyncedV5(page.id);
      await bobSavesLocally(id);

      await runSync(page, RUN_1);

      expect(await row(id)).toMatchObject({ body_html: BOB_HTML, version: 6 });
      expect(await snapshots(id)).toEqual([]);
    });

    it('a frozen page is held, never overwritten or snapshotted', async () => {
      await usePolicy('confluence-wins');
      const page = upstreamV5('vu-frozen');
      const id = await seedSyncedV5(page.id);
      await bobSavesLocally(id);
      const snapshotId = await seedHistory(id, 5, 'Runbook', '<p>A v5</p>', 'A v5');
      await linkBaseline(id, snapshotId);
      await query(
        `UPDATE pages p SET baseline_id = b.id, frozen_version = p.version, frozen_at = NOW(),
                frozen_by_name = 'Test', freeze_reason = 'Fixture',
                freeze_provenance = 'authenticated_approval', freeze_reported_signatories = '[]'
          FROM page_baselines b WHERE p.id = $1 AND b.page_id = p.id`, [id],
      );
      const before = await row(id);

      await runSync(page, RUN_1);

      expect(await row(id)).toEqual(before);
      expect(await snapshots(id)).toEqual([{ version_number: 5, body_html: '<p>A v5</p>' }]);
      expect(await syncAudits(id)).toEqual([]);
    });
  });
});
