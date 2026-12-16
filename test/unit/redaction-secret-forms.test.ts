/**
 * data-model.md "Email token rule" step 6: each secret (API key, every callback header value) is
 * matched in its raw form AND in its step-1 \uXXXX-decoded + NFC form. Identical forms count once, longest
 * first, forms under 4 characters skipped. Callback-header cases run through a real local HTTP stub; the NFD
 * API key cannot travel in a real HTTP header (undici rejects U+0301), so that case uses the fake fetch.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError, EmailAwesome } from '../../src/index.js';
import { redactJson, redactText } from '../../src/redact.js';
import { API_KEY } from '../helpers/fake-fetch.js';

type Mode = 'text' | 'json';
let server: Server;
let baseUrl = '';
let echo = '';
let mode: Mode = 'text';

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (mode === 'json') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ errors: [{ code: 'BAD', message: `invalid header ${echo}` }] }));
      } else {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end(`invalid header ${echo}`);
      }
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

async function viaStub(headerValue: string, echoed: string, m: Mode): Promise<ApiError> {
  echo = echoed;
  mode = m;
  const client = new EmailAwesome({ apiKey: API_KEY, baseUrl, sleep: async () => {} });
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

const NFD = 'Café-7f3a9c';
const NFC = 'Café-7f3a9c';

describe.each<Mode>(['text', 'json'])(
  'secret raw/normalized forms via local stub (%s body)',
  (m) => {
    it('redacts an NFD callback header value echoed as NFD', async () => {
      expect(NFD).not.toBe(NFC);
      const err = await viaStub(NFD, NFD, m);
      for (const s of surfaces(err)) {
        expect(s.normalize('NFC')).not.toContain(NFC);
        expect(s).not.toContain('7f3a9c');
      }
      expect(err.message).toContain('[REDACTED]');
    });

    it('redacts an NFD callback header value echoed as NFC', async () => {
      const err = await viaStub(NFD, NFC, m);
      for (const s of surfaces(err)) expect(s).not.toContain('7f3a9c');
    });

    it('redacts a header value written with literal \\uXXXX characters when echoed decoded', async () => {
      const err = await viaStub('k\\u0065y-secret', 'key-secret', m);
      for (const s of surfaces(err)) expect(s).not.toContain('key-secret');
      expect(err.message).toContain('[REDACTED]');
    });

    it('redacts a literal \\uXXXX header value when echoed as-is (raw form)', async () => {
      const err = await viaStub('k\\u0065y-secret', 'k\\u0065y-secret', m);
      for (const s of surfaces(err)) expect(s).not.toContain('y-secret');
    });

    it('does not redact a form shorter than 4 characters', async () => {
      const err = await viaStub('abc', 'abc', m);
      expect(err.message).toContain('invalid header abc');
      expect(err.message).not.toContain('[REDACTED]');
    });

    it('skips a short normalized form but still redacts the 4-char raw form', async () => {
      const raw = 'ab́c'; // raw 4 chars, NFC 'ábc' is 3 chars
      const err = await viaStub(raw, raw, m);
      expect(err.message).toBe('HTTP 400: invalid header [REDACTED]');
    });
  },
);

describe.each<Mode>(['text', 'json'])(
  'API key raw/normalized forms via local stub (%s body)',
  (m) => {
    // An NFD key cannot travel in a real HTTP header (U+0301 is not a ByteString char), so the decodable
    // form is exercised through a literal \uXXXX escape; the NFC/NFD pair uses Latin-1 'é' (U+00E9).
    async function withKey(key: string, echoed: string): Promise<ApiError> {
      echo = echoed;
      mode = m;
      const client = new EmailAwesome({ apiKey: key, baseUrl, sleep: async () => {} });
      const err = await client.validations
        .create({ email: 'bob@acme.com', callback: { url: 'https://hooks.example.com/cb' } })
        .then(
          () => undefined,
          (e: unknown) => e as ApiError,
        );
      expect(err).toBeInstanceOf(ApiError);
      return err as ApiError;
    }

    it('redacts a key with literal \\uXXXX characters when echoed decoded', async () => {
      const err = await withKey('ea_k\\u0065y_SECRET_123456', 'ea_key_SECRET_123456');
      for (const s of surfaces(err)) expect(s).not.toContain('SECRET_123456');
      expect(err.message).toContain('[REDACTED]');
    });

    // A non-ASCII API key is rejected by the client, so this goes through the redactor directly.
    it('redacts a key with an accent echoed in NFD form', () => {
      const key = 'ea_Café_SECRET_123456';
      const echoedForm = 'ea_Café_SECRET_123456';
      const out =
        m === 'text'
          ? redactText(`invalid header ${echoedForm}`, [key])
          : (
              redactJson({ errors: [{ code: 'BAD', message: `invalid header ${echoedForm}` }] }, [
                key,
              ]) as { errors: { message: string }[] }
            ).errors[0]?.message;
      expect((out ?? '').normalize('NFC')).not.toContain('SECRET_123456');
      expect(out).toContain('[REDACTED]');
    });
  },
);
