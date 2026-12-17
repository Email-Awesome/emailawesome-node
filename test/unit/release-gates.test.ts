/**
 * The tag-time audit gates in release.yml must leave no high-severity advisory in the
 * build toolchain unaccepted (Article VIII.9). The whole-tree gate is `npm audit --audit-level=high`, and the
 * Prism mock (the source of today's high advisories) is no longer an npm devDependency.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseDocument, type YAMLMap } from 'yaml';

const ROOT = new URL('../../', import.meta.url);
const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, ROOT)), 'utf8');

const auditCommands = (): string[] =>
  read('.github/workflows/release.yml')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:-\s+)?run:\s*/, '').trim())
    .filter((l) => /^npm audit\b/.test(l));

describe('release.yml tag-time audit gates', () => {
  it('has a whole-tree high-severity audit (no --omit)', () => {
    const whole = auditCommands().filter((c) => !/--omit\b/.test(c));
    expect(whole).toContain('npm audit --audit-level=high');
  });

  it('has no critical-only audit gate left', () => {
    expect(auditCommands().filter((c) => /--audit-level=critical/.test(c))).toEqual([]);
  });

  it('runs the whole-tree audit before any publish step', () => {
    const text = read('.github/workflows/release.yml');
    const audit = text.indexOf('npm audit --audit-level=high');
    const publish = text.search(/npm (?:stage )?publish/);
    expect(audit).toBeGreaterThanOrEqual(0);
    if (publish >= 0) expect(audit).toBeLessThan(publish);
  });
});

describe('package.json', () => {
  it('does not carry the Prism mock in the npm dependency tree', () => {
    const pkg = JSON.parse(read('package.json')) as Record<string, Record<string, string>>;
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      expect(Object.keys(pkg[field] ?? {})).not.toContain('@stoplight/prism-cli');
    }
  });
});

type Step = Record<string, unknown>;
type Job = { needs?: string | string[]; outputs?: Record<string, string>; steps?: Step[] };
const releaseText = (): string => read('.github/workflows/release.yml');
const parsed = (): { jobs: Record<string, Job> } =>
  parse(releaseText()) as { jobs: Record<string, Job> };

/** Split release.yml into jobs (source text per job) using a YAML parser, not indentation. */
const jobs = (): Record<string, string> => {
  const text = releaseText();
  const out: Record<string, string> = {};
  const map = parseDocument(text).get('jobs', true) as YAMLMap;
  for (const pair of map.items) {
    const range = (pair.value as { range: [number, number, number] }).range;
    out[String((pair.key as { value: unknown }).value)] = text.slice(range[0], range[2]);
  }
  return out;
};
const needsOf = (name: string): string[] => {
  const needs = parsed().jobs[name]?.needs;
  return needs === undefined ? [] : Array.isArray(needs) ? needs : [needs];
};
const uploadJob = (): [string, string] =>
  Object.entries(jobs()).find(([, b]) => /actions\/upload-artifact@/.test(b)) ?? ['', ''];
const contractJob = (): [string, string] =>
  Object.entries(jobs()).find(([, b]) => /test\/contract/.test(b)) ?? ['', ''];

describe('release.yml contract-test isolation (B1)', () => {
  it('the artifact-producing job runs no npx and no PRISM step', () => {
    const [name, body] = uploadJob();
    expect(name).not.toBe('');
    expect(body).not.toMatch(/\bnpx\b/);
    expect(body).not.toMatch(/PRISM/);
    expect(body).not.toMatch(/test\/contract/);
  });

  it('a separate job runs the contract tests', () => {
    const [name] = contractJob();
    expect(name).not.toBe('');
    expect(name).not.toBe(uploadJob()[0]);
  });

  it('the contract job neither uploads an artifact nor has write permissions', () => {
    const [, body] = contractJob();
    expect(body).not.toMatch(/upload-artifact/);
    expect(body).not.toMatch(/id-token:\s*write/);
    expect(body).not.toMatch(/contents:\s*write/);
  });

  it('publish needs both the build job and the contract job', () => {
    const needs = needsOf('publish');
    expect(needs).toContain(uploadJob()[0]);
    expect(needs).toContain(contractJob()[0]);
    expect(contractJob()[0]).not.toBe('');
    expect(contractJob()[0]).not.toBe(uploadJob()[0]);
  });
});

describe('release.yml tarball digest handoff (owner decision 1)', () => {
  const build = (): Job => parsed().jobs[uploadJob()[0]] ?? {};
  const publish = (): Job => parsed().jobs['publish'] ?? {};
  const runOf = (s: Step): string => (typeof s['run'] === 'string' ? s['run'] : '');
  const envText = (s: Step): string => JSON.stringify(s['env'] ?? {});

  it('yaml is a direct devDependency (the job splitter parses with it)', () => {
    const pkg = JSON.parse(read('package.json')) as Record<string, Record<string, string>>;
    expect(Object.keys(pkg['devDependencies'] ?? {})).toContain('yaml');
  });

  it('the build job exposes an output carrying the tarball sha256, computed from the packed file', () => {
    const outputs = Object.entries(build().outputs ?? {}).filter(([k]) => /sha256|digest/i.test(k));
    expect(outputs).toHaveLength(1);
    const ref = /steps\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_]+)/.exec(outputs[0]?.[1] ?? '');
    expect(ref).not.toBeNull();
    const step = (build().steps ?? []).find((s) => s['id'] === ref?.[1]);
    expect(step).toBeDefined();
    const run = runOf(step ?? {});
    expect(run).toMatch(/sha256/i);
    expect(run).toMatch(/dist-pack/);
    expect(run).toMatch(new RegExp(`${ref?.[2]}=.*>> "?\\$GITHUB_OUTPUT`));
  });

  it('the digest is computed after the tarball is packed and before the artifact is uploaded', () => {
    const steps = build().steps ?? [];
    const pack = steps.findIndex((s) => s['id'] === 'pack');
    const digest = steps.findIndex(
      (s) => /sha256/i.test(runOf(s)) && /GITHUB_OUTPUT/.test(runOf(s)),
    );
    const upload = steps.findIndex((s) => /upload-artifact@/.test(String(s['uses'] ?? '')));
    expect(pack).toBeGreaterThanOrEqual(0);
    expect(digest).toBeGreaterThan(pack);
    expect(upload).toBeGreaterThan(digest);
  });

  it('publish verifies the downloaded tarball sha256 against the build output before publishing', () => {
    const outName = Object.keys(build().outputs ?? {}).find((k) => /sha256|digest/i.test(k)) ?? '';
    expect(outName).not.toBe('');
    const steps = publish().steps ?? [];
    const download = steps.findIndex((s) => /download-artifact@/.test(String(s['uses'] ?? '')));
    const verify = steps.findIndex(
      (s) =>
        /sha256/i.test(runOf(s)) &&
        new RegExp(`needs\\.build\\.outputs\\.${outName}\\b`).test(`${runOf(s)} ${envText(s)}`),
    );
    const publishStep = steps.findIndex((s) => /npm (?:stage )?publish/.test(runOf(s)));
    expect(download).toBeGreaterThanOrEqual(0);
    expect(verify).toBeGreaterThan(download);
    expect(publishStep).toBeGreaterThan(verify);
  });

  it('the publish verification compares the digests and fails on mismatch', () => {
    const verify = (publish().steps ?? []).find(
      (s) =>
        /sha256/i.test(runOf(s)) && /needs\.build\.outputs\./.test(`${runOf(s)} ${envText(s)}`),
    );
    expect(verify).toBeDefined();
    const run = runOf(verify ?? {});
    expect(run).toMatch(/tarball/);
    expect(run).toMatch(/!=|!==|\bdiff\b|sha256sum\s+(-c|--check)/);
    expect(run).toMatch(/exit 1/);
  });

  // npm trusted publishers created with staged publishing (the default since 2026-09-03) let the OIDC token
  // stage a version but refuse a direct `npm publish` ("OIDC permission denied for this action"). A maintainer
  // then approves the staged version on npmjs.com with 2FA.
  it('the publish job stages the packed tarball instead of publishing it directly', () => {
    const runs = (publish().steps ?? []).map(runOf).filter((r) => /\bnpm\b.*\bpublish\b/.test(r));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatch(/^npm stage publish "\.\/tarball\/\$TARBALL" --access public$/);
  });
});
