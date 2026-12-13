/**
 * SSE progress stream for long-running bulk page operations
 * (Compendiq/compendiq-ee#117).
 *
 *   GET /api/pages/bulk/:jobId/progress
 *
 * Pairs with the bulk-action POST routes in pages-crud.ts (replace-tags,
 * tag, sync, embed, delete) and the EE-overlay bulk/permission route. The
 * client opens the SSE first, then issues the POST with the same `jobId`.
 * Events are pushed via Redis (see `bulk-page-progress.ts`); when the client
 * disconnects, the route fires `cancelBulkJob(jobId)` so the in-flight POST
 * can bail at the next chunk boundary.
 *
 * Auth: `fastify.authenticate` is applied via `addHook('onRequest')` — the
 * bulk routes already require auth, so the SSE observer must as well. Cross-
 * user observation of someone else's job is intentionally left open at the
 * route layer (jobIds are unguessable UUIDs); we do NOT scope by `userId`
 * because future async features (e.g. an admin watching a long sync) need
 * cross-user visibility. The unguessability of the jobId is the access
 * control.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { logger } from '../../core/utils/logger.js';
import {
  streamBulkProgress,
  cancelBulkJob,
} from '../../core/services/bulk-page-progress.js';

const JobIdParamSchema = z.object({ jobId: z.string().uuid() });

export async function pagesBulkProgressRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', fastify.authenticate);

  fastify.get('/pages/bulk/:jobId/progress', async (request, reply) => {
    const { jobId } = JobIdParamSchema.parse(request.params);

    const controller = new AbortController();
    let terminal = false;
    const onClose = (): void => {
      if (terminal || controller.signal.aborted) return;
      controller.abort();
      // Fire-and-forget: surface cancellation to the in-flight POST. We do
      // NOT await this — the SSE socket is already gone.
      cancelBulkJob(jobId).catch((err) => {
        logger.debug({ err, jobId }, 'pages-bulk-progress: cancel-on-disconnect failed');
      });
    };
    reply.hijack();
    reply.raw.once('close', onClose);
    if (reply.raw.destroyed) onClose();
    // Shutdown ends this observer as a server-ended stream (#2134): mark it
    // terminal BEFORE aborting so the close listener cannot cancel a job that
    // runs in another request, possibly on another process (#2020). A closing
    // registry runs this synchronously, before the stream starts.
    const unregisterShutdown = fastify.shutdownStreams.register(() => {
      terminal = true;
      controller.abort();
    });

    try {
      // A shutdown-ended stream still gets its headers and a clean end; a
      // client-aborted one keeps today's early return.
      if (controller.signal.aborted && !terminal) return;
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      for await (const ev of streamBulkProgress(jobId, controller.signal)) {
        if (reply.raw.destroyed) onClose();
        if (controller.signal.aborted) break;
        const eventName = ev.note === 'keepalive' ? 'keepalive' : 'progress';
        reply.raw.write(`event: ${eventName}\ndata: ${JSON.stringify(ev)}\n\n`);
        if (ev.done || ev.cancelled) {
          terminal = true; // Subscriber teardown isn't client intent.
          break;
        }
      }
    } catch (err) {
      logger.error({ err, jobId }, 'pages-bulk-progress: stream error');
      if (!controller.signal.aborted && !reply.raw.destroyed) {
        reply.raw.write(`event: error\ndata: ${JSON.stringify({ message: 'stream error' })}\n\n`);
      }
    } finally {
      unregisterShutdown();
      reply.raw.removeListener('close', onClose);
      if (!reply.raw.destroyed) reply.raw.end();
    }
  });
}
