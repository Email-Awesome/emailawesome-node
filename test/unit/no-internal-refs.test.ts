import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Shipped source must not carry internal tracker or planning references.
const SRC_DIR = fileURLToPath(new URL('../../src', import.meta.url));

const PATTERNS: readonly RegExp[] = [
  /EMA-\d+/i,
  /data-model/i,
  /human decision/i,
  /\bconductor\b/i,
  /\bT\d{3}\b/,
  /\b(?:FR|SC|US)-?\d+\b/,
  /\bArticle\b/,
  /\bD\d{1,2}\b/,
  /token-v1/,
  /atlassian\.net/i,
];

// Vendored contract artifacts carry the same ban on tracker and decision tags.
const ROOT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const VENDORED_FILES: readonly string[] = [
  join(ROOT_DIR, 'openapi', 'public-sdk-v1.yaml'),
  join(ROOT_DIR, 'contracts', 'redaction-cases.json'),
];
const STRICT_PATTERNS: readonly RegExp[] = [
  /EMA-\d/,
  /PublicSdkContractBundleTest/,
  /\bD\d+\b/,
  /\bT0\d\d\b/,
];

// Shipped docs: every non-build-output entry of package.json "files", plus SECURITY.md.
function listShippedDocs(): string[] {
  const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8')) as {
    files?: string[];
  };
  const entries = (pkg.files ?? []).filter((f) => f !== 'dist' && !f.startsWith('dist/'));
  if (!entries.includes('SECURITY.md')) entries.push('SECURITY.md');
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(ROOT_DIR, entry);
    if (!existsSync(full)) continue;
    if (statSync(full).isDirectory()) out.push(...listAllFiles(full));
    else out.push(full);
  }
  return out.sort();
}

function listAllFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listAllFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out.sort();
}

function scan(files: readonly string[], patterns: readonly RegExp[] = PATTERNS): string[] {
  const hits: string[] = [];
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      for (const pattern of patterns) {
        if (pattern.test(line)) {
          hits.push(`${file.slice(ROOT_DIR.length)}:${index + 1}: ${line.trim()}`);
          break;
        }
      }
    });
  }
  return hits;
}

describe('shipped source has no internal references', () => {
  const files = listTsFiles(SRC_DIR);

  it('scans a non-empty set of source files (not vacuous)', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it('finds no internal references in src/**/*.ts', () => {
    expect(files.length, 'scanned file list is empty').toBeGreaterThan(0);
    const hits = scan(files);
    expect(hits, `internal references found:\n${hits.join('\n')}`).toEqual([]);
  });

  it('finds no tracker or decision tags in src/ (strict patterns)', () => {
    const hits = scan(files, STRICT_PATTERNS);
    expect(hits, `internal references found:\n${hits.join('\n')}`).toEqual([]);
  });

  it('finds no tracker or decision tags in vendored openapi/ and contracts/ files', () => {
    expect(VENDORED_FILES.every((f) => readFileSync(f, 'utf8').length > 0)).toBe(true);
    const hits = scan(VENDORED_FILES, STRICT_PATTERNS);
    expect(hits, `internal references found:\n${hits.join('\n')}`).toEqual([]);
  });

  it('finds no tracker or decision tags in shipped docs (README, CHANGELOG, LICENSE, SECURITY)', () => {
    const docs = listShippedDocs();
    const names = docs.map((f) => f.slice(ROOT_DIR.length));
    expect(names).toEqual(expect.arrayContaining(['README.md', 'CHANGELOG.md', 'LICENSE']));
    const hits = scan(docs, STRICT_PATTERNS);
    expect(hits, `internal references found:\n${hits.join('\n')}`).toEqual([]);
  });

  it('strict patterns match tagged samples (positive control)', () => {
    const samples = ['see EMA-883', 'PublicSdkContractBundleTest', 'per D18 ruling', 'task T063'];
    STRICT_PATTERNS.forEach((pattern, i) => {
      expect(pattern.test(samples[i] ?? ''), String(pattern)).toBe(true);
    });
  });
});
