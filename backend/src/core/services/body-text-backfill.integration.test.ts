/**
 * #1965 body_text backfill against real PostgreSQL (design r12 §10).
 *
 * Every race runs through the job's hooks with barriers; nothing sleeps.
 * Untouched columns are asserted by full-row comparison. Test names carry
 * the acceptance bullet (AC1–AC11, numbered as in the issue body) or the
 * maintainer decision (D1–D13) they prove.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type * as ChildProcessModule from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import { BodyTextBackfillPagesResponseSchema, type BodyTextBackfillStatus } from '@compendiq/contracts';
import pg, { type PoolClient } from 'pg';
import { createClient, type RedisClientType } from 'redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type TestContext } from 'vitest';
import {
  insertTestRuntime,
  isDbAvailable,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
} from '../../test-db-helper.js';
import { isRedisAvailable } from '../../test-redis-helper.js';
import {
  BODY_TEXT_BACKFILL_FAILED_ATTEMPTS_LOCK_ID,
  BODY_TEXT_BACKFILL_WITNESS_LOCK_KEY,
  PAGE_HIERARCHY_LOCK_ID,
  PAGE_LIFECYCLE_LOCK_KEY,
} from '../db/advisory-locks.js';
import { closePool, getPool, query } from '../db/postgres.js';
import { logger } from '../utils/logger.js';
import { missingBackfillWitnesses } from './body-text-backfill-witness.js';
import {
  BODY_TEXT_BACKFILL_STATE_KEY,
  armBodyTextBackfill,
  formatBodyTextBackfillSummary,
  processBodyTextBackfillJob,
  readBodyTextBackfillPages,
  readBodyTextBackfillStatus,
  runBodyTextBackfill,
  startBodyTextBackfillWorker,
  stopBodyTextBackfill,
  stopBodyTextBackfillWorker,
  type BodyTextBackfillHooks,
  type BodyTextBackfillLimits,
  type BodyTextBackfillOptions,
  type BodyTextBackfillPassOptions,
  type BodyTextBackfillState,
  type BodyTextBackfillSummary,
} from './body-text-backfill.js';
import type * as JobModule from './body-text-backfill.js';
import { assignTaskIds, hasOnlyUncarriedTasks, htmlToText } from './content-converter.js';
import { runRetentionCleanup } from './data-retention-service.js';
import { PAGE_WRITER_ENFORCEMENT_VERSION, setPageBaselineReadinessProvider } from './page-baseline-governance.js';
import {
  freezePage,
  previewPageBaseline,
  setPageBaselineCreationEnabled,
  unfreezePage,
} from './page-baseline-service.js';
import {
  completePageWriteIntent,
  reconcilePageWriteIntent,
  reservePageWriteIntent,
  runPageWriteIntentEffect,
} from './page-write-admission.js';
import { setRedisClient } from './redis-cache.js';
import { fillVersionBody, snapshotLocalVersionBeforeOverwrite, upsertVersionMetadata } from './version-snapshot.js';
import { encryptPat } from '../utils/crypto.js';
import { confluencePagePutDigest, registerConfluencePagePutIntentReconcilers } from '../../domains/confluence/services/page-put-intent-reconciler.js';
import { recordConfluenceVersionObservation } from '../../domains/confluence/services/sync-service.js';
import { restoreVersion } from '../../domains/knowledge/services/version-tracker.js';
import { buildKnowledgeTestApp } from '../../routes/knowledge/pages.test-helpers.js';
import { searchRoutes } from '../../routes/knowledge/search.js';
import authPlugin, { generateAccessToken } from '../plugins/auth.js';
import { adminBodyTextBackfillRoutes } from '../../routes/foundation/admin-body-text-backfill.js';

const dbAvailable = await isDbAvailable();
const redisAvailable = dbAvailable && await isRedisAvailable();

// ─── Parser process seams (#2117) ────────────────────────────────────────────

/** Runs synchronously with every `spawn` of the job, after the real spawn returned. */
const spawned = vi.hoisted(() => ({ hook: null as ((child: ChildProcess) => void) | null }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>();
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);
      spawned.hook?.(child);
      return child;
    }) as typeof actual.spawn,
  };
});

const backendDir = fileURLToPath(new URL('../../..', import.meta.url));
const realParserUrl = new URL('./body-text-backfill-parser.ts', import.meta.url).href;
const temporaryDirs: string[] = [];

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A fake parser entry: a plain ES module in a directory of its own (started without tsx). */
function fakeEntry(source: string): URL {
  const dir = mkdtempSync(join(tmpdir(), 'bt-parser-'));
  temporaryDirs.push(dir);
  const file = join(dir, 'entry.mjs');
  writeFileSync(file, source);
  return pathToFileURL(file);
}

interface InterceptingEntry {
  url: URL;
  /** The `take` messages for row texts the parser processes received, in order. */
  takes(): string[];
  /** True once the entry called `flag(name)`. */
  flagged(name: string): boolean;
  /** What `mode()` returns inside the entry from now on. */
  setMode(mode: string): void;
}

/**
 * A parser entry that is the real parser module behind two interceptors,
 * which `body` may replace: `incoming(message)` returns false to swallow a
 * message from the job; `outgoing(message)` returns the message to send, or
 * null to swallow it (its send then never completes, so the parser stalls
 * there). `request` counts the pairs, takes, parts and ends of the request in
 * work. The parser process resolves `tsx` from the entry's own directory, so
 * the entry lives below the backend's `node_modules`.
 */
function interceptingEntry(body: string): InterceptingEntry {
  const base = join(backendDir, 'node_modules', '.cache', 'body-text-backfill-tests');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'entry-'));
  temporaryDirs.push(dir);
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dir, 'mode'), '');
  writeFileSync(join(dir, 'takes'), '');
  writeFileSync(join(dir, 'entry.ts'), `
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    const DIR = ${JSON.stringify(dir)};
    const flag = (name: string) => writeFileSync(DIR + '/flag-' + name, '1');
    const mode = () => readFileSync(DIR + '/mode', 'utf8');
    const request = { pairs: 0, takes: 0, parts: 0, ends: 0 };
    let incoming = (_message: any): boolean => true;
    let outgoing = (message: any): any => message;
    ${body}
    const on = process.on.bind(process);
    (process as any).on = (event: string, listener: (...args: any[]) => void) => on(event, event !== 'message'
      ? listener
      : (message: any) => {
        if (message.type === 'classify') Object.assign(request, { pairs: message.pairs.length, takes: 0, parts: 0, ends: 0 });
        if (message.type === 'take') {
          request.takes += 1;
          if (message.key !== 'canary') appendFileSync(DIR + '/takes', message.key + '\\n');
        }
        if (incoming(message)) listener(message);
      });
    const send = process.send!.bind(process) as (...args: any[]) => boolean;
    (process as any).send = (message: any, ...rest: any[]) => {
      const out = outgoing(message);
      if (message.type === 'part') request.parts += 1;
      if (message.type === 'end') request.ends += 1;
      return out === null ? true : send(out, ...rest);
    };
    void flag; void mode;
    await import(${JSON.stringify(realParserUrl)});
  `);
  return {
    url: pathToFileURL(join(dir, 'entry.ts')),
    takes: () => readFileSync(join(dir, 'takes'), 'utf8').split('\n').filter((key) => key !== ''),
    flagged: (name) => existsSync(join(dir, `flag-${name}`)),
    setMode: (mode) => { writeFileSync(join(dir, 'mode'), mode); },
  };
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

/** A pre-#1735 pair: html shows `&lt;word&gt;`, stored text was decoded twice to `<word>`. */
function preFix(word = 'br', prefix = 'Use'): { html: string; text: string; fixed: string } {
  return {
    html: `<p>${prefix} &amp;lt;${word}&amp;gt; here</p>`,
    text: `${prefix} <${word}> here`,
    fixed: `${prefix} &lt;${word}&gt; here`,
  };
}

let sequence = 0;
async function insertUser(role: 'user' | 'admin' = 'user'): Promise<string> {
  sequence += 1;
  const suffix = `${sequence}-${randomUUID().slice(0, 8)}`;
  const result = await query<{ id: string }>(
    `INSERT INTO users (username, email, password_hash, role, display_name)
     VALUES ($1, $2, 'x', $3, $1) RETURNING id`,
    [`backfill-${suffix}`, `backfill-${suffix}@test.invalid`, role],
  );
  return result.rows[0]!.id;
}

interface PageSeed {
  title?: string;
  html?: string | null;
  text?: string | null;
  draftHtml?: string | null;
  draftText?: string | null;
  source?: 'standalone' | 'confluence';
  version?: number;
  remoteVersion?: number | null;
  localModifiedBy?: string | null;
  localModifiedAt?: Date | null;
  deletedAt?: Date | null;
  createdBy?: string | null;
  spaceKey?: string | null;
  visibility?: 'shared' | 'private';
}

async function insertPage(seed: PageSeed = {}): Promise<number> {
  const source = seed.source ?? 'standalone';
  const result = await query<{ id: number }>(
    `INSERT INTO pages
       (title, body_html, body_storage, body_text, draft_body_html, draft_body_text, source, version,
        remote_version, confluence_id, local_modified_by, local_modified_at, deleted_at, created_by_user_id,
        visibility, space_key, embedding_dirty, embedding_status, labels, inherit_perms)
     VALUES ($1, $2, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $15, $14, FALSE, 'not_embedded',
             ARRAY['keep'], TRUE)
     RETURNING id`,
    [
      seed.title ?? 'Neutral title', seed.html === undefined ? preFix().html : seed.html,
      seed.text === undefined ? preFix().text : seed.text, seed.draftHtml ?? null, seed.draftText ?? null, source,
      seed.version ?? 7, seed.remoteVersion ?? null, source === 'confluence' ? `c-${randomUUID()}` : null,
      seed.localModifiedBy ?? null, seed.localModifiedAt ?? null, seed.deletedAt ?? null, seed.createdBy ?? null,
      seed.spaceKey ?? null, seed.visibility ?? 'shared',
    ],
  );
  return result.rows[0]!.id;
}

interface VersionSeed {
  source?: 'local' | 'confluence';
  version: number;
  title?: string;
  html: string | null;
  text: string | null;
  id?: string;
}

async function insertVersion(pageId: number, seed: VersionSeed): Promise<string> {
  const result = await query<{ id: string }>(
    `INSERT INTO page_versions (id, page_id, source, version_number, title, body_html, body_text)
     VALUES (COALESCE($7::uuid, gen_random_uuid()), $1, $2, $3, $4, $5, $6) RETURNING id::text AS id`,
    [pageId, seed.source ?? 'local', seed.version, seed.title ?? `Snapshot ${seed.version}`, seed.html, seed.text,
      seed.id ?? null],
  );
  return result.rows[0]!.id;
}

async function pageRow(pageId: number): Promise<Record<string, unknown>> {
  return (await query('SELECT * FROM pages WHERE id = $1', [pageId])).rows[0]!;
}

async function versionRow(id: string): Promise<Record<string, unknown> | undefined> {
  return (await query('SELECT * FROM page_versions WHERE id = $1', [id])).rows[0];
}

async function versionRows(pageId: number): Promise<Record<string, unknown>[]> {
  return (await query('SELECT * FROM page_versions WHERE page_id = $1 ORDER BY id', [pageId])).rows;
}

/** Every stored whole-page outcome (#2115): page, reason and pass. */
async function outcomeRows(): Promise<Record<string, unknown>[]> {
  return (await query('SELECT page_id, reason, pass FROM body_text_backfill_page_outcomes ORDER BY page_id')).rows;
}

/** Full-row comparison: every column except `changed` is byte-identical. */
function expectUnchangedExcept(before: Record<string, unknown>, after: Record<string, unknown>, changed: string[]): void {
  const strip = (row: Record<string, unknown>) => Object.fromEntries(
    Object.entries(row).filter(([key]) => !changed.includes(key)),
  );
  expect(strip(after)).toEqual(strip(before));
}

async function state(): Promise<BodyTextBackfillState> {
  const row = (await query<{ setting_value: string }>(
    'SELECT setting_value FROM admin_settings WHERE setting_key = $1', [BODY_TEXT_BACKFILL_STATE_KEY],
  )).rows[0];
  return JSON.parse(row!.setting_value) as BodyTextBackfillState;
}

/** Rewrite the state row as an earlier (or crashed) run would have left it. */
async function patchState(patch: Partial<BodyTextBackfillState>, updatedAgo = '0 seconds'): Promise<void> {
  const current = await state();
  await query(
    `UPDATE admin_settings SET setting_value = $2, updated_at = NOW() - $3::interval WHERE setting_key = $1`,
    [BODY_TEXT_BACKFILL_STATE_KEY, JSON.stringify({ ...current, ...patch }), updatedAgo],
  );
}

async function dbNow(): Promise<number> {
  return (await query<{ now: Date }>('SELECT NOW() AS now')).rows[0]!.now.getTime();
}

const run = (options: BodyTextBackfillOptions = {}): Promise<BodyTextBackfillSummary> => runBodyTextBackfill(options);

// Vitest abandons the callback on timeout. Join the whole sequence (including
// its SQL cleanup), not just the invocation that happened to be in flight.
function multiPass(body: (signal: AbortSignal) => Promise<void>) {
  return ({ signal, onTestFinished }: TestContext) => {
    const work = body(signal);
    onTestFinished(async () => {
      if (!signal.aborted) return;
      await stopBodyTextBackfill();
      await Promise.allSettled([work]);
    });
    return work;
  };
}

// A failed assertion can enter a replica's finally before Vitest runs any
// cleanup hooks. Open the barriers before waiting for either backend to stop.
const pauseReleases = new Set<() => void>();
function releasePauses(): void {
  for (const release of pauseReleases) release();
  pauseReleases.clear();
}

/** Resolves when the job reached a hook; the job then waits until `release`. */
function pause<A extends unknown[]>(): { reached: Promise<void>; release: () => void; hook: (...args: A) => Promise<void> } {
  let reachedResolve!: () => void;
  let releaseResolve!: () => void;
  const reached = new Promise<void>((resolve) => { reachedResolve = resolve; });
  const released = new Promise<void>((resolve) => { releaseResolve = resolve; });
  pauseReleases.add(releaseResolve);
  let used = false;
  return {
    reached,
    release: releaseResolve,
    hook: async () => {
      if (used) return;
      used = true;
      reachedResolve();
      await released;
    },
  };
}

/** True once some other backend waits on a lock held elsewhere (pg_blocking_pids). */
async function expectBlockedBackend(match: string): Promise<void> {
  await expect.poll(async () => (await query<{ waiting: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND query LIKE $1 AND cardinality(pg_blocking_pids(pid)) > 0
     ) AS waiting`, [match],
  )).rows[0]!.waiting, { timeout: 15_000, interval: 20 }).toBe(true);
}

async function withClient<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    return await operation(client);
  } finally {
    client.release();
  }
}

/**
 * A transaction on its own connection, outside the pool, so pool swaps
 * (the COMMIT-dropping proxy) never wait for it.
 */
async function withHeldClient(): Promise<{ client: pg.Client; done: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: process.env.POSTGRES_URL });
  await client.connect();
  await client.query('BEGIN');
  return {
    client,
    done: async () => {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    },
  };
}

/** A published baseline row (status `published`) for `pageId`, optionally linking a snapshot. */
async function insertBaseline(pageId: number, actorId: string, versionSnapshotId: string | null): Promise<string> {
  const baselineId = randomUUID();
  const preparation = await reservePageWriteIntent({
    pageIds: [pageId], kind: 'baseline.prepare', actorId, effect: { effectClass: 'local', baselineId },
  });
  await runPageWriteIntentEffect(preparation, { kind: 'local' }, async () => undefined);
  await completePageWriteIntent(preparation, async () => undefined);
  const revision = (await query<{ c: string; l: string }>(
    'SELECT content_revision::text AS c, lifecycle_revision::text AS l FROM pages WHERE id = $1', [pageId],
  )).rows[0]!;
  await query(
    `INSERT INTO page_baselines
       (id, page_id, original_page_id, page_identity, version, content_revision,
        lifecycle_revision, manifest_digest, manifest, manifest_bytes, title,
        labels, attachments, total_bytes, reserved_bytes, status,
        prepared_by_user_id, prepared_by_name, published_by_user_id,
        published_by_name, published_at, provenance, freeze_reason, preparation_intent_id, version_snapshot_id)
     VALUES ($1, $2, $2, '[]'::jsonb, 1, $3::bigint, $4::bigint,
             $5, '[]'::jsonb, $6, 'Baseline', '{}', '[]'::jsonb, 0, 0,
             'published', $7, 'Test actor', $7, 'Test actor', NOW(),
             'manual_assertion', 'Test freeze reason', $8, $9)`,
    [baselineId, pageId, revision.c, revision.l, 'a'.repeat(64), Buffer.from('[]'), actorId, preparation.id,
      versionSnapshotId],
  );
  return baselineId;
}

/** Freeze fixture: a published baseline plus the frozen page columns. */
async function freezeFixture(pageId: number, actorId: string): Promise<void> {
  const baselineId = await insertBaseline(pageId, actorId, null);
  await query(
    `UPDATE pages
        SET baseline_id = $2, frozen_version = version, frozen_at = NOW(),
            frozen_by_user_id = $3, frozen_by_name = 'Test actor',
            freeze_reason = 'Test freeze reason', freeze_provenance = 'manual_assertion',
            freeze_reported_signatories = '[]'::jsonb
      WHERE id = $1`,
    [pageId, baselineId, actorId],
  );
}

/** An administrator with the Confluence integration off and baseline creation enabled. */
async function freezingAdmin(): Promise<string> {
  const admin = await insertUser('admin');
  await query('INSERT INTO user_settings (user_id, confluence_enabled) VALUES ($1, FALSE)', [admin]);
  await setPageBaselineCreationEnabled(admin, true);
  return admin;
}

/** The real freeze: preview, then publish (lifecycle_revision + 1, local snapshot link). */
async function realFreeze(pageId: number, actorId: string): Promise<{ baselineId: string; lifecycleRevision: string }> {
  const prepared = await previewPageBaseline(pageId, actorId);
  const frozen = await freezePage({
    pageId, actorId, reason: 'Freeze the reviewed page for the backfill test',
    expectedContentRevision: prepared.contentRevision, expectedManifestDigest: prepared.manifestDigest,
  });
  return { baselineId: frozen.baselineId!, lifecycleRevision: frozen.lifecycleRevision };
}

async function realThaw(pageId: number, actorId: string, frozen: { baselineId: string; lifecycleRevision: string }): Promise<void> {
  await unfreezePage(pageId, actorId, {
    reason: 'Thaw the page again for the backfill test',
    expectedBaselineId: frozen.baselineId, expectedLifecycleRevision: frozen.lifecycleRevision,
  });
}

/** A pending external write intent covering `pageId` (the page is `busy`). */
async function pendingIntent(pageId: number, kind = 'page.relocate'): Promise<string> {
  const runtimeId = await insertTestRuntime();
  const revision = (await query<{ c: string; l: string }>(
    'SELECT content_revision::text AS c, lifecycle_revision::text AS l FROM pages WHERE id = $1', [pageId],
  )).rows[0]!;
  const result = await query<{ id: string }>(
    `INSERT INTO page_write_intents (runtime_id, kind, page_ids, revisions, recovery_mode, effect)
     VALUES ($1, $2, ARRAY[$3]::integer[], $4::jsonb, $6, $5::jsonb) RETURNING id`,
    [runtimeId, kind, pageId, JSON.stringify({ [pageId]: { contentRevision: revision.c, lifecycleRevision: revision.l } }),
      JSON.stringify(kind === 'page.version_restore'
        ? { effectClass: 'remote', pageId, confluenceId: 'c-restore', expectedRemoteVersion: '7',
          intendedStateDigest: 'a'.repeat(64), targetVersion: 2 }
        : { effectClass: 'remote', pageId }),
      kind === 'page.version_restore' ? 'remote_conditional' : 'remote_terminal_only'],
  );
  return result.rows[0]!.id;
}

async function settleIntent(intentId: string): Promise<void> {
  await query('DELETE FROM page_relocation_preparations WHERE intent_id = $1', [intentId]);
  await query(
    `UPDATE page_write_intents SET status = 'cancelled', settled_at = NOW(),
            settlement_reason = 'test_settled', settlement_proof = '{"assertion":"no_remote_io_began"}'::jsonb
      WHERE id = $1`,
    [intentId],
  );
}

/**
 * Drop the real PostgreSQL acknowledgment of the next COMMIT once `arm()` was
 * called (`acknowledgment`: the server committed, the client never hears of
 * it), or the COMMIT itself before it reaches the server (`request`: the
 * session ends without committing). The client sees the same thing in both:
 * its connection ends while its COMMIT is outstanding.
 */
async function withLostCommitAcknowledgment(
  operation: (arm: () => void) => Promise<void>,
  cut: 'acknowledgment' | 'request' = 'acknowledgment',
): Promise<{ dropped: () => boolean }> {
  const originalUrl = process.env.POSTGRES_URL!;
  const upstreamUrl = new URL(originalUrl);
  const sockets = new Set<Socket>();
  let armed = false;
  let dropped = false;
  const proxy = createServer((downstream) => {
    const upstream = createConnection({ host: upstreamUrl.hostname, port: Number(upstreamUrl.port || 5432) });
    sockets.add(downstream);
    sockets.add(upstream);
    if (cut === 'acknowledgment') {
      downstream.pipe(upstream);
    } else {
      downstream.on('data', (chunk: Buffer) => {
        // A simple-query message: 'Q', its length, the statement.
        if (armed && !dropped && chunk[0] === 0x51 && chunk.subarray(5).toString() === 'COMMIT\0') {
          dropped = true;
          downstream.destroy();
          upstream.destroy();
          return;
        }
        upstream.write(chunk);
      });
    }
    let buffered: Buffer = Buffer.alloc(0);
    upstream.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 5) {
        const size = 1 + buffered.readUInt32BE(1);
        if (buffered.length < size) break;
        const message = buffered.subarray(0, size);
        buffered = buffered.subarray(size);
        // CommandComplete proves PostgreSQL committed; the client never sees it.
        if (armed && !dropped && message[0] === 0x43 && message.subarray(5).toString() === 'COMMIT\0') {
          dropped = true;
          downstream.destroy();
          upstream.destroy();
          return;
        }
        downstream.write(message);
      }
    });
    downstream.on('error', () => upstream.destroy());
    upstream.on('error', () => downstream.destroy());
    downstream.on('close', () => { sockets.delete(downstream); upstream.destroy(); });
    upstream.on('close', () => { sockets.delete(upstream); downstream.destroy(); });
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  const proxyUrl = new URL(originalUrl);
  proxyUrl.hostname = '127.0.0.1';
  proxyUrl.port = String((proxy.address() as AddressInfo).port);
  try {
    await closePool();
    process.env.POSTGRES_URL = proxyUrl.toString();
    await operation(() => { armed = true; });
  } finally {
    await closePool();
    process.env.POSTGRES_URL = originalUrl;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => { proxy.close((error) => error ? reject(error) : resolve()); });
  }
  return { dropped: () => dropped };
}

/**
 * Routes the pool through a proxy that withholds everything PostgreSQL
 * answers on a connection from the moment that connection sends a statement
 * containing `match`: the statement runs, and its answer does not arrive
 * until `release` (if the client still has the connection by then); neither
 * does the end of the session, should PostgreSQL end it (`transaction_timeout`).
 * To the client this is an unanswered database operation that no server-side
 * limit ends. `abandoned` counts the withheld connections the client closed
 * itself before any release.
 */
async function withWithheldAnswer(
  match: string,
  operation: (held: { withheld: Promise<void>; count: () => number; abandoned: () => number; release: () => void }) => Promise<void>,
): Promise<void> {
  const originalUrl = process.env.POSTGRES_URL!;
  const upstreamUrl = new URL(originalUrl);
  const sockets = new Set<Socket>();
  const releases = new Set<() => void>();
  const first = Promise.withResolvers<void>();
  let count = 0;
  let abandoned = 0;
  let released = false;
  const proxy = createServer((downstream) => {
    const upstream = createConnection({ host: upstreamUrl.hostname, port: Number(upstreamUrl.port || 5432) });
    sockets.add(downstream);
    sockets.add(upstream);
    let withheld: Buffer[] | null = null;
    let upstreamClosed = false;
    const release = (): void => {
      const chunks = withheld;
      withheld = null;
      releases.delete(release);
      if (chunks && !downstream.destroyed) for (const chunk of chunks) downstream.write(chunk);
      if (upstreamClosed) downstream.destroy();
    };
    downstream.on('data', (chunk: Buffer) => {
      if (!released && withheld === null && chunk.includes(match)) {
        withheld = [];
        count += 1;
        releases.add(release);
      }
      upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      if (withheld) {
        withheld.push(chunk);
        first.resolve();
      } else downstream.write(chunk);
    });
    downstream.on('error', () => upstream.destroy());
    upstream.on('error', () => { if (!withheld) downstream.destroy(); });
    downstream.on('close', () => {
      if (withheld) abandoned += 1;
      sockets.delete(downstream);
      upstream.destroy();
    });
    upstream.on('close', () => {
      sockets.delete(upstream);
      upstreamClosed = true;
      if (!withheld) downstream.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  const proxyUrl = new URL(originalUrl);
  proxyUrl.hostname = '127.0.0.1';
  proxyUrl.port = String((proxy.address() as AddressInfo).port);
  const release = (): void => {
    released = true;
    for (const one of [...releases]) one();
  };
  try {
    await closePool();
    process.env.POSTGRES_URL = proxyUrl.toString();
    await operation({ withheld: first.promise, count: () => count, abandoned: () => abandoned, release });
  } finally {
    release();
    await closePool();
    process.env.POSTGRES_URL = originalUrl;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => { proxy.close((error) => error ? reject(error) : resolve()); });
  }
}

/** Fresh module instances: a second replica with its own process state and pool. */
async function replica(): Promise<{
  run: typeof runBodyTextBackfill; close: () => Promise<void>;
  job: typeof JobModule;
  quiesce?: () => Promise<void>;
}> {
  vi.resetModules();
  const job = await import('./body-text-backfill.js');
  const pg = await import('../db/postgres.js');
  const admission = await import('./page-write-admission.js');
  vi.resetModules();
  return {
    run: job.runBodyTextBackfill,
    job,
    close: async () => {
      releasePauses();
      await job.stopBodyTextBackfill();
      await pg.closePool();
    },
    quiesce: async () => {
      const admin = await insertUser('admin');
      await admission.quiescePageWriterRuntime({ actorId: admin, reason: 'Quiesce the replica before its next checkout' });
    },
  };
}

const counts = (summary: BodyTextBackfillSummary) => summary.counts;

describe.skipIf(!dbAvailable)('body_text backfill (#1965) — real PostgreSQL', () => {
  let attachmentsDir: string;
  let redis: RedisClientType | null = null;

  beforeAll(async () => {
    await setupTestDb();
    attachmentsDir = await mkdtemp(join(tmpdir(), 'body-text-backfill-'));
    vi.stubEnv('ATTACHMENTS_DIR', attachmentsDir);
    if (redisAvailable) {
      redis = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } });
      await redis.connect();
      setRedisClient(redis);
    }
    setPageBaselineReadinessProvider(async () => ({ ready: true, blockers: [] }));
  });

  beforeEach(async ({ signal, onTestFinished }) => {
    signal.addEventListener('abort', releasePauses, { once: true });
    onTestFinished(async () => {
      signal.removeEventListener('abort', releasePauses);
      releasePauses();
      await stopBodyTextBackfill();
      spawned.hook = null;
      vi.restoreAllMocks();
      for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });
    await stopBodyTextBackfill();
    await truncateAllTables();
    armBodyTextBackfill();
  });

  afterAll(async () => {
    setPageBaselineReadinessProvider(null);
    if (redis?.isOpen) await redis.quit();
    vi.unstubAllEnvs();
    await rm(attachmentsDir, { recursive: true, force: true });
    await teardownTestDb();
  });

  // ─── 1. Repair ────────────────────────────────────────────────────────────

  describe('1. repair', () => {
    async function seedSentinels(pageId: number): Promise<void> {
      await query(
        `UPDATE pages SET summary_ai_operation_id = gen_random_uuid(), summary_ai_attempt = 3,
                          quality_ai_operation_id = gen_random_uuid(), quality_ai_attempt = 2
          WHERE id = $1`,
        [pageId],
      );
      await query(
        `INSERT INTO embedding_ai_operations (page_id, content_revision, image_revision)
         SELECT id, content_revision, image_analysis_revision FROM pages WHERE id = $1`,
        [pageId],
      );
      await query('DELETE FROM deterministic_relationship_dirty');
    }

    async function consequences(pageId: number) {
      const page = (await query<{
        content_revision: string; summary_ai_operation_id: string | null; summary_ai_attempt: number;
        quality_ai_operation_id: string | null; quality_ai_attempt: number; tsv_br: boolean;
      }>(
        `SELECT content_revision::text, summary_ai_operation_id, summary_ai_attempt, quality_ai_operation_id,
                quality_ai_attempt, tsv @@ to_tsquery('simple', 'br') AS tsv_br
           FROM pages WHERE id = $1`, [pageId],
      )).rows[0]!;
      const embeddingOperation = (await query('SELECT 1 FROM embedding_ai_operations WHERE page_id = $1', [pageId])).rows.length;
      const relationshipDirty = (await query('SELECT 1 FROM deterministic_relationship_dirty WHERE page_id = $1', [pageId])).rows.length;
      return { ...page, embeddingOperation, relationshipDirty };
    }

    it('AC1/AC5: corrects published body_text with content_revision +1, tsv rebuilt, relationship-dirty, summary/quality/embedding operation resets; untouched columns unchanged', async () => {
      const pair = preFix();
      const pageId = await insertPage({ html: pair.html, text: pair.text });
      await seedSentinels(pageId);
      const before = await pageRow(pageId);
      expect((await consequences(pageId)).tsv_br).toBe(true);

      const summary = await run();

      expect(summary.outcome).toBe('done');
      const after = await pageRow(pageId);
      expect(after.body_text).toBe(pair.fixed);
      expect(after.tsv).not.toEqual(before.tsv);
      const effect = await consequences(pageId);
      expect(Number(effect.content_revision)).toBe(Number(before.content_revision) + 1);
      expect(effect.tsv_br).toBe(true);
      expect(effect.relationshipDirty).toBe(1);
      expect(effect.summary_ai_operation_id).toBeNull();
      expect(effect.summary_ai_attempt).toBe(0);
      expect(effect.quality_ai_operation_id).toBeNull();
      expect(effect.quality_ai_attempt).toBe(0);
      expect(effect.embeddingOperation).toBe(0);
      expectUnchangedExcept(before, after, [
        'body_text', 'content_revision', 'tsv', 'summary_ai_operation_id', 'summary_ai_attempt',
        'quality_ai_operation_id', 'quality_ai_attempt',
      ]);
      expect(after.local_modified_at).toBeNull();
      expect(counts(summary).repaired).toBe(1);
    });

    it('AC1/§9: corrects a draft only — one statement, content_revision +1, operation resets; tsv, relationship marker and local_modified_at untouched', async () => {
      const pair = preFix('em');
      const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain', draftHtml: pair.html, draftText: pair.text });
      await seedSentinels(pageId);
      const before = await pageRow(pageId);
      const statements: string[] = [];
      await run({ hooks: { onStatement: (info) => { statements.push(info.kind); } } });
      const after = await pageRow(pageId);
      expect(after.draft_body_text).toBe(pair.fixed);
      const effect = await consequences(pageId);
      expect(Number(effect.content_revision)).toBe(Number(before.content_revision) + 1);
      expect(effect.relationshipDirty).toBe(0);
      expect(effect.summary_ai_operation_id).toBeNull();
      expect(effect.quality_ai_operation_id).toBeNull();
      expect(effect.embeddingOperation).toBe(0);
      expect(statements.filter((kind) => kind === 'write_page')).toHaveLength(1);
      expectUnchangedExcept(before, after, [
        'draft_body_text', 'content_revision', 'summary_ai_operation_id', 'summary_ai_attempt',
        'quality_ai_operation_id', 'quality_ai_attempt',
      ]);
    });

    it('AC1: corrects published and draft in one statement (content_revision +1 exactly)', async () => {
      const published = preFix('br');
      const draft = preFix('em', 'Draft');
      const pageId = await insertPage({ html: published.html, text: published.text, draftHtml: draft.html, draftText: draft.text });
      const before = await pageRow(pageId);
      const statements: string[] = [];
      await run({ hooks: { onStatement: (info) => { statements.push(info.kind); } } });
      const after = await pageRow(pageId);
      expect(after.body_text).toBe(published.fixed);
      expect(after.draft_body_text).toBe(draft.fixed);
      expect(Number(after.content_revision)).toBe(Number(before.content_revision) + 1);
      expect(statements.filter((kind) => kind === 'write_page')).toHaveLength(1);
    });

    it('§9 exception: published and draft whose corrected texts together exceed the statement budget are still one page update, reported with its real bytes', async () => {
      const published = preFix('br');
      const draft = preFix('em', 'Draft');
      const pageId = await insertPage({ html: published.html, text: published.text, draftHtml: draft.html, draftText: draft.text });
      const before = await pageRow(pageId);
      // Each column fits the budget alone; the two corrected texts do not.
      const statementBytes = 38;
      const corrected = Buffer.byteLength(published.fixed) + Buffer.byteLength(draft.fixed);
      expect(corrected).toBeGreaterThan(statementBytes);
      const writes: number[] = [];
      await run({
        limits: { statementBytes },
        hooks: { onStatement: (info) => { if (info.kind === 'write_page') writes.push(info.bytes); } },
      });
      const after = await pageRow(pageId);
      expect(after.body_text).toBe(published.fixed);
      expect(after.draft_body_text).toBe(draft.fixed);
      expect(Number(after.content_revision)).toBe(Number(before.content_revision) + 1);
      expect(writes).toEqual([corrected]);
    });

    it('AC1/§9: corrects a page_versions row only — no page update, revision unchanged, page row identical', async () => {
      const pair = preFix('code');
      const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      const versionId = await insertVersion(pageId, { version: 3, html: pair.html, text: pair.text });
      const before = await pageRow(pageId);
      const versionBefore = await versionRow(versionId);
      const statements: string[] = [];
      await run({ hooks: { onStatement: (info) => { statements.push(info.kind); } } });
      expect(await pageRow(pageId)).toEqual(before);
      expect(statements).not.toContain('write_page');
      const versionAfter = await versionRow(versionId);
      expect(versionAfter!.body_text).toBe(pair.fixed);
      expectUnchangedExcept(versionBefore!, versionAfter!, ['body_text']);
    });

    it('AC1/D11: corrects published, draft and history together in one transaction', async () => {
      const published = preFix('br');
      const draft = preFix('em', 'Draft');
      const history = preFix('code', 'Old');
      const pageId = await insertPage({ html: published.html, text: published.text, draftHtml: draft.html, draftText: draft.text });
      const versionId = await insertVersion(pageId, { version: 2, html: history.html, text: history.text });
      const before = await pageRow(pageId);
      const summary = await run();
      const after = await pageRow(pageId);
      expect(after.body_text).toBe(published.fixed);
      expect(after.draft_body_text).toBe(draft.fixed);
      expect((await versionRow(versionId))!.body_text).toBe(history.fixed);
      expect(Number(after.content_revision)).toBe(Number(before.content_revision) + 1);
      expect(counts(summary).repaired).toBe(3);
    });

    it('D2/AC8: advances local_modified_at on a row with a local edit, sets it for local_modified_by without a timestamp, leaves it NULL without a local edit; never writes version, title, labels, local_modified_by', async () => {
      const actor = await insertUser();
      const pair = preFix();
      const edited = await insertPage({ html: pair.html, text: pair.text, localModifiedBy: actor, localModifiedAt: new Date('2020-01-01T00:00:00Z') });
      const markerOnly = await insertPage({ html: pair.html, text: pair.text, localModifiedBy: actor, localModifiedAt: null });
      const clean = await insertPage({ html: pair.html, text: pair.text });
      const before = await Promise.all([edited, markerOnly, clean].map(pageRow));
      await run();
      const after = await Promise.all([edited, markerOnly, clean].map(pageRow));
      expect(after.map((row) => row.body_text)).toEqual([pair.fixed, pair.fixed, pair.fixed]);
      expect((after[0]!.local_modified_at as Date).getTime()).toBeGreaterThan(new Date('2020-01-01T00:00:00Z').getTime());
      expect(after[1]!.local_modified_at).not.toBeNull();
      expect(after[2]!.local_modified_at).toBeNull();
      const changed = ['body_text', 'content_revision', 'tsv', 'local_modified_at'];
      after.forEach((row, index) => expectUnchangedExcept(before[index]!, row, changed));
    });

    it('AC4: corrects a trashed page', async () => {
      const pair = preFix();
      const pageId = await insertPage({ html: pair.html, text: pair.text, deletedAt: new Date() });
      await run();
      expect((await pageRow(pageId)).body_text).toBe(pair.fixed);
    });

    it('AC3: a frozen page is skipped without page_is_frozen while its affected, unlinked history row unrelated to the live text is repaired', async () => {
      const actor = await insertUser();
      const live = preFix('br');
      const history = preFix('code', 'Old');
      const pageId = await insertPage({ html: live.html, text: live.text });
      const versionId = await insertVersion(pageId, { version: 3, html: history.html, text: history.text });
      await freezeFixture(pageId, actor);
      const before = await pageRow(pageId);
      const summary = await run();
      expect(summary.outcome).toBe('done');
      expect(await pageRow(pageId)).toEqual(before);
      expect((await versionRow(versionId))!.body_text).toBe(history.fixed);
      expect(counts(summary)).toMatchObject({ frozen: 1, no_text: 1, repaired: 1 });
    });

    it('AC1/#2183: keyword search finds `br` on a neutral-title page both before and after the repair', async () => {
      const userId = await insertUser();
      await query(`INSERT INTO spaces (space_key, space_name) VALUES ('DEV', 'Dev')`);
      const role = await query<{ id: number }>(
        `INSERT INTO roles (name, display_name, permissions) VALUES ($1, 'Reader', ARRAY['read']) RETURNING id`,
        [`backfill-reader-${randomUUID()}`],
      );
      await query(
        `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id) VALUES ('DEV', 'user', $1, $2)`,
        [userId, role.rows[0]!.id],
      );
      const pair = preFix();
      await insertPage({ html: pair.html, text: pair.text, source: 'confluence', spaceKey: 'DEV', title: 'Release notes' });
      const app: FastifyInstance = Fastify({ logger: false });
      await app.register(sensible);
      app.decorate('authenticate', async (request: { userId: string }) => { request.userId = userId; });
      await app.register(searchRoutes, { prefix: '/api' });
      await app.ready();
      try {
        const search = async () => {
          const response = await app.inject({ method: 'GET', url: '/api/search?q=br&mode=keyword' });
          expect(response.statusCode).toBe(200);
          return (response.json() as { items: { title: string }[] }).items.map((item) => item.title);
        };
        expect(await search()).toEqual(['Release notes']);
        await run();
        expect(await search()).toEqual(['Release notes']);
      } finally {
        await app.close();
      }
    });

    it('AC2: a second run touches 0 rows (restart re-check pass)', async () => {
      const pair = preFix();
      const pageId = await insertPage({ html: pair.html, text: pair.text });
      await insertVersion(pageId, { version: 2, html: pair.html, text: pair.text });
      expect(counts(await run()).repaired).toBe(2);
      const before = await pageRow(pageId);
      const versionsBefore = await versionRows(pageId);
      const second = await run({ restart: true });
      expect(second.outcome).toBe('done');
      expect(counts(second).repaired ?? 0).toBe(0);
      expect(counts(second).current).toBe(2);
      expect(await pageRow(pageId)).toEqual(before);
      expect(await versionRows(pageId)).toEqual(versionsBefore);
      expect((await state()).passTotals.repaired ?? 0).toBe(0);
    });
  });

  // ─── 2. Copies never touched ─────────────────────────────────────────────

  describe('2. copies never touched, each counted under its reason', () => {
    it('AC3: Notion-joined, folder, already-current, no-&, oversized (never loaded), NULL-body versions (not counted), relocation preparation, pending sync version, baseline-linked unrelated snapshot', async () => {
      const actor = await insertUser();
      const limits: Partial<BodyTextBackfillLimits> = { ceilingBytes: 4096 };
      const notion = await insertPage({ html: '<p>Intro &amp;lt;b&amp;gt;</p><p>Second</p>', text: 'Intro &lt;b&gt;\n\nSecond' });
      const folder = await insertPage({ html: '', text: '' });
      const current = await insertPage({ html: preFix().html, text: preFix().fixed });
      const noAmp = await insertPage({ html: '<p>plain words</p>', text: 'plain words' });
      const bigHtml = await insertPage({ html: `<p>${'x'.repeat(5000)}</p>`, text: 'x' });
      const bigText = await insertPage({ html: preFix().html, text: 'y'.repeat(5000) });
      const withNullVersions = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      await insertVersion(withNullVersions, { version: 1, html: null, text: null });
      await insertVersion(withNullVersions, { version: 2, html: null, text: preFix().text });
      await insertVersion(withNullVersions, { version: 3, html: preFix().html, text: null });
      const linkedOwner = await insertPage({ html: preFix().html, text: preFix().text });
      const linkedId = await insertVersion(linkedOwner, { version: 2, html: preFix('em').html, text: preFix('em').text });
      await insertBaseline(linkedOwner, actor, linkedId);
      const pendingSync = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      await query(
        `INSERT INTO pending_sync_versions (page_id, confluence_version, body_storage, body_html, body_text, sync_run_id)
         VALUES ($1, 9, $2, $2, $3, gen_random_uuid())`,
        [pendingSync, preFix().html, preFix().text],
      );
      const relocating = await insertPage({ html: preFix().html, text: preFix().text, source: 'confluence', spaceKey: 'CONF' });
      const relocationIntent = await pendingIntent(relocating);
      await query(
        `INSERT INTO page_relocation_preparations (
           intent_id, page_id, direction, actor_id, target_space_key, target_visibility, original_source,
           original_confluence_id, original_space_key, original_title, original_body_html, original_body_storage,
           original_body_text, original_version, original_visibility, original_inherit_perms, original_embedding_dirty,
           original_image_analysis_dirty, original_key, child_ids, access_control_entries, attachments)
         SELECT $1, id, 'to_local', $2, 'LOCAL', 'shared', source, confluence_id, space_key, title, body_html,
                body_storage, body_text, version, visibility, TRUE, FALSE, FALSE, confluence_id, '{}'::integer[],
                '[]'::jsonb, '[]'::jsonb
           FROM pages WHERE id = $3`,
        [relocationIntent, actor, relocating],
      );
      const exempt = async () => ({
        notion: await pageRow(notion), folder: await pageRow(folder), current: await pageRow(current),
        noAmp: await pageRow(noAmp), bigHtml: await pageRow(bigHtml), bigText: await pageRow(bigText),
        nullVersions: await versionRows(withNullVersions), linked: await versionRow(linkedId),
        pending: (await query('SELECT * FROM pending_sync_versions WHERE page_id = $1', [pendingSync])).rows,
        preparation: (await query('SELECT * FROM page_relocation_preparations WHERE page_id = $1', [relocating])).rows,
        relocating: await pageRow(relocating),
      });
      const before = await exempt();
      const loaded: string[] = [];
      const summary = await run({
        limits,
        hooks: { onLoad: (info) => { loaded.push(`${info.ownerId}:${info.key}`); } },
      });
      expect(await exempt()).toEqual(before);
      // The linked snapshot is unrelated to A: its page is still repaired.
      expect((await pageRow(linkedOwner)).body_text).toBe(preFix().fixed);
      expect(loaded.some((key) => key.startsWith(`${bigHtml}:`) || key.startsWith(`${bigText}:`))).toBe(false);
      expect(counts(summary)).toMatchObject({
        diverged: 1, current: 1, oversized: 2, baseline_referenced: 1, repaired: 1, busy: 1,
      });
      // folder `''`, no-&, and the plain pages: html without `&`.
      expect(counts(summary).no_ampersand).toBe(4);
      expect((await state()).unresolved.ids).toEqual([relocating]);
    });
  });

  // ─── 3. Whole page or nothing (job-level fixtures) ───────────────────────

  describe('3. whole page or nothing (D11)', () => {
    const pair = preFix();
    const other = preFix('em', 'Other');
    type Witness = {
      name: string;
      seed: (pageId: number, actor: string, text: string) => Promise<void>;
      frozenOwner?: boolean;
    };
    const witnesses: Witness[] = [
      {
        name: 'a baseline-linked snapshot',
        seed: async (pageId, actor, text) => {
          const id = await insertVersion(pageId, { version: 3, html: text === pair.text ? pair.html : other.html, text });
          await insertBaseline(pageId, actor, id);
        },
      },
      {
        name: 'a text-only snapshot',
        seed: async (pageId, _actor, text) => { await insertVersion(pageId, { source: 'confluence', version: 3, html: null, text }); },
      },
      {
        name: "a frozen page's own published text",
        frozenOwner: true,
        seed: async () => undefined,
      },
      {
        name: 'a diverged copy (same text, other html)',
        seed: async (pageId, _actor, text) => { await insertVersion(pageId, { version: 3, html: '<p>Other &amp;amp; html</p>', text }); },
      },
      {
        name: 'a current copy',
        seed: async (pageId, _actor, text) => {
          await insertVersion(pageId, { version: 3, html: `<p>${text.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`, text });
        },
      },
      {
        name: 'a no-& copy',
        seed: async (pageId, _actor, text) => { await insertVersion(pageId, { version: 3, html: '<p>no ampersand</p>', text }); },
      },
      {
        name: 'a copy with small matching text and over-ceiling html (its html is never read)',
        seed: async (pageId, _actor, text) => {
          await insertVersion(pageId, { version: 3, html: `<p>&amp;${'z'.repeat(6000)}</p>`, text });
        },
      },
    ];

    for (const witness of witnesses) {
      it(`D11 rule (a): ${witness.name} with the same stored text leaves every copy unchanged (paired_exempt); with a different text the page is repaired`, async () => {
        const actor = await insertUser();
        const limits: Partial<BodyTextBackfillLimits> = { ceilingBytes: 4096 };
        // Same stored text → exempt.
        let same: number;
        let affectedVersion: string | null = null;
        if (witness.frozenOwner) {
          same = await insertPage({ html: pair.html, text: pair.text });
          affectedVersion = await insertVersion(same, { version: 3, html: pair.html, text: pair.text });
          await freezeFixture(same, actor);
        } else {
          same = await insertPage({ html: pair.html, text: pair.text });
          await witness.seed(same, actor, pair.text);
        }
        // Different stored text → repaired.
        let different: number;
        let differentVersion: string | null = null;
        if (witness.frozenOwner) {
          different = await insertPage({ html: other.html, text: other.text });
          differentVersion = await insertVersion(different, { version: 3, html: pair.html, text: pair.text });
          await freezeFixture(different, actor);
        } else {
          different = await insertPage({ html: pair.html, text: pair.text });
          await witness.seed(different, actor, other.text);
        }
        const sameBefore = { page: await pageRow(same), versions: await versionRows(same) };
        const loadedHtml: string[] = [];
        const summary = await run({ limits, hooks: { onLoad: (info) => { loadedHtml.push(`${info.ownerId}:${info.key}`); } } });
        expect({ page: await pageRow(same), versions: await versionRows(same) }).toEqual(sameBefore);
        expect(counts(summary).paired_exempt).toBe(1);
        if (witness.frozenOwner) {
          expect((await versionRow(differentVersion!))!.body_text).toBe(pair.fixed);
          expect(affectedVersion).not.toBeNull();
        } else {
          expect((await pageRow(different)).body_text).toBe(pair.fixed);
        }
        expect(counts(summary).repaired).toBe(1);
        if (witness.name.includes('over-ceiling')) {
          expect(loadedHtml.filter((key) => key.startsWith(`${same}:v:`))).toEqual([]);
        }
      });
    }

    it('D11 rule (b): two affected copies with equal stored text but different corrected texts → nothing written (paired_exempt)', async () => {
      const pageId = await insertPage({ html: '<p>&amp;lt;br&amp;gt;</p>', text: '<br>' });
      await insertVersion(pageId, { version: 3, html: '<p>&amp;#60;br&amp;#62;</p>', text: '<br>' });
      const before = { page: await pageRow(pageId), versions: await versionRows(pageId) };
      const summary = await run();
      expect({ page: await pageRow(pageId), versions: await versionRows(pageId) }).toEqual(before);
      expect(counts(summary).paired_exempt).toBe(2);
    });

    it('D11: a standalone page with an unlinked text-only confluence:8 of the same text is exempt (not narrowed by reachability); of a different text it is repaired', async () => {
      const exempt = await insertPage({ html: pair.html, text: pair.text, version: 7 });
      await insertVersion(exempt, { source: 'confluence', version: 8, html: null, text: pair.text });
      const repaired = await insertPage({ html: pair.html, text: pair.text, version: 7 });
      await insertVersion(repaired, { source: 'confluence', version: 8, html: null, text: 'unrelated' });
      const before = await pageRow(exempt);
      await run();
      expect(await pageRow(exempt)).toEqual(before);
      expect((await pageRow(repaired)).body_text).toBe(pair.fixed);
    });

    it('D11: a copy with the already-correct text beside an affected copy does not block the page (not a witness)', async () => {
      const pageId = await insertPage({ html: pair.html, text: pair.text });
      const correct = await insertVersion(pageId, { version: 3, html: pair.html, text: pair.fixed });
      await run();
      expect((await pageRow(pageId)).body_text).toBe(pair.fixed);
      expect((await versionRow(correct))!.body_text).toBe(pair.fixed);
    });

    describe('history keyset on the uuid column', () => {
      const NIL = '00000000-0000-0000-0000-000000000000';

      it('an affected history row with the nil UUID is scanned and repaired', async () => {
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        await insertVersion(pageId, { id: NIL, version: 2, html: pair.html, text: pair.text });
        const summary = await run();
        expect(counts(summary)).toMatchObject({ repaired: 1 });
        expect((await versionRow(NIL))!.body_text).toBe(pair.fixed);
      });

      it('a text-only witness with the nil UUID is found: paired_exempt, nothing written', async () => {
        const pageId = await insertPage({ html: pair.html, text: pair.text });
        await insertVersion(pageId, { id: NIL, source: 'confluence', version: 8, html: null, text: pair.text });
        const before = { page: await pageRow(pageId), versions: await versionRows(pageId) };
        const summary = await run();
        expect(counts(summary)).toMatchObject({ paired_exempt: 1 });
        expect({ page: await pageRow(pageId), versions: await versionRows(pageId) }).toEqual(before);
      });

      // PR review A3: `page_versions.id` is a PostgreSQL `uuid`; nothing
      // constrains its version or variant bits (a restored or imported id).
      const PLAIN = '00000000-0000-0000-0000-000000000001';

      it('a text-only witness whose id is no RFC 4122 pattern is recorded like any other: the page is paired_exempt with that witness, the page after it is repaired in the same run, and the list returns the row', async () => {
        const exempt = await insertPage({ html: pair.html, text: pair.text });
        await insertVersion(exempt, { id: PLAIN, source: 'confluence', version: 8, html: null, text: pair.text });
        const next = await insertPage();
        const before = { page: await pageRow(exempt), versions: await versionRows(exempt) };
        const summary = await run();
        expect(summary.outcome).toBe('done');
        expect(counts(summary)).toMatchObject({ paired_exempt: 1, repaired: 1, owners: 2 });
        expect({ page: await pageRow(exempt), versions: await versionRows(exempt) }).toEqual(before);
        expect((await pageRow(next)).body_text).toBe(preFix().fixed);
        const basis = { kind: 'witness', witness: PLAIN, witnessKind: 'text_only_snapshot', member: 'published' };
        expect((await query('SELECT page_id, reason, basis FROM body_text_backfill_page_outcomes')).rows).toEqual([
          { page_id: exempt, reason: 'paired_exempt', basis },
        ]);
        const listed = BodyTextBackfillPagesResponseSchema.parse(await readBodyTextBackfillPages({ limit: 100 }));
        expect(listed.items.map((item) => [item.pageId, item.basis])).toEqual([[exempt, basis]]);
      });

      it('an occupied identity slot whose id is no RFC 4122 pattern is recorded: identity_conflict with that slot, and the page after it is repaired in the same run', async () => {
        const writer = await insertUser();
        const conflicted = await insertPage({
          title: 'Guide', html: pair.html, text: pair.text, source: 'confluence', spaceKey: 'REC', version: 7, remoteVersion: 7,
          localModifiedBy: writer, localModifiedAt: null,
        });
        await insertVersion(conflicted, { id: PLAIN, source: 'local', version: 7, title: 'Guide', html: '<p>unrelated</p>', text: 'unrelated' });
        const next = await insertPage();
        const before = { page: await pageRow(conflicted), versions: await versionRows(conflicted) };
        const summary = await run();
        expect(summary.outcome).toBe('done');
        expect(counts(summary)).toMatchObject({ identity_conflict: 1, repaired: 1, owners: 2 });
        expect({ page: await pageRow(conflicted), versions: await versionRows(conflicted) }).toEqual(before);
        expect((await pageRow(next)).body_text).toBe(preFix().fixed);
        const basis = { kind: 'identity_slot', slot: PLAIN };
        expect((await query('SELECT page_id, reason, basis FROM body_text_backfill_page_outcomes')).rows).toEqual([
          { page_id: conflicted, reason: 'identity_conflict', basis },
        ]);
        const listed = BodyTextBackfillPagesResponseSchema.parse(await readBodyTextBackfillPages({ limit: 100 }));
        expect(listed.items.map((item) => [item.pageId, item.basis])).toEqual([[conflicted, basis]]);
      });

      it('a witness in a later read window (window scaled to 2 rows, ids across the first hex digit) is found', async () => {
        // Text order and uuid order agree under this database's collation; the
        // query compares and orders `pv.id` as uuid, so a collation where
        // they differ cannot move a witness out of the windows either.
        const pageId = await insertPage({ html: pair.html, text: pair.text });
        const decoys = ['02000000-0000-4000-8000-000000000000', '0a000000-0000-4000-8000-000000000000',
          '0f000000-0000-4000-8000-000000000000'];
        for (const [index, id] of decoys.entries()) {
          await insertVersion(pageId, { id, source: 'confluence', version: 10 + index, html: null, text: 'Use <xx> here' });
        }
        await insertVersion(pageId, { id: '100aaaaa-0000-4000-8000-000000000000', source: 'confluence', version: 20, html: null, text: pair.text });
        const windows: number[] = [];
        const summary = await run({
          limits: { scanRows: 2 },
          hooks: { onStatement: (info) => { if (info.kind === 'witness_versions') windows.push(info.bytes); } },
        });
        expect(counts(summary)).toMatchObject({ paired_exempt: 1 });
        expect(windows.length).toBeGreaterThanOrEqual(2);
        expect((await pageRow(pageId)).body_text).toBe(pair.text);
      });

      it('collation-sensitive: under a numeric ICU text order a text-ordered walk skips the witness at 02000000-…; the job walks uuid order, finds it and writes nothing', async () => {
        // A discriminating text order, as a database default collation could
        // impose on the `id::text` alias: digits compare as numbers.
        await query(`CREATE COLLATION IF NOT EXISTS zz_bt_numeric (provider = icu, locale = 'en-u-kn-true')`);
        try {
          const pageId = await insertPage({ html: pair.html, text: pair.text });
          const witness = '02000000-0000-4000-8000-000000000000';
          const decoys = ['0a000000-0000-4000-8000-000000000000', '0f000000-0000-4000-8000-000000000000',
            '100aaaaa-0000-4000-8000-000000000000'];
          for (const [index, id] of decoys.entries()) {
            await insertVersion(pageId, { id, source: 'confluence', version: 10 + index, html: null, text: 'Use <xx> here' });
          }
          await insertVersion(pageId, { id: witness, source: 'confluence', version: 20, html: null, text: pair.text });
          // The fixture discriminates: the same two-row keyset walk (uuid comparison) visits
          // the witness in uuid order and skips it in numeric text order.
          const walk = async (order: string) => {
            const seen: string[] = [];
            let after: string | null = null;
            for (;;) {
              const rows: { id: string }[] = (await query<{ id: string }>(
                `SELECT pv.id::text AS id FROM page_versions pv
                  WHERE pv.page_id = $1 AND ($2::uuid IS NULL OR pv.id > $2::uuid) ORDER BY ${order} LIMIT 2`,
                [pageId, after],
              )).rows;
              seen.push(...rows.map((row) => row.id));
              if (rows.length < 2) return seen;
              after = rows[rows.length - 1]!.id;
            }
          };
          expect(await walk('pv.id')).toContain(witness);
          expect(await walk('pv.id::text COLLATE zz_bt_numeric')).not.toContain(witness);
          const before = { page: await pageRow(pageId), versions: await versionRows(pageId) };
          const summary = await run({ limits: { scanRows: 2 } });
          expect(counts(summary)).toMatchObject({ paired_exempt: 1 });
          expect({ page: await pageRow(pageId), versions: await versionRows(pageId) }).toEqual(before);
        } finally {
          await query('DROP COLLATION IF EXISTS zz_bt_numeric');
        }
      });
    });
  });

  // ─── 4. Pending intent ────────────────────────────────────────────────────

  describe('4. pending intent', () => {
    it('a pending Confluence version restore makes the owner busy, later owners are served; after it settles the owner is handled', async () => {
      const busyPage = await insertPage({ source: 'confluence', remoteVersion: 7 });
      const later = await insertPage();
      const intentId = await pendingIntent(busyPage, 'page.version_restore');
      const first = await run();
      expect(first.outcome).toBe('retry');
      expect(counts(first)).toMatchObject({ busy: 1, repaired: 1 });
      expect((await pageRow(later)).body_text).toBe(preFix().fixed);
      expect((await pageRow(busyPage)).body_text).toBe(preFix().text);
      expect((await state()).unresolved.ids).toEqual([busyPage]);
      await settleIntent(intentId);
      const second = await run();
      expect(second.outcome).toBe('done');
      expect((await pageRow(busyPage)).body_text).toBe(preFix().fixed);
    });
  });

  // ─── 7. Page-update combinations and D9 ──────────────────────────────────

  describe('7. page-update combinations and D9', () => {
    /** Old text: 90,000 tags (no lexemes). Corrected: 90,000 words, beyond the 1 MB tsvector limit. */
    function unindexablePair(): { html: string; text: string } {
      const terms = Array.from({ length: 90_000 }, (_, i) => `w${i.toString(36)}xxxxxxxx`);
      return {
        html: `<p>${terms.map((term) => `&amp;lt;${term}&amp;gt;`).join(' ')}</p>`,
        text: terms.map((term) => `<${term}>`).join(' '),
      };
    }

    it('D9: the seeded 90,000-term published value beside an affected draft and history → nothing of the page written, unindexable; pass reaches done; a later good owner is repaired', async () => {
      const huge = unindexablePair();
      const draft = preFix('em', 'Draft');
      const history = preFix('code', 'Old');
      const bigId = await insertPage({ html: huge.html, text: huge.text, draftHtml: draft.html, draftText: draft.text });
      const versionId = await insertVersion(bigId, { version: 1, html: history.html, text: history.text });
      const good = preFix();
      const goodId = await insertPage({ html: good.html, text: good.text });
      const before = await pageRow(bigId);
      const versionBefore = await versionRow(versionId);
      const summary = await run();
      expect(summary.outcome).toBe('done');
      expect(await pageRow(bigId)).toEqual(before);
      expect(await versionRow(versionId)).toEqual(versionBefore);
      expect((await pageRow(goodId)).body_text).toBe(good.fixed);
      expect(counts(summary).unindexable).toBe(3);
      expect((await state()).status).toBe('done');
    });

    it('D9: another 54000 error during the page update is not treated as unindexable — the run ends and nothing is written', async () => {
      const pair = preFix();
      const pageId = await insertPage({ html: pair.html, text: pair.text });
      const before = await pageRow(pageId);
      await query(`CREATE OR REPLACE FUNCTION zz_backfill_test_54000() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION USING ERRCODE = '54000', MESSAGE = 'other program limit'; END $$ LANGUAGE plpgsql`);
      await query(`CREATE TRIGGER zz_backfill_test_54000 BEFORE UPDATE OF body_text ON pages
        FOR EACH ROW EXECUTE FUNCTION zz_backfill_test_54000()`);
      try {
        await expect(run()).rejects.toMatchObject({ code: 'sql_54000' });
      } finally {
        await query('DROP TRIGGER zz_backfill_test_54000 ON pages');
        await query('DROP FUNCTION zz_backfill_test_54000()');
      }
      expect(await pageRow(pageId)).toEqual(before);
      expect((await state()).status).toBe('idle');
    });
  });

  // ─── 8. Ownership ─────────────────────────────────────────────────────────

  describe('8. ownership', () => {
    it('AC2: simultaneous first starts on an empty key → one claims, the other is already_running', async () => {
      await insertPage();
      const other = await replica();
      try {
        const claimPaused = pause<[string, number | null, PoolClient]>();
        const first = run({ hooks: { beforeCommit: async (step) => { if (step === 'claim') await claimPaused.hook(); } } });
        await claimPaused.reached;
        const second = other.run();
        await expectBlockedBackend('%admin_settings%');
        claimPaused.release();
        expect((await second).outcome).toBe('already_running');
        expect((await first).outcome).toBe('done');
      } finally {
        await other.close();
      }
    });

    it('AC2: a second start while one runs is already_running; a delayed claimant after done is already_completed', async () => {
      await insertPage();
      const other = await replica();
      try {
        const scanPaused = pause<[number, { affected: number }]>();
        const first = run({ hooks: { afterScan: scanPaused.hook } });
        await scanPaused.reached;
        expect((await other.run()).outcome).toBe('already_running');
        scanPaused.release();
        expect((await first).outcome).toBe('done');
        expect((await other.run()).outcome).toBe('already_completed');
      } finally {
        await other.close();
      }
    });

    it("a stale owner's late transaction after a takeover writes nothing (ownership_lost) and the page is repaired once", async () => {
      const pageId = await insertPage();
      const before = await pageRow(pageId);
      const other = await replica();
      try {
        const scanPaused = pause<[number, { affected: number }]>();
        const stale = run({ hooks: { afterScan: scanPaused.hook } });
        await scanPaused.reached;
        await query(`UPDATE admin_settings SET updated_at = NOW() - interval '20 minutes' WHERE setting_key = $1`,
          [BODY_TEXT_BACKFILL_STATE_KEY]);
        expect((await other.run()).outcome).toBe('done');
        scanPaused.release();
        await expect(stale).rejects.toMatchObject({ code: 'ownership_lost' });
        const after = await pageRow(pageId);
        expect(Number(after.content_revision)).toBe(Number(before.content_revision) + 1);
        expect((await state()).status).toBe('done');
      } finally {
        await other.close();
      }
    });

    it('AC2: crash after COMMIT — a takeover of the dead runner resumes from the cursor, never redoing the committed owner', async () => {
      const first = await insertPage();
      const second = await insertPage();
      await run({ hooks: { atOpen: (ownerId) => { if (ownerId === second) void stopBodyTextBackfill(); } } });
      armBodyTextBackfill();
      // The process died before its release: the row still names it, aged past the lease.
      const crashed = await state();
      expect(crashed.cursor).toBe(first);
      await patchState({ status: 'running', owner: randomUUID() }, '20 minutes');
      const firstBefore = await pageRow(first);
      const resumed = await run();
      expect(resumed.outcome).toBe('done');
      expect(resumed.pass).toBe(crashed.pass);
      expect(await pageRow(first)).toEqual(firstBefore);
      expect((await pageRow(second)).body_text).toBe(preFix().fixed);
    });

    it('uncertain commit of a write: a lost COMMIT acknowledgment is settled by the reconciliation read as committed, never also recorded busy', async () => {
      const pageId = await insertPage();
      let summary!: BodyTextBackfillSummary;
      const proxy = await withLostCommitAcknowledgment(async (arm) => {
        summary = await run({ hooks: { beforeCommit: (step) => { if (step === 'close') arm(); } } });
      });
      expect(proxy.dropped()).toBe(true);
      expect(summary.outcome).toBe('done');
      expect((await pageRow(pageId)).body_text).toBe(preFix().fixed);
      const doc = await state();
      expect(doc.passTotals.busy ?? 0).toBe(0);
      expect(doc.passTotals.repaired).toBe(1);
      expect(doc.unresolved.ids).toEqual([]);
    });

    it('uncertain commit of the terminal release: settled as committed by owner = null, lastOwner = this run and the advanced seq', async () => {
      await insertPage();
      let summary!: BodyTextBackfillSummary;
      const proxy = await withLostCommitAcknowledgment(async (arm) => {
        summary = await run({ hooks: { beforeCommit: (step) => { if (step === 'release') arm(); } } });
      });
      expect(proxy.dropped()).toBe(true);
      expect(summary.outcome).toBe('done');
      const doc = await state();
      expect(doc).toMatchObject({ status: 'done', owner: null, lastOwner: summary.runId });
      expect((await query('SELECT * FROM body_text_backfill_open_attempts')).rows).toEqual([]);
    });

    it('a step found not committed (session ended before COMMIT) is recorded busy and redone later', async () => {
      const pageId = await insertPage();
      const summary = await run({
        hooks: {
          beforeCommit: async (step, _owner, client) => {
            if (step !== 'close') return;
            const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
            await query('SELECT pg_terminate_backend($1)', [pid]);
          },
        },
      });
      expect(summary.outcome).toBe('retry');
      expect(counts(summary)).toMatchObject({ busy: 1 });
      expect((await pageRow(pageId)).body_text).toBe(preFix().text);
      expect((await run()).outcome).toBe('done');
      expect((await pageRow(pageId)).body_text).toBe(preFix().fixed);
    });

    it('a reconciliation read that times out stops the run (fail closed)', async () => {
      await insertPage();
      const holder = await withHeldClient();
      try {
        let locking: Promise<unknown> | null = null;
        const summary = withLostCommitAcknowledgment(async (arm) => {
          await expect(run({
            limits: { lockTimeoutMs: 300 },
            hooks: {
              beforeCommit: async (step) => {
                if (step !== 'close') return;
                locking = holder.client.query('SELECT 1 FROM admin_settings WHERE setting_key = $1 FOR UPDATE', [BODY_TEXT_BACKFILL_STATE_KEY]);
                await expectBlockedBackend('SELECT 1 FROM admin_settings WHERE setting_key = $1 FOR UPDATE');
                arm();
              },
            },
          })).rejects.toMatchObject({ code: 'reconciliation_failed' });
        });
        await summary;
        await locking;
      } finally {
        await holder.done();
      }
    });

    it('a stalled state write ends the run interrupted (state_timeout); nothing is advanced', async () => {
      const first = await insertPage();
      await insertPage();
      const holder = await withHeldClient();
      try {
        await expect(run({
          limits: { lockTimeoutMs: 300 },
          hooks: {
            afterScan: async (ownerId) => {
              if (ownerId !== first) return;
              await holder.client.query('SELECT 1 FROM admin_settings WHERE setting_key = $1 FOR UPDATE', [BODY_TEXT_BACKFILL_STATE_KEY]);
            },
          },
        })).rejects.toMatchObject({ code: 'state_timeout' });
      } finally {
        await holder.done();
      }
      const doc = await state();
      expect(doc.cursor).toBe(0);
      expect(doc.passTotals).toEqual({});
      expect((await pageRow(first)).body_text).toBe(preFix().text);
    });

    it('takeover of a dead runner resumes; malformed state is never overwritten and reports no counts (state_invalid)', async () => {
      await insertPage();
      await run({ hooks: { atOpen: () => { void stopBodyTextBackfill(); } } });
      armBodyTextBackfill();
      await patchState({ status: 'running', owner: randomUUID() }, '16 minutes');
      expect((await run()).outcome).toBe('done');
      await query(`UPDATE admin_settings SET setting_value = '{"v":2}' WHERE setting_key = $1`, [BODY_TEXT_BACKFILL_STATE_KEY]);
      await expect(run({ restart: true })).rejects.toMatchObject({ code: 'state_invalid' });
      expect((await query('SELECT setting_value FROM admin_settings WHERE setting_key = $1', [BODY_TEXT_BACKFILL_STATE_KEY])).rows[0])
        .toEqual({ setting_value: '{"v":2}' });
    });

    it('a held first-claim lock during stop: the stop returns once the claim deadline expires; nothing is claimed', async () => {
      await insertPage();
      await run();
      const holder = await withHeldClient();
      try {
        await holder.client.query('SELECT 1 FROM admin_settings WHERE setting_key = $1 FOR UPDATE', [BODY_TEXT_BACKFILL_STATE_KEY]);
        const running = run({ restart: true, limits: { lockTimeoutMs: 500 } });
        await expectBlockedBackend('%admin_settings%');
        await stopBodyTextBackfill();
        expect((await running).outcome).toBe('interrupted');
      } finally {
        await holder.done();
      }
      expect((await state()).owner).toBeNull();
    });

    it('local quiesce before checkout: runtime_quiescing ends the run interrupted, state and page untouched', async () => {
      const pageId = await insertPage();
      const other = await replica();
      try {
        await other.quiesce!();
        const before = await pageRow(pageId);
        await expect(other.run()).rejects.toMatchObject({ code: 'runtime_quiescing' });
        expect(await pageRow(pageId)).toEqual(before);
        const doc = await state();
        expect(doc).toMatchObject({ cursor: 0, passTotals: {}, owner: null, status: 'idle' });
      } finally {
        await other.close();
      }
    });

    it('a first claim behind an uncommitted insert of the state key waits at most its lock deadline; a stop during the wait returns within it; nothing is claimed and a later run claims', async () => {
      const pageId = await insertPage();
      const holder = await withHeldClient();
      try {
        await holder.client.query(
          `INSERT INTO admin_settings (setting_key, setting_value, updated_at) VALUES ($1, '{}', NOW())`,
          [BODY_TEXT_BACKFILL_STATE_KEY],
        );
        const unstopped = await run({ limits: { lockTimeoutMs: 300 } });
        expect(unstopped).toMatchObject({ outcome: 'interrupted', interruptCode: 'state_timeout' });
        const started = performance.now();
        const running = run({ limits: { lockTimeoutMs: 1_500 } });
        await expectBlockedBackend('%admin_settings%');
        await stopBodyTextBackfill();
        expect(performance.now() - started).toBeLessThan(10_000);
        expect((await running).outcome).toBe('interrupted');
      } finally {
        await holder.done();
      }
      expect((await query('SELECT 1 FROM admin_settings WHERE setting_key = $1', [BODY_TEXT_BACKFILL_STATE_KEY])).rows).toEqual([]);
      armBodyTextBackfill();
      expect((await run()).outcome).toBe('done');
      expect((await pageRow(pageId)).body_text).toBe(preFix().fixed);
    });

    it('uncertain commit of the claim: a lost COMMIT acknowledgment is settled as claimed and the run completes', async () => {
      const pageId = await insertPage();
      let summary!: BodyTextBackfillSummary;
      const proxy = await withLostCommitAcknowledgment(async (arm) => {
        summary = await run({ hooks: { beforeCommit: (step) => { if (step === 'claim') arm(); } } });
      });
      expect(proxy.dropped()).toBe(true);
      expect(summary.outcome).toBe('done');
      expect((await pageRow(pageId)).body_text).toBe(preFix().fixed);
      expect(await state()).toMatchObject({ status: 'done', owner: null, lastOwner: summary.runId });
      expect((await query('SELECT * FROM body_text_backfill_open_attempts')).rows).toEqual([]);
    });

    it('a claim found not committed (session ended before COMMIT) is never reported as another runner: interrupted, nothing claimed, the next run claims', async () => {
      const pageId = await insertPage();
      await run();
      const before = await state();
      const terminateOn = (wanted: string) => async (step: string, _owner: number | null, client: PoolClient) => {
        if (step !== wanted) return;
        const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await query('SELECT pg_terminate_backend($1)', [pid]);
      };
      const refused = await run({ restart: true, hooks: { beforeCommit: terminateOn('claim') } });
      expect(refused).toMatchObject({ outcome: 'interrupted', interruptCode: 'claim_transaction_refused' });
      expect(await state()).toEqual(before);
      expect((await query('SELECT * FROM body_text_backfill_open_attempts')).rows).toEqual([]);
      await query('UPDATE pages SET body_text = $2 WHERE id = $1', [pageId, preFix().text]);
      const next = await run({ restart: true });
      expect(next.outcome).toBe('done');
      expect((await pageRow(pageId)).body_text).toBe(preFix().fixed);
    });

    it('true rollback of a first claim (session ended before COMMIT): interrupted claim_transaction_refused; the committed `new` row is unchanged and owned by nobody; the next run claims and completes', async () => {
      await insertPage();
      const refused = await run({
        hooks: {
          beforeCommit: async (step, _owner, client) => {
            if (step !== 'claim') return;
            const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
            await query('SELECT pg_terminate_backend($1)', [pid]);
          },
        },
      });
      expect(refused).toMatchObject({ outcome: 'interrupted', interruptCode: 'claim_transaction_refused' });
      expect(await state()).toMatchObject({ status: 'new', owner: null, seq: 0, pass: 0 });
      expect((await run()).outcome).toBe('done');
    });

    describe('a connection lost while PostgreSQL is still inside COMMIT (a deferred trigger holds the COMMIT)', () => {
      const HOLD_KEY = 19_651_965;

      /**
       * Holds the COMMIT of the next state-row INSERT or UPDATE inside the
       * server: a deferred constraint trigger waits on an advisory lock this
       * test holds. Every pg client that runs a query is recorded so the one
       * whose backend sits in that COMMIT can have its socket closed.
       */
      async function withHeldCommit(event: 'INSERT' | 'UPDATE', body: (hold: {
        dropClientInCommit: () => Promise<void>;
        release: () => Promise<void>;
      }) => Promise<void>): Promise<void> {
        const clients = new Set<pg.Client>();
        const original = pg.Client.prototype.query;
        vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
          clients.add(this);
          return (original as (...a: unknown[]) => unknown).apply(this, args);
        } as never);
        const holder = new pg.Client({ connectionString: process.env.POSTGRES_URL });
        await holder.connect();
        await holder.query('SELECT pg_advisory_lock($1)', [HOLD_KEY]);
        await query(`CREATE OR REPLACE FUNCTION zz_bt_hold_commit() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM pg_advisory_xact_lock(${HOLD_KEY}); RETURN NULL; END $$`);
        await query(`CREATE CONSTRAINT TRIGGER zz_bt_hold_commit AFTER ${event} ON admin_settings
          DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.setting_key = '${BODY_TEXT_BACKFILL_STATE_KEY}')
          EXECUTE FUNCTION zz_bt_hold_commit()`);
        let released = false;
        const release = async () => {
          if (released) return;
          released = true;
          await holder.query('SELECT pg_advisory_unlock($1)', [HOLD_KEY]);
        };
        try {
          await body({
            dropClientInCommit: async () => {
              let pid = 0;
              await expect.poll(async () => {
                pid = (await query<{ pid: number }>(
                  `SELECT pid FROM pg_stat_activity
                    WHERE datname = current_database() AND query = 'COMMIT' AND wait_event_type = 'Lock'`,
                )).rows[0]?.pid ?? 0;
                return pid;
              }, { timeout: 15_000, interval: 20 }).toBeGreaterThan(0);
              const victim = [...clients].find((client) => (client as unknown as { processID: number }).processID === pid)!;
              (victim as unknown as { connection: { stream: Socket } }).connection.stream.destroy();
            },
            release,
          });
        } finally {
          await release();
          await holder.end();
          await query('DROP TRIGGER IF EXISTS zz_bt_hold_commit ON admin_settings');
          await query('DROP FUNCTION IF EXISTS zz_bt_hold_commit()');
        }
      }

      it('the first-ever claim: reconciliation locks the committed row, waits for the COMMIT in flight and settles it claimed; the run completes and the next invocation is already_completed', async () => {
        const pageId = await insertPage();
        await withHeldCommit('UPDATE', async (hold) => {
          // Generous deadlines: the held COMMIT and the reconciliation read must outlast the test's own steps.
          const running = run({ limits: { lockTimeoutMs: 30_000, statementTimeoutMs: 30_000, transactionTimeoutMs: 60_000 } });
          await hold.dropClientInCommit();
          // The reconciliation read is blocked behind the COMMIT still in flight.
          await expectBlockedBackend('%FROM admin_settings WHERE setting_key = $1 FOR UPDATE%');
          await hold.release();
          const summary = await running;
          expect(summary.outcome).toBe('done');
          expect(await state()).toMatchObject({ status: 'done', owner: null, lastOwner: summary.runId });
        });
        expect((await pageRow(pageId)).body_text).toBe(preFix().fixed);
        expect((await run()).outcome).toBe('already_completed');
      });

      it('the bootstrap insert: its repeat waits for the COMMIT in flight, finds the row, and the claim and the pass proceed', async () => {
        const pageId = await insertPage();
        await withHeldCommit('INSERT', async (hold) => {
          const running = run({ limits: { lockTimeoutMs: 30_000, statementTimeoutMs: 30_000, transactionTimeoutMs: 60_000 } });
          await hold.dropClientInCommit();
          await expectBlockedBackend('%INSERT INTO admin_settings%');
          await hold.release();
          expect((await running).outcome).toBe('done');
        });
        expect((await pageRow(pageId)).body_text).toBe(preFix().fixed);
        expect(await state()).toMatchObject({ status: 'done', owner: null, pass: 1 });
      });
    });

    it('a terminal release found not committed is retried within the run: done, owner = null, lastOwner = this run', async () => {
      await insertPage();
      let terminated = 0;
      const summary = await run({
        hooks: {
          beforeCommit: async (step, _owner, client) => {
            if (step !== 'release' || terminated > 0) return;
            terminated += 1;
            const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
            await query('SELECT pg_terminate_backend($1)', [pid]);
          },
        },
      });
      expect(terminated).toBe(1);
      expect(summary.outcome).toBe('done');
      expect(await state()).toMatchObject({ status: 'done', owner: null, lastOwner: summary.runId });
      expect((await query('SELECT * FROM body_text_backfill_open_attempts')).rows).toEqual([]);
    });

    it('a stop during the close of an unaffected owner (after its scan) ends the run interrupted with nothing recorded', async () => {
      await insertPage({ html: '<p>plain</p>', text: 'plain' });
      const summary = await run({ hooks: { afterScan: () => { void stopBodyTextBackfill(); } } });
      expect(summary.outcome).toBe('interrupted');
      expect(counts(summary)).toEqual({});
      expect(await state()).toMatchObject({ cursor: 0, passTotals: {}, owner: null });
      expect((await query('SELECT * FROM body_text_backfill_open_attempts')).rows).toEqual([]);
    });

    it('an unaffected page held FOR UPDATE by another session is busy within the lock deadline; a later affected page is repaired in the same run', async () => {
      const held = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      const affected = await insertPage();
      const holder = await withHeldClient();
      let summary!: BodyTextBackfillSummary;
      try {
        await holder.client.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [held]);
        summary = await run({ limits: { lockTimeoutMs: 300 } });
      } finally {
        await holder.done();
      }
      expect(counts(summary)).toMatchObject({ repaired: 1 });
      expect(counts(summary).busy).toBeGreaterThanOrEqual(1);
      expect((await pageRow(affected)).body_text).toBe(preFix().fixed);
      expect((await state()).unresolved.ids).toContain(held);
    });

    it('an explicit restart before a stored future re-check carries it: kept when the restart is interrupted, and the earlier time wins at completion', async () => {
      await insertPage();
      await run();
      const stored = (await state()).nextFullPassAfter!;
      expect(Date.parse(stored)).toBeGreaterThan(await dbNow());
      const interrupted = await run({ restart: true, hooks: { atOpen: () => { void stopBodyTextBackfill(); } } });
      expect(interrupted.outcome).toBe('interrupted');
      expect((await state()).nextFullPassAfter).toBe(stored);
      armBodyTextBackfill();
      expect((await run()).outcome).toBe('done');
      expect((await state()).nextFullPassAfter).toBe(stored);
    });

    it('state invariants: an unreachable combination is state_invalid on the fast path and before a forced restart, the row byte-identical; the shapes the job writes are accepted under their list bound', async () => {
      const pageIds = [await insertPage(), await insertPage(), await insertPage()];
      const [pageId] = pageIds as [number];
      await run();
      const valid = await state();
      const list = (ids: number[]) => ({ ids, overflow: false, count: ids.length, sample: ids.slice(0, 20) });
      const empty = list([]);
      const future = new Date(Date.now() + 3_600_000).toISOString();
      const write = (doc: unknown, ago = '0 seconds') => query(
        `UPDATE admin_settings SET setting_value = $2, updated_at = NOW() - $3::interval WHERE setting_key = $1`,
        [BODY_TEXT_BACKFILL_STATE_KEY, JSON.stringify(doc), ago],
      );
      const raw = async () => (await query<{ setting_value: string }>(
        'SELECT setting_value FROM admin_settings WHERE setting_key = $1', [BODY_TEXT_BACKFILL_STATE_KEY],
      )).rows[0]!.setting_value;
      const overflow = (count: number, sample: number[]) => ({ ids: [], overflow: true, count, sample });
      // A too-large owner is always counted in the pass and lifetime counters too.
      const tooLargeOne = {
        tooLarge: 1,
        passTotals: { ...valid.passTotals, page_too_large: 1 },
        totals: { ...valid.totals, page_too_large: (valid.totals.page_too_large ?? 0) + 1 },
      };
      const invalid: Partial<BodyTextBackfillState>[] = [
        { status: 'running', owner: null },
        { status: 'idle', owner: randomUUID() },
        { status: 'idle', cursor: valid.highWater + 1 },
        { phase: 'retry' },
        { status: 'waiting', unresolved: empty, tooLarge: 0 },
        // The release writes idle/retry for an exact list, never `waiting`.
        { status: 'waiting', unresolved: list([pageId]), ...tooLargeOne, nextFullPassAfter: future },
        { status: 'idle', cursor: pageId, unresolved: { ids: [pageId, pageId], overflow: false, count: 2, sample: [pageId, pageId] } },
        { status: 'idle', cursor: pageId, unresolved: { ids: [pageId], overflow: false, count: 2, sample: [pageId] } },
        { status: 'idle', cursor: pageId, unresolved: { ids: [pageId], overflow: false, count: 1, sample: [] } },
        { status: 'idle', unresolved: list([valid.highWater + 1]) },
        // A scan lists only owners the cursor has passed.
        { status: 'idle', cursor: 0, unresolved: list([pageId]) },
        { status: 'idle', unresolved: overflow(0, []) },
        { status: 'waiting', unresolved: overflow(1, [valid.highWater + 1]), nextFullPassAfter: future },
        { status: 'waiting', unresolved: overflow(3, pageIds), nextFullPassAfter: future },
        { status: 'idle', phase: 'retry', unresolved: overflow(201, pageIds) },
        { pass: 0 },
        // Only seq < pass: both positive.
        { seq: 1, pass: 2 },
        { status: 'done', ...tooLargeOne },
        // Counters and stamps move together.
        { tooLarge: 1, status: 'waiting', nextFullPassAfter: future },
        { passTotals: { ...valid.passTotals, repaired: (valid.totals.repaired ?? 0) + 1 } },
        { firstCompletedAt: null },
      ];
      const expectRejected = async (patch: Partial<BodyTextBackfillState>, limits: Partial<BodyTextBackfillLimits> = {}) => {
        await write({ ...valid, ...patch });
        const stored = await raw();
        await expect(run({ limits }), `fast path ${JSON.stringify(patch)}`).rejects.toMatchObject({ code: 'state_invalid' });
        expect(await raw()).toBe(stored);
        await expect(run({ restart: true, limits }), `restart ${JSON.stringify(patch)}`).rejects.toMatchObject({ code: 'state_invalid' });
        expect(await raw()).toBe(stored);
      };
      for (const patch of invalid) await expectRejected(patch);
      // Overflow samples under list bound 2 (count 3, three ids): only the
      // order, or only the last id's horizon, differs from the accepted control.
      const scaled = { transientListMax: 2 };
      const [first, second, third] = pageIds as [number, number, number];
      const waitingOverflow = (sample: number[]) => ({
        status: 'waiting' as const, unresolved: overflow(3, sample), nextFullPassAfter: future,
      });
      await expectRejected(waitingOverflow([first, third, second]), scaled);
      await expectRejected(waitingOverflow([first, second, valid.highWater + 1]), scaled);
      const accepted: [Partial<BodyTextBackfillState>, string, Partial<BodyTextBackfillLimits>][] = [
        [waitingOverflow([first, second, third]), '0 seconds', scaled],
        [{ status: 'idle', phase: 'scan', cursor: pageId, unresolved: list([pageId]) }, '0 seconds', {}],
        [{ status: 'idle', phase: 'retry', unresolved: list([pageId]), ...tooLargeOne }, '0 seconds', {}],
        [{ status: 'waiting', ...tooLargeOne, nextFullPassAfter: future }, '0 seconds', {}],
        [{ status: 'running', owner: randomUUID(), phase: 'scan' }, '16 minutes', {}],
      ];
      for (const [patch, ago, limits] of accepted) {
        await write({ ...valid, ...patch }, ago);
        await expect(run({ limits }), JSON.stringify(patch)).resolves.toMatchObject({ runId: expect.any(String) });
      }
    });

    it('status new is accepted only in its canonical pre-claim shape: each independent bad field is state_invalid on the fast read and on a forced restart, the row byte-identical; the canonical row bootstraps and completes with the first +24 h re-check', async () => {
      await insertPage();
      // The canonical row as the bootstrap writes it: a refused first claim leaves it.
      await run({
        hooks: {
          beforeCommit: async (step, _owner, client) => {
            if (step !== 'claim') return;
            const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
            await query('SELECT pg_terminate_backend($1)', [pid]);
          },
        },
      });
      const canonical = await state();
      expect(canonical).toMatchObject({ status: 'new', seq: 0, pass: 0 });
      const stamp = '2001-01-01T00:00:00.000Z';
      const bad: Partial<BodyTextBackfillState>[] = [
        { seq: 1 },
        { pass: 1, seq: 1 },
        { lastOwner: randomUUID() },
        { passStartedAt: stamp },
        { highWater: 5 },
        { phase: 'retry' },
        { highWater: 5, cursor: 1 },
        { unresolved: { ids: [], overflow: false, count: 0, sample: [1] } },
        { highWater: 5, unresolved: { ids: [1], overflow: false, count: 1, sample: [1] } },
        { tooLarge: 1, passTotals: { page_too_large: 1 }, totals: { page_too_large: 1 } },
        { nextFullPassAfter: stamp },
        { overflowBackoffMs: 3_600_000 },
        { firstCompletedAt: stamp, completedAt: stamp },
        // Only the first-completion stamp: the paired-null invariant, not the canonical checks, rejects it.
        { firstCompletedAt: stamp },
        { passTotals: { repaired: 1 }, totals: { repaired: 1 } },
        { totals: { repaired: 1 } },
      ];
      const raw = async () => (await query<{ setting_value: string }>(
        'SELECT setting_value FROM admin_settings WHERE setting_key = $1', [BODY_TEXT_BACKFILL_STATE_KEY],
      )).rows[0]!.setting_value;
      for (const patch of bad) {
        await query(`UPDATE admin_settings SET setting_value = $2 WHERE setting_key = $1`,
          [BODY_TEXT_BACKFILL_STATE_KEY, JSON.stringify({ ...canonical, ...patch })]);
        const stored = await raw();
        await expect(run(), `fast path ${JSON.stringify(patch)}`).rejects.toMatchObject({ code: 'state_invalid' });
        expect(await raw()).toBe(stored);
        await expect(run({ restart: true }), `restart ${JSON.stringify(patch)}`).rejects.toMatchObject({ code: 'state_invalid' });
        expect(await raw()).toBe(stored);
      }
      // Control: the canonical row is claimed and the first completion schedules the +24 h re-check.
      await query(`UPDATE admin_settings SET setting_value = $2 WHERE setting_key = $1`,
        [BODY_TEXT_BACKFILL_STATE_KEY, JSON.stringify(canonical)]);
      expect((await run()).outcome).toBe('done');
      const doc = await state();
      expect(Date.parse(doc.nextFullPassAfter!) - Date.parse(doc.completedAt!)).toBe(24 * 3600_000);
      expect(doc.firstCompletedAt).toBe(doc.completedAt);
    });

    it('a database clock stepping back between two completions leaves the state usable: completion stamps are not ordered; a tick and a forced restart both still run', async () => {
      await insertPage();
      expect((await run()).outcome).toBe('done');
      const first = await state();
      // The database clock this job sees runs five minutes behind for the second completion.
      const original = pg.Client.prototype.query;
      const behind = (sql: string) => sql.replace(/NOW\(\)/g, "(NOW() - interval '5 minutes')");
      vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, config: unknown, ...rest: unknown[]) {
        const shifted = typeof config === 'string' ? behind(config)
          : config && typeof (config as { text?: unknown }).text === 'string'
            ? { ...(config as object), text: behind((config as { text: string }).text) } : config;
        return (original as (...a: unknown[]) => unknown).call(this, shifted, ...rest);
      } as never);
      try {
        expect((await run({ restart: true })).outcome).toBe('done');
      } finally {
        vi.mocked(pg.Client.prototype.query).mockRestore();
      }
      const second = await state();
      expect(second.firstCompletedAt).toBe(first.firstCompletedAt);
      expect(Date.parse(second.completedAt!)).toBeLessThan(Date.parse(second.firstCompletedAt!));
      // Clock restored: the stored pair is still valid for both paths.
      expect((await run()).outcome).toBe('already_completed');
      expect((await run({ restart: true })).outcome).toBe('done');
      expect(await state()).toMatchObject({ status: 'done', firstCompletedAt: first.firstCompletedAt });
    });

    it('a stop latched while a takeover claim of a stale running/retry image (empty list) waits on the state row: interrupted, released idle without completing the pass; the next run completes it', async () => {
      const pageId = await insertPage();
      const intent = await pendingIntent(pageId);
      expect((await run()).outcome).toBe('retry');
      await settleIntent(intent);
      // The crash image between the last resolved retry owner and the release.
      await patchState({
        status: 'running', owner: randomUUID(), phase: 'retry', cursor: pageId,
        unresolved: { ids: [], overflow: false, count: 0, sample: [] },
      }, '16 minutes');
      const holder = await withHeldClient();
      let summary!: BodyTextBackfillSummary;
      let released = false;
      try {
        await holder.client.query('SELECT 1 FROM admin_settings WHERE setting_key = $1 FOR UPDATE', [BODY_TEXT_BACKFILL_STATE_KEY]);
        const running = run({ limits: { lockTimeoutMs: 30_000 } });
        await expectBlockedBackend('%FROM admin_settings WHERE setting_key = $1 FOR UPDATE%');
        // Latch the stop while the takeover claim waits, then let the claim through.
        const stopping = stopBodyTextBackfill();
        released = true;
        await holder.done();
        await stopping;
        summary = await running;
      } finally {
        if (!released) await holder.done();
      }
      expect(summary).toMatchObject({ outcome: 'interrupted', interruptCode: 'stopped' });
      expect(await state()).toMatchObject({
        status: 'idle', phase: 'retry', owner: null, lastOwner: summary.runId, completedAt: null, firstCompletedAt: null,
      });
      armBodyTextBackfill();
      expect((await run()).outcome).toBe('done');
      expect((await state()).firstCompletedAt).not.toBeNull();
    });

    it('every invocation writes exactly one terminal line; whole-page decisions are logged only after their transaction committed', async () => {
      const exempt = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      const member = await insertVersion(exempt, { version: 2, html: preFix().html, text: preFix().text });
      const witness = await insertVersion(exempt, { version: 3, html: '<p>other</p>', text: preFix().text });
      const info = vi.spyOn(logger, 'info');
      const warn = vi.spyOn(logger, 'warn');
      const terminal = () => info.mock.calls.filter((call) => call[1] === 'body_text backfill run finished').length;
      const decisions = () => warn.mock.calls
        .map((call) => call[0] as Record<string, unknown>)
        .filter((fields) => fields.kind === 'decision');
      // The close of the exempt page is refused at COMMIT: no decision line.
      const refused = await run({
        hooks: {
          beforeCommit: async (step, ownerId, client) => {
            if (step !== 'close' || ownerId !== exempt) return;
            const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
            await query('SELECT pg_terminate_backend($1)', [pid]);
          },
        },
      });
      expect(counts(refused).busy).toBeGreaterThanOrEqual(1);
      expect(decisions()).toEqual([]);
      expect(terminal()).toBe(1);
      expect((await run()).outcome).toBe('done');
      expect(decisions()).toEqual([expect.objectContaining({
        pageId: exempt, reason: 'paired_exempt', rule: 'a', witness, member, copies: 1,
      })]);
      expect(terminal()).toBe(2);
      expect((await run()).outcome).toBe('already_completed');
      expect(terminal()).toBe(3);
    });
  });

  // ─── 5. The close under its locks ────────────────────────────────────────

  describe('5. the close under its locks', () => {
    const pair = preFix();

    it('§6: with the connection default set to REPEATABLE READ, a metadata insert and a fixed lazy fill committing after admission and before the page lock are found as witness; the close runs READ COMMITTED', async () => {
      const pageId = await insertPage({ html: pair.html, text: pair.text, source: 'confluence', remoteVersion: 7 });
      const database = (await query<{ db: string }>('SELECT current_database() AS db')).rows[0]!.db;
      await query(`ALTER DATABASE "${database}" SET default_transaction_isolation TO 'repeatable read'`);
      await closePool();
      let isolation = '';
      try {
        expect((await query<{ transaction_isolation: string }>('SHOW transaction_isolation')).rows[0]!.transaction_isolation)
          .toBe('repeatable read');
        const before = await pageRow(pageId);
        const summary = await run({
          hooks: {
            afterAdmission: async (_owner, client) => {
              isolation = (await client.query<{ transaction_isolation: string }>('SHOW transaction_isolation')).rows[0]!
                .transaction_isolation;
              const lazyHtml = '<p>Use &lt;br&gt; here</p>';
              await upsertVersionMetadata(pageId, 9, 'v9', { editedAt: null, author: null, message: null });
              await fillVersionBody(pageId, 9, lazyHtml, htmlToText(lazyHtml));
            },
          },
        });
        expect(isolation).toBe('read committed');
        expect(counts(summary).paired_exempt).toBe(1);
        expect(await pageRow(pageId)).toEqual(before);
        expect((await query('SELECT body_text FROM page_versions WHERE page_id = $1', [pageId])).rows)
          .toEqual([{ body_text: pair.text }]);
      } finally {
        await query(`ALTER DATABASE "${database}" RESET default_transaction_isolation`);
        await closePool();
      }
    });

    describe('a protected writer between Open and the close → nothing written, changed, resolved by a later tick', () => {
      async function expectChangedThenResolved(pageId: number, writer: () => Promise<void>): Promise<void> {
        const first = await run({ hooks: { afterScan: async (ownerId) => { if (ownerId === pageId) await writer(); } } });
        expect(counts(first)).toMatchObject({ changed: 1 });
        expect(counts(first).repaired ?? 0).toBe(0);
        expect((await state()).unresolved.ids).toEqual([pageId]);
        const later = await run();
        expect(later.outcome).toBe('done');
        expect((await state()).unresolved.ids).toEqual([]);
      }

      it('restore (real restoreVersion)', async () => {
        const actor = await insertUser();
        const pageId = await insertPage({ html: pair.html, text: pair.text, createdBy: actor });
        await insertVersion(pageId, { version: 3, html: '<p>version three</p>', text: 'version three' });
        await expectChangedThenResolved(pageId, async () => {
          await restoreVersion(pageId, 3, { source: 'local', actorId: actor });
        });
        // The restore stored the pre-fix live text as local:7; the later tick repaired it.
        const snapshot = (await query<{ body_text: string }>(
          `SELECT body_text FROM page_versions WHERE page_id = $1 AND source = 'local' AND version_number = 7`, [pageId],
        )).rows[0]!;
        expect(snapshot.body_text).toBe(pair.fixed);
      });

      // Each writer needs two real parser runs. Give independent races their
      // own fixture and test budget so a slow sequence cannot outlive its reset.
      it('freeze (real) moves lifecycle_revision', async () => {
        const admin = await freezingAdmin();
        const freezing = await insertPage({ html: pair.html, text: pair.text, createdBy: admin, visibility: 'private' });
        await expectChangedThenResolved(freezing, async () => { await realFreeze(freezing, admin); });
      });

      it('thaw (real) moves lifecycle_revision', async () => {
        const admin = await freezingAdmin();
        const thawing = await insertPage({ html: pair.html, text: pair.text, createdBy: admin, visibility: 'private' });
        const frozen = await realFreeze(thawing, admin);
        await expectChangedThenResolved(thawing, async () => { await realThaw(thawing, admin, frozen); });
      });

      it('draft publish (protected page update)', async () => {
        const draft = await insertPage({ html: pair.html, text: pair.text, draftHtml: '<p>draft</p>', draftText: 'draft' });
        await expectChangedThenResolved(draft, async () => {
          await query(`UPDATE pages SET body_html = draft_body_html, body_text = draft_body_text, version = version + 1,
                         draft_body_html = NULL, draft_body_text = NULL WHERE id = $1`, [draft]);
        });
      });

      it('sync overwrite (protected page update)', async () => {
        const synced = await insertPage({ html: pair.html, text: pair.text, source: 'confluence', remoteVersion: 7 });
        await expectChangedThenResolved(synced, async () => {
          await query(`UPDATE pages SET body_html = '<p>upstream</p>', body_text = 'upstream',
                         version = GREATEST(version + 1, 9), remote_version = 9 WHERE id = $1`, [synced]);
        });
      });

      it('relocation compensation (protected page update)', async () => {
        const relocated = await insertPage({ html: pair.html, text: pair.text });
        await expectChangedThenResolved(relocated, async () => {
          await query(`UPDATE pages SET source = 'standalone', body_html = $2, body_text = $3 WHERE id = $1`,
            [relocated, '<p>original</p>', 'original']);
        });
      });

      // Same-length edits: only the digests under the row lock can see them.
      it.each([
        ['same-length html edit', `UPDATE page_versions SET body_html = '<p>Use &amp;lt;br&amp;gt; hers</p>' WHERE id = $1`],
        ['same-length stored text edit', `UPDATE page_versions SET body_text = 'Use <br> hare' WHERE id = $1`],
        ['retention deletion', 'DELETE FROM page_versions WHERE id = $1'],
      ])('a member of A after the scan: %s → changed', async (_change, edit) => {
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const member = await insertVersion(pageId, { version: 2, html: pair.html, text: pair.text });
        await expectChangedThenResolved(pageId, async () => { await query(edit, [member]); });
      });
    });

    it('a lazy fill of the same id (text-only `xxxx`, filled after the scan and before admission with `<p>&lt;br&gt;</p>` / `<br>`) is found as witness under the lock; page untouched', async () => {
      const pageId = await insertPage({ html: '<p>&amp;lt;br&amp;gt;</p>', text: '<br>', source: 'confluence', remoteVersion: 7 });
      const textOnly = await insertVersion(pageId, { source: 'confluence', version: 5, html: null, text: 'xxxx' });
      const before = await pageRow(pageId);
      const summary = await run({
        hooks: {
          beforeAdmission: async () => { await fillVersionBody(pageId, 5, '<p>&lt;br&gt;</p>', '<br>'); },
        },
      });
      expect(counts(summary).paired_exempt).toBe(1);
      expect(await pageRow(pageId)).toEqual(before);
      expect(await versionRow(textOnly)).toMatchObject({ body_html: '<p>&lt;br&gt;</p>', body_text: '<br>' });
    });

    it('a lazy fill of an all-NULL placeholder after the witness decision blocks on the row lock until commit, then proceeds; a metadata-only insert in that window blocks on the page row and proceeds after commit', async () => {
      const pageId = await insertPage({ html: pair.html, text: pair.text, source: 'confluence', remoteVersion: 7 });
      await upsertVersionMetadata(pageId, 6, 'v6', { editedAt: null, author: null, message: null });
      let fill: Promise<void> | null = null;
      let insert: Promise<void> | null = null;
      const summary = await run({
        hooks: {
          afterDecision: async () => {
            fill = fillVersionBody(pageId, 6, '<p>six</p>', 'six');
            await expectBlockedBackend('%UPDATE page_versions SET body_html%');
            insert = upsertVersionMetadata(pageId, 10, 'v10', { editedAt: null, author: null, message: null });
            await expectBlockedBackend('%INSERT INTO page_versions%');
            const rows = (await query<{ version_number: number; body_html: string | null }>(
              'SELECT version_number, body_html FROM page_versions WHERE page_id = $1 ORDER BY version_number', [pageId],
            )).rows;
            expect(rows).toEqual([{ version_number: 6, body_html: null }]);
          },
        },
      });
      await fill;
      await insert;
      expect(counts(summary).repaired).toBe(1);
      expect((await pageRow(pageId)).body_text).toBe(pair.fixed);
      expect((await query('SELECT version_number, body_text FROM page_versions WHERE page_id = $1 ORDER BY version_number', [pageId])).rows)
        .toEqual([{ version_number: 6, body_text: 'six' }, { version_number: 10, body_text: null }]);
    });

    it('no-write proof: A = {h `<br>`, published `<em>`}, linked witness `<br>`; retention deletes h before the close → changed; the next attempt repairs the published text', async () => {
      const actor = await insertUser();
      const em = preFix('em');
      const br = preFix('br');
      const pageId = await insertPage({ html: em.html, text: em.text });
      const h = await insertVersion(pageId, { version: 2, html: br.html, text: br.text });
      const w = await insertVersion(pageId, { version: 1, html: br.html, text: br.text });
      await insertBaseline(pageId, actor, w);
      const first = await run({
        hooks: { afterScan: async () => { await query('DELETE FROM page_versions WHERE id = $1', [h]); } },
      });
      expect(counts(first)).toMatchObject({ changed: 1 });
      expect((await pageRow(pageId)).body_text).toBe(em.text);
      const second = await run();
      expect(second.outcome).toBe('done');
      expect((await pageRow(pageId)).body_text).toBe(em.fixed);
      expect((await versionRow(w))!.body_text).toBe(br.text);
    });

    it('no-write proof, rule (b) variant: one half of an equal-text split deleted after the scan, a third repairable copy → changed, then repaired', async () => {
      const third = preFix('em', 'Third');
      const pageId = await insertPage({ html: '<p>&amp;lt;br&amp;gt;</p>', text: '<br>' });
      const half = await insertVersion(pageId, { version: 2, html: '<p>&amp;#60;br&amp;#62;</p>', text: '<br>' });
      const thirdId = await insertVersion(pageId, { version: 3, html: third.html, text: third.text });
      const first = await run({
        hooks: { afterScan: async () => { await query('DELETE FROM page_versions WHERE id = $1', [half]); } },
      });
      expect(counts(first)).toMatchObject({ changed: 1 });
      expect((await run()).outcome).toBe('done');
      expect((await pageRow(pageId)).body_text).toBe('&lt;br&gt;');
      expect((await versionRow(thirdId))!.body_text).toBe(third.fixed);
    });

    it('retention attempting to delete the locked h during the close blocks until commit', async () => {
      const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      const h = await insertVersion(pageId, { version: 2, html: pair.html, text: pair.text });
      let deleting: Promise<unknown> | null = null;
      const summary = await run({
        hooks: {
          afterMembersLocked: async () => {
            deleting = query('DELETE FROM page_versions WHERE id = $1', [h]);
            await expectBlockedBackend('DELETE FROM page_versions WHERE id = $1');
          },
        },
      });
      expect(counts(summary).repaired).toBe(1);
      await deleting;
      expect(await versionRow(h)).toBeUndefined();
    });

    for (const order of ['retention holds a row of A', 'retention holds a placeholder'] as const) {
      it(`${order} → the close rolls back at once: zero repair effects and zero success deltas at rollback; after the busy checkpoint the owner is listed, the cursor is past it and a later owner is served`, async () => {
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const member = await insertVersion(pageId, { version: 2, html: pair.html, text: pair.text });
        const placeholder = await insertVersion(pageId, { source: 'confluence', version: 3, html: null, text: null });
        const later = await insertPage();
        const holder = await withHeldClient();
        try {
          await holder.client.query('SELECT 1 FROM page_versions WHERE id = $1 FOR UPDATE',
            [order === 'retention holds a row of A' ? member : placeholder]);
          const pageBefore = await pageRow(pageId);
          const memberBefore = await versionRow(member);
          let atRollback: { page: unknown; member: unknown; totals: unknown } | null = null;
          const summary = await run({
            hooks: {
              beforeCommit: async (step, ownerId) => {
                if (step !== 'checkpoint' || ownerId !== pageId) return;
                atRollback = { page: await pageRow(pageId), member: await versionRow(member), totals: (await state()).passTotals };
              },
            },
          });
          expect(atRollback).toEqual({ page: pageBefore, member: memberBefore, totals: {} });
          const doc = await state();
          expect(doc.unresolved.ids).toEqual([pageId]);
          expect(doc.passTotals).toMatchObject({ busy: 1, repaired: 1 });
          expect(summary.outcome).toBe('retry');
          expect((await pageRow(later)).body_text).toBe(preFix().fixed);
        } finally {
          await holder.done();
        }
      });
    }

    it('A empty: a protected write between Open and the fenced close → changed; none → closed with the page row held FOR SHARE', async () => {
      const quiet = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      const outsider = await withHeldClient();
      let refusal: string | undefined;
      try {
        const summary = await run({
          hooks: {
            beforeCommit: async (step, ownerId) => {
              if (step !== 'fenced_close' || ownerId !== quiet) return;
              refusal = await outsider.client.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE NOWAIT', [quiet])
                .then(() => 'acquired', (error: { code?: string }) => error.code);
            },
          },
        });
        expect(summary.outcome).toBe('done');
        expect(refusal).toBe('55P03');
      } finally {
        await outsider.done();
      }
      await truncateAllTables();
      armBodyTextBackfill();
      const moving = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      const summary = await run({
        hooks: { afterScan: async () => { await query(`UPDATE pages SET title = 'Renamed' WHERE id = $1`, [moving]); } },
      });
      expect(counts(summary)).toMatchObject({ changed: 1 });
    });

    it('an interrupted owner is observed again from Open and ends correct', async () => {
      const pageId = await insertPage({ html: pair.html, text: pair.text });
      const interrupted = await run({ hooks: { afterScan: () => { void stopBodyTextBackfill(); } } });
      expect(interrupted).toMatchObject({ outcome: 'interrupted', interruptCode: 'stopped', counts: {} });
      expect((await pageRow(pageId)).body_text).toBe(pair.text);
      armBodyTextBackfill();
      const opened: number[] = [];
      const resumed = await run({ hooks: { atOpen: (ownerId) => { opened.push(ownerId); } } });
      expect(opened).toEqual([pageId]);
      expect(resumed.outcome).toBe('done');
      expect((await pageRow(pageId)).body_text).toBe(pair.fixed);
    });
  });

  // ─── 6. Bounds ────────────────────────────────────────────────────────────

  describe('6. bounds', () => {
    const MIB = 1024 * 1024;
    const KIB = 1024;
    /**
     * CI-scaled budgets: the same code paths as the production 32 MiB / 8 MiB /
     * 4 MiB bounds, with data a hundred to a thousand times smaller. Real-size
     * evidence: the measurements and the 1,024 MiB container run in the report.
     */
    const SCALED: Partial<BodyTextBackfillLimits> = {
      statementBytes: 64 * KIB, largeColumnBytes: 16 * KIB, windowBytes: 32 * KIB, ceilingBytes: 128 * KIB,
    };

    /** Server-side history rows (no client transfer): `count` affected copies of `<br>`. */
    async function affectedHistory(pageId: number, count: number, padding = 0): Promise<void> {
      await query(
        `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
         SELECT $1, 'local', n, 'v' || n, '<p>&amp;lt;br&amp;gt;</p>' || CASE WHEN $3 > 0 THEN '<!--' || repeat('x', $3) || '-->' ELSE '' END,
                '<br>'
           FROM generate_series(1, $2) AS n`,
        [pageId, count, padding],
      );
    }

    it('D12: 201 affected copies → nothing written, page_too_large still listed at completion; exactly 200 → written', async () => {
      const tooLarge = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      await affectedHistory(tooLarge, 201);
      const atLimit = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      await affectedHistory(atLimit, 200);
      const before = await versionRows(tooLarge);
      const summary = await run();
      expect(await versionRows(tooLarge)).toEqual(before);
      expect(counts(summary)).toMatchObject({ page_too_large: 1, repaired: 200 });
      const doc = await state();
      expect(summary.outcome).toBe('done');
      expect(doc).toMatchObject({ status: 'done', tooLarge: 0, firstCompletedAt: expect.any(String), completedAt: doc.firstCompletedAt });
      expect(await readBodyTextBackfillStatus()).toMatchObject({
        condition: 'done',
        state: { tooLarge: 0, unresolved: { count: 0 }, passTotals: { page_too_large: 1 }, totals: { page_too_large: 1 } },
      });
      expect(await readBodyTextBackfillPages({ limit: 10 })).toMatchObject({
        coverage: { status: 'complete', sincePass: 1, scannedPass: 1 }, total: 1,
        items: [{ pageId: tooLarge, current: true, reason: 'page_too_large', copies: 201 }],
      });
      expect(Date.parse(doc.nextFullPassAfter!)).toBe(Date.parse(doc.passStartedAt!) + 24 * 3600_000);
    });

    it('D12: corrected text one byte over the limit → nothing written, page_too_large; exactly at the limit → written (limit scaled from 64 MiB)', async () => {
      const corrected = Buffer.byteLength('&lt;br&gt;');
      const over = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      await affectedHistory(over, 3);
      const limits = { maxCorrectedBytes: corrected * 3 - 1 };
      const first = await run({ limits });
      expect(counts(first)).toMatchObject({ page_too_large: 1 });
      expect(first.outcome).toBe('done');
      expect(await state()).toMatchObject({ tooLarge: 0, passTotals: { page_too_large: 1 } });
      expect((await versionRows(over)).map((row) => row.body_text)).toEqual(['<br>', '<br>', '<br>']);
      const second = await run({ restart: true, limits: { maxCorrectedBytes: corrected * 3 } });
      expect(counts(second)).toMatchObject({ repaired: 3 });
    });

    it('D12: 180 affected copies far above the statement budget (12 KiB html each, 2.1 MiB stored, budget scaled to 64 KiB) with a few bytes of corrected text → written, not page_too_large, under a corrected-text limit (4 KiB) between their corrected total and their raw input; no statement exceeds the budget', async () => {
      const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      await affectedHistory(pageId, 180, 12 * KIB);
      // D12 limits corrected output only: a raw-input cap at the same value
      // would refuse this page (180 × 10 B corrected, 180 × ~12 KiB raw).
      const maxCorrectedBytes = 4 * KIB;
      const sizes = (await query<{ corrected: string; raw: string }>(
        `SELECT (count(*) * octet_length('&lt;br&gt;'))::text AS corrected,
                sum(octet_length(body_html) + octet_length(body_text))::text AS raw
           FROM page_versions WHERE page_id = $1`, [pageId],
      )).rows[0]!;
      expect(Number(sizes.corrected)).toBeLessThan(maxCorrectedBytes);
      expect(Number(sizes.raw)).toBeGreaterThan(maxCorrectedBytes);
      let maxBytes = 0;
      const summary = await run({
        limits: { ...SCALED, maxCorrectedBytes },
        hooks: { onStatement: (info) => { maxBytes = Math.max(maxBytes, info.bytes); } },
      });
      expect(counts(summary)).toMatchObject({ repaired: 180 });
      expect(counts(summary).page_too_large ?? 0).toBe(0);
      expect(maxBytes).toBeGreaterThan(0);
      expect(maxBytes).toBeLessThanOrEqual(SCALED.statementBytes!);
    });

    it('one affected copy beside 10,000 non-matching rows of the same text length (read window scaled to 100) → written; reads and hashing stay windowed', async () => {
      const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      await affectedHistory(pageId, 1);
      await query(
        `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
         SELECT $1, 'confluence', n, 'v' || n, '<p>abcd</p>', 'abcd' FROM generate_series(1, 10000) AS n`,
        [pageId],
      );
      const heapBefore = process.memoryUsage().heapUsed;
      let heapAtDecision = 0;
      const statements = new Map<string, number>();
      const summary = await run({
        limits: { scanRows: 100 },
        hooks: {
          onStatement: (info) => { statements.set(info.kind, (statements.get(info.kind) ?? 0) + 1); },
          afterDecision: () => { heapAtDecision = process.memoryUsage().heapUsed; },
        },
      });
      expect(counts(summary)).toMatchObject({ repaired: 1, no_ampersand: 10_001 });
      // 10,000 candidates hashed in windows of at most 100 ids.
      expect(statements.get('witness_versions')).toBeGreaterThanOrEqual(100);
      expect(heapAtDecision - heapBefore).toBeLessThan(64 * MIB);
    }, 60_000);

    it('96 outside copies of 16 KiB with a text length occurring in A and the only witness in a late hash group (budget scaled to 512 KiB) → found; no statement exceeds the budget', async () => {
      const pad = 16 * KIB - 5;
      const limits = { statementBytes: 512 * KIB };
      const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      await query(
        `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
         VALUES ($1, 'local', 1, 'A', '<p>&amp;lt;br&amp;gt; ' || repeat('y', $2) || '</p>', '<br> ' || repeat('y', $2))`,
        [pageId, pad],
      );
      await query(
        `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
         SELECT $1, 'confluence', n, 'v' || n, '<p>z</p>', repeat('q', $2 + 5) FROM generate_series(1, 95) AS n`,
        [pageId, pad],
      );
      await query(
        `INSERT INTO page_versions (id, page_id, source, version_number, title, body_html, body_text)
         VALUES ('ffffffff-ffff-4fff-bfff-ffffffffffff', $1, 'confluence', 200, 'late', '<p>z</p>', '<br> ' || repeat('y', $2))`,
        [pageId, pad],
      );
      const witnessStatements: number[] = [];
      let maxBytes = 0;
      const summary = await run({
        limits,
        hooks: {
          onStatement: (info) => {
            maxBytes = Math.max(maxBytes, info.bytes);
            if (info.kind === 'witness_versions') witnessStatements.push(info.bytes);
          },
        },
      });
      expect(counts(summary)).toMatchObject({ paired_exempt: 1 });
      expect(witnessStatements.length).toBeGreaterThanOrEqual(3);
      expect(maxBytes).toBeLessThanOrEqual(limits.statementBytes);
    });

    it('a page with very many NULL placeholders is drained server-side and repaired', async () => {
      const pageId = await insertPage({ html: pair().html, text: pair().text, source: 'confluence', remoteVersion: 7 });
      await query(
        `INSERT INTO page_versions (page_id, source, version_number, title)
         SELECT $1, 'confluence', n, 'v' || n FROM generate_series(1, 5000) AS n`,
        [pageId],
      );
      const summary = await run();
      expect(counts(summary).repaired).toBe(1);
    });

    it('a published column that grows past the ceiling between metadata and load is never transferred → changed', async () => {
      const pageId = await insertPage({ html: pair().html, text: pair().text });
      const loaded: string[] = [];
      const summary = await run({
        limits: { ceilingBytes: 4096 },
        hooks: {
          onStatement: async (info) => {
            if (info.kind === 'load_page' && info.ownerId === pageId) {
              await query(`UPDATE pages SET body_html = $2 WHERE id = $1`, [pageId, `<p>&amp;${'g'.repeat(5000)}</p>`]);
            }
          },
          onLoad: (info) => { loaded.push(info.key); },
        },
      });
      expect(loaded).toEqual([]);
      expect(summary.bytesLoaded).toBe(0);
      expect(counts(summary)).toMatchObject({ changed: 1 });
    });

    it('an owner with very many current rows does not block and keeps memory bounded', async () => {
      const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      await query(
        `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
         SELECT $1, 'local', n, 'v' || n, '<p>A &amp; B ' || n || '</p>', 'A & B ' || n FROM generate_series(1, 1000) AS n`,
        [pageId],
      );
      const heapBefore = process.memoryUsage().heapUsed;
      let heapAfterScan = 0;
      const summary = await run({ limits: { scanRows: 100 }, hooks: { afterScan: () => { heapAfterScan = process.memoryUsage().heapUsed; } } });
      expect(counts(summary)).toMatchObject({ current: 1000, owners: 1 });
      expect(heapAfterScan - heapBefore).toBeLessThan(64 * MIB);
    }, 60_000);

    it('heartbeat during a long observation keeps the lease: no takeover while healthy', async () => {
      const pageId = await insertPage();
      await insertVersion(pageId, { version: 2, html: pair().html, text: pair().text });
      const other = await replica();
      try {
        let seqBefore = 0;
        let takeover: BodyTextBackfillSummary | null = null;
        const summary = await run({
          limits: { heartbeatMs: 0 },
          hooks: {
            atOpen: async () => { seqBefore = (await state()).seq; },
            afterScan: async () => {
              await patchState({}, '14 minutes');
              takeover = await other.run();
            },
          },
        });
        expect(takeover).toMatchObject({ outcome: 'already_running' });
        expect(summary.outcome).toBe('done');
        expect((await state()).seq).toBeGreaterThan(seqBefore + 2);
      } finally {
        await other.close();
      }
    });

    it('D4/D10 (bounds scaled: large 16 KiB, ceiling 128 KiB): a column one byte over the large bound and one exactly at the ceiling are each parsed alone and repaired; one byte over the ceiling is oversized and never loaded', async () => {
      const head = '<p>&amp;lt;br&amp;gt;</p><!--';
      const tail = '-->';
      const large = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      const atCeiling = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      const over = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      for (const [pageId, total] of [[large, 16 * KIB + 1], [atCeiling, 128 * KIB], [over, 128 * KIB + 1]] as const) {
        await query(
          `UPDATE pages SET body_html = $2 || repeat('x', $3) || $4, body_text = '<br>' WHERE id = $1`,
          [pageId, head, total - head.length - tail.length, tail],
        );
      }
      const requests: [number, string[]][] = [];
      const loaded: number[] = [];
      const summary = await run({
        limits: SCALED,
        hooks: {
          beforeParserRequest: (ownerId, keys) => { requests.push([ownerId, keys]); },
          onLoad: (info) => { loaded.push(info.ownerId); },
        },
      });
      expect((await pageRow(large)).body_text).toBe('&lt;br&gt;');
      expect((await pageRow(atCeiling)).body_text).toBe('&lt;br&gt;');
      expect((await pageRow(over)).body_text).toBe('<br>');
      expect(loaded).toEqual([large, atCeiling]);
      expect(requests).toEqual([[large, ['p:']], [atCeiling, ['p:']]]);
      expect(counts(summary)).toMatchObject({ oversized: 1, repaired: 2 });
    });

    it('D4 (scaled): on one owner a large + 1 B pair and a small pair that together fit the ordinary window are still two parser requests, the large one alone', async () => {
      const head = '<p>&amp;lt;br&amp;gt;</p><!--';
      const tail = '-->';
      const small = preFix('em', 'Draft');
      const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain', draftHtml: small.html, draftText: small.text });
      await query(
        `UPDATE pages SET body_html = $2 || repeat('x', $3) || $4, body_text = '<br>' WHERE id = $1`,
        [pageId, head, 16 * KIB + 1 - head.length - tail.length, tail],
      );
      const together = 16 * KIB + 1 + Buffer.byteLength('<br>') + Buffer.byteLength(small.html) + Buffer.byteLength(small.text);
      expect(together).toBeLessThanOrEqual(SCALED.windowBytes!);
      const requests: string[][] = [];
      const summary = await run({ limits: SCALED, hooks: { beforeParserRequest: (_ownerId, keys) => { requests.push(keys); } } });
      expect(requests).toEqual([['p:'], ['d:']]);
      expect(counts(summary)).toMatchObject({ repaired: 2 });
    });

    describe('the run-owned parser process (T1.18)', () => {
      /** About 1.6 MiB of html whose parse takes far longer than the scaled request limit. */
      const slowHtml = `<div>${'<span>&amp;lt;x&amp;gt;</span>'.repeat(50_000)}</div>`;

      type SentMessage = { type: string; pairs?: { key: string }[] };

      /**
       * Observes every parser process the job starts: `exited` once one has
       * ended (recorded before the job's own listener sees it), and every
       * message the job sends to one.
       */
      function observeParsers(events: string[], onSend: (message: SentMessage) => void = () => undefined): void {
        spawned.hook = (child) => {
          child.once('exit', () => { events.push('exited'); });
          const send = child.send.bind(child) as (...args: unknown[]) => boolean;
          child.send = ((message: unknown, ...rest: unknown[]) => {
            onSend(message as SentMessage);
            return send(message, ...rest);
          }) as typeof child.send;
        };
      }

      it('stop during the handshake (before any row is sent) terminates the cold parser, returns after it has ended; nothing recorded', async () => {
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        await insertVersion(pageId, { version: 2, html: slowHtml, text: 'x' });
        const events: string[] = [];
        const rowRequests: string[][] = [];
        observeParsers(events, (message) => {
          if (message.type === 'classify' && message.pairs?.[0]?.key !== 'canary') rowRequests.push(message.pairs!.map((p) => p.key));
        });
        let stopped: Promise<number> | null = null;
        const summary = await run({
          hooks: {
            beforeParserRequest: () => {
              setImmediate(() => { stopped = stopBodyTextBackfill().then(() => events.push('stop returned')); });
            },
          },
        });
        await stopped;
        expect(rowRequests).toEqual([]);
        expect(summary.outcome).toBe('interrupted');
        expect(counts(summary)).toEqual({});
        expect(events[0]).toBe('exited');
        expect(events.at(-1)).toBe('stop returned');
        expect(await state()).toMatchObject({ cursor: 0, passTotals: {}, owner: null });
      });

      it('stop after a healthy parser received the row request terminates it mid-parse and returns only after it has ended; no owner checkpoint', async () => {
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        await insertVersion(pageId, { version: 2, html: slowHtml, text: 'x' });
        const events: string[] = [];
        const posted: string[] = [];
        let stopped: Promise<number> | null = null;
        observeParsers(events, (message) => {
          if (message.type !== 'classify') return;
          const key = message.pairs?.[0]?.key ?? '';
          posted.push(key);
          // The canary was answered (the parser is healthy) and the row request is sent.
          if (key !== 'canary' && !stopped) {
            setImmediate(() => { stopped = stopBodyTextBackfill().then(() => events.push('stop returned')); });
          }
        });
        const summary = await run();
        await stopped;
        expect(posted[0]).toBe('canary');
        expect(posted.filter((key) => key !== 'canary')).toHaveLength(1);
        expect(summary.outcome).toBe('interrupted');
        expect(counts(summary)).toEqual({});
        expect(events[0]).toBe('exited');
        expect(events.at(-1)).toBe('stop returned');
        expect(await state()).toMatchObject({ cursor: 0, passTotals: {}, owner: null });
      });

      it('a window over the request limit is requested again one pair per request on replaced parsers: the pair that never answers is unevaluable, the other repaired (controlled entry, 3 s limit)', async () => {
        // A controlled entry: the real parser module, except that a request
        // holding the marker text is never answered. The deadline only has to
        // expire against that request; the ordinary pair has seconds of
        // headroom on a fresh parser.
        const marker = 'zz-stall-1965';
        const entry = interceptingEntry(`
          let stalled = false;
          incoming = (message) => {
            if (message.type === 'part' && message.data === ${JSON.stringify(marker)}) stalled = true;
            return !(message.type === 'classify' && stalled);
          };
        `);
        const good = preFix();
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const stalled = await insertVersion(pageId, { version: 2, html: '<p>&amp;lt;stall&amp;gt;</p>', text: marker });
        const fast = await insertVersion(pageId, { version: 3, html: good.html, text: good.text });
        const events: string[] = [];
        observeParsers(events);
        const requests: string[][] = [];
        const summary = await run({
          limits: { requestTimeoutMs: 3_000 },
          parserEntry: entry.url,
          hooks: { beforeParserRequest: (_ownerId, keys) => { requests.push(keys); } },
        });
        const both = [`v:${fast}`, `v:${stalled}`].sort();
        expect(requests).toHaveLength(3);
        expect([...requests[0]!].sort()).toEqual(both);
        expect(requests.slice(1).map((keys) => keys.length)).toEqual([1, 1]);
        expect(requests.slice(1).flat().sort()).toEqual(both);
        expect(counts(summary)).toMatchObject({ unevaluable: 1, repaired: 1 });
        expect((await versionRow(fast))!.body_text).toBe(good.fixed);
        expect((await versionRow(stalled))!.body_text).toBe(marker);
        // The timed-out window's parser and the stalled pair's parser were replaced.
        expect(events.filter((event) => event === 'exited').length).toBeGreaterThanOrEqual(2);
        // Each pair was handed over once: the repeated requests add nothing.
        const loaded = Buffer.byteLength('<p>&amp;lt;stall&amp;gt;</p>') + Buffer.byteLength(marker)
          + Buffer.byteLength(good.html) + Buffer.byteLength(good.text);
        expect(summary.bytesLoaded).toBe(loaded);
      }, 60_000);
    });

    describe('parser process: release, free heap, streamed pairs, staged results (#2117)', () => {
      const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
      const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

      /** An affected pair of `repeats` sentences: html 28 B, stored text 14 B and corrected text 20 B per sentence. */
      function wordy(word: string, repeats: number): { html: string; text: string; fixed: string } {
        return {
          html: `<p>${`Use &amp;lt;${word}&amp;gt; here `.repeat(repeats)}</p>`,
          text: Array.from({ length: repeats }, () => `Use <${word}> here`).join(' '),
          fixed: Array.from({ length: repeats }, () => `Use &lt;${word}&gt; here`).join(' '),
        };
      }

      /** A pair that is already current, of the given byte lengths (html padded by a comment). */
      function currentPair(htmlBytes: number, textBytes: number): { html: string; text: string } {
        const body = `<p>${'q'.repeat(textBytes - 4)} &amp; z</p>`;
        return { html: `${body}<!--${'p'.repeat(htmlBytes - body.length - 7)}-->`, text: `${'q'.repeat(textBytes - 4)} & z` };
      }

      /** Scaled so that a streamed column spans several slices. */
      const STREAMED: Partial<BodyTextBackfillLimits> = { ...SCALED, streamSliceChars: 4096 };
      /** html 21 KiB (above the scaled large bound of 16 KiB) and stored text 11 KiB. */
      const streamedPair = (word: string) => wordy(word, 760);

      /** The open slice transactions of the job, as `pid:xact_start`. */
      async function openStreams(): Promise<string[]> {
        return (await query<{ tx: string }>(
          `SELECT pid::text || ':' || xact_start::text AS tx FROM pg_stat_activity
            WHERE datname = current_database() AND state = 'idle in transaction' AND query LIKE 'SELECT substr(%'`,
        )).rows.map((row) => row.tx);
      }

      function residualLines(): Record<string, unknown>[] {
        const lines: Record<string, unknown>[] = [];
        vi.spyOn(logger, 'warn').mockImplementation(((fields: Record<string, unknown>, message?: string) => {
          if (message === 'body_text backfill residual') lines.push(fields);
        }) as never);
        return lines;
      }

      it('T1.15: the parser is released before a close whose corrected text exceeds one (scaled) window, and the next owner is repaired by a fresh parser; at or below the window it is kept', async () => {
        // Four copies of 10 KiB corrected text (40 KiB > the 32 KiB window); each pair is a request of its own.
        const large = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const words = ['br', 'hr', 'em', 'tt'];
        const ids: string[] = [];
        for (const [index, word] of words.entries()) {
          const pair = wordy(word, 500);
          ids.push(await insertVersion(large, { version: index + 2, html: pair.html, text: pair.text }));
        }
        const later = await insertPage();
        const pids: number[] = [];
        spawned.hook = (child) => { pids.push(child.pid!); };
        let aliveAtClose: boolean | null = null;
        const summary = await run({
          limits: SCALED,
          hooks: { beforeAdmission: (ownerId) => { if (ownerId === large) aliveAtClose = alive(pids.at(-1)!); } },
        });
        expect(aliveAtClose).toBe(false);
        expect(pids).toHaveLength(2);
        expect(summary.parser).toEqual({ starts: 2, heapLimitMib: 304 });
        expect(counts(summary)).toMatchObject({ repaired: 5, owners: 2 });
        expect(summary.held!.maxCorrectedBytes).toBe(words.reduce((sum, word) => sum + bytes(wordy(word, 500).fixed), 0));
        for (const [index, word] of words.entries()) expect((await versionRow(ids[index]!))!.body_text).toBe(wordy(word, 500).fixed);
        expect((await pageRow(later)).body_text).toBe(preFix().fixed);

        // Control: three copies (30 KiB) stay within the window, and one parser serves both owners.
        await truncateAllTables();
        const small = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        for (const [index, word] of words.slice(0, 3).entries()) {
          const pair = wordy(word, 500);
          await insertVersion(small, { version: index + 2, html: pair.html, text: pair.text });
        }
        await insertPage();
        pids.length = 0;
        const kept = await run({ limits: SCALED });
        expect(counts(kept)).toMatchObject({ repaired: 4, owners: 2 });
        expect(pids).toHaveLength(1);
        expect(kept.parser!.starts).toBe(1);
      }, 60_000);

      it('T1.16: free heap below the need refuses the claim (parent_heap_limit) before anything is written: no state row → the neutral new document; an existing row → byte-identical; no parser starts', async () => {
        const pageId = await insertPage();
        const before = await pageRow(pageId);
        // 223 MiB free: one below the need.
        const low = () => ({ heap_size_limit: 300 * MIB, used_heap_size: 77 * MIB });
        const terminal: Record<string, unknown>[] = [];
        vi.spyOn(logger, 'error').mockImplementation(((fields: Record<string, unknown>, message?: string) => {
          if (message === 'body_text backfill run finished') terminal.push(fields);
        }) as never);
        const starts: number[] = [];
        spawned.hook = (child) => { starts.push(child.pid!); };
        const refused: unknown = await run({ heapStatistics: low }).catch((error: unknown) => error);
        expect(refused).toMatchObject({ name: 'BodyTextBackfillError', code: 'parent_heap_limit', phase: 'claim' });
        const heap = { limitMib: 300, usedAtClaimMib: 77, peakUsedMib: 77, neededFreeMib: 224 };
        expect(terminal).toEqual([expect.objectContaining({
          outcome: 'failed', code: 'parent_heap_limit', failedPhase: 'claim', parentHeap: heap,
          parser: { starts: 0, heapLimitMib: null },
        })]);
        expect(starts).toEqual([]);
        // The bootstrap inserted the neutral document before the claim; the refused claim wrote nothing.
        expect(await state()).toEqual({
          v: 1, status: 'new', owner: null, lastOwner: null, seq: 0, pass: 0, passStartedAt: null,
          highWater: 0, phase: 'scan', cursor: 0,
          unresolved: { ids: [], overflow: false, count: 0, sample: [] },
          tooLarge: 0, nextFullPassAfter: null, overflowBackoffMs: null,
          firstCompletedAt: null, completedAt: null, passTotals: {}, totals: {},
        });
        expect(await pageRow(pageId)).toEqual(before);

        // Exactly the need is enough: the same backend claims and repairs.
        const enough = await run({ heapStatistics: () => ({ heap_size_limit: 301 * MIB, used_heap_size: 77 * MIB }) });
        expect(enough).toMatchObject({ outcome: 'done', parentHeap: { limitMib: 301, usedAtClaimMib: 77, neededFreeMib: 224 } });
        expect(counts(enough).repaired).toBe(1);

        // An existing state row: a tick that would not write answers as before; a claim that would is refused and leaves the row byte-identical.
        const row = async () => (await query<Record<string, unknown>>(
          'SELECT setting_value, updated_at::text AS updated_at FROM admin_settings WHERE setting_key = $1',
          [BODY_TEXT_BACKFILL_STATE_KEY],
        )).rows[0];
        const stored = await row();
        expect(await run({ heapStatistics: low })).toMatchObject({ outcome: 'already_completed', parentHeap: { usedAtClaimMib: null } });
        await expect(run({ restart: true, heapStatistics: low })).rejects.toMatchObject({ code: 'parent_heap_limit' });
        expect(await row()).toEqual(stored);
        expect(terminal).toHaveLength(2);
      });

      it('T1.17 (a): a streamed pair is read in slices, in order, on one connection inside one transaction; no statement exceeds the budget; the backend never holds a whole column; the pair is repaired', async () => {
        const pair = streamedPair('br');
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const versionId = await insertVersion(pageId, { version: 2, html: pair.html, text: pair.text });
        const slices: { field: string; from: number; units: number }[] = [];
        const statements: { kind: string; bytes: number }[] = [];
        const transactions = new Set<string>();
        const loaded: string[] = [];
        const summary = await run({
          limits: STREAMED,
          hooks: {
            onStatement: (info) => { statements.push({ kind: info.kind, bytes: info.bytes }); },
            onLoad: (info) => { loaded.push(info.key); },
            onStreamSlice: async (info) => {
              slices.push({ field: info.field, from: info.from, units: info.units });
              transactions.add((await openStreams()).join(','));
            },
          },
        });
        expect(slices.map((slice) => [slice.field, slice.from])).toEqual([
          ['html', 1], ['html', 4097], ['html', 8193], ['html', 12289], ['html', 16385], ['html', 20481],
          ['text', 1], ['text', 4097], ['text', 8193],
        ]);
        // One connection, one transaction for all nine statements.
        expect([...transactions]).toEqual([expect.stringMatching(/^\d+:[^,]+$/)]);
        expect(await openStreams()).toEqual([]);
        // The largest string the backend held of the pair is one slice.
        expect(Math.max(...slices.map((slice) => slice.units))).toBe(4096);
        expect(pair.html.length).toBeGreaterThan(5 * 4096);
        const streamed = statements.filter((statement) => statement.kind === 'stream_version');
        expect(streamed.map((statement) => statement.bytes)).toEqual([
          ...Array.from({ length: 6 }, () => bytes(pair.html)), ...Array.from({ length: 3 }, () => bytes(pair.text)),
        ]);
        expect(Math.max(...statements.map((statement) => statement.bytes))).toBeLessThanOrEqual(SCALED.statementBytes!);
        expect(statements.map((statement) => statement.kind)).not.toContain('load_versions');
        expect(loaded).toEqual([`v:${versionId}`]);
        expect(summary.bytesLoaded).toBe(bytes(pair.html) + bytes(pair.text));
        expect(summary.held).toMatchObject({ largeTransfers: 1, largestTextTakenBytes: bytes(pair.fixed) });
        expect(counts(summary)).toMatchObject({ repaired: 1, owners: 1 });
        expect((await versionRow(versionId))!.body_text).toBe(pair.fixed);
        expect(await state()).toMatchObject({ status: 'done', cursor: 0, unresolved: { ids: [] } });
        expect(await outcomeRows()).toEqual([]);
      });

      it('T1.17 (b, e): an affected pair replaced after its first html slice by another affected pair of equal byte lengths is classified as the pair that was read (never a mix): the owner is changed, nothing is written, and the next run repairs the new pair; the writer is not blocked by the open stream', async () => {
        const old = streamedPair('br');
        const replacement = streamedPair('hr');
        expect([bytes(replacement.html), bytes(replacement.text)]).toEqual([bytes(old.html), bytes(old.text)]);
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const versionId = await insertVersion(pageId, { version: 2, html: old.html, text: old.text });
        let updateMs = -1;
        let streamOpenAfterUpdate = false;
        const first = await run({
          limits: STREAMED,
          hooks: {
            onStreamSlice: async (info) => {
              if (info.field !== 'html' || info.from !== 1) return;
              const started = performance.now();
              await query('UPDATE page_versions SET body_html = $2, body_text = $3 WHERE id = $1',
                [versionId, replacement.html, replacement.text]);
              updateMs = performance.now() - started;
              streamOpenAfterUpdate = (await openStreams()).length === 1;
            },
          },
        });
        // (e) The writer committed while the stream's transaction was open, far inside the lock deadline.
        expect(updateMs).toBeGreaterThanOrEqual(0);
        expect(updateMs).toBeLessThan(2_000);
        expect(streamOpenAfterUpdate).toBe(true);
        // A mix of the two pairs would be `diverged` and close the owner empty.
        expect(counts(first)).toEqual({ changed: 1 });
        expect(first.outcome).toBe('retry');
        expect(await versionRow(versionId)).toMatchObject({ body_html: replacement.html, body_text: replacement.text });
        expect(await state()).toMatchObject({ status: 'idle', phase: 'retry', unresolved: { ids: [pageId] } });
        // `changed` is not a decision about the page: no outcome row, then or after the repair.
        expect(await outcomeRows()).toEqual([]);
        const second = await run({ limits: STREAMED });
        expect(counts(second)).toMatchObject({ repaired: 1, owners: 1 });
        expect((await versionRow(versionId))!.body_text).toBe(replacement.fixed);
        expect(await state()).toMatchObject({ status: 'done', unresolved: { ids: [] } });
        expect(await outcomeRows()).toEqual([]);
      });

      it('T1.17 (c): the same replacement beside a second affected member repairs neither in the first run (no partial repair) and both in the next', async () => {
        const old = streamedPair('br');
        const replacement = streamedPair('hr');
        const member = preFix('code');
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const versionId = await insertVersion(pageId, { id: uuid(1), version: 2, html: old.html, text: old.text });
        const memberId = await insertVersion(pageId, { id: uuid(2), version: 3, html: member.html, text: member.text });
        const first = await run({
          limits: STREAMED,
          hooks: {
            onStreamSlice: async (info) => {
              if (info.field !== 'html' || info.from !== 1) return;
              await query('UPDATE page_versions SET body_html = $2, body_text = $3 WHERE id = $1',
                [versionId, replacement.html, replacement.text]);
            },
          },
        });
        expect(counts(first)).toEqual({ changed: 1 });
        expect((await versionRow(versionId))!.body_text).toBe(replacement.text);
        expect((await versionRow(memberId))!.body_text).toBe(member.text);
        expect(await outcomeRows()).toEqual([]);
        const second = await run({ limits: STREAMED });
        expect(counts(second)).toMatchObject({ repaired: 2, owners: 1 });
        expect((await versionRow(versionId))!.body_text).toBe(replacement.fixed);
        expect((await versionRow(memberId))!.body_text).toBe(member.fixed);
        expect(await outcomeRows()).toEqual([]);
      });

      it('T1.17 (d): replaced by a pair that is current: the first run is changed, the next counts it current, and nothing is ever written', async () => {
        const old = streamedPair('br');
        const replacement = currentPair(bytes(old.html), bytes(old.text));
        expect([bytes(replacement.html), bytes(replacement.text)]).toEqual([bytes(old.html), bytes(old.text)]);
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const versionId = await insertVersion(pageId, { version: 2, html: old.html, text: old.text });
        const first = await run({
          limits: STREAMED,
          hooks: {
            onStreamSlice: async (info) => {
              if (info.field !== 'html' || info.from !== 1) return;
              await query('UPDATE page_versions SET body_html = $2, body_text = $3 WHERE id = $1',
                [versionId, replacement.html, replacement.text]);
            },
          },
        });
        expect(counts(first)).toEqual({ changed: 1 });
        const stored = await versionRow(versionId);
        expect(stored).toMatchObject({ body_html: replacement.html, body_text: replacement.text });
        const second = await run({ limits: STREAMED });
        expect(counts(second)).toMatchObject({ current: 1, owners: 1 });
        expect(counts(second).repaired ?? 0).toBe(0);
        expect(await versionRow(versionId)).toEqual(stored);
        expect(await outcomeRows()).toEqual([]);
      });

      it('T1.17 (f): a transfer that outlives its (scaled) deadline makes the owner busy; the parser is discarded, nothing is counted as loaded for it, and a later owner is repaired', async () => {
        const pair = streamedPair('br');
        const slow = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const versionId = await insertVersion(slow, { version: 2, html: pair.html, text: pair.text });
        const later = await insertPage();
        const loaded: number[] = [];
        const slice = pause();
        spawned.hook = (child) => { child.once('exit', slice.release); };
        const summary = await run({
          // 3 s: every other transaction of the run (claim, reads, closes, release) must finish inside it.
          limits: { ...STREAMED, transactionTimeoutMs: 3_000 },
          hooks: {
            onLoad: (info) => { loaded.push(info.ownerId); },
            onStreamSlice: async (info) => {
              // Keep the first slice until the deadline kills its parser.
              if (info.ownerId === slow && info.field === 'html' && info.from === 1) {
                await slice.hook();
              }
            },
          },
        });
        expect(counts(summary)).toMatchObject({ busy: 1, repaired: 1 });
        expect(counts(summary).unevaluable ?? 0).toBe(0);
        expect(summary.parser!.starts).toBe(2);
        expect(loaded).toEqual([later]);
        expect(summary.bytesLoaded).toBe(bytes(preFix().html) + bytes(preFix().text));
        expect((await versionRow(versionId))!.body_text).toBe(pair.text);
        expect((await pageRow(later)).body_text).toBe(preFix().fixed);
        expect(await state()).toMatchObject({ status: 'idle', phase: 'retry', unresolved: { ids: [slow] } });
        expect(await openStreams()).toEqual([]);
        // `busy` is not a decision about the page either.
        expect(await outcomeRows()).toEqual([]);
      }, 60_000);

      it('T1.17 (h) (PR review A2): a slice read whose answer is withheld past the (scaled) transfer deadline does not hold the run: at expiry the checkout is destroyed with its transaction, the owner is busy, a later owner is repaired and the run has ended while the answer is still withheld; the late answer changes nothing and the next run repairs the pair', async () => {
        const pair = streamedPair('br');
        const slow = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const versionId = await insertVersion(slow, { version: 2, html: pair.html, text: pair.text });
        const later = await insertPage();
        const loaded: number[] = [];
        // The slice statement of a history pair (the text of `openStreams` does not contain it).
        await withWithheldAnswer('SELECT substr(pv.body_html', async (held) => {
          // Only a diagnostic bound for cold parser starts and the other owner.
          // The transfer itself must abandon the checkout at its original deadline.
          const watchdog = Promise.withResolvers<never>();
          const timer = setTimeout(() => watchdog.reject(new Error('Backfill did not finish with the slice withheld')), 60_000);
          const transferMs = 3_000;
          const beforeSliceMs = 1_000;
          const running = run({
            limits: { ...STREAMED, transactionTimeoutMs: transferMs },
            hooks: {
              onLoad: (info) => { loaded.push(info.ownerId); },
              beforeParserRequest: (_ownerId, keys) => {
                if (keys.includes(`v:${versionId}`)) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
              },
              onStatement: ({ kind }) => {
                // Charge time to the already-armed transfer BEFORE sending the
                // slice. A fresh full budget on arrival must fail this test.
                if (kind === 'stream_version' && vi.isFakeTimers()) vi.advanceTimersByTime(beforeSliceMs);
              },
            },
          });
          const completed = Promise.race([running, watchdog.promise]);
          try {
            expect(await Promise.race([held.withheld, completed]), 'run ended before the slice').toBeUndefined();
            // pg emits release synchronously on discard; the proxy sees the
            // socket close asynchronously. Check both, not elapsed wall time.
            const released = vi.fn();
            const pool = getPool();
            pool.on('release', released);
            try {
              vi.advanceTimersByTime(transferMs - beforeSliceMs - 1);
              expect(released).not.toHaveBeenCalled();
              expect(held.abandoned()).toBe(0);
              vi.advanceTimersByTime(1);
              expect(released).toHaveBeenCalledWith(expect.any(Error), expect.anything());
            } finally {
              pool.off('release', released);
              vi.useRealTimers();
            }
            await expect.poll(held.abandoned, { timeout: 5_000 }).toBe(1);
            // The whole run must still end without releasing the answer.
            const summary = await completed;
            expect(held.count()).toBe(1);
            // The job closed the connection of the unanswered read itself (it was not rolled back and reused).
            expect(held.abandoned()).toBe(1);
            expect(counts(summary)).toMatchObject({ busy: 1, repaired: 1 });
            expect(counts(summary).unevaluable ?? 0).toBe(0);
            expect(summary.parser!.starts).toBe(2);
            expect(loaded).toEqual([later]);
            expect(summary.bytesLoaded).toBe(bytes(preFix().html) + bytes(preFix().text));
            expect((await versionRow(versionId))!.body_text).toBe(pair.text);
            expect((await pageRow(later)).body_text).toBe(preFix().fixed);
            expect(await state()).toMatchObject({ status: 'idle', phase: 'retry', unresolved: { ids: [slow] } });
            // The snapshot transaction went with its connection.
            await expect.poll(openStreams, { timeout: 5_000, interval: 20 }).toEqual([]);
            expect(await outcomeRows()).toEqual([]);
          } finally {
            vi.useRealTimers();
            clearTimeout(timer);
            held.release();
            await running.catch(() => undefined);
          }
          // Read back after release: the late answer reached nobody.
          expect((await versionRow(versionId))!.body_text).toBe(pair.text);
          expect(loaded).toEqual([later]);
        });
        const second = await run({ limits: STREAMED });
        expect(counts(second)).toMatchObject({ repaired: 1 });
        expect((await versionRow(versionId))!.body_text).toBe(pair.fixed);
      }, 90_000);

      it('T1.17 (i) (PR review A2): a transfer step that completes only after the run has returned sends no statement, loads nothing and rejects nowhere', async () => {
        const pair = streamedPair('br');
        const slow = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const versionId = await insertVersion(slow, { version: 2, html: pair.html, text: pair.text });
        const gate = pause();
        const loaded: number[] = [];
        const slices: number[] = [];
        const rejections: unknown[] = [];
        const onRejection = (reason: unknown): void => { rejections.push(reason); };
        process.on('unhandledRejection', onRejection);
        try {
          const running = run({
            limits: { ...STREAMED, transactionTimeoutMs: 3_000 },
            hooks: {
              onLoad: (info) => { loaded.push(info.ownerId); },
              onStreamSlice: async (info) => {
                slices.push(info.from);
                // Withheld until the test releases it, after the run.
                await gate.hook();
              },
            },
          });
          let timer: NodeJS.Timeout | undefined;
          const first = await Promise.race([
            running,
            new Promise<'still_running'>((resolve) => { timer = setTimeout(() => { resolve('still_running'); }, 15_000); }),
          ]);
          clearTimeout(timer);
          let statements: ReturnType<typeof vi.spyOn> | null = null;
          try {
            expect(first).not.toBe('still_running');
            expect(counts(first as BodyTextBackfillSummary)).toEqual({ busy: 1 });
            expect(await openStreams()).toEqual([]);
            expect(await state()).toMatchObject({ status: 'idle', phase: 'retry', unresolved: { ids: [slow] } });
            statements = vi.spyOn(pg.Client.prototype, 'query');
          } finally {
            gate.release();
            await running.catch(() => undefined);
          }
          // Drain the released hook's promise chain and the unhandled-rejection turn.
          await nextTurn();
          expect(statements.mock.calls).toEqual([]);
          statements.mockRestore();
          expect(slices).toEqual([1]);
          expect(loaded).toEqual([]);
          expect(rejections).toEqual([]);
          expect((await versionRow(versionId))!.body_text).toBe(pair.text);
        } finally {
          process.off('unhandledRejection', onRejection);
        }
      }, 60_000);

      it('T1.17 (g): a page pair and a history pair above the statement budget (two statements each on dev) are streamed inside one snapshot each and repaired', async () => {
        const published = preFix('br');
        const history = preFix('code');
        const pageId = await insertPage({ html: published.html, text: published.text });
        const versionId = await insertVersion(pageId, { version: 2, html: history.html, text: history.text });
        const statementBytes = 40;
        expect(bytes(published.html) + bytes(published.text)).toBeGreaterThan(statementBytes);
        expect(bytes(history.html) + bytes(history.text)).toBeGreaterThan(statementBytes);
        const kinds: string[] = [];
        const requests: string[][] = [];
        const transactions: string[][] = [];
        const summary = await run({
          limits: { statementBytes, streamSliceChars: 16 },
          hooks: {
            onStatement: (info) => {
              kinds.push(info.kind);
              if (info.kind.startsWith('stream_')) expect(info.bytes).toBeLessThanOrEqual(statementBytes);
            },
            beforeParserRequest: (_ownerId, keys) => { requests.push(keys); },
            onStreamSlice: async () => { transactions.push(await openStreams()); },
          },
        });
        expect(kinds).toContain('stream_page');
        expect(kinds).toContain('stream_version');
        expect(kinds).not.toContain('load_page');
        expect(kinds).not.toContain('load_versions');
        expect(requests).toEqual([['p:'], [`v:${versionId}`]]);
        // Every slice of a pair saw exactly one open stream transaction; the two pairs used one each.
        expect(transactions.every((open) => open.length === 1)).toBe(true);
        expect(new Set(transactions.flat()).size).toBe(2);
        expect(counts(summary)).toMatchObject({ repaired: 2, owners: 1 });
        expect((await pageRow(pageId)).body_text).toBe(published.fixed);
        expect((await versionRow(versionId))!.body_text).toBe(history.fixed);
        expect(await outcomeRows()).toEqual([]);
      });

      it('T1.17 (h): a current pair replaced after its first html slice by an affected pair of equal byte lengths is counted current (the version that was read) and not written; a second affected member is repaired in the same run; the next pass repairs the replaced copy', async () => {
        const replacement = streamedPair('hr');
        const read = currentPair(bytes(replacement.html), bytes(replacement.text));
        const member = preFix('code');
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const versionId = await insertVersion(pageId, { id: uuid(1), version: 2, html: read.html, text: read.text });
        const memberId = await insertVersion(pageId, { id: uuid(2), version: 3, html: member.html, text: member.text });
        const first = await run({
          limits: STREAMED,
          hooks: {
            onStreamSlice: async (info) => {
              if (info.key !== `v:${versionId}` || info.field !== 'html' || info.from !== 1) return;
              await query('UPDATE page_versions SET body_html = $2, body_text = $3 WHERE id = $1',
                [versionId, replacement.html, replacement.text]);
            },
          },
        });
        expect(counts(first)).toMatchObject({ current: 1, repaired: 1, owners: 1 });
        expect(counts(first).changed ?? 0).toBe(0);
        // The replaced copy holds the new pair, untouched; the other member is repaired.
        expect(await versionRow(versionId)).toMatchObject({ body_html: replacement.html, body_text: replacement.text });
        expect((await versionRow(memberId))!.body_text).toBe(member.fixed);
        expect(await outcomeRows()).toEqual([]);
        const second = await run({ restart: true, limits: STREAMED });
        expect(counts(second)).toMatchObject({ repaired: 1, current: 1, owners: 1 });
        expect((await versionRow(versionId))!.body_text).toBe(replacement.fixed);
        expect((await versionRow(memberId))!.body_text).toBe(member.fixed);
        expect(await outcomeRows()).toEqual([]);
      });

      it('T1.19: D12 is decided on the announced sizes before any text is transferred: a result that crosses the byte or the copy limit takes nothing and leaves every row unchanged; inside the limit the same text is taken and repaired; the refused copy is counted as on dev', async () => {
        const entry = interceptingEntry('');
        const first = wordy('br', 3);
        const late = wordy('hr', 3);
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const firstId = await insertVersion(pageId, { id: uuid(1), version: 2, html: first.html, text: first.text });
        const lateId = await insertVersion(pageId, { id: uuid(2), version: 3, html: late.html, text: late.text });
        const before = await versionRows(pageId);
        const total = bytes(first.fixed) + bytes(late.fixed);
        const residual = residualLines();

        // Each copy is a request of its own (one row per read): the later result crosses the byte limit.
        const refused = await run({ parserEntry: entry.url, limits: { scanRows: 1, maxCorrectedBytes: total - 1 } });
        expect(counts(refused)).toEqual({ page_too_large: 1 });
        expect(entry.takes()).toEqual([`v:${firstId}`]);
        expect(await versionRows(pageId)).toEqual(before);
        expect(refused.held).toMatchObject({ maxCorrectedBytes: bytes(first.fixed), largestTextTakenBytes: bytes(first.fixed) });
        expect(residual.filter((line) => line.reason === 'page_too_large')).toEqual([
          expect.objectContaining({ kind: 'decision', pageId, affectedCopies: 2, correctedBytes: total }),
        ]);
        expect(await state()).toMatchObject({ status: 'done', tooLarge: 0, passTotals: { page_too_large: 1 } });

        // The same texts exactly at the limit are taken and repaired.
        const admitted = await run({ restart: true, parserEntry: entry.url, limits: { scanRows: 1, maxCorrectedBytes: total } });
        expect(counts(admitted)).toMatchObject({ repaired: 2 });
        expect(entry.takes()).toEqual([`v:${firstId}`, `v:${firstId}`, `v:${lateId}`]);
        expect((await versionRows(pageId)).map((row) => row.body_text)).toEqual([first.fixed, late.fixed]);

        // The copy limit likewise, with both copies in one request: no take at all.
        await truncateAllTables();
        const other = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        await insertVersion(other, { id: uuid(1), version: 2, html: first.html, text: first.text });
        await insertVersion(other, { id: uuid(2), version: 3, html: late.html, text: late.text });
        const untouched = await versionRows(other);
        const takesBefore = entry.takes().length;
        residual.length = 0;
        const copies = await run({ parserEntry: entry.url, limits: { maxAffectedCopies: 1 } });
        expect(counts(copies)).toEqual({ page_too_large: 1 });
        expect(entry.takes()).toHaveLength(takesBefore);
        expect(copies.held).toMatchObject({ maxCorrectedBytes: 0, largestTextTakenBytes: 0 });
        expect(await versionRows(other)).toEqual(untouched);
        expect(residual.filter((line) => line.reason === 'page_too_large')).toEqual([
          expect.objectContaining({ affectedCopies: 2, correctedBytes: total }),
        ]);
      }, 60_000);

      it('T1.19: a taken text whose size differs from the announced bytes ends the run (parser_protocol); nothing is written', async () => {
        // The real parser, announcing one byte more than the text it then sends.
        const entry = interceptingEntry(`
          outgoing = (message) => (message.type === 'result' && message.results[0].key !== 'canary'
            ? { ...message, results: message.results.map((result: any) => ({ ...result, correctedBytes: result.correctedBytes + 1 })) }
            : message);
        `);
        const pair = wordy('br', 3);
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const versionId = await insertVersion(pageId, { version: 2, html: pair.html, text: pair.text });
        await expect(run({ parserEntry: entry.url })).rejects.toMatchObject({ code: 'parser_protocol' });
        expect((await versionRow(versionId))!.body_text).toBe(pair.text);
        expect(await state()).toMatchObject({ status: 'idle', owner: null, cursor: 0 });
      });

      it('T1.20: history texts are bound as one plain parameter each, never as an array: texts of quotes, backslashes, braces, commas, NULL and the empty string are stored exactly; statements stay within the budget', async () => {
        // A parser entry that returns, for every pair, the text its html carries as JSON in a comment.
        const entry = fakeEntry(`
          import { createHash } from 'node:crypto';
          import { getHeapStatistics } from 'node:v8';
          const sha = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
          const send = (message) => new Promise((resolve) => process.send(message, () => resolve()));
          const parts = [];
          const held = new Map();
          let queue = Promise.resolve();
          process.on('message', (message) => { queue = queue.then(async () => {
            if (message.type === 'part') { parts.push(message.data); return; }
            if (message.type === 'take') {
              const text = held.get(message.key);
              if (text.length > 0) {
                await send({ type: 'part', requestId: message.requestId, key: message.key, field: 'corrected', index: 0, data: text });
              }
              await send({ type: 'end', requestId: message.requestId, key: message.key });
              return;
            }
            let cursor = 0;
            const join = (units) => { let text = ''; while (text.length < units) text += parts[cursor++]; return text; };
            const results = [];
            for (const pair of message.pairs) {
              const html = join(pair.htmlUnits);
              const text = join(pair.textUnits);
              const corrected = pair.key === 'canary' ? '&lt;br&gt;' : JSON.parse(/<!--(.*)-->/s.exec(html)[1]);
              held.set(pair.key, corrected);
              results.push({
                key: pair.key, outcome: 'affected', htmlSha256: sha(html), textSha256: sha(text),
                correctedUnits: corrected.length, correctedBytes: Buffer.byteLength(corrected),
              });
            }
            parts.length = 0;
            await send({ type: 'result', requestId: message.requestId, results });
          }); });
          await send({ type: 'ready', protocol: 2, heapSizeLimitMb: getHeapStatistics().heap_size_limit / 1048576 });
        `);
        const texts = [
          '"', '\\', '{', '}', ',', 'NULL', '', '{"a":"b\\\\c"},NULL', '{NULL,"",\\N}',
          '"'.repeat(3000), '\\'.repeat(3000),
        ];
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const ids: string[] = [];
        for (const [index, corrected] of texts.entries()) {
          ids.push(await insertVersion(pageId, {
            id: uuid(index + 1), version: index + 2, html: `<p>&amp;</p><!--${JSON.stringify(corrected)}-->`, text: `stored ${index}`,
          }));
        }
        const statementBytes = 5000;
        const writes: { text: string; values: unknown[] }[] = [];
        const writeBytes: number[] = [];
        const summary = await run({
          parserEntry: entry,
          limits: { statementBytes },
          hooks: {
            onStatement: (info) => { if (info.kind === 'write_versions') writeBytes.push(info.bytes); },
            afterDecision: (_ownerId, client) => {
              const original = client.query.bind(client) as (...args: unknown[]) => unknown;
              // Every argument is passed on: the pool calls the same method with a callback.
              vi.spyOn(client, 'query').mockImplementation(((...args: unknown[]) => {
                const [text, values] = args;
                if (typeof text === 'string' && text.includes('UPDATE page_versions')) writes.push({ text, values: values as unknown[] });
                return original(...args);
              }) as never);
            },
          },
        });
        expect(counts(summary)).toMatchObject({ repaired: texts.length, owners: 1 });
        for (const [index, corrected] of texts.entries()) expect((await versionRow(ids[index]!))!.body_text).toBe(corrected);
        // The two 3000-byte copies are above the statement budget as pairs, so each was streamed
        // and joined the page's affected copies before the ordinary window was answered.
        const order = [9, 10, 0, 1, 2, 3, 4, 5, 6, 7, 8];
        // Grouping as before: consecutive members up to the statement budget.
        expect(writeBytes).toEqual([3000, 3000 + texts.slice(0, 9).reduce((sum, text) => sum + bytes(text), 0)]);
        expect(writes).toHaveLength(2);
        const written: number[] = [];
        for (const write of writes) {
          expect(write.text).not.toMatch(/unnest|\[\]/);
          expect(write.values.some((value) => Array.isArray(value))).toBe(false);
          expect(write.values.at(-1)).toBe(pageId);
          const rows = (write.values.length - 1) / 2;
          expect(write.text.match(/::text\)/g)).toHaveLength(rows);
          for (let row = 0; row < rows; row += 1) {
            const member = order[written.length]!;
            // One parameter for the id, one for the whole text.
            expect(write.values[2 * row]).toBe(ids[member]);
            expect(write.values[2 * row + 1]).toBe(texts[member]);
            written.push(member);
          }
        }
        expect(written).toEqual(order);
      });

      it('T1.20: a history row that the write statement does not return still makes the owner changed, and the close rolls back as a whole', async () => {
        const kept = preFix('code');
        const lost = preFix('em');
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        await insertVersion(pageId, { version: 2, html: kept.html, text: kept.text });
        const lostId = await insertVersion(pageId, { version: 3, html: lost.html, text: lost.text });
        const before = await versionRows(pageId);
        const summary = await run({
          hooks: {
            // On the job's own connection, after its locks and before its write.
            afterDecision: async (_ownerId, client) => { await client.query('DELETE FROM page_versions WHERE id = $1', [lostId]); },
          },
        });
        expect(counts(summary)).toEqual({ changed: 1 });
        expect(await versionRows(pageId)).toEqual(before);
      });

      describe('T1.21 a parser request publishes as a whole', () => {
        const a = wordy('br', 3);
        const b = wordy('hr', 3);
        const total = bytes(a.fixed) + bytes(b.fixed);

        async function ownerOfTwo(): Promise<{ pageId: number; aId: string; bId: string }> {
          const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
          const aId = await insertVersion(pageId, { id: uuid(1), version: 2, html: a.html, text: a.text });
          const bId = await insertVersion(pageId, { id: uuid(2), version: 3, html: b.html, text: b.text });
          return { pageId, aId, bId };
        }

        /** In a request of several pairs, the take of the second text is never answered. */
        const stallBeforeSecondTake = `
          incoming = (message) => !(message.type === 'take' && request.pairs > 1 && request.takes === 2);
        `;
        /** In a request of several pairs, the second text's parts arrive but its end never does. */
        const stallInsideSecondTake = `
          outgoing = (message) => (message.type === 'end' && request.pairs > 1 && request.ends === 1 ? null : message);
        `;

        it('(a) copy limit 2, a window with affected A and B whose parser stalls after A has ended: the window fails, A and B are requested again one by one and both are repaired; A is charged once', async () => {
          const entry = interceptingEntry(stallBeforeSecondTake);
          const { aId, bId } = await ownerOfTwo();
          const summary = await run({ parserEntry: entry.url, limits: { maxAffectedCopies: 2, requestTimeoutMs: 4_000 } });
          expect(counts(summary)).toMatchObject({ repaired: 2, owners: 1 });
          expect(counts(summary).page_too_large ?? 0).toBe(0);
          expect(counts(summary).unevaluable ?? 0).toBe(0);
          expect(entry.takes()).toEqual([`v:${aId}`, `v:${bId}`, `v:${aId}`, `v:${bId}`]);
          expect(summary.held!.maxCorrectedBytes).toBe(total);
          expect(summary.parser!.starts).toBe(2);
          expect((await versionRow(aId))!.body_text).toBe(a.fixed);
          expect((await versionRow(bId))!.body_text).toBe(b.fixed);
        }, 60_000);

        it('(b) the same with the stall after the first part of B: both repaired, never page_too_large, the held bytes never above A + B', async () => {
          const entry = interceptingEntry(stallInsideSecondTake);
          const { aId, bId } = await ownerOfTwo();
          const summary = await run({ parserEntry: entry.url, limits: { maxAffectedCopies: 2, requestTimeoutMs: 4_000 } });
          expect(counts(summary)).toMatchObject({ repaired: 2, owners: 1 });
          expect(counts(summary).page_too_large ?? 0).toBe(0);
          expect(entry.takes()).toEqual([`v:${aId}`, `v:${bId}`, `v:${aId}`, `v:${bId}`]);
          expect(summary.held!.maxCorrectedBytes).toBe(total);
          expect((await versionRow(aId))!.body_text).toBe(a.fixed);
          expect((await versionRow(bId))!.body_text).toBe(b.fixed);
        }, 60_000);

        it('(c) a byte limit of exactly A + B with that failure still repairs both; one byte less, undisturbed, is page_too_large with no take at all and every row unchanged', async () => {
          const stalling = interceptingEntry(stallInsideSecondTake);
          const first = await ownerOfTwo();
          const repaired = await run({ parserEntry: stalling.url, limits: { maxCorrectedBytes: total, requestTimeoutMs: 4_000 } });
          expect(counts(repaired)).toMatchObject({ repaired: 2, owners: 1 });
          expect(counts(repaired).page_too_large ?? 0).toBe(0);
          expect(repaired.held!.maxCorrectedBytes).toBe(total);
          expect((await versionRow(first.aId))!.body_text).toBe(a.fixed);
          expect((await versionRow(first.bId))!.body_text).toBe(b.fixed);

          await truncateAllTables();
          const recording = interceptingEntry('');
          const second = await ownerOfTwo();
          const before = await versionRows(second.pageId);
          const residual = residualLines();
          const refused = await run({ parserEntry: recording.url, limits: { maxCorrectedBytes: total - 1 } });
          expect(counts(refused)).toEqual({ page_too_large: 1 });
          expect(recording.takes()).toEqual([]);
          expect(refused.held!.maxCorrectedBytes).toBe(0);
          expect(await versionRows(second.pageId)).toEqual(before);
          expect(residual.filter((line) => line.reason === 'page_too_large')).toEqual([
            expect.objectContaining({ kind: 'decision', pageId: second.pageId, affectedCopies: 2, correctedBytes: total }),
          ]);
        }, 60_000);

        it('(d) a window that also holds a diverged and an unevaluable pair and fails in a later take: after recovery each is counted once and one unevaluable line is logged', async () => {
          // Pair 3 is answered `unevaluable` in place of its real outcome; the last text's end never arrives in the window.
          const entry = interceptingEntry(`
            outgoing = (message) => {
              if (message.type === 'end' && request.pairs > 1 && request.ends === 1) return null;
              if (message.type !== 'result') return message;
              return { ...message, results: message.results.map((result: any) => (
                result.key === 'v:${uuid(3)}' ? { key: result.key, outcome: 'unevaluable' } : result)) };
            };
          `);
          const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
          const aId = await insertVersion(pageId, { id: uuid(1), version: 2, html: a.html, text: a.text });
          const divergedId = await insertVersion(pageId, { id: uuid(2), version: 3, html: a.html, text: 'something else' });
          const unevaluableId = await insertVersion(pageId, { id: uuid(3), version: 4, html: '<p>A &amp; B</p>', text: 'A & B' });
          const bId = await insertVersion(pageId, { id: uuid(4), version: 5, html: b.html, text: b.text });
          const residual = residualLines();
          const summary = await run({ parserEntry: entry.url, limits: { requestTimeoutMs: 4_000 } });
          expect(counts(summary)).toMatchObject({ repaired: 2, diverged: 1, unevaluable: 1, owners: 1 });
          expect(residual.filter((line) => line.reason === 'unevaluable')).toEqual([
            expect.objectContaining({ kind: 'observation', pageId, versionId: unevaluableId }),
          ]);
          expect(entry.takes()).toEqual([`v:${aId}`, `v:${bId}`, `v:${aId}`, `v:${bId}`]);
          expect(summary.held!.maxCorrectedBytes).toBe(total);
          expect((await versionRow(aId))!.body_text).toBe(a.fixed);
          expect((await versionRow(bId))!.body_text).toBe(b.fixed);
          expect((await versionRow(divergedId))!.body_text).toBe('something else');
          expect((await versionRow(unevaluableId))!.body_text).toBe('A & B');
        }, 60_000);

        it('(e) B fails alone too: B is unevaluable and A is repaired', async () => {
          const entry = interceptingEntry(`
            outgoing = (message) => (message.type === 'end' && message.key === 'v:${uuid(2)}' ? null : message);
          `);
          const { aId, bId } = await ownerOfTwo();
          const summary = await run({ parserEntry: entry.url, limits: { requestTimeoutMs: 4_000 } });
          expect(counts(summary)).toMatchObject({ repaired: 1, unevaluable: 1, owners: 1 });
          expect(entry.takes()).toEqual([`v:${aId}`, `v:${bId}`, `v:${aId}`, `v:${bId}`]);
          expect((await versionRow(aId))!.body_text).toBe(a.fixed);
          expect((await versionRow(bId))!.body_text).toBe(b.text);
        }, 60_000);

        it('(f) malformed answers each end the run parser_protocol with nothing written and the state released idle: a text in the metadata, bytes outside units … 3 × units, a part for another key, a wrong index, a part beyond the announced size (not retained), sizes that differ at the end', async () => {
          const entry = interceptingEntry(`
            const row = (message: any) => (message.type === 'result' ? message.results[0].key : message.key) !== 'canary';
            const results = (message: any, change: (result: any) => any) => ({ ...message, results: message.results.map(change) });
            outgoing = (message) => {
              if (!row(message)) return message;
              const kind = mode();
              if (message.type === 'result') {
                if (kind === 'text_in_metadata') return results(message, (result) => ({ ...result, corrected: 'x' }));
                if (kind === 'bytes_above') return results(message, (result) => ({ ...result, correctedBytes: 3 * result.correctedUnits + 1 }));
                if (kind === 'bytes_below') return results(message, (result) => ({ ...result, correctedBytes: result.correctedUnits - 1 }));
                if (kind === 'announced_less') {
                  return results(message, (result) => ({ ...result, correctedUnits: result.correctedUnits - 5, correctedBytes: result.correctedBytes - 5 }));
                }
                if (kind === 'announced_more') {
                  return results(message, (result) => ({ ...result, correctedUnits: result.correctedUnits + 1, correctedBytes: result.correctedBytes + 1 }));
                }
              }
              if (message.type === 'part') {
                if (kind === 'other_key') return { ...message, key: 'v:${uuid(9)}' };
                if (kind === 'wrong_index') return { ...message, index: message.index + 1 };
              }
              return message;
            };
          `);
          const pair = wordy('br', 3);
          const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
          const versionId = await insertVersion(pageId, { version: 2, html: pair.html, text: pair.text });
          const before = await versionRows(pageId);
          for (const kind of ['text_in_metadata', 'bytes_above', 'bytes_below', 'other_key', 'wrong_index', 'announced_less', 'announced_more']) {
            entry.setMode(kind);
            const failure = await run({ restart: true, parserEntry: entry.url }).catch((error: unknown) => error) as {
              code?: string; summary?: BodyTextBackfillSummary;
            };
            expect(failure, kind).toMatchObject({ name: 'BodyTextBackfillError', code: 'parser_protocol' });
            // Nothing beyond the announced size was retained: the overrunning part itself was refused.
            expect(failure.summary!.held!.maxCorrectedBytes, kind).toBe(kind === 'announced_more' ? bytes(pair.fixed) : 0);
            expect(await versionRows(pageId), kind).toEqual(before);
            expect(await state(), kind).toMatchObject({ status: 'idle', owner: null, cursor: 0 });
          }
          // Control: the same entry without a violation repairs the copy.
          entry.setMode('');
          expect(counts(await run({ restart: true, parserEntry: entry.url }))).toMatchObject({ repaired: 1 });
          expect((await versionRow(versionId))!.body_text).toBe(pair.fixed);
        }, 120_000);

        it('(g) a streamed pair whose take fails is unevaluable; the texts held are those of the owner before it, and they are repaired', async () => {
          const streamed = streamedPair('em');
          // The take of the streamed copy is never answered.
          const entry = interceptingEntry(`
            incoming = (message) => !(message.type === 'take' && message.key === 'v:${uuid(2)}');
          `);
          const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
          const aId = await insertVersion(pageId, { id: uuid(1), version: 2, html: a.html, text: a.text });
          const streamedId = await insertVersion(pageId, { id: uuid(2), version: 3, html: streamed.html, text: streamed.text });
          const residual = residualLines();
          // One history row per read: A is published before the streamed pair is requested.
          const summary = await run({ parserEntry: entry.url, limits: { ...STREAMED, scanRows: 1, requestTimeoutMs: 4_000 } });
          expect(counts(summary)).toMatchObject({ repaired: 1, unevaluable: 1, owners: 1 });
          expect(summary.held).toEqual({
            maxCorrectedBytes: bytes(a.fixed), maxCorrectedBytesAtLargeTransfer: bytes(a.fixed), largeTransfers: 1,
            largestTextTakenBytes: bytes(a.fixed),
          });
          expect(entry.takes()).toEqual([`v:${aId}`, `v:${streamedId}`]);
          expect(residual.filter((line) => line.reason === 'unevaluable')).toEqual([
            expect.objectContaining({ versionId: streamedId }),
          ]);
          expect((await versionRow(aId))!.body_text).toBe(a.fixed);
          expect((await versionRow(streamedId))!.body_text).toBe(streamed.text);
        }, 60_000);

        it('(h) the stop latch during a take ends the run interrupted with nothing counted', async () => {
          const entry = interceptingEntry(`
            incoming = (message) => {
              if (message.type !== 'take' || message.key === 'canary') return true;
              flag('take');
              return false;
            };
          `);
          const { pageId } = await ownerOfTwo();
          const before = await versionRows(pageId);
          const running = run({ parserEntry: entry.url });
          await expect.poll(() => entry.flagged('take'), { timeout: 30_000, interval: 20 }).toBe(true);
          await stopBodyTextBackfill();
          const summary = await running;
          expect(summary).toMatchObject({ outcome: 'interrupted', interruptCode: 'stopped', counts: {} });
          expect(await versionRows(pageId)).toEqual(before);
          expect(await state()).toMatchObject({ status: 'idle', owner: null, cursor: 0, passTotals: {} });
        }, 60_000);

        it('(i) a corrected text of more than one part with a surrogate pair on the part boundary is stored exactly, its byte sums matching the announced size', async () => {
          const lead = 'a'.repeat(1_048_575);
          const html = `<p>${lead}😀 Use &amp;lt;br&amp;gt; “x”</p>`;
          const fixed = `${lead}😀 Use &lt;br&gt; “x”`;
          expect(htmlToText(html)).toBe(fixed);
          const pageId = await insertPage({ html, text: `${lead}😀 Use <br> “x”` });
          const summary = await run();
          expect(counts(summary)).toMatchObject({ repaired: 1 });
          expect((await pageRow(pageId)).body_text).toBe(fixed);
          expect(summary.held).toMatchObject({ maxCorrectedBytes: bytes(fixed), largestTextTakenBytes: bytes(fixed) });
        }, 60_000);
      });
    });

    it('held hierarchy and lifecycle locks → busy within the lock deadline', async () => {
      const first = await insertPage();
      const second = await insertPage();
      const holder = await withHeldClient();
      try {
        await holder.client.query('SELECT pg_advisory_xact_lock($1)', [PAGE_HIERARCHY_LOCK_ID]);
        const hierarchy = await run({ limits: { lockTimeoutMs: 300 } });
        expect(counts(hierarchy)).toMatchObject({ busy: 2 });
      } finally {
        await holder.done();
      }
      const lifecycle = await withHeldClient();
      try {
        await lifecycle.client.query('SELECT pg_advisory_xact_lock($1, $2)', [PAGE_LIFECYCLE_LOCK_KEY, first]);
        const retried = await run({ limits: { lockTimeoutMs: 300 } });
        expect(counts(retried)).toMatchObject({ busy: 1, repaired: 1 });
        expect((await state()).unresolved.ids).toEqual([first]);
      } finally {
        await lifecycle.done();
      }
      expect((await pageRow(second)).body_text).toBe(preFix().fixed);
    });

    it('a slow last statement past the transaction deadline ends the session; the uncertain-commit rule settles it (not committed → busy)', async () => {
      const server = (await query<{ v: string }>("SELECT current_setting('server_version_num') AS v")).rows[0]!.v;
      if (Number(server) < 170000) return;
      const pageId = await insertPage();
      const holder = await withHeldClient();
      try {
        await holder.client.query('SELECT pg_advisory_xact_lock(1965001)');
        const summary = await run({
          // 3 s: every other transaction of the run (claim, reads, release) must finish inside it.
          limits: { transactionTimeoutMs: 3_000, lockTimeoutMs: 10_000, statementTimeoutMs: 10_000 },
          hooks: {
            beforeCommit: async (step, _owner, client) => {
              if (step === 'close') await client.query('SELECT pg_advisory_xact_lock(1965001)');
            },
          },
        });
        expect(counts(summary)).toMatchObject({ busy: 1 });
        expect(counts(summary).repaired ?? 0).toBe(0);
      } finally {
        await holder.done();
      }
      expect((await pageRow(pageId)).body_text).toBe(preFix().text);
    });

    it('stop during nested admission, a lock wait, a parse and the scan ends the run interrupted with consistent state', async () => {
      // nested admission: the close in progress completes; the next statement stops.
      const admitted = await insertPage();
      await insertPage();
      const duringAdmission = await run({ hooks: { afterAdmission: () => { void stopBodyTextBackfill(); } } });
      expect(duringAdmission).toMatchObject({ outcome: 'interrupted', interruptCode: 'stopped' });
      expect((await state()).cursor).toBe(admitted);
      armBodyTextBackfill();
      // lock wait: bounded by the lock deadline.
      await truncateAllTables();
      const waiting = await insertPage();
      const holder = await withHeldClient();
      try {
        await holder.client.query('SELECT pg_advisory_xact_lock($1, $2)', [PAGE_LIFECYCLE_LOCK_KEY, waiting]);
        const duringLock = await run({
          limits: { lockTimeoutMs: 500 },
          hooks: { beforeAdmission: () => { void stopBodyTextBackfill(); } },
        });
        expect(duringLock.outcome).toBe('interrupted');
      } finally {
        await holder.done();
      }
      armBodyTextBackfill();
      // a parse: the request is refused, nothing counted.
      await truncateAllTables();
      await insertPage();
      const duringParse = await run({ hooks: { beforeParserRequest: () => { void stopBodyTextBackfill(); } } });
      expect(duringParse).toMatchObject({ outcome: 'interrupted', counts: {} });
      armBodyTextBackfill();
      // the scan.
      await truncateAllTables();
      await insertPage();
      const duringScan = await run({ hooks: { afterScan: () => { void stopBodyTextBackfill(); } } });
      expect(duringScan).toMatchObject({ outcome: 'interrupted', counts: {} });
      expect((await state())).toMatchObject({ status: 'idle', owner: null, cursor: 0 });
    });

    it('works with PG_POOL_MAX=1 (one pooled connection at a time)', async () => {
      const original = process.env.PG_POOL_MAX;
      const pageId = await insertPage({ draftHtml: preFix('em').html, draftText: preFix('em').text });
      await insertVersion(pageId, { version: 2, html: preFix('code').html, text: preFix('code').text });
      await closePool();
      process.env.PG_POOL_MAX = '1';
      try {
        const summary = await run();
        expect(summary.outcome).toBe('done');
        expect(counts(summary).repaired).toBe(3);
      } finally {
        await closePool();
        if (original === undefined) delete process.env.PG_POOL_MAX;
        else process.env.PG_POOL_MAX = original;
      }
    });

    function pair() {
      return preFix();
    }
  });

  // ─── 9. Completion and schedule ──────────────────────────────────────────

  describe('9. completion and schedule (controlled database clock)', () => {
    const DAY = 24 * 3600_000;

    it('D12: a permanently busy owner beside a page_too_large owner whose history is then reduced → the full pass runs on the daily cadence, repairs the reduced page, never reports done early', async () => {
      const limits = { maxAffectedCopies: 3 };
      const busy = await insertPage();
      await pendingIntent(busy);
      const large = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      const ids = await Promise.all([1, 2, 3, 4].map((version) => insertVersion(large, { version, ...preFix() })));
      const first = await run({ limits });
      expect(first.outcome).toBe('retry');
      let doc = await state();
      expect(doc).toMatchObject({ status: 'idle', phase: 'retry', tooLarge: 1, unresolved: { ids: [busy] } });
      expect((await readBodyTextBackfillStatus()).state).toMatchObject({
        unresolved: { count: 1, sample: [busy] }, tooLarge: 1, passTotals: { page_too_large: 1 },
      });
      expect(Date.parse(doc.nextFullPassAfter!)).toBe(Date.parse(doc.passStartedAt!) + DAY);
      expect((await run({ limits })).outcome).toBe('retry');
      await query('DELETE FROM page_versions WHERE id = $1', [ids[0]]);
      await patchState({ nextFullPassAfter: new Date((await dbNow()) - 1000).toISOString() });
      const daily = await run({ limits });
      doc = await state();
      expect(doc.pass).toBe(2);
      expect(daily.outcome).toBe('retry');
      expect(doc.status).not.toBe('done');
      expect((await versionRows(large)).map((row) => row.body_text)).toEqual([preFix().fixed, preFix().fixed, preFix().fixed]);
    });

    it('D12: more page_too_large owners than the list bound and no transient one → the daily cadence, not the overflow backoff (list bound scaled from 200 to 2)', async () => {
      for (let index = 0; index < 3; index += 1) await insertPage();
      await run({ limits: { maxAffectedCopies: 0, transientListMax: 2 } });
      const doc = await state();
      expect(doc).toMatchObject({ status: 'done', tooLarge: 0, passTotals: { page_too_large: 3 }, overflowBackoffMs: null });
      expect(Date.parse(doc.nextFullPassAfter!)).toBe(Date.parse(doc.passStartedAt!) + DAY);
    });

    it('a pre-upgrade over-limit waiting state stays untouched until due, then completes and keeps the daily recheck', async () => {
      const limits = { maxAffectedCopies: 0 };
      await insertPage();
      await run({ limits });
      await patchState({ status: 'waiting', tooLarge: 1, firstCompletedAt: null, completedAt: null });
      const old = await state();
      expect(await run({ limits })).toMatchObject({ outcome: 'waiting', pass: 1, counts: {} });
      expect(await state()).toEqual(old);
      expect(await readBodyTextBackfillStatus()).toMatchObject({ condition: 'waiting', state: { tooLarge: 1 } });
      await patchState({ nextFullPassAfter: new Date((await dbNow()) - 1000).toISOString() });
      expect(await run({ limits })).toMatchObject({ outcome: 'done', pass: 2, counts: { page_too_large: 1 } });
      const current = await state();
      expect(current).toMatchObject({
        status: 'done', tooLarge: 0, passTotals: { page_too_large: 1 }, totals: { page_too_large: 2 },
        firstCompletedAt: expect.any(String), completedAt: current.firstCompletedAt,
      });
      expect(Date.parse(current.nextFullPassAfter!)).toBe(Date.parse(current.passStartedAt!) + DAY);
    });

    it('D12 after an explicit restart: the too-large checkpoint keeps the earlier carried re-check at completion and across an interruption and resume; a consumed due trigger starts its pass with NULL and the daily time', async () => {
      await insertPage();
      await run();
      const carried = new Date((await dbNow()) + 3_600_000).toISOString();
      await patchState({ nextFullPassAfter: carried });
      const big = await insertPage();
      const later = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      const limits = { maxAffectedCopies: 0 };
      // Immediate completion, and the carried time is still the next one.
      expect((await run({ restart: true, limits })).outcome).toBe('done');
      expect(await state()).toMatchObject({ status: 'done', tooLarge: 0, passTotals: { page_too_large: 1 }, nextFullPassAfter: carried });
      // Interrupted after the checkpoint: the stored time is already the carried one.
      const interrupted = await run({
        restart: true, limits, hooks: { atOpen: (ownerId) => { if (ownerId === later) void stopBodyTextBackfill(); } },
      });
      expect(interrupted.outcome).toBe('interrupted');
      expect(await state()).toMatchObject({ status: 'idle', cursor: big, tooLarge: 1, nextFullPassAfter: carried });
      armBodyTextBackfill();
      expect((await run({ limits })).outcome).toBe('done');
      expect(await state()).toMatchObject({ tooLarge: 0, passTotals: { page_too_large: 1 }, nextFullPassAfter: carried });
      // A due trigger is consumed: the fresh pass starts with NULL; the checkpoint stores the daily time.
      await patchState({ nextFullPassAfter: new Date((await dbNow()) - 1000).toISOString() });
      const atOpen: (string | null)[] = [];
      await run({ limits, hooks: { atOpen: async () => { atOpen.push((await state()).nextFullPassAfter); } } });
      expect(atOpen[0]).toBeNull();
      const doc = await state();
      expect(doc.status).toBe('done');
      expect(Date.parse(doc.nextFullPassAfter!)).toBe(Date.parse(doc.passStartedAt!) + DAY);
    });

    it('a crash immediately after claiming a due pass and checkpointing one owner → the takeover resumes the same pass number, horizon and cursor', async () => {
      const first = await insertPage();
      const second = await insertPage();
      await run();
      await patchState({ nextFullPassAfter: new Date((await dbNow()) - 1000).toISOString() });
      await query('UPDATE pages SET body_text = $2 WHERE id = ANY($1::int[])', [[first, second], preFix().text]);
      await run({ hooks: { atOpen: (ownerId) => { if (ownerId === second) void stopBodyTextBackfill(); } } });
      armBodyTextBackfill();
      const crashed = await state();
      expect(crashed).toMatchObject({ pass: 2, cursor: first, nextFullPassAfter: null });
      await patchState({ status: 'running', owner: randomUUID() }, '20 minutes');
      const opened: number[] = [];
      await run({ hooks: { atOpen: (ownerId) => { opened.push(ownerId); } } });
      const resumed = await state();
      expect(opened).toEqual([second]);
      expect(resumed).toMatchObject({ pass: 2, highWater: crashed.highWater, status: 'done' });
    });

    it('201 transient owners plus one too-large owner → the stored next time is passStartedAt + 24 h (overflow scaled: list limit 2)', async () => {
      const limits = { transientListMax: 2, maxAffectedCopies: 1 };
      for (let index = 0; index < 3; index += 1) await pendingIntent(await insertPage());
      const large = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      await insertVersion(large, { version: 1, ...preFix() });
      await insertVersion(large, { version: 2, ...preFix() });
      await run({ limits });
      const doc = await state();
      expect(doc).toMatchObject({ status: 'waiting', tooLarge: 1, unresolved: { overflow: true, count: 3 } });
      expect(Date.parse(doc.nextFullPassAfter!)).toBe(Date.parse(doc.passStartedAt!) + DAY);
    });

    // One real repair plus three independent claims against the same due
    // instant. Each invocation starts a cold parser; keep their budget local.
    it('at one clock instant with the daily time due: stale running/retry → fresh full pass; stale running/scan → resumed; idle/retry → fresh full pass', multiPass(async (signal) => {
      await insertPage();
      expect((await run()).outcome).toBe('done');
      const base = await state();
      const due = new Date((await dbNow()) - 1000).toISOString();
      for (const [status, phase, fresh] of [
        ['running', 'retry', true], ['running', 'scan', false], ['idle', 'retry', true],
      ] as const) {
        signal.throwIfAborted();
        await query(`UPDATE admin_settings SET setting_value = $2, updated_at = NOW() - interval '20 minutes' WHERE setting_key = $1`, [
          BODY_TEXT_BACKFILL_STATE_KEY,
          JSON.stringify({ ...base, status, phase, owner: status === 'running' ? randomUUID() : null, nextFullPassAfter: due,
            cursor: 0, unresolved: { ids: [], overflow: false, count: 0, sample: [] } }),
        ]);
        const summary = await run();
        expect(summary.outcome).toBe('done');
        expect({ status, phase, pass: summary.pass }).toEqual({ status, phase, pass: fresh ? base.pass + 1 : base.pass });
      }
    }), 60_000);

    it('an owner found too large in the retry phase is counted once and leaves the list', async () => {
      const pageId = await insertPage();
      const intent = await pendingIntent(pageId);
      await run({ limits: { maxAffectedCopies: 1 } });
      expect((await state()).unresolved.ids).toEqual([pageId]);
      await settleIntent(intent);
      await insertVersion(pageId, { version: 1, ...preFix() });
      await run({ limits: { maxAffectedCopies: 1 } });
      const doc = await state();
      expect(doc).toMatchObject({ tooLarge: 0, unresolved: { ids: [], count: 0 }, status: 'done' });
      expect(doc.passTotals.page_too_large).toBe(1);
    });

    it('busy → released → done; a permanently refused owner never lets the pass report done while others are served', async () => {
      const refused = await insertPage();
      await pendingIntent(refused);
      const served = await insertPage();
      for (let tick = 0; tick < 3; tick += 1) {
        const summary = await run();
        expect(summary.outcome).toBe('retry');
      }
      expect((await pageRow(served)).body_text).toBe(preFix().fixed);
      await query(`UPDATE page_write_intents SET status = 'cancelled', settled_at = NOW(), settlement_reason = 'test_settled',
                     settlement_proof = '{"assertion":"no_remote_io_began"}'::jsonb WHERE page_ids && ARRAY[$1]::int[]`, [refused]);
      expect((await run()).outcome).toBe('done');
    });

    it('K+1 unresolved with a small K: overflow → spaced pass → done; a crash mid-overflow resumes', async () => {
      const limits = { transientListMax: 1 };
      const a = await insertPage();
      const b = await insertPage();
      const intents = [await pendingIntent(a), await pendingIntent(b)];
      expect((await run({ limits })).outcome).toBe('waiting');
      let doc = await state();
      expect(doc).toMatchObject({ unresolved: { overflow: true, count: 2 }, overflowBackoffMs: 3600_000 });
      expect(Date.parse(doc.nextFullPassAfter!) - (await dbNow())).toBeGreaterThan(3500_000);
      expect((await run({ limits })).outcome).toBe('waiting');
      for (const intent of intents) await settleIntent(intent);
      await patchState({ nextFullPassAfter: new Date((await dbNow()) - 1000).toISOString() });
      // crash mid-overflow pass: claimed, one owner done, process gone.
      await run({ limits, hooks: { atOpen: (ownerId) => { if (ownerId === b) void stopBodyTextBackfill(); } } });
      armBodyTextBackfill();
      await patchState({ status: 'running', owner: randomUUID() }, '20 minutes');
      expect((await run({ limits })).outcome).toBe('done');
      doc = await state();
      expect(doc.overflowBackoffMs).toBeNull();
    });

    it('ticks before a due time are one settings read; at the due time a fresh pass starts; simultaneous due claimants start it once', async () => {
      await insertPage();
      await run();
      const before = await state();
      // Every statement on every client: the pool, bootstrap and claim paths alike.
      const spy = vi.spyOn(pg.Client.prototype, 'query');
      expect((await run()).outcome).toBe('already_completed');
      const reads = spy.mock.calls.map((call) => String(typeof call[0] === 'string' ? call[0] : (call[0] as { text?: string }).text))
        .filter((sql) => sql.includes('admin_settings'));
      spy.mockRestore();
      expect(reads).toHaveLength(1);
      expect(reads[0]).toContain('SELECT setting_value, NOW() AS now FROM admin_settings');
      expect((await state()).seq).toBe(before.seq);
      await patchState({ nextFullPassAfter: new Date((await dbNow()) - 1000).toISOString() });
      const other = await replica();
      try {
        const claimPaused = pause<[string, number | null, PoolClient]>();
        const first = run({ hooks: { beforeCommit: async (step) => { if (step === 'claim') await claimPaused.hook(); } } });
        await claimPaused.reached;
        const second = other.run();
        await expectBlockedBackend('%admin_settings%');
        claimPaused.release();
        const results = await Promise.all([first, second]);
        expect(results.map((result) => result.outcome)).toEqual(['done', 'already_running']);
        expect((await state()).pass).toBe(before.pass + 1);
      } finally {
        await other.close();
      }
    });

    it('a page deleted mid-owner is gone; a trashed page is not gone', async () => {
      const deleted = await insertPage();
      const trashed = await insertPage();
      const summary = await run({
        hooks: {
          afterScan: async (ownerId) => {
            if (ownerId === deleted) await query('DELETE FROM pages WHERE id = $1', [deleted]);
            if (ownerId === trashed) await query('UPDATE pages SET deleted_at = NOW() WHERE id = $1', [trashed]);
          },
        },
      });
      expect(counts(summary)).toMatchObject({ gone: 1, changed: 1 });
      expect((await run()).outcome).toBe('done');
      expect((await pageRow(trashed)).body_text).toBe(preFix().fixed);
    });

    it('a lower page id committing behind the cursor is outside the cohort; pages above highWater are not visited; the re-check pass repairs them', async () => {
      const writer = await withHeldClient();
      let lowId = 0;
      try {
        lowId = (await writer.client.query<{ id: number }>(
          `INSERT INTO pages (title, body_html, body_text, source, version, visibility) VALUES ('late', $1, $2, 'standalone', 1, 'shared') RETURNING id`,
          [preFix().html, preFix().text],
        )).rows[0]!.id;
        const committed = await insertPage();
        const above: number[] = [];
        const summary = await run({
          hooks: {
            afterScan: async () => { above.push(await insertPage()); },
          },
        });
        expect(summary.outcome).toBe('done');
        expect((await pageRow(committed)).body_text).toBe(preFix().fixed);
        expect(above).toHaveLength(1);
        await writer.client.query('COMMIT');
        expect((await pageRow(lowId)).body_text).toBe(preFix().text);
        expect((await pageRow(above[0]!)).body_text).toBe(preFix().text);
      } finally {
        await writer.done();
      }
      expect((await run({ restart: true })).outcome).toBe('done');
      expect((await pageRow(lowId)).body_text).toBe(preFix().fixed);
    });

    it('premise: an old-style lazy fill committing after the scan and before the close, and an old-style draft save after the close, are repaired by the re-check pass', async () => {
      const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain', source: 'confluence', remoteVersion: 7 });
      await upsertVersionMetadata(pageId, 3, 'v3', { editedAt: null, author: null, message: null });
      // A backend older than #1940 fills the placeholder with pre-fix text
      // between this owner's observation and its close.
      const first = await run({
        hooks: {
          afterScan: async (ownerId) => {
            if (ownerId !== pageId) return;
            await query(`UPDATE page_versions SET body_html = $2, body_text = $3 WHERE page_id = $1 AND version_number = 3`,
              [pageId, preFix().html, preFix().text]);
          },
        },
      });
      expect(first.outcome).toBe('done');
      expect((await query('SELECT body_text FROM page_versions WHERE page_id = $1', [pageId])).rows).toEqual([{ body_text: preFix().text }]);
      await query('UPDATE pages SET draft_body_html = $2, draft_body_text = $3 WHERE id = $1', [pageId, preFix('em').html, preFix('em').text]);
      await patchState({ nextFullPassAfter: new Date((await dbNow()) - 1000).toISOString() });
      expect((await run()).outcome).toBe('done');
      expect((await pageRow(pageId)).draft_body_text).toBe(preFix('em').fixed);
      expect((await query('SELECT body_text FROM page_versions WHERE page_id = $1', [pageId])).rows).toEqual([{ body_text: preFix().fixed }]);
    });

    it('D8: first completion → re-check after 24 h → then every 30 days, across a restart, on the database clock', async () => {
      await insertPage();
      const t0 = await dbNow();
      await run();
      let doc = await state();
      expect(doc.status).toBe('done');
      expect(doc.firstCompletedAt).not.toBeNull();
      expect(Date.parse(doc.nextFullPassAfter!) - Date.parse(doc.completedAt!)).toBe(DAY);
      expect(Date.parse(doc.completedAt!)).toBeGreaterThanOrEqual(t0 - 1000);
      const first = doc.firstCompletedAt;
      // A process restart: the next tick decides from the stored row only.
      await patchState({ nextFullPassAfter: new Date((await dbNow()) - 1000).toISOString() });
      expect((await run()).outcome).toBe('done');
      doc = await state();
      expect(doc.pass).toBe(2);
      expect(doc.firstCompletedAt).toBe(first);
      expect(Date.parse(doc.nextFullPassAfter!) - Date.parse(doc.completedAt!)).toBe(30 * DAY);
    });

    it('first-ever claim on an empty installation completes', async () => {
      expect((await run()).outcome).toBe('done');
      expect(await state()).toMatchObject({ status: 'done', pass: 1, highWater: 0 });
    });
  });

  // ─── 10. Scheduling ───────────────────────────────────────────────────────

  describe('10. scheduling', () => {
    /** Every job terminal outcome line (`run finished`, and any other run outcome line), at any level. */
    function recordOutcomeLines(): { level: string; message: string; fields: Record<string, unknown> }[] {
      const lines: { level: string; message: string; fields: Record<string, unknown> }[] = [];
      for (const level of ['info', 'warn', 'error'] as const) {
        vi.spyOn(logger, level).mockImplementation(((fields: Record<string, unknown>, message?: string) => {
          if (fields?.job === 'body_text_backfill' && /^body_text backfill run /.test(String(message))) {
            lines.push({ level, message: String(message), fields });
          }
        }) as never);
      }
      return lines;
    }

    it('legacy: a stop before the first run cancels it (zero invocations while its timer is advanced through the first deadline); the same timer without a stop starts a run; a stop during an in-flight run awaits it', async () => {
      await insertPage();
      const lines = recordOutcomeLines();
      const timers = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const };
      vi.useFakeTimers({ toFake: [...timers.toFake] });
      try {
        startBodyTextBackfillWorker(3_600_000, 1_000);
        await stopBodyTextBackfill();
        vi.advanceTimersByTime(2 * 3_600_000);
      } finally {
        vi.useRealTimers();
      }
      // A fired callback would invoke the job (refused by the latch, but
      // still one terminal line); a cancelled one invokes nothing.
      await stopBodyTextBackfill();
      expect(lines).toEqual([]);
      expect((await query('SELECT 1 FROM admin_settings WHERE setting_key = $1', [BODY_TEXT_BACKFILL_STATE_KEY])).rows).toEqual([]);
      armBodyTextBackfill();
      // Control: without the stop, the first-delay timer starts a run.
      vi.useFakeTimers({ toFake: [...timers.toFake] });
      try {
        startBodyTextBackfillWorker(3_600_000, 1_000);
        vi.advanceTimersByTime(1_000);
        stopBodyTextBackfillWorker();
      } finally {
        vi.useRealTimers();
      }
      await expect.poll(async () => (await query<{ setting_value: string }>(
        'SELECT setting_value FROM admin_settings WHERE setting_key = $1', [BODY_TEXT_BACKFILL_STATE_KEY],
      )).rows.map((row) => (JSON.parse(row.setting_value) as BodyTextBackfillState).status), { timeout: 30_000 }).toEqual(['done']);
      // Settle the timer's run (stop awaits it), then pause a fresh pass in flight.
      await stopBodyTextBackfill();
      armBodyTextBackfill();
      const opened = pause<[number]>();
      // The processor entry used by both modes, with a hook to pause in flight.
      const inFlight = runBodyTextBackfill({ restart: true, hooks: { atOpen: opened.hook } });
      await opened.reached;
      const stopping = stopBodyTextBackfill();
      opened.release();
      await stopping;
      expect((await inFlight).outcome).toBe('interrupted');
      expect((await state()).owner).toBeNull();
    });

    it('legacy: a failed timer invocation logs exactly one terminal outcome line (failed, fixed code, error level)', async () => {
      await insertPage();
      await run();
      await query(`UPDATE admin_settings SET setting_value = '{"v":2}' WHERE setting_key = $1`, [BODY_TEXT_BACKFILL_STATE_KEY]);
      const lines = recordOutcomeLines();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      try {
        startBodyTextBackfillWorker(3_600_000, 1_000);
        vi.advanceTimersByTime(1_000);
        stopBodyTextBackfillWorker();
      } finally {
        vi.useRealTimers();
      }
      await expect.poll(() => lines.length, { timeout: 15_000 }).toBeGreaterThan(0);
      await stopBodyTextBackfill();
      expect(lines).toEqual([expect.objectContaining({
        level: 'error', message: 'body_text backfill run finished',
        fields: expect.objectContaining({ outcome: 'failed', code: 'state_invalid' }),
      })]);
    });

    it('the BullMQ/legacy processor returns the summary string', async () => {
      await insertPage();
      const text = await processBodyTextBackfillJob({});
      expect(text).toMatch(/^body_text backfill done; pass 1 scan; /);
    });
  });

  // ─── 11. Reporting ────────────────────────────────────────────────────────

  describe('11. reporting', () => {
    it('per-commit progress, residual and final lines for ordinary, all-skip and interrupted runs; summary ≤ 500 characters; canary and raw error text absent from logs, errors and the stored result', multiPass(async (signal) => {
      const canary = 'zz-private-canary-1965';
      const lines: { level: string; message: string; payload: string }[] = [];
      for (const level of ['info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(logger, level).mockImplementation(((payload: unknown, message?: string) => {
          lines.push({ level, message: String(message), payload: JSON.stringify(payload) });
        }) as never);
      }
      // Run 1, ordinary: a repaired page whose HTML carries the canary, and an oversized residual.
      const html = `<style>@import "${canary}";</style><p>Use &amp;lt;br&amp;gt;</p>`;
      const canaryPage = await insertPage({ html, text: `@import "${canary}";Use <br>` });
      const oversized = await insertPage({ html: `<p>&amp;${'w'.repeat(5000)}</p>`, text: 'x' });
      const ordinary = await runBodyTextBackfill({ limits: { ceilingBytes: 4096 } });
      expect((await pageRow(canaryPage)).body_text).toBe(`@import "${canary}";Use &lt;br&gt;`);
      // Run 2, all-skip: the re-check pass finds nothing to write.
      signal.throwIfAborted();
      const allSkip = await processBodyTextBackfillJob({ restart: true });
      // Run 3, interrupted by a raw PostgreSQL error that quotes page text.
      signal.throwIfAborted();
      let thrown: unknown;
      try {
        await query(`CREATE OR REPLACE FUNCTION zz_backfill_test_raw() RETURNS trigger AS $$
          BEGIN RAISE EXCEPTION 'raw failure %', '${canary}'; END $$ LANGUAGE plpgsql`);
        await query('CREATE TRIGGER zz_backfill_test_raw BEFORE UPDATE OF body_text ON pages FOR EACH ROW EXECUTE FUNCTION zz_backfill_test_raw()');
        await insertPage();
        await processBodyTextBackfillJob({ restart: true });
      } catch (error) {
        thrown = error;
      } finally {
        await query('DROP TRIGGER IF EXISTS zz_backfill_test_raw ON pages');
        await query('DROP FUNCTION IF EXISTS zz_backfill_test_raw()');
      }
      const progress = lines.filter((line) => line.message === 'body_text backfill progress');
      expect(progress.length).toBeGreaterThanOrEqual(4);
      expect(lines.filter((line) => line.message === 'body_text backfill run finished')).toHaveLength(3);
      const residual = lines.filter((line) => line.message === 'body_text backfill residual');
      expect(residual.map((line) => JSON.parse(line.payload) as Record<string, unknown>)).toEqual([
        expect.objectContaining({ reason: 'oversized', pageId: oversized, column: 'published', htmlBytes: 5012, textBytes: 1 }),
      ]);
      expect(ordinary.outcome).toBe('done');
      expect(allSkip).toMatch(/^body_text backfill done; pass 2 scan; .*current=1/);
      expect(allSkip).not.toContain('repaired=');
      expect(thrown).toMatchObject({ name: 'BodyTextBackfillError', code: 'sql_P0001' });
      // What BullMQ would store in job_history: the returned summary or the error message.
      const stored = [formatBodyTextBackfillSummary(ordinary), allSkip, String((thrown as Error).message)];
      const everything = [...stored, ...lines.map((line) => `${line.message} ${line.payload}`)].join('\n');
      expect(everything).not.toContain(canary);
      expect(everything).not.toContain('raw failure');
      const huge = formatBodyTextBackfillSummary({
        outcome: 'interrupted', runId: randomUUID(), pass: 99999, phase: 'retry', bytesLoaded: Number.MAX_SAFE_INTEGER,
        interruptCode: 'reconciliation_failed',
        counts: Object.fromEntries(['repaired', 'current', 'diverged', 'no_ampersand', 'no_text', 'oversized', 'unevaluable',
          'frozen', 'baseline_referenced', 'paired_exempt', 'identity_conflict', 'unindexable', 'owners', 'gone', 'busy',
          'changed', 'page_too_large'].map((key) => [key, Number.MAX_SAFE_INTEGER])),
      });
      expect(huge.length).toBeLessThanOrEqual(500);
    }));

    // Three cold parsers, two real trigger failures and their separate record
    // transactions must all run in this case, against the same rows and log.
    it('#2115: the outcome, coverage and failed-attempt tables, the admin reads built from them and the failure-record lines carry ids and fixed codes only: no page text and no raw error text', multiPass(async (signal) => {
      const canary = 'zz-private-canary-2115';
      const lines: string[] = [];
      for (const level of ['info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(logger, level).mockImplementation(((payload: unknown, message?: string) => {
          lines.push(`${String(message)} ${JSON.stringify(payload)}`);
        }) as never);
      }
      // A page left as it is: its text, its witness and its title all carry the canary; it is in the trash.
      const html = `<p>${canary} &amp;lt;br&amp;gt;</p>`;
      const text = `${canary} <br>`;
      const exempt = await insertPage({ title: canary, html, text, deletedAt: new Date() });
      await insertVersion(exempt, { source: 'confluence', version: 3, title: canary, html: null, text });
      // A page over the limits, its copies carrying the canary.
      const tooLarge = await insertPage({ title: canary, html: '<p>plain</p>', text: 'plain', deletedAt: new Date() });
      await query(
        `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
         SELECT $1, 'local', n, $2, $3, $4 FROM generate_series(1, 3) AS n`,
        [tooLarge, canary, html, text],
      );
      const limits = { maxAffectedCopies: 2 };
      expect(counts(await run({ limits }))).toMatchObject({ paired_exempt: 1, page_too_large: 1 });
      // A failed run whose raw PostgreSQL error quotes page text, and whose record is refused with such an error too.
      signal.throwIfAborted();
      try {
        await query(`CREATE OR REPLACE FUNCTION zz_backfill_test_raw() RETURNS trigger AS $$
          BEGIN RAISE EXCEPTION 'raw failure %', '${canary}'; END $$ LANGUAGE plpgsql`);
        await query('CREATE TRIGGER zz_backfill_test_raw BEFORE UPDATE OF body_text ON pages FOR EACH ROW EXECUTE FUNCTION zz_backfill_test_raw()');
        await insertPage({ title: canary });
        await expect(run({ restart: true, limits })).rejects.toMatchObject({ code: 'sql_P0001' });
        signal.throwIfAborted();
        await query(`CREATE TRIGGER zz_backfill_test_raw_record BEFORE INSERT ON body_text_backfill_failed_attempts
                     FOR EACH ROW EXECUTE FUNCTION zz_backfill_test_raw()`);
        await expect(run({ restart: true, limits })).rejects.toMatchObject({ code: 'sql_P0001' });
      } finally {
        await query('DROP TRIGGER IF EXISTS zz_backfill_test_raw ON pages');
        await query('DROP TRIGGER IF EXISTS zz_backfill_test_raw_record ON body_text_backfill_failed_attempts');
        await query('DROP FUNCTION IF EXISTS zz_backfill_test_raw()');
      }
      const tables = {
        outcomes: (await query('SELECT * FROM body_text_backfill_page_outcomes ORDER BY page_id')).rows,
        coverage: (await query('SELECT * FROM body_text_backfill_list_coverage')).rows,
        failedAttempts: (await query('SELECT * FROM body_text_backfill_failed_attempts')).rows,
      };
      expect(tables.outcomes.map((row) => (row as { reason: string }).reason)).toEqual(['paired_exempt', 'page_too_large']);
      expect(tables.coverage).toHaveLength(1);
      expect(tables.failedAttempts).toEqual([expect.objectContaining({ code: 'sql_P0001', phase: 'scan' })]);
      expect(lines.filter((line) => line.startsWith('body_text backfill failure record'))).toEqual([
        expect.stringContaining('"code":"failure_record_failed","sqlState":"P0001"'),
      ]);
      const everything = [
        JSON.stringify(tables), JSON.stringify(await readBodyTextBackfillStatus()),
        JSON.stringify(await readBodyTextBackfillPages({ limit: 100 })), ...lines,
      ].join('\n');
      expect(everything).not.toContain(canary);
      expect(everything).not.toContain('raw failure');
    }), 60_000);
  });

  // ─── 12. Resolution paths (#2116) ─────────────────────────────────────────

  describe('12. resolution paths (#2116)', () => {
    const MIB = 1024 * 1024;
    const DAY = 24 * 3600_000;
    const pair = preFix();
    const PASS_URL = '/api/admin/body-text-backfill/pass';
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const LOCK_STATE = 'SELECT 1 FROM admin_settings WHERE setting_key = $1 FOR UPDATE';
    /** What a repair of the published text changes in the page row: the statement's column and what the triggers derive. */
    const PUBLISHED_REPAIR = [
      'body_text', 'content_revision', 'tsv', 'summary_ai_operation_id', 'summary_ai_attempt',
      'quality_ai_operation_id', 'quality_ai_attempt',
    ];

    interface Decision { page_id: number; reason: string; pass: number; basis: unknown }
    /** Every stored whole-page outcome with what it rests on. */
    async function decisions(): Promise<Decision[]> {
      return (await query<Decision>(
        'SELECT page_id, reason, pass, basis FROM body_text_backfill_page_outcomes ORDER BY page_id',
      )).rows;
    }

    /** The state row byte for byte (null: no row). */
    async function stateRow(): Promise<{ setting_value: string; updated_at: string } | null> {
      return (await query<{ setting_value: string; updated_at: string }>(
        'SELECT setting_value, updated_at::text AS updated_at FROM admin_settings WHERE setting_key = $1',
        [BODY_TEXT_BACKFILL_STATE_KEY],
      )).rows[0] ?? null;
    }

    /** The real retention with `RETENTION_VERSIONS_MAX = count`; resolves with the version rows it deleted. */
    async function retention(count: number): Promise<number | undefined> {
      const previous = process.env.RETENTION_VERSIONS_MAX;
      process.env.RETENTION_VERSIONS_MAX = String(count);
      try {
        return (await runRetentionCleanup()).page_versions;
      } finally {
        if (previous === undefined) delete process.env.RETENTION_VERSIONS_MAX;
        else process.env.RETENTION_VERSIONS_MAX = previous;
      }
    }

    /** Give every version of the page the age of its number: retention then ranks them by it. */
    async function ageByVersion(pageId: number): Promise<void> {
      await query(
        `UPDATE page_versions
            SET edited_at = TIMESTAMPTZ '2026-01-01' + version_number * interval '1 hour',
                synced_at = TIMESTAMPTZ '2026-01-01' + version_number * interval '1 hour'
          WHERE page_id = $1`,
        [pageId],
      );
    }

    async function versionNumbers(pageId: number): Promise<number[]> {
      return (await query<{ version_number: number }>(
        'SELECT version_number FROM page_versions WHERE page_id = $1 ORDER BY version_number', [pageId],
      )).rows.map((row) => row.version_number);
    }

    /** The stored re-check time has come (controlled database clock). */
    async function dayOver(): Promise<void> {
      await patchState({ nextFullPassAfter: new Date((await dbNow()) - 1000).toISOString() });
    }

    /** Run `pass` and prove it wrote nothing of these pages: each page row and every version row is byte-identical. */
    async function leftAsItIs(pageIds: number[], pass: () => Promise<BodyTextBackfillSummary>): Promise<BodyTextBackfillSummary> {
      const rows = async () => Promise.all(pageIds.map(async (id) => ({ page: await pageRow(id), versions: await versionRows(id) })));
      const before = await rows();
      const summary = await pass();
      expect(await rows()).toEqual(before);
      return summary;
    }

    /**
     * What an ordinary save does to the published column: new html and the
     * text the current converter derives from it, as one versioned write.
     * Never a statement of the job.
     */
    async function savePublished(pageId: number, html: string): Promise<void> {
      await query(
        'UPDATE pages SET body_html = $2, body_storage = $2, body_text = $3, version = version + 1 WHERE id = $1',
        [pageId, html, htmlToText(html)],
      );
    }

    /** The pass route on the real authentication plugin; `seam` supplies the options of the pass a request starts. */
    async function passApp(
      routes: typeof adminBodyTextBackfillRoutes, seam: () => BodyTextBackfillPassOptions,
    ): Promise<FastifyInstance> {
      const instance = Fastify({ logger: false });
      await instance.register(sensible);
      await instance.register(authPlugin);
      await instance.register(routes, { prefix: '/api', passOptions: seam });
      await instance.ready();
      return instance;
    }

    let app: FastifyInstance;
    let passOptions: BodyTextBackfillPassOptions = {};

    beforeAll(async () => {
      app = await passApp(adminBodyTextBackfillRoutes, () => passOptions);
    });

    afterAll(async () => {
      await app.close();
    });

    beforeEach(() => {
      passOptions = {};
    });

    async function adminToken(): Promise<string> {
      return generateAccessToken({ sub: await insertUser('admin'), username: 'backfill-admin', role: 'admin' });
    }

    /** The metadata of every audit row of a pass request, oldest first. */
    async function passAudit(): Promise<Record<string, unknown>[]> {
      return (await query<{ metadata: Record<string, unknown> }>(
        `SELECT metadata FROM audit_log
          WHERE action = 'ADMIN_ACTION' AND resource_type = 'body_text_backfill' ORDER BY created_at, id`,
      )).rows.map((row) => row.metadata);
    }

    /** The pass a request started in this backend has ended: the state is at rest and the invocation is over. */
    async function passEnded(pass: number): Promise<void> {
      await expect.poll(async () => {
        const doc = await state();
        return doc.pass === pass && doc.owner === null;
      }, { timeout: 30_000, interval: 20 }).toBe(true);
      await stopBodyTextBackfill();
      armBodyTextBackfill();
    }

    // ─── T3.1: page_too_large and retention ─────────────────────────────────

    describe('T3.1 page_too_large and retention (R5-3; limits scaled, real runRetentionCleanup)', () => {
      /** `count` affected history copies, each with its own text of 19 corrected bytes. */
      async function affectedVersions(pageId: number, count: number): Promise<string[]> {
        const ids: string[] = [];
        for (let version = 1; version <= count; version += 1) {
          ids.push(await insertVersion(pageId, { version, ...preFix(`w${version}`) }));
        }
        await ageByVersion(pageId);
        return ids;
      }
      const BYTES = Buffer.byteLength(preFix('w1').fixed);

      it('(a) retention leaves the page over the byte limit → each pass completes with a current refusal and a daily re-check; nothing of the page is written', async () => {
        const limits = { maxCorrectedBytes: 30 };
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        await affectedVersions(pageId, 4);
        const size = { kind: 'size', affectedCopies: 2, correctedBytes: 2 * BYTES };
        const first = await leftAsItIs([pageId], () => run({ limits }));
        expect(first.outcome).toBe('done');
        const completed = (await state()).firstCompletedAt;
        expect(counts(first)).toMatchObject({ page_too_large: 1 });
        expect(await decisions()).toEqual([{ page_id: pageId, reason: 'page_too_large', pass: 1, basis: size }]);

        // Retention keeps the newest three: three eligible copies, 57 bytes of corrected text, the limit is 30.
        expect(await retention(3)).toBe(1);
        expect(await versionNumbers(pageId)).toEqual([2, 3, 4]);
        await dayOver();
        const second = await leftAsItIs([pageId], () => run({ limits }));
        expect(second.outcome).toBe('done');
        expect(counts(second)).toMatchObject({ page_too_large: 1 });
        expect(counts(second).repaired ?? 0).toBe(0);
        expect(await decisions()).toEqual([{ page_id: pageId, reason: 'page_too_large', pass: 2, basis: size }]);
        const doc = await state();
        expect(doc).toMatchObject({
          status: 'done', pass: 2, tooLarge: 0, firstCompletedAt: completed,
          passTotals: { page_too_large: 1 }, totals: { page_too_large: 2 },
        });
        expect(Date.parse(doc.nextFullPassAfter!)).toBe(Date.parse(doc.passStartedAt!) + DAY);
        expect(await versionNumbers(pageId)).toEqual([2, 3, 4]);
      });

      it('(b) made eligible by retention: over the byte limit before, inside it after → the next pass repairs every remaining copy in one transaction and deletes the row; done', async () => {
        const limits = { maxCorrectedBytes: 60 };
        const pageId = await insertPage({ html: pair.html, text: pair.text });
        const ids = await affectedVersions(pageId, 3);
        const first = await leftAsItIs([pageId], () => run({ limits }));
        expect(counts(first)).toMatchObject({ page_too_large: 1 });
        expect(await decisions()).toEqual([{
          page_id: pageId, reason: 'page_too_large', pass: 1,
          basis: { kind: 'size', affectedCopies: 4, correctedBytes: 4 * BYTES },
        }]);

        expect(await retention(2)).toBe(1);
        expect(await versionNumbers(pageId)).toEqual([2, 3]);
        const before = { page: await pageRow(pageId), versions: await versionRows(pageId) };
        const texts = async () => [
          (await pageRow(pageId)).body_text, ...(await versionRows(pageId)).map((row) => row.body_text),
        ];
        const old = await texts();
        // Another session sees no corrected copy until the one closing transaction commits, then all of them.
        const closes: unknown[][] = [];
        await dayOver();
        const second = await run({
          limits,
          hooks: { beforeCommit: async (step, ownerId) => { if (step === 'close' && ownerId === pageId) closes.push(await texts()); } },
        });
        expect(closes).toEqual([old]);
        expect(second.outcome).toBe('done');
        expect(counts(second)).toMatchObject({ repaired: 3 });
        expect(counts(second).page_too_large ?? 0).toBe(0);
        const after = { page: await pageRow(pageId), versions: await versionRows(pageId) };
        expect(after.page.body_text).toBe(pair.fixed);
        expectUnchangedExcept(before.page, after.page, PUBLISHED_REPAIR);
        expect(after.versions.map((row) => [row.id, row.body_text]).sort()).toEqual([
          [ids[1], preFix('w2').fixed], [ids[2], preFix('w3').fixed],
        ].sort());
        after.versions.forEach((row, index) => expectUnchangedExcept(before.versions[index]!, row, ['body_text']));
        expect(await decisions()).toEqual([]);
        expect(await state()).toMatchObject({ status: 'done', pass: 2, tooLarge: 0 });
      });

      it('(c) a link is not counted (differential): of two pages with the same versions, over the copy limit if all were counted, the one whose linked versions leave the unlinked ones inside the limit is repaired in the same pass that refuses the other; its linked versions are counted baseline_referenced and unchanged; after retention at count 1 the linked rows are still stored and one unlinked copy is eligible', async () => {
        const limits = { maxAffectedCopies: 2 };
        const actor = await insertUser();
        const counted = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        await affectedVersions(counted, 4);
        const linked = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const ids = await affectedVersions(linked, 4);
        await insertBaseline(linked, actor, ids[0]!);
        await insertBaseline(linked, actor, ids[1]!);
        const linkedRows = [await versionRow(ids[0]!), await versionRow(ids[1]!)];
        const linkedPage = await pageRow(linked);

        const first = await leftAsItIs([counted], () => run({ limits }));
        expect(first.outcome).toBe('done');
        // `owners` counts the pages a pass closed: the refused page is counted as page_too_large alone.
        expect(counts(first)).toMatchObject({ page_too_large: 1, repaired: 2, baseline_referenced: 2, owners: 1 });
        expect(await decisions()).toEqual([{
          page_id: counted, reason: 'page_too_large', pass: 1,
          basis: { kind: 'size', affectedCopies: 3, correctedBytes: 3 * BYTES },
        }]);
        expect(await pageRow(linked)).toEqual(linkedPage);
        expect([await versionRow(ids[0]!), await versionRow(ids[1]!)]).toEqual(linkedRows);
        expect((await versionRow(ids[2]!))!.body_text).toBe(preFix('w3').fixed);
        expect((await versionRow(ids[3]!))!.body_text).toBe(preFix('w4').fixed);

        // Count 1 (E21): every version but the newest is ranked out; the linked ones are spared and stay stored.
        expect(await retention(1)).toBe(4);
        expect(await versionNumbers(counted)).toEqual([4]);
        expect(await versionNumbers(linked)).toEqual([1, 2, 4]);
        expect([await versionRow(ids[0]!), await versionRow(ids[1]!)]).toEqual(linkedRows);
        await dayOver();
        const second = await leftAsItIs([linked], () => run({ limits }));
        expect(second.outcome).toBe('done');
        // One eligible copy on each page: the refused page's is repaired, the other's is current already.
        expect(counts(second)).toMatchObject({ repaired: 1, current: 1, baseline_referenced: 2, owners: 2 });
        expect(counts(second).page_too_large ?? 0).toBe(0);
        expect(await decisions()).toEqual([]);
      });

      it('(c) a linked version that holds the text of an affected copy: the page is inside the limit without it and is paired_exempt with witnessKind baseline_snapshot, which does not keep the state from done; where the linked versions are the newest, retention at their count deletes every unlinked version (E21)', async () => {
        const limits = { maxAffectedCopies: 3 };
        const actor = await insertUser();
        // Published and two versions are affected; a fourth copy, linked, holds the published text.
        const pageId = await insertPage({ html: pair.html, text: pair.text });
        const witness = await insertVersion(pageId, { version: 1, html: pair.html, text: pair.text });
        await insertVersion(pageId, { version: 2, ...preFix('w2') });
        await insertVersion(pageId, { version: 3, ...preFix('w3') });
        await insertBaseline(pageId, actor, witness);
        await ageByVersion(pageId);
        // Two old unlinked versions under three newer linked ones.
        const newestLinked = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        await insertVersion(newestLinked, { version: 1, ...preFix('w1') });
        await insertVersion(newestLinked, { version: 2, ...preFix('w2') });
        for (const version of [3, 4, 5]) {
          await insertBaseline(newestLinked, actor, await insertVersion(newestLinked, { version, ...preFix(`w${version}`) }));
        }
        await ageByVersion(newestLinked);

        expect(await retention(3)).toBe(2);
        expect(await versionNumbers(pageId)).toEqual([1, 2, 3]);
        expect(await versionNumbers(newestLinked)).toEqual([3, 4, 5]);

        const summary = await leftAsItIs([pageId, newestLinked], () => run({ limits }));
        expect(summary.outcome).toBe('done');
        expect(counts(summary)).toMatchObject({ paired_exempt: 3, baseline_referenced: 4, owners: 2 });
        expect(counts(summary).page_too_large ?? 0).toBe(0);
        expect(counts(summary).repaired ?? 0).toBe(0);
        expect(await decisions()).toEqual([{
          page_id: pageId, reason: 'paired_exempt', pass: 1,
          basis: { kind: 'witness', witness, witnessKind: 'baseline_snapshot', member: 'published' },
        }]);
        expect(await state()).toMatchObject({ status: 'done', tooLarge: 0 });
      });
    });

    // ─── T3.2: over the copy limit ──────────────────────────────────────────

    describe('T3.2 over the copy limit → real retention → repaired', () => {
      const limits = { maxAffectedCopies: 2 };

      /** A page refused for three affected history copies, then reduced to two by the real retention. */
      async function refusedThenReduced(): Promise<{ pageId: number; stored: string }> {
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        for (const version of [1, 2, 3]) await insertVersion(pageId, { version, ...preFix(`w${version}`) });
        await ageByVersion(pageId);
        const first = await leftAsItIs([pageId], () => run({ limits }));
        expect(first.outcome).toBe('done');
        expect(await decisions()).toEqual([{
          page_id: pageId, reason: 'page_too_large', pass: 1, basis: { kind: 'size', affectedCopies: 3, correctedBytes: 57 },
        }]);
        const doc = await state();
        expect(Date.parse(doc.nextFullPassAfter!)).toBe(Date.parse(doc.passStartedAt!) + DAY);
        expect(await retention(2)).toBe(1);
        expect(await versionNumbers(pageId)).toEqual([2, 3]);
        return { pageId, stored: doc.nextFullPassAfter! };
      }

      async function expectRepaired(pageId: number): Promise<void> {
        expect((await versionRows(pageId)).map((row) => row.body_text).sort())
          .toEqual([preFix('w2').fixed, preFix('w3').fixed].sort());
        expect(await decisions()).toEqual([]);
      }

      it("by the job's own pass: a tick before the day is over does nothing, the first tick after it repairs the page whole", async () => {
        const { pageId } = await refusedThenReduced();
        const resting = await stateRow();
        const early = await leftAsItIs([pageId], () => run({ limits }));
        expect(early).toMatchObject({ outcome: 'already_completed', counts: {} });
        expect(await stateRow()).toEqual(resting);
        expect(await decisions()).toHaveLength(1);

        await dayOver();
        const daily = await run({ limits });
        expect(daily.outcome).toBe('done');
        expect(counts(daily)).toMatchObject({ repaired: 2 });
        await expectRepaired(pageId);
        expect(await state()).toMatchObject({ status: 'done', pass: 2, tooLarge: 0 });
      });

      it('by a requested pass before the day is over (POST …/pass): 202 with the pass number, the page is repaired whole and the stored re-check is kept', async () => {
        const { pageId, stored } = await refusedThenReduced();
        passOptions = { limits };
        const response = await app.inject({
          method: 'POST', url: PASS_URL, headers: { authorization: `Bearer ${await adminToken()}` },
        });
        expect(response.statusCode).toBe(202);
        expect(response.json()).toEqual({ started: true, pass: 2 });
        await passEnded(2);
        await expectRepaired(pageId);
        // The re-check the refused page stood for is still owed and earlier than this pass's own.
        expect(await state()).toMatchObject({ status: 'done', pass: 2, tooLarge: 0, nextFullPassAfter: stored });
        expect(await passAudit()).toEqual([{
          action: 'request_body_text_backfill_pass', requestId: expect.stringMatching(UUID), result: 'started', pass: 2,
        }]);
      });
    });

    // ─── T3.3 – T3.8: one remedy per reason ─────────────────────────────────

    it('T3.3 paired_exempt, baseline-linked witness: the baseline cannot be deleted, a newer baseline and retention change nothing and the page stays as it is; an ordinary write then makes the published text current while the linked snapshot keeps its text', async () => {
      const actor = await insertUser();
      const pageId = await insertPage({ html: pair.html, text: pair.text });
      const old = await insertVersion(pageId, { version: 1, html: '<p>old</p>', text: 'old' });
      const snapshot = await insertVersion(pageId, { version: 3, html: pair.html, text: pair.text });
      const baselineId = await insertBaseline(pageId, actor, snapshot);
      const decision = {
        page_id: pageId, reason: 'paired_exempt',
        basis: { kind: 'witness', witness: snapshot, witnessKind: 'baseline_snapshot', member: 'published' },
      };
      const first = await leftAsItIs([pageId], () => run());
      expect(first.outcome).toBe('done');
      expect(counts(first)).toMatchObject({ paired_exempt: 1, baseline_referenced: 1 });
      expect(await decisions()).toEqual([{ ...decision, pass: 1 }]);

      await expect(query('DELETE FROM page_baselines WHERE id = $1', [baselineId])).rejects.toThrow(/cannot be deleted/);
      // A newer published baseline of the page, linking another snapshot: the first link stays.
      const newer = await insertVersion(pageId, { version: 4, html: '<p>newer</p>', text: 'newer' });
      await insertBaseline(pageId, actor, newer);
      // Retention down to one version removes the unlinked old row and spares both linked ones.
      await ageByVersion(pageId);
      const linked = await versionRow(snapshot);
      expect(await retention(1)).toBe(1);
      expect(await versionRow(old)).toBeUndefined();
      expect(await versionNumbers(pageId)).toEqual([3, 4]);
      const second = await leftAsItIs([pageId], () => run({ restart: true }));
      expect(second.outcome).toBe('done');
      expect(counts(second)).toMatchObject({ paired_exempt: 1, baseline_referenced: 2 });
      expect(await decisions()).toEqual([{ ...decision, pass: 2 }]);
      expect((await pageRow(pageId)).body_text).toBe(pair.text);

      expect(await readBodyTextBackfillPages({ reason: 'paired_exempt', limit: 10 })).toMatchObject({
        total: 1, coverage: { status: 'complete' }, items: [{ pageId, pass: 2, current: true, basis: decision.basis }],
      });

      // An ordinary save changes the editable text only, not the linked snapshot.
      const edited = `${pair.html}<p>edited</p>`;
      await savePublished(pageId, edited);
      const third = await leftAsItIs([pageId], () => run({ restart: true }));
      expect(third.outcome).toBe('done');
      expect(counts(third)).toMatchObject({ current: 1, baseline_referenced: 2 });
      expect(counts(third).paired_exempt ?? 0).toBe(0);
      expect(await decisions()).toEqual([]);
      expect((await pageRow(pageId)).body_text).toBe(htmlToText(edited));
      expect(await versionRow(snapshot)).toEqual(linked);
      expect(linked!.body_text).toBe(pair.text);
    });

    it('T3.4 paired_exempt, text-only witness: once the real retention removes that row, the next pass repairs the page', async () => {
      const pageId = await insertPage({ html: pair.html, text: pair.text });
      const textOnly = await insertVersion(pageId, { source: 'confluence', version: 3, html: null, text: pair.text });
      const keep = await insertVersion(pageId, { version: 5, html: '<p>newer</p>', text: 'newer' });
      await ageByVersion(pageId);
      const first = await leftAsItIs([pageId], () => run());
      expect(first.outcome).toBe('done');
      expect(counts(first)).toMatchObject({ paired_exempt: 1 });
      expect(await decisions()).toEqual([{
        page_id: pageId, reason: 'paired_exempt', pass: 1,
        basis: { kind: 'witness', witness: textOnly, witnessKind: 'text_only_snapshot', member: 'published' },
      }]);

      expect(await retention(1)).toBe(1);
      expect(await versionRow(textOnly)).toBeUndefined();
      const before = { page: await pageRow(pageId), kept: await versionRow(keep) };
      const second = await run({ restart: true });
      expect(second.outcome).toBe('done');
      expect(counts(second)).toMatchObject({ repaired: 1 });
      const after = await pageRow(pageId);
      expect(after.body_text).toBe(pair.fixed);
      expectUnchangedExcept(before.page, after, PUBLISHED_REPAIR);
      expect(await versionRow(keep)).toEqual(before.kept);
      expect(await decisions()).toEqual([]);
    });

    it("T3.5 paired_exempt, a frozen page's own text: after the real thaw the page is still exempt, now under the freeze's own linked snapshot", async () => {
      const admin = await freezingAdmin();
      const pageId = await insertPage({ html: pair.html, text: pair.text, createdBy: admin });
      const history = await insertVersion(pageId, { version: 3, html: pair.html, text: pair.text });
      const frozen = await realFreeze(pageId, admin);
      const first = await leftAsItIs([pageId], () => run());
      expect(first.outcome).toBe('done');
      expect(counts(first)).toMatchObject({ frozen: 1, paired_exempt: 1, baseline_referenced: 1 });
      expect(await decisions()).toEqual([{
        page_id: pageId, reason: 'paired_exempt', pass: 1,
        basis: { kind: 'witness', witness: 'published', witnessKind: 'frozen_page_text', member: history },
      }]);

      await realThaw(pageId, admin, frozen);
      const freezeSnapshot = (await query<{ id: string }>(
        'SELECT version_snapshot_id::text AS id FROM page_baselines WHERE id = $1', [frozen.baselineId],
      )).rows[0]!.id;
      expect(freezeSnapshot).not.toBe(history);
      const second = await leftAsItIs([pageId], () => run({ restart: true }));
      expect(second.outcome).toBe('done');
      expect(counts(second)).toMatchObject({ paired_exempt: 2, baseline_referenced: 1 });
      expect(counts(second).repaired ?? 0).toBe(0);
      expect(await decisions()).toEqual([{
        page_id: pageId, reason: 'paired_exempt', pass: 2,
        basis: { kind: 'witness', witness: freezeSnapshot, witnessKind: 'baseline_snapshot', member: expect.any(String) },
      }]);
      expect((await pageRow(pageId)).body_text).toBe(pair.text);
      expect((await versionRow(history))!.body_text).toBe(pair.text);
      expect((await versionRow(freezeSnapshot))!.body_text).toBe(pair.text);
      expect(await readBodyTextBackfillPages({ reason: 'paired_exempt', limit: 10 })).toMatchObject({
        total: 1, coverage: { status: 'complete' },
        items: [{ pageId, current: true, pass: 2, basis: { witness: freezeSnapshot, witnessKind: 'baseline_snapshot' } }],
      });
    });

    it('T3.7 unindexable: after an ordinary edit that makes the published text fit, the next pass repairs the rest of the page', async () => {
      // Old text: 90,000 tags (no lexemes). Corrected: 90,000 words, beyond the 1 MB tsvector limit.
      const terms = Array.from({ length: 90_000 }, (_, index) => `w${index.toString(36)}xxxxxxxx`);
      const huge = {
        html: `<p>${terms.map((term) => `&amp;lt;${term}&amp;gt;`).join(' ')}</p>`,
        text: terms.map((term) => `<${term}>`).join(' '),
      };
      const draft = preFix('em', 'Draft');
      const history = preFix('code', 'Old');
      const pageId = await insertPage({ html: huge.html, text: huge.text, draftHtml: draft.html, draftText: draft.text });
      const versionId = await insertVersion(pageId, { version: 1, html: history.html, text: history.text });
      const first = await leftAsItIs([pageId], () => run());
      expect(first.outcome).toBe('done');
      expect(counts(first)).toMatchObject({ unindexable: 3 });
      expect(await decisions()).toEqual([{ page_id: pageId, reason: 'unindexable', pass: 1, basis: { kind: 'published_text' } }]);

      await savePublished(pageId, '<p>short now</p>');
      const before = { page: await pageRow(pageId), version: await versionRow(versionId) };
      const second = await run({ restart: true });
      expect(second.outcome).toBe('done');
      expect(counts(second)).toMatchObject({ repaired: 2 });
      expect(counts(second).unindexable ?? 0).toBe(0);
      const after = { page: await pageRow(pageId), version: await versionRow(versionId) };
      expect(after.page).toMatchObject({ body_text: 'short now', draft_body_text: draft.fixed });
      expect(after.version!.body_text).toBe(history.fixed);
      expectUnchangedExcept(before.page, after.page, [
        'draft_body_text', 'content_revision', 'summary_ai_operation_id', 'summary_ai_attempt',
        'quality_ai_operation_id', 'quality_ai_attempt',
      ]);
      expectUnchangedExcept(before.version!, after.version!, ['body_text']);
      expect(await decisions()).toEqual([]);
    });

    it('T3.8 oversized (a single copy): counted, not listed and never loaded while the other copies are repaired; an ordinary write of that column replaces it and the page is then current', async () => {
      const limits = { ceilingBytes: 4096 };
      const big = `<p>&amp;lt;br&amp;gt; ${'z'.repeat(6000)}</p>`;
      const pageId = await insertPage({ html: big, text: `<br> ${'z'.repeat(6000)}` });
      const versionId = await insertVersion(pageId, { version: 1, html: pair.html, text: pair.text });
      const page = await pageRow(pageId);
      const first = await run({ limits });
      expect(first.outcome).toBe('done');
      expect(counts(first)).toMatchObject({ oversized: 1, repaired: 1 });
      expect(await pageRow(pageId)).toEqual(page);
      expect((await versionRow(versionId))!.body_text).toBe(pair.fixed);
      expect(await decisions()).toEqual([]);
      // Left alone it stays: the next pass counts it again.
      expect(counts(await leftAsItIs([pageId], () => run({ restart: true, limits })))).toMatchObject({ oversized: 1, current: 1 });

      const edited = '<p>short &amp;lt;br&amp;gt;</p>';
      await savePublished(pageId, edited);
      const third = await leftAsItIs([pageId], () => run({ restart: true, limits }));
      expect(third.outcome).toBe('done');
      expect(counts(third)).toMatchObject({ current: 2 });
      expect(counts(third).oversized ?? 0).toBe(0);
      expect((await pageRow(pageId)).body_text).toBe('short &lt;br&gt;');
    });

    it('T3.8 unevaluable (a single copy): counted in every pass, never listed and never written; the state still reaches done', async () => {
      const copy = randomUUID();
      // The parser answers this one pair `unevaluable` in place of its real outcome.
      const entry = interceptingEntry(`
        outgoing = (message) => (message.type !== 'result' ? message : {
          ...message,
          results: message.results.map((result: any) => (
            result.key === 'v:${copy}' ? { key: result.key, outcome: 'unevaluable' } : result)),
        });
      `);
      const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
      await insertVersion(pageId, { id: copy, version: 1, html: '<p>A &amp; B</p>', text: 'A & B' });
      const repaired = await insertVersion(pageId, { version: 2, html: pair.html, text: pair.text });
      const first = await run({ parserEntry: entry.url });
      expect(first.outcome).toBe('done');
      expect(counts(first)).toMatchObject({ unevaluable: 1, repaired: 1 });
      expect((await versionRow(repaired))!.body_text).toBe(pair.fixed);
      const second = await leftAsItIs([pageId], () => run({ restart: true, parserEntry: entry.url }));
      expect(second.outcome).toBe('done');
      expect(counts(second)).toMatchObject({ unevaluable: 1, current: 1 });
      expect((await versionRow(copy))!.body_text).toBe('A & B');
      expect(await decisions()).toEqual([]);
      expect(await state()).toMatchObject({ status: 'done', pass: 2, totals: { unevaluable: 2 } });
    }, 60_000);

    it('T3.8 paired_exempt, the witness is another copy (a diverged draft: its stored text is neither derivation of its html): an ordinary write of that column ends the exemption and the next pass repairs the page', async () => {
      const draftHtml = '<p>Use &amp;lt;br&amp;gt; here, rewritten</p>';
      const pageId = await insertPage({ html: pair.html, text: pair.text, draftHtml, draftText: pair.text });
      const first = await leftAsItIs([pageId], () => run());
      expect(first.outcome).toBe('done');
      expect(counts(first)).toMatchObject({ paired_exempt: 1, diverged: 1 });
      expect(await decisions()).toEqual([{
        page_id: pageId, reason: 'paired_exempt', pass: 1,
        basis: { kind: 'witness', witness: 'draft', witnessKind: 'other_copy', member: 'published' },
      }]);

      // What an ordinary draft save does: the draft's text follows its html again.
      await query('UPDATE pages SET draft_body_text = $2 WHERE id = $1', [pageId, htmlToText(draftHtml)]);
      const before = await pageRow(pageId);
      const second = await run({ restart: true });
      expect(second.outcome).toBe('done');
      expect(counts(second)).toMatchObject({ repaired: 1, current: 1 });
      const after = await pageRow(pageId);
      expect(after.body_text).toBe(pair.fixed);
      expectUnchangedExcept(before, after, PUBLISHED_REPAIR);
      expect(await decisions()).toEqual([]);
    });

    // ─── T3.10: request a pass ──────────────────────────────────────────────

    describe.each([
      { mode: 'USE_BULLMQ true (ticks through processBodyTextBackfillJob)', bullmq: true },
      { mode: 'USE_BULLMQ false (ticks through the legacy timer)', bullmq: false },
    ])('T3.10 request a pass — $mode', ({ bullmq }) => {
      /** One backend process: its job module and the fields of every terminal line it has logged in this case. */
      interface Backend {
        job: Pick<typeof JobModule,
          'processBodyTextBackfillJob' | 'startBodyTextBackfillWorker' | 'stopBodyTextBackfillWorker'
          | 'stopBodyTextBackfill' | 'armBodyTextBackfill' | 'runBodyTextBackfill'>;
        terminal: Record<string, unknown>[];
      }
      interface OtherBackend extends Backend {
        app: FastifyInstance;
        passOptions: BodyTextBackfillPassOptions;
        close(): Promise<void>;
      }
      interface Answer { status: number; body: unknown }

      function terminalLines(log: typeof logger): Record<string, unknown>[] {
        const lines: Record<string, unknown>[] = [];
        for (const level of ['info', 'warn', 'error'] as const) {
          vi.spyOn(log, level).mockImplementation(((fields: Record<string, unknown>, message?: string) => {
            if (fields?.job === 'body_text_backfill' && message === 'body_text backfill run finished') lines.push(fields);
          }) as never);
        }
        return lines;
      }

      /** A second replica: fresh module instances with their own process state, pool, log and pass route. */
      async function otherBackend(): Promise<OtherBackend> {
        vi.resetModules();
        const job = await import('./body-text-backfill.js');
        const postgres = await import('../db/postgres.js');
        const log = await import('../utils/logger.js');
        const routes = await import('../../routes/foundation/admin-body-text-backfill.js');
        vi.resetModules();
        // Its pool exists before a case reroutes this backend's connections.
        await postgres.query('SELECT 1');
        const backend: OtherBackend = {
          job, terminal: terminalLines(log.logger), passOptions: {},
          app: await passApp(routes.adminBodyTextBackfillRoutes, () => backend.passOptions),
          close: async () => {
            releasePauses();
            await backend.app.close();
            await job.stopBodyTextBackfill();
            await postgres.closePool();
          },
        };
        return backend;
      }

      let main: Backend;
      let token = '';
      let answers: string[] = [];
      let previousMode: string | undefined;
      /** A promise a case awaits later: if the case fails first, its rejection is not left unhandled. */
      function later<T>(promise: Promise<T>): Promise<T> {
        promise.catch(() => undefined);
        return promise;
      }

      beforeEach(async () => {
        previousMode = process.env.USE_BULLMQ;
        process.env.USE_BULLMQ = String(bullmq);
        main = {
          job: {
            processBodyTextBackfillJob, startBodyTextBackfillWorker, stopBodyTextBackfillWorker,
            stopBodyTextBackfill, armBodyTextBackfill, runBodyTextBackfill,
          },
          terminal: terminalLines(logger),
        };
        token = await adminToken();
        answers = [];
      });

      afterEach(async () => {
        if (previousMode === undefined) delete process.env.USE_BULLMQ;
        else process.env.USE_BULLMQ = previousMode;
        // No answer and no audit row says that a pass is running.
        expect(answers.join('\n') + JSON.stringify(await passAudit())).not.toContain('pass_running');
      });

      async function request(target: FastifyInstance = app, bearer: string | null = token): Promise<Answer> {
        const response = await target.inject({
          method: 'POST', url: PASS_URL, headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` },
        });
        answers.push(response.body);
        return { status: response.statusCode, body: response.json() };
      }
      const started = (pass: number): Answer => ({ status: 202, body: { started: true, pass } });
      const notStarted = (status: 409 | 503, reason: string): Answer => ({ status, body: { code: 'pass_not_started', reason } });
      const unknown = (reason: string): Answer => ({ status: 503, body: { code: 'pass_unknown', reason } });
      const audited = (fields: Record<string, unknown>, action = 'request_body_text_backfill_pass') =>
        ({ action, requestId: expect.stringMatching(UUID), ...fields });

      /**
       * One hourly tick of `backend` through the queue mode's entry point (on:
       * the processor BullMQ calls; off: the legacy timer); resolves once the
       * invocation has ended with `outcome`.
       */
      async function tick(
        backend: Backend, outcome: BodyTextBackfillSummary['outcome'], options: BodyTextBackfillOptions = {},
      ): Promise<void> {
        const before = backend.terminal.length;
        if (bullmq) {
          await backend.job.processBodyTextBackfillJob({}, options);
        } else {
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
          try {
            backend.job.startBodyTextBackfillWorker(3_600_000, 1_000, options);
            vi.advanceTimersByTime(1_000);
            backend.job.stopBodyTextBackfillWorker();
          } finally {
            vi.useRealTimers();
          }
        }
        await expect.poll(() => backend.terminal.slice(before).map((line) => line.outcome), { timeout: 60_000, interval: 20 })
          .toContain(outcome);
        if (!bullmq) {
          // The run has logged its terminal line; the stop waits for what is left of the invocation.
          await backend.job.stopBodyTextBackfill();
          backend.job.armBodyTextBackfill();
        }
      }

      /** The scaled lease of the stored state has run out on the database clock. */
      async function leaseOver(leaseMs: number): Promise<void> {
        await expect.poll(async () => (await query<{ over: boolean }>(
          `SELECT NOW() - updated_at > $2 * interval '1 millisecond' AS over FROM admin_settings WHERE setting_key = $1`,
          [BODY_TEXT_BACKFILL_STATE_KEY, leaseMs],
        )).rows[0]!.over, { timeout: 15_000, interval: 50 }).toBe(true);
      }

      const atClaimCommit = (hook: () => Promise<void> | void): BodyTextBackfillHooks => ({
        beforeCommit: async (step) => { if (step === 'claim') await hook(); },
      });

      it('401 without a token and 403 for a non-admin: nothing is claimed and no request is audited', async () => {
        expect((await request(app, null)).status).toBe(401);
        const member = await generateAccessToken({ sub: await insertUser(), username: 'backfill-user', role: 'user' });
        expect((await request(app, member)).status).toBe(403);
        expect(await stateRow()).toBeNull();
        expect(await passAudit()).toEqual([]);
      });

      it('202 with the pass number from done, from waiting and from an unfinished (idle) pass, and that pass runs; a request after a pass has ended starts the next one', async () => {
        const pageId = await insertPage();
        const breakAgain = () => query('UPDATE pages SET body_text = $2 WHERE id = $1', [pageId, pair.text]);
        await tick(main, 'done');
        expect(await state()).toMatchObject({ status: 'done', pass: 1 });

        // From done: the requested pass repairs what has become wrong since.
        await breakAgain();
        expect(await request()).toEqual(started(2));
        await passEnded(2);
        expect((await pageRow(pageId)).body_text).toBe(pair.fixed);
        expect(await state()).toMatchObject({ status: 'done', pass: 2 });

        // The next requested pass completes even though it refuses the page.
        await breakAgain();
        passOptions = { limits: { maxAffectedCopies: 0 } };
        expect(await request()).toEqual(started(3));
        await passEnded(3);
        expect(await state()).toMatchObject({ status: 'done', pass: 3, tooLarge: 0, passTotals: { page_too_large: 1 } });

        // From the waiting state an older backend wrote after that same refusal.
        await patchState({ status: 'waiting', tooLarge: 1 });
        passOptions = {};
        expect(await request()).toEqual(started(4));
        await passEnded(4);
        expect((await pageRow(pageId)).body_text).toBe(pair.fixed);
        expect(await state()).toMatchObject({ status: 'done', pass: 4, tooLarge: 0 });

        // From idle: a pass stopped in its scan is not resumed, a fresh one starts.
        await breakAgain();
        expect((await run({ restart: true, hooks: { atOpen: () => { void stopBodyTextBackfill(); } } })).outcome).toBe('interrupted');
        armBodyTextBackfill();
        expect(await state()).toMatchObject({ status: 'idle', phase: 'scan', pass: 5 });
        expect(await request()).toEqual(started(6));
        await passEnded(6);
        expect((await pageRow(pageId)).body_text).toBe(pair.fixed);
        expect(await state()).toMatchObject({ status: 'done', pass: 6 });

        expect(await passAudit()).toEqual([2, 3, 4, 6].map((pass) => audited({ result: 'started', pass })));
      });

      it('this process already inside a run (a tick held by a hook) → 409 pass_not_started / local_run_active at once, no statement of the job sent; 202 once the tick has ended', async () => {
        await insertPage();
        const held = pause<[number]>();
        const ticking = later(tick(main, 'done', { hooks: { atOpen: held.hook } }));
        await held.reached;
        const before = await stateRow();
        // Every statement any connection of this process sends while the request is answered.
        const statements: string[] = [];
        const send = pg.Client.prototype.query;
        const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
          const config = (typeof args[0] === 'string' ? { text: args[0], values: args[1] } : args[0]) as { text?: string; values?: unknown };
          statements.push(`${config.text} ${JSON.stringify(Array.isArray(config.values) ? config.values : [])}`);
          return Reflect.apply(send, this, args) as never;
        });
        const answer = await request();
        spy.mockRestore();
        expect(answer).toEqual(notStarted(409, 'local_run_active'));
        // Authentication and the audit row are the request's only statements: no transaction, nothing about the state.
        expect(statements.length).toBeGreaterThan(0);
        expect(statements.filter((sql) => /BEGIN|FOR UPDATE/.test(sql) || sql.includes(BODY_TEXT_BACKFILL_STATE_KEY))).toEqual([]);
        expect(await stateRow()).toEqual(before);
        held.release();
        await ticking;
        expect(await request()).toEqual(started(2));
        await passEnded(2);
        expect(await passAudit()).toEqual([
          audited({ result: 'not_started', reason: 'local_run_active' }), audited({ result: 'started', pass: 2 }),
        ]);
      });

      it("two replicas, the other's claim committed and its lease live → 409 pass_not_started / lease_held, the state unchanged", async () => {
        await insertPage();
        const other = await otherBackend();
        try {
          const held = pause<[number]>();
          const ticking = later(tick(other, 'done', { hooks: { atOpen: held.hook } }));
          await held.reached;
          const before = await stateRow();
          expect(await request()).toEqual(notStarted(409, 'lease_held'));
          expect(await stateRow()).toEqual(before);
          held.release();
          await ticking;
        } finally {
          await other.close();
        }
        expect(await passAudit()).toEqual([audited({ result: 'not_started', reason: 'lease_held' })]);
      });

      it("two replicas, the other's tick held at its claim's COMMIT and then released → lease_held, never 202; held past the lock deadline → 503 pass_not_started / state_timeout", multiPass(async (signal) => {
        await insertPage();
        const other = await otherBackend();
        try {
          for (const released of [true, false]) {
            if (!released) {
              // The other tick finishing says nothing about this process's
              // refused invocation: its witness may still be closing.
              await stopBodyTextBackfill();
              signal.throwIfAborted();
              armBodyTextBackfill();
              await dayOver();
            }
            signal.throwIfAborted();
            const held = pause<[]>();
            const ticking = later(tick(other, 'done', { hooks: atClaimCommit(held.hook) }));
            let answering: Promise<Answer> | undefined;
            try {
              const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
              await Promise.race([
                held.reached,
                ticking.then(() => { throw new Error('Tick ended before claim COMMIT'); }),
                once(deadline, 'abort'),
              ]);
              deadline.throwIfAborted();
              const before = await stateRow();
              signal.throwIfAborted();
              passOptions = released ? {} : { limits: { lockTimeoutMs: 300 } };
              answering = later(request());
              if (released) {
                await expectBlockedBackend('%admin_settings%');
                held.release();
                expect(await answering).toEqual(notStarted(409, 'lease_held'));
              } else {
                expect(await answering).toEqual(notStarted(503, 'state_timeout'));
                // Nothing of the request reached the row: it is as the other backend's open claim found it.
                expect(await stateRow()).toEqual(before);
              }
            } finally {
              held.release();
              // Join both actors even on assertion failure; below, propagate
              // any tick failure rather than accepting an interrupted pass.
              await Promise.allSettled([answering, ticking]);
            }
            await ticking;
          }
        } finally {
          await other.close();
        }
        expect(await passAudit()).toEqual([
          audited({ result: 'not_started', reason: 'lease_held' }), audited({ result: 'not_started', reason: 'state_timeout' }),
        ]);
      }));

      it("two replicas, the request's claim held at its COMMIT while the other's tick starts → 202, and the tick is already_running", async () => {
        await insertPage();
        // An unfinished pass, so that an ordinary tick has a claim to make.
        expect((await run({ hooks: { atOpen: () => { void stopBodyTextBackfill(); } } })).outcome).toBe('interrupted');
        armBodyTextBackfill();
        const other = await otherBackend();
        try {
          const held = pause<[]>();
          passOptions = { hooks: atClaimCommit(held.hook) };
          const answering = request();
          await held.reached;
          const ticking = later(tick(other, 'already_running'));
          await expectBlockedBackend('%admin_settings%');
          held.release();
          expect(await answering).toEqual(started(2));
          await ticking;
          await passEnded(2);
        } finally {
          await other.close();
        }
        expect(await state()).toMatchObject({ status: 'done', pass: 2 });
        expect(await passAudit()).toEqual([audited({ result: 'started', pass: 2 })]);
      });

      it('two replicas requesting at the same time → exactly one 202; the other answers lease_held', async () => {
        await insertPage();
        const other = await otherBackend();
        try {
          // Whichever claims is held inside its pass until both have answered.
          const held = [pause<[number]>(), pause<[number]>()];
          passOptions = { hooks: { atOpen: held[0]!.hook } };
          other.passOptions = { hooks: { atOpen: held[1]!.hook } };
          const both = await Promise.all([request(app), request(other.app)]);
          expect(both.map((answer) => answer.status).sort()).toEqual([202, 409]);
          expect(both.find((answer) => answer.status === 202)).toEqual(started(1));
          expect(both.find((answer) => answer.status === 409)).toEqual(notStarted(409, 'lease_held'));
          for (const gate of held) gate.release();
          await passEnded(1);
          await other.job.stopBodyTextBackfill();
        } finally {
          await other.close();
        }
        expect(await state()).toMatchObject({ status: 'done', pass: 1 });
        expect((await passAudit()).map((row) => row.result).sort()).toEqual(['not_started', 'started']);
      });

      it.each([
        { holder: 'without renewing it', renews: false },
        { holder: 'and renews it', renews: true },
      ])('the lease runs out while the claim waits for the row, which a third session holds $holder (R4-5; lease scaled to 3 s) → lease_held, nothing claimed', async ({ renews }) => {
        const LEASE = 3_000;
        await insertPage();
        await run();
        // Establish the owner before the request, but not the lease clock:
        // bootstrap and witness setup can take longer than the whole lease.
        await patchState({ status: 'running', owner: randomUUID() });
        passOptions = { limits: { leaseMs: LEASE, lockTimeoutMs: 20_000, statementTimeoutMs: 20_000 } };
        const holder = await withHeldClient();
        const stateLock = 'FROM admin_settings WHERE setting_key = $1 FOR UPDATE';
        async function anchorLease(claim: pg.Client): Promise<void> {
          // BEGIN has run. Use the claim's actual transaction timestamp, at
          // PostgreSQL precision, and commit the fixture on a separate session.
          const start = await claim.query<{ at: string }>('SELECT transaction_timestamp()::text AS at');
          await query('UPDATE admin_settings SET updated_at = $2 WHERE setting_key = $1',
            [BODY_TEXT_BACKFILL_STATE_KEY, start.rows[0]!.at]);
          await holder.client.query(LOCK_STATE, [BODY_TEXT_BACKFILL_STATE_KEY]);
        }
        // Let the unmodified claim read reach PostgreSQL only once the third
        // session owns the row. No query results or clocks are substituted.
        const send = pg.Client.prototype.query;
        const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
          if (typeof args[0] === 'string' && args[0].includes(stateLock)) {
            spy.mockRestore();
            return anchorLease(this).then(() => Reflect.apply(send, this, args)) as never;
          }
          return Reflect.apply(send, this, args) as never;
        });
        const answering = later(request());
        try {
          await expectBlockedBackend(`%${stateLock}%`);
          const before = await stateRow();
          // Check the server's lock wait start, not when the test runner woke up.
          const waiting = await holder.client.query<{ live: boolean }>(
            `SELECT l.waitstart < a.xact_start + $2 * interval '1 millisecond' AS live
               FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
              WHERE a.xact_start = $1::timestamptz AND NOT l.granted
                AND pg_backend_pid() = ANY(pg_blocking_pids(a.pid))`,
            [before!.updated_at, LEASE],
          );
          expect(waiting.rows).toEqual([{ live: true }]);
          await leaseOver(LEASE);
          if (renews) {
            await holder.client.query(
              'UPDATE admin_settings SET updated_at = clock_timestamp() WHERE setting_key = $1', [BODY_TEXT_BACKFILL_STATE_KEY],
            );
            await holder.client.query('COMMIT');
          } else {
            await holder.client.query('ROLLBACK');
          }
          // Judged as of the claim's own start, when the lease had not run out: true also now that it has.
          expect(await answering).toEqual(notStarted(409, 'lease_held'));
          expect((await stateRow())!.setting_value).toBe(before!.setting_value);
          if (!renews) expect(await stateRow()).toEqual(before);
        } finally {
          spy.mockRestore();
          await holder.done();
          await answering;
        }
        expect(await passAudit()).toEqual([audited({ result: 'not_started', reason: 'lease_held' })]);
        if (renews) return;
        // The refusal reports the claim, not the end of its witness session.
        await stopBodyTextBackfill();
        armBodyTextBackfill();
        // A claim that starts after the lease has run out takes the job over with a fresh pass.
        expect(await request()).toEqual(started(2));
        await passEnded(2);
      });

      it("a release committed before the claim reads the row → 202: the request's claim waited for the other backend's release", async () => {
        await insertPage();
        const other = await otherBackend();
        try {
          const held = pause<[]>();
          const ticking = later(tick(other, 'done', {
            hooks: { beforeCommit: async (step) => { if (step === 'release') await held.hook(); } },
          }));
          await held.reached;
          const answering = request();
          await expectBlockedBackend('%admin_settings%');
          held.release();
          expect(await answering).toEqual(started(2));
          await ticking;
          await passEnded(2);
        } finally {
          await other.close();
        }
        expect(await passAudit()).toEqual([audited({ result: 'started', pass: 2 })]);
      });

      it('state_invalid → 409 pass_not_started / state_invalid: the stored row is byte-identical', async () => {
        await query(
          `INSERT INTO admin_settings (setting_key, setting_value, updated_at) VALUES ($1, '{"v":2}', NOW())`,
          [BODY_TEXT_BACKFILL_STATE_KEY],
        );
        const before = await stateRow();
        expect(await request()).toEqual(notStarted(409, 'state_invalid'));
        expect(await stateRow()).toEqual(before);
        expect(await passAudit()).toEqual([audited({ result: 'not_started', reason: 'state_invalid' })]);
      });

      it('a low free heap → 409 pass_not_started / parent_heap_limit: nothing is claimed and the failed attempt recorded itself', async () => {
        await insertPage();
        await tick(main, 'done');
        const before = await stateRow();
        passOptions = { heapStatistics: () => ({ heap_size_limit: 300 * MIB, used_heap_size: 77 * MIB }) };
        expect(await request()).toEqual(notStarted(409, 'parent_heap_limit'));
        await stopBodyTextBackfill();
        armBodyTextBackfill();
        expect(await stateRow()).toEqual(before);
        expect((await query('SELECT code, phase FROM body_text_backfill_failed_attempts')).rows)
          .toEqual([{ code: 'parent_heap_limit', phase: 'claim' }]);
        expect(await passAudit()).toEqual([audited({ result: 'not_started', reason: 'parent_heap_limit' })]);
      });

      it('the failed-attempt records decide nothing (T2.6 h): with ten records stored a request claims and is answered as with none, and no record changes', async () => {
        const pageId = await insertPage();
        const records = async () => (await query(
          'SELECT * FROM body_text_backfill_failed_attempts ORDER BY failed_at DESC, attempt_id DESC',
        )).rows;
        await query(
          `INSERT INTO body_text_backfill_failed_attempts (attempt_id, code, phase, failed_at, recorded_at)
           SELECT gen_random_uuid(), 'parser_heap_limit', 'scan', NOW() + n * interval '1 minute', clock_timestamp()
             FROM generate_series(1, 10) AS n`,
        );
        const stored = await records();
        expect(stored).toHaveLength(10);
        expect(await request()).toEqual(started(1));
        await passEnded(1);
        expect((await pageRow(pageId)).body_text).toBe(pair.fixed);
        expect(await state()).toMatchObject({ status: 'done', pass: 1 });
        expect(await records()).toEqual(stored);
        expect(await passAudit()).toEqual([audited({ result: 'started', pass: 1 })]);
      });

      it('the stop latch → 503 pass_not_started / stopped: nothing is read or claimed', async () => {
        await stopBodyTextBackfill();
        expect(await request()).toEqual(notStarted(503, 'stopped'));
        expect(await stateRow()).toBeNull();
        expect(await passAudit()).toEqual([audited({ result: 'not_started', reason: 'stopped' })]);
      });

      it("an uncertain COMMIT of the claim that the reconciliation read settles: found committed → 202 and the pass runs; found not committed → 503 pass_not_started / claim_acknowledgment_lost, the state unchanged", async () => {
        const pageId = await insertPage();
        let answer!: Answer;
        await withLostCommitAcknowledgment(async (arm) => {
          passOptions = { hooks: atClaimCommit(arm) };
          answer = await request();
          await passEnded(1);
        });
        expect(answer).toEqual(started(1));
        expect((await pageRow(pageId)).body_text).toBe(pair.fixed);

        const before = await stateRow();
        await withLostCommitAcknowledgment(async (arm) => {
          passOptions = { hooks: atClaimCommit(arm) };
          answer = await request();
          await stopBodyTextBackfill();
          armBodyTextBackfill();
        }, 'request');
        expect(answer).toEqual(notStarted(503, 'claim_acknowledgment_lost'));
        expect(await stateRow()).toEqual(before);
        expect(await passAudit()).toEqual([
          audited({ result: 'started', pass: 1 }), audited({ result: 'not_started', reason: 'claim_acknowledgment_lost' }),
        ]);
      });

      it.each([
        { outcome: 'the claim committed', cut: 'acknowledgment' as const },
        { outcome: 'the claim rolled back (its session ended before COMMIT)', cut: 'request' as const },
      ])("no verdict (R2-7): the claim's COMMIT gets no answer and the reconciliation read cannot lock the row, $outcome → 503 pass_unknown / reconciliation_failed and no run in this process", async ({ cut }) => {
        const LEASE = 2_000;
        const pageId = await insertPage();
        await tick(main, 'done');
        await query('UPDATE pages SET body_text = $2 WHERE id = $1', [pageId, pair.text]);
        const before = await stateRow();
        const holder = await withHeldClient();
        let answer!: Answer;
        try {
          await withLostCommitAcknowledgment(async (arm) => {
            passOptions = {
              limits: { lockTimeoutMs: 300, leaseMs: LEASE },
              hooks: {
                ...atClaimCommit(arm),
                // The claim's session is gone; another session holds the row past the read's lock deadline.
                beforeClaimReconciliation: async () => {
                  await holder.client.query(LOCK_STATE, [BODY_TEXT_BACKFILL_STATE_KEY]);
                },
              },
            };
            answer = await request();
            await stopBodyTextBackfill();
            armBodyTextBackfill();
          }, cut);
        } finally {
          await holder.done();
        }
        expect(answer).toEqual(unknown('reconciliation_failed'));
        // The invocation is over: it ended interrupted without a verdict, and nothing of it runs here.
        const invocation = main.terminal.at(-1)!;
        expect(invocation).toMatchObject({ outcome: 'interrupted', interruptCode: 'reconciliation_failed' });
        expect(await passAudit()).toEqual([audited({ result: 'unknown', reason: 'reconciliation_failed' })]);
        expect((await pageRow(pageId)).body_text).toBe(pair.text);
        if (cut === 'request') {
          // Not claimed: the state is as it was, and a later tick finds nothing due.
          expect(await stateRow()).toEqual(before);
          await tick(main, 'already_completed');
          expect(await stateRow()).toEqual(before);
          return;
        }
        // Claimed under this invocation's id, which no process runs: after the lease a tick takes that fresh pass over.
        expect(await state()).toMatchObject({ status: 'running', owner: invocation.runId, pass: 2, cursor: 0 });
        await leaseOver(LEASE);
        await tick(main, 'done', { limits: { leaseMs: LEASE } });
        expect(await state()).toMatchObject({ status: 'done', pass: 2 });
        expect((await pageRow(pageId)).body_text).toBe(pair.fixed);
      });

      it.each([
        { other: 'keeps its lease', released: false },
        { other: 'has released the job again', released: true },
      ])("state moved: the claim's COMMIT is lost without committing and another backend, which $other, writes the state before the reconciliation read → 503 pass_unknown / state_moved", async ({ released }) => {
        await insertPage();
        await tick(main, 'done');
        const other = await otherBackend();
        const held = pause<[number]>();
        let otherRun: Promise<BodyTextBackfillSummary> | null = null;
        let answer!: Answer;
        try {
          await withLostCommitAcknowledgment(async (arm) => {
            passOptions = {
              hooks: {
                ...atClaimCommit(arm),
                beforeClaimReconciliation: async () => {
                  otherRun = other.job.runBodyTextBackfill({ restart: true, hooks: released ? {} : { atOpen: held.hook } });
                  if (released) await otherRun;
                  else await held.reached;
                },
              },
            };
            answer = await request();
            await stopBodyTextBackfill();
            armBodyTextBackfill();
          }, 'request');
          expect(answer).toEqual(unknown('state_moved'));
          expect(await state()).toMatchObject(released ? { status: 'done', owner: null, pass: 2 } : { status: 'running', pass: 2 });
          held.release();
          expect((await otherRun!).outcome).toBe('done');
        } finally {
          held.release();
          await other.close();
        }
        expect(await passAudit()).toEqual([audited({ result: 'unknown', reason: 'state_moved' })]);
      });

      it('a claim that has not settled within the wait (60 s, scaled to 300 ms; the claim is held at its COMMIT) → 503 pass_unknown / still_deciding; the claim is not cancelled: once released the pass runs and the settled audit row records started', async () => {
        const pageId = await insertPage();
        const held = pause<[]>();
        passOptions = { waitMs: 300, hooks: atClaimCommit(held.hook) };
        const answering = request();
        await held.reached;
        expect(await answering).toEqual(unknown('still_deciding'));
        const first = await passAudit();
        expect(first).toEqual([audited({ result: 'unknown', reason: 'still_deciding' })]);
        // Only the bootstrap's neutral row is committed: the claim is still open.
        expect(await state()).toMatchObject({ status: 'new', pass: 0, owner: null });
        held.release();
        await passEnded(1);
        expect((await pageRow(pageId)).body_text).toBe(pair.fixed);
        await expect.poll(passAudit, { timeout: 10_000, interval: 20 }).toEqual([
          first[0], audited({ result: 'started', pass: 1 }, 'request_body_text_backfill_pass_settled'),
        ]);
        // One request id ties the two rows.
        const rows = await passAudit();
        expect(rows[1]!.requestId).toBe(rows[0]!.requestId);
      });
    });
  });

  // ─── 13. Persisted outcomes, list coverage, failed attempts (#2115) ──────

  describe('13. persisted outcomes, list coverage and failed attempts (#2115)', () => {
    const MIB = 1024 * 1024;
    const pair = preFix();
    /** UTF-8 bytes of the corrected text of one `affectedHistory` copy. */
    const CORRECTED = Buffer.byteLength('&lt;br&gt;');

    /** Server-side history rows: `count` affected copies of `<br>`. */
    async function affectedHistory(pageId: number, count: number): Promise<void> {
      await query(
        `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
         SELECT $1, 'local', n, 'v' || n, '<p>&amp;lt;br&amp;gt;</p>', '<br>' FROM generate_series(1, $2) AS n`,
        [pageId, count],
      );
    }

    /** A page whose published text is exempt: an unlinked text-only snapshot holds the same text. */
    async function exemptPage(seed: PageSeed = {}): Promise<{ id: number; witness: string }> {
      const id = await insertPage({ html: pair.html, text: pair.text, ...seed });
      const witness = await insertVersion(id, { source: 'confluence', version: 3, html: null, text: pair.text });
      return { id, witness };
    }

    interface OutcomeRow {
      page_id: number; reason: string; pass: number; copies: number; corrected_bytes: string | null; basis: unknown;
    }
    async function outcomes(): Promise<OutcomeRow[]> {
      return (await query<OutcomeRow>(
        `SELECT page_id, reason, pass, copies, corrected_bytes::text AS corrected_bytes, basis
           FROM body_text_backfill_page_outcomes ORDER BY page_id`,
      )).rows;
    }

    /** The coverage row, with whether its md5 is the md5 of the state row as it is now. */
    async function coverageRow(): Promise<{ intact: boolean | null; since_pass: number | null; scanned_pass: number | null } | null> {
      return (await query<{ intact: boolean | null; since_pass: number | null; scanned_pass: number | null }>(
        `SELECT c.state_md5 = md5(s.setting_value) AS intact, c.since_pass, c.scanned_pass
           FROM body_text_backfill_list_coverage c LEFT JOIN admin_settings s ON s.setting_key = $1`,
        [BODY_TEXT_BACKFILL_STATE_KEY],
      )).rows[0] ?? null;
    }

    interface AttemptRow { attempt_id: string; code: string; phase: string; failed_at: Date; recorded_at: Date }
    /** Every stored failed attempt, read without a limit, the latest reported failure first. */
    async function failedAttempts(): Promise<AttemptRow[]> {
      return (await query<AttemptRow>(
        `SELECT attempt_id::text AS attempt_id, code, phase, failed_at, recorded_at
           FROM body_text_backfill_failed_attempts ORDER BY failed_at DESC, attempt_id DESC`,
      )).rows;
    }

    /** The state row byte for byte (null: no row). */
    async function stateBytes(): Promise<{ setting_value: string; updated_at: string } | null> {
      return (await query<{ setting_value: string; updated_at: string }>(
        'SELECT setting_value, updated_at::text AS updated_at FROM admin_settings WHERE setting_key = $1',
        [BODY_TEXT_BACKFILL_STATE_KEY],
      )).rows[0] ?? null;
    }

    /** A stored state no run accepts: every attempt fails `state_invalid` before it claims. */
    async function corruptState(): Promise<void> {
      await query(
        `INSERT INTO admin_settings (setting_key, setting_value, updated_at) VALUES ($1, '{"v":2}', NOW())
         ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`,
        [BODY_TEXT_BACKFILL_STATE_KEY],
      );
    }

    interface JobLines {
      terminal(): { level: string; message: string; fields: Record<string, unknown> }[];
      /** The fields of every terminal line that says `failed`. */
      failed(): Record<string, unknown>[];
      /** The fields of every failure-record line. */
      record(): Record<string, unknown>[];
    }

    /** Every log line of the job, by kind. */
    function recordJobLines(): JobLines {
      const lines: { level: string; message: string; fields: Record<string, unknown> }[] = [];
      for (const level of ['info', 'warn', 'error'] as const) {
        vi.spyOn(logger, level).mockImplementation(((fields: Record<string, unknown>, message?: string) => {
          if (fields?.job === 'body_text_backfill') lines.push({ level, message: String(message), fields });
        }) as never);
      }
      const terminal = () => lines.filter((line) => line.message === 'body_text backfill run finished');
      return {
        terminal,
        failed: () => terminal().filter((line) => line.fields.outcome === 'failed').map((line) => line.fields),
        record: () => lines.filter((line) => line.message === 'body_text backfill failure record').map((line) => line.fields),
      };
    }

    /**
     * One attempt that fails (the stored state is corrupt) at the process
     * time `at`, held either before a connection is asked for its record or
     * inside its record transaction, after the insert and before COMMIT.
     */
    function heldAttempt(runner: typeof runBodyTextBackfill, at: Date, stage: 'before' | 'commit' = 'before') {
      const gate = pause<[]>();
      let attemptId = '';
      const hooks: BodyTextBackfillHooks = stage === 'before'
        ? { beforeFailureRecord: async (id) => { attemptId = id; await gate.hook(); } }
        : {
          beforeFailureRecord: (id) => { attemptId = id; },
          beforeCommit: async (step) => { if (step === 'failure_record') await gate.hook(); },
        };
      const ended = runner({ now: () => at, hooks }).catch((error: unknown) => error);
      return { reached: gate.reached, release: gate.release, ended, id: () => attemptId };
    }

    /** One attempt that fails at the process time `at` and has ended; resolves with its attempt id. */
    async function failAt(runner: typeof runBodyTextBackfill, at: Date): Promise<string> {
      let attemptId = '';
      const error: unknown = await runner({ now: () => at, hooks: { beforeFailureRecord: (id) => { attemptId = id; } } })
        .catch((thrown: unknown) => thrown);
      expect(error).toMatchObject({ code: 'state_invalid' });
      return attemptId;
    }

    const list = (filter: { reason?: 'paired_exempt' | 'identity_conflict' | 'unindexable' | 'page_too_large'; cursor?: number } = {}) =>
      readBodyTextBackfillPages({ limit: 100, ...filter });

    afterEach(async () => {
      releasePauses();
      await stopBodyTextBackfill();
      // Fixtures some cases create; always removed so no other case can see them.
      await query('DROP TRIGGER IF EXISTS zz_bt_refuse_state ON admin_settings');
      await query('DROP TRIGGER IF EXISTS zz_bt_refuse_record ON body_text_backfill_failed_attempts');
      await query('DROP TRIGGER IF EXISTS zz_bt_refuse_commit ON body_text_backfill_failed_attempts');
      await query('DROP FUNCTION IF EXISTS zz_bt_refuse()');
      await query('ALTER TABLE admin_settings DROP CONSTRAINT IF EXISTS zz_bt_no_state');
    });

    // ─── T2.1 – T2.5: outcome rows ─────────────────────────────────────────

    describe('outcome rows', () => {
      it('T2.1: paired_exempt stores the witness, what kind of copy it is and the member, for each kind of witness; the decision line names the kind', async () => {
        const actor = await insertUser();
        const warn = vi.spyOn(logger, 'warn');
        // A baseline-linked snapshot of the same text.
        const linkedPage = await insertPage({ html: pair.html, text: pair.text });
        const linked = await insertVersion(linkedPage, { version: 3, html: pair.html, text: pair.text });
        await insertBaseline(linkedPage, actor, linked);
        // An unlinked text-only snapshot.
        const textOnly = await exemptPage();
        // A frozen page's own published text, beside an affected history copy.
        const frozenPage = await insertPage({ html: pair.html, text: pair.text });
        const frozenMember = await insertVersion(frozenPage, { version: 3, html: pair.html, text: pair.text });
        await freezeFixture(frozenPage, actor);
        // Another history copy: same text, other html.
        const divergedPage = await insertPage({ html: pair.html, text: pair.text });
        const diverged = await insertVersion(divergedPage, { version: 3, html: '<p>Other &amp;amp; html</p>', text: pair.text });
        // Another page column: the published text is the diverged copy, a history copy is affected.
        const columnPage = await insertPage({ html: '<p>Other &amp;amp; html</p>', text: pair.text });
        const columnMember = await insertVersion(columnPage, { version: 3, html: pair.html, text: pair.text });

        const summary = await run();
        expect(counts(summary).paired_exempt).toBe(5);
        const witnessRow = (pageId: number, witness: string, witnessKind: string, member: string) => ({
          page_id: pageId, reason: 'paired_exempt', pass: 1, copies: 1, corrected_bytes: null,
          basis: { kind: 'witness', witness, witnessKind, member },
        });
        expect(await outcomes()).toEqual([
          witnessRow(linkedPage, linked, 'baseline_snapshot', 'published'),
          witnessRow(textOnly.id, textOnly.witness, 'text_only_snapshot', 'published'),
          witnessRow(frozenPage, 'published', 'frozen_page_text', frozenMember),
          witnessRow(divergedPage, diverged, 'other_copy', 'published'),
          witnessRow(columnPage, 'published', 'other_copy', columnMember),
        ]);
        const decisions = warn.mock.calls.map((call) => call[0] as Record<string, unknown>)
          .filter((fields) => fields.kind === 'decision');
        expect(decisions).toContainEqual(expect.objectContaining({
          pageId: linkedPage, reason: 'paired_exempt', rule: 'a', witness: linked, witnessKind: 'baseline_snapshot', member: 'published',
        }));
        expect(decisions.filter((fields) => fields.rule === 'a').every((fields) => typeof fields.witnessKind === 'string')).toBe(true);
      });

      it('T2.1: an equal-text split, an occupied identity slot and an unindexable published text each store their own basis', async () => {
        const writer = await insertUser();
        const split = await insertPage({ html: '<p>&amp;lt;br&amp;gt;</p>', text: '<br>' });
        const splitMember = await insertVersion(split, { version: 3, html: '<p>&amp;#60;br&amp;#62;</p>', text: '<br>' });
        const identity = await insertPage({
          title: 'Guide', html: pair.html, text: pair.text, source: 'confluence', spaceKey: 'REC', version: 7, remoteVersion: 7,
          localModifiedBy: writer, localModifiedAt: null,
        });
        const slot = await insertVersion(identity, { source: 'local', version: 7, title: 'Guide', html: '<p>unrelated</p>', text: 'unrelated' });
        // Old text: 90,000 tags (no lexemes). Corrected: 90,000 words, beyond the tsvector limit.
        const terms = Array.from({ length: 90_000 }, (_, i) => `w${i.toString(36)}xxxxxxxx`);
        const unindexable = await insertPage({
          html: `<p>${terms.map((term) => `&amp;lt;${term}&amp;gt;`).join(' ')}</p>`,
          text: terms.map((term) => `<${term}>`).join(' '),
        });
        const summary = await run();
        expect(counts(summary)).toMatchObject({ paired_exempt: 2, identity_conflict: 1, unindexable: 1 });
        expect(await outcomes()).toEqual([
          { page_id: split, reason: 'paired_exempt', pass: 1, copies: 2, corrected_bytes: null,
            basis: { kind: 'equal_text_split', members: ['published', splitMember] } },
          { page_id: identity, reason: 'identity_conflict', pass: 1, copies: 1, corrected_bytes: null,
            basis: { kind: 'identity_slot', slot } },
          { page_id: unindexable, reason: 'unindexable', pass: 1, copies: 1, corrected_bytes: null,
            basis: { kind: 'published_text' } },
        ]);
        // Each row was written with the state decision that counts it: one COMMIT, chain intact.
        expect(await coverageRow()).toEqual({ intact: true, since_pass: 1, scanned_pass: 1 });
      });

      it('T2.1 (R5-5): a page with 500 small affected copies is stored with copies 201 and the bytes of those 201, and one with 800 with the same row: the figures are where the check stopped', async () => {
        const fiveHundred = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        await affectedHistory(fiveHundred, 500);
        const eightHundred = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        await affectedHistory(eightHundred, 800);
        const before = { five: await versionRows(fiveHundred), eight: await versionRows(eightHundred) };
        const summary = await run();
        expect(counts(summary)).toMatchObject({ page_too_large: 2 });
        expect({ five: await versionRows(fiveHundred), eight: await versionRows(eightHundred) }).toEqual(before);
        const stopped = {
          reason: 'page_too_large', pass: 1, copies: 201, corrected_bytes: String(201 * CORRECTED),
          basis: { kind: 'size', affectedCopies: 201, correctedBytes: 201 * CORRECTED },
        };
        expect(await outcomes()).toEqual([{ page_id: fiveHundred, ...stopped }, { page_id: eightHundred, ...stopped }]);
        expect((await list()).items.map((item) => [item.pageId, item.copies, item.correctedBytes])).toEqual([
          [fiveHundred, 201, 201 * CORRECTED], [eightHundred, 201, 201 * CORRECTED],
        ]);
      });

      it('T2.1: a repair and an empty close remove the row, a page delete removes it through the cascade, and a trashed page is listed as trashed without its title', async () => {
        const repaired = await exemptPage({ title: 'Repaired later' });
        const emptied = await exemptPage({ title: 'Nothing left to correct' });
        const deleted = await exemptPage({ title: 'Deleted' });
        const trashed = await exemptPage({ title: 'In the trash', deletedAt: new Date(), spaceKey: 'OPS' });
        const live = await exemptPage({ title: 'Stays listed', spaceKey: 'OPS' });
        await run();
        expect((await outcomes()).map((row) => row.page_id)).toEqual([repaired.id, emptied.id, deleted.id, trashed.id, live.id]);
        const listed = await list();
        expect(listed.items.find((item) => item.pageId === trashed.id)).toMatchObject({ trashed: true, title: null, spaceKey: null });
        expect(listed.items.find((item) => item.pageId === live.id)).toMatchObject({ trashed: false, title: 'Stays listed', spaceKey: 'OPS' });

        // The witness is gone: the next pass repairs the page and deletes its row.
        await query('DELETE FROM page_versions WHERE id = $1', [repaired.witness]);
        // The published text was replaced by an ordinary write: nothing is left to correct.
        await query('UPDATE pages SET body_text = $2 WHERE id = $1', [emptied.id, pair.fixed]);
        await query('DELETE FROM pages WHERE id = $1', [deleted.id]);
        expect((await outcomes()).map((row) => row.page_id)).toEqual([repaired.id, emptied.id, trashed.id, live.id]);

        const second = await run({ restart: true });
        expect(counts(second)).toMatchObject({ repaired: 1, paired_exempt: 2 });
        expect((await pageRow(repaired.id)).body_text).toBe(pair.fixed);
        expect((await outcomes()).map((row) => [row.page_id, row.pass])).toEqual([[trashed.id, 2], [live.id, 2]]);
      });

      it('T2.2: a page whose reason changes between passes has one row, with the new pass, reason, figures and basis', async () => {
        const page = await exemptPage();
        await run();
        expect(await outcomes()).toEqual([expect.objectContaining({ page_id: page.id, reason: 'paired_exempt', pass: 1, corrected_bytes: null })]);

        await query('DELETE FROM page_versions WHERE id = $1', [page.witness]);
        await affectedHistory(page.id, 3);
        const limits = { maxAffectedCopies: 2 };
        expect(counts(await run({ restart: true, limits }))).toMatchObject({ page_too_large: 1 });
        const stoppedBytes = Buffer.byteLength(pair.fixed) + 2 * CORRECTED;
        expect(await outcomes()).toEqual([{
          page_id: page.id, reason: 'page_too_large', pass: 2, copies: 3, corrected_bytes: String(stoppedBytes),
          basis: { kind: 'size', affectedCopies: 3, correctedBytes: stoppedBytes },
        }]);

        const witness = await insertVersion(page.id, { source: 'confluence', version: 9, html: null, text: pair.text });
        expect(counts(await run({ restart: true }))).toMatchObject({ paired_exempt: 4 });
        expect(await outcomes()).toEqual([{
          page_id: page.id, reason: 'paired_exempt', pass: 3, copies: 4, corrected_bytes: null,
          basis: { kind: 'witness', witness, witnessKind: 'text_only_snapshot', member: 'published' },
        }]);
      });

      it('T2.3: a lost COMMIT acknowledgment on a close with an outcome → the row and the coverage are there and the decision is counted once', async () => {
        const page = await exemptPage();
        let summary!: BodyTextBackfillSummary;
        const proxy = await withLostCommitAcknowledgment(async (arm) => {
          summary = await run({ hooks: { beforeCommit: (step) => { if (step === 'close') arm(); } } });
        });
        expect(proxy.dropped()).toBe(true);
        expect(summary.outcome).toBe('done');
        expect(await outcomes()).toEqual([expect.objectContaining({ page_id: page.id, reason: 'paired_exempt', pass: 1 })]);
        expect(await coverageRow()).toEqual({ intact: true, since_pass: 1, scanned_pass: 1 });
        const doc = await state();
        expect(doc.passTotals).toMatchObject({ paired_exempt: 1, owners: 1 });
        expect(doc.passTotals.busy ?? 0).toBe(0);
      });

      it('T2.3: a session ended before the COMMIT of such a close → neither the row nor its coverage write; the page is busy and is decided by the next run', async () => {
        const page = await exemptPage();
        let coverageInside: unknown;
        const summary = await run({
          hooks: {
            beforeCommit: async (step, _owner, client) => {
              if (step !== 'close') return;
              // What the transaction would have committed, seen from inside it.
              coverageInside = (await client.query('SELECT state_md5 FROM body_text_backfill_list_coverage')).rows[0];
              const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
              await query('SELECT pg_terminate_backend($1)', [pid]);
            },
          },
        });
        expect(summary.outcome).toBe('retry');
        expect(counts(summary)).toMatchObject({ busy: 1 });
        expect(counts(summary).paired_exempt ?? 0).toBe(0);
        expect(await outcomes()).toEqual([]);
        // The lost transaction's coverage write is not stored; the stored one follows the committed state.
        const stored = (await query('SELECT state_md5 FROM body_text_backfill_list_coverage')).rows[0];
        expect(stored).not.toEqual(coverageInside);
        expect(await coverageRow()).toEqual({ intact: true, since_pass: 1, scanned_pass: 1 });
        expect((await run()).outcome).toBe('done');
        expect(await outcomes()).toEqual([expect.objectContaining({ page_id: page.id, reason: 'paired_exempt', pass: 1 })]);
      });

      it("T2.4: a stale owner's late transaction writes no outcome row and no coverage", async () => {
        const page = await exemptPage();
        const other = await replica();
        try {
          const scanPaused = pause<[number, { affected: number }]>();
          const stale = run({ hooks: { afterScan: scanPaused.hook } });
          await scanPaused.reached;
          const claimed = await coverageRow();
          await query(`UPDATE admin_settings SET updated_at = NOW() - interval '20 minutes' WHERE setting_key = $1`,
            [BODY_TEXT_BACKFILL_STATE_KEY]);
          // The takeover is by a backend that writes the state only, so a row could only come from the stale owner.
          expect((await other.run({ legacyWriter: true })).outcome).toBe('done');
          scanPaused.release();
          await expect(stale).rejects.toMatchObject({ code: 'ownership_lost' });
          expect(await outcomes()).toEqual([]);
          // The coverage is as the stale owner's claim left it: its late transaction wrote none, and the chain is broken.
          expect(await coverageRow()).toEqual({ ...claimed, intact: false });
          expect((await pageRow(page.id)).body_text).toBe(pair.text);
        } finally {
          await other.close();
        }
      });

      it('T2.5: a too-large checkpoint against a page row held FOR UPDATE past the lock deadline → busy, no row, the run continues', async () => {
        const tooLarge = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        await affectedHistory(tooLarge, 3);
        const later = await insertPage();
        const holder = await withHeldClient();
        let summary!: BodyTextBackfillSummary;
        try {
          summary = await run({
            limits: { maxAffectedCopies: 2, lockTimeoutMs: 300 },
            hooks: {
              beforeParserRequest: async (ownerId) => {
                if (ownerId === tooLarge) await holder.client.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [tooLarge]);
              },
            },
          });
        } finally {
          await holder.done();
        }
        expect(summary.outcome).toBe('retry');
        expect(counts(summary)).toMatchObject({ busy: 1, repaired: 1 });
        expect(counts(summary).page_too_large ?? 0).toBe(0);
        expect(await outcomes()).toEqual([]);
        expect((await pageRow(later)).body_text).toBe(preFix().fixed);
        expect(await state()).toMatchObject({ tooLarge: 0, unresolved: expect.objectContaining({ ids: [tooLarge] }) });
        // Not decided, so it is decided when it is free: the retry tick stores the row.
        expect(counts(await run({ limits: { maxAffectedCopies: 2 } }))).toMatchObject({ page_too_large: 1 });
        expect(await outcomes()).toEqual([expect.objectContaining({ page_id: tooLarge, reason: 'page_too_large', copies: 3 })]);
      });

      it('T2.5: the page deleted before the too-large checkpoint → gone, no row, the run continues', async () => {
        const tooLarge = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        await affectedHistory(tooLarge, 3);
        const later = await insertPage();
        const summary = await run({
          limits: { maxAffectedCopies: 2 },
          hooks: {
            // After the window is loaded: the parser still answers for it, and the checkpoint finds no page.
            beforeParserRequest: async (ownerId) => { if (ownerId === tooLarge) await query('DELETE FROM pages WHERE id = $1', [tooLarge]); },
          },
        });
        expect(summary.outcome).toBe('done');
        expect(counts(summary)).toMatchObject({ gone: 1, repaired: 1 });
        expect(counts(summary).page_too_large ?? 0).toBe(0);
        expect(await outcomes()).toEqual([]);
        expect((await pageRow(later)).body_text).toBe(preFix().fixed);
      });
    });

    describe('#2186: observation of unclosed claims', () => {
      const namespace = BODY_TEXT_BACKFILL_WITNESS_LOCK_KEY;
      const markers = async () => (await query<{
        attempt_id: string; pass: number; started_at: Date; witness_pid: number; witness_key: number;
      }>('SELECT * FROM body_text_backfill_open_attempts ORDER BY started_at DESC, attempt_id DESC')).rows;

      // A separate backend, with its own one-slot pool. Pause after a real
      // claim, or after release but before a failed invocation can record.
      it.each(['BullMQ processor', 'legacy timer', 'requested pass failure gap'])(
        '%s: the first read after SIGKILL sees the missing witness, not a change of lease',
        async (mode) => {
          const pageId = await insertPage();
          const gap = mode === 'requested pass failure gap';
          const script = `
            import { processBodyTextBackfillJob, startBodyTextBackfillWorker, requestBodyTextBackfillPass }
              from './src/core/services/body-text-backfill.ts';
            const pause = () => {
              process.send('ready');
              return new Promise(() => {});
            };
            const mode = process.argv[1];
            if (mode === 'legacy timer') {
              startBodyTextBackfillWorker(3600000, 0, { hooks: { atOpen: pause } });
            } else if (mode === 'BullMQ processor') {
              await processBodyTextBackfillJob({}, { hooks: { atOpen: pause } });
            } else {
              await requestBodyTextBackfillPass({
                hooks: { atOpen() { throw new Error('scan failed'); }, beforeFailureRecord: pause },
              });
            }
          `;
          const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script, mode], {
            cwd: backendDir, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 20_000, killSignal: 'SIGKILL',
            env: {
              NODE_ENV: 'test', LOG_LEVEL: 'silent', PG_POOL_MAX: '1', POSTGRES_URL: process.env.POSTGRES_URL,
              USE_BULLMQ: String(mode !== 'legacy timer'),
            },
          });
          const exited = once(child, 'exit');
          try {
            const [message] = await Promise.race([once(child, 'message'), exited]);
            expect(message).toBe('ready');
            const before = await stateBytes();
            const current = await state();
            const [marker] = await markers();
            expect(marker).toMatchObject({ attempt_id: gap ? current.lastOwner : current.owner, pass: 1 });
            const live = await readBodyTextBackfillStatus();
            expect(live.condition).toBe(gap ? 'paused' : 'running');
            expect(live.abnormalAttempts).toBeUndefined();
            expect(child.kill('SIGKILL')).toBe(true);
            expect(await exited).toEqual([null, 'SIGKILL']);

            // Let PostgreSQL observe the socket close. No status polling or
            // advancing the clock: the very next read must show the loss.
            await expect.poll(async () => (await query<{ free: boolean }>(
              'SELECT pg_try_advisory_xact_lock($1, $2) AS free', [namespace, marker!.witness_key],
            )).rows[0]!.free).toBe(true);
            const lost = await readBodyTextBackfillStatus();
            expect(lost.abnormalAttempts).toEqual([{ pass: 1, startedAt: marker!.started_at.toISOString() }]);
            expect(lost.failedAttempts).toEqual([]);
            expect(lost.condition).toBe(live.condition);
            expect(lost.state).toEqual(live.state);
            expect(JSON.stringify(lost)).not.toContain(marker!.attempt_id);
            expect(await stateBytes()).toEqual(before);
            if (!gap) {
              expect(Date.parse(lost.state!.leaseExpiresAt!)).toBeGreaterThan(Date.parse(lost.serverTime));
              expect((await run({ restart: true })).outcome).toBe('already_running');
              expect(await stateBytes()).toEqual(before);
              await patchState({}, '16 minutes');
              expect((await readBodyTextBackfillStatus()).condition).toBe('stalled');
            }
            expect(await run()).toMatchObject({ outcome: 'done', pass: 1, counts: { repaired: 1 } });
            expect((await pageRow(pageId)).body_text).toBe(pair.fixed);
            expect((await readBodyTextBackfillStatus()).abnormalAttempts).toEqual(lost.abnormalAttempts);
            await query(`UPDATE body_text_backfill_open_attempts SET started_at = NOW() - interval '8 days'`);
            expect((await readBodyTextBackfillStatus()).abnormalAttempts).toBeUndefined();
          } finally {
            child.kill('SIGKILL');
            await exited;
          }
        },
      );

      it('DISCARD ALL loses the witness even on the same PID; other keys, shared locks and a new holder cannot revive it', async () => {
        const session = new pg.Client({ connectionString: process.env.POSTGRES_URL });
        await session.connect();
        const other = await withHeldClient();
        try {
          const { pid, key } = (await session.query<{ pid: number; key: number }>(
            `SELECT pg_backend_pid() AS pid, nextval('body_text_backfill_witness_key')::int AS key`,
          )).rows[0]!;
          await session.query('SELECT pg_advisory_lock($1, $2)', [namespace, key]);
          await query(
            `INSERT INTO body_text_backfill_open_attempts (attempt_id, pass, witness_pid, witness_key)
             VALUES (gen_random_uuid(), 3, $1, $2)`, [pid, key],
          );
          expect((await readBodyTextBackfillStatus()).abnormalAttempts).toBeUndefined();
          await session.query('DISCARD ALL');
          expect((await session.query('SELECT pg_backend_pid() AS pid')).rows[0].pid).toBe(pid);
          const lost = (await readBodyTextBackfillStatus()).abnormalAttempts;
          expect(lost).toEqual([{ pass: 3, startedAt: expect.any(String) }]);
          await session.query('SELECT pg_advisory_lock_shared($1, $2)', [namespace, key]);
          expect((await readBodyTextBackfillStatus()).abnormalAttempts).toEqual(lost);
          await session.query('DISCARD ALL');
          await session.query('SELECT pg_advisory_lock($1, $2)', [namespace, key + 1]);
          await other.client.query('SELECT pg_advisory_xact_lock($1, $2)', [namespace, key]);
          expect((await readBodyTextBackfillStatus()).abnormalAttempts).toEqual(lost);
        } finally {
          await other.done();
          await session.end();
        }
      });

      it.each(['release', 'failure record'])(
        'two replicas: a missing witness is revalidated when the %s commits between observation and status',
        async (end) => {
          await insertPage({ html: '<p>plain</p>', text: 'plain' });
          const reader = await replica();
          const gate = pause<[]>();
          const failing = end === 'failure record';
          const running = run({
            hooks: failing
              ? { atOpen: () => { throw new Error('failed'); }, beforeFailureRecord: gate.hook }
              : { atOpen: gate.hook },
          }).catch((error: unknown) => error);
          try {
            await gate.reached;
            const [marker] = await markers();
            expect((await reader.job.readBodyTextBackfillStatus()).abnormalAttempts).toBeUndefined();
            await query('SELECT pg_terminate_backend($1, 5000)', [marker!.witness_pid]);
            const lost = await reader.job.readBodyTextBackfillStatus();
            expect(lost.abnormalAttempts).toEqual([{ pass: 1, startedAt: marker!.started_at.toISOString() }]);
            expect(lost.condition).toBe(failing ? 'paused' : 'running');
            const after = await reader.job.readBodyTextBackfillStatus(async () => {
              gate.release();
              expect(await running).toMatchObject(failing ? { code: 'internal' } : { outcome: 'done' });
            });
            expect(after.abnormalAttempts).toBeUndefined();
            expect(after.condition).toBe(failing ? 'paused' : 'done');
            expect(after.failedAttempts.map((row) => row.attemptId)).toEqual(failing ? [marker!.attempt_id] : []);
            expect(await markers()).toEqual([]);
          } finally {
            gate.release();
            await running;
            await reader.close();
          }
        },
      );

      it('a parser failure releases idle, but a recorder refused at its deadline leaves the claim visible', async () => {
        await insertPage();
        const holder = await withHeldClient();
        try {
          await holder.client.query('SELECT pg_advisory_xact_lock($1)', [BODY_TEXT_BACKFILL_FAILED_ATTEMPTS_LOCK_ID]);
          await expect(run({ parserEntry: fakeEntry('process.exit(3);'), limits: { lockTimeoutMs: 300 } }))
            .rejects.toMatchObject({ code: 'parser_unavailable' });
          const [marker] = await markers();
          expect((await state()).lastOwner).toBe(marker!.attempt_id);
          expect(await readBodyTextBackfillStatus()).toMatchObject({
            condition: 'paused', failedAttempts: [], abnormalAttempts: [{ pass: 1, startedAt: marker!.started_at.toISOString() }],
          });
        } finally {
          await holder.done();
        }
      });

      it.each(['connect', 'close'])('a half-open witness cannot pin %s or the next pass', async (stage) => {
        await run();
        await insertPage({ html: '<p>plain</p>', text: 'plain' });
        // Warm the pool before redirecting only the dedicated witness. The
        // peer either never answers StartupMessage or relays real PostgreSQL
        // traffic but never sends FIN, even after receiving the client's FIN.
        const before = await stateBytes();
        const originalUrl = process.env.POSTGRES_URL!;
        const upstream = new URL(originalUrl);
        let peer: Socket | undefined;
        let postgres: Socket | undefined;
        let startup: Buffer = Buffer.alloc(0);
        let stopping: Promise<void> | undefined;
        let watchdogFired = false;
        const proxy = createServer({ allowHalfOpen: true }, (socket) => {
          peer = socket;
          // Real TCP and pg deadlines: break a regression's deadlock only,
          // never supply the close event that a passing test depends on.
          socket.setTimeout(5_000, () => {
            watchdogFired = true;
            socket.destroy();
          });
          socket.on('data', (chunk: Buffer) => {
            if (startup.length < 4 || startup.length < startup.readUInt32BE(0)) startup = Buffer.concat([startup, chunk]);
          });
          if (stage === 'close') {
            postgres = createConnection({ host: upstream.hostname, port: Number(upstream.port || 5432) });
            socket.pipe(postgres);
            postgres.pipe(socket, { end: false });
            socket.once('end', () => { stopping = stopBodyTextBackfill(); });
          }
        });
        proxy.listen(0, '127.0.0.1');
        await once(proxy, 'listening');
        const port = (proxy.address() as AddressInfo).port;
        const target = new URL(originalUrl);
        target.hostname = '127.0.0.1';
        target.port = String(port);
        target.searchParams.set('query_timeout', '90000');
        const connect = vi.spyOn(pg.Client.prototype, 'connect');
        const witness = () => connect.mock.contexts.find(
          (client): client is pg.Client => client instanceof pg.Client && client.port === port,
        )!;
        try {
          process.env.POSTGRES_URL = target.toString();
          const running = run({
            restart: true,
            limits: { lockTimeoutMs: 300, statementTimeoutMs: 1_234 },
            hooks: {
              atOpen: async () => {
                const timeout = await witness().query('SHOW statement_timeout');
                expect(timeout.rows[0].statement_timeout).toBe('1234ms');
              },
            },
          });
          if (stage === 'connect') {
            await expect(running).rejects.toMatchObject({ code: 'claim_failed' });
            expect(await stateBytes()).toEqual(before);
          } else {
            expect(await running).toMatchObject({ outcome: 'done', pass: 2 });
            expect(stopping).toBeDefined();
            await stopping;
            expect(await failedAttempts()).toEqual([]);
          }
          expect(watchdogFired).toBe(false);
          expect(witness().connection.stream.destroyed).toBe(true);
          expect(startup.length).toBeGreaterThanOrEqual(startup.readUInt32BE(0));
          expect(startup.readUInt32BE(4)).toBe(0x00030000); // PostgreSQL protocol 3.0
          expect(startup.subarray(8, startup.readUInt32BE(0)).toString().split('\0')).not.toContain('statement_timeout');
          expect(await markers()).toEqual([]);
          expect((await readBodyTextBackfillStatus()).abnormalAttempts).toBeUndefined();
        } finally {
          process.env.POSTGRES_URL = originalUrl;
          connect.mockRestore();
          peer?.destroy();
          postgres?.destroy();
          const closed = once(proxy, 'close');
          proxy.close();
          await closed;
          armBodyTextBackfill();
        }
        expect(await run({ restart: true })).toMatchObject({ outcome: 'done', pass: stage === 'close' ? 3 : 2 });
      });

      describe.each([
        { urlMs: undefined, statementMs: 300 },
        { urlMs: 90_000, statementMs: 300 },
        { urlMs: 300, statementMs: 10_000 },
      ])('witness reads with URL query_timeout=$urlMs', ({ urlMs, statementMs }) => {
        it.each(['configure', 'lock'])('an unanswered witness setup (%s) is abandoned without claiming', async (stage) => {
          const match = stage === 'configure' ? `set_config('statement_timeout'` : 'pg_try_advisory_lock';
          await run();
          const before = await stateBytes();
          const coverage = await coverageRow();
          await withWithheldAnswer(match, async (held) => {
            // Keep the proxy pool on its ordinary settings and vary only the
            // dedicated session. The proxy restores the original URL on exit.
            getPool();
            if (urlMs !== undefined) {
              const url = new URL(process.env.POSTGRES_URL!);
              url.searchParams.set('query_timeout', String(urlMs));
              process.env.POSTGRES_URL = url.toString();
            }
            // Test the actual driver timer against a withheld protocol reply.
            // A regression releases the reply before either longer deadline,
            // so the run would claim instead of abandoning the connection.
            const watchdog = setTimeout(held.release, 5_000);
            try {
              await expect(run({ restart: true, limits: { lockTimeoutMs: 300, statementTimeoutMs: statementMs } }))
                .rejects.toMatchObject({ code: 'claim_failed' });
              expect(held.count()).toBe(1);
              await expect.poll(held.abandoned).toBe(1);
            } finally {
              clearTimeout(watchdog);
            }
          });
          expect(await stateBytes()).toEqual(before);
          expect(await coverageRow()).toEqual(coverage);
          expect(await markers()).toEqual([]);
          expect((await readBodyTextBackfillStatus()).abnormalAttempts).toBeUndefined();
        });
      });

      it('a role that cannot read pg_locks gets a read error, not evidence of a disconnect', async () => {
        // The ACL changes stay private to this transaction and roll back.
        const reader = await withHeldClient();
        try {
          await reader.client.query(
            `INSERT INTO body_text_backfill_open_attempts (attempt_id, pass, witness_pid, witness_key)
             VALUES (gen_random_uuid(), 1, pg_backend_pid(), nextval('body_text_backfill_witness_key'))`,
          );
          await reader.client.query('GRANT SELECT ON body_text_backfill_open_attempts TO pg_signal_backend');
          await reader.client.query('REVOKE SELECT ON pg_catalog.pg_locks FROM PUBLIC');
          await reader.client.query('SET LOCAL ROLE pg_signal_backend');
          expect((await reader.client.query('SELECT 1 FROM body_text_backfill_open_attempts')).rowCount).toBe(1);
          await expect(missingBackfillWitnesses(reader.client)).rejects.toMatchObject({ code: '42501' });
        } finally {
          await reader.done();
        }
      });

      it('a refused marker rolls the state and coverage back together, and the next invocation can claim', async () => {
        await run();
        const before = await stateBytes();
        const coverage = await coverageRow();
        const holder = await withHeldClient();
        try {
          await holder.client.query('LOCK TABLE body_text_backfill_open_attempts IN ACCESS EXCLUSIVE MODE');
          expect(await run({ restart: true, limits: { lockTimeoutMs: 300 } }))
            .toMatchObject({ outcome: 'interrupted', interruptCode: 'state_timeout' });
          expect(await stateBytes()).toEqual(before);
          expect(await coverageRow()).toEqual(coverage);
        } finally {
          await holder.done();
        }
        expect(await markers()).toEqual([]);
        expect(await run({ restart: true })).toMatchObject({ outcome: 'done', pass: 2 });
      });

      it('bounds unclosed claims, retains an old current owner after release rollback and expires it on legacy takeover', async () => {
        await query(
          `INSERT INTO body_text_backfill_open_attempts (attempt_id, pass, started_at, witness_pid, witness_key)
           SELECT gen_random_uuid(), n, NOW() - n * interval '1 hour', pg_backend_pid(), nextval('body_text_backfill_witness_key')
             FROM generate_series(1, 10) n`,
        );
        await insertPage({ html: '<p>plain</p>', text: 'plain' });
        const refused = await run({ hooks: {
          beforeCommit: (step) => { if (step === 'release') throw new Error('release refused'); },
        } });
        expect(refused).toMatchObject({ outcome: 'interrupted', interruptCode: 'release_failed' });
        expect((await markers()).map((m) => m.pass)).toEqual([1, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect((await readBodyTextBackfillStatus()).abnormalAttempts).toHaveLength(10);
        await query(`UPDATE body_text_backfill_open_attempts SET started_at = NOW() - interval '8 days'`);
        const previous = await state();
        expect(previous.owner).toBe(refused.runId);
        const visible = await readBodyTextBackfillStatus();
        expect(visible.abnormalAttempts).toEqual([{ pass: 1, startedAt: expect.any(String) }]);
        await patchState({ seq: -1 });
        const invalid = await readBodyTextBackfillStatus();
        expect(invalid.condition).toBe('invalid');
        expect(invalid.abnormalAttempts).toBeUndefined();
        await patchState(previous, '16 minutes');
        expect(await readBodyTextBackfillStatus()).toMatchObject({ condition: 'stalled', abnormalAttempts: visible.abnormalAttempts });
        const before = await markers();
        expect(await run({ legacyWriter: true })).toMatchObject({ outcome: 'done', pass: 1 });
        expect(await markers()).toEqual(before);
        const superseded = await readBodyTextBackfillStatus();
        expect(superseded.condition).toBe('done');
        expect(superseded.abnormalAttempts).toBeUndefined();
      });

      it('ages notices by recording time on the database clock, not by the reporting clock; never shows a failure twice', async () => {
        await run();
        const recent = randomUUID();
        await query(
          `INSERT INTO body_text_backfill_failed_attempts (attempt_id, code, phase, failed_at, recorded_at) VALUES
             (gen_random_uuid(), 'internal', 'scan', NOW() + interval '30 days', NOW() - interval '169 hours'),
             ($1, 'internal', 'scan', NOW() - interval '30 days', NOW() - interval '167 hours')`,
          [recent],
        );
        await query(
          `INSERT INTO body_text_backfill_open_attempts (attempt_id, pass, witness_pid, witness_key)
           VALUES ($1, 1, pg_backend_pid(), nextval('body_text_backfill_witness_key'))`, [recent],
        );
        const status = await readBodyTextBackfillStatus();
        expect(status.condition).toBe('done');
        expect(status.failedAttempts.map((f) => f.attemptId)).toEqual([recent]);
        expect(status.abnormalAttempts).toBeUndefined();
        expect(await failedAttempts()).toHaveLength(2);
      });
    });

    // ─── T2.6: failed attempts ─────────────────────────────────────────────

    describe('T2.6 failed attempts', () => {
      type Entry = 'USE_BULLMQ on (processBodyTextBackfillJob)' | 'USE_BULLMQ off (legacy timer)';
      const entries: Entry[] = ['USE_BULLMQ on (processBodyTextBackfillJob)', 'USE_BULLMQ off (legacy timer)'];

      /** One invocation through the entry point of a queue mode; resolves once it has ended, its record included. */
      async function through(entry: Entry, options: BodyTextBackfillOptions, lines: JobLines): Promise<void> {
        if (entry === 'USE_BULLMQ on (processBodyTextBackfillJob)') {
          await processBodyTextBackfillJob({}, options).catch(() => undefined);
          return;
        }
        const before = lines.terminal().length;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
        try {
          startBodyTextBackfillWorker(3_600_000, 1_000, options);
          vi.advanceTimersByTime(1_000);
          stopBodyTextBackfillWorker();
        } finally {
          vi.useRealTimers();
        }
        await expect.poll(() => lines.terminal().length, { timeout: 30_000, interval: 20 }).toBe(before + 1);
        // The run has logged its terminal line; the stop waits for what is left of the invocation.
        await stopBodyTextBackfill();
        armBodyTextBackfill();
      }

      interface Failure {
        code: string;
        phase: string;
        /** The state-derived condition after the attempt. */
        condition: string;
        arrange: () => Promise<BodyTextBackfillOptions>;
      }
      const refuseStateUpdates = async () => {
        await query(`CREATE FUNCTION zz_bt_refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused by the fixture'; END $$ LANGUAGE plpgsql`);
        await query(`CREATE TRIGGER zz_bt_refuse_state BEFORE UPDATE ON admin_settings FOR EACH ROW
                     WHEN (OLD.setting_key = 'body_text_backfill_1735') EXECUTE FUNCTION zz_bt_refuse()`);
      };
      const failures: Failure[] = [
        { code: 'state_invalid', phase: 'state', condition: 'invalid', arrange: async () => { await corruptState(); return {}; } },
        // An injected non-deadline error in the claim: its state write is refused.
        { code: 'claim_failed', phase: 'claim', condition: 'not_started', arrange: async () => { await refuseStateUpdates(); return {}; } },
        {
          code: 'parent_heap_limit', phase: 'claim', condition: 'not_started',
          arrange: async () => ({ heapStatistics: () => ({ heap_size_limit: 300 * MIB, used_heap_size: 77 * MIB }) }),
        },
        {
          code: 'parser_heap_limit', phase: 'scan', condition: 'paused',
          arrange: async () => {
            await insertPage();
            return { parserEntry: fakeEntry(`process.send({ type: 'ready', protocol: 2, heapSizeLimitMb: 816 }); setInterval(() => {}, 1000);`) };
          },
        },
        {
          code: 'parser_unavailable', phase: 'scan', condition: 'paused',
          arrange: async () => { await insertPage(); return { parserEntry: fakeEntry('process.exit(3);') }; },
        },
        {
          // A run interruption with its code: another owner took the state row while this run scanned.
          code: 'ownership_lost', phase: 'scan', condition: 'running',
          arrange: async () => {
            await insertPage();
            return { hooks: { afterScan: async () => { await patchState({ owner: randomUUID() }); } } };
          },
        },
        {
          code: 'internal', phase: 'scan', condition: 'paused',
          arrange: async () => { await insertPage(); return { hooks: { afterScan: () => { throw new Error('unexpected, not from PostgreSQL'); } } }; },
        },
      ];

      for (const entry of entries) {
        for (const failure of failures) {
          it(`(a) ${entry}: ${failure.code} leaves one row with the terminal line's code, phase and invocation id and the process time of that line; the state row is the same before and after the record; the status returns it`, async () => {
            const lines = recordJobLines();
            const options = await failure.arrange();
            // An aligned fixture: the injected process time is the database's own clock, read just before.
            const at = new Date(await dbNow());
            let stateBeforeRecord: unknown = 'not reached';
            await through(entry, {
              ...options, now: () => at,
              hooks: { ...options.hooks, beforeFailureRecord: async () => { stateBeforeRecord = await stateBytes(); } },
            }, lines);
            const failed = lines.failed();
            expect(failed).toEqual([expect.objectContaining({ outcome: 'failed', code: failure.code, failedPhase: failure.phase })]);
            const runId = String(failed[0]!.runId);
            expect(runId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
            const rows = await failedAttempts();
            expect(rows).toEqual([{ attempt_id: runId, code: failure.code, phase: failure.phase, failed_at: at, recorded_at: expect.any(Date) }]);
            // Holds in this fixture only, where both times are one clock: a process clock may run ahead of the database's.
            expect(rows[0]!.recorded_at.getTime()).toBeGreaterThanOrEqual(at.getTime());
            expect(await stateBytes()).toEqual(stateBeforeRecord);
            expect(lines.record()).toEqual([]);
            const status = await readBodyTextBackfillStatus();
            expect(status.condition).toBe(failure.condition);
            expect(status.abnormalAttempts).toBeUndefined();
            expect((await query('SELECT * FROM body_text_backfill_open_attempts')).rows).toEqual([]);
            expect(status.failedAttempts).toEqual([{
              attemptId: runId, code: failure.code, phase: failure.phase,
              failedAt: at.toISOString(), recordedAt: rows[0]!.recorded_at.toISOString(),
            }]);
          });
        }
      }

      it('(a) parent_heap_limit beside an existing state row: the row is byte-identical and the status keeps its condition beside the record', async () => {
        await insertPage();
        await run();
        const before = await stateBytes();
        await expect(run({ restart: true, heapStatistics: () => ({ heap_size_limit: 300 * MIB, used_heap_size: 77 * MIB }) }))
          .rejects.toMatchObject({ code: 'parent_heap_limit' });
        expect(await stateBytes()).toEqual(before);
        const status = await readBodyTextBackfillStatus();
        expect(status.condition).toBe('done');
        expect(status.failedAttempts).toEqual([expect.objectContaining({ code: 'parent_heap_limit', phase: 'claim' })]);
      });

      it('(b) release refused, the row looks live (R5-2): the record is written while the state row is still locked; the status answers running with the failed attempt, then stalled, then running under the instance that took the pass over, the record unchanged', async () => {
        const pageId = await insertPage();
        const holder = await withHeldClient();
        let failedId = '';
        let recorded: AttemptRow[];
        let whileLocked: BodyTextBackfillStatus;
        try {
          const failure: unknown = await run({
            parserEntry: fakeEntry('process.exit(3);'),
            limits: { lockTimeoutMs: 300 },
            hooks: {
              // After the claim and before the handshake that fails: the release then cannot lock the row.
              beforeParserRequest: async () => {
                await holder.client.query('SELECT 1 FROM admin_settings WHERE setting_key = $1 FOR UPDATE', [BODY_TEXT_BACKFILL_STATE_KEY]);
              },
              beforeFailureRecord: (id) => { failedId = id; },
            },
          }).catch((error: unknown) => error);
          expect(failure).toMatchObject({ code: 'parser_unavailable' });
          // The other session still holds the state row.
          recorded = await failedAttempts();
          expect(recorded).toEqual([expect.objectContaining({ attempt_id: failedId, code: 'parser_unavailable', phase: 'scan' })]);
          expect(await state()).toMatchObject({ status: 'running', owner: failedId });
          whileLocked = await readBodyTextBackfillStatus();
        } finally {
          await holder.done();
        }
        const record = {
          attemptId: failedId, code: 'parser_unavailable', phase: 'scan',
          failedAt: recorded[0]!.failed_at.toISOString(), recordedAt: recorded[0]!.recorded_at.toISOString(),
        };
        expect(whileLocked).toMatchObject({ condition: 'running', failedAttempts: [record] });
        expect(whileLocked.abnormalAttempts).toBeUndefined();
        expect(Date.parse(whileLocked.state!.leaseExpiresAt!)).toBeGreaterThan(Date.parse(whileLocked.serverTime));

        // The lease runs out: nobody released the row.
        await query(`UPDATE admin_settings SET updated_at = NOW() - interval '16 minutes' WHERE setting_key = $1`,
          [BODY_TEXT_BACKFILL_STATE_KEY]);
        expect(await readBodyTextBackfillStatus()).toMatchObject({ condition: 'stalled', failedAttempts: [record] });

        const other = await replica();
        try {
          const scanPaused = pause<[number, { affected: number }]>();
          const takeover = other.run({ hooks: { afterScan: scanPaused.hook } });
          await scanPaused.reached;
          expect((await state()).owner).not.toBe(failedId);
          expect(await readBodyTextBackfillStatus()).toMatchObject({ condition: 'running', failedAttempts: [record] });
          scanPaused.release();
          expect((await takeover).outcome).toBe('done');
        } finally {
          await other.close();
        }
        expect(await failedAttempts()).toEqual(recorded);
        expect((await pageRow(pageId)).body_text).toBe(preFix().fixed);
      });

      it('(c) bootstrap refused, no state row (R5-2): claim_failed is recorded and the status answers not_started with the failed attempt', async () => {
        await query(`ALTER TABLE admin_settings ADD CONSTRAINT zz_bt_no_state CHECK (setting_key <> 'body_text_backfill_1735')`);
        let failedId = '';
        await expect(run({ hooks: { beforeFailureRecord: (id) => { failedId = id; } } })).rejects.toMatchObject({ code: 'claim_failed' });
        expect(await stateBytes()).toBeNull();
        expect(await failedAttempts()).toEqual([expect.objectContaining({ attempt_id: failedId, code: 'claim_failed', phase: 'claim' })]);
        const status = await readBodyTextBackfillStatus();
        expect(status).toMatchObject({ condition: 'not_started', state: null });
        expect(status.failedAttempts).toEqual([expect.objectContaining({ attemptId: failedId, code: 'claim_failed', phase: 'claim' })]);
      });

      describe('(d) the set of the ten latest failures', () => {
        const T0 = Date.parse('2026-03-01T10:00:00.000Z');
        const at = (seconds: number) => new Date(T0 + seconds * 1000);

        for (const order of ['the later failure records first', 'the earlier failure records first'] as const) {
          it(`both record orders of two known failures (R6-3), ${order}: two rows, the later failure first, also for a fresh module instance`, async () => {
            await corruptState();
            const other = await replica();
            try {
              // A fails first and B later, by fixed process times; each is held before its record.
              const a = heldAttempt(run, at(0));
              await a.reached;
              const b = heldAttempt(other.run, at(60));
              await b.reached;
              expect(await failedAttempts()).toEqual([]);
              for (const attempt of order === 'the later failure records first' ? [b, a] : [a, b]) {
                attempt.release();
                await attempt.ended;
              }
              const expected = [
                { attemptId: b.id(), code: 'state_invalid', phase: 'state', failedAt: at(60).toISOString(), recordedAt: expect.any(String) },
                { attemptId: a.id(), code: 'state_invalid', phase: 'state', failedAt: at(0).toISOString(), recordedAt: expect.any(String) },
              ];
              expect((await readBodyTextBackfillStatus()).failedAttempts).toEqual(expected);
              const fresh = await replica();
              try {
                expect((await fresh.job.readBodyTextBackfillStatus()).failedAttempts).toEqual(expected);
              } finally {
                await fresh.close();
              }
            } finally {
              await other.close();
            }
          });
        }

        it('with ten later records present, a late record of an earlier failure leaves those ten and is not in the set (R6-3)', async () => {
          await corruptState();
          const other = await replica();
          try {
            const early = heldAttempt(run, at(0));
            await early.reached;
            const later: string[] = [];
            for (let n = 1; n <= 10; n += 1) later.push(await failAt(other.run, at(n)));
            early.release();
            await early.ended;
            expect((await failedAttempts()).map((row) => row.attempt_id)).toEqual([...later].reverse());
            expect(later).not.toContain(early.id());
          } finally {
            await other.close();
          }
        });

        it('twelve failures recorded out of order leave the ten latest by failure time; an attempt recorded twice is one row', async () => {
          await corruptState();
          const ids = new Map<number, string>();
          // Recorded in an order that is not the order of the failures.
          for (const n of [7, 1, 12, 4, 9, 2, 11, 6, 3, 10, 5, 8]) ids.set(n, await failAt(run, at(n)));
          const kept = [12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((n) => ids.get(n)!);
          expect((await failedAttempts()).map((row) => row.attempt_id)).toEqual(kept);
          expect((await readBodyTextBackfillStatus()).failedAttempts.map((attempt) => attempt.attemptId)).toEqual(kept);

          // The same attempt reaches the table twice (as after an unconfirmed COMMIT that had committed): the first row stays.
          let twice = '';
          await expect(run({
            now: () => at(20),
            hooks: {
              beforeFailureRecord: async (id) => {
                twice = id;
                await query(
                  `INSERT INTO body_text_backfill_failed_attempts (attempt_id, code, phase, failed_at, recorded_at)
                   VALUES ($1, 'first_record', 'state', $2, clock_timestamp())`, [id, at(19)],
                );
              },
            },
          })).rejects.toMatchObject({ code: 'state_invalid' });
          const rows = await failedAttempts();
          expect(rows).toHaveLength(10);
          expect(rows.filter((row) => row.attempt_id === twice)).toEqual([
            expect.objectContaining({ code: 'first_record', failed_at: at(19) }),
          ]);
        });

        it('the full set on clocks that run ahead (R7-2): both process clocks one hour ahead of the database, an early failure flushed after ten later ones → the ten later rows stay, `later1` among them, and every stored failed_at is the process time, an hour after its recorded_at', async () => {
          await corruptState();
          const other = await replica();
          try {
            const ahead = (await dbNow()) + 3_600_000;
            const clock = (seconds: number) => new Date(ahead + seconds * 1000);
            const early = heldAttempt(run, clock(0));
            await early.reached;
            const later: string[] = [];
            for (let n = 1; n <= 10; n += 1) later.push(await failAt(other.run, clock(n)));
            early.release();
            await early.ended;
            // A fresh connection, outside the pool, without a limit.
            const fresh = await withHeldClient();
            let stored: AttemptRow[];
            try {
              stored = (await fresh.client.query<AttemptRow>(
                `SELECT attempt_id::text AS attempt_id, code, phase, failed_at, recorded_at
                   FROM body_text_backfill_failed_attempts ORDER BY failed_at DESC, attempt_id DESC`,
              )).rows;
            } finally {
              await fresh.done();
            }
            expect(stored.map((row) => row.attempt_id)).toEqual([...later].reverse());
            expect(stored.map((row) => row.attempt_id)).toContain(later[0]);
            expect(stored.map((row) => row.attempt_id)).not.toContain(early.id());
            // Stored as the process gave it: never cut down to the recording time.
            expect(stored.map((row) => row.failed_at.getTime())).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => clock(n).getTime()));
            for (const row of stored) {
              const lead = row.failed_at.getTime() - row.recorded_at.getTime();
              expect(lead).toBeGreaterThan(3_500_000);
              expect(lead).toBeLessThanOrEqual(3_600_000 + 10_000);
            }
            const status = await readBodyTextBackfillStatus();
            expect(status.failedAttempts.map((attempt) => attempt.attemptId)).toEqual([...later].reverse());
            expect(status.failedAttempts.map((attempt) => attempt.failedAt)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => clock(n).toISOString()));
            for (const attempt of status.failedAttempts) {
              expect(Date.parse(attempt.failedAt)).toBeGreaterThan(Date.parse(attempt.recordedAt));
            }
          } finally {
            await other.close();
          }
        });

        for (const order of ['first then second', 'second then first'] as const) {
          it(`two attempts with one failed_at at the boundary, recorded ${order}: ten rows, one of the two, chosen by the attempt id alone`, async () => {
            await corruptState();
            const nine: string[] = [];
            for (let n = 1; n <= 9; n += 1) nine.push(await failAt(run, at(100 + n)));
            const other = await replica();
            try {
              const first = heldAttempt(run, at(50));
              await first.reached;
              const second = heldAttempt(other.run, at(50));
              await second.reached;
              for (const attempt of order === 'first then second' ? [first, second] : [second, first]) {
                attempt.release();
                await attempt.ended;
              }
              // The same one whoever recorded first: the greater attempt id. Nothing is asserted about which failed later.
              const kept = [first.id(), second.id()].sort().at(-1)!;
              expect((await failedAttempts()).map((row) => row.attempt_id)).toEqual([...nine].reverse().concat(kept));
            } finally {
              await other.close();
            }
          });
        }

        it('the bound across concurrent recorders (R7-1): nine rows, two recorders inside their record transactions → the second waits for the first COMMIT; ten rows after each commit, the two new and the eight latest of the nine', async () => {
          await corruptState();
          const nine: string[] = [];
          for (let n = 1; n <= 9; n += 1) nine.push(await failAt(run, at(n)));
          const other = await replica();
          try {
            const first = heldAttempt(run, at(100), 'commit');
            await first.reached;
            const second = heldAttempt(other.run, at(101), 'commit');
            // The second recorder waits for the advisory lock the first holds until its COMMIT.
            await expectBlockedBackend('%pg_advisory_xact_lock%');
            expect(await failedAttempts()).toHaveLength(9);
            first.release();
            await first.ended;
            await second.reached;
            // After the first commit, before the second: ten, not eleven.
            expect((await failedAttempts()).map((row) => row.attempt_id)).toEqual([first.id(), ...[...nine].reverse()]);
            second.release();
            await second.ended;
            const expected = [second.id(), first.id(), ...[...nine].reverse().slice(0, 8)];
            const fresh = await withHeldClient();
            try {
              const stored = (await fresh.client.query<{ attempt_id: string }>(
                `SELECT attempt_id::text AS attempt_id FROM body_text_backfill_failed_attempts ORDER BY failed_at DESC, attempt_id DESC`,
              )).rows;
              expect(stored.map((row) => row.attempt_id)).toEqual(expected);
            } finally {
              await fresh.done();
            }
            expect((await readBodyTextBackfillStatus()).failedAttempts.map((attempt) => attempt.attemptId)).toEqual(expected);
          } finally {
            await other.close();
          }
        });

        it('a recorder that cannot get the lock within the deadline logs failure_record_failed and writes nothing, then or later', async () => {
          await corruptState();
          const lines = recordJobLines();
          const holder = await withHeldClient();
          try {
            await holder.client.query('SELECT pg_advisory_xact_lock($1)', [BODY_TEXT_BACKFILL_FAILED_ATTEMPTS_LOCK_ID]);
            await expect(run({ limits: { lockTimeoutMs: 300 } })).rejects.toMatchObject({ code: 'state_invalid' });
            expect(lines.record()).toEqual([expect.objectContaining({ code: 'failure_record_failed', sqlState: '55P03' })]);
          } finally {
            await holder.done();
          }
          expect(await failedAttempts()).toEqual([]);
        });

        it('a recorder holding the lock does not delay a claim or a release', async () => {
          const pageId = await insertPage();
          await corruptState();
          const other = await replica();
          try {
            const recorder = heldAttempt(other.run, at(0), 'commit');
            await recorder.reached;
            // The state becomes usable while the recorder still holds its lock: a full run claims and releases.
            await query('DELETE FROM admin_settings WHERE setting_key = $1', [BODY_TEXT_BACKFILL_STATE_KEY]);
            expect((await run()).outcome).toBe('done');
            expect((await pageRow(pageId)).body_text).toBe(preFix().fixed);
            expect(await failedAttempts()).toEqual([]);
            recorder.release();
            await recorder.ended;
            expect(await failedAttempts()).toHaveLength(1);
          } finally {
            await other.close();
          }
        });
      });

      describe('(e) the record is known not to be written', () => {
        const raise = () => query(`CREATE FUNCTION zz_bt_refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused by the fixture'; END $$ LANGUAGE plpgsql`);
        const cases: {
          name: string; sqlState: string | null;
          arrange: () => Promise<{ options?: BodyTextBackfillOptions; release?: () => Promise<void> }>;
        }[] = [
          {
            name: 'its table held ACCESS EXCLUSIVE past the deadline', sqlState: '55P03',
            arrange: async () => {
              const holder = await withHeldClient();
              await holder.client.query('LOCK TABLE body_text_backfill_failed_attempts IN ACCESS EXCLUSIVE MODE');
              return { options: { limits: { lockTimeoutMs: 300 } }, release: holder.done };
            },
          },
          {
            name: 'an injected error in its insert', sqlState: 'P0001',
            arrange: async () => {
              await raise();
              await query(`CREATE TRIGGER zz_bt_refuse_record BEFORE INSERT ON body_text_backfill_failed_attempts
                           FOR EACH ROW EXECUTE FUNCTION zz_bt_refuse()`);
              return {};
            },
          },
          {
            name: 'a pool that refuses the connection', sqlState: null,
            arrange: async () => ({
              options: {
                hooks: {
                  beforeFailureRecord: () => { vi.spyOn(getPool(), 'connect').mockRejectedValueOnce(new Error('pool closed') as never); },
                },
              },
            }),
          },
          {
            name: 'a COMMIT answered with an error', sqlState: 'P0001',
            arrange: async () => {
              await raise();
              await query(`CREATE CONSTRAINT TRIGGER zz_bt_refuse_commit AFTER INSERT ON body_text_backfill_failed_attempts
                           DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zz_bt_refuse()`);
              return {};
            },
          },
        ];

        for (const testCase of cases) {
          it(`${testCase.name} → failure_record_failed with the SQLSTATE; the thrown failure and the terminal line are as without it; no row then and none later`, async () => {
            await corruptState();
            const lines = recordJobLines();
            const { options, release } = await testCase.arrange();
            let thrown: unknown;
            try {
              thrown = await run(options).catch((error: unknown) => error);
            } finally {
              await release?.();
            }
            expect(thrown).toMatchObject({ name: 'BodyTextBackfillError', code: 'state_invalid', phase: 'state' });
            expect(lines.failed()).toEqual([expect.objectContaining({ outcome: 'failed', code: 'state_invalid', failedPhase: 'state' })]);
            expect(lines.record()).toEqual([{
              job: 'body_text_backfill', runId: lines.failed()[0]!.runId, code: 'failure_record_failed', sqlState: testCase.sqlState,
            }]);
            expect(await failedAttempts()).toEqual([]);
          });
        }
      });

      describe('(f) uncertain COMMIT of the record (R6-4)', () => {
        for (const cut of ['acknowledgment', 'request'] as const) {
          it(cut === 'acknowledgment'
            ? 'the acknowledgment is lost after the server committed → failure_record_unconfirmed, no second attempt, the result unchanged, and the status returns the new record'
            : 'the session ends before COMMIT reaches the server → the same line, no second attempt, and the status returns the set as it was', async () => {
            await corruptState();
            const earlier = await failAt(run, new Date(await dbNow()));
            const lines = recordJobLines();
            const inserts: string[] = [];
            let failedId = '';
            let thrown: unknown;
            const proxy = await withLostCommitAcknowledgment(async (arm) => {
              const spy = vi.spyOn(pg.Client.prototype, 'query');
              thrown = await run({
                now: () => new Date(Date.now() + 60_000),
                hooks: {
                  beforeFailureRecord: (id) => { failedId = id; },
                  beforeCommit: (step) => { if (step === 'failure_record') arm(); },
                },
              }).catch((error: unknown) => error);
              inserts.push(...spy.mock.calls
                .map((call) => String(typeof call[0] === 'string' ? call[0] : (call[0] as { text?: string }).text))
                .filter((sql) => sql.includes('INSERT INTO body_text_backfill_failed_attempts')));
              spy.mockRestore();
            }, cut);
            expect(proxy.dropped()).toBe(true);
            expect(thrown).toMatchObject({ name: 'BodyTextBackfillError', code: 'state_invalid' });
            expect(lines.failed()).toHaveLength(1);
            expect(lines.record()).toEqual([{
              job: 'body_text_backfill', runId: failedId, code: 'failure_record_unconfirmed', sqlState: null,
            }]);
            expect(inserts).toHaveLength(1);
            const stored = (await readBodyTextBackfillStatus()).failedAttempts.map((attempt) => attempt.attemptId);
            expect(stored).toEqual(cut === 'acknowledgment' ? [failedId, earlier] : [earlier]);
          });
        }

        it('PR review A8: a COMMIT that fails in the transport (EPIPE, no answer from the server) is failure_record_unconfirmed with no SQLSTATE; a COMMIT the server answers with an error is failure_record_failed with its SQLSTATE', async () => {
          await corruptState();
          const lines = recordJobLines();
          // What pg reports when its write of COMMIT meets a closed socket: Node's system error, nothing of the server's.
          const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' });
          let transportId = '';
          const transport: unknown = await run({
            hooks: {
              beforeFailureRecord: (id) => { transportId = id; },
              beforeCommit: (step, _ownerId, client) => {
                if (step !== 'failure_record') return;
                const send = client.query.bind(client) as (...args: unknown[]) => unknown;
                vi.spyOn(client, 'query').mockImplementation(((...args: unknown[]) => {
                  if (args[0] !== 'COMMIT') return send(...args);
                  (client as unknown as { connection: { stream: Socket } }).connection.stream.destroy();
                  return Promise.reject(epipe);
                }) as never);
              },
            },
          }).catch((error: unknown) => error);
          expect(transport).toMatchObject({ name: 'BodyTextBackfillError', code: 'state_invalid' });
          expect(lines.record()).toEqual([{
            job: 'body_text_backfill', runId: transportId, code: 'failure_record_unconfirmed', sqlState: null,
          }]);
          // The COMMIT never reached the server.
          expect(await failedAttempts()).toEqual([]);

          // Beside it: the server's own refusal of the COMMIT, with its SQLSTATE.
          await query(`CREATE FUNCTION zz_bt_refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused by the fixture'; END $$ LANGUAGE plpgsql`);
          await query(`CREATE CONSTRAINT TRIGGER zz_bt_refuse_commit AFTER INSERT ON body_text_backfill_failed_attempts
                       DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zz_bt_refuse()`);
          let refusedId = '';
          await expect(run({ hooks: { beforeFailureRecord: (id) => { refusedId = id; } } })).rejects.toMatchObject({ code: 'state_invalid' });
          expect(lines.record().slice(1)).toEqual([{
            job: 'body_text_backfill', runId: refusedId, code: 'failure_record_failed', sqlState: 'P0001',
          }]);
          expect(await failedAttempts()).toEqual([]);
        });
      });

      it('(g) nothing but a failure writes: a completed run, a tick with nothing due, already_running and every interrupted outcome leave the table as it was', async () => {
        const lines = recordJobLines();
        const untouched = async () => {
          expect(await failedAttempts()).toEqual([]);
          expect(lines.record()).toEqual([]);
        };
        await insertPage();
        const held = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        // A completed run, with a busy owner in it.
        const holder = await withHeldClient();
        try {
          await holder.client.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [held]);
          const busy = await run({ limits: { lockTimeoutMs: 300 } });
          expect(busy.outcome).toBe('retry');
          expect(counts(busy).busy).toBeGreaterThanOrEqual(1);
        } finally {
          await holder.done();
        }
        await untouched();
        expect((await run()).outcome).toBe('done');
        await untouched();
        // Nothing due: the fast path, one settings read.
        const spy = vi.spyOn(pg.Client.prototype, 'query');
        expect((await run()).outcome).toBe('already_completed');
        const statements = spy.mock.calls.map((call) => String(typeof call[0] === 'string' ? call[0] : (call[0] as { text?: string }).text));
        spy.mockRestore();
        expect(statements.filter((sql) => /admin_settings|body_text_backfill_/.test(sql))).toHaveLength(1);
        await untouched();
        // already_running, in this process.
        const opened = pause<[number]>();
        const inFlight = run({ restart: true, hooks: { atOpen: opened.hook } });
        await opened.reached;
        expect((await run()).outcome).toBe('already_running');
        // Stopped.
        const stopping = stopBodyTextBackfill();
        opened.release();
        await stopping;
        expect(await inFlight).toMatchObject({ outcome: 'interrupted', interruptCode: 'stopped' });
        armBodyTextBackfill();
        await untouched();
        // A pool that gives no connection.
        vi.spyOn(getPool(), 'connect').mockRejectedValueOnce(new Error('pool closed') as never);
        expect(await run({ restart: true })).toMatchObject({ outcome: 'interrupted', interruptCode: 'pool_unavailable' });
        await untouched();
        // A deadline: the state row is held past the lock deadline.
        const stateHolder = await withHeldClient();
        try {
          await stateHolder.client.query('SELECT 1 FROM admin_settings WHERE setting_key = $1 FOR UPDATE', [BODY_TEXT_BACKFILL_STATE_KEY]);
          expect(await run({ restart: true, limits: { lockTimeoutMs: 300 } })).toMatchObject({ outcome: 'interrupted', interruptCode: 'state_timeout' });
        } finally {
          await stateHolder.done();
        }
        await untouched();
        // A claim that did not commit.
        const refused = await run({
          restart: true,
          hooks: {
            beforeCommit: async (step, _owner, client) => {
              if (step !== 'claim') return;
              const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
              await query('SELECT pg_terminate_backend($1)', [pid]);
            },
          },
        });
        expect(refused).toMatchObject({ outcome: 'interrupted', interruptCode: 'claim_transaction_refused' });
        await untouched();
      });

      it('(h) the records decide nothing: with ten records present a tick, a requested fresh pass and the list coverage are exactly as with the table empty; a backend that writes the state only changes no record', async () => {
        const scenario = async (withRecords: boolean) => {
          await truncateAllTables();
          armBodyTextBackfill();
          if (withRecords) {
            await query(
              `INSERT INTO body_text_backfill_failed_attempts (attempt_id, code, phase, failed_at, recorded_at)
               SELECT gen_random_uuid(), 'parser_heap_limit', 'scan', NOW() + n * interval '1 minute', NOW() FROM generate_series(1, 10) AS n`,
            );
          }
          const exempt = await exemptPage();
          const ordinary = await insertPage();
          const first = await run();
          const tick = await run();
          const requested = await run({ restart: true });
          const strip = (summary: BodyTextBackfillSummary) => ({
            outcome: summary.outcome, pass: summary.pass, phase: summary.phase, counts: summary.counts,
          });
          const doc = await state();
          const listed = await list();
          return {
            runs: [strip(first), strip(tick), strip(requested)],
            state: { status: doc.status, seq: doc.seq, pass: doc.pass, totals: doc.totals, passTotals: doc.passTotals },
            coverage: await coverageRow(),
            list: { coverage: listed.coverage, total: listed.total, rows: listed.items.map((item) => [item.pageId - exempt.id, item.reason, item.pass, item.current]) },
            repaired: (await pageRow(ordinary)).body_text,
          };
        };
        const empty = await scenario(false);
        const withRecords = await scenario(true);
        expect(withRecords).toEqual(empty);
        expect(empty.runs.map((entry) => entry.outcome)).toEqual(['done', 'already_completed', 'done']);

        // The legacy writer seam: state writes only, as a backend before this change makes them.
        const before = await failedAttempts();
        expect(before).toHaveLength(10);
        expect((await run({ restart: true, legacyWriter: true })).outcome).toBe('done');
        await corruptState();
        await expect(run({ legacyWriter: true })).rejects.toMatchObject({ code: 'state_invalid' });
        expect(await failedAttempts()).toEqual(before);
      });

      it('(i) two instances fail at once into an empty table → two rows, both returned', async () => {
        await corruptState();
        const other = await replica();
        try {
          const now = await dbNow();
          const first = heldAttempt(run, new Date(now));
          const second = heldAttempt(other.run, new Date(now + 1));
          await Promise.all([first.reached, second.reached]);
          first.release();
          second.release();
          await Promise.all([first.ended, second.ended]);
          expect((await failedAttempts()).map((row) => row.attempt_id)).toEqual([second.id(), first.id()]);
          expect((await readBodyTextBackfillStatus()).failedAttempts.map((attempt) => attempt.attemptId)).toEqual([second.id(), first.id()]);
        } finally {
          await other.close();
        }
      });

      it("(j) a delayed predecessor that ends ownership_lost after a takeover: its row is there, and the status is the successor's running state with it", async () => {
        await insertPage();
        await insertPage();
        const other = await replica();
        try {
          const predecessorPaused = pause<[number, { affected: number }]>();
          let predecessorId = '';
          const predecessor = run({ hooks: { afterScan: predecessorPaused.hook, beforeFailureRecord: (id) => { predecessorId = id; } } });
          await predecessorPaused.reached;
          await query(`UPDATE admin_settings SET updated_at = NOW() - interval '20 minutes' WHERE setting_key = $1`,
            [BODY_TEXT_BACKFILL_STATE_KEY]);
          const successorPaused = pause<[number, { affected: number }]>();
          const successor = other.run({ hooks: { afterScan: successorPaused.hook } });
          await successorPaused.reached;
          const taken = await state();
          predecessorPaused.release();
          await expect(predecessor).rejects.toMatchObject({ code: 'ownership_lost' });
          expect(await failedAttempts()).toEqual([expect.objectContaining({ attempt_id: predecessorId, code: 'ownership_lost', phase: 'scan' })]);
          // The record changed nothing of the successor's state.
          expect(await state()).toEqual(taken);
          expect(taken.owner).not.toBe(predecessorId);
          expect((await query('SELECT attempt_id FROM body_text_backfill_open_attempts')).rows).toEqual([{ attempt_id: taken.owner }]);
          const status = await readBodyTextBackfillStatus();
          expect(status.condition).toBe('running');
          expect(status.failedAttempts).toEqual([expect.objectContaining({ attemptId: predecessorId, code: 'ownership_lost' })]);
          successorPaused.release();
          expect((await successor).outcome).toBe('done');
        } finally {
          await other.close();
        }
      });

      it('(k) after the process is gone: a fresh module instance with no job state in memory reads the same status', async () => {
        await insertPage();
        await expect(run({ parserEntry: fakeEntry('process.exit(3);') })).rejects.toMatchObject({ code: 'parser_unavailable' });
        const here = await readBodyTextBackfillStatus();
        expect(here).toMatchObject({ condition: 'paused', failedAttempts: [expect.objectContaining({ code: 'parser_unavailable' })] });
        const fresh = await replica();
        try {
          const there = await fresh.job.readBodyTextBackfillStatus();
          expect({ ...there, serverTime: here.serverTime }).toEqual(here);
        } finally {
          await fresh.close();
        }
      });

      it('(l) a stop requested while the record is being written waits for it', async () => {
        await corruptState();
        const attempt = heldAttempt(run, new Date(await dbNow()), 'commit');
        await attempt.reached;
        let stopped = false;
        const stopping = stopBodyTextBackfill().then(() => { stopped = true; });
        // A separate round trip completes while the recorder is still gated.
        expect(await failedAttempts()).toEqual([]);
        expect(stopped).toBe(false);
        attempt.release();
        await stopping;
        expect(await attempt.ended).toMatchObject({ code: 'state_invalid' });
        expect(await failedAttempts()).toEqual([expect.objectContaining({ attempt_id: attempt.id(), code: 'state_invalid' })]);
      });
    });

    // ─── T2.12: what the list covers ───────────────────────────────────────

    describe('T2.12 list coverage in a mixed rollout (R2-6)', () => {
      /** A backend that does not know the tables: it writes the state row only. */
      const legacy = (options: BodyTextBackfillOptions = {}) => run({ ...options, legacyWriter: true });
      const stopAt = (pageId: number): BodyTextBackfillHooks => ({ atOpen: (ownerId) => { if (ownerId === pageId) void stopBodyTextBackfill(); } });

      async function view() {
        const response = await list();
        return {
          coverage: response.coverage, total: response.total,
          rows: response.items.map((item) => ({ pageId: item.pageId, reason: item.reason, pass: item.pass, current: item.current })),
        };
      }

      it('(a) upgrade: a done state written by a backend before this change and empty tables → unknown', async () => {
        await insertPage();
        expect((await legacy()).outcome).toBe('done');
        expect(await coverageRow()).toBeNull();
        expect(await view()).toEqual({ coverage: { status: 'unknown', sincePass: null, scannedPass: null }, total: 0, rows: [] });
      });

      it('(b) the first pass of this version, paused mid-scan → partial, its rows current; finished → complete', async () => {
        const exempt = await exemptPage();
        const ordinary = await insertPage();
        expect((await run({ hooks: stopAt(ordinary) })).outcome).toBe('interrupted');
        armBodyTextBackfill();
        const row = { pageId: exempt.id, reason: 'paired_exempt', pass: 1, current: true };
        expect(await view()).toEqual({ coverage: { status: 'partial', sincePass: 1, scannedPass: null }, total: 1, rows: [row] });
        expect((await run()).outcome).toBe('done');
        expect(await view()).toEqual({ coverage: { status: 'complete', sincePass: 1, scannedPass: 1 }, total: 1, rows: [row] });
      });

      it('(c) old repair: a pass stores page_too_large, real retention removes history, a backend before this change repairs the page → unknown, the row still listed and not current; then a fresh pass of this version → row deleted, complete', async () => {
        const pageId = await insertPage({ html: '<p>plain</p>', text: 'plain' });
        await affectedHistory(pageId, 3);
        const limits = { maxAffectedCopies: 2 };
        expect(counts(await run({ limits }))).toMatchObject({ page_too_large: 1 });
        const row = { pageId, reason: 'page_too_large', pass: 1, current: true };
        expect(await view()).toEqual({ coverage: { status: 'complete', sincePass: 1, scannedPass: 1 }, total: 1, rows: [row] });

        const previous = process.env.RETENTION_VERSIONS_MAX;
        process.env.RETENTION_VERSIONS_MAX = '2';
        try {
          expect((await runRetentionCleanup()).page_versions).toBe(1);
        } finally {
          if (previous === undefined) delete process.env.RETENTION_VERSIONS_MAX;
          else process.env.RETENTION_VERSIONS_MAX = previous;
        }
        expect(counts(await legacy({ restart: true, limits }))).toMatchObject({ repaired: 2 });
        expect((await versionRows(pageId)).map((version) => version.body_text)).toEqual(['&lt;br&gt;', '&lt;br&gt;']);
        // The list says "over the limits" for a page that is repaired: it must not be presented as current.
        expect(await view()).toEqual({
          coverage: { status: 'unknown', sincePass: 1, scannedPass: 1 }, total: 1, rows: [{ ...row, current: false }],
        });

        expect((await run({ restart: true, limits })).outcome).toBe('done');
        expect(await view()).toEqual({ coverage: { status: 'complete', sincePass: 3, scannedPass: 3 }, total: 0, rows: [] });
      });

      it('(d) old refusal: a backend before this change decides a page paired_exempt → no row and unknown, not an empty complete list; then a pass of this version → the row, complete', async () => {
        const exempt = await exemptPage();
        expect(counts(await legacy())).toMatchObject({ paired_exempt: 1 });
        expect(await view()).toEqual({ coverage: { status: 'unknown', sincePass: null, scannedPass: null }, total: 0, rows: [] });
        expect(counts(await run({ restart: true }))).toMatchObject({ paired_exempt: 1 });
        expect(await view()).toEqual({
          coverage: { status: 'complete', sincePass: 2, scannedPass: 2 }, total: 1,
          rows: [{ pageId: exempt.id, reason: 'paired_exempt', pass: 2, current: true }],
        });
      });

      it("(e) a backend before this change takes over in the middle of this version's pass, then this version finishes it → unknown until a fresh pass has scanned", async () => {
        const exempt = await exemptPage();
        const second = await insertPage();
        const third = await insertPage();
        expect((await run({ hooks: stopAt(second) })).outcome).toBe('interrupted');
        armBodyTextBackfill();
        expect((await legacy({ hooks: stopAt(third) })).outcome).toBe('interrupted');
        armBodyTextBackfill();
        expect((await pageRow(second)).body_text).toBe(preFix().fixed);
        const finished = await run();
        expect(finished).toMatchObject({ outcome: 'done', pass: 1 });
        expect(await view()).toEqual({
          coverage: { status: 'unknown', sincePass: null, scannedPass: null }, total: 1,
          rows: [{ pageId: exempt.id, reason: 'paired_exempt', pass: 1, current: false }],
        });
        expect((await run({ restart: true })).outcome).toBe('done');
        expect(await view()).toEqual({
          coverage: { status: 'complete', sincePass: 2, scannedPass: 2 }, total: 1,
          rows: [{ pageId: exempt.id, reason: 'paired_exempt', pass: 2, current: true }],
        });
      });

      it('(f) two consecutive passes of this version → complete throughout, also while the second is scanning', async () => {
        const exempt = await exemptPage();
        await run();
        const row = { pageId: exempt.id, reason: 'paired_exempt', pass: 1, current: true };
        expect(await view()).toEqual({ coverage: { status: 'complete', sincePass: 1, scannedPass: 1 }, total: 1, rows: [row] });
        const opened = pause<[number]>();
        const second = run({ restart: true, hooks: { atOpen: opened.hook } });
        await opened.reached;
        expect(await view()).toEqual({ coverage: { status: 'complete', sincePass: 1, scannedPass: 1 }, total: 1, rows: [row] });
        opened.release();
        expect((await second).outcome).toBe('done');
        expect(await view()).toEqual({
          coverage: { status: 'complete', sincePass: 1, scannedPass: 2 }, total: 1, rows: [{ ...row, pass: 2 }],
        });
      });

      it('(g) a page a pass of this version finds busy keeps its row and is counted in unresolved: current while the series is unbroken; not current, under complete, after a break and a fresh pass in which it is busy again', async () => {
        const exempt = await exemptPage();
        await run();
        const row = { pageId: exempt.id, reason: 'paired_exempt', pass: 1, current: true };
        const limits = { lockTimeoutMs: 300 };
        const holder = await withHeldClient();
        try {
          await holder.client.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [exempt.id]);
          expect(counts(await run({ restart: true, limits }))).toMatchObject({ busy: 1 });
          expect(await view()).toEqual({ coverage: { status: 'complete', sincePass: 1, scannedPass: 2 }, total: 1, rows: [row] });
          expect((await readBodyTextBackfillStatus()).state!.unresolved).toMatchObject({ count: 1, sample: [exempt.id] });

          // A break: a backend before this change runs a pass. Then a fresh pass of this version, the page busy again.
          expect(counts(await legacy({ restart: true, limits }))).toMatchObject({ busy: 1 });
          expect(counts(await run({ restart: true, limits }))).toMatchObject({ busy: 1 });
          expect(await view()).toEqual({
            coverage: { status: 'complete', sincePass: 4, scannedPass: 4 }, total: 1, rows: [{ ...row, current: false }],
          });
          expect((await readBodyTextBackfillStatus()).state!.unresolved).toMatchObject({ count: 1, sample: [exempt.id] });
        } finally {
          await holder.done();
        }
      });
    });
  });

  // ─── 3b. Whole page or nothing: real later writers, each against a no-job control ──

  describe.skipIf(!redisAvailable)('3b. later writers behave as in the no-job control', () => {
    const pair = preFix();
    let confluence: Server;
    let confluenceUrl = '';
    const remote = new Map<string, { id: string; title: string; version: { number: number }; body: { storage: { value: string } } }>();
    let app: FastifyInstance;
    let currentUser = '';

    beforeAll(async () => {
      registerConfluencePagePutIntentReconcilers();
      confluence = createHttpServer((request, response) => {
        void (async () => {
          const id = decodeURIComponent((request.url ?? '').split('?')[0]!.replace('/rest/api/content/', ''));
          if (request.method === 'PUT') {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              title: string; version: { number: number }; body: { storage: { value: string } };
            };
            remote.set(id, { id, title: body.title, version: { number: body.version.number }, body: { storage: { value: body.body.storage.value } } });
          }
          const page = remote.get(id);
          if (!page) { response.writeHead(404).end(); return; }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(page));
        })();
      });
      await new Promise<void>((resolve) => confluence.listen(0, '127.0.0.1', resolve));
      confluenceUrl = `http://127.0.0.1:${(confluence.address() as AddressInfo).port}`;
      app = await buildKnowledgeTestApp(() => currentUser, async (instance) => {
        instance.redis = redis!;
        const { pagesCrudRoutes } = await import('../../routes/knowledge/pages-crud.js');
        await instance.register(pagesCrudRoutes, { prefix: '/api' });
      });
    });

    afterAll(async () => {
      await app.close();
      await new Promise<void>((resolve, reject) => confluence.close((error) => error ? reject(error) : resolve()));
    });

    beforeEach(() => {
      remote.clear();
    });

    /** A writer with Confluence credentials and write access to space REC, plus a recovery admin. */
    async function confluenceWriter(enabled = true): Promise<{ writer: string; admin: string }> {
      const writer = await insertUser();
      const admin = await insertUser('admin');
      await query(`INSERT INTO spaces (space_key, space_name) VALUES ('REC', 'Recovery') ON CONFLICT DO NOTHING`);
      const role = await query<{ id: number }>(
        `INSERT INTO roles (name, display_name, permissions) VALUES ($1, 'Writer', ARRAY['read', 'write']) RETURNING id`,
        [`backfill-writer-${randomUUID()}`],
      );
      await query(
        `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id) VALUES ('REC', 'user', $1, $2)`,
        [writer, role.rows[0]!.id],
      );
      await query(
        `INSERT INTO user_settings (user_id, confluence_url, confluence_pat, confluence_enabled) VALUES ($1, $2, $3, $4)`,
        [writer, confluenceUrl, encryptPat('backfill-writer-pat'), enabled],
      );
      await query('INSERT INTO user_settings (user_id, confluence_enabled) VALUES ($1, FALSE)', [admin]);
      currentUser = writer;
      return { writer, admin };
    }

    async function confluenceId(pageId: number): Promise<string> {
      return (await pageRow(pageId)).confluence_id as string;
    }

    /**
     * The real remote "restore version" completion: a pending
     * `page.version_restore` intent of a fenced writer, the provider at E+1
     * with the intended state, settled by `reconcilePageWriteIntent`.
     */
    async function remoteRestore(pageId: number, users: { writer: string; admin: string }): Promise<string> {
      const id = await confluenceId(pageId);
      const page = (await query<{ c: string; l: string; remote_version: number }>(
        'SELECT content_revision::text AS c, lifecycle_revision::text AS l, remote_version FROM pages WHERE id = $1', [pageId],
      )).rows[0]!;
      await query(
        `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
         VALUES ($1, 'confluence', 2, 'Intended title', '<p>intended storage</p>', 'intended storage')
         ON CONFLICT DO NOTHING`,
        [pageId],
      );
      const runtimeId = `restore-runtime-${randomUUID()}`;
      const acknowledgmentId = randomUUID();
      await query(
        `INSERT INTO page_writer_runtimes
           (runtime_id, deployment_identity, quiesced_at, quiescence_ack, fenced_at, fenced_by, fence_reason, fence_proof,
            enforcement_version)
         VALUES ($1, '{"host":"restore-test"}'::jsonb, NOW(), $2, NOW(), $3,
                 'Owner runtime quiesced before conditional recovery', $4::jsonb, $5)`,
        [runtimeId, acknowledgmentId, users.admin,
          JSON.stringify({ kind: 'owner_quiescence_ack', acknowledgmentId, deploymentIdentity: { host: 'restore-test' } }),
          PAGE_WRITER_ENFORCEMENT_VERSION],
      );
      const digest = confluencePagePutDigest({
        pageId, confluenceId: id, title: 'Intended title', bodyStorage: '<p>intended storage</p>',
        expectedRemoteVersion: page.remote_version,
      });
      const intent = await query<{ id: string }>(
        `INSERT INTO page_write_intents (runtime_id, kind, actor_id, page_ids, revisions, recovery_mode, effect)
         VALUES ($1, 'page.version_restore', $2, ARRAY[$3]::integer[], $4::jsonb, 'remote_conditional', $5::jsonb)
         RETURNING id`,
        [runtimeId, users.writer, pageId,
          JSON.stringify({ [pageId]: { contentRevision: page.c, lifecycleRevision: page.l } }),
          JSON.stringify({ effectClass: 'remote', pageId, confluenceId: id, expectedRemoteVersion: String(page.remote_version),
            intendedStateDigest: digest, targetVersion: 2 })],
      );
      remote.set(id, {
        id, title: 'Intended title', version: { number: page.remote_version + 1 },
        body: { storage: { value: '<p>intended storage</p>' } },
      });
      try {
        await reconcilePageWriteIntent(intent.rows[0]!.id, {
          actorId: users.admin, reason: 'Recover the remote restore after the backfill test',
        });
      } catch (error) {
        return (error as { reason?: string }).reason ?? 'error';
      }
      return (await query<{ status: string }>('SELECT status FROM page_write_intents WHERE id = $1', [intent.rows[0]!.id]))
        .rows[0]!.status;
    }

    /** Run `scenario` without the job, then on a fresh database with the job first; both outcomes must match. */
    async function withControl<T>(scenario: (job: boolean) => Promise<T>): Promise<{ control: T; job: T }> {
      const control = await scenario(false);
      await truncateAllTables();
      armBodyTextBackfill();
      const job = await scenario(true);
      return { control, job };
    }

    it('live v7 and an unlinked identical local:8; a kept-local observation of remote v8, then the real overwrite path → no local_edit_snapshot_conflict, as in the control', async () => {
      const outcomes = await withControl(async (job) => {
        const { writer } = await confluenceWriter(false);
        const pageId = await insertPage({
          html: pair.html, text: pair.text, source: 'confluence', spaceKey: 'REC', version: 7, remoteVersion: 7,
          localModifiedBy: writer, localModifiedAt: new Date(),
        });
        await insertVersion(pageId, { version: 8, title: 'Neutral title', html: pair.html, text: pair.text });
        if (job) expect(counts(await run()).repaired).toBe(2);
        return withClient(async (client) => {
          await client.query('BEGIN');
          try {
            await recordConfluenceVersionObservation(client, pageId, 8);
            const row = (await client.query<{ id: number; version: number; title: string; body_html: string | null; body_text: string | null }>(
              'SELECT id, version, title, body_html, body_text FROM pages WHERE id = $1 FOR UPDATE', [pageId],
            )).rows[0]!;
            await snapshotLocalVersionBeforeOverwrite(client, row, 'local');
            await client.query('COMMIT');
            return 'stored';
          } catch (error) {
            await client.query('ROLLBACK');
            return (error as { reason?: string }).reason ?? 'error';
          }
        });
      });
      expect(outcomes).toEqual({ control: 'stored', job: 'stored' });
    });

    it('live pair A, draft B, unlinked local:8 with pair B: publish the draft (integration off), then the real version-jump overwrite → succeeds, as in the control', async () => {
      const a = preFix('br');
      const b = preFix('em', 'Draft');
      const outcomes = await withControl(async (job) => {
        const { writer } = await confluenceWriter(false);
        const pageId = await insertPage({
          html: a.html, text: a.text, draftHtml: b.html, draftText: b.text, source: 'confluence', spaceKey: 'REC',
          version: 7, remoteVersion: 7,
        });
        await query('UPDATE pages SET draft_updated_by = $2, draft_updated_at = NOW() WHERE id = $1', [pageId, writer]);
        await insertVersion(pageId, { version: 8, title: 'Neutral title', html: b.html, text: b.text });
        if (job) expect(counts(await run()).repaired).toBe(3);
        const published = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });
        expect(published.statusCode, published.body).toBe(200);
        return withClient(async (client) => {
          await client.query('BEGIN');
          try {
            const row = (await client.query<{ id: number; version: number; title: string; body_html: string | null; body_text: string | null }>(
              'SELECT id, version, title, body_html, body_text FROM pages WHERE id = $1 FOR UPDATE', [pageId],
            )).rows[0]!;
            expect(row.version).toBe(8);
            await snapshotLocalVersionBeforeOverwrite(client, row, 'local');
            await client.query('COMMIT');
            return 'stored';
          } catch (error) {
            await client.query('ROLLBACK');
            return (error as { reason?: string }).reason ?? 'error';
          }
        });
      });
      expect(outcomes).toEqual({ control: 'stored', job: 'stored' });
    });

    it('a task-list draft without ids holding `&amp;lt;br&amp;gt;` and a complete unlinked confluence:8 with the post-assignTaskIds html and the old text: remote publish returning v8, then a real remote restore completion → no intent_restore_history_unavailable, as in the control', async () => {
      const draftHtml = '<ul data-type="taskList"><li data-type="taskItem" data-checked="false">Use &amp;lt;br&amp;gt; here</li></ul>';
      const outcomes = await withControl(async (job) => {
        const users = await confluenceWriter(true);
        const pageId = await insertPage({
          title: 'Guide', html: '<p>live</p>', text: 'live', draftHtml, draftText: 'Use <br> here',
          source: 'confluence', spaceKey: 'REC', version: 7, remoteVersion: 7,
        });
        await query('UPDATE pages SET draft_updated_by = $2, draft_updated_at = NOW() WHERE id = $1', [pageId, users.writer]);
        const live = await pageRow(pageId);
        const withIds = assignTaskIds(draftHtml, {
          previousStorage: live.body_storage as string, legacyTasks: hasOnlyUncarriedTasks(live.body_html as string),
        }).html;
        await insertVersion(pageId, { source: 'confluence', version: 8, title: 'Guide', html: withIds, text: 'Use <br> here' });
        const id = await confluenceId(pageId);
        remote.set(id, { id, title: 'Guide', version: { number: 7 }, body: { storage: { value: '<p>live</p>' } } });
        if (job) expect(counts(await run()).repaired).toBe(2);
        const published = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/draft/publish` });
        expect(published.statusCode, published.body).toBe(200);
        expect(await pageRow(pageId)).toMatchObject({ version: 8, remote_version: 8, body_html: withIds });
        return remoteRestore(pageId, users);
      });
      expect(outcomes).toEqual({ control: 'reconciled_applied', job: 'reconciled_applied' });
    });

    for (const mirror of [false, true]) {
      it(`standalone v7, ${mirror ? 'linked local:8 and unlinked local:3' : 'linked local:3 and unlinked local:8'} with the same pair: nothing written; restore v3, then freeze → the baseline links the exact v8 snapshot, as in the control`, async () => {
        const outcomes = await withControl(async (job) => {
          const admin = await freezingAdmin();
          const pageId = await insertPage({ html: pair.html, text: pair.text, createdBy: admin, visibility: 'private', version: 7 });
          const v3 = await insertVersion(pageId, { version: 3, title: 'Neutral title', html: pair.html, text: pair.text });
          const v8 = await insertVersion(pageId, { version: 8, title: 'Neutral title', html: pair.html, text: pair.text });
          await insertBaseline(pageId, admin, mirror ? v8 : v3);
          if (job) {
            const before = { page: await pageRow(pageId), versions: await versionRows(pageId) };
            expect(counts(await run()).paired_exempt).toBe(2);
            expect({ page: await pageRow(pageId), versions: await versionRows(pageId) }).toEqual(before);
          }
          await restoreVersion(pageId, 3, { source: 'local', actorId: admin });
          const frozen = await realFreeze(pageId, admin);
          const linked = (await query<{ version_snapshot_id: string | null }>(
            'SELECT version_snapshot_id FROM page_baselines WHERE id = $1', [frozen.baselineId],
          )).rows[0]!.version_snapshot_id;
          return linked === v8 ? 'v8' : String(linked);
        });
        expect(outcomes).toEqual({ control: 'v8', job: 'v8' });
      });
    }

    describe('D13: identity switch onto an occupied key', () => {
      interface Slot { title: string; html: string | null; text: string | null; linked?: boolean }

      async function d13(slot: Slot | null, job: boolean): Promise<{ restore: string; written: boolean; reason?: number }> {
        const users = await confluenceWriter(true);
        const pageId = await insertPage({
          title: 'Guide', html: pair.html, text: pair.text, source: 'confluence', spaceKey: 'REC', version: 7, remoteVersion: 7,
          localModifiedBy: users.writer, localModifiedAt: null,
        });
        if (slot) {
          const slotId = await insertVersion(pageId, { source: 'local', version: 7, ...slot });
          if (slot.linked) await insertBaseline(pageId, users.writer, slotId);
        }
        let written = false;
        let reason: number | undefined;
        if (job) {
          const summary = await run();
          written = (summary.counts.repaired ?? 0) > 0;
          reason = summary.counts.identity_conflict;
          const row = await pageRow(pageId);
          if (written) expect(row.local_modified_at).not.toBeNull();
          else expect(row).toMatchObject({ body_text: pair.text, local_modified_at: null });
        }
        return { restore: await remoteRestore(pageId, users), written, ...(reason === undefined ? {} : { reason }) };
      }

      const cases: { name: string; slot: Slot | null; written: boolean }[] = [
        { name: 'a complete local:7 with unrelated html and text → nothing written, identity_conflict', slot: { title: 'Guide', html: '<p>unrelated</p>', text: 'unrelated' }, written: false },
        { name: 'no local:7 row → repaired, marker set (D2)', slot: null, written: true },
        { name: 'an unlinked bodyless local:7 of the same title → repaired', slot: { title: 'Guide', html: null, text: null }, written: true },
        { name: 'a bodyless local:7 titled `Manual` → nothing written, identity_conflict', slot: { title: 'Manual', html: null, text: null }, written: false },
        { name: 'a bodyless local:7 titled `v7` → nothing written, identity_conflict', slot: { title: 'v7', html: null, text: null }, written: false },
        { name: 'a same-titled but linked bodyless local:7 → nothing written, identity_conflict', slot: { title: 'Guide', html: null, text: null, linked: true }, written: false },
        { name: "local:7 being the page's own content in A → repaired together", slot: { title: 'Guide', html: pair.html, text: pair.text }, written: true },
        { name: 'local:7 with the same title and html and the already-correct text (not in A, not a witness) → repaired', slot: { title: 'Guide', html: pair.html, text: pair.fixed }, written: true },
      ];

      for (const testCase of cases) {
        it(`D13: ${testCase.name}; the real remote restore completion then succeeds as in the control`, async () => {
          const outcomes = await withControl((job) => d13(testCase.slot, job));
          expect(outcomes.control).toEqual({ restore: 'reconciled_applied', written: false });
          expect(outcomes.job).toEqual(testCase.written
            ? { restore: 'reconciled_applied', written: true }
            : { restore: 'reconciled_applied', written: false, reason: 1 });
        });
      }
    });

    // ─── 12. Resolution paths (#2116): identity_conflict ───────────────────

    describe('12. resolution paths: identity_conflict (#2116)', () => {
      it.each([
        { body: 'an edited body', html: `${pair.html}<p>edited</p>`, text: `${pair.fixed}edited` },
        { body: 'the unchanged body', html: pair.html, text: pair.fixed },
      ])('T3.6 identity_conflict ends with an ordinary save: the real PUT /pages/:id with $body answers 200, makes the published text current and clears the local-edit markers; the next pass repairs the rest of the page', async ({ html, text }) => {
        const users = await confluenceWriter(true);
        const old = preFix('code', 'Old');
        const pageId = await insertPage({
          title: 'Guide', html: pair.html, text: pair.text, source: 'confluence', spaceKey: 'REC', version: 7, remoteVersion: 7,
          localModifiedBy: users.writer, localModifiedAt: null,
        });
        const slotId = await insertVersion(pageId, { source: 'local', version: 7, title: 'Guide', html: '<p>unrelated</p>', text: 'unrelated' });
        const historyId = await insertVersion(pageId, { source: 'confluence', version: 5, html: old.html, text: old.text });
        const untouched = { page: await pageRow(pageId), versions: await versionRows(pageId) };
        const first = await run();
        expect(first.outcome).toBe('done');
        expect(counts(first)).toMatchObject({ identity_conflict: 2 });
        expect({ page: await pageRow(pageId), versions: await versionRows(pageId) }).toEqual(untouched);
        expect((await query('SELECT page_id, reason, pass, basis FROM body_text_backfill_page_outcomes')).rows).toEqual([{
          page_id: pageId, reason: 'identity_conflict', pass: 1, basis: { kind: 'identity_slot', slot: slotId },
        }]);

        const id = await confluenceId(pageId);
        remote.set(id, { id, title: 'Guide', version: { number: 7 }, body: { storage: { value: '<p>remote</p>' } } });
        const saved = await app.inject({ method: 'PUT', url: `/api/pages/${pageId}`, payload: { title: 'Guide', bodyHtml: html, version: 7 } });
        expect(saved.statusCode, saved.body).toBe(200);
        const afterSave = await pageRow(pageId);
        expect(afterSave).toMatchObject({
          version: 8, remote_version: 8, body_text: text, local_modified_at: null, local_modified_by: null,
        });
        const slot = await versionRow(slotId);

        const second = await run({ restart: true });
        expect(second.outcome).toBe('done');
        expect(counts(second)).toMatchObject({ repaired: 1, current: 1 });
        expect(counts(second).identity_conflict ?? 0).toBe(0);
        // The published text is the save's; the job corrected the history copy and left the slot alone.
        expect(await pageRow(pageId)).toEqual(afterSave);
        expect((await versionRow(historyId))!.body_text).toBe(old.fixed);
        expect(await versionRow(slotId)).toEqual(slot);
        expect(await outcomeRows()).toEqual([]);
        expect((await state()).status).toBe('done');
      });
    });
  });
});
