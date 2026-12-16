import { ConfigurationError } from './errors.js';

export const DEFAULT_BASE_URL = 'https://api.emailawesome.com';
export const DEFAULT_TIMEOUT_MS = 30_000;

export const MAX_TIMEOUT_MS = 2_147_483_647; // setTimeout's maximum; larger values fire at once
export const MAX_RETRIES_LIMIT = 10;

export function resolveApiKey(explicit: string | undefined): string {
  const key = (explicit ?? process.env['EMAIL_AWESOME_API_KEY'] ?? '').trim();
  if (key === '') {
    throw new ConfigurationError(
      'Missing API key: pass apiKey or set the EMAIL_AWESOME_API_KEY environment variable',
    );
  }
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new ConfigurationError('Invalid API key: it must contain only visible ASCII characters');
  }
  return key;
}

export function resolveTimeoutMs(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > MAX_TIMEOUT_MS
  ) {
    throw new ConfigurationError(`Invalid timeoutMs: must be a number in (0, ${MAX_TIMEOUT_MS}]`);
  }
  return value;
}

export function resolveMaxRetries(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0 || value > MAX_RETRIES_LIMIT) {
    throw new ConfigurationError(
      `Invalid maxRetries: must be an integer from 0 to ${MAX_RETRIES_LIMIT}`,
    );
  }
  return value;
}

/** http is allowed only for these exact hosts (no DNS, no 127/8 range); everything else must be https. */
export const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Validates the base URL and returns it normalised: scheme and host lower-cased, no trailing slash. */
export function resolveBaseUrl(explicit: string | undefined): string {
  const raw = explicit ?? DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigurationError('Invalid baseUrl: not a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConfigurationError('Invalid baseUrl: must be an http(s) URL');
  }
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new ConfigurationError('Invalid baseUrl: http is allowed only for localhost');
  }
  if (
    url.username !== '' ||
    url.password !== '' ||
    /^[^/]*@/.test(raw.replace(/^[a-z]+:\/\//i, ''))
  ) {
    throw new ConfigurationError('Invalid baseUrl: must not contain credentials');
  }
  if (url.search !== '' || url.hash !== '' || raw.includes('?') || raw.includes('#')) {
    throw new ConfigurationError('Invalid baseUrl: must not contain a query or fragment');
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}
