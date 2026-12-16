/**
 * Memory (SC-007). A 100 MB upload and a 100 MB download against a local HTTP server keep RSS growth under 50 MB.
 * Data is generated on the fly (nothing large is committed); the upload source file and the downloaded file live
 * under os.tmpdir() (honours TMPDIR) and are removed afterwards. Uses the real fetch, with the same lists API as
 * lists.test.ts: upload({ file: path }) and download(listId, path | WritableStream).
 *
 * Each measurement follows one full-size warm-up transfer. The first large transfer in a process makes Node size its
 * heap and buffer pools once (on Node 24 that alone is close to 50 MB); later transfers of the same size reuse them.
 * Measuring after the warm-up isolates what grows with each transfer: an SDK that buffered the file would still add
 * about 100 MB on every transfer and fail.
 */
import { createWriteStream, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EmailAwesome } from '../../src/index.js';
import { hashFilePart, type FilePart } from './file-part-hash.js';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

const tmp = mkdtempSync(join(tmpdir(), 'ea-mem-'));

const SIZE = 100 * 1024 * 1024;
const LIMIT = 50 * 1024 * 1024;
const CHUNK = Buffer.alloc(64 * 1024, 'jane@example.com,VALID\n');

function generated(total: number): Readable {
  let sent = 0;
  return new Readable({
    read() {
      if (sent >= total) return this.push(null);
      const n = Math.min(CHUNK.length, total - sent);
      sent += n;
      this.push(n === CHUNK.length ? CHUNK : CHUNK.subarray(0, n));
    },
  });
}

/** Peak RSS growth over `baseline` while `work` runs. */
async function peakGrowth(work: () => Promise<void>): Promise<number> {
  global.gc?.();
  const baseline = process.memoryUsage().rss;
  let peak = baseline;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 20);
  try {
    await work();
  } finally {
    clearInterval(timer);
  }
  peak = Math.max(peak, process.memoryUsage().rss);
  return peak - baseline;
}

let server: Server;
let client: EmailAwesome;
let uploaded = 0;
let uploadedPart: Promise<FilePart> | undefined;
let size = SIZE;

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'POST' && url.pathname === '/api/validations/lists_bulk') {
      let n = 0;
      req.on('data', (c: Buffer) => (n += c.length));
      uploadedPart = hashFilePart(req);
      req.on('end', () => {
        uploaded = n;
        res
          .writeHead(201, { 'content-type': 'application/json' })
          .end(JSON.stringify({ id: 'l-1', name: 'big.csv', status: 'PENDING', total_emails: 1 }));
      });
    } else if (req.method === 'POST' && url.pathname.endsWith('/export')) {
      req.resume();
      const port = (server.address() as AddressInfo).port;
      res
        .writeHead(201, { 'content-type': 'application/json' })
        .end(JSON.stringify({ id: 'e-1', download_link: `http://127.0.0.1:${port}/big.csv` }));
    } else if (req.method === 'GET' && url.pathname === '/big.csv') {
      res.writeHead(200, { 'content-type': 'text/csv', 'content-length': String(size) });
      generated(size).pipe(res);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  client = new EmailAwesome({
    apiKey: 'ea_test_memory_key',
    baseUrl: `http://127.0.0.1:${port}`,
    timeoutMs: 120_000,
  });
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
});

async function writeSource(path: string, total: number): Promise<void> {
  const out = createWriteStream(path);
  generated(total).pipe(out);
  await once(out, 'close');
}

describe('lists memory (SC-007)', () => {
  it('uploads 100 MB from a path with under 50 MB RSS growth', { timeout: 180_000 }, async () => {
    const src = join(tmp, 'upload-100mb.csv');
    await writeSource(src, SIZE);
    expect(statSync(src).size).toBe(SIZE);
    // full-size warm-up so one-time allocations (heap sizing, undici pools) are in the baseline
    await client.lists.upload({ file: src });

    const growth = await peakGrowth(async () => {
      await client.lists.upload({ file: src });
    });
    expect(uploaded).toBeGreaterThanOrEqual(SIZE);
    expect(growth).toBeLessThan(LIMIT);
    const sourceHash = createHash('sha256');
    for await (const c of createReadStream(src)) sourceHash.update(c as Buffer);
    expect(await uploadedPart).toEqual({ sha256: sourceHash.digest('hex'), length: SIZE });
  });

  it('downloads 100 MB to a path with under 50 MB RSS growth', { timeout: 180_000 }, async () => {
    size = SIZE;
    // full-size warm-up so one-time allocations are in the baseline
    const warm = join(tmp, 'warm-dl.csv');
    await client.lists.download('l-1', warm);
    rmSync(warm);
    const dest = join(tmp, 'download-100mb.csv');
    const growth = await peakGrowth(async () => {
      await client.lists.download('l-1', dest);
    });
    expect(statSync(dest).size).toBe(SIZE);
    expect(growth).toBeLessThan(LIMIT);
  });

  it(
    'downloads 100 MB to a WritableStream with under 50 MB RSS growth',
    { timeout: 180_000 },
    async () => {
      size = SIZE;
      let received = 0;
      const sink = new WritableStream<Uint8Array>({
        write(c) {
          received += c.byteLength;
        },
      });
      const growth = await peakGrowth(async () => {
        await client.lists.download('l-1', sink);
      });
      expect(received).toBe(SIZE);
      expect(growth).toBeLessThan(LIMIT);
    },
  );
});
