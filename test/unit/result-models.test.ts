/**
 * Result model completeness and realtime outcome.
 *
 * Pins, with the owner-accepted decisions:
 * - RealtimeResult.deliverable / riskLevel, MxRecord.priority / exchange, validationEmailMetrics.total are read from
 * The wire, never computed; absent is undefined.
 * - D4: `Subscription` is renamed `AccountSubscription` before 0.1.0 (option b): no deprecated alias is kept
 * (option c, exporting both, was not chosen).
 * - D9: a missing metric count is undefined, not 0.
 * - D13: `raw` is deep-frozen once and the typed fields reference the frozen subtrees.
 * - D14: inspect / JSON output carries only ids, statuses and counts.
 * - D31: risk_level is an open value (unknown values kept raw, case preserved).
 * - lists.exportLink returns `raw`, deep-equal to the wire object.
 * - Realtime errors carry outcomeUnknown = true on timeout, connection error and 5xx, in both modes.
 */
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  ConnectionError,
  EmailAwesome,
  ServerError,
  TimeoutError,
  type RealtimeResult,
} from '../../src/index.js';
import type * as api from '../../src/index.js';
import { API_KEY, fakeFetch, fakeSleep, json, type Step } from '../helpers/fake-fetch.js';

const EMAIL = 'pii.sentinel@example.com';
const PLAN_SENTINEL = 'PLAN_SENTINEL_X9';
const TOPUP_SENTINEL = 'TOPUP_SENTINEL_X9';
const LINK = 'https://downloads.example.com/DL_SENTINEL_X9/results.csv';
const BALANCE = 7351;

function make(steps: Step[]) {
  const f = fakeFetch(...steps);
  const s = fakeSleep();
  const client = new EmailAwesome({
    apiKey: API_KEY,
    fetch: f.fetch,
    sleep: s.sleep,
    random: () => 0,
  });
  return { client, ...f };
}

const realtimeWire = (extra: Record<string, unknown> = {}) => ({
  email_address: EMAIL,
  status: 'VALID',
  classification: 'VALID',
  mx_records: [
    { pref: 10, hostname: 'mx1.example.com', priority: 11, exchange: 'ex1.example.com' },
  ],
  validator: 'smtp',
  domain: 'example.com',
  root_domain: 'example.com',
  inferred_email_provider: 'google',
  ips: ['1.2.3.4'],
  deliverable: true,
  risk_level: 'LOW',
  ...extra,
});

const detailsWire = (over: Record<string, unknown> = {}) => ({
  id: 'list-1',
  name: 'LIST_NAME_SENTINEL_X9',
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

const realtime = async (wire: Record<string, unknown>) =>
  make([json(200, wire)]).client.realtime.validate(EMAIL);
const listDetails = async (wire: Record<string, unknown>) =>
  make([json(200, wire)]).client.lists.get('list-1');

/** The error is the base ApiError (not a subclass) with the real status, empty codes and messages. */
function expectMalformed(err: unknown, status: number): void {
  expect(err, 'expected a rejection, got a resolved value').toBeInstanceOf(Error);
  expect((err as Error).constructor).toBe(ApiError);
  const api = err as ApiError;
  expect(api.httpStatus).toBe(status);
  expect(api.codes).toEqual([]);
  expect(api.messages).toEqual([]);
}

/** Every object and array reachable from `v` (including `v`) is frozen. */
function deepFrozen(v: unknown): boolean {
  if (v === null || typeof v !== 'object') return true;
  if (!Object.isFrozen(v)) return false;
  return Object.values(v as Record<string, unknown>).every(deepFrozen);
}

describe('RealtimeResult: deliverable, riskLevel, MxRecord priority and exchange (read from the wire)', () => {
  it('exposes deliverable and riskLevel exactly as sent', async () => {
    const r = await realtime(realtimeWire({ deliverable: true, risk_level: 'LOW' }));
    expect(r.deliverable).toBe(true);
    expect(r.riskLevel).toBe('LOW');
  });

  it('never computes deliverable from status, nor riskLevel from status', async () => {
    const r = await realtime(
      realtimeWire({ status: 'VALID', deliverable: false, risk_level: 'HIGH' }),
    );
    expect(r.deliverable).toBe(false);
    expect(r.riskLevel).toBe('HIGH');
    const r2 = await realtime(
      realtimeWire({ status: 'INVALID', deliverable: true, risk_level: 'LOW' }),
    );
    expect(r2.deliverable).toBe(true);
    expect(r2.riskLevel).toBe('LOW');
  });

  it('absent deliverable and risk_level are undefined, even when status is VALID', async () => {
    const wire = realtimeWire();
    delete (wire as Record<string, unknown>)['deliverable'];
    delete (wire as Record<string, unknown>)['risk_level'];
    const r = await realtime(wire);
    expect(r.status).toBe('VALID');
    expect(r.deliverable).toBeUndefined();
    expect(r.riskLevel).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>]>([
    ['deliverable "yes"', { deliverable: 'yes' }],
    ['risk_level 5', { risk_level: 5 }],
    ['mx exchange 5', { mx_records: [{ pref: 10, hostname: 'h', priority: 1, exchange: 5 }] }],
    [
      'mx priority "1"',
      { mx_records: [{ pref: 10, hostname: 'h', priority: '1', exchange: 'e' }] },
    ],
  ])('a malformed %s is a malformed 2xx body (base ApiError)', async (_n, extra) => {
    const err = await realtime(realtimeWire(extra)).catch((e: unknown) => e);
    expectMalformed(err, 200);
  });

  it('a malformed validation_email_metrics.total "9" is a malformed 2xx body (base ApiError)', async () => {
    const err = await listDetails(
      detailsWire({
        validation_email_metrics: {
          pending: 1,
          completed: 2,
          failed: 3,
          in_progress: 4,
          total: '9',
        },
      }),
    ).catch((e: unknown) => e);
    expectMalformed(err, 200);
  });

  it('MxRecord priority and exchange come from the wire, not from pref and hostname', async () => {
    const r = await realtime(realtimeWire());
    expect(r.mxRecords[0]).toMatchObject({
      pref: 10,
      hostname: 'mx1.example.com',
      priority: 11,
      exchange: 'ex1.example.com',
    });
  });

  it('absent priority and exchange are undefined, not copied from pref and hostname', async () => {
    const r = await realtime(
      realtimeWire({ mx_records: [{ pref: 10, hostname: 'mx1.example.com' }] }),
    );
    expect(r.mxRecords[0]?.pref).toBe(10);
    expect(r.mxRecords[0]?.priority).toBeUndefined();
    expect(r.mxRecords[0]?.exchange).toBeUndefined();
  });
});

describe('D31: risk_level is an open value', () => {
  it.each(['LOW', 'HIGH', 'MEDIUM', 'Critical_New', 'low'])(
    'keeps %s raw, case preserved',
    async (v) => {
      const r = await realtime(realtimeWire({ risk_level: v }));
      expect(r.riskLevel).toBe(v);
    },
  );

  it('is typed as an open string, so an unknown value type-checks', () => {
    const r: RealtimeResult = { mxRecords: [], ips: [], raw: {}, riskLevel: 'SOMETHING_NEW' };
    const asString: string | undefined = r.riskLevel;
    expect(asString).toBe('SOMETHING_NEW');
  });
});

describe('validation_email_metrics.total and D9 missing counts', () => {
  it('exposes total as sent, not as the sum of the four counts', async () => {
    const d = await listDetails(detailsWire());
    expect(d.validationEmailMetrics.total).toBe(99);
  });

  it('absent total is undefined', async () => {
    const d = await listDetails(
      detailsWire({
        validation_email_metrics: { pending: 1, completed: 2, failed: 3, in_progress: 4 },
      }),
    );
    expect(d.validationEmailMetrics.total).toBeUndefined();
    expect(d.validationEmailMetrics.pending).toBe(1);
  });

  it('missing validation_email_metrics counts are undefined, not 0', async () => {
    const d = await listDetails(detailsWire({ validation_email_metrics: { pending: 0 } }));
    expect(d.validationEmailMetrics.pending).toBe(0); // a sent zero stays zero
    expect(d.validationEmailMetrics.completed).toBeUndefined();
    expect(d.validationEmailMetrics.failed).toBeUndefined();
    expect(d.validationEmailMetrics.inProgress).toBeUndefined();
    expect(d.validationEmailMetrics.total).toBeUndefined();
  });

  it('missing email_metrics counts are undefined, not 0', async () => {
    const d = await listDetails(detailsWire({ email_metrics: { valid_emails: 0 } }));
    expect(d.emailMetrics.validEmails).toBe(0);
    expect(d.emailMetrics.invalidEmails).toBeUndefined();
    expect(d.emailMetrics.unknownEmails).toBeUndefined();
    expect(d.emailMetrics.catchAllEmails).toBeUndefined();
    expect(d.emailMetrics.pendingEmails).toBeUndefined();
  });

  it('absent metric objects leave every count undefined', async () => {
    const wire = detailsWire();
    delete (wire as Record<string, unknown>)['email_metrics'];
    delete (wire as Record<string, unknown>)['validation_email_metrics'];
    const d = await listDetails(wire);
    expect(d.emailMetrics.validEmails).toBeUndefined();
    expect(d.validationEmailMetrics.pending).toBeUndefined();
  });
});

describe('lists.exportLink returns raw', () => {
  it('raw is deep-equal to the wire object, unknown fields included', async () => {
    const wire = { id: 'exp-1', download_link: LINK, future_field: { nested: [1, 2] } };
    const { client } = make([json(200, wire)]);
    const out = await client.lists.exportLink('list-1');
    expect(out.id).toBe('exp-1');
    expect(out.downloadLink).toBe(LINK);
    expect(out.raw).toEqual(wire);
  });
});

describe('D4: Subscription is renamed AccountSubscription, with no alias kept', () => {
  const indexSource = readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');

  it('src/index.ts exports AccountSubscription', () => {
    expect(indexSource).toMatch(/\bAccountSubscription\b/);
  });

  it('src/index.ts no longer exports the bare name Subscription (no deprecated alias)', () => {
    expect(indexSource).not.toMatch(/(?<![A-Za-z])Subscription\b/);
  });

  it('AccountSubscription is the type of AccountStatus.subscription; the old name is gone', () => {
    const s: api.AccountSubscription | null = null as api.AccountStatus['subscription'];
    // @ts-expect-error `Subscription` is no longer exported from the package entry point.
    type Gone = api.Subscription;
    const gone: Gone | null = null;
    expect(s).toBeNull();
    expect(gone).toBeNull();
  });
});

describe('D13: raw is deep-frozen and typed fields reference the frozen subtrees', () => {
  it('realtime: raw, raw subtrees, mxRecords and ips are frozen; mutation throws', async () => {
    const r = await realtime(realtimeWire());
    expect(deepFrozen(r.raw)).toBe(true);
    expect(deepFrozen(r.ips)).toBe(true);
    expect(deepFrozen(r.mxRecords)).toBe(true);
    expect(() => (r.ips as string[]).push('9.9.9.9')).toThrow(TypeError);
    expect(() => {
      (r.raw as Record<string, unknown>)['status'] = 'X';
    }).toThrow(TypeError);
  });

  it('realtime: ips is not an independent copy of raw.ips (aliased frozen subtree)', async () => {
    const r = await realtime(realtimeWire());
    expect(r.ips).toBe(r.raw['ips']);
  });

  it('account: raw, plan, topUp and subscription raw are frozen', async () => {
    const wire = {
      balance: BALANCE,
      subscription: { id: 'sub-1', plan: { name: PLAN_SENTINEL }, cancel_at_period_end: false },
      top_up: { amount: TOPUP_SENTINEL },
    };
    const { client } = make([json(200, wire)]);
    const s = await client.account.status();
    expect(deepFrozen(s.raw)).toBe(true);
    expect(deepFrozen(s.topUp)).toBe(true);
    expect(deepFrozen(s.subscription?.plan)).toBe(true);
    expect(deepFrozen(s.subscription?.raw)).toBe(true);
    expect(s.topUp).toBe(s.raw['top_up']);
  });

  it('lists: details, list export and bulk raw objects are frozen', async () => {
    const d = await listDetails(detailsWire());
    expect(deepFrozen(d.raw)).toBe(true);
    const { client } = make([json(200, { id: 'exp-1', download_link: LINK, extra: { a: [1] } })]);
    const e = await client.lists.exportLink('list-1');
    expect(deepFrozen(e.raw)).toBe(true);
  });

  it('validations: Validation raw is frozen', async () => {
    const { client } = make([
      json(200, {
        id: 'v-1',
        status: 'PENDING',
        email_address: EMAIL,
        email_address_status: 'PENDING',
        creation_date: 'c',
        last_modification_date: 'm',
        extra: { deep: ['x'] },
      }),
    ]);
    const v = await client.validations.get('v-1');
    expect(deepFrozen(v.raw)).toBe(true);
  });
});

describe('D14: the inspect form carries only the ruled allow-list (JSON serialisation is unchanged)', () => {
  const printed = (o: unknown): string => inspect(o, { depth: 10 });

  it('realtime result prints status, classification, deliverable, risk level and counts only', async () => {
    const r = await realtime(realtimeWire({ unknown_extra: 'RAW_SENTINEL_X9' }));
    const s = printed(r);
    for (const shown of ['VALID', 'true', 'LOW']) expect(s).toContain(shown);
    for (const secret of [
      'pii.sentinel',
      'example.com',
      '1.2.3.4',
      'RAW_SENTINEL_X9',
      'smtp',
      'google',
      'ex1',
    ]) {
      expect(s).not.toContain(secret);
    }
  });

  it('account status prints a subscription summary only', async () => {
    const { client } = make([
      json(200, {
        balance: BALANCE,
        subscription: { id: 'sub-1', plan: { name: PLAN_SENTINEL }, cancel_at_period_end: false },
        top_up: { amount: TOPUP_SENTINEL },
      }),
    ]);
    const s = printed(await client.account.status());
    expect(s).toContain('sub-1');
    expect(s).not.toContain(String(BALANCE));
    expect(s).not.toContain(PLAN_SENTINEL);
    expect(s).not.toContain(TOPUP_SENTINEL);
    expect(s).not.toContain('raw');
  });

  it('list export prints the id only', async () => {
    const { client } = make([json(200, { id: 'exp-1', download_link: LINK })]);
    const s = printed(await client.lists.exportLink('list-1'));
    expect(s).toContain('exp-1');
    expect(s).not.toContain('DL_SENTINEL_X9');
    expect(s).not.toContain('raw');
  });

  it('list details print id, status, progress and metric counts only', async () => {
    const s = printed(await listDetails(detailsWire()));
    for (const shown of ['list-1', 'COMPLETE', '100']) expect(s).toContain(shown);
    for (const secret of ['LIST_NAME_SENTINEL_X9', 'tx-1', '12.5', 'raw', '2026-01-01']) {
      expect(s).not.toContain(secret);
    }
  });

  it('validation prints id, status and email_address_status only', async () => {
    const { client } = make([
      json(200, {
        id: 'v-1',
        status: 'COMPLETE',
        email_address: EMAIL,
        email_address_status: 'VALID',
        creation_date: 'CREATED_SENTINEL',
        last_modification_date: 'm',
      }),
    ]);
    const s = printed(await client.validations.get('v-1'));
    for (const shown of ['v-1', 'COMPLETE', 'VALID']) expect(s).toContain(shown);
    expect(s).not.toContain('pii.sentinel');
    expect(s).not.toContain('CREATED_SENTINEL');
    expect(s).not.toContain('raw');
  });

  it('JSON serialisation is unchanged: it still carries the typed fields', async () => {
    const r = await realtime(realtimeWire());
    expect(JSON.parse(JSON.stringify(r))).toMatchObject({ emailAddress: EMAIL, status: 'VALID' });
  });
});

describe('realtime errors carry outcomeUnknown = true (both modes)', () => {
  const modes: [string, { extended?: boolean } | undefined][] = [
    ['standard', undefined],
    ['extended', { extended: true }],
  ];

  describe.each(modes)('%s mode', (_name, opts) => {
    it('a connection error', async () => {
      const { client } = make([new TypeError('fetch failed')]);
      const err = await client.realtime.validate(EMAIL, opts).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConnectionError);
      expect((err as ConnectionError).outcomeUnknown).toBe(true);
    });

    it.each([500, 502, 503, 504])('a %i response', async (status) => {
      const { client, calls } = make([json(status, { errors: [{ message: 'boom' }] })]);
      const err = await client.realtime.validate(EMAIL, opts).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ServerError);
      expect((err as ServerError).outcomeUnknown).toBe(true);
      expect(calls).toHaveLength(1);
    });
  });

  describe('timeouts', () => {
    let timeoutSpy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      vi.useFakeTimers();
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

    it.each([
      ['standard', undefined, 15_000],
      ['extended', { extended: true }, 40_000],
    ])('%s mode timeout', async (_m, opts, ms) => {
      const fetchImpl = ((_input: string | URL, init: RequestInit = {}) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          if (!signal) return;
          signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
        })) as unknown as typeof fetch;
      const client = new EmailAwesome({
        apiKey: API_KEY,
        fetch: fetchImpl,
        sleep: () => Promise.resolve(),
        random: () => 0,
      });
      const outcome = client.realtime.validate(EMAIL, opts).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(Number(ms));
      const err = await outcome;
      expect(err).toBeInstanceOf(TimeoutError);
      expect((err as TimeoutError).outcomeUnknown).toBe(true);
    });
  });
});
