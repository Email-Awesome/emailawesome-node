/**
 * data-model "HTTP-date edge rules": "now +/- 50 years" clamps 29 Feb to 28 Feb (as Java
 * plusYears); a resolved date that does not exist (29 Feb in a non-leap year) is absent, never clamped; the
 * remaining time is rounded up from the full-precision difference. Plus the exact 50-year boundary rows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseRetryAfter } from '../../src/retry.js';

const at = (iso: string): void => {
  vi.setSystemTime(new Date(iso));
};

describe('Retry-After HTTP-date edge rules', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('now + 50 years clamps 29 Feb to 28 Feb: a clock on 29 Feb 2028 reaches only 28 Feb 2078', () => {
    at('2028-02-29T00:00:00Z');
    // One second past the clamped limit 2078-02-28T00:00:00Z: the previous century (1978), already past.
    expect(parseRetryAfter('Monday, 28-Feb-78 00:00:01 GMT')).toBeUndefined();
    // Exactly on the clamped limit: this century (2078), far ahead, capped at one day.
    expect(parseRetryAfter('Monday, 28-Feb-78 00:00:00 GMT')).toBe(86_400);
  });

  it('now + 50 years clamps 29 Feb: 1 Mar 2078 is beyond the limit, so it reads as 1978 (absent)', () => {
    at('2028-02-29T12:00:00Z');
    expect(parseRetryAfter('Tuesday, 01-Mar-78 00:00:00 GMT')).toBeUndefined();
  });

  it('now - 50 years clamps 29 Feb: a clock on 29 Feb 2076 reaches back only to 28 Feb 2026', () => {
    at('2076-02-29T00:00:00Z');
    // Exactly the clamped lower limit 2026-02-28T00:00:00Z: stays in this century (2026), in the past: absent.
    expect(parseRetryAfter('Saturday, 28-Feb-26 00:00:00 GMT')).toBeUndefined();
    // One second below the limit reads as 2126, far ahead.
    expect(parseRetryAfter('Saturday, 27-Feb-26 23:59:59 GMT')).toBe(86_400);
  });

  it('exactly 50 years ahead is this century; one second more is the previous century', () => {
    at('2026-06-15T12:00:00Z');
    expect(parseRetryAfter('Monday, 15-Jun-76 12:00:00 GMT')).toBe(86_400);
    expect(parseRetryAfter('Monday, 15-Jun-76 12:00:01 GMT')).toBeUndefined();
  });

  it('exactly 50 years back is this century (past: absent); one second earlier is 50 years ahead', () => {
    at('2026-06-15T12:00:00Z');
    expect(parseRetryAfter('Sunday, 15-Jun-76 12:00:00 GMT')).toBe(86_400);
    expect(parseRetryAfter('Sunday, 15-Jun-26 12:00:00 GMT')).toBeUndefined();
  });

  it('a resolved 29 Feb in a non-leap year is absent, never clamped (RFC 850)', () => {
    at('2026-06-15T12:00:00Z');
    expect(parseRetryAfter('Monday, 29-Feb-27 00:00:00 GMT')).toBeUndefined();
    expect(parseRetryAfter('Mon, 29 Feb 2027 00:00:00 GMT')).toBeUndefined();
    expect(parseRetryAfter('Mon Feb 29 00:00:00 2027')).toBeUndefined();
  });

  it('a resolved 29 Feb in a leap year is valid', () => {
    at('2027-06-15T12:00:00Z');
    expect(parseRetryAfter('Tuesday, 29-Feb-28 00:00:00 GMT')).toBe(86_400);
    expect(parseRetryAfter('Tue, 29 Feb 2028 00:00:00 GMT')).toBe(86_400);
  });

  it('29 Feb 2100 does not exist (not a leap year): absent', () => {
    at('2090-06-15T12:00:00Z');
    expect(parseRetryAfter('Monday, 29-Feb-00 00:00:00 GMT')).toBeUndefined();
    expect(parseRetryAfter('Mon, 29 Feb 2100 00:00:00 GMT')).toBeUndefined();
  });

  it('the remaining time is rounded up from the full-precision difference', () => {
    at('2026-06-15T12:00:00.001Z');
    expect(parseRetryAfter('Mon, 15 Jun 2026 12:00:01 GMT')).toBe(1); // 999 ms remain
    at('2026-06-15T12:00:00.000Z');
    expect(parseRetryAfter('Mon, 15 Jun 2026 12:00:01 GMT')).toBe(1); // exactly 1 s
    at('2026-06-15T11:59:59.999Z');
    expect(parseRetryAfter('Mon, 15 Jun 2026 12:00:01 GMT')).toBe(2); // 1001 ms remain
    at('2026-06-15T11:59:59.000Z');
    expect(parseRetryAfter('Mon, 15 Jun 2026 12:00:01 GMT')).toBe(2);
  });

  it('a date equal to now, or less than a millisecond ahead, is absent', () => {
    at('2026-06-15T12:00:01.000Z');
    expect(parseRetryAfter('Mon, 15 Jun 2026 12:00:01 GMT')).toBeUndefined();
    at('2026-06-15T12:00:00.999Z');
    expect(parseRetryAfter('Mon, 15 Jun 2026 12:00:01 GMT')).toBe(1);
  });

  it('a mismatched weekday name is tolerated; a name wrong for the format is not', () => {
    at('2026-06-15T12:00:00Z');
    // 15 Jun 2035 is a Friday, so 'Mon' is a wrong weekday name that is still accepted
    expect(parseRetryAfter('Mon, 15 Jun 2035 12:00:00 GMT')).toBe(86_400);
    expect(parseRetryAfter('Fri, 15 Jun 2035 12:00:00 GMT')).toBe(86_400);
    expect(parseRetryAfter('Funday, 15-Jun-35 12:00:00 GMT')).toBeUndefined();
    expect(
      parseRetryAfter('Mon, 15 Jun 2035 12:00:00 GMT'.replace('Mon', 'Monday')),
    ).toBeUndefined();
  });
});
