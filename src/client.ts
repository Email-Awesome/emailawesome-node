import {
  DEFAULT_TIMEOUT_MS,
  resolveApiKey,
  resolveBaseUrl,
  resolveMaxRetries,
  resolveTimeoutMs,
} from './config.js';
import { deepFreeze } from './display.js';
import { checkDepth } from './malformed.js';
import { MalformedBody } from './malformed.js';
import { ApiError, AuthenticationError, ConnectionError, TimeoutError } from './errors.js';
import { isSeparator } from './redact.js';
import { makeRedactor, toApiError, type Redactor } from './http.js';
import { LOOPBACK_HOSTS } from './config.js';
import {
  DEFAULT_MAX_RETRIES,
  backoffDelayMs,
  isRetryableStatus,
  parseRetryAfter,
} from './retry.js';
import { Lists } from './lists.js';
import { Realtime } from './realtime.js';
import { Account } from './account.js';
import { Validations } from './validations.js';
import type { EmailAwesomeOptions, RequestOptions } from './types.js';
import { VERSION } from './version.js';

/** Pull-based web stream (one chunk of look-ahead at most), so the body is read only as fast as it is sent. */
function pullStream(
  source: AsyncIterable<Uint8Array>,
  touch: () => void,
): ReadableStream<Uint8Array> {
  const it = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        touch();
        const next = await it.next();
        touch();
        if (next.done === true) controller.close();
        else controller.enqueue(next.value);
      },
      async cancel(reason) {
        await it.return?.(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/** Idle timer: `touch` (re)arms it, `clear` disarms it; `fired()` tells whether it ended the call. */
function makeIdle(ms: number, controller: AbortController) {
  let timer: NodeJS.Timeout | undefined;
  let didFire = false;
  let cleared = false;
  return {
    touch(): void {
      if (cleared) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        didFire = true;
        controller.abort();
      }, ms);
      timer.unref();
    },
    /** Disarms the timer for good: a later `touch` is a no-op. */
    clear(): void {
      cleared = true;
      clearTimeout(timer);
    },
    fired: (): boolean => didFire,
  };
}

type Idle = ReturnType<typeof makeIdle>;

/**
 * Wraps a download body so that the wait for each chunk is bounded by `ms` (reset per chunk). A stall
 * aborts the transfer and errors the stream with `TimeoutError`.
 */
function idleBody(
  body: ReadableStream<Uint8Array>,
  ms: number,
  controller: AbortController,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(out) {
        const idle = makeIdle(ms, controller);
        idle.touch();
        try {
          const { done, value } = await reader.read();
          if (done) out.close();
          else out.enqueue(value);
        } catch (e) {
          if (idle.fired()) throw new TimeoutError(`Request timed out after ${ms} ms`, false);
          throw e;
        } finally {
          idle.clear();
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Largest link-host error body read (64 KiB); the stream is cancelled once reached. */
const LINK_ERROR_MAX_BYTES = 64 * 1024;

/** Reads at most `max` bytes of the body, then stops pulling and cancels the stream. */
async function readLimited(res: Response, max: number): Promise<string> {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    // A failed read (including the probe past the cap) counts as truncation: the error body is
    // best-effort, so the status-mapped error is kept and the cut text is trimmed like any other.
    try {
      while (total < max) {
        const { done, value } = await reader.read();
        if (done) break;
        const take = value.length > max - total ? value.subarray(0, max - total) : value;
        chunks.push(take);
        total += take.length;
        if (take.length < value.length) truncated = true;
      }
      // Probe past the cap, skipping empty chunks.
      while (!truncated && total >= max) {
        const more = await reader.read();
        if (more.done) break;
        if (more.value.length > 0) truncated = true;
      }
    } catch {
      truncated = true;
    }
  } finally {
    // Not awaited: on a tee'd (cloned) body the cancel settles only once the sibling branch is cancelled too.
    void reader.cancel().catch(() => undefined);
  }
  const decoded = new TextDecoder().decode(Buffer.concat(chunks));
  if (!truncated) return decoded;
  // Drop the final partial token (everything after the last separator) so a cut secret or email never leaks.
  let end = decoded.length;
  while (end > 0 && !isSeparator(decoded.charCodeAt(end - 1))) end--;
  // No separator at all: keep the body as is.
  return end === 0 ? decoded : decoded.slice(0, end);
}

const ERRNO_CODE = /^(E[A-Z0-9]+(?:_[A-Z0-9]+)*|UND_ERR_[A-Z]+(?:_[A-Z]+)*)$/;

export class EmailAwesome {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: () => number;
  readonly validations: Validations;
  readonly lists: Lists;
  /**
   * Realtime (synchronous) validation. Faster, but may be less conclusive than async validation.
   * Use async validation when accuracy matters.
   */
  readonly realtime: Realtime;
  readonly account: Account;
  readonly #userAgent = `emailawesome-node/${VERSION} (node/${process.version})`;

  constructor(options: EmailAwesomeOptions = {}) {
    this.#apiKey = resolveApiKey(options.apiKey);
    this.#baseUrl = resolveBaseUrl(options.baseUrl);
    this.#timeoutMs = resolveTimeoutMs(options.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.#maxRetries = resolveMaxRetries(options.maxRetries, DEFAULT_MAX_RETRIES);
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#sleep = options.sleep ?? defaultSleep;
    this.#random = options.random ?? Math.random;
    this.validations = new Validations(this);
    this.lists = new Lists(this);
    this.realtime = new Realtime(this);
    this.account = new Account(this);
  }

  toJSON(): Record<string, unknown> {
    return { baseUrl: this.#baseUrl };
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `EmailAwesome { baseUrl: '${this.#baseUrl}' }`;
  }

  /**
   * Test seam used by the resource classes and the unit tests; not part of the public API and
   * subject to change without notice.
   * @internal
   */
  async _request<T = unknown>(opts: RequestOptions): Promise<T> {
    return (await this.#send(opts)).value as T;
  }

  /**
   * Like `_request`, for operations whose 2xx body is a JSON object: an empty body, or valid JSON
   * that is not a plain object (string, number, boolean, array, null), raises the base `ApiError`.
   * The optional `build` maps the object; it signals a wrong-typed field by throwing `MalformedBody`,
   * which becomes the same `ApiError`.
   * @internal
   */
  async _requestObject<T = Record<string, unknown>, R = T>(
    opts: RequestOptions,
    build?: (raw: T, status: number) => R,
  ): Promise<R> {
    const { status, value } = await this.#send(opts);
    const malformed = (): ApiError =>
      new ApiError(`HTTP ${status}: response body is malformed`, { httpStatus: status });
    if (
      value === undefined ||
      value === null ||
      typeof value !== 'object' ||
      Array.isArray(value)
    ) {
      throw malformed();
    }
    try {
      checkDepth(value);
    } catch {
      throw malformed();
    }
    deepFreeze(value);
    if (build === undefined) return value as unknown as R;
    try {
      return build(value as T, status);
    } catch (e) {
      if (e instanceof MalformedBody) throw malformed();
      throw e;
    }
  }

  async #send(opts: RequestOptions): Promise<{ status: number; value: unknown }> {
    const redact = makeRedactor(this.#apiKey, opts.secrets);
    const url = new URL(this.#baseUrl + opts.path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, item);
      else url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {
      'x-api-key': this.#apiKey,
      'user-agent': this.#userAgent,
      accept: 'application/json',
    };
    let body: BodyInit | undefined;
    let idle: Idle | undefined;
    let idleController: AbortController | undefined;
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(opts.body);
    } else if (opts.multipart !== undefined) {
      headers['content-type'] = opts.multipart.contentType;
      idleController = new AbortController();
      idle = makeIdle(resolveTimeoutMs(opts.timeoutMs, this.#timeoutMs), idleController);
      body = pullStream(opts.multipart.stream, () => idle?.touch());
    }
    const { res, text } = await this.#exchange(
      url,
      {
        method: opts.method,
        headers,
        ...(body === undefined ? {} : { body }),
        // A streamed body must not be sent with redirect: 'manual' or 'follow': undici then tees the
        // body and keeps every chunk of the unread branch alive until the request ends (O(file) memory).
        // 'error' avoids the tee, but fetch then rejects a 3xx with a generic TypeError that does not
        // expose the status, so a redirect to an upload surfaces as a non-retried ConnectionError with
        // outcomeUnknown = true (a deliberate trade-off). Downloads
        // are not streamed uploads and still get ApiError with the status.
        ...(opts.multipart === undefined ? {} : { duplex: 'half', redirect: 'error' }),
      },
      opts.safe,
      redact,
      false,
      resolveTimeoutMs(opts.timeoutMs, this.#timeoutMs),
      undefined,
      idle === undefined || idleController === undefined
        ? undefined
        : { idle, signal: idleController.signal },
    );
    if (text === '') return { status: res.status, value: undefined };
    try {
      return { status: res.status, value: JSON.parse(text) as unknown };
    } catch {
      throw new ApiError(`HTTP ${res.status}: response body is not valid JSON`, {
        httpStatus: res.status,
      });
    }
  }

  /**
   * Credential-free streamed GET of an absolute URL (an export download link). Retried as a safe
   * operation until the response headers arrive; the body is left unread for the caller. Redirects
   * are never followed. The link must be https; http is accepted only for the exact hosts
   * `localhost`, `127.0.0.1` and `[::1]`. Anything else raises `ApiError` carrying `exportStatus`
   * (the status of the export response that supplied the link) before any request is made. The
   * idle timeout between chunks also counts time spent waiting on the source.
   * @internal
   */
  async _stream(link: string, exportStatus: number): Promise<ReadableStream<Uint8Array> | null> {
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      throw new ApiError(`HTTP ${exportStatus}: export download link is not a valid URL`, {
        httpStatus: exportStatus,
      });
    }
    if (
      url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))
    ) {
      throw new ApiError(
        `HTTP ${exportStatus}: download link must use https (http is allowed only for localhost, 127.0.0.1 and [::1])`,
        { httpStatus: exportStatus },
      );
    }
    // Signed-URL credentials: every query value (decoded and as written) is a redaction secret.
    // The raw value and both decodings ('+' kept, '+' as a space) and the re-encoded form are secrets.
    const linkSecrets: string[] = [];
    for (const [, v] of url.searchParams) linkSecrets.push(v);
    for (const pair of url.search.slice(1).split('&')) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const raw = pair.slice(eq + 1);
      const plusKept = new URLSearchParams(`v=${raw.replace(/\+/g, '%2B')}`).get('v') ?? raw;
      linkSecrets.push(raw, plusKept, plusKept.replace(/\+/g, ' '), encodeURIComponent(plusKept));
    }
    let exchanged: { res: Response; controller: AbortController | undefined };
    try {
      exchanged = await this.#exchange(
        url,
        { method: 'GET', headers: { 'user-agent': this.#userAgent, accept: '*/*' } },
        true,
        makeRedactor(this.#apiKey, linkSecrets),
        true,
        this.#timeoutMs,
        LINK_ERROR_MAX_BYTES,
      );
    } catch (e) {
      // A 401/403 from the link host means the signed link is expired or invalid, not a bad API key.
      if (e instanceof AuthenticationError) {
        throw new AuthenticationError('download link rejected (expired or invalid)', {
          httpStatus: e.httpStatus,
          codes: e.codes,
          messages: e.messages,
          requestId: e.requestId,
          body: e.body,
        });
      }
      throw e;
    }
    const { res, controller } = exchanged;
    return res.body === null || controller === undefined
      ? res.body
      : idleBody(res.body, this.#timeoutMs, controller);
  }

  /**
   * Sends one logical request with the shared retry, redirect and error mapping. In streaming mode
   * a successful response is returned unread and the timeout covers only the wait for headers.
   */
  async #exchange(
    url: URL,
    init: RequestInit & { duplex?: 'half' },
    safe: boolean,
    redact: Redactor,
    streaming: boolean,
    timeoutMs: number,
    maxErrorBytes?: number,
    upload?: { idle: Idle; signal: AbortSignal },
  ): Promise<{ res: Response; text: string; controller: AbortController | undefined }> {
    const maxRetries = safe ? this.#maxRetries : 0;
    for (let retry = 0; ; retry++) {
      let res: Response;
      let text: string;
      const controller = streaming ? new AbortController() : undefined;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
      upload?.idle.touch();
      try {
        res = await this.#fetch(url.toString(), {
          redirect: 'manual',
          ...init,
          signal: controller
            ? controller.signal
            : upload
              ? upload.signal
              : AbortSignal.timeout(timeoutMs),
        });
        if (streaming && res.ok) text = '';
        else if (maxErrorBytes !== undefined) text = await readLimited(res, maxErrorBytes);
        else text = await res.text();
      } catch (e) {
        const timedOut =
          e instanceof Error &&
          (e.name === 'TimeoutError' ||
            ((streaming || upload?.idle.fired() === true) && e.name === 'AbortError'));
        if (retry < maxRetries) {
          await this.#sleep(backoffDelayMs(retry, this.#random));
          continue;
        }
        if (timedOut) {
          throw new TimeoutError(`Request timed out after ${timeoutMs} ms`, !safe);
        }
        const rawCode = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
        const code =
          typeof rawCode === 'string' && rawCode.length <= 64 && ERRNO_CODE.test(rawCode)
            ? rawCode
            : undefined;
        throw new ConnectionError(
          'Network error while contacting the Email Awesome API',
          !safe,
          code,
        );
      } finally {
        clearTimeout(timer);
        upload?.idle.clear();
      }

      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        throw new ApiError(
          `HTTP ${res.status}: redirect not followed (credentials are never sent to another host)`,
          { httpStatus: res.status },
        );
      }
      if (res.ok) return { res, text, controller };
      if (retry < maxRetries && isRetryableStatus(res.status)) {
        await this.#sleep(
          backoffDelayMs(retry, this.#random, parseRetryAfter(res.headers.get('retry-after'))),
        );
        continue;
      }
      throw toApiError(res.status, text, res.headers, redact, !safe);
    }
  }
}
