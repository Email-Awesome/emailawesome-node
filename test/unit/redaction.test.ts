/**
 * Email redaction follows the token rule (data-model.md "Email token rule", human decision
 * 2026-11-24): emails the SDK never sent, in any form, must not survive in any error surface. Exact outputs
 * apply the rule as written (whitespace-only tokens; trailing `. , ; : ! ? ) ] } > '` stay outside
 * [EMAIL]); the shared corpus test is the authority for exact forms. Emails are redacted before secrets.
 */
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { ApiError, EmailAwesome } from '../../src/index.js';
import { API_KEY, fakeFetch, json, text, type Step } from '../helpers/fake-fetch.js';

interface Case {
  name: string;
  email: string;
  /** substrings that must not survive anywhere (matched case-insensitively, NFC-normalised) */
  leaks: string[];
  plainOnly?: boolean;
  /** trailing characters the token rule keeps outside [EMAIL] besides the suffix (step 5) */
  kept?: string;
  sent?: string;
}

const long = `${'a'.repeat(64)}${'b'.repeat(6)}`;
const nfd = 'josé@acme.com';

const cases: Case[] = [
  { name: 'plain', email: 'jane@gmail.com', leaks: ['jane', 'gmail'] },
  {
    name: 'case-changed echo of the request email',
    email: 'jane.doe@example.com',
    leaks: ['jane.doe', 'example.com'],
    sent: 'Jane.Doe@Example.COM',
  },
  { name: 'NFC accent', email: 'josé@acme.com', leaks: ['josé', 'acme.com'] },
  { name: 'NFD accent', email: nfd, leaks: [nfd.split('@')[0] ?? '', 'acme.com'] },
  { name: 'idn domain', email: 'a@bücher.de', leaks: ['bücher', 'cher.de'] },
  { name: 'punycode domain', email: 'user@xn--bcher-kva.de', leaks: ['xn--bcher-kva', 'user@'] },
  { name: 'CJK', email: '用户@例子.广告', leaks: ['用户', '例子'] },
  {
    name: 'Devanagari',
    email: 'उपयोगकर्ता@उदाहरण.भारत',
    leaks: ['उपयोगकर्ता', 'उदाहरण'],
  },
  {
    name: 'Thai',
    email: 'ผู้ใช้@ตัวอย่าง.ไทย',
    leaks: ['ผู้ใช้', 'ตัวอย่าง'],
  },
  {
    name: 'quoted local part',
    email: '"jane.doe"@example.com',
    leaks: ['jane.doe', 'example.com'],
  },
  { name: 'IP literal domain', email: 'user@[192.168.0.1]', leaks: ['192.168.0.1'], kept: ']' },
  { name: 'apostrophe', email: "o'brien@x.com", leaks: ['brien', 'x.com'] },
  { name: '70-char local part', email: `${long}@x.com`, leaks: [long, 'x.com'] },
  { name: 'dotless domain', email: 'user@localhost', leaks: ['localhost'] },
  {
    name: 'percent-encoded',
    email: 'jane%40example.com',
    leaks: ['jane', 'example.com'],
    plainOnly: true,
  },
  {
    name: 'percent-encoded UTF-8',
    email: 'jos%C3%A9%40acme.com',
    leaks: ['jos%c3%a9', 'acme.com', 'josé'],
    plainOnly: true,
  },
];

const norm = (s: string): string => s.normalize('NFC').toLowerCase();
const asciiEscape = (s: string): string =>
  s.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

function surfaces(err: ApiError): string[] {
  return [
    err.message,
    String(err),
    JSON.stringify(err),
    inspect(err, { showHidden: true, depth: 10 }),
    err.stack ?? '',
    JSON.stringify(err.messages),
    typeof err.body === 'string' ? err.body : JSON.stringify(err.body),
  ];
}

async function fail(step: Step, sent = 'sent@sent.test'): Promise<ApiError> {
  const { fetch } = fakeFetch(step);
  const client = new EmailAwesome({ apiKey: API_KEY, fetch, sleep: async () => {} });
  try {
    await client._request({
      method: 'POST',
      path: '/api/validations/email_validation',
      safe: false,
      body: { email: sent },
    });
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    return e as ApiError;
  }
  throw new Error('expected rejection');
}

function expectRedacted(err: ApiError, c: Case): void {
  for (const s of surfaces(err)) {
    const n = norm(s);
    for (const leak of c.leaks) {
      expect(n, `leaked ${JSON.stringify(leak)}`).not.toContain(norm(leak));
      expect(n, `leaked escaped ${JSON.stringify(leak)}`).not.toContain(norm(asciiEscape(leak)));
    }
  }
  expect(JSON.stringify(err)).toContain('[EMAIL]');
  expect(inspect(err, { showHidden: true })).toContain('[EMAIL]');
}

const suffixes = ['.', ')'];

describe.each(cases)('token-rule email redaction: $name', (c) => {
  describe.each(suffixes)('followed by %s', (suffix) => {
    const msg = `Unknown recipient ${c.email}${suffix}`;
    const want = `Unknown recipient [EMAIL]${c.kept ?? ''}${suffix}`;

    it.skipIf(c.plainOnly)('KnownErrors message and trace', async () => {
      const err = await fail(
        json(400, {
          errors: [{ code: 'BAD', message: msg, trace: `at lookup(${c.email}${suffix}` }],
          uuid: 'u-1',
        }),
        c.sent,
      );
      expect(err.messages).toEqual([want]);
      expect(err.message).toBe(`HTTP 400: ${want}`);
      expectRedacted(err, c);
    });

    it.skipIf(c.plainOnly)('gateway {message}', async () => {
      const err = await fail(json(400, { message: msg }), c.sent);
      expect(err.message).toBe(`HTTP 400: ${want}`);
      expectRedacted(err, c);
    });

    it('plain text', async () => {
      const err = await fail(text(400, msg), c.sent);
      expect(err.message).toBe(`HTTP 400: ${want}`);
      expect(err.body).toBe(want);
      expectRedacted(err, c);
    });

    it('truncated non-JSON text (JSON-escaped form)', async () => {
      const raw = `{"errors":[{"message":${JSON.stringify(msg).slice(0, -1)}`;
      const err = await fail(text(400, raw), c.sent);
      expect(err.message).toContain('[EMAIL]');
      expectRedacted(err, c);
    });

    it('HTML', async () => {
      const err = await fail(
        text(400, `<html><body><p>Unknown recipient ${c.email}${suffix}</p></body></html>`),
        c.sent,
      );
      // Token rule: `<addr><suffix></p></body></html>` is a single token; only the trailing `>` stays.
      expect(err.message).toBe('HTTP 400: <html><body><p>Unknown recipient [EMAIL]>');
      expectRedacted(err, c);
    });
  });
});

describe('redaction regressions and ordering', () => {
  it('Unknown recipient jane@example.com. becomes [EMAIL].', async () => {
    const err = await fail(json(400, { message: 'Unknown recipient jane@example.com.' }));
    expect(err.message).toBe('HTTP 400: Unknown recipient [EMAIL].');
  });

  it('validations.create redacts an email the SDK never sent', async () => {
    const { fetch } = fakeFetch(json(400, { message: 'Unknown recipient jane@gmail.com.' }));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch, sleep: async () => {} });
    const err = await client.validations
      .create({ email: 'bob@acme.com', callback: { url: 'https://hooks.example.com/cb' } })
      .then(
        () => undefined,
        (e: unknown) => e as ApiError,
      );
    expect(err?.message).toBe('HTTP 400: Unknown recipient [EMAIL].');
    expect(JSON.stringify(err)).not.toContain('gmail');
  });

  it('emails are redacted before secret substrings (no partial domain left behind)', async () => {
    const { fetch } = fakeFetch(json(400, { message: 'bob@acme.com is invalid' }));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch, sleep: async () => {} });
    const err = await client.validations
      .create({
        email: 'bob@acme.com',
        callback: { url: 'https://hooks.example.com/cb', headers: { 'X-Tenant': 'acme' } },
      })
      .then(
        () => undefined,
        (e: unknown) => e as ApiError,
      );
    expect(err?.message).toBe('HTTP 400: [EMAIL] is invalid');
    expect(err?.message).not.toContain('bob');
  });
});
