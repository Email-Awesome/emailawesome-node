import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts', 'test/contract/**/*.test.ts', 'test/docs/**/*.test.ts'],
    // Builds the package with tsup: run it with `npm run test:packaging`.
    exclude: [...configDefaults.exclude, 'test/unit/packaging.test.ts'],
    globalSetup: ['test/contract/harness.ts'],
  },
});
