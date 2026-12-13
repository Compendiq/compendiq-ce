/**
 * Shared seeders + Fastify bootstrap for knowledge-route tests that hit the
 * REAL test PostgreSQL (port 5433 via `test-db-helper.ts`).
 *
 * Extracted from `pages-tree-visibility.test.ts` /
 * `embedding-status-visibility.test.ts`, which duplicated this block verbatim
 * (review note on the UX-fixes plan). Module-level `vi.mock(...)` calls cannot
 * live here (vitest hoists them per test file), so each test file keeps its
 * own boundary mocks and passes a route-registration callback that performs
 * the dynamic import AFTER the mocks are in place.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import { ZodError } from 'zod';
import { expect, onTestFinished, vi } from 'vitest';
import { createClient, type RedisClientType } from 'redis';
import { PageSubtreeFrozenError } from '../../core/services/page-subtree.js';
import { createShutdownStreamRegistry } from '../../core/services/shutdown-streams.js';
import { query } from '../../core/db/postgres.js';

// --- Seeders ---

export async function insertUser(username: string): Promise<string> {
  const res = await query<{ id: string }>(
    "INSERT INTO users (username, email, password_hash, role) VALUES ($1, $2, 'x', 'user') RETURNING id",
    [username, `${username}@test`],
  );
  return res.rows[0]!.id;
}

export async function insertLocalSpace(spaceKey: string, createdBy: string): Promise<void> {
  await query(
    `INSERT INTO spaces (space_key, space_name, source, created_by, last_synced)
     VALUES ($1, $1, 'local', $2, NOW())`,
    [spaceKey, createdBy],
  );
}

export async function insertStandalonePage(
  title: string,
  visibility: 'private' | 'shared',
  createdBy: string,
  spaceKey: string,
  opts: { dirty?: boolean; deletedAt?: Date; parentId?: string | null } = {},
): Promise<number> {
  const res = await query<{ id: number }>(
    `INSERT INTO pages (space_key, title, body_html, body_text, version, source,
                        visibility, created_by_user_id, embedding_dirty, embedding_status, deleted_at,
                        parent_id)
     VALUES ($1, $2, '<p>x</p>', 'x', 1, 'standalone', $3, $4, $5, 'not_embedded', $6, $7)
     RETURNING id`,
    [spaceKey, title, visibility, createdBy, opts.dirty ?? false, opts.deletedAt ?? null, opts.parentId ?? null],
  );
  return res.rows[0]!.id;
}

export async function insertConfluencePage(
  confluenceId: string,
  title: string,
  spaceKey: string,
  opts: { deletedAt?: Date; parentId?: string | null } = {},
): Promise<number> {
  const res = await query<{ id: number }>(
    `INSERT INTO pages (confluence_id, source, space_key, title, body_text,
                        body_storage, body_html, inherit_perms, embedding_dirty, deleted_at,
                        parent_id)
     VALUES ($1, 'confluence', $2, $3, 'text', '', '', TRUE, FALSE, $4, $5)
     RETURNING id`,
    [confluenceId, spaceKey, title, opts.deletedAt ?? null, opts.parentId ?? null],
  );
  return res.rows[0]!.id;
}

/** Insert `chunks` embedding rows for a page (zero vector, dims match schema). */
export async function insertEmbeddings(pageId: number, chunks: number): Promise<void> {
  const zeroVector = `[${new Array(1024).fill(0).join(',')}]`;
  for (let i = 0; i < chunks; i++) {
    await query(
      `INSERT INTO page_embeddings (page_id, chunk_index, chunk_text, embedding, metadata)
       VALUES ($1, $2, 'chunk', $3::vector, '{}')`,
      [pageId, i, zeroVector],
    );
  }
}

// --- Embedding worker observation ---

/** A live embedding lease held by another user for the length of a test. */
export const OTHER_EMBEDDING_HOLDER = 'other-embedding-holder';
const STALE_EMBEDDING_MARKER = 'stale-embedding-marker';

/**
 * Lets a test observe the real `processDirtyPages` run that a route fires,
 * without letting it embed anything (no embedding provider exists in tests).
 * Another user's live lease makes the worker back off at its cross-user
 * interlock. The stale member — no lock key behind it — is scrubbed only by
 * `listActiveEmbeddingLocks`, which a knowledge-route app reaches only through
 * that interlock, so its disappearance proves the worker ran.
 */
export async function holdOtherEmbeddingLease(redis: RedisClientType): Promise<void> {
  await holdEmbeddingLease(redis, OTHER_EMBEDDING_HOLDER, [STALE_EMBEDDING_MARKER]);
}

/**
 * Holds `embedding:lock:<holder>` and lists it in `embedding:locks:active`
 * (plus any `staleMembers`, which get no lock key), and releases all of it
 * when the current test finishes, pass or fail. The leases live in the
 * worker's shared Redis DB, which the next file on that worker inherits;
 * `processDirtyPages` backs off at its cross-user interlock for as long as a
 * foreign holder is listed, so a leaked lease starves an unrelated suite's run.
 * Call it from a test or a `beforeEach`.
 */
export async function holdEmbeddingLease(
  redis: RedisClientType,
  holder: string,
  staleMembers: string[] = [],
): Promise<void> {
  onTestFinished(() => releaseEmbeddingLeases(redis, [holder, ...staleMembers]));
  await redis.set(`embedding:lock:${holder}`, 'other-runtime', { EX: 60 });
  await redis.sAdd('embedding:locks:active', [holder, ...staleMembers]);
}

/** Deletes each holder's lock key and its `embedding:locks:active` member. */
export async function releaseEmbeddingLeases(redis: RedisClientType, holders: string[]): Promise<void> {
  await redis.del(holders.map((holder) => `embedding:lock:${holder}`));
  await redis.sRem('embedding:locks:active', holders);
}

/**
 * Teardown guard: the file leaves no `embedding:lock:*` key and no
 * `embedding:locks:active` member for the next file on this worker's Redis DB.
 * Polls because a worker the last test fired may still be releasing its own
 * lease; a leaked fixture lease never clears and fails after the timeout.
 * Reads through its own client (`REDIS_URL` is the worker-isolated slot), so
 * declare it as the FIRST `afterAll` of a file: hooks run last-declared first,
 * which makes it run after the file's own teardown has closed its client, and a
 * failure here cannot skip that teardown.
 */
export async function expectNoEmbeddingLeaseLeak(): Promise<void> {
  const probe: RedisClientType = createClient({
    url: process.env.REDIS_URL,
    socket: { reconnectStrategy: false, connectTimeout: 1000 },
  });
  await probe.connect();
  try {
    await vi.waitFor(
      async () => {
        expect({
          lockKeys: (await probe.keys('embedding:lock:*')).sort(),
          activeMembers: (await probe.sMembers('embedding:locks:active')).sort(),
        }).toEqual({ lockKeys: [], activeMembers: [] });
      },
      { timeout: 5_000 },
    );
  } finally {
    await probe.quit();
  }
}

/**
 * Sorted members of the active-lock set. After `holdOtherEmbeddingLease` it
 * settles on `[OTHER_EMBEDDING_HOLDER]` only once a fired worker has scrubbed
 * the stale marker and released its own lock; without a run it keeps both.
 */
export async function activeEmbeddingHolders(redis: RedisClientType): Promise<string[]> {
  return (await redis.sMembers('embedding:locks:active')).sort();
}

// --- App bootstrap ---

/**
 * Build a minimal Fastify app mirroring the production wiring the knowledge
 * routes rely on: @fastify/sensible, Zod-aware error handler, and auth
 * decorators that impersonate whichever user `getCurrentUserId()` returns.
 */
export async function buildKnowledgeTestApp(
  getCurrentUserId: () => string,
  registerRoutes: (app: FastifyInstance) => Promise<void>,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(sensible);
  app.setErrorHandler((error: Error & { statusCode?: number; reason?: string }, _request, reply) => {
    if (error instanceof ZodError) {
      return reply.status(400).send({ error: 'Validation failed' });
    }
    if (error instanceof PageSubtreeFrozenError) {
      return reply.status(error.statusCode).send({
        error: error.name,
        reason: error.reason,
        message: error.message,
        blockedCount: error.blockedCount,
      });
    }
    return reply.status(error.statusCode ?? 500).send(
      error.reason
        ? { error: error.name, reason: error.reason }
        : { error: error.message },
    );
  });
  app.decorate('authenticate', async (request: { userId: string }) => {
    request.userId = getCurrentUserId();
  });
  app.decorate('requireAdmin', async (request: { userId: string }) => {
    request.userId = getCurrentUserId();
  });
  // Routes under test never touch fastify.redis (the RedisCache boundary is
  // mocked per test file); the decoration only needs to exist.
  app.decorate('redis', {} as RedisClientType);
  // Observer-stream routes register with the per-app registry (#2134).
  app.decorate('shutdownStreams', createShutdownStreamRegistry());
  app.addHook('preClose', async () => {
    app.shutdownStreams.endAll();
  });
  await registerRoutes(app);
  await app.ready();
  return app;
}
