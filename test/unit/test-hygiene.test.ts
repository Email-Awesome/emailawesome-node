/**
 * the packaging test builds with tsup (slow, needs a toolchain), so it is a separate `npm run test:packaging`
 * excluded from the default run, builds in a mkdtemp directory under the OS temp dir (honours $TMPDIR, no fixed
 * shared path) and is called by CI.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

describe('packaging test wiring', () => {
  const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;

  it('has a separate test:packaging script that runs only the packaging test', () => {
    expect(scripts['test:packaging']).toMatch(/vitest run/);
    expect(scripts['test:packaging']).toMatch(/packaging/);
  });

  it('is excluded from the default run', () => {
    expect(read('vitest.config.ts')).toMatch(/exclude:[^\]]*packaging\.test\.ts/s);
  });

  it('has its own config that includes it', () => {
    expect(read('vitest.packaging.config.ts')).toMatch(/test\/unit\/packaging\.test\.ts/);
  });

  it('builds in a mkdtemp directory, not a fixed path', () => {
    const src = read('test/unit/packaging.test.ts');
    expect(src).toMatch(/mkdtempSync\(join\(tmpdir\(\)/);
    expect(src).not.toMatch(/'ea-[a-z-]*build'/);
  });

  it('is called by CI', () => {
    expect(read('.github/workflows/ci.yml')).toMatch(/run: npm run test:packaging/);
  });
});
