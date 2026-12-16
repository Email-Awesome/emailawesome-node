import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigurationError } from '../../src/errors.js';
import { resolveApiKey, resolveBaseUrl } from '../../src/config.js';
import { ConnectionError, EmailAwesome, RateLimitedError } from '../../src/index.js';
import { parseRetryAfter } from '../../src/retry.js';
import { API_KEY, fakeFetch, fakeSleep, json } from '../helpers/fake-fetch.js';

// Parity: Retry-After whole-second table, normalised base URL, class names in a
// minified bundle, and the ConnectionError.code grammar.

const NOW = new Date('2026-11-24T12:00:00Z');

describe('parseRetryAfter table (whole seconds, bounded to one day)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('digits-only delta is returned as is (guard)', () => {
    expect(parseRetryAfter('120')).toBe(120);
    expect(parseRetryAfter('0')).toBe(0);
  });

  it('a fractional delta counts as absent', () => {
    expect(parseRetryAfter('1.5')).toBeUndefined();
  });

  it('a 400-digit delta gives 86400, never Infinity', () => {
    expect(parseRetryAfter('9'.repeat(400))).toBe(86_400);
  });

  it('an HTTP-date 90.4 s ahead gives 91 whole seconds', () => {
    // HTTP-dates carry whole seconds, so put the fake clock 400 ms before a whole second.
    vi.setSystemTime(new Date('2026-11-24T11:59:59.600Z'));
    expect(parseRetryAfter('Tue, 24 Nov 2026 12:01:30 GMT')).toBe(91);
  });

  it('an HTTP-date two days ahead gives 86400', () => {
    const date = new Date(NOW.getTime() + 2 * 86_400_000).toUTCString();
    expect(parseRetryAfter(date)).toBe(86_400);
  });

  it('an HTTP-date one hour ahead gives 3600 (guard)', () => {
    expect(parseRetryAfter('Tue, 24 Nov 2026 13:00:00 GMT')).toBe(3600);
  });

  it('a past HTTP-date counts as absent (guard)', () => {
    expect(parseRetryAfter('Tue, 24 Nov 2026 11:00:00 GMT')).toBeUndefined();
  });

  it.each(['-5', '+5', '5s', '1e3', '1_0'])(
    'a signed or junk delta %j counts as absent (guard)',
    (v) => {
      expect(parseRetryAfter(v)).toBeUndefined();
    },
  );

  it('a delta of 86401 is bounded to 86400', () => {
    expect(parseRetryAfter('86401')).toBe(86_400);
  });

  it('a delta with surrounding whitespace counts as absent', () => {
    expect(parseRetryAfter('  120 ')).toBeUndefined();
  });

  it('an HTTP-date equal to now counts as absent (guard)', () => {
    expect(parseRetryAfter(NOW.toUTCString())).toBeUndefined();
  });

  it('a past RFC 850 date counts as absent (guard)', () => {
    expect(parseRetryAfter('Sunday, 06-Nov-94 08:49:37 GMT')).toBeUndefined();
  });

  it('a past asctime date counts as absent (guard)', () => {
    expect(parseRetryAfter('Sun Nov  6 08:49:37 1994')).toBeUndefined();
  });

  it('an asctime date is read as UTC whatever the process time zone', () => {
    const previous = process.env['TZ'];
    process.env['TZ'] = 'America/New_York';
    try {
      vi.setSystemTime(new Date('1994-11-06T08:49:07Z'));
      expect(parseRetryAfter('Sun Nov  6 08:49:37 1994')).toBe(30);
    } finally {
      if (previous === undefined) delete process.env['TZ'];
      else process.env['TZ'] = previous;
    }
  });

  it('an RFC 850 date is parsed', () => {
    vi.setSystemTime(new Date('1994-11-06T08:49:07Z'));
    expect(parseRetryAfter('Sunday, 06-Nov-94 08:49:37 GMT')).toBe(30);
  });

  it('an asctime date is parsed', () => {
    vi.setSystemTime(new Date('1994-11-06T08:49:07Z'));
    expect(parseRetryAfter('Sun Nov  6 08:49:37 1994')).toBe(30);
  });

  it('an IMF-fixdate is parsed (guard)', () => {
    vi.setSystemTime(new Date('1994-11-06T08:49:07Z'));
    expect(parseRetryAfter('Sun, 06 Nov 1994 08:49:37 GMT')).toBe(30);
  });

  it('garbage counts as absent (guard)', () => {
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});

describe('parseRetryAfter HTTP-date details (shared parity rows)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('RFC 850 year 70 with a 2026 clock is 2070 (86400)', () => {
    expect(parseRetryAfter('Thursday, 01-Jan-70 00:00:00 GMT')).toBe(86_400);
  });

  it('RFC 850 year 60 with a 2026 clock is 2060 (86400)', () => {
    expect(parseRetryAfter('Thursday, 01-Jan-60 00:00:00 GMT')).toBe(86_400);
  });

  it('RFC 850 year 05 with a 2060 clock is 2105 (86400)', () => {
    vi.setSystemTime(new Date('2060-06-01T00:00:00Z'));
    expect(parseRetryAfter('Friday, 01-Jan-05 00:00:00 GMT')).toBe(86_400);
  });

  it('a non-existent date (31 Feb) counts as absent', () => {
    expect(parseRetryAfter('Sun, 31 Feb 2027 00:00:00 GMT')).toBeUndefined();
    expect(parseRetryAfter('Sunday, 31-Feb-27 00:00:00 GMT')).toBeUndefined();
    expect(parseRetryAfter('Sun Feb 31 00:00:00 2027')).toBeUndefined();
  });

  it.each([
    ['RFC 850 Funday', 'Funday, 06-Nov-94 08:49:37 GMT'],
    ['IMF Xyz', 'Xyz, 06 Nov 1994 08:49:37 GMT'],
    ['IMF long name', 'Sunday, 06 Nov 1994 08:49:37 GMT'],
    ['asctime Fun', 'Fun Nov  6 08:49:37 1994'],
  ])('invalid weekday name counts as absent: %s', (_n, value) => {
    vi.setSystemTime(new Date('1994-11-06T08:49:07Z'));
    expect(parseRetryAfter(value)).toBeUndefined();
  });

  it.each([
    ['IMF +999999999', 'Sun, 06 Nov +999999999 08:49:37 GMT'],
    ['IMF 99999', 'Sun, 06 Nov 99999 08:49:37 GMT'],
    ['IMF 94', 'Sun, 06 Nov 94 08:49:37 GMT'],
    ['asctime +999999999', 'Sun Nov  6 08:49:37 +999999999'],
    ['asctime 99999', 'Sun Nov  6 08:49:37 99999'],
    ['asctime 94', 'Sun Nov  6 08:49:37 94'],
  ])('year not exactly 4 unsigned digits counts as absent: %s', (_n, value) => {
    vi.setSystemTime(new Date('1994-11-06T08:49:07Z'));
    expect(parseRetryAfter(value)).toBeUndefined();
  });

  it('a mismatched but valid weekday name is tolerated (guard)', () => {
    vi.setSystemTime(new Date('1994-11-06T08:49:07Z'));
    expect(parseRetryAfter('Mon, 06 Nov 1994 08:49:37 GMT')).toBe(30);
    expect(parseRetryAfter('Monday, 06-Nov-94 08:49:37 GMT')).toBe(30);
    expect(parseRetryAfter('Mon Nov  6 08:49:37 1994')).toBe(30);
  });

  it('RFC 850 window compares full timestamps: December 76 vs a late-November 2026 clock is 1976 (absent)', () => {
    vi.setSystemTime(new Date('2026-11-25T00:00:00Z'));
    expect(parseRetryAfter('Tuesday, 01-Dec-76 00:00:00 GMT')).toBeUndefined();
  });

  it('RFC 850 window compares full timestamps: November 76 vs a late-November 2026 clock is 2076 (86400)', () => {
    vi.setSystemTime(new Date('2026-11-25T00:00:00Z'));
    expect(parseRetryAfter('Monday, 01-Nov-76 00:00:00 GMT')).toBe(86_400);
  });

  it('RFC 850 year 30 in January with a mid-2080 clock is 2130 (86400)', () => {
    vi.setSystemTime(new Date('2080-06-01T00:00:00Z'));
    expect(parseRetryAfter('Tuesday, 01-Jan-30 00:00:00 GMT')).toBe(86_400);
  });

  it('RFC 850 year 30 in December with a mid-2080 clock is 2030 (absent)', () => {
    vi.setSystemTime(new Date('2080-06-01T00:00:00Z'));
    expect(parseRetryAfter('Sunday, 01-Dec-30 00:00:00 GMT')).toBeUndefined();
  });

  it.each([
    ['month nov', 'Sun, 06 nov 1994 08:49:37 GMT'],
    ['month NOV', 'Sun, 06 NOV 1994 08:49:37 GMT'],
    ['weekday sun', 'sun, 06 Nov 1994 08:49:37 GMT'],
    ['second 60', 'Sun, 06 Nov 1994 08:49:60 GMT'],
    ['hour 24', 'Sun, 06 Nov 1994 24:49:37 GMT'],
    ['lower-case gmt', 'Sun, 06 Nov 1994 08:49:37 gmt'],
  ])('strict IMF parsing counts as absent: %s', (_n, value) => {
    vi.setSystemTime(new Date('1994-11-06T08:49:07Z'));
    expect(parseRetryAfter(value)).toBeUndefined();
  });

  it.each([
    ['space-padded day', 'Sun Nov  6 08:49:37 1994'],
    ['zero-padded day', 'Sun Nov 06 08:49:37 1994'],
  ])('asctime accepts a %s (guard)', (_n, value) => {
    vi.setSystemTime(new Date('1994-11-06T08:49:07Z'));
    expect(parseRetryAfter(value)).toBe(30);
  });
});

describe('retry sleep stays within 8 s (guard)', () => {
  it.each(['3600', '9'.repeat(400)])('Retry-After %s sleeps at most 8000 ms', async (value) => {
    const f = fakeFetch(json(429, {}, { 'retry-after': value }), json(200, {}));
    const s = fakeSleep();
    const client = new EmailAwesome({
      apiKey: API_KEY,
      fetch: f.fetch,
      sleep: s.sleep,
      random: () => 1,
    });
    await client._request({ method: 'GET', path: '/api/billing/me', safe: true });
    expect(s.delays.length).toBe(1);
    expect(Math.max(...s.delays)).toBeLessThanOrEqual(8000);
  });

  it('a surfaced retryAfter is whole seconds and bounded to one day', async () => {
    const f = fakeFetch(json(429, {}, { 'retry-after': '9'.repeat(400) }));
    const client = new EmailAwesome({
      apiKey: API_KEY,
      fetch: f.fetch,
      sleep: fakeSleep().sleep,
      random: () => 1,
    });
    const err = await client
      ._request({
        method: 'POST',
        path: '/api/validations/email_validation',
        safe: false,
        body: { email: 'a@b.co' },
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryAfter).toBe(86_400);
  });
});

describe('normalised base URL is returned', () => {
  it('resolveBaseUrl lower-cases scheme and host and drops the trailing slash', () => {
    expect(resolveBaseUrl('HTTPS://Api.Example.com/')).toBe('https://api.example.com');
  });

  it('the client uses the normalised form', () => {
    const client = new EmailAwesome({ apiKey: API_KEY, baseUrl: 'HTTPS://Api.Example.com/' });
    expect(client.toJSON()).toEqual({ baseUrl: 'https://api.example.com' });
  });

  it('a plain base URL keeps its path without a trailing slash (guard)', () => {
    expect(resolveBaseUrl('https://api.example.com/v1/')).toBe('https://api.example.com/v1');
    expect(resolveBaseUrl(undefined)).toBe('https://api.emailawesome.com');
  });
});

describe('class names survive a minified build', () => {
  let OUT = '';
  let built: typeof import('../../src/index.js');

  beforeAll(async () => {
    OUT = mkdtempSync(join(tmpdir(), 'ea-node-build-'));
    execFileSync('npm', ['run', 'build', '--', '--minify', '--out-dir', OUT], {
      cwd: process.cwd(),
      stdio: 'pipe',
    });
    writeFileSync(join(OUT, 'package.json'), '{"type":"module"}');
    built = (await import(pathToFileURL(join(OUT, 'index.js')).href)) as typeof built;
  }, 180_000);

  afterAll(() => {
    if (OUT !== '') rmSync(OUT, { recursive: true, force: true });
  });

  it('err.name is the class name', () => {
    expect(new built.ConfigurationError('x').name).toBe('ConfigurationError');
    expect(new built.ConnectionError('x').name).toBe('ConnectionError');
    expect(new built.TimeoutError('x').name).toBe('TimeoutError');
  });

  it('instanceof works across the class hierarchy', () => {
    const err = new built.ConnectionError('x');
    expect(err).toBeInstanceOf(built.ConnectionError);
    expect(err).toBeInstanceOf(built.EmailAwesomeError);
    expect(err).not.toBeInstanceOf(built.TimeoutError);
    expect(err).toBeInstanceOf(Error);
  });

  it('a source-class instance is recognised by the built class by name', () => {
    expect(new ConnectionError('x')).toBeInstanceOf(built.ConnectionError);
  });
});

describe('ConnectionError.code grammar: E-codes and UND_ERR_ codes, at most 64 characters', () => {
  async function codeFor(code: string): Promise<string | undefined> {
    const e = new TypeError('fetch failed');
    (e as { cause?: unknown }).cause = Object.assign(new Error('boom'), { code });
    const client = new EmailAwesome({
      apiKey: API_KEY,
      fetch: fakeFetch(e).fetch,
      sleep: fakeSleep().sleep,
      random: () => 1,
    });
    const err = await client
      ._request({
        method: 'POST',
        path: '/api/validations/email_validation',
        safe: false,
        body: { email: 'a@b.co' },
      })
      .then(
        () => undefined,
        (x: unknown) => x as ConnectionError,
      );
    expect(err).toBeInstanceOf(ConnectionError);
    return err?.code;
  }

  it.each([
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ENOTFOUND',
    'UND_ERR_SOCKET',
    'UND_ERR_CONNECT_TIMEOUT',
    'EAI_AGAIN',
    'E2BIG',
    'ERR_INVALID_URL',
    'ERR_SSL_PROTOCOL_ERROR',
  ])('exposes %s (guard)', async (code) => {
    expect(await codeFor(code)).toBe(code);
  });

  it.each(['UND_ERR_X9', 'FOO', 'E', 'UND_ERR_', 'UND_ERR'])('drops %s', async (code) => {
    expect(await codeFor(code)).toBeUndefined();
  });

  it('exposes a 64-character E-code (guard)', async () => {
    const code = `E${'A'.repeat(63)}`;
    expect(await codeFor(code)).toBe(code);
  });

  it.each(['econnreset', 'ECONN RESET', 'ECONNRESET\n', 'EXX-1', `E${'A'.repeat(64)}`])(
    'drops %j (guard)',
    async (code) => {
      expect(await codeFor(code)).toBeUndefined();
    },
  );
});

describe('configuration table', () => {
  const make = (extra: Record<string, unknown>): EmailAwesome =>
    new EmailAwesome({ apiKey: API_KEY, fetch: fakeFetch(json(200, {})).fetch, ...extra });

  it('a base URL with userinfo is a ConfigurationError (guard)', () => {
    expect(() => make({ baseUrl: 'https://user:pw@api.example.com' })).toThrow(ConfigurationError);
    expect(() => make({ baseUrl: 'https://user@api.example.com' })).toThrow(ConfigurationError);
  });

  it('an API key is trimmed and accepted', () => {
    expect(() => new EmailAwesome({ apiKey: '  ea_key  ' })).not.toThrow();
    expect(resolveApiKey('  ea_key  ')).toBe('ea_key');
  });

  it('an API key with an inner space is a ConfigurationError (guard)', () => {
    expect(() => new EmailAwesome({ apiKey: 'ea key' })).toThrow(ConfigurationError);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 2_147_483_648])(
    'timeoutMs %s is a ConfigurationError (guard)',
    (timeoutMs) => {
      expect(() => make({ timeoutMs })).toThrow(ConfigurationError);
    },
  );

  it('timeoutMs of 2147483.647 s is accepted (guard)', () => {
    expect(() => make({ timeoutMs: 2_147_483_647 })).not.toThrow();
  });

  it.each([-1, 11, 1.5])('maxRetries %s is a ConfigurationError (guard)', (maxRetries) => {
    expect(() => make({ maxRetries })).toThrow(ConfigurationError);
  });

  it.each([0, 10])('maxRetries %s is accepted (guard)', (maxRetries) => {
    expect(() => make({ maxRetries })).not.toThrow();
  });
});
