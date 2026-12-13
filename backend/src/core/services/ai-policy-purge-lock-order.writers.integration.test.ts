/**
 * #2153 — every dynamic owner that can reach `purgeDerivedAiState` (label
 * writers, recovery, Confluence sync, Notion import) takes `page_embeddings`
 * in ACCESS SHARE mode as its transaction's first lock, before the runtime
 * row, every advisory lock and every read. The #1116 DDL locks
 * `page_embeddings`, then `pages`; a writer that waited for `page_embeddings`
 * while holding a `pages` lock closed a cycle with it (40P01).
 *
 * Real PostgreSQL. Only external seams are replaced: the Confluence and
 * Notion HTTP clients, the Enterprise creation-default hook and the
 * configured sync-conflict policy.
 */
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../test-db-helper.js';
import { query } from '../db/postgres.js';
import { confluenceToHtml, htmlToText } from './content-converter.js';
import { _resetAiPolicyActivationForTests, setAiPolicyEnforcementForTest } from './ai-policy-activation.js';
import { PAGE_WRITER_ENFORCEMENT_VERSION } from './page-baseline-governance.js';
import { fencePageWriterRuntime, reconcilePageWriteIntent } from './page-write-admission.js';
import {
  derivedState,
  DYNAMIC_FIRST_LOCK,
  embeddingChunks,
  expectFirstLockWitness,
  PURGED,
  runUnderHeldLock,
  seedEmbedding,
} from './ai-policy-lock-order.test-helpers.js';
import { applyLabelChanges } from '../../domains/knowledge/services/auto-tagger.js';
import { registerOrdinaryPageWriteReconcilers } from '../../domains/confluence/services/ordinary-page-write-reconciler.js';
import { __internal as syncInternal } from '../../domains/confluence/services/sync-service.js';
import type { ConfluenceClient, ConfluencePage } from '../../domains/confluence/services/confluence-client.js';
import { publishBulkPolicyLabels } from '../../routes/knowledge/bulk-policy-labels.js';
import { runNotionImport } from '../../domains/knowledge/services/notion-import-service.js';
import { NotionClient } from '../../domains/knowledge/services/notion-client.js';
import { startFakeNotionServer } from '../../domains/knowledge/services/__fixtures__/fake-notion-server.js';
import type { SyncConflictPolicy } from './sync-conflict-policy-service.js';

const seams = vi.hoisted(() => ({
  remoteLabels: [] as string[],
  remotePage: null as null | { id: string; title: string; version: { number: number }; body: { storage: { value: string } }; status: string },
  labelWrites: [] as string[],
  creationDefault: undefined as undefined | 'all' | 'local_only' | 'none',
  conflictPolicy: 'confluence-wins' as SyncConflictPolicy,
}));

vi.mock('../../domains/confluence/services/sync-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../domains/confluence/services/sync-service.js')>();
  return {
    ...actual,
    getClientForUser: async () => ({
      getLabels: async () => [...seams.remoteLabels],
      addLabels: async (id: string, labels: string[]) => {
        seams.labelWrites.push(`add ${id} ${labels.join(',')}`);
        seams.remoteLabels.push(...labels);
      },
      removeLabel: async (id: string, label: string) => {
        seams.labelWrites.push(`remove ${id} ${label}`);
        seams.remoteLabels = seams.remoteLabels.filter((item) => item !== label);
      },
      getPage: async (id: string) => {
        if (!seams.remotePage || seams.remotePage.id !== id) throw new Error(`no remote page ${id}`);
        return seams.remotePage;
      },
    }),
  };
});

vi.mock('../enterprise/loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../enterprise/loader.js')>();
  return {
    ...actual,
    getEnterprisePlugin: () => ({
      ...actual.getEnterprisePlugin(),
      ...(seams.creationDefault ? { resolveAiPolicyCreationDefault: async () => seams.creationDefault } : {}),
    }),
  };
});

vi.mock('./sync-conflict-policy-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sync-conflict-policy-service.js')>();
  return { ...actual, getSyncConflictPolicy: () => seams.conflictPolicy };
});

const dbAvailable = await isDbAvailable();
const SPACE = 'LW';
const INDEX_BUILD = 'LOCK TABLE page_embeddings IN SHARE MODE';

async function user(role: 'user' | 'admin' = 'user'): Promise<string> {
  const id = randomUUID();
  await query(`INSERT INTO users (id, username, email, password_hash, role)
    VALUES ($1::uuid, $1::text, $1::text || '@test.invalid', 'x', $2)`, [id, role]);
  return id;
}

async function standalonePage(owner: string, labels: string[], policy = 'all'): Promise<number> {
  const page = await query<{ id: number }>(
    `INSERT INTO pages (title, body_html, body_storage, body_text, version, labels, source, visibility,
                        created_by_user_id, ai_policy, space_key)
     VALUES ('T', '<p>b</p>', '<p>b</p>', 'b', 1, $2, 'standalone', 'private', $1, $3, 'DEV')
     RETURNING id`,
    [owner, labels, policy],
  );
  await seedEmbedding(page.rows[0]!.id);
  return page.rows[0]!.id;
}

/** A synced Confluence row exactly as the walker last stored it, embedded. */
async function syncedPage(input: {
  confluenceId: string; storage: string; labels?: string[]; policy?: string; version?: number;
  localEdit?: boolean;
}): Promise<number> {
  const bodyHtml = confluenceToHtml(input.storage, input.confluenceId, SPACE);
  const page = await query<{ id: number }>(
    `INSERT INTO pages (confluence_id, space_key, title, body_storage, body_html, body_text, version, remote_version,
                        labels, source, ai_policy, ai_policy_revision, last_synced, local_modified_at, visibility)
     VALUES ($1, $2, 'Synced', $3, $4, $5, $6, $6, $7, 'confluence', $8, $9, NOW() - interval '1 hour',
             CASE WHEN $10::boolean THEN NOW() END, 'shared')
     RETURNING id`,
    [input.confluenceId, SPACE, input.storage, bodyHtml, htmlToText(bodyHtml), input.version ?? 1,
      input.labels ?? [], input.policy ?? 'all', input.policy && input.policy !== 'all' ? 1 : 0, input.localEdit ?? false],
  );
  await seedEmbedding(page.rows[0]!.id);
  return page.rows[0]!.id;
}

function remotePage(input: { id: string; title?: string; storage: string; version?: number; labels?: string[] }): ConfluencePage {
  return {
    id: input.id,
    title: input.title ?? 'Synced',
    status: 'current',
    version: { number: input.version ?? 1, when: '2026-12-01T00:00:00Z', by: { displayName: 'Author' } },
    body: { storage: { value: input.storage } },
    metadata: { labels: { results: (input.labels ?? []).map((name) => ({ name })) } },
    ancestors: [],
  } as unknown as ConfluencePage;
}

function stubConfluence(page: ConfluencePage): ConfluenceClient {
  return {
    getPage: async (id: string) => {
      if (id !== page.id) throw new Error(`unexpected page ${id}`);
      return page;
    },
    getPageAttachments: async () => ({ results: [] }),
  } as unknown as ConfluenceClient;
}

async function walk(walker: string, page: ConfluencePage): Promise<void> {
  const counts = { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 };
  await syncInternal.syncPage(stubConfluence(page), walker, SPACE, page, new Date(), new Map(), counts, randomUUID());
}

async function pendingObservation(scope: string, sourceId: string, observedBy: string): Promise<void> {
  await query(
    `INSERT INTO ai_policy_deferred_ingestion (id, source, source_scope, source_id, observed_revision, policy, observed_by)
     VALUES ($1, 'confluence', $2, $3, 'observed-earlier', 'none', $4)`,
    [randomUUID(), scope, sourceId, observedBy],
  );
}

async function pageByConfluenceId(confluenceId: string): Promise<number> {
  return (await query<{ id: number }>('SELECT id FROM pages WHERE confluence_id = $1', [confluenceId])).rows[0]!.id;
}

async function revisionsOf(pageId: number) {
  const rev = await query<{ c: string; l: string }>(
    'SELECT content_revision::text AS c, lifecycle_revision::text AS l FROM pages WHERE id = $1', [pageId],
  );
  return { [pageId]: { contentRevision: rev.rows[0]!.c, lifecycleRevision: rev.rows[0]!.l } };
}

/** A fenced origin runtime holding one durable, acknowledged remote intent: what recovery finds. */
async function fencedIntent(input: {
  kind: string; actor: string; admin: string; pageIds: number[]; effect: Record<string, unknown>; terminal: Record<string, unknown>;
}): Promise<string> {
  const runtimeId = `origin-${randomUUID()}`;
  const ack = randomUUID();
  const intentId = randomUUID();
  await query(
    `INSERT INTO page_writer_runtimes (runtime_id, deployment_identity, quiesced_at, quiescence_ack, enforcement_version)
     VALUES ($1, $2::jsonb, NOW(), $3, $4)`,
    [runtimeId, JSON.stringify({ host: 'lock-order-origin', pid: 7, startedAt: new Date().toISOString() }), ack, PAGE_WRITER_ENFORCEMENT_VERSION],
  );
  const revisions = input.pageIds.length ? await revisionsOf(input.pageIds[0]!) : {};
  await query(
    `INSERT INTO page_write_intents
       (id, runtime_id, kind, actor_id, page_ids, revisions, recovery_mode, effect,
        effect_started_at, remote_effect_started_at, remote_effects_completed_at, remote_terminal_result)
     VALUES ($1, $2, $3, $4, $5::integer[], $6::jsonb, 'remote_terminal_only', $7::jsonb, NOW(), NOW(), NOW(), $8::jsonb)`,
    [intentId, runtimeId, input.kind, input.actor, input.pageIds, JSON.stringify(revisions),
      JSON.stringify({ effectClass: 'remote', ...input.effect }), JSON.stringify(input.terminal)],
  );
  await fencePageWriterRuntime({
    mode: 'owner_ack', runtimeId, acknowledgmentId: ack, actorId: input.admin,
    reason: 'The origin runtime acknowledged quiescence before recovery',
  });
  return intentId;
}

describe.skipIf(!dbAvailable)('AI-policy purge owners take page_embeddings first (#2153)', () => {
  beforeAll(async () => {
    await setupTestDb();
    registerOrdinaryPageWriteReconcilers();
  });
  beforeEach(async () => {
    await truncateAllTables();
    await setAiPolicyEnforcementForTest(true);
    await query(`INSERT INTO spaces (space_key, space_name) VALUES ($1, $1), ('DEV', 'DEV')`, [SPACE]);
    seams.remoteLabels = [];
    seams.remotePage = null;
    seams.labelWrites = [];
    seams.creationDefault = undefined;
    seams.conflictPolicy = 'confluence-wins';
  });
  afterAll(async () => {
    _resetAiPolicyActivationForTests();
    await teardownTestDb();
  });

  describe('label writers', () => {
    it('auto-tagger local label write that lands on none: guard first, then purged', async () => {
      const owner = await user();
      const pageId = await standalonePage(owner, ['one']);
      const labels = await expectFirstLockWitness(
        () => applyLabelChanges(owner, String(pageId), { add: ['no-ai'] }), DYNAMIC_FIRST_LOCK,
      );
      expect(labels).toContain('no-ai');
      expect(await derivedState(pageId)).toEqual(PURGED);
    }, 30_000);

    it('auto-tagger Confluence completion that lands on none: guard first, then purged', async () => {
      const admin = await user('admin');
      const confluenceId = `cf-${randomUUID()}`;
      const pageId = await syncedPage({ confluenceId, storage: '<p>c</p>', labels: ['one'] });
      seams.remoteLabels = ['one'];
      const labels = await expectFirstLockWitness(
        () => applyLabelChanges(admin, String(pageId), { add: ['no-ai'] }), DYNAMIC_FIRST_LOCK,
      );
      expect(labels).toEqual(expect.arrayContaining(['one', 'no-ai']));
      expect(seams.labelWrites).toEqual([`add ${confluenceId} no-ai`]);
      expect(await derivedState(pageId)).toEqual(PURGED);
    }, 30_000);

    it('a label write that does not purge does not wait behind a running index build, also keeping none', async () => {
      const owner = await user();
      const ordinary = await standalonePage(owner, ['one']);
      const restricted = await standalonePage(owner, ['no-ai'], 'none');
      const run = await runUnderHeldLock(INDEX_BUILD, async () => [
        await applyLabelChanges(owner, String(ordinary), { add: ['two'] }),
        await applyLabelChanges(owner, String(restricted), { add: ['three'] }),
      ]);
      expect(run.blocked).toBe(false);
      expect(run.settledUnderLock).toBe(true);
      await expect(run.outcome).resolves.toEqual([
        expect.arrayContaining(['one', 'two']), expect.arrayContaining(['no-ai', 'three']),
      ]);
      expect(await embeddingChunks(ordinary)).toBe(1);
      expect(await embeddingChunks(restricted)).toBe(1);
    }, 30_000);
  });

  describe('bulk policy labels', () => {
    async function selection(ids: number[]) {
      const rows = await query<{
        id: number; source: string; confluence_id: string | null; labels: string[];
        content_revision: string; lifecycle_revision: string;
      }>(
        `SELECT id, source, confluence_id, labels, content_revision::text, lifecycle_revision::text
           FROM pages WHERE id = ANY($1::int[]) ORDER BY id`, [ids],
      );
      return rows.rows.map((row) => ({
        id: row.id, source: row.source, confluenceId: row.confluence_id, labels: row.labels,
        contentRevision: row.content_revision, lifecycleRevision: row.lifecycle_revision,
      }));
    }

    it('a bulk selection that purges: guard first, then purged', async () => {
      const owner = await user();
      const pageId = await standalonePage(owner, ['one']);
      await query(`INSERT INTO user_settings (user_id, confluence_enabled) VALUES ($1, FALSE)`, [owner]);
      const result = await expectFirstLockWitness(
        async () => publishBulkPolicyLabels(owner, await selection([pageId]), (labels) => [...labels, 'no-ai'], 'pages.bulk.tags'),
        DYNAMIC_FIRST_LOCK,
      );
      expect(result).toMatchObject({ succeeded: 1, failed: 0 });
      expect(await derivedState(pageId)).toEqual(PURGED);
    }, 30_000);

    it('a mixed selection whose last row purges commits as a whole, purged, with one reservation and one dispatch per remote row', async () => {
      const admin = await user('admin');
      const first = await standalonePage(admin, ['one']);
      const confluenceId = `cf-${randomUUID()}`;
      const remote = await syncedPage({ confluenceId, storage: '<p>r</p>', labels: ['one'] });
      const last = await standalonePage(admin, ['purge-me']);
      seams.remoteLabels = ['one'];
      const result = await publishBulkPolicyLabels(admin, await selection([first, remote, last]),
        (labels) => (labels.includes('purge-me') ? [...labels, 'no-ai'] : [...labels, 'tag']), 'pages.bulk.tags');
      expect(result).toMatchObject({ succeeded: 3, failed: 0, synchronization: { status: 'complete' } });
      expect(await derivedState(last)).toEqual(PURGED);
      expect(await embeddingChunks(first)).toBe(1);
      expect(await embeddingChunks(remote)).toBe(1);
      const labels = await query<{ id: number; labels: string[] }>('SELECT id, labels FROM pages WHERE id = ANY($1::int[]) ORDER BY id', [[first, remote, last]]);
      expect(labels.rows.map((row) => row.labels)).toEqual([
        expect.arrayContaining(['one', 'tag']), expect.arrayContaining(['one', 'tag']), expect.arrayContaining(['purge-me', 'no-ai']),
      ]);
      const intents = await query<{ kind: string; page_ids: number[]; status: string }>(
        'SELECT kind, page_ids, status FROM page_write_intents ORDER BY created_at',
      );
      expect(intents.rows).toEqual([{ kind: 'pages.bulk.tags', page_ids: [remote], status: 'completed' }]);
      // The remote row's committed target (ordinary label plus its canonical `all` label), sent once.
      expect(seams.labelWrites).toEqual([`add ${confluenceId} tag,all-ai`]);
    }, 30_000);

    it('a bulk selection without a purging row does not wait behind a running index build', async () => {
      const owner = await user();
      const a = await standalonePage(owner, ['one']);
      const b = await standalonePage(owner, ['no-ai'], 'none');
      await query(`INSERT INTO user_settings (user_id, confluence_enabled) VALUES ($1, FALSE)`, [owner]);
      const rows = await selection([a, b]);
      const run = await runUnderHeldLock(INDEX_BUILD,
        () => publishBulkPolicyLabels(owner, rows, (labels) => [...labels, 'tag'], 'pages.bulk.tags'));
      expect(run.blocked).toBe(false);
      expect(run.settledUnderLock).toBe(true);
      await expect(run.outcome).resolves.toMatchObject({ succeeded: 2 });
      expect(await embeddingChunks(a)).toBe(1);
      expect(await embeddingChunks(b)).toBe(1);
    }, 30_000);
  });

  describe('recovery', () => {
    it('label recovery that lands on none: settlement takes the guard first, then purged', async () => {
      const admin = await user('admin');
      const actor = await user('admin');
      const confluenceId = `cf-${randomUUID()}`;
      const pageId = await syncedPage({ confluenceId, storage: '<p>l</p>', labels: ['one'] });
      seams.remoteLabels = ['one', 'no-ai'];
      const intentId = await fencedIntent({
        kind: 'page.labels', actor, admin, pageIds: [pageId],
        effect: { pageId, confluenceId, add: ['no-ai'], remove: [], priorLabels: ['one'], targetLabels: ['one', 'no-ai'] },
        terminal: { confluenceId, accepted: true },
      });
      const result = await expectFirstLockWitness(
        () => reconcilePageWriteIntent(intentId, { actorId: admin, reason: 'Recover the acknowledged label mutation' }),
        DYNAMIC_FIRST_LOCK,
      );
      expect(result).toEqual({ intentId, status: 'reconciled_applied' });
      expect(await derivedState(pageId)).toEqual(PURGED);
    }, 30_000);

    async function createIntent(actor: string, admin: string, confluenceId: string, initialPolicy: string, initialLabels: string[]) {
      seams.remotePage = { id: confluenceId, title: 'Child', version: { number: 1 }, body: { storage: { value: '<p>c</p>' } }, status: 'current' };
      return fencedIntent({
        kind: 'pages.create.confluence', actor, admin, pageIds: [],
        effect: {
          parentPageId: null, parentConfluenceId: null, spaceKey: SPACE,
          titleSha256: createHash('sha256').update('Child').digest('hex'),
          storageSha256: createHash('sha256').update('<p>c</p>').digest('hex'), initialPolicy, initialLabels,
        },
        terminal: { accepted: true, confluenceId, expectedVersion: 1 },
      });
    }

    it('creation recovery that publishes none: settlement takes the guard first', async () => {
      const admin = await user('admin');
      const actor = await user('admin');
      const confluenceId = `created-${randomUUID()}`;
      const intentId = await createIntent(actor, admin, confluenceId, 'none', ['no-ai']);
      const result = await expectFirstLockWitness(
        () => reconcilePageWriteIntent(intentId, { actorId: admin, reason: 'Recover the acknowledged page creation' }),
        DYNAMIC_FIRST_LOCK,
      );
      expect(result).toEqual({ intentId, status: 'reconciled_applied' });
      const created = await pageByConfluenceId(confluenceId);
      expect(await derivedState(created)).toMatchObject({ ai_policy: 'none', embedding_status: 'policy_blocked', chunks: 0 });
    }, 30_000);

    it('an already-published creation recovery does not wait behind a running index build', async () => {
      const admin = await user('admin');
      const actor = await user('admin');
      const confluenceId = `created-${randomUUID()}`;
      const intentId = await createIntent(actor, admin, confluenceId, 'none', ['no-ai']);
      // The walker imported the acknowledged page first, already at the stated policy.
      const existing = await query<{ id: number }>(
        `INSERT INTO pages (confluence_id, space_key, title, body_storage, body_html, body_text, version, parent_id,
                            labels, source, ai_policy, ai_policy_revision)
         VALUES ($1, $2, 'Child', '<p>c</p>', $3, $4, 1, NULL, ARRAY['no-ai'], 'confluence', 'none', 1) RETURNING id`,
        [confluenceId, SPACE, confluenceToHtml('<p>c</p>', confluenceId, SPACE), htmlToText(confluenceToHtml('<p>c</p>', confluenceId, SPACE))],
      );
      await seedEmbedding(existing.rows[0]!.id);
      const run = await runUnderHeldLock(INDEX_BUILD,
        () => reconcilePageWriteIntent(intentId, { actorId: admin, reason: 'Recover an already published creation' }));
      expect(run.blocked).toBe(false);
      expect(run.settledUnderLock).toBe(true);
      await expect(run.outcome).resolves.toEqual({ intentId, status: 'reconciled_applied' });
      expect(await embeddingChunks(existing.rows[0]!.id)).toBe(1);
    }, 30_000);
  });

  describe('Confluence sync', () => {
    it('upsert of a fresh restricted page: guard first, then purged', async () => {
      const walker = await user('admin');
      const confluenceId = `cf-${randomUUID()}`;
      await expectFirstLockWitness(
        () => walk(walker, remotePage({ id: confluenceId, storage: '<p>fresh</p>', labels: ['no-ai'] })), DYNAMIC_FIRST_LOCK,
      );
      expect(await derivedState(await pageByConfluenceId(confluenceId)))
        .toMatchObject({ ai_policy: 'none', embedding_status: 'policy_blocked', chunks: 0 });
    }, 30_000);

    it('decision case: a restrictive creation default on a new row (sync)', async () => {
      const walker = await user('admin');
      seams.creationDefault = 'none';
      const confluenceId = `cf-${randomUUID()}`;
      await expectFirstLockWitness(
        () => walk(walker, remotePage({ id: confluenceId, storage: '<p>default</p>' })), DYNAMIC_FIRST_LOCK,
      );
      expect(await derivedState(await pageByConfluenceId(confluenceId)))
        .toMatchObject({ ai_policy: 'none', embedding_status: 'policy_blocked', chunks: 0 });
    }, 30_000);

    it('decision case: neutral incoming labels with a pending none observation (conflict branch)', async () => {
      const walker = await user('admin');
      const confluenceId = `cf-${randomUUID()}`;
      const pageId = await syncedPage({ confluenceId, storage: '<p>same</p>' });
      await pendingObservation('shared', confluenceId, walker);
      await expectFirstLockWitness(
        () => walk(walker, remotePage({ id: confluenceId, storage: '<p>same</p>' })), DYNAMIC_FIRST_LOCK,
      );
      expect(await derivedState(pageId)).toEqual(PURGED);
    }, 30_000);

    it('decision case: an already-none row is purged again on the apply-incoming branch', async () => {
      const walker = await user('admin');
      const confluenceId = `cf-${randomUUID()}`;
      const pageId = await syncedPage({ confluenceId, storage: '<p>before</p>', labels: ['no-ai'], policy: 'none' });
      await expectFirstLockWitness(
        () => walk(walker, remotePage({ id: confluenceId, storage: '<p>after</p>' })), DYNAMIC_FIRST_LOCK,
      );
      expect(await derivedState(pageId)).toEqual(PURGED);
      expect((await query<{ body_storage: string }>('SELECT body_storage FROM pages WHERE id = $1', [pageId])).rows[0]!.body_storage)
        .toBe('<p>after</p>');
    }, 30_000);

    it('decision case: a version jump kept local by the conflict policy publishes a pending none observation', async () => {
      const walker = await user('admin');
      seams.conflictPolicy = 'compendiq-wins';
      const confluenceId = `cf-${randomUUID()}`;
      const pageId = await syncedPage({ confluenceId, storage: '<p>local</p>', localEdit: true });
      await pendingObservation('shared', confluenceId, walker);
      await expectFirstLockWitness(
        () => walk(walker, remotePage({ id: confluenceId, storage: '<p>upstream</p>', version: 2 })), DYNAMIC_FIRST_LOCK,
      );
      expect(await derivedState(pageId)).toEqual(PURGED);
      expect((await query<{ body_storage: string }>('SELECT body_storage FROM pages WHERE id = $1', [pageId])).rows[0]!.body_storage)
        .toBe('<p>local</p>');
    }, 30_000);

    it('an unchanged ingestion does not wait behind a running index build', async () => {
      const walker = await user('admin');
      const confluenceId = `cf-${randomUUID()}`;
      const pageId = await syncedPage({ confluenceId, storage: '<p>same</p>' });
      const run = await runUnderHeldLock(INDEX_BUILD,
        () => walk(walker, remotePage({ id: confluenceId, storage: '<p>same</p>' })));
      expect(run.blocked).toBe(false);
      expect(run.settledUnderLock).toBe(true);
      await expect(run.outcome).resolves.toBeUndefined();
      expect(await embeddingChunks(pageId)).toBe(1);
    }, 30_000);
  });

  describe('Notion import', () => {
    it('decision case: a restrictive creation default on a new row (Notion)', async () => {
      seams.creationDefault = 'none';
      const control = randomUUID();
      const contended = randomUUID();
      const notionPage = (id: string) => ({ object: 'page', id, last_edited_time: '2026-12-01T00:00:00Z', properties: {} });
      const body = [{ object: 'block', id: 'p1', type: 'paragraph', paragraph: {
        rich_text: [{ type: 'text', plain_text: 'Imported body', text: { content: 'Imported body' } }],
      } }];
      const server = await startFakeNotionServer({
        validToken: 'test-token',
        pages: { [control]: notionPage(control), [contended]: notionPage(contended) },
        blockChildren: { [control]: body, [contended]: body },
      });
      try {
        const client = new NotionClient('test-token', { baseUrl: server.baseUrl });
        const importAs = async (actor: string, sourceId: string) => {
          const items = await runNotionImport({ userId: actor, client, pageIds: [sourceId], visibility: 'private' });
          const rows = await query<{ ai_policy: string; embedding_status: string }>(
            'SELECT ai_policy, embedding_status FROM pages WHERE created_by_user_id = $1', [actor],
          );
          return { items: items.map(({ status, reason }) => ({ status, reason })), rows: rows.rows };
        };
        // The same import without the DDL: what the contended one must end with.
        const expected = await importAs(await user(), control);
        expect(expected.rows).toContainEqual({ ai_policy: 'none', embedding_status: 'policy_blocked' });
        const actor = await user();
        const outcome = await expectFirstLockWitness(() => importAs(actor, contended), DYNAMIC_FIRST_LOCK);
        expect(outcome).toEqual(expected);
      } finally {
        await server.close();
      }
    }, 30_000);

    /** A completed import of `sourceId` owned by `actor`, embedded at `all`. */
    async function importedPage(actor: string, sourceId: string): Promise<number> {
      const page = await query<{ id: number }>(
        `INSERT INTO pages (title, source, visibility, created_by_user_id, notion_page_id, body_html, body_text, version)
         VALUES ('Original', 'standalone', 'private', $1, $2, '<p>Original</p>', 'Original', 1) RETURNING id`,
        [actor, sourceId],
      );
      await seedEmbedding(page.rows[0]!.id);
      return page.rows[0]!.id;
    }

    /** The Notion page now carries `no-ai`; the import admits `none` for it. */
    async function restrictedNotionServer(sourceId: string) {
      return startFakeNotionServer({
        validToken: 'test-token',
        pages: { [sourceId]: { object: 'page', id: sourceId, last_edited_time: '2026-12-02T00:00:00Z',
          properties: { Tags: { type: 'multi_select', multi_select: [{ name: 'no-ai' }] } } } },
        blockChildren: { [sourceId]: [{ object: 'block', id: 'p1', type: 'paragraph', paragraph: {
          rich_text: [{ type: 'text', plain_text: 'Imported body', text: { content: 'Imported body' } }],
        } }] },
      });
    }

    async function pageState(pageId: number) {
      return (await query<{ body_text: string; intents: Array<{ kind: string; status: string }> | null; owned: number }>(
        `SELECT p.body_text,
                (SELECT json_agg(json_build_object('kind', i.kind, 'status', i.status))
                   FROM page_write_intents i WHERE $1 = ANY(i.page_ids)) AS intents,
                (SELECT COUNT(*)::int FROM pages o WHERE o.created_by_user_id = p.created_by_user_id) AS owned
           FROM pages p WHERE p.id = $1`, [pageId],
      )).rows[0]!;
    }

    it('re-import of a completed page without overwrite: the policy-only publisher takes the guard first, then purged', async () => {
      const actor = await user();
      const sourceId = randomUUID();
      const pageId = await importedPage(actor, sourceId);
      const server = await restrictedNotionServer(sourceId);
      try {
        const client = new NotionClient('test-token', { baseUrl: server.baseUrl });
        const items = await expectFirstLockWitness(
          () => runNotionImport({ userId: actor, client, pageIds: [sourceId], visibility: 'private' }),
          DYNAMIC_FIRST_LOCK,
          async () => {
            // The waiter is the completed-page publisher: an already-imported
            // page reserves no body intent, and nothing has moved yet.
            expect(await pageState(pageId)).toEqual({ body_text: 'Original', intents: null, owned: 1 });
            // (page_embeddings itself is not readable here: the DDL holds it.)
            expect((await query('SELECT ai_policy, embedding_status FROM pages WHERE id = $1', [pageId])).rows[0])
              .toEqual({ ai_policy: 'all', embedding_status: 'embedded' });
          },
        );
        expect(items).toEqual([expect.objectContaining({ notionPageId: sourceId, status: 'already_imported', localPageId: pageId })]);
        expect(await derivedState(pageId)).toEqual(PURGED);
        expect(await pageState(pageId)).toEqual({ body_text: 'Original', intents: null, owned: 1 });
      } finally {
        await server.close();
      }
    }, 30_000);

    it('overwriting an existing page: the final intent completion takes the guard first, then purged', async () => {
      const actor = await user();
      const sourceId = randomUUID();
      const pageId = await importedPage(actor, sourceId);
      const server = await restrictedNotionServer(sourceId);
      try {
        const client = new NotionClient('test-token', { baseUrl: server.baseUrl });
        const items = await expectFirstLockWitness(
          () => runNotionImport({ userId: actor, client, pageIds: [sourceId], visibility: 'private', overwriteExisting: true }),
          DYNAMIC_FIRST_LOCK,
          async () => {
            // The waiter is the completion: the existing page was reused (no
            // placeholder), its body intent is reserved, and nothing has moved yet.
            expect(await pageState(pageId)).toEqual({
              body_text: 'Original', intents: [{ kind: 'import.notion.overwrite', status: 'pending' }], owned: 1,
            });
            // (page_embeddings itself is not readable here: the DDL holds it.)
            expect((await query('SELECT ai_policy, embedding_status FROM pages WHERE id = $1', [pageId])).rows[0])
              .toEqual({ ai_policy: 'all', embedding_status: 'embedded' });
          },
        );
        expect(items).toEqual([expect.objectContaining({ notionPageId: sourceId, status: 'success', localPageId: pageId })]);
        expect(await derivedState(pageId)).toEqual(PURGED);
        expect(await pageState(pageId)).toEqual({
          body_text: expect.stringContaining('Imported body'), intents: [{ kind: 'import.notion.overwrite', status: 'completed' }], owned: 1,
        });
      } finally {
        await server.close();
      }
    }, 30_000);
  });
});
