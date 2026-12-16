/**
 * Atomic downloads (decisions D6, D5 and D25).
 * D6: `lists.download` to a file path writes an exclusively created 0o600 temp file `.ea-<hex>.tmp` in the same
 * directory, gives it the final mode (the replaced file's mode, else 0o666 & ~umask) and renames it over the
 * destination on success; on any failure the pre-existing destination is byte-for-byte unchanged and no temp file
 * is left behind. A temp-name collision (planted file or symlink) is never followed or overwritten. Stream
 * destinations are unaffected.
 * D5: local filesystem errors surface as the native Node error (`code`), not as ConnectionError.
 * D25: a link-host 401/403 keeps its status-based class but reads "download link rejected (expired or
 * invalid)", never like a bad API key, and carries no part of the link. API-host responses keep their messages.
 */
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthenticationError, ConnectionError, EmailAwesome } from '../../src/index.js';

const fixedTemp = vi.hoisted(() => ({ bytes: null as Buffer | null }));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    // Only the 12-byte temp-name draw is overridden, and only while a test sets `bytes`.
    randomBytes: ((n: number, ...rest: unknown[]) =>
      fixedTemp.bytes !== null && n === 12
        ? fixedTemp.bytes
        : (actual.randomBytes as (...a: unknown[]) => Buffer)(
            n,
            ...rest,
          )) as typeof actual.randomBytes,
  };
});

const T = 300;
const OLD = Buffer.from('old,content\nkept@example.com,VALID\n');
const FRESH = Buffer.from('jane@example.com,VALID\nbob@example.com,INVALID\n');
const PART = Buffer.alloc(8 * 1024, 'partial,row\n');
const LINK_SECRET = 'SigSecretValue123';
const D25_TEXT = 'download link rejected (expired or invalid)';

let server: Server;
let port = 0;
let linkPath = '/ok.csv';
let exportStatus = 201;
let root = '';
const held: ServerResponse[] = [];
let dir = '';

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'ea-download-atomic-'));
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'POST' && url.pathname.endsWith('/export')) {
      req.resume();
      if (exportStatus === 401) {
        res
          .writeHead(401, { 'content-type': 'application/json' })
          .end(JSON.stringify({ message: 'Invalid credentials' }));
        return;
      }
      res.writeHead(201, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          id: 'e-1',
          download_link: `http://127.0.0.1:${port}${linkPath}?sig=${LINK_SECRET}`,
        }),
      );
      return;
    }
    switch (url.pathname) {
      case '/ok.csv':
        res.writeHead(200, { 'content-type': 'text/csv' }).end(FRESH);
        break;
      case '/mid.csv':
        res.writeHead(200, {
          'content-type': 'text/csv',
          'content-length': String(PART.length * 4),
        });
        res.write(PART, () => setTimeout(() => res.socket?.destroy(), 20));
        break;
      case '/stall.csv':
        res.writeHead(200, { 'content-type': 'text/csv' });
        res.write(PART);
        break; // then nothing
      case '/hold.csv':
        res.writeHead(200, { 'content-type': 'text/csv' });
        res.write(PART);
        held.push(res);
        break;
      case '/l401echo.csv':
        res.writeHead(401, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            uuid: `req-${LINK_SECRET}`,
            errors: [{ message: `bad sig=${LINK_SECRET}` }],
          }),
        );
        break;
      case '/s500.csv':
        res.writeHead(500, { 'content-type': 'text/plain' }).end('boom');
        break;
      case '/l401.csv':
        res.writeHead(401, { 'content-type': 'text/plain' }).end('denied');
        break;
      case '/l403.csv':
        res
          .writeHead(403, { 'content-type': 'application/xml' })
          .end('<Error><Code>AccessDenied</Code></Error>');
        break;
      default:
        res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  held.length = 0;
  fixedTemp.bytes = null;
  exportStatus = 201;
  linkPath = '/ok.csv';
  dir = await mkdtemp(join(root, 'case-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function make(): EmailAwesome {
  return new EmailAwesome({
    apiKey: 'ea_test_atomic_key',
    baseUrl: `http://127.0.0.1:${port}`,
    timeoutMs: T,
    maxRetries: 0,
  });
}

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return undefined;
}

async function seeded(): Promise<string> {
  const dest = join(dir, 'results.csv');
  await writeFile(dest, OLD);
  return dest;
}

async function expectUntouched(dest: string): Promise<void> {
  expect(await readFile(dest)).toEqual(OLD);
  expect(await readdir(dir)).toEqual(['results.csv']);
}

describe('D6: file-path destination is replaced atomically', () => {
  it('(1) mid-body socket destroy leaves the existing file unchanged and no temp file', async () => {
    linkPath = '/mid.csv';
    const dest = await seeded();
    const err = await failure(make().lists.download('l-1', dest));
    expect(err).toBeDefined();
    await expectUntouched(dest);
  });

  it('(2a) link-host 500 leaves the existing file unchanged and no temp file', async () => {
    linkPath = '/s500.csv';
    const dest = await seeded();
    const err = await failure(make().lists.download('l-1', dest));
    expect(err).toBeDefined();
    await expectUntouched(dest);
  });

  it('(2b) a stalled body (timeout) leaves the existing file unchanged and no temp file', async () => {
    linkPath = '/stall.csv';
    const dest = await seeded();
    const err = await failure(make().lists.download('l-1', dest));
    expect(err).toBeDefined();
    await expectUntouched(dest);
  });

  it('(3) a successful download replaces the content and leaves no temp file', async () => {
    const dest = await seeded();
    await make().lists.download('l-1', dest);
    expect(await readFile(dest)).toEqual(FRESH);
    expect(await readdir(dir)).toEqual(['results.csv']);
  });

  it('(4) a destination in a missing directory fails without creating anything', async () => {
    const missing = join(dir, 'nope');
    const err = await failure(make().lists.download('l-1', join(missing, 'results.csv')));
    expect(err).toBeDefined();
    expect(await readdir(dir)).toEqual([]);
  });

  it('(4b) guard: a parent that exists is not required to be created by the SDK', async () => {
    await mkdir(join(dir, 'sub'));
    await make().lists.download('l-1', join(dir, 'sub', 'out.csv'));
    expect(await readdir(join(dir, 'sub'))).toEqual(['out.csv']);
  });

  it('(guard) a stream destination still receives the bytes as before', async () => {
    const chunks: Uint8Array[] = [];
    await make().lists.download(
      'l-1',
      new WritableStream<Uint8Array>({
        write(c) {
          chunks.push(c);
        },
      }),
    );
    expect(Buffer.concat(chunks)).toEqual(FRESH);
  });
});

describe('D25: link-host rejection wording', () => {
  it.each([
    ['/l401.csv', 401],
    ['/l403.csv', 403],
  ])(
    '(5) link-host %s keeps the class, says the link was rejected, and omits the link',
    async (path, status) => {
      linkPath = path;
      const err = await failure(make().lists.download('l-1', join(dir, 'x.csv')));
      expect(err).toBeInstanceOf(AuthenticationError);
      const e = err as AuthenticationError;
      expect(e.httpStatus).toBe(status);
      expect(e.message).toBe(D25_TEXT);
      for (const part of [LINK_SECRET, 'sig=', path, `127.0.0.1:${port}`, 'http://']) {
        expect(e.message).not.toContain(part);
      }
    },
  );

  it('(5b) the same wording applies for a stream destination', async () => {
    linkPath = '/l403.csv';
    const err = await failure(
      make().lists.download('l-1', new WritableStream<Uint8Array>({ write() {} })),
    );
    expect(err).toBeInstanceOf(AuthenticationError);
    expect((err as AuthenticationError).message).toBe(D25_TEXT);
  });

  it('(6) guard: an API-host 401 keeps its current message', async () => {
    exportStatus = 401;
    const err = await failure(make().lists.download('l-1', join(dir, 'x.csv')));
    expect(err).toBeInstanceOf(AuthenticationError);
    expect((err as AuthenticationError).message).toBe('HTTP 401: Invalid credentials');
  });
});

const posix = process.platform === 'win32' ? it.skip : it;

async function waitFor(cond: () => boolean | Promise<boolean>): Promise<void> {
  const until = Date.now() + 2000;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('D6 details', () => {
  it('(7) a destination whose basename is 250 bytes downloads successfully', async () => {
    const dest = join(dir, 'a'.repeat(250));
    await make().lists.download('l-1', dest);
    expect(await readFile(dest)).toEqual(FRESH);
    expect(await readdir(dir)).toEqual(['a'.repeat(250)]);
  });

  posix('(8a) an existing destination keeps its mode after a successful download', async () => {
    const dest = await seeded();
    await chmod(dest, 0o640);
    await make().lists.download('l-1', dest);
    expect((await stat(dest)).mode & 0o777).toBe(0o640);
  });

  posix('(8b) a new destination gets 0o666 & ~umask', async () => {
    const dest = join(dir, 'fresh.csv');
    const umask = process.umask();
    await make().lists.download('l-1', dest);
    expect((await stat(dest)).mode & 0o777).toBe(0o666 & ~umask);
  });

  posix('(9) the in-flight temp file is .ea-<hex>.tmp with mode 0o600', async () => {
    linkPath = '/hold.csv';
    const dest = await seeded();
    const pending = make().lists.download('l-1', dest);
    pending.catch(() => undefined);
    await waitFor(() => held.length > 0);
    await new Promise((r) => setTimeout(r, 50));
    const temps = (await readdir(dir)).filter((n) => n !== 'results.csv');
    held.forEach((r) => r.end());
    await pending;
    expect(temps).toHaveLength(1);
    expect(temps[0]).toMatch(/^\.ea-[0-9a-f]+\.tmp$/);
  });

  posix('(9b) the in-flight temp file has mode 0o600', async () => {
    linkPath = '/hold.csv';
    const dest = await seeded();
    await chmod(dest, 0o644);
    const pending = make().lists.download('l-1', dest);
    pending.catch(() => undefined);
    await waitFor(() => held.length > 0);
    await new Promise((r) => setTimeout(r, 50));
    const temps = (await readdir(dir)).filter((n) => n !== 'results.csv');
    const modes = await Promise.all(
      temps.map(async (n) => (await stat(join(dir, n))).mode & 0o777),
    );
    held.forEach((r) => r.end());
    await pending;
    expect(modes).toEqual([0o600]);
  });

  it('(10a) files at predictable temp names are never overwritten', async () => {
    const dest = await seeded();
    const planted = ['results.csv.tmp', '.results.csv.tmp', 'results.csv.part', '.ea-0.tmp'];
    for (const n of planted) await writeFile(join(dir, n), 'planted');
    await make().lists.download('l-1', dest);
    for (const n of planted) expect(await readFile(join(dir, n), 'utf8')).toBe('planted');
    expect(await readFile(dest)).toEqual(FRESH);
  });

  it('(10b) two concurrent downloads to the same destination both complete', async () => {
    const dest = join(dir, 'results.csv');
    await Promise.all([make().lists.download('l-1', dest), make().lists.download('l-1', dest)]);
    expect(await readFile(dest)).toEqual(FRESH);
    expect(await readdir(dir)).toEqual(['results.csv']);
  });
});

describe('D6 exclusive create', () => {
  const FIXED = Buffer.alloc(12, 0xab);
  const tempName = `.ea-${FIXED.toString('hex')}.tmp`;

  it('(13a) a planted file at the temp name makes the download fail with EEXIST, untouched', async () => {
    fixedTemp.bytes = FIXED;
    const dest = await seeded();
    await writeFile(join(dir, tempName), 'planted');
    const err = await failure(make().lists.download('l-1', dest));
    expect((err as NodeJS.ErrnoException).code).toBe('EEXIST');
    expect(err).not.toBeInstanceOf(ConnectionError);
    expect(await readFile(join(dir, tempName), 'utf8')).toBe('planted');
    expect(await readFile(dest)).toEqual(OLD);
    expect((await readdir(dir)).sort()).toEqual([tempName, 'results.csv']);
  });

  posix('(13b) a symlink planted at the temp name is not followed', async () => {
    fixedTemp.bytes = FIXED;
    const dest = await seeded();
    const victim = join(dir, 'victim.txt');
    await writeFile(victim, 'victim-content');
    await symlink(victim, join(dir, tempName));
    const err = await failure(make().lists.download('l-1', dest));
    expect((err as NodeJS.ErrnoException).code).toBe('EEXIST');
    expect(await readFile(victim, 'utf8')).toBe('victim-content');
    expect(await readFile(dest)).toEqual(OLD);
  });

  posix('(14) two consecutive downloads use different temp names', async () => {
    linkPath = '/hold.csv';
    const names: string[] = [];
    for (let i = 0; i < 2; i++) {
      held.length = 0;
      const dest = join(dir, `r${i}.csv`);
      const pending = make().lists.download('l-1', dest);
      pending.catch(() => undefined);
      await waitFor(() => held.length > 0);
      await new Promise((r) => setTimeout(r, 50));
      names.push(...(await readdir(dir)).filter((n) => n.startsWith('.ea-')));
      held.forEach((r) => r.end());
      await pending;
    }
    expect(names).toHaveLength(2);
    expect(names[0]).not.toBe(names[1]);
  });
});

describe('D5: local filesystem errors surface natively', () => {
  it('(11a) a missing parent directory raises the native ENOENT, not ConnectionError', async () => {
    const err = await failure(make().lists.download('l-1', join(dir, 'nope', 'results.csv')));
    expect(err).not.toBeInstanceOf(ConnectionError);
    expect((err as NodeJS.ErrnoException).code).toBe('ENOENT');
  });

  const canTestEacces = process.platform !== 'win32' && process.getuid?.() !== 0;
  (canTestEacces ? it : it.skip)(
    '(11b) an unwritable directory raises the native EACCES, not ConnectionError',
    async () => {
      const ro = join(dir, 'ro');
      await mkdir(ro);
      await chmod(ro, 0o500);
      try {
        const err = await failure(make().lists.download('l-1', join(ro, 'results.csv')));
        expect(err).not.toBeInstanceOf(ConnectionError);
        expect((err as NodeJS.ErrnoException).code).toBe('EACCES');
      } finally {
        await chmod(ro, 0o700);
      }
    },
  );
});

describe('D25 details', () => {
  it('(12) the rethrown link-host error leaks no link secret in body or requestId', async () => {
    linkPath = '/l401echo.csv';
    const err = await failure(make().lists.download('l-1', join(dir, 'x.csv')));
    expect(err).toBeInstanceOf(AuthenticationError);
    const e = err as AuthenticationError;
    expect(e.message).toBe(D25_TEXT);
    expect(e.requestId ?? '').not.toContain(LINK_SECRET);
    expect(JSON.stringify(e.body)).not.toContain(LINK_SECRET);
    expect(JSON.stringify(e.messages)).not.toContain(LINK_SECRET);
  });
});
