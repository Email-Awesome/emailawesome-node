/**
 * Upload content integrity under short reads. A FIFO yields short reads (a few KB each) and the
 * server pauses reading the request body, so the client socket is backpressured while undici keeps pulling chunks.
 * The received `file` part must be byte-identical to what the producer wrote. A reader that reuses buffers for
 * chunks still queued in the socket corrupts the bytes while the server still answers 201.
 *
 * Sensitivity does not depend on a fixed sleep. The server keeps the body paused until the client has demonstrably
 * queued chunks: the producer has handed the client at least MIN_QUEUED_CHUNKS and then makes no further progress
 * (the backpressured socket stopped the client pulling, so the chunks it has read ahead sit queued in the client).
 * Waiting longer only makes the check stricter, never weaker.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, mkdtempSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError, ConnectionError, EmailAwesome } from '../../src/index.js';
import { hashFilePart, type FilePart } from './file-part-hash.js';

const canFifo = process.platform === 'linux';

/** A FIFO at a fresh path (own mkdtemp dir per call), so a rerun or retry never hits EEXIST. */
function makeFifo(label: string): string {
  const fifo = join(mkdtempSync(join(tmp, `${label}-`)), 'source.fifo');
  execFileSync('mkfifo', [fifo]);
  return fifo;
}
const tmp = mkdtempSync(join(tmpdir(), 'ea-integrity-'));

const CHUNK = 1024;
const CHUNKS = 24 * 1024; // 24 MB, well beyond loopback socket buffers
/** The producer must have written at least this many chunks before a stall counts as backpressure. */
const MIN_QUEUED_CHUNKS = 512;
/** No producer progress for this long, after MIN_QUEUED_CHUNKS, means the client stopped pulling. */
const STALL_MS = 750;
/** A timer tick later than this after the previous one means the event loop was frozen, not backpressured. */
const TICK_GAP_MS = 250;
/** Upper bound for the guard's own release loop after a failed upload. */
const GUARD_DEADLINE_MS = 30_000;
/** Upper bound for the wait: a client that never stalls fails the test instead of hanging. */
const QUEUE_WAIT_LIMIT_MS = 60_000;

const progress = { written: 0, reachedQueued: false };

/** Distinct, patterned 1 KB chunk: its index repeated as text, so any overwrite or reorder is visible. */
function chunkAt(i: number): Buffer {
  const line = `chunk-${String(i).padStart(8, '0')}|`;
  return Buffer.from(line.repeat(Math.ceil(CHUNK / line.length)).slice(0, CHUNK));
}

/**
 * Uploads from a FIFO fed by a producer. The producer's open() blocks until a reader opens the FIFO, so an upload
 * that fails before opening it would hang the test forever. On failure the guard opens the read end NON-blocking
 * (returns at once whether or not a writer exists, so it can never hang) and closes it, which releases a writer
 * blocked in open (it then gets EPIPE); it repeats until the producer has settled, which covers a writer that has
 * not reached open() yet, and does nothing when the producer already finished.
 */
async function uploadFromFifo(c: EmailAwesome, fifo: string, chunks: number) {
  let settled = false;
  const producer = (async () => {
    const handle = await open(fifo, 'w'); // blocks until a reader opens the FIFO
    try {
      for (let i = 0; i < chunks; i++) {
        await handle.write(chunkAt(i));
        progress.written = i + 1;
        if (i % 4 === 0) await new Promise((r) => setImmediate(r)); // keep reads short
      }
    } finally {
      await handle.close();
    }
  })().finally(() => {
    settled = true;
  });
  producer.catch(() => undefined); // observed here; success path still awaits it and sees the rejection
  try {
    const list = await c.lists.upload({ file: fifo, filename: 'f.csv' });
    await producer;
    return list;
  } catch (error) {
    const guardDeadline = Date.now() + GUARD_DEADLINE_MS;
    while (!settled && Date.now() < guardDeadline) {
      await (await open(fifo, constants.O_RDONLY | constants.O_NONBLOCK)).close();
      await new Promise((r) => setTimeout(r, 10));
    }
    if (settled) await producer.catch(() => undefined);
    throw error;
  }
}

let server: Server;
let client: EmailAwesome;
let received: Promise<FilePart>;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.method !== 'POST') return void res.writeHead(404).end();
    req.pause(); // backpressure the client socket
    received = hashFilePart(req);
    const started = Date.now();
    let lastWritten = -1;
    let lastChange = Date.now();
    let lastTick = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      // A whole-process freeze (GC, a busy CI box) also stops the producer, but it is not backpressure: a tick
      // gap far beyond the 20 ms interval means the loop itself stalled, so restart the stall clock.
      if (now - lastTick >= TICK_GAP_MS) lastChange = now;
      lastTick = now;
      if (progress.written !== lastWritten) {
        lastWritten = progress.written;
        lastChange = Date.now();
      }
      const stalled = Date.now() - lastChange >= STALL_MS && progress.written >= MIN_QUEUED_CHUNKS;
      progress.reachedQueued = stalled;
      if (stalled || Date.now() - started > QUEUE_WAIT_LIMIT_MS) {
        clearInterval(timer);
        req.resume();
      }
    }, 20);
    timer.unref();
    const stop = () => clearInterval(timer);
    req.on('close', stop);
    req.on('aborted', stop);
    received.then(
      () =>
        res
          .writeHead(201, { 'content-type': 'application/json' })
          .end(JSON.stringify({ id: 'l-1', name: 'f.csv', status: 'PENDING', total_emails: 1 })),
      () => res.writeHead(400).end(),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  client = new EmailAwesome({
    apiKey: 'ea_test_integrity_key',
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    timeoutMs: 120_000,
  });
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
});

describe('lists upload content integrity', () => {
  it.skipIf(!canFifo)(
    'sends byte-identical content when the source yields short reads and the socket is backpressured',
    { timeout: 120_000 },
    async () => {
      // skipped off Linux: relies on mkfifo semantics for short reads
      const fifo = makeFifo('source');

      const expected = createHash('sha256');
      for (let i = 0; i < CHUNKS; i++) expected.update(chunkAt(i));

      progress.written = 0;
      progress.reachedQueued = false;
      const list = await uploadFromFifo(client, fifo, CHUNKS);
      expect(progress.reachedQueued, 'client queued chunks while the server was paused').toBe(true);
      expect(list.id).toBe('l-1');

      const part = await received;
      expect(part.length).toBe(CHUNKS * CHUNK);
      expect(part.sha256).toBe(expected.digest('hex'));
    },
  );

  it.skipIf(!canFifo)(
    'does not hang when the upload fails before opening the FIFO',
    { timeout: 20_000 },
    async () => {
      const fifo = makeFifo('never-opened');
      const unreachable = new EmailAwesome({
        apiKey: 'ea_test_integrity_key',
        baseUrl: 'http://127.0.0.1:1', // nothing listens: fails at connect, the file is never opened
        timeoutMs: 5_000,
        maxRetries: 0,
      });
      await expect(uploadFromFifo(unreachable, fifo, 4)).rejects.toBeInstanceOf(ConnectionError);
    },
  );

  it.skipIf(!canFifo)(
    'surfaces the real error when the upload rejects after the producer already finished',
    { timeout: 10_000 },
    async () => {
      const fifo = makeFifo('rejected-late');
      // Reads the whole body (so the producer completes and closes its write end), then answers 400.
      const rejecting = createServer((req, res) => {
        req.resume();
        req.on('end', () => res.writeHead(400, { 'content-type': 'application/json' }).end('{}'));
      });
      await new Promise<void>((r) => rejecting.listen(0, '127.0.0.1', r));
      try {
        const late = new EmailAwesome({
          apiKey: 'ea_test_integrity_key',
          baseUrl: `http://127.0.0.1:${(rejecting.address() as AddressInfo).port}`,
          timeoutMs: 5_000,
          maxRetries: 0,
        });
        await expect(uploadFromFifo(late, fifo, 4)).rejects.toBeInstanceOf(ApiError);
      } finally {
        rejecting.closeAllConnections();
        await new Promise<void>((r) => rejecting.close(() => r()));
      }
    },
  );
});
