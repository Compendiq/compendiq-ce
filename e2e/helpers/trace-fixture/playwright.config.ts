import { defineConfig } from '@playwright/test';

// Run only by `space-role.artifacts.test.ts`: a trace-enabled Playwright run of
// the temporary space-role fixture against a local fake admin API. No browser,
// no web server, no global setup, no git metadata (which would run `git` and
// may fetch from a remote on a CI runner); artifacts go to the harness's temp
// directory.
export default defineConfig({
  testDir: '.',
  testMatch: 'space-role.trace.ts',
  outputDir: process.env.TRACE_FIXTURE_OUTPUT,
  reporter: [['line']],
  workers: 1,
  retries: 0,
  timeout: 20_000,
  captureGitInfo: { commit: false, diff: false },
  use: { trace: 'on' },
});
