// No git-tracked file in this repo may mention "staging" (case-insensitive).
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SELF = 'test/unit/no-staging.test.ts';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function trackedFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, maxBuffer: 1 << 28 }).toString(
    'utf8',
  );
  return out.split('\0').filter((f) => f.length > 0 && f !== SELF);
}

function stagingHits(files: string[]): string[] {
  const hits: string[] = [];
  for (const f of files) {
    if (f.toLowerCase().includes('staging')) hits.push(`${f} (path)`);
    const path = resolve(ROOT, f);
    let isFile = false;
    try {
      isFile = statSync(path).isFile();
    } catch {
      // tracked but deleted in the working tree
    }
    if (!isFile) continue;
    readFileSync(path)
      .toString('latin1')
      .split('\n')
      .forEach((line, i) => {
        if (line.toLowerCase().includes('staging')) hits.push(`${f}:${i + 1}`);
      });
  }
  return hits;
}

describe('repo has no staging references', () => {
  it('scans a non-empty git file list', () => {
    expect(trackedFiles().length).toBeGreaterThan(0);
  });

  it("finds no 'staging' in any tracked file path or content", () => {
    const hits = stagingHits(trackedFiles());
    expect(hits, `staging hits (file:line):\n${hits.join('\n')}`).toEqual([]);
  });
});
