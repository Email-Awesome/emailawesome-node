/**
 * Streamed transfers: the configured timeout covers the wait for headers, then acts
 * as an idle timeout between chunks (data-model "Timeouts on large transfers"). Download links must be https, with
 * http only for localhost, 127.0.0.1 and [::1] (data-model "Download links"). Timing cases run against a real local
 * node:http server with the real fetch; nothing here fakes time.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApiError, ConnectionError, EmailAwesome, TimeoutError } from '../../src/index.js';

const T = 300;
const CHUNK = Buffer.alloc(16 * 1024, 'jane@example.com,VALID\n');
const BIG = Buffer.alloc(64 * 1024, 'x');

type Mode = 'stall' | 'trickle';
let downloadMode: Mode = 'stall';
let uploadMode: Mode = 'stall';
/** Wall-clock time (ms) of the last body chunk the server wrote, or the last upload chunk it read. */
let lastActivity = 0;
/** When set, the export reply carries this download_link instead of the local one. */
let nextLink: string | undefined;
/** When set, the export reply uses this status and body verbatim (no default download_link). */
let nextExport: { status: number; body: Record<string, unknown> } | undefined;
const seenHosts: string[] = [];
let server: Server;
let port = 0;
const timers = new Set<NodeJS.Timeout>();

function every(ms: number, fn: () => boolean): void {
  const t = setInterval(() => {
    if (!fn()) {
      clearInterval(t);
      timers.delete(t);
    }
  }, ms);
  timers.add(t);
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seenHosts.push(req.headers.host ?? '');
    if (req.method === 'POST' && url.pathname === '/api/validations/lists_bulk') {
      if (uploadMode === 'stall') {
        req.once('data', () => {
          lastActivity = Date.now();
          req.pause(); // stop reading: backpressure reaches the client
        });
      } else {
        req.on('data', () => (lastActivity = Date.now()));
        req.on('end', () =>
          res
            .writeHead(201, { 'content-type': 'application/json' })
            .end(JSON.stringify({ id: 'l-1', name: 'a.csv', status: 'PENDING', total_emails: 1 })),
        );
      }
    } else if (req.method === 'POST' && url.pathname.endsWith('/export')) {
      req.resume();
      const link = nextLink;
      if (nextExport !== undefined) {
        res
          .writeHead(nextExport.status, { 'content-type': 'application/json' })
          .end(JSON.stringify(nextExport.body));
        return;
      }
      res.writeHead(201, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          id: 'e-1',
          download_link: link ?? `http://127.0.0.1:${port}/${downloadMode}.csv`,
        }),
      );
    } else if (req.method === 'GET' && url.pathname === '/stall.csv') {
      res.writeHead(200, { 'content-type': 'text/csv' });
      res.write(CHUNK);
      lastActivity = Date.now();
      setTimeout(() => {
        res.write(CHUNK);
        lastActivity = Date.now();
      }, T / 2).unref();
      // then nothing: headers sent, body stalled
    } else if (req.method === 'GET' && url.pathname === '/trickle.csv') {
      res.writeHead(200, { 'content-type': 'text/csv' });
      const started = Date.now();
      every(T / 2, () => {
        if (res.destroyed) return false;
        if (Date.now() - started >= 3.5 * T) {
          res.end();
          return false;
        }
        res.write(CHUNK);
        return true;
      });
    } else if (req.method === 'GET' && url.pathname === '/small.csv') {
      res.writeHead(200, { 'content-type': 'text/csv' }).end('ok\n');
    } else {
      res.writeHead(404).end();
    }
  });
  // Dual-stack wildcard so that every 127.x.x.x address (and ::1) reaches this server: a wrongful request to
  // 127.0.0.2 would be seen. 'listen' reports failures as an 'error' event (not a rejection), so the IPv4-only
  // Wildcard fallback is wired through that event.
  await new Promise<void>((resolve, reject) => {
    const onFirstError = (): void => {
      server.once('error', reject);
      server.listen(0, '0.0.0.0', resolve);
    };
    server.once('error', onFirstError);
    server.listen(0, '::', () => {
      server.removeListener('error', onFirstError);
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  for (const t of timers) clearInterval(t);
  timers.clear();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  lastActivity = 0;
  nextLink = undefined;
  nextExport = undefined;
  seenHosts.length = 0;
});

function make(fetchSpy?: (url: string) => void): EmailAwesome {
  return new EmailAwesome({
    apiKey: 'ea_test_transfer_key',
    baseUrl: `http://127.0.0.1:${port}`,
    timeoutMs: T,
    maxRetries: 0,
    ...(fetchSpy === undefined
      ? {}
      : {
          fetch: ((input: string | URL | Request, init?: RequestInit) => {
            fetchSpy(
              typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
            );
            return globalThis.fetch(input, init);
          }) as typeof fetch,
        }),
  });
}

const sink = () => new WritableStream<Uint8Array>({ write() {} });

/** Rejects with 'HANG' if `p` has not settled within `ms`, so a missing timeout fails fast instead of hanging. */
async function bounded<R>(p: Promise<R>, ms: number): Promise<R | 'HANG'> {
  let t: NodeJS.Timeout | undefined;
  const hang = new Promise<'HANG'>((r) => (t = setTimeout(() => r('HANG'), ms)));
  try {
    return await Promise.race([p, hang]);
  } finally {
    clearTimeout(t);
  }
}

async function outcome(p: Promise<unknown>, ms: number): Promise<unknown> {
  const settled = bounded(
    p.then(
      () => 'OK' as const,
      (e: unknown) => e,
    ),
    ms,
  );
  return settled;
}

/** Pull-based web stream over a generator (pulls only when the transport wants more; cancel stops it). */
function asStream(gen: AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const r = await gen.next();
        if (r.done === true) controller.close();
        else controller.enqueue(r.value);
      },
      async cancel() {
        await gen.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

/** Infinite fast source of upload chunks (the transport pulls it, so it stops under backpressure). */
async function* endless(): AsyncGenerator<Uint8Array> {
  for (;;) {
    yield BIG;
    await new Promise((r) => setImmediate(r));
  }
}

/** A source that yields one chunk every 0.5 x T for 3.5 x T. */
async function* paced(): AsyncGenerator<Uint8Array> {
  const end = Date.now() + 3.5 * T;
  while (Date.now() < end) {
    yield CHUNK;
    await new Promise((r) => setTimeout(r, T / 2));
  }
}

describe('streamed download idle timeout', () => {
  it('a link host that sends headers then stalls raises TimeoutError, not ConnectionError, about one timeout after the last chunk', async () => {
    downloadMode = 'stall';
    const client = make();
    const err = await outcome(client.lists.download('l-1', sink()), 6 * T);
    const settledAt = Date.now();
    expect(err).not.toBe('HANG');
    expect(err).not.toBeInstanceOf(ConnectionError);
    expect(err).toBeInstanceOf(TimeoutError);
    const sinceLast = settledAt - lastActivity;
    expect(sinceLast).toBeGreaterThanOrEqual(0.6 * T);
    expect(sinceLast).toBeLessThanOrEqual(2.5 * T);
  });

  it('a body with a chunk every 0.5 x timeout that runs 3 x timeout or more completes', async () => {
    downloadMode = 'trickle';
    const client = make();
    const started = Date.now();
    const result = await outcome(client.lists.download('l-1', sink()), 8 * T);
    expect(result).toBe('OK');
    expect(Date.now() - started).toBeGreaterThanOrEqual(3 * T);
  });
});

describe('streamed upload idle timeout', () => {
  it('an upload whose server stops reading raises TimeoutError, not ConnectionError, about one timeout after the last chunk', async () => {
    uploadMode = 'stall';
    const client = make();
    const err = await outcome(client.lists.upload({ file: asStream(endless()) }), 6 * T);
    const settledAt = Date.now();
    expect(err).not.toBe('HANG');
    expect(err).not.toBeInstanceOf(ConnectionError);
    expect(err).toBeInstanceOf(TimeoutError);
    expect((err as TimeoutError).outcomeUnknown).toBe(true);
    // The server stopped reading shortly after its first chunk; a whole-call timer would also be ~T, so this
    // only bounds the idle behaviour from above and below
    const sinceLast = settledAt - lastActivity;
    expect(sinceLast).toBeGreaterThanOrEqual(0.6 * T);
    expect(sinceLast).toBeLessThanOrEqual(2.5 * T);
  });

  it('an upload with a chunk every 0.5 x timeout that runs 3 x timeout or more completes', async () => {
    uploadMode = 'trickle';
    const client = make();
    const started = Date.now();
    const result = await outcome(client.lists.upload({ file: asStream(paced()) }), 8 * T);
    expect(result).not.toBe('HANG');
    expect(result).not.toBeInstanceOf(Error);
    expect(result).toBe('OK');
    expect(Date.now() - started).toBeGreaterThanOrEqual(3 * T);
  });
});

describe('download links must be https', () => {
  async function exportWithLink(link: string, calls: string[]): Promise<unknown> {
    nextLink = link;
    const client = make((u) => calls.push(u));
    return outcome(client.lists.download('l-1', sink()), 10_000);
  }

  it.each([
    'http://link.example.test/x',
    'http://203.0.113.7/x',
    'http://localhost.example.test/x',
  ])(
    'http on a non-loopback host (%s) raises ApiError and sends no request to it',
    async (link) => {
      const calls: string[] = [];
      const err = await exportWithLink(link, calls);
      expect(err).toBeInstanceOf(ApiError);
      const host = new URL(link).host;
      expect(calls.filter((u) => u.includes(host))).toEqual([]);
    },
    15_000,
  );

  it('http on 127.0.0.2 (loopback range, not a listed host) raises ApiError and reaches neither fetch nor the server', async () => {
    const calls: string[] = [];
    const host = `127.0.0.2:${port}`;
    const err = await exportWithLink(`http://${host}/x`, calls);
    expect(err).toBeInstanceOf(ApiError);
    expect(calls.filter((u) => u.includes('127.0.0.2'))).toEqual([]);
    expect(seenHosts.filter((h) => h === host)).toEqual([]);
  }, 15_000);

  it('the loopback host match is case-insensitive (LOCALHOST is accepted)', async () => {
    const calls: string[] = [];
    const err = await exportWithLink(`http://LOCALHOST:${port}/small.csv`, calls);
    expect(err).toBe('OK');
    expect(calls.some((u) => u.toLowerCase().includes(`localhost:${port}/small.csv`))).toBe(true);
  });

  it.each(['localhost', '127.0.0.1', '[::1]'])('http on %s is accepted', async (host) => {
    const calls: string[] = [];
    const err = await exportWithLink(`http://${host}:${port}/small.csv`, calls);
    expect(err).toBe('OK');
    expect(calls.some((u) => u.includes(`${host}:${port}/small.csv`))).toBe(true);
  });
});

describe('rejected download link carries the export status', () => {
  async function exportWith(
    status: number,
    body: Record<string, unknown>,
    calls: string[],
    run: (c: EmailAwesome) => Promise<unknown> = (c) => c.lists.download('l-1', sink()),
  ): Promise<unknown> {
    nextExport = { status, body };
    return outcome(run(make((u) => calls.push(u))), 10_000);
  }

  function expectExactApiError(err: unknown, status: number): void {
    expect(err).not.toBe('HANG');
    expect(err).toBeInstanceOf(ApiError);
    expect((err as object).constructor).toBe(ApiError);
    expect((err as ApiError).httpStatus).toBe(status);
  }

  it.each([201, 200])(
    'an http link on a non-loopback host with export status %i rejects with ApiError carrying that status and no fetch to it',
    async (status) => {
      const calls: string[] = [];
      const err = await exportWith(
        status,
        { id: 'e-1', download_link: 'http://evil.example.test/x' },
        calls,
      );
      expectExactApiError(err, status);
      expect(calls.filter((u) => u.includes('evil.example.test'))).toEqual([]);
    },
    15_000,
  );

  it.each([
    ['missing', {}],
    ['a number', { download_link: 5 }],
    ['an empty string', { download_link: '' }],
    ['not a url', { download_link: 'not a url' }],
  ] as const)(
    'download with a download_link that is %s rejects with ApiError status 201 and sends no link fetch',
    async (_name, extra) => {
      const calls: string[] = [];
      const err = await exportWith(201, { id: 'e-1', ...extra }, calls);
      expectExactApiError(err, 201);
      expect(calls.filter((u) => !u.endsWith('/export') && !u.includes('/export?'))).toEqual([]);
    },
    15_000,
  );

  it.each([
    ['missing', {}],
    ['a number', { download_link: 5 }],
  ] as const)(
    'exportLink with a download_link that is %s rejects with ApiError status 201',
    async (_name, extra) => {
      const err = await exportWith(201, { id: 'e-1', ...extra }, [], (c) =>
        c.lists.exportLink('l-1'),
      );
      expectExactApiError(err, 201);
    },
    15_000,
  );

  it.each(['ftp://files.example.test/x', 'file:///etc/passwd', 'data:text/csv,a%0Ab'])(
    'a %s link is rejected as ApiError with the export status and no link fetch',
    async (link) => {
      const calls: string[] = [];
      const err = await exportWith(201, { id: 'e-1', download_link: link }, calls);
      expectExactApiError(err, 201);
      expect(calls.filter((u) => !u.includes('/export'))).toEqual([]);
    },
    15_000,
  );
});
