import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  ApiError,
  AuthenticationError,
  BadRequestError,
  CallbackParseError,
  ConfigurationError,
  ConnectionError,
  DuplicateListUploadError,
  EmailAwesomeError,
  EmailAwesome,
  NotFoundError,
  RateLimitedError,
  ServerError,
  TimeoutError,
} from '../../src/index.js';
import { API_KEY, fakeFetch, json, text, type Step } from '../helpers/fake-fetch.js';

// maxRetries 0 so that status mapping is observed on the first response only.
async function fail(step: Step, safe = false): Promise<unknown> {
  const { fetch } = fakeFetch(step);
  const client = new EmailAwesome({ apiKey: API_KEY, fetch, maxRetries: 0, sleep: async () => {} });
  try {
    await client._request({ method: safe ? 'GET' : 'POST', path: '/x', safe });
  } catch (e) {
    return e;
  }
  throw new Error('expected request to fail');
}

describe('error hierarchy', () => {
  it('has the documented inheritance', () => {
    const base = new EmailAwesomeErrorProbe();
    expect(base).toBeInstanceOf(Error);
    expect(new ConfigurationError('c')).toBeInstanceOf(EmailAwesomeError);
    expect(new ConnectionError('c')).toBeInstanceOf(EmailAwesomeError);
    expect(new TimeoutError('t')).toBeInstanceOf(EmailAwesomeError);
    expect(new CallbackParseError('p')).toBeInstanceOf(EmailAwesomeError);
    expect(ApiError.prototype).toBeInstanceOf(EmailAwesomeError);
    for (const c of [
      BadRequestError,
      AuthenticationError,
      NotFoundError,
      DuplicateListUploadError,
      RateLimitedError,
      ServerError,
    ]) {
      expect(c.prototype).toBeInstanceOf(ApiError);
    }
  });
});

class EmailAwesomeErrorProbe extends EmailAwesomeError {
  constructor() {
    super('probe');
  }
}

describe('status to class mapping', () => {
  it.each([
    [400, BadRequestError],
    [401, AuthenticationError],
    [403, AuthenticationError],
    [404, NotFoundError],
    [409, DuplicateListUploadError],
    [429, RateLimitedError],
    [500, ServerError],
    [502, ServerError],
    [503, ServerError],
  ] as const)('maps %i to the right class', async (status, cls) => {
    const err = await fail(json(status, { message: 'boom' }));
    expect(err).toBeInstanceOf(cls);
    expect((err as ApiError).httpStatus).toBe(status);
  });
});

describe('body parsing', () => {
  it('parses a KnownErrors body', async () => {
    const err = (await fail(
      json(400, {
        size: 2,
        uuid: 'req-1234',
        errors: [
          { code: 'invalid_email', message: 'Email is invalid', trace: 't1' },
          { code: 'other', message: 'Another', trace: 't2' },
        ],
      }),
    )) as BadRequestError;
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.codes).toEqual(['invalid_email', 'other']);
    expect(err.messages).toEqual(['Email is invalid', 'Another']);
    expect(err.requestId).toBe('req-1234');
    expect(err.message).toContain('Email is invalid');
    expect(err.body).toBeDefined();
  });

  it('parses a gateway {message} body', async () => {
    const err = (await fail(json(403, { message: 'Forbidden' }))) as AuthenticationError;
    expect(err).toBeInstanceOf(AuthenticationError);
    expect(err.messages).toEqual(['Forbidden']);
    expect(err.codes).toEqual([]);
    expect(err.requestId).toBeUndefined();
    expect(err.message).toContain('Forbidden');
  });

  it('falls back to raw text', async () => {
    const err = (await fail(text(502, 'Bad Gateway from upstream'))) as ServerError;
    expect(err).toBeInstanceOf(ServerError);
    expect(err.body).toBe('Bad Gateway from upstream');
    expect(err.message).toContain('Bad Gateway from upstream');
  });

  it('never changes the class when the body is unparseable or empty', async () => {
    expect(await fail(text(404, '{not json'))).toBeInstanceOf(NotFoundError);
    expect(await fail(text(400, ''))).toBeInstanceOf(BadRequestError);
    expect(await fail(json(401, { unexpected: 1 }))).toBeInstanceOf(AuthenticationError);
    expect(await fail(json(500, [1, 2]))).toBeInstanceOf(ServerError);
  });

  it('claims JSON content-type with a non-JSON body without throwing a parse error', async () => {
    const res = new Response('<html>oops</html>', {
      status: 503,
      headers: { 'content-type': 'application/json' },
    });
    expect(await fail(res)).toBeInstanceOf(ServerError);
  });
});

describe('DuplicateListUploadError', () => {
  it('maps 409 duplicate_list_upload with the earlier list fields', async () => {
    const err = (await fail(
      json(409, {
        size: 1,
        uuid: 'u-1',
        errors: [
          {
            code: 'duplicate_list_upload',
            message: 'This file was already uploaded',
            trace: 't',
            id: 'list-42',
            name: 'customers.csv',
            creation_date: '2026-10-23T10:15:00Z',
          },
        ],
      }),
    )) as DuplicateListUploadError;
    expect(err).toBeInstanceOf(DuplicateListUploadError);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.httpStatus).toBe(409);
    expect(err.codes).toEqual(['duplicate_list_upload']);
    expect(err.earlierList).toEqual({
      id: 'list-42',
      name: 'customers.csv',
      creationDate: '2026-10-23T10:15:00Z',
    });
  });

  it('leaves earlierList undefined when the fields are absent', async () => {
    const err = (await fail(
      json(409, {
        size: 1,
        uuid: 'u',
        errors: [{ code: 'duplicate_list_upload', message: 'dup', trace: 't' }],
      }),
    )) as DuplicateListUploadError;
    expect(err).toBeInstanceOf(DuplicateListUploadError);
    expect(err.earlierList).toBeUndefined();
  });

  it('is chosen by status alone: ANY 409 is a DuplicateListUploadError', async () => {
    const bodies: Step[] = [
      json(409, { message: 'conflict' }),
      json(409, {
        size: 1,
        uuid: 'u',
        errors: [{ code: 'something_else', message: 'other', trace: 't' }],
      }),
      text(409, 'Conflict'),
      text(409, '{not json'),
      text(409, ''),
    ];
    for (const step of bodies) {
      const err = await fail(step);
      expect(err).toBeInstanceOf(DuplicateListUploadError);
      expect((err as ApiError).httpStatus).toBe(409);
      expect((err as DuplicateListUploadError).earlierList).toBeUndefined();
    }
  });

  it('populates earlierList from errors[0] id/name/creation_date even with another code', async () => {
    const err = (await fail(
      json(409, {
        size: 1,
        uuid: 'u',
        errors: [
          { code: 'x', message: 'm', trace: 't', id: 'l1', name: 'a.csv', creation_date: 'd' },
        ],
      }),
    )) as DuplicateListUploadError;
    expect(err).toBeInstanceOf(DuplicateListUploadError);
    expect(err.earlierList).toEqual({ id: 'l1', name: 'a.csv', creationDate: 'd' });
  });
});

describe('RateLimitedError', () => {
  it('exposes retryAfter in seconds from the header', async () => {
    const err = (await fail(
      json(429, { message: 'slow' }, { 'retry-after': '7' }),
    )) as RateLimitedError;
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryAfter).toBe(7);
  });

  it('retryAfter is undefined when the header is absent', async () => {
    const err = (await fail(json(429, { message: 'slow' }))) as RateLimitedError;
    expect(err.retryAfter).toBeUndefined();
  });
});

describe('secrecy of the API key (Constitution V.5)', () => {
  it('never appears in message, toString, JSON or inspect of any error', async () => {
    const hostile: Step[] = [
      // servers that echo the key back in the body must not leak it through the error
      json(401, { message: `Invalid key ${API_KEY}` }),
      json(400, {
        size: 1,
        uuid: 'u',
        errors: [{ code: 'c', message: `bad x-api-key ${API_KEY}`, trace: `t ${API_KEY}` }],
      }),
      text(500, `upstream saw ${API_KEY}`),
      json(409, { message: API_KEY }),
      new TypeError(`fetch failed for key ${API_KEY}`),
    ];
    for (const step of hostile) {
      const err = (await fail(step)) as Error;
      const dumps = [
        err.message,
        err.toString(),
        JSON.stringify(err),
        inspect(err, { depth: 10, showHidden: true }),
        String(err.stack),
        ...((err as { body?: unknown }).body === undefined
          ? []
          : [JSON.stringify((err as { body?: unknown }).body)]),
      ];
      for (const d of dumps) expect(d).not.toContain(API_KEY);
    }
  });

  it('errors do not retain request headers or the request init', async () => {
    const err = (await fail(json(500, { message: 'x' }))) as unknown as Record<string, unknown>;
    expect(Object.keys(err)).not.toContain('headers');
    expect(Object.keys(err)).not.toContain('request');
    expect(JSON.stringify(err)).not.toContain('x-api-key');
  });

  it('is not exposed on the client object or its JSON', () => {
    const { fetch } = fakeFetch(json(200, {}));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch });
    expect(JSON.stringify(client)).not.toContain(API_KEY);
    expect(inspect(client, { depth: 10 })).not.toContain(API_KEY);
  });
});
