import { vi } from 'vitest';

export type Step =
  Response | Error | ((req: { url: string; init: RequestInit }) => Response | Error);

export interface RecordedCall {
  url: string;
  init: RequestInit;
  headers: Headers;
}

export const API_KEY = 'ea_test_SECRET_KEY_123456';

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain', ...headers } });
}

/**
 * A scripted fake `fetch`. Each call consumes the next step; the last step repeats.
 * A step that is an Error is thrown (rejected) to simulate a network failure.
 */
export function fakeFetch(...steps: Step[]) {
  const calls: RecordedCall[] = [];
  let i = 0;
  const fn = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init, headers: new Headers(init.headers) });
    const raw = steps[Math.min(i, steps.length - 1)];
    i += 1;
    if (raw === undefined) throw new Error('fakeFetch: no steps scripted');
    const step = typeof raw === 'function' ? raw({ url, init }) : raw;
    if (step instanceof Error) throw step;
    return step.clone();
  });
  return { fetch: fn as unknown as typeof fetch, calls, mock: fn };
}

/** Records sleeps instead of waiting, so retry tests run instantly. */
export function fakeSleep() {
  const delays: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    delays.push(ms);
  };
  return { sleep, delays };
}
