/** the multipart test helper hashes the part named `file`, wherever it sits among the parts. */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { hashFilePart, type FilePart } from './file-part-hash.js';

const BOUNDARY = 'testBoundary123';
const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

const field = (name: string, value: Buffer | string, filename?: string): Buffer =>
  Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"${
        filename === undefined ? '' : `; filename="${filename}"`
      }\r\n\r\n`,
    ),
    Buffer.from(value),
    Buffer.from('\r\n'),
  ]);
const close = Buffer.from(`--${BOUNDARY}--\r\n`);

async function hashOf(parts: Buffer[], chunkSize = 7): Promise<FilePart> {
  const body = Buffer.concat([...parts, close]);
  let result!: Promise<FilePart>;
  const server = createServer((req, res) => {
    result = hashFilePart(req);
    result.then(
      () => res.writeHead(200).end(),
      () => res.writeHead(400).end(),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // Small TCP writes so the parser sees boundaries split across chunks.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < body.length; i += chunkSize) c.enqueue(body.subarray(i, i + chunkSize));
        c.close();
      },
    });
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    return await result;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

describe('hashFilePart', () => {
  const content = Buffer.from('a@example.test\r\nb@example.test\r\n--not-a-boundary\r\n');

  it('hashes the file part when it is first', async () => {
    const part = await hashOf([field('file', content, 'f.csv'), field('name', 'other')]);
    expect(part).toEqual({ sha256: sha(content), length: content.length });
  });

  it('hashes the file part when other parts come before and after it', async () => {
    const part = await hashOf([
      field('name', 'a name that is not the file'),
      field('file', content, 'f.csv'),
      field('trailing', 'zzz'),
    ]);
    expect(part).toEqual({ sha256: sha(content), length: content.length });
  });

  it('is not fooled by another part whose filename is "file"', async () => {
    const part = await hashOf([field('other', 'decoy', 'file'), field('file', content, 'f.csv')]);
    expect(part).toEqual({ sha256: sha(content), length: content.length });
  });

  it('rejects when there is no file part', async () => {
    await expect(hashOf([field('name', 'x')])).rejects.toThrow(/file part/);
  });
});
