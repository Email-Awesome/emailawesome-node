import { describe, expect, it } from 'vitest';
import { collectReferencedFiles, findMissingFiles } from '../../scripts/check-pack-exports.mjs';

// The release job must fail when a file referenced by package.json
// main/module/types/exports is absent from the packed tarball.

const PKG = {
  main: './dist/index.cjs',
  module: './dist/index.js',
  types: './dist/index.d.ts',
  exports: {
    '.': {
      import: { types: './dist/index.d.ts', default: './dist/index.js' },
      require: { types: './dist/index.d.cts', default: './dist/index.cjs' },
    },
    './package.json': './package.json',
  },
};

const ALL_FILES = [
  'package.json',
  'dist/index.js',
  'dist/index.cjs',
  'dist/index.d.ts',
  'dist/index.d.cts',
  'README.md',
];

describe('collectReferencedFiles', () => {
  it('walks main, module, types and nested exports, normalised and deduplicated', () => {
    expect(collectReferencedFiles(PKG).sort()).toEqual([
      'dist/index.cjs',
      'dist/index.d.cts',
      'dist/index.d.ts',
      'dist/index.js',
      'package.json',
    ]);
  });

  it('ignores null export targets and non-relative strings', () => {
    expect(
      collectReferencedFiles({ exports: { './internal/*': null, '.': './dist/a.js' } }),
    ).toEqual(['dist/a.js']);
  });
});

describe('findMissingFiles', () => {
  it('reports nothing when every referenced file is packed', () => {
    expect(findMissingFiles(PKG, ALL_FILES)).toEqual([]);
  });

  it('reports dist/index.d.cts when only it is missing', () => {
    expect(
      findMissingFiles(
        PKG,
        ALL_FILES.filter((f) => f !== 'dist/index.d.cts'),
      ),
    ).toEqual(['dist/index.d.cts']);
  });

  it('tolerates a package/ prefix on packed paths', () => {
    expect(
      findMissingFiles(
        PKG,
        ALL_FILES.map((f) => `package/${f}`),
      ),
    ).toEqual([]);
  });
});

// Wildcard subpath targets and paths written without a leading "./".
describe('wildcard subpaths', () => {
  const WILD = { exports: { './features/*': { default: './dist/features/*.js' } } };

  it('is satisfied when at least one packed file matches the pattern', () => {
    expect(findMissingFiles(WILD, ['dist/features/a.js', 'package.json'])).toEqual([]);
  });

  it('reports the pattern when no packed file matches it', () => {
    expect(findMissingFiles(WILD, ['dist/other/a.js', 'dist/features/a.cjs'])).toEqual([
      'dist/features/*.js',
    ]);
  });

  it('lets the star span nested directories', () => {
    expect(findMissingFiles(WILD, ['package/dist/features/deep/a.js'])).toEqual([]);
  });

  it('does not treat other regex characters in the target as special', () => {
    const pkg = { exports: { './x/*': './dist/x.y/*.js' } };
    expect(findMissingFiles(pkg, ['dist/xzy/a.js'])).toEqual(['dist/x.y/*.js']);
  });
});

describe('paths without a leading ./', () => {
  it('collects main, module and types written as dist/...', () => {
    expect(
      collectReferencedFiles({ main: 'dist/index.cjs', module: 'dist/index.js' }).sort(),
    ).toEqual(['dist/index.cjs', 'dist/index.js']);
  });

  it('collects export targets written without ./', () => {
    expect(collectReferencedFiles({ exports: { '.': 'dist/a.js' } })).toEqual(['dist/a.js']);
  });

  it('reports such a file when it is not packed', () => {
    expect(findMissingFiles({ main: 'dist/index.cjs' }, ['package.json'])).toEqual([
      'dist/index.cjs',
    ]);
  });

  it('still ignores URL-like and null targets', () => {
    expect(
      collectReferencedFiles({ main: 'https://example.com/x.js', exports: { './a': null } }),
    ).toEqual([]);
  });
});
