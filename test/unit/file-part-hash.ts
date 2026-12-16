/**
 * Test helper: streams a multipart/form-data request and hashes only the content of the part
 * whose Content-Disposition name is `file` (SHA-256 + length), wherever it sits among the parts, without buffering it.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export interface FilePart {
  sha256: string;
  length: number;
}

export function boundaryOf(req: IncomingMessage): string {
  // boundary may be quoted and followed by further parameters: `multipart/form-data; boundary="a b"; charset=utf-8`
  const match = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(String(req.headers['content-type']));
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary) throw new Error('no multipart boundary');
  return boundary;
}

const NAME_FILE = /^content-disposition:[^\r\n]*;\s*name="file"(?:;|\s*$)/im;

/**
 * Feeds each chunk of `req` (in arrival order) through a streaming multipart parser; resolves on 'end' with the
 * hash of the `file` part, rejects when the body is malformed or has no such part.
 */
export function hashFilePart(req: IncomingMessage) {
  const open = Buffer.from(`--${boundaryOf(req)}`);
  const delimiter = Buffer.from(`\r\n--${boundaryOf(req)}`);
  const headerEnd = Buffer.from('\r\n\r\n');
  const hash = createHash('sha256');
  let length = 0;
  let found = false;
  let finished = false;
  // 'preamble' skips to the first boundary line, 'headers' collects a part's headers, 'body' streams its content.
  let state: 'preamble' | 'headers' | 'body' = 'preamble';
  let isFile = false;
  let buf = Buffer.alloc(0);

  const step = (): boolean => {
    if (state === 'preamble') {
      const at = buf.indexOf(open);
      if (at < 0) return false;
      buf = buf.subarray(at + open.length);
      state = 'headers';
    }
    if (state === 'headers') {
      // After a boundary comes either `--` (end) or CRLF then headers,
      if (buf.length < 2) return false;
      if (buf.subarray(0, 2).toString() === '--') {
        finished = true;
        buf = Buffer.alloc(0);
        return false;
      }
      const at = buf.indexOf(headerEnd);
      if (at < 0) return false;
      isFile = NAME_FILE.test(buf.subarray(2, at).toString('latin1'));
      buf = buf.subarray(at + headerEnd.length);
      state = 'body';
    }
    const at = buf.indexOf(delimiter);
    const emit = at >= 0 ? at : Math.max(0, buf.length - (delimiter.length - 1));
    if (isFile && emit > 0) {
      hash.update(buf.subarray(0, emit));
      length += emit;
    }
    if (at < 0) {
      buf = Buffer.from(buf.subarray(emit));
      return false;
    }
    if (isFile) found = true;
    buf = buf.subarray(at + delimiter.length);
    state = 'headers';
    return true;
  };

  const push = (chunk: Buffer): void => {
    buf = Buffer.concat([buf, chunk]);
    while (!finished && step());
  };

  return new Promise<FilePart>((resolve, reject) => {
    req.on('data', (c: Buffer) => push(c));
    req.on('error', reject);
    // A connection that dies before 'end' must settle the promise instead of leaving it pending.
    req.on('close', () => reject(new Error('request closed before the multipart body ended')));
    req.on('aborted', () => reject(new Error('request aborted before the multipart body ended')));
    req.on('end', () => {
      if (!finished) return reject(new Error('multipart closing boundary missing'));
      if (!found) return reject(new Error('multipart body has no file part'));
      resolve({ sha256: hash.digest('hex'), length });
    });
  });
}
