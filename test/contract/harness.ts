/**
 * Vitest globalSetup. Starts a Prism mock of openapi/public-sdk-v1.yaml on a free port, but only when PRISM=1.
 * Exposes the base URL to tests through `inject('prismUrl')`; it is the empty string when Prism is not running,
 * in which case contract tests skip with the message in SKIP_MESSAGE.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import type { TestProject } from 'vitest/node';

/** Prism is not an npm dependency of this package (its closure carries high advisories); it is fetched pinned. */
const PRISM_PACKAGE = '@stoplight/prism-cli@5.16.0';

export const SKIP_MESSAGE = 'contract tests skipped: set PRISM=1 to run them against a Prism mock';

declare module 'vitest' {
  export interface ProvidedContext {
    prismUrl: string;
  }
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => res(port));
    });
  });
}

async function waitForPort(port: number, child: ChildProcess, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`prism exited early with code ${child.exitCode}`);
    const ok = await new Promise<boolean>((res) => {
      fetch(`http://127.0.0.1:${port}/`).then(
        () => res(true),
        () => res(false),
      );
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`prism did not start on port ${port} within ${timeoutMs} ms`);
}

export default async function setup(project: TestProject): Promise<(() => void) | undefined> {
  if (process.env['PRISM'] !== '1') {
    console.warn(`[contract] ${SKIP_MESSAGE}`);
    project.provide('prismUrl', '');
    return undefined;
  }
  const port = await freePort();
  const root = resolve(import.meta.dirname, '../..');
  const child = spawn(
    'npx',
    [
      '--yes',
      PRISM_PACKAGE,
      'mock',
      'openapi/public-sdk-v1.yaml',
      '-p',
      String(port),
      '-h',
      '127.0.0.1',
    ],
    { cwd: root, stdio: 'ignore' },
  );
  try {
    await waitForPort(port, child, 60_000);
  } catch (e) {
    child.kill('SIGTERM');
    throw e;
  }
  project.provide('prismUrl', `http://127.0.0.1:${port}`);
  return () => {
    child.kill('SIGTERM');
  };
}
