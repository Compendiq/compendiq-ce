/**
 * Redis-backed progress + cancel state for long-running bulk page operations
 * (Compendiq/compendiq-ee#117).
 *
 * Two routes share state via this module:
 *   - POST /api/pages/bulk/<action>?jobId=...   runs the operation in chunks,
 *     publishes progress after each chunk, checks the cancel flag between
 *     chunks.
 *   - GET  /api/pages/bulk/:jobId/progress      SSE stream that consumes the
 *     same state and sets the cancel flag when the client disconnects.
 *
 * Why Redis: bulk operations span seconds to minutes. The POST and SSE
 * connections are two independent HTTP requests possibly hitting different
 * Node processes behind a load balancer. Redis is the only state store
 * that's already shared across the cluster.
 *
 * When Redis is unavailable (test mode, Redis outage) the module degrades to
 * an in-process Map. Single-process correctness is preserved; multi-process
 * progress observation is not.
 */
import type { RedisClientType } from 'redis';
import { randomUUID } from 'node:crypto';
import { prefixedRedisChannel } from '../utils/prefixed-redis-channel.js';
import { getRedisClient } from './redis-cache.js';
import { logger } from '../utils/logger.js';

/**
 * TTL on every progress key. Long enough for the longest realistic bulk op
 * to complete and the SSE client to consume the final `done` event;
 * short enough that abandoned jobs are reaped automatically.
 */
const PROGRESS_TTL_SEC = 60 * 30; // 30 minutes

/**
 * Channel prefix for pub/sub-style progress events. Every publish runs one
 * atomic Lua script: INCR the per-job sequence, LPUSH the event (with that
 * `seq` stamped in) onto a bounded list, PUBLISH it. The list is the durable
 * record (so a slow SSE subscriber catches up); the pub/sub is the kick; the
 * `seq` is the cursor that lets the SSE generator reconcile the two without
 * losing, duplicating or reordering events (#1785).
 */
const PROGRESS_CHANNEL_PREFIX = prefixedRedisChannel('bulk-page-progress:channel:');
const PROGRESS_LIST_PREFIX = 'bulk-page-progress:list:';
const PROGRESS_SEQ_PREFIX = 'bulk-page-progress:seq:';
const PROGRESS_CANCEL_PREFIX = 'bulk-page-progress:cancel:';
const PROGRESS_META_PREFIX = 'bulk-page-progress:meta:';
const PROGRESS_LIST_MAX = 1000;

/**
 * Atomic publish. ARGV[1] is the JSON object without `seq`; the script
 * splices `"seq":<n>` in before the closing brace so the stored and
 * published payloads are byte-identical and carry the counter value that
 * ordered them. Atomicity guarantees list order == publish order == seq.
 */
const PUSH_EVENT_SCRIPT = `
local seq = redis.call('INCR', KEYS[2])
local payload = string.sub(ARGV[1], 1, -2) .. ',"seq":' .. seq .. '}'
redis.call('LPUSH', KEYS[1], payload)
redis.call('LTRIM', KEYS[1], 0, tonumber(ARGV[3]))
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[4]))
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[4]))
redis.call('PUBLISH', ARGV[2], payload)
return seq
`;

export interface BulkProgressEvent {
  jobId: string;
  /**
   * Monotonic per-job position, assigned at publish. Strictly increasing in
   * list order. Absent only on events written by a pre-#1785 pod during a
   * rolling upgrade; `streamBulkProgress` dedupes those by content.
   */
  seq?: number;
  total: number;
  completed: number;
  failed: number;
  done: boolean;
  cancelled: boolean;
  /** Optional human-readable note (e.g. last error). */
  note?: string;
}

/** Event as handed to the publish path; `seq` is assigned there. */
type UnsequencedEvent = Omit<BulkProgressEvent, 'seq'>;

interface InMemoryJob {
  meta: { total: number; userId: string; action: string };
  events: BulkProgressEvent[];
  cancelled: boolean;
  done: boolean;
  /** Resolvers waiting on the next event — wakes the in-memory async generator. */
  waiters: Array<() => void>;
}

const memoryJobs = new Map<string, InMemoryJob>();

function channelKey(jobId: string): string {
  return `${PROGRESS_CHANNEL_PREFIX}${jobId}`;
}
function listKey(jobId: string): string {
  return `${PROGRESS_LIST_PREFIX}${jobId}`;
}
function seqKey(jobId: string): string {
  return `${PROGRESS_SEQ_PREFIX}${jobId}`;
}
function cancelKey(jobId: string): string {
  return `${PROGRESS_CANCEL_PREFIX}${jobId}`;
}
function metaKey(jobId: string): string {
  return `${PROGRESS_META_PREFIX}${jobId}`;
}

/** Generate a fresh job id. Callers MAY supply their own (e.g. correlation id). */
export function newJobId(): string {
  return randomUUID();
}

/**
 * Initialize progress state for a new bulk job. Idempotent: re-initialisation
 * with the same jobId is a no-op (the SSE client may have created the meta
 * record by hitting the GET route slightly before the POST starts).
 */
export async function startBulkJob(
  jobId: string,
  total: number,
  userId: string,
  action: string,
): Promise<void> {
  const redis = getRedisClient();
  const meta = JSON.stringify({ total, userId, action, startedAt: Date.now() });

  if (redis) {
    try {
      await redis.set(metaKey(jobId), meta, { NX: true, EX: PROGRESS_TTL_SEC });
      // Pre-warm the cancel key so EXISTS-style checks always have a definitive
      // answer; "0" means "not cancelled". TTL keeps it from leaking.
      await redis.set(cancelKey(jobId), '0', { NX: true, EX: PROGRESS_TTL_SEC });
      await pushEvent(redis, jobId, {
        jobId, total, completed: 0, failed: 0, done: false, cancelled: false,
      });
      return;
    } catch (err) {
      logger.warn({ err, jobId }, 'bulk-progress: redis init failed, falling back to memory');
    }
  }

  if (!memoryJobs.has(jobId)) {
    memoryJobs.set(jobId, {
      meta: { total, userId, action },
      events: [{ jobId, seq: 1, total, completed: 0, failed: 0, done: false, cancelled: false }],
      cancelled: false,
      done: false,
      waiters: [],
    });
  }
}

/**
 * Publish a progress tick. Called by the chunked runner after each chunk.
 * Safe to call from many concurrent runners as long as each owns its own
 * jobId.
 */
export async function publishProgress(
  jobId: string,
  partial: Partial<Omit<UnsequencedEvent, 'jobId'>>,
): Promise<void> {
  const redis = getRedisClient();

  if (redis) {
    try {
      const last = await getLatestEvent(redis, jobId);
      const next: UnsequencedEvent = {
        jobId,
        total: partial.total ?? last?.total ?? 0,
        completed: partial.completed ?? last?.completed ?? 0,
        failed: partial.failed ?? last?.failed ?? 0,
        done: partial.done ?? last?.done ?? false,
        cancelled: partial.cancelled ?? last?.cancelled ?? false,
        note: partial.note ?? last?.note,
      };
      await pushEvent(redis, jobId, next);
      return;
    } catch (err) {
      logger.warn({ err, jobId }, 'bulk-progress: redis publish failed, falling back to memory');
    }
  }

  const job = memoryJobs.get(jobId);
  if (!job) return;
  const last = job.events[job.events.length - 1];
  const next: BulkProgressEvent = {
    jobId,
    seq: job.events.length + 1,
    total: partial.total ?? last?.total ?? 0,
    completed: partial.completed ?? last?.completed ?? 0,
    failed: partial.failed ?? last?.failed ?? 0,
    done: partial.done ?? last?.done ?? false,
    cancelled: partial.cancelled ?? last?.cancelled ?? false,
    note: partial.note ?? last?.note,
  };
  job.events.push(next);
  if (next.done) job.done = true;
  if (next.cancelled) job.cancelled = true;
  for (const w of job.waiters.splice(0)) w();
}

/**
 * Mark the job as cancelled. Called by the SSE route when the client
 * disconnects. The chunked runner checks `isCancelled()` between chunks;
 * a true result causes the loop to bail with the partial-success counts
 * gathered so far.
 *
 * Idempotent: calling on an already-cancelled or already-done job is a no-op
 * for the runner but still publishes a final event so the SSE generator
 * exits cleanly.
 */
export async function cancelBulkJob(jobId: string): Promise<void> {
  const redis = getRedisClient();

  if (redis) {
    try {
      await redis.set(cancelKey(jobId), '1', { EX: PROGRESS_TTL_SEC });
      const last = await getLatestEvent(redis, jobId);
      await pushEvent(redis, jobId, {
        jobId,
        total: last?.total ?? 0,
        completed: last?.completed ?? 0,
        failed: last?.failed ?? 0,
        done: last?.done ?? false,
        cancelled: true,
        note: last?.note,
      });
      return;
    } catch (err) {
      logger.warn({ err, jobId }, 'bulk-progress: redis cancel failed');
    }
  }

  const job = memoryJobs.get(jobId);
  if (!job) return;
  job.cancelled = true;
  const last = job.events[job.events.length - 1];
  job.events.push({
    jobId,
    seq: job.events.length + 1,
    total: last?.total ?? 0,
    completed: last?.completed ?? 0,
    failed: last?.failed ?? 0,
    done: last?.done ?? false,
    cancelled: true,
    note: last?.note,
  });
  for (const w of job.waiters.splice(0)) w();
}

/**
 * Probe the cancel flag. Cheap — single GET. The chunked runner calls this
 * between every chunk so cancel-latency is bounded by chunk-size, not row
 * count.
 */
export async function isBulkJobCancelled(jobId: string): Promise<boolean> {
  const redis = getRedisClient();
  if (redis) {
    try {
      const v = await redis.get(cancelKey(jobId));
      return v === '1';
    } catch (err) {
      logger.debug({ err, jobId }, 'bulk-progress: redis cancel-probe failed, defaulting to false');
      return memoryJobs.get(jobId)?.cancelled ?? false;
    }
  }
  return memoryJobs.get(jobId)?.cancelled ?? false;
}

/**
 * Async generator backing the SSE route. Yields every published event for
 * the job, then yields once more on `done` or `cancelled` and returns.
 *
 * `signal` is the SSE route's AbortController — when the client disconnects,
 * the route aborts and the generator exits early without setting the cancel
 * flag. The route is responsible for separately calling `cancelBulkJob`.
 *
 * Includes a 15s keepalive heartbeat: when no event arrives within the
 * window, the generator yields a synthetic event with the last known counts
 * and `note: 'keepalive'`. Reverse proxies that buffer SSE will see the
 * write and not idle-disconnect.
 */
export async function* streamBulkProgress(
  jobId: string,
  signal: AbortSignal,
): AsyncGenerator<BulkProgressEvent> {
  if (signal.aborted) return;
  const redis = getRedisClient();
  const KEEPALIVE_MS = 15_000;

  if (redis) {
    // Subscribe BEFORE reading the durable list so nothing published between
    // the two can fall through the gap (#1785). Live deliveries buffer in
    // `queue` while history is replayed; `lastSeq` is the cursor that drops
    // anything already replayed. The publish script makes list order,
    // publish order and `seq` identical, so a `seq <= lastSeq` check is
    // sufficient for both de-duplication and ordering.
    //
    // We use a duplicate connection because pub/sub mode disables normal
    // commands on a redis-client v4+ instance.
    // Scope even the TCP handshake to this observer, never the shared client.
    const socket = { ...redis.options?.socket, signal, reconnectStrategy: false as const };
    const sub = redis.duplicate({ socket });

    let lastEvent: BulkProgressEvent | null = null;
    let lastSeq = 0;
    /** Replayed pre-#1785 (seq-less) entries, as stored JSON, awaiting their live copy. */
    const legacyReplayed: string[] = [];
    const queue: BulkProgressEvent[] = [];
    let resolveWaiter: (() => void) | null = null;
    // Pub/sub does not replay messages lost on reconnect. Once subscribed,
    // only a fresh GET can safely resume from the durable list.
    let subscribed = false;
    let gap: Error | undefined;
    let interruptReplay: (() => void) | undefined;

    const wake = (): void => {
      const r = resolveWaiter;
      resolveWaiter = null;
      r?.();
    };

    const onMessage = (msg: string): void => {
      try {
        queue.push(JSON.parse(msg) as BulkProgressEvent);
      } catch {
        // Drop malformed events.
        return;
      }
      wake();
    };

    const stopSubscriber = (): void => {
      subscribed = false; // Our own destroy emits 'end'; it isn't a gap.
      if (sub.isOpen) sub.destroy();
      interruptReplay?.();
      wake();
    };
    const onGap = (cause?: Error): void => {
      if (!subscribed || signal.aborted) return;
      gap = new Error('Bulk progress subscription interrupted', { cause });
      stopSubscriber();
    };
    sub.on('error', (err) => {
      if (subscribed) onGap(err);
      else if (!signal.aborted) logger.debug({ err, jobId }, 'bulk-progress: subscriber connection error');
    });
    sub.on('reconnecting', onGap);
    sub.on('end', onGap);
    signal.addEventListener('abort', stopSubscriber, { once: true });

    try {
      await sub.connect();
      if (signal.aborted) return;
      await sub.subscribe(channelKey(jobId), onMessage);
      if (signal.aborted) return;
      subscribed = true;

      // Replay history — the SSE client may connect after the POST has
      // already completed several chunks.
      const interrupted = new Promise<void>((resolve) => { interruptReplay = resolve; });
      const history = await Promise.race([readEventList(redis, jobId), interrupted]);
      interruptReplay = undefined;
      for (const ev of history ?? []) {
        if (signal.aborted) return;
        if (gap) throw gap;
        lastEvent = ev;
        if (ev.seq === undefined) legacyReplayed.push(JSON.stringify(ev));
        else lastSeq = ev.seq;
        yield ev;
        if (ev.done || ev.cancelled) return;
      }

      while (!signal.aborted) {
        if (gap) throw gap;
        const ev = queue.shift();
        if (ev !== undefined) {
          if (ev.seq === undefined) {
            // Legacy (seq-less) live copy. A pre-#1785 pod LPUSHes and
            // PUBLISHes the same payload, so a live copy of a replayed entry
            // is byte-identical to it. Drop it iff it matches a replayed
            // legacy entry not yet claimed by a live copy; otherwise it was
            // published after LRANGE and must be yielded. No-loss: a false
            // match requires identical content, i.e. a state the consumer
            // already holds (terminal flags are sticky, so a matched
            // terminal event already ended the stream).
            const idx = legacyReplayed.indexOf(JSON.stringify(ev));
            if (idx !== -1) {
              legacyReplayed.splice(idx, 1);
              continue;
            }
          } else {
            if (ev.seq <= lastSeq) continue; // already replayed from history
            lastSeq = ev.seq;
          }
          lastEvent = ev;
          yield ev;
          if (ev.done || ev.cancelled) return;
          continue;
        }

        // Wait for the next event OR the keepalive deadline OR abort.
        await new Promise<void>((resolve) => {
          const timeout = setTimeout(wake, KEEPALIVE_MS);
          resolveWaiter = () => {
            clearTimeout(timeout);
            resolve();
          };
        });

        if (signal.aborted) return;
        if (gap) throw gap;
        if (queue.length > 0) continue;

        // Keepalive tick — yield the last known event with a marker note.
        if (lastEvent) {
          yield { ...lastEvent, note: 'keepalive' };
        }
      }
    } catch (err) {
      if (!signal.aborted) throw err;
    } finally {
      signal.removeEventListener('abort', stopSubscriber);
      stopSubscriber();
    }
    return;
  }

  // In-memory mode (tests, redis outage)
  const job = memoryJobs.get(jobId);
  if (!job) return;

  let i = 0;
  const onAbort = (): void => {
    for (const w of job.waiters.splice(0)) w();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (!signal.aborted) {
      while (!signal.aborted && i < job.events.length) {
        const ev = job.events[i++]!;
        yield ev;
        if (ev.done || ev.cancelled) return;
      }
      if (signal.aborted) break;

      // Wait for the next event or keepalive timeout.
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, KEEPALIVE_MS);
        job.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });

      if (signal.aborted) break;
      if (i >= job.events.length && job.events.length > 0) {
        yield { ...job.events[job.events.length - 1]!, note: 'keepalive' };
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

// ── internal redis helpers ────────────────────────────────────────────────

async function pushEvent(
  redis: RedisClientType,
  jobId: string,
  ev: UnsequencedEvent,
): Promise<void> {
  // One atomic script: assign seq, LPUSH + LTRIM the bounded durable list,
  // refresh TTLs, PUBLISH. Failure is logged, not thrown — a missed tick
  // must not fail the bulk operation itself.
  try {
    await redis.eval(PUSH_EVENT_SCRIPT, {
      keys: [listKey(jobId), seqKey(jobId)],
      arguments: [
        JSON.stringify(ev),
        channelKey(jobId),
        String(PROGRESS_LIST_MAX - 1),
        String(PROGRESS_TTL_SEC),
      ],
    });
  } catch (err) {
    logger.debug({ err, jobId }, 'bulk-progress: pushEvent failed');
  }
}

async function readEventList(
  redis: RedisClientType,
  jobId: string,
): Promise<BulkProgressEvent[]> {
  try {
    const raw = await redis.lRange(listKey(jobId), 0, -1);
    // List is LPUSH'd, so reverse for chronological order.
    return raw
      .slice()
      .reverse()
      .map((s) => {
        try {
          return JSON.parse(s) as BulkProgressEvent;
        } catch {
          return null;
        }
      })
      .filter((e): e is BulkProgressEvent => e !== null);
  } catch {
    return [];
  }
}

async function getLatestEvent(
  redis: RedisClientType,
  jobId: string,
): Promise<BulkProgressEvent | null> {
  try {
    const raw = await redis.lIndex(listKey(jobId), 0);
    if (!raw) return null;
    return JSON.parse(raw) as BulkProgressEvent;
  } catch {
    return null;
  }
}

/**
 * Chunked runner used by every bulk route. Splits `items` into chunks of
 * `chunkSize`, runs `worker` on each, publishes a progress tick between
 * chunks, and aborts as soon as `isBulkJobCancelled` returns true.
 *
 * The worker is responsible for its own concurrency inside the chunk
 * (existing routes use `pLimit(5)` against external services). Returns
 * aggregate counts plus the cancelled flag so the route can decide what to
 * report in the response body.
 *
 * `jobId` may be `null` — in that case we still chunk for memory pressure
 * but skip the publish/cancel checks. This keeps the runner usable for
 * callers that don't need progress streaming (e.g. legacy clients calling
 * the existing bulk routes without a jobId).
 */
export async function runBulkInChunks<T>(
  items: T[],
  chunkSize: number,
  jobId: string | null,
  worker: (chunk: T[]) => Promise<{ succeeded: number; failed: number; errors: string[] }>,
): Promise<{ succeeded: number; failed: number; errors: string[]; cancelled: boolean }> {
  let succeeded = 0;
  let failed = 0;
  const errors: string[] = [];
  let cancelled = false;

  for (let i = 0; i < items.length; i += chunkSize) {
    if (jobId && (await isBulkJobCancelled(jobId))) {
      cancelled = true;
      break;
    }
    const chunk = items.slice(i, i + chunkSize);
    const result = await worker(chunk);
    succeeded += result.succeeded;
    failed += result.failed;
    if (result.errors.length > 0) errors.push(...result.errors);

    if (jobId) {
      await publishProgress(jobId, { completed: succeeded + failed, failed });
    }
  }

  if (jobId) {
    await publishProgress(jobId, {
      completed: succeeded + failed,
      failed,
      done: !cancelled,
      cancelled,
    });
  }

  return { succeeded, failed, errors, cancelled };
}

// Test-only: clear in-memory job state.
export function _resetMemoryJobsForTests(): void {
  memoryJobs.clear();
}
