import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { setImmediate as nextEventLoopTurn } from 'node:timers/promises';
import type { PoolClient } from 'pg';
import { createClient, type RedisClientType } from 'redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { request } from 'undici';
import type * as Undici from 'undici';
import type { WebSocket } from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import {
  isDbAvailable,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
  waitForDatabaseCondition,
} from '../../../test-db-helper.js';
import { isRedisAvailable } from '../../../test-redis-helper.js';
import { attachmentCacheDir } from '../../../core/services/attachment-store.js';
import { resolveBulkSelection } from '../../../core/services/bulk-page-selection.js';
import { getPool, query } from '../../../core/db/postgres.js';
import { assertNoLiveCollabRoom } from '../../../core/services/collab-guard.js';
import {
  type CollabRuntime,
  collabDocChannel,
  createCollabRuntime,
  getDefaultCollabRuntime,
  initCollabBus,
} from '../../../core/services/collab-room-service.js';
import { setRedisClient } from '../../../core/services/redis-cache.js';
import {
  type RuntimeQuiescenceAcknowledgment,
  fencePageWriterRuntime,
  quiescePageWriterRuntime,
  reconcilePageWriteIntent,
  withPageWriteTransaction,
} from '../../../core/services/page-write-admission.js';
import { encryptPat } from '../../../core/utils/crypto.js';
import { registerOrdinaryPageWriteReconcilers } from './ordinary-page-write-reconciler.js';

vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof Undici>()),
  request: vi.fn(),
}));

const mockRequest = vi.mocked(request);
const [dbAvailable, redisAvailable] = await Promise.all([isDbAvailable(), isRedisAvailable()]);
let redis: RedisClientType;
let closeCollabBus: (() => Promise<void>) | undefined;
let cacheKey: string | null = null;

function jsonResponse(data: unknown, statusCode = 200) {
  return {
    statusCode,
    headers: {},
    body: { text: async () => JSON.stringify(data) },
  };
}

async function seedRecoveryActor(prefix: string): Promise<string> {
  const suffix = randomUUID();
  const actor = await query<{ id: string }>(
    `INSERT INTO users (username, email, password_hash, role)
     VALUES ($1, $2, 'x', 'user') RETURNING id`,
    [`${prefix}-${suffix}`, `${suffix}@test.invalid`],
  );
  const actorId = actor.rows[0]!.id;
  await query(
    `INSERT INTO spaces (space_key, space_name) VALUES ('REC', 'Recovery')
     ON CONFLICT (space_key) DO NOTHING`,
  );
  const role = await query<{ id: number }>(
    `INSERT INTO roles (name, display_name, permissions)
     VALUES ($1, 'Recovery writer', ARRAY['read', 'write', 'delete']) RETURNING id`,
    [`${prefix}-writer-${suffix}`],
  );
  await query(
    `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id)
     VALUES ('REC', 'user', $1, $2)`,
    [actorId, role.rows[0]!.id],
  );
  await query(
    `INSERT INTO user_settings (user_id, confluence_url, confluence_pat)
     VALUES ($1, 'https://confluence.example.com', $2)`,
    [actorId, encryptPat('recovery-pat')],
  );
  return actorId;
}

async function seedRecoveryAdmin(prefix: string): Promise<string> {
  const suffix = randomUUID();
  const admin = await query<{ id: string }>(
    `INSERT INTO users (username, email, password_hash, role)
     VALUES ($1, $2, 'x', 'admin') RETURNING id`,
    [`${prefix}-admin-${suffix}`, `${suffix}@admin.test.invalid`],
  );
  return admin.rows[0]!.id;
}

async function seedFencedRuntime(actorId: string): Promise<string> {
  const runtimeId = `dead-${randomUUID()}`;
  await query(
    `INSERT INTO page_writer_runtimes
       (runtime_id, deployment_identity, fenced_at, fenced_by, fence_reason, fence_proof)
     VALUES ($1, $2::jsonb, NOW(), $3, 'Verified dead writer for recovery', $4::jsonb)`,
    [
      runtimeId,
      JSON.stringify({ host: 'test-host', pid: 999999, startedAt: new Date().toISOString() }),
      actorId,
      JSON.stringify({ kind: 'verified_local_termination', deploymentIdentity: { host: 'test-host' } }),
    ],
  );
  return runtimeId;
}

async function seedPendingLabelIntent(input: {
  remoteStarted: boolean;
  remoteCompleted: boolean;
}): Promise<{ actorId: string; recoveryAdminId: string; intentId: string; pageId: number }> {
  const actorId = await seedRecoveryActor('label-recovery');
  const recoveryAdminId = await seedRecoveryAdmin('label-recovery');
  const page = await query<{
    id: number;
    content_revision: string;
    lifecycle_revision: string;
  }>(
    `INSERT INTO pages
       (confluence_id, space_key, title, labels, source, visibility, created_by_user_id)
     VALUES ('remote-label-page', 'REC', 'Label recovery', ARRAY['before'],
             'confluence', 'private', $1)
     RETURNING id, content_revision::text, lifecycle_revision::text`,
    [actorId],
  );
  const pageRow = page.rows[0]!;
  const runtimeId = await seedFencedRuntime(recoveryAdminId);
  const intentId = randomUUID();
  await query(
    `INSERT INTO page_write_intents
       (id, runtime_id, kind, actor_id, page_ids, revisions, recovery_mode, effect,
        effect_started_at, remote_effect_started_at, remote_effects_completed_at,
        remote_terminal_result)
     VALUES ($1, $2, 'page.labels', $3, ARRAY[$4]::int[], $5::jsonb,
             'remote_terminal_only', $6::jsonb, NOW(),
             CASE WHEN $7 THEN NOW() ELSE NULL END,
             CASE WHEN $8 THEN NOW() ELSE NULL END,
             CASE WHEN $8 THEN '{}'::jsonb ELSE NULL END)`,
    [
      intentId,
      runtimeId,
      actorId,
      pageRow.id,
      JSON.stringify({
        [pageRow.id]: {
          contentRevision: pageRow.content_revision,
          lifecycleRevision: pageRow.lifecycle_revision,
        },
      }),
      JSON.stringify({
        effectClass: 'remote',
        pageId: pageRow.id,
        confluenceId: 'remote-label-page',
        priorLabels: ['before'],
        targetLabels: ['after', 'reviewed', 'all-ai'],
      }),
      input.remoteStarted,
      input.remoteCompleted,
    ],
  );
  return { actorId, recoveryAdminId, intentId, pageId: pageRow.id };
}

async function seedPendingPublicationIntent(
  kind: 'pages.update.confluence' | 'pages.draft.publish.confluence',
  diverged = false,
): Promise<{
  actorId: string;
  recoveryAdminId: string;
  intentId: string;
  pageId: number;
  confluenceId: string;
  remote: { title: string; storage: string; version: number };
}> {
  const actorId = await seedRecoveryActor('publication-recovery');
  const recoveryAdminId = await seedRecoveryAdmin('publication-recovery');
  const confluenceId = `publication-${randomUUID()}`;
  const providerVersion = diverged ? 5 : 1;
  const isDraft = kind === 'pages.draft.publish.confluence';
  const localVersion = providerVersion + Number(diverged) + Number(isDraft);
  const page = await query<{
    id: number;
    content_revision: string;
    lifecycle_revision: string;
  }>(
    `INSERT INTO pages
       (confluence_id, space_key, title, body_storage, body_html, body_text,
        version, remote_version, source, visibility, created_by_user_id,
        summary_status, summary_retry_count, quality_status, quality_retry_count)
     VALUES ($1, 'REC', 'Old title', '<p>Old</p>', '<p>Old</p>', 'Old',
             $3, $4, 'confluence', 'private', $2, 'summarized', 4, 'analyzed', 5)
     RETURNING id, content_revision::text, lifecycle_revision::text`,
    [confluenceId, actorId, localVersion, providerVersion],
  );
  const pageRow = page.rows[0]!;
  const runtimeId = await seedFencedRuntime(recoveryAdminId);
  const intentId = randomUUID();
  const remote = {
    title: 'Recovered title',
    storage: '<p>Recovered body</p>',
    version: providerVersion + 1,
  };
  await query(
    `INSERT INTO page_write_intents
       (id, runtime_id, kind, actor_id, page_ids, revisions, recovery_mode, effect,
        effect_started_at, effect_finished_at, remote_effect_started_at,
        remote_effects_completed_at, remote_terminal_result)
     VALUES ($1, $2, $3, $4, ARRAY[$5]::int[], $6::jsonb,
             'remote_terminal_only', $7::jsonb, NOW(), NOW(), NOW(), NOW(), $8::jsonb)`,
    [
      intentId,
      runtimeId,
      kind,
      actorId,
      pageRow.id,
      JSON.stringify({
        [pageRow.id]: {
          contentRevision: pageRow.content_revision,
          lifecycleRevision: pageRow.lifecycle_revision,
        },
      }),
      JSON.stringify({
        effectClass: 'remote', confluenceId,
        ...(diverged
          ? { expectedLocalVersion: localVersion, expectedRemoteVersion: providerVersion }
          : { expectedVersion: providerVersion }),
      }),
      JSON.stringify({
        accepted: true,
        expectedVersion: remote.version,
        confluenceId,
        version: remote.version,
        titleSha256: createHash('sha256').update(remote.title).digest('hex'),
        storageSha256: createHash('sha256').update(remote.storage).digest('hex'),
      }),
    ],
  );
  return { actorId, recoveryAdminId, intentId, pageId: pageRow.id, confluenceId, remote };
}

async function seedPendingCreateIntent(
  parentSource: 'confluence' | 'standalone' = 'confluence',
): Promise<{
  recoveryAdminId: string;
  intentId: string;
  parentId: number;
  parentConfluenceId: string | null;
  remote: { id: string; title: string; storage: string; version: number };
}> {
  const actorId = await seedRecoveryActor('create-recovery');
  const recoveryAdminId = await seedRecoveryAdmin('create-recovery');
  const parentConfluenceId = parentSource === 'confluence'
    ? `parent-${randomUUID()}`
    : null;
  const parent = await query<{
    id: number;
    content_revision: string;
    lifecycle_revision: string;
  }>(
    `INSERT INTO pages
       (confluence_id, space_key, title, source, visibility, created_by_user_id)
     VALUES ($1, 'REC', 'Create parent', $2, 'private', $3)
     RETURNING id, content_revision::text, lifecycle_revision::text`,
    [parentConfluenceId, parentSource, actorId],
  );
  const parentRow = parent.rows[0]!;
  const runtimeId = await seedFencedRuntime(recoveryAdminId);
  const intentId = randomUUID();
  const remote = {
    id: `created-${randomUUID()}`,
    title: 'Recovered child',
    storage: '<p>Recovered child body</p>',
    version: 1,
  };
  await query(
    `INSERT INTO page_write_intents
       (id, runtime_id, kind, actor_id, page_ids, revisions, recovery_mode, effect,
        effect_started_at, effect_finished_at, remote_effect_started_at,
        remote_effects_completed_at, remote_terminal_result)
     VALUES ($1, $2, 'pages.create.confluence', $3, ARRAY[$4]::int[], $5::jsonb,
             'remote_terminal_only', $6::jsonb, NOW(), NOW(), NOW(), NOW(), $7::jsonb)`,
    [
      intentId,
      runtimeId,
      actorId,
      parentRow.id,
      JSON.stringify({
        [parentRow.id]: {
          contentRevision: parentRow.content_revision,
          lifecycleRevision: parentRow.lifecycle_revision,
        },
      }),
      JSON.stringify({
        effectClass: 'remote',
        parentPageId: parentRow.id,
        parentConfluenceId,
        spaceKey: 'REC',
        titleSha256: createHash('sha256').update(remote.title).digest('hex'),
        storageSha256: createHash('sha256').update(remote.storage).digest('hex'),
      }),
      JSON.stringify({
        accepted: true,
        confluenceId: remote.id,
        expectedVersion: remote.version,
        observedConfluenceId: remote.id,
        version: remote.version,
        titleSha256: createHash('sha256').update(remote.title).digest('hex'),
        storageSha256: createHash('sha256').update(remote.storage).digest('hex'),
      }),
    ],
  );
  return {
    recoveryAdminId,
    intentId,
    parentId: parentRow.id,
    parentConfluenceId,
    remote,
  };
}

async function seedPendingDeleteIntent(): Promise<{
  actorId: string;
  recoveryAdminId: string;
  intentId: string;
  pageId: number;
  confluenceId: string;
}> {
  const actorId = await seedRecoveryActor('delete-recovery');
  const recoveryAdminId = await seedRecoveryAdmin('delete-recovery');
  const confluenceId = `deletion-${randomUUID()}`;
  const page = await query<{
    id: number;
    content_revision: string;
    lifecycle_revision: string;
  }>(
    `INSERT INTO pages
       (confluence_id, space_key, title, source, visibility, created_by_user_id, deleted_at)
     VALUES ($1, 'REC', 'Delete recovery', 'confluence', 'private', $2, NOW())
     RETURNING id, content_revision::text, lifecycle_revision::text`,
    [confluenceId, actorId],
  );
  const pageRow = page.rows[0]!;
  const runtimeId = await seedFencedRuntime(recoveryAdminId);
  const intentId = randomUUID();
  await query(
    `INSERT INTO page_write_intents
       (id, runtime_id, kind, actor_id, page_ids, revisions, recovery_mode, effect,
        effect_started_at, effect_finished_at, remote_effect_started_at,
        remote_effects_completed_at, remote_terminal_result)
     VALUES ($1, $2, 'pages.delete.confluence', $3, ARRAY[$4]::int[], $5::jsonb,
             'remote_terminal_only', $6::jsonb, NOW(), NOW(), NOW(), NOW(), $7::jsonb)`,
    [
      intentId,
      runtimeId,
      actorId,
      pageRow.id,
      JSON.stringify({
        [pageRow.id]: {
          contentRevision: pageRow.content_revision,
          lifecycleRevision: pageRow.lifecycle_revision,
        },
      }),
      JSON.stringify({ effectClass: 'remote', confluenceId, spaceKey: 'REC' }),
      JSON.stringify({ confluenceId, outcome: 'deleted' }),
    ],
  );
  return { actorId, recoveryAdminId, intentId, pageId: pageRow.id, confluenceId };
}

type RecordedClose = { code: number; reason: string };

/** A WebSocket stand-in whose only observable is the server's close call. */
function recordingSocket(closes: RecordedClose[]): WebSocket {
  return {
    readyState: 1,
    send() {},
    close(code?: number, reason?: string) {
      closes.push({ code: code ?? 1005, reason: String(reason ?? '') });
    },
  } as unknown as WebSocket;
}

/** A paragraph typed into a fresh document. */
function typedDocument(text: string): Y.Doc {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  const content = new Y.XmlText();
  content.insert(0, text);
  paragraph.insert(0, [content]);
  doc.getXmlFragment('default').push([paragraph]);
  return doc;
}

/** `text` typed by a client, as the sync update frame it sends. */
function editFrame(text: string): Uint8Array {
  const doc = typedDocument(text);
  try {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0); // sync
    encoding.writeVarUint(encoder, 2); // update
    encoding.writeVarUint8Array(encoder, Y.encodeStateAsUpdate(doc));
    return encoding.toUint8Array(encoder);
  } finally {
    doc.destroy();
  }
}

const REMOTE_DELETE_KINDS = ['pages.delete.confluence', 'pages.bulk.delete.remote'] as const;
type RemoteDeleteKind = (typeof REMOTE_DELETE_KINDS)[number];

/** Rooms the #1780 cases opened; closed before the next case truncates. */
const seededRooms: Array<{
  runtime: CollabRuntime;
  pageId: number;
}> = [];

/**
 * The durable state a crashed delete writer leaves behind (#1780): an editor
 * joined the live page, then the delete hid it and, unless `remoteStarted` is
 * false, completed upstream without committing the local hard delete.
 */
async function seedRecoverableRemoteDelete(input: {
  kind: RemoteDeleteKind;
  runtime: CollabRuntime;
  writable: boolean;
  remoteStarted?: boolean;
  rowDeleted?: boolean;
}): Promise<{
  intentId: string;
  recoveryAdminId: string;
  pageId: number;
  connId: string;
  closes: RecordedClose[];
  joinedWritable: boolean;
}> {
  const remoteStarted = input.remoteStarted ?? true;
  const actorId = await seedRecoveryActor('room-delete-recovery');
  const recoveryAdminId = await seedRecoveryAdmin('room-delete-recovery');
  const confluenceId = `room-deletion-${randomUUID()}`;
  const page = await query<{ id: number }>(
    `INSERT INTO pages
       (confluence_id, space_key, title, body_html, source, visibility, created_by_user_id)
     VALUES ($1, 'REC', 'Delete recovery with an open room', '<p>shared draft</p>',
             'confluence', 'private', $2)
     RETURNING id`,
    [confluenceId, actorId],
  );
  const pageId = page.rows[0]!.id;
  // truncateAllTables removed this process's runtime row; a writable join needs it.
  await withPageWriteTransaction([], async () => undefined);
  // Join first, as in the incident: a pending intent refuses new writable admissions.
  const closes: RecordedClose[] = [];
  const connId = `editor-${randomUUID()}`;
  const joined = await input.runtime.attachSocket(pageId, {
    id: connId,
    ws: recordingSocket(closes),
    userId: actorId,
    writable: input.writable,
  });
  seededRooms.push({ runtime: input.runtime, pageId });
  const hidden = await query<{ content_revision: string; lifecycle_revision: string }>(
    `UPDATE pages SET deleted_at = NOW() WHERE id = $1
     RETURNING content_revision::text, lifecycle_revision::text`,
    [pageId],
  );
  const runtimeId = await seedFencedRuntime(recoveryAdminId);
  const intentId = randomUUID();
  await query(
    `INSERT INTO page_write_intents
       (id, runtime_id, kind, actor_id, page_ids, revisions, recovery_mode, effect,
        effect_started_at, effect_finished_at, remote_effect_started_at,
        remote_effects_completed_at, remote_terminal_result)
     VALUES ($1, $2, $3, $4, ARRAY[$5]::int[], $6::jsonb, 'remote_terminal_only', $7::jsonb,
             NOW(), CASE WHEN $8 THEN NOW() ELSE NULL END,
             CASE WHEN $8 THEN NOW() ELSE NULL END, CASE WHEN $8 THEN NOW() ELSE NULL END,
             CASE WHEN $8 THEN $9::jsonb ELSE NULL END)`,
    [
      intentId,
      runtimeId,
      input.kind,
      actorId,
      pageId,
      JSON.stringify({
        [pageId]: {
          contentRevision: hidden.rows[0]!.content_revision,
          lifecycleRevision: hidden.rows[0]!.lifecycle_revision,
        },
      }),
      JSON.stringify({
        effectClass: 'remote',
        confluenceId,
        spaceKey: 'REC',
        upstreamDelete: true,
        attachmentStore: 'confluence',
        iconStore: 'page-icons',
      }),
      remoteStarted,
      JSON.stringify({ confluenceId, outcome: 'deleted' }),
    ],
  );
  if (input.rowDeleted) {
    // The crash came after the writer's local hard delete committed
    // (pages-crud's DELETE ... RETURNING tombstone) but before its room close.
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM pinned_pages WHERE page_id = $1', [pageId]);
      await client.query('DELETE FROM pages WHERE id = $1', [pageId]);
      await client.query(
        'UPDATE page_write_intents SET deleted_page_ids = ARRAY[$2]::int[] WHERE id = $1',
        [intentId, pageId],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  return { intentId, recoveryAdminId, pageId, connId, closes, joinedWritable: joined.writable };
}

beforeAll(async () => {
  if (!dbAvailable || !redisAvailable) return;
  await setupTestDb();
  registerOrdinaryPageWriteReconcilers();
  redis = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } });
  await redis.connect();
  setRedisClient(redis);
  // The default runtime is the reconciling pod's collaboration runtime.
  closeCollabBus = await initCollabBus(redis);
});

beforeEach(async () => {
  if (!dbAvailable || !redisAvailable) return;
  await truncateAllTables();
  mockRequest.mockReset();
});

afterEach(async () => {
  if (cacheKey !== null) {
    await redis.del(cacheKey);
    cacheKey = null;
  }
});

afterAll(async () => {
  if (!dbAvailable || !redisAvailable) return;
  await closeCollabBus?.();
  setRedisClient(null);
  await redis.quit();
  await teardownTestDb();
});

const describeDb = dbAvailable && redisAvailable ? describe : describe.skip;

describeDb('a recovered editor publication ends a leftover collaborative lineage (#2127)', () => {
  const openedPages: number[] = [];

  afterEach(async () => {
    for (const pageId of openedPages.splice(0)) {
      await getDefaultCollabRuntime()?.tombstone(pageId, 1001, 'test_cleanup');
    }
  });

  it('a recovered pages.update.confluence publication ends a leftover collaborative lineage, so the next room cannot overwrite the published body', async () => {
    const seeded = await seedPendingPublicationIntent('pages.update.confluence');
    // An earlier collaborative session of the page persisted this document; its row was left behind.
    const earlier = typedDocument('Earlier collaborative document');
    try {
      await query(
        `INSERT INTO page_collaborative_docs (page_id, doc_state, state_vector, version, updated_at)
         VALUES ($1, $2, $3, 1, NOW())`,
        [seeded.pageId, Buffer.from(Y.encodeStateAsUpdate(earlier)), Buffer.from(Y.encodeStateVector(earlier))],
      );
    } finally {
      earlier.destroy();
    }
    const hints: unknown[] = [];
    const observer = redis.duplicate();
    await observer.connect();
    onTestFinished(() => observer.quit().then(() => undefined));
    await observer.subscribe(collabDocChannel(seeded.pageId), (message) => { hints.push(JSON.parse(message)); });
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: seeded.confluenceId,
      title: seeded.remote.title,
      status: 'current',
      version: { number: seeded.remote.version },
      body: { storage: { value: seeded.remote.storage } },
    }) as never);

    await expect(reconcilePageWriteIntent(seeded.intentId, {
      actorId: seeded.recoveryAdminId,
      reason: 'Recover the exact terminal ordinary page update',
    })).resolves.toEqual({ intentId: seeded.intentId, status: 'reconciled_applied' });
    const rowsAfterSettlement = (await query(
      'SELECT 1 FROM page_collaborative_docs WHERE page_id = $1',
      [seeded.pageId],
    )).rowCount;

    // The editor opens the page on the reconciling pod, types and leaves: the
    // last writer's release flushes the room into `body_html`.
    const runtime = getDefaultCollabRuntime()!;
    const connId = `recovered-editor-${randomUUID()}`;
    const joined = await runtime.attachSocket(seeded.pageId, {
      id: connId,
      ws: recordingSocket([]),
      userId: seeded.actorId,
      writable: true,
    });
    openedPages.push(seeded.pageId);
    expect(joined.writable).toBe(true);
    const admissionId = runtime.getRoom(seeded.pageId)!.admission!.id;
    expect(await runtime.handleInboundFrame(seeded.pageId, connId, editFrame('EDIT_AFTER_RECOVERY'))).toBe('ok');
    await runtime.detachSocket(seeded.pageId, connId);
    expect(await waitForDatabaseCondition(async () => {
      const admission = await query<{ released: boolean }>(
        'SELECT released_at IS NOT NULL AS released FROM page_runtime_admissions WHERE id = $1',
        [admissionId],
      );
      return admission.rows[0]?.released === true;
    })).toBe(true);

    const page = await query<{ body_html: string }>('SELECT body_html FROM pages WHERE id = $1', [seeded.pageId]);
    expect(page.rows[0]!.body_html).toContain('Recovered body');
    expect(page.rows[0]!.body_html).toContain('EDIT_AFTER_RECOVERY');
    expect(page.rows[0]!.body_html).not.toContain('Earlier collaborative document');
    // The settlement deleted the row; the retire hint followed its COMMIT.
    expect(rowsAfterSettlement).toBe(0);
    await vi.waitFor(() => {
      expect(hints).toContainEqual(expect.objectContaining({ kind: 'tombstone', reason: 'doc_reset', hint: true }));
    }, { timeout: 8_000 });
  });
});

describeDb('ordinary page-write reconciliation', () => {
  it('rechecks administrator authority while claiming real recovery ownership', async () => {
    const seeded = await seedPendingLabelIntent({ remoteStarted: true, remoteCompleted: true });
    const originalRuntime = (await query<{ runtime_id: string }>(
      'SELECT runtime_id FROM page_write_intents WHERE id = $1',
      [seeded.intentId],
    )).rows[0]!.runtime_id;
    const blocker = await getPool().connect();
    let settlement: Promise<unknown> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query("UPDATE users SET role = 'user' WHERE id = $1", [seeded.recoveryAdminId]);
      const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]!.pid;
      const pending = reconcilePageWriteIntent(seeded.intentId, {
        actorId: seeded.recoveryAdminId,
        reason: 'Claim recovery only after committed administrator authority is known',
      });
      // PostgreSQL can unblock recovery before COMMIT returns to this client.
      // Observe it now, but assert on the original promise after the lock handoff.
      settlement = Promise.allSettled([pending]);
      await vi.waitFor(async () => {
        const wait = await query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND $1 = ANY(pg_blocking_pids(pid))
           ) AS waiting`,
          [blockerPid],
        );
        expect(wait.rows[0]!.waiting).toBe(true);
      });
      await blocker.query('COMMIT');
      await expect(pending).rejects.toMatchObject({
        statusCode: 403,
        reason: 'recovery_admin_required',
      });
    } finally {
      let rolledBack = false;
      try {
        await blocker.query('ROLLBACK');
        rolledBack = true;
      } finally {
        blocker.release(!rolledBack);
        await settlement;
      }
    }
    expect(mockRequest).not.toHaveBeenCalled();
    expect((await query<{ runtime_id: string; status: string }>(
      'SELECT runtime_id, status FROM page_write_intents WHERE id = $1',
      [seeded.intentId],
    )).rows[0]).toEqual({ runtime_id: originalRuntime, status: 'pending' });
  });

  it('publishes terminal labels and invalidates cached reads with only one free database connection', async () => {
    const seeded = await seedPendingLabelIntent({ remoteStarted: true, remoteCompleted: true });
    mockRequest.mockResolvedValueOnce(jsonResponse({
      results: [{ name: 'reviewed' }, { name: 'after' }, { name: 'all-ai' }],
    }) as never);

    cacheKey = `kb:${seeded.actorId}:pages:recovery`;
    await redis.set(cacheKey, 'cached labels from before the write');
    const pool = getPool();
    const holders: PoolClient[] = [];
    while (holders.length < pool.options.max - 1) {
      holders.push(await pool.connect());
    }

    let settled = false;
    let outcome: 'completed' | 'second-checkout';
    const pending = reconcilePageWriteIntent(seeded.intentId, {
      actorId: seeded.recoveryAdminId,
      reason: 'The fenced writer recorded terminal remote success before its local publication commit',
    });
    try {
      const completion = pending.then(() => {
        settled = true;
        return 'completed' as const;
      });
      const secondCheckout = (async () => {
        while (!settled && mockRequest.mock.calls.length === 0 && pool.waitingCount === 0) {
          await nextEventLoopTurn();
        }
        return pool.waitingCount > 0 ? ('second-checkout' as const) : completion;
      })();
      outcome = await Promise.race([completion, secondCheckout]);
    } finally {
      settled = true;
      for (const holder of holders) holder.release();
      await pending;
    }
    expect(outcome).toBe('completed');
    await expect(pending).resolves.toEqual({
      intentId: seeded.intentId, status: 'reconciled_applied',
    });

    expect(mockRequest).toHaveBeenCalledTimes(1);
    const page = await query<{ labels: string[] }>('SELECT labels FROM pages WHERE id = $1', [seeded.pageId]);
    expect(page.rows[0]!.labels).toEqual(['after', 'reviewed', 'all-ai']);
    const intent = await query<{ status: string; cache_invalidation_pending: boolean }>(
      'SELECT status, cache_invalidation_pending FROM page_write_intents WHERE id = $1',
      [seeded.intentId],
    );
    expect(intent.rows[0]).toEqual({
      status: 'reconciled_applied', cache_invalidation_pending: false,
    });
    expect(await redis.get(cacheKey)).toBeNull();
  });

  it('refuses a genuinely unknown remote outcome without calling Confluence', async () => {
    const seeded = await seedPendingLabelIntent({ remoteStarted: true, remoteCompleted: false });

    await expect(reconcilePageWriteIntent(seeded.intentId, {
      actorId: seeded.recoveryAdminId,
      reason: 'No terminal outcome was recorded before the fenced writer disappeared',
    })).rejects.toMatchObject({ statusCode: 409, reason: 'intent_outcome_unrecoverable' });

    expect(mockRequest).not.toHaveBeenCalled();
    const intent = await query<{ status: string }>(
      'SELECT status FROM page_write_intents WHERE id = $1',
      [seeded.intentId],
    );
    expect(intent.rows[0]!.status).toBe('pending');
  });

  it('returns the exact label revision pair from both bulk selection paths', async () => {
    const actorId = await seedRecoveryActor('bulk-revisions');
    const inserted = await query<{
      id: number;
      content_revision: string;
      lifecycle_revision: string;
    }>(
      `INSERT INTO pages
         (confluence_id, space_key, title, labels, source, visibility, created_by_user_id)
       VALUES ($1, 'REC', 'Bulk revision row', ARRAY['observed'],
               'confluence', 'private', $2)
       RETURNING id, content_revision::text, lifecycle_revision::text`,
      [`bulk-revision-${randomUUID()}`, actorId],
    );
    const expected = inserted.rows[0]!;

    const byId = await resolveBulkSelection(
      actorId,
      { ids: [String(expected.id)] },
      ['REC'],
      { idMode: 'numeric-only' },
    );
    expect(byId.rows).toMatchObject([{
      id: expected.id,
      labels: ['observed'],
      contentRevision: expected.content_revision,
      lifecycleRevision: expected.lifecycle_revision,
    }]);

    const byFilter = await resolveBulkSelection(
      actorId,
      { filter: { spaceKey: 'REC' }, expectedCount: 1, driftToleranceFraction: 0 },
      ['REC'],
    );
    expect(byFilter.rows).toMatchObject([{
      id: expected.id,
      labels: ['observed'],
      contentRevision: expected.content_revision,
      lifecycleRevision: expected.lifecycle_revision,
    }]);
  });


  it('publishes an acknowledged child create during recovery without reissuing it upstream', async () => {
    const seeded = await seedPendingCreateIntent();
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: seeded.remote.id,
      title: seeded.remote.title,
      status: 'current',
      version: { number: seeded.remote.version },
      body: { storage: { value: seeded.remote.storage } },
    }) as never);

    await expect(reconcilePageWriteIntent(seeded.intentId, {
      actorId: seeded.recoveryAdminId,
      reason: 'Publish the exact terminal child creation without another POST',
    })).resolves.toEqual({ intentId: seeded.intentId, status: 'reconciled_applied' });

    const child = await query<{
      confluence_id: string;
      parent_id: string | null;
      title: string;
      body_storage: string;
      version: number;
    }>(
      `SELECT confluence_id, parent_id, title, body_storage, version
         FROM pages WHERE confluence_id = $1`,
      [seeded.remote.id],
    );
    expect(child.rows).toEqual([{
      confluence_id: seeded.remote.id,
      parent_id: seeded.parentConfluenceId,
      title: seeded.remote.title,
      body_storage: seeded.remote.storage,
      version: seeded.remote.version,
    }]);
    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(String(mockRequest.mock.calls[0]?.[1]?.method ?? 'GET')).toBe('GET');
  });

  it('recovers a Confluence child under a standalone parent with the canonical local parent key', async () => {
    const seeded = await seedPendingCreateIntent('standalone');
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: seeded.remote.id,
      title: seeded.remote.title,
      status: 'current',
      version: { number: seeded.remote.version },
      body: { storage: { value: seeded.remote.storage } },
    }) as never);

    await expect(reconcilePageWriteIntent(seeded.intentId, {
      actorId: seeded.recoveryAdminId,
      reason: 'Publish the terminal child beneath its unchanged standalone parent',
    })).resolves.toEqual({ intentId: seeded.intentId, status: 'reconciled_applied' });

    const child = await query<{ parent_id: string | null }>(
      'SELECT parent_id FROM pages WHERE confluence_id = $1',
      [seeded.remote.id],
    );
    expect(child.rows).toEqual([{ parent_id: String(seeded.parentId) }]);
    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(String(mockRequest.mock.calls[0]?.[1]?.method ?? 'GET')).toBe('GET');
  });

  it.each([false, true])('resets derived work when recovering an ordinary body publication (diverged: %s)', async (diverged) => {
    const seeded = await seedPendingPublicationIntent('pages.update.confluence', diverged);
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: seeded.confluenceId,
      title: seeded.remote.title,
      status: 'current',
      version: { number: seeded.remote.version },
      body: { storage: { value: seeded.remote.storage } },
    }) as never);

    await expect(reconcilePageWriteIntent(seeded.intentId, {
      actorId: seeded.recoveryAdminId,
      reason: 'Recover the exact terminal ordinary page update',
    })).resolves.toEqual({ intentId: seeded.intentId, status: 'reconciled_applied' });

    const page = await query<{
      title: string;
      body_storage: string;
      version: number;
      remote_version: number;
      summary_status: string;
      summary_retry_count: number;
      quality_status: string;
      quality_retry_count: number;
    }>(
      `SELECT title, body_storage, version, remote_version, summary_status, summary_retry_count,
              quality_status, quality_retry_count
         FROM pages WHERE id = $1`,
      [seeded.pageId],
    );
    expect(page.rows[0]).toEqual({
      title: seeded.remote.title,
      body_storage: seeded.remote.storage,
      version: diverged ? 7 : 2,
      remote_version: seeded.remote.version,
      summary_status: 'pending',
      summary_retry_count: 0,
      quality_status: 'pending',
      quality_retry_count: 0,
    });
  });

  it.each([false, true])('retains derived work when recovering draft publication mirroring (diverged: %s)', async (diverged) => {
    const seeded = await seedPendingPublicationIntent('pages.draft.publish.confluence', diverged);
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: seeded.confluenceId,
      title: seeded.remote.title,
      status: 'current',
      version: { number: seeded.remote.version },
      body: { storage: { value: seeded.remote.storage } },
    }) as never);

    await expect(reconcilePageWriteIntent(seeded.intentId, {
      actorId: seeded.recoveryAdminId,
      reason: 'Recover the exact terminal draft mirror',
    })).resolves.toEqual({ intentId: seeded.intentId, status: 'reconciled_applied' });

    const page = await query<{
      version: number;
      remote_version: number;
      summary_status: string;
      summary_retry_count: number;
      quality_status: string;
      quality_retry_count: number;
    }>(
      `SELECT version, remote_version, summary_status, summary_retry_count, quality_status, quality_retry_count
         FROM pages WHERE id = $1`,
      [seeded.pageId],
    );
    expect(page.rows[0]).toEqual({
      version: diverged ? 7 : 2,
      remote_version: seeded.remote.version,
      summary_status: 'summarized',
      summary_retry_count: 4,
      quality_status: 'analyzed',
      quality_retry_count: 5,
    });
  });
  it('keeps a trashed provider page pending instead of publishing it as live content', async () => {
    const seeded = await seedPendingPublicationIntent('pages.update.confluence');
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: seeded.confluenceId, title: seeded.remote.title, status: 'trashed',
      version: { number: seeded.remote.version },
      body: { storage: { value: seeded.remote.storage } },
    }) as never);
    await expect(reconcilePageWriteIntent(seeded.intentId, {
      actorId: seeded.recoveryAdminId,
      reason: 'A terminal version in provider trash cannot certify a live local publication',
    })).rejects.toMatchObject({ reason: 'intent_terminal_evidence_mismatch' });
    expect((await query('SELECT title FROM pages WHERE id = $1', [seeded.pageId])).rows)
      .toEqual([{ title: 'Old title' }]);
    expect((await query('SELECT status FROM page_write_intents WHERE id = $1', [seeded.intentId])).rows)
      .toEqual([{ status: 'pending' }]);
  });

  it('retries a fully settled failed recovery under its current owner after authority is restored', async () => {
    const seeded = await seedPendingLabelIntent({ remoteStarted: true, remoteCompleted: true });
    const original = (await query<{ runtime_id: string }>(
      'SELECT runtime_id FROM page_write_intents WHERE id = $1', [seeded.intentId],
    )).rows[0]!.runtime_id;
    await query('UPDATE users SET deactivated_at = NOW() WHERE id = $1', [seeded.actorId]);
    await expect(reconcilePageWriteIntent(seeded.intentId, {
      actorId: seeded.recoveryAdminId, reason: 'Current original-writer authority is required even after terminal provider success',
    })).rejects.toMatchObject({ reason: 'intent_actor_inactive' });
    const claimed = (await query<{ runtime_id: string }>(
      'SELECT runtime_id FROM page_write_intents WHERE id = $1', [seeded.intentId],
    )).rows[0]!.runtime_id;
    expect(claimed).not.toBe(original);
    expect(mockRequest).not.toHaveBeenCalled();

    await query('UPDATE users SET deactivated_at = NULL WHERE id = $1', [seeded.actorId]);
    mockRequest.mockResolvedValueOnce(jsonResponse({
      results: [{ name: 'after' }, { name: 'reviewed' }, { name: 'all-ai' }],
    }) as never);
    await expect(reconcilePageWriteIntent(seeded.intentId, {
      actorId: seeded.recoveryAdminId, reason: 'The previous callback ended and the original actor is authorized again',
    })).resolves.toEqual({ intentId: seeded.intentId, status: 'reconciled_applied' });
    expect((await query('SELECT labels FROM pages WHERE id = $1', [seeded.pageId])).rows)
      .toEqual([{ labels: ['after', 'reviewed', 'all-ai'] }]);
  });


  it.skipIf(process.getuid?.() === 0)(
    'keeps a recovered delete pending when its attachment directory cannot be removed',
    async () => {
      const seeded = await seedPendingDeleteIntent();
      const directory = attachmentCacheDir(seeded.confluenceId);
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(`${directory}/retained.bin`, 'must survive failed cleanup');
      await fs.chmod(directory, 0o000);
      try {
        mockRequest.mockResolvedValueOnce(jsonResponse({ message: 'Not found' }, 404) as never);

        await expect(reconcilePageWriteIntent(seeded.intentId, {
          actorId: seeded.recoveryAdminId,
          reason: 'Recover a terminal delete only after verified local cleanup',
        })).rejects.toMatchObject({ code: 'EACCES' });

        const page = await query<{ deleted_at: Date | null }>(
          'SELECT deleted_at FROM pages WHERE id = $1',
          [seeded.pageId],
        );
        expect(page.rows[0]?.deleted_at).not.toBeNull();
        const intent = await query<{ status: string }>(
          'SELECT status FROM page_write_intents WHERE id = $1',
          [seeded.intentId],
        );
        expect(intent.rows[0]?.status).toBe('pending');
      } finally {
        await fs.chmod(directory, 0o700).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        await fs.rm(directory, { recursive: true, force: true });
      }
    },
  );

  describe('recovered remote delete closes collaborative rooms (#1780)', () => {
    const failingSettlements = 'recovery_room_tombstone_failing_settlements';
    let peer: CollabRuntime | undefined;

    beforeAll(async () => {
      peer = await createCollabRuntime(redis, `reconcile-peer-${randomUUID()}`);
      await query(`CREATE TABLE IF NOT EXISTS ${failingSettlements} (intent_id UUID PRIMARY KEY)`);
      await query(`
        CREATE OR REPLACE FUNCTION recovery_room_tombstone_fail_settlement()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.status = 'pending'
             AND NEW.status IN ('reconciled_applied', 'reconciled_not_applied')
             AND EXISTS (SELECT 1 FROM ${failingSettlements} WHERE intent_id = NEW.id)
          THEN
            RAISE EXCEPTION 'simulated failure while settling the recovery' USING ERRCODE = '40001';
          END IF;
          RETURN NEW;
        END
        $$
      `);
      await query(
        'DROP TRIGGER IF EXISTS recovery_room_tombstone_fail_settlement_trigger ON page_write_intents',
      );
      await query(`
        CREATE TRIGGER recovery_room_tombstone_fail_settlement_trigger
        BEFORE UPDATE OF status ON page_write_intents
        FOR EACH ROW EXECUTE FUNCTION recovery_room_tombstone_fail_settlement()
      `);
    });

    afterEach(async () => {
      for (const room of seededRooms.splice(0)) {
        await room.runtime.tombstone(room.pageId, 1001, 'test_cleanup');
      }
    });

    afterAll(async () => {
      await peer?.close();
      await query(
        'DROP TRIGGER IF EXISTS recovery_room_tombstone_fail_settlement_trigger ON page_write_intents',
      );
      await query('DROP FUNCTION IF EXISTS recovery_room_tombstone_fail_settlement()');
      await query(`DROP TABLE IF EXISTS ${failingSettlements}`);
    });

    it.each([
      { label: 'pages.delete.confluence', kind: 'pages.delete.confluence', rowDeleted: false },
      { label: 'pages.bulk.delete.remote', kind: 'pages.bulk.delete.remote', rowDeleted: false },
      {
        label: 'pages.delete.confluence after its local row deletion committed',
        kind: 'pages.delete.confluence',
        rowDeleted: true,
      },
    ] as const)(
      'closes a read-only room on the reconciling runtime with 4404 committed_delete once $label settles',
      async ({ kind, rowDeleted }) => {
        const runtime = getDefaultCollabRuntime()!;
        const seeded = await seedRecoverableRemoteDelete({ kind, runtime, writable: false, rowDeleted });
        mockRequest.mockResolvedValueOnce(jsonResponse({ message: 'Not found' }, 404) as never);

        await expect(reconcilePageWriteIntent(seeded.intentId, {
          actorId: seeded.recoveryAdminId,
          reason: 'Finish the crashed remote delete and close its open collaborative room',
        })).resolves.toEqual({ intentId: seeded.intentId, status: 'reconciled_applied' });

        expect(seeded.closes).toEqual([{ code: 4404, reason: 'committed_delete' }]);
        expect(runtime.getRoom(seeded.pageId)).toBeUndefined();
        await expect(assertNoLiveCollabRoom(seeded.pageId)).resolves.toBeUndefined();
        expect((await query('SELECT 1 FROM pages WHERE id = $1', [seeded.pageId])).rowCount).toBe(0);
      },
    );

    it.each(REMOTE_DELETE_KINDS)(
      'settles %s and closes a writable room hosted by the reconciling runtime without waiting on its own lifecycle lock',
      async (kind) => {
        const runtime = getDefaultCollabRuntime()!;
        const seeded = await seedRecoverableRemoteDelete({ kind, runtime, writable: true });
        expect(seeded.joinedWritable).toBe(true);
        mockRequest.mockResolvedValueOnce(jsonResponse({ message: 'Not found' }, 404) as never);

        // Closing the room inside the settlement transaction would wait for
        // this room's final flush, which needs the page lifecycle lock that
        // transaction holds: this await would never resolve.
        await expect(reconcilePageWriteIntent(seeded.intentId, {
          actorId: seeded.recoveryAdminId,
          reason: 'Finish the crashed remote delete under an open writable room',
        })).resolves.toEqual({ intentId: seeded.intentId, status: 'reconciled_applied' });

        expect(seeded.closes).toEqual([{ code: 4404, reason: 'committed_delete' }]);
        // Read straight after the response: the room was closed before it.
        expect(runtime.getRoom(seeded.pageId)).toBeUndefined();
        expect(await redis.sMembers(`collab:active:${seeded.pageId}`)).toEqual([]);
        // The page row is gone, and so is the room's durable admission (#1922).
        expect((await query<{ released: boolean; kind: string | null }>(
          `SELECT released_at IS NOT NULL AS released, release_kind AS kind
             FROM page_runtime_admissions WHERE page_id = $1`,
          [seeded.pageId],
        )).rows).toEqual([{ released: true, kind: 'clean_disconnect' }]);
        await expect(assertNoLiveCollabRoom(seeded.pageId)).resolves.toBeUndefined();
      },
      15_000,
    );

    it('closes a room hosted by a peer runtime through the Redis tombstone after the recovery settles', async () => {
      const seeded = await seedRecoverableRemoteDelete({
        kind: 'pages.delete.confluence',
        runtime: peer!,
        writable: false,
      });
      mockRequest.mockResolvedValueOnce(jsonResponse({ message: 'Not found' }, 404) as never);

      await expect(reconcilePageWriteIntent(seeded.intentId, {
        actorId: seeded.recoveryAdminId,
        reason: 'Finish the crashed remote delete while another pod hosts the room',
      })).resolves.toEqual({ intentId: seeded.intentId, status: 'reconciled_applied' });

      // The peer pod hears the tombstone over Redis pub/sub, after the response.
      await vi.waitFor(() => {
        expect(seeded.closes).toEqual([{ code: 4404, reason: 'committed_delete' }]);
        expect(peer!.getRoom(seeded.pageId)).toBeUndefined();
      });
    });

    it.each(REMOTE_DELETE_KINDS)(
      'keeps the room open and the page live when %s recovery proves the remote delete never started',
      async (kind) => {
        const runtime = getDefaultCollabRuntime()!;
        const seeded = await seedRecoverableRemoteDelete({
          kind,
          runtime,
          writable: true,
          remoteStarted: false,
        });
        expect(seeded.joinedWritable).toBe(true);

        await expect(reconcilePageWriteIntent(seeded.intentId, {
          actorId: seeded.recoveryAdminId,
          reason: 'Settle the undispatched remote delete and keep the page',
        })).resolves.toEqual({ intentId: seeded.intentId, status: 'reconciled_not_applied' });

        expect(seeded.closes).toEqual([]);
        expect(runtime.getRoom(seeded.pageId)).toBeDefined();
        expect(await redis.sMembers(`collab:active:${seeded.pageId}`))
          .toContain(`${runtime.podId}:${seeded.connId}`);
        expect((await query<{ deleted_at: Date | null }>(
          'SELECT deleted_at FROM pages WHERE id = $1',
          [seeded.pageId],
        )).rows).toEqual([{ deleted_at: null }]);
        expect(mockRequest).not.toHaveBeenCalled();
      },
    );

    it('does not close the room while the recovery settlement rolls back, and closes it on the successful retry', async () => {
      const runtime = getDefaultCollabRuntime()!;
      const seeded = await seedRecoverableRemoteDelete({
        kind: 'pages.bulk.delete.remote',
        runtime,
        writable: false,
      });
      await query(`INSERT INTO ${failingSettlements} (intent_id) VALUES ($1)`, [seeded.intentId]);
      mockRequest.mockResolvedValue(jsonResponse({ message: 'Not found' }, 404) as never);

      await expect(reconcilePageWriteIntent(seeded.intentId, {
        actorId: seeded.recoveryAdminId,
        reason: 'The settlement of this recovered delete fails and rolls back',
      })).rejects.toMatchObject({ code: '40001' });

      // 4404 is permanent: nothing may close while the deletion is uncommitted.
      expect(seeded.closes).toEqual([]);
      expect(runtime.getRoom(seeded.pageId)).toBeDefined();
      expect((await query<{ hidden: boolean }>(
        'SELECT deleted_at IS NOT NULL AS hidden FROM pages WHERE id = $1',
        [seeded.pageId],
      )).rows).toEqual([{ hidden: true }]);
      expect((await query<{ status: string }>(
        'SELECT status FROM page_write_intents WHERE id = $1',
        [seeded.intentId],
      )).rows).toEqual([{ status: 'pending' }]);

      await query(`DELETE FROM ${failingSettlements} WHERE intent_id = $1`, [seeded.intentId]);
      await expect(reconcilePageWriteIntent(seeded.intentId, {
        actorId: seeded.recoveryAdminId,
        reason: 'Retry the recovered delete once its settlement can commit',
      })).resolves.toEqual({ intentId: seeded.intentId, status: 'reconciled_applied' });

      expect(seeded.closes).toEqual([{ code: 4404, reason: 'committed_delete' }]);
      expect(runtime.getRoom(seeded.pageId)).toBeUndefined();
    });
  });

  it('holds recovery administrator authority through the final publication transaction', async () => {
    const seeded = await seedPendingLabelIntent({ remoteStarted: true, remoteCompleted: true });
    const reading = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    mockRequest.mockImplementationOnce(async () => {
      reading.resolve();
      await releaseRead.promise;
      return jsonResponse({ results: [{ name: 'after' }, { name: 'reviewed' }, { name: 'all-ai' }] }) as never;
    });
    const pending = reconcilePageWriteIntent(seeded.intentId, {
      actorId: seeded.recoveryAdminId,
      reason: 'Publication keeps administrator authority locked until settlement commits',
    });
    const demoter = await getPool().connect();
    let demoting: Promise<unknown> | undefined;
    try {
      await reading.promise;
      await demoter.query('BEGIN');
      const demoterPid = (await demoter.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]!.pid;
      demoting = demoter.query("UPDATE users SET role = 'user' WHERE id = $1", [seeded.recoveryAdminId]);
      await vi.waitFor(async () => {
        const waiting = await query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database()
                AND pid = $1
                AND wait_event_type = 'Lock'
           ) AS waiting`,
          [demoterPid],
        );
        expect(waiting.rows[0]!.waiting).toBe(true);
      });
      releaseRead.resolve();
      await expect(pending).resolves.toEqual({
        intentId: seeded.intentId,
        status: 'reconciled_applied',
      });
      await demoting;
      await demoter.query('COMMIT');
      expect((await query('SELECT labels FROM pages WHERE id = $1', [seeded.pageId])).rows)
        .toEqual([{ labels: ['after', 'reviewed', 'all-ai'] }]);
      expect((await query('SELECT status FROM page_write_intents WHERE id = $1', [seeded.intentId])).rows)
        .toEqual([{ status: 'reconciled_applied' }]);
      expect((await query('SELECT role FROM users WHERE id = $1', [seeded.recoveryAdminId])).rows)
        .toEqual([{ role: 'user' }]);
    } finally {
      releaseRead.resolve();
      await pending.catch(() => undefined);
      await demoter.query('ROLLBACK').catch(() => undefined);
      demoter.release();
      await demoting?.catch(() => undefined);
    }
  });

  it.each([
    ['all', [], 'all-ai'], ['all', ['ai:all'], 'all-ai'],
    ['local_only', [], 'local-ai-only'], ['local_only', ['ai:local'], 'local-ai-only'],
    ['none', [], 'no-ai'], ['none', ['ai:none'], 'no-ai'],
  ] as const)('repairs legacy %s reserved slot %j without rewriting acknowledged evidence', async (policy, slot, canonical) => {
    const seeded = await seedPendingLabelIntent({ remoteStarted: true, remoteCompleted: true });
    // A genuine pre-cutover pending command: old target and terminal receipt
    // remain immutable, including after recovery has aligned the remote mirror.
    await query('UPDATE pages SET ai_policy = $2, labels = $3, body_html = $4, body_text = $5 WHERE id = $1',
      [seeded.pageId, policy, ['before', ...slot], '<p>Authored recovery body</p>', 'Authored recovery body']);
    const oldTarget = ['after', 'reviewed', ...slot];
    await query(`UPDATE page_write_intents i SET effect = jsonb_set(effect, '{targetLabels}', $2::jsonb),
      revisions = jsonb_build_object(p.id::text, jsonb_build_object('contentRevision', p.content_revision::text,
      'lifecycleRevision', p.lifecycle_revision::text)) FROM pages p WHERE i.id = $1 AND p.id = $3`,
    [seeded.intentId, JSON.stringify(oldTarget), seeded.pageId]);
    const original = (await query('SELECT effect, remote_terminal_result FROM page_write_intents WHERE id = $1', [seeded.intentId])).rows[0];
    const content = (await query('SELECT ai_policy, ai_policy_revision, body_html, body_text FROM pages WHERE id = $1', [seeded.pageId])).rows[0];
    let remote = [...oldTarget];
    mockRequest.mockImplementation(async (_url, options) => {
      if (options?.method === 'POST') {
        const added = JSON.parse(String(options.body)) as Array<{ name: string }>;
        expect(added).toEqual([{ prefix: 'global', name: canonical }]);
        remote.push(...added.map((label) => label.name));
      } else if (options?.method === 'DELETE') {
        remote = remote.filter((label) => !String(_url).includes(encodeURIComponent(label)));
      }
      return jsonResponse({ results: remote.map((name) => ({ name })) }) as never;
    });
    const holders: PoolClient[] = [];
    while (holders.length < getPool().options.max - 1) holders.push(await getPool().connect());
    try {
      await expect(reconcilePageWriteIntent(seeded.intentId, {
        actorId: seeded.recoveryAdminId, reason: 'Repair the canonical reserved slot of the acknowledged legacy label target',
      })).resolves.toMatchObject({ status: 'reconciled_applied' });
    } finally { holders.forEach((holder) => holder.release()); }
    expect(remote.sort()).toEqual(['after', 'reviewed', canonical].sort());
    expect((await query('SELECT effect, remote_terminal_result FROM page_write_intents WHERE id = $1', [seeded.intentId])).rows[0]).toEqual(original);
    expect((await query('SELECT ai_policy, ai_policy_revision, body_html, body_text FROM pages WHERE id = $1', [seeded.pageId])).rows[0]).toEqual(content);
    const journal = (await query('SELECT plan, next_step, in_flight, outcomes, completed_at FROM page_label_canonical_repairs WHERE intent_id = $1', [seeded.intentId])).rows[0]!;
    expect(journal.plan.before).toEqual([...oldTarget].sort());
    expect(journal.plan.after).toEqual(remote);
    expect(journal.in_flight).toBe(false);
    expect(journal.outcomes).toHaveLength(slot.length + 1);
    expect(journal.completed_at).toBeInstanceOf(Date);
    await expect(withPageWriteTransaction([seeded.pageId], async (client) => {
      await client.query('UPDATE pages SET title = $2 WHERE id = $1', [seeded.pageId, 'Fresh write after recovery']);
    })).resolves.toBeUndefined();
  });

  it('refuses independent remote changes and retains unknown canonical request outcomes', async () => {
    const seeded = await seedPendingLabelIntent({ remoteStarted: true, remoteCompleted: true });
    await query(`UPDATE page_write_intents SET effect = jsonb_set(effect, '{targetLabels}', '["after","reviewed"]') WHERE id = $1`, [seeded.intentId]);
    mockRequest.mockResolvedValue(jsonResponse({ results: [{ name: 'independent' }] }) as never);
    const authorization = { actorId: seeded.recoveryAdminId, reason: 'Repair only a verified exact legacy terminal target' };
    await expect(reconcilePageWriteIntent(seeded.intentId, authorization)).rejects.toMatchObject({ reason: 'intent_terminal_evidence_mismatch' });
    expect(mockRequest.mock.calls.every(([, options]) => !options?.method || options.method === 'GET')).toBe(true);
    mockRequest.mockImplementation(async (_url, options) => {
      if (options?.method === 'POST') throw new Error('lost response after remote request');
      return jsonResponse({ results: [{ name: 'after' }, { name: 'reviewed' }] }) as never;
    });
    await expect(reconcilePageWriteIntent(seeded.intentId, authorization)).rejects.toThrow('lost response');
    const calls = mockRequest.mock.calls.length;
    await expect(reconcilePageWriteIntent(seeded.intentId, authorization)).rejects.toMatchObject({ reason: 'intent_outcome_unrecoverable' });
    expect(mockRequest).toHaveBeenCalledTimes(calls);
    expect((await query('SELECT status FROM page_write_intents WHERE id = $1', [seeded.intentId])).rows[0].status).toBe('pending');
  });

  it('owns the production recovery callback until publication finishes before acknowledging quiescence', async () => {
    const seeded = await seedPendingLabelIntent({ remoteStarted: true, remoteCompleted: true });
    const quiescenceAdminId = await seedRecoveryAdmin('quiescence');
    let enterRead!: () => void;
    let releaseRead!: () => void;
    const reading = new Promise<void>((resolve) => { enterRead = resolve; });
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    mockRequest.mockImplementationOnce(async () => {
      enterRead();
      await readGate;
      return jsonResponse({ results: [{ name: 'after' }, { name: 'reviewed' }, { name: 'all-ai' }] }) as never;
    });
    const pending = reconcilePageWriteIntent(seeded.intentId, {
      actorId: seeded.recoveryAdminId, reason: 'Verify terminal labels on the recovering backend before publishing them',
    });
    let quiescing: Promise<RuntimeQuiescenceAcknowledgment> | undefined;
    try {
      await reading;
      const owned = (await query<{ runtime_id: string; recovery_started_at: Date | null }>(
        'SELECT runtime_id, recovery_started_at FROM page_write_intents WHERE id = $1',
        [seeded.intentId],
      )).rows[0]!;
      expect(owned.runtime_id).not.toMatch(/^dead-/);
      expect(owned.recovery_started_at).toBeInstanceOf(Date);
      await expect(reconcilePageWriteIntent(seeded.intentId, {
        actorId: seeded.recoveryAdminId, reason: 'A second request must not enter the same live recovery callback',
      })).rejects.toMatchObject({ reason: 'intent_recovery_running' });
      quiescing = quiescePageWriterRuntime({
        actorId: quiescenceAdminId, reason: 'Drain this recovering runtime without abandoning its active callback',
      });
      await vi.waitFor(async () => {
        const requested = await query<{ count: string }>(
          `SELECT COUNT(*) AS count FROM audit_log
            WHERE user_id = $1 AND resource_id = $2
              AND metadata->>'action' = 'page_writer_quiesce_requested'`,
          [quiescenceAdminId, owned.runtime_id],
        );
        expect(Number(requested.rows[0]!.count)).toBe(1);
      });
      expect((await query('SELECT quiesced_at FROM page_writer_runtimes WHERE runtime_id = $1', [owned.runtime_id])).rows)
        .toEqual([{ quiesced_at: null }]);
      await query('UPDATE users SET deactivated_at = NOW() WHERE id = $1', [quiescenceAdminId]);
      releaseRead();
      await expect(pending).resolves.toEqual({ intentId: seeded.intentId, status: 'reconciled_applied' });
      await expect(quiescing).rejects.toMatchObject({
        statusCode: 403,
        reason: 'recovery_admin_required',
      });
      expect((await query('SELECT quiesced_at FROM page_writer_runtimes WHERE runtime_id = $1', [owned.runtime_id])).rows)
        .toEqual([{ quiesced_at: null }]);
      await expect(
        withPageWriteTransaction([seeded.pageId], async () => undefined),
      ).rejects.toMatchObject({ statusCode: 409, reason: 'runtime_quiescing' });
      await query('UPDATE users SET deactivated_at = NULL WHERE id = $1', [quiescenceAdminId]);
      const ack = await quiescePageWriterRuntime({
        actorId: quiescenceAdminId,
        reason: 'Retry final acknowledgment after restoring administrator authority',
      });
      expect((await query('SELECT labels FROM pages WHERE id = $1', [seeded.pageId])).rows)
        .toEqual([{ labels: ['after', 'reviewed', 'all-ai'] }]);
      await expect(fencePageWriterRuntime({
        mode: 'owner_ack', runtimeId: ack.runtimeId, acknowledgmentId: ack.acknowledgmentId,
        actorId: quiescenceAdminId, reason: 'The recovering owner acknowledged only after its callback and publication settled',
      })).resolves.toEqual({ unresolvedIntents: 0 });
    } finally {
      releaseRead();
      await pending.catch(() => undefined);
      await quiescing?.catch(() => undefined);
      await query('UPDATE users SET deactivated_at = NULL WHERE id = $1', [quiescenceAdminId]);
    }
  });
});
