/**
 * Transport contract (resource methods do not exist yet, so the transport is tested directly).
 *
 * Internal API that the transport MUST implement on `EmailAwesome` (src/client.ts, backed by src/http.ts):
 *
 * client._request<T = unknown>(opts: {
 * method: 'GET' | 'POST' | 'PUT' | 'DELETE';
 * path: string;                         // e.g. '/api/billing/me', appended to baseUrl
 * safe: boolean;                        // true => retry policy applies; false => never retried
 * body?: unknown;                       // JSON-serialised, content-type application/json
 * query?: Record<string, string | number | boolean | undefined>;
 * }): Promise<T>                          // resolves with the parsed JSON body (undefined on 204/empty)
 *
 * Constructor options used by tests (in addition to the public apiKey/baseUrl/timeoutMs/maxRetries):
 * fetch?:  typeof fetch                   // injected transport; defaults to globalThis.fetch
 * sleep?:  (ms: number) => Promise<void>  // injected backoff wait; defaults to a real timer
 * random?: () => number                   // injected jitter source in [0, 1); defaults to Math.random
 *
 * Error class is chosen by HTTP status alone (data-model.md Errors): any 409 => DuplicateListUploadError, whatever the
 * body; an unparseable body never changes the class. API-key and request email must never reach logs or errors.
 *
 * src/version.ts exports `VERSION` (equal to package.json "version"). fetch is called as fetch(url, init) with
 * init.method, init.headers (anything `new Headers()` accepts) and init.body (string JSON).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EmailAwesome } from '../../src/index.js';
import { VERSION } from '../../src/version.js';
import { API_KEY, fakeFetch, json } from '../helpers/fake-fetch.js';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

describe('transport', () => {
  it('exposes VERSION equal to package.json version', () => {
    expect(VERSION).toBe(pkg.version);
  });

  it('sends x-api-key and the User-Agent on a GET', async () => {
    const { fetch, calls } = fakeFetch(json(200, { ok: true }));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch });
    await client._request({ method: 'GET', path: '/api/billing/me', safe: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.headers.get('x-api-key')).toBe(API_KEY);
    expect(calls[0]?.headers.get('user-agent')).toBe(
      `emailawesome-node/${pkg.version} (node/${process.version})`,
    );
  });

  it('sends the same headers on a POST with a JSON body', async () => {
    const { fetch, calls } = fakeFetch(json(201, { id: 'v1' }));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch });
    const out = await client._request({
      method: 'POST',
      path: '/api/validations/email_validation',
      safe: false,
      body: { email: 'a@b.co', force_cache_refresh: false },
    });
    expect(out).toEqual({ id: 'v1' });
    const call = calls[0];
    expect(call?.headers.get('x-api-key')).toBe(API_KEY);
    expect(call?.headers.get('user-agent')).toBe(
      `emailawesome-node/${pkg.version} (node/${process.version})`,
    );
    expect(call?.headers.get('content-type')).toContain('application/json');
    expect(JSON.parse(call?.init.body as string)).toEqual({
      email: 'a@b.co',
      force_cache_refresh: false,
    });
  });

  it('sends headers on every retried attempt too', async () => {
    const { fetch, calls } = fakeFetch(json(503, { message: 'x' }), json(200, {}));
    const client = new EmailAwesome({
      apiKey: API_KEY,
      fetch,
      sleep: async () => {},
      random: () => 0,
    });
    await client._request({ method: 'GET', path: '/api/billing/me', safe: true });
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.headers.get('x-api-key')).toBe(API_KEY);
      expect(c.headers.get('user-agent')).toMatch(/^emailawesome-node\/.+ \(node\/v?\d/);
    }
  });

  it('appends query parameters, omitting undefined values', async () => {
    const { fetch, calls } = fakeFetch(json(200, {}));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch });
    await client._request({
      method: 'GET',
      path: '/api/validations/lists/L1',
      safe: true,
      query: { include_emails: true, skip: undefined },
    });
    const url = new URL(calls[0]?.url ?? '');
    expect(url.searchParams.get('include_emails')).toBe('true');
    expect(url.searchParams.has('skip')).toBe(false);
  });

  it('resolves undefined for an empty 204 response', async () => {
    const { fetch } = fakeFetch(new Response(null, { status: 204 }));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch });
    await expect(
      client._request({ method: 'GET', path: '/x', safe: true }),
    ).resolves.toBeUndefined();
  });
});
