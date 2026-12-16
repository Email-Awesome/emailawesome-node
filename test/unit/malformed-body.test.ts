/**
 * Malformed 2xx bodies, one table over every operation.
 *
 * Every malformed 2xx body must reject with the base ApiError (not a subclass, never a bare
 * TypeError): httpStatus = the real status, empty codes and messages, no cause. Message text is not
 * pinned here (it waits for D11). D10: an explicit JSON null list means empty, and a Validation
 * missing a string `id` or `status` is malformed. D24: one leading UTF-8 BOM is stripped from a
 * callback body.
 *
 * Cases that already pass on the current source stay in as guards.
 */
import { describe, expect, it } from 'vitest';
import { ApiError, CallbackParseError, EmailAwesome, parseCallback } from '../../src/index.js';
import { API_KEY, fakeFetch, fakeSleep } from '../helpers/fake-fetch.js';

const LEAK = 'LEAKME-body-text';

type Call = (c: EmailAwesome) => Promise<unknown>;
type Op = { name: string; status: number; call: Call };

const CALLBACK = { url: 'https://example.com/hook' };

const create: Op = {
  name: 'validations.create()',
  status: 201,
  call: (c) => c.validations.create({ email: 'jane@example.com', callback: CALLBACK } as never),
};
const createBulk: Op = {
  name: 'validations.createBulk()',
  status: 201,
  call: (c) =>
    c.validations.createBulk({ emails: ['jane@example.com'], callback: CALLBACK } as never),
};
const get: Op = {
  name: 'validations.get()',
  status: 200,
  call: (c) => c.validations.get('v-1'),
};
const upload: Op = {
  name: 'lists.upload()',
  status: 201,
  call: (c) =>
    c.lists.upload({ file: new Blob(['email\njane@example.com\n']), filename: 'x.csv' } as never),
};
const listGet: Op = { name: 'lists.get()', status: 200, call: (c) => c.lists.get('l-1') };
const exportLink: Op = {
  name: 'lists.exportLink()',
  status: 201,
  call: (c) => c.lists.exportLink('l-1'),
};
const realtime: Op = {
  name: 'realtime.validate()',
  status: 200,
  call: (c) => c.realtime.validate('jane@example.com'),
};
const realtimeExt: Op = {
  name: 'realtime.validate({extended})',
  status: 200,
  call: (c) => c.realtime.validate('jane@example.com', { extended: true }),
};
const account: Op = { name: 'account.status()', status: 200, call: (c) => c.account.status() };

const allOps: Op[] = [
  create,
  createBulk,
  get,
  upload,
  listGet,
  exportLink,
  realtime,
  realtimeExt,
  account,
];
const realtimeOps: Op[] = [realtime, realtimeExt];

const VALIDATION = {
  id: 'v-1',
  status: 'PENDING',
  email_address: 'jane@example.com',
  email_address_status: 'UNKNOWN',
  creation_date: '2026-01-01T00:00:00Z',
  last_modification_date: '2026-01-01T00:00:00Z',
};
const REALTIME = { email_address: 'jane@example.com', status: 'VALID', mx_records: [], ips: [] };

async function outcome(op: Op, body: string): Promise<unknown> {
  const f = fakeFetch(
    new Response(body, { status: op.status, headers: { 'content-type': 'application/json' } }),
  );
  const client = new EmailAwesome({
    apiKey: API_KEY,
    fetch: f.fetch,
    sleep: fakeSleep().sleep,
    random: () => 0,
  });
  return op.call(client).then(
    (v) => ({ resolved: v }),
    (e: unknown) => e,
  );
}

/** The error is the base ApiError with the real status, empty codes and messages, and no cause. */
function expectMalformed(err: unknown, status: number, leak?: string): void {
  expect(err, 'expected a rejection, got a resolved value').toBeInstanceOf(Error);
  expect((err as Error).constructor).toBe(ApiError);
  const api = err as ApiError;
  expect(api.httpStatus).toBe(status);
  expect(api.codes).toEqual([]);
  expect(api.messages).toEqual([]);
  expect(api.cause).toBeUndefined();
  if (leak !== undefined) expect(api.message).not.toContain(leak);
}

const j = (v: unknown): string => JSON.stringify(v);

const omit = (o: Record<string, unknown>, key: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));

/** Table runner: every (op, body) pair must be rejected as malformed. */
function malformedTable(title: string, ops: Op[], cases: Array<[string, string]>): void {
  describe.each(ops.map((o) => [o.name, o] as const))(`${title}: %s`, (_n, op) => {
    it.each(cases)('%s raises ApiError', async (_label, body) => {
      expectMalformed(await outcome(op, body), op.status);
    });
  });
}

// (1) empty body
malformedTable('empty 2xx body', allOps, [['an empty body', '']]);

// (2) non-object JSON, and not JSON at all
describe.each(allOps.map((o) => [o.name, o] as const))('non-object body: %s', (_n, op) => {
  it.each<[string, string, string]>([
    ['a JSON string', j(LEAK), LEAK],
    ['a JSON number', '424242', '424242'],
    ['a JSON boolean', 'true', 'true'],
    ['a JSON array', j([LEAK]), LEAK],
    ['JSON null', 'null', 'null'],
    ['a non-JSON body', `<html>${LEAK}</html>`, LEAK],
  ])('%s raises ApiError', async (_label, body, leak) => {
    expectMalformed(await outcome(op, body), op.status, leak);
  });
});

// (2b) trailing content after a valid JSON object
describe.each(allOps.map((o) => [o.name, o] as const))('trailing content: %s', (_n, op) => {
  const valid: Record<string, string> = {
    'validations.create()': j(VALIDATION),
    'validations.createBulk()': j({ accepted_validations: [VALIDATION], rejected_validations: [] }),
    'validations.get()': j(VALIDATION),
    'lists.upload()': '{"id":"l-1"}',
    'lists.get()': '{"id":"l-1"}',
    'lists.exportLink()': '{"url":"https://example.com/x"}',
    'realtime.validate()': j(REALTIME),
    'realtime.validate({extended})': j(REALTIME),
    'account.status()': '{"balance":5}',
  };
  it.each<[string, string]>([
    ['a trailing token', ' x'],
    ['a second object', '{}'],
  ])('%s raises ApiError', async (_label, tail) => {
    expectMalformed(await outcome(op, (valid[op.name] ?? '{}') + tail), op.status);
  });
});

// (3) createBulk lists
const notArrays: Array<[string, unknown]> = [
  ['a string', 'x'],
  ['an object', {}],
  ['a number', 5],
  ['a boolean', true],
];
const badElements: Array<[string, unknown]> = [
  ['a number element', 1],
  ['a string element', 'x'],
  ['a null element', null],
  ['an array element', []],
];
describe('createBulk lists', () => {
  for (const field of ['accepted_validations', 'rejected_validations']) {
    const other =
      field === 'accepted_validations' ? 'rejected_validations' : 'accepted_validations';
    const otherValue = other === 'accepted_validations' ? [VALIDATION] : [];
    describe(field, () => {
      it.each(notArrays)('%s (not an array) raises ApiError', async (_l, v) => {
        expectMalformed(
          await outcome(createBulk, j({ [other]: otherValue, [field]: v })),
          createBulk.status,
        );
      });
      it.each(badElements)('%s raises ApiError', async (_l, v) => {
        expectMalformed(
          await outcome(createBulk, j({ [other]: otherValue, [field]: [v] })),
          createBulk.status,
        );
      });
    });
  }

  it('GUARD: a missing list is empty', async () => {
    const r = (await outcome(createBulk, j({}))) as {
      resolved: { acceptedValidations: unknown[]; rejectedValidations: unknown[] };
    };
    expect(r.resolved.acceptedValidations).toEqual([]);
    expect(r.resolved.rejectedValidations).toEqual([]);
  });

  // D10: an explicit JSON null list means empty.
  it('D10 GUARD: explicit null lists are empty', async () => {
    const r = (await outcome(
      createBulk,
      j({ accepted_validations: null, rejected_validations: null }),
    )) as { resolved: { acceptedValidations: unknown[]; rejectedValidations: unknown[] } };
    expect(r.resolved.acceptedValidations).toEqual([]);
    expect(r.resolved.rejectedValidations).toEqual([]);
  });

  it('GUARD: valid accepted and rejected objects resolve', async () => {
    const r = (await outcome(
      createBulk,
      j({ accepted_validations: [VALIDATION], rejected_validations: [{ email: 'x@y.z' }] }),
    )) as {
      resolved: { acceptedValidations: Array<{ id: string }>; rejectedValidations: unknown[] };
    };
    expect(r.resolved.acceptedValidations[0]?.id).toBe('v-1');
    expect(r.resolved.rejectedValidations).toHaveLength(1);
  });
});

// D10: a Validation missing a string id or status is malformed (create, get, bulk accepted element).
describe('D10 malformed Validation', () => {
  const wrap: Array<[Op, (v: unknown) => string]> = [
    [create, (v) => j(v)],
    [get, (v) => j(v)],
    [createBulk, (v) => j({ accepted_validations: [v], rejected_validations: [] })],
  ];
  const mutations: Array<[string, (v: typeof VALIDATION) => Record<string, unknown>]> = [
    ['missing id', (v) => omit(v, 'id')],
    ['missing status', (v) => omit(v, 'status')],
    ['null id', (v) => ({ ...v, id: null })],
    ['null status', (v) => ({ ...v, status: null })],
    ['numeric id', (v) => ({ ...v, id: 7 })],
    ['numeric status', (v) => ({ ...v, status: 7 })],
    ['object status', (v) => ({ ...v, status: {} })],
  ];
  for (const [op, encode] of wrap) {
    describe(op.name, () => {
      it.each(mutations)('%s raises ApiError', async (_l, mutate) => {
        expectMalformed(await outcome(op, encode(mutate(VALIDATION))), op.status);
      });
      it('GUARD: a complete Validation resolves', async () => {
        const r = await outcome(op, encode(VALIDATION));
        expect(r).toHaveProperty('resolved');
      });
    });
  }
});

// (4) account
describe('account status', () => {
  const badBalances: Array<[string, string]> = [
    ['balance 1.5', '{"balance":1.5}'],
    ['balance true', '{"balance":true}'],
    ['balance "5"', '{"balance":"5"}'],
    ['balance beyond the safe-integer range', '{"balance":9007199254740993}'],
    ['balance -(2^53+1)', '{"balance":-9007199254740993}'],
    ['balance 1e300', '{"balance":1e300}'],
    ['balance an object', '{"balance":{}}'],
    ['balance an array', '{"balance":[]}'],
    ['balance a non-empty array', '{"balance":[5]}'],
  ];
  malformedTable('bad balance', [account], badBalances);

  const notObjects: Array<[string, string]> = [
    ['a string', '"x"'],
    ['a number', '5'],
    ['a boolean', 'true'],
    ['an array', '[]'],
  ];
  const nested: Array<[string, string]> = [];
  for (const [l, v] of notObjects) {
    nested.push([`subscription ${l}`, `{"subscription":${v}}`]);
    nested.push([`top_up ${l}`, `{"top_up":${v}}`]);
    nested.push([`subscription.plan ${l}`, `{"subscription":{"id":"s","plan":${v}}}`]);
  }
  malformedTable('bad nested value', [account], nested);

  it('GUARD: a valid account resolves with the integer balance', async () => {
    const r = (await outcome(
      account,
      '{"balance":5,"subscription":{"id":"s","plan":{"n":1}},"top_up":{"a":1}}',
    )) as { resolved: { balance: number } };
    expect(r.resolved.balance).toBe(5);
  });
  it('GUARD: balance 0, and the largest safe integer, resolve', async () => {
    const zero = (await outcome(account, '{"balance":0}')) as { resolved: { balance: number } };
    expect(zero.resolved.balance).toBe(0);
    const big = (await outcome(account, '{"balance":9007199254740991}')) as {
      resolved: { balance: number };
    };
    expect(big.resolved.balance).toBe(9007199254740991);
  });
  it('GUARD: a null balance resolves', async () => {
    const r = await outcome(account, '{"balance":null}');
    expect(r).toHaveProperty('resolved');
  });
  it('GUARD: null or missing subscription and top_up resolve', async () => {
    const r = (await outcome(account, '{"subscription":null,"top_up":null}')) as {
      resolved: { subscription: unknown };
    };
    expect(r.resolved.subscription).toBeNull();
    const m = (await outcome(account, '{}')) as { resolved: { subscription: unknown } };
    expect(m.resolved.subscription).toBeNull();
  });
});

// (5) realtime
describe('realtime', () => {
  const rt = (extra: Record<string, unknown>): string => j({ ...REALTIME, ...extra });
  const mx = (pref: unknown): string => rt({ mx_records: [{ pref, hostname: 'mx.example.com' }] });

  malformedTable('mx_records[].pref', realtimeOps, [
    ['pref 1.5', mx(1.5)],
    ['pref "10"', mx('10')],
    ['pref true', mx(true)],
    ['pref beyond the safe-integer range', '{"mx_records":[{"pref":9007199254740993}]}'],
  ]);
  malformedTable('mx_records typing', realtimeOps, [
    ['mx_records a string', rt({ mx_records: 'x' })],
    ['mx_records an object', rt({ mx_records: {} })],
    ['mx_records a number', rt({ mx_records: 5 })],
    ['mx_records a boolean', rt({ mx_records: true })],
    ['mx_records with a number element', rt({ mx_records: [1] })],
    ['mx_records with a string element', rt({ mx_records: ['x'] })],
    ['mx_records with a null element', rt({ mx_records: [null] })],
    ['mx_records with an array element', rt({ mx_records: [[]] })],
    ['hostname a number', rt({ mx_records: [{ pref: 10, hostname: 5 }] })],
  ]);
  malformedTable('ips typing', realtimeOps, [
    ['ips a string', rt({ ips: '1.2.3.4' })],
    ['ips an object', rt({ ips: {} })],
    ['ips a number', rt({ ips: 5 })],
    ['ips with a number element', rt({ ips: ['1.2.3.4', 5] })],
    ['ips with a null element', rt({ ips: [null] })],
    ['ips with an object element', rt({ ips: [{}] })],
  ]);

  const scalarFields = [
    'email_address',
    'status',
    'classification',
    'validator',
    'domain',
    'root_domain',
    'inferred_email_provider',
  ];
  const scalarCases: Array<[string, string]> = [];
  for (const f of scalarFields) {
    scalarCases.push([`${f} a number`, rt({ [f]: 5 })]);
    scalarCases.push([`${f} a boolean`, rt({ [f]: true })]);
    scalarCases.push([`${f} an object`, rt({ [f]: {} })]);
    scalarCases.push([`${f} an array`, rt({ [f]: [] })]);
  }
  malformedTable('wrong-typed scalar', realtimeOps, scalarCases);

  describe.each(realtimeOps.map((o) => [o.name, o] as const))('GUARD: %s', (_n, op) => {
    it('a complete result resolves', async () => {
      const r = (await outcome(
        op,
        rt({
          classification: 'DELIVERABLE',
          domain: 'example.com',
          mx_records: [{ pref: 10, hostname: 'mx.example.com' }],
          ips: ['1.2.3.4'],
        }),
      )) as { resolved: { ips: string[]; mxRecords: Array<{ pref: number }> } };
      expect(r.resolved.ips).toEqual(['1.2.3.4']);
      expect(r.resolved.mxRecords[0]?.pref).toBe(10);
    });
    it('GUARD: pref within plus or minus (2^31-1) resolves', async () => {
      for (const pref of [2147483647, -2147483647, 0]) {
        const r = (await outcome(op, mx(pref))) as {
          resolved: { mxRecords: Array<{ pref: number }> };
        };
        expect(r.resolved.mxRecords[0]?.pref).toBe(pref);
      }
    });
    it('D10: explicit null mx_records and ips are empty', async () => {
      const r = (await outcome(op, rt({ mx_records: null, ips: null }))) as {
        resolved: { ips: string[]; mxRecords: unknown[] };
      };
      expect(r.resolved.ips).toEqual([]);
      expect(r.resolved.mxRecords).toEqual([]);
    });
    it('missing mx_records and ips are empty', async () => {
      const r = (await outcome(op, j({ status: 'VALID' }))) as {
        resolved: { ips: string[]; mxRecords: unknown[] };
      };
      expect(r.resolved.ips).toEqual([]);
      expect(r.resolved.mxRecords).toEqual([]);
    });
  });
});

// D24: strip one leading UTF-8 BOM from a callback body.
describe('D24 callback BOM', () => {
  const BOM = '﻿';
  const body = j({ id: 'v-1', status: 'COMPLETE', email_address: 'jane@example.com' });
  const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
  const BOM_BYTES = Uint8Array.of(0xef, 0xbb, 0xbf);
  const withBomBytes = (s: string): Uint8Array => Uint8Array.from([...BOM_BYTES, ...bytes(s)]);

  it('strips one leading BOM from a string body', () => {
    expect(parseCallback(BOM + body).id).toBe('v-1');
  });
  it('GUARD: strips one leading BOM from a byte body', () => {
    expect(parseCallback(withBomBytes(body)).id).toBe('v-1');
  });
  it('GUARD: a body without a BOM still parses', () => {
    expect(parseCallback(body).id).toBe('v-1');
    expect(parseCallback(bytes(body)).id).toBe('v-1');
  });
  it('GUARD: only one BOM is stripped (string)', () => {
    expect(() => parseCallback(BOM + BOM + body)).toThrow(CallbackParseError);
  });
  it('GUARD: only one BOM is stripped (bytes)', () => {
    expect(() => parseCallback(withBomBytes(BOM + body))).toThrow(CallbackParseError);
  });
  it('D24: a BOM in the middle of the body is malformed (string)', () => {
    const mid = body.slice(0, 1) + BOM + body.slice(1);
    expect(() => parseCallback(mid)).toThrow(CallbackParseError);
  });
  it('D24: a BOM in the middle of the body is malformed (bytes)', () => {
    const mid = body.slice(0, 1) + BOM + body.slice(1);
    expect(() => parseCallback(bytes(mid))).toThrow(CallbackParseError);
  });
  it('GUARD: a BOM alone is malformed', () => {
    expect(() => parseCallback(BOM)).toThrow(CallbackParseError);
    expect(() => parseCallback(BOM_BYTES)).toThrow(CallbackParseError);
  });
  it('GUARD: a BOM in front of a non-object is malformed', () => {
    expect(() => parseCallback(BOM + '[]')).toThrow(CallbackParseError);
  });
});
