/**
 * #2146 — a version restore to Confluence recovers the carriers its saved
 * version lost, only from Confluence's own storage of that version.
 *
 * Real PostgreSQL and Redis, the real `ConfluenceClient` against a loopback
 * Confluence that keeps its versions, and the real writers: the snapshot a
 * restore targets, and the digest that admits its evidence, are written by a
 * scheduled sync jump, a draft publication or a room, never by the test,
 * except where a case says it seeds a row no writer of this release can
 * produce (a snapshot from before the feature) or a refusal.
 */
import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { inspect } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import pino from 'pino';
import sensible from '@fastify/sensible';
import * as Y from 'yjs';
import { JSDOM } from 'jsdom';
import { createClient, type RedisClientType } from 'redis';
import { insertTestRuntime, isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../test-db-helper.js';
import { isRedisAvailable } from '../../test-redis-helper.js';
import { query } from '../../core/db/postgres.js';
import * as enterpriseLoader from '../../core/enterprise/loader.js';
import { runPageVersionsRetention } from '../../core/services/data-retention-service.js';
import { AI_POLICY_RUNTIME_GUARD_CONSTRAINT } from '../../core/services/ai-policy-runtime-guard.js';
import { setRedisClient } from '../../core/services/redis-cache.js';
import { encryptPat } from '../../core/utils/crypto.js';
import { logger, PINO_REDACT_PATHS } from '../../core/utils/logger.js';
import { generateAccessToken } from '../../core/plugins/auth.js';
import { confluenceToHtml } from '../../core/services/content-converter.js';
import { LEGACY_CARRIER_FIXTURES as LEGACY } from '../../core/services/__fixtures__/confluence-carrier-legacy.js';
import {
  _localIntentEntriesForTest,
  admitPageRuntime,
  getPageWriterRuntimeId,
  reconcilePageWriteIntent,
  releasePageRuntime,
} from '../../core/services/page-write-admission.js';
import { loadOrInitCollabDoc, persistAndSnapshot } from '../../core/services/collab-persistence.js';
import { htmlToYDoc } from '../../core/services/collab-schema.js';
import type * as CollabGuard from '../../core/services/collab-guard.js';
import { ConfluenceClient } from '../../domains/confluence/services/confluence-client.js';
import type * as ConfluenceRateLimiter from '../../domains/confluence/services/confluence-rate-limiter.js';
import {
  getRateLimit,
  resetRateLimiter,
  setRateLimit,
} from '../../domains/confluence/services/confluence-rate-limiter.js';
import {
  confluencePagePutDigest,
  deriveVersionRestoreStorage,
} from '../../domains/confluence/services/page-put-intent-reconciler.js';
import { ALL_STORAGE_DERIVATION_FEATURES } from '../../core/services/storage-derivation.js';
import { __internal as syncInternal } from '../../domains/confluence/services/sync-service.js';
import { buildKnowledgeTestApp } from './pages.test-helpers.js';
import {
  ConfluenceHistoryFixture,
  type HistoryFixtureReply,
  type HistoryFixtureRequest,
} from './confluence-history-fixture.test-helpers.js';

// Deterministic points inside a request: each runs the real function afterwards, or in its place where it says so.
const hooks = vi.hoisted(() => ({
  /** After a restore decided its mode and before it reads anything further. */
  beforeCollabRoomCheck: null as (() => Promise<void>) | null,
  /** After a writer committed its publication and before its separate invalidation of the collaborative document. */
  beforeDetachedInvalidation: null as ((pageId: number) => Promise<void>) | null,
  /**
   * The answer of the non-waiting token request an evidence read makes, in place of the token bucket. The bucket
   * refills with the wall clock, so a drained one is free again by the time a request reaches its evidence read.
   */
  evidenceAdmission: null as (() => boolean) | null,
}));

vi.mock('../../domains/confluence/services/confluence-rate-limiter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfluenceRateLimiter>();
  return {
    ...actual,
    // Only the non-waiting request: every provider call that waits for a token uses the real bucket.
    tryAcquireToken: () => (hooks.evidenceAdmission ? hooks.evidenceAdmission() : actual.tryAcquireToken()),
  };
});

vi.mock('../../core/services/collab-guard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof CollabGuard>();
  return {
    ...actual,
    rejectIfLiveCollabRoom: async (...args: Parameters<typeof actual.rejectIfLiveCollabRoom>) => {
      await hooks.beforeCollabRoomCheck?.();
      return actual.rejectIfLiveCollabRoom(...args);
    },
    invalidateCollabDocAfterBodyWrite: async (...args: Parameters<typeof actual.invalidateCollabDocAfterBodyWrite>) => {
      // Without a client it is the writer's own transaction after its publication committed.
      if (args[1] === undefined) await hooks.beforeDetachedInvalidation?.(args[0]);
      return actual.invalidateCollabDocAfterBodyWrite(...args);
    },
  };
});

// The attachment cache captures its root at module initialisation.
const { attachmentsRoot, originalAttachmentsRoot } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const attachmentsRoot = join(tmpdir(), `restore-carriers-${globalThis.crypto.randomUUID()}`);
  const originalAttachmentsRoot = process.env.ATTACHMENTS_DIR;
  process.env.ATTACHMENTS_DIR = attachmentsRoot;
  return { attachmentsRoot, originalAttachmentsRoot };
});

const available = (await isDbAvailable()) && (await isRedisAvailable());
const SPACE = 'OPS';
const PAT = 'restore-carriers-pat';
/** Stands in the evidence and must never reach a log, an audit row, an effect or a response. */
const SENTINEL = 'SENTINEL-2146';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** A code macro with a title: the detail a version saved before v0.10.0 does not carry. */
const codeStorage = (title: string, intro = 'Intro'): string =>
  `<p>${intro}</p><ac:structured-macro ac:name="code"><ac:parameter ac:name="language">java</ac:parameter>`
  + `<ac:parameter ac:name="title">${title}</ac:parameter>`
  + '<ac:plain-text-body><![CDATA[class A {}]]></ac:plain-text-body></ac:structured-macro>';
/** What the converter of v0.9.2 stored for {@link codeStorage}: no title. */
const LEGACY_CODE_HTML = LEGACY.code.legacyHtml;
const titleOf = (storage: string): string | null =>
  /<ac:parameter ac:name="title">([^<]*)<\/ac:parameter>/.exec(storage)?.[1] ?? null;

interface PinRow {
  intent_id: string;
  previous_storage: string | null;
  legacy_tasks: boolean;
  evidence_version: number | null;
  evidence_storage: string | null;
  evidence_destination_sha256: string | null;
  evidence_space_key: string | null;
}

describe.skipIf(!available)('version restore recovers Confluence carriers from the version’s own storage (#2146)', () => {
  let app: FastifyInstance;
  /** The relocation route, called by the administrator. */
  let relocateApp: FastifyInstance;
  let redis: RedisClientType;
  let confluence: ConfluenceHistoryFixture;
  let other: ConfluenceHistoryFixture;
  let actorId = '';
  let adminId = '';
  let sequence = 0;

  beforeAll(async () => {
    process.env.PAT_ENCRYPTION_KEY ??= 'restore-carriers-test-key-32byte';
    await setupTestDb();
    confluence = await ConfluenceHistoryFixture.start();
    other = await ConfluenceHistoryFixture.start();
    redis = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } });
    await redis.connect();
    setRedisClient(redis);
    app = await buildKnowledgeTestApp(() => actorId, async (instance) => {
      instance.redis = redis;
      // Loaded here, after the hoisted block set the attachment root the route graph reads at module load.
      const { pagesVersionRoutes } = await import('./pages-versions.js');
      const { pagesCrudRoutes } = await import('./pages-crud.js');
      await instance.register(pagesVersionRoutes, { prefix: '/api' });
      await instance.register(pagesCrudRoutes, { prefix: '/api' });
    });
    const { pagesRelocateRoutes } = await import('./pages-relocate.js');
    const { registerPageRelocateReconciler } = await import('../../domains/knowledge/services/page-relocate-service.js');
    registerPageRelocateReconciler();
    relocateApp = Fastify({ logger: false });
    await relocateApp.register(sensible);
    relocateApp.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) =>
      reply.status(error.statusCode ?? 500).send({ error: error.message }));
    relocateApp.decorate('authenticate', async (request: Record<string, unknown>) => {
      request.userId = adminId;
      request.userRole = 'admin';
      request.userCan = async () => true;
    });
    relocateApp.decorate('redis', redis);
    await relocateApp.register(pagesRelocateRoutes, { prefix: '/api' });
    await relocateApp.ready();
  }, 60_000);

  beforeEach(async () => {
    await truncateAllTables();
    await redis.flushDb();
    confluence.reset();
    other.reset();
    hooks.beforeCollabRoomCheck = null;
    hooks.beforeDetachedInvalidation = null;
    hooks.evidenceAdmission = null;
    setRateLimit(600);
    resetRateLimiter();
    sequence += 1;
    const users = await query<{ id: string; role: string }>(
      `INSERT INTO users (username, email, password_hash, role)
       VALUES ($1, $1 || '@test', 'x', 'user'), ($2, $2 || '@test', 'x', 'admin') RETURNING id, role`,
      [`restore-carriers-actor-${sequence}`, `restore-carriers-admin-${sequence}`],
    );
    actorId = users.rows.find((row) => row.role === 'user')!.id;
    adminId = users.rows.find((row) => row.role === 'admin')!.id;
    await query(`INSERT INTO spaces (space_key, space_name, source, last_synced) VALUES ($1, $1, 'confluence', NOW())`, [SPACE]);
    const role = await query<{ id: number }>(
      `INSERT INTO roles (name, display_name, permissions) VALUES ($1, 'Restore carriers editor', ARRAY['read', 'write'])
       RETURNING id`,
      [`restore-carriers-editor-${randomUUID()}`],
    );
    await query(
      `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id) VALUES ($1, 'user', $2, $3)`,
      [SPACE, actorId, role.rows[0]!.id],
    );
    await connect(confluence.url);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await app.close();
    await relocateApp.close();
    if (redis.isOpen) await redis.quit();
    await confluence.close();
    await other.close();
    setRateLimit(60);
    await teardownTestDb();
    await rm(attachmentsRoot, { recursive: true, force: true });
    if (originalAttachmentsRoot === undefined) delete process.env.ATTACHMENTS_DIR;
    else process.env.ATTACHMENTS_DIR = originalAttachmentsRoot;
  });

  // --- The actor's connection -------------------------------------------------

  async function connect(url: string, pat = PAT, enabled = true): Promise<void> {
    await query(
      `INSERT INTO user_settings (user_id, confluence_url, confluence_pat, confluence_enabled) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET confluence_url = EXCLUDED.confluence_url,
         confluence_pat = EXCLUDED.confluence_pat, confluence_enabled = EXCLUDED.confluence_enabled`,
      [actorId, url, encryptPat(pat), enabled],
    );
  }

  // --- Pages and the writers that snapshot them --------------------------------

  /**
   * A page as a sync before v0.10.0 left it: the legacy HTML beside the
   * storage Confluence held, in lockstep at `version`. The row stands for
   * that old sync; nothing here writes history.
   */
  async function seedSyncedPage(input: {
    confluenceId: string;
    version: number;
    storage: string;
    html: string;
    title?: string;
    fixture?: ConfluenceHistoryFixture;
  }): Promise<number> {
    const page = await query<{ id: number }>(
      `INSERT INTO pages
         (confluence_id, source, space_key, title, body_storage, body_html, body_text, version, remote_version,
          visibility, last_synced, embedding_dirty, embedding_status)
       VALUES ($1, 'confluence', $2, $3, $4, $5, 'text', $6, $6, 'shared', NOW() - INTERVAL '1 hour', FALSE, 'not_embedded')
       RETURNING id`,
      [input.confluenceId, SPACE, input.title ?? 'Runbook', input.storage, input.html, input.version],
    );
    (input.fixture ?? confluence).setVersion(input.confluenceId, input.version, {
      title: input.title ?? 'Runbook', storage: input.storage,
    });
    return page.rows[0]!.id;
  }

  /** Confluence moved on: the scheduled sync finds a newer version and snapshots the row it replaces. */
  async function syncJump(confluenceId: string, version: number, storage: string, title = 'Runbook'): Promise<void> {
    confluence.setVersion(confluenceId, version, { title, storage });
    const counts = { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 };
    await syncInternal.syncPage(
      new ConfluenceClient(confluence.url, PAT), actorId, SPACE, { id: confluenceId }, new Date(), new Map(), counts, randomUUID(),
    );
    expect(counts).toMatchObject({ pagesUpdated: 1 });
    confluence.requests.length = 0;
  }

  /** The legacy page of most cases: v3 holds `Version one`, a sync jump to v4 (`Version two`) made v3 history. */
  async function seedLegacyHistory(confluenceId: string, options: { v3?: string; html?: string; v4?: string } = {}): Promise<number> {
    const pageId = await seedSyncedPage({
      confluenceId,
      version: 3,
      storage: options.v3 ?? codeStorage('Version one'),
      html: options.html ?? LEGACY_CODE_HTML,
    });
    await syncJump(confluenceId, 4, options.v4 ?? codeStorage('Version two'));
    return pageId;
  }

  // --- Requests and observations ------------------------------------------------

  const restore = (pageId: number, version: number, source: 'confluence' | 'local' = 'confluence', expected?: number) =>
    app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/versions/${version}/restore?source=${source}`,
      payload: expected === undefined ? {} : { version: expected },
    });

  const evidenceReads = (fixture = confluence): HistoryFixtureRequest[] =>
    fixture.sent('GET').filter((request) => request.query.get('expand') === 'body.storage,version');

  /**
   * The only read before the PUT was the redirect probe (#2146): the resource the PUT goes to, without an
   * expansion. No evidence was read and nothing else was asked.
   */
  function expectOnlyTheProbe(confluenceId: string): void {
    expect(confluence.sent('GET').map((request) => [request.path, request.query.toString()]))
      .toEqual([[`/rest/api/content/${confluenceId}`, '']]);
  }

  async function snapshot(pageId: number, version: number, source = 'confluence') {
    const result = await query<{ body_html: string | null; source_storage_sha256: string | null; title: string }>(
      'SELECT body_html, source_storage_sha256, title FROM page_versions WHERE page_id = $1 AND version_number = $2 AND source = $3',
      [pageId, version, source],
    );
    return result.rows[0];
  }

  async function intents(pageId: number) {
    const result = await query<{ id: string; status: string; effect: Record<string, unknown> }>(
      `SELECT id, status, effect FROM page_write_intents
        WHERE kind = 'page.version_restore' AND page_ids = ARRAY[$1]::integer[] ORDER BY created_at`,
      [pageId],
    );
    return result.rows;
  }

  async function pins(intentId?: string): Promise<PinRow[]> {
    const result = await query<PinRow>(
      `SELECT intent_id, previous_storage, legacy_tasks, evidence_version, evidence_storage,
              evidence_destination_sha256, evidence_space_key
         FROM page_restore_recovery_inputs WHERE $1::uuid IS NULL OR intent_id = $1`,
      [intentId ?? null],
    );
    return result.rows;
  }

  async function page(pageId: number) {
    const result = await query<{
      title: string; body_html: string; body_storage: string | null; version: number; remote_version: number | null;
    }>('SELECT title, body_html, body_storage, version, remote_version FROM pages WHERE id = $1', [pageId]);
    return result.rows[0]!;
  }

  async function restoreAudit(pageId: number): Promise<Record<string, unknown> | undefined> {
    const result = await query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_log WHERE action = 'PAGE_VERSION_RESTORED' AND resource_id = $1`,
      [String(pageId)],
    );
    return result.rows[0]?.metadata;
  }

  const EFFECT_KEYS = [
    'confluenceId', 'derivationFeatures', 'effectClass', 'expectedLocalVersion', 'expectedRemoteVersion',
    'intendedStateDigest', 'pageId', 'targetSource', 'targetVersion',
  ];
  const AS_SAVED = ['cell-align', 'empty-elements', 'link-kinds', 'nested-tasks', 'pinned-inputs'];
  const RECOVERED = [...AS_SAVED, 'restore-carriers'].sort();

  /** Move a pending intent to a writer that is proven stopped, as an operator recovery finds it. */
  async function retireWriterOf(intentId: string): Promise<void> {
    const runtimeId = `retired-restore-carriers-${randomUUID()}`;
    await query(
      `INSERT INTO page_writer_runtimes (runtime_id, deployment_identity, fenced_at, fenced_by, fence_reason, fence_proof)
       VALUES ($1, '{"fixture":"retired restore writer"}', NOW(), $2, 'Fixture confirms the restore writer stopped',
               '{"kind":"verified_local_termination"}')`,
      [runtimeId, adminId],
    );
    await query('UPDATE page_write_intents SET runtime_id = $2 WHERE id = $1', [intentId, runtimeId]);
  }

  async function recover(intentId: string) {
    await retireWriterOf(intentId);
    return reconcilePageWriteIntent(intentId, { actorId: adminId, reason: 'Recover the acknowledged restore from its pinned inputs' });
  }


  /**
   * A history row no writer of this release produces for these inputs: one saved before the feature (no digest),
   * or the stored result of a sequence a case names. `digestOf` is the storage whose digest the row claims.
   */
  async function seedSnapshot(
    pageId: number,
    version: number,
    html: string,
    options: { digestOf?: string; source?: 'confluence' | 'local'; title?: string } = {},
  ): Promise<void> {
    await query(
      `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text, source_storage_sha256)
       VALUES ($1, $2, $3, $4, $5, 'text', $6)`,
      [
        pageId, options.source ?? 'confluence', version, options.title ?? 'Runbook', html,
        options.digestOf === undefined ? null : sha256(options.digestOf),
      ],
    );
  }

  /** What the restore sends when it sends `html` as saved over the live row `live` holds. */
  const asSavedStorage = (html: string, live: { body_storage: string | null; body_html: string }): string =>
    deriveVersionRestoreStorage(html, live, ALL_STORAGE_DERIVATION_FEATURES);

  /** Everything a restore may have written about `SENTINEL`: log lines, the audit row, the effect and the answer. */
  async function expectSentinelUnexposed(pageId: number, responseBody: string, logged: unknown[][]): Promise<void> {
    expect(responseBody).not.toContain(SENTINEL);
    expect(productionLogText(logged)).not.toContain(SENTINEL);
    expect(JSON.stringify(await restoreAudit(pageId))).not.toContain(SENTINEL);
    expect(JSON.stringify((await intents(pageId)).map((intent) => intent.effect))).not.toContain(SENTINEL);
  }

  function captureLogs(): unknown[][] {
    const lines: unknown[][] = [];
    for (const level of ['info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => { lines.push(args); });
    }
    return lines;
  }

  /** The captured lines as the production logger writes them: pino's own error serializer and redaction. */
  function productionLogText(lines: unknown[][]): string {
    const written: string[] = [];
    const production = pino({ redact: { paths: [...PINO_REDACT_PATHS] } }, { write: (line: string) => { written.push(line); } });
    const write: (...args: unknown[]) => void = production.error.bind(production);
    for (const line of lines) write(...line);
    return written.join('');
  }

  /**
   * The real application: its error handler writes the production log line and the error record. Loaded here, like
   * the routes above, after the hoisted block set the attachment root the route graph reads at module load.
   */
  async function productionApp(as: 'actor' | 'admin' = 'actor') {
    const { buildApp } = await import('../../app.js');
    const production = await buildApp();
    onTestFinished(async () => {
      await production.close();
      // The application installed its own Redis client for the process and closed it; the file's client is back.
      setRedisClient(redis);
    });
    const token = as === 'admin'
      ? await generateAccessToken({ sub: adminId, username: `restore-carriers-admin-${sequence}`, role: 'admin' })
      : await generateAccessToken({ sub: actorId, username: `restore-carriers-actor-${sequence}`, role: 'user' });
    const request = (method: 'POST' | 'PUT', url: string, payload?: Record<string, unknown>) =>
      production.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    const send = (url: string, payload?: Record<string, unknown>) => request('POST', url, payload);
    return {
      request,
      send,
      restore: (pageId: number, version: number, expected: number) =>
        send(`/api/pages/${pageId}/versions/${version}/restore?source=confluence`, { version: expected }),
      /** The operator's recovery of an intent whose writer is proven stopped. */
      reconcile: (intentId: string) =>
        send(`/api/admin/page-write-recovery/intents/${intentId}/reconcile`, { reason: 'Recover the acknowledged restore from its pinned inputs' }),
    };
  }

  /** What production reported for a request that failed: every log line as the logger writes it, the error record and the answer. */
  async function productionReport(logged: unknown[][], responseBody: string) {
    const tracked = await vi.waitFor(async () => {
      const records = await query<{ error_type: string; message: string; stack: string | null; context: unknown }>(
        'SELECT error_type, message, stack, context FROM error_log',
      );
      expect(records.rows).toHaveLength(1);
      return records.rows;
    });
    return { record: tracked[0]!, text: [productionLogText(logged), JSON.stringify(tracked), responseBody].join('\n') };
  }


  /** Hold the next request `matches` until the returned `release` is called; `arrived` resolves when it was sent. */
  function gate(fixture: ConfluenceHistoryFixture, matches: (request: HistoryFixtureRequest) => boolean) {
    const arrived = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let held = false;
    fixture.intercept = async (request) => {
      if (held || !matches(request)) return;
      held = true;
      arrived.resolve();
      await released.promise;
    };
    return { arrived: arrived.promise, release: () => released.resolve() };
  }

  const isEvidenceRead = (request: HistoryFixtureRequest): boolean =>
    request.method === 'GET' && request.query.get('expand') === 'body.storage,version';

  /**
   * A restore whose request dies after Confluence accepted the PUT: the provider answers the update with id and
   * version only, and the readback the restore then needs is refused. The intent stays pending with its pin.
   */
  async function restoreThatDiesOnReadback(pageId: number, version: number, expected: number): Promise<string> {
    confluence.compactUpdateReply = true;
    confluence.intercept = (request) =>
      (request.method === 'GET' && confluence.sent('PUT').length > 0 ? { status: 403, body: { message: 'readback refused' } } : undefined);
    const response = await restore(pageId, version, 'confluence', expected);
    expect(response.statusCode, response.body).toBe(403);
    confluence.intercept = null;
    const pending = (await intents(pageId)).filter((intent) => intent.status === 'pending');
    expect(pending).toHaveLength(1);
    return pending[0]!.id;
  }

  async function withPinTrigger<T>(timing: 'insert' | 'commit', run: () => Promise<T>): Promise<T> {
    // The message holds the pinned row, as the detail of a real constraint failure does.
    await query(
      `CREATE FUNCTION restore_pin_test_refuse() RETURNS trigger AS $$
       BEGIN RAISE EXCEPTION 'refused pin holding %', NEW.previous_storage USING ERRCODE = '23514'; END;
       $$ LANGUAGE plpgsql`,
    );
    await query(timing === 'insert'
      ? `CREATE TRIGGER restore_pin_test_refuse BEFORE INSERT ON page_restore_recovery_inputs
           FOR EACH ROW EXECUTE FUNCTION restore_pin_test_refuse()`
      : `CREATE CONSTRAINT TRIGGER restore_pin_test_refuse AFTER INSERT ON page_restore_recovery_inputs
           DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION restore_pin_test_refuse()`);
    try {
      return await run();
    } finally {
      await query('DROP TRIGGER restore_pin_test_refuse ON page_restore_recovery_inputs');
      await query('DROP FUNCTION restore_pin_test_refuse()');
    }
  }


  /** A room joins the page's collaborative document, edits its first paragraph and persists, as rooms do: HTML only. */
  async function roomEditsAndPersists(pageId: number, text: string): Promise<void> {
    // The table reset between tests removed this process's writer registration; a room is admitted by it.
    await insertTestRuntime({ runtimeId: await getPageWriterRuntimeId() });
    const admission = await admitPageRuntime(pageId, actorId, 'collab_room');
    const doc = new Y.Doc();
    try {
      const loaded = await loadOrInitCollabDoc(pageId, doc, admission);
      if (loaded === 'missing' || loaded.docEpoch === null) throw new Error('The room found no document to join');
      const paragraph = doc.getXmlFragment('default').get(0) as Y.XmlElement;
      (paragraph.get(0) as Y.XmlText).insert(0, text);
      await persistAndSnapshot(pageId, doc, admission, loaded.docEpoch);
    } finally {
      await releasePageRuntime(admission);
      doc.destroy();
    }
  }

  const hasCollabDoc = async (pageId: number): Promise<boolean> =>
    (await query('SELECT 1 FROM page_collaborative_docs WHERE page_id = $1', [pageId])).rowCount === 1;

  // =============================================================================

  describe('with verified evidence', () => {
    it('recovers the title of the selected version, not the live one, exactly as a PUT of that version would', async () => {
      const pageId = await seedLegacyHistory('recover-title');
      // The sync jump is the writer of both the snapshot and its digest.
      expect(await snapshot(pageId, 3)).toEqual({
        body_html: LEGACY_CODE_HTML, source_storage_sha256: sha256(codeStorage('Version one')), title: 'Runbook',
      });
      // What `PUT /api/pages/:id` sends for a twin row (the same legacy HTML beside the same storage) saving that HTML.
      const twinId = await seedSyncedPage({ confluenceId: 'recover-title-twin', version: 3, storage: codeStorage('Version one'), html: LEGACY_CODE_HTML });
      const put = await app.inject({
        method: 'PUT', url: `/api/pages/${twinId}`, payload: { title: 'Runbook', bodyHtml: LEGACY_CODE_HTML, version: 3 },
      });
      expect(put.statusCode, put.body).toBe(200);
      const [twinStorage] = confluence.updates();
      expect(titleOf(twinStorage!)).toBe('Version one');
      confluence.requests.length = 0;

      let pinnedWhileDispatched: PinRow[] = [];
      confluence.intercept = async (request) => {
        if (request.method === 'PUT') pinnedWhileDispatched = await pins();
      };
      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({
        id: pageId, title: 'Runbook', version: 5, restoredFrom: 3, source: 'confluence', pushedToConfluence: true,
      });
      // One evidence read of exactly that version, then the PUT.
      expect(evidenceReads().map((request) => [request.contentId, request.query.get('status'), request.query.get('version')]))
        .toEqual([['recover-title', 'historical', '3']]);
      expect(confluence.updates()).toEqual([twinStorage]);
      expect(confluence.updates()[0]).not.toContain('Version two');

      const [intent] = await intents(pageId);
      expect(intent).toMatchObject({ status: 'completed' });
      expect(Object.keys(intent!.effect).sort()).toEqual(EFFECT_KEYS);
      expect(intent!.effect.derivationFeatures).toEqual(RECOVERED);
      expect(intent!.effect.intendedStateDigest).toBe(confluencePagePutDigest({
        pageId, confluenceId: 'recover-title', title: 'Runbook', bodyStorage: twinStorage!, expectedRemoteVersion: 4,
      }));
      // Pinned with the intent while it was pending, with the evidence; removed at settlement.
      expect(pinnedWhileDispatched).toEqual([{
        intent_id: intent!.id,
        previous_storage: codeStorage('Version two'),
        legacy_tasks: false,
        evidence_version: 3,
        evidence_storage: codeStorage('Version one'),
        evidence_destination_sha256: new ConfluenceClient(confluence.url, PAT).destinationId,
        evidence_space_key: SPACE,
      }]);
      expect(await pins()).toEqual([]);
      expect(await page(pageId)).toMatchObject({ body_storage: twinStorage, version: 5, remote_version: 5 });
      expect((await restoreAudit(pageId))!.carriers).toEqual({
        evidence: 'ok', outcome: 'recovered', recovered: { 'macro.code': 1 }, unrecovered: {},
      });
    });

    it('sends a version that already carries its details as saved, without a warning and without pinned evidence', async () => {
      const current = confluenceToHtml(codeStorage('Version one'), 'carried', SPACE);
      const pageId = await seedLegacyHistory('carried', { html: current });

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).not.toHaveProperty('carrierWarning');
      expect(evidenceReads()).toHaveLength(1);
      expect(titleOf(confluence.updates()[0]!)).toBe('Version one');
      const [intent] = await intents(pageId);
      expect(intent!.effect.derivationFeatures).toEqual(AS_SAVED);
      expect((await restoreAudit(pageId))!.carriers).toEqual({ evidence: 'ok', outcome: 'none', recovered: {}, unrecovered: {} });
    });
  });

  describe('without proof the version is sent as saved, with a warning that claims no detail', () => {
    const NO_TITLE = '<p>Intro</p><ac:structured-macro ac:name="code"><ac:parameter ac:name="language">java</ac:parameter>'
      + '<ac:plain-text-body><![CDATA[class A {}]]></ac:plain-text-body></ac:structured-macro>';

    async function expectAsSaved(
      pageId: number,
      response: { statusCode: number; body: string; json(): Record<string, unknown> },
      reason: string,
      evidence: string,
    ): Promise<void> {
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().carrierWarning).toEqual({ status: 'unverified', reason, details: [] });
      expect(confluence.updates()).toEqual([NO_TITLE]);
      const [intent] = await intents(pageId);
      expect(Object.keys(intent!.effect).sort()).toEqual(EFFECT_KEYS);
      expect(intent!.effect.derivationFeatures).toEqual(AS_SAVED);
      expect((await restoreAudit(pageId))!.carriers).toEqual({ evidence, recovered: {}, unrecovered: {} });
    }

    it('a snapshot stored before the feature has no digest: no evidence is read (no_provenance)', async () => {
      const pageId = await seedSyncedPage({ confluenceId: 'pre-feature', version: 4, storage: codeStorage('Version two'), html: LEGACY_CODE_HTML });
      confluence.setVersion('pre-feature', 3, { title: 'Runbook', storage: codeStorage('Version one') });
      await seedSnapshot(pageId, 3, LEGACY_CODE_HTML);

      const response = await restore(pageId, 3, 'confluence', 4);

      await expectAsSaved(pageId, response, 'no_provenance', 'no_provenance');
      expectOnlyTheProbe('pre-feature');
    });

    it('a Local snapshot is never evidence-backed, whatever Confluence holds at its number', async () => {
      const pageId = await seedSyncedPage({ confluenceId: 'local-target', version: 4, storage: codeStorage('Version two'), html: LEGACY_CODE_HTML });
      confluence.setVersion('local-target', 3, { title: 'Runbook', storage: codeStorage('Version one') });
      await seedSnapshot(pageId, 3, LEGACY_CODE_HTML, { source: 'local' });

      const response = await restore(pageId, 3, 'local', 4);

      await expectAsSaved(pageId, response, 'no_provenance', 'no_provenance');
      expectOnlyTheProbe('local-target');
    });

    it('Confluence serving another storage for that version is a provenance mismatch: its title is not borrowed', async () => {
      const pageId = await seedLegacyHistory('mismatch');
      confluence.setVersion('mismatch', 3, { title: 'Runbook', storage: codeStorage('Version three, edited upstream') });

      const response = await restore(pageId, 3, 'confluence', 4);

      await expectAsSaved(pageId, response, 'provenance_mismatch', 'digest_mismatch');
      expect(evidenceReads()).toHaveLength(1);
      expect((await pins())).toEqual([]);
    });

    it('an actor re-bound to another Confluence that holds other storage for that version gets the same answer', async () => {
      const pageId = await seedLegacyHistory('rebound');
      for (const [version, title] of [[3, 'Version two'], [4, 'Version two']] as const) {
        other.setVersion('rebound', version, { title: 'Runbook', storage: codeStorage(title) });
      }
      await connect(other.url);

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().carrierWarning).toEqual({ status: 'unverified', reason: 'provenance_mismatch', details: [] });
      expect(other.updates()).toEqual([NO_TITLE]);
      expect(confluence.requests).toEqual([]);
    });

    it.each([
      ['the version is gone upstream', { status: 404, body: { message: SENTINEL } }, 'not_found'],
      ['Confluence fails', { status: 500, body: { message: SENTINEL } }, 'http_error'],
      ['the token is refused', { status: 401, body: { message: SENTINEL } }, 'unauthorized'],
      ['the answer is not JSON', { status: 200, body: `<html>${SENTINEL}</html>` }, 'malformed'],
      ['the answer names another page', { status: 200, body: { id: 'someone-else', version: { number: 3 }, body: { storage: { value: SENTINEL } } } }, 'identity_mismatch'],
      ['the answer names another version', { status: 200, body: { id: 'unavailable', version: { number: 2 }, body: { storage: { value: SENTINEL } } } }, 'identity_mismatch'],
      ['the connection drops', 'reset', 'transport'],
    ] as const)('evidence_unavailable when %s: one read, no retry, nothing of the answer exposed', async (_name, reply, evidence) => {
      const pageId = await seedLegacyHistory('unavailable');
      const logged = captureLogs();
      confluence.intercept = (request) => (request.method === 'GET' && request.query.get('status') === 'historical' ? reply : undefined);

      const response = await restore(pageId, 3, 'confluence', 4);

      await expectAsSaved(pageId, response, 'evidence_unavailable', evidence);
      expect(evidenceReads()).toHaveLength(1);
      await expectSentinelUnexposed(pageId, response.body, logged);
    });

    it('too_large for evidence past the bound: the version is sent as saved and nothing is pinned', async () => {
      const pageId = await seedLegacyHistory('oversized');
      confluence.setVersion('oversized', 3, { title: 'Runbook', storage: `<p>${'x'.repeat(2_097_152)}</p>` });

      const response = await restore(pageId, 3, 'confluence', 4);

      await expectAsSaved(pageId, response, 'too_large', 'too_large');
      expect(await pins()).toEqual([]);
    });

    it('evidence_unavailable without a request when no rate limit token is free', async () => {
      const pageId = await seedLegacyHistory('no-quota');
      // No token is free at the evidence read, whenever the request reaches it. The token bucket itself is
      // exercised on a controlled clock in `confluence-rate-limiter.test.ts`.
      let asked = 0;
      hooks.evidenceAdmission = () => {
        asked += 1;
        return false;
      };

      const response = await restore(pageId, 3, 'confluence', 4);

      // The version is sent as saved: the probe and the PUT waited for their tokens on the real bucket.
      await expectAsSaved(pageId, response, 'evidence_unavailable', 'quota_exhausted');
      expect(asked).toBe(1);
      expectOnlyTheProbe('no-quota');
      expect(getRateLimit().queueDepth).toBe(0);
    });

    it('unsupported_content for a version that holds a draw.io diagram: no evidence is read', async () => {
      const drawio = '<div class="confluence-drawio" data-diagram-name="flow"><span>Draw.io preview unavailable: flow</span></div>';
      const pageId = await seedSyncedPage({ confluenceId: 'drawio', version: 4, storage: '<p>Live</p>', html: '<p>Live</p>' });
      await seedSnapshot(pageId, 3, drawio, { digestOf: codeStorage('Version one') });

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().carrierWarning).toEqual({ status: 'unverified', reason: 'unsupported_content', details: [] });
      expectOnlyTheProbe('drawio');
      expect((await restoreAudit(pageId))!.carriers).toEqual({ evidence: 'unsupported_content', recovered: {}, unrecovered: {} });
    });

    // Converting and persisting the multi-MB fixture can consume most of
    // the default budget on CI. This checks exact bytes at dispatch, not speed.
    it('a small version is restored over a large live page: the live storage is pinned whole', async () => {
      const large = `<p>${'live '.repeat(700_000)}</p>`;
      expect(Buffer.byteLength(large)).toBeGreaterThan(3_000_000);
      const pageId = await seedLegacyHistory('large-live', { v4: large });
      let pinned: PinRow[] = [];
      confluence.intercept = async (request) => {
        if (request.method === 'PUT') pinned = await pins();
      };

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(titleOf(confluence.updates()[0]!)).toBe('Version one');
      expect(pinned).toHaveLength(1);
      expect(pinned[0]!.previous_storage).toBe(large);
    }, 90_000);
  });

  describe('a detail the evidence cannot place is left out and counted', () => {
    it('two links that look alike are both left as saved: partial, link ×2, nothing recorded as recovered', async () => {
      const fixture = LEGACY.twoLookalikeLinks;
      const pageId = await seedLegacyHistory('lookalike', { v3: fixture.storage, html: fixture.legacyHtml, v4: '<p>Later</p>' });

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().carrierWarning).toEqual({
        status: 'partial', reason: 'unmatched', details: [{ kind: 'link', count: 2 }],
      });
      expect(confluence.updates()).toEqual([asSavedStorage(fixture.legacyHtml, { body_storage: '<p>Later</p>', body_html: '<p>Later</p>' })]);
      expect(confluence.updates()[0]).not.toContain('ri:space-key');
      const [intent] = await intents(pageId);
      expect(intent!.effect.derivationFeatures).toEqual(AS_SAVED);
      expect((await restoreAudit(pageId))!.carriers).toEqual({
        evidence: 'ok', outcome: 'evaluated', recovered: {}, unrecovered: { link: 2 },
      });
    });

    it('recovers the detail it can place and counts the ones it cannot, in one restore', async () => {
      const fixture = LEGACY.evaluatedMix;
      const pageId = await seedLegacyHistory('mixed', { v3: fixture.storage, html: fixture.legacyHtml, v4: '<p>Later</p>' });

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().carrierWarning).toEqual({
        status: 'partial', reason: 'unmatched', details: [{ kind: 'link', count: 2 }],
      });
      const [sent] = confluence.updates();
      expect(sent).toContain('<ac:emoticon ac:name="tick"');
      expect(sent).not.toContain('ri:space-key');
      const [intent] = await intents(pageId);
      expect(intent!.effect.derivationFeatures).toEqual(RECOVERED);
      expect((await restoreAudit(pageId))!.carriers).toEqual({
        evidence: 'ok', outcome: 'recovered', recovered: { emoticon: 1 }, unrecovered: { link: 2 },
      });
    });
  });

  describe('the whole version must be explained by its storage', () => {
    it('an empty template in the storage does not explain an edited one: no title is recovered (provenance_mismatch)', async () => {
      const storage = `${codeStorage('Version one')}<template></template>`;
      const edited = `${LEGACY_CODE_HTML}<template><p>room edit</p></template>`;
      const pageId = await seedSyncedPage({ confluenceId: 'template', version: 4, storage: '<p>Live</p>', html: '<p>Live</p>' });
      confluence.setVersion('template', 3, { title: 'Runbook', storage });
      await seedSnapshot(pageId, 3, edited, { digestOf: storage });

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().carrierWarning).toEqual({ status: 'unverified', reason: 'provenance_mismatch', details: [] });
      expect(evidenceReads()).toHaveLength(1);
      expect(confluence.updates()).toEqual([asSavedStorage(edited, { body_storage: '<p>Live</p>', body_html: '<p>Live</p>' })]);
      expect(titleOf(confluence.updates()[0]!)).toBeNull();
      expect((await restoreAudit(pageId))!.carriers).toEqual({
        evidence: 'ok', outcome: 'target_unexplained', recovered: {}, unrecovered: {},
      });
    });

    it('the same storage does explain the version when the template matches: the title is recovered', async () => {
      const storage = `${codeStorage('Version one')}<template></template>`;
      const pageId = await seedLegacyHistory('template-control', { v3: storage, html: `${LEGACY_CODE_HTML}<template></template>` });

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).not.toHaveProperty('carrierWarning');
      expect(titleOf(confluence.updates()[0]!)).toBe('Version one');
    });

    it('an empty saved version is not explained by storage that carries details: sent empty, with a warning', async () => {
      const pageId = await seedLegacyHistory('empty', { html: '' });
      expect(await snapshot(pageId, 3)).toMatchObject({ body_html: '', source_storage_sha256: sha256(codeStorage('Version one')) });

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().carrierWarning).toEqual({ status: 'unverified', reason: 'provenance_mismatch', details: [] });
      expect(confluence.updates()).toEqual(['']);
    });

    it('an empty saved version of storage that carries nothing has nothing to warn about', async () => {
      const pageId = await seedLegacyHistory('empty-control', { v3: '', html: '' });

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).not.toHaveProperty('carrierWarning');
      expect(evidenceReads()).toHaveLength(1);
      expect(confluence.updates()).toEqual(['']);
    });
  });

  describe('a recovered version the write-back refuses', () => {
    const anchor = (value: string): string =>
      `<p><ac:link ac:anchor="${value}"><ac:plain-text-link-body><![CDATA[jump]]></ac:plain-text-link-body></ac:link></p>`;
    // A genuine anchor whose value the write-back cannot verify without the link in the live storage (#2147).
    const STORAGE = anchor('See &gt;&lt;/ac:link&gt; here');
    const LEGACY_HTML = '<p><a>jump</a></p>';

    it('falls back to the version as saved, records no recovery and pins no evidence (evidence_unreadable)', async () => {
      const pageId = await seedLegacyHistory('refused-recovery', { v3: STORAGE, html: LEGACY_HTML, v4: '<p>other</p>' });

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().carrierWarning).toEqual({ status: 'unverified', reason: 'evidence_unreadable', details: [] });
      expect(confluence.updates()).toEqual([LEGACY_HTML]);
      const [intent] = await intents(pageId);
      expect(intent!.effect.derivationFeatures).toEqual(AS_SAVED);
      expect((await restoreAudit(pageId))!.carriers).toEqual({ evidence: 'ok', outcome: 'recovered', recovered: {}, unrecovered: {} });
    });

    it('is recovered when the live storage still holds that link', async () => {
      const pageId = await seedLegacyHistory('verified-recovery', { v3: STORAGE, html: LEGACY_HTML, v4: `${STORAGE}<p>later</p>` });

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).not.toHaveProperty('carrierWarning');
      expect(confluence.updates()).toEqual([STORAGE]);
    });

    it('still fails as it always did when the version as saved is refused too: no intent, no PUT', async () => {
      const cut = '<p><a href="#confluence-anchor:See%20%3E%3C%2Fac%3Alink%3E%20here" data-confluence-link="anchor">jump</a></p>';
      const pageId = await seedSyncedPage({ confluenceId: 'refused-saved', version: 4, storage: '<p>other</p>', html: '<p>other</p>' });
      await seedSnapshot(pageId, 3, cut);

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(422);
      expect(response.json()).toMatchObject({ reason: 'unverified-link-target' });
      expect(confluence.sent('PUT')).toEqual([]);
      expect(await intents(pageId)).toEqual([]);
      expect(await pins()).toEqual([]);
    });
  });

  describe('nothing of the evidence leaves the restore', () => {
    it('keeps storage, digests and the destination out of logs, the audit row, the effect and the answer', async () => {
      const storage = codeStorage(SENTINEL);
      const pageId = await seedLegacyHistory('unexposed', { v3: storage });
      const logged = captureLogs();

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(titleOf(confluence.updates()[0]!)).toBe(SENTINEL);
      await expectSentinelUnexposed(pageId, response.body, logged);
      const exposed = [
        response.body, JSON.stringify(logged), JSON.stringify(await restoreAudit(pageId)),
        JSON.stringify((await intents(pageId)).map((intent) => intent.effect)),
      ].join('\n');
      for (const hidden of [sha256(storage), new ConfluenceClient(confluence.url, PAT).destinationId!, confluence.url, PAT]) {
        expect(exposed).not.toContain(hidden);
      }
      // The one line of the restore: fixed names and counts.
      const lines = logged.filter((line) => line[1] === 'Confluence carriers reconciled (#1953)');
      expect(lines).toEqual([[
        { pageId, writer: 'version_restore', evidence: 'ok', outcome: 'recovered', recovered: { 'macro.code': 1 }, unrecovered: {} },
        'Confluence carriers reconciled (#1953)',
      ]]);
    });
  });

  describe('the intent and its pinned inputs commit together', () => {
    it('a pin that cannot be written leaves no intent, no dispatch and no local reservation, however often it is tried', async () => {
      const pageId = await seedLegacyHistory('pin-refused', { v4: codeStorage(SENTINEL) });
      const before = await page(pageId);
      const entriesBefore = _localIntentEntriesForTest();
      const logged = captureLogs();

      await withPinTrigger('insert', async () => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const response = await restore(pageId, 3, 'confluence', 4);
          expect(response.statusCode, response.body).toBe(503);
          expect(response.json()).toEqual({ error: 'The restore could not be prepared. Nothing was changed; try again.' });
        }
      });

      expect(await intents(pageId)).toEqual([]);
      expect(await pins()).toEqual([]);
      expect(confluence.sent('PUT')).toEqual([]);
      expect(await page(pageId)).toEqual(before);
      expect(_localIntentEntriesForTest()).toEqual(entriesBefore);
      // The line names the failure class and the SQLSTATE; the database error, which holds the row, is not logged.
      const failures = logged.filter((line) => line[1] === 'Version restore could not pin its derivation inputs');
      expect(failures).toHaveLength(3);
      expect(failures[0]![0]).toEqual({ pageId, reason: 'restore_pin_write_failed', sqlState: '23514' });
      expect(productionLogText(logged)).not.toContain(SENTINEL);

      // The page is not left reserved: the same restore succeeds once the pin can be written.
      const retried = await restore(pageId, 3, 'confluence', 4);
      expect(retried.statusCode, retried.body).toBe(200);
    });

    it('reports a COMMIT that failed as one fixed failure and keeps the local reservation: the database error, which holds the pinned row, reaches no log, no error record and no answer', async () => {
      const pageId = await seedLegacyHistory('commit-failed', { v4: codeStorage(SENTINEL) });
      const known = new Set(Object.keys(_localIntentEntriesForTest().effects));
      const production = await productionApp();
      const logged = captureLogs();

      const response = await withPinTrigger('commit', () => production.restore(pageId, 3, 4));

      expect(response.statusCode, response.body).toBe(500);
      expect(response.json()).toMatchObject({ message: 'Internal Server Error', statusCode: 500 });
      expect(confluence.sent('PUT')).toEqual([]);
      // Its outcome is not known to be a rollback, so the process keeps what it reserved.
      const added = Object.entries(_localIntentEntriesForTest().effects).filter(([id]) => !known.has(id));
      expect(added.map(([, state]) => state)).toEqual(['reserved_uncommitted']);
      expect(_localIntentEntriesForTest().recoveryModes).toContain(added[0]![0]);

      const reported = await productionReport(logged, response.body);
      for (const hidden of [SENTINEL, 'refused pin holding']) expect(reported.text).not.toContain(hidden);

      // The route's line names the failure class and the SQLSTATE of the deferred trigger; the error handler's
      // line and the error record hold the fixed failure in place of the database error.
      const UNKNOWN = 'Version restore reservation has an unknown commit outcome';
      expect(logged.filter((line) => line[1] === UNKNOWN)).toEqual([
        [{ pageId, reason: 'restore_reservation_commit_unknown', sqlState: '23514' }, UNKNOWN],
      ]);
      expect(logged.filter((line) => line[1] === 'Request error')).toEqual([
        [{ err: expect.objectContaining({ message: UNKNOWN, statusCode: 500 }) }, 'Request error'],
      ]);
      expect(reported.record.message).toBe(UNKNOWN);
    });
  });

  describe('a write that stores a version’s body and storage digest, refused by the database, is reported without its row (review C11)', () => {
    const REFUSAL = 'restore_test_refuse_sentinel';
    /** The SQLSTATE and the identifiers the server named: the table for a CHECK, the raising routine for a trigger. */
    const SANITIZED = new RegExp(
      `^Database statement failed \\(SQLSTATE 23514, constraint ${REFUSAL}(, table public\\.page_versions)?, routine \\w+\\)$`,
    );

    /**
     * While `run` runs the history table refuses a body that holds the sentinel. A CHECK failure is row-bearing:
     * its DETAIL lists the refused row, the body and the storage digest among its values.
     */
    async function refusingSentinelBodies<T>(run: () => Promise<T>): Promise<T> {
      await query(
        `ALTER TABLE page_versions ADD CONSTRAINT ${REFUSAL}
           CHECK (body_html IS NULL OR body_html NOT LIKE '%${SENTINEL}%') NOT VALID`,
      );
      try {
        return await run();
      } finally {
        await query(`ALTER TABLE page_versions DROP CONSTRAINT ${REFUSAL}`);
      }
    }

    /**
     * The same refusal for an UPDATE only, with the same row-bearing DETAIL. A CHECK cannot tell the completion of
     * a placeholder from the INSERT before it: PostgreSQL checks the proposed row before it finds the conflict.
     */
    async function refusingSentinelUpdates<T>(run: () => Promise<T>): Promise<T> {
      await query(
        `CREATE FUNCTION ${REFUSAL}() RETURNS trigger AS $$
         BEGIN
           RAISE EXCEPTION 'new row for relation "page_versions" violates check constraint "${REFUSAL}"' USING
             ERRCODE = '23514', CONSTRAINT = '${REFUSAL}',
             DETAIL = format('Failing row contains (%s, %s).', NEW.body_html, NEW.source_storage_sha256);
         END;
         $$ LANGUAGE plpgsql`,
      );
      await query(
        `CREATE TRIGGER ${REFUSAL} BEFORE UPDATE ON page_versions
           FOR EACH ROW WHEN (NEW.body_html LIKE '%${SENTINEL}%') EXECUTE FUNCTION ${REFUSAL}()`,
      );
      try {
        return await run();
      } finally {
        await query(`DROP TRIGGER ${REFUSAL} ON page_versions`);
        await query(`DROP FUNCTION ${REFUSAL}()`);
      }
    }

    /**
     * The same refusal reported at COMMIT (review C16): a deferred constraint trigger, so the statement that wrote
     * the row succeeds and the transaction fails when it commits, with the row in the message and the DETAIL.
     */
    async function refusingSentinelAtCommit<T>(run: () => Promise<T>): Promise<T> {
      await query(
        `CREATE FUNCTION ${REFUSAL}() RETURNS trigger AS $$
         BEGIN
           RAISE EXCEPTION 'refused version holding % %', NEW.body_html, NEW.source_storage_sha256 USING
             ERRCODE = '23514', CONSTRAINT = '${REFUSAL}',
             DETAIL = format('Failing row contains (%s, %s).', NEW.body_html, NEW.source_storage_sha256);
         END;
         $$ LANGUAGE plpgsql`,
      );
      await query(
        `CREATE CONSTRAINT TRIGGER ${REFUSAL} AFTER INSERT OR UPDATE ON page_versions
           DEFERRABLE INITIALLY DEFERRED
           FOR EACH ROW WHEN (NEW.body_html LIKE '%${SENTINEL}%') EXECUTE FUNCTION ${REFUSAL}()`,
      );
      try {
        return await run();
      } finally {
        await query(`DROP TRIGGER ${REFUSAL} ON page_versions`);
        await query(`DROP FUNCTION ${REFUSAL}()`);
      }
    }

    /** The request failed as it did before; what was logged and recorded names the SQLSTATE and the constraint only. */
    async function expectReportedWithoutRow(
      logged: unknown[][],
      response: { statusCode: number; body: string; json(): unknown },
      storage: string,
    ): Promise<void> {
      expect(response.statusCode, response.body).toBe(500);
      expect(response.json()).toMatchObject({ message: 'Internal Server Error', statusCode: 500 });
      const reported = await productionReport(logged, response.body);
      for (const hidden of [SENTINEL, sha256(storage), 'Failing row']) expect(reported.text).not.toContain(hidden);
      expect(logged.filter((line) => line[1] === 'Request error')).toEqual([[
        {
          err: expect.objectContaining({
            name: 'SanitizedDatabaseError', message: expect.stringMatching(SANITIZED), code: '23514', constraint: REFUSAL,
          }),
        },
        'Request error',
      ]]);
      expect(reported.record).toMatchObject({ error_type: 'SanitizedDatabaseError', message: expect.stringMatching(SANITIZED) });
    }

    /** A page at v4 whose v2 is known by its metadata only; Confluence holds `storage` for it. */
    async function seedBodylessVersion(confluenceId: string, storage: string): Promise<number> {
      const pageId = await seedSyncedPage({ confluenceId, version: 4, storage: codeStorage('Version two'), html: LEGACY_CODE_HTML });
      confluence.setVersion(confluenceId, 2, { title: 'Runbook', storage });
      await query(`INSERT INTO page_versions (page_id, source, version_number, title) VALUES ($1, 'confluence', 2, 'v2')`, [pageId]);
      return pageId;
    }

    it('the lazy fill of a body-less target during a restore to Confluence', async () => {
      const storage = codeStorage('Version zero', SENTINEL);
      const pageId = await seedBodylessVersion('fill-refused', storage);
      const before = await page(pageId);
      const production = await productionApp();
      const logged = captureLogs();

      const response = await refusingSentinelBodies(() => production.restore(pageId, 2, 4));

      await expectReportedWithoutRow(logged, response, storage);
      // The restore failed where it failed before: after the read of the version, before any reservation.
      expect(confluence.sent('GET').map((request) => request.query.get('expand'))).toEqual(['body.storage']);
      expect(confluence.sent('PUT')).toEqual([]);
      expect(await intents(pageId)).toEqual([]);
      expect(await snapshot(pageId, 2)).toEqual({ body_html: null, source_storage_sha256: null, title: 'v2' });
      expect(await page(pageId)).toEqual(before);
    });

    it.each([
      ['by its statement', refusingSentinelBodies],
      ['at COMMIT', refusingSentinelAtCommit],
    ] as const)('the snapshot of the live version in a restore that stays local, refused %s', async (_when, refusing) => {
      const live = codeStorage('Version two', SENTINEL);
      const pageId = await seedLegacyHistory('local-refused', { v4: live });
      await connect(confluence.url, PAT, false);
      const before = await page(pageId);
      const production = await productionApp();
      const logged = captureLogs();

      const response = await refusing(() => production.restore(pageId, 3, 4));

      await expectReportedWithoutRow(logged, response, live);
      expect(confluence.requests).toEqual([]);
      expect(await snapshot(pageId, 4)).toBeUndefined();
      expect(await page(pageId)).toEqual(before);
    });

    it.each([
      ['by its statement', refusingSentinelBodies],
      ['at COMMIT', refusingSentinelAtCommit],
    ] as const)('the snapshot of the live version in a draft publication, refused %s', async (_when, refusing) => {
      const live = `<p>${SENTINEL}</p>`;
      const pageId = await seedSyncedPage({ confluenceId: 'publish-refused', version: 3, storage: live, html: live });
      await query(
        `UPDATE pages SET draft_body_html = '<p>Draft</p>', draft_body_text = 'Draft', draft_updated_at = NOW(), draft_updated_by = $2
          WHERE id = $1`,
        [pageId, actorId],
      );
      const before = await page(pageId);
      const production = await productionApp();
      const logged = captureLogs();

      const response = await refusing(() => production.send(`/api/pages/${pageId}/draft/publish`));

      await expectReportedWithoutRow(logged, response, live);
      // Rolled back with its reservation: the draft is still a draft and nothing was sent.
      expect(confluence.sent('PUT')).toEqual([]);
      expect(await snapshot(pageId, 3)).toBeUndefined();
      expect(await page(pageId)).toEqual(before);
      const kept = await query<{ draft: string | null; intents: string }>(
        `SELECT draft_body_html AS draft,
                (SELECT COUNT(*)::text FROM page_write_intents WHERE page_ids = ARRAY[$1]::integer[]) AS intents
           FROM pages WHERE id = $1`,
        [pageId],
      );
      expect(kept.rows).toEqual([{ draft: '<p>Draft</p>', intents: '0' }]);
    });

    it.each([
      ['inserts', refusingSentinelBodies, false],
      ['completes from a placeholder', refusingSentinelUpdates, true],
      ['inserts, refused at COMMIT', refusingSentinelAtCommit, false],
      ['completes from a placeholder, refused at COMMIT', refusingSentinelAtCommit, true],
    ] as const)('the snapshot of the live version that the publication of a restore to Confluence %s', async (_statement, refusing, placeholder) => {
      const live = codeStorage('Version two', SENTINEL);
      const pageId = await seedLegacyHistory('snapshot-refused', { v4: live });
      if (placeholder) {
        await query(`INSERT INTO page_versions (page_id, source, version_number, title) VALUES ($1, 'confluence', 4, 'v4')`, [pageId]);
      }
      const production = await productionApp();
      const logged = captureLogs();

      const response = await refusing(() => production.restore(pageId, 3, 4));

      await expectReportedWithoutRow(logged, response, live);
      // Confluence accepted the restore before the local publication failed: the intent stays pending with its
      // pin for recovery, and the page is not published.
      expect(confluence.sent('PUT')).toHaveLength(1);
      expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['pending']);
      expect(await pins()).toHaveLength(1);
      expect(await page(pageId)).toMatchObject({ version: 4, remote_version: 4, body_storage: live });
      expect((await snapshot(pageId, 4))?.body_html ?? null).toBeNull();
    });

    it('the settlement of a restore, whose trigger deletes the pinned inputs', async () => {
      // The pin holds the live storage; what refuses its deletion quotes it, as a failing trigger or function does.
      const live = codeStorage('Version two', SENTINEL);
      const pageId = await seedLegacyHistory('settle-refused', { v4: live });
      onTestFinished(async () => {
        await query(`DROP TRIGGER IF EXISTS ${REFUSAL} ON page_restore_recovery_inputs`);
        await query(`DROP FUNCTION IF EXISTS ${REFUSAL}()`);
      });
      await query(
        `CREATE FUNCTION ${REFUSAL}() RETURNS trigger AS $$
         BEGIN
           RAISE EXCEPTION 'refused release of pin holding %', OLD.previous_storage
             USING ERRCODE = '23514', CONSTRAINT = '${REFUSAL}';
         END;
         $$ LANGUAGE plpgsql`,
      );
      await query(
        `CREATE TRIGGER ${REFUSAL} BEFORE DELETE ON page_restore_recovery_inputs FOR EACH ROW EXECUTE FUNCTION ${REFUSAL}()`,
      );
      const production = await productionApp();
      const logged = captureLogs();

      const response = await production.restore(pageId, 3, 4);

      await expectReportedWithoutRow(logged, response, live);
      expect(productionLogText(logged)).not.toContain('refused release');
      // The statement that settles the intent failed after Confluence accepted the PUT: nothing was published
      // locally, and the intent and its pin are still there for recovery.
      expect(confluence.sent('PUT')).toHaveLength(1);
      expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['pending']);
      expect(await pins()).toHaveLength(1);
      expect(await page(pageId)).toMatchObject({ version: 4, remote_version: 4, body_storage: live });
    });

    it('the scheduled sync jump that snapshots the live version, refused at COMMIT', async () => {
      const live = `<p>${SENTINEL}</p>`;
      await seedSyncedPage({ confluenceId: 'sync-refused', version: 3, storage: live, html: live });
      confluence.setVersion('sync-refused', 4, { title: 'Runbook', storage: '<p>Moved on</p>' });
      const logged = captureLogs();

      const jump = refusingSentinelAtCommit(() => syncInternal.syncPage(
        new ConfluenceClient(confluence.url, PAT), actorId, SPACE, { id: 'sync-refused' }, new Date(), new Map(),
        { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 }, randomUUID(),
      ));

      // The sync fails as it did; what it throws and logs names the SQLSTATE and the constraint only.
      await expect(jump).rejects.toMatchObject({ name: 'SanitizedDatabaseError', code: '23514', constraint: REFUSAL });
      const reported = [productionLogText(logged), productionLogText([[{ err: await jump.catch((error: unknown) => error) }, 'Sync failed']])].join('\n');
      for (const hidden of [SENTINEL, sha256(live), 'refused version holding', 'Failing row']) expect(reported).not.toContain(hidden);
      expect(await page((await query<{ id: number }>(`SELECT id FROM pages WHERE confluence_id = 'sync-refused'`)).rows[0]!.id))
        .toMatchObject({ version: 3, body_storage: live });
    });

    it('a refusal the application classifies keeps its answer: the AI policy runtime guard still answers 409', async () => {
      const storage = codeStorage('Version zero', SENTINEL);
      const pageId = await seedBodylessVersion('fill-guarded', storage);
      onTestFinished(async () => {
        await query('DROP TRIGGER IF EXISTS restore_test_guard ON page_versions');
        await query('DROP FUNCTION IF EXISTS restore_test_guard()');
      });
      // A stand-in for the guard, which is a trigger on `pages`: the same SQLSTATE and constraint name, raised by
      // the fill itself with a message that quotes the body.
      await query(
        `CREATE FUNCTION restore_test_guard() RETURNS trigger AS $$
         BEGIN
           RAISE EXCEPTION 'guard refused %', NEW.body_html
             USING ERRCODE = '55000', CONSTRAINT = '${AI_POLICY_RUNTIME_GUARD_CONSTRAINT}';
         END;
         $$ LANGUAGE plpgsql`,
      );
      await query(
        `CREATE TRIGGER restore_test_guard BEFORE UPDATE ON page_versions FOR EACH ROW EXECUTE FUNCTION restore_test_guard()`,
      );
      const production = await productionApp();
      const logged = captureLogs();

      const response = await production.restore(pageId, 2, 4);

      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toEqual({
        error: 'ai_policy_enforcement_unavailable',
        reason: 'incompatible_runtime_active',
        message: 'Restrictive AI policies are unavailable while a runtime without AI policy enforcement is active; retire it first.',
        pageIds: [],
      });
      const refusals = logged.filter((line) => line[1] === 'AI policy tightening refused: incompatible runtime active');
      expect(refusals).toEqual([[
        { err: expect.objectContaining({ code: '55000', constraint: AI_POLICY_RUNTIME_GUARD_CONSTRAINT }) },
        'AI policy tightening refused: incompatible runtime active',
      ]]);
      for (const hidden of [SENTINEL, 'guard refused']) expect(productionLogText(logged)).not.toContain(hidden);
    });
  });

  describe('the parser diagnostics of a restore reach no console (review B1)', () => {
    /** JSDOM reports a stylesheet import it cannot resolve with the URL it was given. */
    const importOf = (marker: string): string => `<style>@import "${marker}";</style>`;
    const EVIDENCE_MARKER = 'zz-evidence-marker-2146';
    const STORED_MARKER = 'zz-stored-marker-2146';
    const LIVE_MARKER = 'zz-live-marker-2146';
    const MARKERS = [EVIDENCE_MARKER, STORED_MARKER, LIVE_MARKER];

    /** Everything written to the process console and its two streams from here on. */
    function captureProcessOutput(): string[] {
      const written: string[] = [];
      for (const method of ['error', 'warn', 'log', 'info', 'debug'] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          written.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 4 }))).join(' '));
        });
      }
      for (const stream of [process.stdout, process.stderr]) {
        const write = stream.write.bind(stream);
        vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
          written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
          return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
        }) as typeof stream.write);
      }
      return written;
    }

    it('control: a default JSDOM parse of the same inputs does print the marker', () => {
      const written = captureProcessOutput();
      new JSDOM(`<body>${importOf(EVIDENCE_MARKER)}</body>`, { contentType: 'text/html' });
      expect(written.join('\n')).toContain(EVIDENCE_MARKER);
    });

    it('a restore with evidence, and its replay from the pin: evidence, saved version and pinned storage hold a marker', async () => {
      // The version as Confluence stores it, as it was saved, and the live storage the restore pins.
      const evidence = importOf(EVIDENCE_MARKER) + codeStorage('Version one');
      const saved = importOf(STORED_MARKER) + LEGACY_CODE_HTML;
      const pageId = await seedLegacyHistory('console-restore', {
        v3: evidence, html: saved, v4: importOf(LIVE_MARKER) + codeStorage('Version two'),
      });
      expect(await snapshot(pageId, 3)).toMatchObject({ body_html: saved, source_storage_sha256: sha256(evidence) });
      const written = captureProcessOutput();

      const intentId = await restoreThatDiesOnReadback(pageId, 3, 4);
      // The evidence was read and every stage of the restore parsed its input.
      expect(evidenceReads()).toHaveLength(1);
      expect(confluence.sent('PUT')).toHaveLength(1);
      await expect(recover(intentId)).resolves.toEqual({ intentId, status: 'reconciled_applied' });

      for (const marker of MARKERS) expect(written.join('\n')).not.toContain(marker);
    });

    it('the lazy fill of a body-less target and the restore that follows it', async () => {
      const storage = importOf(EVIDENCE_MARKER) + codeStorage('Version zero');
      const pageId = await seedSyncedPage({
        confluenceId: 'console-fill', version: 4, storage: importOf(LIVE_MARKER) + codeStorage('Version two'), html: LEGACY_CODE_HTML,
      });
      confluence.setVersion('console-fill', 2, { title: 'Runbook', storage });
      await query(`INSERT INTO page_versions (page_id, source, version_number, title) VALUES ($1, 'confluence', 2, 'v2')`, [pageId]);
      const written = captureProcessOutput();

      const response = await restore(pageId, 2, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(await snapshot(pageId, 2)).toMatchObject({ source_storage_sha256: sha256(storage) });
      for (const marker of MARKERS) expect(written.join('\n')).not.toContain(marker);
    });

    it('a version that holds a draw.io diagram, whose publication resolves its preview', async () => {
      const saved = `${importOf(STORED_MARKER)}<div class="confluence-drawio" data-diagram-name="flow"><span>Draw.io preview unavailable: flow</span></div>`;
      const pageId = await seedSyncedPage({ confluenceId: 'console-drawio', version: 4, storage: '<p>Live</p>', html: '<p>Live</p>' });
      await seedSnapshot(pageId, 3, saved, { digestOf: codeStorage('Version one') });
      const written = captureProcessOutput();

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      // What was published still holds the diagram, so its preview was resolved from a parse of that body.
      expect((await page(pageId)).body_html).toContain('confluence-drawio');
      for (const marker of MARKERS) expect(written.join('\n')).not.toContain(marker);
    });

    it('a restore that stays local', async () => {
      const saved = importOf(STORED_MARKER) + LEGACY_CODE_HTML;
      const pageId = await seedLegacyHistory('console-local', { html: saved });
      // The saved version without its text, so the restore derives it.
      await query(`UPDATE page_versions SET body_text = NULL WHERE page_id = $1 AND version_number = 3`, [pageId]);
      await connect(confluence.url, PAT, false);
      const written = captureProcessOutput();

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      for (const marker of MARKERS) expect(written.join('\n')).not.toContain(marker);
    });
  });

  describe('what Confluence answers during a restore is not reported (review B2)', () => {
    /** A code title that only Confluence's storage of the restored version holds: the restore recovers and sends it. */
    const MARKER = SENTINEL;
    const REFUSED = 'Confluence refused the request; what it answered is not shown for this operation.';
    const FAILED = 'Confluence could not process the request; what it answered is not shown for this operation.';
    const quoting = (status: number): HistoryFixtureReply =>
      ({ status, body: { statusCode: status, message: `Unsupported value in macro parameter title: ${MARKER}` } });
    const loginPage: HistoryFixtureReply = { status: 200, body: `<html><body>Sign in to continue: ${MARKER}</body></html>` };

    /** The legacy page whose v3 storage alone holds the marker. */
    const seedMarkedEvidence = (confluenceId: string): Promise<number> => seedLegacyHistory(confluenceId, { v3: codeStorage(MARKER) });

    /** Answer the first request `matches` with `reply`, every later one as the provider would. */
    function answerOnce(matches: (request: HistoryFixtureRequest) => boolean, reply: HistoryFixtureReply): void {
      let answered = false;
      confluence.intercept = (request) => {
        if (answered || !matches(request)) return undefined;
        answered = true;
        return reply;
      };
    }

    /** Every durable field of the page's restore intents. */
    async function intentRecords(pageId: number): Promise<string> {
      const rows = await query(
        `SELECT status, effect, remote_terminal_result, settlement_proof, recovery_history
           FROM page_write_intents WHERE kind = 'page.version_restore' AND page_ids = ARRAY[$1]::integer[]`,
        [pageId],
      );
      return JSON.stringify(rows.rows);
    }

    /** The marker is in nothing the application reported or recorded about the request. */
    async function expectAnswerUnreported(pageId: number, logged: unknown[][], responseBody: string): Promise<void> {
      const errorRecords = await query('SELECT error_type, message, stack, context FROM error_log');
      const reported = [
        productionLogText(logged), JSON.stringify(errorRecords.rows), responseBody, await intentRecords(pageId),
        JSON.stringify(await restoreAudit(pageId) ?? null),
      ].join('\n');
      for (const hidden of [MARKER, 'Unsupported value', 'Sign in to continue']) expect(reported).not.toContain(hidden);
    }

    const isPut = (request: HistoryFixtureRequest): boolean => request.method === 'PUT';
    const isReadAfterPut = (request: HistoryFixtureRequest): boolean => request.method === 'GET' && confluence.sent('PUT').length > 0;

    /** A restore that recovered the marker and died after Confluence accepted it; its writer is proven stopped. */
    async function seedDispatchedRestore(confluenceId: string): Promise<{ pageId: number; intentId: string }> {
      const pageId = await seedMarkedEvidence(confluenceId);
      const intentId = await restoreThatDiesOnReadback(pageId, 3, 4);
      expect(titleOf(confluence.updates()[0]!)).toBe(MARKER);
      await retireWriterOf(intentId);
      return { pageId, intentId };
    }

    describe('at dispatch', () => {
      it.each([
        ['refused with 400', 400, REFUSED],
        ['refused with 409', 409, REFUSED],
        ['failed with 502', 502, FAILED],
      ] as const)('a PUT %s answers its status with a fixed sentence', async (_name, status, sentence) => {
        const pageId = await seedMarkedEvidence('put-refused');
        const production = await productionApp();
        const logged = captureLogs();
        answerOnce(isPut, quoting(status));

        const response = await production.restore(pageId, 3, 4);

        // The PUT carried the recovered title, and Confluence quoted it back.
        expect(titleOf(confluence.updates()[0]!)).toBe(MARKER);
        expect(response.statusCode, response.body).toBe(status);
        expect(response.json()).toMatchObject({ statusCode: status, message: `Confluence API error: HTTP ${status}. ${sentence}` });
        // The log line names the request, its status and the class the evidence read uses.
        expect(logged.filter((line) => line[1] === 'Confluence API error')).toEqual([[
          { statusCode: status, url: `${confluence.url}/rest/api/content/put-refused`, responseClass: 'http_error' },
          'Confluence API error',
        ]]);
        await expectAnswerUnreported(pageId, logged, response.body);
        expect(confluence.sent('PUT')).toHaveLength(1);
        expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['pending']);
        expect(await page(pageId)).toMatchObject({ version: 4, remote_version: 4 });
      });

      it('a PUT failed with 500 is masked, and its error record holds the fixed sentence', async () => {
        const pageId = await seedMarkedEvidence('put-failed');
        const production = await productionApp();
        const logged = captureLogs();
        answerOnce(isPut, quoting(500));

        const response = await production.restore(pageId, 3, 4);

        expect(response.statusCode, response.body).toBe(500);
        expect(response.json()).toMatchObject({ message: 'Internal Server Error', statusCode: 500 });
        const reported = await productionReport(logged, response.body);
        expect(reported.record).toMatchObject({ error_type: 'ConfluenceError', message: `Confluence API error: HTTP 500. ${FAILED}` });
        await expectAnswerUnreported(pageId, logged, response.body);
        expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['pending']);
      });

      it('a PUT answered with a 2xx that is not JSON', async () => {
        const pageId = await seedMarkedEvidence('put-malformed');
        const production = await productionApp();
        const logged = captureLogs();
        answerOnce(isPut, loginPage);

        const response = await production.restore(pageId, 3, 4);

        expect(response.json()).toMatchObject({
          message: 'Confluence API returned non-JSON response (HTTP 200); what it answered is not shown for this operation.',
        });
        expect(logged.filter((line) => line[1] === 'Confluence API returned non-JSON response')).toEqual([[
          { statusCode: 200, url: `${confluence.url}/rest/api/content/put-malformed`, responseClass: 'malformed' },
          'Confluence API returned non-JSON response',
        ]]);
        await expectAnswerUnreported(pageId, logged, response.body);
        expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['pending']);
      });

      it('a PUT that is rate limited is retried, and the retry line holds the fixed sentence', async () => {
        const pageId = await seedMarkedEvidence('put-retried');
        const production = await productionApp();
        const logged = captureLogs();
        answerOnce(isPut, { ...(quoting(429) as { status: number; body: unknown }), headers: { 'retry-after': '0' } });

        const response = await production.restore(pageId, 3, 4);

        expect(response.statusCode, response.body).toBe(200);
        expect(confluence.sent('PUT')).toHaveLength(2);
        expect(logged.filter((line) => line[1] === 'Confluence API transient error, retrying')).toEqual([[
          expect.objectContaining({ attempt: 1, maxAttempts: 3, error: `Confluence API error: HTTP 429. ${REFUSED}` }),
          'Confluence API transient error, retrying',
        ]]);
        await expectAnswerUnreported(pageId, logged, response.body);
        expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['completed']);
      });

      it('the readback of a compact acknowledgment, refused', async () => {
        const pageId = await seedMarkedEvidence('readback-refused');
        const production = await productionApp();
        const logged = captureLogs();
        confluence.compactUpdateReply = true;
        answerOnce(isReadAfterPut, quoting(400));

        const response = await production.restore(pageId, 3, 4);

        expect(response.statusCode, response.body).toBe(400);
        expect(response.json()).toMatchObject({ message: `Confluence API error: HTTP 400. ${REFUSED}` });
        await expectAnswerUnreported(pageId, logged, response.body);
        expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['pending']);
      });

      it('the lazy fill of a body-less target, refused', async () => {
        const pageId = await seedSyncedPage({ confluenceId: 'fill-answered', version: 4, storage: codeStorage('Version two'), html: LEGACY_CODE_HTML });
        confluence.setVersion('fill-answered', 2, { title: 'Runbook', storage: codeStorage(MARKER) });
        await query(`INSERT INTO page_versions (page_id, source, version_number, title) VALUES ($1, 'confluence', 2, 'v2')`, [pageId]);
        const production = await productionApp();
        const logged = captureLogs();
        answerOnce((request) => request.method === 'GET' && request.query.get('expand') === 'body.storage', quoting(400));

        const response = await production.restore(pageId, 2, 4);

        expect(response.statusCode, response.body).toBe(400);
        expect(response.json()).toMatchObject({ message: `Confluence API error: HTTP 400. ${REFUSED}` });
        await expectAnswerUnreported(pageId, logged, response.body);
        expect(await intents(pageId)).toEqual([]);
      });
    });

    describe('in recovery', () => {
      it.each([
        ['refused with 400', quoting(400), 400, `Confluence API error: HTTP 400. ${REFUSED}`],
        ['answered with a 2xx that is not JSON', loginPage, 200,
          'Confluence API returned non-JSON response (HTTP 200); what it answered is not shown for this operation.'],
      ] as const)('an observation %s leaves the intent pending and answers a fixed sentence', async (_name, reply, status, message) => {
        const { pageId, intentId } = await seedDispatchedRestore('observe-refused');
        const production = await productionApp('admin');
        const logged = captureLogs();
        answerOnce((request) => request.method === 'GET', reply);

        const response = await production.reconcile(intentId);

        expect(response.statusCode, response.body).toBe(status);
        expect(response.json()).toMatchObject({ message });
        await expectAnswerUnreported(pageId, logged, response.body);
        expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['pending']);
        expect(await pins(intentId)).toHaveLength(1);
      });

      it('an observation that is rate limited is retried, and the retry line holds the fixed sentence', async () => {
        const { pageId, intentId } = await seedDispatchedRestore('observe-retried');
        const production = await productionApp('admin');
        const logged = captureLogs();
        answerOnce((request) => request.method === 'GET', { ...(quoting(429) as { status: number; body: unknown }), headers: { 'retry-after': '0' } });

        const response = await production.reconcile(intentId);

        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toEqual({ intentId, status: 'reconciled_applied' });
        expect(logged.filter((line) => line[1] === 'Confluence API transient error, retrying')).toEqual([[
          expect.objectContaining({ error: `Confluence API error: HTTP 429. ${REFUSED}` }),
          'Confluence API transient error, retrying',
        ]]);
        await expectAnswerUnreported(pageId, logged, response.body);
      });
    });

    describe('when the driver ends the request before an answer can be read (review C18)', () => {
      // The driver keeps what it could not parse on its error (`data`), and a socket error keeps the socket; both
      // are enumerable, so the production logger writes them under `err`.
      const REPLIES = {
        'bytes that are not HTTP': { raw: `NOT-HTTP ${MARKER}\r\n\r\n` },
        'a body with an invalid chunk': { raw: `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nZZ\r\n${MARKER}\r\n` },
        'a valid head and a body that is cut off': {
          raw: `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"id":"x","title":"${MARKER}`,
        },
        'a 2xx whose JSON is cut off': { status: 200, body: `{"id":"x","title":"${MARKER}` },
      } satisfies Record<string, HistoryFixtureReply>;
      const DRIVER_SENTENCE = (named: string): string =>
        `Confluence request failed without a readable answer (${named}); what the connection reported is not shown for this operation.`;
      const MALFORMED = 'Confluence API returned non-JSON response (HTTP 200); what it answered is not shown for this operation.';
      /**
       * Per reply: the status the application answers, the error it records, and how often a GET is sent (the
       * client retries a dropped connection for a GET and nothing else here). A PUT is always sent once.
       */
      const CASES = [
        ['bytes that are not HTTP', 500, 'HTTPParserError', DRIVER_SENTENCE('HTTPParserError'), 1],
        ['a body with an invalid chunk', 500, 'HTTPParserError', DRIVER_SENTENCE('HTTPParserError'), 1],
        ['a valid head and a body that is cut off', 500, 'SocketError', DRIVER_SENTENCE('SocketError UND_ERR_SOCKET'), 3],
        ['a 2xx whose JSON is cut off', 200, 'ConfluenceError', MALFORMED, 1],
      ] as const;

      /** Answer every request `matches` with `reply`. */
      function answerEvery(matches: (request: HistoryFixtureRequest) => boolean, reply: HistoryFixtureReply): void {
        confluence.intercept = (request) => (matches(request) ? reply : undefined);
      }

      /** Every `err` the production logger wrote, with the members of an aggregate error. */
      function loggedErrors(logged: unknown[][]): Array<Record<string, unknown>> {
        const unfold = (err: Record<string, unknown>): Array<Record<string, unknown>> =>
          [err, ...((err.aggregateErrors as Array<Record<string, unknown>> | undefined) ?? []).flatMap(unfold)];
        return productionLogText(logged).split('\n').filter((line) => line !== '')
          .map((line) => (JSON.parse(line) as { err?: Record<string, unknown> }).err)
          .filter((err) => err !== undefined)
          .flatMap(unfold);
      }

      /** Nothing of the reply was reported, and no logged error has a property beyond its identifiers. */
      async function expectReplyUnreported(
        pageId: number,
        logged: unknown[][],
        response: { statusCode: number; body: string; json(): unknown },
        expected: { status: number; errorType: string; message: string },
      ): Promise<void> {
        expect(response.statusCode, response.body).toBe(expected.status);
        // 500 is masked; the 2xx case keeps the status the application gave it before, with the fixed sentence.
        expect(response.json()).toMatchObject({ message: expected.status === 500 ? 'Internal Server Error' : expected.message });
        // What the production logger wrote under `err`: its identifiers and nothing else.
        const errors = loggedErrors(logged);
        for (const err of errors) {
          for (const property of Object.keys(err)) {
            expect(['type', 'message', 'stack', 'name', 'code', 'statusCode', 'aggregateErrors'], property).toContain(property);
          }
        }
        // The error record is written after the answer; wait for it before reading what was recorded.
        const record = expected.status === 500 ? (await productionReport(logged, response.body)).record : null;
        await expectAnswerUnreported(pageId, logged, response.body);
        expect(errors.map((err) => [err.type, err.message])).toContainEqual([
          expected.errorType === 'ConfluenceError' ? 'ConfluenceError' : 'Error', expected.message,
        ]);
        if (record) expect(record).toMatchObject({ error_type: expected.errorType, message: expected.message });
      }

      it.each(CASES)('the PUT of a restore, answered with %s', async (name, status, errorType, message) => {
        const pageId = await seedMarkedEvidence('put-driver');
        const production = await productionApp();
        const logged = captureLogs();
        answerEvery(isPut, REPLIES[name]);

        const response = await production.restore(pageId, 3, 4);

        expect(titleOf(confluence.updates()[0]!)).toBe(MARKER);
        await expectReplyUnreported(pageId, logged, response, { status, errorType, message });
        // Exactly one PUT whatever the driver reported; its outcome is unknown, so the intent stays pending.
        expect(confluence.sent('PUT')).toHaveLength(1);
        expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['pending']);
        expect(await pins()).toHaveLength(1);
        expect(await page(pageId)).toMatchObject({ version: 4, remote_version: 4 });
      }, 30_000);

      it.each(CASES)('the readback of a compact acknowledgment, answered with %s', async (name, status, errorType, message, reads) => {
        const pageId = await seedMarkedEvidence('readback-driver');
        const production = await productionApp();
        const logged = captureLogs();
        confluence.compactUpdateReply = true;
        answerEvery(isReadAfterPut, REPLIES[name]);

        const response = await production.restore(pageId, 3, 4);

        await expectReplyUnreported(pageId, logged, response, { status, errorType, message });
        expect(confluence.sent('PUT')).toHaveLength(1);
        const afterPut = confluence.requests.slice(confluence.requests.findIndex(isPut) + 1);
        expect(afterPut.map((request) => request.method)).toEqual(Array.from({ length: reads }, () => 'GET'));
        expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['pending']);
        expect(await pins()).toHaveLength(1);
      }, 30_000);

      it.each(CASES)('an observation of a recovery, answered with %s', async (name, status, errorType, message, reads) => {
        const { pageId, intentId } = await seedDispatchedRestore('observe-driver');
        const production = await productionApp('admin');
        const logged = captureLogs();
        const before = confluence.requests.length;
        answerEvery((request) => request.method === 'GET', REPLIES[name]);

        const response = await production.reconcile(intentId);

        await expectReplyUnreported(pageId, logged, response, { status, errorType, message });
        expect(confluence.requests.slice(before).map((request) => request.method)).toEqual(Array.from({ length: reads }, () => 'GET'));
        expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['pending']);
        expect(await pins(intentId)).toHaveLength(1);
      }, 30_000);

      // A complete JSON answer of another shape is not the client's to judge: the caller refuses it with a
      // fixed reason, and nothing of the answer is in that refusal.
      it('a readback of another shape is refused with a fixed reason', async () => {
        const pageId = await seedMarkedEvidence('readback-shape');
        const production = await productionApp();
        const logged = captureLogs();
        confluence.compactUpdateReply = true;
        answerEvery(isReadAfterPut, { status: 200, body: { id: MARKER, title: { unexpected: MARKER }, results: [MARKER] } });

        const response = await production.restore(pageId, 3, 4);

        expect(response.statusCode, response.body).toBe(409);
        expect(response.json()).toMatchObject({ error: 'PageWriteError', reason: 'intent_terminal_evidence_mismatch' });
        await expectAnswerUnreported(pageId, logged, response.body);
        expect(confluence.sent('PUT')).toHaveLength(1);
        expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['pending']);
      });

      it('an observation of another shape is refused with a fixed reason', async () => {
        const { pageId, intentId } = await seedDispatchedRestore('observe-shape');
        const production = await productionApp('admin');
        const logged = captureLogs();
        answerEvery((request) => request.method === 'GET', { status: 200, body: { id: MARKER, version: { number: MARKER } } });

        const response = await production.reconcile(intentId);

        expect(response.statusCode, response.body).toBe(409);
        expect(response.json()).toMatchObject({ error: 'PageWriteError', reason: 'intent_remote_outcome_unknown' });
        await expectAnswerUnreported(pageId, logged, response.body);
        expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['pending']);
        expect(await pins(intentId)).toHaveLength(1);
      });

      it('control: an ordinary page save still logs what the driver kept, with the same status and a single PUT', async () => {
        const pageId = await seedSyncedPage({ confluenceId: 'ordinary-driver', version: 3, storage: codeStorage('Version one'), html: LEGACY_CODE_HTML });
        const production = await productionApp();
        const logged = captureLogs();
        answerEvery(isPut, REPLIES['bytes that are not HTTP']);

        const response = await production.request('PUT', `/api/pages/${pageId}`, { title: 'Runbook', bodyHtml: LEGACY_CODE_HTML, version: 3 });

        expect(response.statusCode, response.body).toBe(500);
        expect(confluence.sent('PUT')).toHaveLength(1);
        expect(loggedErrors(logged)).toContainEqual(expect.objectContaining({
          type: 'HTTPParserError', data: `NOT-HTTP ${MARKER}\r\n\r\n`,
        }));
      });
    });

    describe('a redirect is not followed: a restore stays with the destination that was checked (review C20)', () => {
      /** In `Location` and in the body of every redirect below. */
      const REDIRECT = 'REDIRECT-2146-marker';
      const CASES = ([301, 302, 303, 307, 308] as const).flatMap((status) =>
        (['another origin', 'another path of the same origin'] as const).map((target) => [status, target] as const));
      const SENTENCE = (status: number): string =>
        `Confluence API error: HTTP ${status}. Confluence answered with a redirect, which is not followed for this operation; `
        + 'where it points is not shown.';

      /** A's 3xx answer for `confluenceId`: to the same resource on B, or to another resource of its own. */
      function redirect(status: number, target: typeof CASES[number][1], confluenceId: string): HistoryFixtureReply {
        const path = `/rest/api/content/${target === 'another origin' ? confluenceId : 'elsewhere'}?from=${REDIRECT}`;
        return {
          status,
          body: `<html><a href="${path}">${REDIRECT}</a></html>`,
          headers: { location: `${target === 'another origin' ? other.url : ''}${path}` },
        };
      }

      /** Neither B nor the other path of A received a request. */
      function expectNoSecondReceiver(): void {
        expect(other.requests).toEqual([]);
        expect(confluence.requests.filter((request) => request.path.includes('elsewhere'))).toEqual([]);
      }

      /** Nothing of the redirect was reported or recorded: not its marker, not where it points. */
      async function expectRedirectUnreported(pageId: number, logged: unknown[][], responseBody: string): Promise<void> {
        const errorRecords = await query('SELECT error_type, message, stack, context FROM error_log');
        const reported = [
          productionLogText(logged), JSON.stringify(errorRecords.rows), responseBody, await intentRecords(pageId),
          JSON.stringify(await restoreAudit(pageId) ?? null),
        ].join('\n');
        for (const hidden of [REDIRECT, other.url, `:${other.port}`, 'elsewhere', 'href']) expect(reported).not.toContain(hidden);
      }

      /** The request failed with the ordinary 500; the log line and the error record name the status only. */
      async function expectRedirectRefused(
        pageId: number,
        logged: unknown[][],
        response: { statusCode: number; body: string; json(): unknown },
        status: number,
        confluenceId: string,
      ): Promise<void> {
        expect(response.statusCode, response.body).toBe(500);
        expect(response.json()).toMatchObject({ message: 'Internal Server Error', statusCode: 500 });
        const reported = await productionReport(logged, response.body);
        expect(reported.record).toMatchObject({ error_type: 'ConfluenceRedirectError', message: SENTENCE(status) });
        expect(logged.filter((line) => line[1] === 'Confluence API error')).toEqual([[
          {
            statusCode: status, responseClass: 'redirect',
            url: expect.stringMatching(new RegExp(`^${confluence.url}/rest/api/content/${confluenceId}(\\?|$)`)),
          },
          'Confluence API error',
        ]]);
        expect(logged.filter((line) => line[1] === 'Confluence API transient error, retrying')).toEqual([]);
        await expectRedirectUnreported(pageId, logged, response.body);
        expectNoSecondReceiver();
      }

      const pendingIntent = async (pageId: number): Promise<string> => {
        const all = await intents(pageId);
        expect(all.map((intent) => intent.status)).toEqual(['pending']);
        return all[0]!.id;
      };

      describe('an address that redirects every request is refused before anything is reserved', () => {
        const REFUSAL = 'The Confluence address stored for this connection answers with a redirect. Version restores do not '
          + 'follow redirects. No update was sent and the live page was not changed. The connection must be set to the '
          + 'final Confluence address; ask an administrator if you cannot change it.';

        /** The three targets a restore can be asked for, by what it asks Confluence first. */
        const SNAPSHOTS = {
          'a snapshot with a digest': {
            first: 'evidence', version: 3, requests: [['GET', 'body.storage,version'], ['PUT', null]],
            seed: (id: string) => seedMarkedEvidence(id),
          },
          'a snapshot without a digest': {
            first: 'probe', version: 3, requests: [['GET', null], ['PUT', null]],
            seed: async (id: string) => {
              const pageId = await seedSyncedPage({ confluenceId: id, version: 4, storage: codeStorage('Version two'), html: LEGACY_CODE_HTML });
              confluence.setVersion(id, 3, { title: 'Runbook', storage: codeStorage('Version one') });
              await seedSnapshot(pageId, 3, LEGACY_CODE_HTML);
              return pageId;
            },
          },
          'a snapshot without a body': {
            // The fill stores the digest of what it converted, so the evidence read follows it; no probe is needed.
            first: 'lazy_fill', version: 2, requests: [['GET', 'body.storage'], ['GET', 'body.storage,version'], ['PUT', null]],
            seed: async (id: string) => {
              const pageId = await seedSyncedPage({ confluenceId: id, version: 4, storage: codeStorage('Version two'), html: LEGACY_CODE_HTML });
              confluence.setVersion(id, 2, { title: 'Runbook', storage: codeStorage('Version zero') });
              await query(`INSERT INTO page_versions (page_id, source, version_number, title) VALUES ($1, 'confluence', 2, 'v2')`, [pageId]);
              return pageId;
            },
          },
        } as const;

        const history = async (pageId: number) => (await query(
          `SELECT source, version_number, title, body_html, body_text, source_storage_sha256
             FROM page_versions WHERE page_id = $1 ORDER BY source, version_number`,
          [pageId],
        )).rows;
        /** The requests A received: the method and the expansion that tells its reads apart. */
        const requestsToA = (): Array<[string, string | null]> =>
          confluence.requests.map((request) => [request.method, request.query.get('expand')]);

        describe.each(Object.entries(SNAPSHOTS))('%s', (_kind, target) => {
          it.each(CASES)('answered %i to %s: refused with one request, and the same restore succeeds once A answers itself', async (status, where) => {
            const pageId = await target.seed('redirecting');
            const before = { page: await page(pageId), history: await history(pageId), reservations: _localIntentEntriesForTest() };
            const production = await productionApp();
            const logged = captureLogs();
            confluence.intercept = () => redirect(status, where, 'redirecting');

            const response = await production.restore(pageId, target.version, 4);

            expect(response.statusCode, response.body).toBe(409);
            expect(response.json()).toMatchObject({ message: REFUSAL, statusCode: 409 });
            // One request, the first this restore makes, to A; nothing to B or to the other path.
            expect(requestsToA()).toEqual([target.requests[0]]);
            expectNoSecondReceiver();
            // Nothing was reserved or sent, and nothing changed.
            expect(_localIntentEntriesForTest()).toEqual(before.reservations);
            expect((await query('SELECT id FROM page_write_intents')).rows).toEqual([]);
            expect(await pins()).toEqual([]);
            expect(confluence.sent('PUT')).toEqual([]);
            expect(await page(pageId)).toEqual(before.page);
            expect(await history(pageId)).toEqual(before.history);
            expect(await restoreAudit(pageId)).toBeUndefined();
            // The operator's line names the request and the class; nothing of the redirect is anywhere.
            expect(logged.filter((line) => String(line[1]).startsWith('Version restore refused'))).toEqual([[
              { pageId, request: target.first, responseClass: 'redirect' },
              'Version restore refused: the Confluence address answers with a redirect',
            ]]);
            expect((await query('SELECT id FROM error_log')).rows).toEqual([]);
            await expectRedirectUnreported(pageId, logged, response.body);

            // The same restore, once the address answers for itself.
            confluence.intercept = null;
            const again = await production.restore(pageId, target.version, 4);
            expect(again.statusCode, again.body).toBe(200);
            expect(again.json()).toMatchObject({ pushedToConfluence: true, restoredFrom: target.version });
            expect(confluence.sent('PUT')).toHaveLength(1);
            expect(await page(pageId)).toMatchObject({ version: 5, remote_version: 5 });
            expectNoSecondReceiver();
          });

          it('control: an address that does not redirect receives these requests and no other', async () => {
            const pageId = await target.seed('answering');

            const response = await restore(pageId, target.version, 'confluence', 4);

            expect(response.statusCode, response.body).toBe(200);
            expect(requestsToA()).toEqual(target.requests);
            // The probe, where there is one, asks for the resource the PUT goes to and nothing more.
            const probes = confluence.sent('GET').filter((request) => request.query.toString() === '');
            expect(probes.map((request) => request.path)).toEqual(target.first === 'probe' ? ['/rest/api/content/answering'] : []);
          });
        });

        it('a redirect on the probe alone is enough: the PUT is never sent', async () => {
          const pageId = await SNAPSHOTS['a snapshot without a digest'].seed('probe-only');
          const production = await productionApp();
          confluence.intercept = (request) => (request.method === 'GET' ? redirect(302, 'another origin', 'probe-only') : undefined);

          const response = await production.restore(pageId, 3, 4);

          expect(response.statusCode, response.body).toBe(409);
          expect(confluence.requests.map((request) => request.method)).toEqual(['GET']);
          expect(await intents(pageId)).toEqual([]);
          expectNoSecondReceiver();
        });

        it('an evidence read that is refused for another reason still sends the version as saved', async () => {
          const pageId = await seedMarkedEvidence('evidence-forbidden');
          confluence.intercept = (request) => (isEvidenceRead(request) ? { status: 403, body: { message: 'forbidden' } } : undefined);

          const response = await restore(pageId, 3, 'confluence', 4);

          expect(response.statusCode, response.body).toBe(200);
          expect(response.json().carrierWarning).toEqual({ status: 'unverified', reason: 'evidence_unavailable', details: [] });
          // The read was answered, so the address does not redirect: no probe follows it.
          expect(requestsToA()).toEqual([['GET', 'body.storage,version'], ['PUT', null]]);
        });
      });

      it.each(CASES)('the PUT answered %i to %s is no receipt: one PUT, to A only, and the intent stays pending', async (status, target) => {
        const pageId = await seedMarkedEvidence('redirected-put');
        const production = await productionApp();
        const logged = captureLogs();
        confluence.intercept = (request) => (isPut(request) ? redirect(status, target, 'redirected-put') : undefined);

        const response = await production.restore(pageId, 3, 4);

        expect(titleOf(confluence.updates()[0]!)).toBe(MARKER);
        await expectRedirectRefused(pageId, logged, response, status, 'redirected-put');
        expect(confluence.sent('PUT')).toHaveLength(1);
        const intentId = await pendingIntent(pageId);
        expect(await pins(intentId)).toHaveLength(1);
        expect(await page(pageId)).toMatchObject({ version: 4, remote_version: 4 });

        // Recovery against A as it is: A did not apply the PUT, so nothing is published and nothing is sent again.
        confluence.intercept = null;
        await expect(recover(intentId)).rejects.toMatchObject({ reason: 'intent_remote_outcome_unknown' });
        expect(confluence.sent('PUT')).toHaveLength(1);
        await pendingIntent(pageId);
        expect(await page(pageId)).toMatchObject({ version: 4, remote_version: 4 });
        expectNoSecondReceiver();
      });

      it.each(CASES)('a PUT that A applied and then answered %i to %s is recovered once, from A', async (status, target) => {
        const pageId = await seedMarkedEvidence('applied-redirected');
        const production = await productionApp();
        const logged = captureLogs();
        confluence.intercept = (request) => {
          if (!isPut(request)) return undefined;
          const sent = request.json as { title: string; body: { storage: { value: string } } };
          confluence.setVersion('applied-redirected', 5, { title: sent.title, storage: sent.body.storage.value });
          return redirect(status, target, 'applied-redirected');
        };

        const response = await production.restore(pageId, 3, 4);

        // Not reported as published: the redirect is not the acknowledgment of the update.
        await expectRedirectRefused(pageId, logged, response, status, 'applied-redirected');
        const intentId = await pendingIntent(pageId);
        expect(await page(pageId)).toMatchObject({ version: 4, remote_version: 4 });

        confluence.intercept = null;
        await expect(recover(intentId)).resolves.toEqual({ intentId, status: 'reconciled_applied' });
        expect(confluence.sent('PUT')).toHaveLength(1);
        expect(await page(pageId)).toMatchObject({ version: 5, remote_version: 5 });
        expect(titleOf((await page(pageId)).body_storage!)).toBe(MARKER);
        expect(await pins(intentId)).toEqual([]);
        expectNoSecondReceiver();
      });

      it.each(CASES)('the readback answered %i to %s is no observation: nothing is published until a recovery reads A', async (status, target) => {
        const pageId = await seedMarkedEvidence('redirected-readback');
        const production = await productionApp();
        const logged = captureLogs();
        confluence.compactUpdateReply = true;
        confluence.intercept = (request) => (isReadAfterPut(request) ? redirect(status, target, 'redirected-readback') : undefined);

        const response = await production.restore(pageId, 3, 4);

        await expectRedirectRefused(pageId, logged, response, status, 'redirected-readback');
        // One PUT, then one read: the redirect is neither retried nor followed.
        const afterPut = confluence.requests.slice(confluence.requests.findIndex(isPut) + 1);
        expect(afterPut.map((request) => request.method)).toEqual(['GET']);
        const intentId = await pendingIntent(pageId);
        expect(await pins(intentId)).toHaveLength(1);
        expect(await page(pageId)).toMatchObject({ version: 4, remote_version: 4 });

        confluence.intercept = null;
        await expect(recover(intentId)).resolves.toEqual({ intentId, status: 'reconciled_applied' });
        expect(confluence.sent('PUT')).toHaveLength(1);
        expect(await page(pageId)).toMatchObject({ version: 5, remote_version: 5 });
        expectNoSecondReceiver();
      });

      it.each(CASES)('an observation of a recovery answered %i to %s settles nothing; the next recovery publishes once', async (status, target) => {
        const { pageId, intentId } = await seedDispatchedRestore('redirected-observation');
        const production = await productionApp('admin');
        const logged = captureLogs();
        const before = confluence.requests.length;
        confluence.intercept = (request) => (request.method === 'GET' ? redirect(status, target, 'redirected-observation') : undefined);

        const response = await production.reconcile(intentId);

        await expectRedirectRefused(pageId, logged, response, status, 'redirected-observation');
        expect(confluence.requests.slice(before).map((request) => request.method)).toEqual(['GET']);
        await pendingIntent(pageId);
        expect(await pins(intentId)).toHaveLength(1);
        expect(await page(pageId)).toMatchObject({ version: 4, remote_version: 4 });

        confluence.intercept = null;
        const recovered = await production.reconcile(intentId);
        expect(recovered.statusCode, recovered.body).toBe(200);
        expect(recovered.json()).toEqual({ intentId, status: 'reconciled_applied' });
        expect(confluence.sent('PUT')).toHaveLength(1);
        expect(await page(pageId)).toMatchObject({ version: 5, remote_version: 5 });
        expectNoSecondReceiver();
      });

      it('control: an ordinary page save still follows the redirect, and B receives the PUT with its body', async () => {
        const pageId = await seedSyncedPage({ confluenceId: 'ordinary-redirect', version: 3, storage: codeStorage('Version one'), html: LEGACY_CODE_HTML });
        const production = await productionApp();
        confluence.intercept = (request) => (isPut(request) ? redirect(307, 'another origin', 'ordinary-redirect') : undefined);

        await production.request('PUT', `/api/pages/${pageId}`, { title: 'Runbook', bodyHtml: LEGACY_CODE_HTML, version: 3 });

        expect(confluence.sent('PUT')).toHaveLength(1);
        expect(other.sent('PUT')).toHaveLength(1);
        expect(other.sent('PUT')[0]!.json).toEqual(confluence.sent('PUT')[0]!.json);
        expect(other.sent('PUT')[0]!.query.get('from')).toBe(REDIRECT);
      });
    });

    it('control: an ordinary page save keeps the diagnostics it has', async () => {
      const pageId = await seedSyncedPage({ confluenceId: 'ordinary-save', version: 3, storage: codeStorage('Version one'), html: LEGACY_CODE_HTML });
      const production = await productionApp();
      const logged = captureLogs();
      answerOnce(isPut, { status: 400, body: { statusCode: 400, message: 'Title is too long: CONTROL-ANSWER' } });

      const response = await production.request('PUT', `/api/pages/${pageId}`, { title: 'Runbook', bodyHtml: LEGACY_CODE_HTML, version: 3 });

      expect(response.statusCode, response.body).toBe(400);
      expect(response.json()).toMatchObject({ message: 'Confluence API error: HTTP 400: Title is too long: CONTROL-ANSWER' });
      expect(logged.filter((line) => line[1] === 'Confluence API error')).toEqual([[
        {
          statusCode: 400, url: `${confluence.url}/rest/api/content/ordinary-save`,
          body: JSON.stringify({ statusCode: 400, message: 'Title is too long: CONTROL-ANSWER' }),
        },
        'Confluence API error',
      ]]);
    });
  });

  describe('the destination the evidence was read from', () => {
    it('refuses to send when the actor’s connection changed after the evidence was read: nothing reaches either server', async () => {
      const pageId = await seedLegacyHistory('rebind-before-put');
      other.setVersion('rebind-before-put', 4, { title: 'Runbook', storage: codeStorage('Version two') });
      const before = await page(pageId);
      const held = gate(confluence, isEvidenceRead);

      const pendingResponse = restore(pageId, 3, 'confluence', 4);
      await held.arrived;
      await connect(other.url);
      held.release();
      const response = await pendingResponse;

      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toMatchObject({ reason: 'confluence_connection_changed' });
      expect(confluence.sent('PUT')).toEqual([]);
      expect(other.requests).toEqual([]);
      expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['cancelled']);
      expect(await pins()).toEqual([]);
      expect(await page(pageId)).toEqual(before);
    });

    it('keeps working across a rotated token and another spelling of the same URL', async () => {
      const pageId = await seedLegacyHistory('respelled');
      const held = gate(confluence, isEvidenceRead);

      const pendingResponse = restore(pageId, 3, 'confluence', 4);
      await held.arrived;
      await connect(`${confluence.url}/`, 'rotated-pat');
      held.release();
      const response = await pendingResponse;

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).not.toHaveProperty('carrierWarning');
      expect(titleOf(confluence.updates()[0]!)).toBe('Version one');
      expect(confluence.sent('PUT')[0]!.authorization).toBe('Bearer rotated-pat');
    });

    it('does not read back from, or recover against, another server; the original one settles the restore', async () => {
      const pageId = await seedLegacyHistory('rebind-after-put');
      // The other server holds the same page id, and at the accepted version another body.
      for (const version of [4, 5]) other.setVersion('rebind-after-put', version, { title: 'Runbook', storage: '<p>Someone else’s page</p>' });
      confluence.compactUpdateReply = true;
      confluence.intercept = async (request) => {
        if (request.method === 'PUT') await connect(other.url);
      };

      const response = await restore(pageId, 3, 'confluence', 4);

      // The readback must go through a connection to the evidence's destination.
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toMatchObject({ reason: 'confluence_connection_changed' });
      const [intent] = await intents(pageId);
      expect(intent!.status).toBe('pending');
      confluence.intercept = null;

      const beforeRecovery = { page: await page(pageId), pins: await pins() };
      await expect(recover(intent!.id)).rejects.toMatchObject({ statusCode: 409, reason: 'intent_restore_destination_changed' });
      expect(other.requests).toEqual([]);
      expect((await intents(pageId))[0]!.status).toBe('pending');
      expect({ page: await page(pageId), pins: await pins() }).toEqual(beforeRecovery);
      expect(beforeRecovery.pins).toHaveLength(1);

      await connect(confluence.url);
      await expect(reconcilePageWriteIntent(intent!.id, { actorId: adminId, reason: 'Recover against the original destination' }))
        .resolves.toEqual({ intentId: intent!.id, status: 'reconciled_applied' });
      expect(confluence.sent('PUT')).toHaveLength(1);
      expect(titleOf((await page(pageId)).body_storage!)).toBe('Version one');
      expect(await pins()).toEqual([]);
      expect(other.requests).toEqual([]);
    });

    it('binds the route requests actually take: one stored URL behind another Docker host is another destination', async () => {
      const stored = `http://localhost:${confluence.port}`;
      vi.stubEnv('CONFLUENCE_DOCKER_HOST', '127.0.0.1');
      await connect(stored);
      const pageId = await seedLegacyHistory('docker-host');
      const intentId = await restoreThatDiesOnReadback(pageId, 3, 4);
      const requestsBefore = confluence.requests.length;

      vi.stubEnv('CONFLUENCE_DOCKER_HOST', '127.0.0.2');
      // A refusal of the destination, not a transport error against the other host.
      await expect(recover(intentId)).rejects.toMatchObject({ statusCode: 409, reason: 'intent_restore_destination_changed' });
      expect(confluence.requests).toHaveLength(requestsBefore);
      expect((await intents(pageId))[0]!.status).toBe('pending');

      vi.stubEnv('CONFLUENCE_DOCKER_HOST', '127.0.0.1');
      await expect(reconcilePageWriteIntent(intentId, { actorId: adminId, reason: 'Recover through the original route' }))
        .resolves.toEqual({ intentId, status: 'reconciled_applied' });
      expect(confluence.sent('PUT')).toHaveLength(1);
    });

    it('a connection URL without an identity reads no evidence and restores the version as saved', async () => {
      const pageId = await seedLegacyHistory('query-url');
      await connect(`${confluence.url}?tenant=one`);
      // Such a base sends every request to `/` with the REST path inside the query; answer the update as Confluence would.
      confluence.intercept = (request) => {
        if (request.method !== 'PUT') return undefined;
        const update = request.json as { title: string; version: { number: number }; body: { storage: { value: string } } };
        return { status: 200, body: confluence.pageJson('query-url', update.version.number, { title: update.title, storage: update.body.storage.value }) };
      };

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().carrierWarning).toEqual({ status: 'unverified', reason: 'evidence_unavailable', details: [] });
      // No evidence read; the one GET is the redirect probe, which this base also sends to `/`.
      expect(evidenceReads()).toEqual([]);
      expect(confluence.requests.filter((request) => request.method === 'GET').map((request) => request.path)).toEqual(['/']);
      expect((await restoreAudit(pageId))!.carriers).toEqual({ evidence: 'no_destination', recovered: {}, unrecovered: {} });
      const sent = confluence.requests.filter((request) => request.method === 'PUT').map((request) => request.json as { body: { storage: { value: string } } });
      expect(sent).toHaveLength(1);
      expect(titleOf(sent[0]!.body.storage.value)).toBeNull();
    });
  });

  describe('replay of a dispatched restore', () => {
    it('publishes from the pinned inputs after upstream moved past the accepted version: one PUT, the reserved bytes', async () => {
      const pageId = await seedLegacyHistory('replay-upstream-moved');
      const intentId = await restoreThatDiesOnReadback(pageId, 3, 4);
      const [sent] = confluence.updates();
      expect(titleOf(sent!)).toBe('Version one');
      expect(await pins(intentId)).toHaveLength(1);
      // Someone edits the page upstream before the recovery runs; the accepted version is history now.
      confluence.setVersion('replay-upstream-moved', 6, { title: 'Runbook', storage: '<p>Edited upstream afterwards</p>' });

      await expect(recover(intentId)).resolves.toEqual({ intentId, status: 'reconciled_applied' });

      expect(confluence.sent('PUT')).toHaveLength(1);
      expect(await page(pageId)).toMatchObject({ body_storage: sent, version: 5, remote_version: 5 });
      expect(await pins()).toEqual([]);
      // The row the restore superseded is history with the digest of the storage it stood beside.
      expect(await snapshot(pageId, 4)).toMatchObject({ source_storage_sha256: sha256(codeStorage('Version two')) });
    });

    it('never publishes over a live page that changed since: the claim is refused and intent, page, history and pin stay', async () => {
      const pageId = await seedLegacyHistory('replay-live-changed');
      const intentId = await restoreThatDiesOnReadback(pageId, 3, 4);
      // A real local body change; the database moves the content revision itself.
      await query(`UPDATE pages SET body_html = '<p>Edited locally afterwards</p>', body_storage = '<p>Edited locally afterwards</p>' WHERE id = $1`, [pageId]);
      const before = {
        page: await page(pageId), pins: await pins(),
        history: (await query('SELECT * FROM page_versions WHERE page_id = $1 ORDER BY id', [pageId])).rows,
      };

      await expect(recover(intentId)).rejects.toMatchObject({ statusCode: 409, reason: 'stale_content_revision' });

      expect((await intents(pageId))[0]!.status).toBe('pending');
      expect({
        page: await page(pageId), pins: await pins(),
        history: (await query('SELECT * FROM page_versions WHERE page_id = $1 ORDER BY id', [pageId])).rows,
      }).toEqual(before);
      expect(before.pins).toHaveLength(1);
      expect(confluence.sent('PUT')).toHaveLength(1);
    });

    it('stops before publication when the pinned evidence is gone: the recovered bytes cannot be reproduced', async () => {
      const pageId = await seedLegacyHistory('replay-pin-gone');
      const intentId = await restoreThatDiesOnReadback(pageId, 3, 4);
      await query('DELETE FROM page_restore_recovery_inputs WHERE intent_id = $1', [intentId]);
      const before = await page(pageId);
      const requestsBefore = confluence.requests.length;

      await expect(recover(intentId)).rejects.toMatchObject({ statusCode: 409, reason: 'intent_restore_evidence_unavailable' });

      // Refused before any provider observation.
      expect(confluence.requests).toHaveLength(requestsBefore);
      expect((await intents(pageId))[0]!.status).toBe('pending');
      expect(await page(pageId)).toEqual(before);
    });
  });

  describe('age retention and a restore of the same page (#2118)', () => {
    beforeEach(() => {
      vi.spyOn(enterpriseLoader, 'getEnterpriseLoadState').mockReturnValue('community');
      vi.stubEnv('RETENTION_PAGE_VERSIONS_DAYS', '90');
      vi.stubEnv('RETENTION_VERSIONS_MAX', '50');
    });

    const age = (pageId: number) => query(
      `UPDATE page_versions SET synced_at = NOW() - INTERVAL '200 days', edited_at = NULL WHERE page_id = $1`,
      [pageId],
    );

    it('reservation first: the sweep skips the page, history and pin stay, and the replay reproduces the digest', async () => {
      const pageId = await seedLegacyHistory('retention-after');
      await age(pageId);
      const intentId = await restoreThatDiesOnReadback(pageId, 3, 4);
      const history = (await query('SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id', [pageId])).rows;

      await runPageVersionsRetention();

      expect((await query('SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id', [pageId])).rows).toEqual(history);
      expect(await pins(intentId)).toHaveLength(1);
      await expect(recover(intentId)).resolves.toEqual({ intentId, status: 'reconciled_applied' });
      expect(confluence.sent('PUT')).toHaveLength(1);
      expect(titleOf((await page(pageId)).body_storage!)).toBe('Version one');
    });

    it('sweep first: the restore that had read its target is refused before dispatch', async () => {
      const pageId = await seedLegacyHistory('retention-before');
      await age(pageId);
      const before = await page(pageId);
      // The restore has read the snapshot and waits for its evidence; the sweep runs on its own connection.
      const held = gate(confluence, isEvidenceRead);
      const pendingResponse = restore(pageId, 3, 'confluence', 4);
      await held.arrived;
      await runPageVersionsRetention();
      expect(await snapshot(pageId, 3)).toBeUndefined();
      held.release();
      const response = await pendingResponse;

      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toMatchObject({ reason: 'restore_target_changed' });
      expect(confluence.sent('PUT')).toEqual([]);
      expect((await intents(pageId)).map((intent) => intent.status)).toEqual(['cancelled']);
      expect(await pins()).toEqual([]);
      expect(await page(pageId)).toEqual(before);
    });
  });

  describe('a restore that stays local contacts nothing (#1623)', () => {
    async function seedBodylessTarget(confluenceId: string): Promise<number> {
      const pageId = await seedSyncedPage({ confluenceId, version: 4, storage: codeStorage('Version two'), html: LEGACY_CODE_HTML });
      confluence.setVersion(confluenceId, 2, { title: 'Runbook', storage: codeStorage('Version zero') });
      await query(
        `INSERT INTO page_versions (page_id, source, version_number, title) VALUES ($1, 'confluence', 2, 'v2')`,
        [pageId],
      );
      return pageId;
    }

    it('a request that decided to stay local does not fill history or read evidence when the integration is switched on meanwhile', async () => {
      const controlId = await seedBodylessTarget('stays-local-control');
      const pageId = await seedBodylessTarget('stays-local');
      await connect(confluence.url, PAT, false);
      // The ordinary answer of a local restore whose target has no body.
      const control = await restore(controlId, 2, 'confluence', 4);
      expect(control.statusCode).toBe(500);
      const before = await page(pageId);

      // The integration is switched on right after this request decided its mode.
      hooks.beforeCollabRoomCheck = async () => {
        hooks.beforeCollabRoomCheck = null;
        await connect(confluence.url, PAT, true);
      };
      const response = await restore(pageId, 2, 'confluence', 4);

      expect(response.statusCode).toBe(control.statusCode);
      expect(response.json().error).toBe(control.json().error.replace(String(controlId), String(pageId)));
      expect(response.json()).not.toHaveProperty('carrierWarning');
      expect(confluence.requests).toEqual([]);
      expect(await snapshot(pageId, 2)).toEqual({ body_html: null, source_storage_sha256: null, title: 'v2' });
      expect(await page(pageId)).toEqual(before);
      expect(await intents(pageId)).toEqual([]);
    });

    it('with the integration on, a body-less target is still filled, with the digest of the storage it was filled from', async () => {
      const pageId = await seedBodylessTarget('lazy-fill');

      const response = await restore(pageId, 2, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ pushedToConfluence: true });
      expect(response.json()).not.toHaveProperty('carrierWarning');
      const filled = await snapshot(pageId, 2);
      expect(filled).toMatchObject({ source_storage_sha256: sha256(codeStorage('Version zero')) });
      expect(filled!.body_html).toContain('data-title="Version zero"');
      expect(confluence.sent('GET').map((request) => request.query.get('expand'))).toEqual(['body.storage', 'body.storage,version']);
      expect(titleOf(confluence.updates()[0]!)).toBe('Version zero');
    });

    it('a Confluence page restored with the integration off sends nothing and answers no warning', async () => {
      const pageId = await seedLegacyHistory('integration-off');
      await connect(confluence.url, PAT, false);

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({
        id: pageId, title: 'Runbook', version: 5, restoredFrom: 3, source: 'confluence', pushedToConfluence: false,
      });
      expect(confluence.requests).toEqual([]);
      expect(await pins()).toEqual([]);
      expect((await restoreAudit(pageId))).not.toHaveProperty('carriers');
      // The row it superseded was the page's Confluence version: stored with the digest of its storage.
      expect(await snapshot(pageId, 4)).toMatchObject({ source_storage_sha256: sha256(codeStorage('Version two')) });
    });
  });

  describe('the digest is written by the writer that stores the pair', () => {
    it('a draft publication whose storage the provider transformed: the version restores as a PUT of it would', async () => {
      const transformed = codeStorage('Added upstream');
      const pageId = await seedSyncedPage({ confluenceId: 'draft-publish', version: 3, storage: '<p>Live</p>', html: '<p>Live</p>' });
      await query(
        `UPDATE pages SET draft_body_html = $2, draft_body_text = 'Intro class A {}', draft_updated_at = NOW(), draft_updated_by = $3
          WHERE id = $1`,
        [pageId, LEGACY_CODE_HTML, actorId],
      );
      // Confluence stores the published body its own way: the answer holds a title the draft did not send.
      confluence.intercept = (request) => {
        if (request.method !== 'PUT') return undefined;
        confluence.setVersion('draft-publish', 4, { title: 'Runbook', storage: transformed });
        return { status: 200, body: confluence.pageJson('draft-publish', 4, { title: 'Runbook', storage: transformed }) };
      };
      const published = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });
      expect(published.statusCode, published.body).toBe(200);
      confluence.intercept = null;
      // The publication snapshots the row it replaces, and keeps the draft's HTML beside the confirmed storage.
      expect(await snapshot(pageId, 3)).toMatchObject({ body_html: '<p>Live</p>', source_storage_sha256: sha256('<p>Live</p>') });
      expect(await page(pageId)).toMatchObject({ body_html: LEGACY_CODE_HTML, body_storage: transformed, version: 4, remote_version: 4 });

      await syncJump('draft-publish', 5, codeStorage('Version five'));
      expect(await snapshot(pageId, 4)).toMatchObject({ body_html: LEGACY_CODE_HTML, source_storage_sha256: sha256(transformed) });
      const twinId = await seedSyncedPage({ confluenceId: 'draft-publish-twin', version: 4, storage: transformed, html: LEGACY_CODE_HTML });
      const put = await app.inject({
        method: 'PUT', url: `/api/pages/${twinId}`, payload: { title: 'Runbook', bodyHtml: LEGACY_CODE_HTML, version: 4 },
      });
      expect(put.statusCode, put.body).toBe(200);
      const [twinStorage] = confluence.updates();
      confluence.requests.length = 0;

      const response = await restore(pageId, 4, 'confluence', 5);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).not.toHaveProperty('carrierWarning');
      expect(confluence.updates()).toEqual([twinStorage]);
      expect(titleOf(twinStorage!)).toBe('Added upstream');
    });
  });

  describe('HTML a room wrote beside storage it did not write (review r3 B3-3)', () => {
    // In both sequences the row ends as a pair a PUT would trust (storage, no local modification, no
    // collaborative document) whose HTML is not the conversion of that storage, and the sync jump stores it
    // with the digest of the storage. Only the comparison of the whole version keeps the restore from
    // attaching Confluence's details to HTML they were never written for.

    it('a room of an older lineage persists, a move to local is compensated, the sync snapshots the row: restored as saved', async () => {
      const pageId = await seedSyncedPage({ confluenceId: 'room-then-rollback', version: 3, storage: codeStorage('Version one'), html: LEGACY_CODE_HTML });
      // The document of a room opened before carriers were seeded into rooms: the legacy HTML as it stood.
      const lineage = htmlToYDoc(LEGACY_CODE_HTML);
      await query(
        'INSERT INTO page_collaborative_docs (page_id, doc_state, state_vector) VALUES ($1, $2, $3)',
        [pageId, Buffer.from(Y.encodeStateAsUpdate(lineage)), Buffer.from(Y.encodeStateVector(lineage))],
      );
      lineage.destroy();
      await roomEditsAndPersists(pageId, 'Edited in the room. ');
      const roomHtml = (await page(pageId)).body_html;
      expect(roomHtml).toContain('Edited in the room. Intro');
      expect(roomHtml).not.toContain('data-title');
      expect(await hasCollabDoc(pageId)).toBe(true);

      // The administrator moves the page to local; Confluence refuses the delete and still holds the page,
      // so the move is compensated. The compensation restores the row and removes the collaborative document.
      await query(`INSERT INTO spaces (space_key, space_name, source, created_by, last_synced) VALUES ('LOCAL', 'LOCAL', 'local', $1, NOW())`, [adminId]);
      await query(
        `INSERT INTO user_settings (user_id, confluence_url, confluence_pat, confluence_enabled) VALUES ($1, $2, $3, TRUE)`,
        [adminId, confluence.url, encryptPat(PAT)],
      );
      confluence.intercept = (request) => (request.method === 'DELETE' ? { status: 500, body: { message: 'delete refused' } } : undefined);
      const moved = await relocateApp.inject({
        method: 'POST',
        url: `/api/pages/${pageId}/relocate`,
        payload: {
          target: 'local', spaceKey: 'LOCAL', visibility: 'shared', acknowledgeAccessChange: true,
          confirmDeleteConfluencePage: { confluenceId: 'room-then-rollback', spaceKey: SPACE },
        },
      });
      expect(moved.statusCode, moved.body).toBe(500);
      confluence.intercept = null;
      expect(await hasCollabDoc(pageId)).toBe(false);
      expect(await page(pageId)).toMatchObject({ body_html: roomHtml, body_storage: codeStorage('Version one'), version: 3, remote_version: 3 });
      expect((await query('SELECT source, local_modified_at FROM pages WHERE id = $1', [pageId])).rows)
        .toEqual([{ source: 'confluence', local_modified_at: null }]);

      await syncJump('room-then-rollback', 4, codeStorage('Version two'));
      // The digest is real: the row was such a pair when the sync replaced it.
      expect(await snapshot(pageId, 3)).toMatchObject({ body_html: roomHtml, source_storage_sha256: sha256(codeStorage('Version one')) });

      const response = await restore(pageId, 3, 'confluence', 4);

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().carrierWarning).toEqual({ status: 'unverified', reason: 'provenance_mismatch', details: [] });
      expect(evidenceReads()).toHaveLength(1);
      const [sent] = confluence.updates();
      expect(titleOf(sent!)).toBeNull();
      expect(sent).toContain('Edited in the room. Intro');
      expect(sent).toBe(asSavedStorage(roomHtml, { body_storage: codeStorage('Version two'), body_html: (await snapshot(pageId, 4))!.body_html! }));
      expect((await intents(pageId))[0]!.effect.derivationFeatures).toEqual(AS_SAVED);
    });

    it('a room persists between a PUT’s publication and its invalidation, the sync snapshots the row: restored as saved', async () => {
      const pageId = await seedSyncedPage({ confluenceId: 'room-during-put', version: 3, storage: codeStorage('Version one'), html: LEGACY_CODE_HTML });
      // The PUT has published; before its own invalidation runs, a room opens on the published row, edits and persists.
      hooks.beforeDetachedInvalidation = async (publishedId) => {
        hooks.beforeDetachedInvalidation = null;
        await roomEditsAndPersists(publishedId, 'Edited in the room. ');
        expect(await hasCollabDoc(publishedId)).toBe(true);
      };
      const put = await app.inject({
        method: 'PUT', url: `/api/pages/${pageId}`, payload: { title: 'Runbook', bodyHtml: LEGACY_CODE_HTML, version: 3 },
      });
      expect(put.statusCode, put.body).toBe(200);
      expect(hooks.beforeDetachedInvalidation).toBeNull();
      const published = confluence.version('room-during-put', 4)!.storage;
      expect(titleOf(published)).toBe('Version one');
      const roomHtml = (await page(pageId)).body_html;
      expect(roomHtml).toContain('Edited in the room. Intro');
      expect(await hasCollabDoc(pageId)).toBe(false);
      expect(await page(pageId)).toMatchObject({ body_storage: published, version: 4, remote_version: 4 });

      await syncJump('room-during-put', 5, codeStorage('Version five'));
      expect(await snapshot(pageId, 4)).toMatchObject({ body_html: roomHtml, source_storage_sha256: sha256(published) });

      const response = await restore(pageId, 4, 'confluence', 5);

      // The room's HTML is not the conversion of the storage the PUT published: nothing is attached to it.
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().carrierWarning).toEqual({ status: 'unverified', reason: 'provenance_mismatch', details: [] });
      const sent = confluence.updates().at(-1)!;
      expect(sent).toContain('Edited in the room. Intro');
      expect(sent).toBe(asSavedStorage(roomHtml, { body_storage: codeStorage('Version five'), body_html: (await snapshot(pageId, 5))!.body_html! }));
      expect((await intents(pageId))[0]!.effect.derivationFeatures).toEqual(AS_SAVED);
      expect((await restoreAudit(pageId))!.carriers).toEqual({ evidence: 'ok', outcome: 'target_unexplained', recovered: {}, unrecovered: {} });
    });
  });
});
