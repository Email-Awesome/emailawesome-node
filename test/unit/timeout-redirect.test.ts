import { describe, expect, it } from 'vitest';
import { ApiError, EmailAwesome, TimeoutError } from '../../src/index.js';
import { API_KEY, fakeFetch, fakeSleep, json, type Step } from '../helpers/fake-fetch.js';

function make(steps: Step[]) {
  const f = fakeFetch(...steps);
  const s = fakeSleep();
  const client = new EmailAwesome({
    apiKey: API_KEY,
    fetch: f.fetch,
    sleep: s.sleep,
    random: () => 1,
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

const timeoutError = () => new DOMException('The operation timed out.', 'TimeoutError');

describe('timeouts (FR-012, FR-005)', () => {
  it('retries a safe request that times out, with backoff, then succeeds', async () => {
    const { client, calls, delays } = make([
      timeoutError() as unknown as Error,
      json(200, { ok: 1 }),
    ]);
    await expect(client._request(safeGet)).resolves.toEqual({ ok: 1 });
    expect(calls).toHaveLength(2);
    expect(delays).toEqual([500]);
  });

  it('throws TimeoutError with outcomeUnknown=false after exhausting retries on a safe request', async () => {
    const { client, calls } = make([timeoutError() as unknown as Error]);
    const err = await client._request(safeGet).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TimeoutError);
    expect((err as TimeoutError).outcomeUnknown).toBe(false);
    expect(calls).toHaveLength(4);
  });

  it('does not retry an unsafe request that times out and flags outcomeUnknown=true', async () => {
    const { client, calls, delays } = make([timeoutError() as unknown as Error, json(201, {})]);
    const err = await client._request(unsafePost).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TimeoutError);
    expect((err as TimeoutError).outcomeUnknown).toBe(true);
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it('passes an AbortSignal to fetch so a real timeout is enforced', async () => {
    const { client, calls } = make([json(200, {})]);
    await client._request(safeGet);
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('redirects are never followed (credential safety)', () => {
  it('makes every fetch call with redirect manual or error', async () => {
    const { client, calls } = make([json(503, {}), json(200, {})]);
    await client._request(safeGet);
    await client._request(unsafePost);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const c of calls) expect(['manual', 'error']).toContain(c.init.redirect);
  });

  it.each([301, 302, 307, 308])(
    'surfaces a %i to another host as an ApiError without a second fetch',
    async (status) => {
      const { client, calls } = make([
        json(status, {}, { location: 'https://evil.example.com/steal' }),
        json(200, {}),
      ]);
      const err = await client._request(safeGet).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).httpStatus).toBe(status);
      expect(calls).toHaveLength(1);
      expect(calls.some((c) => c.url.includes('evil.example.com'))).toBe(false);
    },
  );

  it('surfaces an http:// downgrade redirect as an ApiError without a second fetch', async () => {
    const { client, calls } = make([
      json(301, {}, { location: 'http://api.emailawesome.com/api/billing/me' }),
      json(200, {}),
    ]);
    const err = await client._request(safeGet).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(calls).toHaveLength(1);
  });

  it('does not follow a redirect for an unsafe request (body never re-sent)', async () => {
    const { client, calls } = make([
      json(307, {}, { location: 'https://evil.example.com/steal' }),
      json(201, {}),
    ]);
    const err = await client._request(unsafePost).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(calls).toHaveLength(1);
  });
});
