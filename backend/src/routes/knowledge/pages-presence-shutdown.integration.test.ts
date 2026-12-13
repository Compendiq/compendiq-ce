/**
 * #2134: graceful shutdown ends observer streams.
 *
 * Real `buildApp()` on a real listening socket, real PostgreSQL and Redis.
 * `app.close()` used to wait for every open presence stream, so one open tab
 * held shutdown until the deadline fired. The observer streams (presence SSE,
 * bulk-progress SSE) now end from the app's `preClose` hook; request-owned
 * streams (ADR-024) still drain.
 *
 * No fixed sleeps: every wait is an event or a promise. The `within` bounds
 * only contain a failure (a hung `close()` is the bug under test).
 */
import { createClient, type RedisClientType } from 'redis';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type * as PresenceService from '../../core/services/presence-service.js';

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => {
    const err = new Error('getaddrinfo ENOTFOUND (mocked)') as NodeJS.ErrnoException;
    err.code = 'ENOTFOUND';
    throw err;
  }),
}));

// Real presence service, wrapped only to observe two things the HTTP surface
// cannot show: whether a subscription is still held, and to hold the initial
// snapshot read at a barrier the test releases.
const probe = vi.hoisted(() => ({
  activeSubscriptions: 0,
  snapshotCalls: 0,
  snapshotGate: null as null | {
    entered: PromiseWithResolvers<void>;
    release: PromiseWithResolvers<void>;
  },
}));

vi.mock('../../core/services/presence-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof PresenceService>();
  const track = (unsubscribe: () => void): (() => void) => {
    probe.activeSubscriptions += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      probe.activeSubscriptions -= 1;
      unsubscribe();
    };
  };
  return {
    ...actual,
    subscribeToPage: (...args: Parameters<typeof actual.subscribeToPage>) =>
      track(actual.subscribeToPage(...args)),
    subscribeToPageLifecycle: (...args: Parameters<typeof actual.subscribeToPageLifecycle>) =>
      track(actual.subscribeToPageLifecycle(...args)),
    getActiveViewers: async (...args: Parameters<typeof actual.getActiveViewers>) => {
      probe.snapshotCalls += 1;
      const gate = probe.snapshotGate;
      if (gate) {
        gate.entered.resolve();
        await gate.release.promise;
      }
      return actual.getActiveViewers(...args);
    },
  };
});

import { setupTestDb, truncateAllTables, teardownTestDb, isDbAvailable } from '../../test-db-helper.js';
import { isRedisAvailable } from '../../test-redis-helper.js';
import { query } from '../../core/db/postgres.js';
import { buildApp } from '../../app.js';
import { generateAccessToken } from '../../core/plugins/auth.js';
import { startSseResponse } from '../llm/_helpers.js';
import {
  isBulkJobCancelled,
  newJobId,
  publishProgress,
  startBulkJob,
} from '../../core/services/bulk-page-progress.js';

const canRun = (await isDbAvailable()) && (await isRedisAvailable());

const BOUND_MS = 20_000;

async function within<T>(promise: Promise<T>, label: string): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error(`Timed out waiting for ${label}`)), BOUND_MS);
  try {
    return await Promise.race([promise, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

interface Fixture {
  token: string;
  pageId: number;
}

async function createReaderAndPage(): Promise<Fixture> {
  const user = await query<{ id: string }>(
    `INSERT INTO users (username, password_hash, role)
     VALUES ('shutdown_reader', 'fakehash', 'user') RETURNING id`,
  );
  const userId = user.rows[0]!.id;
  await query('INSERT INTO user_settings (user_id) VALUES ($1)', [userId]);
  const page = await query<{ id: number }>(
    `INSERT INTO pages (
        confluence_id, space_key, title, body_storage, body_html, body_text,
        version, source, visibility, last_synced
     ) VALUES ('cf-shutdown', 'SHUT', 'Test', '<p></p>', '<p></p>', '', 1, 'confluence', 'shared', NOW())
     RETURNING id`,
  );
  await query(
    `INSERT INTO roles (name, display_name, is_system, permissions)
     VALUES ('shutdown_test_reader', 'Shutdown Test Reader', FALSE, ARRAY['read'])
     ON CONFLICT (name) DO NOTHING`,
  );
  const role = await query<{ id: number }>("SELECT id FROM roles WHERE name = 'shutdown_test_reader'");
  await query(
    `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id)
     VALUES ('SHUT', 'user', $1, $2)`,
    [userId, role.rows[0]!.id],
  );
  const token = await generateAccessToken({ sub: userId, username: 'shutdown_reader', role: 'user' });
  return { token, pageId: page.rows[0]!.id };
}

async function listen(app: FastifyInstance): Promise<string> {
  await app.ready();
  return app.listen({ host: '127.0.0.1', port: 0 });
}

/** Reads an SSE body to its end; a socket error rejects, a clean end resolves with the text. */
async function readToEnd(
  source: ReadableStream<Uint8Array> | ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> {
  const reader = 'getReader' in source ? source.getReader() : source;
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text;
    text += decoder.decode(value, { stream: true });
  }
}

/** Resolves with the stream's text once at least one full SSE frame arrived. */
async function readFirstFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  seen: { text: string },
): Promise<void> {
  const decoder = new TextDecoder();
  while (!seen.text.includes('\n\n')) {
    const { done, value } = await reader.read();
    if (done) throw new Error('stream ended before its first frame');
    seen.text += decoder.decode(value, { stream: true });
  }
}

describe.skipIf(!canRun)('graceful shutdown ends observer streams (#2134)', () => {
  let app: FastifyInstance | null = null;
  let redis: RedisClientType;
  let fixture: Fixture;

  beforeEach(async () => {
    await setupTestDb();
    await truncateAllTables();
    probe.activeSubscriptions = 0;
    probe.snapshotCalls = 0;
    probe.snapshotGate = null;
    fixture = await createReaderAndPage();
    redis = createClient({ url: process.env.REDIS_URL }) as RedisClientType;
    redis.on('error', () => undefined);
    await redis.connect();
  });

  afterAll(async () => {
    if (canRun) await teardownTestDb();
  });

  afterEach(async () => {
    probe.snapshotGate?.release.resolve();
    await app?.close();
    app = null;
    await redis.quit();
  });

  it('app.close() resolves with a presence stream open; the observer sees a clean end and both subscriptions are released', async () => {
    app = await buildApp();
    const base = await listen(app);

    const res = await fetch(`${base}/api/pages/${fixture.pageId}/presence`, {
      headers: { authorization: `Bearer ${fixture.token}` },
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const seen = { text: '' };
    await readFirstFrame(reader, seen);
    expect(probe.activeSubscriptions).toBe(2);

    const closed = app.close();
    // Clean end: `read()` resolves `done`, it does not reject with a socket error.
    const rest = readToEnd(reader);
    await within(closed, 'app.close()');
    await within(rest, 'the presence stream to end');

    expect(probe.activeSubscriptions).toBe(0);
  });

  it('ends a request that is past the ACL but still waiting for its snapshot', async () => {
    app = await buildApp();
    const base = await listen(app);
    probe.snapshotGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };

    const response = fetch(`${base}/api/pages/${fixture.pageId}/presence`, {
      headers: { authorization: `Bearer ${fixture.token}` },
    });
    await within(probe.snapshotGate.entered.promise, 'the snapshot read to start');

    const closed = app.close();
    const res = await within(response, 'the stream to answer');
    expect(res.status).toBe(200);
    const text = await within(readToEnd(res.body!), 'the stream to end');
    await within(closed, 'app.close()');

    // The late snapshot never reaches an ended response.
    probe.snapshotGate.release.resolve();
    expect(text).toBe('');
    expect(probe.activeSubscriptions).toBe(0);
  });

  it('a request arriving after the registry started closing is ended before its snapshot is read', async () => {
    app = await buildApp();
    const base = await listen(app);
    app.shutdownStreams.endAll();

    const res = await fetch(`${base}/api/pages/${fixture.pageId}/presence`, {
      headers: { authorization: `Bearer ${fixture.token}` },
    });

    expect(res.status).toBe(200);
    expect(await within(readToEnd(res.body!), 'the stream to end')).toBe('');
    // Registration ended the stream synchronously: no snapshot, nothing retained.
    expect(probe.snapshotCalls).toBe(0);
    expect(probe.activeSubscriptions).toBe(0);
  });

  it('a second app built after the first one closed serves a presence stream normally', async () => {
    const first = await buildApp();
    const firstBase = await listen(first);
    const open = await fetch(`${firstBase}/api/pages/${fixture.pageId}/presence`, {
      headers: { authorization: `Bearer ${fixture.token}` },
    });
    const firstReader = open.body!.getReader();
    await readFirstFrame(firstReader, { text: '' });
    await within(first.close(), 'the first app.close()');

    app = await buildApp();
    const base = await listen(app);
    const res = await fetch(`${base}/api/pages/${fixture.pageId}/presence`, {
      headers: { authorization: `Bearer ${fixture.token}` },
    });
    const reader = res.body!.getReader();
    const seen = { text: '' };
    await within(readFirstFrame(reader, seen), 'the second app to answer');

    expect(res.status).toBe(200);
    expect(seen.text).toContain('event: presence');
    await reader.cancel();
  });

  it('ends a bulk progress stream without cancelling its job; a later observer still replays the job', async () => {
    const first = await buildApp();
    const firstBase = await listen(first);
    const jobId = newJobId();
    await startBulkJob(jobId, 10, 'user-1', 'test');

    const res = await fetch(`${firstBase}/api/pages/bulk/${jobId}/progress`, {
      headers: { authorization: `Bearer ${fixture.token}` },
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await readFirstFrame(reader, { text: '' });

    const closed = first.close();
    const rest = readToEnd(reader);
    await within(closed, 'app.close()');
    await within(rest, 'the progress stream to end');

    // The job lives in another request: its cancel flag was not set.
    expect(await redis.get(`bulk-page-progress:cancel:${jobId}`)).toBe('0');

    // The job keeps running: a new process publishes, a new observer replays.
    app = await buildApp();
    const base = await listen(app);
    expect(await isBulkJobCancelled(jobId)).toBe(false);
    await publishProgress(jobId, { completed: 10, done: true });

    const later = await fetch(`${base}/api/pages/bulk/${jobId}/progress`, {
      headers: { authorization: `Bearer ${fixture.token}` },
    });
    const replay = await within(readToEnd(later.body!), 'the replayed stream to end');
    expect(replay).toContain('"completed":10');
    expect(replay).toContain('"done":true');
    expect(replay).not.toContain('"cancelled":true');
  });

  it('a bulk progress request arriving while the registry is closing ends without cancelling the job', async () => {
    app = await buildApp();
    const base = await listen(app);
    const jobId = newJobId();
    await startBulkJob(jobId, 10, 'user-1', 'test');
    app.shutdownStreams.endAll();

    const res = await fetch(`${base}/api/pages/bulk/${jobId}/progress`, {
      headers: { authorization: `Bearer ${fixture.token}` },
    });

    expect(res.status).toBe(200);
    await within(readToEnd(res.body!), 'the progress stream to end');
    expect(await redis.get(`bulk-page-progress:cancel:${jobId}`)).toBe('0');
  });

  it('ADR-024: a request-owned SSE is drained, not cut, while the observer streams end', async () => {
    app = await buildApp();
    const providerResponse = Promise.withResolvers<void>();
    app.get('/api/test/request-owned-sse', async (_request, reply) => {
      startSseResponse(reply);
      reply.raw.write('data: {"content":"first"}\n\n');
      await providerResponse.promise;
      reply.raw.write('data: {"content":"final","done":true}\n\n');
      reply.raw.end();
    });
    const base = await listen(app);

    const owned = await fetch(`${base}/api/test/request-owned-sse`);
    const ownedReader = owned.body!.getReader();
    const ownedSeen = { text: '' };
    await readFirstFrame(ownedReader, ownedSeen);

    const observer = await fetch(`${base}/api/pages/${fixture.pageId}/presence`, {
      headers: { authorization: `Bearer ${fixture.token}` },
    });
    const observerReader = observer.body!.getReader();
    await readFirstFrame(observerReader, { text: '' });

    let closeSettled = false;
    const closed = app.close().then(() => { closeSettled = true; });
    // preClose ran once the observer ended; the held provider stream must still be open.
    const observerRest = readToEnd(observerReader);
    await within(observerRest, 'the observer stream to end');
    expect(closeSettled).toBe(false);

    providerResponse.resolve();
    for (;;) {
      const { done, value } = await within(ownedReader.read(), 'the request-owned stream');
      if (done) break;
      ownedSeen.text += new TextDecoder().decode(value);
    }
    await within(closed, 'app.close()');

    expect(ownedSeen.text).toContain('"content":"final"');
    expect(closeSettled).toBe(true);
  });
});
