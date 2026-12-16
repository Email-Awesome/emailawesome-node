import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmailAwesome } from '../../src/index.js';
import { API_KEY, fakeFetch, json, type Step } from '../helpers/fake-fetch.js';

const EMAIL = 'jane.private@example-pii.test';

let captured: string[] = [];

function record(...args: unknown[]): void {
  captured.push(args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 10 }))).join(' '));
}

beforeEach(() => {
  captured = [];
  for (const m of ['debug', 'info', 'log', 'warn', 'error'] as const) {
    vi.spyOn(console, m).mockImplementation(record);
  }
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    record(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    record(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function expectClean(): void {
  const all = captured.join('\n');
  expect(all).not.toContain(API_KEY);
  expect(all).not.toContain(EMAIL);
}

function make(steps: Step[], extra: Record<string, unknown> = {}) {
  const { fetch, calls } = fakeFetch(...steps);
  const client = new EmailAwesome({ apiKey: API_KEY, fetch, sleep: async () => {}, ...extra });
  return { client, calls };
}

describe('no API key or PII in logs (Constitution V.5, FR-008)', () => {
  it('successful request with an email in the JSON body', async () => {
    const { client, calls } = make([json(201, { id: 'v1' })]);
    await client._request({
      method: 'POST',
      path: '/api/validations/email_validation',
      safe: false,
      body: { email: EMAIL },
    });
    expect(calls).toHaveLength(1);
    expectClean();
  });

  it('retried safe request (429 then 200)', async () => {
    const { client, calls } = make([json(429, { message: 'slow' }), json(200, { ok: true })]);
    await client._request({
      method: 'GET',
      path: '/api/validations/email_validation',
      safe: true,
      query: { email: EMAIL },
    });
    expect(calls).toHaveLength(2);
    expectClean();
  });

  it('error mapping where the server body echoes the key and the email', async () => {
    const { client } = make(
      [
        json(400, {
          size: 1,
          uuid: 'u',
          errors: [{ code: 'c', message: `bad ${API_KEY} for ${EMAIL}`, trace: 't' }],
        }),
      ],
      { maxRetries: 0 },
    );
    await expect(
      client._request({ method: 'POST', path: '/x', safe: false, body: { email: EMAIL } }),
    ).rejects.toBeInstanceOf(Error);
    expectClean();
  });

  it('unsafe request with a network error', async () => {
    const { client } = make([new TypeError(`fetch failed ${API_KEY} ${EMAIL}`)]);
    await expect(
      client._request({ method: 'POST', path: '/x', safe: false, body: { email: EMAIL } }),
    ).rejects.toBeInstanceOf(Error);
    expectClean();
  });

  it('client construction and inspect/JSON of the client', () => {
    const { client } = make([json(200, {})]);
    JSON.stringify(client);
    inspect(client, { depth: 10, showHidden: true });
    expectClean();
    expect(JSON.stringify(client)).not.toContain(API_KEY);
    expect(inspect(client, { depth: 10, showHidden: true })).not.toContain(API_KEY);
  });
});
