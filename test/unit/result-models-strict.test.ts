/**
 * Pins the data-model rule "a present field with the wrong type, or a
 * non-object element inside accepted_validations/rejected_validations, is malformed" (base ApiError)
 * for lists, validations, parseCallback and account; D13 deep-frozen `raw` for parseCallback; and
 * ListExport.raw being enumerable like every other result's raw. Absent fields stay undefined (D9).
 */
import { describe, expect, it } from 'vitest';
import { ApiError, CallbackParseError, EmailAwesome, parseCallback } from '../../src/index.js';
import { API_KEY, fakeFetch, json, type Step } from '../helpers/fake-fetch.js';

const LINK = 'https://downloads.example.com/results.csv';

function make(steps: Step[]) {
  const f = fakeFetch(...steps);
  return new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch, random: () => 0 });
}

function expectMalformed(err: unknown): void {
  expect(err, 'expected a rejection, got a resolved value').toBeInstanceOf(Error);
  expect((err as Error).constructor).toBe(ApiError);
  const api = err as ApiError;
  expect(api.httpStatus).toBe(200);
  expect(api.codes).toEqual([]);
  expect(api.messages).toEqual([]);
}

const listWire = (over: Record<string, unknown> = {}) => ({
  id: 'list-1',
  name: 'n',
  status: 'COMPLETE',
  total_emails: 3,
  creation_date: '2026-01-01T00:00:00Z',
  last_modification_date: '2026-01-02T00:00:00Z',
  ...over,
});

const detailsWire = (over: Record<string, unknown> = {}) => ({
  id: 'list-1',
  name: 'n',
  status: 'COMPLETE',
  progress: 100,
  email_metrics: {
    valid_emails: 5,
    invalid_emails: 4,
    unknown_emails: 3,
    catch_all_emails: 2,
    pending_emails: 1,
  },
  validation_email_metrics: { pending: 1, completed: 2, failed: 3, in_progress: 4, total: 99 },
  billing_debit_transaction: { id: 'tx-1', credits: '12.5' },
  creation_date: '2026-01-01T00:00:00Z',
  last_modification_date: '2026-01-02T00:00:00Z',
  ...over,
});

const validationWire = (over: Record<string, unknown> = {}) => ({
  id: 'v-1',
  status: 'COMPLETE',
  email_address: 'a@example.com',
  email_address_status: 'VALID',
  creation_date: 'c',
  last_modification_date: 'm',
  ...over,
});

describe('lists.get: every present field with a wrong type is malformed', () => {
  it.each<[string, Record<string, unknown>]>([
    ['id 5', { id: 5 }],
    ['name 5', { name: 5 }],
    ['status 7', { status: 7 }],
    ['progress "100"', { progress: '100' }],
    ['creation_date 5', { creation_date: 5 }],
    ['last_modification_date 5', { last_modification_date: 5 }],
    ['email_metrics "x"', { email_metrics: 'x' }],
    ['email_metrics.valid_emails "5"', { email_metrics: { valid_emails: '5' } }],
    ['email_metrics.invalid_emails "5"', { email_metrics: { invalid_emails: '5' } }],
    ['email_metrics.unknown_emails "5"', { email_metrics: { unknown_emails: '5' } }],
    ['email_metrics.catch_all_emails "5"', { email_metrics: { catch_all_emails: '5' } }],
    ['email_metrics.pending_emails "5"', { email_metrics: { pending_emails: '5' } }],
    ['validation_email_metrics "x"', { validation_email_metrics: 'x' }],
    ['validation_email_metrics.pending "1"', { validation_email_metrics: { pending: '1' } }],
    ['validation_email_metrics.completed "1"', { validation_email_metrics: { completed: '1' } }],
    ['validation_email_metrics.failed "1"', { validation_email_metrics: { failed: '1' } }],
    [
      'validation_email_metrics.in_progress "1"',
      { validation_email_metrics: { in_progress: '1' } },
    ],
    ['billing_debit_transaction 5', { billing_debit_transaction: 5 }],
    ['billing_debit_transaction.id 5', { billing_debit_transaction: { id: 5, credits: '1' } }],
    ['billing_debit_transaction.credits 5', { billing_debit_transaction: { id: 't', credits: 5 } }],
  ])('%s', async (_n, over) => {
    const err = await make([json(200, detailsWire(over))])
      .lists.get('list-1')
      .catch((e: unknown) => e);
    expectMalformed(err);
  });

  it('absent fields stay undefined (D9), not malformed', async () => {
    const d = await make([json(200, { id: 'list-1', email_metrics: {} })]).lists.get('list-1');
    expect(d.emailMetrics.validEmails).toBeUndefined();
    expect(d.validationEmailMetrics.pending).toBeUndefined();
    expect(d.billingDebitTransaction).toBeNull();
  });
});

describe('lists.upload: every present field with a wrong type is malformed', () => {
  it.each<[string, Record<string, unknown>]>([
    ['id 5', { id: 5 }],
    ['name 5', { name: 5 }],
    ['status 7', { status: 7 }],
    ['total_emails "3"', { total_emails: '3' }],
    ['creation_date 5', { creation_date: 5 }],
    ['last_modification_date 5', { last_modification_date: 5 }],
  ])('%s', async (_n, over) => {
    const err = await make([json(201, listWire(over))])
      .lists.upload({ file: new Blob(['a@example.com\n']) })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as Error).constructor).toBe(ApiError);
    expect((err as ApiError).codes).toEqual([]);
  });
});

describe('lists.exportLink', () => {
  it('a wrong-typed id is malformed', async () => {
    const err = await make([json(200, { id: 5, download_link: LINK })])
      .lists.exportLink('list-1')
      .catch((e: unknown) => e);
    expectMalformed(err);
  });

  it('raw is enumerable like every other result raw', async () => {
    const wire = { id: 'e-1', download_link: LINK };
    const exp = await make([json(200, wire)]).lists.exportLink('list-1');
    expect(Object.keys(exp)).toContain('raw');
    expect(JSON.parse(JSON.stringify(exp))).toHaveProperty('raw', wire);
    expect(exp).toEqual({ id: 'e-1', downloadLink: LINK, raw: wire });
  });
});

describe('validations.create/get/createBulk: wrong-typed present fields are malformed', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['email_address 5', { email_address: 5 }],
    ['email_address_status 5', { email_address_status: 5 }],
    ['creation_date 5', { creation_date: 5 }],
    ['last_modification_date 5', { last_modification_date: 5 }],
  ];
  const cb = { url: 'https://hooks.example.com/cb' };

  it.each(cases)('create: %s', async (_n, over) => {
    const err = await make([json(200, validationWire(over))])
      .validations.create({ email: 'a@example.com', callback: cb })
      .catch((e: unknown) => e);
    expectMalformed(err);
  });

  it.each(cases)('get: %s', async (_n, over) => {
    const err = await make([json(200, validationWire(over))])
      .validations.get('v-1')
      .catch((e: unknown) => e);
    expectMalformed(err);
  });

  it.each(cases)('createBulk accepted element: %s', async (_n, over) => {
    const err = await make([
      json(200, { accepted_validations: [validationWire(over)], rejected_validations: [] }),
    ])
      .validations.createBulk({ emails: ['a@example.com'], callback: cb })
      .catch((e: unknown) => e);
    expectMalformed(err);
  });

  it('createBulk accepted/rejected arrays are frozen', async () => {
    const r = await make([
      json(200, {
        accepted_validations: [validationWire()],
        rejected_validations: [{ error: 'nope' }],
      }),
    ]).validations.createBulk({ emails: ['a@example.com'], callback: cb });
    expect(Object.isFrozen(r.acceptedValidations)).toBe(true);
    expect(Object.isFrozen(r.rejectedValidations)).toBe(true);
  });
});

describe('realtime ips', () => {
  it('absent ips is a frozen empty list', async () => {
    const r = await make([json(200, { status: 'VALID' })]).realtime.validate('a@example.com');
    expect(r.ips).toEqual([]);
    expect(Object.isFrozen(r.ips)).toBe(true);
  });
});

describe('parseCallback: wrong-typed present fields', () => {
  it.each<[string, Record<string, unknown>]>([
    ['email_address 5', { email_address: 5 }],
    ['email_address_status 5', { email_address_status: 5 }],
    ['creation_date 5', { creation_date: 5 }],
    ['last_modification_date 5', { last_modification_date: 5 }],
  ])('%s raises CallbackParseError', (_n, over) => {
    const body = validationWire(over);
    expect(() => parseCallback(JSON.stringify(body))).toThrow(CallbackParseError);
    expect(() => parseCallback(body)).toThrow(CallbackParseError);
  });
});

describe('parseCallback: D13 raw is deep-frozen', () => {
  const body = () => ({ ...validationWire(), extra: { deep: ['x', { y: 1 }] } });

  function assertDeepFrozen(raw: Record<string, unknown>): void {
    const extra = raw['extra'] as { deep: unknown[] };
    expect(Object.isFrozen(raw)).toBe(true);
    expect(Object.isFrozen(extra)).toBe(true);
    expect(Object.isFrozen(extra.deep)).toBe(true);
    expect(Object.isFrozen(extra.deep[1])).toBe(true);
    expect(() => {
      raw['status'] = 'X';
    }).toThrow(TypeError);
    expect(raw['status']).toBe('COMPLETE');
  }

  it('string input', () => {
    assertDeepFrozen(parseCallback(JSON.stringify(body())).raw);
  });

  it('bytes input', () => {
    assertDeepFrozen(parseCallback(new TextEncoder().encode(JSON.stringify(body()))).raw);
  });

  it('object input: a frozen deep copy; the caller object stays mutable and unaliased', () => {
    const original = body();
    const result = parseCallback(original);
    assertDeepFrozen(result.raw);
    expect(result.raw).not.toBe(original);
    expect(Object.isFrozen(original)).toBe(false);
    expect(Object.isFrozen(original.extra)).toBe(false);
    original.status = 'CHANGED';
    original.extra.deep.push('later');
    expect(result.raw['status']).toBe('COMPLETE');
    expect((result.raw['extra'] as { deep: unknown[] }).deep).toHaveLength(2);
  });
});

describe('account.status: wrong-typed subscription scalars are malformed, not dropped', () => {
  it.each<[string, Record<string, unknown>]>([
    ['id 5', { id: 5 }],
    ['next_renewal_date 5', { next_renewal_date: 5 }],
    ['cancel_at 5', { cancel_at: 5 }],
    ['cancel_at_period_end "yes"', { cancel_at_period_end: 'yes' }],
    ['plan "x"', { plan: 'x' }],
  ])('%s', async (_n, sub) => {
    const err = await make([json(200, { balance: 1, subscription: sub })])
      .account.status()
      .catch((e: unknown) => e);
    expectMalformed(err);
  });
});
