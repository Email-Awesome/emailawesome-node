import { defineConfig } from 'vitest/config';

/** Smoke suite (`npm run smoke`). Not part of `npm test`; needs real credentials. */
export default defineConfig({
  test: {
    include: ['test/smoke/**/*.smoke.ts'],
    globalSetup: ['test/smoke/env-check.ts'],
    testTimeout: 60_000,
  },
});
