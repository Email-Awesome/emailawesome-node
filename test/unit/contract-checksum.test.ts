// The vendored OpenAPI bundle must match its sha256 sidecar (sha256sum format).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUNDLE = resolve(ROOT, 'openapi/public-sdk-v1.yaml');
const SIDECAR = resolve(ROOT, 'openapi/public-sdk-v1.yaml.sha256');
const FORMAT_PROBLEM = 'sidecar is not exactly one "<sha256>  public-sdk-v1.yaml" line';
const SIDECAR_LINE = /^([0-9a-f]{64}) {2}(public-sdk-v1\.yaml)\n$/;

const scratch = mkdtempSync(join(tmpdir(), 'ea-checksum-'));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Returns the checksum problems (empty when the bundle bytes match the sidecar). */
function checksumProblems(bundlePath: string, sidecarPath: string): string[] {
  if (!existsSync(sidecarPath)) return ['sidecar missing'];
  const match = SIDECAR_LINE.exec(readFileSync(sidecarPath, 'utf8'));
  if (match === null) return [FORMAT_PROBLEM];
  const problems: string[] = [];
  const actual = createHash('sha256').update(readFileSync(bundlePath)).digest('hex');
  if (match[1] !== actual) problems.push(`sha mismatch: ${String(match[1])} != ${actual}`);
  return problems;
}

function writeSidecar(name: string, content: string): string {
  const path = join(scratch, name);
  writeFileSync(path, content);
  return path;
}

describe('vendored contract checksum', () => {
  it('sidecar exists and matches the vendored bundle bytes', () => {
    expect(existsSync(SIDECAR)).toBe(true);
    expect(checksumProblems(BUNDLE, SIDECAR)).toEqual([]);
  });

  it('a one-byte change to the bundle fails the same check', () => {
    const bytes = Buffer.from(readFileSync(BUNDLE));
    bytes[0] = bytes[0]! ^ 0x01;
    const dir = join(scratch, 'flipped');
    mkdirSync(dir);
    const flipped = join(dir, 'public-sdk-v1.yaml');
    writeFileSync(flipped, bytes);
    const problems = checksumProblems(flipped, SIDECAR);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('sha mismatch');
  });

  it('reports a missing sidecar', () => {
    expect(checksumProblems(BUNDLE, join(scratch, 'absent.sha256'))).toEqual(['sidecar missing']);
  });

  it('reports a wrong filename field', () => {
    const hash = createHash('sha256').update(readFileSync(BUNDLE)).digest('hex');
    const path = writeSidecar('wrong-name.sha256', `${hash}  other.yaml\n`);
    expect(checksumProblems(BUNDLE, path)).toEqual([FORMAT_PROBLEM]);
  });

  it.each([
    ['short hash', 'abc123  public-sdk-v1.yaml\n'],
    ['single space separator', `${'a'.repeat(64)} public-sdk-v1.yaml\n`],
    ['missing trailing newline', `${'a'.repeat(64)}  public-sdk-v1.yaml`],
    ['extra line', `${'a'.repeat(64)}  public-sdk-v1.yaml\nextra\n`],
    ['uppercase hex', `${'A'.repeat(64)}  public-sdk-v1.yaml\n`],
    ['empty file', ''],
  ])('reports a malformed line (%s)', (label, content) => {
    const path = writeSidecar(`malformed-${label.replace(/\s+/g, '-')}.sha256`, content);
    expect(checksumProblems(BUNDLE, path)).toEqual([FORMAT_PROBLEM]);
  });
});
