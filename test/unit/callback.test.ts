/** `parseCallback(body: string | Uint8Array | Buffer | object): Validation`, exported from src/index.ts. */
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { CallbackParseError, parseCallback } from '../../src/index.js';

const wire = {
  id: 'v-9',
  status: 'COMPLETE',
  email_address: 'jane@example.com',
  email_address_status: 'VALID',
  creation_date: '2026-11-01T10:00:00Z',
  last_modification_date: '2026-11-01T10:00:05Z',
};
const expected = {
  id: 'v-9',
  status: 'COMPLETE',
  emailAddress: 'jane@example.com',
  emailAddressStatus: 'VALID',
  creationDate: '2026-11-01T10:00:00Z',
  lastModificationDate: '2026-11-01T10:00:05Z',
};

describe('parseCallback', () => {
  it('accepts a JSON string', () => {
    expect(parseCallback(JSON.stringify(wire))).toMatchObject(expected);
  });

  it('accepts a Buffer', () => {
    expect(parseCallback(Buffer.from(JSON.stringify(wire)))).toMatchObject(expected);
  });

  it('accepts a Uint8Array', () => {
    expect(parseCallback(new TextEncoder().encode(JSON.stringify(wire)))).toMatchObject(expected);
  });

  it('accepts an already-parsed object', () => {
    expect(parseCallback(wire)).toMatchObject(expected);
  });

  it('preserves unknown fields and unknown status values', () => {
    const out = parseCallback(
      JSON.stringify({ ...wire, status: 'FUTURE_STATUS', extra_thing: { a: 1 } }),
    ) as unknown as { status: string; raw: Record<string, unknown> };
    expect(out.status).toBe('FUTURE_STATUS');
    expect(out.raw.extra_thing).toEqual({ a: 1 });
  });

  it('surfaces REJECTED_INSUFFICIENT_CREDITS as a status, not an error', () => {
    expect(parseCallback({ ...wire, status: 'REJECTED_INSUFFICIENT_CREDITS' }).status).toBe(
      'REJECTED_INSUFFICIENT_CREDITS',
    );
  });

  it.each([
    ['invalid JSON string', '{not json'],
    ['empty string', ''],
    ['JSON array', '[1,2]'],
    ['JSON null', 'null'],
    ['JSON scalar', '42'],
    ['invalid bytes', Buffer.from('\xff\xfe{')],
    ['null', null],
    ['number', 7],
  ])('throws CallbackParseError for %s', (_name, body) => {
    expect(() => parseCallback(body as never)).toThrow(CallbackParseError);
  });
});

describe('parseCallback never leaks PII from malformed input (Constitution V.5)', () => {
  it.each([
    ['truncated JSON', '{"email_address":"jane@x.com",'],
    ['unterminated string', '{"email_address":"jane@x.com'],
    ['trailing garbage', '{"email_address":"jane@x.com"} trailing-body-text'],
    ['array holding email', '["jane@x.com", 1'],
    ['invalid bytes with email', Buffer.from('\xff{"email_address":"jane@x.com",')],
  ])('%s', (_n, body) => {
    let err: (Error & { cause?: unknown }) | undefined;
    try {
      parseCallback(body as never);
    } catch (e) {
      err = e as Error & { cause?: unknown };
    }
    expect(err).toBeInstanceOf(CallbackParseError);
    expect(err?.cause).toBeUndefined();
    const surfaces = [
      err?.message ?? '',
      String(err),
      err?.toString() ?? '',
      inspect(err, { depth: 10, showHidden: true }),
      err?.stack ?? '',
    ];
    for (const surface of surfaces) {
      expect(surface).not.toContain('jane@x.com');
      expect(surface).not.toContain('email_address');
      expect(surface).not.toContain('trailing-body-text');
    }
  });
});
