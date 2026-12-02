import { defineConfig } from 'vitest/config';
import { MAX_TEST_WORKERS } from './src/test-worker-isolation.js';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    setupFiles: ['src/test-setup.ts'],
    testTimeout: 30_000,
    // #2056: hooks get the budget test bodies already have. A setup hook that
    // only waits on a stalled server must not be abandoned at Vitest's 10 s
    // default while the body it prepares could have waited 30 s. No assertion
    // was removed: the hooks that contain `expect` (30 of the ~1,600 on this
    // default budget) still assert. The cost: every hook on the default
    // budget, not only database setup, may now take up to 30 s and still pass,
    // and a genuinely blocked hook fails after 30 s instead of 10 s. Hooks with
    // an explicit timeout keep it.
    hookTimeout: 30_000,
    // Per-worker Postgres (kb_creator_test_wN) + Redis logical DB (/N) +
    // prefixed pub/sub channels. Redis pub/sub is not scoped to logical DBs,
    // which is why the prefix exists. Cap workers at MAX_TEST_WORKERS so a
    // 16-core laptop cannot walk off Redis's 16-DB budget.
    fileParallelism: true,
    maxWorkers: MAX_TEST_WORKERS,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'text-summary', 'lcov', 'json-summary'],
      reportsDirectory: './coverage',
      reportOnFailure: true,
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'src/test-setup.ts',
        'src/test-db-helper.ts',
        'src/test-redis-helper.ts',
        'src/test-worker-isolation.ts',
        'src/core/db/migrations/**',
      ],
      // Phase 0 coverage gates. Aggregate-wide floors, not per-file. The
      // roadmap specifies "≥ 70% on routes" — baseline measured 2026-04-10
      // shows routes at 84.11% and overall at 79.05% lines, so the floor
      // holds comfortably. Tighten to per-file thresholds or lift to 75%+
      // in a follow-up once outlier routes (llm-admin, llm-embeddings,
      // knowledge-admin, llm-ask) get backfilled.
      thresholds: {
        lines: 70,
        functions: 70,
        branches: 60,
        statements: 70,
      },
    },
  },
});
