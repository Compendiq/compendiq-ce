import type { FastifyInstance, FastifyReply } from 'fastify';
import { query } from '../../core/db/postgres.js';

import { assertNoShadowMigration, getEmbeddingStatus, processDirtyPages, reEmbedAll, isProcessingUser, embedPage, resetFailedEmbeddings, getAdminChunkSettings, type ProcessDirtyPagesBackoff } from '../../domains/llm/services/embedding-service.js';
import { isEmbeddingLocked } from '../../core/services/redis-cache.js';
import { isConfluenceEnabled } from '../../core/services/confluence-integration.js';
import { getClientForUser } from '../../domains/confluence/services/sync-service.js';
import { CONFLUENCE_DISABLED_MESSAGE } from '../../domains/confluence/services/standalone-mode.js';
import { ForceEmbedTreeRequestSchema } from '@compendiq/contracts';
import { logger } from '../../core/utils/logger.js';
import { EMBEDDING_RATE_LIMIT, startSseResponse } from './_helpers.js';
import { getRateLimits } from '../../core/services/rate-limit-service.js';

/**
 * Pick the right 409 body depending on which lock is responsible.
 * Plan §2.4: differentiate "your own in-flight run" from "global re-embed".
 * Caller already knows `isProcessingUser(userId)` is true; we only re-check
 * the system lock here to pick the wording.
 */
async function conflictMessage(): Promise<string> {
  if (await isEmbeddingLocked('__reembed_all__')) {
    return 'A global re-embed is in progress — per-user triggers are temporarily disabled. Try again in a few minutes.';
  }
  return 'Embedding processing is already in progress for this user';
}

/** The response owns only progress delivery, not a worker lease or an admitted page. */
function embeddingProgress(reply: FastifyReply) {
  const raw = reply.raw;
  let closed = raw.destroyed;
  const onClose = () => { closed = true; };
  raw.once('close', onClose);
  if (closed) reply.hijack();
  else startSseResponse(reply);
  return {
    get closed() { return closed || raw.destroyed; },
    write(event: object) {
      if (!closed && !raw.destroyed) raw.write(`data: ${JSON.stringify(event)}\n\n`);
    },
    end() {
      raw.removeListener('close', onClose);
      if (!closed && !raw.destroyed) raw.end();
    },
  };
}

const BACKOFF_MESSAGES: Record<ProcessDirtyPagesBackoff, string> = {
  lock_unavailable: 'Embedding processing did not start because its lock could not be acquired. A run may already be in progress. Try again later.',
  reembed_all: 'A global re-embed is in progress — per-user triggers are temporarily disabled. Try again in a few minutes.',
  other_lease: 'Another embedding lease is active. This request did not start a scan. Try again later.',
};
const NO_RESULT_MESSAGE = 'Embedding processing ended without a result';

async function streamDirtyPages(reply: FastifyReply, userId: string, reset?: number) {
  const progress = embeddingProgress(reply);
  // The one gate: exactly one terminal event reaches the wire, nothing after it.
  let terminal = false;
  const emit = <T extends { type: string }>(event: T) => {
    if (terminal) {
      if (event.type === 'complete' || event.type === 'error') {
        logger.warn({ userId, droppedType: event.type }, 'Embedding stream terminal event dropped: stream already ended');
      }
      return;
    }
    progress.write(event);
    // Recorded only after the write returned: a terminal whose write threw has
    // not reached the wire, so the catch path may still write its own.
    if (event.type === 'complete' || event.type === 'error') terminal = true;
  };
  try {
    if (reset === undefined && progress.closed) return;
    emit(reset === undefined
      ? { type: 'started', message: 'Embedding processing started' }
      : { type: 'started', message: `Reset ${reset} failed pages, reprocessing...`, reset });
    // A committed reset must launch its drain even if the observer has left.
    const result = await processDirtyPages(userId, emit);
    if (!terminal) {
      const message = result.alreadyProcessing && result.backoff ? BACKOFF_MESSAGES[result.backoff] : undefined;
      emit(message
        ? { type: 'error', error: message, alreadyProcessing: true, done: true }
        : { type: 'error', error: NO_RESULT_MESSAGE, done: true });
    }
  } catch (err) {
    logger.error({ err, userId }, 'Embedding processing failed');
    emit({ type: 'error', error: reset === undefined ? 'Embedding processing failed' : 'Retry processing failed', done: true });
  } finally {
    progress.end();
  }
}

export async function llmEmbeddingRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', fastify.authenticate);

  // GET /api/embeddings/status
  fastify.get('/embeddings/status', async (request) => {
    return getEmbeddingStatus(request.userId);
  });

  // POST /api/embeddings/process - trigger embedding processing with SSE progress
  fastify.post('/embeddings/process', EMBEDDING_RATE_LIMIT, async (request, reply) => {
    const userId = request.userId;

    // Return 409 if embedding is already in progress for this user
    // (either their own lock, or the global reembed-all system lock).
    if (await isProcessingUser(userId)) {
      throw fastify.httpErrors.conflict(await conflictMessage());
    }

    await streamDirtyPages(reply, userId);
  });

  // POST /api/embeddings/retry-failed - reset failed embeddings and reprocess
  fastify.post('/embeddings/retry-failed', EMBEDDING_RATE_LIMIT, async (request, reply) => {
    const userId = request.userId;

    // Return 409 if embedding is already in progress for this user
    // (either their own lock, or the global reembed-all system lock).
    if (await isProcessingUser(userId)) {
      throw fastify.httpErrors.conflict(await conflictMessage());
    }

    if (reply.raw.destroyed) {
      reply.hijack();
      return;
    }

    // Reset all failed pages back to 'not_embedded'
    const resetCount = await resetFailedEmbeddings();

    if (resetCount === 0) {
      if (reply.raw.destroyed) {
        reply.hijack();
        return;
      }
      return { message: 'No failed embeddings to retry', reset: 0 };
    }

    await streamDirtyPages(reply, userId, resetCount);
  });

  // POST /api/embeddings/force-embed-tree - force-embed a page and all its sub-pages via SSE
  fastify.post('/embeddings/force-embed-tree', EMBEDDING_RATE_LIMIT, async (request, reply) => {
    const { pageId } = ForceEmbedTreeRequestSchema.parse(request.body);
    const userId = request.userId;

    // #1623 — this walks the REMOTE tree (`getPage` + `getDescendantPages`), so
    // it is Confluence work with no local equivalent: with the integration off
    // it refuses by naming the integration rather than asking for the
    // credentials that are still on file. Local embedding is unaffected —
    // `POST /embeddings/process` and the dirty-page worker keep running.
    // #1717 — discovery is remote, content is local: the walk supplies ids and
    // titles only (no `getPage` beyond the root, `body.storage` never read), and
    // each page is embedded from its live local row.
    if (!(await isConfluenceEnabled(userId))) {
      throw fastify.httpErrors.badRequest(CONFLUENCE_DISABLED_MESSAGE);
    }

    const client = await getClientForUser(userId);
    if (!client) {
      throw fastify.httpErrors.badRequest('Confluence credentials not configured');
    }

    // Same static lock check as /embeddings/process and /embeddings/retry-failed:
    // after the two 400s above, before any SSE byte.
    if (await isProcessingUser(userId)) {
      throw fastify.httpErrors.conflict(await conflictMessage());
    }

    const progress = embeddingProgress(reply);

    try {
      if (progress.closed) return;
      // Phase 1: Discover all pages in the tree
      progress.write({ phase: 'discovering', total: 0, completed: 0, done: false });

      const rootPage = await client.getPage(pageId);
      if (progress.closed) return;
      const descendants = await client.getDescendantPages(pageId, undefined, () => progress.closed);
      if (progress.closed) return;
      const allPages = [rootPage, ...descendants];
      const total = allPages.length;

      progress.write({ phase: 'embedding', total, completed: 0, done: false });

      // Phase 2: Embed each page, reporting progress
      let completed = 0;
      let errors = 0;
      // Resolved once per tree, mirroring processDirtyPages' per-batch read.
      const chunkOpts = await getAdminChunkSettings();

      for (const page of allPages) {
        if (progress.closed) return;

        let warning: string | undefined;
        try {
          // Local wins (#1717). Source-aware identity: a standalone row that
          // kept this Confluence id as history is not this page.
          const local = await query<{ id: number; title: string; space_key: string; body_html: string | null; content_revision: string }>(
            "SELECT id, title, space_key, body_html, content_revision::text FROM pages WHERE confluence_id = $1 AND source = 'confluence' AND deleted_at IS NULL",
            [page.id],
          );
          if (progress.closed) return;
          const row = local.rows[0];
          if (!row) {
            // Only on a miss: is the Confluence row in the trash (sync soft-deletes)?
            const trashed = await query(
              "SELECT 1 FROM pages WHERE confluence_id = $1 AND source = 'confluence' AND deleted_at IS NOT NULL",
              [page.id],
            );
            if (trashed.rows.length > 0) {
              logger.warn({ confluenceId: page.id, title: page.title }, 'Page is in the trash, skipping embedding');
              warning = 'Page is in the trash, skipping';
            } else {
              logger.warn({ confluenceId: page.id, title: page.title }, 'Page not in local DB, skipping embedding (sync first)');
              warning = 'Page not yet synced to local DB, skipping';
            }
          } else if (row.body_html === null) {
            logger.warn({ confluenceId: page.id }, 'Page has no cached body, skipping embedding (sync first)');
            warning = 'Page has no cached body, skipping (sync first)';
          } else {
            // Same admin chunk options the dirty-page worker passes — without
            // them the two paths chunk the same page differently, and the
            // admin setting looks intermittently broken (#1265 verification).
            const chunks = await embedPage(userId, row.id, row.title, row.space_key ?? '', row.body_html, {
              ...chunkOpts, contentRevision: row.content_revision,
            });
            if (chunks === 0) warning = 'No new embeddings published (blocked, deferred, or no work)';
          }
        } catch (err) {
          errors++;
          logger.error({ err, pageId: page.id, title: page.title }, 'Failed to embed page in tree');
        }

        // Exactly one progress event per discovered page; every branch counts.
        completed++;
        progress.write({
          phase: 'embedding',
          total,
          completed,
          errors,
          currentPage: page.title,
          ...(warning ? { warning } : {}),
          done: false,
        });
      }

      // Final event
      progress.write({ phase: 'complete', total, completed, errors, done: true });
    } catch (err) {
      if (progress.closed || (err instanceof Error && err.name === 'AbortError')) {
        logger.debug('Force embed tree SSE aborted by client disconnect');
      } else {
        logger.error({ err, pageId }, 'Force embed tree failed');
        progress.write({ error: 'Failed to embed page tree', done: true });
      }
    } finally {
      progress.end();
    }
  });

  // POST /api/admin/re-embed - admin only: re-embed all pages
  fastify.post('/admin/re-embed', {
    preHandler: fastify.requireAdmin,
    config: { rateLimit: { max: async () => (await getRateLimits()).admin.max, timeWindow: '1 minute' } },
  }, async (_request, _reply) => {
    // Checked BEFORE firing: reEmbedAll() carries the same guard, but this
    // caller is fire-and-forget, so its 409 would land in a log line while the
    // admin read "Re-embedding started" — the one door of the four that never
    // actually refused to the admin's face (review r9).
    await assertNoShadowMigration();

    reEmbedAll().catch((err) => {
      logger.error({ err }, 'Re-embed all failed');
    });

    return { message: 'Re-embedding started for all users' };
  });
}
