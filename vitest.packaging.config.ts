import { defineConfig } from 'vitest/config';

/** Packaging test (`npm run test:packaging`): builds with tsup into a private temp directory. Not part of `npm test`. */
export default defineConfig({
  test: {
    include: ['test/unit/packaging.test.ts'],
  },
});
