/**
 * #2035 — the collaboration room fails closed after its own Confluence Save
 * failed after dispatch; #2127 — a Save recovered as applied ends the
 * document lineage; #2132 — it also fails closed once the Save's owner stops
 * renewing its dispatch lease.
 *
 * Real PostgreSQL, Redis, gateway and commit route. Confluence is a loopback
 * HTTP server (`confluence-http-fixture.test-helpers.ts`): the real
 * `ConfluenceClient` sends its requests there, and each test decides how
 * Confluence answers after the fixture has seen the request. A second
 * `createCollabRuntime` stands for another backend process: it gets its own
 * unknown-commit latches, so it does not see the process-local set of the
 * runtime that ran the Save. The #2132 owner-process cases run the Save's
 * owner as a real child process, which the test kills or cuts off from
 * PostgreSQL through `startPostgresWireProxy`.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import pg, { type PoolClient } from 'pg';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import type { WebSocket as NodeWs } from 'ws';
import { WebsocketProvider } from 'y-websocket';

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => {
    const err = new Error('getaddrinfo ENOTFOUND (mocked)') as NodeJS.ErrnoException;
    err.code = 'ENOTFOUND';
    throw err;
  }),
}));

import {
  insertTestRuntime,
  isDbAvailable,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
  waitForDatabaseCondition,
} from '../../test-db-helper.js';
import { isRedisAvailable } from '../../test-redis-helper.js';
import { startPostgresWireProxy } from '../../test-pg-wire-fault.js';
import { closePool, getPool, query } from '../../core/db/postgres.js';
import { PAGE_HIERARCHY_LOCK_ID, PAGE_LIFECYCLE_LOCK_KEY } from '../../core/db/advisory-locks.js';
import { buildApp } from '../../app.js';
import { generateAccessToken } from '../../core/plugins/auth.js';
import { logger } from '../../core/utils/logger.js';
import { COLLAB_WS_PROTOCOL } from '@compendiq/contracts';
import { refreshCollabFlag } from '../../core/services/collab-flag.js';
import { confluenceToHtml } from '../../core/services/content-converter.js';
import { materializeDrawioPreviews } from '../../core/services/drawio-previews.js';
import { describeCollabCommit } from '../../domains/confluence/services/collab-commit-intent-reconciler.js';
import {
  _resetCollabRoomsForTest,
  collabDocChannel,
  createCollabRuntime,
  getDefaultCollabRuntime,
  type CollabDocEpochDeclaration,
  type CollabRuntime,
  type CollabSocket,
} from '../../core/services/collab-room-service.js';
import { getRedisClient } from '../../core/services/redis-cache.js';
import * as persist from '../../core/services/collab-persistence.js';
import { yDocToHtml } from '../../core/services/collab-schema.js';
import { encryptPat } from '../../core/utils/crypto.js';
import { setRateLimit } from '../../domains/confluence/services/confluence-rate-limiter.js';
import { ConfluenceHttpFixture, type ConfluenceFixtureGate } from './confluence-http-fixture.test-helpers.js';
import {
  _resetCollabCommitUnknownForTest,
  collabCommitUnknownKey,
  declareCollabCommitUnknown,
  lockPageLifecycle,
  pageWriteIntentHoldsDrain,
  processCollabCommitLatches,
  readCollabCommitState,
  reconcilePageWriteIntent,
  reservePageWriteIntent,
  runPageWriteIntentEffect,
  withPageLifecycleRead,
  withPageWriteTransaction,
  type CollabCommitLatches,
} from '../../core/services/page-write-admission.js';

const canRun = await isDbAvailable() && await isRedisAvailable();

const MESSAGE_SYNC = 0;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;
const MESSAGE_CONTROL = 4;
const EMPTY_DOCUMENT_STATE = Buffer.from(Y.encodeSnapshot(Y.emptySnapshot)).toString('base64');
const MEDIA_BODY = '<p>image</p><img src="/api/attachments/local-src/pasted.png">';
const UNKNOWN_CLOSE = { code: 1001, reason: 'commit_unknown' };
const CONFLUENCE_PAT = 'test-pat-2035';

type Control = { type: string; [key: string]: unknown };
type CloseInfo = { code: number; reason: string };
type Account = { token: string; userId: string };

let app: FastifyInstance;
let baseWs: string;
let confluence: ConfluenceHttpFixture;

function entropy(): string {
  return Math.random().toString(36).slice(2, 10);
}

async function createUser(username: string, role: 'user' | 'admin' = 'user'): Promise<Account> {
  const created = await query<{ id: string }>(
    `INSERT INTO users (username, password_hash, role) VALUES ($1, 'fakehash', $2) RETURNING id`,
    [username, role],
  );
  const userId = created.rows[0]!.id;
  await query('INSERT INTO user_settings (user_id) VALUES ($1)', [userId]);
  return { userId, token: await generateAccessToken({ sub: userId, username, role }) };
}

async function grantSpaceRead(userId: string, spaceKey: string): Promise<void> {
  await query(
    `INSERT INTO roles (name, display_name, is_system, permissions)
     VALUES ('collab_test_reader', 'Collab Test Reader', FALSE, ARRAY['read'])
     ON CONFLICT (name) DO NOTHING`,
  );
  await query(
    `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id)
     SELECT $1, 'user', $2, id FROM roles WHERE name = 'collab_test_reader'
     ON CONFLICT DO NOTHING`,
    [spaceKey, userId],
  );
}

async function lifecycleRevision(pageId: number): Promise<string> {
  const state = await query<{ lifecycle_revision: string }>(
    'SELECT lifecycle_revision::text FROM pages WHERE id = $1', [pageId],
  );
  return state.rows[0]!.lifecycle_revision;
}

/** The pasted image a media Save uploads; `ATTACHMENTS_DIR` is restored after the test. */
async function pastedImageRoot(): Promise<void> {
  const root = await fs.promises.mkdtemp(path.join(tmpdir(), 'collab-unknown-media-'));
  await fs.promises.mkdir(path.join(root, 'local-src'), { recursive: true });
  await fs.promises.writeFile(path.join(root, 'local-src', 'pasted.png'), Buffer.from('planned pasted image bytes'));
  vi.stubEnv('ATTACHMENTS_DIR', root);
  onTestFinished(() => fs.promises.rm(root, { recursive: true, force: true }));
}

interface Seed {
  saver: Account;
  coEditor: Account;
  pageId: number;
  confluenceId: string;
  spaceKey: string;
  revision: string;
}

async function seedPage(options: { media?: boolean } = {}): Promise<Seed> {
  if (options.media) await pastedImageRoot();
  const saver = await createUser(`cu_saver_${entropy()}`);
  const coEditor = await createUser(`cu_peer_${entropy()}`);
  const spaceKey = `CU${entropy().slice(0, 6).toUpperCase()}`;
  const confluenceId = `cf-cu-${entropy()}`;
  await query('INSERT INTO spaces (space_key, space_name) VALUES ($1, $1)', [spaceKey]);
  const body = options.media ? MEDIA_BODY : '<p>commit-unknown-seed</p>';
  const page = await query<{ id: number }>(
    `INSERT INTO pages (
        confluence_id, space_key, title, body_storage, body_html, body_text,
        version, source, visibility, last_synced, inherit_perms
     ) VALUES ($1, $2, 'Conf page', $3, $3, 'x', 4, 'confluence', 'shared', NOW(), TRUE)
     RETURNING id`,
    [confluenceId, spaceKey, body],
  );
  const pageId = page.rows[0]!.id;
  // What Confluence holds: the version the local row was synced from.
  confluence.addPage({ id: confluenceId, title: 'Conf page', version: 4, storage: body });
  await grantSpaceRead(saver.userId, spaceKey);
  await grantSpaceRead(coEditor.userId, spaceKey);
  await query(
    'UPDATE user_settings SET confluence_url = $2, confluence_pat = $3 WHERE user_id = $1',
    [saver.userId, confluence.url, encryptPat(CONFLUENCE_PAT)],
  );
  await query(
    `INSERT INTO admin_settings (setting_key, setting_value, updated_at)
     VALUES ('collab_editing_enabled', '1', NOW())
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = '1', updated_at = NOW()`,
  );
  await refreshCollabFlag();
  return { saver, coEditor, pageId, confluenceId, spaceKey, revision: await lifecycleRevision(pageId) };
}

function decodeControl(frame: Uint8Array): Control | null {
  try {
    const decoder = decoding.createDecoder(frame);
    if (decoding.readVarUint(decoder) !== MESSAGE_CONTROL) return null;
    return JSON.parse(decoding.readVarString(decoder)) as Control;
  } catch {
    return null;
  }
}

function encodeSyncStep1(doc: Y.Doc): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_SYNC);
  syncProtocol.writeSyncStep1(encoder, doc);
  return encoding.toUint8Array(encoder);
}

/** A paragraph typed into `doc`, as the update frame its client sends. */
function typedFrame(doc: Y.Doc, text: string): Uint8Array {
  const before = Y.encodeStateVector(doc);
  doc.transact(() => {
    const paragraph = new Y.XmlElement('paragraph');
    const content = new Y.XmlText();
    content.insert(0, text);
    paragraph.insert(0, [content]);
    doc.getXmlFragment('default').push([paragraph]);
  });
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_SYNC);
  encoding.writeVarUint(encoder, SYNC_UPDATE);
  encoding.writeVarUint8Array(encoder, Y.encodeStateAsUpdate(doc, before));
  return encoding.toUint8Array(encoder);
}

/** A browser tab on a real WebSocket through the gateway. */
interface Tab {
  ws: WebSocket;
  doc: Y.Doc;
  controls: Control[];
  closeInfo: CloseInfo | null;
  closed: Promise<CloseInfo>;
  /** The first of `writable_admission`, `commit_unknown` or a close. */
  outcome: Promise<'writable' | 'commit_unknown' | 'closed'>;
  synced: Promise<void>;
}

type TabOptions = {
  onControl?: (control: Control, tab: Tab) => void;
  /** Frames sent as soon as the socket opens, before the join completes. */
  preLive?: (tab: Tab) => Uint8Array[];
};

function openTab(pageId: number, token: string, revision: string, options: TabOptions = {}): Tab {
  const ws = new WebSocket(
    `${baseWs}/api/collab/${pageId}?expectedLifecycleRevision=${encodeURIComponent(revision)}`,
    [COLLAB_WS_PROTOCOL, token],
  );
  ws.binaryType = 'arraybuffer';
  const closed = Promise.withResolvers<CloseInfo>();
  const outcome = Promise.withResolvers<'writable' | 'commit_unknown' | 'closed'>();
  const synced = Promise.withResolvers<void>();
  const tab: Tab = {
    ws,
    doc: new Y.Doc(),
    controls: [],
    closeInfo: null,
    closed: closed.promise,
    outcome: outcome.promise,
    synced: synced.promise,
  };
  ws.addEventListener('open', () => {
    for (const frame of options.preLive?.(tab) ?? []) ws.send(frame);
  });
  ws.addEventListener('message', (event) => {
    if (!(event.data instanceof ArrayBuffer)) return;
    const frame = new Uint8Array(event.data);
    const control = decodeControl(frame);
    if (control) {
      tab.controls.push(control);
      if (control.type === 'writable_admission') outcome.resolve('writable');
      if (control.type === 'commit_unknown') outcome.resolve('commit_unknown');
      options.onControl?.(control, tab);
      return;
    }
    if (frame[0] !== MESSAGE_SYNC) return;
    const decoder = decoding.createDecoder(frame);
    decoding.readVarUint(decoder);
    syncProtocol.readSyncMessage(decoder, encoding.createEncoder(), tab.doc, 'server');
    if (frame[1] === SYNC_STEP2) synced.resolve();
  });
  ws.addEventListener('close', (event) => {
    tab.closeInfo = { code: event.code, reason: String(event.reason ?? '') };
    closed.resolve(tab.closeInfo);
    outcome.resolve('closed');
    synced.resolve();
  });
  onTestFinished(() => {
    ws.close();
    tab.doc.destroy();
  });
  return tab;
}

async function joinTab(
  pageId: number,
  token: string,
  options: TabOptions = {},
): Promise<{ tab: Tab; outcome: 'writable' | 'commit_unknown' | 'closed' }> {
  const tab = openTab(pageId, token, await lifecycleRevision(pageId), options);
  const outcome = await tab.outcome;
  if (outcome !== 'closed') {
    tab.ws.send(encodeSyncStep1(tab.doc));
    await tab.synced;
  }
  return { tab, outcome };
}

async function joinWritable(pageId: number, token: string, options: TabOptions = {}): Promise<Tab> {
  const { tab, outcome } = await joinTab(pageId, token, options);
  expect(outcome).toBe('writable');
  return tab;
}

function controlTypes(tab: Tab): string[] {
  return tab.controls.map((control) => control.type);
}

async function tabSees(tab: Tab, text: string): Promise<boolean> {
  try {
    await vi.waitFor(() => {
      if (!yDocToHtml(tab.doc).includes(text)) throw new Error('the edit has not arrived');
    }, { timeout: 8_000 });
    return true;
  } catch {
    return false;
  }
}

/** A socket attached straight to a runtime. Its `close` keeps it attached, as a slow close handshake does. */
interface FakeSocket {
  id: string;
  ws: NodeWs;
  controls: () => string[];
  /** The first close the server asked for. */
  closed: () => CloseInfo | null;
  /** Every close the server asked for, in order. */
  closes: () => CloseInfo[];
}

function fakeSocket(id: string, onClose?: (info: CloseInfo) => void): FakeSocket {
  const frames: Uint8Array[] = [];
  const closes: CloseInfo[] = [];
  const ws = {
    readyState: 1,
    send(data: Uint8Array) { frames.push(new Uint8Array(data)); },
    close(code?: number, reason?: string) {
      const info = { code: code ?? 1005, reason: String(reason ?? '') };
      closes.push(info);
      if (closes.length === 1) onClose?.(info);
    },
  };
  return {
    id,
    ws: ws as unknown as NodeWs,
    controls: () => frames.flatMap((frame) => {
      const control = decodeControl(frame);
      return control ? [control.type] : [];
    }),
    closed: () => closes[0] ?? null,
    closes: () => [...closes],
  };
}

async function attachFake(
  runtime: CollabRuntime,
  seed: Seed,
  id: string,
  options: {
    userId?: string;
    writable?: boolean;
    declaration?: CollabDocEpochDeclaration;
    onClose?: (info: CloseInfo) => void;
  } = {},
): Promise<{ socket: FakeSocket; attached: CollabSocket }> {
  const socket = fakeSocket(id, options.onClose);
  const attached = await runtime.attachSocket(seed.pageId, {
    id,
    ws: socket.ws,
    userId: options.userId ?? seed.coEditor.userId,
    writable: options.writable ?? true,
    expectedLifecycleRevision: await lifecycleRevision(seed.pageId),
    ...(options.declaration ? { expectedDocEpoch: options.declaration } : {}),
  });
  return { socket, attached };
}

/** Another backend process: it never sees the process-local set of the runtime that ran the Save. */
function anotherProcess(
  sharedLatch: CollabCommitLatches['sharedLatchNames'] = processCollabCommitLatches.sharedLatchNames,
): CollabCommitLatches {
  return { locallyUnknown: () => false, sharedLatchNames: sharedLatch };
}

async function otherRuntime(podId: string, latches: CollabCommitLatches = anotherProcess()): Promise<CollabRuntime> {
  const runtime = await createCollabRuntime(getRedisClient()!, podId, { commitLatches: latches });
  onTestFinished(() => runtime.close());
  return runtime;
}

function defaultRuntime(): CollabRuntime {
  const runtime = getDefaultCollabRuntime();
  if (!runtime) throw new Error('collab runtime is not initialised');
  return runtime;
}

function roomHtml(runtime: CollabRuntime, pageId: number): string {
  const room = runtime.getRoom(pageId);
  return room ? yDocToHtml(room.doc) : '';
}

/** The saver loses access to the page's space, as an administrator's change would do mid-Save. */
async function revokeSaverAccess(seed: Seed): Promise<void> {
  await query(
    `DELETE FROM space_role_assignments
      WHERE space_key = $1 AND principal_type = 'user' AND principal_id = $2`,
    [seed.spaceKey, seed.saver.userId],
  );
}

/** Someone else saved the page in Confluence: its version is no longer the one this Save builds on. */
function someoneElseSaved(seed: Seed, version = 9): void {
  confluence.page(seed.confluenceId).version = version;
}

/** The page update the backend really sent: the request Confluence read before answering. */
function expectPageUpdateSent(seed: Seed): void {
  const updates = confluence.sent('update');
  expect(updates).toHaveLength(1);
  expect(updates[0]).toMatchObject({
    method: 'PUT',
    path: `/rest/api/content/${seed.confluenceId}`,
    authorization: `Bearer ${CONFLUENCE_PAT}`,
    json: {
      type: 'page',
      title: 'Saved title',
      version: { number: 5 },
      body: { storage: { representation: 'storage' } },
    },
  });
}

function expectUploadSent(seed: Seed): void {
  const uploads = confluence.sent('upload');
  expect(uploads).toHaveLength(1);
  expect(uploads[0]).toMatchObject({
    method: 'POST',
    path: `/rest/api/content/${seed.confluenceId}/child/attachment`,
    authorization: `Bearer ${CONFLUENCE_PAT}`,
    filename: 'pasted.png',
  });
}

function save(seed: Seed, token = seed.saver.token) {
  return app.inject({
    method: 'POST',
    url: `/api/pages/${seed.pageId}/collab/commit`,
    headers: { authorization: `Bearer ${token}` },
    payload: {
      title: 'Saved title',
      expectedLifecycleRevision: seed.revision,
      expectedDocumentState: EMPTY_DOCUMENT_STATE,
    },
  });
}

async function commitIntents(pageId: number) {
  const result = await query<{
    id: string;
    kind: string;
    status: string;
    started: boolean;
    marked: boolean;
    terminal: unknown;
  }>(
    `SELECT id, kind, status,
            remote_effect_started_at IS NOT NULL AS started,
            remote_effect_failed_at IS NOT NULL AS marked,
            remote_terminal_result AS terminal
       FROM page_write_intents
      WHERE page_ids = ARRAY[$1]::integer[]
      ORDER BY created_at, id`,
    [pageId],
  );
  return result.rows;
}

async function pendingIntentId(pageId: number): Promise<string> {
  const pending = (await commitIntents(pageId)).filter((intent) => intent.status === 'pending');
  expect(pending).toHaveLength(1);
  return pending[0]!.id;
}

function durableState(pageId: number) {
  return withPageLifecycleRead(pageId, (client) => readCollabCommitState(client, pageId));
}

async function admissionRows(pageId: number) {
  const result = await query<{ id: string; purpose: string; released: boolean }>(
    `SELECT id::text, purpose, released_at IS NOT NULL AS released
       FROM page_runtime_admissions WHERE page_id = $1 ORDER BY id`,
    [pageId],
  );
  return result.rows;
}

function activeMembers(pageId: number): Promise<string[]> {
  return getRedisClient()!.sMembers(`collab:active:${pageId}`);
}

function readonlyDrops(info: { mock: { calls: unknown[][] } }): number {
  return info.mock.calls.filter((call) => call[1] === 'collab.readonly_drop').length;
}

function expectUnknownThenCompatibilityCue(types: string[]): void {
  const unknown = types.indexOf('commit_unknown');
  expect(unknown, types.join(',')).toBeGreaterThanOrEqual(0);
  // `permission_loss` follows for a client that predates the new control.
  expect(types.indexOf('permission_loss', unknown), types.join(',')).toBe(unknown + 1);
}

/**
 * Watch what this process publishes through a command deadline: the
 * `commit_unknown` cue (#2035) and the retire hint (#2127). Each matching
 * publish is counted; with `drop` the bus loses it. Every other message is
 * delivered.
 */
function watchDeadlinePublishes(
  match: 'cue' | 'hint',
  options: { drop?: boolean } = {},
): { attempts: () => number } {
  const redis = getRedisClient()!;
  const withAbortSignal = redis.withAbortSignal.bind(redis);
  const needle = match === 'cue' ? '"kind":"commit_unknown"' : '"hint":true';
  let attempts = 0;
  vi.spyOn(redis, 'withAbortSignal').mockImplementation(((signal: AbortSignal) => {
    const client = withAbortSignal(signal);
    const publish = client.publish.bind(client);
    client.publish = ((channel: string, message: string) => {
      if (!message.includes(needle)) return publish(channel, message);
      attempts += 1;
      return options.drop ? Promise.resolve(0) : publish(channel, message);
    }) as typeof client.publish;
    return client;
  }) as typeof redis.withAbortSignal);
  return { attempts: () => attempts };
}

/** The `commit_unknown` cues this process publishes; with `drop` the bus loses every one of them. */
function watchCommitUnknownCues(options: { drop: boolean }): { published: () => number } {
  return { published: watchDeadlinePublishes('cue', options).attempts };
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
 * Deliver a cue and return once its lifecycle-locked check has run: the check
 * queues behind a lock this helper holds, so a later locked read follows it.
 */
async function deliverCue(runtime: CollabRuntime, pageId: number, intentId: string): Promise<void> {
  const lock = await holdLifecycleLock(pageId);
  runtime.announceCommitUnknown(pageId, intentId);
  expect(await lock.waiters(1)).toBe(true);
  await lock.release();
  await withPageLifecycleRead(pageId, async () => undefined);
}

/** Hold the intent row so the marker cannot be recorded; fences only read that row. */
async function blockMarker(intentId: string): Promise<() => Promise<void>> {
  const holder = await getPool().connect();
  await holder.query('BEGIN');
  await holder.query('SELECT 1 FROM page_write_intents WHERE id = $1 FOR UPDATE', [intentId]);
  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  };
  onTestFinished(release);
  return release;
}

async function settleBySql(intentId: string, status: string): Promise<void> {
  await query(
    `UPDATE page_write_intents
        SET status = $2, settled_at = NOW(), settlement_reason = 'test settlement', settlement_proof = '{}'::jsonb
      WHERE id = $1`,
    [intentId, status],
  );
}

/** A plain Save whose page update Confluence read and whose answer was lost: pending, marked, the saver demoted. */
async function failedPlainSave(): Promise<{ seed: Seed; intentId: string; published: { title: string; storage: string } }> {
  const seed = await seedPage();
  const a = await joinWritable(seed.pageId, seed.saver.token);
  // Confluence reads the page update and drops the connection: the response is lost.
  confluence.handlers.update = () => 'reset';
  expect((await save(seed)).statusCode).toBe(500);
  expectPageUpdateSent(seed);
  const published = { title: 'Saved title', storage: sentStorage() };
  confluence.handlers = {};
  expect(await a.closed).toEqual(UNKNOWN_CLOSE);
  const intentId = await pendingIntentId(seed.pageId);
  const gated = await joinTab(seed.pageId, seed.coEditor.token);
  expect(gated.outcome).toBe('commit_unknown');
  return { seed, intentId, published };
}

/** The sentence a Save publishes in the #2127 cases; the old lineage's document never holds it. */
const PUBLISHED_SENTINEL = 'PUBLISHED_BY_SAVE';

async function bodyHtml(pageId: number): Promise<string> {
  const page = await query<{ body_html: string }>('SELECT body_html FROM pages WHERE id = $1', [pageId]);
  return page.rows[0]!.body_html;
}

/** The page's persisted collaborative document, as HTML, with its epoch and bytes; null without a row. */
async function persistedDoc(pageId: number): Promise<{ html: string; docEpoch: string; docState: Buffer } | null> {
  const row = (await query<{ doc_state: Buffer; doc_epoch: string }>(
    'SELECT doc_state, doc_epoch::text FROM page_collaborative_docs WHERE page_id = $1',
    [pageId],
  )).rows[0];
  if (!row) return null;
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, new Uint8Array(row.doc_state));
    return { html: yDocToHtml(doc), docEpoch: row.doc_epoch, docState: row.doc_state };
  } finally {
    doc.destroy();
  }
}

async function admissionReleased(admissionId: string): Promise<boolean> {
  const row = await query<{ released: boolean }>(
    'SELECT released_at IS NOT NULL AS released FROM page_runtime_admissions WHERE id = $1',
    [admissionId],
  );
  return row.rows[0]?.released === true;
}

/** The storage of the page update this Save sent. */
function sentStorage(): string {
  const update: unknown = confluence.sent('update')[0]?.json;
  const body = typeof update === 'object' && update !== null && 'body' in update ? update.body : null;
  const storage = typeof body === 'object' && body !== null && 'storage' in body ? body.storage : null;
  const value = typeof storage === 'object' && storage !== null && 'value' in storage ? storage.value : null;
  if (typeof value !== 'string') throw new Error('No page update with a storage body was sent');
  return value;
}

/** What an applied recovery publishes for `storage`: the reconciler's own conversion. */
async function publishedHtml(seed: Seed, storage: string): Promise<string> {
  return (await materializeDrawioPreviews(
    confluenceToHtml(storage, seed.confluenceId, seed.spaceKey),
    seed.confluenceId,
  )).html;
}

/** The pod that ran the Save was terminated and fenced; another pod reconciles. */
async function fenceSavingRuntime(intentId: string): Promise<void> {
  const terminated = await insertTestRuntime({ fenced: true });
  await query('UPDATE page_write_intents SET runtime_id = $2 WHERE id = $1', [intentId, terminated]);
}

/**
 * The pod that ran the Save also hosted the page's room, and it is gone: no
 * room of the page is left in memory, and the verified-termination fence of
 * its runtime released the room's admissions, as `fencePageWriterRuntime`
 * does. Another pod reconciles.
 */
async function savingProcessGone(pageId: number, intentId: string): Promise<void> {
  await _resetCollabRoomsForTest();
  const terminated = await insertTestRuntime({ fenced: true });
  await query('UPDATE page_write_intents SET runtime_id = $2 WHERE id = $1', [intentId, terminated]);
  await query(
    `UPDATE page_runtime_admissions
        SET runtime_id = $2, released_at = NOW(), release_kind = 'runtime_fenced'
      WHERE page_id = $1 AND released_at IS NULL`,
    [pageId, terminated],
  );
}

function reconcileSave(intentId: string, admin: Account) {
  return app.inject({
    method: 'POST',
    url: `/api/admin/page-write-recovery/intents/${intentId}/reconcile`,
    headers: { authorization: `Bearer ${admin.token}` },
    payload: { reason: 'Settle the collaborative Save whose outcome was unknown' },
  });
}

/**
 * Every insert and update of a collaborative row fails until released, so a
 * room's timed persist cannot record what a tab typed. Lets a case type the
 * sentence a Save publishes without racing the 2 s persist.
 */
async function holdPersists(): Promise<() => Promise<void>> {
  await query(`ALTER TABLE page_collaborative_docs
    ADD CONSTRAINT collab_test_hold_persists CHECK (FALSE) NOT VALID`);
  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    await query('ALTER TABLE page_collaborative_docs DROP CONSTRAINT IF EXISTS collab_test_hold_persists');
  };
  onTestFinished(release);
  return release;
}

/** The bus loses every `sync` message of `pageId` until `restore`. */
function loseSyncMessages(pageId: number): { lost: () => number; restore: () => void } {
  const redis = getRedisClient()!;
  const publish = redis.publish.bind(redis);
  let lost = 0;
  const spy = vi.spyOn(redis, 'publish').mockImplementation(((channel: string, message: string) => {
    if (channel === collabDocChannel(pageId) && message.includes('"kind":"sync"')) {
      lost += 1;
      return Promise.resolve(0);
    }
    return publish(channel, message);
  }) as typeof redis.publish);
  return { lost: () => lost, restore: () => spy.mockRestore() };
}

/**
 * REPEATABLE READ becomes the database's default for new sessions until the
 * test ends, with the mechanism of `body-text-backfill.integration.test.ts`.
 */
async function repeatableReadDefault(): Promise<void> {
  const database = (await query<{ db: string }>('SELECT current_database() AS db')).rows[0]!.db;
  await query(`ALTER DATABASE "${database}" SET default_transaction_isolation TO 'repeatable read'`);
  onTestFinished(async () => {
    await query(`ALTER DATABASE "${database}" RESET default_transaction_isolation`);
    await closePool();
  });
  await closePool();
  expect((await query<{ transaction_isolation: string }>('SHOW transaction_isolation')).rows[0]!.transaction_isolation)
    .toBe('repeatable read');
}

/**
 * The query gate of `pages-collab.test.ts` (`interceptJoin`), bound to one
 * operation: the first page lifecycle lock statement for `pageId` that the
 * operation sends from its own asynchronous context waits until `resume`.
 * With `afterClaimCommit` the gate arms only once that operation's recovery
 * claim committed, so it holds the verification. The statements before it,
 * among them the runtime-row read, have run: under a stricter default
 * isolation the transaction's snapshot is already taken.
 */
function pauseLifecycleLock(pageId: number, options: { afterClaimCommit?: boolean } = {}): {
  run: <T>(operation: () => Promise<T>) => Promise<T>;
  reached: Promise<void>;
  resume: () => void;
} {
  const context = new AsyncLocalStorage<true>();
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const claimClients = new Set<pg.Client>();
  let armed = options.afterClaimCommit !== true;
  let paused = false;
  const sendQuery = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
    const [text, values] = args;
    if (!context.getStore() || typeof text !== 'string') return sendQuery.apply(this, args);
    if (text.includes('WITH recovery_attempt(value)')) claimClients.add(this);
    if (text === 'COMMIT' && claimClients.delete(this)) {
      const sent = sendQuery.apply(this, args) as Promise<unknown>;
      void sent.then(() => { armed = true; }, () => undefined);
      return sent;
    }
    if (
      armed && !paused && text === 'SELECT pg_advisory_xact_lock($1, $2)' && Array.isArray(values)
      && values[0] === PAGE_LIFECYCLE_LOCK_KEY && values[1] === pageId
    ) {
      paused = true;
      reached.resolve();
      return resume.promise.then(() => sendQuery.apply(this, args));
    }
    return sendQuery.apply(this, args);
  } as never);
  onTestFinished(() => resume.resolve());
  return {
    run: (operation) => context.run(true, operation),
    reached: reached.promise,
    resume: () => resume.resolve(),
  };
}

/** The storage a Save of `PUBLISHED_SENTINEL` publishes. */
const PUBLISHED_STORAGE = `<p>${PUBLISHED_SENTINEL}</p>`;

/** The durable effect of a collaborative Save of this page that publishes `PUBLISHED_STORAGE`. */
function publishedCollabCommit(seed: Seed) {
  return describeCollabCommit({
    actorId: seed.saver.userId,
    pageId: seed.pageId,
    confluenceId: seed.confluenceId,
    title: 'Saved title',
    bodyStorage: PUBLISHED_STORAGE,
    expectedRemoteVersion: 4,
    expectedLocalVersion: 4,
    expectedLifecycleRevision: seed.revision,
  });
}

/** The receipt of a Confluence page update that accepted the Save as version 5. */
function acceptedReceipt(seed: Seed): Record<string, unknown> {
  return { accepted: true, confluenceId: seed.confluenceId, expectedVersion: 5 };
}

/** Confluence holds the version this Save published. */
function confluenceAppliedTheSave(seed: Seed): void {
  Object.assign(confluence.page(seed.confluenceId), { version: 5, title: 'Saved title', storage: PUBLISHED_STORAGE });
}

/**
 * J17's permitted case with no room (#2127): Confluence accepted this page's
 * collaborative Save and its receipt is recorded, while the local
 * publication never ran and no loss was recorded. No collaborative row
 * exists. The published body carries `PUBLISHED_SENTINEL`.
 */
async function dispatchedSaveWithReceipt(seed: Seed): Promise<string> {
  const intent = await reservePageWriteIntent({
    pageIds: [seed.pageId],
    kind: 'collab.commit.confluence',
    actorId: seed.saver.userId,
    effect: publishedCollabCommit(seed).effect,
  });
  await runPageWriteIntentEffect(
    intent,
    { kind: 'remote', completesRemoteWork: true, terminalResult: () => acceptedReceipt(seed) },
    async () => { confluenceAppliedTheSave(seed); },
  );
  return intent.id;
}

/*
 * #2132 — the dispatch lease. B8's values for these tests: T = 5 s, R = 500
 * ms, D = 250 ms, a margin of T − (R + D) for the event loop. Every wait is a
 * database barrier or an observed event under a generous budget.
 */
const LEASE_TTL_MS = 5_000;
const LEASE_RENEW_DEADLINE_MS = 250;
const SHORT_LEASE_ENV = {
  COLLAB_COMMIT_LEASE_TTL_MS: String(LEASE_TTL_MS),
  COLLAB_COMMIT_LEASE_RENEW_MS: '500',
  COLLAB_COMMIT_LEASE_RENEW_DEADLINE_MS: String(LEASE_RENEW_DEADLINE_MS),
};

function shortLease(): void {
  for (const [name, value] of Object.entries(SHORT_LEASE_ENV)) vi.stubEnv(name, value);
}

/** The PostgreSQL clock, to the microsecond. */
async function databaseNow(): Promise<string> {
  return (await query<{ now: string }>('SELECT clock_timestamp()::text AS now')).rows[0]!.now;
}

/**
 * `waitForDatabaseCondition` with its 25 ms probe, for barriers further out
 * than its 10 s: the probe polls the database, whose clock the barrier is on.
 */
async function waitForDatabaseConditionWithin(budgetMs: number, condition: () => Promise<boolean>): Promise<boolean> {
  const giveUpAt = performance.now() + budgetMs;
  do {
    if (await condition()) return true;
    await delay(25);
  } while (performance.now() < giveUpAt);
  return false;
}

/** Database barrier: the PostgreSQL clock is past `at` + `afterMs`. Budget: that interval plus 30 s. */
async function databaseClockPassed(at: string, afterMs: number): Promise<void> {
  const passed = await waitForDatabaseConditionWithin(afterMs + 30_000, async () => (await query<{ passed: boolean }>(
    `SELECT clock_timestamp() > $1::timestamptz + $2::integer * interval '1 millisecond' AS passed`,
    [at, afterMs],
  )).rows[0]!.passed);
  expect(passed).toBe(true);
}

/** The intent row as the lease sees it; timestamps as PostgreSQL text. */
async function leaseRow(intentId: string) {
  const row = await query<{
    status: string;
    marked: boolean;
    terminal: boolean;
    lease: string | null;
    lost: string | null;
  }>(
    `SELECT status, remote_effect_failed_at IS NOT NULL AS marked, remote_terminal_result IS NOT NULL AS terminal,
            remote_effect_lease_expires_at::text AS lease, remote_effect_lease_lost_at::text AS lost
       FROM page_write_intents WHERE id = $1`,
    [intentId],
  );
  return row.rows[0]!;
}

/** The bound (B2.3): the loss came at or after the lease E it ended, and E ≤ `t` + T. */
async function expectLossWithinBound(intentId: string, t: string): Promise<void> {
  const bound = await query<{ lost_after_lease: boolean | null; lease_within_bound: boolean | null }>(
    `SELECT remote_effect_lease_lost_at >= remote_effect_lease_expires_at AS lost_after_lease,
            remote_effect_lease_expires_at <= $2::timestamptz + $3::integer * interval '1 millisecond'
              AS lease_within_bound
       FROM page_write_intents WHERE id = $1`,
    [intentId, t, LEASE_TTL_MS],
  );
  expect(bound.rows[0]).toEqual({ lost_after_lease: true, lease_within_bound: true });
}

function logged(spy: { mock: { calls: unknown[][] } }, message: string): number {
  return spy.mock.calls.filter((call) => call[1] === message).length;
}

/** Wait until `tab`'s frame was either refused (a close) or applied (its text in the room). */
async function frameDecided(tab: Tab, runtime: CollabRuntime, pageId: number, text: string): Promise<void> {
  await vi.waitFor(() => {
    if (tab.closeInfo === null && !roomHtml(runtime, pageId).includes(text)) throw new Error('the frame is undecided');
  }, { timeout: 10_000 });
}

/** The owner's marker statement. */
const MARKER_STATEMENT = 'SET remote_effect_failed_at = NOW()';
/** The owner's renewal statement (#2132). */
const RENEWAL_STATEMENT = 'SET remote_effect_lease_expires_at = clock_timestamp()';

/**
 * Until `lift`, every statement of this process that contains `statement`
 * fails before it reaches PostgreSQL. Unlike `blockMarker`, which holds the
 * intent row, the row stays free for everybody else.
 */
function rejectStatements(statement: string): { rejected: () => number; lift: () => void } {
  let rejected = 0;
  let lifted = false;
  const sendQuery = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
    const [text] = args;
    if (!lifted && typeof text === 'string' && text.includes(statement)) {
      rejected += 1;
      return Promise.reject(new Error('The test rejected this statement'));
    }
    return sendQuery.apply(this, args);
  } as never);
  return { rejected: () => rejected, lift: () => { lifted = true; } };
}

type LeaseSample = { leaseMs: number; clockMs: number };

/**
 * B8's continuity sampler: one statement reads the lease and
 * `clock_timestamp()` every `everyMs`. The period is the sampling cadence of
 * the design, not a wait for anything.
 */
function sampleLease(intentId: string, everyMs: number): { stop: () => Promise<LeaseSample[]> } {
  const samples: LeaseSample[] = [];
  let running = true;
  const sampling = (async () => {
    while (running) {
      const row = (await query<{ lease_ms: number | null; clock_ms: number }>(
        `SELECT (extract(epoch FROM remote_effect_lease_expires_at) * 1000)::float8 AS lease_ms,
                (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS clock_ms
           FROM page_write_intents WHERE id = $1`,
        [intentId],
      )).rows[0];
      if (row?.lease_ms != null) samples.push({ leaseMs: row.lease_ms, clockMs: row.clock_ms });
      await delay(everyMs);
    }
  })();
  return {
    stop: async () => {
      running = false;
      await sampling;
      return samples;
    },
  };
}

/**
 * Continuity on the database clock: every sample is live, and for
 * consecutive distinct values vₖ < vₖ₊₁ the write behind vₖ₊₁ ran before vₖ
 * expired (vₖ₊₁ − T < vₖ). Returns the number of distinct values.
 */
function expectLeaseContinuity(samples: LeaseSample[]): number {
  expect(samples.length).toBeGreaterThan(0);
  const values: number[] = [];
  for (const sample of samples) {
    expect(sample.leaseMs).toBeGreaterThan(sample.clockMs);
    if (values.at(-1) !== sample.leaseMs) values.push(sample.leaseMs);
  }
  for (let index = 1; index < values.length; index += 1) {
    expect(values[index]!).toBeGreaterThan(values[index - 1]!);
    expect(values[index]! - LEASE_TTL_MS).toBeLessThan(values[index - 1]!);
  }
  return values.length;
}

/**
 * Hold the COMMIT of the first transaction of this process that read the
 * page's commit state and then commits (a round that ends with ROLLBACK does
 * not count). `pid` is that transaction's backend.
 */
function pauseCommitAfterStateRead(): { reached: Promise<number>; release: () => void } {
  const reached = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const readers = new Set<pg.Client>();
  let paused = false;
  const sendQuery = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
    const [text] = args;
    if (paused || typeof text !== 'string') return sendQuery.apply(this, args);
    if (text.includes('JOIN page_writer_runtimes r ON r.runtime_id = i.runtime_id') && text.includes('AS unknown')) {
      readers.add(this);
    } else if (text === 'ROLLBACK') {
      readers.delete(this);
    } else if (text === 'COMMIT' && readers.has(this)) {
      paused = true;
      const backend = sendQuery.apply(this, ['SELECT pg_backend_pid() AS pid']) as Promise<pg.QueryResult<{
        pid: number;
      }>>;
      return backend.then((result) => {
        reached.resolve(result.rows[0]!.pid);
        return release.promise;
      }).then(() => sendQuery.apply(this, args));
    }
    return sendQuery.apply(this, args);
  } as never);
  onTestFinished(() => release.resolve());
  return { reached: reached.promise, release: () => release.resolve() };
}

const OWNER_PROBE_APPLICATION = 'epic2135-probe';

type OwnerEvent = 'reserved' | 'dispatched' | 'receipt' | 'settled' | 'probe' | 'error';
type OwnerLine = { event: OwnerEvent; [key: string]: unknown };

/**
 * The Save's owner in a process of its own (B8): it registers its runtime
 * with its own deployment identity, reserves a real `collab.commit.confluence`
 * of the seeded page and runs its remote phase through
 * `runPageWriteIntentEffect`, whose operation waits for `finish`. It shows
 * durable intent state across processes only; its completion callback
 * publishes nothing.
 */
interface OwnerProcess {
  intentId: string;
  runtimeId: string;
  /** The first protocol line of this kind; at once for one already printed. */
  next: (event: OwnerEvent) => Promise<OwnerLine>;
  /** Resolves once the child logged `message`. */
  logged: (message: string) => Promise<void>;
  send: (command: 'finish' | 'complete' | 'probe') => void;
  /** SIGKILL; resolves once the process exited. */
  kill: () => Promise<void>;
}

const OWNER_SCRIPT = `
  import { createInterface } from 'node:readline';
  import pg from 'pg';
  const admission = await import(process.env.EPIC2135_ADMISSION_URL);
  const spec = JSON.parse(process.env.EPIC2135_OWNER_SPEC);
  const say = (line) => process.stdout.write(JSON.stringify({ owner: line }) + '\\n');
  const received = new Set();
  const waiting = new Map();
  const command = (name) => received.has(name)
    ? Promise.resolve()
    : new Promise((resolve) => waiting.set(name, resolve));
  createInterface({ input: process.stdin }).on('line', (line) => {
    if (line === 'probe') {
      // A fresh connection with a bounded connect deadline, named for the proxy.
      const probe = new pg.Client({
        connectionString: process.env.POSTGRES_URL,
        application_name: ${JSON.stringify(OWNER_PROBE_APPLICATION)},
        connectionTimeoutMillis: 2000,
      });
      probe.on('error', () => undefined);
      probe.connect().then(
        async () => { say({ event: 'probe', outcome: 'connected' }); await probe.end(); },
        (error) => { say({ event: 'probe', outcome: 'failed', message: String(error && error.message) }); },
      );
      return;
    }
    received.add(line);
    waiting.get(line)?.();
  });
  try {
    const runtimeId = await admission.getPageWriterRuntimeId();
    const intent = await admission.reservePageWriteIntent({
      pageIds: [spec.pageId], kind: 'collab.commit.confluence', actorId: spec.actorId, effect: spec.effect,
    });
    say({ event: 'reserved', intentId: intent.id, runtimeId });
    const finish = command('finish');
    await admission.runPageWriteIntentEffect(
      intent,
      { kind: 'remote', completesRemoteWork: true, terminalResult: () => spec.terminalResult },
      async () => { say({ event: 'dispatched' }); await finish; return null; },
    );
    say({ event: 'receipt' });
    await command('complete');
    await admission.completePageWriteIntent(intent, async () => undefined);
    say({ event: 'settled' });
  } catch (error) {
    say({ event: 'error', message: String((error && error.stack) || error) });
  }
`;

function isOwnerLine(value: unknown): value is { owner: OwnerLine } {
  return typeof value === 'object' && value !== null && 'owner' in value
    && typeof value.owner === 'object' && value.owner !== null && 'event' in value.owner;
}

function isLogLine(value: unknown): value is { msg: string } {
  return typeof value === 'object' && value !== null && 'msg' in value && typeof value.msg === 'string';
}

/**
 * Spawn the owner as in `page-writer-process-identity.test.ts`: `VITEST=true`,
 * no Redis, JSON logs, and `POSTGRES_URL` either this worker's database or a
 * proxy in front of it. `defaultLease` keeps the production lease values.
 */
async function startOwnerProcess(
  seed: Seed,
  options: { postgresUrl?: string; defaultLease?: boolean } = {},
): Promise<OwnerProcess> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.defaultLease ? {} : SHORT_LEASE_ENV),
    VITEST: 'true',
    NODE_ENV: 'production',
    LOG_LEVEL: 'debug',
    POSTGRES_URL: options.postgresUrl ?? process.env.POSTGRES_URL,
    EPIC2135_ADMISSION_URL: new URL('../../core/services/page-write-admission.ts', import.meta.url).href,
    EPIC2135_OWNER_SPEC: JSON.stringify({
      pageId: seed.pageId,
      actorId: seed.saver.userId,
      effect: publishedCollabCommit(seed).effect,
      terminalResult: acceptedReceipt(seed),
    }),
  };
  delete env.REDIS_URL;
  if (options.defaultLease) {
    for (const name of Object.keys(SHORT_LEASE_ENV)) delete env[name];
  }
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', OWNER_SCRIPT], {
    cwd: fileURLToPath(new URL('../../..', import.meta.url)),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const lines: OwnerLine[] = [];
  const messages: string[] = [];
  let diagnostics = '';
  const changed = new Set<() => void>();
  let pending = '';
  child.stdout.on('data', (chunk: Buffer) => {
    pending += chunk.toString();
    for (let newline = pending.indexOf('\n'); newline !== -1; newline = pending.indexOf('\n')) {
      const text = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      diagnostics += `${text}\n`;
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { continue; }
      if (isOwnerLine(parsed)) lines.push(parsed.owner);
      else if (isLogLine(parsed)) messages.push(parsed.msg);
      for (const notify of [...changed]) notify();
    }
  });
  child.stderr.on('data', (chunk: Buffer) => { diagnostics += chunk.toString(); });
  const until = <T>(found: () => T | undefined): Promise<T> => {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const check = (): void => {
      const value = found();
      if (value !== undefined) {
        changed.delete(check);
        resolve(value);
        return;
      }
      const failure = lines.find((line) => line.event === 'error');
      if (failure) {
        changed.delete(check);
        reject(new Error(`The owner process failed: ${String(failure.message)}`));
      }
    };
    changed.add(check);
    check();
    void exited.then(() => {
      if (!changed.has(check)) return;
      changed.delete(check);
      reject(new Error(`The owner process exited:\n${diagnostics}`));
    });
    return promise;
  };
  const next = (event: OwnerEvent) => until(() => lines.find((line) => line.event === event));
  const reserved = await next('reserved');
  return {
    intentId: String(reserved.intentId),
    runtimeId: String(reserved.runtimeId),
    next,
    logged: async (message) => { await until(() => (messages.includes(message) ? true : undefined)); },
    send: (command) => { child.stdin.write(`${command}\n`); },
    kill: async () => {
      child.kill('SIGKILL');
      await exited;
    },
  };
}

/** Pause the next join of `socketId` on `podId` at its Redis bookkeeping, the last step before the final one. */
function pauseJoinAtBookkeeping(podId: string, socketId: string) {
  const redis = getRedisClient()!;
  const sAdd = redis.sAdd.bind(redis);
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(redis, 'sAdd').mockImplementation((async (key: string, member: string) => {
    if (member === `${podId}:${socketId}`) {
      reached.resolve();
      await resume.promise;
    }
    return sAdd(key, member);
  }) as typeof redis.sAdd);
  onTestFinished(() => resume.resolve());
  return { reached: reached.promise, resume: () => resume.resolve() };
}

/**
 * The query gate of `pages-collab.test.ts`, bound to one decision: its
 * hierarchy lock request, the statement right after its runtime-row read
 * (so a stricter default isolation has already taken the transaction's
 * snapshot), waits until `resume`. Before it waits, the gate reads that
 * transaction's isolation level on the same client. `armed: false` lets the
 * statements before `arm()` pass.
 */
function pauseHierarchyLock(options: { armed?: boolean } = {}) {
  const context = new AsyncLocalStorage<true>();
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let armed = options.armed !== false;
  let paused = false;
  let isolation: string | null = null;
  const sendQuery = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
    const [text, values] = args;
    if (
      context.getStore() && armed && !paused && text === 'SELECT pg_advisory_xact_lock_shared($1)'
      && Array.isArray(values) && values[0] === PAGE_HIERARCHY_LOCK_ID
    ) {
      paused = true;
      const shown = sendQuery.apply(this, ['SHOW transaction_isolation']) as Promise<pg.QueryResult<{
        transaction_isolation: string;
      }>>;
      return shown.then((result) => {
        isolation = result.rows[0]?.transaction_isolation ?? null;
        reached.resolve();
        return resume.promise;
      }).then(() => sendQuery.apply(this, args));
    }
    return sendQuery.apply(this, args);
  } as never);
  onTestFinished(() => resume.resolve());
  return {
    run: <T>(operation: () => Promise<T>): Promise<T> => context.run(true, operation),
    arm: () => { armed = true; },
    reached: reached.promise,
    resume: () => resume.resolve(),
    isolation: () => isolation,
  };
}

beforeAll(async () => {
  if (!canRun) return;
  await setupTestDb();
  confluence = await ConfluenceHttpFixture.start();
  // Every Save here talks to the fixture; the default 60 requests a minute would throttle the file.
  setRateLimit(600);
  app = await buildApp();
  await app.ready();
  await app.listen({ host: '127.0.0.1', port: 0 });
  baseWs = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  if (!canRun) return;
  await app?.close();
  await confluence?.close();
  setRateLimit(60);
  await teardownTestDb();
});

beforeEach(async () => {
  if (!canRun) return;
  await _resetCollabRoomsForTest();
  await _resetCollabCommitUnknownForTest();
  confluence.reset();
  await truncateAllTables();
  await withPageWriteTransaction([], async () => undefined);
});

afterEach(async () => {
  if (!canRun) return;
  await _resetCollabCommitUnknownForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  const redis = getRedisClient()!;
  const leftover = await redis.keys('collab:commit-unknown:*');
  if (leftover.length > 0) await redis.del(leftover);
});

describe.skipIf(!canRun)('collaborative Save that fails after dispatch (#2035)', () => {
  type Trigger = {
    name: string;
    media: boolean;
    status: number;
    /** How Confluence answers this Save. */
    arrange: (seed: Seed) => void;
    /** Whether the page update itself was sent before the Save ended. */
    updateSent: boolean;
    verify?: (body: Record<string, unknown>) => void;
  };

  const expectPostDispatchConflict = (body: Record<string, unknown>): void => {
    // Status, code and versions are kept; the open-session promise is not, and
    // the typed outcome tells the editor that this Save had been sent.
    expect(body).toMatchObject({
      code: 'confluence_modified', remoteVersion: 9, localVersion: 4, saveOutcome: 'unknown',
    });
    expect(String(body.message)).not.toMatch(/session is still open/i);
    expect(String(body.message)).toMatch(/result of this save is unknown/i);
  };

  const TRIGGERS: Trigger[] = [
    {
      name: 'Confluence drops the connection after it read the page update',
      media: false,
      status: 500,
      arrange: () => { confluence.handlers.update = () => 'reset'; },
      updateSent: true,
    },
    {
      name: 'Confluence drops the page update after a completed upload (.media)',
      media: true,
      status: 500,
      arrange: () => { confluence.handlers.update = () => 'reset'; },
      updateSent: true,
    },
    {
      name: 'Confluence answers the page update with 409',
      media: false,
      status: 409,
      // Another editor's save lands between this Save's version check and its update.
      arrange: (seed) => { confluence.handlers.update = () => someoneElseSaved(seed); },
      updateSent: true,
      verify: expectPostDispatchConflict,
    },
    {
      name: 'Confluence answers the page update with 409 after a completed upload (.media)',
      media: true,
      status: 409,
      arrange: (seed) => { confluence.handlers.update = () => someoneElseSaved(seed); },
      updateSent: true,
      verify: expectPostDispatchConflict,
    },
    {
      name: 'Confluence drops the first upload (.media)',
      media: true,
      status: 500,
      arrange: () => { confluence.handlers.upload = () => 'reset'; },
      updateSent: false,
    },
    {
      name: 'the Save is refused between its upload and its page update (.media)',
      media: true,
      status: 403,
      // The upload completes; the saver loses access before the next phase.
      arrange: (seed) => { confluence.handlers.upload = () => revokeSaverAccess(seed); },
      updateSent: false,
    },
  ];

  it.each(TRIGGERS)(
    'fails the room closed on every pod when $name',
    async ({ media, status, arrange, updateSent, verify }) => {
      const seed = await seedPage({ media });
      const { pageId } = seed;
      // The saver's tab answers the control with one more edit: a frame that
      // was already on its way when the server demoted the socket.
      const a = await joinWritable(pageId, seed.saver.token, {
        onControl: (control, tab) => {
          if (control.type !== 'commit_unknown') return;
          try { tab.ws.send(typedFrame(tab.doc, 'LATE_FROM_TAB')); } catch { /* the close won the race */ }
        },
      });
      const b = await joinWritable(pageId, seed.coEditor.token);
      const podB = await otherRuntime('unknown-pod-b');
      const c = (await attachFake(podB, seed, 'pod-b-writer')).socket;
      expect(c.controls()).toContain('writable_admission');
      const viewer = (await attachFake(podB, seed, 'pod-b-viewer', { writable: false })).socket;
      arrange(seed);
      const info = vi.spyOn(logger, 'info');

      const response = await save(seed);

      expect(response.statusCode, response.body).toBe(status);
      verify?.(response.json());
      // What the backend really sent before Confluence failed it.
      if (media) expectUploadSent(seed);
      else expect(confluence.sent('upload')).toEqual([]);
      if (updateSent) expectPageUpdateSent(seed);
      else expect(confluence.sent('update')).toEqual([]);
      // The durable marker on the intent the route left pending; nothing is settled.
      const intents = await commitIntents(pageId);
      expect(intents).toEqual([{
        id: expect.any(String),
        kind: media ? 'collab.commit.confluence.media' : 'collab.commit.confluence',
        status: 'pending',
        started: true,
        marked: true,
        terminal: null,
      }]);
      const intentId = intents[0]!.id;
      expect(await durableState(pageId)).toEqual({ state: 'unknown', intentId });

      // Every writable socket of the page: the control, the compatibility cue, the close.
      for (const tab of [a, b]) {
        expect(await tab.closed).toEqual(UNKNOWN_CLOSE);
        expectUnknownThenCompatibilityCue(controlTypes(tab));
      }
      // The other pod learns of it through the bus.
      await vi.waitFor(() => expect(c.closed()).toEqual(UNKNOWN_CLOSE), { timeout: 8_000 });
      expectUnknownThenCompatibilityCue(c.controls());
      // A read-only socket is told and stays connected.
      await vi.waitFor(() => expect(viewer.controls()).toContain('commit_unknown'), { timeout: 8_000 });
      expect(viewer.closed()).toBeNull();

      // Frames sent afterwards never reach a room document and are not read-only violations.
      const beforeLateFrames = roomHtml(podB, pageId);
      for (let index = 0; index < 12; index += 1) {
        expect(await podB.handleInboundFrame(pageId, c.id, typedFrame(new Y.Doc(), `LATE_FRAME_${index}`)))
          .toBe('dropped');
      }
      expect(roomHtml(podB, pageId)).toBe(beforeLateFrames);
      expect(roomHtml(podB, pageId)).not.toContain('LATE_');
      expect(roomHtml(defaultRuntime(), pageId)).not.toContain('LATE_');
      expect(readonlyDrops(info)).toBe(0);

      // Per-socket liveness is gone for every demoted writer; each room keeps its own.
      await vi.waitFor(async () => {
        const members = await activeMembers(pageId);
        expect(members.length).toBeGreaterThan(0);
        expect(members.filter((member) => !member.endsWith(':room'))).toEqual([]);
      }, { timeout: 8_000 });

      // A join is attached read-only, told `commit_unknown`, never admitted, and takes no admission.
      const admissionsBefore = await admissionRows(pageId);
      const late = await joinTab(pageId, seed.coEditor.token);
      expect(late.outcome).toBe('commit_unknown');
      expectUnknownThenCompatibilityCue(controlTypes(late.tab));
      expect(controlTypes(late.tab)).not.toContain('writable_admission');
      expect(late.tab.closeInfo).toBeNull();
      const podC = await otherRuntime('unknown-pod-c');
      const fresh = await attachFake(podC, seed, 'pod-c-join');
      expect(fresh.attached.writable).toBe(false);
      expectUnknownThenCompatibilityCue(fresh.socket.controls());
      expect(fresh.socket.controls()).not.toContain('writable_admission');
      expect(fresh.socket.closed()).toBeNull();
      expect(podC.getRoom(pageId)?.admission ?? null).toBeNull();
      expect(await admissionRows(pageId)).toEqual(admissionsBefore);
      expect(readonlyDrops(info)).toBe(0);
    },
    30_000,
  );

  describe('after the intent is settled', () => {
    /** A tab reconnects on a 1001 close, as y-websocket does; the join after settlement must end writable. */
    async function joinAfterSettlement(seed: Seed): Promise<Tab> {
      for (let attempt = 0; ; attempt += 1) {
        const { tab, outcome } = await joinTab(seed.pageId, seed.coEditor.token);
        if (outcome !== 'closed' || attempt >= 3) {
          expect(outcome).toBe('writable');
          expect(controlTypes(tab)).not.toContain('commit_unknown');
          return tab;
        }
        expect(tab.closeInfo?.code).toBe(1001);
      }
    }

    it.each([
      ['reconciled_applied', true],
      ['reconciled_not_applied', false],
    ] as const)('admits a new join writable once reconciliation settles it %s', async (status, applied) => {
      const { seed, intentId, published } = await failedPlainSave();
      const admin = await createUser(`cu_admin_${entropy()}`, 'admin');
      // The pod that ran the Save was terminated and fenced; another pod reconciles.
      const terminated = await insertTestRuntime({ fenced: true });
      await query('UPDATE page_write_intents SET runtime_id = $2 WHERE id = $1', [intentId, terminated]);
      // What Confluence holds at the version this Save asked for: its own
      // update, or another writer's.
      Object.assign(confluence.page(seed.confluenceId), {
        version: 5,
        title: applied ? published.title : 'Somebody else',
        storage: applied ? published.storage : '<p>another writer took version 5</p>',
      });

      const reconciled = await app.inject({
        method: 'POST',
        url: `/api/admin/page-write-recovery/intents/${intentId}/reconcile`,
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { reason: 'Settle the collaborative Save whose outcome was unknown' },
      });

      expect(reconciled.statusCode, reconciled.body).toBe(200);
      expect(reconciled.json()).toEqual({ intentId, status });
      expect(await durableState(seed.pageId)).toEqual({ state: 'none' });
      const tab = await joinAfterSettlement(seed);
      // Writable in fact: an edit of the new tab reaches its room.
      tab.ws.send(typedFrame(tab.doc, 'AFTER_SETTLEMENT'));
      await vi.waitFor(() => {
        expect(roomHtml(defaultRuntime(), seed.pageId)).toContain('AFTER_SETTLEMENT');
      }, { timeout: 8_000 });
    }, 30_000);

    it('admits a new join writable once the intent is cancelled', async () => {
      const { seed, intentId } = await failedPlainSave();
      // No code path cancels a dispatched intent today; the state only reads its status.
      await settleBySql(intentId, 'cancelled');

      expect(await durableState(seed.pageId)).toEqual({ state: 'none' });
      const tab = await joinAfterSettlement(seed);
      tab.ws.send(typedFrame(tab.doc, 'AFTER_CANCEL'));
      await vi.waitFor(() => {
        expect(roomHtml(defaultRuntime(), seed.pageId)).toContain('AFTER_CANCEL');
      }, { timeout: 8_000 });
    });

    it('ignores a delayed or repeated cue after settlement and during a later healthy Save', async () => {
      const { seed, intentId } = await failedPlainSave();
      await settleBySql(intentId, 'reconciled_not_applied');
      const a = await joinWritable(seed.pageId, seed.saver.token);
      const b = await joinAfterSettlement(seed);
      const podB = await otherRuntime('unknown-late-cue');

      // The settled Save's cue arrives late, locally and over the bus.
      await deliverCue(defaultRuntime(), seed.pageId, intentId);
      await deliverCue(podB, seed.pageId, intentId);

      expect(defaultRuntime().getRoom(seed.pageId)?.unknownCommitIntentId).toBeNull();
      b.ws.send(typedFrame(b.doc, 'AFTER_LATE_CUE'));
      expect(await tabSees(a, 'AFTER_LATE_CUE')).toBe(true);

      // A later Save is in flight when the old cue is repeated: it names another intent.
      const put = confluence.gate('update');
      const saving = save(seed);
      await put.arrived;
      await deliverCue(defaultRuntime(), seed.pageId, intentId);
      a.ws.send(typedFrame(a.doc, 'DURING_LATER_SAVE'));
      expect(await tabSees(b, 'DURING_LATER_SAVE')).toBe(true);
      put.respond();
      expect((await saving).statusCode).toBe(200);

      for (const tab of [a, b]) {
        expect(tab.closeInfo).toBeNull();
        expect(controlTypes(tab)).not.toContain('commit_unknown');
      }
    }, 30_000);
  });

  describe('does not trigger', () => {
    /** Both tabs are still writable: no control, no close, edits flow, and a new join is admitted. */
    async function expectRoomStillWritable(seed: Seed, a: Tab, b: Tab, marker: string): Promise<void> {
      expect(await durableState(seed.pageId)).toEqual({ state: 'none' });
      expect((await commitIntents(seed.pageId)).filter((intent) => intent.marked)).toEqual([]);
      b.ws.send(typedFrame(b.doc, marker));
      expect(await tabSees(a, marker)).toBe(true);
      const joined = await joinWritable(seed.pageId, seed.coEditor.token);
      for (const tab of [a, b, joined]) {
        expect(tab.closeInfo).toBeNull();
        expect(controlTypes(tab)).not.toContain('commit_unknown');
      }
      expect(await getRedisClient()!.sMembers(collabCommitUnknownKey(seed.pageId))).toEqual([]);
    }

    it('for a failure before dispatch', async () => {
      const seed = await seedPage();
      const a = await joinWritable(seed.pageId, seed.saver.token);
      const b = await joinWritable(seed.pageId, seed.coEditor.token);
      // The version check's read fails; Confluence never sees an update.
      confluence.handlers.read = () => ({
        status: 500,
        body: { statusCode: 500, message: 'Confluence is unavailable' },
      });

      const response = await save(seed);

      expect(response.statusCode, response.body).toBeGreaterThanOrEqual(500);
      expect(confluence.sent('read').length).toBeGreaterThan(0);
      expect(confluence.sent('update')).toEqual([]);
      expect(await commitIntents(seed.pageId)).toEqual([]);
      await expectRoomStillWritable(seed, a, b, 'AFTER_PRE_DISPATCH_FAILURE');
    });

    it('for a reservation cancelled before any remote effect', async () => {
      const seed = await seedPage({ media: true });
      const a = await joinWritable(seed.pageId, seed.saver.token);
      const b = await joinWritable(seed.pageId, seed.coEditor.token);
      confluence.handlers.read = async () => {
        // The planned bytes change before the reservation prepares them.
        await fs.promises.writeFile(
          path.join(process.env.ATTACHMENTS_DIR!, 'local-src', 'pasted.png'),
          Buffer.from('bytes changed after planning'),
        );
      };

      const response = await save(seed);

      expect(response.statusCode).toBe(409);
      expect(response.json().reason).toBe('pasted_image_unavailable');
      expect(confluence.sent('upload')).toEqual([]);
      expect(confluence.sent('update')).toEqual([]);
      expect(await commitIntents(seed.pageId)).toMatchObject([{ status: 'cancelled', started: false, marked: false }]);
      await expectRoomStillWritable(seed, a, b, 'AFTER_CANCELLED_RESERVATION');
    });

    it('for the version check before dispatch (409 confluence_modified)', async () => {
      const seed = await seedPage();
      const a = await joinWritable(seed.pageId, seed.saver.token);
      const b = await joinWritable(seed.pageId, seed.coEditor.token);
      someoneElseSaved(seed, 7);

      const response = await save(seed);

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        code: 'confluence_modified', remoteVersion: 7, localVersion: 4, saveOutcome: 'not_dispatched',
      });
      // Before dispatch the session really is still open.
      expect(response.json().message).toMatch(/session is still open/i);
      expect(confluence.sent('update')).toEqual([]);
      expect(await commitIntents(seed.pageId)).toEqual([]);
      await expectRoomStillWritable(seed, a, b, 'AFTER_VERSION_CHECK');
    });

    it('for a failure after the terminal result was recorded', async () => {
      const seed = await seedPage();
      const a = await joinWritable(seed.pageId, seed.saver.token);
      const b = await joinWritable(seed.pageId, seed.coEditor.token);
      // Confluence accepts the page; the saver loses access before the local publication.
      confluence.handlers.update = () => revokeSaverAccess(seed);

      const response = await save(seed);

      expect(response.statusCode).toBe(409);
      expect(response.json().reason).toBe('intent_actor_authority_unavailable');
      expectPageUpdateSent(seed);
      expect(confluence.page(seed.confluenceId).version).toBe(5);
      const intents = await commitIntents(seed.pageId);
      expect(intents).toMatchObject([{ status: 'pending', started: true, marked: false }]);
      expect(intents[0]!.terminal).not.toBeNull();
      await expectRoomStillWritable(seed, a, b, 'AFTER_TERMINAL_RESULT');
    });

    it('for another page\'s failed commit, nor for a foreign pending intent of this page', async () => {
      const seed = await seedPage();
      const other = await seedPage();
      const a = await joinWritable(seed.pageId, seed.saver.token);
      const b = await joinWritable(seed.pageId, seed.coEditor.token);
      // Another page's Save failed after dispatch and was declared unknown.
      confluence.handlers.update = (request) => (request.contentId === other.confluenceId ? 'reset' : undefined);
      const otherTab = await joinWritable(other.pageId, other.saver.token);
      expect((await save(other)).statusCode).toBe(500);
      expect(await otherTab.closed).toEqual(UNKNOWN_CLOSE);
      expect(await durableState(other.pageId)).toMatchObject({ state: 'unknown' });

      await expectRoomStillWritable(seed, a, b, 'BESIDE_ANOTHER_PAGES_FAILURE');

      // A dispatched ordinary save of this page is not this page's own collaborative commit.
      const foreign = await reservePageWriteIntent({
        pageIds: [seed.pageId],
        kind: 'pages.update.confluence',
        actorId: seed.saver.userId,
        effect: { effectClass: 'remote' },
      });
      await expect(runPageWriteIntentEffect(
        foreign,
        { kind: 'remote', completesRemoteWork: true },
        async () => { throw new Error('ordinary save lost its response'); },
      )).rejects.toThrow('ordinary save lost its response');
      expect(await durableState(seed.pageId)).toEqual({ state: 'none' });
      // The existing foreign-intent fence closes the writer; it is not told `commit_unknown`.
      b.ws.send(typedFrame(b.doc, 'BEHIND_FOREIGN_INTENT'));
      expect(await b.closed).toEqual({ code: 1001, reason: 'collab_validation_unavailable' });
      expect(controlTypes(b)).not.toContain('commit_unknown');
      expect(controlTypes(a)).not.toContain('commit_unknown');
    }, 30_000);

    it('for an ordinary flush failure of the room', async () => {
      const seed = await seedPage();
      const a = await joinWritable(seed.pageId, seed.saver.token);
      const b = await joinWritable(seed.pageId, seed.coEditor.token);
      const room = defaultRuntime().getRoom(seed.pageId)!;
      await query(`ALTER TABLE page_collaborative_docs
        ADD CONSTRAINT collab_test_reject_flush CHECK (FALSE) NOT VALID`);
      try {
        b.ws.send(typedFrame(b.doc, 'BEFORE_FAILED_FLUSH'));
        expect(await tabSees(a, 'BEFORE_FAILED_FLUSH')).toBe(true);
        await expect(persist.flushCollabPersist(room)).rejects.toMatchObject({ code: '23514' });
      } finally {
        await query('ALTER TABLE page_collaborative_docs DROP CONSTRAINT collab_test_reject_flush');
      }

      await expectRoomStillWritable(seed, a, b, 'AFTER_FAILED_FLUSH');
    });

    it.each([
      ['the page update', false],
      ['an upload (.media)', true],
    ] as const)('while a healthy Save is in flight in %s: joins and frames stay writable', async (_phase, media) => {
      const seed = await seedPage({ media });
      const a = await joinWritable(seed.pageId, seed.saver.token);
      const b = await joinWritable(seed.pageId, seed.coEditor.token);
      // Confluence holds the response of that phase; the other phase answers at once.
      const held = confluence.gate(media ? 'upload' : 'update');
      const saving = save(seed);
      try {
        await held.arrived;
        expect(await durableState(seed.pageId)).toMatchObject({ state: 'in_flight' });

        b.ws.send(typedFrame(b.doc, 'DURING_HEALTHY_SAVE'));
        expect(await tabSees(a, 'DURING_HEALTHY_SAVE')).toBe(true);
        const joined = await joinWritable(seed.pageId, seed.coEditor.token);
        joined.ws.send(typedFrame(joined.doc, 'JOINED_DURING_HEALTHY_SAVE'));
        expect(await tabSees(a, 'JOINED_DURING_HEALTHY_SAVE')).toBe(true);

        held.respond();
        expect((await saving).statusCode).toBe(200);
        for (const tab of [a, b, joined]) {
          expect(tab.closeInfo).toBeNull();
          expect(controlTypes(tab)).not.toContain('commit_unknown');
        }
        expect((await commitIntents(seed.pageId)).filter((intent) => intent.marked)).toEqual([]);
      } finally {
        held.respond();
        await saving;
      }
    }, 30_000);
  });

  describe('while the marker is not recorded', () => {
    /**
     * A Save on the default runtime fails after dispatch while its marker
     * cannot be recorded and every cue is lost on the bus.
     */
    async function failSaveWithUnrecordedMarker(seed: Seed): Promise<{
      intentId: string;
      releaseMarker: () => Promise<void>;
      cues: { published: () => number };
    }> {
      vi.stubEnv('COLLAB_COMMIT_MARKER_DEADLINE_MS', '150');
      vi.stubEnv('COLLAB_COMMIT_MARKER_RETRY_MS', '100');
      const cues = watchCommitUnknownCues({ drop: true });
      let releaseMarker: (() => Promise<void>) | undefined;
      confluence.handlers.update = async () => {
        releaseMarker = await blockMarker(await pendingIntentId(seed.pageId));
        return 'reset';
      };
      expect((await save(seed)).statusCode).toBe(500);
      const intents = await commitIntents(seed.pageId);
      expect(intents).toMatchObject([{ status: 'pending', started: true, marked: false }]);
      return { intentId: intents[0]!.id, releaseMarker: releaseMarker!, cues };
    }

    it('fences the owner from its own memory at once, for frames and for joins', async () => {
      const seed = await seedPage();
      const a = await joinWritable(seed.pageId, seed.saver.token);
      const owner = (await attachFake(defaultRuntime(), seed, 'owner-idle-writer')).socket;

      const { intentId } = await failSaveWithUnrecordedMarker(seed);

      // The durable row still reads like a Save in flight.
      expect(await durableState(seed.pageId)).toEqual({ state: 'in_flight', intentId });
      expect(await a.closed).toEqual(UNKNOWN_CLOSE);
      await vi.waitFor(() => expect(owner.closed()).toEqual(UNKNOWN_CLOSE), { timeout: 8_000 });
      const late = await joinTab(seed.pageId, seed.coEditor.token);
      expect(late.outcome).toBe('commit_unknown');
      expect(controlTypes(late.tab)).not.toContain('writable_admission');
    });

    it('fences a pod that missed the cue through the Redis key: its writable socket on the next frame, and new joins', async () => {
      const seed = await seedPage();
      await joinWritable(seed.pageId, seed.saver.token);
      const pod = await otherRuntime('unknown-reads-redis');
      const writer = (await attachFake(pod, seed, 'redis-pod-writer')).socket;
      const info = vi.spyOn(logger, 'info');

      const { intentId, cues } = await failSaveWithUnrecordedMarker(seed);

      expect(cues.published()).toBeGreaterThan(0);
      expect(await getRedisClient()!.sMembers(collabCommitUnknownKey(seed.pageId))).toEqual([intentId]);
      // PostgreSQL still answers `in_flight`; the key names the same intent.
      expect(await durableState(seed.pageId)).toEqual({ state: 'in_flight', intentId });
      expect(writer.closed()).toBeNull();

      expect(await pod.handleInboundFrame(seed.pageId, writer.id, typedFrame(new Y.Doc(), 'AFTER_MISSED_CUE')))
        .toBe('dropped');
      expect(writer.closed()).toEqual(UNKNOWN_CLOSE);
      expectUnknownThenCompatibilityCue(writer.controls());
      expect(roomHtml(pod, seed.pageId)).not.toContain('AFTER_MISSED_CUE');
      expect(pod.getRoom(seed.pageId)?.unknownCommitIntentId).toBe(intentId);
      const joined = await attachFake(pod, seed, 'redis-pod-join');
      expect(joined.attached.writable).toBe(false);
      expectUnknownThenCompatibilityCue(joined.socket.controls());
      expect(joined.socket.controls()).not.toContain('writable_admission');
      expect(readonlyDrops(info)).toBe(0);
    });

    it('a pod with neither latch nor cue refuses the first frame after the owner\'s last lease statement plus the TTL, by the durable loss', async () => {
      shortLease();
      const seed = await seedPage();
      await joinWritable(seed.pageId, seed.saver.token);
      // Cue missed and key unreadable: this pod has no latch.
      const pod = await otherRuntime('unknown-no-latch', anotherProcess(async () => false));
      const writer = (await attachFake(pod, seed, 'blind-pod-writer')).socket;
      watchCommitUnknownCues({ drop: true });
      // Only the owner's marker is kept out; unlike `blockMarker`, the intent row stays free.
      const marker = rejectStatements(MARKER_STATEMENT);
      confluence.handlers.update = () => 'reset';

      expect((await save(seed)).statusCode).toBe(500);

      const tAnswer = await databaseNow();
      const intentId = await pendingIntentId(seed.pageId);
      expect(marker.rejected()).toBeGreaterThan(0);
      expect(await commitIntents(seed.pageId)).toMatchObject([{ id: intentId, status: 'pending', marked: false }]);
      // A renewal attempt in flight when the owner declared the outcome unknown
      // ran its statement within its deadline D of its start.
      await databaseClockPassed(tAnswer, LEASE_TTL_MS + LEASE_RENEW_DEADLINE_MS);

      const result = await pod.handleInboundFrame(seed.pageId, writer.id, typedFrame(new Y.Doc(), 'AFTER_THE_BOUND'));

      expect({ result, close: writer.closed() }).toEqual({ result: 'dropped', close: UNKNOWN_CLOSE });
      expect(roomHtml(pod, seed.pageId)).not.toContain('AFTER_THE_BOUND');
      expectUnknownThenCompatibilityCue(writer.controls());
      const row = await leaseRow(intentId);
      expect(row).toMatchObject({ status: 'pending', marked: false });
      expect(row.lost).not.toBeNull();
    }, 60_000);

    it('publishes the cue although the release of the Save\'s request admission was deferred', async () => {
      const seed = await seedPage();
      const a = await joinWritable(seed.pageId, seed.saver.token);
      const b = await joinWritable(seed.pageId, seed.coEditor.token);

      const holder = await getPool().connect();
      onTestFinished(async () => {
        await holder.query('ROLLBACK').catch(() => undefined);
        holder.release();
      });
      let holderPid = 0;
      confluence.handlers.update = async () => {
        // The request admission's row is held, so its release cannot commit.
        await holder.query('BEGIN');
        const request = await holder.query<{ pid: number }>(
          `SELECT pg_backend_pid() AS pid FROM page_runtime_admissions
            WHERE page_id = $1 AND purpose = 'collab_request' AND released_at IS NULL
            FOR UPDATE`,
          [seed.pageId],
        );
        expect(request.rows).toHaveLength(1);
        holderPid = request.rows[0]!.pid;
        return 'reset';
      };
      const warn = vi.spyOn(logger, 'warn');

      const saving = save(seed);
      let releasePid: number | undefined;
      expect(await waitForDatabaseCondition(async () => {
        if (holderPid === 0) return false;
        const blocked = await query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
          [holderPid],
        );
        releasePid = blocked.rows[0]?.pid;
        return releasePid !== undefined;
      })).toBe(true);
      // The marker is already proven; only the release is stuck. Its connection dies.
      expect(await commitIntents(seed.pageId)).toMatchObject([{ status: 'pending', marked: true }]);
      await query('SELECT pg_terminate_backend($1)', [releasePid]);
      expect((await saving).statusCode).toBe(500);

      expect(warn.mock.calls.some((call) => String(call[1]).includes('request cleanup deferred'))).toBe(true);
      for (const tab of [a, b]) {
        expect(await tab.closed).toEqual(UNKNOWN_CLOSE);
        expectUnknownThenCompatibilityCue(controlTypes(tab));
      }
      // The deferred cleanup still releases the request admission later.
      await holder.query('ROLLBACK');
      await vi.waitFor(async () => {
        const request = (await admissionRows(seed.pageId)).filter((row) => row.purpose === 'collab_request');
        expect(request).toMatchObject([{ released: true }]);
      }, { timeout: 10_000 });
    }, 30_000);

    it('publishes no cue while the Save still waits for its 409 readback, although background retries have run', async () => {
      const seed = await seedPage();
      const a = await joinWritable(seed.pageId, seed.saver.token);
      const pod = await otherRuntime('unknown-early-cue');
      const peer = (await attachFake(pod, seed, 'early-cue-peer')).socket;
      vi.stubEnv('COLLAB_COMMIT_MARKER_DEADLINE_MS', '150');
      vi.stubEnv('COLLAB_COMMIT_MARKER_RETRY_MS', '100');
      const cues = watchCommitUnknownCues({ drop: false });
      const warn = vi.spyOn(logger, 'warn');
      const failedAttempts = (): number => warn.mock.calls
        .filter((call) => call[1] === 'collab.commit_unknown_marker_failed').length;
      let releaseMarker: (() => Promise<void>) | undefined;
      let readback: ConfluenceFixtureGate | undefined;
      confluence.handlers.update = async () => {
        releaseMarker = await blockMarker(await pendingIntentId(seed.pageId));
        // Confluence answers 409; the route then reads the page back, and that read is held.
        readback = confluence.gate('read');
        someoneElseSaved(seed);
      };

      const saving = save(seed);
      try {
        await vi.waitFor(() => expect(readback).toBeDefined(), { timeout: 10_000 });
        await readback!.arrived;
        // The owner's three attempts failed and it kept retrying in the
        // background, all while the route has not reached its cleanup.
        const attemptsAtReadback = failedAttempts();
        expect(attemptsAtReadback).toBeGreaterThanOrEqual(3);
        await vi.waitFor(() => expect(failedAttempts()).toBeGreaterThanOrEqual(attemptsAtReadback + 3), {
          timeout: 10_000,
        });
        expect((await admissionRows(seed.pageId)).filter((row) => row.purpose === 'collab_request'))
          .toMatchObject([{ released: false }]);

        expect(cues.published()).toBe(0);
        expect(a.closeInfo).toBeNull();
        expect(controlTypes(a)).not.toContain('commit_unknown');
        expect(peer.closed()).toBeNull();
        expect(peer.controls()).not.toContain('commit_unknown');
      } finally {
        readback?.respond();
      }

      const response = await saving;
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toMatchObject({ code: 'confluence_modified', remoteVersion: 9, saveOutcome: 'unknown' });
      // The route attempted its release; only now the page is announced.
      expect(cues.published()).toBeGreaterThan(0);
      expect(await a.closed).toEqual(UNKNOWN_CLOSE);
      await vi.waitFor(() => expect(peer.closed()).toEqual(UNKNOWN_CLOSE), { timeout: 8_000 });
      expect((await admissionRows(seed.pageId)).filter((row) => row.purpose === 'collab_request'))
        .toMatchObject([{ released: true }]);
      await releaseMarker!();
    }, 30_000);
  });

  describe('barrier', () => {
    /**
     * A Save whose page update Confluence holds, and a join of `socketId` on
     * another pod paused before its final step. The bus loses the cue, so the
     * pod learns of the Save only from what each test does next.
     */
    async function joinPausedWhileSaving(podId: string, socketId: string, declaration?: CollabDocEpochDeclaration) {
      const seed = await seedPage();
      await joinWritable(seed.pageId, seed.saver.token);
      const pod = await otherRuntime(podId);
      // A first writer gives this pod its room and admission.
      await attachFake(pod, seed, `${socketId}-first`);
      watchCommitUnknownCues({ drop: true });
      const put = confluence.gate('update');
      const saving = save(seed);
      await put.arrived;
      const paused = pauseJoinAtBookkeeping(podId, socketId);
      const joining = attachFake(pod, seed, socketId, declaration ? { declaration } : {});
      await paused.reached;

      // The Save fails and its marker commits while the join waits before its final step.
      put.respond('reset');
      expect((await saving).statusCode).toBe(500);
      const state = await durableState(seed.pageId);
      if (state.state !== 'unknown') throw new Error(`expected an unknown commit, got ${state.state}`);
      return { seed, pod, paused, joining, intentId: state.intentId };
    }

    async function expectGatedJoin(seed: Seed, pod: CollabRuntime, podId: string, socket: FakeSocket): Promise<void> {
      expect(socket.controls()).not.toContain('writable_admission');
      // Attached read-only, and it holds no liveness member.
      expect(socket.closed()).toBeNull();
      expect(pod.getRoom(seed.pageId)!.sockets.has(socket.id)).toBe(true);
      await vi.waitFor(async () => {
        expect(await activeMembers(seed.pageId)).not.toContain(`${podId}:${socket.id}`);
      });
      expect(await pod.handleInboundFrame(seed.pageId, socket.id, typedFrame(new Y.Doc(), 'GATED_JOIN')))
        .toBe('dropped');
      expect(roomHtml(pod, seed.pageId)).not.toContain('GATED_JOIN');
    }

    it('gates a join whose final step runs after the marker committed, although it was admitted before', async () => {
      // No cue reaches the pod: the final step alone finds the marker.
      const { seed, pod, paused, joining } = await joinPausedWhileSaving('unknown-final-step', 'final-step-join');
      paused.resume();
      const { socket, attached } = await joining;

      expect(attached.writable).toBe(false);
      // The join's own controls come first, then the unknown commit and its compatibility cue.
      expect(socket.controls().slice(-4)).toEqual(['doc_epoch', 'page_lifecycle', 'commit_unknown', 'permission_loss']);
      await expectGatedJoin(seed, pod, 'unknown-final-step', socket);
    }, 30_000);

    it('gates a join that declares an empty document like any other, and never verifies it', async () => {
      const { seed, pod, paused, joining } = await joinPausedWhileSaving(
        'unknown-marker-gated',
        'marker-gated-join',
        { kind: 'empty' },
      );
      paused.resume();
      const { socket, attached } = await joining;

      // The marker has no epoch to compare; the commit-state check still decides.
      expect(attached).toMatchObject({ writable: false, lineageVerified: false });
      expect(socket.controls().slice(-4)).toEqual(['doc_epoch', 'page_lifecycle', 'commit_unknown', 'permission_loss']);
      expect(socket.controls()).not.toContain('doc_reset');
      await expectGatedJoin(seed, pod, 'unknown-marker-gated', socket);

      // A marker join that arrives once the state is unknown is gated the same way.
      const late = await attachFake(pod, seed, 'marker-gated-late', { declaration: { kind: 'empty' } });
      expect(late.attached).toMatchObject({ writable: false, lineageVerified: false });
      expect(late.socket.controls()).toContain('commit_unknown');
      expect(late.socket.controls()).not.toContain('writable_admission');
      expect(late.socket.controls()).not.toContain('doc_reset');
    }, 30_000);

    it('verifies a join that declares an empty document, and only at its final step', async () => {
      const seed = await seedPage();
      const pod = await otherRuntime('unknown-marker-join');
      // The marker's own join seeds the page's document. An undeclared join beside it stays unverified.
      const seeding = await attachFake(pod, seed, 'marker-seeding', { declaration: { kind: 'empty' } });
      expect(seeding.attached).toMatchObject({ writable: true, lineageVerified: true });
      expect(pod.getRoom(seed.pageId)!.docEpoch).not.toBeNull();
      const undeclared = await attachFake(pod, seed, 'marker-undeclared');
      expect(undeclared.attached).toMatchObject({ writable: true, lineageVerified: false });

      const paused = pauseJoinAtBookkeeping('unknown-marker-join', 'marker-join');
      const joining = attachFake(pod, seed, 'marker-join', { declaration: { kind: 'empty' } });
      await paused.reached;
      // Registered, without write authority and unverified until the fenced step grants both.
      expect(pod.getRoom(seed.pageId)!.sockets.get('marker-join'))
        .toMatchObject({ writable: false, lineageVerified: false });
      paused.resume();
      const { socket, attached } = await joining;

      expect(attached).toMatchObject({ writable: true, lineageVerified: true });
      expect(socket.controls().slice(-3)).toEqual(['doc_epoch', 'page_lifecycle', 'writable_admission']);
      expect(socket.closed()).toBeNull();
      expect(await pod.handleInboundFrame(seed.pageId, socket.id, typedFrame(new Y.Doc(), 'MARKER_JOIN')))
        .toBe('ok');
      expect(roomHtml(pod, seed.pageId)).toContain('MARKER_JOIN');
    }, 30_000);

    it('tells a join once when the cue is checked before its final step, and still gates it', async () => {
      const { seed, pod, paused, joining, intentId } = await joinPausedWhileSaving('unknown-cue-first', 'cue-first-join');
      // The cue's locked check runs while the join is registered but not live yet.
      await deliverCue(pod, seed.pageId, intentId);
      paused.resume();
      const { socket, attached } = await joining;

      expect(attached.writable).toBe(false);
      // Told by the cue, ahead of the join's own controls; the final step does
      // not repeat it, and the compatibility cue still follows.
      const controls = socket.controls();
      expect(controls.filter((type) => type === 'commit_unknown')).toHaveLength(1);
      expect(controls.slice(-4)).toEqual(['commit_unknown', 'doc_epoch', 'page_lifecycle', 'permission_loss']);
      await expectGatedJoin(seed, pod, 'unknown-cue-first', socket);
    }, 30_000);

    it('writes no positive cue for a socket that left while the final step waited for the lifecycle lock', async () => {
      const seed = await seedPage();
      const pod = await otherRuntime('unknown-final-check');
      await attachFake(pod, seed, 'final-check-first');
      const paused = pauseJoinAtBookkeeping('unknown-final-check', 'final-check-join');
      const joining = attachFake(pod, seed, 'final-check-join');
      await paused.reached;
      const lock = await holdLifecycleLock(seed.pageId);
      paused.resume();
      // The final transaction is queued behind the lock; the socket leaves meanwhile.
      expect(await lock.waiters(1)).toBe(true);
      void pod.detachSocket(seed.pageId, 'final-check-join');
      await lock.release();
      const { socket, attached } = await joining;

      expect(attached.writable).toBe(false);
      expect(socket.controls()).not.toContain('writable_admission');
      expect(pod.getRoom(seed.pageId)?.sockets.has('final-check-join') ?? false).toBe(false);
      await vi.waitFor(async () => {
        expect(await activeMembers(seed.pageId)).not.toContain('unknown-final-check:final-check-join');
      });
    }, 30_000);

    it.each([
      ['an undeclared join fails, so its client reconnects into a fresh room', 'absent'],
      ['a declared join is answered doc_reset', 'declared'],
      ['a join that declares an empty document fails like an undeclared one', 'empty'],
    ] as const)('admits no join once its room lost its lineage before the final step: %s', async (_name, kind) => {
      const seed = await seedPage();
      const pod = await otherRuntime('unknown-final-epoch');
      const first = (await attachFake(pod, seed, 'final-epoch-first')).socket;
      const epoch = pod.getRoom(seed.pageId)!.docEpoch!;
      const paused = pauseJoinAtBookkeeping('unknown-final-epoch', 'final-epoch-join');
      const socket = fakeSocket('final-epoch-join');
      const declarations: Record<typeof kind, CollabDocEpochDeclaration | undefined> = {
        absent: undefined,
        declared: { kind: 'declared', epoch },
        empty: { kind: 'empty' },
      };
      const declaration = declarations[kind];
      const joining = pod.attachSocket(seed.pageId, {
        id: socket.id,
        ws: socket.ws,
        userId: seed.coEditor.userId,
        writable: true,
        expectedLifecycleRevision: seed.revision,
        ...(declaration ? { expectedDocEpoch: declaration } : {}),
      });
      joining.catch(() => undefined);
      await paused.reached;

      // The lineage ends after the join's admission and fresh state, as an
      // inbound publication ends it: the row of the room's epoch is gone.
      await query('DELETE FROM page_collaborative_docs WHERE page_id = $1', [seed.pageId]);
      paused.resume();

      if (kind === 'declared') {
        expect((await joining).joinRefused).toBe('doc_reset');
        expect(socket.controls()).toContain('doc_reset');
        expect(socket.closed()).toEqual({ code: 1001, reason: 'doc_reset' });
      } else {
        // Named no epoch, so nothing to answer `doc_reset` to: the join fails.
        await expect(joining).rejects.toMatchObject({ reason: 'collab_lineage_changed' });
        expect(socket.controls()).not.toContain('doc_reset');
        expect(socket.closed()?.code).toBe(1001);
      }
      // The positive cue was never written, and the superseded room is retired.
      expect(socket.controls()).not.toContain('writable_admission');
      expect(first.closed()).toEqual({ code: 1001, reason: 'doc_reset' });
      expect(pod.getRoom(seed.pageId)).toBeUndefined();
      expect((await admissionRows(seed.pageId)).filter((row) => !row.released)).toEqual([]);
    }, 30_000);

    it('fences a socket on its next frame when the cue was dropped', async () => {
      const seed = await seedPage();
      await joinWritable(seed.pageId, seed.saver.token);
      const pod = await otherRuntime('unknown-dropped-cue');
      const writer = (await attachFake(pod, seed, 'dropped-cue-writer')).socket;
      const idle = (await attachFake(pod, seed, 'dropped-cue-idle')).socket;
      const cues = watchCommitUnknownCues({ drop: true });
      confluence.handlers.update = () => 'reset';
      const info = vi.spyOn(logger, 'info');

      expect((await save(seed)).statusCode).toBe(500);

      expect(cues.published()).toBeGreaterThan(0);
      expect(await durableState(seed.pageId)).toMatchObject({ state: 'unknown' });
      expect(writer.closed()).toBeNull();
      expect(await pod.handleInboundFrame(seed.pageId, writer.id, typedFrame(new Y.Doc(), 'AFTER_DROPPED_CUE')))
        .toBe('dropped');
      expect(writer.closed()).toEqual(UNKNOWN_CLOSE);
      expectUnknownThenCompatibilityCue(writer.controls());
      expect(roomHtml(pod, seed.pageId)).not.toContain('AFTER_DROPPED_CUE');
      // The refused frame prompts the room to demote its other writers too.
      await vi.waitFor(() => expect(idle.closed()).toEqual(UNKNOWN_CLOSE), { timeout: 8_000 });
      expect(readonlyDrops(info)).toBe(0);
    });

    it('refuses frames that were already queued locally when the Save failed, before the marker commits', async () => {
      const seed = await seedPage();
      const runtime = defaultRuntime();
      const writer = (await attachFake(runtime, seed, 'queued-writer')).socket;
      const put = confluence.gate('update');
      const saving = save(seed);
      await put.arrived;
      const lock = await holdLifecycleLock(seed.pageId);
      const first = runtime.handleInboundFrame(seed.pageId, writer.id, typedFrame(new Y.Doc(), 'QUEUED_FIRST'));
      const second = runtime.handleInboundFrame(seed.pageId, writer.id, typedFrame(new Y.Doc(), 'QUEUED_SECOND'));
      expect(await lock.waiters(2)).toBe(true);

      // The Save fails: its marker transaction queues behind both frames.
      put.respond('reset');
      expect(await lock.waiters(3)).toBe(true);
      await lock.release();

      // The frames ran first, read a commit still in flight, and were refused by the owner's own latch.
      expect(await first).toBe('dropped');
      expect(await second).toBe('dropped');
      expect((await saving).statusCode).toBe(500);
      expect(roomHtml(runtime, seed.pageId)).not.toContain('QUEUED_');
      expect(writer.closed()).toEqual(UNKNOWN_CLOSE);
      expect(await commitIntents(seed.pageId)).toMatchObject([{ status: 'pending', marked: true }]);
    }, 30_000);

    it('still converges on an edit a peer pod accepted before the marker', async () => {
      const seed = await seedPage();
      const a = await joinWritable(seed.pageId, seed.saver.token);
      const pod = await otherRuntime('unknown-peer-edit');
      await attachFake(pod, seed, 'peer-writer');
      confluence.handlers.update = () => 'reset';
      expect((await save(seed)).statusCode).toBe(500);
      expect(await a.closed).toEqual(UNKNOWN_CLOSE);

      // The peer's room publishes an update it had accepted under its fence.
      const accepted = new Y.Doc();
      typedFrame(accepted, 'ACCEPTED_ON_PEER');
      Y.applyUpdate(pod.getRoom(seed.pageId)!.doc, Y.encodeStateAsUpdate(accepted), 'accepted-before-marker');

      await vi.waitFor(() => {
        expect(roomHtml(defaultRuntime(), seed.pageId)).toContain('ACCEPTED_ON_PEER');
      }, { timeout: 8_000 });
    });

    it('keeps the pre-live buffer order for a gated join and counts none of its frames as a violation', async () => {
      const seed = await seedPage();
      const a = await joinWritable(seed.pageId, seed.saver.token);
      confluence.handlers.update = () => 'reset';
      expect((await save(seed)).statusCode).toBe(500);
      expect(await a.closed).toEqual(UNKNOWN_CLOSE);
      const info = vi.spyOn(logger, 'info');

      // y-websocket's SyncStep1 and an edit typed offline arrive before the join completes.
      const tab = openTab(seed.pageId, seed.coEditor.token, seed.revision, {
        preLive: (opened) => [encodeSyncStep1(opened.doc), typedFrame(new Y.Doc(), 'PRELIVE_EDIT')],
      });

      expect(await tab.outcome).toBe('commit_unknown');
      // The buffered SyncStep1 is answered; the buffered edit is dropped.
      await tab.synced;
      expect(tab.closeInfo).toBeNull();
      expect(yDocToHtml(tab.doc)).toContain('commit-unknown-seed');
      expect(roomHtml(defaultRuntime(), seed.pageId)).not.toContain('PRELIVE_EDIT');
      expect(readonlyDrops(info)).toBe(0);
    });
  });

  describe('orphaned upload continuation', () => {
    /** The upload completes, then the Save is refused before its page update. */
    function refuseAfterUpload(seed: Seed): void {
      confluence.handlers.upload = () => revokeSaverAccess(seed);
    }

    it.each([
      ['a pod that hosts the room', true],
      ['a pod without the room', false],
    ] as const)('no longer holds the drain of %s once the marker is proven', async (_owner, hostsRoom) => {
      const seed = await seedPage({ media: true });
      if (hostsRoom) {
        await joinWritable(seed.pageId, seed.saver.token);
      } else {
        const pod = await otherRuntime('unknown-orphan-room');
        await attachFake(pod, seed, 'orphan-room-writer', { userId: seed.saver.userId });
      }
      refuseAfterUpload(seed);

      const response = await save(seed);

      expect(response.statusCode, response.body).toBe(403);
      expectUploadSent(seed);
      expect(confluence.sent('update')).toEqual([]);
      expect(Boolean(defaultRuntime().getRoom(seed.pageId)?.admission)).toBe(hostsRoom);
      const intents = await commitIntents(seed.pageId);
      expect(intents).toMatchObject([{
        kind: 'collab.commit.confluence.media', status: 'pending', started: true, marked: true, terminal: null,
      }]);
      // The finished upload's continuation was retired: this runtime's drain no longer waits for the intent.
      expect(pageWriteIntentHoldsDrain(intents[0]!.id)).toBe(false);
    });

    it('still holds the drain for a healthy upload whose page update is running', async () => {
      const seed = await seedPage({ media: true });
      await joinWritable(seed.pageId, seed.saver.token);
      let holdsDuringUpdate: boolean | undefined;
      let intentId = '';
      // Asked while Confluence holds the page update of an upload that completed.
      confluence.handlers.update = async () => {
        intentId = await pendingIntentId(seed.pageId);
        holdsDuringUpdate = pageWriteIntentHoldsDrain(intentId);
      };

      expect((await save(seed)).statusCode).toBe(200);

      expectUploadSent(seed);
      expect(holdsDuringUpdate).toBe(true);
      expect(await commitIntents(seed.pageId)).toMatchObject([{ status: 'completed', marked: false }]);
      expect(pageWriteIntentHoldsDrain(intentId)).toBe(false);
    });
  });

  it('brings a client that ignores commit_unknown to its read-only draft through permission_loss, without a reconnect', async () => {
    const seed = await seedPage();
    // What a bundle that predates #2035 does with controls: `permission_loss`
    // preserves the document and disconnects; an unknown control does nothing.
    const doc = new Y.Doc();
    const controls: string[] = [];
    const statuses: string[] = [];
    let readOnlyReason: string | null = null;
    const provider = new WebsocketProvider(`${baseWs}/api/collab`, String(seed.pageId), doc, {
      protocols: [COLLAB_WS_PROTOCOL, seed.coEditor.token],
      params: { expectedLifecycleRevision: seed.revision },
      disableBc: true,
    });
    onTestFinished(() => {
      provider.destroy();
      doc.destroy();
    });
    provider.messageHandlers[MESSAGE_CONTROL] = (_encoder, decoder) => {
      const control = JSON.parse(decoding.readVarString(decoder)) as Control;
      controls.push(control.type);
      if (control.type === 'permission_loss' && readOnlyReason === null) {
        readOnlyReason = 'permission_loss';
        provider.disconnect();
      }
    };
    provider.on('status', ({ status }: { status: string }) => { statuses.push(status); });
    await vi.waitFor(() => {
      expect(provider.synced).toBe(true);
      expect(controls).toContain('writable_admission');
    }, { timeout: 10_000 });
    typedFrame(doc, 'OLD_BUNDLE_DRAFT');
    await vi.waitFor(() => {
      expect(roomHtml(defaultRuntime(), seed.pageId)).toContain('OLD_BUNDLE_DRAFT');
    }, { timeout: 8_000 });
    confluence.handlers.update = () => 'reset';

    expect((await save(seed)).statusCode).toBe(500);

    await vi.waitFor(() => expect(readOnlyReason).toBe('permission_loss'), { timeout: 8_000 });
    expectUnknownThenCompatibilityCue(controls);
    await vi.waitFor(() => expect(provider.wsconnected).toBe(false), { timeout: 8_000 });
    // Disconnected for good, with its document intact: the draft it can download.
    expect(provider.shouldConnect).toBe(false);
    // The listener was attached after the first connection began: none followed it.
    expect(statuses).not.toContain('connecting');
    expect(yDocToHtml(doc)).toContain('OLD_BUNDLE_DRAFT');
    // Nothing reconnected behind the close: the room has no writer left.
    await vi.waitFor(() => {
      expect([...defaultRuntime().getRoom(seed.pageId)!.sockets.values()].filter((socket) => socket.writable))
        .toEqual([]);
    }, { timeout: 8_000 });
  });

  it('declares nothing for another kind of intent through the same procedure', async () => {
    // The marker statement names the collaborative commit kinds: an ordinary
    // save that lost its response is never marked, whoever asks.
    const seed = await seedPage();
    const foreign = await reservePageWriteIntent({
      pageIds: [seed.pageId],
      kind: 'pages.update.confluence',
      actorId: seed.saver.userId,
      effect: { effectClass: 'remote' },
    });
    await expect(runPageWriteIntentEffect(
      foreign,
      { kind: 'remote', completesRemoteWork: true },
      async () => { throw new Error('ordinary save lost its response'); },
    )).rejects.toThrow('ordinary save lost its response');

    await declareCollabCommitUnknown(foreign, () => undefined).record();

    expect(await commitIntents(seed.pageId)).toMatchObject([{ kind: 'pages.update.confluence', marked: false }]);
    expect(await durableState(seed.pageId)).toEqual({ state: 'none' });
    // Nothing is left to retry, and this process fences nothing for it.
    expect(processCollabCommitLatches.locallyUnknown(foreign.id)).toBe(false);
  });
});

describe.skipIf(!canRun)('a Save recovered as applied ends the document lineage (#2127)', () => {
  it.each(['plain', 'media'] as const)(
    'a fresh room after reconciled_applied seeds from the published body and its persist keeps it (%s)',
    async (variant) => {
      const media = variant === 'media';
      const seed = await seedPage({ media });
      const { pageId } = seed;
      const saver = await joinWritable(pageId, seed.saver.token);
      const lineage = (await persistedDoc(pageId))!;
      const releasePersists = await holdPersists();
      // The saver types the sentence this Save publishes. Its room cannot
      // persist it before the Save dispatches, and the Save fences it after.
      saver.ws.send(typedFrame(saver.doc, PUBLISHED_SENTINEL));
      await vi.waitFor(() => {
        expect(roomHtml(defaultRuntime(), pageId)).toContain(PUBLISHED_SENTINEL);
      }, { timeout: 8_000 });
      confluence.handlers.update = media
        // Confluence accepts the update; the saver loses access before the local publication.
        ? () => revokeSaverAccess(seed)
        // Confluence reads the update and drops the connection: the answer is lost.
        : () => 'reset';

      const response = await save(seed);

      expect(response.statusCode, response.body).toBe(media ? 409 : 500);
      if (media) expectUploadSent(seed);
      expectPageUpdateSent(seed);
      await releasePersists();
      confluence.handlers = {};
      const storage = sentStorage();
      const intentId = await pendingIntentId(pageId);
      if (media) await grantSpaceRead(seed.saver.userId, seed.spaceKey);
      else Object.assign(confluence.page(seed.confluenceId), { version: 5, title: 'Saved title', storage });
      // Confluence holds the version with the sentence; the durable document
      // of the old lineage does not.
      expect(storage).toContain(PUBLISHED_SENTINEL);
      expect(confluence.page(seed.confluenceId)).toMatchObject({ version: 5, storage });
      const before = (await persistedDoc(pageId))!;
      expect(before.docEpoch).toBe(lineage.docEpoch);
      expect(before.html).not.toContain(PUBLISHED_SENTINEL);
      await savingProcessGone(pageId, intentId);
      const admin = await createUser(`cu_admin_${entropy()}`, 'admin');

      const reconciled = await reconcileSave(intentId, admin);

      expect(reconciled.statusCode, reconciled.body).toBe(200);
      expect(reconciled.json()).toEqual({ intentId, status: 'reconciled_applied' });
      const rowAfterSettlement = await persistedDoc(pageId);
      const fresh = await joinWritable(pageId, seed.coEditor.token);
      fresh.ws.send(typedFrame(fresh.doc, 'FRESH_EDIT'));
      // The fresh room's timed persist wrote `body_html`.
      expect(await waitForDatabaseCondition(async () => (await bodyHtml(pageId)).includes('FRESH_EDIT'))).toBe(true);
      expect(await bodyHtml(pageId)).toContain(PUBLISHED_SENTINEL);
      // The settlement ended the old lineage; the join seeded a new one from the published body.
      expect(rowAfterSettlement).toBeNull();
      const after = (await persistedDoc(pageId))!;
      expect(after.docEpoch).not.toBe(lineage.docEpoch);
      expect(after.html).toContain(PUBLISHED_SENTINEL);
    },
    30_000,
  );

  it.each(['hint lost', 'hint delivered'] as const)(
    'a reader of a surviving room on another runtime is reset, and the writer demoted before keeps its own close (%s)',
    async (variant) => {
      vi.stubEnv('COLLAB_DEFERRED_RELEASE_RETRY_MS', '200');
      const seed = await seedPage();
      const { pageId } = seed;
      const podB = await otherRuntime(`recovered-survivor-${variant === 'hint lost' ? 'lost' : 'delivered'}`);
      const writer = await attachFake(podB, seed, 'survivor-writer');
      expect(writer.socket.controls()).toContain('writable_admission');
      const podBRoom = podB.getRoom(pageId)!;
      const podBAdmission = podBRoom.admission!.id;
      let persistErrorAtReaderClose: unknown;
      const reader = await attachFake(podB, seed, 'survivor-reader', {
        writable: false,
        onClose: () => { persistErrorAtReaderClose = podBRoom.persistError; },
      });
      const saver = await joinWritable(pageId, seed.saver.token);
      const releasePersists = await holdPersists();
      // The bus loses the sentence the saver types: pod B's room never holds it.
      const lostSync = loseSyncMessages(pageId);
      saver.ws.send(typedFrame(saver.doc, PUBLISHED_SENTINEL));
      await vi.waitFor(() => {
        expect(roomHtml(defaultRuntime(), pageId)).toContain(PUBLISHED_SENTINEL);
        expect(lostSync.lost()).toBeGreaterThan(0);
      }, { timeout: 8_000 });
      lostSync.restore();
      const put = confluence.gate('update');
      const saving = save(seed);
      await put.arrived;
      // Pod B's writer edits while the Save is pending: applied in memory, never published.
      expect(await podB.handleInboundFrame(pageId, writer.socket.id, typedFrame(new Y.Doc(), 'PEER_EDIT_WHILE_PENDING')))
        .toBe('ok');
      put.respond('reset');
      expect((await saving).statusCode).toBe(500);
      await releasePersists();
      const storage = sentStorage();
      // The writer is demoted with its own close; the reader is told and stays.
      await vi.waitFor(() => expect(writer.socket.closed()).toEqual(UNKNOWN_CLOSE), { timeout: 8_000 });
      expectUnknownThenCompatibilityCue(writer.socket.controls());
      await vi.waitFor(() => expect(reader.socket.controls()).toContain('commit_unknown'), { timeout: 8_000 });
      expect(reader.socket.closed()).toBeNull();
      // Neither pod B's surviving document nor the durable one holds the published sentence.
      expect(roomHtml(podB, pageId)).toContain('PEER_EDIT_WHILE_PENDING');
      expect(roomHtml(podB, pageId)).not.toContain(PUBLISHED_SENTINEL);
      expect((await persistedDoc(pageId))!.html).not.toContain(PUBLISHED_SENTINEL);
      Object.assign(confluence.page(seed.confluenceId), { version: 5, title: 'Saved title', storage });
      const intentId = await pendingIntentId(pageId);
      await fenceSavingRuntime(intentId);
      const hint = watchDeadlinePublishes('hint', { drop: variant === 'hint lost' });
      const info = vi.spyOn(logger, 'info');
      // The demoted writer's socket goes away: its room's last-writer release
      // waits for the pending Save, while the reader stays attached.
      await podB.detachSocket(pageId, writer.socket.id);
      expect(info.mock.calls.some((call) => call[1] === 'collab.release_deferred')).toBe(true);
      expect(podBRoom.deferredRelease).not.toBeNull();
      expect(podBRoom.admission?.id).toBe(podBAdmission);
      const published = await publishedHtml(seed, storage);
      const admin = await createUser(`cu_admin_${entropy()}`, 'admin');

      const reconciled = await reconcileSave(intentId, admin);

      expect(reconciled.statusCode, reconciled.body).toBe(200);
      expect(reconciled.json()).toEqual({ intentId, status: 'reconciled_applied' });
      // Pod B gave its admission up: by a retirement or by its flush.
      await vi.waitFor(async () => expect(await admissionReleased(podBAdmission)).toBe(true), { timeout: 20_000 });
      expect(await bodyHtml(pageId)).toBe(published);
      expect(published).toContain(PUBLISHED_SENTINEL);
      await vi.waitFor(() => expect(reader.socket.closed()).toEqual({ code: 1001, reason: 'doc_reset' }), {
        timeout: 8_000,
      });
      expect(reader.socket.controls()).toContain('doc_reset');
      // The writer demoted before keeps its single close and gets no reset.
      expect(writer.socket.closes()).toEqual([UNKNOWN_CLOSE]);
      expect(writer.socket.controls()).not.toContain('doc_reset');
      expect(hint.attempts()).toBe(1);
      if (variant === 'hint lost') {
        // Without the hint, pod B's deferred retry reached the epoch guard before the reader's reset.
        expect(persist.isCollabLineageChanged(persistErrorAtReaderClose)).toBe(true);
        expect(info.mock.calls.some((call) => call[1] === 'collab.persist_lineage_changed')).toBe(true);
      }
    },
    40_000,
  );

  it('reconciled_not_applied keeps the lineage and the deferred flush persists the room', async () => {
    vi.stubEnv('COLLAB_DEFERRED_RELEASE_RETRY_MS', '200');
    const seed = await seedPage();
    const { pageId } = seed;
    const a = await joinWritable(pageId, seed.saver.token);
    const b = await joinWritable(pageId, seed.coEditor.token);
    const lineage = (await persistedDoc(pageId))!;
    const put = confluence.gate('update');
    const saving = save(seed);
    await put.arrived;
    // An edit the room accepts while the Save is pending, before the demotion.
    b.ws.send(typedFrame(b.doc, 'ACCEPTED_BEFORE_DEMOTION'));
    expect(await tabSees(a, 'ACCEPTED_BEFORE_DEMOTION')).toBe(true);
    put.respond('reset');
    expect((await saving).statusCode).toBe(500);
    for (const tab of [a, b]) expect(await tab.closed).toEqual(UNKNOWN_CLOSE);
    const intentId = await pendingIntentId(pageId);
    await fenceSavingRuntime(intentId);
    // Another writer took the version this Save asked for.
    Object.assign(confluence.page(seed.confluenceId), {
      version: 5,
      title: 'Somebody else',
      storage: '<p>another writer took version 5</p>',
    });
    const admin = await createUser(`cu_admin_${entropy()}`, 'admin');

    const reconciled = await reconcileSave(intentId, admin);

    expect(reconciled.statusCode, reconciled.body).toBe(200);
    expect(reconciled.json()).toEqual({ intentId, status: 'reconciled_not_applied' });
    // The room's deferred release flushes its document once the intent settled.
    await vi.waitFor(async () => {
      expect(await bodyHtml(pageId)).toContain('ACCEPTED_BEFORE_DEMOTION');
    }, { timeout: 20_000 });
    expect((await persistedDoc(pageId))!.docEpoch).toBe(lineage.docEpoch);
  }, 30_000);

  it('a recovery whose publication fails after the lineage delete keeps the row, the epoch and the pending intent', async () => {
    const { seed, intentId, published } = await failedPlainSave();
    const { pageId } = seed;
    const podB = await otherRuntime('recovery-rollback-reader');
    const reader = await attachFake(podB, seed, 'rollback-reader', { writable: false });
    const before = (await persistedDoc(pageId))!;
    const bodyBefore = await bodyHtml(pageId);
    // Confluence still serves the applied version.
    Object.assign(confluence.page(seed.confluenceId), { version: 5, title: published.title, storage: published.storage });
    await fenceSavingRuntime(intentId);
    // The original writer loses its edit permission; the page's revisions do not change.
    await revokeSaverAccess(seed);
    const hint = watchDeadlinePublishes('hint');
    const admin = await createUser(`cu_admin_${entropy()}`, 'admin');

    const reconciled = await reconcileSave(intentId, admin);

    expect(reconciled.statusCode, reconciled.body).toBe(409);
    expect(reconciled.json().reason).toBe('intent_actor_authority_unavailable');
    const after = (await persistedDoc(pageId))!;
    expect(after.docEpoch).toBe(before.docEpoch);
    expect(after.docState.equals(before.docState)).toBe(true);
    expect(await bodyHtml(pageId)).toBe(bodyBefore);
    const intent = await query<{ status: string; claimed: boolean }>(
      'SELECT status, recovery_started_at IS NOT NULL AS claimed FROM page_write_intents WHERE id = $1',
      [intentId],
    );
    expect(intent.rows).toEqual([{ status: 'pending', claimed: true }]);
    expect(hint.attempts()).toBe(0);
    expect(reader.socket.closed()).toBeNull();
    expect(reader.socket.controls()).not.toContain('doc_reset');
  }, 30_000);

  it('a successful Save keeps the document lineage', async () => {
    const seed = await seedPage();
    const { pageId } = seed;
    const a = await joinWritable(pageId, seed.saver.token);
    const b = await joinWritable(pageId, seed.coEditor.token);
    const lineage = (await persistedDoc(pageId))!;
    a.ws.send(typedFrame(a.doc, 'SAVED_WITH_THE_ROOM'));
    expect(await tabSees(b, 'SAVED_WITH_THE_ROOM')).toBe(true);

    expect((await save(seed)).statusCode).toBe(200);

    await vi.waitFor(() => expect(controlTypes(b)).toContain('pages_version'), { timeout: 8_000 });
    b.ws.send(typedFrame(b.doc, 'AFTER_PAGES_VERSION'));
    expect(await tabSees(a, 'AFTER_PAGES_VERSION')).toBe(true);
    expect(await waitForDatabaseCondition(async () => (await bodyHtml(pageId)).includes('AFTER_PAGES_VERSION')))
      .toBe(true);
    expect((await persistedDoc(pageId))!.docEpoch).toBe(lineage.docEpoch);
    expect(defaultRuntime().getRoom(pageId)!.docEpoch).toBe(lineage.docEpoch);
    for (const tab of [a, b]) {
      expect(tab.closeInfo).toBeNull();
      expect(controlTypes(tab)).not.toContain('doc_reset');
    }
  }, 30_000);

  it('a writable peer of a Save whose receipt was recorded without a loss is reset at its next frame and never writes body_html', async () => {
    const seed = await seedPage();
    const { pageId } = seed;
    await joinWritable(pageId, seed.saver.token);
    const podB = await otherRuntime('receipt-first-peer');
    const writer = await attachFake(podB, seed, 'receipt-first-writer');
    const lineage = (await persistedDoc(pageId))!;
    // Confluence accepts the page; the saver loses access before the local publication.
    confluence.handlers.update = () => revokeSaverAccess(seed);
    const response = await save(seed);
    expect(response.statusCode).toBe(409);
    expect(response.json().reason).toBe('intent_actor_authority_unavailable');
    expectPageUpdateSent(seed);
    confluence.handlers = {};
    // A receipt and no loss: the peer stays writable and its edit is applied, its persist deferred.
    expect(await durableState(pageId)).toEqual({ state: 'none' });
    expect(await podB.handleInboundFrame(pageId, writer.socket.id, typedFrame(new Y.Doc(), 'PRE_PUBLICATION_EDIT')))
      .toBe('ok');
    // Pod B learns of the publication only at its next boundary.
    watchDeadlinePublishes('hint', { drop: true });
    await grantSpaceRead(seed.saver.userId, seed.spaceKey);
    const intentId = await pendingIntentId(pageId);
    await fenceSavingRuntime(intentId);
    const admin = await createUser(`cu_admin_${entropy()}`, 'admin');
    const reconciled = await reconcileSave(intentId, admin);
    expect(reconciled.statusCode, reconciled.body).toBe(200);
    expect(reconciled.json()).toEqual({ intentId, status: 'reconciled_applied' });
    const published = await publishedHtml(seed, sentStorage());
    const podBAdmission = podB.getRoom(pageId)!.admission!.id;
    const info = vi.spyOn(logger, 'info');

    const frame = await podB.handleInboundFrame(
      pageId,
      writer.socket.id,
      typedFrame(new Y.Doc(), 'POST_SETTLEMENT_EDIT'),
    );

    // Pod B either persisted or its writer was closed.
    await vi.waitFor(() => {
      const persisted = info.mock.calls.some((call) => call[1] === 'collab.persist');
      if (!persisted && writer.socket.closed() === null) throw new Error('pod B neither persisted nor closed its writer');
    }, { timeout: 10_000 });
    expect(await bodyHtml(pageId)).toBe(published);
    expect(frame).toBe('dropped');
    expect(roomHtml(podB, pageId)).not.toContain('POST_SETTLEMENT_EDIT');
    await vi.waitFor(() => expect(writer.socket.closed()).toEqual({ code: 1001, reason: 'doc_reset' }), {
      timeout: 8_000,
    });
    expect(writer.socket.controls()).toContain('doc_reset');
    await vi.waitFor(async () => expect(await admissionReleased(podBAdmission)).toBe(true), { timeout: 8_000 });
    const fresh = await joinWritable(pageId, seed.coEditor.token);
    expect(yDocToHtml(fresh.doc)).not.toContain('PRE_PUBLICATION_EDIT');
    expect((await persistedDoc(pageId))!.docEpoch).not.toBe(lineage.docEpoch);
  }, 30_000);

  describe('under a REPEATABLE READ database default', () => {
    it('a recovery still ends a lineage that a peer seeded while the recovery waited for the page lock', async () => {
      const seed = await seedPage();
      const { pageId } = seed;
      await repeatableReadDefault();
      const intentId = await dispatchedSaveWithReceipt(seed);
      expect(await persistedDoc(pageId)).toBeNull();
      expect(await durableState(pageId)).toEqual({ state: 'none' });
      await fenceSavingRuntime(intentId);
      const podB = await otherRuntime('isolation-seeding-pod');
      // The peer learns of the publication only at its next boundary.
      watchDeadlinePublishes('hint', { drop: true });
      const admin = await createUser(`cu_admin_${entropy()}`, 'admin');
      const gate = pauseLifecycleLock(pageId, { afterClaimCommit: true });
      const reconciling = gate.run(() => reconcilePageWriteIntent(intentId, {
        actorId: admin.userId,
        reason: 'Settle the collaborative Save whose receipt was recorded',
      }));
      reconciling.catch(() => undefined);
      await gate.reached;

      // The verification read its runtime row and waits before its page lock:
      // a writable peer joins and seeds the page's lineage meanwhile.
      const peer = await attachFake(podB, seed, 'isolation-seeding-peer');
      expect(peer.attached.writable).toBe(true);
      const seeded = (await persistedDoc(pageId))!;
      gate.resume();

      await expect(reconciling).resolves.toEqual({ intentId, status: 'reconciled_applied' });
      expect(await persistedDoc(pageId)).toBeNull();
      expect(await bodyHtml(pageId)).toBe(await publishedHtml(seed, `<p>${PUBLISHED_SENTINEL}</p>`));
      expect(await podB.handleInboundFrame(pageId, peer.socket.id, typedFrame(new Y.Doc(), 'PEER_AFTER_RECOVERY')))
        .toBe('dropped');
      await vi.waitFor(() => expect(peer.socket.closed()).toEqual({ code: 1001, reason: 'doc_reset' }), {
        timeout: 8_000,
      });
      expect(peer.socket.controls()).toContain('doc_reset');
      const fresh = await joinWritable(pageId, seed.coEditor.token);
      fresh.ws.send(typedFrame(fresh.doc, 'FRESH_AFTER_RECOVERY'));
      expect(await waitForDatabaseCondition(async () => (await bodyHtml(pageId)).includes('FRESH_AFTER_RECOVERY')))
        .toBe(true);
      expect(await bodyHtml(pageId)).toContain(PUBLISHED_SENTINEL);
      expect(await bodyHtml(pageId)).not.toContain('PEER_AFTER_RECOVERY');
      const lineage = (await persistedDoc(pageId))!;
      expect(lineage.docEpoch).not.toBe(seeded.docEpoch);
      expect(lineage.html).toContain(PUBLISHED_SENTINEL);
    }, 30_000);

    it('a frame that straddles the publication fails its epoch proof', async () => {
      const seed = await seedPage();
      const { pageId } = seed;
      await repeatableReadDefault();
      await joinWritable(pageId, seed.saver.token);
      const podB = await otherRuntime('isolation-straddling-pod');
      const peer = await attachFake(podB, seed, 'straddling-peer');
      const peerRoom = podB.getRoom(pageId)!;
      // Receipt first: Confluence accepts the page, the saver loses access before the local publication.
      confluence.handlers.update = () => revokeSaverAccess(seed);
      const response = await save(seed);
      expect(response.statusCode).toBe(409);
      expect(response.json().reason).toBe('intent_actor_authority_unavailable');
      confluence.handlers = {};
      await grantSpaceRead(seed.saver.userId, seed.spaceKey);
      const intentId = await pendingIntentId(pageId);
      await fenceSavingRuntime(intentId);
      // The peer is on another pod, and the bus loses the retire hint.
      watchDeadlinePublishes('hint', { drop: true });
      const gate = pauseLifecycleLock(pageId);
      const frame = gate.run(() => podB.handleInboundFrame(
        pageId,
        peer.socket.id,
        typedFrame(new Y.Doc(), 'STRADDLING_FRAME'),
      ));
      await gate.reached;
      const admin = await createUser(`cu_admin_${entropy()}`, 'admin');

      // The frame's fenced transaction read its runtime row; the recovery publishes and commits meanwhile.
      const reconciled = await reconcileSave(intentId, admin);
      expect(reconciled.statusCode, reconciled.body).toBe(200);
      expect(reconciled.json()).toEqual({ intentId, status: 'reconciled_applied' });
      gate.resume();

      expect(await frame).toBe('dropped');
      expect(yDocToHtml(peerRoom.doc)).not.toContain('STRADDLING_FRAME');
      expect(await bodyHtml(pageId)).not.toContain('STRADDLING_FRAME');
      await vi.waitFor(() => expect(peer.socket.closed()).toEqual({ code: 1001, reason: 'doc_reset' }), {
        timeout: 8_000,
      });
      // The retirement removes the room once its admission is released.
      await vi.waitFor(() => expect(podB.getRoom(pageId)).toBeUndefined(), { timeout: 8_000 });
    }, 30_000);
  });
});

describe.skipIf(!canRun)('dispatch lease (#2132)', () => {
  /** The registered fence of a runtime whose process this machine saw end. */
  function fenceTerminatedRuntime(runtimeId: string, admin: Account) {
    return app.inject({
      method: 'POST',
      url: `/api/admin/page-write-recovery/runtimes/${runtimeId}/fence`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: {
        mode: 'verified_local_termination',
        reason: 'The owner process of the Save was killed on this machine',
      },
    });
  }

  /** Nothing but the lease ended write authority: no marker, latch key, fence, quiescence or release. */
  async function expectOnlyTheLeaseInPlay(pageId: number, owner: OwnerProcess): Promise<void> {
    expect(await leaseRow(owner.intentId)).toMatchObject({ status: 'pending', marked: false, terminal: false });
    expect(await getRedisClient()!.exists(collabCommitUnknownKey(pageId))).toBe(0);
    const runtime = await query<{ fenced: boolean; quiesced: boolean }>(
      `SELECT fenced_at IS NOT NULL AS fenced, quiesced_at IS NOT NULL AS quiesced
         FROM page_writer_runtimes WHERE runtime_id = $1`,
      [owner.runtimeId],
    );
    expect(runtime.rows).toEqual([{ fenced: false, quiesced: false }]);
    const admissions = await admissionRows(pageId);
    expect(admissions.length).toBeGreaterThan(0);
    expect(admissions.filter((admission) => admission.released)).toEqual([]);
  }

  /** A writer's frame after the lease is refused, and its decision recorded the loss at or after the lease. */
  async function lossRecordedByFrame(tab: Tab, pageId: number, intentId: string, text: string) {
    tab.ws.send(typedFrame(tab.doc, text));
    await frameDecided(tab, defaultRuntime(), pageId, text);
    expect(tab.closeInfo).toEqual(UNKNOWN_CLOSE);
    expectUnknownThenCompatibilityCue(controlTypes(tab));
    expect(roomHtml(defaultRuntime(), pageId)).not.toContain(text);
    const ordered = await query<{ lost_after_lease: boolean | null }>(
      `SELECT remote_effect_lease_lost_at >= remote_effect_lease_expires_at AS lost_after_lease
         FROM page_write_intents WHERE id = $1`,
      [intentId],
    );
    expect(ordered.rows).toEqual([{ lost_after_lease: true }]);
    return leaseRow(intentId);
  }

  /** The route's own publication of the Save it answered 200 for. */
  async function expectPublishedByTheRoute(seed: Seed): Promise<void> {
    const page = await query<{ title: string; version: number; remote_version: number; body_storage: string }>(
      'SELECT title, version, remote_version, body_storage FROM pages WHERE id = $1',
      [seed.pageId],
    );
    expect(page.rows).toEqual([{ title: 'Saved title', version: 5, remote_version: 5, body_storage: sentStorage() }]);
  }

  it('a healthy Save longer than three lease periods keeps joins and frames writable on both runtimes', async () => {
    shortLease();
    const seed = await seedPage();
    const { pageId } = seed;
    const a = await joinWritable(pageId, seed.saver.token);
    const b = await joinWritable(pageId, seed.coEditor.token);
    const podB = await otherRuntime('healthy-long-save');
    const writer = await attachFake(podB, seed, 'healthy-long-save-writer');
    const held = confluence.gate('update');
    const saving = save(seed);
    try {
      await held.arrived;
      const intentId = await pendingIntentId(pageId);
      const atDispatch = (await leaseRow(intentId)).lease!;
      const sampler = sampleLease(intentId, 250);
      // Observed writable decisions on both runtimes across three lease periods.
      for (let period = 1; period <= 3; period += 1) {
        await databaseClockPassed(atDispatch, period * LEASE_TTL_MS);
        a.ws.send(typedFrame(a.doc, `HEALTHY_TAB_${period}`));
        expect(await tabSees(b, `HEALTHY_TAB_${period}`)).toBe(true);
        expect(await podB.handleInboundFrame(pageId, writer.socket.id, typedFrame(new Y.Doc(), `HEALTHY_POD_${period}`)))
          .toBe('ok');
        expect(await tabSees(a, `HEALTHY_POD_${period}`)).toBe(true);
        await joinWritable(pageId, seed.coEditor.token);
      }
      expect(expectLeaseContinuity(await sampler.stop())).toBeGreaterThanOrEqual(3);

      held.respond();
      expect((await saving).statusCode).toBe(200);
      for (const tab of [a, b]) {
        expect(tab.closeInfo).toBeNull();
        expect(controlTypes(tab)).not.toContain('commit_unknown');
      }
      expect(writer.socket.controls()).not.toContain('commit_unknown');
      expect(await leaseRow(intentId)).toMatchObject({ status: 'completed', lost: null });
    } finally {
      held.respond();
      await saving;
    }
  }, 120_000);

  it('an owner that cannot renew still finishes its Save: peers lose authority at the first decision after the lease, the update is answered 200 and published', async () => {
    shortLease();
    const seed = await seedPage();
    const { pageId } = seed;
    const a = await joinWritable(pageId, seed.saver.token);
    const b = await joinWritable(pageId, seed.coEditor.token);
    const renewals = rejectStatements(RENEWAL_STATEMENT);
    const warn = vi.spyOn(logger, 'warn');
    const held = confluence.gate('update');
    const saving = save(seed);
    try {
      await held.arrived;
      const intentId = await pendingIntentId(pageId);
      const lease = (await leaseRow(intentId)).lease!;
      await databaseClockPassed(lease, 0);

      const lost = await lossRecordedByFrame(b, pageId, intentId, 'AFTER_THE_UNRENEWED_LEASE');
      expect(renewals.rejected()).toBeGreaterThan(0);
      expect((await joinTab(pageId, seed.coEditor.token)).outcome).toBe('commit_unknown');
      // The owner renews again: the loss stays, and the lease does not move.
      renewals.lift();
      await vi.waitFor(() => expect(logged(warn, 'collab.commit_lease_renewal_refused')).toBe(1), { timeout: 10_000 });
      expect((await leaseRow(intentId)).lease).toBe(lost.lease);

      held.respond();
      const response = await saving;

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ pushedToConfluence: true, version: 5 });
      expectPageUpdateSent(seed);
      await expectPublishedByTheRoute(seed);
      const row = await leaseRow(intentId);
      expect(row).toMatchObject({ status: 'completed', terminal: true, marked: false, lost: lost.lost });
      // Settled: a new join is writable; the demoted tabs stay closed with their draft.
      await joinWritable(pageId, seed.coEditor.token);
      expect([a.closeInfo, b.closeInfo]).toEqual([UNKNOWN_CLOSE, UNKNOWN_CLOSE]);
      expect(yDocToHtml(b.doc)).toContain('AFTER_THE_UNRENEWED_LEASE');
    } finally {
      held.respond();
      await saving;
    }
  }, 60_000);

  it('a media Save whose upload completes after the loss still starts its page update and completes', async () => {
    shortLease();
    const seed = await seedPage({ media: true });
    const { pageId } = seed;
    await joinWritable(pageId, seed.saver.token);
    const b = await joinWritable(pageId, seed.coEditor.token);
    rejectStatements(RENEWAL_STATEMENT);
    const upload = confluence.gate('upload');
    const update = confluence.gate('update');
    const saving = save(seed);
    try {
      await upload.arrived;
      const intentId = await pendingIntentId(pageId);
      await databaseClockPassed((await leaseRow(intentId)).lease!, 0);
      const lost = await lossRecordedByFrame(b, pageId, intentId, 'DURING_THE_UPLOAD');

      upload.respond();
      // The receipt of the upload is recorded and the next phase starts: no refusal.
      await update.arrived;
      expect((await leaseRow(intentId)).lease).toBe(lost.lease);
      expect((await joinTab(pageId, seed.coEditor.token)).outcome).toBe('commit_unknown');
      update.respond();
      const response = await saving;

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ pushedToConfluence: true, version: 5 });
      expectUploadSent(seed);
      expectPageUpdateSent(seed);
      await expectPublishedByTheRoute(seed);
      expect(await leaseRow(intentId)).toMatchObject({ status: 'completed', terminal: true, lost: lost.lost });
      await joinWritable(pageId, seed.coEditor.token);
    } finally {
      upload.respond();
      update.respond();
      await saving;
    }
  }, 60_000);

  it('a receipt recorded after the loss keeps the page read-only when local publication fails; applied reconciliation ends the lineage', async () => {
    shortLease();
    const seed = await seedPage();
    const { pageId } = seed;
    await joinWritable(pageId, seed.saver.token);
    const b = await joinWritable(pageId, seed.coEditor.token);
    const reader = await attachFake(defaultRuntime(), seed, 'receipt-after-loss-reader', { writable: false });
    const podB = await otherRuntime('receipt-after-loss-pod');
    const podBWriter = await attachFake(podB, seed, 'receipt-after-loss-pod-writer');
    const lineage = (await persistedDoc(pageId))!;
    // Pod B learns of the loss only at its next frame.
    watchDeadlinePublishes('cue', { drop: true });
    rejectStatements(RENEWAL_STATEMENT);
    const held = confluence.gate('update');
    // Confluence accepts the page; the saver loses access before the local publication.
    confluence.handlers.update = () => revokeSaverAccess(seed);
    const saving = save(seed);
    await held.arrived;
    const intentId = await pendingIntentId(pageId);
    try {
      await databaseClockPassed((await leaseRow(intentId)).lease!, 0);
      await lossRecordedByFrame(b, pageId, intentId, 'BEFORE_THE_RECEIPT');
      held.respond();
      const response = await saving;
      expect(response.statusCode).toBe(409);
      expect(response.json().reason).toBe('intent_actor_authority_unavailable');
    } finally {
      held.respond();
      await saving;
    }

    // Receipt and loss: unknown, unlike a receipt without a loss.
    expect(await leaseRow(intentId)).toMatchObject({ status: 'pending', terminal: true });
    expect(await durableState(pageId)).toEqual({ state: 'unknown', intentId });
    expect((await joinTab(pageId, seed.coEditor.token)).outcome).toBe('commit_unknown');
    expect(await podB.handleInboundFrame(pageId, podBWriter.socket.id, typedFrame(new Y.Doc(), 'POD_B_AFTER_RECEIPT')))
      .toBe('dropped');
    expect(podBWriter.socket.closed()).toEqual(UNKNOWN_CLOSE);

    confluence.handlers = {};
    await grantSpaceRead(seed.saver.userId, seed.spaceKey);
    await fenceSavingRuntime(intentId);
    const admin = await createUser(`cu_admin_${entropy()}`, 'admin');
    const reconciled = await reconcileSave(intentId, admin);
    expect(reconciled.statusCode, reconciled.body).toBe(200);
    expect(reconciled.json()).toEqual({ intentId, status: 'reconciled_applied' });
    expect(await persistedDoc(pageId)).toBeNull();
    expect(await bodyHtml(pageId)).toBe(await publishedHtml(seed, sentStorage()));
    await vi.waitFor(() => expect(reader.socket.closed()).toEqual({ code: 1001, reason: 'doc_reset' }), {
      timeout: 8_000,
    });
    expect(reader.socket.controls()).toContain('doc_reset');
    await joinWritable(pageId, seed.coEditor.token);
    expect((await persistedDoc(pageId))!.docEpoch).not.toBe(lineage.docEpoch);
  }, 60_000);

  describe('owner process (#2132)', () => {
    it.each(['frame', 'join'] as const)(
      'a SIGKILLed owner: the first %s after its last lease statement plus the TTL is refused, with no marker, Redis key, cue, fence or quiescence in play',
      async (decision) => {
        shortLease();
        const seed = await seedPage();
        const { pageId } = seed;
        const a = await joinWritable(pageId, seed.saver.token);
        const b = await joinWritable(pageId, seed.coEditor.token);
        const podB = await otherRuntime(`sigkill-pod-b-${decision}`);
        const writer = await attachFake(podB, seed, `sigkill-pod-b-writer-${decision}`);
        const cues = watchDeadlinePublishes('cue', { drop: true });
        const warn = vi.spyOn(logger, 'warn');
        const owner = await startOwnerProcess(seed);
        await owner.next('dispatched');
        // While the owner lives, every writer of both runtimes is writable.
        a.ws.send(typedFrame(a.doc, 'WHILE_THE_OWNER_LIVES'));
        expect(await tabSees(b, 'WHILE_THE_OWNER_LIVES')).toBe(true);
        expect(await podB.handleInboundFrame(pageId, writer.socket.id, typedFrame(new Y.Doc(), 'POD_B_WHILE_ALIVE')))
          .toBe('ok');

        await owner.kill();
        const tExit = await databaseNow();
        await databaseClockPassed(tExit, LEASE_TTL_MS);

        if (decision === 'frame') {
          a.ws.send(typedFrame(a.doc, 'AFTER_THE_BOUND'));
          await frameDecided(a, defaultRuntime(), pageId, 'AFTER_THE_BOUND');
          expect(a.closeInfo).toEqual(UNKNOWN_CLOSE);
          expect(roomHtml(defaultRuntime(), pageId)).not.toContain('AFTER_THE_BOUND');
          expectUnknownThenCompatibilityCue(controlTypes(a));
        } else {
          const late = await joinTab(pageId, seed.coEditor.token);
          expect(late.outcome).toBe('commit_unknown');
          expect(controlTypes(late.tab)).not.toContain('writable_admission');
        }
        await expectOnlyTheLeaseInPlay(pageId, owner);
        await expectLossWithinBound(owner.intentId, tExit);
        expect(logged(warn, 'collab.commit_lease_lost')).toBe(1);
        // The decision that recorded the loss published the cue; the bus lost it.
        expect(cues.attempts()).toBe(1);
        // Pod B is refused through its own fence, without a second loss decision.
        expect(await podB.handleInboundFrame(pageId, writer.socket.id, typedFrame(new Y.Doc(), 'POD_B_AFTER_BOUND')))
          .toBe('dropped');
        expect(writer.socket.closed()).toEqual(UNKNOWN_CLOSE);
        expect(roomHtml(podB, pageId)).not.toContain('POD_B_AFTER_BOUND');
        expect(logged(warn, 'collab.commit_lease_lost')).toBe(1);
      },
      60_000,
    );

    it('a frame waiting for the page lifecycle lock across the bound is refused once it reads after it', async () => {
      shortLease();
      const seed = await seedPage();
      const { pageId } = seed;
      const a = await joinWritable(pageId, seed.saver.token);
      const owner = await startOwnerProcess(seed);
      await owner.next('dispatched');
      const lock = await holdLifecycleLock(pageId);
      a.ws.send(typedFrame(a.doc, 'WAITED_ACROSS_THE_BOUND'));
      expect(await lock.waiters(1)).toBe(true);

      await owner.kill();
      const tExit = await databaseNow();
      await databaseClockPassed(tExit, LEASE_TTL_MS);
      await lock.release();

      await frameDecided(a, defaultRuntime(), pageId, 'WAITED_ACROSS_THE_BOUND');
      expect(a.closeInfo).toEqual(UNKNOWN_CLOSE);
      expect(roomHtml(defaultRuntime(), pageId)).not.toContain('WAITED_ACROSS_THE_BOUND');
      await expectLossWithinBound(owner.intentId, tExit);
    }, 60_000);

    it('an owner cut off from PostgreSQL: the first frame after its last lease statement plus the TTL is refused on another process', async () => {
      shortLease();
      const seed = await seedPage();
      const { pageId } = seed;
      const a = await joinWritable(pageId, seed.saver.token);
      const b = await joinWritable(pageId, seed.coEditor.token);
      const proxy = await startPostgresWireProxy();
      onTestFinished(() => proxy.close());
      const owner = await startOwnerProcess(seed, { postgresUrl: proxy.url });
      await owner.next('dispatched');

      proxy.partition();
      const tCut = await databaseNow();
      // The partition, observed independently of the version: a fresh
      // connection of the owner is accepted by the proxy and never reaches
      // PostgreSQL, while this process's own connection works.
      owner.send('probe');
      expect((await owner.next('probe')).outcome).not.toBe('connected');
      expect(proxy.stats.applicationsAcceptedWhilePartitioned).toContain(OWNER_PROBE_APPLICATION);
      expect(proxy.stats.bytesForwardedUpstreamWhilePartitioned).toBe(0);
      expect((await query<{ up: number }>('SELECT 1 AS up')).rows).toEqual([{ up: 1 }]);
      expect([a.closeInfo, b.closeInfo]).toEqual([null, null]);
      await databaseClockPassed(tCut, LEASE_TTL_MS);

      a.ws.send(typedFrame(a.doc, 'AFTER_THE_CUT'));
      await frameDecided(a, defaultRuntime(), pageId, 'AFTER_THE_CUT');
      expect(a.closeInfo).toEqual(UNKNOWN_CLOSE);
      expect(roomHtml(defaultRuntime(), pageId)).not.toContain('AFTER_THE_CUT');
      const late = await joinTab(pageId, seed.coEditor.token);
      expect(late.outcome).toBe('commit_unknown');
      expect(controlTypes(late.tab)).not.toContain('writable_admission');
      expect(proxy.stats.bytesForwardedUpstreamWhilePartitioned).toBe(0);
      await expectLossWithinBound(owner.intentId, tCut);
    }, 60_000);

    it('a receipt with no loss and a dead owner: a writable peer that edits before the publishing transaction is reset, and the next join seeds the published body', async () => {
      const seed = await seedPage();
      const { pageId } = seed;
      const a = await joinWritable(pageId, seed.saver.token);
      const b = await joinWritable(pageId, seed.coEditor.token);
      const lineage = (await persistedDoc(pageId))!;
      const owner = await startOwnerProcess(seed, { defaultLease: true });
      await owner.next('dispatched');
      confluenceAppliedTheSave(seed);
      owner.send('finish');
      await owner.next('receipt');
      await owner.kill();
      // A receipt and no loss: the writers stay writable (Q1) and type.
      expect(await durableState(pageId)).toEqual({ state: 'none' });
      a.ws.send(typedFrame(a.doc, 'PEER_EDIT_BEFORE_PUBLICATION'));
      expect(await tabSees(b, 'PEER_EDIT_BEFORE_PUBLICATION')).toBe(true);
      const admin = await createUser(`cu_admin_${entropy()}`, 'admin');
      const fenced = await fenceTerminatedRuntime(owner.runtimeId, admin);
      expect(fenced.statusCode, fenced.body).toBe(200);
      const info = vi.spyOn(logger, 'info');
      const reconciled = await reconcileSave(owner.intentId, admin);
      expect(reconciled.statusCode, reconciled.body).toBe(200);
      expect(reconciled.json()).toEqual({ intentId: owner.intentId, status: 'reconciled_applied' });
      const published = await publishedHtml(seed, PUBLISHED_STORAGE);

      // A writer sends one more frame, unless the retire hint has reset it already.
      if (b.ws.readyState === WebSocket.OPEN) b.ws.send(typedFrame(b.doc, 'PEER_EDIT_AFTER_PUBLICATION'));
      await vi.waitFor(() => {
        const persisted = info.mock.calls.some((call) => call[1] === 'collab.persist');
        if (!persisted && b.closeInfo === null) throw new Error('the room neither persisted nor closed its writer');
      }, { timeout: 10_000 });

      expect(await bodyHtml(pageId)).toBe(published);
      for (const tab of [a, b]) {
        expect(await tab.closed).toEqual({ code: 1001, reason: 'doc_reset' });
        expect(controlTypes(tab)).toContain('doc_reset');
      }
      const fresh = await joinWritable(pageId, seed.coEditor.token);
      expect(yDocToHtml(fresh.doc)).toContain(PUBLISHED_SENTINEL);
      expect((await persistedDoc(pageId))!.docEpoch).not.toBe(lineage.docEpoch);
    }, 60_000);

    it('a frame that read before the bound and commits after it is applied, and the loss COMMIT follows it', async () => {
      shortLease();
      const seed = await seedPage();
      const { pageId } = seed;
      const a = await joinWritable(pageId, seed.saver.token);
      const b = await joinWritable(pageId, seed.coEditor.token);
      const owner = await startOwnerProcess(seed);
      await owner.next('dispatched');
      // The first frame reads the commit state while the owner lives; its COMMIT waits.
      const commit = pauseCommitAfterStateRead();
      a.ws.send(typedFrame(a.doc, 'READ_BEFORE_THE_BOUND'));
      const pausedPid = await commit.reached;
      await owner.kill();
      await databaseClockPassed((await leaseRow(owner.intentId)).lease!, 0);
      b.ws.send(typedFrame(b.doc, 'READ_AFTER_THE_BOUND'));
      expect(await waitForDatabaseCondition(async () => (await query<{ waiting: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))
         ) AS waiting`,
        [pausedPid],
      )).rows[0]!.waiting)).toBe(true);
      const tRelease = await databaseNow();

      commit.release();

      await frameDecided(b, defaultRuntime(), pageId, 'READ_AFTER_THE_BOUND');
      expect(b.closeInfo).toEqual(UNKNOWN_CLOSE);
      expect(roomHtml(defaultRuntime(), pageId)).not.toContain('READ_AFTER_THE_BOUND');
      expect(roomHtml(defaultRuntime(), pageId)).toContain('READ_BEFORE_THE_BOUND');
      expect(yDocToHtml(b.doc)).toContain('READ_BEFORE_THE_BOUND');
      const order = await query<{ loss_after_release: boolean | null }>(
        `SELECT remote_effect_lease_lost_at > $2::timestamptz AS loss_after_release
           FROM page_write_intents WHERE id = $1`,
        [owner.intentId, tRelease],
      );
      expect(order.rows).toEqual([{ loss_after_release: true }]);
    }, 60_000);

    /** P-4's setup through its refusal, without the probe: the cut owner's loss is recorded by a frame of `tab`. */
    async function cutOffOwnerLosesItsLease(seed: Seed, tab: Tab) {
      const proxy = await startPostgresWireProxy();
      onTestFinished(() => proxy.close());
      const owner = await startOwnerProcess(seed, { postgresUrl: proxy.url });
      await owner.next('dispatched');
      proxy.partition();
      const tCut = await databaseNow();
      // The renewer's replacement connections are accepted and held; nothing reaches PostgreSQL.
      await vi.waitFor(() => expect(proxy.stats.acceptedWhilePartitioned).toBeGreaterThanOrEqual(1), {
        timeout: 20_000,
      });
      expect(proxy.stats.applicationsAcceptedWhilePartitioned).not.toContain(OWNER_PROBE_APPLICATION);
      expect(proxy.stats.bytesForwardedUpstreamWhilePartitioned).toBe(0);
      await databaseClockPassed(tCut, LEASE_TTL_MS);
      const lost = await lossRecordedByFrame(tab, seed.pageId, owner.intentId, 'AFTER_THE_CUT');
      await expectLossWithinBound(owner.intentId, tCut);
      expect(proxy.stats.bytesForwardedUpstreamWhilePartitioned).toBe(0);
      proxy.restore();
      // Reconnected, the owner cannot renew: the loss stays and the lease does not move.
      await owner.logged('collab.commit_lease_renewal_refused');
      expect((await leaseRow(owner.intentId)).lease).toBe(lost.lease);
      return owner;
    }

    it('a cut-off owner cannot renew after reconnecting, its receipt keeps the page unknown, and its settlement re-opens it', async () => {
      shortLease();
      const seed = await seedPage();
      const { pageId } = seed;
      const a = await joinWritable(pageId, seed.saver.token);
      const owner = await cutOffOwnerLosesItsLease(seed, a);

      owner.send('finish');
      await owner.next('receipt');
      expect(await leaseRow(owner.intentId)).toMatchObject({ status: 'pending', terminal: true });
      expect(await durableState(pageId)).toEqual({ state: 'unknown', intentId: owner.intentId });
      expect((await joinTab(pageId, seed.coEditor.token)).outcome).toBe('commit_unknown');

      owner.send('complete');
      await owner.next('settled');
      expect(await durableState(pageId)).toEqual({ state: 'none' });
      await joinWritable(pageId, seed.coEditor.token);
    }, 90_000);

    it('a receipt recorded behind a loss, then the owner dies: editors stay read-only until a verified-termination fence and an applied reconciliation end the lineage', async () => {
      shortLease();
      const seed = await seedPage();
      const { pageId } = seed;
      const a = await joinWritable(pageId, seed.saver.token);
      const reader = await attachFake(defaultRuntime(), seed, 'dead-after-receipt-reader', { writable: false });
      const podB = await otherRuntime('dead-after-receipt-pod');
      const podBWriter = await attachFake(podB, seed, 'dead-after-receipt-pod-writer');
      // Pod B learns of the loss only at its next frame.
      watchDeadlinePublishes('cue', { drop: true });
      const lineage = (await persistedDoc(pageId))!;
      const owner = await cutOffOwnerLosesItsLease(seed, a);
      confluenceAppliedTheSave(seed);
      owner.send('finish');
      await owner.next('receipt');
      await owner.kill();

      expect((await joinTab(pageId, seed.coEditor.token)).outcome).toBe('commit_unknown');
      expect(await podB.handleInboundFrame(pageId, podBWriter.socket.id, typedFrame(new Y.Doc(), 'POD_B_AFTER_DEATH')))
        .toBe('dropped');
      expect(podBWriter.socket.closed()).toEqual(UNKNOWN_CLOSE);
      const admin = await createUser(`cu_admin_${entropy()}`, 'admin');
      const fenced = await fenceTerminatedRuntime(owner.runtimeId, admin);
      expect(fenced.statusCode, fenced.body).toBe(200);
      const reconciled = await reconcileSave(owner.intentId, admin);
      expect(reconciled.statusCode, reconciled.body).toBe(200);
      expect(reconciled.json()).toEqual({ intentId: owner.intentId, status: 'reconciled_applied' });

      expect(await persistedDoc(pageId)).toBeNull();
      expect(await bodyHtml(pageId)).toBe(await publishedHtml(seed, PUBLISHED_STORAGE));
      await vi.waitFor(() => expect(reader.socket.closed()).toEqual({ code: 1001, reason: 'doc_reset' }), {
        timeout: 8_000,
      });
      const fresh = await joinWritable(pageId, seed.coEditor.token);
      expect(yDocToHtml(fresh.doc)).toContain(PUBLISHED_SENTINEL);
      expect((await persistedDoc(pageId))!.docEpoch).not.toBe(lineage.docEpoch);
      // The tab demoted earlier keeps its draft and its one close.
      expect(a.closeInfo).toEqual(UNKNOWN_CLOSE);
      expect(controlTypes(a)).not.toContain('doc_reset');
      expect(yDocToHtml(a.doc)).toContain('AFTER_THE_CUT');
    }, 90_000);
  });

  describe('isolation (R13)', () => {
    it.each(['frame', 'final join step'] as const)(
      'with REPEATABLE READ as the database default, a %s whose snapshot predates the dispatch is refused once the #2035 marker has committed',
      async (decision) => {
        const seed = await seedPage();
        const { pageId } = seed;
        await repeatableReadDefault();
        const podId = `isolation-marker-${decision === 'frame' ? 'frame' : 'join'}`;
        const podB = await otherRuntime(podId);
        const first = await attachFake(podB, seed, 'isolation-marker-writer');
        // The decision has read its runtime row and waits before its hierarchy lock.
        const gate = pauseHierarchyLock({ armed: decision === 'frame' });
        const framed = decision === 'frame'
          ? gate.run(() => podB.handleInboundFrame(pageId, first.socket.id, typedFrame(new Y.Doc(), 'BEFORE_DISPATCH')))
          : null;
        let joining: Promise<{ socket: FakeSocket; attached: CollabSocket }> | null = null;
        if (decision === 'final join step') {
          const paused = pauseJoinAtBookkeeping(podId, 'isolation-final-step');
          joining = gate.run(() => attachFake(podB, seed, 'isolation-final-step'));
          await paused.reached;
          gate.arm();
          paused.resume();
        }
        void framed?.catch(() => undefined);
        void joining?.catch(() => undefined);
        await gate.reached;

        // On other sessions: the owner reserves, dispatches and fails, and proves its marker by its own read.
        const intent = await reservePageWriteIntent({
          pageIds: [pageId],
          kind: 'collab.commit.confluence',
          actorId: seed.saver.userId,
          effect: publishedCollabCommit(seed).effect,
        });
        await expect(runPageWriteIntentEffect(
          intent,
          { kind: 'remote', completesRemoteWork: true },
          async () => { throw new Error('connection reset after the request was sent'); },
        )).rejects.toThrow('connection reset after the request was sent');
        await declareCollabCommitUnknown(intent, () => undefined).record();
        expect(await durableState(pageId)).toEqual({ state: 'unknown', intentId: intent.id });
        gate.resume();

        if (framed) {
          expect(await framed).toBe('dropped');
          expect(roomHtml(podB, pageId)).not.toContain('BEFORE_DISPATCH');
          expect(first.socket.closed()).toEqual(UNKNOWN_CLOSE);
        }
        if (joining) {
          const { socket, attached } = await joining;
          expect(attached.writable).toBe(false);
          expect(socket.controls()).not.toContain('writable_admission');
          expectUnknownThenCompatibilityCue(socket.controls());
        }
        expect(gate.isolation()).toBe('read committed');
      },
      30_000,
    );

    it('with REPEATABLE READ as the database default, a frame whose snapshot predates the dispatch is refused once another session recorded the loss', async () => {
      // No renewal runs: the test expires the lease itself.
      vi.stubEnv('COLLAB_COMMIT_LEASE_RENEW_MS', '600000');
      const seed = await seedPage();
      const { pageId } = seed;
      await repeatableReadDefault();
      const podB = await otherRuntime('isolation-loss');
      const first = await attachFake(podB, seed, 'isolation-loss-writer');
      const local = await attachFake(defaultRuntime(), seed, 'isolation-loss-local');
      const gate = pauseHierarchyLock();
      const framed = gate.run(() => podB.handleInboundFrame(pageId, first.socket.id, typedFrame(new Y.Doc(), 'BEFORE_DISPATCH')));
      framed.catch(() => undefined);
      await gate.reached;

      // On other sessions: the owner dispatches, its lease expires, and a decision on this runtime records the loss.
      const intent = await reservePageWriteIntent({
        pageIds: [pageId],
        kind: 'collab.commit.confluence',
        actorId: seed.saver.userId,
        effect: publishedCollabCommit(seed).effect,
      });
      const finish = Promise.withResolvers<void>();
      onTestFinished(() => finish.resolve());
      const running = runPageWriteIntentEffect(
        intent,
        { kind: 'remote', completesRemoteWork: true, terminalResult: () => acceptedReceipt(seed) },
        () => finish.promise,
      );
      running.catch(() => undefined);
      expect(await waitForDatabaseCondition(async () => (await leaseRow(intent.id)).lease !== null)).toBe(true);
      await query(
        `UPDATE page_write_intents SET remote_effect_lease_expires_at = clock_timestamp() - interval '1 second'
          WHERE id = $1`,
        [intent.id],
      );
      expect(await defaultRuntime().handleInboundFrame(pageId, local.socket.id, typedFrame(new Y.Doc(), 'LOCAL_AFTER')))
        .toBe('dropped');
      expect(local.socket.closed()).toEqual(UNKNOWN_CLOSE);
      const lost = (await leaseRow(intent.id)).lost;
      expect(lost).not.toBeNull();
      gate.resume();

      expect(await framed).toBe('dropped');
      expect(roomHtml(podB, pageId)).not.toContain('BEFORE_DISPATCH');
      expect(first.socket.closed()).toEqual(UNKNOWN_CLOSE);
      expect((await leaseRow(intent.id)).lost).toBe(lost);
      expect(gate.isolation()).toBe('read committed');
      finish.resolve();
      await running;
    }, 30_000);
  });
});
