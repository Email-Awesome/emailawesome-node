export const BASE_DELAY_MS = 500;
export const MAX_DELAY_MS = 8000;
export const DEFAULT_MAX_RETRIES = 3;

/** Statuses retried for safe operations. 500 is deliberately absent. */
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS.has(status);
}

export const MAX_RETRY_AFTER_SECONDS = 86_400;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SHORT_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const LONG_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

interface Parts {
  month: number;
  d: number;
  hh: number;
  mm: number;
  ss: number;
}

function parts(monthName: string, day: string, h: string, m: string, s: string): Parts | undefined {
  const month = MONTHS.indexOf(monthName);
  if (month < 0) return undefined;
  const p = { month, d: Number(day), hh: Number(h), mm: Number(m), ss: Number(s) };
  if (p.d < 1 || p.d > 31 || p.hh > 23 || p.mm > 59 || p.ss > 59) return undefined;
  return p;
}

/** Epoch ms of the date in the given year, or undefined when it does not exist there. */
function utcMs(year: number, p: Parts): number | undefined {
  const at = new Date(0);
  at.setUTCFullYear(year, p.month, p.d);
  at.setUTCHours(p.hh, p.mm, p.ss, 0);
  if (at.getUTCMonth() !== p.month || at.getUTCDate() !== p.d) return undefined;
  return at.getTime();
}

function shiftYears(ms: number, years: number): number {
  const at = new Date(ms);
  const year = at.getUTCFullYear() + years;
  // Clamp the day like Java plusYears: 29 Feb in a non-leap target year becomes 28 Feb.
  const lastDay = new Date(0);
  lastDay.setUTCFullYear(year, at.getUTCMonth() + 1, 0);
  at.setUTCFullYear(year, at.getUTCMonth(), Math.min(at.getUTCDate(), lastDay.getUTCDate()));
  return at.getTime();
}

/** RFC 9110 rolling two-digit year on full timestamps, relative to `now`. */
function rfc850Ms(yy: number, p: Parts, now: number): number | undefined {
  const century = Math.floor(new Date(now).getUTCFullYear() / 100) * 100;
  let year = century + yy;
  const lenient = (y: number): number => {
    const at = new Date(0);
    at.setUTCFullYear(y, p.month, p.d);
    at.setUTCHours(p.hh, p.mm, p.ss, 0);
    return at.getTime();
  };
  const candidate = lenient(year);
  if (candidate > shiftYears(now, 50)) year -= 100;
  else if (candidate < shiftYears(now, -50)) year += 100;
  return utcMs(year, p);
}

function parseHttpDate(value: string, now: number): number | undefined {
  // IMF-fixdate: Sun, 06 Nov 1994 08:49:37 GMT
  let r = /^([A-Za-z]{3}), (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  if (r) {
    if (!SHORT_DAYS.includes(r[1]!)) return undefined;
    const p = parts(r[3]!, r[2]!, r[5]!, r[6]!, r[7]!);
    return p && utcMs(Number(r[4]), p);
  }
  // RFC 850: Sunday, 06-Nov-94 08:49:37 GMT (rolling two-digit year, RFC 9110)
  r = /^([A-Za-z]{6,9}), (\d{2})-([A-Za-z]{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  if (r) {
    if (!LONG_DAYS.includes(r[1]!)) return undefined;
    const p = parts(r[3]!, r[2]!, r[5]!, r[6]!, r[7]!);
    return p && rfc850Ms(Number(r[4]), p, now);
  }
  // asctime (UTC): Sun Nov  6 08:49:37 1994
  r = /^([A-Za-z]{3}) ([A-Za-z]{3}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(value);
  if (r) {
    if (!SHORT_DAYS.includes(r[1]!)) return undefined;
    const p = parts(r[2]!, r[3]!.trim(), r[4]!, r[5]!, r[6]!);
    return p && utcMs(Number(r[7]), p);
  }
  return undefined;
}

/**
 * Parses a Retry-After header into whole seconds, at most 86400, or undefined. The delta form is
 * ASCII digits only; the date forms (IMF-fixdate, RFC 850, asctime as UTC) give the ceiling of the
 * seconds remaining. Absent, invalid, past or now gives undefined.
 */
export function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  if (/^[0-9]+$/.test(value)) {
    const digits = value.replace(/^0+(?=\d)/, '');
    if (digits.length > 7) return MAX_RETRY_AFTER_SECONDS;
    return Math.min(Number(digits), MAX_RETRY_AFTER_SECONDS);
  }
  const now = Date.now();
  const at = parseHttpDate(value, now);
  if (at === undefined) return undefined;
  const ms = at - now;
  if (ms <= 0) return undefined;
  return Math.min(Math.ceil(ms / 1000), MAX_RETRY_AFTER_SECONDS);
}

/**
 * Delay before retry number `retry` (0-based): Retry-After (capped) when given, else full jitter
 * over min(cap, base * 2^retry).
 */
export function backoffDelayMs(
  retry: number,
  random: () => number,
  retryAfterSeconds?: number,
): number {
  if (retryAfterSeconds !== undefined) return Math.min(retryAfterSeconds * 1000, MAX_DELAY_MS);
  return random() * Math.min(BASE_DELAY_MS * 2 ** retry, MAX_DELAY_MS);
}
