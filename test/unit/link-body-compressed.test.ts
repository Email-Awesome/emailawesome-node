/**
 * Link-host error bodies that are compressed (Content-Encoding) and inflate past 64 KiB, with
 * The 64 KiB cut landing inside a signature, leak no prefix of the signature of 4 or more characters (D22:
 * The cut is on the DECODED size, the final partial token is dropped). Mirrors the Python
 * "compressed"/"multi_member" cases. Node's fetch (undici) decodes gzip, deflate (zlib or raw) and br itself,
 * so these run against a real loopback link host through the global fetch. Also the two read-probe edge cases
 * from review: an empty chunk at the boundary, and a probe read that fails.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError, AuthenticationError, EmailAwesome, NotFoundError } from '../../src/index.js';
import { API_KEY, fakeFetch, json } from '../helpers/fake-fetch.js';

const SIG = 'abcd1234efgh';
const CUT = 64 * 1024;

/** `keep` characters of `tail` land before the 64 KiB cut; filler is separator-terminated words. */
const straddle = (tail: string, keep: number, extra = 'after '.repeat(5000)): string => {
  const lead = CUT - keep;
  return `${'pad '.repeat(Math.floor((lead - 1) / 4))}${' '.repeat((lead - 1) % 4)} ${tail} ${extra}`;
};

let server: Server;
let base: string;
let respond: (res: ServerResponse) => void = (res) => res.writeHead(500).end();

beforeAll(async () => {
  server = createServer((_req, res) => respond(res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

/** Export POST answered by a fake; the link GET goes through the real global fetch. */
async function linkFailure(): Promise<ApiError> {
  const link = `${base}/e-1.csv?X-Amz-Signature=${SIG}`;
  const api = fakeFetch(json(201, { id: 'e-1', download_link: link }));
  const routed = ((url: string, init?: RequestInit) =>
    url.startsWith(base) ? fetch(url, init) : api.fetch(url, init)) as typeof fetch;
  const client = new EmailAwesome({ apiKey: API_KEY, fetch: routed, maxRetries: 0 });
  const e = (await client.lists
    .download('l-1', new WritableStream<Uint8Array>())
    .catch((x: unknown) => x)) as ApiError;
  expect(e).toBeInstanceOf(ApiError);
  return e;
}

const surfaces = (e: ApiError): string =>
  [e.message, JSON.stringify(e.messages), JSON.stringify(e.body ?? null), String(e)].join('\n');

function expectNoPrefix(e: ApiError): void {
  const all = surfaces(e);
  for (let n = 4; n <= SIG.length; n++) expect(all).not.toContain(SIG.slice(0, n));
  expect(all).not.toContain(SIG);
}

function serve(status: number, encoding: string, payload: Buffer): void {
  respond = (res) =>
    res
      .writeHead(status, {
        'content-type': 'text/plain',
        'content-encoding': encoding,
        'content-length': String(payload.length),
      })
      .end(payload);
}

const D = straddle(SIG, 6);
const encoders: [string, string, (b: Buffer) => Buffer][] = [
  ['gzip', 'gzip', (b) => gzipSync(b)],
  ['deflate (zlib)', 'deflate', (b) => deflateSync(b)],
  ['deflate (raw)', 'deflate', (b) => deflateRawSync(b)],
  ['brotli', 'br', (b) => brotliCompressSync(b)],
];

describe.each([403, 404, 500])('compressed link-host error body, status %i', (status) => {
  it.each(encoders)(
    '%s inflating past 64 KiB, cut inside the signature, leaks no prefix',
    async (_n, enc, fn) => {
      expect(Buffer.byteLength(D)).toBeGreaterThan(CUT);
      serve(status, enc, fn(Buffer.from(D)));
      const e = await linkFailure();
      expect(e.httpStatus).toBe(status);
      expectNoPrefix(e);
      // The body was really decoded and cut at the boundary (not blanked, not the raw bytes)
      if (status !== 403) expect(String(e.body)).toContain('pad pad');
    },
  );

  it('multi-member gzip with the cut inside the signature (second member) leaks no prefix', async () => {
    const buf = Buffer.from(D);
    serve(
      status,
      'gzip',
      Buffer.concat([gzipSync(buf.subarray(0, CUT - 3)), gzipSync(buf.subarray(CUT - 3))]),
    );
    const e = await linkFailure();
    expect(e.httpStatus).toBe(status);
    expectNoPrefix(e);
  });

  it('multi-member gzip split inside the signature, both members below the cap, leaks no prefix', async () => {
    const small = `pad pad ${SIG} tail`;
    const at = 'pad pad abcd'.length;
    serve(status, 'gzip', Buffer.concat([gzipSync(small.slice(0, at)), gzipSync(small.slice(at))]));
    const e = await linkFailure();
    expect(e.httpStatus).toBe(status);
    expectNoPrefix(e);
    expect(String(e.body)).toContain('pad pad');
  });

  it('data trailing the compressed stream does not turn the body into a leak', async () => {
    serve(
      status,
      'gzip',
      Buffer.concat([gzipSync(Buffer.from(D)), Buffer.from('trailing-garbage-bytes')]),
    );
    const e = await linkFailure();
    expect(e.httpStatus).toBe(status);
    expectNoPrefix(e);
  });
});

describe('link-host 404 message and String(e)', () => {
  it('a plain-text 404 echoing the signature leaks it in neither message nor String(e)', async () => {
    respond = (res) =>
      res.writeHead(404, { 'content-type': 'text/plain' }).end(`no such file ${SIG}`);
    const e = await linkFailure();
    expect(e).toBeInstanceOf(NotFoundError);
    expect(e.message).toBe('HTTP 404: no such file [REDACTED]');
    expect(String(e)).not.toContain(SIG);
    expect(String(e)).not.toContain('abcd');
  });

  it('a JSON 404 echoing the signature leaks it in neither message, messages nor String(e)', async () => {
    respond = (res) =>
      res
        .writeHead(404, { 'content-type': 'application/json' })
        .end(JSON.stringify({ message: `missing ${SIG}` }));
    const e = await linkFailure();
    expect(e).toBeInstanceOf(NotFoundError);
    expect(e.message).toBe('HTTP 404: missing [REDACTED]');
    expect(e.messages).toEqual(['missing [REDACTED]']);
    expect(String(e)).not.toContain(SIG);
  });
});

describe('read probe at exactly 64 KiB', () => {
  function fromChunks(status: number, chunks: Uint8Array[]): Response {
    const it = chunks[Symbol.iterator]();
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          const n = it.next();
          if (n.done === true) c.close();
          else c.enqueue(n.value);
        },
      }),
      { status, headers: { 'content-type': 'text/plain' } },
    );
  }

  async function fakeLinkFailure(link: Response): Promise<ApiError> {
    const f = fakeFetch(
      json(201, {
        id: 'e-1',
        download_link: `https://files.example.com/e-1.csv?X-Amz-Signature=${SIG}`,
      }),
      link,
    );
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch, maxRetries: 0 });
    return (await client.lists
      .download('l-1', new WritableStream<Uint8Array>())
      .catch((x: unknown) => x)) as ApiError;
  }

  it('an empty chunk right after the 64 KiB is not taken as the end of the body: no prefix leaks', async () => {
    const enc = new TextEncoder();
    const head = enc.encode(straddle(SIG, 6, '').slice(0, CUT));
    expect(head.length).toBe(CUT);
    const e = await fakeLinkFailure(
      fromChunks(403, [head, new Uint8Array(0), enc.encode(`${SIG.slice(6)} after`)]),
    );
    expect(e).toBeInstanceOf(AuthenticationError);
    expectNoPrefix(e);
  });

  it('a probe read that fails after 64 KiB still gives the link-host status, not ConnectionError', async () => {
    const enc = new TextEncoder();
    const head = enc.encode(straddle(SIG, 6, '').slice(0, CUT));
    let sent = false;
    const failing = new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (!sent) {
            sent = true;
            c.enqueue(head);
          } else c.error(new TypeError('terminated'));
        },
      }),
      { status: 403, headers: { 'content-type': 'text/plain' } },
    );
    const e = await fakeLinkFailure(failing);
    expect(e).toBeInstanceOf(AuthenticationError);
    expect(e.httpStatus).toBe(403);
    expectNoPrefix(e);
  });
});
