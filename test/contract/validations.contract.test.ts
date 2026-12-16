import { describe, expect, inject, it } from 'vitest';
import { EmailAwesome, parseCallback } from '../../src/index.js';
import { SKIP_MESSAGE } from './harness.js';

const prismUrl = inject('prismUrl');

describe.skipIf(prismUrl === '')('validations contract (Prism)', () => {
  const client = () => new EmailAwesome({ apiKey: 'ea_contract_test', baseUrl: prismUrl });

  it('create succeeds and parses into a Validation', async () => {
    const out = await client().validations.create({
      email: 'jane@example.com',
      callback: { url: 'https://hooks.example.com/cb', method: 'POST', headers: { 'X-A': 'b' } },
    });
    expect(typeof out).toBe('object');
    expect(typeof out.status).toBe('string');
  });

  it('createBulk succeeds and parses into a BulkValidationResult', async () => {
    const out = await client().validations.createBulk({
      emails: ['jane@example.com', 'john@example.com'],
      callback: { url: 'https://hooks.example.com/cb', method: 'POST', headers: { 'X-A': 'b' } },
    });
    expect(Array.isArray(out.acceptedValidations)).toBe(true);
    expect(Array.isArray(out.rejectedValidations)).toBe(true);
  });

  it.each(['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'PATCH'])(
    'create accepts callback method %s with headers and sends both',
    async (method) => {
      const seen: { method?: string; headers?: Record<string, string> } = {};
      const spy = ((url: string, init?: RequestInit) => {
        const sent = JSON.parse(String(init?.body)) as {
          results_callback: { method: string; headers: Record<string, string> };
        };
        seen.method = sent.results_callback.method;
        seen.headers = sent.results_callback.headers;
        return fetch(url, init);
      }) as typeof fetch;
      const c = new EmailAwesome({ apiKey: 'ea_contract_test', baseUrl: prismUrl, fetch: spy });
      const out = await c.validations.create({
        email: 'jane@example.com',
        callback: { url: 'https://hooks.example.com/cb', method, headers: { 'X-A': 'b' } },
      });
      expect(typeof out.id).toBe('string');
      expect(seen.method).toBe(method);
      expect(seen.headers).toEqual({ 'X-A': 'b' });
    },
  );

  it('createBulk with headers and a PUT method sends both, and the entries parse field by field', async () => {
    const seen: { method?: string; headers?: Record<string, string> } = {};
    const spy = ((url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as {
        results_callback: { method: string; headers: Record<string, string> };
      };
      seen.method = sent.results_callback.method;
      seen.headers = sent.results_callback.headers;
      return fetch(url, init);
    }) as typeof fetch;
    const c = new EmailAwesome({ apiKey: 'ea_contract_test', baseUrl: prismUrl, fetch: spy });
    const out = await c.validations.createBulk({
      emails: ['jane@example.com'],
      callback: { url: 'https://hooks.example.com/cb', method: 'PUT', headers: { 'X-A': 'b' } },
    });
    expect(seen.method).toBe('PUT');
    expect(seen.headers).toEqual({ 'X-A': 'b' });
    for (const v of out.acceptedValidations) {
      expect(typeof v.id).toBe('string');
      expect(typeof v.status).toBe('string');
    }
  });

  it('get succeeds and parses into a Validation', async () => {
    const out = await client().validations.get('some-id');
    expect(typeof out).toBe('object');
    expect(typeof out.id).toBe('string');
  });

  it('a Prism validation body round-trips through parseCallback', async () => {
    const out = await client().validations.get('some-id');
    expect(parseCallback(JSON.stringify(out)).id).toBe(out.id);
  });
});

describe.skipIf(prismUrl !== '')('validations contract (skipped)', () => {
  it.skip(SKIP_MESSAGE, () => {});
});
