import { describe, expect, inject, it } from 'vitest';
import { EmailAwesome } from '../../src/index.js';
import { SKIP_MESSAGE } from './harness.js';

const prismUrl = inject('prismUrl');

describe.skipIf(prismUrl === '')('account contract (Prism)', () => {
  const client = () => new EmailAwesome({ apiKey: 'ea_contract_test', baseUrl: prismUrl });

  it('status succeeds and parses into an AccountStatus', async () => {
    const out = await client().account.status();
    expect(typeof out.raw).toBe('object');
    expect(Object.keys(out.raw).length).toBeGreaterThan(0);
    expect(Number.isInteger(out.balance)).toBe(true);
    // The mock returns the schema's first oneOf branch: a Subscription, not null. (The previous check,
    // `subscription === null || typeof subscription === 'object'`, held for every possible value.)
    expect(out.subscription).not.toBeNull();
    expect(typeof out.subscription?.id).toBe('string');
    expect(typeof out.subscription?.cancelAtPeriodEnd).toBe('boolean');
    expect(typeof out.subscription?.raw).toBe('object');
    expect(typeof out.topUp?.['enabled']).toBe('boolean');
  });
});

describe.skipIf(prismUrl !== '')('account contract (skipped)', () => {
  it.skip(SKIP_MESSAGE, () => {});
});
