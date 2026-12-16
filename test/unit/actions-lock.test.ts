/**
 * ACTIONS-LOCK.md must match the workflow pins. Every `uses:` SHA in .github/workflows/*.yml is listed
 * with the same SHA (and version comment, and workflow in "Used in") in ACTIONS-LOCK.md, and vice versa.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  compareActionsLock,
  parseLockTable,
  parseWorkflowPins,
} from '../../scripts/check-actions-lock.mjs';

const ROOT = new URL('../../', import.meta.url);
const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, ROOT)), 'utf8');

const scratchDirs: string[] = [];
const scratch = (name: string): string => {
  const dir = mkdtempSync(joinPath(tmpdir(), `ea-actions-lock-${name}-`));
  scratchDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const wf = (name: string, uses: string[]) => ({
  name,
  text: `jobs:\n  j:\n    steps:\n${uses.map((u) => `      - uses: ${u}\n`).join('')}`,
});
/** Wraps step lines (already indented 6 spaces) into a complete workflow document. */
const doc = (stepLines: string): string => `jobs:\n  j:\n    steps:\n${stepLines}`;
const lock = (rows: string[]) =>
  `| Action | Pinned SHA | Version | Used in |\n| --- | --- | --- | --- |\n${rows.join('\n')}\n`;

describe('parseWorkflowPins', () => {
  it('reads action, sha, version comment and workflow from every uses line', () => {
    expect(
      parseWorkflowPins([wf('ci', [`actions/checkout@${SHA_A} # v1.2.3`, './local-action'])]),
    ).toEqual([{ action: 'actions/checkout', sha: SHA_A, version: 'v1.2.3', workflow: 'ci' }]);
  });

  it('reports a uses that is not a full SHA with no sha', () => {
    expect(parseWorkflowPins([wf('ci', ['actions/checkout@v4'])])[0]?.sha).toBeUndefined();
  });
});

describe('compareActionsLock', () => {
  const pins = parseWorkflowPins([
    wf('ci', [`actions/checkout@${SHA_A} # v1`]),
    wf('release', [`actions/checkout@${SHA_A} # v1`]),
  ]);
  const good = lock([`| actions/checkout | ${SHA_A} | v1 | ci, release |`]);

  it('accepts a matching lock', () => {
    expect(compareActionsLock(pins, parseLockTable(good))).toEqual([]);
  });

  it('flags a SHA that differs', () => {
    const bad = lock([`| actions/checkout | ${SHA_B} | v1 | ci, release |`]);
    expect(compareActionsLock(pins, parseLockTable(bad)).join('\n')).toMatch(/actions\/checkout/);
  });

  it('flags a pin missing from the lock', () => {
    expect(compareActionsLock(pins, parseLockTable(lock([]))).join('\n')).toMatch(
      /actions\/checkout.*not in ACTIONS-LOCK/,
    );
  });

  it('flags a lock row no workflow uses', () => {
    const extra = lock([
      `| actions/checkout | ${SHA_A} | v1 | ci, release |`,
      `| actions/ghost | ${SHA_B} | v9 | ci |`,
    ]);
    expect(compareActionsLock(pins, parseLockTable(extra)).join('\n')).toMatch(
      /actions\/ghost.*no workflow/,
    );
  });

  it('flags a workflow missing from Used in', () => {
    const bad = lock([`| actions/checkout | ${SHA_A} | v1 | ci |`]);
    expect(compareActionsLock(pins, parseLockTable(bad)).join('\n')).toMatch(/release/);
  });

  it('flags a version comment that differs', () => {
    const bad = lock([`| actions/checkout | ${SHA_A} | v2 | ci, release |`]);
    expect(compareActionsLock(pins, parseLockTable(bad)).join('\n')).toMatch(/v1/);
  });

  it('flags an unpinned uses', () => {
    const unpinned = parseWorkflowPins([wf('ci', ['actions/checkout@v4'])]);
    expect(compareActionsLock(unpinned, parseLockTable(good)).join('\n')).toMatch(/full SHA/);
  });
});

describe('this repository', () => {
  it('ACTIONS-LOCK.md matches .github/workflows/*.yml', () => {
    const dir = fileURLToPath(new URL('.github/workflows/', ROOT));
    const workflows = readdirSync(dir)
      .filter((f) => /\.ya?ml$/.test(f))
      .map((f) => ({ name: f.replace(/\.ya?ml$/, ''), text: read(`.github/workflows/${f}`) }));
    expect(workflows.length).toBeGreaterThan(0);
    const pins = parseWorkflowPins(workflows);
    expect(pins.length).toBeGreaterThan(0);
    expect(compareActionsLock(pins, parseLockTable(read('ACTIONS-LOCK.md')))).toEqual([]);
  });
});

describe('fail-closed pin parsing (every uses line is parsed or reported)', () => {
  const emptyLock = parseLockTable(lock([]));
  const reported = (text: string): string =>
    compareActionsLock(parseWorkflowPins([{ name: 'ci', text: doc(text) }]), emptyLock).join('\n');

  it('reports an unpinned ref followed by a multi-word comment', () => {
    const text = '      - uses: some/action@main # bump later\n';
    expect(parseWorkflowPins([{ name: 'ci', text: doc(text) }])).toHaveLength(1);
    expect(reported(text)).toMatch(/some\/action@main.*full SHA/);
  });

  it('parses a full SHA followed by a multi-word comment, version = first token', () => {
    const text = doc(`      - uses: some/action@${SHA_A} # v1 bump later\n`);
    const pins = parseWorkflowPins([{ name: 'ci', text }]);
    expect(pins).toHaveLength(1);
    expect(pins[0]).toMatchObject({ action: 'some/action', sha: SHA_A, version: 'v1' });
    const row = lock([`| some/action | ${SHA_A} | v1 | ci |`]);
    expect(compareActionsLock(pins, parseLockTable(row))).toEqual([]);
  });

  it('reports a full-SHA pin that has no version comment', () => {
    const text = doc(`      - uses: some/action@${SHA_A}\n`);
    const row = lock([`| some/action | ${SHA_A} | v1 | ci |`]);
    const pins = parseWorkflowPins([{ name: 'ci', text }]);
    expect(pins).toHaveLength(1);
    expect(compareActionsLock(pins, parseLockTable(row)).join('\n')).toMatch(
      /some\/action.*version comment/,
    );
  });

  it('reports a uses with no @ref at all', () => {
    expect(reported('      - uses: some/action\n')).toMatch(/some\/action/);
  });

  it('parses or reports flow-style and quoted uses', () => {
    expect(reported('      - {uses: some/action@main}\n')).toMatch(/some\/action@main.*full SHA/);
    expect(reported('      - { name: x, uses: some/action@main }\n')).toMatch(
      /some\/action@main.*full SHA/,
    );
    expect(reported('      - uses: "some/action@main"\n')).toMatch(/some\/action@main.*full SHA/);
  });

  it('ignores local and docker actions but nothing else', () => {
    expect(parseWorkflowPins([{ name: 'ci', text: doc('      - uses: ./local\n') }])).toEqual([]);
    expect(
      parseWorkflowPins([{ name: 'ci', text: doc('      # uses: some/action@main\n') }]),
    ).toEqual([]);
  });

  it('readWorkflows scans both .yml and .yaml files', async () => {
    const mod = (await import('../../scripts/check-actions-lock.mjs')) as Record<string, unknown>;
    const { writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const dir = scratch('wf');
    writeFileSync(join(dir, 'a.yml'), doc(`      - uses: x/y@${SHA_A} # v1\n`));
    writeFileSync(join(dir, 'b.yaml'), doc('      - uses: x/z@main\n'));
    writeFileSync(join(dir, 'c.txt'), doc('      - uses: x/w@main\n'));
    expect(typeof mod['readWorkflows']).toBe('function');
    const found = (mod['readWorkflows'] as (d: string) => { name: string }[])(dir);
    expect(found.map((w) => w.name).sort()).toEqual(['a', 'b']);
  });
});

describe('fail-closed on uses lines the parser cannot read', () => {
  const emptyLock = parseLockTable(lock([]));
  const problems = (text: string): string =>
    compareActionsLock(parseWorkflowPins([{ name: 'ci', text: doc(text) }]), emptyLock).join('\n');

  it.each([
    [
      'flow map with uses last',
      '      - { with: { fetch-depth: 0 }, uses: actions/checkout@v4 }\n',
    ],
    ['flow map with a brace in a string', '      - { name: "a}", uses: x/y@main }\n'],
    ['continuation line', '      - { name: a,\n        with: { a: 1 }, uses: x/y@main }\n'],
    ['quoted key', '      - "uses": x/y@main\n'],
    ['single-quoted key', "      - 'uses': x/y@main\n"],
  ])('reports %s', (_label, text) => {
    expect(problems(text)).not.toBe('');
  });

  it('does not report comments or local actions', () => {
    expect(problems('      # uses: x/y@main\n      - uses: ./local\n')).toBe('');
  });
});

describe('checkRepo (the function the repository check uses)', () => {
  const setup = async (files: Record<string, string>): Promise<string> => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { dirname, join } = await import('node:path');
    const root = scratch('repo');
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    return root;
  };
  const checkRepo = async (root: string): Promise<string[]> => {
    const mod = (await import('../../scripts/check-actions-lock.mjs')) as Record<string, unknown>;
    expect(typeof mod['checkRepo']).toBe('function');
    return (mod['checkRepo'] as (d: string) => string[])(root);
  };

  it('flags an unpinned uses in a .yaml workflow', async () => {
    const root = await setup({
      '.github/workflows/x.yaml': doc('      - uses: actions/checkout@v4\n'),
      'ACTIONS-LOCK.md': lock([]),
    });
    expect((await checkRepo(root)).join('\n')).toMatch(/actions\/checkout@v4.*full SHA/);
  });

  it('is clean for a matching .yml and .yaml pair', async () => {
    const root = await setup({
      '.github/workflows/a.yml': doc(`      - uses: x/y@${SHA_A} # v1\n`),
      '.github/workflows/b.yaml': doc(`      - uses: x/y@${SHA_A} # v1\n`),
      'ACTIONS-LOCK.md': lock([`| x/y | ${SHA_A} | v1 | a, b |`]),
    });
    expect(await checkRepo(root)).toEqual([]);
  });

  it('is clean for this repository', async () => {
    expect(await checkRepo(fileURLToPath(ROOT))).toEqual([]);
  });
});

describe('YAML-parsed pins (owner decision 2: steps[].uses and job-level uses from a YAML parse)', () => {
  const emptyLock = parseLockTable(lock([]));
  const pinsOf = (text: string) => parseWorkflowPins([{ name: 'ci', text }]);
  const problems = (text: string): string => compareActionsLock(pinsOf(text), emptyLock).join('\n');

  it('yaml is a direct devDependency (the checker parses with it)', () => {
    const pkg = JSON.parse(read('package.json')) as Record<string, Record<string, string>>;
    expect(Object.keys(pkg['devDependencies'] ?? {})).toContain('yaml');
  });

  it('reads an escaped quoted key "u\\x73es" as uses', () => {
    expect(problems(doc('      - "u\\x73es": actions/checkout@v4\n'))).toMatch(
      /actions\/checkout@v4.*full SHA/,
    );
  });

  it('reads a single-pair flow map inside a flow sequence: steps: [uses: x@v4]', () => {
    expect(problems('jobs:\n  j:\n    steps: [uses: actions/checkout@v4]\n')).toMatch(
      /actions\/checkout@v4.*full SHA/,
    );
  });

  it('reads steps: [{uses: x@main}]', () => {
    expect(problems('jobs:\n  j:\n    steps: [{uses: x/y@main}]\n')).toMatch(/x\/y@main.*full SHA/);
  });

  it('reads double- and single-quoted values, with the version comment from the line', () => {
    const text = doc(
      `      - uses: "x/y@${SHA_A}" # v1\n      - uses: 'x/z@${SHA_B}' # v2 later words\n`,
    );
    const pins = pinsOf(text);
    expect(pins).toHaveLength(2);
    expect(pins[0]).toMatchObject({ action: 'x/y', sha: SHA_A, version: 'v1', workflow: 'ci' });
    expect(pins[1]).toMatchObject({ action: 'x/z', sha: SHA_B, version: 'v2', workflow: 'ci' });
  });

  it('reads the version comment of a flow-style uses from its source line', () => {
    const pins = pinsOf(doc(`      - { uses: x/y@${SHA_A} } # v3 note\n`));
    expect(pins).toHaveLength(1);
    expect(pins[0]).toMatchObject({ action: 'x/y', sha: SHA_A, version: 'v3' });
  });

  it('reports a quoted full SHA with no version comment', () => {
    const row = lock([`| x/y | ${SHA_A} | v1 | ci |`]);
    const out = compareActionsLock(
      pinsOf(doc(`      - uses: "x/y@${SHA_A}"\n`)),
      parseLockTable(row),
    );
    expect(out.join('\n')).toMatch(/x\/y.*version comment/);
  });

  it('reads a reusable-workflow job-level uses and reports an unpinned ref', () => {
    const text = 'jobs:\n  x:\n    uses: org/repo/.github/workflows/w.yml@main\n';
    expect(problems(text)).toMatch(/org\/repo\/\.github\/workflows\/w\.yml@main.*full SHA/);
  });

  it('reads a pinned reusable-workflow uses with its version comment', () => {
    const text = `jobs:\n  x:\n    uses: org/repo/.github/workflows/w.yml@${SHA_A} # v9\n`;
    const pins = pinsOf(text);
    expect(pins).toHaveLength(1);
    expect(pins[0]).toMatchObject({
      action: 'org/repo/.github/workflows/w.yml',
      sha: SHA_A,
      version: 'v9',
    });
  });

  it('ignores a local reusable workflow', () => {
    expect(pinsOf('jobs:\n  x:\n    uses: ./.github/workflows/w.yml\n')).toEqual([]);
  });

  it('does not treat uses text inside run scripts, with: inputs or names as a pin', () => {
    const text = doc(
      [
        '      - run: |',
        '          echo "uses: x/y@main"',
        '          - uses: x/y@main',
        '      - name: "uses: x/y@main"',
        '        with:',
        '          uses: not-an-action@main',
        '',
      ].join('\n'),
    );
    expect(pinsOf(text)).toEqual([]);
    expect(problems(text)).toBe('');
  });

  it('reports a syntactically invalid workflow file as a problem naming the workflow', () => {
    const out = problems('jobs:\n  j:\n    steps: [unclosed\n');
    expect(out).not.toBe('');
    expect(out).toMatch(/ci/);
  });

  it('reports a step with a duplicate uses key as a problem', () => {
    const text = doc('      - uses: x/y@main\n        uses: x/y@main\n');
    expect(problems(text)).not.toBe('');
  });

  it('reports a uses whose value is not a string', () => {
    expect(problems(doc('      - uses: [a, b]\n'))).not.toBe('');
  });

  it('checkRepo reports an invalid workflow file', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const root = scratch('bad');
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(root, '.github', 'workflows', 'broken.yml'), 'jobs: [\n  - {\n');
    writeFileSync(join(root, 'ACTIONS-LOCK.md'), lock([]));
    const mod = (await import('../../scripts/check-actions-lock.mjs')) as Record<string, unknown>;
    const out = (mod['checkRepo'] as (d: string) => string[])(root);
    expect(out.join('\n')).toMatch(/broken/);
  });
});

describe('fail-closed on YAML anchors, aliases and merge keys (owner decision: reject aliases)', () => {
  const emptyLock = parseLockTable(lock([]));
  const problems = (text: string): string =>
    compareActionsLock(parseWorkflowPins([{ name: 'ci', text }]), emptyLock).join('\n');
  const MSG = /YAML anchors\/aliases are not allowed in workflows/;

  it('reports steps: *s whose anchor sits in matrix.include', () => {
    const text = `jobs:\n  j:\n    strategy:\n      matrix:\n        include:\n          - s: &s\n              - uses: x/y@main\n    steps: *s\n`;
    const out = problems(text);
    expect(out).toMatch(MSG);
    expect(out).toMatch(/ci/);
  });

  it('reports a whole-job alias b: *j', () => {
    const text = `jobs:\n  a: &j\n    steps:\n      - uses: x/y@main\n  b: *j\n`;
    expect(problems(text)).toMatch(MSG);
  });

  it('reports a step alias - *st', () => {
    const text = `jobs:\n  a:\n    steps:\n      - &st\n        uses: x/y@main\n  b:\n    steps:\n      - *st\n`;
    expect(problems(text)).toMatch(MSG);
  });

  it('reports a merge key <<: *base', () => {
    const text = `x-base: &base\n  runs-on: a\njobs:\n  j:\n    <<: *base\n    steps: []\n`;
    expect(problems(text)).toMatch(MSG);
  });

  it('reports an anchor with no alias', () => {
    const text = `jobs:\n  j:\n    steps:\n      - &only\n        run: echo hi\n`;
    expect(problems(text)).toMatch(MSG);
  });

  it('reports an anchor placed on a mapping key', () => {
    const text = `jobs:\n  j: &k\n    steps:\n      - uses: x/y@main\n`;
    expect(problems(text)).toMatch(MSG);
  });

  it('reports an alias inside a flow sequence', () => {
    const text = `x: &a x/y@main\njobs:\n  j:\n    steps:\n      - uses: x/y@main\n    tags: [*a, b]\n`;
    expect(problems(text)).toMatch(MSG);
  });

  it('fails closed on a multi-document file (reported as invalid YAML, never skipped)', () => {
    const text = `a: 1\n---\njobs:\n  j: &j\n    steps: []\n  k: *j\n`;
    expect(problems(text)).toMatch(/invalid YAML/);
  });

  it('does not flag & or * inside plain text, quotes or run scripts', () => {
    const text = `jobs:\n  j:\n    steps:\n      - run: echo "a && b" *.txt\n      - name: "&x *y"\n        run: ls\n`;
    expect(problems(text)).toBe('');
  });
});
