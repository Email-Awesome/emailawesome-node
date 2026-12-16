import { describe, expect, inject, it } from 'vitest';
import { EmailAwesome } from '../../src/index.js';
import { SKIP_MESSAGE } from './harness.js';

const prismUrl = inject('prismUrl');

describe.skipIf(prismUrl === '')('realtime contract (Prism)', () => {
  const client = () => new EmailAwesome({ apiKey: 'ea_contract_test', baseUrl: prismUrl });

  it('standard validate succeeds and parses into a RealtimeResult', async () => {
    const out = await client().realtime.validate('jane@example.com');
    expect(typeof out).toBe('object');
    expect(Array.isArray(out.mxRecords)).toBe(true);
    expect(Array.isArray(out.ips)).toBe(true);
    expect(typeof out.raw).toBe('object');
    expect(typeof out.deliverable).toBe('boolean');
    expect(typeof out.riskLevel).toBe('string');
    expect(out.mxRecords.length).toBeGreaterThan(0);
    for (const mx of out.mxRecords) {
      expect(typeof mx.priority).toBe('number');
      expect(typeof mx.exchange).toBe('string');
    }
  });

  it('extended validate succeeds and parses into a RealtimeResult', async () => {
    const out = await client().realtime.validate('jane@example.com', { extended: true });
    expect(Array.isArray(out.mxRecords)).toBe(true);
    expect(Array.isArray(out.ips)).toBe(true);
    expect(typeof out.raw).toBe('object');
    expect(typeof out.deliverable).toBe('boolean');
    expect(typeof out.riskLevel).toBe('string');
    expect(out.mxRecords.length).toBeGreaterThan(0);
    for (const mx of out.mxRecords) {
      expect(typeof mx.priority).toBe('number');
      expect(typeof mx.exchange).toBe('string');
    }
  });
});

describe.skipIf(prismUrl !== '')('realtime contract (skipped)', () => {
  it.skip(SKIP_MESSAGE, () => {});
});
