import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigurationError, ConnectionError, EmailAwesome } from '../../src/index.js';
import { API_KEY, fakeFetch, fakeSleep, json } from '../helpers/fake-fetch.js';

// Node core parity hardening (parity with the Python SDK).

function configError(fn: () => unknown): Error {
  let thrown: unknown;
  try {
    fn();
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeInstanceOf(ConfigurationError);
  return thrown as Error;
}

const safeGet = { method: 'GET', path: '/api/billing/me', safe: true } as const;
const unsafePost = {
  method: 'POST',
  path: '/api/validations/email_validation',
  safe: false,
  body: { email: 'a@b.co' },
} as const;

describe('base URL validation', () => {
  beforeEach(() => {
    delete process.env['EMAIL_AWESOME_API_KEY'];
  });

  it.each([
    'http://api.emailawesome.com',
    'http://example.com',
    'http://localhost.evil.com',
    'http://127.0.0.1.evil.com',
    'http://[::2]:3000',
    'ftp://localhost',
  ])('rejects %s without sending a request', (baseUrl) => {
    const { fetch, calls } = fakeFetch(json(200, {}));
    configError(() => new EmailAwesome({ apiKey: API_KEY, baseUrl, fetch }));
    expect(calls).toHaveLength(0);
  });

  it.each([
    'https://api.example.com?x=1',
    'https://api.example.com/?x=1',
    'https://api.example.com/?',
    'https://api.example.com/v1#frag',
    'https://api.example.com/#',
    'https://user@api.example.com',
    'https://user:s3cretpw@api.example.com',
    'http://localhost:3001?x=1',
    'http://user:s3cretpw@localhost:3001',
  ])('rejects %s (query, fragment or userinfo) without sending a request', (baseUrl) => {
    const { fetch, calls } = fakeFetch(json(200, {}));
    const err = configError(() => new EmailAwesome({ apiKey: API_KEY, baseUrl, fetch }));
    expect(err.message).not.toContain('s3cretpw');
    expect(calls).toHaveLength(0);
  });

  it.each([
    'http://localhost:3001',
    'http://127.0.0.1:8080',
    'http://[::1]:3000',
    'https://api.example.com',
    'https://api.example.com/base/',
  ])('accepts %s', (baseUrl) => {
    const { fetch } = fakeFetch(json(200, {}));
    expect(() => new EmailAwesome({ apiKey: API_KEY, baseUrl, fetch })).not.toThrow();
  });
});

describe('API key character validation', () => {
  const saved = process.env['EMAIL_AWESOME_API_KEY'];
  afterEach(() => {
    if (saved === undefined) delete process.env['EMAIL_AWESOME_API_KEY'];
    else process.env['EMAIL_AWESOME_API_KEY'] = saved;
  });

  it.each([
    ['newline', 'ea_SECRETPART\ninjected'],
    ['carriage return', 'ea_SECRETPART\rinjected'],
    ['NUL', 'ea_SECRETPART\u0000x'],
    ['tab', 'ea_SECRETPART\tx'],
    ['DEL', 'ea_SECRETPART\u007fx'],
    ['non-ASCII letter', 'ea_SECRETPART_é'],
    ['bidi override', 'ea_SECRETPART\u202Ex'],
    ['emoji', 'ea_SECRETPART_\u{1F511}'],
  ])('rejects a key with %s and does not echo it', (_label, apiKey) => {
    const { fetch, calls } = fakeFetch(json(200, {}));
    const err = configError(() => new EmailAwesome({ apiKey, fetch }));
    expect(err.message).not.toContain('SECRETPART');
    expect(err.message).not.toContain(apiKey);
    expect(calls).toHaveLength(0);
  });

  it('applies the same validation to the environment key', () => {
    process.env['EMAIL_AWESOME_API_KEY'] = 'ea_SECRETPART\u0001x';
    const { fetch } = fakeFetch(json(200, {}));
    const err = configError(() => new EmailAwesome({ fetch }));
    expect(err.message).not.toContain('SECRETPART');
  });

  it('still accepts a plain printable ASCII key', () => {
    const { fetch } = fakeFetch(json(200, {}));
    expect(() => new EmailAwesome({ apiKey: API_KEY, fetch })).not.toThrow();
  });
});

describe('timeoutMs and maxRetries validation', () => {
  it.each([
    ['negative', -1],
    ['zero', 0],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['absurd (1e12)', 1e12],
    ['unsafe integer', Number.MAX_SAFE_INTEGER],
  ])('rejects timeoutMs %s', (_l, timeoutMs) => {
    const { fetch, calls } = fakeFetch(json(200, {}));
    configError(() => new EmailAwesome({ apiKey: API_KEY, fetch, timeoutMs }));
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['negative', -1],
    ['NaN', Number.NaN],
    ['non-integer', 1.5],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['absurd (1000)', 1000],
    ['absurd (1e9)', 1e9],
  ])('rejects maxRetries %s', (_l, maxRetries) => {
    const { fetch, calls } = fakeFetch(json(200, {}));
    configError(() => new EmailAwesome({ apiKey: API_KEY, fetch, maxRetries }));
    expect(calls).toHaveLength(0);
  });

  it('rejects non-number values', () => {
    const { fetch } = fakeFetch(json(200, {}));
    configError(() => new EmailAwesome({ apiKey: API_KEY, fetch, timeoutMs: '5' as never }));
    configError(() => new EmailAwesome({ apiKey: API_KEY, fetch, maxRetries: '2' as never }));
  });

  it('accepts sane values, including maxRetries 0', () => {
    const { fetch } = fakeFetch(json(200, {}));
    expect(
      () => new EmailAwesome({ apiKey: API_KEY, fetch, timeoutMs: 1000, maxRetries: 0 }),
    ).not.toThrow();
    expect(
      () => new EmailAwesome({ apiKey: API_KEY, fetch, timeoutMs: 120_000, maxRetries: 5 }),
    ).not.toThrow();
  });
});

describe('Retry-After HTTP-date form', () => {
  const NOW = new Date('2026-11-24T12:00:00Z');
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function run(retryAfter: string, status = 429) {
    const f = fakeFetch(json(status, {}, { 'retry-after': retryAfter }), json(200, {}));
    const s = fakeSleep();
    const client = new EmailAwesome({
      apiKey: API_KEY,
      fetch: f.fetch,
      sleep: s.sleep,
      random: () => 1,
    });
    return client._request(safeGet).then(() => s.delays);
  }

  it('honours a future HTTP-date (IMF-fixdate) instead of the jittered delay', async () => {
    // now + 3 s; jittered delay for retry 0 with random()=1 would be 500 ms
    expect(await run('Tue, 24 Nov 2026 12:00:03 GMT')).toEqual([3000]);
  });

  it('caps an HTTP-date far in the future at 8 s', async () => {
    expect(await run('Tue, 24 Nov 2026 13:00:00 GMT', 503)).toEqual([8000]);
  });

  it.each([
    ['a past date', 'Mon, 23 Nov 2026 12:00:00 GMT'],
    ['an invalid date', 'Foo, 99 Zzz 2026 99:99:99 GMT'],
    ['a non-date string', 'tomorrow-ish'],
  ])('falls back to backoff for %s', async (_l, value) => {
    expect(await run(value)).toEqual([500]);
  });
});

describe('ConnectionError redacted cause code', () => {
  function networkError(cause: unknown): Error {
    const e = new TypeError('fetch failed');
    (e as { cause?: unknown }).cause = cause;
    return e;
  }

  async function failWith(cause: unknown, req: typeof safeGet | typeof unsafePost) {
    const f = fakeFetch(networkError(cause));
    const client = new EmailAwesome({
      apiKey: API_KEY,
      fetch: f.fetch,
      sleep: fakeSleep().sleep,
      random: () => 1,
    });
    return client._request(req).then(
      () => {
        throw new Error('expected rejection');
      },
      (e: unknown) => e as ConnectionError & { code?: string },
    );
  }

  const leaky = Object.assign(new Error(`connect failed for ${API_KEY} user@example.com`), {
    code: 'ECONNRESET',
  });

  it.each([
    ['safe (after retries)', safeGet],
    ['unsafe', unsafePost],
  ] as const)('keeps code ECONNRESET on a %s request failure', async (_l, req) => {
    const err = await failWith(leaky, req);
    expect(err).toBeInstanceOf(ConnectionError);
    expect(err.code).toBe('ECONNRESET');
  });

  it('carries no message text from the cause', async () => {
    const err = await failWith(leaky, unsafePost);
    const dump = `${err.message}\n${err.stack ?? ''}\n${JSON.stringify(err)}`;
    expect(dump).not.toContain(API_KEY);
    expect(dump).not.toContain('user@example.com');
    expect(dump).not.toContain('connect failed');
    const cause = (err as { cause?: { message?: string } }).cause;
    expect(cause?.message ?? '').not.toContain('user@example.com');
  });

  it('drops a code that is not a plain upper-case errno token', async () => {
    const err = await failWith(
      Object.assign(new Error('x'), { code: `bad ${API_KEY} user@example.com` }),
      unsafePost,
    );
    expect(err).toBeInstanceOf(ConnectionError);
    expect(err.code).toBeUndefined();
  });

  it('has no code when the failure has no cause', async () => {
    const f = fakeFetch(new TypeError('fetch failed'));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch });
    const err = (await client._request(unsafePost).catch((e: unknown) => e)) as ConnectionError & {
      code?: string;
    };
    expect(err).toBeInstanceOf(ConnectionError);
    expect(err.code).toBeUndefined();
  });
});
