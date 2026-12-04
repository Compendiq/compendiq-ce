/**
 * #2039 — both embedding SSE routes end with exactly one terminal event when
 * `processDirtyPages` backs off. Real PostgreSQL and real Redis leases; the
 * only stub is `isProcessingUser`, which the `lock_unavailable` and
 * `reembed_all` branches need because they sit behind the 409 pre-check and
 * are reachable only through a race.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import { createClient, type RedisClientType } from 'redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../test-db-helper.js';
import { isRedisAvailable } from '../../test-redis-helper.js';
import { query } from '../../core/db/postgres.js';
import { acquireEmbeddingLock, releaseEmbeddingLock, setRedisClient } from '../../core/services/redis-cache.js';
import type * as EmbeddingService from '../../domains/llm/services/embedding-service.js';
import { insertUser } from '../knowledge/pages.test-helpers.js';
import { llmEmbeddingRoutes } from './llm-embeddings.js';

vi.mock('../../domains/llm/services/embedding-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof EmbeddingService>();
  return { ...actual, isProcessingUser: vi.fn(actual.isProcessingUser) };
});
import { isProcessingUser } from '../../domains/llm/services/embedding-service.js';

const available = (await isDbAvailable()) && (await isRedisAvailable());

const OTHER_LEASE = 'Another embedding lease is active. This request did not start a scan. Try again later.';
const LOCK_UNAVAILABLE = 'Embedding processing did not start because its lock could not be acquired. A run may already be in progress. Try again later.';
const REEMBED_ALL = 'A global re-embed is in progress — per-user triggers are temporarily disabled. Try again in a few minutes.';

type Event = Record<string, unknown>;
const parse = (body: string): Event[] =>
  body.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)) as Event);

describe.skipIf(!available)('embedding SSE back-off (#2039, real Redis)', () => {
  let app: FastifyInstance;
  let redis: RedisClientType;
  let caller: string;
  let holder: string;
  const held: Array<[string, string]> = [];

  const hold = async (userId: string): Promise<string> => {
    const id = await acquireEmbeddingLock(userId);
    expect(id).toBeTruthy();
    held.push([userId, id!]);
    return id!;
  };
  const lockValue = (userId: string) => redis.get(`embedding:lock:${userId}`);
  const post = (url: string) => app.inject({ method: 'POST', url });

  beforeAll(async () => {
    await setupTestDb();
    await truncateAllTables();
    redis = createClient({ url: process.env.REDIS_URL }) as RedisClientType;
    await redis.connect();
    setRedisClient(redis);
    caller = await insertUser('backoff-caller');
    holder = await insertUser('backoff-holder');
    app = Fastify({ logger: false });
    await app.register(sensible);
    app.decorate('authenticate', async () => {});
    app.decorate('requireAdmin', async () => {});
    app.decorateRequest('userId', '');
    app.addHook('onRequest', async (request) => { request.userId = caller; });
    await app.register(llmEmbeddingRoutes, { prefix: '/api' });
    await app.ready();
  }, 60_000);

  beforeEach(async () => {
    await query('DELETE FROM pages');
  });

  afterEach(async () => {
    vi.mocked(isProcessingUser).mockClear();
    for (const [userId, id] of held.splice(0)) await releaseEmbeddingLock(userId, id);
  });

  afterAll(async () => {
    await app?.close();
    setRedisClient(null);
    await redis?.quit();
    await teardownTestDb();
  });

  async function seedFailed(): Promise<number> {
    const r = await query<{ id: number }>(
      `INSERT INTO pages (source, confluence_id, space_key, title, body_storage, body_html, body_text, version,
                          embedding_dirty, embedding_status, embedding_error)
       VALUES ('confluence', 'c-failed', 'DEV', 'Failed page', '', '<p>failed body text</p>', 'failed body text', 1,
               FALSE, 'failed', 'boom') RETURNING id`,
    );
    return r.rows[0]!.id;
  }

  function expectNoIds(events: Event[]) {
    const wire = JSON.stringify(events);
    expect(wire).not.toContain(caller);
    expect(wire).not.toContain(holder);
  }

  it('process: another user holds a real lease -> started, then one other_lease error', async () => {
    const holderToken = await hold(holder);
    const res = await post('/api/embeddings/process');
    expect(res.statusCode).toBe(200);
    const events = parse(res.body);
    expect(events).toEqual([
      { type: 'started', message: 'Embedding processing started' },
      { type: 'error', error: OTHER_LEASE, alreadyProcessing: true, done: true },
    ]);
    expectNoIds(events);
    expect(await lockValue(holder)).toBe(holderToken);
    expect(await lockValue(caller)).toBeNull();
  });

  it('retry-failed: another user holds a real lease -> committed reset, started, one other_lease error', async () => {
    const pageId = await seedFailed();
    const holderToken = await hold(holder);
    const res = await post('/api/embeddings/retry-failed');
    expect(res.statusCode).toBe(200);
    const events = parse(res.body);
    expect(events).toEqual([
      { type: 'started', message: 'Reset 1 failed pages, reprocessing...', reset: 1 },
      { type: 'error', error: OTHER_LEASE, alreadyProcessing: true, done: true },
    ]);
    expectNoIds(events);
    const row = await query('SELECT embedding_status, embedding_dirty, embedding_error FROM pages WHERE id = $1', [pageId]);
    expect(row.rows[0]).toEqual({ embedding_status: 'not_embedded', embedding_dirty: true, embedding_error: null });
    expect(await lockValue(holder)).toBe(holderToken);
    expect(await lockValue(caller)).toBeNull();
  });

  it.each([
    ['/api/embeddings/process', false],
    ['/api/embeddings/retry-failed', true],
  ])('%s: the caller\'s own lock taken in a race -> one lock_unavailable error, token untouched', async (url, seed) => {
    if (seed) await seedFailed();
    const ownToken = await hold(caller);
    vi.mocked(isProcessingUser).mockResolvedValueOnce(false);
    const res = await post(url);
    const events = parse(res.body);
    expect(events).toHaveLength(2);
    expect(events[0]!.type).toBe('started');
    expect(events[1]).toEqual({ type: 'error', error: LOCK_UNAVAILABLE, alreadyProcessing: true, done: true });
    expectNoIds(events);
    expect(await lockValue(caller)).toBe(ownToken);
  });

  it.each([
    ['/api/embeddings/process', false],
    ['/api/embeddings/retry-failed', true],
  ])('%s: a real reembed-all lease taken in a race -> one reembed_all error, own lock released', async (url, seed) => {
    if (seed) await seedFailed();
    const systemToken = await hold('__reembed_all__');
    vi.mocked(isProcessingUser).mockResolvedValueOnce(false);
    const res = await post(url);
    const events = parse(res.body);
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({ type: 'error', error: REEMBED_ALL, alreadyProcessing: true, done: true });
    expectNoIds(events);
    expect(await lockValue('__reembed_all__')).toBe(systemToken);
    expect(await lockValue(caller)).toBeNull();
  });

  // Green controls (hold on the base too).
  it('control: zero dirty pages ends with exactly one complete', async () => {
    const res = await post('/api/embeddings/process');
    const events = parse(res.body);
    expect(events.filter((e) => e.type === 'complete' || e.type === 'error')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'complete', total: 0 });
    expect(await lockValue(caller)).toBeNull();
  });

  it('control: the 409 pre-check still answers before any stream byte', async () => {
    await hold(caller);
    const res = await post('/api/embeddings/process');
    expect(res.statusCode).toBe(409);
    const retry = await post('/api/embeddings/retry-failed');
    expect(retry.statusCode).toBe(409);
  });

  it('control: retry-failed with nothing failed answers ordinary JSON', async () => {
    const res = await post('/api/embeddings/retry-failed');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: 'No failed embeddings to retry', reset: 0 });
  });
});
