import { describe, expect, it } from 'vitest';
import {
  ConnectionError,
  EmailAwesome,
  NotFoundError,
  RateLimitedError,
  ServerError,
} from '../../src/index.js';
import { API_KEY, fakeFetch, fakeSleep, json, type Step } from '../helpers/fake-fetch.js';

function make(steps: Step[], opts: { maxRetries?: number; random?: () => number } = {}) {
  const f = fakeFetch(...steps);
  const s = fakeSleep();
  const client = new EmailAwesome({
    apiKey: API_KEY,
    fetch: f.fetch,
    sleep: s.sleep,
    random: opts.random ?? (() => 1),
    ...(opts.maxRetries === undefined ? {} : { maxRetries: opts.maxRetries }),
  });
  return { client, calls: f.calls, delays: s.delays };
}

const safeGet = { method: 'GET', path: '/api/billing/me', safe: true } as const;
const unsafePost = {
  method: 'POST',
  path: '/api/validations/email_validation',
  safe: false,
  body: { email: 'a@b.co' },
} as const;

describe('retry of safe requests', () => {
  it.each([429, 502, 503, 504])('retries %i then succeeds', async (status) => {
    const { client, calls } = make([json(status, { message: 'x' }), json(200, { ok: 1 })]);
    await expect(client._request(safeGet)).resolves.toEqual({ ok: 1 });
    expect(calls).toHaveLength(2);
  });

  it('retries a network error then succeeds', async () => {
    const { client, calls } = make([new TypeError('fetch failed'), json(200, { ok: 1 })]);
    await expect(client._request(safeGet)).resolves.toEqual({ ok: 1 });
    expect(calls).toHaveLength(2);
  });

  it.each([400, 401, 403, 404, 409, 500])('does not retry %i', async (status) => {
    const { client, calls } = make([json(status, { message: 'x' })]);
    await expect(client._request(safeGet)).rejects.toBeInstanceOf(Error);
    expect(calls).toHaveLength(1);
  });

  it('gives up after maxRetries=3 (4 attempts) and throws the last error', async () => {
    const { client, calls } = make([json(503, { message: 'down' })]);
    await expect(client._request(safeGet)).rejects.toBeInstanceOf(ServerError);
    expect(calls).toHaveLength(4);
  });

  it('honours a custom maxRetries, including 0', async () => {
    const a = make([json(503, {})], { maxRetries: 1 });
    await expect(a.client._request(safeGet)).rejects.toBeInstanceOf(ServerError);
    expect(a.calls).toHaveLength(2);
    const b = make([json(503, {})], { maxRetries: 0 });
    await expect(b.client._request(safeGet)).rejects.toBeInstanceOf(ServerError);
    expect(b.calls).toHaveLength(1);
  });

  it('throws ConnectionError after exhausting retries on network errors, outcomeUnknown false', async () => {
    const { client, calls } = make([new TypeError('fetch failed')]);
    const err = await client._request(safeGet).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as ConnectionError).outcomeUnknown).toBe(false);
    expect(calls).toHaveLength(4);
  });

  it('surfaces a final 429 as RateLimitedError after retries', async () => {
    const { client, calls } = make([json(429, { message: 'slow' })]);
    await expect(client._request(safeGet)).rejects.toBeInstanceOf(RateLimitedError);
    expect(calls).toHaveLength(4);
  });

  it('does not retry a 404 even when other attempts would have succeeded', async () => {
    const { client } = make([json(404, { message: 'nope' }), json(200, {})]);
    await expect(client._request(safeGet)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('backoff schedule', () => {
  it('is exponential from 500 ms, factor 2 (random pinned at the top of the range)', async () => {
    const { client, delays } = make([json(503, {})], { random: () => 1 });
    await client._request(safeGet).catch(() => undefined);
    expect(delays).toEqual([500, 1000, 2000]);
  });

  it('applies full jitter: delay = random * ceiling', async () => {
    const { client, delays } = make([json(503, {})], { random: () => 0.5 });
    await client._request(safeGet).catch(() => undefined);
    expect(delays).toEqual([250, 500, 1000]);
  });

  it('can be zero when random returns 0', async () => {
    const { client, delays } = make([json(503, {})], { random: () => 0 });
    await client._request(safeGet).catch(() => undefined);
    expect(delays).toEqual([0, 0, 0]);
  });

  it('caps the ceiling at 8 s', async () => {
    const { client, delays } = make([json(503, {})], { maxRetries: 8, random: () => 1 });
    await client._request(safeGet).catch(() => undefined);
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000, 8000]);
  });

  it('honours Retry-After (seconds) instead of the jittered delay', async () => {
    const { client, delays } = make([json(429, {}, { 'retry-after': '2' }), json(200, {})], {
      random: () => 0,
    });
    await client._request(safeGet);
    expect(delays).toEqual([2000]);
  });

  it('caps Retry-After at 8 s', async () => {
    const { client, delays } = make([json(503, {}, { 'retry-after': '120' }), json(200, {})]);
    await client._request(safeGet);
    expect(delays).toEqual([8000]);
  });

  it('ignores an unparseable Retry-After and falls back to jitter', async () => {
    const { client, delays } = make([json(503, {}, { 'retry-after': 'soon' }), json(200, {})], {
      random: () => 1,
    });
    await client._request(safeGet);
    expect(delays).toEqual([500]);
  });
});

describe('unsafe requests', () => {
  it.each([429, 502, 503, 504])('never retries %i', async (status) => {
    const { client, calls, delays } = make([json(status, { message: 'x' }), json(201, {})]);
    await expect(client._request(unsafePost)).rejects.toBeInstanceOf(Error);
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it('never retries a network error and flags outcomeUnknown=true', async () => {
    const { client, calls } = make([new TypeError('fetch failed'), json(201, {})]);
    const err = await client._request(unsafePost).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as ConnectionError).outcomeUnknown).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('unsafe 5xx throws ServerError with outcomeUnknown=true; unsafe 4xx is a definitive non-ServerError answer', async () => {
    const a = make([json(503, {}), json(201, {})]);
    const serverErr = await a.client._request(unsafePost).catch((e: unknown) => e);
    expect(serverErr).toBeInstanceOf(ServerError);
    expect((serverErr as { outcomeUnknown?: boolean }).outcomeUnknown).toBe(true);
    expect(a.calls).toHaveLength(1);
    expect(a.delays).toEqual([]);

    const b = make([json(400, { message: 'bad' }), json(201, {})]);
    const clientErr = await b.client._request(unsafePost).catch((e: unknown) => e);
    expect(clientErr).toBeInstanceOf(Error);
    expect(clientErr).not.toBeInstanceOf(ServerError);
    expect((clientErr as { outcomeUnknown?: boolean }).outcomeUnknown ?? false).toBe(false);
    expect(b.calls).toHaveLength(1);
    expect(b.delays).toEqual([]);
  });
});
