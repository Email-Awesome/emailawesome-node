import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmailAwesome, RateLimitedError } from '../../src/index.js';
import { parseRetryAfter } from '../../src/retry.js';
import { API_KEY, fakeFetch, fakeSleep, json } from '../helpers/fake-fetch.js';

// The 8 s cap belongs to the sleep only, never to the surfaced retryAfter.

const HOUR_AHEAD = 'Tue, 24 Nov 2026 13:00:00 GMT';

describe('Retry-After is not capped when parsed (cap applies to the sleep only)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-24T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('parseRetryAfter returns 3600 s for an HTTP-date one hour ahead', () => {
    expect(parseRetryAfter(HOUR_AHEAD)).toBe(3600);
  });

  it('parseRetryAfter keeps delta-seconds "3600" uncapped (guard)', () => {
    expect(parseRetryAfter('3600')).toBe(3600);
  });

  it('an unsafe create 429 with an HTTP-date one hour ahead surfaces retryAfter 3600', async () => {
    const f = fakeFetch(json(429, {}, { 'retry-after': HOUR_AHEAD }));
    const s = fakeSleep();
    const client = new EmailAwesome({
      apiKey: API_KEY,
      fetch: f.fetch,
      sleep: s.sleep,
      random: () => 1,
    });
    const err = await client
      ._request({
        method: 'POST',
        path: '/api/validations/email_validation',
        safe: false,
        body: { email: 'a@b.co' },
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryAfter).toBe(3600);
  });

  it('a safe call still sleeps at most 8000 ms for that header (guard)', async () => {
    const f = fakeFetch(json(429, {}, { 'retry-after': HOUR_AHEAD }), json(200, {}));
    const s = fakeSleep();
    const client = new EmailAwesome({
      apiKey: API_KEY,
      fetch: f.fetch,
      sleep: s.sleep,
      random: () => 1,
    });
    await client._request({ method: 'GET', path: '/api/billing/me', safe: true });
    expect(s.delays).toEqual([8000]);
  });
});
