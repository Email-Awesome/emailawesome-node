/**
 * Docs contract (contracts/sdk-interface.md, FR-006/FR-007, SC-003): README section
 * order, first code block is async create with a callback, the realtime caveat, the bulk limit,
 * and the TSDoc phrases on create, createBulk and every realtime reference entry.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const RECOMMENDED = 'Recommended. Most accurate result.';
const CAVEAT =
  'Faster, but may be less conclusive than async validation. Use async validation when accuracy matters.';

/** Heading prefixes (lower case) in the order the contract requires. */
const SECTION_ORDER = [
  'install',
  'configure',
  'async validation with a callback',
  'async bulk',
  'handling the callback',
  'lists',
  'realtime validation',
  'account status',
  'errors and retries',
  'versioning',
];

const ROOT = new URL('../../', import.meta.url);
const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, ROOT)), 'utf8');
const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Level-2 headings outside fenced code blocks, in document order. */
function headings(md: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of md.split(/\r?\n/)) {
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    else if (!fenced && line.startsWith('## ')) out.push(line.slice(3).trim());
  }
  return out;
}

/** Body of the first level-2 section whose heading starts with the prefix; fails if absent/blank. */
function section(md: string, prefix: string): string {
  const body: string[] = [];
  let fenced = false;
  let inside = false;
  for (const line of md.split(/\r?\n/)) {
    if (line.trimStart().startsWith('```')) {
      fenced = !fenced;
    } else if (!fenced && line.startsWith('## ')) {
      if (inside) break;
      inside = line.slice(3).trim().toLowerCase().startsWith(prefix);
      continue;
    }
    if (inside) body.push(line);
  }
  expect(body.join('\n').trim(), `README section '${prefix}'`).not.toBe('');
  return body.join('\n');
}

/** Contents of fenced code blocks, in document order. */
function codeBlocks(md: string): string[] {
  const out: string[] = [];
  let current: string[] | null = null;
  for (const line of md.split(/\r?\n/)) {
    if (line.trimStart().startsWith('```')) {
      if (current === null) {
        current = [];
      } else {
        out.push(current.join('\n'));
        current = null;
      }
    } else if (current !== null) {
      current.push(line);
    }
  }
  return out;
}

/** The TSDoc comment directly before the declaration, with comment markup collapsed. */
function tsdocBefore(file: string, declaration: string): string {
  const src = read(`src/${file}`);
  const at = src.indexOf(declaration);
  expect(at, `declaration '${declaration}' in ${file}`).toBeGreaterThanOrEqual(0);
  const m = /\/\*\*((?:(?!\*\/)[\s\S])*?)\*\/\s*(?:@\w+(?:\([^)]*\))?\s*)*$/.exec(src.slice(0, at));
  expect(m, `TSDoc before '${declaration}'`).not.toBeNull();
  return collapse((m?.[1] ?? '').replace(/^\s*\*/gm, ' '));
}

describe('README', () => {
  it('has the level-2 sections in contract order', () => {
    const found: string[] = [];
    for (const heading of headings(read('README.md'))) {
      const lower = heading.toLowerCase();
      const match = SECTION_ORDER.find((expected) => lower.startsWith(expected));
      if (match) found.push(match);
    }
    expect(found).toEqual(SECTION_ORDER);
  });

  it('opens with an async create example that passes a callback', () => {
    const blocks = codeBlocks(read('README.md'));
    expect(blocks.length, 'README code blocks').toBeGreaterThan(0);
    const first = blocks[0] ?? '';
    expect(first).toContain('.create(');
    expect(first.toLowerCase()).toContain('callback');
    expect(first.toLowerCase()).not.toContain('realtime');
    expect(first).not.toContain('createBulk');
  });

  it('shows the async example before any realtime example', () => {
    const readme = read('README.md');
    const asyncAt = readme.indexOf('.create(');
    const realtimeAt = readme.indexOf('realtime.');
    expect(asyncAt, 'async create example').toBeGreaterThanOrEqual(0);
    expect(realtimeAt, 'realtime example').toBeGreaterThanOrEqual(0);
    expect(asyncAt).toBeLessThan(realtimeAt);
  });

  it('carries the accuracy caveat in the realtime section', () => {
    expect(collapse(section(read('README.md'), 'realtime validation'))).toContain(CAVEAT);
  });

  it('mentions the 200 email limit in the bulk section', () => {
    expect(section(read('README.md'), 'async bulk')).toMatch(/\b200\b/);
  });
});

describe('TSDoc', () => {
  it('marks create as recommended', () => {
    expect(tsdocBefore('validations.ts', 'async create(')).toContain(RECOMMENDED);
  });

  it('marks createBulk as recommended', () => {
    expect(tsdocBefore('validations.ts', 'async createBulk(')).toContain(RECOMMENDED);
  });

  it('carries the caveat on the Realtime class', () => {
    expect(tsdocBefore('realtime.ts', 'export class Realtime')).toContain(CAVEAT);
  });

  it('carries the caveat on Realtime.validate', () => {
    expect(tsdocBefore('realtime.ts', 'async validate(')).toContain(CAVEAT);
  });

  it('carries the caveat on the client.realtime accessor', () => {
    expect(tsdocBefore('client.ts', 'readonly realtime: Realtime')).toContain(CAVEAT);
  });
});

/** Every `console.*(...)` statement in the README code blocks (up to the closing `);`). */
function printStatements(md: string): string[] {
  const out: string[] = [];
  for (const block of codeBlocks(md)) {
    const re = /console\.\w+\([\s\S]*?\);/g;
    for (const m of block.matchAll(re)) out.push(m[0]);
  }
  return out;
}

describe('README: PII, links and wire objects are never printed (FR-006, spec "PII handling")', () => {
  const statements = printStatements(read('README.md'));

  it('finds the print statements it is meant to police', () => {
    expect(statements.length).toBeGreaterThan(0);
  });

  it('prints no email address', () => {
    const offenders = statements.filter((s) =>
      /\bemailAddress\b|\.email\b|\bemails?\b|[\w.+-]+@[\w-]+\.[\w.]+/.test(s),
    );
    expect(offenders).toEqual([]);
  });

  it('prints no wire object (raw, rejected entries)', () => {
    const offenders = statements.filter((s) => /\braw\b|\brejected\b|\brejected\s*[,)]/.test(s));
    expect(offenders).toEqual([]);
  });

  it('prints no download link', () => {
    const offenders = statements.filter((s) => /downloadLink|\blink\s*[,).]/.test(s));
    expect(offenders).toEqual([]);
  });
});

describe('README: callback example', () => {
  const body = (): string => section(read('README.md'), 'handling the callback');
  // section() drops the fences, so its body is the prose plus the code blocks' lines.
  const code = (): string => body();

  it('handles a final status that carries no emailAddressStatus', () => {
    expect(code()).toMatch(
      /emailAddressStatus\s*(===|!==|==|!=)\s*(''|""|undefined)|!\s*\w+\.emailAddressStatus|emailAddressStatus\s*(\?\?|\|\|)|\.emailAddressStatus\s*\)\s*\{/,
    );
  });

  it('does not take PENDING as a verdict', () => {
    expect(collapse(body())).toMatch(
      /PENDING[^.]*\b(not|no)\b[^.]*\b(verdict|result)\b|\b(not|no)\b[^.]*\b(verdict|result)\b[^.]*PENDING/i,
    );
  });
});

/** Contents of fenced ```ts / ```typescript code blocks only, in document order. */
function typescriptBlocks(md: string): string[] {
  const out: string[] = [];
  let current: string[] | null = null;
  let isTs = false;
  for (const line of md.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('```')) {
      if (current === null) {
        current = [];
        isTs = /^```\s*(ts|typescript)\s*$/.test(trimmed);
      } else {
        if (isTs) out.push(current.join('\n'));
        current = null;
      }
    } else if (current !== null) {
      current.push(line);
    }
  }
  return out;
}

describe('README: snippets type-check under the repo tsconfig (exactOptionalPropertyTypes, strict)', () => {
  it('compiles every ts fence with zero diagnostics', () => {
    const snippets = typescriptBlocks(read('README.md'));
    expect(snippets.length, 'README ts snippets').toBeGreaterThan(0);

    const rootDir = fileURLToPath(ROOT);
    const tsconfigPath = join(rootDir, 'tsconfig.json');
    const raw = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    expect(raw.error).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, rootDir);
    expect(parsed.options.exactOptionalPropertyTypes).toBe(true);

    const base = process.env['TMPDIR'] ?? tmpdir();
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'readme-snippets-'));
    try {
      // Each fence is its own module (top-level await allowed: module ESNext, target ES2022).
      const files = snippets.map((code, i) => {
        const file = join(dir, `snippet-${String(i + 1).padStart(2, '0')}.ts`);
        writeFileSync(file, `${code}\nexport {};\n`);
        return file;
      });
      // express is not a dependency of the SDK: declare the few members the callback snippet uses.
      const stub = join(dir, 'express-stub.d.ts');
      writeFileSync(
        stub,
        `declare module 'express' {
  interface Req { body: unknown }
  interface Res { sendStatus(code: number): void }
  interface App { post(path: string, mw: unknown, handler: (req: Req, res: Res) => void): void }
  interface Express { (): App; raw(options: { type: string }): unknown }
  const express: Express;
  export default express;
}
`,
      );
      const program = ts.createProgram([...files, stub], {
        ...parsed.options,
        noEmit: true,
        paths: { '@emailawesome/sdk': [join(rootDir, 'src/index.ts')] },
      });
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .filter((d) => d.file === undefined || files.includes(d.file.fileName))
        .map((d) => {
          const where =
            d.file && d.start !== undefined
              ? `${d.file.fileName.split('/').pop()}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1}`
              : 'global';
          return `${where} TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`;
        });
      expect(diagnostics).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // A full TypeScript program compile; the default 5 s is too tight under full-suite load.
  }, 60_000);
});

describe('README: smoke section states there is no cleanup (D28)', () => {
  it('says a smoke run leaves synthetic data behind and there is no cleanup step', () => {
    const readme = collapse(read('README.md'));
    // Required phrase: "no cleanup" (or "no clean-up" / "no clean up"), within the smoke guidance.
    expect(readme).toMatch(/\bsmoke\b[\s\S]*\bno clean-?\s?up\b/i);
    // Required: says what is left behind in the smoke account.
    expect(readme).toMatch(
      /\b(leaves|left|remain)\b[^.]*\b(validations?|lists?)\b|\b(validations?|lists?)\b[^.]*\b(left|remain)\b/i,
    );
  });
});

describe('README: errors and retries', () => {
  it('lists account status among the retried operations', () => {
    expect(collapse(section(read('README.md'), 'errors and retries'))).toMatch(
      /Safe operations \([^)]*account\.status/,
    );
  });
});
