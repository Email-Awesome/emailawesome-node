import { describe, expect, inject, it } from 'vitest';
import { EmailAwesome } from '../../src/index.js';
import { SKIP_MESSAGE } from './harness.js';

const prismUrl = inject('prismUrl');

describe.skipIf(prismUrl === '')(`contract smoke (Prism)`, () => {
  it('GET /api/billing/me through the real fetch returns a JSON object', async () => {
    const client = new EmailAwesome({ apiKey: 'ea_contract_test', baseUrl: prismUrl });
    const out = await client._request<Record<string, unknown>>({
      method: 'GET',
      path: '/api/billing/me',
      safe: true,
    });
    expect(typeof out).toBe('object');
    expect(Array.isArray(out)).toBe(false);
    expect(Object.keys(out as object).length).toBeGreaterThan(0);
  });
});

describe.skipIf(prismUrl !== '')('contract smoke (skipped)', () => {
  it.skip(SKIP_MESSAGE, () => {});
});
