/**
 * A link host that answers non-2xx with a body echoing the client's API key (raw and
 * percent-encoded) must never surface the key through err.body, err.messages, err.message or
 * String(err). Mirrors the Python test for link-host error bodies.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError, EmailAwesome } from '../../src/index.js';
import { fakeFetch, json } from '../helpers/fake-fetch.js';

const KEY = 'ea_live_Zk9/Qw+Rt=7vXy';
const KEY_ENCODED = encodeURIComponent(KEY);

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

async function linkFailure(): Promise<ApiError> {
  const link = `${base}/e-1.csv?X-Amz-Signature=abcd1234efgh`;
  const api = fakeFetch(json(201, { id: 'e-1', download_link: link }));
  const routed = ((url: string, init?: RequestInit) =>
    url.startsWith(base) ? fetch(url, init) : api.fetch(url, init)) as typeof fetch;
  const client = new EmailAwesome({ apiKey: KEY, fetch: routed, maxRetries: 0 });
  const e = (await client.lists
    .download('l-1', new WritableStream<Uint8Array>())
    .catch((x: unknown) => x)) as ApiError;
  expect(e).toBeInstanceOf(ApiError);
  return e;
}

const echo = `upstream said ${KEY} is bad, also ${KEY_ENCODED}`;
const cases: ReadonlyArray<[string, number, string, string]> = [
  ['plain text 500', 500, 'text/plain', echo],
  ['plain text 502', 502, 'text/plain', echo],
  ['json 500', 500, 'application/json', JSON.stringify({ message: echo, detail: KEY })],
  ['json 503', 503, 'application/json', JSON.stringify({ error: { message: echo } })],
];

describe('link-host error bodies never echo the API key', () => {
  it.each(cases)('%s', async (_name, status, type, body) => {
    respond = (res) => res.writeHead(status, { 'content-type': type }).end(body);
    const e = await linkFailure();
    const surfaces = [
      e.message,
      JSON.stringify(e.messages),
      JSON.stringify(e.body ?? null),
      String(e),
    ];
    for (const s of surfaces) {
      expect(s).not.toContain(KEY);
      expect(s).not.toContain(KEY_ENCODED);
      expect(s).not.toContain(JSON.stringify(KEY).slice(1, -1));
    }
    expect(surfaces.join('\n')).toContain('[REDACTED]');
  });
});
