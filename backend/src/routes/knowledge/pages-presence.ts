/**
 * Real-time presence routes (issue #301).
 *
 *   GET    /api/pages/:id/presence              SSE stream of viewer-list events
 *   POST   /api/pages/:id/presence/heartbeat    Body: { isEditing }; refresh ZSET
 *   DELETE /api/pages/:id/presence              Best-effort beforeunload beacon
 *
 * The ACL check (authenticate + page-read access) MUST happen BEFORE
 * `reply.raw.writeHead(200, ...)`. Once the SSE headers are sent we cannot
 * return a 403. Mirrors the SSE pattern at
 * `backend/src/routes/llm/llm-ask.ts:254-321`.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { query } from '../../core/db/postgres.js';
import { logger } from '../../core/utils/logger.js';
import { toPageIdInt4 } from '../../core/utils/page-id-text.js';
import { userCanAccessPage } from '../../core/services/rbac-service.js';
import {
  recordHeartbeat,
  removeViewer,
  getActiveViewers,
  subscribeToPage,
  subscribeToPageLifecycle,
  type PresenceViewer,
} from '../../core/services/presence-service.js';

const IdParamSchema = z.object({ id: z.string().min(1) });
const HeartbeatBodySchema = z.object({ isEditing: z.boolean() });

/**
 * Resolve a page id from the URL (either numeric PK or confluence_id) to the
 * integer pages.id used by `userCanAccessPage`. Returns null if not found.
 */
async function resolvePageId(id: string): Promise<number | null> {
  const primaryKey = toPageIdInt4(id);
  const result = await query<{ id: number }>(
    `SELECT id FROM pages
     WHERE ${primaryKey !== null ? 'id = $1' : 'confluence_id = $1'}
       AND deleted_at IS NULL
     LIMIT 1`,
    [primaryKey ?? id],
  );
  return result.rows[0]?.id ?? null;
}

/**
 * Fetch display name and role for a user — used to stamp the per-user meta
 * HASH in Redis on every heartbeat.
 */
async function fetchUserMeta(userId: string): Promise<{ name: string; role: string }> {
  const r = await query<{ username: string; display_name: string | null; role: string }>(
    'SELECT username, display_name, role FROM users WHERE id = $1',
    [userId],
  );
  const row = r.rows[0];
  if (!row) return { name: userId, role: '' };
  return {
    name: row.display_name && row.display_name.length > 0 ? row.display_name : row.username,
    role: row.role,
  };
}

export async function pagesPresenceRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', fastify.authenticate);

  // GET /api/pages/:id/presence — SSE viewer-list stream
  fastify.get('/pages/:id/presence', async (request, reply) => {
    const { id } = IdParamSchema.parse(request.params);
    const userId = request.userId;

    // --- ACL BEFORE writeHead ---
    // Resolve page + space-read access first. Any failure here must return a
    // proper JSON response via the normal Fastify error pipeline — we have NOT
    // yet hijacked the reply.
    const pageId = await resolvePageId(id);
    if (pageId === null) {
      throw fastify.httpErrors.notFound('Page not found');
    }
    const allowed = await userCanAccessPage(userId, pageId);
    if (!allowed) {
      throw fastify.httpErrors.notFound('Page not found');
    }

    // --- SSE stream ---
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let closed = false;
    const sendEvent = (viewers: PresenceViewer[]): void => {
      if (closed) return;
      const payload = JSON.stringify({
        viewers,
        pageId: id,
        ts: Math.floor(Date.now() / 1000),
      });
      try {
        reply.raw.write(`event: presence\ndata: ${payload}\n\n`);
      } catch (err) {
        logger.debug({ err }, 'presence SSE write failed (client likely disconnected)');
      }
    };

    const unsubscribeLifecycle = subscribeToPageLifecycle(pageId, (event) => {
      void userCanAccessPage(userId, pageId).then((canRead) => {
        if (!closed && canRead) {
          reply.raw.write(`event: page_lifecycle\ndata: ${JSON.stringify(event)}\n\n`);
        }
      }).catch((err: unknown) => {
        logger.warn({ err, pageId }, 'presence: lifecycle access could not be verified');
      });
    });

    const unsubscribe = subscribeToPage(id, sendEvent);
    let resolveClosed!: () => void;
    const disconnected = new Promise<void>((resolve) => { resolveClosed = resolve; });
    // Assigned after registration; a registry that is already closing runs
    // `onClose` before `register` returns, while this is still the no-op.
    let unregisterShutdown: () => void = () => {};
    const onClose = (): void => {
      if (closed) return;
      closed = true;
      unregisterShutdown();
      unsubscribe();
      unsubscribeLifecycle();
      try {
        reply.raw.end();
      } catch {
        // already torn down
      }
      resolveClosed();
    };
    // Install cleanup before the first post-hijack await: a disconnect during
    // the Redis snapshot must not retain either subscription, and a shutdown
    // (#2134) must be able to end the stream, which has no lifetime of its own.
    request.raw.once('close', onClose);
    if (request.raw.destroyed || reply.raw.destroyed) {
      onClose();
      return;
    }
    unregisterShutdown = fastify.shutdownStreams.register(onClose);
    if (closed) return;
    try {
      const initial = await getActiveViewers(id);
      sendEvent(initial);
    } catch (err) {
      logger.warn({ err, pageId: id }, 'presence: initial snapshot failed');
    }
    await disconnected;
  });

  // POST /api/pages/:id/presence/heartbeat — refresh ZSET + meta
  //
  // Modest per-user rate limit: nominal cadence is one heartbeat per 10s
  // (~6/min). 30/min gives ~3x headroom for reconnect jitter and page reloads
  // while still capping the ZADD + PUBLISH + fetchUserMeta trio against abuse.
  //
  // The bucket is keyed by the authenticated user (#2133), not the client
  // address: it is shared by that user's tabs and pages, and users behind one
  // address (NAT, a reverse proxy) no longer share it. `authenticate` is an
  // onRequest hook of this plugin and runs before the route's rate-limit hook,
  // so `request.userId` is set; `request.ip` is only a defensive fallback.
  // This bucket replaces the global per-address one on this route, and is held
  // per backend process (no shared store is configured).
  fastify.post('/pages/:id/presence/heartbeat', {
    config: {
      rateLimit: {
        max: 30,
        timeWindow: '1 minute',
        keyGenerator: (request) => (request.userId ? `user:${request.userId}` : request.ip),
      },
    },
  }, async (request, reply) => {
    const { id } = IdParamSchema.parse(request.params);
    const { isEditing } = HeartbeatBodySchema.parse(request.body);
    const userId = request.userId;

    const pageId = await resolvePageId(id);
    if (pageId === null) {
      throw fastify.httpErrors.notFound('Page not found');
    }
    const allowed = await userCanAccessPage(userId, pageId);
    if (!allowed) {
      throw fastify.httpErrors.notFound('Page not found');
    }

    const meta = await fetchUserMeta(userId);
    await recordHeartbeat(id, userId, isEditing, meta);
    return reply.code(204).send();
  });

  // DELETE /api/pages/:id/presence — best-effort beforeunload beacon
  fastify.delete('/pages/:id/presence', async (request, reply) => {
    const { id } = IdParamSchema.parse(request.params);
    const userId = request.userId;

    // Best-effort: even on ACL failure we shouldn't leak whether the page
    // exists, but we still refuse to remove a viewer the caller can't reach.
    const pageId = await resolvePageId(id);
    if (pageId === null) {
      // Treat as no-op — same status as a successful delete so beacons don't
      // clutter the audit log with 404s from deleted pages.
      return reply.code(204).send();
    }
    const allowed = await userCanAccessPage(userId, pageId);
    if (!allowed) {
      return reply.code(204).send();
    }

    await removeViewer(id, userId);
    return reply.code(204).send();
  });
}
