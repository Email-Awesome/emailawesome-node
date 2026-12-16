/**
 * Email token rule `token-v1` (data-model.md "Email token rule"), run against the
 * shared corpus `contracts/redaction-cases.json` (vendored byte-for-byte from the API repo, not shipped in the package).
 *
 * Internal entry points the redactor must implement in `src/redact.ts` (and use from `makeRedactor` in `src/http.ts`):
 * - `redactText(text: string, secrets?: readonly string[]): string`
 * plain-text entry: decode \uXXXX (single pass), NFC, token-v1 email redaction, then secrets
 * (longest first, values shorter than 4 chars skipped) replaced by `[REDACTED]`. Never parses JSON.
 * - `redactJson(value: unknown, secrets?: readonly string[]): unknown`
 * decoded-JSON entry: every string value and every object key goes through `redactText`;
 * colliding keys: the later key in document order wins; non-strings untouched.
 * - `redactOps: { count: number }` (exported from src/redact.ts; read by the worker bundle)
 * test hook. The redactor adds 1 to `redactOps.count` for every character or token it visits
 * (any constant-cost step is fine, but it must be proportional to work done, never skipped).
 *
 * Linear time is asserted WITHOUT wall-clock: each generated case is run at N and N/2 repetitions and the
 * operation count must grow by at most 2.2x (a quadratic redactor gives ~4x), plus an absolute ceiling of
 * 64 operations per input character. The generated (large) cases run inside a worker thread that is terminated
 * after 30 s (hang guard only; see test/helpers/redact-worker.ts). The worker's bundle of src/redact.ts keeps its
 * own `redactOps`, which the worker reads itself.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { ApiError, EmailAwesome } from '../../src/index.js';
import { makeRedactor } from '../../src/http.js';
import { redactJson, redactText } from '../../src/redact.js';
import { API_KEY, fakeFetch, json, text } from '../helpers/fake-fetch.js';
import { runGenerated, type GenCase, type GenSpec } from '../helpers/redact-worker.js';

interface Case {
  id: string;
  kind: 'text' | 'json';
  input?: unknown;
  /** Secret values handed to the redactor; the first entry plays the API key (README "Secrets"). */
  secrets?: string[];
  generate?: GenSpec;
  expected: unknown;
}

const corpusPath = fileURLToPath(new URL('../../contracts/redaction-cases.json', import.meta.url));
const corpusBytes = readFileSync(corpusPath);
const corpus = JSON.parse(corpusBytes.toString('utf8')) as {
  version: number;
  rule: string;
  cases: Case[];
};

/**
 * Drift guard. The corpus is vendored byte-for-byte from the API repo's `contracts/sdk/redaction-cases.json`.
 * Update this hash only together with a re-vendor of that file (and a review of the rule it encodes).
 */
const CORPUS_SHA256 = '5eed5f86f6a573dc8933c9f3dc58ac4b90cddd8845464451b33def88a5fbb986';

/**
 * The internal redactor for a case: with `secrets` it is the real one `client._request` builds (first entry is the
 * API key, which also adds its percent-encoded form; the rest are extra secrets); without, the bare entry points.
 */
function textOf(c: Case, input: string): string {
  return c.secrets === undefined || c.secrets.length === 0
    ? redactText(input)
    : makeRedactor(c.secrets[0]!, c.secrets.slice(1)).text(input);
}
function jsonOf(c: Case, input: unknown): unknown {
  return c.secrets === undefined || c.secrets.length === 0
    ? redactJson(input)
    : makeRedactor(c.secrets[0]!, c.secrets.slice(1)).deep(input);
}

const generated = corpus.cases.filter((c) => c.generate !== undefined);
let generatedRunPromise: ReturnType<typeof runGenerated> | undefined;
function generatedRun() {
  generatedRunPromise ??= runGenerated(generated as unknown as GenCase[]);
  return generatedRunPromise;
}

describe('token-v1 corpus: internal entry points', () => {
  it('the corpus is loaded', () => {
    expect(corpus.cases.length).toBeGreaterThanOrEqual(200);
  });

  it('the vendored corpus is version 1, rule token-v1, and byte-identical to the pinned API-repo file', () => {
    expect(corpus.version).toBe(1);
    expect(corpus.rule).toBe('token-v1');
    expect(createHash('sha256').update(corpusBytes).digest('hex')).toBe(CORPUS_SHA256);
  });

  describe.each(corpus.cases.filter((c) => c.kind === 'text' && c.generate === undefined))(
    'text $id',
    (c) => {
      it('redactText output equals expected', () => {
        expect(textOf(c, c.input as string)).toBe(c.expected);
      });
    },
  );

  // Generated (large) cases run in a worker with a 30 s hang guard; results are shared with the linearity checks.
  describe('generated text cases (worker, hang guard)', () => {
    it(
      'redactText output equals expected for every generated case',
      { timeout: 60_000 },
      async () => {
        const results = await generatedRun();
        for (const c of generated) {
          const r = results.find((x) => x.id === c.id);
          expect(r?.matches, `generated case ${c.id}`).toBe(true);
        }
      },
    );
  });

  describe.each(corpus.cases.filter((c) => c.kind === 'json'))('json $id', (c) => {
    it('redactJson output deep-equals expected', () => {
      expect(jsonOf(c, structuredClone(c.input))).toEqual(c.expected);
    });
  });
});

describe('token-v1 linear time (operation count, no wall-clock)', () => {
  it('there are generated cases', () => {
    expect(generated.length).toBeGreaterThanOrEqual(10);
  });

  it.each(generated.map((c) => [c.id] as const))('%s', { timeout: 60_000 }, async (id) => {
    const r = (await generatedRun()).find((x) => x.id === id);
    expect(r, `result for ${id}`).toBeDefined();
    const { nFull, nHalf, length } = r!;
    expect(nHalf).toBeGreaterThan(0);
    expect(nFull).toBeLessThanOrEqual(64 * length);
    expect(nFull / nHalf).toBeLessThanOrEqual(2.2);
  });
});

/**
 * End to end: EVERY non-generated corpus case goes through `client._request` error mapping. The generated
 * (multi-MB) cases stay on the internal entry points above, where the linear-time guard also runs them.
 */
describe('token-v1 end to end through client._request', () => {
  const plain = corpus.cases.filter((c) => c.generate === undefined);
  const textCases = plain.filter((c) => c.kind === 'text');
  const jsonCases = plain.filter((c) => c.kind === 'json');

  /**
   * `secrets` go through the client like production: the first entry is the API key when it is a legal key (visible
   * ASCII; otherwise the standard test key stands in and every entry is passed as an extra secret), the rest are
   * request secrets.
   */
  async function fail(res: Response, secrets: readonly string[] = []): Promise<ApiError> {
    const { fetch } = fakeFetch(res);
    const keyed = secrets.length > 0 && /^[\x21-\x7e]+$/.test(secrets[0]!);
    const client = new EmailAwesome({
      apiKey: keyed ? secrets[0]! : API_KEY,
      fetch,
      sleep: async () => {},
    });
    const extra = keyed ? secrets.slice(1) : secrets;
    try {
      await client._request({
        method: 'POST',
        path: '/api/validations/email_validation',
        safe: false,
        body: { email: 'sent@sent.test' },
        secrets: [...extra],
      });
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      return e as ApiError;
    }
    throw new Error('expected rejection');
  }

  const showAll = (err: ApiError): string => inspect(err, { showHidden: true, depth: 10 });

  // Whatever the error prints for a harmless body (class name, stack paths, ...) is not a leak.
  let baseline = '';
  beforeAll(async () => {
    baseline = (
      showAll(await fail(text(400, 'ok'))) + JSON.stringify(await fail(text(400, 'ok')))
    ).toLowerCase();
  });

  function strings(v: unknown, out: string[] = []): string[] {
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
    else if (v !== null && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) {
        out.push(k);
        strings(x, out);
      }
    return out;
  }

  /** Pieces (local parts, domains, escape runs) of the input that the redacted output no longer contains. */
  function fragments(input: unknown, redacted: unknown): string[] {
    const kept = JSON.stringify(redacted).toLowerCase();
    const pieces = strings(input)
      .flatMap((s) => s.split(/[^\p{L}\p{N}._+-]+/u))
      .map((p) => p.toLowerCase())
      .filter((p) => p.length >= 4 && !kept.includes(p) && !baseline.includes(p));
    return [...new Set(pieces)];
  }

  function expectNoFragments(err: ApiError, frags: string[]) {
    const surfaces = [
      err.message,
      JSON.stringify(err.messages),
      JSON.stringify(err.body),
      String(err),
      JSON.stringify(err),
      showAll(err),
    ].map((x) => x.toLowerCase());
    for (const f of frags) for (const surface of surfaces) expect(surface).not.toContain(f);
  }

  function expectSurfaces(
    err: ApiError,
    messages: string[],
    body: unknown,
    input: unknown,
    redacted: unknown,
  ) {
    // data-model step 8: the message carries the FIRST text only; empty strings yield no text
    const message = messages.length > 0 ? `HTTP 400: ${messages[0]}` : 'HTTP 400';
    expect(err.message).toBe(message);
    expect(err.messages).toStrictEqual(messages);
    expect(err.body).toEqual(body);
    expect(String(err)).toBe(`BadRequestError: ${message}`);
    const ser = JSON.parse(JSON.stringify(err)) as { messages: string[]; body: unknown };
    expect(ser.messages).toStrictEqual(messages);
    expect(ser.body).toEqual(body);
    if (JSON.stringify(redacted).includes('[EMAIL]')) {
      expect(showAll(err)).toContain('[EMAIL]');
    }
    expectNoFragments(err, fragments(input, redacted));
  }

  it('every non-generated case is exercised', () => {
    expect(textCases.length).toBeGreaterThanOrEqual(100);
    expect(jsonCases.length).toBeGreaterThanOrEqual(30);
  });

  describe.each(textCases)('text $id', (c) => {
    const input = c.input as string;
    const want = c.expected as string;
    const isJsonText = (() => {
      try {
        JSON.parse(input);
        return true;
      } catch {
        return false;
      }
    })();

    // A body that is itself valid JSON is legitimately decoded by the client, so it is covered by the
    // KnownErrors variants below instead of as a plain-text body.
    it.skipIf(isJsonText)('plain-text body', async () => {
      const err = await fail(text(400, input), c.secrets);
      expectSurfaces(err, want === '' ? [] : [want], want, input, want);
    });

    it('KnownErrors message and key', async () => {
      const err = await fail(
        json(400, { errors: [{ code: 'BAD', message: input }], uuid: 'req-1', [input]: 'v' }),
        c.secrets,
      );
      const body = { errors: [{ code: 'BAD', message: want }], uuid: 'req-1', [want]: 'v' };
      expectSurfaces(err, want === '' ? [] : [want], body, input, want);
    });
  });

  describe.each(jsonCases)('json $id', (c) => {
    it('decoded JSON body, keys and values', async () => {
      const err = await fail(json(400, c.input), c.secrets);
      const rec = c.expected as Record<string, unknown>;
      // messages (all non-empty errors[].message, else top-level message) come from the already-redacted body;
      // The HTTP message itself carries only the first of them (step 8)
      let messages: string[] = [];
      if (Array.isArray(rec['errors'])) {
        messages = (rec['errors'] as Record<string, unknown>[])
          .map((e) => e['message'])
          .filter((m): m is string => typeof m === 'string' && m !== '');
      } else if (typeof rec['message'] === 'string' && rec['message'] !== '') {
        messages = [rec['message']];
      }
      expectSurfaces(err, messages, c.expected, c.input, c.expected);
    });
  });

  it('emails run before secrets: the order is observable', async () => {
    const { fetch } = fakeFetch(
      json(400, { errors: [{ code: 'BAD', message: 'john.smith@corp.com rejected' }] }),
    );
    const client = new EmailAwesome({ apiKey: API_KEY, fetch, sleep: async () => {} });
    const err = await client.validations
      .create({
        email: 'bob@acme.com',
        callback: { url: 'https://hooks.example.com/cb', headers: { 'X-Auth': 'smith@corp' } },
      })
      .then(
        () => undefined,
        (e: unknown) => e as ApiError,
      );
    // secrets-first would leave "john.[REDACTED].com rejected"
    expect(err?.message).toBe('HTTP 400: [EMAIL] rejected');
    expect(err?.messages).toStrictEqual(['[EMAIL] rejected']);
  });

  it('secrets are replaced longest first', async () => {
    const { fetch } = fakeFetch(
      json(400, { errors: [{ code: 'BAD', message: 'abcdefgh and abcd' }] }),
    );
    const client = new EmailAwesome({ apiKey: API_KEY, fetch, sleep: async () => {} });
    const err = await client.validations
      .create({
        email: 'bob@acme.com',
        callback: {
          url: 'https://hooks.example.com/cb',
          headers: { 'X-A': 'abcd', 'X-B': 'abcdefgh' },
        },
      })
      .then(
        () => undefined,
        (e: unknown) => e as ApiError,
      );
    expect(err?.message).toBe('HTTP 400: [REDACTED] and [REDACTED]');
    expect(err?.messages).toStrictEqual(['[REDACTED] and [REDACTED]']);
  });

  it('emails first, then secrets of 4+ chars; short secrets skipped, codes and requestId intact', async () => {
    const { fetch } = fakeFetch(
      json(400, {
        errors: [{ code: 'BAD_1', message: 'john.smith@corp.com rejected for smith (v1)' }],
        uuid: 'req-1',
      }),
    );
    const client = new EmailAwesome({ apiKey: API_KEY, fetch, sleep: async () => {} });
    const err = await client.validations
      .create({
        email: 'bob@acme.com',
        callback: {
          url: 'https://hooks.example.com/cb',
          headers: { 'X-User': 'smith', 'X-Api-Version': '1' },
        },
      })
      .then(
        () => undefined,
        (e: unknown) => e as ApiError,
      );
    expect(err?.message).toBe('HTTP 400: [EMAIL] rejected for [REDACTED] (v1)');
    expect(err?.messages).toStrictEqual(['[EMAIL] rejected for [REDACTED] (v1)']);
    expect(err?.codes).toStrictEqual(['BAD_1']);
    expect(err?.requestId).toBe('req-1');
  });
});
