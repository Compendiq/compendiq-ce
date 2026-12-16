import { defineConfig } from 'vitest/config';

// Script tests run separately from the workspace suites. The nginx HTTP
// tests need Docker Compose and the local images listed in CONTRIBUTING.md.
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['scripts/**/*.test.ts'],
  },
});
