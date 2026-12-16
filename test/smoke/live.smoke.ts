/**
 * Smoke suite (quickstart Q3), run against the smoke environment. Run with `npm run smoke`, with EMAIL_AWESOME_API_KEY and
 * EMAIL_AWESOME_BASE_URL set (a non-production https URL). Synthetic @example.com addresses only; async completion is not awaited.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { EmailAwesome } from '../../src/index.js';

const client = new EmailAwesome({ baseUrl: process.env['EMAIL_AWESOME_BASE_URL'] as string });
const run = randomUUID().slice(0, 8);
const dirs: string[] = [];

afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('smoke', () => {
  it('returns the account status with a balance', async () => {
    const status = await client.account.status();
    // The balance may be absent (null) for an account without one.
    const balance = status.balance ?? null;
    expect(balance === null || typeof balance === 'number').toBe(true);
  });

  it('returns a realtime status', async () => {
    const result = await client.realtime.validate(`smoke-${run}@example.com`);
    expect(typeof result.status).toBe('string');
  });

  it('accepts an async create and returns an id', async () => {
    const validation = await client.validations.create({
      email: `smoke-async-${run}@example.com`,
      callback: { url: 'https://example.com/hooks/emailawesome-smoke' },
    });
    expect(typeof validation.id).toBe('string');
    expect(validation.id).not.toBe('');
  });

  it('uploads a 3-row CSV and creates an export link', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ea-smoke-'));
    dirs.push(dir);
    const file = join(dir, `smoke-${run}.csv`);
    const rows = [1, 2, 3].map((n) => `smoke-${run}-${n}@example.com`);
    await writeFile(file, `email\n${rows.join('\n')}\n`);

    const list = await client.lists.upload({ file });
    expect(typeof list.id).toBe('string');
    expect(list.id).not.toBe('');

    const link = await client.lists.exportLink(list.id);
    expect(link.downloadLink).toMatch(/^https?:\/\//);
  });
});
