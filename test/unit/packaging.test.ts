import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Run with `npm run test:packaging` (excluded from `npm test`: it runs a full tsup build).
// build-output checks. The package ships ESM + CJS (package.json exports), so the
// dual-package instanceof hazard applies. Built into a private directory; dist/ is untouched.

const ROOT = process.cwd();
let OUT = '';

function read(name: string): string {
  return readFileSync(join(OUT, name), 'utf8');
}

beforeAll(() => {
  OUT = mkdtempSync(join(tmpdir(), 'ea-packaging-')); // private, unique, under $TMPDIR
  execFileSync('npx', ['tsup', '--out-dir', OUT], { cwd: ROOT, stdio: 'pipe' });
  writeFileSync(join(OUT, 'package.json'), '{"type":"module"}');
}, 180_000);

afterAll(() => {
  if (OUT !== '') rmSync(OUT, { recursive: true, force: true });
});

describe('built output', () => {
  it('emits both ESM and CJS bundles plus declarations', () => {
    const files = readdirSync(OUT);
    expect(files).toEqual(
      expect.arrayContaining(['index.js', 'index.cjs', 'index.d.ts', 'index.d.cts']),
    );
  });

  it('does not bundle the whole package.json (version only)', () => {
    for (const f of ['index.js', 'index.cjs']) {
      const code = read(f);
      expect(code, f).not.toContain('devDependencies');
      expect(code, f).not.toContain('"scripts"');
      expect(code, f).not.toContain('prepack');
      expect(code, f).toContain(
        JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version,
      );
    }
  });

  it('src/version.ts does not import package.json', () => {
    expect(readFileSync(join(ROOT, 'src/version.ts'), 'utf8')).not.toMatch(/package\.json/);
  });

  it('public declarations do not reference node:util', () => {
    for (const f of ['index.d.ts', 'index.d.cts']) {
      expect(read(f), f).not.toContain('node:util');
    }
  });
});

describe('dual ESM/CJS instanceof safety', () => {
  async function load() {
    const cjs = createRequire(join(OUT, 'x.cjs'))(join(OUT, 'index.cjs'));
    const esm = await import(pathToFileURL(join(OUT, 'index.js')).href);
    return { cjs, esm };
  }

  it('the two bundles are distinct module instances', async () => {
    const { cjs, esm } = await load();
    expect(cjs.ConfigurationError).not.toBe(esm.ConfigurationError);
  });

  it('a CJS-created error is instanceof the ESM class, and vice versa', async () => {
    const { cjs, esm } = await load();
    const fromCjs = new cjs.ConfigurationError('x');
    const fromEsm = new esm.RateLimitedError('y', { httpStatus: 429 });
    expect(fromCjs instanceof esm.ConfigurationError).toBe(true);
    expect(fromCjs instanceof esm.EmailAwesomeError).toBe(true);
    expect(fromEsm instanceof cjs.RateLimitedError).toBe(true);
    expect(fromEsm instanceof cjs.ApiError).toBe(true);
    expect(fromEsm instanceof cjs.EmailAwesomeError).toBe(true);
  });

  it('does not make unrelated classes or values match', async () => {
    const { cjs, esm } = await load();
    const fromCjs = new cjs.ConfigurationError('x');
    expect(fromCjs instanceof esm.ApiError).toBe(false);
    expect(fromCjs instanceof esm.RateLimitedError).toBe(false);
    expect({ name: 'ConfigurationError', message: 'x' } instanceof esm.ConfigurationError).toBe(
      false,
    );
    expect(new Error('x') instanceof esm.EmailAwesomeError).toBe(false);
    expect((null as unknown as object) instanceof esm.EmailAwesomeError).toBe(false);
  });

  it('defines a static Symbol.hasInstance on the error base class', async () => {
    const { esm } = await load();
    const hasInstance = Object.getOwnPropertyDescriptor(esm.EmailAwesomeError, Symbol.hasInstance);
    expect(typeof hasInstance?.value).toBe('function');
  });
});
