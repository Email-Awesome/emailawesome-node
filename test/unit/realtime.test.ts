/**
 * Interface the realtime resource must implement:
 * client.realtime.validate(email: string, options?: { extended?: boolean }): Promise<RealtimeResult>
 * - standard (extended absent or false): POST /api/validations/email_validation/realtime/direct, timeout 15 000 ms
 * - extended (extended === true): POST .../realtime/direct/extended, timeout 40 000 ms
 * - both timeouts are independent of the client `timeoutMs`; never retried (maxRetries ignored)
 * - local validation, before any request: a blank/non-string email or a non-boolean `extended` throws BadRequestError
 * RealtimeResult (exported type from src/index.ts, as is MxRecord):
 * { emailAddress?, status?, classification?: string (open, unknown values kept raw), mxRecords: MxRecord[] ([] when
 * absent), validator?, domain?, rootDomain?, inferredEmailProvider?: string, ips: string[] ([] when absent),
 * raw: Record<string, unknown> (the wire object, unknown fields kept) }
 * MxRecord: { pref?: number; hostname?: string }
 * `Realtime` class type exported from src/index.ts (like Validations, Lists).
 * Timeout proof without waiting: the transport rejects when the request signal fires; fake timers drive the clock, and
 * AbortSignal.timeout is routed onto the fake clock, so an implementation may use either AbortSignal.timeout(ms) or
 * setTimeout + AbortController. The request must carry an AbortSignal (init.signal).
 */
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  BadRequestError,
  ConnectionError,
  EmailAwesome,
  RateLimitedError,
  ServerError,
  TimeoutError,
  type MxRecord,
  type RealtimeResult,
} from '../../src/index.js';
import { API_KEY, fakeFetch, fakeSleep, json, type Step } from '../helpers/fake-fetch.js';

const EMAIL = 'jane.secret@example.com';
const DIRECT = '/api/validations/email_validation/realtime/direct';
const EXTENDED = `${DIRECT}/extended`;

const wire = {
  email_address: EMAIL,
  status: 'COMPLETE',
  classification: 'VALID',
  mx_records: [
    { pref: 10, hostname: 'mx1.example.com' },
    { pref: 20, hostname: 'mx2.example.com' },
  ],
  validator: 'smtp',
  domain: 'example.com',
  root_domain: 'example.com',
  inferred_email_provider: 'google',
  ips: ['1.2.3.4', '5.6.7.8'],
};

function make(steps: Step[], options: { timeoutMs?: number; maxRetries?: number } = {}) {
  const f = fakeFetch(...steps);
  const s = fakeSleep();
  const client = new EmailAwesome({
    apiKey: API_KEY,
    fetch: f.fetch,
    sleep: s.sleep,
    random: () => 0,
    ...options,
  });
  return { client, ...f, ...s };
}

const pathOf = (url: string | undefined): string => new URL(url ?? '').pathname;

describe('realtime.validate: requests', () => {
  it('standard mode POSTs to /direct with a body of exactly {email_address}', async () => {
    const { client, calls } = make([json(200, wire)]);
    await client.realtime.validate(EMAIL);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.method).toBe('POST');
    expect(pathOf(calls[0]?.url)).toBe(DIRECT);
    expect(calls[0]?.headers.get('x-api-key')).toBe(API_KEY);
    expect(calls[0]?.headers.get('content-type')).toBe('application/json');
    expect(calls[0]?.init.body).toBe(JSON.stringify({ email_address: EMAIL }));
  });

  it('extended: false is the standard mode', async () => {
    const { client, calls } = make([json(200, wire)]);
    await client.realtime.validate(EMAIL, { extended: false });
    expect(pathOf(calls[0]?.url)).toBe(DIRECT);
  });

  it('extended mode POSTs to /direct/extended with a body of exactly {email_address}', async () => {
    const { client, calls } = make([json(200, wire)]);
    await client.realtime.validate(EMAIL, { extended: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.method).toBe('POST');
    expect(pathOf(calls[0]?.url)).toBe(EXTENDED);
    expect(calls[0]?.init.body).toBe(JSON.stringify({ email_address: EMAIL }));
  });
});

describe('realtime.validate: client timeouts (15 s standard, 40 s extended)', () => {
  let timeoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    // Route AbortSignal.timeout onto the fake clock so no test waits for real time.
    timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const c = new AbortController();
      setTimeout(() => c.abort(new DOMException('The operation timed out.', 'TimeoutError')), ms);
      return c.signal;
    });
  });
  afterEach(() => {
    timeoutSpy.mockRestore();
    vi.useRealTimers();
  });

  /** A transport that never answers and rejects with the signal's reason when it fires. */
  function hangingClient(options: { timeoutMs?: number; maxRetries?: number } = {}) {
    const calls: { url: string; signal: AbortSignal | undefined }[] = [];
    const sleeps: number[] = [];
    const fetchImpl = ((input: string | URL, init: RequestInit = {}) => {
      calls.push({ url: String(input), signal: init.signal ?? undefined });
      return new Promise<Response>((_resolve, reject) => {
        const signal = init.signal;
        if (!signal) return; // no signal: hangs forever, test fails by assertion below
        const onAbort = (): void => reject(signal.reason as Error);
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
    }) as unknown as typeof fetch;
    const client = new EmailAwesome({
      apiKey: API_KEY,
      fetch: fetchImpl,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      random: () => 0,
      ...options,
    });
    return { client, calls, sleeps };
  }

  async function settle(p: Promise<unknown>): Promise<{ done: boolean; error?: unknown }> {
    let state: { done: boolean; error?: unknown } = { done: false };
    p.then(
      () => (state = { done: true }),
      (error: unknown) => (state = { done: true, error }),
    );
    // Flush the microtask queue far enough for chained promises (.catch, .then) to settle.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    return state;
  }

  it.each([
    ['standard', undefined, 15000],
    ['extended', { extended: true }, 40000],
  ])(
    '%s mode times out at exactly its client timeout, whatever the client default',
    async (_m, opts, ms) => {
      const { client, calls, sleeps } = hangingClient({ timeoutMs: 200, maxRetries: 3 });
      const outcome = (async () => {
        try {
          await client.realtime.validate(EMAIL, opts);
          return undefined;
        } catch (e) {
          return e;
        }
      })();
      let finished = false;
      void outcome.then(() => (finished = true));

      await vi.advanceTimersByTimeAsync(Number(ms) - 1);
      expect(finished).toBe(false);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);

      await vi.advanceTimersByTimeAsync(1);
      const err = await outcome;
      expect(err).toBeInstanceOf(TimeoutError);
      expect(err).not.toBeInstanceOf(ConnectionError);
      expect((err as TimeoutError).message).not.toContain(EMAIL);
      expect((err as TimeoutError).message).not.toContain('jane.secret');
      expect(inspect(err)).not.toContain('jane.secret');
      expect(calls).toHaveLength(1); // never retried
      expect(sleeps).toEqual([]);
    },
  );

  it('a client default longer than 15 s does not lengthen the standard realtime timeout', async () => {
    const { client } = hangingClient({ timeoutMs: 120_000 });
    const outcome = client.realtime.validate(EMAIL).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toBeInstanceOf(TimeoutError);
  });

  it('other operations keep the configured client default timeout', async () => {
    const { client } = hangingClient({ timeoutMs: 200, maxRetries: 0 });
    const outcome = client.validations.get('v-1').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(200);
    expect(await outcome).toBeInstanceOf(TimeoutError);
  });

  it('settle reports a settled promise as done, including one derived with .catch()', async () => {
    const boom = new Error('boom');
    expect(await settle(Promise.resolve(1))).toEqual({ done: true });
    expect(await settle(Promise.reject(boom))).toEqual({ done: true, error: boom });
    expect(await settle(Promise.reject(boom).catch((e: unknown) => e))).toEqual({ done: true });
    expect(
      await settle(
        Promise.resolve()
          .then(() => 1)
          .then(() => 2),
      ),
    ).toEqual({ done: true });
    expect((await settle(new Promise(() => undefined))).done).toBe(false);
  });

  it('settles only when the timeout fires (helper sanity)', async () => {
    const { client } = hangingClient();
    const p = client.realtime.validate(EMAIL).catch((e: unknown) => e);
    expect((await settle(p)).done).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await p).toBeInstanceOf(TimeoutError);
  });
});

describe('realtime.validate: never retried', () => {
  it.each([429, 502, 503, 504])('status %i makes exactly one call (both modes)', async (status) => {
    for (const opts of [undefined, { extended: true }]) {
      const { client, calls, delays } = make([json(status, { message: 'x' }), json(200, wire)], {
        maxRetries: 3,
      });
      const err = await client.realtime.validate(EMAIL, opts).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(status === 429 ? RateLimitedError : ServerError);
      expect(calls).toHaveLength(1);
      expect(delays).toEqual([]);
    }
  });

  it('a network error makes exactly one call and is a ConnectionError', async () => {
    const { client, calls, delays } = make([new TypeError('fetch failed'), json(200, wire)]);
    const err = await client.realtime.validate(EMAIL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it('the email never appears in a ConnectionError message, string form or cause', async () => {
    const { client } = make([
      new TypeError(`fetch failed for ${EMAIL}`, { cause: new Error(EMAIL) }),
    ]);
    const err = (await client.realtime
      .validate(EMAIL, { extended: true })
      .catch((e: unknown) => e)) as ConnectionError;
    expect(err).toBeInstanceOf(ConnectionError);
    expect(err.message).not.toContain(EMAIL);
    expect(err.message).not.toContain('jane.secret');
    expect(String(err)).not.toContain('jane.secret');
    expect(inspect(err, { depth: 10 })).not.toContain('jane.secret');
    expect(err.cause).toBeUndefined();
  });
});

describe('realtime.validate: result', () => {
  it('is typed RealtimeResult with every field', async () => {
    const { client } = make([json(200, wire)]);
    const r: RealtimeResult = await client.realtime.validate(EMAIL);
    expect(r.emailAddress).toBe(EMAIL);
    expect(r.status).toBe('COMPLETE');
    expect(r.classification).toBe('VALID');
    const mx: MxRecord[] = r.mxRecords;
    expect(mx).toEqual([
      { pref: 10, hostname: 'mx1.example.com' },
      { pref: 20, hostname: 'mx2.example.com' },
    ]);
    expect(r.validator).toBe('smtp');
    expect(r.domain).toBe('example.com');
    expect(r.rootDomain).toBe('example.com');
    expect(r.inferredEmailProvider).toBe('google');
    expect(r.ips).toEqual(['1.2.3.4', '5.6.7.8']);
    expect(r.raw).toEqual(wire);
  });

  it('tolerates absent fields (undefined / empty arrays) and keeps unknown fields in raw', async () => {
    const { client } = make([json(200, { status: 'COMPLETE', future_field: { a: 1 } })]);
    const r = await client.realtime.validate(EMAIL);
    expect(r.status).toBe('COMPLETE');
    expect(r.emailAddress).toBeUndefined();
    expect(r.classification).toBeUndefined();
    expect(r.mxRecords).toEqual([]);
    expect(r.ips).toEqual([]);
    expect(r.validator).toBeUndefined();
    expect(r.raw['future_field']).toEqual({ a: 1 });
  });

  it('keeps unknown status and classification values as raw strings', async () => {
    const { client } = make([
      json(200, { status: 'BRAND_NEW_STATUS', classification: 'SOMETHING_ELSE' }),
    ]);
    const r = await client.realtime.validate(EMAIL);
    expect(r.status).toBe('BRAND_NEW_STATUS');
    expect(r.classification).toBe('SOMETHING_ELSE');
  });

  it('returns a server-side TIMEOUT status as a result, not an error', async () => {
    const { client } = make([json(200, { email_address: EMAIL, status: 'TIMEOUT' })]);
    const r = await client.realtime.validate(EMAIL);
    expect(r.status).toBe('TIMEOUT');
  });
});

describe('realtime.validate: errors', () => {
  it('maps a 400 KnownErrors body to BadRequestError with the email redacted everywhere', async () => {
    const { client, calls } = make([
      json(400, {
        size: 1,
        uuid: 'u-1',
        errors: [{ code: 'INVALID_EMAIL', message: `${EMAIL} is not valid` }],
      }),
    ]);
    const err = (await client.realtime.validate(EMAIL).catch((e: unknown) => e)) as BadRequestError;
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.httpStatus).toBe(400);
    expect(err.codes).toEqual(['INVALID_EMAIL']);
    expect(err.requestId).toBe('u-1');
    expect(err.message).not.toContain(EMAIL);
    expect(err.message).not.toContain('jane.secret');
    expect(err.messages).toEqual(['[EMAIL] is not valid']);
    expect(JSON.stringify(err.body)).not.toContain('jane.secret');
    expect(inspect(err, { depth: 10 })).not.toContain('jane.secret');
    expect(calls).toHaveLength(1);
  });
});

describe('realtime.validate: local validation (no request is made)', () => {
  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
  ])('%s email throws BadRequestError locally', async (_n, email) => {
    const { client, calls } = make([json(200, wire)]);
    const err = await client.realtime.validate(email as unknown as string).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['"yes"', 'yes'],
    ['1', 1],
    ['null', null],
  ])('a non-boolean mode (extended: %s) throws BadRequestError locally', async (_n, extended) => {
    const { client, calls } = make([json(200, wire)]);
    const err = await client.realtime
      .validate(EMAIL, { extended } as unknown as { extended: boolean })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(String((err as Error).message)).not.toContain('jane.secret');
    expect(calls).toHaveLength(0);
  });
});

describe('realtime: raw is deep-frozen', () => {
  it('freezes raw and every nested object and array, and the typed lists alias the frozen subtrees', async () => {
    const { client } = make([json(200, { ...wire, extra: { deep: [{ x: 1 }] } })]);
    const r = await client.realtime.validate(EMAIL);
    expect(Object.isFrozen(r.raw)).toBe(true);
    expect(Object.isFrozen(r.raw['mx_records'])).toBe(true);
    expect(Object.isFrozen((r.raw['mx_records'] as object[])[0])).toBe(true);
    expect(Object.isFrozen(r.raw['ips'])).toBe(true);
    const extra = r.raw['extra'] as { deep: object[] };
    expect(Object.isFrozen(extra)).toBe(true);
    expect(Object.isFrozen(extra.deep)).toBe(true);
    expect(Object.isFrozen(extra.deep[0])).toBe(true);
    expect(() => {
      (r.raw as Record<string, unknown>)['status'] = 'CHANGED';
    }).toThrow(TypeError);
    expect(() => {
      (extra.deep[0] as Record<string, unknown>)['x'] = 2;
    }).toThrow(TypeError);
    expect(r.status).toBe('COMPLETE');
    expect(Object.isFrozen(r.ips)).toBe(true);
    expect(Object.isFrozen(r.mxRecords)).toBe(true);
    expect(Object.isFrozen(r.mxRecords[0])).toBe(true);
  });
});

describe('realtime: the input is a redaction secret even when it is not an address (D15)', () => {
  const INPUT = 'not-an-address-zz9';

  it.each([
    [
      'JSON KnownErrors',
      json(400, { errors: [{ code: 'X', message: `bad input ${INPUT} here` }] }),
    ],
    ['JSON message', json(400, { message: `bad input ${INPUT} here` })],
    ['plain text', new Response(`bad input ${INPUT} here`, { status: 400 })],
  ])('a 4xx echoing the input is redacted everywhere (%s)', async (_n, response) => {
    const { client } = make([response]);
    const err = (await client.realtime.validate(INPUT).catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(BadRequestError);
    const all = [
      err.message,
      JSON.stringify(err.messages),
      typeof err.body === 'string' ? err.body : JSON.stringify(err.body),
      String(err),
      inspect(err, { depth: 10, showHidden: true }),
    ].join('\n');
    expect(all).not.toContain(INPUT);
    expect(all).not.toContain('not-an-address');
    expect(err.message).toBe('HTTP 400: bad input [REDACTED] here');
  });

  it('a plain-text 5xx echoing the email leaves it out of message and String(e)', async () => {
    const { client } = make([new Response(`upstream failed for ${EMAIL}`, { status: 502 })]);
    const err = (await client.realtime.validate(EMAIL).catch((e: unknown) => e)) as ServerError;
    expect(err).toBeInstanceOf(ServerError);
    expect(err.outcomeUnknown).toBe(true);
    expect(err.message).not.toContain('jane.secret');
    expect(String(err)).not.toContain('jane.secret');
    expect(err.message).toBe('HTTP 502: upstream failed for [EMAIL]');
  });

  it('an input shorter than 4 code points is not a secret (guard)', async () => {
    const { client } = make([json(400, { message: 'bad input abc here' })]);
    const err = (await client.realtime.validate('abc').catch((e: unknown) => e)) as ApiError;
    expect(err.message).toBe('HTTP 400: bad input abc here');
  });
});

describe('realtime: a redirect is never followed', () => {
  it('a 302 is the base ApiError with the status, after exactly one call', async () => {
    const { client, calls } = make([
      new Response(null, { status: 302, headers: { location: 'https://evil.example.com/' } }),
    ]);
    const err = (await client.realtime.validate(EMAIL).catch((e: unknown) => e)) as ApiError;
    expect(Object.getPrototypeOf(err)).toBe(ApiError.prototype);
    expect(err.httpStatus).toBe(302);
    expect(calls).toHaveLength(1);
  });
});

describe('realtime: blank rule at U+0085 and U+FEFF', () => {
  it.each([
    ['U+0085 alone', '\u0085'],
    ['U+0085 between spaces', ' \u0085 '],
    ['U+0085 repeated', '\u0085\u0085'],
    ['U+2028 and U+3000', '\u2028\u3000'],
  ])('%s is blank: BadRequestError locally, no call', async (_n, email) => {
    const { client, calls } = make([json(200, wire)]);
    const err = await client.realtime.validate(email).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['U+FEFF alone', '\uFEFF'],
    ['U+FEFF between spaces', ' \uFEFF '],
    ['U+0085 next to a letter', '\u0085a'],
    ['U+200B alone', '\u200B'],
    ['U+001C alone', '\u001C'],
  ])('%s is not blank: the request is sent', async (_n, email) => {
    const { client, calls } = make([json(200, wire)]);
    await client.realtime.validate(email);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ email_address: email });
  });
});

describe('realtime: an integral float is judged by value (data-model "Integer range")', () => {
  const respond = (body: string) => make([new Response(body, { status: 200 })]).client;

  it.each(['10.0', '1e1', '10.00', '1.0E1'])('pref %s is accepted as 10', async (literal) => {
    const r = await respond(
      `{"mx_records":[{"pref":${literal},"priority":${literal}}]}`,
    ).realtime.validate(EMAIL);
    expect(r.mxRecords[0]?.pref).toBe(10);
    expect(r.mxRecords[0]?.priority).toBe(10);
  });

  it.each(['10.5', '1e400', '"10"', 'true', '9007199254740993', '-9007199254740992'])(
    'pref %s is malformed (base ApiError)',
    async (literal) => {
      const err = await respond(`{"mx_records":[{"pref":${literal}}]}`)
        .realtime.validate(EMAIL)
        .catch((e: unknown) => e);
      expect(Object.getPrototypeOf(err)).toBe(ApiError.prototype);
    },
  );

  it('the safe-integer bounds are inclusive', async () => {
    const hi = await respond('{"mx_records":[{"pref":9007199254740991}]}').realtime.validate(EMAIL);
    expect(hi.mxRecords[0]?.pref).toBe(9007199254740991);
    const lo = await respond('{"mx_records":[{"pref":-9007199254740991}]}').realtime.validate(
      EMAIL,
    );
    expect(lo.mxRecords[0]?.pref).toBe(-9007199254740991);
  });
});
