/**
 * BullMQ queue service — replaces setInterval-based background workers.
 *
 * Manages queue creation, worker registration, job scheduling, and graceful shutdown.
 * Feature-flagged via USE_BULLMQ env var (default: true). When disabled, falls back
 * to the legacy setInterval workers.
 *
 * BullMQ connects through ioredis, its optional peer dependency, which the backend
 * declares directly. It coexists with the node-redis client used everywhere else.
 */

import { randomUUID } from 'node:crypto';
import { Queue, Worker, type Job } from 'bullmq';
import { query } from '../db/postgres.js';
import { logger } from '../utils/logger.js';
import { getRedisConnectionOpts } from '../utils/redis-connection.js';

// ─── Feature flag ────────────────────────────────────────────────────────────

const USE_BULLMQ = process.env.USE_BULLMQ !== 'false';

export function isBullMQEnabled(): boolean {
  return USE_BULLMQ;
}

// ─── Connection ──────────────────────────────────────────────────────────────
//
// REDIS_URL parsing lives in core/utils/redis-connection.ts (shared with the
// webhook outbox poller) so TLS (`rediss://`), ACL username, and db index are
// honored consistently across every BullMQ connection (issue #742).

// ─── Queue / Worker registry ─────────────────────────────────────────────────

const queues = new Map<string, Queue>();
const workers = new Map<string, Worker>();

/** Get or create a named queue. */
function getOrCreateQueue(name: string): Queue {
  let q = queues.get(name);
  if (!q) {
    q = new Queue(name, { connection: getRedisConnectionOpts() });
    queues.set(name, q);
  }
  return q;
}

// ─── Scheduler job retention (#1756) ─────────────────────────────────────────
//
// Repeatable-scheduler jobs would otherwise stay in Redis forever (maxmemory
// policy is noeviction). Applied through the scheduler job template only, never
// `Queue.defaultJobOptions`, so on-demand `enqueueJob` options are unaffected.
// `job_history` in Postgres remains the longer record.
const SCHEDULED_REMOVE_ON_COMPLETE = { count: 100 };
const SCHEDULED_REMOVE_ON_FAIL = { count: 200 };

// ─── Job history ─────────────────────────────────────────────────────────────

async function recordJobHistory(
  queueName: string,
  jobId: string,
  jobName: string | undefined,
  status: 'completed' | 'failed',
  durationMs: number | undefined,
  errorMessage?: string,
  resultSummary?: string,
): Promise<void> {
  try {
    await query(
      `INSERT INTO job_history (queue_name, job_id, job_name, status, duration_ms, error_message, result_summary)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [queueName, jobId, jobName ?? null, status, durationMs ?? null, errorMessage ?? null, resultSummary ?? null],
    );
  } catch (err) {
    logger.error({ err, queueName, jobId }, 'Failed to record job history');
  }
}

// ─── Worker definitions ──────────────────────────────────────────────────────

interface WorkerDef {
  queueName: string;
  concurrency: number;
  /** Repeat pattern (cron or interval in ms) */
  repeatPattern?: { every: number };
  /** The processor function */
  processor: (job: Job) => Promise<string | void>;
}

const workerDefs: WorkerDef[] = [];

function registerWorkerDef(def: WorkerDef): void {
  workerDefs.push(def);
}

// ─── Start / Stop ────────────────────────────────────────────────────────────

/**
 * Initialize all BullMQ queues and workers.
 * Registers repeatable jobs and starts processing.
 */
export async function startQueueWorkers(): Promise<void> {
  // Register worker definitions in BOTH modes: the BullMQ branch wires them
  // into Workers below; the legacy branch needs them so enqueueJob()'s
  // inline-processor fallback can find something to execute (issue #741 —
  // without this, e.g. POST /api/admin/embedding/reembed silently no-oped
  // when USE_BULLMQ=false).
  registerAllWorkers();

  if (!USE_BULLMQ) {
    logger.info('BullMQ disabled (USE_BULLMQ=false), using setInterval workers');
    return startLegacyWorkers();
  }

  logger.info('Starting BullMQ queue workers...');

  // Create workers for each definition
  for (const def of workerDefs) {
    const q = getOrCreateQueue(def.queueName);

    // Create the worker
    const worker = new Worker(
      def.queueName,
      async (job: Job) => {
        const startTime = Date.now();
        try {
          const result = await def.processor(job);
          const durationMs = Date.now() - startTime;
          await recordJobHistory(
            def.queueName,
            job.id ?? 'unknown',
            job.name,
            'completed',
            durationMs,
            undefined,
            typeof result === 'string' ? result.slice(0, 500) : undefined,
          );
          return result;
        } catch (err) {
          const durationMs = Date.now() - startTime;
          const message = err instanceof Error ? err.message : 'Unknown error';
          await recordJobHistory(
            def.queueName,
            job.id ?? 'unknown',
            job.name,
            'failed',
            durationMs,
            message.slice(0, 1000),
          );
          throw err;
        }
      },
      {
        connection: getRedisConnectionOpts(),
        concurrency: def.concurrency,
      },
    );

    worker.on('error', (err) => {
      logger.error({ err, queue: def.queueName }, 'BullMQ worker error');
    });

    workers.set(def.queueName, worker);

    // Schedule repeatable job if pattern is defined
    if (def.repeatPattern) {
      await q.upsertJobScheduler(
        `${def.queueName}-scheduler`,
        { every: def.repeatPattern.every },
        {
          name: def.queueName,
          opts: {
            removeOnComplete: SCHEDULED_REMOVE_ON_COMPLETE,
            removeOnFail: SCHEDULED_REMOVE_ON_FAIL,
          },
        },
      );
      logger.info(
        { queue: def.queueName, everyMs: def.repeatPattern.every },
        'Scheduled repeatable job',
      );
    }
  }

  // Schedule additional data retention job (daily, on the maintenance queue).
  // Lives here (not in registerAllWorkers) because it opens a Redis-backed
  // queue — registerAllWorkers also runs in legacy mode and must stay pure.
  const retentionHours = 24;
  const maintenanceQueue = getOrCreateQueue('maintenance');
  await maintenanceQueue.upsertJobScheduler(
    'data-retention-scheduler',
    { every: retentionHours * 60 * 60 * 1000 },
    {
      name: 'data-retention',
      opts: {
        removeOnComplete: SCHEDULED_REMOVE_ON_COMPLETE,
        removeOnFail: SCHEDULED_REMOVE_ON_FAIL,
      },
    },
  );

  // Register analytics-aggregation queue for future EE use
  getOrCreateQueue('analytics-aggregation');

  // #1965: one startup kick so the body_text backfill does not wait for its
  // scheduler (an existing scheduler keeps its next slot across restarts).
  // Never fails startup.
  try {
    const { armBodyTextBackfill } = await import('./body-text-backfill.js');
    armBodyTextBackfill();
    await enqueueJob('body-text-backfill', {}, { jobId: 'body-text-backfill-startup' });
  } catch (err) {
    logger.warn({ err, queue: 'body-text-backfill' }, 'body_text backfill startup kick failed');
  }

  logger.info({ queues: workerDefs.map((d) => d.queueName) }, 'BullMQ workers started');
}

/**
 * Gracefully stop all BullMQ workers and close queues.
 * Waits for in-flight jobs to complete.
 */
export async function stopQueueWorkers(): Promise<void> {
  // #1965: latch the body_text backfill, terminate its parser worker and await
  // its in-flight run before workers or the pool close (both modes).
  const { stopBodyTextBackfill } = await import('./body-text-backfill.js');
  await stopBodyTextBackfill();

  if (!USE_BULLMQ) {
    return stopLegacyWorkers();
  }

  logger.info('Stopping BullMQ workers...');

  // Close workers first (waits for in-flight jobs)
  const workerClosePromises = [...workers.values()].map((w) =>
    w.close().catch((err) => logger.error({ err }, 'Error closing BullMQ worker')),
  );
  await Promise.all(workerClosePromises);
  workers.clear();

  // Close queues
  const queueClosePromises = [...queues.values()].map((q) =>
    q.close().catch((err) => logger.error({ err }, 'Error closing BullMQ queue')),
  );
  await Promise.all(queueClosePromises);
  queues.clear();

  logger.info('BullMQ workers stopped');
}

/**
 * Enqueue a one-off job onto a named queue. Returns the resolved job id.
 *
 * Idempotency model (issue #257):
 *   - When `opts.jobId` is passed and a previous job with that id is in a
 *     *terminal* state (`completed` / `failed`), we explicitly `.remove()` it
 *     before calling `queue.add()`. BullMQ's auto-removal is lazy — it only
 *     runs when the NEXT job finishes — so without this sweep the second
 *     enqueue would silently dedupe against the stale record.
 *   - When the previous job is still `waiting` / `active` / `delayed` we do
 *     NOT remove it — the duplicate `add()` is ignored by BullMQ (emitting a
 *     `duplicated` event) and the second caller observes the same jobId.
 *     That's the "collapse concurrent POSTs" semantic.
 *   - Legacy mode still honors an explicit `opts.jobId`, but it does not
 *     deduplicate matching ids: every call runs the processor. Without an
 *     explicit id, each call receives a fresh UUID-based id.
 *
 * When BullMQ is disabled (`USE_BULLMQ=false`) this runs the queue's
 * registered processor inline, fire-and-forget (legacy fallback behaviour).
 * Processor errors are logged, not propagated to the caller.
 */
export async function enqueueJob(
  queueName: string,
  data: Record<string, unknown>,
  opts?: { jobId?: string; removeOnComplete?: number; removeOnFail?: number },
): Promise<string> {
  if (!USE_BULLMQ) {
    const fakeId = opts?.jobId ?? `${queueName}-${randomUUID()}`;
    const def = workerDefs.find((d) => d.queueName === queueName);
    if (def) {
      // Fire-and-forget inline execution. We don't await so the caller
      // observes the same "enqueue returns before processing finishes"
      // contract as the BullMQ path. The .catch() is mandatory — a processor
      // rejection would otherwise be an unhandled rejection (process-fatal
      // on modern Node). Issue #741.
      def
        .processor({
          id: fakeId,
          name: queueName,
          data,
          updateProgress: async () => {},
          remove: async () => {},
        } as unknown as Job)
        .catch((err: unknown) => {
          logger.error(
            { err, queueName, jobId: fakeId },
            'Legacy inline job processor failed',
          );
        });
    } else {
      // No registered processor — surface this loudly instead of silently
      // returning a fake id for work that will never run (issue #741).
      logger.warn(
        { queueName },
        'enqueueJob: no registered worker for queue in legacy mode — job will not run',
      );
    }
    return fakeId;
  }

  const q = getOrCreateQueue(queueName);

  // Explicitly sweep terminal stale jobs — see jsdoc above.
  if (opts?.jobId) {
    const existing = await q.getJob(opts.jobId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'completed' || state === 'failed') {
        await existing.remove().catch(() => {
          /* race-tolerant: another process may have removed it first */
        });
      }
    }
  }

  const addOpts: Record<string, unknown> = {};
  if (opts?.jobId) addOpts.jobId = opts.jobId;
  if (opts?.removeOnComplete !== undefined) {
    addOpts.removeOnComplete = { count: opts.removeOnComplete };
  }
  if (opts?.removeOnFail !== undefined) {
    addOpts.removeOnFail = { count: opts.removeOnFail };
  }

  const job = await q.add(queueName, data, addOpts);
  return job.id ?? opts?.jobId ?? `${queueName}-${randomUUID()}`;
}

/**
 * Fetch a job's current status + progress. Returns null when the job is not
 * found (includes unknown queue / unknown id). Returns null when BullMQ is
 * disabled (legacy fallback has no observable job state).
 */
export async function getJobStatus(
  queueName: string,
  jobId: string,
): Promise<
  | {
      state: string;
      progress: number | object;
      returnvalue: unknown;
      failedReason?: string;
    }
  | null
> {
  if (!USE_BULLMQ) return null;
  const q = queues.get(queueName) ?? getOrCreateQueue(queueName);
  const job = await q.getJob(jobId);
  if (!job) return null;
  return {
    state: await job.getState(),
    progress: (job.progress ?? 0) as number | object,
    returnvalue: job.returnvalue,
    failedReason: job.failedReason,
  };
}

/**
 * Get metrics for all queues (for health endpoint).
 */
export async function getQueueMetrics(): Promise<
  Record<string, { waiting: number; active: number; completed: number; failed: number }>
> {
  const metrics: Record<string, { waiting: number; active: number; completed: number; failed: number }> = {};

  for (const [name, q] of queues) {
    try {
      const [waiting, active, completed, failed] = await Promise.all([
        q.getWaitingCount(),
        q.getActiveCount(),
        q.getCompletedCount(),
        q.getFailedCount(),
      ]);
      metrics[name] = { waiting, active, completed, failed };
    } catch {
      metrics[name] = { waiting: -1, active: -1, completed: -1, failed: -1 };
    }
  }

  return metrics;
}

// ─── Register all workers ────────────────────────────────────────────────────

/**
 * Populate `workerDefs`. Runs in BOTH modes (issue #741): BullMQ mode turns
 * each def into a Worker; legacy mode uses the defs for enqueueJob()'s inline
 * fallback. Must stay pure — no Queue creation / Redis access here.
 */
function registerAllWorkers(): void {
  // Re-entrancy guard: startQueueWorkers() is called once at startup today,
  // but a second call must not duplicate every def (legacy enqueueJob picks
  // the FIRST match; BullMQ mode would double-create Workers).
  workerDefs.length = 0;

  const syncInterval = parseInt(process.env.SYNC_INTERVAL_MIN ?? '15', 10);
  const qualityInterval = parseInt(process.env.QUALITY_CHECK_INTERVAL_MINUTES ?? '60', 10);
  const summaryInterval = parseInt(process.env.SUMMARY_CHECK_INTERVAL_MINUTES ?? '60', 10);
  const tokenCleanupHours = parseInt(process.env.TOKEN_CLEANUP_INTERVAL_HOURS ?? '24', 10);

  // Sync worker
  registerWorkerDef({
    queueName: 'sync',
    concurrency: 3,
    repeatPattern: { every: syncInterval * 60 * 1000 },
    processor: async () => {
      // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
      const { runScheduledSync } = await import('../../domains/confluence/services/sync-service.js');
      const result = await runScheduledSync();
      return `Synced ${result} users`;
    },
  });

  // Quality scoring
  registerWorkerDef({
    queueName: 'quality',
    concurrency: 1,
    repeatPattern: { every: qualityInterval * 60 * 1000 },
    processor: async () => {
      // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
      const { processBatch } = await import('../../domains/knowledge/services/quality-worker.js');
      const { processed, errors } = await processBatch();
      if (errors > 0) {
        throw new Error(`Quality analysis batch: ${processed} pages processed, ${errors} failed. Check page errors and the configured provider/model.`);
      }
      return `Processed ${processed} pages (including deliberate skips)`;
    },
  });

  // Summary generation
  registerWorkerDef({
    queueName: 'summary',
    concurrency: 1,
    repeatPattern: { every: summaryInterval * 60 * 1000 },
    processor: async () => {
      // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
      const { runSummaryBatch } = await import('../../domains/knowledge/services/summary-worker.js');
      const result = await runSummaryBatch();
      if (result.errors > 0) {
        throw new Error(`Summary generation batch: ${result.processed} pages processed, ${result.errors} failed. Check page errors and the configured provider/model.`);
      }
      return `Processed ${result.processed} pages (including deliberate skips)`;
    },
  });

  // Image analysis worker (ADR-027 D13, #1616): one bounded batch per sync
  // cadence — sweep, reconcile, then analyze when a vision model is assigned.
  // This repeat is the worker's ONE scheduled trigger (sync does not kick it;
  // the interval worker below stands in when BullMQ is off). The price of
  // one cadence is latency: a page a sync writes waits up to one sync
  // interval for its first reconcile — two when this repeat and the sync's
  // fire together and the sync runs for minutes past it. Concurrency 1;
  // the `worker:lock:image-analysis` lease serializes it with Run Now
  // (#1618). Per-image failures fail the job with the batch's partial counts
  // and never a provider body; a lost lease does too.
  registerWorkerDef({
    queueName: 'image-analysis',
    concurrency: 1,
    repeatPattern: { every: syncInterval * 60 * 1000 },
    processor: async () => {
      // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
      const { runImageAnalysisBatch } = await import('../../domains/llm/services/image-analysis-worker.js');
      const r = await runImageAnalysisBatch();
      // `pagesFailed` is named here because this string is the only
      // operator-readable summary of a batch (`job_history.result_summary`),
      // and a batch whose ONLY problem is a partially-unreadable page has
      // `failed = 0` — it would otherwise read as an unqualified success
      // (#1626 review r4).
      const counts = `${r.processed} analyzed, ${r.reused} reused, ${r.skipped} skipped, `
        + `${r.failed} failed (${r.terminal} terminal), ${r.reconciledPages} pages reconciled`
        + `, ${r.pagesFailed} pages failed (${r.unreadableRefs} unreadable references)`;
      if (r.reason === 'lease_lost') {
        throw new Error(`Image analysis batch stopped: the worker lease was lost. Partial counts: ${counts}.`);
      }
      if (r.failed > 0) {
        const stop = r.reason === 'provider_status' || r.reason === 'uniform_rejection'
          ? ` Stopped early (${r.reason}${r.httpStatus !== undefined ? `, HTTP ${r.httpStatus}` : ''}).`
          : '';
        throw new Error(`Image analysis batch: ${counts}.${stop} Check the image analysis card and the assigned vision provider.`);
      }
      return `Image analysis batch: ${counts}${r.reason ? ` (${r.reason})` : ''}`;
    },
  });

  // Maintenance: token cleanup
  registerWorkerDef({
    queueName: 'maintenance',
    concurrency: 1,
    repeatPattern: { every: tokenCleanupHours * 60 * 60 * 1000 },
    processor: async (job: Job) => {
      // Maintenance queue handles multiple job types
      if (job.name === 'token-cleanup' || job.name === 'maintenance') {
        const { cleanupExpiredTokens } = await import('../plugins/auth.js');
        const deleted = await cleanupExpiredTokens();
        return `Cleaned ${deleted} expired tokens`;
      }
      if (job.name === 'data-retention') {
        const { runRetentionCleanup } = await import('./data-retention-service.js');
        const results = await runRetentionCleanup();
        return JSON.stringify(results);
      }
      // Default: run both
      const { cleanupExpiredTokens } = await import('../plugins/auth.js');
      const { runRetentionCleanup } = await import('./data-retention-service.js');
      const deleted = await cleanupExpiredTokens();
      const retentionResults = await runRetentionCleanup();
      return `Tokens: ${deleted}, Retention: ${JSON.stringify(retentionResults)}`;
    },
  });

  // Re-embed-all worker (issue #257) — NO repeatPattern: triggered on-demand
  // by `enqueueReembedAll` via `POST /api/admin/embedding/reembed`.
  // Concurrency 1 so a global re-embed is a true exclusive operation.
  registerWorkerDef({
    queueName: 'reembed-all',
    concurrency: 1,
    processor: async (job: Job) => {
      // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
      const { runReembedAllJob } = await import('../../domains/llm/services/embedding-service.js');
      return runReembedAllJob(job);
    },
  });

  // Shadow-migration backfill worker (#1116) — on-demand, enqueued by
  // `startShadowMigration`. Concurrency 1: one shadow backfill at a time.
  registerWorkerDef({
    queueName: 'shadow-reembed',
    concurrency: 1,
    processor: async (job: Job) => {
      // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
      const { runShadowBackfillJob } = await import('../../domains/llm/services/shadow-migration-service.js');
      const result = await runShadowBackfillJob(job);
      return typeof result === 'string' ? result : `Backfilled ${result.processed} pages (${result.failed} failed)`;
    },
  });

  // Encrypted S3 backup (#1420). Repeat polls "is it due"; on-demand jobs
  // pass `force: true` and skip the schedule check. Concurrency 1.
  registerWorkerDef({
    queueName: 'backup',
    concurrency: 1,
    repeatPattern: { every: 15 * 60 * 1000 },
    processor: async (job: Job) => {
      const { processBackupJob, runForcedBackup } = await import('./backup-worker.js');
      const data = job.data as { force?: boolean; triggeredBy?: string | null };
      if (data.force === true) {
        return runForcedBackup(data.triggeredBy ?? null, job.id ?? null);
      }
      return processBackupJob(job.id ?? null);
    },
  });

  // body_text backfill (#1965): hourly; a tick on a completed state with
  // nothing due is one settings read. Concurrency 1; the state row's lease
  // keeps replicas from running it twice.
  registerWorkerDef({
    queueName: 'body-text-backfill',
    concurrency: 1,
    repeatPattern: { every: 60 * 60 * 1000 },
    processor: async (job: Job) => {
      const { processBodyTextBackfillJob } = await import('./body-text-backfill.js');
      return processBodyTextBackfillJob(job.data);
    },
  });
}

// ─── Legacy setInterval fallback ─────────────────────────────────────────────

async function startLegacyWorkers(): Promise<void> {
  // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
  const { startSyncWorker } = await import('../../domains/confluence/services/sync-service.js');
  // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
  const { startQualityWorker, triggerQualityBatch } = await import('../../domains/knowledge/services/quality-worker.js');
  // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
  const { startSummaryWorker, triggerSummaryBatch } = await import('../../domains/knowledge/services/summary-worker.js');
  const { startTokenCleanupWorker } = await import('./token-cleanup-service.js');
  const { startRetentionWorker } = await import('./data-retention-service.js');
  const { startBackupLegacyWorker } = await import('./backup-worker.js');
  const { startBodyTextBackfillWorker } = await import('./body-text-backfill.js');
  // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
  const { startImageAnalysisWorker } = await import('../../domains/llm/services/image-analysis-worker.js');

  const syncInterval = parseInt(process.env.SYNC_INTERVAL_MIN ?? '15', 10);
  const summaryInterval = parseInt(
    process.env.SUMMARY_CHECK_INTERVAL_MINUTES ?? '60',
    10,
  );

  startSyncWorker(syncInterval);
  startQualityWorker();
  startSummaryWorker(summaryInterval);
  startTokenCleanupWorker();
  startRetentionWorker();
  startBackupLegacyWorker();
  startBodyTextBackfillWorker();
  startImageAnalysisWorker(syncInterval);

  // Initial batches after 30s delay. The .catch() prevents a batch failure
  // from becoming an unhandled rejection inside the timer callback (#741).
  setTimeout(() => {
    (async () => {
      await triggerQualityBatch();
      await triggerSummaryBatch();
    })().catch((err: unknown) => {
      logger.error({ err }, 'Legacy initial batch trigger failed');
    });
  }, 30_000);
}

async function stopLegacyWorkers(): Promise<void> {
  // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
  const { stopSyncWorker } = await import('../../domains/confluence/services/sync-service.js');
  // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
  const { stopQualityWorker } = await import('../../domains/knowledge/services/quality-worker.js');
  // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
  const { stopSummaryWorker } = await import('../../domains/knowledge/services/summary-worker.js');
  const { stopTokenCleanupWorker } = await import('./token-cleanup-service.js');
  const { stopRetentionWorker } = await import('./data-retention-service.js');
  const { stopBackupLegacyWorker } = await import('./backup-worker.js');
  const { stopBodyTextBackfillWorker } = await import('./body-text-backfill.js');
  // eslint-disable-next-line boundaries/dependencies -- orchestrator needs cross-domain access
  const { stopImageAnalysisWorker } = await import('../../domains/llm/services/image-analysis-worker.js');

  stopSyncWorker();
  stopQualityWorker();
  stopSummaryWorker();
  stopTokenCleanupWorker();
  stopRetentionWorker();
  stopBackupLegacyWorker();
  stopBodyTextBackfillWorker();
  stopImageAnalysisWorker();
}
