/**
 * Redis fan-out + live-room guard for the collab gateway (#1444).
 *
 * Real Redis via test-redis-helper.ts. Two isolated runtimes stand in for
 * two pods: a delayed second subscriber must still converge, and applying
 * with origin `'redis'` must not republish.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, onTestFinished } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createClient, type RedisClientType } from 'redis';
import { isRedisAvailable } from '../../test-redis-helper.js';
import {
  isDbAvailable,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
} from '../../test-db-helper.js';
import { getPool, query } from '../db/postgres.js';
import { COLLAB_INIT_LOCK_KEY, PAGE_LIFECYCLE_LOCK_KEY } from '../db/advisory-locks.js';
import { logger } from '../utils/logger.js';
import type { WebSocket } from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import {
  createCollabRuntime,
  collabDocChannel,
  deferredReleaseDelayMs,
  COLLAB_ACTIVE_TTL_SEC,
  COLLAB_EMPTY_ROOM_GRACE_MS,
  COLLAB_IMAGE_MARKER_ORIGIN,
  COLLAB_READONLY_DROP_LIMIT,
  COLLAB_TASK_ID_ORIGIN,
  type CollabRoom,
  type CollabRuntime,
  type CollabInboundResult,
} from './collab-room-service.js';
import { assertNoLiveCollabRoom, isLiveCollabRoom } from './collab-guard.js';
import { setRedisClient } from './redis-cache.js';
import * as persist from './collab-persistence.js';
import {
  admitPageRuntime,
  cancelPageWriteIntentBeforeEffect,
  PageWriteError,
  releasePageRuntime,
  reservePageWriteIntent,
  withPageWriteTransaction,
} from './page-write-admission.js';
import { collabTaskItems, yDocToHtml } from './collab-schema.js';
import { confluenceToHtml, htmlToConfluence } from './content-converter.js';
import type * as PageBaselineServiceModule from './page-baseline-service.js';
import type * as PageBaselineGovernanceModule from './page-baseline-governance.js';

const redisAvailable = await isRedisAvailable();
const dbAvailable = await isDbAvailable();
const canRun = redisAvailable && dbAvailable;
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const SYSTEM_ADMIN = '33333333-3333-4333-8333-333333333333';

let main: RedisClientType | null = null;
let runtimeA: CollabRuntime | null = null;
let runtimeB: CollabRuntime | null = null;
const usedPageIds: number[] = [];
let availablePageIds: number[] = [];
let attachmentsDir: string | null = null;
let freezePage: typeof PageBaselineServiceModule.freezePage;
let unfreezePage: typeof PageBaselineServiceModule.unfreezePage;
let previewPageBaseline: typeof PageBaselineServiceModule.previewPageBaseline;
let setPageBaselineCreationEnabled: typeof PageBaselineServiceModule.setPageBaselineCreationEnabled;
let resetPageBaselineGovernanceForTests:
  typeof PageBaselineGovernanceModule._resetPageBaselineGovernanceForTests;

function nextPageId(): number {
  const id = availablePageIds.shift();
  if (!id) throw new Error('test page pool exhausted');
  usedPageIds.push(id);
  return id;
}

function stubWs(onClose?: (code: number, reason: string) => void): WebSocket {
  return {
    readyState: 1,
    send() {},
    close(code?: number, reason?: string) {
      onClose?.(code ?? 1005, String(reason ?? ''));
    },
  } as unknown as WebSocket;
}

function encodeAwarenessFrame(state: Record<string, unknown>): { frame: Uint8Array; clientID: number } {
  const doc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(doc);
  awareness.setLocalState(state);
  const update = awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]);
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint8Array(encoder, update);
  const frame = encoding.toUint8Array(encoder);
  const clientID = doc.clientID;
  awareness.destroy();
  doc.destroy();
  return { frame, clientID };
}

function encodeSyncStep1(doc: Y.Doc): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 0);
  syncProtocol.writeSyncStep1(encoder, doc);
  return encoding.toUint8Array(encoder);
}

function encodeRejectedSyncSubtype(subtype: 1 | 2): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 0);
  encoding.writeVarUint(encoder, subtype);
  return encoding.toUint8Array(encoder);
}

function encodeSyncUpdate(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 0);
  encoding.writeVarUint(encoder, 2);
  encoding.writeVarUint8Array(encoder, update);
  return encoding.toUint8Array(encoder);
}

function decodeControlFrames(frames: Uint8Array[]): Array<Record<string, unknown>> {
  const controls: Array<Record<string, unknown>> = [];
  for (const frame of frames) {
    const decoder = decoding.createDecoder(frame);
    if (decoding.readVarUint(decoder) !== 4) continue;
    controls.push(JSON.parse(
      decoding.readVarString(decoder),
    ) as Record<string, unknown>);
  }
  return controls;
}

function appendParagraph(doc: Y.Doc, text: string): void {
  doc.transact(() => {
    const paragraph = new Y.XmlElement('paragraph');
    const content = new Y.XmlText();
    content.insert(0, text);
    paragraph.insert(0, [content]);
    doc.getXmlFragment('default').push([paragraph]);
  });
}

async function observeSnapshotRequests(pageId: number, origin: string) {
  const subscriber = main!.duplicate() as RedisClientType;
  const requests: Array<{ id: string; owners: string[] }> = [];
  subscriber.on('error', () => { /* the waiting assertion reports transport failure */ });
  await subscriber.connect();
  await subscriber.subscribe(collabDocChannel(pageId), (raw) => {
    const message: unknown = JSON.parse(raw);
    if (!message || typeof message !== 'object'
      || !('kind' in message) || message.kind !== 'state_dump_request'
      || !('origin' in message) || message.origin !== origin
      || !('requestId' in message) || typeof message.requestId !== 'string'
      || !('requestedAdmissions' in message) || !Array.isArray(message.requestedAdmissions)) return;
    const owners = message.requestedAdmissions;
    if (!owners.every((id): id is string => typeof id === 'string')) return;
    requests.push({ id: message.requestId, owners });
  });
  return { subscriber, requests };
}

async function namedSubscriberId(name: string): Promise<string | undefined> {
  const clients = await main!.sendCommand(['CLIENT', 'LIST', 'TYPE', 'PUBSUB']);
  if (typeof clients !== 'string') throw new Error('Redis did not return its client inventory');
  const subscriber = clients.split('\n').find((line) =>
    line.includes(`name=${name} `) && line.includes('psub=1 '));
  return subscriber?.match(/(?:^| )id=(\d+)/)?.[1];
}

/**
 * Answered rounds keep the production 2 s commit-dump deadline, which a
 * correct round meets on a loaded runner. A round a test leaves unanswered on
 * purpose would idle for all of it, so shorten rounds armed until restore.
 */
function shortenUnansweredRoundDeadline(): () => void {
  const previous = process.env.COLLAB_COMMIT_DUMP_TIMEOUT_MS;
  process.env.COLLAB_COMMIT_DUMP_TIMEOUT_MS = '200';
  return () => {
    if (previous === undefined) delete process.env.COLLAB_COMMIT_DUMP_TIMEOUT_MS;
    else process.env.COLLAB_COMMIT_DUMP_TIMEOUT_MS = previous;
  };
}

async function cleanupKeys(): Promise<void> {
  if (!main) return;
  if (usedPageIds.length === 0) return;
  await main.del(usedPageIds.flatMap((id) => [`collab:active:${id}`, collabDocChannel(id)]));
}

/**
 * Real timer on purpose: a room's empty-room grace drop retries the release
 * once. A test that needs the release to have failed while a write is still
 * pending must let that grace drop run first; the drop then waits for it on
 * the room's ownership chain and, while the write is pending, changes nothing.
 */
async function waitForGraceDrop(runtime: CollabRuntime, pageId: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, COLLAB_EMPTY_ROOM_GRACE_MS + 250);
  await promise;
  await runtime.dropRoom(pageId).catch(() => undefined);
}

beforeAll(async () => {
  if (!canRun) return;
  await setupTestDb();
  const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
  main = createClient({ url }) as RedisClientType;
  attachmentsDir = await mkdtemp(join(tmpdir(), 'collab-freeze-'));
  vi.stubEnv('ATTACHMENTS_DIR', attachmentsDir);
  const [baselineService, baselineGovernance] = await Promise.all([
    import('./page-baseline-service.js'),
    import('./page-baseline-governance.js'),
  ]);
  freezePage = baselineService.freezePage;
  unfreezePage = baselineService.unfreezePage;
  previewPageBaseline = baselineService.previewPageBaseline;
  setPageBaselineCreationEnabled = baselineService.setPageBaselineCreationEnabled;
  resetPageBaselineGovernanceForTests =
    baselineGovernance._resetPageBaselineGovernanceForTests;
  baselineGovernance.registerPageBaselineEnforcementReadiness();
  main.on('error', () => { /* assertions surface failures */ });
  await main.connect();
  setRedisClient(main);
}, 15_000);

afterAll(async () => {
  if (!canRun) return;
  if (runtimeA) await runtimeA.close();
  if (runtimeB) await runtimeB.close();
  if (main) {
    await cleanupKeys();
    await main.quit();
  }
  resetPageBaselineGovernanceForTests();
  if (attachmentsDir) await rm(attachmentsDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  await teardownTestDb();
});

beforeEach(async () => {
  if (!canRun || !main) return;
  if (runtimeA) await runtimeA.close();
  if (runtimeB) await runtimeB.close();
  await cleanupKeys();
  usedPageIds.length = 0;
  await truncateAllTables();
  await withPageWriteTransaction([], async () => undefined);
  await query(
    `INSERT INTO users (id, username, email, password_hash, role)
     VALUES ($1, 'collab-a', 'collab-a@test', 'x', 'user'),
            ($2, 'collab-b', 'collab-b@test', 'x', 'user'),
            ($3, 'collab-admin', 'collab-admin@test', 'x', 'admin')`,
    [USER_A, USER_B, SYSTEM_ADMIN],
  );
  await query(
    `INSERT INTO user_settings (user_id, confluence_enabled)
     VALUES ($1, FALSE), ($2, FALSE)`,
    [USER_A, SYSTEM_ADMIN],
  );
  const pages = await query<{ id: number }>(
    `INSERT INTO pages (title, body_html, body_text, source, visibility, created_by_user_id)
     SELECT 'Collab ' || n, '<p>seed</p>', 'seed', 'standalone', 'shared', $1
       FROM generate_series(1, 64) AS n
     RETURNING id`,
    [USER_A],
  );
  availablePageIds = pages.rows.map((row) => row.id);
  runtimeA = await createCollabRuntime(main, 'pod-a');
  runtimeB = await createCollabRuntime(main, 'pod-b');
});

/** The epoch of the page's persisted document, which a Save's post-commit marks carry (#2034). */
async function docEpochOf(pageId: number): Promise<string> {
  const epoch = await persist.readCollabDocEpoch(pageId);
  if (epoch === null) throw new Error('the page has no persisted collaborative document');
  return epoch;
}

describe.skipIf(!canRun)('collab-room-service Redis fan-out (#1444)', () => {

  it('acknowledges only a durable writable admission at its exact lifecycle revision', async () => {
    const pageId = nextPageId();
    const state = await query<{ lifecycle_revision: string }>(
      'SELECT lifecycle_revision::text FROM pages WHERE id = $1',
      [pageId],
    );
    const sent: Uint8Array[] = [];
    const joined = await runtimeA!.attachSocket(pageId, {
      id: 'admitted-editor',
      ws: {
        readyState: 1,
        send(frame: Uint8Array) { sent.push(frame); },
        close() {},
      } as unknown as WebSocket,
      userId: USER_A,
      writable: true,
      expectedLifecycleRevision: state.rows[0]!.lifecycle_revision,
    });

    expect(joined.writable).toBe(true);
    expect(decodeControlFrames(sent)).toContainEqual({
      type: 'writable_admission',
      lifecycleRevision: state.rows[0]!.lifecycle_revision,
    });
  });

  it('sends explicit permission loss instead of admission to an initial read-only viewer', async () => {
    const pageId = nextPageId();
    await query("UPDATE pages SET visibility = 'private' WHERE id = $1", [pageId]);
    await query("UPDATE users SET role = 'admin' WHERE id = $1", [USER_B]);
    const sent: Uint8Array[] = [];
    const joined = await runtimeA!.attachSocket(pageId, {
      id: 'readonly-viewer',
      ws: {
        readyState: 1,
        send(frame: Uint8Array) { sent.push(frame); },
        close() {},
      } as unknown as WebSocket,
      userId: USER_B,
      writable: false,
      expectedLifecycleRevision: null,
    });

    expect(joined.writable).toBe(false);
    expect(decodeControlFrames(sent)).toContainEqual({
      type: 'permission_loss',
      reason: 'edit_permission_revoked',
    });
    expect(decodeControlFrames(sent).some((control) =>
      control.type === 'writable_admission')).toBe(false);
  });

  it('requires a fresh round from every durable owner even after a successful cached snapshot', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'snapshot-a', ws: stubWs(), userId: USER_A, writable: true,
    });
    await runtimeB!.attachSocket(pageId, {
      id: 'snapshot-b', ws: stubWs(), userId: USER_B, writable: true,
    });
    const observed = await observeSnapshotRequests(pageId, runtimeA!.podId);
    const first = await runtimeA!.prepareCommitSnapshot(pageId, USER_A, '0');
    await releasePageRuntime(first.admission);
    const previousRequest = observed.requests.at(-1)!;
    const unavailableOwner = await admitPageRuntime(pageId, USER_B, 'collab_room');
    const staleDoc = new Y.Doc();
    Y.applyUpdate(staleDoc, Y.encodeStateAsUpdate(runtimeB!.getRoom(pageId)!.doc));
    appendParagraph(staleDoc, 'UNRELATED_ROUND_MUST_NOT_APPLY');
    // The cached snapshot above was an answered round; the next one waits on an
    // owner that never answers.
    const restoreDeadline = shortenUnansweredRoundDeadline();
    try {
      await main!.del(`collab:active:${pageId}`);
      const requestCount = observed.requests.length;
      const pending = runtimeA!.prepareCommitSnapshot(pageId, USER_A, '0').then(
        async (snapshot) => {
          await releasePageRuntime(snapshot.admission);
          return null;
        },
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(observed.requests.length).toBeGreaterThan(requestCount));
      const currentRequest = observed.requests.at(-1)!;
      expect(currentRequest.id).not.toBe(previousRequest.id);
      expect(currentRequest.owners).toContain(unavailableOwner.id);
      await main!.publish(collabDocChannel(pageId), JSON.stringify({
        origin: 'unavailable-owner', kind: 'state_dump',
        requestId: previousRequest.id,
        lifecycleRevision: unavailableOwner.lifecycleRevision,
        admission: unavailableOwner,
        update: Buffer.from(Y.encodeStateAsUpdate(staleDoc)).toString('base64'),
      }));
      expect(await pending).toMatchObject({ reason: 'collab_state_unavailable' });
    } finally {
      restoreDeadline();
      await releasePageRuntime(unavailableOwner);
      staleDoc.destroy();
      await observed.subscriber.quit();
    }
    const recovered = await runtimeA!.prepareCommitSnapshot(pageId, USER_A, '0');
    try {
      expect(recovered.html).not.toContain('UNRELATED_ROUND_MUST_NOT_APPLY');
    } finally {
      await releasePageRuntime(recovered.admission);
    }
  });

  it('refuses a snapshot when the authoritative owner set changes during its peer round', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'membership-a', ws: stubWs(), userId: USER_A, writable: true,
    });
    const respondingOwner = await admitPageRuntime(pageId, USER_B, 'collab_room');
    const observed = await observeSnapshotRequests(pageId, runtimeA!.podId);
    let restoreDeadline: (() => void) | undefined;
    try {
      const pending = runtimeA!.prepareCommitSnapshot(pageId, USER_A, '0').then(
        async (snapshot) => {
          await releasePageRuntime(snapshot.admission);
          return null;
        },
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(observed.requests).toHaveLength(1));
      // That round is answered below with the full deadline. The round re-armed
      // for the grown owner set asks a joining owner that never answers.
      restoreDeadline = shortenUnansweredRoundDeadline();
      const joiningOwner = await admitPageRuntime(pageId, USER_B, 'collab_room');
      try {
        await main!.publish(collabDocChannel(pageId), JSON.stringify({
          origin: 'responding-owner', kind: 'state_dump',
          requestId: observed.requests[0]!.id,
          lifecycleRevision: respondingOwner.lifecycleRevision,
          admission: respondingOwner,
          update: Buffer.from(Y.encodeStateAsUpdate(runtimeA!.getRoom(pageId)!.doc)).toString('base64'),
        }));
        expect(await pending).toMatchObject({ reason: 'collab_state_unavailable' });
      } finally {
        await releasePageRuntime(joiningOwner);
      }
    } finally {
      restoreDeadline?.();
      await releasePageRuntime(respondingOwner);
      await observed.subscriber.quit();
    }
  });

  it('does not guess the purpose of a historical active admission', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'legacy-owner', ws: stubWs(), userId: USER_A, writable: true,
    });
    const admission = runtimeA!.getRoom(pageId)!.admission!;
    await query("UPDATE page_runtime_admissions SET purpose = 'legacy' WHERE id = $1", [admission.id]);
    try {
      await expect(runtimeA!.prepareCommitSnapshot(pageId, USER_A, '0').then(async (snapshot) => {
        await releasePageRuntime(snapshot.admission);
        return snapshot;
      })).rejects.toMatchObject({ reason: 'collab_state_unavailable' });
    } finally {
      await query("UPDATE page_runtime_admissions SET purpose = 'collab_room' WHERE id = $1", [admission.id]);
    }
  });

  it('rehydrates a cached room before writable reuse after a real Redis subscriber reconnect', async () => {
    const pageId = nextPageId();
    await runtimeB!.attachSocket(pageId, {
      id: 'connected-peer', ws: stubWs(), userId: USER_B, writable: true,
    });
    const name = `collab-reconnect-${process.pid}-${pageId}-${Date.now()}`;
    const redisUrl = new URL(process.env.REDIS_URL ?? 'redis://localhost:6379');
    redisUrl.username = name;
    redisUrl.password = `${name}-disposable`;
    const isolatedMain = createClient({
      url: redisUrl.toString(),
      name,
      socket: { reconnectStrategy: () => 2_000 },
    }) as RedisClientType;
    isolatedMain.on('error', () => { /* intentional server-side connection termination */ });
    let ownedRuntime: CollabRuntime | undefined;
    const peerDraft = new Y.Doc();
    const rejoinedDoc = new Y.Doc();
    try {
      await main!.sendCommand([
        'ACL', 'SETUSER', name, 'reset', 'on', `>${redisUrl.password}`, '~*', '&*', '+@all',
      ]);
      await isolatedMain.connect();
      const isolatedRuntime = await createCollabRuntime(isolatedMain, name);
      ownedRuntime = isolatedRuntime;
      const closed: string[] = [];
      await isolatedRuntime.attachSocket(pageId, {
        id: 'before-reconnect',
        ws: stubWs((_code, reason) => { closed.push(reason); }),
        userId: USER_A, writable: true,
      });
      const subscriberId = await namedSubscriberId(name);
      expect(subscriberId).toBeDefined();
      // Deny only this disposable user's new connections. Killing a healthy
      // subscriber alone permits an immediate reconnect before the publication.
      await main!.sendCommand(['ACL', 'SETUSER', name, 'off']);
      expect(await main!.sendCommand(['CLIENT', 'KILL', 'ID', subscriberId!])).toBe(1);
      await vi.waitFor(() => expect(closed).toContain('collab_transport_unavailable'));

      Y.applyUpdate(peerDraft, Y.encodeStateAsUpdate(runtimeB!.getRoom(pageId)!.doc));
      appendParagraph(peerDraft, 'MISSED_WHILE_UNSUBSCRIBED');
      // Keep this edit memory-only so the assertion proves peer correlation,
      // not a persisted merge. handleInboundFrame awaits COMMIT after applying
      // Yjs: on a loaded full run its timer can fire before that promise returns.
      // Yjs listeners run synchronously, in registration order; cancel the real
      // timer immediately after wireDoc schedules it, before yielding to SQL.
      const peerRoom = runtimeB!.getRoom(pageId)!;
      const holdPeerPersist = () => {
        expect(peerRoom.persistTimer).not.toBeNull();
        clearTimeout(peerRoom.persistTimer!);
        peerRoom.persistTimer = null;
      };
      peerRoom.doc.on('update', holdPeerPersist);
      try {
        expect(await runtimeB!.handleInboundFrame(
          pageId, 'connected-peer', encodeSyncUpdate(Y.encodeStateAsUpdate(peerDraft)),
        )).toBe('ok');
      } finally {
        peerRoom.doc.off('update', holdPeerPersist);
      }
      // PING is ordered after the peer's publication on this same connection.
      await main!.ping();
      expect(await namedSubscriberId(name)).toBeUndefined();
      await main!.sendCommand(['ACL', 'SETUSER', name, 'on']);
      await vi.waitFor(async () => {
        const replacementId = await namedSubscriberId(name);
        expect(replacementId).toBeDefined();
        expect(replacementId).not.toBe(subscriberId);
      }, { timeout: 5_000 });
      const persisted = await query<{ doc_state: Buffer }>(
        'SELECT doc_state FROM page_collaborative_docs WHERE page_id = $1',
        [pageId],
      );
      const persistedDoc = new Y.Doc();
      try {
        Y.applyUpdate(persistedDoc, new Uint8Array(persisted.rows[0]!.doc_state));
        expect(yDocToHtml(persistedDoc)).not.toContain('MISSED_WHILE_UNSUBSCRIBED');
      } finally {
        persistedDoc.destroy();
      }

      let syncRead: Promise<CollabInboundResult> | undefined;
      const joined = await isolatedRuntime.attachSocket(pageId, {
        id: 'after-reconnect', userId: USER_A, writable: true,
        ws: {
          readyState: 1,
          send(frame: Uint8Array) {
            const decoder = decoding.createDecoder(frame);
            const kind = decoding.readVarUint(decoder);
            if (kind === 4) {
              const control: unknown = JSON.parse(decoding.readVarString(decoder));
              if (control && typeof control === 'object'
                && 'type' in control && control.type === 'writable_admission') {
                syncRead = isolatedRuntime.handleInboundFrame(
                  pageId, 'after-reconnect', encodeSyncStep1(rejoinedDoc),
                );
              }
            } else if (kind === 0) {
              syncProtocol.readSyncMessage(decoder, encoding.createEncoder(), rejoinedDoc, 'server');
            }
          },
          close() {},
        } as unknown as WebSocket,
      });
      expect(joined.writable).toBe(true);
      await syncRead;
      expect(yDocToHtml(rejoinedDoc)).toContain('MISSED_WHILE_UNSUBSCRIBED');
    } finally {
      await main!.sendCommand(['ACL', 'SETUSER', name, 'on']);
      await ownedRuntime?.close();
      if (isolatedMain.isOpen) await isolatedMain.quit();
      await main!.sendCommand(['ACL', 'DELUSER', name]);
      peerDraft.destroy();
      rejoinedDoc.destroy();
    }
  });

  it('frozen join stays read-only, answers SyncStep1, and never creates collaborative bytes', async () => {
    const pageId = nextPageId();
    await setPageBaselineCreationEnabled(SYSTEM_ADMIN, true);
    const prepared = await previewPageBaseline(pageId, USER_A);
    await freezePage({
      pageId,
      actorId: USER_A,
      reason: 'Publish the reviewed page before a collaboration join',
      expectedContentRevision: prepared.contentRevision,
      expectedManifestDigest: prepared.manifestDigest,
    });

    const joined = await runtimeA!.attachSocket(pageId, {
      id: 'frozen-editor',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
    });
    expect(joined.writable).toBe(false);
    await expect(runtimeA!.prepareCommitSnapshot(pageId, USER_A, '0'))
      .rejects.toMatchObject({ reason: 'page_is_frozen' });
    const syncProbe = new Y.Doc();
    expect(await runtimeA!.handleInboundFrame(
      pageId,
      joined.id,
      encodeSyncStep1(syncProbe),
    )).toBe('ok');
    syncProbe.destroy();
    expect(await runtimeA!.handleInboundFrame(
      pageId,
      joined.id,
      encodeRejectedSyncSubtype(1),
    )).toBe('dropped');
    expect(await runtimeA!.handleInboundFrame(
      pageId,
      joined.id,
      encodeRejectedSyncSubtype(2),
    )).toBe('dropped');
    for (let dropped = 2; dropped < COLLAB_READONLY_DROP_LIMIT - 1; dropped += 1) {
      expect(await runtimeA!.handleInboundFrame(
        pageId,
        joined.id,
        encodeRejectedSyncSubtype(2),
      )).toBe('dropped');
    }
    expect(await runtimeA!.handleInboundFrame(
      pageId,
      joined.id,
      encodeRejectedSyncSubtype(2),
    )).toBe('close_4403');
    const persisted = await query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM page_collaborative_docs WHERE page_id = $1',
      [pageId],
    );
    expect(persisted.rows[0]?.count).toBe('0');
  });

  it.each([
    ['malformed', { kind: 'malformed' }],
    ['mismatched', { kind: 'declared', epoch: '7b0f4c1e-52a8-4d3f-9c6b-1a2b3c4d5e6f' }],
  ] as const)(
    'a join to a frozen page keeps its read-only outcome with a %s expectedDocEpoch: no epoch decision (#2034)',
    async (_name, expectedDocEpoch) => {
      const pageId = nextPageId();
      await setPageBaselineCreationEnabled(SYSTEM_ADMIN, true);
      const prepared = await previewPageBaseline(pageId, USER_A);
      await freezePage({
        pageId,
        actorId: USER_A,
        reason: 'Publish the reviewed page before a collaboration join',
        expectedContentRevision: prepared.contentRevision,
        expectedManifestDigest: prepared.manifestDigest,
      });
      const state = await query<{ lifecycle_revision: string }>(
        'SELECT lifecycle_revision::text FROM pages WHERE id = $1', [pageId],
      );
      const sent: Uint8Array[] = [];
      const closes: Array<{ code: number; reason: string }> = [];

      // Edit permission and the current lifecycle revision: only the freeze keeps it read-only.
      const joined = await runtimeA!.attachSocket(pageId, {
        id: 'frozen-editor',
        ws: {
          readyState: 1,
          send(frame: Uint8Array) { sent.push(frame); },
          close(code?: number, reason?: string) { closes.push({ code: code ?? 1005, reason: String(reason ?? '') }); },
        } as unknown as WebSocket,
        userId: USER_A,
        writable: true,
        expectedLifecycleRevision: state.rows[0]!.lifecycle_revision,
        expectedDocEpoch,
      });

      expect(joined.writable).toBe(false);
      expect(joined.joinRefused).toBeUndefined();
      expect(closes).toEqual([]);
      expect(runtimeA!.getRoom(pageId)!.sockets.has('frozen-editor')).toBe(true);
      expect(decodeControlFrames(sent)).toEqual([
        expect.objectContaining({
          type: 'page_lifecycle', isFrozen: true, lifecycleRevision: state.rows[0]!.lifecycle_revision,
        }),
      ]);
    },
  );

  it('freeze loses to an admitted editor and leaves its in-memory work mounted', async () => {
    const pageId = nextPageId();
    await setPageBaselineCreationEnabled(SYSTEM_ADMIN, true);
    const prepared = await previewPageBaseline(pageId, USER_A);
    await runtimeA!.attachSocket(pageId, {
      id: 'active-editor',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
    });
    const room = runtimeA!.getRoom(pageId)!;
    room.doc.getText('unsaved').insert(0, 'copy this before reload');

    await expect(freezePage({
      pageId,
      actorId: USER_A,
      reason: 'This publication must wait for the active editor',
      expectedContentRevision: prepared.contentRevision,
      expectedManifestDigest: prepared.manifestDigest,
    })).rejects.toMatchObject({ reason: 'freeze_busy' });
    expect(runtimeA!.getRoom(pageId)?.doc.getText('unsaved').toString())
      .toBe('copy this before reload');
    expect(runtimeA!.getRoom(pageId)?.sockets.get('active-editor')?.writable).toBe(true);
  });

  it('refuses a freeze while writers are admitted in two runtimes, then publishes once they leave', async () => {
    const pageId = nextPageId();
    await setPageBaselineCreationEnabled(SYSTEM_ADMIN, true);
    const prepared = await previewPageBaseline(pageId, SYSTEM_ADMIN);
    await runtimeA!.attachSocket(pageId, {
      id: 'pod-a-editor',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
    });
    await runtimeB!.attachSocket(pageId, {
      id: 'pod-b-editor',
      ws: stubWs(),
      userId: USER_B,
      writable: true,
    });
    const roomA = runtimeA!.getRoom(pageId)!;
    roomA.doc.getText('unsaved').insert(0, 'two pods, one page');
    // Both runtimes hold their own durable admission: runtimeB's join is not
    // inferred from runtimeA's.
    const admitted = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM page_runtime_admissions
        WHERE page_id = $1 AND released_at IS NULL`,
      [pageId],
    );
    expect(admitted.rows[0]?.count).toBe('2');

    // Two writable room admissions — the state the #277 browser run had — are
    // not a reason to commit over them. The freeze refuses and nothing is
    // published (#325, enforcing the #279 shared decision).
    await expect(freezePage({
      pageId,
      actorId: SYSTEM_ADMIN,
      reason: 'This publication must wait for both admitted editors',
      expectedContentRevision: prepared.contentRevision,
      expectedManifestDigest: prepared.manifestDigest,
    })).rejects.toMatchObject({ statusCode: 409, reason: 'freeze_busy' });
    const refused = await query<{ baseline_id: string | null; freeze_provenance: string | null }>(
      'SELECT baseline_id::text AS baseline_id, freeze_provenance FROM pages WHERE id = $1',
      [pageId],
    );
    expect(refused.rows[0]).toEqual({ baseline_id: null, freeze_provenance: null });
    expect(roomA.doc.getText('unsaved').toString()).toBe('two pods, one page');
    expect(runtimeA!.getRoom(pageId)?.sockets.get('pod-a-editor')?.writable).toBe(true);
    expect(runtimeB!.getRoom(pageId)?.sockets.get('pod-b-editor')?.writable).toBe(true);

    // One writer leaving does not release the other's admission: the second
    // pod alone still refuses the freeze.
    await runtimeA!.detachSocket(pageId, 'pod-a-editor');
    await expect(freezePage({
      pageId,
      actorId: SYSTEM_ADMIN,
      reason: 'The second pod still has an admitted editor',
      expectedContentRevision: prepared.contentRevision,
      expectedManifestDigest: prepared.manifestDigest,
    })).rejects.toMatchObject({ statusCode: 409, reason: 'freeze_busy' });
    const stillOpen = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM page_runtime_admissions
        WHERE page_id = $1 AND released_at IS NULL`,
      [pageId],
    );
    expect(stillOpen.rows[0]?.count).toBe('1');

    // The admission, not a transient failure, was the blocker: once both
    // writers leave and their final flush releases the admissions, the same
    // freeze succeeds.
    await runtimeB!.detachSocket(pageId, 'pod-b-editor');
    const afterLeave = await previewPageBaseline(pageId, SYSTEM_ADMIN);
    await freezePage({
      pageId,
      actorId: SYSTEM_ADMIN,
      reason: 'Both editors saved and closed',
      expectedContentRevision: afterLeave.contentRevision,
      expectedManifestDigest: afterLeave.manifestDigest,
    });
    const frozen = await query<{ baseline_id: string | null; freeze_provenance: string | null }>(
      'SELECT baseline_id::text AS baseline_id, freeze_provenance FROM pages WHERE id = $1',
      [pageId],
    );
    expect(frozen.rows[0]!.baseline_id).not.toBeNull();
    expect(frozen.rows[0]!.freeze_provenance).toBe('manual_assertion');
  });

  it('missing expected lifecycle revision keeps an otherwise editable join read-only', async () => {
    const pageId = nextPageId();
    const sent: Uint8Array[] = [];
    const joined = await runtimeA!.attachSocket(pageId, {
      id: 'missing-revision',
      ws: {
        readyState: 1,
        send(frame: Uint8Array) { sent.push(frame); },
        close() {},
      } as unknown as WebSocket,
      userId: USER_A,
      writable: true,
      expectedLifecycleRevision: null,
    });
    expect(joined.writable).toBe(false);
    expect(joined.writableRefusalReason).toBe('lifecycle_revision_required');
    expect(decodeControlFrames(sent)).toContainEqual({
      type: 'writable_refused',
      reason: 'lifecycle_revision_required',
      expectedLifecycleRevision: null,
      currentLifecycleRevision: runtimeA!.getRoom(pageId)!.lifecycleRevision,
    });
    expect(decodeControlFrames(sent).some((control) =>
      control.type === 'writable_admission')).toBe(false);
    await expect(runtimeA!.prepareCommitSnapshot(pageId, USER_A, '0'))
      .rejects.toMatchObject({ reason: 'collab_state_unavailable' });
    expect((await query(
      `SELECT 1 FROM page_runtime_admissions
        WHERE page_id = $1 AND released_at IS NULL`,
      [pageId],
    )).rows).toHaveLength(0);
  });

  it('does not let a client-supplied future revision demote an admitted editor', async () => {
    const pageId = nextPageId();
    const state = await query<{ lifecycle_revision: string }>(
      'SELECT lifecycle_revision::text FROM pages WHERE id = $1',
      [pageId],
    );
    const currentRevision = state.rows[0]!.lifecycle_revision;
    await runtimeA!.attachSocket(pageId, {
      id: 'current-editor',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
      expectedLifecycleRevision: currentRevision,
    });
    const forged = await runtimeA!.attachSocket(pageId, {
      id: 'future-client',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
      expectedLifecycleRevision: (BigInt(currentRevision) + 50n).toString(),
    });

    expect(forged.writable).toBe(false);
    expect(forged.writableRefusalReason).toBe('lifecycle_revision_stale');
    expect(runtimeA!.getRoom(pageId)?.demotionReason).toBeNull();
    const update = new Y.Doc();
    update.getText('safe').insert(0, 'still writable');
    expect(await runtimeA!.handleInboundFrame(
      pageId,
      'current-editor',
      encodeSyncUpdate(Y.encodeStateAsUpdate(update)),
    )).toBe('ok');
    expect(runtimeA!.getRoom(pageId)?.doc.getText('safe').toString()).toBe('still writable');
    update.destroy();
  });

  it('admits a fresh document after real thaw while a stale read-only socket is still present', async () => {
    const pageId = nextPageId();
    await setPageBaselineCreationEnabled(SYSTEM_ADMIN, true);
    const prepared = await previewPageBaseline(pageId, USER_A);
    const frozen = await freezePage({
      pageId,
      actorId: USER_A,
      reason: 'Retain a baseline before testing a stale read-only socket',
      expectedContentRevision: prepared.contentRevision,
      expectedManifestDigest: prepared.manifestDigest,
    });
    const staleFrames: Uint8Array[] = [];
    const staleSocket = {
      readyState: 1,
      send(frame: Uint8Array) { staleFrames.push(frame); },
      close() { this.readyState = 3; },
    };
    const stale = await runtimeA!.attachSocket(pageId, {
      id: 'frozen-reader',
      ws: staleSocket as unknown as WebSocket,
      userId: USER_A,
      writable: true,
      expectedLifecycleRevision: frozen.lifecycleRevision,
    });
    expect(stale.writable).toBe(false);
    const thawed = await unfreezePage(pageId, SYSTEM_ADMIN, {
      reason: 'Reopen explicitly without replaying the retained browser document',
      expectedBaselineId: frozen.baselineId!,
      expectedLifecycleRevision: frozen.lifecycleRevision,
    });
    // No bus event is delivered here: the fresh join must recover from SQL.
    const freshFrames: Uint8Array[] = [];
    const fresh = await runtimeA!.attachSocket(pageId, {
      id: 'fresh-after-thaw',
      ws: {
        readyState: 1,
        send(frame: Uint8Array) { freshFrames.push(frame); },
        close() {},
      } as unknown as WebSocket,
      userId: USER_A,
      writable: true,
      expectedLifecycleRevision: thawed.lifecycleRevision,
    });
    expect(fresh.writable).toBe(true);
    expect(decodeControlFrames(freshFrames)).toContainEqual({
      type: 'writable_admission', lifecycleRevision: thawed.lifecycleRevision,
    });
    expect(decodeControlFrames(staleFrames)).toContainEqual({
      type: 'page_lifecycle', pageId, lifecycleRevision: thawed.lifecycleRevision,
      isFrozen: false, baselineId: null,
    });
    expect(staleSocket.readyState).toBe(3);
    const staleDraft = new Y.Doc();
    try {
      staleDraft.getText('offline-draft').insert(0, 'MUST_NOT_REPLAY');
      expect(await runtimeA!.handleInboundFrame(
        pageId, stale.id, encodeSyncUpdate(Y.encodeStateAsUpdate(staleDraft)),
      )).toBe('dropped');
      expect(runtimeA!.getRoom(pageId)!.doc.getText('offline-draft').toString()).toBe('');
      expect(yDocToHtml(runtimeA!.getRoom(pageId)!.doc)).toBe('<p>seed</p>');
    } finally {
      staleDraft.destroy();
    }
  });

  it('offline freeze-thaw reconnect cannot reacquire or replay against its old lifecycle revision', async () => {
    const pageId = nextPageId();
    const initial = await query<{ lifecycle_revision: string }>(
      'SELECT lifecycle_revision::text FROM pages WHERE id = $1',
      [pageId],
    );
    const oldRevision = initial.rows[0]!.lifecycle_revision;
    await runtimeA!.attachSocket(pageId, {
      id: 'old-editor',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
      expectedLifecycleRevision: oldRevision,
    });
    await runtimeA!.detachSocket(pageId, 'old-editor');
    await query(
      'UPDATE pages SET lifecycle_revision = lifecycle_revision + 2 WHERE id = $1',
      [pageId],
    );

    const reconnected = await runtimeA!.attachSocket(pageId, {
      id: 'offline-reconnect',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
      expectedLifecycleRevision: oldRevision,
    });
    expect(reconnected.writable).toBe(false);
    expect(reconnected.writableRefusalReason).toBe('lifecycle_revision_stale');
    const staleClient = new Y.Doc();
    staleClient.getText('offline').insert(0, 'MUST_NOT_REPLAY');
    expect(await runtimeA!.handleInboundFrame(
      pageId,
      reconnected.id,
      encodeSyncUpdate(Y.encodeStateAsUpdate(staleClient)),
    )).toBe('dropped');
    staleClient.destroy();
    expect(runtimeA!.getRoom(pageId)?.doc.getText('offline').toString()).toBe('');
    expect((await query(
      `SELECT 1 FROM page_runtime_admissions
        WHERE page_id = $1 AND released_at IS NULL`,
      [pageId],
    )).rows).toHaveLength(0);

    await runtimeA!.detachSocket(pageId, reconnected.id);
    expect(runtimeA!.getRoom(pageId)).toBeUndefined();
    const current = await query<{ lifecycle_revision: string }>(
      'SELECT lifecycle_revision::text FROM pages WHERE id = $1',
      [pageId],
    );
    const fresh = await runtimeA!.attachSocket(pageId, {
      id: 'fresh-document',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
      expectedLifecycleRevision: current.rows[0]!.lifecycle_revision,
    });
    expect(fresh.writable).toBe(true);
    expect(runtimeA!.getRoom(pageId)?.doc.getText('offline').toString()).toBe('');
  });

  it('permission loss demotes only that socket and flushes before admission release', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'demoted',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
    });
    const retained = runtimeA!.getRoom(pageId)!;
    appendParagraph(retained.doc, 'FLUSHED_BEFORE_PERMISSION_LOSS');
    await runtimeA!.demoteSocket(pageId, 'demoted');
    expect(retained.sockets.get('demoted')?.writable).toBe(false);
    await expect(runtimeA!.prepareCommitSnapshot(pageId, USER_A, '0'))
      .rejects.toMatchObject({ reason: 'collab_state_unavailable' });

    const admitted = await runtimeA!.attachSocket(pageId, {
      id: 'replacement-editor',
      ws: stubWs(),
      userId: USER_B,
      writable: true,
    });
    expect(admitted.writable).toBe(true);
    expect(retained.sockets.get('demoted')?.writable).toBe(false);

    const stale = new Y.Doc();
    stale.getText('stale').insert(0, 'MUST_NOT_REPLAY');
    expect(await runtimeA!.handleInboundFrame(
      pageId,
      'demoted',
      encodeSyncUpdate(Y.encodeStateAsUpdate(stale)),
    )).toBe('dropped');
    stale.destroy();
    expect(retained.doc.getText('stale').toString()).toBe('');

    const authorized = new Y.Doc();
    authorized.getText('authorized').insert(0, 'OTHER_EDITOR_CONTINUES');
    expect(await runtimeA!.handleInboundFrame(
      pageId,
      'replacement-editor',
      encodeSyncUpdate(Y.encodeStateAsUpdate(authorized)),
    )).toBe('ok');
    authorized.destroy();
    expect(retained.doc.getText('authorized').toString()).toBe('OTHER_EDITOR_CONTINUES');
    expect(yDocToHtml(retained.doc)).toContain('FLUSHED_BEFORE_PERMISSION_LOSS');
  });

  it('re-reads authoritative lifecycle state for reordered events and reconnect recovery', async () => {
    const pageId = nextPageId();
    const sent: Uint8Array[] = [];
    await runtimeA!.attachSocket(pageId, {
      id: 'viewer',
      ws: {
        readyState: 1,
        send(data: Uint8Array) { sent.push(data); },
        close() {},
      } as unknown as WebSocket,
      userId: USER_A,
      writable: false,
    });
    const room = runtimeA!.getRoom(pageId)!;
    const initial = BigInt(room.lifecycleRevision);
    await query(
      'UPDATE pages SET lifecycle_revision = lifecycle_revision + 2 WHERE id = $1',
      [pageId],
    );
    await runtimeA!.handleLifecycleEvent({
      type: 'page_lifecycle',
      pageId,
      lifecycleRevision: (initial + 1n).toString(),
      isFrozen: false,
      baselineId: null,
    });
    expect(decodeControlFrames(sent)).toContainEqual({
      type: 'page_lifecycle', pageId, lifecycleRevision: (initial + 2n).toString(),
      isFrozen: false, baselineId: null,
    });
    const afterAuthoritativeRefresh = sent.length;
    await runtimeA!.handleLifecycleEvent({
      type: 'page_lifecycle',
      pageId,
      lifecycleRevision: (initial + 1n).toString(),
      isFrozen: false,
      baselineId: null,
    });
    await runtimeA!.handleLifecycleEvent({
      type: 'page_lifecycle',
      pageId,
      lifecycleRevision: (initial + 2n).toString(),
      isFrozen: false,
      baselineId: null,
    });
    expect(sent).toHaveLength(afterAuthoritativeRefresh);

    await query(
      'UPDATE pages SET lifecycle_revision = lifecycle_revision + 1 WHERE id = $1',
      [pageId],
    );
    await runtimeA!.refreshLifecycleRooms();
    const reconnectedFrames: Uint8Array[] = [];
    await runtimeA!.attachSocket(pageId, {
      id: 'viewer-reconnected',
      ws: {
        readyState: 1,
        send(frame: Uint8Array) { reconnectedFrames.push(frame); },
        close() {},
      } as unknown as WebSocket,
      userId: USER_A,
      writable: false,
    });
    expect(decodeControlFrames(reconnectedFrames)).toContainEqual({
      type: 'page_lifecycle', pageId, lifecycleRevision: (initial + 3n).toString(),
      isFrozen: false, baselineId: null,
    });
  });

  it('rejects a late peer state dump from the lifecycle revision before reconnect', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'old-writer', ws: stubWs(), userId: USER_A, writable: true,
    });
    const staleAdmission = runtimeA!.getRoom(pageId)!.admission!;
    await runtimeA!.detachSocket(pageId, 'old-writer');
    await runtimeB!.getOrCreateRoom(pageId);
    await query(
      'UPDATE pages SET lifecycle_revision = lifecycle_revision + 1 WHERE id = $1',
      [pageId],
    );
    await runtimeB!.refreshLifecycleRooms();
    const receiver = await runtimeB!.getOrCreateRoom(pageId);

    const stale = new Y.Doc();
    stale.getText('late').insert(0, 'LATE_STALE_DUMP');
    await main!.publish(collabDocChannel(pageId), JSON.stringify({
      origin: runtimeA!.podId,
      kind: 'state_dump',
      update: Buffer.from(Y.encodeStateAsUpdate(stale)).toString('base64'),
      lifecycleRevision: staleAdmission.lifecycleRevision,
      admission: staleAdmission,
    }));
    stale.destroy();

    await main!.publish(collabDocChannel(pageId), JSON.stringify({
      origin: runtimeA!.podId,
      kind: 'control',
      update: Buffer.from(JSON.stringify({
        type: 'pages_version',
        version: 91_337,
      }), 'utf8').toString('base64'),
    }));
    await vi.waitFor(() => {
      expect(receiver.pagesVersion).toBe(91_337);
    });
    expect(receiver.doc.getText('late').toString()).toBe('');
  });

  it('fans an incremental update to a delayed second subscriber via state_dump', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'writer', ws: stubWs(), userId: USER_A, writable: true,
    });
    const roomA = runtimeA!.getRoom(pageId)!;
    roomA.doc.getText('t').insert(0, 'typed-before-b-joined');

    await new Promise((r) => setTimeout(r, 1_000));

    const roomB = await runtimeB!.getOrCreateRoom(pageId);
    await vi.waitFor(() => {
      expect(roomB.doc.getText('t').toString()).toContain('typed-before-b-joined');
    }, { timeout: 4_000 });
  });

  it('forwards an admitted peer update to read-only sockets', async () => {
    const pageId = nextPageId();
    const revision = (await query<{ lifecycle_revision: string }>(
      'SELECT lifecycle_revision::text FROM pages WHERE id = $1',
      [pageId],
    )).rows[0]!.lifecycle_revision;
    await runtimeA!.attachSocket(pageId, {
      id: 'writer',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
      expectedLifecycleRevision: revision,
    });
    const received: Uint8Array[] = [];
    await runtimeB!.attachSocket(pageId, {
      id: 'readonly-peer',
      ws: {
        readyState: 1,
        send(frame: Uint8Array) { received.push(frame); },
        close() {},
      } as unknown as WebSocket,
      userId: USER_B,
      writable: false,
      expectedLifecycleRevision: null,
    });
    received.length = 0;
    const update = new Y.Doc();
    update.getText('peer').insert(0, 'AUTHORIZED_REMOTE_EDIT');

    expect(await runtimeA!.handleInboundFrame(
      pageId,
      'writer',
      encodeSyncUpdate(Y.encodeStateAsUpdate(update)),
    )).toBe('ok');
    await vi.waitFor(() => {
      expect(runtimeB!.getRoom(pageId)?.doc.getText('peer').toString())
        .toBe('AUTHORIZED_REMOTE_EDIT');
      expect(received.some((frame) =>
        frame[0] === 0 && frame[1] === 2)).toBe(true);
    }, { timeout: 4_000 });
    update.destroy();
  });

  it('fans an awareness update to a peer pod (#1449 leftover from #1444)', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'a1',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
      identity: { id: 'user-a', name: 'Alice', color: 'hsl(10 50% 40%)' },
    });
    await runtimeB!.attachSocket(pageId, {
      id: 'b1',
      ws: stubWs(),
      userId: USER_B,
      writable: true,
      identity: { id: 'user-b', name: 'Bob', color: 'hsl(200 50% 40%)' },
    });

    const { frame } = encodeAwarenessFrame({
      user: { id: 'user-a', name: 'Alice', color: 'hsl(10 50% 40%)' },
    });
    expect(await runtimeA!.handleInboundFrame(pageId, 'a1', frame)).toBe('ok');

    await vi.waitFor(() => {
      const names = [...(runtimeB!.getRoom(pageId)?.awareness.getStates().values() ?? [])]
        .map((s) => (s as { user?: { name?: string } }).user?.name)
        .filter((n): n is string => typeof n === 'string');
      expect(names).toContain('Alice');
    }, { timeout: 4_000 });
  });

  it('does not echo a peer update back onto the real Redis channel', async () => {
    if (!main) throw new Error('unreachable');
    const pageId = nextPageId();
    const messages: Array<{ origin: string; kind: string }> = [];
    const observer = main.duplicate() as RedisClientType;
    await observer.connect();
    try {
      await observer.subscribe(collabDocChannel(pageId), (message) => messages.push(JSON.parse(message)));
      await runtimeA!.attachSocket(pageId, {
        id: 'writer', ws: stubWs(), userId: USER_A, writable: true,
      });
      await runtimeB!.getOrCreateRoom(pageId);
      runtimeA!.getRoom(pageId)!.doc.getText('t').insert(0, 'loop-probe');
      await vi.waitFor(() => {
        expect(runtimeB!.getRoom(pageId)?.doc.getText('t').toString()).toContain('loop-probe');
      }, { timeout: 4_000 });
      // Both runtimes publish through this connection. Receiving its marker
      // drains earlier publications without guessing a propagation delay.
      await main.publish(collabDocChannel(pageId), JSON.stringify({ origin: 'probe', kind: 'barrier' }));
      await vi.waitFor(() => {
        expect(messages.some((message) => message.origin === 'probe' && message.kind === 'barrier')).toBe(true);
      });
      expect(messages.filter((message) => message.origin === runtimeB!.podId && message.kind === 'sync')).toEqual([]);
    } finally {
      await observer.unsubscribe(collabDocChannel(pageId));
      await observer.quit();
    }
  });

  it('assertNoLiveCollabRoom 409s while a durable writable admission is active', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'writer', ws: stubWs(), userId: USER_A, writable: true,
    });

    await expect(assertNoLiveCollabRoom(pageId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'collab_session_active',
    });

    const ttl = await main!.ttl(`collab:active:${pageId}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(COLLAB_ACTIVE_TTL_SEC);
  });

  it('clean last-editor disconnect releases the durable admission before empty-room grace', async () => {
    if (!main) throw new Error('unreachable');
    const pageId = nextPageId();
    const connId = 'last-editor';
    await runtimeA!.attachSocket(pageId, {
      id: connId,
      ws: stubWs(),
      userId: USER_A,
      writable: true,
    });

    await runtimeA!.detachSocket(pageId, connId);

    await expect(assertNoLiveCollabRoom(pageId)).resolves.toBeUndefined();
    expect(await main.sMembers(`collab:active:${pageId}`)).toEqual([]);
    expect(runtimeA!.getRoom(pageId)?.doc).toBeDefined();
    const admissions = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM page_runtime_admissions
        WHERE page_id = $1 AND released_at IS NULL`,
      [pageId],
    );
    expect(admissions.rows[0]?.count).toBe('0');

    await new Promise((r) => setTimeout(r, COLLAB_EMPTY_ROOM_GRACE_MS + 250));

    expect(runtimeA!.getRoom(pageId)).toBeUndefined();
  }, 15_000);

  it('retains the durable admission when PostgreSQL rejects the last-editor flush', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'failed-flush', ws: stubWs(), userId: USER_A, writable: true,
    });
    await query(`ALTER TABLE page_collaborative_docs
      ADD CONSTRAINT collab_test_reject_flush CHECK (FALSE) NOT VALID`);
    try {
      await runtimeA!.detachSocket(pageId, 'failed-flush');
      await expect(assertNoLiveCollabRoom(pageId)).rejects.toMatchObject({
        code: 'collab_session_active',
      });
      await waitForGraceDrop(runtimeA!, pageId);
    } finally {
      await query('ALTER TABLE page_collaborative_docs DROP CONSTRAINT collab_test_reject_flush');
    }
    // A non-transient flush failure arms no retry (#1763): neither a later tick
    // nor a commit's `pages_version` cue releases it once a flush could pass.
    runtimeA!.broadcastControl(pageId, { type: 'pages_version', version: 2 });
    await runtimeA!.getOrCreateRoom(pageId);
    await expect(assertNoLiveCollabRoom(pageId)).rejects.toMatchObject({
      code: 'collab_session_active',
    });
    expect(runtimeA!.getRoom(pageId)!.deferredRelease ?? null).toBeNull();
    await runtimeA!.close();
    await expect(assertNoLiveCollabRoom(pageId)).resolves.toBeUndefined();
  });

  it('a real shutdown flush failure cleans every room while retaining uncertain admissions', async () => {
    if (!main) throw new Error('unreachable');
    const firstPageId = nextPageId();
    const secondPageId = nextPageId();
    await runtimeA!.attachSocket(firstPageId, {
      id: 'failed-close-a', ws: stubWs(), userId: USER_A, writable: true,
    });
    await runtimeA!.attachSocket(secondPageId, {
      id: 'failed-close-b', ws: stubWs(), userId: USER_A, writable: true,
    });
    const admissions = [runtimeA!.getRoom(firstPageId)!.admission!, runtimeA!.getRoom(secondPageId)!.admission!];
    await query(`ALTER TABLE page_collaborative_docs
      ADD CONSTRAINT collab_test_reject_flush CHECK (FALSE) NOT VALID`);
    try {
      await runtimeA!.close();
      expect(runtimeA!.getRoom(firstPageId)).toBeUndefined();
      expect(runtimeA!.getRoom(secondPageId)).toBeUndefined();
      expect(await main.sMembers(`collab:active:${firstPageId}`)).toEqual([]);
      expect(await main.sMembers(`collab:active:${secondPageId}`)).toEqual([]);
      await expect(assertNoLiveCollabRoom(firstPageId)).rejects.toMatchObject({ code: 'collab_session_active' });
      await expect(assertNoLiveCollabRoom(secondPageId)).rejects.toMatchObject({ code: 'collab_session_active' });
    } finally {
      await query('ALTER TABLE page_collaborative_docs DROP CONSTRAINT collab_test_reject_flush');
      // These test documents were never changed; the injected constraint
      // rolled their flush transactions back. Retire only these known tokens.
      for (const admission of admissions) await releasePageRuntime(admission);
    }
  });

  it('reconnect during empty-room grace keeps collab:active (still 409)', async () => {
    if (!main) throw new Error('unreachable');
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'first',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
    });
    await runtimeA!.detachSocket(pageId, 'first');

    await runtimeA!.attachSocket(pageId, {
      id: 'reconnect',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
    });

    await expect(assertNoLiveCollabRoom(pageId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'collab_session_active',
    });
    const members = await main.sMembers(`collab:active:${pageId}`);
    expect(members).toContain(`${runtimeA!.podId}:reconnect`);
    expect(runtimeA!.getRoom(pageId)?.emptyGrace).toBeNull();
  });

  it('dropRoom SREMs only this pod — peer members stay and PUT still 409s', async () => {
    if (!main) throw new Error('unreachable');
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'a1', ws: stubWs(), userId: USER_A, writable: true,
    });
    await runtimeB!.attachSocket(pageId, {
      id: 'b1', ws: stubWs(), userId: USER_B, writable: true,
    });

    await runtimeA!.detachSocket(pageId, 'a1');
    await new Promise((r) => setTimeout(r, COLLAB_EMPTY_ROOM_GRACE_MS + 250));

    const members = await main.sMembers(`collab:active:${pageId}`);
    expect(members.some((m) => m.startsWith(`${runtimeB!.podId}:`))).toBe(true);
    expect(members.some((m) => m.startsWith(`${runtimeA!.podId}:`))).toBe(false);
    await expect(assertNoLiveCollabRoom(pageId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'collab_session_active',
    });
    expect(runtimeB!.getRoom(pageId)?.doc).toBeDefined();
  }, 15_000);

  it('double-detach plus reconnect during grace does not destroy the live Y.Doc', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'last', ws: stubWs(), userId: USER_A, writable: true,
    });
    await runtimeA!.detachSocket(pageId, 'last');
    await runtimeA!.detachSocket(pageId, 'last');

    await runtimeA!.attachSocket(pageId, {
      id: 'reconnect', ws: stubWs(), userId: USER_A, writable: true,
    });
    const doc = runtimeA!.getRoom(pageId)?.doc;
    expect(doc).toBeDefined();
    doc!.getText('t').insert(0, 'still-here');

    await new Promise((r) => setTimeout(r, COLLAB_EMPTY_ROOM_GRACE_MS + 250));

    const live = runtimeA!.getRoom(pageId);
    expect(live?.doc).toBe(doc);
    expect(live?.doc.getText('t').toString()).toBe('still-here');
    expect(live?.sockets.has('reconnect')).toBe(true);
    await expect(assertNoLiveCollabRoom(pageId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'collab_session_active',
    });
  }, 15_000);

  it('bus tombstone carries 4403 on flag-off so peer sockets do not close 4404', async () => {
    const pageId = nextPageId();
    const codes: number[] = [];
    await runtimeB!.attachSocket(pageId, {
      id: 'b1',
      ws: stubWs((code) => { codes.push(code); }),
      userId: USER_B,
      writable: true,
    });

    await runtimeA!.tombstone(pageId, 4403, 'flag_off');

    await vi.waitFor(() => {
      expect(codes).toContain(4403);
    }, { timeout: 2_000 });
    expect(codes).not.toContain(4404);
  });

  it('stamps awareness identity so a client-claimed name is not what peers see', async () => {
    const pageId = nextPageId();
    const identity = { id: 'user-a', name: 'Alice', color: 'hsl(10 50% 40%)' };
    await runtimeA!.attachSocket(pageId, {
      id: 'editor',
      ws: stubWs(),
      userId: USER_A,
      writable: true,
      identity,
    });

    const { frame: spoofed, clientID: senderId } = encodeAwarenessFrame({
      user: { id: 'user-a', name: 'Definitely Not Alice', color: '#fff' },
    });
    expect(await runtimeA!.handleInboundFrame(pageId, 'editor', spoofed)).toBe('ok');

    const room = runtimeA!.getRoom(pageId);
    expect(room).toBeDefined();
    const ids = [...room!.awareness.getStates().keys()];
    expect(ids, 'stamping must not inject a throwaway Awareness clientID').toEqual([senderId]);

    const names = [...room!.awareness.getStates().values()]
      .map((s) => (s as { user?: { name?: string } }).user?.name)
      .filter((n): n is string => typeof n === 'string');
    expect(names).toContain('Alice');
    expect(names).not.toContain('Definitely Not Alice');
  });

  it('refuses corrupt persisted Yjs bytes without publishing a live session', async () => {
    if (!main) throw new Error('unreachable');
    const pageId = nextPageId();
    await query(
      'INSERT INTO page_collaborative_docs (page_id, doc_state, state_vector) VALUES ($1, $2, $3)',
      [pageId, Buffer.from([255]), Buffer.alloc(0)],
    );
    await expect(runtimeA!.attachSocket(pageId, {
      id: 'corrupt-document', ws: stubWs(), userId: USER_A, writable: true,
    })).rejects.toThrow();
    expect(runtimeA!.getRoom(pageId)).toBeUndefined();
    expect(await main.sMembers(`collab:active:${pageId}`)).toEqual([]);
    await expect(assertNoLiveCollabRoom(pageId)).resolves.toBeUndefined();
    await query('DELETE FROM page_collaborative_docs WHERE page_id = $1', [pageId]);
    const recovered = await runtimeA!.attachSocket(pageId, {
      id: 'repaired-document', ws: stubWs(), userId: USER_A, writable: true,
    });
    expect(recovered.writable).toBe(true);
    expect(yDocToHtml(runtimeA!.getRoom(pageId)!.doc)).toBe('<p>seed</p>');
  });

  it('a fresh runtime reads the final edit after orderly shutdown', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'ed', ws: stubWs(), userId: USER_A, writable: true,
    });
    const edit = new Y.Doc();
    try {
      Y.applyUpdate(edit, Y.encodeStateAsUpdate(runtimeA!.getRoom(pageId)!.doc));
      const paragraph = new Y.XmlElement('paragraph');
      const text = new Y.XmlText();
      text.insert(0, 'SAVED_ON_SHUTDOWN');
      paragraph.insert(0, [text]);
      edit.getXmlFragment('default').push([paragraph]);
      expect(await runtimeA!.handleInboundFrame(pageId, 'ed', encodeSyncUpdate(Y.encodeStateAsUpdate(edit)))).toBe('ok');
      await runtimeA!.close();
      runtimeA = await createCollabRuntime(main!, 'pod-a');
      await runtimeA.attachSocket(pageId, {
        id: 'reopened', ws: stubWs(), userId: USER_A, writable: true,
      });
      expect(yDocToHtml(runtimeA.getRoom(pageId)!.doc)).toContain('SAVED_ON_SHUTDOWN');
      const saved = await query<{ body_html: string }>('SELECT body_html FROM pages WHERE id = $1', [pageId]);
      expect(saved.rows[0]!.body_html).toContain('SAVED_ON_SHUTDOWN');
    } finally {
      edit.destroy();
    }
  });

  it('activates the durable admission before BYTEA initialization so a writer already 409s', async () => {
    if (!main) throw new Error('unreachable');
    const pageId = nextPageId();
    const holder = await getPool().connect();
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock($1, $2)', [COLLAB_INIT_LOCK_KEY, pageId]);
    const attachP = runtimeA!.attachSocket(pageId, {
      id: 'init', ws: stubWs(), userId: USER_A, writable: true,
    });
    try {
      await vi.waitFor(async () => {
        const admission = await query<{ present: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM page_runtime_admissions
              WHERE page_id = $1 AND released_at IS NULL
           ) AS present`,
          [pageId],
        );
        expect(admission.rows[0]?.present).toBe(true);
      });
      await expect(assertNoLiveCollabRoom(pageId)).rejects.toMatchObject({
        statusCode: 409,
        code: 'collab_session_active',
      });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await attachP;
    }
  });

  it('drops queued mutations after disconnect or permission loss before releasing the final admission', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'queued-detach', ws: stubWs(), userId: USER_A, writable: true,
    });
    await runtimeA!.attachSocket(pageId, {
      id: 'queued-demote', ws: stubWs(), userId: USER_A, writable: true,
    });
    const detachedDraft = new Y.Doc();
    detachedDraft.getText('late-detach').insert(0, 'must stay in the disconnected browser');
    const demotedDraft = new Y.Doc();
    demotedDraft.getText('late-demote').insert(0, 'must stay in the read-only browser');
    const holder = await getPool().connect();
    const frames: Array<Promise<CollabInboundResult>> = [];
    let cleanup: Promise<void[]> | undefined;
    let released = false;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1, $2)', [PAGE_LIFECYCLE_LOCK_KEY, pageId]);
      frames.push(
        runtimeA!.handleInboundFrame(pageId, 'queued-detach', encodeSyncUpdate(Y.encodeStateAsUpdate(detachedDraft))),
        runtimeA!.handleInboundFrame(pageId, 'queued-demote', encodeSyncUpdate(Y.encodeStateAsUpdate(demotedDraft))),
      );
      await vi.waitFor(async () => {
        const waiting = await query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM pg_locks
            WHERE locktype = 'advisory' AND classid = $1 AND objid = $2
              AND objsubid = 2 AND NOT granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          [PAGE_LIFECYCLE_LOCK_KEY, pageId],
        );
        expect(Number(waiting.rows[0]!.count)).toBeGreaterThanOrEqual(2);
      });
      cleanup = Promise.all([
        runtimeA!.demoteSocket(pageId, 'queued-demote'),
        runtimeA!.detachSocket(pageId, 'queued-detach'),
      ]);
      await holder.query('ROLLBACK');
      released = true;
      expect(await Promise.all(frames)).toEqual(['dropped', 'dropped']);
      await cleanup;
      const row = await query<{ doc_state: Buffer }>(
        'SELECT doc_state FROM page_collaborative_docs WHERE page_id = $1',
        [pageId],
      );
      const persisted = new Y.Doc();
      try {
        Y.applyUpdate(persisted, new Uint8Array(row.rows[0]!.doc_state));
        expect(persisted.getText('late-detach').toString()).toBe('');
        expect(persisted.getText('late-demote').toString()).toBe('');
      } finally {
        persisted.destroy();
      }
      expect(runtimeA!.getRoom(pageId)!.doc.getText('late-detach').toString()).toBe('');
      expect(runtimeA!.getRoom(pageId)!.doc.getText('late-demote').toString()).toBe('');
      await expect(assertNoLiveCollabRoom(pageId)).resolves.toBeUndefined();
    } finally {
      if (!released) await holder.query('ROLLBACK');
      holder.release();
      await Promise.allSettled(frames);
      await cleanup;
      detachedDraft.destroy();
      demotedDraft.destroy();
    }
  });

  it('a reconnect racing a real disconnect flush retains a usable writable admission', async () => {
    if (!main) throw new Error('unreachable');
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'first', ws: stubWs(), userId: USER_A, writable: true,
    });
    const holder = await getPool().connect();
    let detach: Promise<void> | undefined;
    let reconnect: Promise<unknown> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE page_collaborative_docs IN ACCESS EXCLUSIVE MODE');
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      detach = runtimeA!.detachSocket(pageId, 'first');
      await vi.waitFor(async () => {
        const blocked = await query<{ blocked: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))
           ) AS blocked`, [holderPid],
        );
        expect(blocked.rows[0]!.blocked).toBe(true);
      });
      reconnect = runtimeA!.attachSocket(pageId, {
        id: 'reconnect', ws: stubWs(), userId: USER_A, writable: true,
      });
      await holder.query('COMMIT');
      await Promise.all([detach, reconnect]);
      const edit = new Y.Doc();
      try {
        edit.getText('reconnected-edit').insert(0, 'ADMITTED_AFTER_FLUSH');
        expect(await runtimeA!.handleInboundFrame(
          pageId, 'reconnect', encodeSyncUpdate(Y.encodeStateAsUpdate(edit)),
        )).toBe('ok');
        expect(runtimeA!.getRoom(pageId)!.doc.getText('reconnected-edit').toString()).toBe('ADMITTED_AFTER_FLUSH');
      } finally {
        edit.destroy();
      }
      await runtimeA!.detachSocket(pageId, 'reconnect');
      await expect(assertNoLiveCollabRoom(pageId)).resolves.toBeUndefined();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await Promise.allSettled([detach, reconnect]);
    }
  });

  it('a queued old-generation reset cannot retire the fresh room that replaced it', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'old-generation', ws: stubWs(), userId: USER_A, writable: true,
    });
    const oldRoom = runtimeA!.getRoom(pageId)!;
    const holder = await getPool().connect();
    let detach: Promise<void> | undefined;
    let freshJoin: Promise<unknown> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE page_collaborative_docs IN ACCESS EXCLUSIVE MODE');
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      detach = runtimeA!.detachSocket(pageId, 'old-generation');
      await vi.waitFor(async () => {
        const blocked = await query<{ blocked: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))
           ) AS blocked`, [holderPid],
        );
        expect(blocked.rows[0]!.blocked).toBe(true);
      });
      freshJoin = runtimeA!.attachSocket(pageId, {
        id: 'fresh-generation', ws: stubWs(), userId: USER_A, writable: true,
      });
      await main!.publish(collabDocChannel(pageId), JSON.stringify({
        origin: 'delayed-peer', kind: 'tombstone', code: 1001, reason: 'doc_reset',
      }));
      await vi.waitFor(() => expect(oldRoom.resetFrozen).toBe(true));
      await holder.query('COMMIT');
      await Promise.all([detach, freshJoin]);
      await vi.waitFor(() => expect(oldRoom.flushing).toBe(false));
      const edit = new Y.Doc();
      try {
        edit.getText('current-generation').insert(0, 'STILL_ADMITTED');
        expect(await runtimeA!.handleInboundFrame(
          pageId, 'fresh-generation', encodeSyncUpdate(Y.encodeStateAsUpdate(edit)),
        )).toBe('ok');
        expect(runtimeA!.getRoom(pageId)!.doc.getText('current-generation').toString()).toBe('STILL_ADMITTED');
      } finally {
        edit.destroy();
      }
      await runtimeA!.detachSocket(pageId, 'fresh-generation');
      await expect(assertNoLiveCollabRoom(pageId)).resolves.toBeUndefined();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await Promise.allSettled([detach, freshJoin]);
    }
  });

  it.each(['join', 'frame'] as const)('retains admission ownership when %s validation loses its real PostgreSQL connection', async (entry) => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'existing-writer', ws: stubWs(), userId: USER_A, writable: true,
    });
    const holder = await getPool().connect();
    let joining: Promise<unknown> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1, $2)', [PAGE_LIFECYCLE_LOCK_KEY, pageId]);
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      if (entry === 'join') {
        joining = runtimeA!.attachSocket(pageId, {
          id: 'interrupted-join', ws: stubWs(), userId: USER_A, writable: true,
        }).then((result) => result, (error: unknown) => error);
      } else {
        const draft = new Y.Doc();
        appendParagraph(draft, 'NEVER_ADMITTED');
        const frame = encodeSyncUpdate(Y.encodeStateAsUpdate(draft));
        draft.destroy();
        joining = runtimeA!.handleInboundFrame(pageId, 'existing-writer', frame)
          .then((result) => result, (error: unknown) => error);
      }
      let blockedPid: number | undefined;
      await vi.waitFor(async () => {
        const blocked = await query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
          [holderPid],
        );
        blockedPid = blocked.rows[0]?.pid;
        expect(blockedPid).toBeDefined();
      });
      const terminated = await query<{ terminated: boolean }>(
        'SELECT pg_terminate_backend($1) AS terminated', [blockedPid],
      );
      expect(terminated.rows[0]!.terminated).toBe(true);
      await holder.query('ROLLBACK');
      if (entry === 'join') expect(await joining).toBeInstanceOf(Error);
      else expect(await joining).toBe('dropped');
      const retried = await runtimeA!.attachSocket(pageId, {
        id: 'retried-join', ws: stubWs(), userId: USER_A, writable: true,
      });
      expect(retried.writable).toBe(true);
      await runtimeA!.detachSocket(pageId, 'existing-writer');
      await runtimeA!.detachSocket(pageId, 'retried-join');
      // A validation error must not strand the old token behind a replacement.
      await expect(assertNoLiveCollabRoom(pageId)).resolves.toBeUndefined();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await joining;
      await runtimeA!.detachSocket(pageId, 'interrupted-join');
    }
  });

  it('sends an awareness snapshot to a joining socket when states already exist', async () => {
    const pageId = nextPageId();
    const sent: Uint8Array[] = [];
    await runtimeA!.attachSocket(pageId, {
      id: 'a1', ws: stubWs(), userId: USER_A, writable: true,
      identity: { id: 'user-a', name: 'Alice', color: 'hsl(10 50% 40%)' },
    });
    const { frame } = encodeAwarenessFrame({
      user: { id: 'user-a', name: 'Alice', color: 'hsl(10 50% 40%)' },
    });
    expect(await runtimeA!.handleInboundFrame(pageId, 'a1', frame)).toBe('ok');

    await runtimeA!.attachSocket(pageId, {
      id: 'b1',
      ws: {
        readyState: 1,
        send(data: Uint8Array) { sent.push(data); },
        close() {},
      } as unknown as WebSocket,
      userId: USER_B,
      writable: true,
    });
    expect(sent.length).toBeGreaterThan(0);
  });

  it('removeAwarenessStates on detach so remaining peers drop the leaver', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'a1', ws: stubWs(), userId: USER_A, writable: true,
      identity: { id: 'user-a', name: 'Alice', color: 'hsl(10 50% 40%)' },
    });
    await runtimeA!.attachSocket(pageId, {
      id: 'b1', ws: stubWs(), userId: USER_B, writable: true,
    });
    const { frame } = encodeAwarenessFrame({
      user: { id: 'user-a', name: 'Alice', color: 'hsl(10 50% 40%)' },
    });
    expect(await runtimeA!.handleInboundFrame(pageId, 'a1', frame)).toBe('ok');
    const namesBefore = [...(runtimeA!.getRoom(pageId)?.awareness.getStates().values() ?? [])]
      .map((s) => (s as { user?: { name?: string } }).user?.name);
    expect(namesBefore).toContain('Alice');

    await runtimeA!.detachSocket(pageId, 'a1');
    const namesAfter = [...(runtimeA!.getRoom(pageId)?.awareness.getStates().values() ?? [])]
      .map((s) => (s as { user?: { name?: string } }).user?.name)
      .filter((n): n is string => typeof n === 'string');
    expect(namesAfter).not.toContain('Alice');
  });

  it('an untagged freeze from an older pod stops the room persisting and taking state dumps until its tombstone', async () => {
    const pageId = nextPageId();
    const closes: Array<{ code: number; reason: string }> = [];
    await runtimeA!.attachSocket(pageId, {
      id: 'writer', ws: stubWs((code, reason) => closes.push({ code, reason })), userId: USER_A, writable: true,
    });
    const roomA = runtimeA!.getRoom(pageId)!;
    expect(roomA.persistable).toBe(true);
    appendParagraph(roomA.doc, 'TYPED_BEFORE_OLD_POD_RESET');
    // A pod that predates #2034 still resets in place: freeze, replace, tombstone.
    await main!.publish(collabDocChannel(pageId), JSON.stringify({
      origin: 'older-pod', kind: 'freeze', reason: 'doc_reset',
    }));
    await vi.waitFor(() => expect(roomA.resetFrozen).toBe(true));
    expect(roomA.persistable).toBe(false);
    expect(roomA.persistTimer).toBeNull();
    await persist.flushCollabPersist(roomA);
    const body = await query<{ body_html: string }>('SELECT body_html FROM pages WHERE id = $1', [pageId]);
    expect(body.rows[0]!.body_html).not.toContain('TYPED_BEFORE_OLD_POD_RESET');

    await main!.publish(collabDocChannel(pageId), JSON.stringify({
      origin: 'older-pod', kind: 'tombstone', code: 1001, reason: 'doc_reset',
    }));
    await vi.waitFor(() => expect(runtimeA!.getRoom(pageId)).toBeUndefined());
    expect(closes).toEqual([{ code: 1001, reason: 'doc_reset' }]);
    await expect(assertNoLiveCollabRoom(pageId)).resolves.toBeUndefined();
  });

  it('a throwing bus apply does not skip the rest of the queue', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, {
      id: 'writer', ws: stubWs(), userId: USER_A, writable: true,
    });
    const roomA = runtimeA!.getRoom(pageId)!;
    const roomB = await runtimeB!.getOrCreateRoom(pageId);
    await main!.publish(collabDocChannel(pageId), JSON.stringify({
      origin: runtimeA!.podId,
      kind: 'sync',
      update: '!!!not-a-yjs-update!!!',
      lifecycleRevision: roomA.lifecycleRevision,
      admission: roomA.admission,
    }));
    const good = Y.encodeStateAsUpdate((() => {
      const d = new Y.Doc();
      d.getText('t').insert(0, 'after-bad');
      return d;
    })());
    await main!.publish(collabDocChannel(pageId), JSON.stringify({
      origin: runtimeA!.podId,
      kind: 'sync',
      update: Buffer.from(good).toString('base64'),
      lifecycleRevision: roomA.lifecycleRevision,
      admission: roomA.admission,
    }));
    await vi.waitFor(() => {
      expect(roomB.doc.getText('t').toString()).toContain('after-bad');
    }, { timeout: 4_000 });
  });

  /** Every message on the page's channel; `drain` returns once earlier publications arrived. */
  async function observeBus(pageId: number) {
    const messages: Array<{ origin: string; kind: string }> = [];
    const observer = main!.duplicate() as RedisClientType;
    await observer.connect();
    await observer.subscribe(collabDocChannel(pageId), (raw) => messages.push(JSON.parse(raw)));
    return {
      messages,
      async drain(): Promise<void> {
        // Both runtimes publish through `main`, so its barrier arrives last.
        await main!.publish(collabDocChannel(pageId), JSON.stringify({ origin: 'probe', kind: 'barrier' }));
        await vi.waitFor(() => {
          expect(messages.some((message) => message.kind === 'barrier')).toBe(true);
        });
      },
      async close(): Promise<void> {
        await observer.unsubscribe(collabDocChannel(pageId));
        await observer.quit();
      },
    };
  }

  /** A message on the page's channel from a pod that is neither runtime. */
  async function publishFromCommitPod(pageId: number, message: Record<string, unknown>): Promise<void> {
    await main!.publish(collabDocChannel(pageId), JSON.stringify({ origin: 'commit-pod', ...message }));
  }

  /**
   * A room handles its inbound messages one at a time, in order: once it took
   * this control, it has finished with every message published before it.
   */
  async function inboundHandled(room: CollabRoom): Promise<void> {
    const version = room.pagesVersion + 1;
    await publishFromCommitPod(room.pageId, {
      kind: 'control',
      update: Buffer.from(JSON.stringify({ type: 'pages_version', version }), 'utf8').toString('base64'),
    });
    await vi.waitFor(() => expect(room.pagesVersion).toBe(version), { timeout: 4_000 });
  }

  /** The origin of every transaction the document applies from now on. */
  function updateOrigins(doc: Y.Doc): unknown[] {
    const origins: unknown[] = [];
    doc.on('update', (_update: Uint8Array, origin: unknown) => { origins.push(origin); });
    return origins;
  }

  describe('image markers after a Confluence commit (#1764)', () => {
    const IMAGE_SRC = '/api/attachments/local-src/x.png';
    const MARKERS = [{ src: IMAGE_SRC, filename: 'x.png' }];
    const MARKED = {
      src: IMAGE_SRC,
      'data-confluence-filename': 'x.png',
      'data-confluence-image-source': 'attachment',
    };
    const MARK_FILE = 'data-confluence-filename="x.png"';
    const MARK_SOURCE = 'data-confluence-image-source="attachment"';

    /** A page whose first writable join seeds the room from `html`. */
    async function imagePage(html = `<p>image</p><img src="${IMAGE_SRC}">`): Promise<number> {
      const pageId = nextPageId();
      await query('UPDATE pages SET body_html = $2 WHERE id = $1', [pageId, html]);
      return pageId;
    }

    function elements(doc: Y.Doc, nodeName: string): Y.XmlElement[] {
      return [...doc.getXmlFragment('default').createTreeWalker(
        (type) => type instanceof Y.XmlElement && type.nodeName === nodeName,
      )] as Y.XmlElement[];
    }

    function imageAttributes(doc: Y.Doc): Array<Record<string, unknown>> {
      return elements(doc, 'image').map((image) => image.getAttributes());
    }

    it('marks the owning room in place with one incremental sync that the peer runtime applies without an echo (#1764)', async () => {
      const pageId = await imagePage();
      await runtimeA!.attachSocket(pageId, { id: 'a1', ws: stubWs(), userId: USER_A, writable: true });
      await runtimeB!.attachSocket(pageId, { id: 'b1', ws: stubWs(), userId: USER_B, writable: true });
      const roomA = runtimeA!.getRoom(pageId)!;
      const roomB = runtimeB!.getRoom(pageId)!;
      const originsA: unknown[] = [];
      roomA.doc.on('update', (_update: Uint8Array, origin: unknown) => { originsA.push(origin); });
      const bus = await observeBus(pageId);
      const request = await admitPageRuntime(pageId, USER_A, 'collab_request');
      try {
        await runtimeA!.markUploadedImages(pageId, request, MARKERS, await docEpochOf(pageId));

        expect(imageAttributes(roomA.doc)).toEqual([MARKED]);
        expect(originsA).toEqual([COLLAB_IMAGE_MARKER_ORIGIN]);
        // Pod B's memory, before any persist of B could merge the persisted document.
        await vi.waitFor(() => expect(imageAttributes(roomB.doc)).toEqual([MARKED]));
        await bus.drain();
        expect(bus.messages.filter((message) => message.kind === 'sync').map((message) => message.origin))
          .toEqual([runtimeA!.podId]);
        expect(bus.messages.filter((message) => message.kind === 'image_markers')).toEqual([]);

        // The shape both converters use for a Confluence attachment image.
        const roomHtml = yDocToHtml(roomB.doc);
        expect(htmlToConfluence(roomHtml)).toContain('<ri:attachment ri:filename="x.png">');
        const synced = confluenceToHtml('<ac:image><ri:attachment ri:filename="x.png" /></ac:image>', 'cf-1', 'SPACE');
        for (const marker of [MARK_FILE, MARK_SOURCE]) {
          expect(synced).toContain(marker);
          expect(roomHtml).toContain(marker);
        }

        // The peer runtime's own persist keeps them.
        await persist.flushCollabPersist(roomB);
        const body = await query<{ body_html: string }>('SELECT body_html FROM pages WHERE id = $1', [pageId]);
        expect(body.rows[0]!.body_html).toContain(MARK_FILE);
      } finally {
        await releasePageRuntime(request);
        await bus.close();
      }
    });

    it('marks only unmarked image nodes whose src was uploaded, nested ones included (#1764)', async () => {
      const synced = {
        src: '/api/attachments/local-src/synced.png',
        'data-confluence-filename': 'synced.png',
        'data-confluence-image-source': 'attachment',
      };
      const pageId = await imagePage(
        `<p>a</p><img src="${IMAGE_SRC}">`
        + `<table><tbody><tr><td><img src="${IMAGE_SRC}"></td></tr></tbody></table>`
        + '<img src="/api/attachments/local-src/synced.png" data-confluence-filename="synced.png"'
        + ' data-confluence-image-source="attachment">'
        + '<img src="/api/attachments/local-src/later.png">'
        + `<div class="confluence-drawio" data-diagram-name="d"><img src="${IMAGE_SRC}" alt="d"></div>`,
      );
      await runtimeA!.attachSocket(pageId, { id: 'a1', ws: stubWs(), userId: USER_A, writable: true });
      const room = runtimeA!.getRoom(pageId)!;
      const request = await admitPageRuntime(pageId, USER_A, 'collab_request');
      try {
        await runtimeA!.markUploadedImages(pageId, request, MARKERS, await docEpochOf(pageId));
      } finally {
        await releasePageRuntime(request);
      }

      expect(imageAttributes(room.doc)).toEqual([
        MARKED,
        MARKED,
        synced,
        { src: '/api/attachments/local-src/later.png' },
      ]);
      // A draw.io node is not an image node and has no marker attributes.
      const diagrams = elements(room.doc, 'drawioDiagram');
      expect(diagrams).toHaveLength(1);
      expect(diagrams[0]!.getAttribute('data-confluence-filename')).toBeUndefined();
    });

    it('asks the owning peer over Redis when this pod owns no room for the page (#1764)', async () => {
      const pageId = await imagePage();
      await runtimeB!.attachSocket(pageId, { id: 'b1', ws: stubWs(), userId: USER_A, writable: true });
      expect(runtimeA!.getRoom(pageId)).toBeUndefined();
      const roomB = runtimeB!.getRoom(pageId)!;
      const bus = await observeBus(pageId);
      const request = await admitPageRuntime(pageId, USER_A, 'collab_request');
      try {
        await runtimeA!.markUploadedImages(pageId, request, MARKERS, await docEpochOf(pageId));

        await vi.waitFor(() => expect(imageAttributes(roomB.doc)).toEqual([MARKED]));
        await bus.drain();
        expect(bus.messages
          .filter((message) => message.kind === 'image_markers' || message.kind === 'sync')
          .map((message) => `${message.origin}:${message.kind}`))
          .toEqual([`${runtimeA!.podId}:image_markers`, `${runtimeB!.podId}:sync`]);
      } finally {
        await releasePageRuntime(request);
        await bus.close();
      }
    });

    it('ignores an image_markers message that is malformed or names another lifecycle revision (#1764)', async () => {
      const EXTERNAL_SRC = 'https://elsewhere.test/y.png';
      const UNMARKED = [{ src: IMAGE_SRC }, { src: EXTERNAL_SRC }];
      const pageId = await imagePage(`<p>image</p><img src="${IMAGE_SRC}"><img src="${EXTERNAL_SRC}">`);
      await runtimeB!.attachSocket(pageId, { id: 'b1', ws: stubWs(), userId: USER_A, writable: true });
      const roomB = runtimeB!.getRoom(pageId)!;
      const revision = roomB.lifecycleRevision;
      const origins = updateOrigins(roomB.doc);
      const bus = await observeBus(pageId);
      const ignored: Array<[string, Record<string, unknown>]> = [
        ['markers that are not a list', { lifecycleRevision: revision, markers: MARKERS[0] }],
        ['an empty filename', { lifecycleRevision: revision, markers: [{ src: IMAGE_SRC, filename: '' }] }],
        ['a filename that is not a string', {
          lifecycleRevision: revision,
          markers: [{ src: IMAGE_SRC, filename: 7 }],
        }],
        ['a src outside /api/attachments/', {
          lifecycleRevision: revision,
          markers: [{ src: EXTERNAL_SRC, filename: 'y.png' }],
        }],
        ['a valid entry beside a malformed one', {
          lifecycleRevision: revision,
          markers: [...MARKERS, { src: EXTERNAL_SRC, filename: 'y.png' }],
        }],
        ['no lifecycle revision', { markers: MARKERS }],
        ['another lifecycle revision', { lifecycleRevision: String(BigInt(revision) + 1n), markers: MARKERS }],
      ];
      try {
        for (const [label, message] of ignored) {
          await publishFromCommitPod(pageId, { kind: 'image_markers', ...message });
          await inboundHandled(roomB);
          expect(imageAttributes(roomB.doc), label).toEqual(UNMARKED);
          expect(origins, label).toEqual([]);
        }
        await bus.drain();
        expect(bus.messages.filter((message) => message.origin === runtimeB!.podId)).toEqual([]);

        // The same envelope with a well-formed payload at the room's revision is applied.
        await publishFromCommitPod(pageId, { kind: 'image_markers', lifecycleRevision: revision, markers: MARKERS });
        await vi.waitFor(() => {
          expect(imageAttributes(roomB.doc)).toEqual([MARKED, { src: EXTERNAL_SRC }]);
        }, { timeout: 4_000 });
        expect(origins).toEqual([COLLAB_IMAGE_MARKER_ORIGIN]);
      } finally {
        await bus.close();
      }
    });

    it('a room that holds no writable admission leaves its document as it is on image_markers (#1764)', async () => {
      const pageId = await imagePage();
      await runtimeB!.attachSocket(pageId, { id: 'viewer', ws: stubWs(), userId: USER_B, writable: false });
      const roomB = runtimeB!.getRoom(pageId)!;
      expect(roomB.admission).toBeNull();
      const origins = updateOrigins(roomB.doc);
      const bus = await observeBus(pageId);
      try {
        await publishFromCommitPod(pageId, {
          kind: 'image_markers',
          lifecycleRevision: roomB.lifecycleRevision,
          markers: MARKERS,
        });
        await inboundHandled(roomB);

        expect(imageAttributes(roomB.doc)).toEqual([{ src: IMAGE_SRC }]);
        expect(origins).toEqual([]);
        await bus.drain();
        expect(bus.messages.filter((message) => message.origin === runtimeB!.podId)).toEqual([]);
      } finally {
        await bus.close();
      }
    });

    it.each(['stale_lifecycle', 'admission_token_mismatch'] as const)(
      'an owning room whose fenced transaction is refused (%s) leaves its document as it is on image_markers (#1764)',
      async (fence) => {
        const pageId = await imagePage();
        await runtimeB!.attachSocket(pageId, { id: 'b1', ws: stubWs(), userId: USER_A, writable: true });
        const roomB = runtimeB!.getRoom(pageId)!;
        const revision = roomB.lifecycleRevision;
        const origins = updateOrigins(roomB.doc);
        // PostgreSQL has moved on; the room has not been told yet.
        if (fence === 'stale_lifecycle') {
          await query('UPDATE pages SET lifecycle_revision = lifecycle_revision + 1 WHERE id = $1', [pageId]);
        } else {
          await releasePageRuntime(roomB.admission!);
        }
        const bus = await observeBus(pageId);
        const info = vi.spyOn(logger, 'info');
        const warn = vi.spyOn(logger, 'warn');
        try {
          await publishFromCommitPod(pageId, { kind: 'image_markers', lifecycleRevision: revision, markers: MARKERS });
          await inboundHandled(roomB);

          expect(imageAttributes(roomB.doc)).toEqual([{ src: IMAGE_SRC }]);
          expect(origins).toEqual([]);
          await bus.drain();
          expect(bus.messages.filter((message) => message.origin === runtimeB!.podId)).toEqual([]);
          // An expected refusal, logged with its reason; not a failure.
          expect(info).toHaveBeenCalledWith({ pageId, step: 'room', reason: fence }, 'collab.image_markers_refused');
          expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'collab.image_markers_failed');
          expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'collab: bus apply failed');
        } finally {
          info.mockRestore();
          warn.mockRestore();
          if (fence === 'stale_lifecycle') {
            await query('UPDATE pages SET lifecycle_revision = lifecycle_revision - 1 WHERE id = $1', [pageId]);
          }
          await bus.close();
        }
      },
    );

    it('a commit pod whose own room is read-only asks the owning peer, whose sync then marks that room too (#1764)', async () => {
      const pageId = await imagePage();
      await runtimeB!.attachSocket(pageId, { id: 'b1', ws: stubWs(), userId: USER_A, writable: true });
      // Joined after the writer, so this read-only room starts from the persisted document.
      await runtimeA!.attachSocket(pageId, { id: 'viewer', ws: stubWs(), userId: USER_B, writable: false });
      const roomA = runtimeA!.getRoom(pageId)!;
      const roomB = runtimeB!.getRoom(pageId)!;
      expect(roomA.admission).toBeNull();
      const originsA = updateOrigins(roomA.doc);
      const bus = await observeBus(pageId);
      const request = await admitPageRuntime(pageId, USER_A, 'collab_request');
      try {
        await runtimeA!.markUploadedImages(pageId, request, MARKERS, await docEpochOf(pageId));

        await vi.waitFor(() => expect(imageAttributes(roomA.doc)).toEqual([MARKED]), { timeout: 4_000 });
        expect(imageAttributes(roomB.doc)).toEqual([MARKED]);
        // Never a transaction of its own: a room without an admission is not an owner.
        expect(originsA).toEqual(['redis']);
        await bus.drain();
        expect(bus.messages
          .filter((message) => message.kind === 'image_markers' || message.kind === 'sync')
          .map((message) => `${message.origin}:${message.kind}`))
          .toEqual([`${runtimeA!.podId}:image_markers`, `${runtimeB!.podId}:sync`]);
      } finally {
        await releasePageRuntime(request);
        await bus.close();
      }
    });

    it('marks the persisted document when no room owns the page, so a room that loads it later has the markers (#1764)', async () => {
      const pageId = await imagePage();
      await runtimeA!.attachSocket(pageId, { id: 'a1', ws: stubWs(), userId: USER_A, writable: true });
      await runtimeA!.detachSocket(pageId, 'a1');
      await runtimeA!.dropRoom(pageId);
      expect(runtimeA!.getRoom(pageId)).toBeUndefined();
      const request = await admitPageRuntime(pageId, USER_A, 'collab_request');
      try {
        await runtimeA!.markUploadedImages(pageId, request, MARKERS, await docEpochOf(pageId));
      } finally {
        await releasePageRuntime(request);
      }

      expect(await persist.htmlFromPersistedDoc(pageId)).toContain(MARK_FILE);
      await runtimeB!.attachSocket(pageId, { id: 'b1', ws: stubWs(), userId: USER_A, writable: true });
      expect(imageAttributes(runtimeB!.getRoom(pageId)!.doc)).toEqual([MARKED]);
    });

    it('an owning room that missed image_markers takes the markers from the persisted document at its next persist (#1764)', async () => {
      const pageId = await imagePage();
      await runtimeB!.attachSocket(pageId, { id: 'b1', ws: stubWs(), userId: USER_A, writable: true });
      expect(runtimeA!.getRoom(pageId)).toBeUndefined();
      const roomB = runtimeB!.getRoom(pageId)!;
      // Redis pub/sub delivers at most once: lose the one message that asks the owner to mark.
      const redis = main!;
      const publish = redis.publish.bind(redis);
      const lost: string[] = [];
      const publishSpy = vi.spyOn(redis, 'publish').mockImplementation(((channel: string, message: string) => {
        const parsed: unknown = JSON.parse(message);
        const asksToMark = parsed !== null && typeof parsed === 'object'
          && 'kind' in parsed && parsed.kind === 'image_markers';
        if (!asksToMark) return publish(channel, message);
        lost.push(message);
        return Promise.resolve(0);
      }) as typeof redis.publish);
      const request = await admitPageRuntime(pageId, USER_A, 'collab_request');
      try {
        await runtimeA!.markUploadedImages(pageId, request, MARKERS, await docEpochOf(pageId));
      } finally {
        publishSpy.mockRestore();
        await releasePageRuntime(request);
      }
      expect(lost).toHaveLength(1);
      await inboundHandled(roomB);
      expect(imageAttributes(roomB.doc)).toEqual([{ src: IMAGE_SRC }]);
      expect(await persist.htmlFromPersistedDoc(pageId)).toContain(MARK_FILE);

      // The owner keeps editing its unmarked document; its persist merges the marked row first.
      appendParagraph(roomB.doc, 'EDIT_AFTER_MISSED_MARKERS');
      await persist.flushCollabPersist(roomB);

      expect(imageAttributes(roomB.doc)).toEqual([MARKED]);
      const body = await query<{ body_html: string }>('SELECT body_html FROM pages WHERE id = $1', [pageId]);
      const persisted = await persist.htmlFromPersistedDoc(pageId);
      for (const kept of [MARK_FILE, MARK_SOURCE, 'EDIT_AFTER_MISSED_MARKERS']) {
        expect(body.rows[0]!.body_html).toContain(kept);
        expect(persisted).toContain(kept);
      }
    });

    it.each(['stale_lifecycle', 'page_write_busy'] as const)(
      'a %s fence leaves the room and the persisted document unmarked and does not throw (#1764)',
      async (fence) => {
        const pageId = await imagePage();
        await runtimeA!.attachSocket(pageId, { id: 'a1', ws: stubWs(), userId: USER_A, writable: true });
        const room = runtimeA!.getRoom(pageId)!;
        const request = await admitPageRuntime(pageId, USER_A, 'collab_request');
        const foreign = fence === 'page_write_busy'
          ? await reservePageWriteIntent({
            pageIds: [pageId],
            kind: 'page.labels',
            actorId: USER_A,
            effect: { effectClass: 'remote' },
          })
          : null;
        if (fence === 'stale_lifecycle') {
          await query('UPDATE pages SET lifecycle_revision = lifecycle_revision + 1 WHERE id = $1', [pageId]);
        }
        const info = vi.spyOn(logger, 'info');
        const warn = vi.spyOn(logger, 'warn');
        try {
          await expect(runtimeA!.markUploadedImages(pageId, request, MARKERS, await docEpochOf(pageId)))
            .resolves.toBeUndefined();
          expect(imageAttributes(room.doc)).toEqual([{ src: IMAGE_SRC }]);
          expect(await persist.htmlFromPersistedDoc(pageId)).not.toContain('data-confluence-filename');
          // Both steps were refused by the write fence: an expected outcome, logged with its reason.
          for (const step of ['room', 'persisted']) {
            expect(info).toHaveBeenCalledWith({ pageId, step, reason: fence }, 'collab.image_markers_refused');
          }
          expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'collab.image_markers_failed');
        } finally {
          info.mockRestore();
          warn.mockRestore();
          if (foreign) await cancelPageWriteIntentBeforeEffect(foreign);
          if (fence === 'stale_lifecycle') {
            await query('UPDATE pages SET lifecycle_revision = lifecycle_revision - 1 WHERE id = $1', [pageId]);
          }
          await releasePageRuntime(request);
        }
      },
    );

    it('logs a failure that is not a fence refusal as a warning and does not throw (#1764)', async () => {
      const pageId = await imagePage();
      await runtimeA!.attachSocket(pageId, { id: 'a1', ws: stubWs(), userId: USER_A, writable: true });
      const room = runtimeA!.getRoom(pageId)!;
      const request = await admitPageRuntime(pageId, USER_A, 'collab_request');
      // PostgreSQL rejects the write of the persisted document: not a decision of the write fence.
      await query(`ALTER TABLE page_collaborative_docs
        ADD CONSTRAINT collab_test_reject_marks CHECK (FALSE) NOT VALID`);
      const info = vi.spyOn(logger, 'info');
      const warn = vi.spyOn(logger, 'warn');
      try {
        await expect(runtimeA!.markUploadedImages(pageId, request, MARKERS, await docEpochOf(pageId)))
          .resolves.toBeUndefined();

        // The in-place step does not depend on the persisted one.
        expect(imageAttributes(room.doc)).toEqual([MARKED]);
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ pageId, step: 'persisted', err: expect.objectContaining({ code: '23514' }) }),
          'collab.image_markers_failed',
        );
        expect(info).not.toHaveBeenCalledWith(expect.anything(), 'collab.image_markers_refused');
      } finally {
        info.mockRestore();
        warn.mockRestore();
        await query('ALTER TABLE page_collaborative_docs DROP CONSTRAINT collab_test_reject_marks');
        await releasePageRuntime(request);
      }
    });
  });

  describe('task ids after a Confluence commit (#1751)', () => {
    /** A page whose first writable join seeds the room with one task that carries no id. */
    async function taskPage(): Promise<number> {
      const pageId = nextPageId();
      await query('UPDATE pages SET body_html = $2 WHERE id = $1', [
        pageId,
        '<ul data-type="taskList"><li data-type="taskItem" data-checked="false">A</li></ul>',
      ]);
      return pageId;
    }

    function taskIds(doc: Y.Doc): Array<string | null> {
      return collabTaskItems(doc).map((item) => item.taskId);
    }

    function carriesTaskIds(doc: Y.Doc): boolean {
      return doc.getMap('compendiq.meta').get('confluenceTaskIds') === true;
    }

    /** A task_ids entry that gives the room's only task `taskId`. */
    function markerFor(doc: Y.Doc, taskId: string): Record<string, unknown> {
      const [item] = collabTaskItems(doc);
      return { client: item!.client, clock: item!.clock, taskId };
    }

    it('ignores a task_ids message that is malformed or names another lifecycle revision (#1751)', async () => {
      const pageId = await taskPage();
      await runtimeB!.attachSocket(pageId, { id: 'b1', ws: stubWs(), userId: USER_A, writable: true });
      const roomB = runtimeB!.getRoom(pageId)!;
      const revision = roomB.lifecycleRevision;
      const valid = markerFor(roomB.doc, '42');
      const origins = updateOrigins(roomB.doc);
      const bus = await observeBus(pageId);
      const ignored: Array<[string, Record<string, unknown>]> = [
        ['task ids that are not a list', { lifecycleRevision: revision, taskIds: valid }],
        ['a negative clock', { lifecycleRevision: revision, taskIds: [{ ...valid, clock: -1 }] }],
        ['a client that is not an integer', { lifecycleRevision: revision, taskIds: [{ ...valid, client: 1.5 }] }],
        ['a task id with a leading zero', { lifecycleRevision: revision, taskIds: [{ ...valid, taskId: '042' }] }],
        ['a task id above 2^63 - 1', {
          lifecycleRevision: revision,
          taskIds: [{ ...valid, taskId: '9223372036854775808' }],
        }],
        ['a task id that is not a string', { lifecycleRevision: revision, taskIds: [{ ...valid, taskId: 42 }] }],
        ['a valid entry beside a malformed one', {
          lifecycleRevision: revision,
          taskIds: [valid, { ...valid, taskId: '' }],
        }],
        ['no lifecycle revision', { taskIds: [valid] }],
        ['another lifecycle revision', { lifecycleRevision: String(BigInt(revision) + 1n), taskIds: [valid] }],
      ];
      try {
        for (const [label, message] of ignored) {
          await publishFromCommitPod(pageId, { kind: 'task_ids', ...message });
          await inboundHandled(roomB);
          expect(taskIds(roomB.doc), label).toEqual([null]);
          expect(carriesTaskIds(roomB.doc), label).toBe(false);
          expect(origins, label).toEqual([]);
        }
        await bus.drain();
        expect(bus.messages.filter((message) => message.origin === runtimeB!.podId)).toEqual([]);

        // The same envelope with a well-formed payload at the room's revision is
        // applied in one transaction, which records that the tasks carry ids.
        await publishFromCommitPod(pageId, { kind: 'task_ids', lifecycleRevision: revision, taskIds: [valid] });
        await vi.waitFor(() => expect(taskIds(roomB.doc)).toEqual(['42']), { timeout: 4_000 });
        expect(carriesTaskIds(roomB.doc)).toBe(true);
        expect(origins).toEqual([COLLAB_TASK_ID_ORIGIN]);
      } finally {
        await bus.close();
      }
    });

    it('records only that the tasks carry ids on a task_ids message with no entries (#1751)', async () => {
      const pageId = await taskPage();
      await runtimeB!.attachSocket(pageId, { id: 'b1', ws: stubWs(), userId: USER_A, writable: true });
      const roomB = runtimeB!.getRoom(pageId)!;
      const origins = updateOrigins(roomB.doc);

      // A commit whose tasks all carried their ids has no marker to send.
      await publishFromCommitPod(pageId, { kind: 'task_ids', lifecycleRevision: roomB.lifecycleRevision, taskIds: [] });
      await vi.waitFor(() => expect(carriesTaskIds(roomB.doc)).toBe(true), { timeout: 4_000 });
      expect(taskIds(roomB.doc)).toEqual([null]);
      expect(origins).toEqual([COLLAB_TASK_ID_ORIGIN]);
    });

    it('records carried ids in the persisted document when no room owns the page, without a marker (#1751)', async () => {
      const pageId = await taskPage();
      await runtimeA!.attachSocket(pageId, { id: 'a1', ws: stubWs(), userId: USER_A, writable: true });
      await runtimeA!.detachSocket(pageId, 'a1');
      await runtimeA!.dropRoom(pageId);
      expect(runtimeA!.getRoom(pageId)).toBeUndefined();
      const request = await admitPageRuntime(pageId, USER_A, 'collab_request');
      try {
        await runtimeA!.markWrittenTaskIds(pageId, request, [], await docEpochOf(pageId));
      } finally {
        await releasePageRuntime(request);
      }

      const persisted = await query<{ doc_state: Buffer }>(
        'SELECT doc_state FROM page_collaborative_docs WHERE page_id = $1',
        [pageId],
      );
      const doc = new Y.Doc();
      Y.applyUpdate(doc, new Uint8Array(persisted.rows[0]!.doc_state));
      expect(carriesTaskIds(doc)).toBe(true);
      expect(taskIds(doc)).toEqual([null]);
    });

    it('a room that holds no writable admission leaves its document as it is on task_ids (#1751)', async () => {
      const pageId = await taskPage();
      await runtimeB!.attachSocket(pageId, { id: 'viewer', ws: stubWs(), userId: USER_B, writable: false });
      const roomB = runtimeB!.getRoom(pageId)!;
      expect(roomB.admission).toBeNull();
      const origins = updateOrigins(roomB.doc);
      const bus = await observeBus(pageId);
      try {
        await publishFromCommitPod(pageId, {
          kind: 'task_ids',
          lifecycleRevision: roomB.lifecycleRevision,
          taskIds: [markerFor(roomB.doc, '42')],
        });
        await inboundHandled(roomB);

        expect(taskIds(roomB.doc)).toEqual([null]);
        expect(carriesTaskIds(roomB.doc)).toBe(false);
        expect(origins).toEqual([]);
        await bus.drain();
        expect(bus.messages.filter((message) => message.origin === runtimeB!.podId)).toEqual([]);
      } finally {
        await bus.close();
      }
    });

    it.each(['stale_lifecycle', 'admission_token_mismatch'] as const)(
      'an owning room whose fenced transaction is refused (%s) leaves its document as it is on task_ids (#1751)',
      async (fence) => {
        const pageId = await taskPage();
        await runtimeB!.attachSocket(pageId, { id: 'b1', ws: stubWs(), userId: USER_A, writable: true });
        const roomB = runtimeB!.getRoom(pageId)!;
        const revision = roomB.lifecycleRevision;
        const valid = markerFor(roomB.doc, '42');
        const origins = updateOrigins(roomB.doc);
        // PostgreSQL has moved on; the room has not been told yet.
        if (fence === 'stale_lifecycle') {
          await query('UPDATE pages SET lifecycle_revision = lifecycle_revision + 1 WHERE id = $1', [pageId]);
        } else {
          await releasePageRuntime(roomB.admission!);
        }
        const info = vi.spyOn(logger, 'info');
        const warn = vi.spyOn(logger, 'warn');
        try {
          await publishFromCommitPod(pageId, { kind: 'task_ids', lifecycleRevision: revision, taskIds: [valid] });
          await inboundHandled(roomB);

          expect(taskIds(roomB.doc)).toEqual([null]);
          expect(carriesTaskIds(roomB.doc)).toBe(false);
          expect(origins).toEqual([]);
          // An expected refusal, logged with its reason; not a failure.
          expect(info).toHaveBeenCalledWith({ pageId, step: 'room', reason: fence }, 'collab.task_ids_refused');
          expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'collab.task_ids_failed');
          expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'collab: bus apply failed');
        } finally {
          info.mockRestore();
          warn.mockRestore();
          if (fence === 'stale_lifecycle') {
            await query('UPDATE pages SET lifecycle_revision = lifecycle_revision - 1 WHERE id = $1', [pageId]);
          }
        }
      },
    );
  });

});

describe.skipIf(!canRun)('own collaborative Save window (#1763)', () => {
  function reserveOwnCollabCommit(pageId: number) {
    return reservePageWriteIntent({
      pageIds: [pageId],
      kind: 'collab.commit.confluence',
      actorId: USER_A,
      effect: {
        effectClass: 'remote',
        pageId,
        confluenceId: `cf-${pageId}`,
        expectedRemoteVersion: '4',
        intendedStateDigest: 'a'.repeat(64),
      },
    });
  }

  function reserveForeignLabels(pageId: number) {
    return reservePageWriteIntent({
      pageIds: [pageId],
      kind: 'page.labels',
      actorId: USER_A,
      effect: { effectClass: 'remote' },
    });
  }

  async function activePurposes(pageId: number): Promise<string[]> {
    const admissions = await query<{ purpose: string }>(
      `SELECT purpose FROM page_runtime_admissions
        WHERE page_id = $1 AND released_at IS NULL
        ORDER BY purpose`,
      [pageId],
    );
    return admissions.rows.map((row) => row.purpose);
  }

  async function storedBodyHtml(pageId: number): Promise<string> {
    const page = await query<{ body_html: string }>('SELECT body_html FROM pages WHERE id = $1', [pageId]);
    return page.rows[0]!.body_html;
  }

  function updateFrame(text: string): Uint8Array {
    const draft = new Y.Doc();
    appendParagraph(draft, text);
    const frame = encodeSyncUpdate(Y.encodeStateAsUpdate(draft));
    draft.destroy();
    return frame;
  }

  it('frames, peer updates and joins keep working on every pod while the page\'s own commit is pending', async () => {
    if (!main) throw new Error('unreachable');
    const pageId = nextPageId();
    const peerCloses: Array<[number, string]> = [];
    await runtimeA!.attachSocket(pageId, { id: 'a1', ws: stubWs(), userId: USER_A, writable: true });
    await runtimeB!.attachSocket(pageId, {
      id: 'b1',
      ws: stubWs((code, reason) => { peerCloses.push([code, reason]); }),
      userId: USER_B,
      writable: true,
    });
    const commit = await reserveOwnCollabCommit(pageId);
    const runtimeC = await createCollabRuntime(main, 'pod-c');
    try {
      expect(await runtimeB!.handleInboundFrame(pageId, 'b1', updateFrame('PEER_DURING_SAVE'))).toBe('ok');
      expect(peerCloses).toEqual([]);
      await vi.waitFor(() => {
        expect(yDocToHtml(runtimeA!.getRoom(pageId)!.doc)).toContain('PEER_DURING_SAVE');
      });
      const rejoined = await runtimeA!.attachSocket(pageId, {
        id: 'a2', ws: stubWs(), userId: USER_A, writable: true,
      });
      expect(rejoined.writable).toBe(true);
      const reader = await runtimeA!.attachSocket(pageId, {
        id: 'reader', ws: stubWs(), userId: USER_B, writable: false,
      });
      expect(reader.writable).toBe(false);
      const freshPod = await runtimeC.attachSocket(pageId, {
        id: 'c1', ws: stubWs(), userId: USER_A, writable: true,
      });
      expect(freshPod.writable).toBe(true);
    } finally {
      await cancelPageWriteIntentBeforeEffect(commit);
      await runtimeC.close();
    }
  });

  it('a foreign pending write still refuses room frames and joins', async () => {
    const pageId = nextPageId();
    const closes: Array<[number, string]> = [];
    await runtimeA!.attachSocket(pageId, {
      id: 'a1',
      ws: stubWs((code, reason) => { closes.push([code, reason]); }),
      userId: USER_A,
      writable: true,
    });
    const labels = await reserveForeignLabels(pageId);
    try {
      expect(await runtimeA!.handleInboundFrame(pageId, 'a1', updateFrame('REFUSED'))).toBe('dropped');
      expect(closes).toEqual([[1001, 'collab_validation_unavailable']]);
      await expect(runtimeA!.attachSocket(pageId, {
        id: 'a2', ws: stubWs(), userId: USER_A, writable: true,
      })).rejects.toMatchObject({ statusCode: 409, reason: 'page_write_busy' });
    } finally {
      await cancelPageWriteIntentBeforeEffect(labels);
    }
  });

  it.each([
    ['stale_lifecycle', 'lifecycle'],
    ['admission_token_mismatch', 'admission'],
    ['runtime_unknown', 'runtime'],
  ] as const)('a %s fence still hard-closes a writable socket while its own Save is pending', async (_reason, fence) => {
    const pageId = nextPageId();
    const closes: Array<[number, string]> = [];
    await runtimeA!.attachSocket(pageId, {
      id: 'a1',
      ws: stubWs((code, reason) => { closes.push([code, reason]); }),
      userId: USER_A,
      writable: true,
    });
    const room = runtimeA!.getRoom(pageId)!;
    const admission = room.admission!;
    const commit = await reserveOwnCollabCommit(pageId);
    try {
      if (fence === 'lifecycle') {
        await query('UPDATE pages SET lifecycle_revision = lifecycle_revision + 1 WHERE id = $1', [pageId]);
      } else if (fence === 'admission') {
        await query(
          `UPDATE page_runtime_admissions SET released_at = NOW(), release_kind = 'clean_disconnect'
            WHERE id = $1`,
          [admission.id],
        );
      } else {
        room.admission = { ...admission, runtimeId: 'forged-runtime' };
      }
      expect(await runtimeA!.handleInboundFrame(pageId, 'a1', updateFrame('FENCED'))).toBe('dropped');
      expect(closes).toEqual([[1001, 'collab_validation_unavailable']]);
    } finally {
      if (fence === 'lifecycle') {
        await query('UPDATE pages SET lifecycle_revision = lifecycle_revision - 1 WHERE id = $1', [pageId]);
      } else if (fence === 'runtime') {
        room.admission = admission;
      } else {
        await releasePageRuntime(admission);
      }
      await cancelPageWriteIntentBeforeEffect(commit);
    }
  });

  it('a last-writer release refused by its own pending Save is retried after that Save is cancelled', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, { id: 'a1', ws: stubWs(), userId: USER_A, writable: true });
    const commit = await reserveOwnCollabCommit(pageId);
    let settled = false;
    try {
      await runtimeA!.detachSocket(pageId, 'a1');
      await waitForGraceDrop(runtimeA!, pageId);
      expect(await activePurposes(pageId)).toEqual(['collab_room']);
      // Cancellation settles the intent without a `pages_version` cue.
      await cancelPageWriteIntentBeforeEffect(commit);
      settled = true;
      // The retry releases the admission, then drops the room after a further
      // await: the row can read released while the room is still in the map.
      await vi.waitFor(async () => {
        expect(await activePurposes(pageId)).toEqual([]);
        expect(runtimeA!.getRoom(pageId)).toBeUndefined();
      }, { timeout: 5_000 });
      await expect(assertNoLiveCollabRoom(pageId)).resolves.toBeUndefined();
    } finally {
      if (!settled) await cancelPageWriteIntentBeforeEffect(commit);
    }
  });

  it('the pages_version cue retries a deferred release at once on a peer pod', async () => {
    const previousRetry = process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS;
    // A 60 s backoff leaves only the cue to release inside the wait below.
    process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS = '60000';
    try {
      const pageId = nextPageId();
      await runtimeB!.attachSocket(pageId, { id: 'b1', ws: stubWs(), userId: USER_B, writable: true });
      const commit = await reserveOwnCollabCommit(pageId);
      let settled = false;
      try {
        await runtimeB!.detachSocket(pageId, 'b1');
        await waitForGraceDrop(runtimeB!, pageId);
        expect(await activePurposes(pageId)).toEqual(['collab_room']);
        await cancelPageWriteIntentBeforeEffect(commit);
        settled = true;
        // Pod A has no room for this page: the cue reaches pod B over Redis only.
        runtimeA!.broadcastControl(pageId, { type: 'pages_version', version: 2 });
        // Inside the wait as well (see the test above): the 3 s bound still
        // tells the cue from the 60 s backoff.
        await vi.waitFor(async () => {
          expect(await activePurposes(pageId)).toEqual([]);
          expect(runtimeB!.getRoom(pageId)).toBeUndefined();
        }, { timeout: 3_000 });
      } finally {
        if (!settled) await cancelPageWriteIntentBeforeEffect(commit);
      }
    } finally {
      if (previousRetry === undefined) delete process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS;
      else process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS = previousRetry;
    }
  });

  it('the commit\'s cue writes the edits a deferred release holds once a writer has rejoined', async () => {
    const previousRetry = process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS;
    // A 60 s backoff keeps the deferral outstanding until the cue.
    process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS = '60000';
    try {
      const pageId = nextPageId();
      await runtimeA!.attachSocket(pageId, { id: 'a1', ws: stubWs(), userId: USER_A, writable: true });
      const commit = await reserveOwnCollabCommit(pageId);
      let settled = false;
      try {
        expect(await runtimeA!.handleInboundFrame(pageId, 'a1', updateFrame('TYPED_BEFORE_REJOIN'))).toBe('ok');
        await runtimeA!.detachSocket(pageId, 'a1');
        const room = runtimeA!.getRoom(pageId)!;
        expect(room.deferredReleaseAttempts).toBe(1);
        await runtimeA!.attachSocket(pageId, { id: 'a2', ws: stubWs(), userId: USER_A, writable: true });
        await cancelPageWriteIntentBeforeEffect(commit);
        settled = true;
        runtimeA!.broadcastControl(pageId, { type: 'pages_version', version: 2 });
        // No later edit and no leave: only the cue can write the edit now.
        await vi.waitFor(async () => {
          expect(await storedBodyHtml(pageId)).toContain('TYPED_BEFORE_REJOIN');
        }, { timeout: 3_000 });
        expect(await activePurposes(pageId)).toEqual(['collab_room']);
      } finally {
        if (!settled) await cancelPageWriteIntentBeforeEffect(commit);
      }
    } finally {
      if (previousRetry === undefined) delete process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS;
      else process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS = previousRetry;
    }
  });

  it('backs a deferred release off from 1 s, doubling to a 30 s cap', () => {
    const previousRetry = process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS;
    delete process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS;
    try {
      expect([0, 1, 2, 3, 4, 5, 6, 20].map((attempt) => deferredReleaseDelayMs(attempt)))
        .toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
    } finally {
      if (previousRetry === undefined) delete process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS;
      else process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS = previousRetry;
    }
  });

  it('a foreign pending write at the last-writer release keeps the admission without a retry', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, { id: 'a1', ws: stubWs(), userId: USER_A, writable: true });
    const labels = await reserveForeignLabels(pageId);
    let settled = false;
    try {
      await runtimeA!.detachSocket(pageId, 'a1');
      await waitForGraceDrop(runtimeA!, pageId);
      await cancelPageWriteIntentBeforeEffect(labels);
      settled = true;
      runtimeA!.broadcastControl(pageId, { type: 'pages_version', version: 2 });
      await runtimeA!.getOrCreateRoom(pageId);
      expect(await activePurposes(pageId)).toEqual(['collab_room']);
      expect(runtimeA!.getRoom(pageId)!.deferredRelease ?? null).toBeNull();
    } finally {
      if (!settled) await cancelPageWriteIntentBeforeEffect(labels);
    }
  });

  it('lockPageWrites passes only the page\'s own collaborative commit, and only for room steps', async () => {
    const pageId = nextPageId();
    const otherPageId = nextPageId();
    const room = await admitPageRuntime(pageId, USER_A, 'collab_room');
    try {
      const own = await reserveOwnCollabCommit(pageId);
      try {
        await expect(withPageWriteTransaction([pageId], async () => 'applied', {
          admission: room, ownCollabCommit: 'proceed',
        })).resolves.toBe('applied');
        await expect(withPageWriteTransaction([pageId], async () => 'persisted', {
          admission: room, ownCollabCommit: 'defer',
        })).rejects.toMatchObject({ statusCode: 409, reason: 'collab_commit_pending' });
        await expect(withPageWriteTransaction([pageId], async () => 'written', { admission: room }))
          .rejects.toMatchObject({ statusCode: 409, reason: 'page_write_busy' });
        await expect(withPageWriteTransaction([pageId], async () => 'written'))
          .rejects.toMatchObject({ statusCode: 409, reason: 'page_write_busy' });
        await expect(admitPageRuntime(pageId, USER_B, 'collab_request'))
          .rejects.toMatchObject({ statusCode: 409, reason: 'page_write_busy' });
        await releasePageRuntime(await admitPageRuntime(pageId, USER_B, 'collab_room'));
        await expect(withPageWriteTransaction([pageId, otherPageId], async () => 'written', {
          ownCollabCommit: 'proceed',
        })).rejects.toMatchObject({ statusCode: 400, reason: 'invalid_write_admission' });
      } finally {
        await cancelPageWriteIntentBeforeEffect(own);
      }
      const labels = await reserveForeignLabels(pageId);
      try {
        for (const ownCollabCommit of ['proceed', 'defer'] as const) {
          await expect(withPageWriteTransaction([pageId], async () => 'written', {
            admission: room, ownCollabCommit,
          })).rejects.toMatchObject({ statusCode: 409, reason: 'page_write_busy' });
        }
        await expect(admitPageRuntime(pageId, USER_B, 'collab_room'))
          .rejects.toMatchObject({ statusCode: 409, reason: 'page_write_busy' });
      } finally {
        await cancelPageWriteIntentBeforeEffect(labels);
      }
    } finally {
      await releasePageRuntime(room);
    }
  });

  it('a collaborative commit that also covers another page is not the page\'s own', async () => {
    const pageId = nextPageId();
    const otherPageId = nextPageId();
    const room = await admitPageRuntime(pageId, USER_A, 'collab_room');
    try {
      const wider = await reservePageWriteIntent({
        pageIds: [pageId, otherPageId],
        kind: 'collab.commit.confluence',
        actorId: USER_A,
        effect: {
          effectClass: 'remote',
          pageId,
          confluenceId: `cf-${pageId}`,
          expectedRemoteVersion: '4',
          intendedStateDigest: 'a'.repeat(64),
        },
      });
      try {
        for (const ownCollabCommit of ['proceed', 'defer'] as const) {
          await expect(withPageWriteTransaction([pageId], async () => 'written', {
            admission: room, ownCollabCommit,
          })).rejects.toMatchObject({ statusCode: 409, reason: 'page_write_busy' });
        }
        await expect(admitPageRuntime(pageId, USER_B, 'collab_room'))
          .rejects.toMatchObject({ statusCode: 409, reason: 'page_write_busy' });
      } finally {
        await cancelPageWriteIntentBeforeEffect(wider);
      }
    } finally {
      await releasePageRuntime(room);
    }
  });

  it('shutdown during its own pending Save keeps the room admission and logs that it did', async () => {
    const pageId = nextPageId();
    await runtimeA!.attachSocket(pageId, { id: 'a1', ws: stubWs(), userId: USER_A, writable: true });
    const room = runtimeA!.getRoom(pageId)!;
    const admission = room.admission!;
    const commit = await reserveOwnCollabCommit(pageId);
    const warn = vi.spyOn(logger, 'warn');
    try {
      await runtimeA!.detachSocket(pageId, 'a1');
      expect(room.deferredReleaseAttempts).toBe(1);
      await runtimeA!.close();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ pageId }),
        'collab: room close retained durable admission',
      );
      expect(room.deferredRelease).toBeNull();
      expect(await activePurposes(pageId)).toEqual(['collab_room']);
    } finally {
      warn.mockRestore();
      await cancelPageWriteIntentBeforeEffect(commit);
      // Shutdown retained this admission on purpose; retire the known token.
      await releasePageRuntime(admission);
    }
  });
});

describe.skipIf(!canRun)('room admission of a hard-deleted page (#1922)', () => {
  type Close = { code: number; reason: string };

  /**
   * A second backend process: fresh module instances with their own writer
   * runtime, local drain state, pool and default collaboration runtime. Its
   * quiescence proves its local admissions drained without closing the gate
   * of the process the other tests share.
   */
  async function collabReplica() {
    // Dynamic on purpose: a static import would share this process's
    // instances (body-text-backfill.integration.test.ts uses the same pattern).
    vi.resetModules();
    const roomService = await import('./collab-room-service.js');
    const tombstones = await import('./collab-tombstone.js');
    const writer = await import('./page-write-admission.js');
    const pg = await import('../db/postgres.js');
    vi.resetModules();
    const teardown = await roomService.initCollabBus(main!);
    return {
      runtime: roomService.getDefaultCollabRuntime()!,
      tombstoneAfterCommit: tombstones.tombstoneCollabRoomAfterCommit,
      /** Resolves `true` once the replica acknowledged quiescence, `false` if it is still waiting after 5 s. */
      async drains(): Promise<boolean> {
        // Quiescence waits for drain without a deadline of its own: a retained
        // admission would hang the test instead of failing this assertion.
        const { promise: waiting, resolve } = Promise.withResolvers<false>();
        const timer = setTimeout(() => resolve(false), 5_000);
        try {
          return await Promise.race([
            writer.quiescePageWriterRuntime({
              actorId: SYSTEM_ADMIN,
              reason: 'Drain the replica that hosted the deleted page',
            }).then(() => true),
            waiting,
          ]);
        } finally {
          clearTimeout(timer);
        }
      },
      async close(): Promise<void> {
        await teardown();
        await pg.closePool();
      },
    };
  }

  async function admissionState(admissionId: string): Promise<{ released: boolean; kind: string | null }> {
    const result = await query<{ released: boolean; kind: string | null }>(
      `SELECT released_at IS NOT NULL AS released, release_kind AS kind
         FROM page_runtime_admissions WHERE id = $1`,
      [admissionId],
    );
    return result.rows[0]!;
  }

  async function hardDelete(pageId: number): Promise<void> {
    await query('DELETE FROM pages WHERE id = $1', [pageId]);
  }

  async function attachWriter(runtime: CollabRuntime, pageId: number, id: string, closes: Close[] = []) {
    await runtime.attachSocket(pageId, {
      id, ws: stubWs((code, reason) => { closes.push({ code, reason }); }), userId: USER_A, writable: true,
    });
    const room = runtime.getRoom(pageId)!;
    expect(room.admission).not.toBeNull();
    return room.admission!;
  }

  /** The one backend whose statement `holder` blocks, with that statement's text. */
  async function statementBlockedBy(holderPid: number): Promise<{ pid: number; query: string }> {
    let blocked: { pid: number; query: string } | undefined;
    await vi.waitFor(async () => {
      const rows = await query<{ pid: number; query: string }>(
        `SELECT pid, query FROM pg_stat_activity
          WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
        [holderPid],
      );
      expect(rows.rows).toHaveLength(1);
      blocked = rows.rows[0]!;
    });
    return blocked!;
  }

  /** Cancel the one statement `holder` blocks, the way a statement timeout would end it. */
  async function cancelStatementBlockedBy(holderPid: number): Promise<void> {
    const { pid } = await statementBlockedBy(holderPid);
    await query('SELECT pg_cancel_backend($1)', [pid]);
  }

  async function withSlowDeferredRetry<T>(run: () => Promise<T>): Promise<T> {
    const previousRetry = process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS;
    // A 60 s backoff leaves the deferral outstanding until the test acts.
    process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS = '60000';
    try {
      return await run();
    } finally {
      if (previousRetry === undefined) delete process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS;
      else process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS = previousRetry;
    }
  }

  it('the deleting pod closes its writable room 4404, releases the admission and drains', async () => {
    const replica = await collabReplica();
    try {
      const pageId = nextPageId();
      const closes: Close[] = [];
      const admission = await attachWriter(replica.runtime, pageId, 'editor', closes);
      expect(await main!.sMembers(`collab:active:${pageId}`)).toContain(`${replica.runtime.podId}:editor`);
      await hardDelete(pageId);

      await replica.tombstoneAfterCommit(pageId);

      expect(closes).toEqual([{ code: 4404, reason: 'committed_delete' }]);
      expect(await admissionState(admission.id)).toEqual({ released: true, kind: 'clean_disconnect' });
      expect(await isLiveCollabRoom(pageId)).toBe(false);
      expect(replica.runtime.getRoom(pageId)).toBeUndefined();
      expect(await main!.sMembers(`collab:active:${pageId}`)).toEqual([]);
      expect(await replica.drains()).toBe(true);
    } finally {
      await replica.close();
    }
  });

  it('a peer pod closes its writable room on the Redis tombstone, releases the admission and drains', async () => {
    const replica = await collabReplica();
    try {
      const pageId = nextPageId();
      const closes: Close[] = [];
      const admission = await attachWriter(replica.runtime, pageId, 'peer-editor', closes);
      await hardDelete(pageId);

      // What `tombstoneCollabRoomAfterCommit` runs on the deleting pod, which hosts no room.
      await runtimeA!.tombstone(pageId, 4404, 'committed_delete');

      await vi.waitFor(async () => {
        expect(closes).toEqual([{ code: 4404, reason: 'committed_delete' }]);
        expect(replica.runtime.getRoom(pageId)).toBeUndefined();
        expect(await admissionState(admission.id)).toEqual({ released: true, kind: 'clean_disconnect' });
      }, { timeout: 5_000 });
      expect(await isLiveCollabRoom(pageId)).toBe(false);
      expect(await main!.sMembers(`collab:active:${pageId}`)).toEqual([]);
      expect(await replica.drains()).toBe(true);
    } finally {
      await replica.close();
    }
  });

  it('the last writer leaving after a hard delete without a tombstone releases the admission and drops the room', async () => {
    const replica = await collabReplica();
    try {
      const pageId = nextPageId();
      const admission = await attachWriter(replica.runtime, pageId, 'last-editor');
      await hardDelete(pageId);

      await replica.runtime.detachSocket(pageId, 'last-editor');

      expect(await admissionState(admission.id)).toEqual({ released: true, kind: 'clean_disconnect' });
      expect(await isLiveCollabRoom(pageId)).toBe(false);
      // Both the socket's and the room's suffixes; no tombstone deleted the key.
      expect(await main!.sMembers(`collab:active:${pageId}`)).toEqual([]);
      await vi.waitFor(() => {
        expect(replica.runtime.getRoom(pageId)).toBeUndefined();
      });
      expect(await replica.drains()).toBe(true);
    } finally {
      await replica.close();
    }
  });

  it('a deferred release retried after the page was hard-deleted releases the admission and drops the room', async () => {
    await withSlowDeferredRetry(async () => {
      const pageId = nextPageId();
      const admission = await attachWriter(runtimeA!, pageId, 'deferred-editor');
      const commit = await reservePageWriteIntent({
        pageIds: [pageId],
        kind: 'collab.commit.confluence',
        actorId: USER_A,
        effect: {
          effectClass: 'remote',
          pageId,
          confluenceId: `cf-${pageId}`,
          expectedRemoteVersion: '4',
          intendedStateDigest: 'a'.repeat(64),
        },
      });
      let settled = false;
      try {
        await runtimeA!.detachSocket(pageId, 'deferred-editor');
        const room = runtimeA!.getRoom(pageId)!;
        expect(room.deferredReleaseAttempts).toBe(1);
        await cancelPageWriteIntentBeforeEffect(commit);
        settled = true;
        await hardDelete(pageId);

        // The commit's cue runs the outstanding retry now instead of in 60 s.
        runtimeA!.broadcastControl(pageId, { type: 'pages_version', version: 2 });

        await vi.waitFor(async () => {
          expect(await admissionState(admission.id)).toEqual({ released: true, kind: 'clean_disconnect' });
          expect(runtimeA!.getRoom(pageId)).toBeUndefined();
        }, { timeout: 5_000 });
        expect(await isLiveCollabRoom(pageId)).toBe(false);
        expect(await main!.sMembers(`collab:active:${pageId}`)).toEqual([]);
      } finally {
        if (!settled) await cancelPageWriteIntentBeforeEffect(commit);
      }
    });
  });

  it('a page_not_found flush keeps the admission while the page row still exists', async () => {
    const pageId = nextPageId();
    const admission = await attachWriter(runtimeA!, pageId, 'editor');
    const flush = vi.spyOn(persist, 'flushCollabPersist')
      .mockRejectedValue(new PageWriteError(404, 'page_not_found', 'One or more pages no longer exist'));
    try {
      await runtimeA!.tombstone(pageId, 4404, 'committed_delete');

      expect(flush).toHaveBeenCalled();
      expect(await admissionState(admission.id)).toEqual({ released: false, kind: null });
      await expect(assertNoLiveCollabRoom(pageId)).rejects.toMatchObject({ code: 'collab_session_active' });
    } finally {
      flush.mockRestore();
      // The room is gone and kept this admission on purpose; retire the known token.
      await releasePageRuntime(admission);
    }
  });

  it('a deleted page whose absence cannot be proven keeps the admission', async () => {
    const pageId = nextPageId();
    const admission = await attachWriter(runtimeA!, pageId, 'editor');
    await hardDelete(pageId);
    const holder = await getPool().connect();
    const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    const realFlush = persist.flushCollabPersist;
    // The real flush fails with page_not_found; the table lock then holds the
    // release's absence proof until it is cancelled.
    const flush = vi.spyOn(persist, 'flushCollabPersist').mockImplementation(async (room) => {
      try {
        await realFlush(room);
      } finally {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE pages IN ACCESS EXCLUSIVE MODE');
      }
    });
    const warn = vi.spyOn(logger, 'warn');
    let closing: Promise<void> | undefined;
    try {
      closing = runtimeA!.tombstone(pageId, 4404, 'committed_delete');
      const proof = await statementBlockedBy(holderPid);
      // The blocked read is the absence proof, and its transaction already
      // holds the runtime row (FOR SHARE) and the page lifecycle lock: the
      // proof runs behind the lifecycle fence, not before it.
      expect(proof.query).toBe('SELECT 1 FROM pages WHERE id = $1');
      const lifecycleLock = await query<{ granted: boolean }>(
        `SELECT granted FROM pg_locks
          WHERE pid = $1 AND locktype = 'advisory'
            AND classid = $2::int::oid AND objid = $3::int::oid AND objsubid = 2`,
        [proof.pid, PAGE_LIFECYCLE_LOCK_KEY, pageId],
      );
      expect(lifecycleLock.rows).toEqual([{ granted: true }]);
      await expect(query('SELECT pg_try_advisory_xact_lock($1, $2) AS acquired', [PAGE_LIFECYCLE_LOCK_KEY, pageId]))
        .resolves.toMatchObject({ rows: [{ acquired: false }] });
      await expect(query(
        'SELECT 1 FROM page_writer_runtimes WHERE runtime_id = $1 FOR UPDATE NOWAIT',
        [admission.runtimeId],
      )).rejects.toMatchObject({ code: '55P03' });
      await query('SELECT pg_cancel_backend($1)', [proof.pid]);
      await closing;

      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ pageId, err: expect.objectContaining({ code: '57014' }) }),
        'collab: deleted-page release could not prove the page absent',
      );
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ pageId, err: expect.objectContaining({ reason: 'page_not_found' }) }),
        'collab: room close retained durable admission',
      );
      expect(await admissionState(admission.id)).toEqual({ released: false, kind: null });
      expect(await isLiveCollabRoom(pageId)).toBe(true);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await closing?.catch(() => undefined);
      warn.mockRestore();
      flush.mockRestore();
      await releasePageRuntime(admission);
    }
  });

  it('a transient flush failure on a hard-deleted page keeps the admission', async () => {
    const pageId = nextPageId();
    const admission = await attachWriter(runtimeA!, pageId, 'editor');
    await hardDelete(pageId);
    const holder = await getPool().connect();
    let closing: Promise<void> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1, $2)', [PAGE_LIFECYCLE_LOCK_KEY, pageId]);
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      closing = runtimeA!.tombstone(pageId, 4404, 'committed_delete');
      // The flush waits for the lifecycle lock; cancelling it is its failure.
      await cancelStatementBlockedBy(holderPid);
      await closing;

      expect(await admissionState(admission.id)).toEqual({ released: false, kind: null });
      expect(await isLiveCollabRoom(pageId)).toBe(true);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await closing?.catch(() => undefined);
      await releasePageRuntime(admission);
    }
  });

  it.each([
    ['stale_lifecycle', new PageWriteError(409, 'stale_lifecycle', 'The page lifecycle changed after room admission')],
    ['admission_token_mismatch', new PageWriteError(409, 'admission_token_mismatch', 'The writable room admission is stale')],
    ['runtime_fenced', new PageWriteError(409, 'runtime_fenced', 'This writer runtime has been permanently fenced')],
    ['page_write_busy', new PageWriteError(409, 'page_write_busy', 'Another external page write is unresolved')],
    ['another 404 reason', new PageWriteError(404, 'attachment_not_found', 'The attachment no longer exists')],
    ['a bare 404', Object.assign(new Error('Not Found'), { statusCode: 404 })],
    ['a lost connection', Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' })],
  ] as const)('a %s flush failure on a hard-deleted page keeps the admission', async (_label, failure) => {
    const pageId = nextPageId();
    const admission = await attachWriter(runtimeA!, pageId, 'editor');
    await hardDelete(pageId);
    const flush = vi.spyOn(persist, 'flushCollabPersist').mockRejectedValue(failure);
    try {
      await runtimeA!.tombstone(pageId, 4404, 'committed_delete');

      expect(flush).toHaveBeenCalled();
      expect(await admissionState(admission.id)).toEqual({ released: false, kind: null });
      expect(await isLiveCollabRoom(pageId)).toBe(true);
    } finally {
      flush.mockRestore();
      await releasePageRuntime(admission);
    }
  });

  it('a collab_commit_pending flush on a hard-deleted page defers the release and keeps the admission', async () => {
    await withSlowDeferredRetry(async () => {
      const pageId = nextPageId();
      const admission = await attachWriter(runtimeA!, pageId, 'editor');
      await hardDelete(pageId);
      const flush = vi.spyOn(persist, 'flushCollabPersist')
        .mockRejectedValue(new PageWriteError(409, 'collab_commit_pending', "The page's own collaborative Save has not settled"));
      try {
        await runtimeA!.detachSocket(pageId, 'editor');

        const room = runtimeA!.getRoom(pageId)!;
        expect(room.deferredReleaseAttempts).toBe(1);
        expect(room.deferredRelease).not.toBeNull();
        expect(room.admission?.id).toBe(admission.id);
        expect(await admissionState(admission.id)).toEqual({ released: false, kind: null });
      } finally {
        flush.mockRestore();
        await runtimeA!.close();
        await releasePageRuntime(admission);
      }
    });
  });
});

describe.skipIf(!canRun)('server SyncStep1 after a lineage-verified writable join (#1928)', () => {
  type Recorder = { ws: WebSocket; sent: Uint8Array[]; closes: Array<[number, string]> };

  function recorder(): Recorder {
    const sent: Uint8Array[] = [];
    const closes: Array<[number, string]> = [];
    const ws = {
      readyState: 1,
      send(frame: Uint8Array) { sent.push(new Uint8Array(frame)); },
      close(code?: number, reason?: string) { closes.push([code ?? 1005, String(reason ?? '')]); },
    } as unknown as WebSocket;
    return { ws, sent, closes };
  }

  /** What a frame is: a control by its type, or a sync message by its subtype. */
  function kindOf(frame: Uint8Array): string {
    if (frame[0] === 0) return ['sync_step1', 'sync_step2', 'sync_update'][frame[1]!] ?? 'sync_other';
    if (frame[0] === 1) return 'awareness';
    if (frame[0] === 4) return `control:${decodeControlFrames([frame])[0]!.type as string}`;
    return 'other';
  }

  function kinds(sent: readonly Uint8Array[]): string[] {
    return sent.map(kindOf);
  }

  function serverSyncStep1s(sent: readonly Uint8Array[]): Uint8Array[] {
    return sent.filter((frame) => kindOf(frame) === 'sync_step1');
  }

  function stateVectorOf(syncStep1: Uint8Array): Uint8Array {
    const decoder = decoding.createDecoder(syncStep1);
    decoding.readVarUint(decoder);
    decoding.readVarUint(decoder);
    return decoding.readVarUint8Array(decoder);
  }

  /** The reply y-websocket sends to a server SyncStep1: a SyncStep2 with what the server lacks. */
  function replyTo(syncStep1: Uint8Array, client: Y.Doc): Uint8Array {
    const decoder = decoding.createDecoder(syncStep1);
    decoding.readVarUint(decoder);
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    syncProtocol.readSyncMessage(decoder, encoder, client, 'server');
    return encoding.toUint8Array(encoder);
  }

  /** A tab's document of the room's lineage that holds an edit the room never received. */
  function tabWithUnsentEdit(room: CollabRoom, text: string): Y.Doc {
    const tab = new Y.Doc();
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(room.doc));
    appendParagraph(tab, text);
    onTestFinished(() => tab.destroy());
    return tab;
  }

  /** A first writer seeds the room's persisted document; its epoch is what a returning tab declares. */
  async function seededRoom(pageId: number): Promise<{ room: CollabRoom; epoch: string; revision: string; seed: Recorder }> {
    const state = await query<{ lifecycle_revision: string }>(
      'SELECT lifecycle_revision::text FROM pages WHERE id = $1', [pageId],
    );
    const revision = state.rows[0]!.lifecycle_revision;
    const seed = recorder();
    await runtimeA!.attachSocket(pageId, {
      id: 'seed-writer', ws: seed.ws, userId: USER_A, writable: true, expectedLifecycleRevision: revision,
    });
    const room = runtimeA!.getRoom(pageId)!;
    return { room, epoch: room.docEpoch!, revision, seed };
  }

  /** A writer whose join declared `epoch`; a replay-safe client unless `docReplaySafe` is false. */
  async function joinVerified(
    pageId: number, id: string, epoch: string, revision: string, docReplaySafe = true,
  ): Promise<Recorder> {
    const socket = recorder();
    const joined = await runtimeA!.attachSocket(pageId, {
      id,
      ws: socket.ws,
      userId: USER_A,
      writable: true,
      expectedLifecycleRevision: revision,
      expectedDocEpoch: { kind: 'declared', epoch },
      docReplaySafe,
    });
    expect(joined.writable).toBe(true);
    expect(joined.lineageVerified).toBe(true);
    return socket;
  }

  /**
   * The page's own collaborative Save dispatched its remote effect: in flight,
   * or with `unknown` its failure marker committed. No cue is published, as if
   * the Redis cue were still on its way. Settled when the test finishes.
   */
  async function ownCommit(pageId: number, state: 'in_flight' | 'unknown'): Promise<void> {
    const intent = await reservePageWriteIntent({
      pageIds: [pageId],
      kind: 'collab.commit.confluence',
      actorId: USER_A,
      effect: {
        effectClass: 'remote',
        pageId,
        confluenceId: `cf-${pageId}`,
        expectedRemoteVersion: '4',
        intendedStateDigest: 'a'.repeat(64),
      },
    });
    await query(
      `UPDATE page_write_intents
          SET remote_effect_started_at = NOW(),
              remote_effect_failed_at = CASE WHEN $2 THEN NOW() END
        WHERE id = $1`,
      [intent.id, state === 'unknown'],
    );
    onTestFinished(async () => {
      await query(
        `UPDATE page_write_intents
            SET status = 'cancelled', settled_at = NOW(), settlement_reason = 'test settlement',
                settlement_proof = '{}'::jsonb
          WHERE id = $1`,
        [intent.id],
      );
    });
  }

  it('sends a verified writer exactly one SyncStep1 with the room state vector, right after writable_admission, and applies its reply through the fenced path', async () => {
    const pageId = nextPageId();
    const { room, epoch, revision, seed } = await seededRoom(pageId);
    // The seeding first join declared nothing: it is not lineage-verified and is not asked.
    expect(serverSyncStep1s(seed.sent)).toEqual([]);

    const tab = await joinVerified(pageId, 'verified-writer', epoch, revision);

    const sequence = kinds(tab.sent);
    expect(sequence.filter((kind) => kind === 'sync_step1')).toHaveLength(1);
    expect(sequence.slice(-2)).toEqual(['control:writable_admission', 'sync_step1']);
    const [solicitation] = serverSyncStep1s(tab.sent);
    expect(stateVectorOf(solicitation!)).toEqual(Y.encodeStateVector(room.doc));

    // The tab answers with what the room lacks; the reply is an ordinary fenced write.
    const reply = replyTo(solicitation!, tabWithUnsentEdit(room, 'UNSENT_BEFORE_REJOIN'));
    expect(kindOf(reply)).toBe('sync_step2');
    expect(await runtimeA!.handleInboundFrame(pageId, 'verified-writer', reply)).toBe('ok');
    expect(yDocToHtml(room.doc)).toContain('UNSENT_BEFORE_REJOIN');
    // None at any later time on that socket.
    expect(serverSyncStep1s(tab.sent)).toHaveLength(1);
  });

  it('sends a first join that declares an empty document exactly one SyncStep1 right after writable_admission; its empty reply changes nothing, and its own SyncStep1 is answered under the fence', async () => {
    const pageId = nextPageId();
    const state = await query<{ lifecycle_revision: string }>(
      'SELECT lifecycle_revision::text FROM pages WHERE id = $1', [pageId],
    );
    const tab = recorder();
    const joined = await runtimeA!.attachSocket(pageId, {
      id: 'empty-first-join',
      ws: tab.ws,
      userId: USER_A,
      writable: true,
      expectedLifecycleRevision: state.rows[0]!.lifecycle_revision,
      expectedDocEpoch: { kind: 'empty' },
      docReplaySafe: true,
    });

    // The join seeded the room's persisted document and is verified against it.
    expect(joined.writable).toBe(true);
    expect(joined.lineageVerified).toBe(true);
    const room = runtimeA!.getRoom(pageId)!;
    expect(room.docEpoch).not.toBeNull();
    const sequence = kinds(tab.sent);
    expect(sequence.filter((kind) => kind === 'sync_step1')).toHaveLength(1);
    expect(sequence.slice(-2)).toEqual(['control:writable_admission', 'sync_step1']);
    const [solicitation] = serverSyncStep1s(tab.sent);
    expect(stateVectorOf(solicitation!)).toEqual(Y.encodeStateVector(room.doc));

    // The tab holds nothing: its reply is applied on the fenced path and changes nothing.
    const before = Y.encodeStateAsUpdate(room.doc);
    const empty = new Y.Doc();
    onTestFinished(() => empty.destroy());
    const reply = replyTo(solicitation!, empty);
    expect(kindOf(reply)).toBe('sync_step2');
    expect(await runtimeA!.handleInboundFrame(pageId, 'empty-first-join', reply)).toBe('ok');
    expect(Y.encodeStateAsUpdate(room.doc)).toEqual(before);

    // Its own SyncStep1 is answered like any verified writer's: inside the
    // fence, so a committed invalidation of the row leaves it unanswered.
    let sent = tab.sent.length;
    expect(await runtimeA!.handleInboundFrame(pageId, 'empty-first-join', encodeSyncStep1(new Y.Doc()))).toBe('ok');
    expect(kinds(tab.sent.slice(sent))).toEqual(['sync_step2']);
    await query('DELETE FROM page_collaborative_docs WHERE page_id = $1', [pageId]);
    sent = tab.sent.length;
    expect(await runtimeA!.handleInboundFrame(pageId, 'empty-first-join', encodeSyncStep1(new Y.Doc())))
      .toBe('dropped');
    await vi.waitFor(() => expect(tab.closes).toEqual([[1001, 'doc_reset']]));
    expect(kinds(tab.sent.slice(sent))).toEqual(['control:doc_reset']);
    expect(serverSyncStep1s(tab.sent)).toHaveLength(1);
  });

  it.each([
    ['a pinned rejoin with the matching epoch', 'declared'],
    ['a first join with the empty-document marker', 'empty'],
  ] as const)('verifies %s from a client without the replay-safe capability but sends it no SyncStep1; its own SyncStep1 is still answered under the fence', async (_name, kind) => {
    const pageId = nextPageId();
    const state = await query<{ lifecycle_revision: string }>(
      'SELECT lifecycle_revision::text FROM pages WHERE id = $1', [pageId],
    );
    const revision = state.rows[0]!.lifecycle_revision;
    let tab: Recorder;
    if (kind === 'declared') {
      const { epoch } = await seededRoom(pageId);
      tab = await joinVerified(pageId, 'older-bundle', epoch, revision, false);
    } else {
      tab = recorder();
      const joined = await runtimeA!.attachSocket(pageId, {
        id: 'older-bundle',
        ws: tab.ws,
        userId: USER_A,
        writable: true,
        expectedLifecycleRevision: revision,
        expectedDocEpoch: { kind: 'empty' },
      });
      expect(joined).toMatchObject({ writable: true, lineageVerified: true });
    }

    expect(kinds(tab.sent).at(-1)).toBe('control:writable_admission');
    expect(serverSyncStep1s(tab.sent)).toEqual([]);
    // The fence on its own SyncStep1 does not depend on the capability: once
    // the row is invalidated it is not answered, and the room retires.
    let sent = tab.sent.length;
    expect(await runtimeA!.handleInboundFrame(pageId, 'older-bundle', encodeSyncStep1(new Y.Doc()))).toBe('ok');
    expect(kinds(tab.sent.slice(sent))).toEqual(['sync_step2']);
    await query('DELETE FROM page_collaborative_docs WHERE page_id = $1', [pageId]);
    sent = tab.sent.length;
    expect(await runtimeA!.handleInboundFrame(pageId, 'older-bundle', encodeSyncStep1(new Y.Doc())))
      .toBe('dropped');
    await vi.waitFor(() => expect(tab.closes).toEqual([[1001, 'doc_reset']]));
    expect(kinds(tab.sent.slice(sent))).toEqual(['control:doc_reset']);
    expect(serverSyncStep1s(tab.sent)).toEqual([]);
  });

  it.each([
    'an undeclared rejoin',
    'a read-only join',
    'a stale lifecycle revision (writable_refused)',
    'a missing lifecycle revision (writable_refused)',
    'an unknown own commit (commit_unknown)',
  ] as const)('sends no SyncStep1 to %s', async (join) => {
    const pageId = nextPageId();
    const { epoch, revision } = await seededRoom(pageId);
    if (join === 'an unknown own commit (commit_unknown)') await ownCommit(pageId, 'unknown');
    const info = vi.spyOn(logger, 'info');
    onTestFinished(() => info.mockRestore());
    const socket = recorder();

    const joined = await runtimeA!.attachSocket(pageId, {
      id: 'not-asked',
      ws: socket.ws,
      userId: USER_A,
      writable: join !== 'a read-only join',
      expectedLifecycleRevision: join === 'a stale lifecycle revision (writable_refused)'
        ? String(BigInt(revision) + 1n)
        : join === 'a missing lifecycle revision (writable_refused)' ? null : revision,
      ...(join === 'an undeclared rejoin' ? {} : { expectedDocEpoch: { kind: 'declared' as const, epoch } }),
      // A replay-safe client: only the join's outcome keeps it from being asked.
      docReplaySafe: true,
    });

    expect(joined.lineageVerified).toBe(false);
    expect(joined.writable).toBe(join === 'an undeclared rejoin');
    const outcome = {
      'an undeclared rejoin': 'control:writable_admission',
      'a read-only join': 'control:permission_loss',
      'a stale lifecycle revision (writable_refused)': 'control:writable_refused',
      'a missing lifecycle revision (writable_refused)': 'control:writable_refused',
      'an unknown own commit (commit_unknown)': 'control:commit_unknown',
    }[join];
    expect(kinds(socket.sent)).toContain(outcome);
    expect(serverSyncStep1s(socket.sent)).toEqual([]);
    // Its own SyncStep1 is answered as before, and nothing counts as a refused write.
    const before = socket.sent.length;
    expect(await runtimeA!.handleInboundFrame(pageId, 'not-asked', encodeSyncStep1(new Y.Doc()))).toBe('ok');
    expect(kinds(socket.sent.slice(before))).toEqual(['sync_step2']);
    expect(info.mock.calls.filter((call) => call[1] === 'collab.readonly_drop')).toEqual([]);
  });

  it('sends a demoted writer no later SyncStep1, clears its verification and answers its SyncStep1 as a reader', async () => {
    const pageId = nextPageId();
    const { epoch, revision } = await seededRoom(pageId);
    const tab = await joinVerified(pageId, 'demoted-writer', epoch, revision);
    expect(serverSyncStep1s(tab.sent)).toHaveLength(1);

    await runtimeA!.demoteSocket(pageId, 'demoted-writer');
    // A read-only socket is never lineage-verified.
    expect(runtimeA!.getRoom(pageId)!.sockets.get('demoted-writer'))
      .toMatchObject({ writable: false, lineageVerified: false });
    const before = tab.sent.length;
    expect(await runtimeA!.handleInboundFrame(pageId, 'demoted-writer', encodeSyncStep1(new Y.Doc()))).toBe('ok');

    expect(kinds(tab.sent.slice(before))).toEqual(['sync_step2']);
    expect(serverSyncStep1s(tab.sent)).toHaveLength(1);
  });

  describe('fenced answer to a verified writer', () => {
    /** A verified writer whose reply to the server SyncStep1 the room has applied, and a reader. */
    async function afterValidReplay(pageId: number): Promise<{ writer: Recorder; reader: Recorder }> {
      const { room, epoch, revision } = await seededRoom(pageId);
      const writer = await joinVerified(pageId, 'replayed-writer', epoch, revision);
      const reply = replyTo(serverSyncStep1s(writer.sent)[0]!, tabWithUnsentEdit(room, 'REPLAYED'));
      expect(await runtimeA!.handleInboundFrame(pageId, 'replayed-writer', reply)).toBe('ok');
      expect(yDocToHtml(room.doc)).toContain('REPLAYED');
      const reader = recorder();
      await runtimeA!.attachSocket(pageId, { id: 'reader', ws: reader.ws, userId: USER_B, writable: false });
      return { writer, reader };
    }

    it('sends no answer once an invalidation of the collaborative row committed, and the room retires', async () => {
      const pageId = nextPageId();
      const { writer, reader } = await afterValidReplay(pageId);
      await query('DELETE FROM page_collaborative_docs WHERE page_id = $1', [pageId]);

      // A reader's SyncStep1 is answered as before, without a fence.
      const readerBefore = reader.sent.length;
      expect(await runtimeA!.handleInboundFrame(pageId, 'reader', encodeSyncStep1(new Y.Doc()))).toBe('ok');
      expect(kinds(reader.sent.slice(readerBefore))).toEqual(['sync_step2']);

      const writerBefore = writer.sent.length;
      expect(await runtimeA!.handleInboundFrame(pageId, 'replayed-writer', encodeSyncStep1(new Y.Doc())))
        .toBe('dropped');

      await vi.waitFor(() => expect(writer.closes).toEqual([[1001, 'doc_reset']]));
      expect(kinds(writer.sent.slice(writerBefore))).toEqual(['control:doc_reset']);
      await vi.waitFor(() => expect(runtimeA!.getRoom(pageId)).toBeUndefined());
    });

    it('sends no answer once the own commit is marked unknown before its cue arrives, and demotes the writer and clears its verification', async () => {
      const pageId = nextPageId();
      const { writer, reader } = await afterValidReplay(pageId);
      await ownCommit(pageId, 'unknown');

      const readerBefore = reader.sent.length;
      expect(await runtimeA!.handleInboundFrame(pageId, 'reader', encodeSyncStep1(new Y.Doc()))).toBe('ok');
      expect(kinds(reader.sent.slice(readerBefore))).toEqual(['sync_step2']);

      const writerBefore = writer.sent.length;
      expect(await runtimeA!.handleInboundFrame(pageId, 'replayed-writer', encodeSyncStep1(new Y.Doc())))
        .toBe('dropped');

      expect(kinds(writer.sent.slice(writerBefore))).toEqual(['control:commit_unknown', 'control:permission_loss']);
      expect(writer.closes).toEqual([[1001, 'commit_unknown']]);
      expect(runtimeA!.getRoom(pageId)!.sockets.get('replayed-writer'))
        .toMatchObject({ writable: false, lineageVerified: false, commitUnknownGated: true });
    });

    it('refuses neither the replay nor the answer while the page\'s own Save is in flight', async () => {
      const pageId = nextPageId();
      const { room, epoch, revision } = await seededRoom(pageId);
      await ownCommit(pageId, 'in_flight');

      const writer = await joinVerified(pageId, 'writer-during-save', epoch, revision);
      const reply = replyTo(serverSyncStep1s(writer.sent)[0]!, tabWithUnsentEdit(room, 'REPLAYED_DURING_SAVE'));
      expect(await runtimeA!.handleInboundFrame(pageId, 'writer-during-save', reply)).toBe('ok');
      const before = writer.sent.length;
      expect(await runtimeA!.handleInboundFrame(pageId, 'writer-during-save', encodeSyncStep1(new Y.Doc())))
        .toBe('ok');

      expect(kinds(writer.sent.slice(before))).toEqual(['sync_step2']);
      expect(yDocToHtml(room.doc)).toContain('REPLAYED_DURING_SAVE');
      expect(writer.closes).toEqual([]);
    });
  });
});
