/**
 * Interface the bulk validation method must implement:
 * client.validations.createBulk({ emails, callback: { url, method?, headers? }, contactListId? })
 * : Promise<{ acceptedValidations: Validation[]; rejectedValidations: Record<string, unknown>[]; raw }>
 * POST /api/validations/email_validation_bulk; 1..200 emails checked locally; never retried; no chunking.
 */
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  ApiError,
  BadRequestError,
  ConnectionError,
  EmailAwesome,
  EmailAwesomeError,
  RateLimitedError,
  ServerError,
  TimeoutError,
} from '../../src/index.js';
import { API_KEY, fakeFetch, fakeSleep, json, text } from '../helpers/fake-fetch.js';

const wireValidation = {
  id: 'v-1',
  status: 'PENDING',
  email_address: 'a@example.com',
  email_address_status: 'PENDING',
  creation_date: '2026-11-01T10:00:00Z',
  last_modification_date: '2026-11-01T10:00:01Z',
};
const wire = {
  accepted_validations: [wireValidation],
  rejected_validations: [{ validation: { email_address: 'b@example.com' }, error: 'nope' }],
};
const cb = { url: 'https://hooks.example.com/cb' };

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

const emails = (n: number) => Array.from({ length: n }, (_, i) => `user${i}@example.com`);

describe('validations.createBulk', () => {
  it('POSTs {emails, results_callback, contact_list_id} with headers unchanged', async () => {
    const { client, calls } = make(json(201, wire));
    const headers = { Authorization: 'Bearer abc', 'X-Custom-Case': 'KeepMe' };
    await client.validations.createBulk({
      emails: ['a@example.com', 'b@example.com'],
      callback: { url: cb.url, method: 'PUT', headers },
      contactListId: 'list-1',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.method).toBe('POST');
    expect(new URL(calls[0]?.url ?? '').pathname).toBe('/api/validations/email_validation_bulk');
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      emails: ['a@example.com', 'b@example.com'],
      results_callback: { url: cb.url, method: 'PUT', headers },
      contact_list_id: 'list-1',
    });
  });

  it('omits contact_list_id when absent', async () => {
    const { client, calls } = make(json(201, wire));
    await client.validations.createBulk({ emails: ['a@example.com'], callback: cb });
    const body = JSON.parse(calls[0]?.init.body as string) as Record<string, unknown>;
    expect(body).not.toHaveProperty('contact_list_id');
    expect(body['results_callback']).toMatchObject({ url: cb.url, method: 'POST' });
  });

  it('returns acceptedValidations and rejectedValidations, and exposes raw', async () => {
    const { client } = make(json(201, wire));
    const out = await client.validations.createBulk({ emails: ['a@example.com'], callback: cb });
    expect(out.acceptedValidations).toHaveLength(1);
    expect(out.acceptedValidations[0]).toMatchObject({
      id: 'v-1',
      status: 'PENDING',
      emailAddress: 'a@example.com',
      emailAddressStatus: 'PENDING',
    });
    expect(out.rejectedValidations).toEqual(wire.rejected_validations);
    expect(out.raw).toEqual(wire);
  });

  it('tolerates unknown fields and open enum values', async () => {
    const { client } = make(
      json(201, {
        ...wire,
        accepted_validations: [{ ...wireValidation, status: 'BRAND_NEW', shiny: 42 }],
        extra_top_level: true,
      }),
    );
    const out = await client.validations.createBulk({ emails: ['a@example.com'], callback: cb });
    const first = out.acceptedValidations[0] as unknown as {
      status: string;
      raw: Record<string, unknown>;
    };
    expect(first.status).toBe('BRAND_NEW');
    expect(first.raw['shiny']).toBe(42);
    expect(out.raw['extra_top_level']).toBe(true);
  });

  it.each([0, 201])('rejects %i emails locally with BadRequestError, no request', async (n) => {
    const { client, calls } = make(json(201, wire));
    const err = await client.validations
      .createBulk({ emails: emails(n), callback: cb })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(calls).toHaveLength(0);
  });

  it('allows exactly 200 emails in a single request (no chunking)', async () => {
    const { client, calls } = make(json(201, wire));
    await client.validations.createBulk({ emails: emails(200), callback: cb });
    expect(calls).toHaveLength(1);
    expect((JSON.parse(calls[0]?.init.body as string) as { emails: string[] }).emails).toHaveLength(
      200,
    );
  });

  it('rejects an invalid callback method locally, before any request', async () => {
    const { client, calls } = make(json(201, wire));
    const p = client.validations.createBulk({
      emails: ['a@example.com'],
      callback: { url: cb.url, method: 'TRACE' },
    });
    await expect(p).rejects.toBeInstanceOf(EmailAwesomeError);
    expect(calls).toHaveLength(0);
  });

  it('maps a 400 KnownErrors body to BadRequestError with codes, messages and request id', async () => {
    const { client } = make(
      json(400, {
        size: 2,
        uuid: 'req-77',
        errors: [
          { code: 'bulk_limit', message: 'Too many', trace: 't1' },
          { code: 'invalid_email', message: 'Bad email', trace: 't2' },
        ],
      }),
    );
    const err = (await client.validations
      .createBulk({ emails: ['a@example.com'], callback: cb })
      .catch((e: unknown) => e)) as BadRequestError;
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.codes).toEqual(['bulk_limit', 'invalid_email']);
    expect(err.messages).toEqual(['Too many', 'Bad email']);
    expect(err.requestId).toBe('req-77');
  });

  describe('never retried', () => {
    it.each([429, 502, 503, 504])('status %i produces exactly one request', async (status) => {
      const { client, calls, delays } = make(json(status, { message: 'x' }), json(201, wire));
      const err = await client.validations
        .createBulk({ emails: ['a@example.com'], callback: cb })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(status === 429 ? RateLimitedError : ServerError);
      if (status !== 429) expect((err as ServerError).outcomeUnknown).toBe(true);
      expect(calls).toHaveLength(1);
      expect(delays).toHaveLength(0);
    });

    it('a network error produces exactly one request, outcomeUnknown true', async () => {
      const { client, calls } = make(new TypeError('fetch failed'), json(201, wire));
      const err = await client.validations
        .createBulk({ emails: ['a@example.com'], callback: cb })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConnectionError);
      expect((err as ConnectionError).outcomeUnknown).toBe(true);
      expect(calls).toHaveLength(1);
    });
  });
});

describe('createBulk: outcome unknown, exactly one call', () => {
  it('a client timeout is a TimeoutError with outcomeUnknown true and exactly one call', async () => {
    const { client, calls, delays } = make(
      new DOMException('The operation timed out.', 'TimeoutError') as unknown as Error,
      json(201, wire),
    );
    const err = await client.validations
      .createBulk({ emails: ['a@example.com'], callback: cb })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TimeoutError);
    expect(err).not.toBeInstanceOf(ConnectionError);
    expect((err as TimeoutError).outcomeUnknown).toBe(true);
    expect(calls).toHaveLength(1);
    expect(delays).toHaveLength(0);
  });

  it('a 500 is a ServerError with outcomeUnknown true and exactly one call', async () => {
    const { client, calls, delays } = make(json(500, { message: 'boom' }), json(201, wire));
    const err = await client.validations
      .createBulk({ emails: ['a@example.com'], callback: cb })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerError);
    expect((err as ServerError).outcomeUnknown).toBe(true);
    expect(calls).toHaveLength(1);
    expect(delays).toHaveLength(0);
  });
});

describe('createBulk: callback header values are redacted from every error surface', () => {
  const SECRETS = ['Bearer s3cr3t-value', 's3cr3t-value', 'tok_abc123'];
  const headers = { Authorization: 'Bearer s3cr3t-value', 'X-Custom': 'tok_abc123' };
  const echo = 'rejected headers Authorization: Bearer s3cr3t-value X-Custom: tok_abc123';

  it.each([
    ['400 KnownErrors', json(400, { size: 1, uuid: 'u', errors: [{ code: 'c', message: echo }] })],
    ['400 top-level message', json(400, { message: echo })],
    ['500 gateway message', json(500, { message: echo })],
    ['400 plain text', text(400, echo)],
    ['500 plain text', text(500, echo)],
  ])('%s', async (_n, response) => {
    const { client } = make(response);
    const err = (await client.validations
      .createBulk({ emails: ['a@example.com'], callback: { url: cb.url, headers } })
      .catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    const surfaces = [
      err.message,
      JSON.stringify(err.messages),
      typeof err.body === 'string' ? err.body : JSON.stringify(err.body ?? null),
      String(err),
      err.toString(),
      inspect(err, { depth: 10, showHidden: true }),
      err.stack ?? '',
    ];
    for (const surface of surfaces)
      for (const secret of SECRETS) expect(surface).not.toContain(secret);
    // The message and messages still carry the surrounding text (redacted, not blanked)
    expect(err.messages.join(' ')).toContain('rejected headers');
  });
});

describe('createBulk: the accepted Validation is pinned field by field', () => {
  it('maps every field of every accepted entry, including both dates', async () => {
    const second = { ...wireValidation, id: 'v-2', email_address: 'b@example.com', status: 'X' };
    const { client } = make(
      json(201, { accepted_validations: [wireValidation, second], rejected_validations: [] }),
    );
    const out = await client.validations.createBulk({
      emails: ['a@example.com', 'b@example.com'],
      callback: cb,
    });
    expect(out.acceptedValidations).toHaveLength(2);
    const first = out.acceptedValidations[0];
    expect(first).toBeDefined();
    expect(Object.keys(first ?? {}).sort()).toEqual(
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
    expect(first?.id).toBe('v-1');
    expect(first?.status).toBe('PENDING');
    expect(first?.emailAddress).toBe('a@example.com');
    expect(first?.emailAddressStatus).toBe('PENDING');
    expect(first?.creationDate).toBe('2026-11-01T10:00:00Z');
    expect(first?.lastModificationDate).toBe('2026-11-01T10:00:01Z');
    expect(first?.raw).toEqual(wireValidation);
    expect(out.acceptedValidations[1]?.id).toBe('v-2');
    expect(out.acceptedValidations[1]?.emailAddress).toBe('b@example.com');
    expect(out.acceptedValidations[1]?.status).toBe('X');
  });

  it('rejected entries are the wire objects, deep-equal and frozen; raw is the whole body, frozen', async () => {
    const { client } = make(json(201, wire));
    const out = await client.validations.createBulk({ emails: ['a@example.com'], callback: cb });
    expect(out.rejectedValidations).toStrictEqual(wire.rejected_validations);
    expect(out.raw).toStrictEqual(wire);
    expect(Object.isFrozen(out.raw)).toBe(true);
    expect(Object.isFrozen(out.rejectedValidations)).toBe(true);
    expect(Object.isFrozen(out.rejectedValidations[0])).toBe(true);
    expect(Object.isFrozen((out.rejectedValidations[0] as { validation: object }).validation)).toBe(
      true,
    );
    expect(Object.isFrozen(out.acceptedValidations)).toBe(true);
  });

  it('every accepted entry must carry a string id and status', async () => {
    for (const bad of [{ status: 'PENDING' }, { id: 'v-1' }, { id: 1, status: 'P' }]) {
      const { client } = make(json(201, { accepted_validations: [bad] }));
      const err = await client.validations
        .createBulk({ emails: ['a@example.com'], callback: cb })
        .catch((e: unknown) => e);
      expect(Object.getPrototypeOf(err)).toBe(ApiError.prototype);
    }
  });
});

describe('createBulk: null and non-list rejected_validations (D10)', () => {
  const run = async (body: unknown) => {
    const { client } = make(json(201, body));
    return client.validations.createBulk({ emails: ['a@example.com'], callback: cb });
  };

  it('null or absent lists mean empty', async () => {
    for (const body of [
      { accepted_validations: [wireValidation], rejected_validations: null },
      { accepted_validations: [wireValidation] },
      { accepted_validations: null, rejected_validations: null },
      {},
    ]) {
      const out = await run(body);
      expect(out.rejectedValidations).toEqual([]);
      expect(out.raw).toEqual(body);
    }
  });

  it.each([
    ['false', false],
    ['0', 0],
    ['an empty string', ''],
    ['a string', 'x'],
    ['an object', {}],
    ['true', true],
  ])('a non-list rejected_validations (%s) is malformed', async (_n, value) => {
    const err = await run({ accepted_validations: [], rejected_validations: value }).catch(
      (e: unknown) => e,
    );
    expect(Object.getPrototypeOf(err)).toBe(ApiError.prototype);
  });

  it('a non-object element inside either list is malformed', async () => {
    for (const body of [
      { rejected_validations: [1] },
      { rejected_validations: [null] },
      { rejected_validations: [[]] },
      { accepted_validations: ['x'] },
    ]) {
      const err = await run(body).catch((e: unknown) => e);
      expect(Object.getPrototypeOf(err)).toBe(ApiError.prototype);
    }
  });

  it.each(['"text"', '42', 'null', '[]', ''])(
    'a scalar/array/empty body (%j) is malformed',
    async (payload) => {
      const { client } = make(new Response(payload, { status: 201 }));
      const err = await client.validations
        .createBulk({ emails: ['a@example.com'], callback: cb })
        .catch((e: unknown) => e);
      expect(Object.getPrototypeOf(err)).toBe(ApiError.prototype);
    },
  );
});

describe('createBulk: invalid callback method', () => {
  it.each(['TRACE', 'CONNECT', 'OPTIONS', '', ' POST', 'POST ', 'po st', 5])(
    'method %j is rejected locally with BadRequestError and no request',
    async (method) => {
      const { client, calls } = make(json(201, wire));
      const err = await client.validations
        .createBulk({
          emails: ['a@example.com'],
          callback: { url: cb.url, method: method as unknown as string },
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BadRequestError);
      expect(calls).toHaveLength(0);
    },
  );

  it.each(['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'PATCH', 'get', 'Head'])(
    'method %s is sent upper-cased with headers unchanged',
    async (method) => {
      const { client, calls } = make(json(201, wire));
      const headers = { 'X-A': 'b' };
      await client.validations.createBulk({
        emails: ['a@example.com'],
        callback: { url: cb.url, method, headers },
      });
      const sent = JSON.parse(calls[0]?.init.body as string) as {
        results_callback: { method: string; headers: unknown };
      };
      expect(sent.results_callback.method).toBe(method.toUpperCase());
      expect(sent.results_callback.headers).toEqual(headers);
    },
  );
});
