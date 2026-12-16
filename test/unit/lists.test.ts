// Lists: upload, get, exportLink and download (streamed, link host called without credentials).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  ApiError,
  ConnectionError,
  DuplicateListUploadError,
  EmailAwesome,
  ServerError,
  TimeoutError,
} from '../../src/index.js';
import { API_KEY, fakeFetch, fakeSleep, json } from '../helpers/fake-fetch.js';

const tmp = mkdtempSync(join(tmpdir(), 'ea-lists-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

interface Seen {
  method: string;
  url: URL;
  headers: IncomingMessage['headers'];
  body: Buffer;
}
type Handler = (req: Seen, res: ServerResponse) => void;

let server: Server;
let base: string;
let seen: Seen[] = [];
let handler: Handler = (_r, res) => res.writeHead(500).end();

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const s: Seen = {
        method: req.method ?? '',
        url: new URL(req.url ?? '/', 'http://x'),
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      seen.push(s);
      handler(s, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});
afterEach(() => {
  seen = [];
  handler = (_r, res) => res.writeHead(500).end();
});

const reply = (res: ServerResponse, status: number, body: unknown, headers = {}) =>
  res
    .writeHead(status, { 'content-type': 'application/json', ...headers })
    .end(JSON.stringify(body));

const listWire = {
  id: 'l-1',
  name: 'emails.csv',
  status: 'PENDING',
  total_emails: 3,
  creation_date: '2026-11-01T10:00:00Z',
  last_modification_date: '2026-11-01T10:00:01Z',
};

function realClient(extra: Record<string, unknown> = {}) {
  return new EmailAwesome({ apiKey: API_KEY, baseUrl: base, ...extra });
}

const CSV = 'email\njane@example.com\njohn@example.com\n';

describe('lists.upload', () => {
  it('sends multipart `file` from a path, with include_emails=false and no with_headers', async () => {
    handler = (_r, res) => reply(res, 201, listWire);
    const path = join(tmp, 'emails.csv');
    writeFileSync(path, CSV);
    const out = await realClient().lists.upload({ file: path });
    expect(seen).toHaveLength(1);
    const req = seen[0] as Seen;
    expect(req.method).toBe('POST');
    expect(req.url.pathname).toBe('/api/validations/lists_bulk');
    expect(req.url.searchParams.get('include_emails')).toBe('false');
    expect(req.url.searchParams.has('with_headers')).toBe(false);
    expect(req.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    expect(req.headers['x-api-key']).toBe(API_KEY);
    const body = req.body.toString('utf8');
    expect(body).toContain('name="file"');
    expect(body).toContain('filename="emails.csv"');
    expect(body).toContain(CSV);
    expect(body).not.toContain('with_headers');
    expect(body).not.toContain('contact_list_id');
    expect(out).toMatchObject({
      id: 'l-1',
      name: 'emails.csv',
      status: 'PENDING',
      totalEmails: 3,
      creationDate: '2026-11-01T10:00:00Z',
      lastModificationDate: '2026-11-01T10:00:01Z',
    });
    expect(out.raw).toEqual(listWire);
  });

  it('sends multipart `file` from a stream (with filename) plus contact_list_id', async () => {
    handler = (_r, res) => reply(res, 201, listWire);
    await realClient().lists.upload({
      file: Readable.from([Buffer.from('email\n'), Buffer.from('jane@example.com\n')]),
      filename: 'stream.csv',
      contactListId: 'c-42',
    });
    const body = (seen[0] as Seen).body.toString('utf8');
    expect(body).toContain('filename="stream.csv"');
    expect(body).toContain('email\njane@example.com\n');
    expect(body).toMatch(/name="contact_list_id"\r\n\r\nc-42\r\n/);
    expect((seen[0] as Seen).url.searchParams.get('include_emails')).toBe('false');
    expect(body).not.toContain('with_headers');
  });

  it('sends multipart `file` from a web ReadableStream', async () => {
    handler = (_r, res) => reply(res, 201, listWire);
    const file = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(CSV));
        c.close();
      },
    });
    await realClient().lists.upload({ file, filename: 'web.csv' });
    expect((seen[0] as Seen).body.toString('utf8')).toContain(CSV);
  });

  it('sends multipart `file` from a Blob', async () => {
    handler = (_r, res) => reply(res, 201, listWire);
    await realClient().lists.upload({
      file: new Blob([CSV], { type: 'text/csv' }),
      filename: 'blob.csv',
      contactListId: 'c-7',
    });
    const body = (seen[0] as Seen).body.toString('utf8');
    expect(body).toContain('filename="blob.csv"');
    expect(body).toContain(CSV);
    expect(body).toMatch(/name="contact_list_id"\r\n\r\nc-7\r\n/);
  });

  it('is never retried: a 503 is one call and a ServerError with outcomeUnknown=true', async () => {
    const f = fakeFetch(json(503, { message: 'down' }), json(201, listWire));
    const s = fakeSleep();
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch, sleep: s.sleep });
    const err = await client.lists
      .upload({ file: new Blob([CSV]), filename: 'a.csv' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerError);
    expect((err as ServerError).outcomeUnknown).toBe(true);
    expect(f.calls).toHaveLength(1);
    expect(s.delays).toEqual([]);
  });

  it('does not retry a connection failure and flags outcomeUnknown=true', async () => {
    const f = fakeFetch(new TypeError('fetch failed'), json(201, listWire));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch, sleep: fakeSleep().sleep });
    const err = await client.lists
      .upload({ file: new Blob([CSV]), filename: 'a.csv' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as ConnectionError).outcomeUnknown).toBe(true);
    expect(f.calls).toHaveLength(1);
  });

  it('times out with TimeoutError, outcomeUnknown=true and exactly one call', async () => {
    const f = fakeFetch(
      new DOMException('The operation timed out.', 'TimeoutError') as unknown as Error,
      json(201, listWire),
    );
    const s = fakeSleep();
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch, sleep: s.sleep });
    const err = await client.lists
      .upload({ file: new Blob([CSV]), filename: 'a.csv' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TimeoutError);
    expect((err as TimeoutError).outcomeUnknown).toBe(true);
    expect(f.calls).toHaveLength(1);
    expect(s.delays).toEqual([]);
  });

  it('defaults the filename to upload.csv for streams and Blobs', async () => {
    handler = (_r, res) => reply(res, 201, listWire);
    await realClient().lists.upload({ file: Readable.from([Buffer.from(CSV)]) });
    await realClient().lists.upload({ file: new Blob([CSV]) });
    expect(seen).toHaveLength(2);
    for (const r of seen) expect(r.body.toString('utf8')).toContain('filename="upload.csv"');
  });

  it('maps 409 to DuplicateListUploadError carrying the earlier list', async () => {
    handler = (_r, res) =>
      reply(res, 409, {
        errors: [
          {
            code: 'duplicate_list_upload',
            message: 'Duplicate',
            id: 'l-earlier',
            name: 'old.csv',
            creation_date: '2026-10-30T09:00:00Z',
          },
        ],
      });
    const err = await realClient()
      .lists.upload({ file: new Blob([CSV]), filename: 'a.csv' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DuplicateListUploadError);
    expect((err as DuplicateListUploadError).httpStatus).toBe(409);
    expect((err as DuplicateListUploadError).earlierList).toEqual({
      id: 'l-earlier',
      name: 'old.csv',
      creationDate: '2026-10-30T09:00:00Z',
    });
    expect(seen).toHaveLength(1);
  });
});

describe('lists.get', () => {
  const detailsWire = {
    id: 'l-1',
    name: 'emails.csv',
    status: 'COMPLETE',
    progress: 100,
    email_metrics: {
      valid_emails: 5,
      invalid_emails: 2,
      unknown_emails: 1,
      catch_all_emails: 3,
      pending_emails: 0,
    },
    validation_email_metrics: { pending: 0, completed: 11, failed: 0, in_progress: 0 },
    billing_debit_transaction: { id: 'tx-9', credits: '11.00' },
    creation_date: '2026-11-01T10:00:00Z',
    last_modification_date: '2026-11-01T10:05:00Z',
    brand_new_field: { a: 1 },
    status_future: 'NEW_STATUS',
  };

  it('returns ValidationListDetails with metrics, billing transaction, raw and unknown fields', async () => {
    const f = fakeFetch(json(200, { ...detailsWire, status: 'SOMETHING_NEW' }));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch });
    const out = await client.lists.get('l-1');
    expect(f.calls[0]?.init.method).toBe('GET');
    expect(new URL(f.calls[0]?.url ?? '').pathname).toBe('/api/validations/lists/l-1');
    expect(out).toMatchObject({
      id: 'l-1',
      name: 'emails.csv',
      status: 'SOMETHING_NEW',
      progress: 100,
      emailMetrics: {
        validEmails: 5,
        invalidEmails: 2,
        unknownEmails: 1,
        catchAllEmails: 3,
        pendingEmails: 0,
      },
      validationEmailMetrics: { pending: 0, completed: 11, failed: 0, inProgress: 0 },
      billingDebitTransaction: { id: 'tx-9', credits: '11.00' },
      creationDate: '2026-11-01T10:00:00Z',
      lastModificationDate: '2026-11-01T10:05:00Z',
    });
    expect(out.raw['brand_new_field']).toEqual({ a: 1 });
    expect(out.raw['status_future']).toBe('NEW_STATUS');
  });

  it('accepts a null billing_debit_transaction', async () => {
    const f = fakeFetch(json(200, { ...detailsWire, billing_debit_transaction: null }));
    const out = await new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch }).lists.get('l-1');
    expect(out.billingDebitTransaction).toBeNull();
  });

  it('is retried as a safe read (503 then 200)', async () => {
    const f = fakeFetch(json(503, {}), json(200, detailsWire));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch, sleep: fakeSleep().sleep });
    await expect(client.lists.get('l-1')).resolves.toMatchObject({ id: 'l-1' });
    expect(f.calls).toHaveLength(2);
  });
});

describe('lists retries on connection errors', () => {
  it('get is retried on a connection error', async () => {
    const f = fakeFetch(
      new TypeError('fetch failed'),
      json(200, { id: 'l-1', status: 'COMPLETE' }),
    );
    const s = fakeSleep();
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch, sleep: s.sleep });
    await expect(client.lists.get('l-1')).resolves.toMatchObject({ id: 'l-1' });
    expect(f.calls).toHaveLength(2);
    expect(s.delays).toHaveLength(1);
  });

  it('exportLink is retried on a connection error', async () => {
    const f = fakeFetch(
      new TypeError('fetch failed'),
      json(201, { id: 'e-1', download_link: 'https://files.example.com/e-1.csv' }),
    );
    const s = fakeSleep();
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch, sleep: s.sleep });
    await expect(client.lists.exportLink('l-1')).resolves.toMatchObject({ id: 'e-1' });
    expect(f.calls).toHaveLength(2);
    expect(s.delays).toHaveLength(1);
  });
});

describe('lists.exportLink', () => {
  const exportWire = { id: 'e-1', download_link: 'https://files.example.com/e-1.csv?sig=abc' };

  it('sends repeated status query params and returns the ListExport', async () => {
    const f = fakeFetch(json(201, exportWire));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch });
    const out = await client.lists.exportLink('l-1', { statuses: ['VALID', 'CATCH_ALL'] });
    const url = new URL(f.calls[0]?.url ?? '');
    expect(f.calls[0]?.init.method).toBe('POST');
    expect(url.pathname).toBe('/api/validations/lists/l-1/export');
    expect(url.searchParams.getAll('status')).toEqual(['VALID', 'CATCH_ALL']);
    expect(url.search).toBe('?status=VALID&status=CATCH_ALL');
    expect(out).toEqual({
      id: 'e-1',
      downloadLink: exportWire.download_link,
      raw: exportWire,
    });
  });

  it('sends no status param when none are given', async () => {
    const f = fakeFetch(json(201, exportWire));
    await new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch }).lists.exportLink('l-1');
    expect(new URL(f.calls[0]?.url ?? '').search).toBe('');
  });

  it.each([429, 502, 503, 504])('is retried on %i', async (status) => {
    const f = fakeFetch(json(status, {}), json(201, exportWire));
    const s = fakeSleep();
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch, sleep: s.sleep });
    await expect(client.lists.exportLink('l-1')).resolves.toMatchObject({ id: 'e-1' });
    expect(f.calls).toHaveLength(2);
    expect(s.delays).toHaveLength(1);
  });

  it('does not retry a 500', async () => {
    const f = fakeFetch(json(500, {}), json(201, exportWire));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch, sleep: fakeSleep().sleep });
    await expect(client.lists.exportLink('l-1')).rejects.toBeInstanceOf(ServerError);
    expect(f.calls).toHaveLength(1);
  });

  it.each([
    ['missing', { id: 'e-1' }],
    ['empty', { id: 'e-1', download_link: '' }],
    ['not a string', { id: 'e-1', download_link: 42 }],
    ['unparseable', { id: 'e-1', download_link: 'not a url' }],
  ])('a %s download_link raises ApiError with the response status', async (_label, wire) => {
    const f = fakeFetch(json(201, wire));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch });
    await expect(client.lists.exportLink('l-1')).rejects.toMatchObject({
      name: 'ApiError',
      httpStatus: 201,
    });
  });

  it('download refuses a plain-http link on a public host and fetches nothing from it', async () => {
    const f = fakeFetch(
      json(201, { id: 'e-1', download_link: 'http://files.example.com/e-1.csv' }),
    );
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch });
    await expect(
      client.lists.download('l-1', new WritableStream<Uint8Array>()),
    ).rejects.toMatchObject({
      name: 'ApiError',
      httpStatus: 201,
    });
    expect(f.calls).toHaveLength(1);
  });
});

describe('lists.download', () => {
  const DATA = 'email,status\njane@example.com,VALID\njohn@example.com,INVALID\n';
  let linkServer: Server;
  let linkBase: string;
  let linkSeen: Seen[] = [];
  let linkHandler: Handler = (_r, res) => res.writeHead(500).end();

  beforeAll(async () => {
    linkServer = createServer((req, res) => {
      const s: Seen = {
        method: req.method ?? '',
        url: new URL(req.url ?? '/', 'http://x'),
        headers: req.headers,
        body: Buffer.alloc(0),
      };
      linkSeen.push(s);
      linkHandler(s, res);
    });
    await new Promise<void>((r) => linkServer.listen(0, '127.0.0.1', r));
    linkBase = `http://127.0.0.1:${(linkServer.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    linkServer.closeAllConnections();
    await new Promise<void>((r) => linkServer.close(() => r()));
  });
  afterEach(() => {
    linkSeen = [];
    linkHandler = (_r, res) => res.writeHead(500).end();
  });

  const serveExport = (link = () => `${linkBase}/e-1.csv?sig=abc`) => {
    handler = (_r, res) => reply(res, 201, { id: 'e-1', download_link: link() });
  };

  it('streams the CSV to a path, sending no x-api-key or auth header to the link host', async () => {
    serveExport();
    linkHandler = (_r, res) => res.writeHead(200, { 'content-type': 'text/csv' }).end(DATA);
    const dest = join(tmp, 'out.csv');
    await realClient().lists.download('l-1', dest, { statuses: ['VALID'] });
    expect(readFileSync(dest, 'utf8')).toBe(DATA);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url.pathname).toBe('/api/validations/lists/l-1/export');
    expect(seen[0]?.url.searchParams.getAll('status')).toEqual(['VALID']);
    expect(linkSeen).toHaveLength(1);
    expect(linkSeen[0]?.method).toBe('GET');
    expect(linkSeen[0]?.url.search).toBe('?sig=abc');
    expect(linkSeen[0]?.headers['x-api-key']).toBeUndefined();
    expect(linkSeen[0]?.headers['authorization']).toBeUndefined();
    expect(JSON.stringify(linkSeen[0]?.headers)).not.toContain(API_KEY);
  });

  it('streams the CSV to a WritableStream', async () => {
    serveExport();
    linkHandler = (_r, res) => res.writeHead(200, { 'content-type': 'text/csv' }).end(DATA);
    const chunks: Uint8Array[] = [];
    const sink = new WritableStream<Uint8Array>({
      write(c) {
        chunks.push(c);
      },
    });
    await realClient().lists.download('l-1', sink);
    expect(Buffer.concat(chunks).toString('utf8')).toBe(DATA);
  });

  it('retries the export link as safe (503 then 201)', async () => {
    let n = 0;
    handler = (_r, res) =>
      n++ === 0
        ? reply(res, 503, {})
        : reply(res, 201, { id: 'e-1', download_link: `${linkBase}/e-1.csv` });
    linkHandler = (_r, res) => res.writeHead(200).end(DATA);
    const dest = join(tmp, 'retried.csv');
    await realClient({ sleep: fakeSleep().sleep }).lists.download('l-1', dest);
    expect(seen).toHaveLength(2);
    expect(readFileSync(dest, 'utf8')).toBe(DATA);
  });

  it('retries the link GET on a 503 before any bytes are written', async () => {
    serveExport();
    let n = 0;
    linkHandler = (_r, res) =>
      n++ === 0
        ? res.writeHead(503).end()
        : res.writeHead(200, { 'content-type': 'text/csv' }).end(DATA);
    const dest = join(tmp, 'link-503.csv');
    await realClient({ sleep: fakeSleep().sleep }).lists.download('l-1', dest);
    expect(linkSeen).toHaveLength(2);
    expect(readFileSync(dest, 'utf8')).toBe(DATA);
  });

  it('retries the link GET on a connection error before any bytes are written', async () => {
    serveExport();
    let n = 0;
    linkHandler = (_r, res) => {
      if (n++ === 0) {
        res.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/csv' }).end(DATA);
    };
    const dest = join(tmp, 'link-reset.csv');
    await realClient({ sleep: fakeSleep().sleep }).lists.download('l-1', dest);
    expect(linkSeen).toHaveLength(2);
    expect(readFileSync(dest, 'utf8')).toBe(DATA);
  });

  it('does not follow a redirect from the link host and creates no file', async () => {
    serveExport();
    let other = 0;
    linkHandler = (_r, res) => {
      res.writeHead(302, { location: `${base}/elsewhere` }).end();
      other++;
    };
    const dest = join(tmp, 'redirected.csv');
    const err = await realClient()
      .lists.download('l-1', dest)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).httpStatus).toBe(302);
    expect(other).toBe(1);
    expect(seen.map((s) => s.url.pathname)).toEqual(['/api/validations/lists/l-1/export']);
    expect(existsSync(dest)).toBe(false);
  });

  it('sends the link request to the link URL without credentials', async () => {
    const f = fakeFetch(
      json(201, { id: 'e-1', download_link: 'https://files.example.com/e-1.csv' }),
      new Response(DATA, { status: 200 }),
    );
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch });
    await client.lists.download('l-1', new WritableStream<Uint8Array>());
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]?.url).toBe('https://files.example.com/e-1.csv');
    expect(f.calls[1]?.headers.get('x-api-key')).toBeNull();
    expect(f.calls[1]?.headers.get('authorization')).toBeNull();
  });

  it('removes the partial file it created when the stream fails part-way', async () => {
    serveExport();
    linkHandler = (_r, res) => {
      res.writeHead(200, { 'content-type': 'text/csv', 'content-length': '100000' });
      res.write('email,status\n');
      setTimeout(() => res.destroy(), 50);
    };
    const dest = join(tmp, 'partial.csv');
    await expect(realClient().lists.download('l-1', dest)).rejects.toBeInstanceOf(ConnectionError);
    expect(existsSync(dest)).toBe(false);
  });

  it('removes the file it created when the link host answers an error status', async () => {
    serveExport();
    linkHandler = (_r, res) => res.writeHead(403, { 'content-type': 'text/plain' }).end('expired');
    const dest = join(tmp, 'denied.csv');
    await expect(realClient().lists.download('l-1', dest)).rejects.toBeInstanceOf(ApiError);
    expect(existsSync(dest)).toBe(false);
  });

  it.each([
    [403, 'text/plain', 'expired'],
    [404, 'text/plain', 'gone'],
    [500, 'text/plain', 'boom'],
    [416, 'application/json', '{"message":"range"}'],
  ])(
    'a link-host %i leaves a pre-existing destination unchanged and no temp file behind',
    async (status, type, payload) => {
      serveExport();
      linkHandler = (_r, res) => res.writeHead(status, { 'content-type': type }).end(payload);
      const dir = mkdtempSync(join(tmp, 'keep-'));
      const dest = join(dir, 'dest.csv');
      writeFileSync(dest, 'OLD CONTENT');
      await expect(realClient().lists.download('l-1', dest)).rejects.toBeInstanceOf(ApiError);
      expect(readFileSync(dest, 'utf8')).toBe('OLD CONTENT');
      expect(readdirSync(dir)).toEqual(['dest.csv']);
    },
  );

  it('a link-host redirect leaves a pre-existing destination unchanged', async () => {
    serveExport();
    linkHandler = (_r, res) => res.writeHead(302, { location: `${base}/elsewhere` }).end();
    const dir = mkdtempSync(join(tmp, 'keep-'));
    const dest = join(dir, 'dest.csv');
    writeFileSync(dest, 'OLD CONTENT');
    await expect(realClient().lists.download('l-1', dest)).rejects.toBeInstanceOf(ApiError);
    expect(readFileSync(dest, 'utf8')).toBe('OLD CONTENT');
    expect(readdirSync(dir)).toEqual(['dest.csv']);
  });

  it('an export-step error (404 from the API) leaves a pre-existing destination unchanged', async () => {
    handler = (_r, res) => reply(res, 404, { message: 'no such list' });
    const dir = mkdtempSync(join(tmp, 'keep-'));
    const dest = join(dir, 'dest.csv');
    writeFileSync(dest, 'OLD CONTENT');
    await expect(realClient().lists.download('l-1', dest)).rejects.toBeInstanceOf(ApiError);
    expect(readFileSync(dest, 'utf8')).toBe('OLD CONTENT');
    expect(readdirSync(dir)).toEqual(['dest.csv']);
  });
});

describe('list and details counts are typed (D9)', () => {
  const detailsWire = {
    id: 'l-1',
    name: 'n',
    status: 'COMPLETE',
    progress: 100,
    email_metrics: {
      valid_emails: 1,
      invalid_emails: 2,
      unknown_emails: 3,
      catch_all_emails: 4,
      pending_emails: 5,
    },
    validation_email_metrics: { pending: 1, completed: 2, failed: 3, in_progress: 4, total: 10 },
    creation_date: '2026-11-01T10:00:00Z',
    last_modification_date: '2026-11-01T10:00:01Z',
  };
  const clientFor = (body: unknown) =>
    new EmailAwesome({ apiKey: API_KEY, fetch: fakeFetch(json(200, body)).fetch, maxRetries: 0 });
  const bad = ['5', 1.5, true, [1], { a: 1 }, 2 ** 53];

  it.each([
    'valid_emails',
    'invalid_emails',
    'unknown_emails',
    'catch_all_emails',
    'pending_emails',
  ])('a wrong-typed email_metrics.%s is a malformed body (base ApiError)', async (key) => {
    for (const value of bad) {
      const wire = {
        ...detailsWire,
        email_metrics: { ...detailsWire.email_metrics, [key]: value },
      };
      const e = await clientFor(wire)
        .lists.get('l-1')
        .catch((x: unknown) => x);
      expect(Object.getPrototypeOf(e)).toBe(ApiError.prototype);
    }
  });

  it.each(['pending', 'completed', 'failed', 'in_progress', 'total'])(
    'a wrong-typed validation_email_metrics.%s is a malformed body (base ApiError)',
    async (key) => {
      for (const value of bad) {
        const wire = {
          ...detailsWire,
          validation_email_metrics: { ...detailsWire.validation_email_metrics, [key]: value },
        };
        const e = await clientFor(wire)
          .lists.get('l-1')
          .catch((x: unknown) => x);
        expect(Object.getPrototypeOf(e)).toBe(ApiError.prototype);
      }
    },
  );

  it.each(['progress'])('a wrong-typed %s is a malformed body', async (key) => {
    for (const value of ['5', 1.5, true, [1]]) {
      const e = await clientFor({ ...detailsWire, [key]: value })
        .lists.get('l-1')
        .catch((x: unknown) => x);
      expect(Object.getPrototypeOf(e)).toBe(ApiError.prototype);
    }
  });

  it('a wrong-typed total_emails on upload is a malformed body', async () => {
    for (const value of ['3', 1.5, false, 2 ** 53]) {
      const e = await clientFor({ ...listWire, total_emails: value })
        .lists.upload({ file: new Blob(['email\n']), filename: 'a.csv' })
        .catch((x: unknown) => x);
      expect(Object.getPrototypeOf(e)).toBe(ApiError.prototype);
    }
  });

  it('missing metric counts stay undefined, never 0', async () => {
    const d = await clientFor({ id: 'l-1', name: 'n', status: 'PENDING', progress: 0 }).lists.get(
      'l-1',
    );
    expect(d.emailMetrics.validEmails).toBeUndefined();
    expect(d.emailMetrics.pendingEmails).toBeUndefined();
    expect(d.validationEmailMetrics.total).toBeUndefined();
    expect(d.validationEmailMetrics.inProgress).toBeUndefined();
  });

  it('a null count is absent (undefined), not 0', async () => {
    const wire = {
      ...detailsWire,
      email_metrics: { ...detailsWire.email_metrics, valid_emails: null },
    };
    expect((await clientFor(wire).lists.get('l-1')).emailMetrics.validEmails).toBeUndefined();
  });

  it('an integral float (10.0) is judged by value: accepted as 10', async () => {
    const text = JSON.stringify(detailsWire).replace('"progress":100', '"progress":100.0');
    const f = fakeFetch(new Response(text, { status: 200 }));
    const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch, maxRetries: 0 });
    expect((await client.lists.get('l-1')).progress).toBe(100);
  });

  it('a fractional float (10.5) is malformed', async () => {
    const e = await clientFor({ ...detailsWire, progress: 10.5 })
      .lists.get('l-1')
      .catch((x: unknown) => x);
    expect(Object.getPrototypeOf(e)).toBe(ApiError.prototype);
  });
});
