/**
 * Interface the single validation method must implement:
 * client.validations.create({ email, callback: { url, method?, headers? }, forceCacheRefresh? }): Promise<Validation>
 * client.validations.get(id): Promise<Validation>
 * isFinal(status: string): boolean   (exported from src/index.ts)
 * Validation: { id, status, emailAddress, emailAddressStatus, creationDate, lastModificationDate } plus unknown
 * wire fields preserved (under their wire key or camelCased key); unknown enum values kept as raw strings.
 */
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  ConnectionError,
  EmailAwesome,
  EmailAwesomeError,
  ServerError,
  TimeoutError,
  isFinal,
} from '../../src/index.js';
import { API_KEY, fakeFetch, fakeSleep, json, text } from '../helpers/fake-fetch.js';

const wire = {
  id: 'v-123',
  status: 'PENDING',
  email_address: 'jane@example.com',
  email_address_status: 'PENDING',
  creation_date: '2026-11-01T10:00:00Z',
  last_modification_date: '2026-11-01T10:00:01Z',
};

function make(...steps: Parameters<typeof fakeFetch>) {
  const f = fakeFetch(...steps);
  const s = fakeSleep();
  const client = new EmailAwesome({
    apiKey: API_KEY,
    fetch: f.fetch,
    sleep: s.sleep,
    random: () => 0,
  });
  return { client, ...f, ...s };
}

describe('validations.create', () => {
  it('POSTs the snake_case body with headers passed through unchanged', async () => {
    const { client, calls } = make(json(201, wire));
    const headers = { Authorization: 'Bearer abc', 'X-Custom-Case': 'KeepMe' };
    const out = await client.validations.create({
      email: 'jane@example.com',
      callback: { url: 'https://hooks.example.com/cb', method: 'PUT', headers },
      forceCacheRefresh: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.method).toBe('POST');
    expect(new URL(calls[0]?.url ?? '').pathname).toBe('/api/validations/email_validation');
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      email: 'jane@example.com',
      results_callback: { url: 'https://hooks.example.com/cb', method: 'PUT', headers },
      force_cache_refresh: true,
    });
    expect(out.id).toBe('v-123');
  });

  it('defaults callback method to POST and force_cache_refresh to false', async () => {
    const { client, calls } = make(json(201, wire));
    await client.validations.create({
      email: 'jane@example.com',
      callback: { url: 'https://hooks.example.com/cb' },
    });
    const body = JSON.parse(calls[0]?.init.body as string) as Record<string, unknown>;
    expect(body['results_callback']).toMatchObject({
      url: 'https://hooks.example.com/cb',
      method: 'POST',
    });
    expect(body['force_cache_refresh']).toBe(false);
  });

  it('returns a typed camelCase Validation', async () => {
    const { client } = make(json(201, wire));
    const out = await client.validations.create({
      email: 'jane@example.com',
      callback: { url: 'https://hooks.example.com/cb' },
    });
    expect(out).toMatchObject({
      id: 'v-123',
      status: 'PENDING',
      emailAddress: 'jane@example.com',
      emailAddressStatus: 'PENDING',
      creationDate: '2026-11-01T10:00:00Z',
      lastModificationDate: '2026-11-01T10:00:01Z',
    });
  });

  it('preserves unknown fields and unknown status values', async () => {
    const { client } = make(json(201, { ...wire, status: 'BRAND_NEW_STATE', shiny_new_field: 42 }));
    const out = (await client.validations.create({
      email: 'jane@example.com',
      callback: { url: 'https://hooks.example.com/cb' },
    })) as unknown as { status: string; raw: Record<string, unknown> };
    expect(out.status).toBe('BRAND_NEW_STATE');
    expect(out.raw.shiny_new_field).toBe(42);
  });

  it('surfaces REJECTED_INSUFFICIENT_CREDITS as a status, not an error', async () => {
    const { client } = make(json(201, { ...wire, status: 'REJECTED_INSUFFICIENT_CREDITS' }));
    const out = await client.validations.create({
      email: 'jane@example.com',
      callback: { url: 'https://hooks.example.com/cb' },
    });
    expect(out.status).toBe('REJECTED_INSUFFICIENT_CREDITS');
    expect(isFinal(out.status)).toBe(true);
  });

  it('rejects an invalid callback method locally, before any request', async () => {
    const { client, calls } = make(json(201, wire));
    const p = client.validations.create({
      email: 'jane@example.com',
      callback: { url: 'https://hooks.example.com/cb', method: 'TRACE' },
    });
    await expect(p).rejects.toBeInstanceOf(EmailAwesomeError);
    expect(calls).toHaveLength(0);
  });

  it('never retries create on 503', async () => {
    const { client, calls, delays } = make(json(503, { message: 'unavailable' }), json(201, wire));
    const err = await client.validations
      .create({
        email: 'jane@example.com',
        callback: { url: 'https://hooks.example.com/cb' },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerError);
    expect((err as ServerError).outcomeUnknown).toBe(true);
    expect(calls).toHaveLength(1);
    expect(delays).toHaveLength(0);
  });

  it('never retries create on a network error; outcomeUnknown is true', async () => {
    const { client, calls } = make(new TypeError('fetch failed'), json(201, wire));
    const err = await client.validations
      .create({
        email: 'jane@example.com',
        callback: { url: 'https://hooks.example.com/cb' },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as ConnectionError).outcomeUnknown).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe('validations.get', () => {
  it('a 500 on get is a ServerError with outcomeUnknown false', async () => {
    const { client } = make(json(500, { message: 'boom' }));
    const err = await client.validations.get('v-123').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerError);
    expect((err as ServerError).outcomeUnknown).toBe(false);
  });

  it('GETs by URL-encoded id and returns a Validation', async () => {
    const { client, calls } = make(json(200, wire));
    const out = await client.validations.get('a/b c?d');
    expect(calls[0]?.init.method).toBe('GET');
    expect(new URL(calls[0]?.url ?? '').pathname).toBe(
      '/api/validations/email_validation/a%2Fb%20c%3Fd',
    );
    expect(out.emailAddressStatus).toBe('PENDING');
  });

  it('is retried as a safe operation', async () => {
    const { client, calls } = make(json(503, { message: 'x' }), json(200, wire));
    const out = await client.validations.get('v-123');
    expect(calls).toHaveLength(2);
    expect(out.id).toBe('v-123');
  });
});

describe('isFinal', () => {
  it.each([
    'COMPLETE',
    'FAILED',
    'FAILED_EXPIRED',
    'IN_PROGRESS_EXPIRED',
    'PENDING_EXPIRED',
    'REJECTED_INSUFFICIENT_CREDITS',
    'BILLING_EXPIRED',
  ])('is true for %s', (s) => {
    expect(isFinal(s)).toBe(true);
  });

  it.each(['PENDING_BILLING', 'PENDING', 'IN_PROGRESS', 'SOMETHING_NEW', ''])(
    'is false for %s',
    (s) => {
      expect(isFinal(s)).toBe(false);
    },
  );
});

describe('callback header secrets never leak (Constitution V.5)', () => {
  const SECRETS = ['Bearer s3cr3t-value', 's3cr3t-value', 'tok_abc123'];
  const headers = { Authorization: 'Bearer s3cr3t-value', 'X-Custom': 'tok_abc123' };
  let captured: string[] = [];

  function record(...args: unknown[]): void {
    captured.push(
      args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 10 }))).join(' '),
    );
  }

  beforeEach(() => {
    captured = [];
    for (const m of ['debug', 'info', 'log', 'warn', 'error'] as const) {
      vi.spyOn(console, m).mockImplementation(record);
    }
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      record(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      record(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const echo = 'rejected headers Authorization: Bearer s3cr3t-value X-Custom: tok_abc123';
  const bodies: [string, number, string | object][] = [
    [
      '400 KnownErrors',
      400,
      { size: 1, uuid: 'u', errors: [{ code: 'c', message: echo, trace: 't' }] },
    ],
    [
      '409 KnownErrors',
      409,
      { size: 1, uuid: 'u', errors: [{ code: 'c', message: echo, trace: echo }] },
    ],
    ['500 gateway message', 500, { message: echo }],
    ['400 plain text', 400, echo],
    ['500 plain text', 500, echo],
  ];

  it.each(bodies)('%s', async (_n, status, body) => {
    const { client } = make(typeof body === 'string' ? text(status, body) : json(status, body));
    const err = (await client.validations
      .create({
        email: 'jane@example.com',
        callback: { url: 'https://hooks.example.com/cb', headers },
      })
      .catch((e: unknown) => e)) as Error & { body?: unknown };
    expect(err).toBeInstanceOf(EmailAwesomeError);
    const surfaces = [
      err.message,
      String(err),
      err.toString(),
      JSON.stringify(err),
      inspect(err, { depth: 10, showHidden: true }),
      err.stack ?? '',
      JSON.stringify(err.body ?? null),
      inspect(err.body, { depth: 10, showHidden: true }),
      captured.join('\n'),
    ];
    for (const surface of surfaces) {
      for (const secret of SECRETS) expect(surface).not.toContain(secret);
    }
  });
});

describe('create: outcome unknown, exactly one call', () => {
  const request = {
    email: 'jane@example.com',
    callback: { url: 'https://hooks.example.com/cb' },
  };

  it('a client timeout is a TimeoutError with outcomeUnknown true and exactly one call', async () => {
    const { client, calls, delays } = make(
      new DOMException('The operation timed out.', 'TimeoutError') as unknown as Error,
      json(201, wire),
    );
    const err = await client.validations.create(request).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TimeoutError);
    expect(err).not.toBeInstanceOf(ConnectionError);
    expect((err as TimeoutError).outcomeUnknown).toBe(true);
    expect(calls).toHaveLength(1);
    expect(delays).toHaveLength(0);
  });

  it('a 500 is a ServerError with outcomeUnknown true and exactly one call', async () => {
    const { client, calls, delays } = make(json(500, { message: 'boom' }), json(201, wire));
    const err = await client.validations.create(request).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerError);
    expect((err as ServerError).httpStatus).toBe(500);
    expect((err as ServerError).outcomeUnknown).toBe(true);
    expect(calls).toHaveLength(1);
    expect(delays).toHaveLength(0);
  });
});

describe('create/get: the accepted Validation is pinned field by field', () => {
  it('maps every field, including both dates, and nothing else onto the typed object', async () => {
    const { client } = make(json(201, { ...wire, extra_field: 'x' }));
    const out = await client.validations.create({
      email: 'jane@example.com',
      callback: { url: 'https://hooks.example.com/cb' },
    });
    expect(Object.keys(out).sort()).toEqual(
      [
        'creationDate',
        'emailAddress',
        'emailAddressStatus',
        'id',
        'lastModificationDate',
        'raw',
        'status',
      ].sort(),
    );
    expect(out.id).toBe('v-123');
    expect(out.status).toBe('PENDING');
    expect(out.emailAddress).toBe('jane@example.com');
    expect(out.emailAddressStatus).toBe('PENDING');
    expect(out.creationDate).toBe('2026-11-01T10:00:00Z');
    expect(out.lastModificationDate).toBe('2026-11-01T10:00:01Z');
    expect(out.raw).toEqual({ ...wire, extra_field: 'x' });
  });

  it('absent optional fields are undefined, null ones too', async () => {
    const { client } = make(
      json(200, { id: 'v-1', status: 'PENDING', email_address: null, creation_date: null }),
    );
    const out = await client.validations.get('v-1');
    expect(out.emailAddress).toBeUndefined();
    expect(out.emailAddressStatus).toBeUndefined();
    expect(out.creationDate).toBeUndefined();
    expect(out.lastModificationDate).toBeUndefined();
  });
});

describe('create/get: a malformed 2xx body is the base ApiError (D10)', () => {
  const request = {
    email: 'jane@example.com',
    callback: { url: 'https://hooks.example.com/cb' },
  };
  const scalars: [string, string][] = [
    ['a string', '"text"'],
    ['a number', '42'],
    ['true', 'true'],
    ['false', 'false'],
    ['null', 'null'],
    ['an array', '[]'],
    ['an array of validations', JSON.stringify([wire])],
    ['an empty body', ''],
  ];

  it.each(scalars)('create: %s body', async (_n, payload) => {
    const { client } = make(new Response(payload, { status: 201 }));
    const err = await client.validations.create(request).catch((e: unknown) => e);
    expect(Object.getPrototypeOf(err)).toBe(ApiError.prototype);
    expect((err as ApiError).httpStatus).toBe(201);
  });

  it.each(scalars)('get: %s body', async (_n, payload) => {
    const { client } = make(new Response(payload, { status: 200 }));
    const err = await client.validations.get('v-1').catch((e: unknown) => e);
    expect(Object.getPrototypeOf(err)).toBe(ApiError.prototype);
  });

  it.each([
    ['missing id', { status: 'PENDING' }],
    ['missing status', { id: 'v-1' }],
    ['numeric id', { id: 7, status: 'PENDING' }],
    ['null status', { id: 'v-1', status: null }],
    ['object status', { id: 'v-1', status: {} }],
    ['numeric email_address', { id: 'v-1', status: 'PENDING', email_address: 5 }],
    ['numeric creation_date', { id: 'v-1', status: 'PENDING', creation_date: 5 }],
  ])('create and get: %s', async (_n, body) => {
    for (const run of [
      (c: EmailAwesome) => c.validations.create(request),
      (c: EmailAwesome) => c.validations.get('v-1'),
    ]) {
      const { client } = make(json(200, body));
      const err = await run(client).catch((e: unknown) => e);
      expect(Object.getPrototypeOf(err)).toBe(ApiError.prototype);
    }
  });
});

describe('create: contract-style requests send method and headers', () => {
  it.each(['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'PATCH', 'put', 'Patch'])(
    'callback method %s is sent upper-cased with its headers unchanged',
    async (method) => {
      const { client, calls } = make(json(201, wire));
      const headers = { 'X-A': 'b', Authorization: 'Bearer tok_abc123' };
      await client.validations.create({
        email: 'jane@example.com',
        callback: { url: 'https://hooks.example.com/cb', method, headers },
      });
      const sent = JSON.parse(calls[0]?.init.body as string) as {
        results_callback: { method: string; headers: Record<string, string> };
      };
      expect(sent.results_callback.method).toBe(method.toUpperCase());
      expect(sent.results_callback.headers).toEqual(headers);
    },
  );
});
