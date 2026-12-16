/**
 * data-model.md "Email token rule" step 6 (human decision 2026-11-24): each secret is also
 * matched in its JSON string-escaped form (no surrounding quotes). An error body that looks like JSON but fails
 * to parse (truncated) is redacted as plain text, so a header value containing `"`, `\` or a control character
 * shows up JSON-escaped there. Callback-header values travel in the request body, so any character is possible.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError, EmailAwesome } from '../../src/index.js';
import { API_KEY } from '../helpers/fake-fetch.js';
import { redactText } from '../../src/redact.js';

let server: Server;
let baseUrl = '';
let rawResponse = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(rawResponse);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function surfaces(err: ApiError): string[] {
  return [
    err.message,
    JSON.stringify(err.messages),
    typeof err.body === 'string' ? err.body : JSON.stringify(err.body),
    String(err),
    JSON.stringify(err),
    inspect(err, { showHidden: true, depth: 10 }),
  ];
}

async function run(
  headerValue: string,
  response: string,
  apiKey: string = API_KEY,
): Promise<ApiError> {
  rawResponse = response;
  const client = new EmailAwesome({ apiKey, baseUrl, sleep: async () => {} });
  const err = await client.validations
    .create({
      email: 'bob@acme.com',
      callback: { url: 'https://hooks.example.com/cb', headers: { 'X-Token': headerValue } },
    })
    .then(
      () => undefined,
      (e: unknown) => e as ApiError,
    );
  expect(err).toBeInstanceOf(ApiError);
  return err as ApiError;
}

const TRUNC = '{"errors":[{"message":"bad ';
const EXPECTED = `HTTP 400: ${TRUNC}[REDACTED]`;

describe('JSON-escaped secret form in an unparseable JSON-looking body', () => {
  it('redacts a header value containing a double quote', async () => {
    const err = await run('ab"cd-secret', `${TRUNC}ab\\"cd-secret`);
    expect(err.message).toBe(EXPECTED);
    expect(err.messages).toEqual([`${TRUNC}[REDACTED]`]);
    expect(err.body).toBe(`${TRUNC}[REDACTED]`);
    for (const s of surfaces(err)) expect(s).not.toContain('cd-secret');
  });

  it('redacts a header value containing a backslash', async () => {
    const err = await run('C:\\tok\\x', `${TRUNC}C:\\\\tok\\\\x`);
    expect(err.message).toBe(EXPECTED);
    expect(err.messages).toEqual([`${TRUNC}[REDACTED]`]);
    expect(err.body).toBe(`${TRUNC}[REDACTED]`);
    for (const s of surfaces(err)) expect(s).not.toContain('tok');
  });

  it('redacts a header value containing a tab (short escape \\t)', async () => {
    const err = await run('ab\tcd-secret', `${TRUNC}ab\\tcd-secret`);
    expect(err.message).toBe(EXPECTED);
    expect(err.messages).toEqual([`${TRUNC}[REDACTED]`]);
    expect(err.body).toBe(`${TRUNC}[REDACTED]`);
    for (const s of surfaces(err)) expect(s).not.toContain('cd-secret');
  });

  it('redacts a header value containing a newline (short escape \\n)', async () => {
    const err = await run('ab\ncd-secret', `${TRUNC}ab\\ncd-secret`);
    expect(err.message).toBe(EXPECTED);
    expect(err.messages).toEqual([`${TRUNC}[REDACTED]`]);
    expect(err.body).toBe(`${TRUNC}[REDACTED]`);
    for (const s of surfaces(err)) expect(s).not.toContain('cd-secret');
  });

  it('redacts a header value containing a control character written as \\u001f', async () => {
    const err = await run('ab\u001fcd-secret', `${TRUNC}ab\\u001fcd-secret`);
    expect(err.message).toBe(EXPECTED);
    expect(err.messages).toEqual([`${TRUNC}[REDACTED]`]);
    expect(err.body).toBe(`${TRUNC}[REDACTED]`);
    for (const s of surfaces(err)) expect(s).not.toContain('cd-secret');
  });

  it('redacts an API key containing a backslash echoed JSON-escaped', async () => {
    const key = 'ea_key\\SECRET_123456';
    const err = await run('unrelated-value', `${TRUNC}ea_key\\\\SECRET_123456`, key);
    expect(err.message).toBe(EXPECTED);
    expect(err.body).toBe(`${TRUNC}[REDACTED]`);
    for (const s of surfaces(err)) expect(s).not.toContain('SECRET_123456');
  });

  it('skips a JSON-escaped form shorter than 4 characters (and the raw form too)', async () => {
    // raw 'a"b' (3) escaped 'a\"b' (4): the escaped form is 4 chars and matches; raw is skipped as < 4.
    // Use a value whose every form is under 4: 'ab'.
    const err = await run('ab', `${TRUNC}ab`);
    expect(err.message).toBe(`HTTP 400: ${TRUNC}ab`);
    expect(err.message).not.toContain('[REDACTED]');
  });

  it('applies the 4-char minimum per form: a 3-char raw value whose escaped form is 4+ is redacted only escaped', async () => {
    const err = await run('a"b', `${TRUNC}a\\"b`);
    expect(err.message).toBe(EXPECTED);
  });

  it('guard: a properly parsed JSON body still redacts the decoded value', async () => {
    const err = await run(
      'ab"cd-secret',
      JSON.stringify({ errors: [{ code: 'BAD', message: 'bad ab"cd-secret' }] }),
    );
    expect(err.message).toBe('HTTP 400: bad [REDACTED]');
    for (const s of surfaces(err)) expect(s).not.toContain('cd-secret');
  });
});

describe('JSON-escaped form is matched after step-1 decoding (data-model step 6 clarification)', () => {
  it('redacts a header value with a quote and a control char that has no short escape (\\u0001)', async () => {
    const err = await run('ab"cd\u0001-secret', `${TRUNC}ab\\"cd\\u0001-secret`);
    expect(err.message).toBe(EXPECTED);
    expect(err.messages).toEqual([`${TRUNC}[REDACTED]`]);
    expect(err.body).toBe(`${TRUNC}[REDACTED]`);
    for (const s of surfaces(err)) expect(s).not.toContain('-secret');
  });

  it('redacts a header value that literally contains backslash-u-0041, echoed JSON-escaped', async () => {
    const err = await run('x\\u0041yz-secret', `${TRUNC}x\\\\u0041yz-secret`);
    expect(err.message).toBe(EXPECTED);
    expect(err.messages).toEqual([`${TRUNC}[REDACTED]`]);
    expect(err.body).toBe(`${TRUNC}[REDACTED]`);
    for (const s of surfaces(err)) expect(s).not.toContain('yz-secret');
  });

  // The client rejects control characters in an API key (it is sent as an HTTP header), so this goes
  // through the redactor directly.
  it('redactor: an API key with a quote and a \\u0001 control char, echoed JSON-escaped', () => {
    const key = 'ea"key\u0001SECRET_123456';
    expect(redactText(`${TRUNC}ea\\"key\\u0001SECRET_123456`, [key])).toBe(`${TRUNC}[REDACTED]`);
  });

  it('redactor: a secret literally containing backslash-u-0041, echoed JSON-escaped', () => {
    expect(redactText(`${TRUNC}x\\\\u0041yz-secret`, ['x\\u0041yz-secret'])).toBe(
      `${TRUNC}[REDACTED]`,
    );
  });

  it('redacts an NFD header value with a quote, echoed JSON-escaped (forms are matched after NFC)', async () => {
    const nfd = 'Cafe\u0301';
    const err = await run(`${nfd}"-7f3a9c`, `${TRUNC}${nfd}\\"-7f3a9c`);
    expect(err.message).toBe(EXPECTED);
    expect(err.messages).toEqual([`${TRUNC}[REDACTED]`]);
    expect(err.body).toBe(`${TRUNC}[REDACTED]`);
    for (const s of surfaces(err)) expect(s).not.toContain('7f3a9c');
  });
});

describe('lone surrogate secrets echoed JSON-escaped', () => {
  it('lowercase escape: a header value with a lone high surrogate is redacted', async () => {
    const err = await run('tok\ud800en-secret', `${TRUNC}tok\\ud800en-secret`);
    expect(err.message).toBe(EXPECTED);
    expect(err.body).toBe(`${TRUNC}[REDACTED]`);
    for (const s of surfaces(err)) expect(s).not.toContain('en-secret');
  });

  it('uppercase hex escape: \\uD800 is redacted the same way', async () => {
    const err = await run('tok\ud800en-secret', `${TRUNC}tok\\uD800en-secret`);
    expect(err.message).toBe(EXPECTED);
    expect(err.body).toBe(`${TRUNC}[REDACTED]`);
    for (const s of surfaces(err)) expect(s).not.toContain('en-secret');
  });

  it('redactor: a lone low surrogate (\\udc00 / \\uDC00) echo is redacted', () => {
    expect(redactText(`${TRUNC}tok\\udc00en-secret`, ['tok\udc00en-secret'])).toBe(
      `${TRUNC}[REDACTED]`,
    );
    expect(redactText(`${TRUNC}tok\\uDC00en-secret`, ['tok\udc00en-secret'])).toBe(
      `${TRUNC}[REDACTED]`,
    );
  });

  it('redactor: the raw lone surrogate echoed as is is redacted (guard)', () => {
    expect(redactText('bad tok\ud800en-secret end', ['tok\ud800en-secret'])).toBe(
      'bad [REDACTED] end',
    );
  });
});
