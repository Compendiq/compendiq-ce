import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextEventLoopTurn } from 'node:timers/promises';
import type { PoolClient } from 'pg';
import { createClient, type RedisClientType } from 'redis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { request } from 'undici';
import type * as Undici from 'undici';
import type { WebSocket } from 'ws';
import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import {
  isDbAvailable,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
  waitForDatabaseCondition,
} from '../../../test-db-helper.js';
import { isRedisAvailable } from '../../../test-redis-helper.js';
import { withPostgresWireFault } from '../../../test-pg-wire-fault.js';
import { getPool, query } from '../../../core/db/postgres.js';
import {
  collabDocChannel,
  createCollabRuntime,
  getDefaultCollabRuntime,
  initCollabBus,
} from '../../../core/services/collab-room-service.js';
import type * as CollabModule from '../../../core/services/collab-room-service.js';
import type * as PersistModule from '../../../core/services/collab-persistence.js';
import {
  lockPageLifecycle,
  pageWriteIntentHoldsDrain,
  reconcilePageWriteIntent,
  withPageLifecycleRead,
} from '../../../core/services/page-write-admission.js';
import {
  previewPageBaseline,
  setPageBaselineCreationEnabled,
} from '../../../core/services/page-baseline-service.js';
import {
  PAGE_WRITER_ENFORCEMENT_VERSION,
  registerPageBaselineEnforcementReadiness,
  setPageBaselineReadinessProvider,
} from '../../../core/services/page-baseline-governance.js';
import { setRedisClient } from '../../../core/services/redis-cache.js';
import { encryptPat } from '../../../core/utils/crypto.js';
import { isConfluenceEnabled } from '../../../core/services/confluence-integration.js';
import {
  confluencePagePutDigest,
  registerConfluencePagePutIntentReconcilers,
} from './page-put-intent-reconciler.js';
import {
  registerCollabCommitIntentReconciler,
  type CollabCommitImage,
} from './collab-commit-intent-reconciler.js';

vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof Undici>()),
  request: vi.fn(),
}));

const mockRequest = vi.mocked(request);
const [dbAvailable, redisAvailable] = await Promise.all([isDbAvailable(), isRedisAvailable()]);
let sequence = 0;

function jsonResponse(data: unknown, statusCode = 200) {
  return {
    statusCode,
    headers: {},
    body: { text: async () => JSON.stringify(data) },
  };
}

async function insertUser(role: 'user' | 'admin'): Promise<string> {
  sequence += 1;
  const result = await query<{ id: string }>(
    `INSERT INTO users (username, email, password_hash, role)
     VALUES ($1, $2, 'x', $3)
     RETURNING id`,
    [`put-recovery-${sequence}`, `put-recovery-${sequence}@test.invalid`, role],
  );
  return result.rows[0]!.id;
}

interface SeededIntent {
  intentId: string;
  pageId: number;
  confluenceId: string;
  digest: string;
  improvementId: string | null;
  targetVersion: number | null;
}

async function seedPendingIntent(input: {
  kind:
    | 'page.ai_apply'
    | 'page.version_restore'
    | 'collab.commit.confluence'
    | 'collab.commit.confluence.media';
  actorId: string;
  fencedBy: string;
  expectedRemoteVersion: number;
  expectedLocalVersion?: number;
  intendedTitle: string;
  intendedStorage: string;
  mediaImages?: CollabCommitImage[];
}): Promise<SeededIntent> {
  const confluenceId = `conf-${sequence}-${input.kind}`;
  const page = await query<{
    id: number;
    content_revision: string;
    lifecycle_revision: string;
  }>(
    `INSERT INTO pages
       (confluence_id, space_key, title, body_html, body_storage, body_text, version, remote_version,
        source, visibility, created_by_user_id, embedding_dirty, embedding_status)
     VALUES ($1, 'REC', 'Local title', '<p>local</p>', '<p>local</p>', 'local', $2, $4,
             'confluence', 'private', $3, FALSE, 'not_embedded')
     RETURNING id, content_revision::text, lifecycle_revision::text`,
    [confluenceId, input.expectedLocalVersion ?? input.expectedRemoteVersion, input.actorId, input.expectedRemoteVersion],
  );
  const pageRow = page.rows[0]!;
  const digest = confluencePagePutDigest({
    pageId: pageRow.id,
    confluenceId,
    title: input.intendedTitle,
    bodyStorage: input.intendedStorage,
    expectedRemoteVersion: input.expectedRemoteVersion,
  });
  const runtimeId = `recovery-runtime-${randomUUID()}`;
  const acknowledgmentId = randomUUID();
  await query(
    `INSERT INTO page_writer_runtimes
       (runtime_id, deployment_identity, quiesced_at, quiescence_ack, fenced_at,
        fenced_by, fence_reason, fence_proof, enforcement_version)
     VALUES ($1, $2::jsonb, NOW(), $3, NOW(), $4,
             'Owner runtime quiesced before conditional recovery', $5::jsonb, $6)`,
    [
      runtimeId,
      JSON.stringify({ host: 'recovery-test', pid: sequence, startedAt: new Date().toISOString() }),
      acknowledgmentId,
      input.fencedBy,
      JSON.stringify({
        kind: 'owner_quiescence_ack',
        acknowledgmentId,
        deploymentIdentity: { host: 'recovery-test' },
      }),
      PAGE_WRITER_ENFORCEMENT_VERSION,
    ],
  );
  const intentId = randomUUID();
  const revisions = {
    [pageRow.id]: {
      contentRevision: pageRow.content_revision,
      lifecycleRevision: pageRow.lifecycle_revision,
    },
  };
  let improvementId: string | null = null;
  let targetVersion: number | null = null;
  let publicationEffect: Record<string, unknown>;
  if (input.kind === 'page.ai_apply') {
    const improvement = await query<{ id: string }>(
      `INSERT INTO llm_improvements
         (user_id, page_id, improvement_type, model, original_content, improved_content, status)
       VALUES ($1, $2, 'clarity', 'test-model', 'old', 'intended', 'completed')
       RETURNING id`,
      [input.actorId, pageRow.id],
    );
    improvementId = improvement.rows[0]!.id;
    publicationEffect = { improvementId };
  } else if (input.kind === 'page.version_restore') {
    targetVersion = 2;
    await query(
      `INSERT INTO page_versions
         (page_id, source, version_number, title, body_html, body_text)
       VALUES ($1, 'confluence', $2, $3, $4, 'intended storage')`,
      [pageRow.id, targetVersion, input.intendedTitle, input.intendedStorage],
    );
    publicationEffect = { targetVersion };
  } else if (input.kind === 'collab.commit.confluence.media') {
    publicationEffect = {
      images: input.mediaImages ?? [{
        filename: 'planned.png',
        mimeType: 'image/png',
        size: 17,
        contentSha256: 'a'.repeat(64),
      }],
    };
  } else {
    publicationEffect = {};
  }
  const effect = {
    effectClass: 'remote',
    pageId: pageRow.id,
    confluenceId,
    expectedRemoteVersion: String(input.expectedRemoteVersion),
    ...(input.expectedLocalVersion === undefined ? {} : { expectedLocalVersion: input.expectedLocalVersion }),
    intendedStateDigest: digest,
    ...publicationEffect,
  };
  await query(
    `INSERT INTO page_write_intents
       (id, runtime_id, kind, actor_id, page_ids, revisions, recovery_mode, effect)
     VALUES ($1, $2, $3, $4, ARRAY[$5]::integer[], $6::jsonb,
             $7, $8::jsonb)`,
    [
      intentId,
      runtimeId,
      input.kind,
      input.actorId,
      pageRow.id,
      JSON.stringify(revisions),
      input.kind === 'collab.commit.confluence.media'
        ? 'remote_terminal_only'
        : 'remote_conditional',
      JSON.stringify(effect),
    ],
  );
  return {
    intentId,
    pageId: pageRow.id,
    confluenceId,
    digest,
    improvementId,
    targetVersion,
  };
}

async function statusAndProof(intentId: string): Promise<{
  status: string;
  settlement_proof: { details: Record<string, unknown> } | null;
}> {
  const result = await query<{
    status: string;
    settlement_proof: { details: Record<string, unknown> } | null;
  }>(
    `SELECT status, settlement_proof FROM page_write_intents WHERE id = $1`,
    [intentId],
  );
  return result.rows[0]!;
}

async function localPageState(pageId: number): Promise<{
  title: string;
  body_html: string;
  body_storage: string;
  body_text: string;
  version: number;
  embedding_dirty: boolean;
  image_analysis_dirty: boolean;
}> {
  const result = await query<{
    title: string;
    body_html: string;
    body_storage: string;
    body_text: string;
    version: number;
    embedding_dirty: boolean;
    image_analysis_dirty: boolean;
  }>(
    `SELECT title, body_html, body_storage, body_text, version,
            embedding_dirty, image_analysis_dirty
       FROM pages WHERE id = $1`,
    [pageId],
  );
  return result.rows[0]!;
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

/** The persisted document of an earlier collaborative session of the page. */
async function insertCollaborativeRow(
  pageId: number,
  text: string,
): Promise<{ doc_state: Buffer; doc_epoch: string }> {
  const doc = typedDocument(text);
  try {
    const row = await query<{ doc_state: Buffer; doc_epoch: string }>(
      `INSERT INTO page_collaborative_docs (page_id, doc_state, state_vector, version, updated_at)
       VALUES ($1, $2, $3, 1, NOW())
       RETURNING doc_state, doc_epoch::text`,
      [pageId, Buffer.from(Y.encodeStateAsUpdate(doc)), Buffer.from(Y.encodeStateVector(doc))],
    );
    return row.rows[0]!;
  } finally {
    doc.destroy();
  }
}

async function collaborativeRow(pageId: number): Promise<{ doc_state: Buffer; doc_epoch: string } | null> {
  const row = await query<{ doc_state: Buffer; doc_epoch: string }>(
    'SELECT doc_state, doc_epoch::text FROM page_collaborative_docs WHERE page_id = $1',
    [pageId],
  );
  return row.rows[0] ?? null;
}

/** A socket attached straight to a runtime that records the controls and closes the server sent it. */
function recordingSocket(): { ws: WebSocket; controls: string[]; closes: Array<{ code: number; reason: string }> } {
  const controls: string[] = [];
  const closes: Array<{ code: number; reason: string }> = [];
  const ws = {
    readyState: 1,
    send(data: Uint8Array) {
      const decoder = decoding.createDecoder(new Uint8Array(data));
      if (decoding.readVarUint(decoder) !== 4) return; // control
      const control: unknown = JSON.parse(decoding.readVarString(decoder));
      if (typeof control === 'object' && control !== null && 'type' in control && typeof control.type === 'string') {
        controls.push(control.type);
      }
    },
    close(code?: number, reason?: string) {
      closes.push({ code: code ?? 1005, reason: String(reason ?? '') });
    },
  };
  return { ws: ws as unknown as WebSocket, controls, closes };
}

describe.skipIf(!dbAvailable || !redisAvailable)('conditional Confluence page PUT intent recovery — real PostgreSQL and Redis', () => {
  let originalActorId = '';
  let administratorId = '';
  let attachmentsDir: string;
  let cacheProducer: RedisClientType;
  let cacheObserver: RedisClientType;
  let closeCollabBus: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    await setupTestDb();
    attachmentsDir = await mkdtemp(join(tmpdir(), 'conditional-publication-'));
    vi.stubEnv('ATTACHMENTS_DIR', attachmentsDir);
    registerPageBaselineEnforcementReadiness();
    registerConfluencePagePutIntentReconcilers();
    registerCollabCommitIntentReconciler();
    cacheProducer = createClient({
      url: process.env.REDIS_URL,
      socket: { reconnectStrategy: false },
    });
    cacheObserver = cacheProducer.duplicate();
    await Promise.all([cacheProducer.connect(), cacheObserver.connect()]);
    setRedisClient(cacheProducer);
    // The reconciling pod's collaboration runtime: an applied recovery of a
    // collaborative Save hints its rooms through it (#2127).
    closeCollabBus = await initCollabBus(cacheProducer);
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await truncateAllTables();
    originalActorId = await insertUser('user');
    administratorId = await insertUser('admin');
    await query(`INSERT INTO spaces (space_key, space_name) VALUES ('REC', 'Recovery')`);
    const writerRole = await query<{ id: number }>(
      `INSERT INTO roles (name, display_name, permissions)
       VALUES ($1, 'Conditional recovery writer', ARRAY['read', 'write']) RETURNING id`,
      [`conditional-recovery-writer-${randomUUID()}`],
    );
    await query(
      `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id)
       VALUES ('REC', 'user', $1, $2)`,
      [originalActorId, writerRole.rows[0]!.id],
    );
    await query(
      `INSERT INTO user_settings (user_id, confluence_url, confluence_pat)
       VALUES ($1, 'https://confluence.example.com', $2)`,
      [originalActorId, encryptPat('original-actor-pat')],
    );
    await query(
      `INSERT INTO user_settings (user_id, confluence_enabled)
       VALUES ($1, FALSE)`,
      [administratorId],
    );
    await setPageBaselineCreationEnabled(administratorId, true);
  });

  afterAll(async () => {
    await closeCollabBus?.();
    await Promise.all(
      [cacheProducer, cacheObserver]
        .filter((client) => client.isOpen)
        .map((client) => client.quit()),
    );
    await teardownTestDb();
    setPageBaselineReadinessProvider(null);
    vi.unstubAllEnvs();
    await rm(attachmentsDir, { recursive: true, force: true });
  });

  /** The messages published on the page's collaborative channel, seen on a connection of their own. */
  async function observeDocChannel(pageId: number): Promise<unknown[]> {
    const messages: unknown[] = [];
    const observer = cacheProducer.duplicate();
    await observer.connect();
    onTestFinished(() => observer.quit().then(() => undefined));
    await observer.subscribe(collabDocChannel(pageId), (message) => { messages.push(JSON.parse(message)); });
    return messages;
  }

  const RETIRE_HINT = expect.objectContaining({ kind: 'tombstone', reason: 'doc_reset', hint: true });

  const MEDIA_TITLE = 'Acknowledged media commit';
  const MEDIA_STORAGE = '<ac:image><ri:attachment ri:filename="planned.png"/></ac:image><p>PUBLISHED_BY_SAVE</p>';

  /** A media Save of the original actor whose upload and page update returned; its terminal response is recorded. */
  async function seedAcknowledgedMediaIntent(): Promise<SeededIntent> {
    const intent = await seedPendingIntent({
      kind: 'collab.commit.confluence.media',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion: 5,
      intendedTitle: MEDIA_TITLE,
      intendedStorage: MEDIA_STORAGE,
    });
    await query(
      `UPDATE page_write_intents
          SET effect_started_at = NOW(),
              effect_finished_at = NOW(),
              remote_effect_started_at = NOW(),
              remote_effects_completed_at = NOW(),
              remote_terminal_result = $2::jsonb
        WHERE id = $1`,
      [
        intent.intentId,
        JSON.stringify({
          accepted: true,
          confluenceId: intent.confluenceId,
          expectedVersion: 6,
          observedConfluenceId: intent.confluenceId,
          version: 6,
          attachments: [{ accepted: true, filename: 'planned.png' }],
        }),
      ],
    );
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: intent.confluenceId,
      type: 'page',
      status: 'current',
      title: MEDIA_TITLE,
      version: { number: 6, when: '2026-09-01T00:00:00Z' },
      body: { storage: { value: MEDIA_STORAGE } },
    }) as never);
    return intent;
  }

  function reconcileMedia(intentId: string) {
    return reconcilePageWriteIntent(intentId, {
      actorId: administratorId,
      reason: 'Publish the acknowledged collaborative media Save after its owner stopped',
    });
  }

  /** Hold the page lifecycle lock until released. `waiters` counts the backends queued behind it. */
  async function holdLifecycleLock(pageId: number): Promise<{
    release: () => Promise<void>;
    waiters: (count: number) => Promise<boolean>;
  }> {
    const holder: PoolClient = await getPool().connect();
    await holder.query('BEGIN');
    await lockPageLifecycle(holder, [pageId]);
    const pid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    };
    onTestFinished(release);
    return {
      release,
      waiters: (count) => waitForDatabaseCondition(async () => {
        const blocked = await query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM pg_stat_activity
            WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
          [pid],
        );
        return Number(blocked.rows[0]!.count) >= count;
      }),
    };
  }

  /**
   * Another backend process inside this one: fresh module instances with
   * their own runtime id, pool and rooms (the replica of
   * `page-write-quiescence.integration.test.ts`), on the same Redis.
   */
  async function anotherProcess(): Promise<{ runtime: CollabModule.CollabRuntime; persist: typeof PersistModule }> {
    vi.resetModules();
    // Dynamic on purpose: each replica needs fresh module instances.
    const pg = await import('../../../core/db/postgres.js');
    const redisCache = await import('../../../core/services/redis-cache.js');
    const collab = await import('../../../core/services/collab-room-service.js');
    const persist = await import('../../../core/services/collab-persistence.js');
    vi.resetModules();
    redisCache.setRedisClient(cacheProducer);
    const runtime = await collab.createCollabRuntime(cacheProducer, `recovery-replica-${randomUUID()}`);
    onTestFinished(async () => {
      await runtime.close();
      await pg.closePool();
    });
    return { runtime, persist };
  }

  it.each([
    ['page.ai_apply', false],
    ['page.version_restore', false],
    ['page.version_restore', true],
  ] as const)(
    'settles %s when current E+1 has the intended digest (placeholder history: %s)',
    async (kind, placeholderHistory) => {
      const expectedRemoteVersion = 5;
      const intendedTitle = placeholderHistory ? 'Local title' : 'Intended title';
      const intendedStorage = '<p>intended storage</p>';
      const intent = await seedPendingIntent({
        kind,
        actorId: originalActorId,
        fencedBy: administratorId,
        expectedRemoteVersion,
        intendedTitle,
        intendedStorage,
      });
      let unrelatedImprovementId: string | null = null;
      if (kind === 'page.ai_apply') {
        const unrelated = await query<{ id: string }>(
          `INSERT INTO llm_improvements
             (user_id, page_id, improvement_type, model, original_content, improved_content, status)
           VALUES ($1, $2, 'grammar', 'later-model', 'other old', 'other new', 'completed')
           RETURNING id`,
          [originalActorId, intent.pageId],
        );
        unrelatedImprovementId = unrelated.rows[0]!.id;
      } else {
        if (placeholderHistory) {
          await query(
            "UPDATE page_versions SET title = 'v2' WHERE page_id = $1 AND version_number = 2",
            [intent.pageId],
          );
        }
        await query(
          `INSERT INTO page_versions (page_id, source, version_number, title)
           VALUES ($1, 'confluence', 5, $2)`,
          [intent.pageId, placeholderHistory ? 'v5' : 'Local title'],
        );
      }
      const pageCacheKey = `kb:${originalActorId}:pages:article:${intent.pageId}`;
      const searchCacheKey = `kb:${administratorId}:search:recovered-${intent.pageId}`;
      const unrelatedCacheKey = `put-recovery:${randomUUID()}`;
      await cacheObserver.mSet({
        [pageCacheKey]: 'stale authored page',
        [searchCacheKey]: 'stale search result',
        [unrelatedCacheKey]: 'keep',
      });
      await query(
        `INSERT INTO page_collaborative_docs (page_id, doc_state)
         VALUES ($1, $2)`,
        [intent.pageId, Buffer.from('stale collaborative body')],
      );
      mockRequest.mockResolvedValueOnce(jsonResponse({
        id: intent.confluenceId,
        type: 'page',
        status: 'current',
        title: intendedTitle,
        version: { number: 6, when: '2026-09-01T00:00:00Z' },
        body: { storage: { value: intendedStorage } },
      }) as never);

      await expect(reconcilePageWriteIntent(intent.intentId, {
        actorId: administratorId,
        reason: 'Current E+1 exactly matches the durable intended state digest',
      })).resolves.toEqual({ intentId: intent.intentId, status: 'reconciled_applied' });

      const settled = await statusAndProof(intent.intentId);
      expect(settled.status).toBe('reconciled_applied');
      expect(settled.settlement_proof?.details).toMatchObject({
        conditionalExpectedVersion: '5',
        observedRemoteVersion: '6',
        providerResult: 'applied',
        intendedStateDigest: intent.digest,
        observedStateDigest: intent.digest,
      });
      const durableIntent = await query<{
        effect: Record<string, unknown>;
        settlement_proof: Record<string, unknown>;
      }>(
        'SELECT effect, settlement_proof FROM page_write_intents WHERE id = $1',
        [intent.intentId],
      );
      expect(Object.keys(durableIntent.rows[0]!.effect).sort()).toEqual(
        (kind === 'page.ai_apply'
          ? [
              'confluenceId',
              'effectClass',
              'expectedRemoteVersion',
              'improvementId',
              'intendedStateDigest',
              'pageId',
            ]
          : [
              'confluenceId',
              'effectClass',
              'expectedRemoteVersion',
              'intendedStateDigest',
              'pageId',
              'targetVersion',
            ]).sort(),
      );
      expect(JSON.stringify(durableIntent.rows[0]!.effect)).not.toContain(intendedTitle);
      expect(JSON.stringify(durableIntent.rows[0]!.effect)).not.toContain(intendedStorage);
      expect(JSON.stringify(durableIntent.rows[0]!.settlement_proof)).not.toContain(intendedTitle);
      expect(JSON.stringify(durableIntent.rows[0]!.settlement_proof)).not.toContain(intendedStorage);
      expect(await localPageState(intent.pageId)).toEqual({
        title: intendedTitle,
        body_html: intendedStorage,
        body_storage: intendedStorage,
        body_text: 'intended storage',
        version: 6,
        embedding_dirty: true,
        image_analysis_dirty: true,
      });
      if (kind === 'page.ai_apply') {
        const improvements = await query<{ id: string; status: string }>(
          `SELECT id, status FROM llm_improvements
            WHERE page_id = $1 ORDER BY created_at, id`,
          [intent.pageId],
        );
        expect(improvements.rows.find((row) => row.id === intent.improvementId)?.status).toBe('applied');
        expect(improvements.rows.find((row) => row.id === unrelatedImprovementId)?.status).toBe('completed');
      } else {
        const snapshot = await query<{
          title: string;
          body_html: string;
          body_text: string;
        }>(
          `SELECT title, body_html, body_text
             FROM page_versions
            WHERE page_id = $1 AND version_number = 5`,
          [intent.pageId],
        );
        expect(snapshot.rows[0]).toEqual({
          title: 'Local title',
          body_html: '<p>local</p>',
          body_text: 'local',
        });
      }
      expect(
        (await query('SELECT 1 FROM page_collaborative_docs WHERE page_id = $1', [intent.pageId])).rows,
      ).toEqual([]);
      expect(
        await cacheObserver.mGet([pageCacheKey, searchCacheKey, unrelatedCacheKey]),
      ).toEqual([null, null, 'keep']);
      await cacheObserver.del(unrelatedCacheKey);
      expect(
        (await query<{ cache_invalidation_pending: boolean }>(
          'SELECT cache_invalidation_pending FROM page_write_intents WHERE id = $1',
          [intent.intentId],
        )).rows[0]?.cache_invalidation_pending,
      ).toBe(false);
      await expect(previewPageBaseline(intent.pageId, administratorId)).rejects.toMatchObject({
        statusCode: 409,
        reason: 'standalone_article_required',
      });
      expect((await query(
        `SELECT id FROM page_baselines WHERE original_page_id = $1`,
        [intent.pageId],
      )).rows).toEqual([]);
      expect(mockRequest.mock.calls[0]?.[1]).toMatchObject({
        headers: { Authorization: 'Bearer original-actor-pat' },
      });
    },
  );

  it.each([undefined, 6])('recovers a collaborative commit and ends its document lineage (expected local: %s)', async (expectedLocalVersion) => {
    const expectedRemoteVersion = 5;
    const intendedTitle = 'Recovered collaborative title';
    const intendedStorage = '<p>recovered collaborative body</p>';
    const intent = await seedPendingIntent({
      kind: 'collab.commit.confluence',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion,
      ...(expectedLocalVersion === undefined ? {} : { expectedLocalVersion }),
      intendedTitle,
      intendedStorage,
    });
    await query(
      `INSERT INTO page_collaborative_docs (page_id, doc_state)
       VALUES ($1, $2)`,
      [intent.pageId, Buffer.from('retained-yjs-state')],
    );
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: intent.confluenceId,
      type: 'page',
      status: 'current',
      title: intendedTitle,
      version: { number: expectedRemoteVersion + 1, when: '2026-09-01T00:00:00Z' },
      body: { storage: { value: intendedStorage } },
    }) as never);

    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'Recover the exact conditional collaborative page update after restart',
    })).resolves.toEqual({
      intentId: intent.intentId,
      status: 'reconciled_applied',
    });

    expect(await localPageState(intent.pageId)).toEqual({
      title: intendedTitle,
      body_html: intendedStorage,
      body_storage: intendedStorage,
      body_text: 'recovered collaborative body',
      version: (expectedLocalVersion ?? expectedRemoteVersion) + 1,
      embedding_dirty: true,
      image_analysis_dirty: true,
    });
    // The publishing transaction ended the lineage (#2127): the next room seeds from the published body.
    expect(await collaborativeRow(intent.pageId)).toBeNull();
    expect((await query('SELECT remote_version FROM pages WHERE id = $1', [intent.pageId])).rows)
      .toEqual([{ remote_version: expectedRemoteVersion + 1 }]);
    expect((await statusAndProof(intent.intentId)).status).toBe('reconciled_applied');
  });

  describe('a recovered collaborative Save ends the document lineage (#2127)', () => {
    it('ends the collaborative lineage when it recovers a media Save with a durable terminal result, and hints after COMMIT', async () => {
      const intent = await seedAcknowledgedMediaIntent();
      await insertCollaborativeRow(intent.pageId, 'Earlier collaborative document');
      const published = await observeDocChannel(intent.pageId);

      await expect(reconcileMedia(intent.intentId)).resolves.toEqual({
        intentId: intent.intentId,
        status: 'reconciled_applied',
      });

      expect(await collaborativeRow(intent.pageId)).toBeNull();
      expect(await localPageState(intent.pageId)).toMatchObject({ body_storage: MEDIA_STORAGE, version: 6 });
      await vi.waitFor(() => expect(published).toContainEqual(RETIRE_HINT), { timeout: 8_000 });
    });

    it('keeps the lineage of a media Save that never dispatched', async () => {
      const intent = await seedPendingIntent({
        kind: 'collab.commit.confluence.media',
        actorId: originalActorId,
        fencedBy: administratorId,
        expectedRemoteVersion: 5,
        intendedTitle: 'Undispatched media commit',
        intendedStorage: '<ac:image><ri:attachment ri:filename="planned.png"/></ac:image>',
      });
      const lineage = await insertCollaborativeRow(intent.pageId, 'Collaborative document of the open session');

      await expect(reconcileMedia(intent.intentId)).resolves.toEqual({
        intentId: intent.intentId,
        status: 'reconciled_not_applied',
      });

      const kept = await collaborativeRow(intent.pageId);
      expect(kept?.doc_epoch).toBe(lineage.doc_epoch);
      expect(kept?.doc_state.equals(lineage.doc_state)).toBe(true);
    });

    it('a settlement whose COMMIT acknowledgement is lost is found durable; rooms retire without a hint and local cleanup ends', async () => {
      vi.stubEnv('COLLAB_DEFERRED_RELEASE_RETRY_MS', '200');
      onTestFinished(() => { vi.stubEnv('COLLAB_DEFERRED_RELEASE_RETRY_MS', undefined); });
      const intent = await seedAcknowledgedMediaIntent();
      await insertCollaborativeRow(intent.pageId, 'Collaborative document of the open session');
      const published = await observeDocChannel(intent.pageId);
      // The page's room is on another process, with a pool of its own: the
      // wire fault below never reaches the room's own transactions.
      const other = await anotherProcess();
      const reader = recordingSocket();
      const writer = await other.runtime.attachSocket(intent.pageId, {
        id: 'open-session-writer', ws: recordingSocket().ws, userId: originalActorId, writable: true,
      });
      expect(writer.writable).toBe(true);
      await other.runtime.attachSocket(intent.pageId, {
        id: 'open-session-reader', ws: reader.ws, userId: originalActorId, writable: false,
      });
      const room = other.runtime.getRoom(intent.pageId)!;
      // The last writer leaves: its release waits for the page's pending Save.
      await other.runtime.detachSocket(intent.pageId, 'open-session-writer');
      expect(room.deferredRelease).not.toBeNull();

      const lost = await withPostgresWireFault(
        { kind: 'lose-commit-acknowledgment', onConnectionCarrying: 'DELETE FROM page_collaborative_docs' },
        async () => { await expect(reconcileMedia(intent.intentId)).rejects.toThrow(); },
      );

      expect(lost).toBe(true);
      // On a healthy connection the settlement is durable, with the end of the lineage and the publication.
      expect((await statusAndProof(intent.intentId)).status).toBe('reconciled_applied');
      expect(await collaborativeRow(intent.pageId)).toBeNull();
      expect(await localPageState(intent.pageId)).toMatchObject({ body_storage: MEDIA_STORAGE, version: 6 });
      // No hint was sent; the room's deferred release retry finds the lineage gone.
      await vi.waitFor(() => expect(reader.closes).toEqual([{ code: 1001, reason: 'doc_reset' }]), { timeout: 15_000 });
      expect(reader.controls).toContain('doc_reset');
      expect(other.persist.isCollabLineageChanged(room.persistError)).toBe(true);
      expect(published).not.toContainEqual(RETIRE_HINT);
      expect(pageWriteIntentHoldsDrain(intent.intentId)).toBe(false);
      // A retry on this runtime after the failed attempt finds the intent settled.
      await expect(reconcileMedia(intent.intentId)).rejects.toMatchObject({
        statusCode: 409,
        reason: 'intent_not_pending',
      });
    });

    it('recovery returns while its retire hint never answers, and a late hint leaves the next generation alone (regression guard)', async () => {
      // The hint's command deadline outlasts the case.
      vi.stubEnv('COLLAB_COMMIT_MARKER_DEADLINE_MS', '60000');
      onTestFinished(() => { vi.stubEnv('COLLAB_COMMIT_MARKER_DEADLINE_MS', undefined); });
      const intent = await seedAcknowledgedMediaIntent();
      await insertCollaborativeRow(intent.pageId, 'Earlier collaborative document');
      const withAbortSignal = cacheProducer.withAbortSignal.bind(cacheProducer);
      const held = Promise.withResolvers<void>();
      let attempts = 0;
      let unanswered = 0;
      const spy = vi.spyOn(cacheProducer, 'withAbortSignal').mockImplementation(((signal: AbortSignal) => {
        const client = withAbortSignal(signal);
        const publish = client.publish.bind(client);
        client.publish = ((channel: string, message: string) => {
          if (!message.includes('"hint":true')) return publish(channel, message);
          attempts += 1;
          unanswered += 1;
          return held.promise.then(() => publish(channel, message)).finally(() => { unanswered -= 1; });
        }) as typeof client.publish;
        return client;
      }) as typeof cacheProducer.withAbortSignal);
      onTestFinished(() => {
        held.resolve();
        spy.mockRestore();
      });

      await expect(reconcileMedia(intent.intentId)).resolves.toEqual({
        intentId: intent.intentId,
        status: 'reconciled_applied',
      });

      // The recovery returned while its hint is still unanswered.
      expect(attempts).toBe(1);
      expect(unanswered).toBe(1);
      expect(pageWriteIntentHoldsDrain(intent.intentId)).toBe(false);
      // The next generation: a writable join here seeds it, and a room on pod B joins it.
      const runtime = getDefaultCollabRuntime()!;
      onTestFinished(() => runtime.tombstone(intent.pageId, 1001, 'test_cleanup'));
      const local = recordingSocket();
      expect((await runtime.attachSocket(intent.pageId, {
        id: 'next-generation-local', ws: local.ws, userId: originalActorId, writable: true,
      })).writable).toBe(true);
      const nextEpoch = (await collaborativeRow(intent.pageId))!.doc_epoch;
      expect(runtime.getRoom(intent.pageId)!.docEpoch).toBe(nextEpoch);
      const podB = await createCollabRuntime(cacheProducer, `late-hint-peer-${randomUUID()}`);
      onTestFinished(() => podB.close());
      const peer = recordingSocket();
      expect((await podB.attachSocket(intent.pageId, {
        id: 'next-generation-peer', ws: peer.ws, userId: originalActorId, writable: true,
      })).writable).toBe(true);
      expect(podB.getRoom(intent.pageId)!.docEpoch).toBe(nextEpoch);

      // The late hint is answered: the local recheck and pod B's receipt both
      // read the row under the page lock, which carries the next generation.
      const lock = await holdLifecycleLock(intent.pageId);
      held.resolve();
      expect(await lock.waiters(2)).toBe(true);
      await lock.release();
      await withPageLifecycleRead(intent.pageId, async () => undefined);

      expect(unanswered).toBe(0);
      expect(await runtime.handleInboundFrame(intent.pageId, 'next-generation-local', editFrame('LOCAL_AFTER_LATE_HINT')))
        .toBe('ok');
      expect(await podB.handleInboundFrame(intent.pageId, 'next-generation-peer', editFrame('PEER_AFTER_LATE_HINT')))
        .toBe('ok');
      expect(local.closes).toEqual([]);
      expect(peer.closes).toEqual([]);
      expect(local.controls).not.toContain('doc_reset');
      expect(peer.controls).not.toContain('doc_reset');
      expect((await collaborativeRow(intent.pageId))!.doc_epoch).toBe(nextEpoch);
    });
  });

  it('keeps a proven collaborative commit pending when the original editor is deactivated', async () => {
    const expectedRemoteVersion = 5;
    const intendedTitle = 'Accepted but no longer authorized';
    const intendedStorage = '<p>accepted remote collaboration</p>';
    const intent = await seedPendingIntent({
      kind: 'collab.commit.confluence',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion,
      intendedTitle,
      intendedStorage,
    });
    const staleDoc = Buffer.from('retained after authority refusal');
    await query(
      `INSERT INTO page_collaborative_docs (page_id, doc_state)
       VALUES ($1, $2)`,
      [intent.pageId, staleDoc],
    );
    await query('UPDATE users SET deactivated_at = NOW() WHERE id = $1', [originalActorId]);
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: intent.confluenceId,
      type: 'page',
      status: 'current',
      title: intendedTitle,
      version: { number: expectedRemoteVersion + 1, when: '2026-09-01T00:00:00Z' },
      body: { storage: { value: intendedStorage } },
    }) as never);

    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'Do not publish collaborative state after the original editor lost authority',
    })).rejects.toMatchObject({
      statusCode: 409,
      reason: 'intent_actor_authority_unavailable',
    });
    expect((await statusAndProof(intent.intentId)).status).toBe('pending');
    expect(await localPageState(intent.pageId)).toMatchObject({
      title: 'Local title',
      body_html: '<p>local</p>',
      body_storage: '<p>local</p>',
      version: expectedRemoteVersion,
    });
    const persistedDoc = await query<{ doc_state: Buffer }>(
      'SELECT doc_state FROM page_collaborative_docs WHERE page_id = $1',
      [intent.pageId],
    );
    expect(persistedDoc.rows[0]?.doc_state).toEqual(staleDoc);
  });

  it('settles a terminal-only media intent only when no remote mutation started', async () => {
    const intent = await seedPendingIntent({
      kind: 'collab.commit.confluence.media',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion: 5,
      intendedTitle: 'Undispatched media commit',
      intendedStorage: '<ac:image><ri:attachment ri:filename="planned.png"/></ac:image>',
    });

    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'The fenced owner never dispatched the planned attachment mutation',
    })).resolves.toEqual({
      intentId: intent.intentId,
      status: 'reconciled_not_applied',
    });

    expect(mockRequest).not.toHaveBeenCalled();
    const settled = await statusAndProof(intent.intentId);
    expect(settled.status).toBe('reconciled_not_applied');
    expect(settled.settlement_proof?.details).toMatchObject({
      remoteEffectStarted: false,
      observedAbsent: true,
    });
  });

  it('recovers ordered compact media acknowledgments including an unversioned reply', async () => {
    const intendedTitle = 'Acknowledged media commit';
    const intendedStorage =
      '<ac:image><ri:attachment ri:filename="planned.png"/></ac:image>'
      + '<ac:image><ri:attachment ri:filename="second.png"/></ac:image>';
    const mediaImages: CollabCommitImage[] = [
      {
        filename: 'planned.png',
        mimeType: 'image/png',
        size: 17,
        contentSha256: 'a'.repeat(64),
      },
      {
        filename: 'second.png',
        mimeType: 'image/png',
        size: 23,
        contentSha256: 'b'.repeat(64),
      },
    ];
    const intent = await seedPendingIntent({
      kind: 'collab.commit.confluence.media',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion: 5,
      intendedTitle,
      intendedStorage,
      mediaImages,
    });
    await query(
      `UPDATE page_write_intents
          SET effect_started_at = NOW(),
              effect_finished_at = NOW(),
              remote_effect_started_at = NOW(),
              remote_effects_completed_at = NOW(),
              remote_terminal_result = $2::jsonb
        WHERE id = $1`,
      [
        intent.intentId,
        JSON.stringify({
          accepted: true,
          confluenceId: intent.confluenceId,
          expectedVersion: 6,
          observedConfluenceId: intent.confluenceId,
          version: 6,
          attachments: [
            {
              accepted: true,
              filename: 'second.png',
              attachmentVersion: 2,
            },
            {
              accepted: true,
              filename: 'planned.png',
            },
          ],
        }),
      ],
    );
    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'Reject terminal media receipts that do not follow the immutable plan order',
    })).rejects.toMatchObject({
      statusCode: 409,
      reason: 'intent_terminal_result_invalid',
    });
    expect(mockRequest).not.toHaveBeenCalled();
    await query(
      `UPDATE page_write_intents
          SET remote_terminal_result = jsonb_set(
            remote_terminal_result,
            '{attachments}',
            $2::jsonb
          )
        WHERE id = $1`,
      [
        intent.intentId,
        JSON.stringify([
          { accepted: true, filename: 'planned.png' },
          { accepted: true, filename: 'second.png', attachmentVersion: 2 },
        ]),
      ],
    );
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: intent.confluenceId,
      type: 'page',
      status: 'current',
      title: intendedTitle,
      version: { number: 6, when: '2026-09-01T00:00:00Z' },
      body: { storage: { value: intendedStorage } },
    }) as never);

    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'Verify the complete terminal response before local media publication',
    })).resolves.toEqual({
      intentId: intent.intentId,
      status: 'reconciled_applied',
    });

    expect(await localPageState(intent.pageId)).toMatchObject({
      title: intendedTitle,
      body_storage: intendedStorage,
      version: 6,
    });
    expect((await statusAndProof(intent.intentId)).status).toBe('reconciled_applied');
  });

  it('never conditionally reconciles an unversioned pasted-image mutation with an unknown acknowledgment', async () => {
    const intent = await seedPendingIntent({
      kind: 'collab.commit.confluence.media',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion: 5,
      intendedTitle: 'Media commit',
      intendedStorage: '<ac:image><ri:attachment ri:filename="planned.png"/></ac:image>',
    });
    await query(
      `UPDATE page_write_intents
          SET effect_started_at = NOW(), remote_effect_started_at = NOW()
        WHERE id = $1`,
      [intent.intentId],
    );

    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'The attachment acknowledgment was lost after provider dispatch',
    })).rejects.toMatchObject({
      statusCode: 409,
      reason: 'intent_outcome_unrecoverable',
    });

    expect(mockRequest).not.toHaveBeenCalled();
    expect((await statusAndProof(intent.intentId)).status).toBe('pending');
    expect(await localPageState(intent.pageId)).toMatchObject({
      title: 'Local title',
      version: 5,
    });
  });

  it('completes reconciliation when the locked transaction owns the only available connection', async () => {
    const expectedRemoteVersion = 5;
    const intendedTitle = 'Intended title';
    const intendedStorage = '<p>intended storage</p>';
    const intent = await seedPendingIntent({
      kind: 'page.ai_apply',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion,
      intendedTitle,
      intendedStorage,
    });
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: intent.confluenceId,
      type: 'page',
      status: 'current',
      title: intendedTitle,
      version: { number: expectedRemoteVersion + 1, when: '2026-09-01T00:00:00Z' },
      body: { storage: { value: intendedStorage } },
    }) as never);

    const pool = getPool();
    const holders: PoolClient[] = [];
    while (holders.length < pool.options.max - 1) {
      holders.push(await pool.connect());
    }

    let settled = false;
    let outcome: 'completed' | 'second-checkout';
    let reconciliation: {
      intentId: string;
      status: 'reconciled_applied' | 'reconciled_not_applied';
    } | undefined;
    const pending = reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'The conditional update is being reconciled under pool saturation',
    });
    try {
      const completion = pending.then((result) => {
        settled = true;
        reconciliation = result;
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
      reconciliation ??= await pending;
    }

    expect(outcome).toBe('completed');
    expect((await statusAndProof(intent.intentId)).status).toBe('reconciled_applied');
    expect(reconciliation).toEqual({ intentId: intent.intentId, status: 'reconciled_applied' });
    expect(pool.waitingCount).toBe(0);
    expect(mockRequest.mock.calls[0]?.[1]).toMatchObject({
      headers: { Authorization: 'Bearer original-actor-pat' },
    });
  });

  it('keeps transaction-local standalone mode separate from committed mode', async () => {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'UPDATE user_settings SET confluence_enabled = FALSE WHERE user_id = $1',
        [originalActorId],
      );
      expect(await isConfluenceEnabled(originalActorId, client)).toBe(false);
      expect(await isConfluenceEnabled(originalActorId)).toBe(true);
      await client.query('COMMIT');
      expect(await isConfluenceEnabled(originalActorId)).toBe(false);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('keeps reconciliation pending without remote access when the original actor switched Confluence off', async () => {
    const intent = await seedPendingIntent({
      kind: 'page.version_restore',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion: 5,
      intendedTitle: 'Intended title',
      intendedStorage: '<p>intended storage</p>',
    });
    await query(
      'UPDATE user_settings SET confluence_enabled = FALSE WHERE user_id = $1',
      [originalActorId],
    );

    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'The original actor disabled Confluence before reconciliation',
    })).rejects.toMatchObject({
      statusCode: 409,
      reason: 'intent_actor_credentials_unavailable',
    });
    expect((await statusAndProof(intent.intentId)).status).toBe('pending');
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('settles not-applied when exact historical E+1 exists with a different digest', async () => {
    const intent = await seedPendingIntent({
      kind: 'page.ai_apply',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion: 5,
      intendedTitle: 'Intended title',
      intendedStorage: '<p>intended storage</p>',
    });
    mockRequest
      .mockResolvedValueOnce(jsonResponse({
        id: intent.confluenceId,
        title: 'Current later title',
        version: { number: 9 },
        body: { storage: { value: '<p>later</p>' } },
      }) as never)
      .mockResolvedValueOnce(jsonResponse({
        id: intent.confluenceId,
        title: 'Different E+1 title',
        version: { number: 6 },
        body: { storage: { value: '<p>different E+1</p>' } },
      }) as never);

    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'Historical E+1 proves a different write consumed the conditional version',
    })).resolves.toEqual({ intentId: intent.intentId, status: 'reconciled_not_applied' });

    const settled = await statusAndProof(intent.intentId);
    expect(settled.status).toBe('reconciled_not_applied');
    expect(settled.settlement_proof?.details).toMatchObject({
      conditionalExpectedVersion: '5',
      observedRemoteVersion: '6',
      providerResult: 'historical_version_observed',
      intendedStateDigest: intent.digest,
    });
    expect(settled.settlement_proof?.details.observedStateDigest).not.toBe(intent.digest);
    expect(await localPageState(intent.pageId)).toMatchObject({
      title: 'Local title',
      body_html: '<p>local</p>',
      body_storage: '<p>local</p>',
      body_text: 'local',
      version: 5,
      embedding_dirty: false,
    });
    expect(String(mockRequest.mock.calls[1]?.[0])).toContain(
      `/${intent.confluenceId}?status=historical&version=6&expand=body.storage,version`,
    );
  });

  it('keeps malformed kind metadata pending without reading or changing the remote page', async () => {
    const intent = await seedPendingIntent({
      kind: 'page.version_restore',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion: 5,
      intendedTitle: 'Intended title',
      intendedStorage: '<p>intended storage</p>',
    });
    await query(
      `UPDATE page_write_intents
          SET effect = effect - 'targetVersion'
        WHERE id = $1`,
      [intent.intentId],
    );

    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'The restoration target metadata must be complete before reconciliation',
    })).rejects.toMatchObject({
      statusCode: 409,
      reason: 'intent_recovery_metadata_invalid',
    });
    expect((await statusAndProof(intent.intentId)).status).toBe('pending');
    expect(mockRequest).not.toHaveBeenCalled();
    expect(await localPageState(intent.pageId)).toMatchObject({
      title: 'Local title',
      body_storage: '<p>local</p>',
      version: 5,
    });
  });

  it('keeps an applied restore pending when its original history target is unavailable', async () => {
    const intent = await seedPendingIntent({
      kind: 'page.version_restore',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion: 5,
      intendedTitle: 'Intended title',
      intendedStorage: '<p>intended storage</p>',
    });
    await query(
      'DELETE FROM page_versions WHERE page_id = $1 AND version_number = $2',
      [intent.pageId, intent.targetVersion],
    );
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: intent.confluenceId,
      title: 'Intended title',
      version: { number: 6 },
      body: { storage: { value: '<p>intended storage</p>' } },
    }) as never);

    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'A missing original history target cannot be silently reconstructed',
    })).rejects.toMatchObject({
      statusCode: 409,
      reason: 'intent_restore_target_unavailable',
    });
    expect((await statusAndProof(intent.intentId)).status).toBe('pending');
    expect(await localPageState(intent.pageId)).toMatchObject({
      title: 'Local title',
      body_html: '<p>local</p>',
      body_storage: '<p>local</p>',
      version: 5,
    });
  });

  it('rolls back local publication when exact pre-restore history cannot be recorded', async () => {
    const intent = await seedPendingIntent({
      kind: 'page.version_restore',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion: 5,
      intendedTitle: 'Intended title',
      intendedStorage: '<p>intended storage</p>',
    });
    await query(
      `INSERT INTO page_versions
         (page_id, source, version_number, title, body_html, body_text)
       VALUES ($1, 'confluence', 5, 'Unrelated snapshot', '<p>unrelated</p>', 'unrelated')`,
      [intent.pageId],
    );
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: intent.confluenceId,
      title: 'Intended title',
      version: { number: 6 },
      body: { storage: { value: '<p>intended storage</p>' } },
    }) as never);

    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'Conflicting history must roll back the local publication transaction',
    })).rejects.toMatchObject({
      statusCode: 409,
      reason: 'intent_restore_history_unavailable',
    });
    expect((await statusAndProof(intent.intentId)).status).toBe('pending');
    expect(await localPageState(intent.pageId)).toMatchObject({
      title: 'Local title',
      body_html: '<p>local</p>',
      body_storage: '<p>local</p>',
      version: 5,
    });
    const conflicting = await query<{ title: string }>(
      'SELECT title FROM page_versions WHERE page_id = $1 AND version_number = 5',
      [intent.pageId],
    );
    expect(conflicting.rows[0]?.title).toBe('Unrelated snapshot');
  });

  it('rolls back an applied AI recovery when its exact improvement record disappeared', async () => {
    const intent = await seedPendingIntent({
      kind: 'page.ai_apply',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion: 5,
      intendedTitle: 'Intended title',
      intendedStorage: '<p>intended storage</p>',
    });
    const pageCacheKey = `kb:${originalActorId}:pages:article:${intent.pageId}`;
    const searchCacheKey = `kb:${administratorId}:search:rollback-${intent.pageId}`;
    await cacheObserver.mSet({
      [pageCacheKey]: 'old page cache',
      [searchCacheKey]: 'old search cache',
    });
    const staleDoc = Buffer.from('collaborative state before failed recovery');
    await query(
      `INSERT INTO page_collaborative_docs (page_id, doc_state)
       VALUES ($1, $2)`,
      [intent.pageId, staleDoc],
    );
    await query('DELETE FROM llm_improvements WHERE id = $1', [intent.improvementId]);
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: intent.confluenceId,
      title: 'Intended title',
      version: { number: 6 },
      body: { storage: { value: '<p>intended storage</p>' } },
    }) as never);

    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'Missing exact improvement metadata cannot be replaced by a newer row',
    })).rejects.toMatchObject({
      statusCode: 409,
      reason: 'intent_ai_improvement_unavailable',
    });
    expect((await statusAndProof(intent.intentId)).status).toBe('pending');
    expect(await localPageState(intent.pageId)).toMatchObject({
      title: 'Local title',
      body_html: '<p>local</p>',
      body_storage: '<p>local</p>',
      version: 5,
    });
    const persistedDoc = await query<{ doc_state: Buffer }>(
      'SELECT doc_state FROM page_collaborative_docs WHERE page_id = $1',
      [intent.pageId],
    );
    expect(persistedDoc.rows[0]?.doc_state).toEqual(staleDoc);
    expect(await cacheObserver.mGet([pageCacheKey, searchCacheKey]))
      .toEqual(['old page cache', 'old search cache']);
    expect(
      (await query<{ cache_invalidation_pending: boolean }>(
        'SELECT cache_invalidation_pending FROM page_write_intents WHERE id = $1',
        [intent.intentId],
      )).rows[0]?.cache_invalidation_pending,
    ).toBe(false);
    await cacheObserver.del([pageCacheKey, searchCacheKey]);
  });

  it('keeps proven remote work pending after the original actor is deactivated', async () => {
    const intent = await seedPendingIntent({
      kind: 'page.ai_apply',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion: 5,
      intendedTitle: 'Intended title',
      intendedStorage: '<p>intended storage</p>',
    });
    await query('UPDATE users SET deactivated_at = NOW() WHERE id = $1', [originalActorId]);
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: intent.confluenceId,
      title: 'Intended title',
      version: { number: 6 },
      body: { storage: { value: '<p>intended storage</p>' } },
    }) as never);
    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'Revoked original authority cannot publish recovered authored state',
    })).rejects.toMatchObject({
      statusCode: 409,
      reason: 'intent_actor_authority_unavailable',
    });
    expect((await statusAndProof(intent.intentId)).status).toBe('pending');
    expect(await localPageState(intent.pageId)).toMatchObject({
      title: 'Local title', body_html: '<p>local</p>', body_storage: '<p>local</p>', version: 5,
    });
    expect((await query('SELECT status FROM llm_improvements WHERE id = $1', [intent.improvementId])).rows)
      .toEqual([{ status: 'completed' }]);
  });

  it('keeps the intent pending while the current remote version is still E', async () => {
    const intent = await seedPendingIntent({
      kind: 'page.version_restore',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion: 5,
      intendedTitle: 'Intended title',
      intendedStorage: '<p>intended storage</p>',
    });
    mockRequest.mockResolvedValueOnce(jsonResponse({
      id: intent.confluenceId,
      title: 'Still current',
      version: { number: 5 },
      body: { storage: { value: '<p>still current</p>' } },
    }) as never);

    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'Remote version has not advanced enough to prove either terminal outcome',
    })).rejects.toMatchObject({
      statusCode: 409,
      reason: 'intent_remote_outcome_unknown',
    });
    expect((await statusAndProof(intent.intentId)).status).toBe('pending');
    expect(mockRequest).toHaveBeenCalledTimes(1);
  });

  it('keeps the intent pending when advanced current state cannot yield exact historical E+1', async () => {
    const intent = await seedPendingIntent({
      kind: 'page.ai_apply',
      actorId: originalActorId,
      fencedBy: administratorId,
      expectedRemoteVersion: 5,
      intendedTitle: 'Intended title',
      intendedStorage: '<p>intended storage</p>',
    });
    mockRequest
      .mockResolvedValueOnce(jsonResponse({
        id: intent.confluenceId,
        title: 'Current later title',
        version: { number: 9 },
        body: { storage: { value: '<p>later</p>' } },
      }) as never)
      .mockResolvedValueOnce(jsonResponse({ message: 'historical revision unavailable' }, 404) as never);

    await expect(reconcilePageWriteIntent(intent.intentId, {
      actorId: administratorId,
      reason: 'Historical E+1 is unavailable so the remote outcome remains unknown',
    })).rejects.toThrow(/not found/i);
    expect((await statusAndProof(intent.intentId)).status).toBe('pending');
    expect(mockRequest).toHaveBeenCalledTimes(2);
  });
});
