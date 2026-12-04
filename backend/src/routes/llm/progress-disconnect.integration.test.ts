import { once } from 'node:events';
import { createServer, request as httpRequest, type ClientRequest, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setImmediate as nextTurn } from 'node:timers/promises';
import Fastify from 'fastify';
import sensible from '@fastify/sensible';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPool, query } from '../../core/db/postgres.js';
import authPlugin, { generateAccessToken } from '../../core/plugins/auth.js';
import redisPlugin from '../../core/plugins/redis.js';
import { cancelBulkJob, isBulkJobCancelled, newJobId, publishProgress, startBulkJob } from '../../core/services/bulk-page-progress.js';
import { prefixedRedisChannel } from '../../core/utils/prefixed-redis-channel.js';
import { encryptPat } from '../../core/utils/crypto.js';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../test-db-helper.js';
import { isRedisAvailable, refusedRedisEndpoint } from '../../test-redis-helper.js';
import { pagesBulkProgressRoutes } from '../knowledge/pages-bulk-progress.js';
import { createShutdownStreamRegistry } from '../../core/services/shutdown-streams.js';
import { llmEmbeddingRoutes } from './llm-embeddings.js';

const available = await isDbAvailable() && await isRedisAvailable();

// Actual route handlers, bearer verification, DB, Redis leases and pub/sub. Only
// Confluence and the embedding endpoint are fixtures. Hold their reply until
// Node has observed the client disconnect (not merely client.destroy()).
describe.skipIf(!available)('progress streams over HTTP (#2020)', () => {
  const app = Fastify();
  app.decorate('shutdownStreams', createShutdownStreamRegistry());
  const clients = new Set<ClientRequest>();
  let base: string;
  let userId: string;
  let token: string;
  const calls: string[] = [];
  let hold: { path: string; entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
  let entryGate: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
  let observed = observation();
  let failWrite: ((frame: string) => boolean) | undefined;
  let jobId: string;

  function observation() {
    return { closed: Promise.withResolvers<void>(), settled: Promise.withResolvers<void>(), lateWrites: [] as string[] };
  }

  function holdNext(path: string) {
    hold = { path, entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    return hold;
  }

  const rootPath = '/rest/api/content/root';
  const embedPath = '/v1/embeddings';
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const path = url.pathname;
    const start = url.searchParams.get('start');
    calls.push(start === null ? path : `${path}?start=${start}`);
    const gate = hold;
    if (path === gate?.path) {
      gate.entered.resolve();
      await gate.release.promise;
    }
    const page = (id: string) => ({ id, title: id, type: 'page', version: { number: 1 }, ancestors: [] });
    res.setHeader('content-type', 'application/json');
    if (path === embedPath) {
      let raw = '';
      for await (const part of req) raw += String(part);
      const body = JSON.parse(raw) as { input: string[] };
      res.end(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: new Array(1024).fill(0.01) })) }));
    } else if (path === rootPath) res.end(JSON.stringify(page('root')));
    else if (path.endsWith('/child/page')) {
      const first = path === `${rootPath}/child/page` && start === '0';
      const results = first ? [page('child')] : [];
      res.end(JSON.stringify({ results, size: results.length, _links: first ? { next: `${path}?start=1` } : {} }));
    } else { res.writeHead(404); res.end(); }
  });

  beforeAll(async () => {
    await setupTestDb();
    await truncateAllTables();
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    userId = (await query<{ id: string }>("INSERT INTO users (username, password_hash, role) VALUES ('progress', 'fixture', 'admin') RETURNING id")).rows[0]!.id;
    token = await generateAccessToken({ sub: userId, username: 'progress', role: 'admin' });
    await query('INSERT INTO user_settings (user_id, confluence_url, confluence_pat, confluence_enabled) VALUES ($1,$2,$3,TRUE)', [userId, url, encryptPat('fixture')]);
    const provider = await query<{ id: string }>("INSERT INTO llm_providers (name, base_url, auth_type, is_default, default_model) VALUES ('fixture',$1,'none', TRUE, 'fixture') RETURNING id", [`${url}/v1`]);
    await query("INSERT INTO llm_usecase_assignments (usecase, provider_id, model) VALUES ('embedding',$1,'fixture') ON CONFLICT (usecase) DO UPDATE SET provider_id = EXCLUDED.provider_id, model = EXCLUDED.model", [provider.rows[0]!.id]);
    await app.register(sensible);
    await app.register(redisPlugin);
    await app.register(authPlugin);
    // Observe the real write and handler settlement without replacing any
    // service. A closed client alone cannot tell if its server kept writing.
    app.addHook('onRoute', (route) => {
      const handle = route.handler;
      route.handler = async function (req, reply) {
        const obs = observed;
        const raw = reply.raw;
        const write = raw.write;
        raw.write = function (...args: Parameters<ServerResponse['write']>) {
          if (raw.destroyed) obs.lateWrites.push(String(args[0]));
          // Fault only this transport write. Keep the socket open so the
          // route can report the failure on its next (real) write.
          if (failWrite?.(String(args[0]))) {
            failWrite = undefined;
            throw new DOMException('Injected progress write failure', 'AbortError');
          }
          return write.apply(raw, args);
        } as ServerResponse['write'];
        raw.once('close', obs.closed.resolve);
        if (entryGate) {
          entryGate.entered.resolve();
          await entryGate.release.promise;
        }
        try { return await handle.call(this, req, reply); }
        finally { obs.settled.resolve(); }
      };
    });
    await app.register(llmEmbeddingRoutes, { prefix: '/api' });
    await app.register(pagesBulkProgressRoutes, { prefix: '/api' });
    base = await app.listen({ host: '127.0.0.1', port: 0 });
  }, 60_000);

  afterEach(async () => {
    // A failed assertion can leave a zero-event SSE open. Destroying the
    // request also closes its incoming response before app.close() waits.
    for (const client of clients) client.destroy();
    hold?.release.resolve();
    hold = undefined;
    entryGate?.release.resolve();
    entryGate = undefined;
    failWrite = undefined;
    calls.length = 0;
    if (jobId) await app.redis.del(['list','cancel','meta','seq'].map((kind) => `bulk-page-progress:${kind}:${jobId}`));
    observed = observation();
  });

  afterAll(async () => {
    await app.close();
    if (upstream.listening) {
      const closed = once(upstream, 'close');
      upstream.closeAllConnections();
      upstream.close();
      await closed;
    }
    if (userId) await truncateAllTables();
    await teardownTestDb();
  });

  function open(path: string, body?: object) {
    const bulk = path.startsWith('/pages/');
    const client = httpRequest(`${base}/api${path}`, { method: bulk ? 'GET' : 'POST', agent: false,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) } });
    clients.add(client);
    client.once('close', () => clients.delete(client));
    const finished = Promise.withResolvers<string>();
    client.on('error', finished.reject);
    void finished.promise.catch(() => {}); // Destroying a zero-event stream can precede the headers.
    client.on('response', (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (part) => { text += part; });
      res.on('error', finished.reject);
      res.on('end', () => res.statusCode === 200 ? finished.resolve(text) : finished.reject(new Error(`${res.statusCode}: ${text}`)));
    });
    client.end(body && JSON.stringify(body));
    return { client, finished: finished.promise };
  }

  function dataEvents(text: string) {
    return text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
  }

  async function seedPages(failed = false) {
    await query('DELETE FROM pages');
    await query(`INSERT INTO pages (source, confluence_id, space_key, title, body_html, body_text, embedding_dirty, embedding_status)
      SELECT 'confluence', id, 'TEST', id, '<p>Local content long enough for embedding.</p>', 'Local content long enough for embedding.', $1, $2
      FROM unnest(ARRAY['root','child']) AS id`, [!failed, failed ? 'failed' : 'not_embedded']);
  }

  async function embeddedPages() {
    const rows = await query<{ confluence_id: string }>(`SELECT confluence_id FROM pages p WHERE embedding_status = 'embedded' AND NOT embedding_dirty
      AND EXISTS (SELECT 1 FROM page_embeddings e WHERE e.page_id = p.id) ORDER BY confluence_id`);
    return rows.rows.map((r) => r.confluence_id);
  }

  for (const route of ['process', 'retry-failed']) {
    it(`${route} reports an AbortError to a still-connected client`, async () => {
      await seedPages(route === 'retry-failed');
      // Fail the completion callback inside the real scan, after publication.
      failWrite = (frame) => dataEvents(frame)[0]?.type === 'complete';
      const events = dataEvents(await open(`/embeddings/${route}`, {}).finished);
      expect(events.at(-1)).toEqual({
        type: 'error', done: true,
        error: route === 'retry-failed' ? 'Retry processing failed' : 'Embedding processing failed',
      });
      expect(await embeddedPages()).toEqual(['child', 'root']);
      expect(await app.redis.exists(`embedding:lock:${userId}`)).toBe(0);
    });

    for (const body of [undefined, {}]) {
      const shape = body ? 'JSON {}' : 'bodyless';
      it(`${route} (${shape}) drains both pages but stops writing on loss`, async () => {
        await seedPages(route === 'retry-failed');
        const gate = holdNext(embedPath);
        const { client } = open(`/embeddings/${route}`, body);
        await gate.entered.promise;
        expect(await app.redis.exists(`embedding:lock:${userId}`)).toBe(1);
        client.destroy();
        await observed.closed.promise;
        gate.release.resolve();
        await observed.settled.promise;
        expect(await embeddedPages()).toEqual(['child', 'root']);
        expect(await app.redis.exists(`embedding:lock:${userId}`)).toBe(0);
        expect(observed.lateWrites).toEqual([]);
      });
      it(`${route} (${shape}) streams a normal completion`, async () => {
        await seedPages(route === 'retry-failed');
        const events = dataEvents(await open(`/embeddings/${route}`, body).finished);
        expect(events[0]).toMatchObject({ type: 'started' });
        expect(events.at(-1)).toMatchObject({ type: 'complete', total: 2, completed: 2, failed: 0 });
        expect(await embeddedPages()).toEqual(['child', 'root']);
      });
    }
  }

  it('runs the retry drain when the client leaves during the durable reset', async () => {
    await seedPages(true);
    const lock = await getPool().connect();
    try {
      await lock.query('BEGIN');
      const owner = await lock.query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM pages FOR UPDATE');
      const { client } = open('/embeddings/retry-failed', {});
      await vi.waitFor(async () => expect((await query(`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`, [owner.rows[0]!.pid])).rowCount).toBe(1));
      client.destroy();
      await observed.closed.promise;
    } finally { await lock.query('ROLLBACK'); lock.release(); }
    await observed.settled.promise;
    expect(await embeddedPages()).toEqual(['child', 'root']);
    expect(observed.lateWrites).toEqual([]);
  });

  it.each(['process', 'retry-failed', 'force-embed-tree', 'bulk GET'])('%s respects loss before its handler starts', async (route) => {
    const failed = route === 'retry-failed';
    await seedPages(failed);
    entryGate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    jobId = newJobId();
    const { client } = route === 'bulk GET' ? open(`/pages/bulk/${jobId}/progress`)
      : open(`/embeddings/${route}`, route === 'force-embed-tree' ? { pageId: 'root' } : {});
    await entryGate.entered.promise;
    client.destroy();
    await observed.closed.promise;
    entryGate.release.resolve();
    await observed.settled.promise;
    expect(observed.lateWrites).toEqual([]);
    expect(calls).toEqual([]);
    const state = await query<{ embedding_status: string }>('SELECT DISTINCT embedding_status FROM pages');
    expect(state.rows).toEqual([{ embedding_status: failed ? 'failed' : 'not_embedded' }]);
    if (route === 'bulk GET') {
      await vi.waitFor(async () => expect(await history()).toEqual([expect.objectContaining({ seq: 1, cancelled: true })]));
      await vi.waitFor(async () => expect(await subscribers()).toBe(0));
    }
  });

  for (const path of [rootPath, `${rootPath}/child/page`, embedPath]) {
    it(`force-tree stops at the boundary after ${path}`, async () => {
      await seedPages();
      const gate = holdNext(path);
      const { client } = open('/embeddings/force-embed-tree', { pageId: 'root' });
      await gate.entered.promise;
      client.destroy();
      await observed.closed.promise;
      gate.release.resolve();
      await observed.settled.promise;
      expect.soft(await embeddedPages()).toEqual(path === embedPath ? ['root'] : []);
      if (path === rootPath) expect.soft(calls).toEqual([rootPath]);
      if (path === `${rootPath}/child/page`) expect(calls).toEqual([rootPath, `${path}?start=0`]);
      expect(observed.lateWrites).toEqual([]);
    });
  }
  it('force-tree normally publishes both local pages and a terminal count', async () => {
    await seedPages();
    const events = dataEvents(await open('/embeddings/force-embed-tree', { pageId: 'root' }).finished);
    expect(events.at(-1)).toEqual({ phase: 'complete', total: 2, completed: 2, errors: 0, done: true });
    expect(await embeddedPages()).toEqual(['child', 'root']);
    expect(calls).toEqual([rootPath, `${rootPath}/child/page?start=0`, `${rootPath}/child/page?start=1`,
      '/rest/api/content/child/child/page?start=0', embedPath, embedPath]);
  });

  const channel = () => prefixedRedisChannel(`bulk-page-progress:channel:${jobId}`);
  async function subscribers() { return (await app.redis.pubSubNumSub(channel()))[channel()] ?? 0; }
  async function history() { return (await app.redis.lRange(`bulk-page-progress:list:${jobId}`, 0, -1)).map((row) => JSON.parse(row)); }

  it('ends a refused first connection with only an SSE error; a fresh GET replays the job', async () => {
    jobId = newJobId();
    await startBulkJob(jobId, 2, userId, 'tag');
    const target = await refusedRedisEndpoint();
    const duplicate = app.redis.duplicate.bind(app.redis);
    const redirect = vi.spyOn(app.redis, 'duplicate').mockImplementationOnce((opts) =>
      duplicate({ ...opts, url: undefined, socket: { ...opts?.socket, ...target } }));
    const path = `/pages/bulk/${jobId}/progress`;
    const { client, finished } = open(path);
    try {
      // A response-less, retrying GET must fail, not pass through a client abort.
      client.setTimeout(2_000, () => client.destroy(new Error('timed out waiting for refused first connection')));
      expect(await finished).toBe('event: error\ndata: {"message":"stream error"}\n\n');
    } finally { redirect.mockRestore(); }
    expect(await isBulkJobCancelled(jobId)).toBe(false);
    await publishProgress(jobId, { completed: 2, done: true });
    const stored = (await history()).reverse();
    expect(stored.map(({ completed, done, cancelled }) => [completed, done, cancelled])).toEqual([
      [0, false, false], [2, true, false],
    ]);
    expect(dataEvents(await open(path).finished)).toEqual(stored);
  });

  it('fails only the GET whose Redis subscription was lost; a new GET replays the missed terminal', async () => {
    jobId = newJobId();
    await startBulkJob(jobId, 2, userId, 'tag');
    // Name just this duplicate so CLIENT KILL ID cannot target another
    // observer, even if it subscribes to the very same job.
    const duplicate = app.redis.duplicate.bind(app.redis);
    const tag = vi.spyOn(app.redis, 'duplicate').mockImplementationOnce((opts) => duplicate({ ...opts, name: jobId }));
    const path = `/pages/bulk/${jobId}/progress`;
    const lost = open(path);
    try {
      await once(lost.client, 'response'); // First (replayed) progress arrived.
    } finally { tag.mockRestore(); }
    const peer = open(path);
    await once(peer.client, 'response');
    const named = (await app.redis.clientList({ TYPE: 'PUBSUB' })).filter((row) => row.name === jobId);
    expect(named).toHaveLength(1);
    expect(await subscribers()).toBe(2);
    expect(await app.redis.clientKill({ filter: 'ID', id: named[0]!.id })).toBe(1);
    await publishProgress(jobId, { completed: 1 });
    await publishProgress(jobId, { completed: 2, done: true });

    const text = await lost.finished;
    expect(text.split('\n')).toContain('event: error');
    expect(dataEvents(text)).toEqual([expect.objectContaining({ completed: 0, done: false, cancelled: false }), { message: 'stream error' }]);
    const stored = (await history()).reverse();
    expect(stored.map(({ completed, done, cancelled }) => [completed, done, cancelled])).toEqual([
      [0, false, false], [1, false, false], [2, true, false],
    ]);
    expect(dataEvents(await peer.finished)).toEqual(stored);
    await vi.waitFor(async () => expect(await subscribers()).toBe(0));
    expect(dataEvents(await open(path).finished)).toEqual(stored);
    await vi.waitFor(async () => expect(await subscribers()).toBe(0));
    expect(await isBulkJobCancelled(jobId)).toBe(false);
  });

  it('cancels once when a zero-event GET disconnects, including before POST', async () => {
    jobId = newJobId();
    const { client } = open(`/pages/bulk/${jobId}/progress`);
    await vi.waitFor(async () => expect(await subscribers()).toBe(1));
    client.destroy();
    await observed.settled.promise;
    await vi.waitFor(async () => expect(await history()).toEqual([expect.objectContaining({ seq: 1, cancelled: true })]));
    await vi.waitFor(async () => expect(await subscribers()).toBe(0));
    await startBulkJob(jobId, 1, userId, 'tag');
    expect(await isBulkJobCancelled(jobId)).toBe(true);
  });

  for (const end of ['done', 'cancelled', 'stream error']) {
    it(`bulk GET ending with ${end} does not request a cancellation`, async () => {
      jobId = newJobId();
      await startBulkJob(jobId, 2, 'another-user', 'tag');
      const { finished } = open(`/pages/bulk/${jobId}/progress`);
      await vi.waitFor(async () => expect(await subscribers()).toBe(1));
      if (end === 'done') await publishProgress(jobId, { done: true, completed: 2 });
      else if (end === 'cancelled') await cancelBulkJob(jobId);
      else {
        failWrite = (frame) => frame.startsWith('event: progress\n');
        await publishProgress(jobId, { completed: 1 });
      }
      const text = await finished;
      await observed.settled.promise;
      await observed.closed.promise;
      await nextTurn();
      expect(text).toContain(end === 'stream error' ? 'event: error' : `"${end}":true`);
      await vi.waitFor(async () => expect(await subscribers()).toBe(0));
      expect(await isBulkJobCancelled(jobId)).toBe(end === 'cancelled');
      expect((await history()).filter((ev) => ev.cancelled)).toHaveLength(end === 'cancelled' ? 1 : 0);
    });
  }
});
