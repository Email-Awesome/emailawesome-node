/**
 * US1 polish: local id/email validation, header secrets across the whole
 * error (cause chain and stack), no retry of a 500 on get, and callback objects missing id/status.
 */
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  BadRequestError,
  CallbackParseError,
  EmailAwesome,
  ServerError,
  parseCallback,
} from '../../src/index.js';
import { API_KEY, fakeFetch, fakeSleep, json, text } from '../helpers/fake-fetch.js';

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

const wire = {
  id: 'v-123',
  status: 'PENDING',
  email_address: 'jane@example.com',
  email_address_status: 'PENDING',
  creation_date: '2026-11-01T10:00:00Z',
  last_modification_date: '2026-11-01T10:00:01Z',
};
const callback = { url: 'https://hooks.example.com/cb' };

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected rejection');
}

describe('validations.get id validation', () => {
  it.each([[''], ['.'], ['..']])(
    'rejects %j locally with BadRequestError and no call',
    async (id) => {
      const { client, calls } = make(json(200, wire));
      const err = await rejection(client.validations.get(id));
      expect(err).toBeInstanceOf(BadRequestError);
      expect(calls).toHaveLength(0);
    },
  );

  it('rejects an absent id locally with BadRequestError and no call', async () => {
    const { client, calls } = make(json(200, wire));
    const err = await rejection(client.validations.get(undefined as unknown as string));
    expect(err).toBeInstanceOf(BadRequestError);
    expect(calls).toHaveLength(0);
  });

  it('does NOT reject a whitespace-only id locally (guard, parity with Java and Python)', async () => {
    const { client, calls } = make(json(404, { errors: [{ message: 'not found' }] }));
    await rejection(client.validations.get(' '));
    expect(calls).toHaveLength(1);
  });

  it('still accepts a normal id (guard)', async () => {
    const { client, calls } = make(json(200, wire));
    await client.validations.get('v-123');
    expect(calls).toHaveLength(1);
  });
});

describe('email blank rule: absent, or every code point is Unicode White_Space', () => {
  it.each([[''], ['   '], ['\t\n'], ['\u00a0'], ['\u3000']])(
    'create rejects %j locally with BadRequestError and no call',
    async (email) => {
      const { client, calls } = make(json(201, wire));
      const err = await rejection(client.validations.create({ email, callback }));
      expect(err).toBeInstanceOf(BadRequestError);
      expect(calls).toHaveLength(0);
    },
  );

  it('create rejects an absent email locally with BadRequestError and no call', async () => {
    const { client, calls } = make(json(201, wire));
    const err = await rejection(
      client.validations.create({ email: undefined as unknown as string, callback }),
    );
    expect(err).toBeInstanceOf(BadRequestError);
    expect(calls).toHaveLength(0);
  });

  it('create does NOT treat U+001C alone as blank (guard)', async () => {
    const { client, calls } = make(json(201, wire));
    await client.validations.create({ email: '\u001c', callback });
    expect(calls).toHaveLength(1);
  });

  it('createBulk does not check entries: a blank entry among valid ones is sent (guard)', async () => {
    const { client, calls } = make(
      json(200, { accepted_validations: [], rejected_validations: [] }),
    );
    await client.validations.createBulk({
      emails: ['a@example.com', '  ', 'b@example.com'],
      callback,
    });
    expect(calls).toHaveLength(1);
  });

  it('create with a normal email still sends (guard)', async () => {
    const { client, calls } = make(json(201, wire));
    await client.validations.create({ email: 'jane@example.com', callback });
    expect(calls).toHaveLength(1);
  });
});

describe('callback header secrets are absent from the whole error', () => {
  const SECRET = 'hdr-Secret-Value-9f3a';

  function chain(err: unknown): string[] {
    const out: string[] = [];
    const seen = new Set<unknown>();
    let cur: unknown = err;
    while (cur !== undefined && cur !== null && !seen.has(cur)) {
      seen.add(cur);
      if (typeof cur === 'object' || typeof cur === 'function') {
        const e = cur as { message?: unknown; stack?: unknown; cause?: unknown };
        out.push(String(e.message ?? ''), String(e.stack ?? ''), inspect(cur, { depth: 10 }));
        cur = e.cause;
      } else {
        out.push(String(cur));
        cur = undefined;
      }
    }
    return out;
  }

  const headers = { Authorization: SECRET };

  it('a 400 echoing the header value: not in message, cause chain, stack or inspect', async () => {
    const { client } = make(text(400, `bad header ${SECRET}`));
    const err = await rejection(
      client.validations.create({ email: 'jane@example.com', callback: { ...callback, headers } }),
    );
    for (const s of chain(err)) expect(s).not.toContain(SECRET);
    expect(err.stack ?? '').not.toContain(SECRET);
  });

  it('a network failure whose cause chain carries the header value leaks nothing', async () => {
    const boom = new TypeError(`fetch failed ${SECRET}`, {
      cause: new Error(`inner ${SECRET}`, { cause: new Error(SECRET) }),
    });
    boom.stack = `TypeError: fetch failed ${SECRET}\n    at somewhere`;
    const { client } = make(boom);
    const err = await rejection(
      client.validations.create({ email: 'jane@example.com', callback: { ...callback, headers } }),
    );
    for (const s of chain(err)) expect(s).not.toContain(SECRET);
    expect(err.stack ?? '').not.toContain(SECRET);
  });
});

describe('a 500 on validations.get is not retried', () => {
  it('makes exactly 1 call and no sleeps with default retries', async () => {
    const { client, calls, delays } = make(json(500, { errors: [{ message: 'boom' }] }));
    const err = await rejection(client.validations.get('v-123'));
    expect(err).toBeInstanceOf(ServerError);
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });
});

describe('parseCallback required fields', () => {
  const ok = { id: 'v-1', status: 'COMPLETE' };

  function thrown(body: unknown): Error & { cause?: unknown } {
    try {
      parseCallback(body as object);
    } catch (e) {
      return e as Error & { cause?: unknown };
    }
    throw new Error('expected throw');
  }

  it.each([
    ['missing id', { status: 'COMPLETE' }],
    ['missing status', { id: 'v-1' }],
    ['both missing', { email_address: 'x@example.com' }],
    ['numeric id', { id: 5, status: 'COMPLETE' }],
    ['null id', { id: null, status: 'COMPLETE' }],
    ['numeric status', { id: 'v-1', status: 5 }],
    ['object status', { id: 'v-1', status: { a: 1 } }],
    ['array id', { id: ['v-1'], status: 'COMPLETE' }],
  ])('object with %s throws CallbackParseError, no cause, no body quoted', (_n, body) => {
    const err = thrown(body);
    expect(err).toBeInstanceOf(CallbackParseError);
    expect(err.cause).toBeUndefined();
    expect(err.message).not.toContain('example.com');
    expect(err.message).not.toContain('v-1');
    expect(err.message).not.toContain('COMPLETE');
  });

  it('the same holds for JSON text and bytes missing id', () => {
    const text = JSON.stringify({ status: 'COMPLETE', email_address: 'secret@example.com' });
    for (const input of [text, new TextEncoder().encode(text)]) {
      const err = thrown(input);
      expect(err).toBeInstanceOf(CallbackParseError);
      expect(err.cause).toBeUndefined();
      expect(err.message).not.toContain('secret@example.com');
    }
  });

  it('other missing fields stay tolerated (guard)', () => {
    const v = parseCallback(ok);
    expect(v.id).toBe('v-1');
    expect(v.status).toBe('COMPLETE');
    expect(v.emailAddress).toBeUndefined();
    expect(v.creationDate).toBeUndefined();
  });

  it('unknown status value and extra fields tolerated (guard)', () => {
    const v = parseCallback({ id: 'v-1', status: 'SOMETHING_NEW', extra: 1 });
    expect(v.status).toBe('SOMETHING_NEW');
    expect(v.raw['extra']).toBe(1);
  });
});

describe('parseCallback on hostile caller-built objects', () => {
  const SECRET = 'getter-secret-text';

  function thrownBy(input: unknown): unknown {
    try {
      parseCallback(input as object);
    } catch (e) {
      return e;
    }
    return undefined;
  }

  function expectFixedError(e: unknown): void {
    expect(e).toBeInstanceOf(CallbackParseError);
    expect((e as CallbackParseError).message).toBe('Malformed callback body');
    expect((e as CallbackParseError).cause).toBeUndefined();
    expect(inspect(e, { depth: 10 })).not.toContain(SECRET);
  }

  it('a throwing getter for id is a CallbackParseError, not the getter error', () => {
    const body = {
      get id(): string {
        throw new Error(SECRET);
      },
      status: 'PENDING',
    };
    expectFixedError(thrownBy(body));
  });

  it('a throwing getter for status is a CallbackParseError', () => {
    const body = {
      id: 'v-1',
      get status(): string {
        throw new Error(SECRET);
      },
    };
    expectFixedError(thrownBy(body));
  });

  it('a throwing getter on another member is a CallbackParseError', () => {
    const body = {
      id: 'v-1',
      status: 'PENDING',
      get other(): string {
        throw new Error(SECRET);
      },
    };
    expectFixedError(thrownBy(body));
  });

  it('a Proxy whose traps throw is a CallbackParseError', () => {
    const trap = (): never => {
      throw new Error(SECRET);
    };
    const proxy = new Proxy(
      { id: 'v-1', status: 'PENDING' },
      { get: trap, has: trap, ownKeys: trap },
    );
    expectFixedError(thrownBy(proxy));
  });

  it('an uncloneable member (a function) is a CallbackParseError', () => {
    expectFixedError(thrownBy({ id: 'v-1', status: 'PENDING', fn: () => SECRET }));
  });

  it('a caller object is neither frozen nor aliased by the result (guard)', () => {
    const body = { id: 'v-1', status: 'PENDING', extra: { a: 1 } };
    const v = parseCallback(body);
    expect(Object.isFrozen(body)).toBe(false);
    expect(Object.isFrozen(body.extra)).toBe(false);
    expect(v.raw).not.toBe(body);
    expect(Object.isFrozen(v.raw)).toBe(true);
  });
});
