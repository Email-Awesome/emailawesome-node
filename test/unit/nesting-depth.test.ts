/**
 * Data-model "Nesting depth": a 2xx body or a callback body nested deeper
 * than 100 levels (objects and arrays together) is malformed: the base `ApiError` on HTTP paths, the fixed
 * `CallbackParseError` in callback parsing. Counting: the top-level body is level 1, an empty container counts
 * as a level, scalars add nothing. Depth 100 is accepted, 101 is malformed, whatever sits at the bottom. A very
 * deep body (200,000 levels) must give the same outcome, never a RangeError.
 */
import { describe, expect, it } from 'vitest';
import { ApiError, CallbackParseError, EmailAwesome, parseCallback } from '../../src/index.js';
import { API_KEY, fakeFetch } from '../helpers/fake-fetch.js';

const VERY_DEEP = 200_000;

/** A value with exactly `levels` nested containers (the outermost is level 1), innermost `{}` or `[]`. */
function nested(
  levels: number,
  innermost: '{}' | '[]' = '{}',
  wrap: 'obj' | 'arr' = 'obj',
): string {
  if (levels < 1) throw new Error('levels must be >= 1');
  const open = wrap === 'obj' ? '{"k":' : '[';
  const close = wrap === 'obj' ? '}' : ']';
  return open.repeat(levels - 1) + innermost + close.repeat(levels - 1);
}

/** A top-level object (level 1) whose `extra` member brings the whole body to `total` levels. */
const body = (head: string, total: number, innermost: '{}' | '[]' = '{}'): string =>
  `{${head}"extra":${nested(total - 1, innermost)}}`;

function clientFor(text: string, status = 200) {
  const f = fakeFetch(
    new Response(text, { status, headers: { 'content-type': 'application/json' } }),
  );
  return new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch, sleep: () => Promise.resolve() });
}

const cb = { url: 'https://hooks.example.com/cb' };
const VALIDATION = '"id":"v-1","status":"PENDING",';
const LIST = '"id":"l-1","name":"n","status":"PENDING","total_emails":1,';
const DETAILS = '"id":"l-1","name":"n","status":"PENDING","progress":1,';

interface Path {
  name: string;
  head: string;
  call: (c: EmailAwesome) => Promise<unknown>;
}

const paths: Path[] = [
  {
    name: 'validations.create',
    head: VALIDATION,
    call: (c) => c.validations.create({ email: 'jane@example.com', callback: cb }),
  },
  { name: 'validations.get', head: VALIDATION, call: (c) => c.validations.get('v-1') },
  {
    name: 'validations.createBulk',
    head: '"accepted_validations":[],',
    call: (c) => c.validations.createBulk({ emails: ['a@example.com'], callback: cb }),
  },
  {
    name: 'lists.upload',
    head: LIST,
    call: (c) => c.lists.upload({ file: new Blob(['email\na@example.com\n']), filename: 'a.csv' }),
  },
  { name: 'lists.get', head: DETAILS, call: (c) => c.lists.get('l-1') },
  {
    name: 'lists.exportLink',
    head: '"id":"e-1","download_link":"https://files.example.com/e.csv",',
    call: (c) => c.lists.exportLink('l-1'),
  },
  {
    name: 'realtime.validate',
    head: '"status":"COMPLETE",',
    call: (c) => c.realtime.validate('a@b.co'),
  },
  {
    name: 'realtime.validate (extended)',
    head: '"status":"COMPLETE",',
    call: (c) => c.realtime.validate('a@b.co', { extended: true }),
  },
  { name: 'account.status', head: '"balance":1,', call: (c) => c.account.status() },
];

/** The base ApiError itself, not a subclass and not a RangeError. */
function expectBaseApiError(err: unknown): void {
  expect(err).not.toBeInstanceOf(RangeError);
  expect(err).toBeInstanceOf(ApiError);
  expect(Object.getPrototypeOf(err)).toBe(ApiError.prototype);
  expect((err as ApiError).httpStatus).toBe(200);
}

describe.each(paths)('nesting depth on 2xx: $name', ({ head, call }) => {
  it('accepts a body nested exactly 100 levels', async () => {
    await expect(call(clientFor(body(head, 100)))).resolves.toBeDefined();
  });

  it('rejects a body nested 101 levels as the base ApiError', async () => {
    expectBaseApiError(await call(clientFor(body(head, 101))).catch((e: unknown) => e));
  });

  it('rejects 101 levels whose innermost container is empty (counts as a level)', async () => {
    expectBaseApiError(await call(clientFor(body(head, 101, '[]'))).catch((e: unknown) => e));
  });

  it('gives the base ApiError, never a RangeError, for a 200,000-level body', async () => {
    expectBaseApiError(await call(clientFor(body(head, VERY_DEEP))).catch((e: unknown) => e));
  });
});

describe('nesting depth counts objects and arrays together', () => {
  const head = VALIDATION;
  const mixed = (levels: number): string => {
    // alternate [ and {"k": below the top-level object
    let open = '';
    let close = '';
    for (let i = 0; i < levels; i++) {
      if (i % 2 === 0) {
        open += '[';
        close = ']' + close;
      } else {
        open += '{"k":';
        close = '}' + close;
      }
    }
    return `{${head}"extra":${open}1${close}}`;
  };

  it('99 mixed levels below the top-level object (100 in all) are accepted', async () => {
    await expect(clientFor(mixed(99)).validations.get('v-1')).resolves.toBeDefined();
  });

  it('100 mixed levels below the top-level object (101 in all) are malformed', async () => {
    expectBaseApiError(
      await clientFor(mixed(100))
        .validations.get('v-1')
        .catch((e: unknown) => e),
    );
  });

  it('scalars add nothing: a 100-level body with a deep scalar string is accepted', async () => {
    const text = body(VALIDATION, 100).replace('{}', '"[[[[[[[[[[{{{{{{{{{{"');
    await expect(clientFor(text).validations.get('v-1')).resolves.toBeDefined();
  });

  it('brackets inside strings are not counted (a 101-level lookalike inside a string is fine)', async () => {
    const text = `{${head}"extra":"${'['.repeat(500)}"}`;
    await expect(clientFor(text).validations.get('v-1')).resolves.toBeDefined();
  });
});

describe('nesting depth in parseCallback', () => {
  const MESSAGE = 'Malformed callback body';
  const wrapped = (total: number, innermost: '{}' | '[]' = '{}'): string =>
    body(VALIDATION, total, innermost);

  function expectCallbackError(fn: () => unknown): void {
    let thrown: unknown;
    try {
      fn();
    } catch (e) {
      thrown = e;
    }
    expect(thrown).not.toBeInstanceOf(RangeError);
    expect(thrown).toBeInstanceOf(CallbackParseError);
    expect((thrown as CallbackParseError).message).toBe(MESSAGE);
    expect((thrown as CallbackParseError).cause).toBeUndefined();
  }

  it('accepts a callback body nested exactly 100 levels (string)', () => {
    expect(parseCallback(wrapped(100)).id).toBe('v-1');
  });

  it('accepts exactly 100 levels as bytes and as an object', () => {
    expect(parseCallback(new TextEncoder().encode(wrapped(100))).id).toBe('v-1');
    expect(parseCallback(JSON.parse(wrapped(100)) as object).id).toBe('v-1');
  });

  it.each([
    ['string', (s: string) => s],
    ['bytes', (s: string) => new TextEncoder().encode(s)],
    ['object', (s: string) => JSON.parse(s) as object],
  ])('rejects 101 levels as CallbackParseError (%s)', (_n, make) => {
    expectCallbackError(() => parseCallback(make(wrapped(101))));
  });

  it('rejects 101 levels whose innermost container is empty', () => {
    expectCallbackError(() => parseCallback(wrapped(101, '[]')));
    expectCallbackError(() => parseCallback(JSON.parse(wrapped(101, '[]')) as object));
  });

  it('a 200,000-level JSON string is a CallbackParseError, never a RangeError', () => {
    expectCallbackError(() => parseCallback(wrapped(VERY_DEEP)));
  });

  it('a 200,000-level body as bytes is a CallbackParseError', () => {
    expectCallbackError(() => parseCallback(new TextEncoder().encode(wrapped(VERY_DEEP))));
  });

  it('a caller-built 200,000-level object is a CallbackParseError, never a RangeError', () => {
    let inner: Record<string, unknown> = {};
    for (let i = 0; i < VERY_DEEP; i++) inner = { k: inner };
    expectCallbackError(() => parseCallback({ id: 'v-1', status: 'PENDING', extra: inner }));
  });

  it('a caller-built object with shared references is walked once per distinct container', () => {
    // 60 levels, each holding the next level twice: 2^60 paths, 61 containers. Walk cost is counted (property
    // reads through getters on the shared containers), not timed: linear is a few hundred reads, exponential
    // never finishes, and a slow machine cannot flip the result.
    let reads = 0;
    let shared: Record<string, unknown> = {};
    for (let i = 0; i < 60; i++) {
      const next = shared;
      shared = {
        get a() {
          reads++;
          return next;
        },
        get b() {
          reads++;
          return next;
        },
      };
    }
    const v = parseCallback({ id: 'v-1', status: 'PENDING', extra: shared });
    expect(v.id).toBe('v-1');
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThan(61 * 2 * 20);
  });
});
