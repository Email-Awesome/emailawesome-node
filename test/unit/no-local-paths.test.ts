import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Tracked files must not carry developer-machine paths.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Needles are assembled from parts so this file does not match itself.
const NEEDLES: readonly string[] = [
  ['', 'home', ''].join('/'),
  ['', 'Users', ''].join('/'),
  ['C:', 'Users', ''].join('\\'),
  ['C:', 'Users', ''].join('/'),
];

function trackedFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  return out.split('\0').filter((f) => f.length > 0);
}

function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

describe('tracked files carry no machine-specific paths', () => {
  const files = trackedFiles();

  it('scans a non-empty set of tracked files (not vacuous)', () => {
    expect(files.length).toBeGreaterThan(20);
    expect(files).toContain('package.json');
  });

  it('finds no absolute home paths', () => {
    const hits: string[] = [];
    for (const file of files) {
      const buf = readFileSync(resolve(ROOT, file));
      if (isBinary(buf)) continue;
      buf
        .toString('utf8')
        .split('\n')
        .forEach((line, index) => {
          if (NEEDLES.some((needle) => line.includes(needle))) {
            hits.push(`${file}:${index + 1}`);
          }
        });
    }
    expect(hits).toEqual([]);
  });
});
