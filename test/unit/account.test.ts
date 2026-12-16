/**
 * Interface the account resource must implement:
 * client.account.status(): Promise<AccountStatus>      // GET /api/billing/me; retried as safe
 * `Account` class type exported from src/index.ts (like Validations, Lists, Realtime)
 * AccountStatus (exported type): {
 * balance?: number                                   // integer credits
 * subscription: AccountSubscription | null                  // null when null or absent
 * topUp?: Record<string, unknown>                    // opaque; undefined when absent
 * raw: Record<string, unknown>                       // the wire object, unknown fields kept
 * }
 * AccountSubscription (exported type): {
 * id?: string; plan?: Record<string, unknown> (opaque); nextRenewalDate?: string (raw text);
 * cancelAtPeriodEnd?: boolean; cancelAt?: string (raw text, undefined when null);
 * raw: Record<string, unknown>
 * }
 */
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  ApiError,
  AuthenticationError,
  ConnectionError,
  EmailAwesome,
  RateLimitedError,
  ServerError,
  type AccountStatus,
  type AccountSubscription,
} from '../../src/index.js';
import { API_KEY, fakeFetch, fakeSleep, json, type Step } from '../helpers/fake-fetch.js';

const PATH = '/api/billing/me';

const wire = {
  id: 'w1',
  balance: 1250,
  last_modification_date: '2026-11-01T10:00:00Z',
  subscription: {
    id: 'sub_1',
    plan: { name: 'pro', credits: 5000, nested: { a: [1, 2] } },
    next_renewal_date: '2026-12-01T00:00:00Z',
    cancel_at_period_end: true,
    cancel_at: '2026-12-01T00:00:00Z',
    future: 1,
  },
  top_up: {
    enabled: true,
    price_per_thousand_cents: 420,
    min_credits: 1000,
    step: 1000,
    purchased_balance: 5000,
  },
  brand_new: 'x',
};

function make(steps: Step[], options: { maxRetries?: number } = {}) {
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

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected rejection');
}

describe('account.status: request and typed result', () => {
  it('GETs /api/billing/me with the x-api-key header and no body', async () => {
    const { client, calls } = make([json(200, wire)]);
    await client.account.status();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.method).toBe('GET');
    expect(pathOf(calls[0]?.url)).toBe(PATH);
    expect(calls[0]?.headers.get('x-api-key')).toBe(API_KEY);
    expect(calls[0]?.init.body ?? null).toBeNull();
  });

  it('returns balance, subscription (camelCase) and opaque topUp', async () => {
    const { client } = make([json(200, wire)]);
    const s: AccountStatus = await client.account.status();
    expect(s.balance).toBe(1250);
    const sub: AccountSubscription | null = s.subscription;
    expect(sub).not.toBeNull();
    expect(sub?.id).toBe('sub_1');
    expect(sub?.nextRenewalDate).toBe('2026-12-01T00:00:00Z');
    expect(sub?.cancelAtPeriodEnd).toBe(true);
    expect(sub?.cancelAt).toBe('2026-12-01T00:00:00Z');
    expect(sub?.plan).toEqual({ name: 'pro', credits: 5000, nested: { a: [1, 2] } });
    expect(s.topUp).toEqual({
      enabled: true,
      price_per_thousand_cents: 420,
      min_credits: 1000,
      step: 1000,
      purchased_balance: 5000,
    });
  });

  it('keeps dates as raw strings, not Date objects', async () => {
    const { client } = make([json(200, wire)]);
    const s = await client.account.status();
    expect(typeof s.subscription?.nextRenewalDate).toBe('string');
    expect(typeof s.subscription?.cancelAt).toBe('string');
  });

  it('tolerates unknown fields and keeps them in raw', async () => {
    const { client } = make([json(200, wire)]);
    const s = await client.account.status();
    expect(s.raw).toEqual(wire);
    expect(s.raw['brand_new']).toBe('x');
    expect(s.subscription?.raw).toEqual(wire.subscription);
    expect(s.subscription?.raw['future']).toBe(1);
  });

  it('subscription null gives null', async () => {
    const { client } = make([json(200, { balance: 0, subscription: null })]);
    const s = await client.account.status();
    expect(s.balance).toBe(0);
    expect(s.subscription).toBeNull();
  });

  it('subscription absent gives null and topUp absent gives undefined', async () => {
    const { client } = make([json(200, { balance: 7 })]);
    const s = await client.account.status();
    expect(s.balance).toBe(7);
    expect(s.subscription).toBeNull();
    expect(s.topUp).toBeUndefined();
  });

  it('a subscription with null dates and absent plan gives undefined fields', async () => {
    const { client } = make([
      json(200, {
        balance: 1,
        subscription: { id: 's', next_renewal_date: null, cancel_at: null },
      }),
    ]);
    const sub = (await client.account.status()).subscription;
    expect(sub?.id).toBe('s');
    expect(sub?.nextRenewalDate).toBeUndefined();
    expect(sub?.cancelAt).toBeUndefined();
    expect(sub?.cancelAtPeriodEnd).toBeUndefined();
    expect(sub?.plan).toBeUndefined();
  });
});

describe('account.status: retries (safe operation)', () => {
  it.each([429, 502, 503, 504])('retries once on %i then succeeds', async (status) => {
    const { client, calls, delays } = make([json(status, {}), json(200, wire)]);
    const s = await client.account.status();
    expect(s.balance).toBe(1250);
    expect(calls).toHaveLength(2);
    expect(delays).toHaveLength(1);
  });

  it('retries once on a connection error then succeeds', async () => {
    const { client, calls } = make([new TypeError('fetch failed'), json(200, wire)]);
    const s = await client.account.status();
    expect(s.balance).toBe(1250);
    expect(calls).toHaveLength(2);
  });

  it('a persistent connection error stops after maxRetries + 1 calls', async () => {
    const { client, calls } = make([new TypeError('fetch failed')], { maxRetries: 2 });
    const err = await rejection(client.account.status());
    expect(err).toBeInstanceOf(ConnectionError);
    expect(calls).toHaveLength(3);
  });

  it('a persistent 503 stops after maxRetries + 1 calls', async () => {
    const { client, calls } = make([json(503, {})], { maxRetries: 1 });
    const err = await rejection(client.account.status());
    expect(err).toBeInstanceOf(ServerError);
    expect(calls).toHaveLength(2);
  });

  it('a 500 is not retried', async () => {
    const { client, calls, delays } = make([json(500, { errors: [{ code: 'X', message: 'm' }] })]);
    const err = await rejection(client.account.status());
    expect(err).toBeInstanceOf(ServerError);
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });
});

describe('account.status: auth errors', () => {
  it.each([401, 403])('%i is an AuthenticationError after exactly 1 call', async (status) => {
    const { client, calls, delays } = make([json(status, { message: 'Forbidden' })]);
    const err = await rejection(client.account.status());
    expect(err).toBeInstanceOf(AuthenticationError);
    expect((err as AuthenticationError).httpStatus).toBe(status);
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });
});

describe('account.status: the API key never leaks', () => {
  it.each([401, 403, 500, 503])('not in message, string or inspect for %i', async (status) => {
    const { client } = make([json(status, { message: `bad key ${API_KEY}` })], { maxRetries: 1 });
    const err = await rejection(client.account.status());
    expect((err as Error).message).not.toContain(API_KEY);
    expect(String(err)).not.toContain(API_KEY);
    expect(inspect(err, { depth: 10 })).not.toContain(API_KEY);
  });

  it('not in a connection error, even when the transport error echoes it', async () => {
    const { client } = make([new TypeError(`fetch failed for key ${API_KEY}`)], { maxRetries: 1 });
    const err = await rejection(client.account.status());
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as Error).message).not.toContain(API_KEY);
    expect(String(err)).not.toContain(API_KEY);
    expect(inspect(err, { depth: 10 })).not.toContain(API_KEY);
  });
});

describe('account.status: the disabled top-up quote (real wire shape)', () => {
  it('keeps a {enabled:false} quote opaque and complete', async () => {
    const { client } = make([json(200, { balance: 3, top_up: { enabled: false } })]);
    const s = await client.account.status();
    expect(s.topUp).toEqual({ enabled: false });
    expect(s.balance).toBe(3);
  });
});

describe('account.status: Retry-After on a retried response', () => {
  it.each([429, 503])('a %i with Retry-After: 2 waits 2000 ms before the retry', async (status) => {
    const { client, calls, delays } = make([
      json(status, {}, { 'retry-after': '2' }),
      json(200, wire),
    ]);
    const s = await client.account.status();
    expect(s.balance).toBe(1250);
    expect(calls).toHaveLength(2);
    expect(delays).toEqual([2000]);
  });

  it('Retry-After: 0 retries immediately (a zero delay, not the backoff)', async () => {
    const { client, delays } = make([json(503, {}, { 'retry-after': '0' }), json(200, wire)]);
    await client.account.status();
    expect(delays).toEqual([0]);
  });

  it('a Retry-After above the 8 s retry cap waits 8000 ms', async () => {
    const { client, delays } = make([json(429, {}, { 'retry-after': '3600' }), json(200, wire)]);
    await client.account.status();
    expect(delays).toEqual([8000]);
  });

  it('an unparseable Retry-After falls back to the jittered backoff', async () => {
    const { client, delays } = make([json(429, {}, { 'retry-after': 'soon' }), json(200, wire)]);
    await client.account.status();
    expect(delays).toEqual([0]); // random() is 0 in make()
  });
});

describe('account.status: default retries and 429 exhaustion', () => {
  it('the default is 3 retries: a persistent 503 makes 4 calls and 3 sleeps', async () => {
    const { client, calls, delays } = make([json(503, {})]);
    const err = await rejection(client.account.status());
    expect(err).toBeInstanceOf(ServerError);
    expect(calls).toHaveLength(4);
    expect(delays).toHaveLength(3);
  });

  it('a persistent 429 ends as RateLimitedError carrying the last Retry-After', async () => {
    const { client, calls, delays } = make([
      json(429, { message: 'slow' }, { 'retry-after': '7' }),
    ]);
    const err = await rejection(client.account.status());
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).httpStatus).toBe(429);
    expect((err as RateLimitedError).retryAfter).toBe(7);
    expect(calls).toHaveLength(4);
    expect(delays).toEqual([7000, 7000, 7000]);
  });

  it('a persistent 429 with maxRetries 0 makes one call and no sleep', async () => {
    const { client, calls, delays } = make([json(429, {})], { maxRetries: 0 });
    const err = await rejection(client.account.status());
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryAfter).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });
});

describe('account.status: wrong-typed wire values are a malformed body (base ApiError)', () => {
  const base = { balance: 1, subscription: { id: 's' } };
  const cases: [string, unknown][] = [
    ['balance as a string', { balance: '5' }],
    ['balance as a float', { balance: 1.5 }],
    ['balance as a boolean', { balance: true }],
    ['balance as an object', { balance: {} }],
    ['balance beyond 2^53', { balance: 2 ** 53 }],
    ['balance as an array', { balance: [1] }],
    ['subscription as a string', { ...base, subscription: 'x' }],
    ['subscription as an array', { ...base, subscription: [] }],
    ['subscription as a number', { ...base, subscription: 7 }],
    ['subscription.id as a number', { subscription: { id: 5 } }],
    ['subscription.plan as a string', { subscription: { plan: 'pro' } }],
    ['subscription.plan as an array', { subscription: { plan: [] } }],
    ['subscription.next_renewal_date as a number', { subscription: { next_renewal_date: 5 } }],
    ['subscription.cancel_at as an object', { subscription: { cancel_at: {} } }],
    [
      'subscription.cancel_at_period_end as a string',
      { subscription: { cancel_at_period_end: 'true' } },
    ],
    [
      'subscription.cancel_at_period_end as a number',
      { subscription: { cancel_at_period_end: 1 } },
    ],
    ['top_up as a string', { top_up: 'x' }],
    ['top_up as a boolean', { top_up: false }],
    ['top_up as an array', { top_up: [] }],
  ];

  it.each(cases)('%s', async (_n, body) => {
    const { client, calls } = make([json(200, body)]);
    const err = await rejection(client.account.status());
    expect(Object.getPrototypeOf(err)).toBe(ApiError.prototype);
    expect((err as ApiError).httpStatus).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it.each(['"text"', '42', 'true', 'null', '[]', '[{"balance":1}]', ''])(
    'a non-object body (%j)',
    async (payload) => {
      const { client } = make([new Response(payload, { status: 200 })]);
      const err = await rejection(client.account.status());
      expect(Object.getPrototypeOf(err)).toBe(ApiError.prototype);
    },
  );

  it('a null balance, subscription and top_up are absent, not malformed (guard)', async () => {
    const { client } = make([json(200, { balance: null, subscription: null, top_up: null })]);
    const s = await client.account.status();
    expect(s.balance).toBeUndefined();
    expect(s.subscription).toBeNull();
    expect(s.topUp).toBeUndefined();
  });
});

describe('account.status: an integral float is judged by value', () => {
  it.each(['10.0', '1e1', '10.00', '1.0E1'])('balance %s is accepted as 10', async (literal) => {
    const { client } = make([new Response(`{"balance":${literal}}`, { status: 200 })]);
    expect((await client.account.status()).balance).toBe(10);
  });

  it('balance 0.0 is 0 and the safe-integer bounds are inclusive', async () => {
    for (const [literal, expected] of [
      ['0.0', 0],
      ['9007199254740991', 9007199254740991],
      ['-9007199254740991', -9007199254740991],
    ] as const) {
      const { client } = make([new Response(`{"balance":${literal}}`, { status: 200 })]);
      expect((await client.account.status()).balance).toBe(expected);
    }
  });

  it.each(['9007199254740992', '9007199254740993', '-9007199254740992', '1e400'])(
    'balance %s is malformed',
    async (literal) => {
      const { client } = make([new Response(`{"balance":${literal}}`, { status: 200 })]);
      const err = await rejection(client.account.status());
      expect(Object.getPrototypeOf(err)).toBe(ApiError.prototype);
    },
  );
});
