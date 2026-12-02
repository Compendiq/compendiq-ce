import { afterAll, aroundEach, beforeAll } from 'vitest';
import { closePool } from './core/db/postgres.js';
import { runAsResetOwner, setupTestDb } from './test-db-helper.js';
import {
  applyWorkerIsolation,
  ensureWorkerDatabase,
  workerIdFromEnv,
} from './test-worker-isolation.js';

// Set test environment variables
process.env.JWT_SECRET = 'test-jwt-secret-that-is-at-least-32-characters-long';
process.env.PAT_ENCRYPTION_KEY = 'test-pat-encryption-key-at-least-32-chars';
process.env.OLLAMA_BASE_URL = 'http://localhost:11434';

// Production collab/health timings are wall-clock. Override them under
// Vitest so files that wait on grace/TTL/probes don't sleep 10–45s each.
// COLLAB_COMMIT_DUMP_TIMEOUT_MS deliberately keeps its production 2 s: every
// answered correlation round must meet it on a loaded runner, and a 200 ms
// override failed legitimate rounds there with `collab_state_unavailable`.
// Tests that leave a round unanswered shorten that round themselves.
process.env.COLLAB_ACTIVE_TTL_SEC ??= '4';
process.env.COLLAB_PING_INTERVAL_MS ??= '100';
process.env.COLLAB_EMPTY_ROOM_GRACE_MS ??= '200';
process.env.COLLAB_DEFERRED_RELEASE_RETRY_MS ??= '100';
process.env.LLM_HEALTH_TIMEOUT_MS ??= '50';

process.env.POSTGRES_URL =
  process.env.POSTGRES_TEST_URL ??
  'postgresql://kb_user:changeme-postgres@localhost:5433/kb_creator_test';
process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://:changeme-redis@localhost:6379';

applyWorkerIsolation();

const workerId = workerIdFromEnv();

async function bootWorkerDb(): Promise<void> {
  if (workerId <= 0) return;
  try {
    await ensureWorkerDatabase(process.env.POSTGRES_URL!);
    // Files that never call setupTestDb still query Postgres (collab
    // persistence, etc.). Sequential mode hid that because an earlier
    // file had already migrated the shared database.
    await setupTestDb();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // No Postgres in this environment — DB suites skip via isDbAvailable.
    if (!/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i.test(msg)) {
      throw err;
    }
  }
}

await bootWorkerDb();

beforeAll(async () => {
  await bootWorkerDb();
});

afterAll(async () => {
  await closePool();
});

// #2056: each test, its hooks included, owns the truncateAllTables() calls it
// starts. A reset that Vitest abandons mid-way (timeout) does not return
// normally, so the abandoned caller does not go on to seed fixtures. Only that
// reset is checked (see truncateAllTables): resets that begin after the abort,
// including every reset of a retried attempt (same, already aborted signal),
// run exactly as before — the fence does not block runner-owned cleanup.
aroundEach(async (runTest, { signal }) => {
  await runAsResetOwner(signal, runTest);
});
