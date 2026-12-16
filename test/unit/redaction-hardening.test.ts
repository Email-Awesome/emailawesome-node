/**
 * data-model.md "Email token rule" step 6/8 and "Cross-SDK decisions for the redaction work
 * follow-ups": case-insensitive secrets, percent-encoded API key, code-point under-4 skip, no matching inside
 * inserted placeholders, no "last whitespace token" form, `messages` fallback to the top-level message,
 * surrogate-safe 65,536 cap, iterative deep JSON, honest OPS, and download-link query redaction.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, EmailAwesome } from '../../src/index.js';
import { makeRedactor, toApiError } from '../../src/http.js';
import { redactJson, redactOps, redactText } from '../../src/redact.js';
import { disableOps, enableOps } from '../helpers/ops.js';
import { API_KEY, fakeFetch, json, text } from '../helpers/fake-fetch.js';

const KEY = 'ea_test_SECRET_KEY_123456';
const red = (secrets: string[], apiKey = KEY) => makeRedactor(apiKey, secrets);
const err = (status: number, body: string, r = red([])): ApiError =>
  toApiError(status, body, new Headers(), r);

describe('case-insensitive secrets', () => {
  it('redacts a header value echoed in different case', () => {
    expect(red(['Tok-ABCD']).text('bad header tok-abcd here')).toBe('bad header [REDACTED] here');
    expect(red(['tok-abcd']).text('bad header TOK-Abcd here')).toBe('bad header [REDACTED] here');
  });

  it('redacts the API key echoed in different case', () => {
    expect(red([]).text(`key ${KEY.toLowerCase()}`)).toBe('key [REDACTED]');
  });

  it('applies inside decoded JSON values', () => {
    expect(red(['Tok-ABCD']).deep({ k: 'x tok-abcd' })).toEqual({ k: 'x [REDACTED]' });
  });
});

describe('percent-encoded API key', () => {
  const key = 'ea/key+SECRET_1234';
  it('redacts the percent-encoded form', () => {
    expect(red([], key).text('url ea%2Fkey%2BSECRET_1234 end')).toBe('url [REDACTED] end');
  });
  it('matches the percent-encoded form case-insensitively', () => {
    expect(red([], key).text('url ea%2fkey%2bsecret_1234 end')).toBe('url [REDACTED] end');
  });
  it('still redacts the raw form (guard)', () => {
    expect(red([], key).text('url ea/key+SECRET_1234 end')).toBe('url [REDACTED] end');
  });
});

describe('under-4 skip counts code points', () => {
  it('skips a 2-emoji secret (4 UTF-16 units)', () => {
    expect(red(['😀😀']).text('x 😀😀 y')).toBe('x 😀😀 y');
  });
  it('skips a 3-emoji secret (6 UTF-16 units)', () => {
    expect(red(['😀😀😀']).text('x 😀😀😀 y')).toBe('x 😀😀😀 y');
  });
  it('redacts a 4-code-point secret', () => {
    expect(red(['😀😀😀😀']).text('x 😀😀😀😀 y')).toBe('x [REDACTED] y');
  });
});

describe('secrets never match inside an inserted placeholder', () => {
  it.each(['DACT', 'dact', 'REDA'])('header value %s leaves [REDACTED] intact', (v) => {
    expect(red(['abcd-secret-1234', v]).text('a abcd-secret-1234 b')).toBe('a [REDACTED] b');
  });
  it.each(['MAIL', 'mail'])('header value %s leaves [EMAIL] intact', (v) => {
    expect(red([v]).text('write to bob@acme.com now')).toBe('write to [EMAIL] now');
  });
  it('still redacts the value outside the placeholder', () => {
    expect(red(['MAIL']).text('MAIL to bob@acme.com')).toBe('[REDACTED] to [EMAIL]');
    expect(red(['abcd-secret-1234', 'DACT']).text('DACT abcd-secret-1234')).toBe(
      '[REDACTED] [REDACTED]',
    );
  });
});

describe('no "last whitespace token" form', () => {
  it('a header "X-Env: live prod" does not turn "product" into "[REDACTED]uct"', () => {
    const r = red(['X-Env: live prod']);
    expect(r.text('the product shipped')).toBe('the product shipped');
  });
  it('the full value is still redacted', () => {
    expect(red(['live prod']).text('env live prod product')).toBe('env [REDACTED] product');
  });
  it('the last token alone is no longer a secret', () => {
    expect(red(['Bearer abc12345']).text('seen abc12345 and Bearer abc12345')).toBe(
      'seen abc12345 and [REDACTED]',
    );
  });
});

describe('messages fallback', () => {
  it('uses the top-level message when errors[] has no non-empty message', () => {
    const e = err(
      400,
      JSON.stringify({ errors: [{ code: 'X', message: '' }], message: 'top msg' }),
    );
    expect(e.messages).toEqual(['top msg']);
    expect(e.message).toBe('HTTP 400: top msg');
  });
  it('uses the top-level message when errors[] is empty', () => {
    expect(err(400, JSON.stringify({ errors: [], message: 'top msg' })).messages).toEqual([
      'top msg',
    ]);
  });
  it('uses the top-level message when errors[] items carry no message', () => {
    expect(
      err(400, JSON.stringify({ errors: [{ code: 'X' }, 5], message: 'top msg' })).messages,
    ).toEqual(['top msg']);
  });
  it('lists only the errors[] messages when there are some (guard)', () => {
    const e = err(
      400,
      JSON.stringify({
        errors: [{ message: 'a' }, { message: '' }, { message: 'b' }],
        message: 't',
      }),
    );
    expect(e.messages).toEqual(['a', 'b']);
  });
  it('is empty with neither (guard)', () => {
    expect(err(400, JSON.stringify({ errors: [{ message: '' }] })).messages).toEqual([]);
  });
});

describe('surrogate-safe 65,536 cap', () => {
  const lone = (s: string) =>
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
  it('never splits a pair at the plain-text boundary', () => {
    const e = err(500, `${'a'.repeat(65_535)}😀tail`);
    const body = e.body as string;
    expect(lone(body)).toBe(false);
    expect(body).toBe('a'.repeat(65_535));
    expect(lone(e.message)).toBe(false);
    expect(e.message).toBe(`HTTP 500: ${'a'.repeat(65_535)}`);
    expect(e.messages).toEqual(['a'.repeat(65_535)]);
  });
  it('keeps a pair that fits exactly (guard)', () => {
    const body = err(500, `${'a'.repeat(65_534)}😀tail`).body as string;
    expect(body).toBe(`${'a'.repeat(65_534)}😀`);
  });
  it('never splits a pair in an errors[].message', () => {
    const e = err(400, JSON.stringify({ errors: [{ message: `${'a'.repeat(65_535)}😀tail` }] }));
    expect(e.messages).toEqual(['a'.repeat(65_535)]);
    expect(lone(e.message)).toBe(false);
  });
  it('never splits a pair in a top-level message', () => {
    const e = err(400, JSON.stringify({ message: `${'a'.repeat(65_535)}😀tail` }));
    expect(e.messages).toEqual(['a'.repeat(65_535)]);
    expect(e.message).toBe(`HTTP 400: ${'a'.repeat(65_535)}`);
  });
});

describe('deep JSON', () => {
  const DEPTH = 1_000;
  const leafOf = (root: unknown): { depth: number; leaf: unknown } => {
    let cur = root;
    let depth = 0;
    while (cur !== null && typeof cur === 'object') {
      cur = Array.isArray(cur) ? cur[0] : (cur as Record<string, unknown>)['a'];
      depth++;
    }
    return { depth, leaf: cur };
  };

  it('a 1,000-level nested object body neither crashes nor truncates, and is redacted inside', () => {
    const raw = `${'{"a":'.repeat(DEPTH)}"leak Tok-ABCD bob@acme.com end"${'}'.repeat(DEPTH)}`;
    const e = err(400, raw, red(['Tok-ABCD']));
    const { depth, leaf } = leafOf(e.body);
    expect(depth).toBe(DEPTH);
    expect(leaf).toBe('leak [REDACTED] [EMAIL] end');
    expect(e.message).toBe('HTTP 400');
  });

  it('a 1,000-level nested array body is preserved deeply and redacted inside', () => {
    const raw = `${'['.repeat(DEPTH)}"leak Tok-ABCD"${']'.repeat(DEPTH)}`;
    const e = err(400, raw, red(['Tok-ABCD']));
    const { depth, leaf } = leafOf(e.body);
    expect(depth).toBe(DEPTH);
    expect(leaf).toBe('leak [REDACTED]');
  });

  it('a deep value is not capped even when the leaf is longer than 65,536 units', () => {
    const big = 'z'.repeat(70_000);
    const raw = `${'{"a":'.repeat(DEPTH)}"${big}"${'}'.repeat(DEPTH)}`;
    const { leaf } = leafOf(err(400, raw).body);
    expect((leaf as string).length).toBe(70_000);
  });
});

describe('OPS counts the secret-replacement pass', () => {
  const body = 'lorem ipsum dolor sit amet '.repeat(400);
  const ops = (secrets: string[]): number => {
    enableOps();
    redactText(body, secrets);
    const n = redactOps.count;
    disableOps();
    return n;
  };
  const SECRETS = ['alpha-secret-1', 'bravo-secret-2', 'charlie-secret-3', 'delta-secret-4'];

  it('scales with body length x number of secret forms', () => {
    const base = ops([]);
    for (const n of [1, 2, 4]) {
      expect(ops(SECRETS.slice(0, n)) - base).toBeGreaterThanOrEqual(n * body.length);
    }
  });

  it('grows linearly with the number of secrets (existing bound kept)', () => {
    const base = ops([]);
    const one = ops(SECRETS.slice(0, 1)) - base;
    const four = ops(SECRETS) - base;
    expect(four / one).toBeLessThanOrEqual(4.4);
    expect(four / one).toBeGreaterThanOrEqual(3.6);
  });

  it('keeps the per-character ceiling with no secrets (guard)', () => {
    expect(ops([])).toBeLessThanOrEqual(64 * body.length);
  });

  it('counts the work when a secret is absent from the body as well', () => {
    expect(ops(['zzzz-not-there']) - ops([])).toBeGreaterThanOrEqual(body.length);
  });
});

describe('download-link redaction', () => {
  const SIG = 'abcd1234efgh';
  const CRED = 'AKIAEXAMPLE5678';
  const LINK = `https://files.example.com/e-1.csv?X-Amz-Signature=${SIG}&X-Amz-Credential=${CRED}&n=ab`;
  const exportOk = () => json(201, { id: 'e-1', download_link: LINK });

  const surfaces = (e: ApiError): string[] => [
    e.message,
    JSON.stringify(e.messages),
    typeof e.body === 'string' ? e.body : JSON.stringify(e.body),
    String(e),
  ];

  it('redacts the link query values echoed in a plain-text link-host error', async () => {
    const f = fakeFetch(
      exportOk(),
      text(403, `Request has expired: X-Amz-Signature=${SIG}, credential ${CRED}`),
    );
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch });
    const e = (await client.lists
      .download('l-1', new WritableStream<Uint8Array>())
      .catch((x: unknown) => x)) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    expect(e.httpStatus).toBe(403);
    for (const s of surfaces(e)) {
      expect(s).not.toContain(SIG);
      expect(s).not.toContain(CRED);
    }
    expect(e.body).toBe('Request has expired: X-Amz-Signature=[REDACTED], credential [REDACTED]');
    expect(e.message).toBe('download link rejected (expired or invalid)');
    for (const v of [SIG, CRED, 'n=ab']) expect(e.message).not.toContain(v);
  });

  it('redacts the link query values echoed in a JSON link-host error', async () => {
    const f = fakeFetch(exportOk(), json(403, { errors: [{ message: `bad ${SIG} / ${CRED}` }] }));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch });
    const e = (await client.lists
      .download('l-1', new WritableStream<Uint8Array>())
      .catch((x: unknown) => x)) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    for (const s of surfaces(e)) {
      expect(s).not.toContain(SIG);
      expect(s).not.toContain(CRED);
    }
    expect(e.messages).toEqual(['bad [REDACTED] / [REDACTED]']);
  });

  it('does not redact a link query value shorter than 4 characters (guard)', async () => {
    const f = fakeFetch(exportOk(), text(403, 'param n=ab'));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch });
    const e = (await client.lists
      .download('l-1', new WritableStream<Uint8Array>())
      .catch((x: unknown) => x)) as ApiError;
    expect(e.body).toBe('param n=ab');
    expect(e.message).toBe('download link rejected (expired or invalid)');
    for (const v of [SIG, CRED, 'n=ab']) expect(e.message).not.toContain(v);
  });

  it('reads at most 64 KiB of a link-host error body', async () => {
    const CHUNK = 1024;
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled >= 8 * 1024 * 1024) {
          c.close();
          return;
        }
        pulled += CHUNK;
        const chunk = new Uint8Array(CHUNK).fill(0x61);
        if (pulled === CHUNK) chunk.set(new TextEncoder().encode('MARKER-LINKHOST '));
        c.enqueue(chunk);
      },
    });
    let n = 0;
    const fetchFn = vi.fn(async () => {
      n += 1;
      return n === 1
        ? exportOk()
        : new Response(stream, { status: 403, headers: { 'content-type': 'text/plain' } });
    });
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: fetchFn as unknown as typeof fetch });
    const e = (await client.lists
      .download('l-1', new WritableStream<Uint8Array>())
      .catch((x: unknown) => x)) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    expect(e.httpStatus).toBe(403);
    expect(String(e.body)).toContain('MARKER-LINKHOST');
    expect(e.message).toBe('download link rejected (expired or invalid)');
    for (const v of [SIG, CRED, 'n=ab']) expect(e.message).not.toContain(v);
    expect(pulled).toBeLessThanOrEqual(64 * 1024 + 8 * CHUNK);
  });
});

/**
 * The OPS counter is a test hook: off by default (production paths never count), switched on through the
 * internal hook `redactOps.enabled` (test/helpers/ops.ts) before reading. With it on, the `isEmailToken` and
 * `splitPlaceholders` passes are counted too.
 */
describe('redaction OPS hook', () => {
  afterEach(() => disableOps());

  const corpus = JSON.parse(
    readFileSync(
      fileURLToPath(new URL('../../contracts/redaction-cases.json', import.meta.url)),
      'utf8',
    ),
  ) as {
    cases: {
      id: string;
      generate?: { prefix?: string; repeat: string; times: number; suffix?: string };
    }[];
  };
  const g = corpus.cases.find((c) => c.id === 'path-many-quote-ats')!.generate!;
  const oneMb = (g.prefix ?? '') + g.repeat.repeat(g.times) + (g.suffix ?? '');
  const SECRETS = ['x"@y', 'abcd1234-secret'];

  it('the 1 MB corpus case is 1,000,000 characters', () => {
    expect(oneMb.length).toBe(1_000_000);
  });

  it('with the hook off (the default) redacting the 1 MB case leaves OPS at 0', () => {
    redactOps.count = 0;
    redactText(oneMb, SECRETS);
    expect(redactOps.count).toBe(0);
  });

  it('with the hook off a fresh redactor and JSON path also leave OPS at 0', () => {
    redactOps.count = 0;
    red(['abcd1234-secret']).text('lorem bob@acme.com abcd1234-secret '.repeat(100));
    red(['abcd1234-secret']).deep({ k: 'bob@acme.com abcd1234-secret' });
    expect(redactOps.count).toBe(0);
  });

  it('with the hook on, OPS is positive and at most 64 per input character (secrets present)', () => {
    enableOps();
    redactText(oneMb, SECRETS);
    expect(redactOps.count).toBeGreaterThan(0);
    expect(redactOps.count).toBeLessThanOrEqual(64 * oneMb.length);
  });

  const N = 100_000;
  const ops = (input: string, secrets: string[]): number => {
    enableOps();
    redactText(input, secrets);
    const n = redactOps.count;
    disableOps();
    return n;
  };

  it('counts the isEmailToken pass: one long token costs at least n more than n separators', () => {
    expect(ops('x'.repeat(N), []) - ops(' '.repeat(N), [])).toBeGreaterThanOrEqual(N);
  });

  it('counts the splitPlaceholders pass: with one secret form it adds at least n on top of the match pass', () => {
    const delta = ops('x'.repeat(N), ['zzzz-absent']) - ops('x'.repeat(N), []);
    expect(delta).toBeGreaterThanOrEqual(2 * N);
  });
});

describe('D19 an error body nested deeper than 1,000 levels is plain text', () => {
  const nest = (depth: number, open: string, close: string, leaf: string): string =>
    `${open.repeat(depth)}${leaf}${close.repeat(depth)}`;
  const LEAF = '"leak Tok-ABCD bob@acme.com end"';

  it.each([
    ['objects', '{"a":', '}'],
    ['arrays', '[', ']'],
  ])('1,001 nested %s do not throw, stay a string, and are redacted', (_n, open, close) => {
    const raw = nest(1_001, open, close, LEAF);
    const e = err(400, raw, red(['Tok-ABCD']));
    expect(typeof e.body).toBe('string');
    expect(e.body).not.toContain('Tok-ABCD');
    expect(e.body).not.toContain('bob@acme.com');
    expect(e.body).toContain('[REDACTED]');
    expect(e.body).toContain('[EMAIL]');
    expect(e.message).toContain('HTTP 400');
  });

  it('exactly 1,000 nested levels is still decoded JSON (boundary)', () => {
    const e = err(400, nest(1_000, '{"a":', '}', LEAF), red(['Tok-ABCD']));
    expect(typeof e.body).toBe('object');
  });

  it('a 50,000-level body (past the JSON.parse stack limit) is plain text, redacted, no throw', () => {
    const e = err(400, nest(50_000, '[', ']', LEAF), red(['Tok-ABCD']));
    expect(typeof e.body).toBe('string');
    expect(e.body).not.toContain('Tok-ABCD');
  });
});

describe('D32 colliding keys: later value wins, first key position kept', () => {
  it('two emails as keys collapse to one [EMAIL] key at the first position', () => {
    const e = err(400, '{"a@b.com":1,"mid":2,"c@d.com":3,"tail":4}');
    expect(JSON.stringify(e.body)).toBe('{"[EMAIL]":3,"mid":2,"tail":4}');
    expect(Object.keys(e.body as object)).toEqual(['[EMAIL]', 'mid', 'tail']);
  });

  it('two keys that both become [REDACTED] collapse the same way', () => {
    const e = err(400, '{"Tok-ABCD":"first","mid":"m","tok-abcd":"second"}', red(['Tok-ABCD']));
    expect(JSON.stringify(e.body)).toBe('{"[REDACTED]":"second","mid":"m"}');
  });

  it('a collision inside a nested object behaves the same', () => {
    const e = err(400, '{"outer":{"a@b.com":1,"mid":2,"c@d.com":3}}');
    expect(JSON.stringify(e.body)).toBe('{"outer":{"[EMAIL]":3,"mid":2}}');
  });
});

describe('D22 the 64 KiB link-body cut drops the final partial token', () => {
  const SIG = 'abcd1234efgh';
  const CUT = 64 * 1024;
  const LINK = `https://files.example.com/e-1.csv?X-Amz-Signature=${SIG}`;

  async function linkHostError(body: string): Promise<ApiError> {
    const f = fakeFetch(json(201, { id: 'e-1', download_link: LINK }), text(403, body));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch });
    const e = (await client.lists
      .download('l-1', new WritableStream<Uint8Array>())
      .catch((x: unknown) => x)) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    expect(e.httpStatus).toBe(403);
    return e;
  }

  /** `lead` characters of filler (ending in a separator) followed by `tail`; the cut lands `keep` chars into the tail. */
  const straddle = (tail: string, keep: number): string => {
    const lead = CUT - keep;
    return `${'pad '.repeat(Math.floor((lead - 1) / 4))}${' '.repeat((lead - 1) % 4)} ${tail} after`;
  };

  it('a signature cut in half at the boundary leaves no prefix of it', async () => {
    const e = await linkHostError(straddle(SIG, 6));
    expect(String(e.body)).toContain('pad');
    for (const prefix of [SIG.slice(0, 6), SIG.slice(0, 4)])
      expect(String(e.body)).not.toContain(prefix);
    expect(e.message).not.toContain('abcd');
  });

  it('an email local part cut before its at-sign leaves no prefix of it', async () => {
    const e = await linkHostError(straddle('john.smith@corp.com', 7));
    expect(String(e.body)).toContain('pad');
    expect(String(e.body)).not.toContain('john.sm');
    expect(String(e.body)).not.toContain('john');
  });

  it('a body cut exactly at a token end keeps nothing it should not and still redacts whole secrets', async () => {
    const e = await linkHostError(`${'pad '.repeat(100)}${SIG} tail`);
    expect(String(e.body)).toBe(`${'pad '.repeat(100)}[REDACTED] tail`);
  });
});

describe('D20 a link query value with + is redacted in both its + and space forms', () => {
  const failWith = async (link: string, echo: string): Promise<ApiError> => {
    const f = fakeFetch(json(201, { id: 'e-1', download_link: link }), text(403, echo));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch });
    const e = (await client.lists
      .download('l-1', new WritableStream<Uint8Array>())
      .catch((x: unknown) => x)) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    return e;
  };
  it('a literal + in the link query: the + and space forms are redacted', async () => {
    const e = await failWith(
      'https://files.example.com/e-1.csv?sig=sig+a1b2',
      'bad sig+a1b2 / sig a1b2 end',
    );
    expect(e.body).toBe('bad [REDACTED] / [REDACTED] end');
    expect(JSON.stringify(e)).not.toContain('a1b2');
  });

  it('a %2B in the link query: the raw, + and space forms are redacted', async () => {
    const e = await failWith(
      'https://files.example.com/e-1.csv?sig=sig%2Ba1b2',
      'bad sig%2Ba1b2 / sig%2ba1b2 / sig+a1b2 / sig a1b2 end',
    );
    expect(e.body).toBe('bad [REDACTED] / [REDACTED] / [REDACTED] / [REDACTED] end');
    expect(JSON.stringify(e)).not.toContain('a1b2');
  });
});

describe('D20 amended: a link query value is a secret in five forms', () => {
  const CUT = 64 * 1024;
  const failWith = async (link: string, echo: string): Promise<ApiError> => {
    const f = fakeFetch(json(201, { id: 'e-1', download_link: link }), text(403, echo));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch });
    const e = (await client.lists
      .download('l-1', new WritableStream<Uint8Array>())
      .catch((x: unknown) => x)) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    return e;
  };
  /** The fragment appears nowhere an error surfaces: body, message, messages, String(e). */
  const expectNowhere = (e: ApiError, fragments: string[]): void => {
    const surfaces = [JSON.stringify(e.body), e.message, JSON.stringify(e.messages), String(e)];
    for (const s of surfaces) for (const frag of fragments) expect(s).not.toContain(frag);
  };

  it('form 5: a link ?sig=sig+a1b2 echoed as sig%2Ba1b2 is redacted', async () => {
    const e = await failWith(
      'https://files.example.com/e-1.csv?sig=sig+a1b2',
      'bad sig%2Ba1b2 end',
    );
    expect(e.body).toBe('bad [REDACTED] end');
    expectNowhere(e, ['a1b2']);
  });

  it('form 5: a link ?sig=ab+cd1x echoed as ab%2Bcd1x is redacted', async () => {
    const e = await failWith('https://files.example.com/e-1.csv?sig=ab+cd1x', 'bad ab%2Bcd1x end');
    expect(e.body).toBe('bad [REDACTED] end');
    expectNowhere(e, ['cd1x']);
  });

  it('form 5: a value with / echoed as ab%2Fcd12 is redacted', async () => {
    const e = await failWith('https://files.example.com/e-1.csv?sig=ab/cd12', 'bad ab%2Fcd12 end');
    expect(e.body).toBe('bad [REDACTED] end');
    expectNowhere(e, ['cd12']);
  });

  const MIXED = 'https://files.example.com/e-1.csv?sig=ab%2Bcd+ef12';
  const MIXED_FORMS = ['ab%2Bcd+ef12', 'ab+cd+ef12', 'ab+cd ef12', 'ab cd ef12', 'ab%2Bcd%2Bef12'];

  it('a mixed %2B and + value is redacted in each of its five forms (plain text)', async () => {
    const e = await failWith(MIXED, `x ${MIXED_FORMS.join(' / ')} end`);
    expect(e.body).toBe('x [REDACTED] / [REDACTED] / [REDACTED] / [REDACTED] / [REDACTED] end');
    expectNowhere(e, ['ef12']);
  });

  it('a mixed %2B and + value is redacted in each of its five forms (JSON body)', async () => {
    const e = await failWith(MIXED, JSON.stringify({ forms: MIXED_FORMS, note: 'ok' }));
    expect(e.body).toEqual({ forms: MIXED_FORMS.map(() => '[REDACTED]'), note: 'ok' });
    expectNowhere(e, ['ef12']);
  });

  it('a malformed % escape: raw and both lenient decodings are redacted, no throw, body not blanked', async () => {
    const e = await failWith(
      'https://files.example.com/e-1.csv?sig=ab%zzcd12+xy',
      'bad ab%zzcd12+xy / ab%zzcd12 xy end',
    );
    expect(e.body).toBe('bad [REDACTED] / [REDACTED] end');
    expectNowhere(e, ['cd12']);
  });

  it('a link-host body of 64 KiB + 100 x with no separator is kept as is, cut at the limit', async () => {
    const e = await failWith(
      'https://files.example.com/e-1.csv?X-Amz-Signature=abcd1234efgh',
      'x'.repeat(CUT + 100),
    );
    expect(e.body).toBe('x'.repeat(CUT));
  });
});

/** Redaction test gaps (Node). */
describe('D16 overlap merge is independent of secret order (shared corpus covers the cases)', () => {
  it('overlapping secrets give one placeholder in either order', () => {
    const a = redactText('xx abcd1234wxyz yy', ['abcd1234', '1234wxyz']);
    const b = redactText('xx abcd1234wxyz yy', ['1234wxyz', 'abcd1234']);
    expect(a).toBe('xx [REDACTED] yy');
    expect(b).toBe(a);
  });
  it('touching secrets stay two placeholders in either order', () => {
    expect(redactText('abcdefgh', ['abcd', 'efgh'])).toBe('[REDACTED][REDACTED]');
    expect(redactText('abcdefgh', ['efgh', 'abcd'])).toBe('[REDACTED][REDACTED]');
  });
});

describe('D18 literal placeholder protection is exact-case', () => {
  it.each([
    ['mail', 'a [e[REDACTED]] b'],
    ['MAIL', 'a [e[REDACTED]] b'],
    ['emai', 'a [[REDACTED]l] b'],
  ])('secret %s redacts inside a lookalike [email]', (v, expected) => {
    expect(red([v]).text('a [email] b')).toBe(expected);
  });
  it.each([
    ['redacted', 'a [[REDACTED]] b'],
    ['REDACTED', 'a [[REDACTED]] b'],
    ['edact', 'a [R[REDACTED]ed] b'],
  ])('secret %s redacts inside a lookalike [Redacted]', (v, expected) => {
    expect(red([v]).text('a [Redacted] b')).toBe(expected);
  });
  it.each(['mail', 'MAIL', 'emai'])('secret %s leaves an exact [EMAIL] untouched', (v) => {
    expect(red([v]).text('a [EMAIL] b')).toBe('a [EMAIL] b');
  });
  it.each(['redacted', 'REDACTED', 'edact'])(
    'secret %s leaves an exact [REDACTED] untouched',
    (v) => {
      expect(red([v]).text('a [REDACTED] b')).toBe('a [REDACTED] b');
    },
  );
  it('a secret equal to the placeholder text redacts it outside brackets and in a lookalike', () => {
    expect(red(['redacted']).text('redacted [Redacted]')).toBe('[REDACTED] [[REDACTED]]');
  });
});

describe('D17 dotted capital I keeps indices aligned', () => {
  it('redacts a secret that follows several İ characters at the right place', () => {
    expect(red(['abcd-secret']).text('İİİ abcd-secret tail')).toBe('İİİ [REDACTED] tail');
  });
  it('redacts a secret containing İ and leaves the following text intact', () => {
    expect(red(['İstanbul-7']).text('x İstanbul-7 yz')).toBe('x [REDACTED] yz');
  });
  it('İ does not match plain i (guard) and does not shift a later match', () => {
    expect(red(['İstanbul-7']).text('istanbul-7 İİ İstanbul-7')).toBe('istanbul-7 İİ [REDACTED]');
  });
});

describe('a __proto__ body key', () => {
  it('is kept as an own key, redacted inside, and does not pollute the prototype', () => {
    const e = err(400, '{"__proto__":{"a":"bob@acme.com"},"b":"bob@acme.com"}');
    const body = e.body as Record<string, unknown>;
    expect(Object.getPrototypeOf(body)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(body, '__proto__')).toBe(true);
    expect(JSON.stringify(body)).toBe('{"__proto__":{"a":"[EMAIL]"},"b":"[EMAIL]"}');
  });
  it('keys that collide after redaction do not touch the prototype next to a __proto__ key', () => {
    const e = err(400, '{"__proto__":{"x":"y"},"a@b.com":"1","c@d.com":"2"}');
    const body = e.body as Record<string, unknown>;
    expect(Object.getPrototypeOf(body)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(body, '__proto__')).toBe(true);
    expect(Object.keys(body).filter((k) => k !== '__proto__')).toEqual(['[EMAIL]']);
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'x')).toBe(false);
  });
  it('redactJson keeps an own __proto__ key', () => {
    const input = JSON.parse('{"__proto__":{"k":"abcd-secret"}}') as unknown;
    const out = redactJson(input, ['abcd-secret']) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(JSON.stringify(out)).toBe('{"__proto__":{"k":"[REDACTED]"}}');
  });
});

describe('raw %XX and + link query values', () => {
  const failWith = async (link: string, echo: string): Promise<ApiError> => {
    const f = fakeFetch(json(201, { id: 'e-1', download_link: link }), text(403, echo));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch });
    const e = (await client.lists
      .download('l-1', new WritableStream<Uint8Array>())
      .catch((x: unknown) => x)) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    return e;
  };
  const LINK = 'https://files.example.com/e-1.csv?';

  it('a percent-decoded echo of a %XX value is redacted', async () => {
    const e = await failWith(`${LINK}sig=ab%3Dcd%26ef12`, 'bad ab=cd&ef12 end');
    expect(e.body).toBe('bad [REDACTED] end');
  });
  it('a raw echo of a %XX value is redacted', async () => {
    const e = await failWith(`${LINK}sig=ab%3Dcd%26ef12`, 'bad ab%3Dcd%26ef12 end');
    expect(e.body).toBe('bad [REDACTED] end');
  });
  it('a lowercase-hex echo of a %XX value is redacted', async () => {
    const e = await failWith(`${LINK}sig=ab%3Dcd%26ef12`, 'bad ab%3dcd%26ef12 end');
    expect(e.body).toBe('bad [REDACTED] end');
  });
  it('a literal + in a raw value: raw, space and %2B echoes are redacted', async () => {
    const e = await failWith(`${LINK}t=xy+zz+1234`, 'a xy+zz+1234 b xy zz 1234 c xy%2Bzz%2B1234 d');
    expect(e.body).toBe('a [REDACTED] b [REDACTED] c [REDACTED] d');
  });
  it('the parameter names are not secrets (guard)', async () => {
    const e = await failWith(`${LINK}signature=ab%3Dcd%26ef12`, 'bad signature end');
    expect(e.body).toBe('bad signature end');
  });
});

describe('the link-host error stream is cancelled', () => {
  const LINK = 'https://files.example.com/e-1.csv?sig=abcd1234';
  const exportOk = () => json(201, { id: 'e-1', download_link: LINK });

  /** A 403 whose body is a hand-made reader, so cancel calls can be observed. */
  function stubbed(
    read: (signal: AbortSignal | undefined) => Promise<ReadableStreamReadResult<Uint8Array>>,
  ) {
    const cancel = vi.fn(async () => undefined);
    let signal: AbortSignal | undefined;
    const res = new Response('x', { status: 403, headers: { 'content-type': 'text/plain' } });
    Object.defineProperty(res, 'body', {
      value: { getReader: () => ({ read: () => read(signal), cancel, releaseLock() {} }) },
    });
    let n = 0;
    const fetchFn = vi.fn(async (_u: unknown, init?: RequestInit) => {
      n += 1;
      if (n === 1) return exportOk();
      signal = init?.signal ?? undefined;
      return res;
    });
    return { cancel, fetchFn };
  }
  const run = async (fetchFn: unknown, timeoutMs?: number) =>
    (await new EmailAwesome({
      apiKey: API_KEY,
      fetch: fetchFn as typeof fetch,
      timeoutMs,
      maxRetries: 0,
    } as ConstructorParameters<typeof EmailAwesome>[0]).lists
      .download('l-1', new WritableStream<Uint8Array>())
      .catch((x: unknown) => x)) as ApiError;

  it('cancels after a completed error read (done)', async () => {
    const { cancel, fetchFn } = stubbed(async () => ({ done: true, value: undefined }));
    const e = await run(fetchFn);
    expect(e).toBeInstanceOf(ApiError);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels when read() rejects, and the status-mapped error is kept', async () => {
    const { cancel, fetchFn } = stubbed(async () => {
      throw new Error('socket reset');
    });
    const e = await run(fetchFn);
    expect(e).toBeInstanceOf(ApiError);
    expect(e.httpStatus).toBe(403);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels when the read is aborted by the timeout', async () => {
    const { cancel, fetchFn } = stubbed(
      (signal) =>
        new Promise((_, reject) => {
          signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          );
        }),
    );
    const e = await run(fetchFn, 50);
    expect(e).toBeInstanceOf(ApiError);
    expect(e.httpStatus).toBe(403);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels a real stream that is larger than the cap', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(1024).fill(0x61));
      },
      cancel() {
        cancelled = true;
      },
    });
    let n = 0;
    const fetchFn = async () => {
      n += 1;
      return n === 1 ? exportOk() : new Response(stream, { status: 403 });
    };
    const e = await run(fetchFn);
    expect(e).toBeInstanceOf(ApiError);
    expect(cancelled).toBe(true);
  });
});
