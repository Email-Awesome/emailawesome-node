/**
 * Hang guard for synchronous redaction code.
 *
 * A synchronous super-linear loop cannot be interrupted by vitest's `testTimeout` (the timer callback never gets
 * to run on the blocked thread). So the large generated cases run inside a `node:worker_threads` Worker that the
 * main thread `terminate()`s after 30 s, failing with a clear message.
 *
 * How the TS module gets into the worker under vitest on Node 22: `src/redact.ts` is bundled once per run with
 * esbuild (already installed transitively by vite/tsup; no new dependency) into a plain ESM file in the OS temp
 * dir (TMPDIR is honoured), and the worker (an inline `eval` script) `import()`s that file. The bundle has its own
 * `redactOps` instance, so the worker reads the op counts itself and posts back plain numbers/booleans.
 *
 * The worker timeout is ONLY a hang guard. Linear time is evidenced by the op-count ratio asserted by the caller.
 */
import { buildSync } from 'esbuild';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

export const HANG_GUARD_MS = 30_000;

export interface GenSpec {
  prefix?: string;
  repeat: string;
  times: number;
  suffix?: string;
}
export interface GenCase {
  id: string;
  secrets?: string[];
  generate: GenSpec;
  expected: unknown;
}
export interface GenResult {
  id: string;
  length: number;
  matches: boolean;
  nFull: number;
  nHalf: number;
}

let bundleUrl: string | undefined;
function bundle(): string {
  if (bundleUrl === undefined) {
    const outfile = join(mkdtempSync(join(tmpdir(), 'redact-worker-')), 'redact.mjs');
    buildSync({
      entryPoints: [fileURLToPath(new URL('../../src/redact.ts', import.meta.url))],
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      logLevel: 'silent',
    });
    bundleUrl = pathToFileURL(outfile).href;
  }
  return bundleUrl;
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const expand = (g, times = g.times) => (g.prefix ?? '') + g.repeat.repeat(times) + (g.suffix ?? '');
(async () => {
  const { redactText, redactOps } = await import(workerData.bundleUrl);
  redactOps.enabled = true; // the OPS counter is off by default; this bundle has its own instance
  const ops = (s, secrets) => { redactOps.count = 0; redactText(s, secrets); return redactOps.count; };
  const results = [];
  for (const c of workerData.cases) {
    const input = expand(c.generate);
    const e = c.expected;
    const want = typeof e === 'object' && 'same_as_input' in e ? input
      : typeof e === 'object' && 'generate' in e ? expand(e.generate) : e;
    const out = redactText(input, c.secrets);
    const nFull = ops(input, c.secrets);
    const nHalf = ops(expand(c.generate, Math.floor(c.generate.times / 2)), c.secrets);
    results.push({ id: c.id, length: input.length, matches: out === want, nFull, nHalf });
  }
  parentPort.postMessage(results);
})().catch((err) => { throw err; });
`;

/** Runs `cases` through redactText in a worker; rejects with the hang-guard message after 30 s. */
export function runGenerated(cases: GenCase[]): Promise<GenResult[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { bundleUrl: bundle(), cases },
    });
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(
        new Error(
          `possible super-linear redaction (hang guard): worker still running after ${HANG_GUARD_MS} ms ` +
            `on ${cases.map((c) => c.id).join(', ')}`,
        ),
      );
    }, HANG_GUARD_MS);
    worker.once('message', (r: GenResult[]) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(r);
    });
    worker.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}
