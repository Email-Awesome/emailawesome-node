import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigurationError, EmailAwesome } from '../../src/index.js';
import { API_KEY, fakeFetch, json } from '../helpers/fake-fetch.js';

// A bare `toThrow(undefined)` passes on any throw (including "not a constructor"), so assert the class explicitly.
function configError(fn: () => unknown): Error {
  expect(ConfigurationError).toBeTypeOf('function');
  let thrown: unknown;
  try {
    fn();
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeInstanceOf(ConfigurationError);
  return thrown as Error;
}

describe('client configuration', () => {
  const saved = process.env['EMAIL_AWESOME_API_KEY'];
  beforeEach(() => {
    delete process.env['EMAIL_AWESOME_API_KEY'];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env['EMAIL_AWESOME_API_KEY'];
    else process.env['EMAIL_AWESOME_API_KEY'] = saved;
  });

  it('throws ConfigurationError at construction when no key is given, before any request', () => {
    const { fetch, calls } = fakeFetch(json(200, {}));
    configError(() => new EmailAwesome({ fetch }));
    expect(calls).toHaveLength(0);
  });

  it('treats an empty or blank key as missing', () => {
    const { fetch } = fakeFetch(json(200, {}));
    configError(() => new EmailAwesome({ apiKey: '', fetch }));
    configError(() => new EmailAwesome({ apiKey: '   ', fetch }));
  });

  it('falls back to EMAIL_AWESOME_API_KEY', async () => {
    process.env['EMAIL_AWESOME_API_KEY'] = 'ea_from_env';
    const { fetch, calls } = fakeFetch(json(200, {}));
    const client = new EmailAwesome({ fetch });
    await client._request({ method: 'GET', path: '/api/billing/me', safe: true });
    expect(calls[0]?.headers.get('x-api-key')).toBe('ea_from_env');
  });

  it('prefers an explicit apiKey over the environment', async () => {
    process.env['EMAIL_AWESOME_API_KEY'] = 'ea_from_env';
    const { fetch, calls } = fakeFetch(json(200, {}));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch });
    await client._request({ method: 'GET', path: '/api/billing/me', safe: true });
    expect(calls[0]?.headers.get('x-api-key')).toBe(API_KEY);
  });

  it('defaults the base URL to https://api.emailawesome.com', async () => {
    const { fetch, calls } = fakeFetch(json(200, {}));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch });
    await client._request({ method: 'GET', path: '/api/billing/me', safe: true });
    expect(calls[0]?.url).toBe('https://api.emailawesome.com/api/billing/me');
  });

  it('honours a baseUrl override, tolerating a trailing slash', async () => {
    const { fetch, calls } = fakeFetch(json(200, {}));
    const client = new EmailAwesome({
      apiKey: API_KEY,
      baseUrl: 'https://api.example.test/',
      fetch,
    });
    await client._request({ method: 'GET', path: '/api/billing/me', safe: true });
    expect(calls[0]?.url).toBe('https://api.example.test/api/billing/me');
  });

  it('rejects an invalid baseUrl with ConfigurationError', () => {
    const { fetch } = fakeFetch(json(200, {}));
    configError(() => new EmailAwesome({ apiKey: API_KEY, baseUrl: 'not a url', fetch }));
  });

  it('ConfigurationError for a missing key does not leak any key material', () => {
    const { fetch } = fakeFetch(json(200, {}));
    const err = configError(() => new EmailAwesome({ fetch }));
    expect(err.message).not.toContain(API_KEY);
  });
});
