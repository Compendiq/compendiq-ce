/**
 * Per-app registry of response streams that no request owns (#2134).
 *
 * Fastify's `close()` waits for every open response. Observer streams (the
 * presence SSE, the bulk-progress SSE) have no bound of their own: they end
 * only when the client disconnects, so one open browser tab held
 * `app.close()` until the shutdown deadline fired and the process exited 1
 * before the pool and telemetry steps ran.
 *
 * `buildApp()` decorates the instance with one registry and ends it from a
 * `preClose` hook. Request-owned streams (LLM SSE, embedding runs, backup
 * download) never register: ADR-024 requires them to drain, not be cut.
 *
 * State is per registry, never module-level: a second app built in the same
 * process owns its own streams.
 */
import { logger } from '../utils/logger.js';

export interface ShutdownStreamRegistry {
  /**
   * Registers a closer that ends one stream. Returns the function that
   * removes it again.
   *
   * On a registry that is already closing the closer runs synchronously,
   * before `register` returns, and the returned function is a no-op. A closer
   * must therefore be safe to run before the caller has stored the returned
   * unregister function, and must tolerate being called again later.
   */
  register(end: () => void): () => void;
  /** Marks the registry closing and runs each registered closer once. */
  endAll(): void;
}

declare module 'fastify' {
  interface FastifyInstance {
    shutdownStreams: ShutdownStreamRegistry;
  }
}

const noop = (): void => {};

export function createShutdownStreamRegistry(): ShutdownStreamRegistry {
  const closers = new Set<() => void>();
  let closing = false;

  const run = (end: () => void): void => {
    try {
      end();
    } catch (err) {
      logger.warn({ err }, 'shutdown-streams: a stream closer threw');
    }
  };

  return {
    register(end) {
      if (closing) {
        run(end);
        return noop;
      }
      // Wrap so registering the same function twice yields two entries.
      const entry = (): void => end();
      closers.add(entry);
      return () => {
        closers.delete(entry);
      };
    },
    endAll() {
      closing = true;
      // Snapshot and clear first: a closer's own unregister must not mutate
      // the collection being walked, and a second `endAll` must not re-run.
      const pending = [...closers];
      closers.clear();
      for (const entry of pending) run(entry);
    },
  };
}
