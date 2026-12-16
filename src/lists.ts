import { randomBytes } from 'node:crypto';
import { chmod, type FileHandle, open, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { EmailAwesome } from './client.js';
import { ApiError, ConnectionError, TimeoutError } from './errors.js';
import { withDisplay } from './display.js';
import { checkFieldValue, checkPathId } from './input.js';
import { optInt, optObject, optString } from './malformed.js';
import type {
  ExportOptions,
  ListExport,
  UploadListRequest,
  ValidationList,
  ValidationListDetails,
} from './types.js';

const DEFAULT_FILENAME = 'upload.csv';

type Wire = Record<string, unknown>;

const str = (v: unknown): string => optString(v) as string;
const int = (v: unknown): number => optInt(v) as number;

function toList(raw: Wire): ValidationList {
  const list: ValidationList = {
    id: str(raw['id']),
    name: str(raw['name']),
    status: str(raw['status']),
    totalEmails: int(raw['total_emails']),
    creationDate: str(raw['creation_date']),
    lastModificationDate: str(raw['last_modification_date']),
    raw,
  };
  return withDisplay(list, 'ValidationList', {
    id: list.id,
    status: list.status,
    totalEmails: list.totalEmails,
  });
}

function toDetails(raw: Wire): ValidationListDetails {
  const metrics = optObject(raw['email_metrics']) ?? {};
  const validation = optObject(raw['validation_email_metrics']) ?? {};
  const billing = optObject(raw['billing_debit_transaction']);
  const details: ValidationListDetails = {
    id: str(raw['id']),
    name: str(raw['name']),
    status: str(raw['status']),
    progress: int(raw['progress']),
    emailMetrics: {
      validEmails: optInt(metrics['valid_emails']),
      invalidEmails: optInt(metrics['invalid_emails']),
      unknownEmails: optInt(metrics['unknown_emails']),
      catchAllEmails: optInt(metrics['catch_all_emails']),
      pendingEmails: optInt(metrics['pending_emails']),
    },
    validationEmailMetrics: {
      pending: optInt(validation['pending']),
      completed: optInt(validation['completed']),
      failed: optInt(validation['failed']),
      inProgress: optInt(validation['in_progress']),
      total: optInt(validation['total']),
    },
    billingDebitTransaction:
      billing === undefined ? null : { id: str(billing['id']), credits: str(billing['credits']) },
    creationDate: str(raw['creation_date']),
    lastModificationDate: str(raw['last_modification_date']),
    raw,
  };
  return withDisplay(details, 'ValidationListDetails', {
    id: details.id,
    status: details.status,
    progress: details.progress,
    emailMetrics: details.emailMetrics,
    validationEmailMetrics: details.validationEmailMetrics,
  });
}

const CHUNK_BYTES = 64 * 1024;

/**
 * Reads a file in chunks. Invariant: every yielded chunk owns its memory and is never written to
 * again after being yielded, because the transport may keep references to chunks it has queued
 * (socket backpressure, short reads) long after the generator has moved on, so a buffer is never
 * reused. Memory stays flat because the generator is pull-based (it reads the next chunk only when
 * the transport asks for it) and the client sends streamed bodies with redirect: 'error', which
 * keeps undici from tee-ing the body and retaining every chunk until the request ends.
 */
async function* readChunks(path: string): AsyncGenerator<Uint8Array> {
  const handle = await open(path, 'r');
  try {
    for (;;) {
      const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, null);
      if (bytesRead === 0) return;
      yield bytesRead === CHUNK_BYTES
        ? buffer
        : Uint8Array.prototype.slice.call(buffer, 0, bytesRead);
    }
  } finally {
    await handle.close();
  }
}

function attachSuppressed(error: unknown, secondary: unknown): void {
  if (error !== null && typeof error === 'object') {
    Object.defineProperty(error, 'suppressed', { value: [secondary], configurable: true });
  }
}

/**
 * Writes the body to a temp file `.ea-<hex>.tmp` (exclusive, 0o600) in the destination's directory,
 * gives it its final mode (the replaced file's mode, else 0o666 & ~umask; skipped on win32) and
 * renames it over the destination. On any failure the temp file is removed and an existing
 * destination is left untouched. Local filesystem errors propagate as the native Node error; only
 * errors raised while reading the response body get the SDK mapping (`TimeoutError` as is, anything
 * else `ConnectionError`).
 */
async function writeAtomically(
  destination: string,
  body: ReadableStream<Uint8Array> | null,
): Promise<void> {
  let finalMode = 0o666 & ~process.umask();
  let handle: FileHandle;
  const temp = join(dirname(destination), `.ea-${randomBytes(12).toString('hex')}.tmp`);
  try {
    try {
      finalMode = (await stat(destination)).mode & 0o777;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    handle = await open(temp, 'wx', 0o600);
  } catch (e) {
    await body?.cancel().catch(() => undefined);
    throw e;
  }
  let sourceError: unknown;
  let sourceFailed = false;
  async function* chunks(reader: ReadableStreamDefaultReader<Uint8Array>) {
    try {
      for (;;) {
        let r: ReadableStreamReadResult<Uint8Array>;
        try {
          r = await reader.read();
        } catch (e) {
          sourceFailed = true;
          sourceError = e;
          throw e;
        }
        if (r.done) return;
        yield r.value;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
  try {
    // Single close strategy: the write stream owns the handle (autoClose, the default) and closes it
    // on finish or failure; the handle is closed explicitly only when there is no stream (empty body).
    if (body === null) await handle.close();
    else await pipeline(chunks(body.getReader()), handle.createWriteStream());
    if (process.platform !== 'win32') await chmod(temp, finalMode);
    await rename(temp, destination);
  } catch (e) {
    const mapped =
      sourceFailed && e === sourceError
        ? e instanceof TimeoutError
          ? e
          : new ConnectionError('Network error while streaming the export download', false)
        : e;
    await rm(temp, { force: true }).catch((rmError: unknown) => {
      attachSuppressed(mapped, rmError);
    });
    throw mapped;
  }
}

const quote = (name: string): string =>
  name.replace(/"/g, '%22').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** Lazily yields the multipart body so the file is never held in memory. */
async function* multipartBody(
  boundary: string,
  filename: string,
  contactListId: string | undefined,
  content: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const enc = new TextEncoder();
  if (contactListId !== undefined) {
    yield enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="contact_list_id"\r\n\r\n${contactListId}\r\n`,
    );
  }
  yield enc.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${quote(filename)}"\r\n` +
      'Content-Type: text/csv\r\n\r\n',
  );
  for await (const chunk of content) yield chunk;
  yield enc.encode(`\r\n--${boundary}--\r\n`);
}

export class Lists {
  readonly #client: EmailAwesome;

  constructor(client: EmailAwesome) {
    this.#client = client;
  }

  /**
   * Uploads a CSV of emails as a new validation list. The file is streamed, never buffered whole.
   * The configured timeout is an idle timeout between chunks, and it includes time spent waiting on
   * a caller-supplied async source.
   * Never retried: on a timeout, network failure or 5xx the error has `outcomeUnknown` set to true,
   * so check for the list before uploading again. A re-upload of the same content is rejected with
   * `DuplicateListUploadError`.
   *
   * Redirects are never followed. Unlike `download` (where a 3xx throws `ApiError` carrying the
   * status), a 3xx in reply to this streamed upload surfaces as `ConnectionError` with
   * `outcomeUnknown` set to true: the `redirect: 'error'` transport used to keep the upload's
   * memory flat cannot expose the status. Treat it like any other unknown outcome and check for the
   * list before uploading again.
   */
  async upload(request: UploadListRequest): Promise<ValidationList> {
    const { file } = request;
    checkFieldValue(request.contactListId);
    let content: AsyncIterable<Uint8Array>;
    let defaultName = DEFAULT_FILENAME;
    if (typeof file === 'string') {
      content = readChunks(file);
      defaultName = basename(file);
    } else if (file instanceof Blob) {
      content = file.stream() as unknown as AsyncIterable<Uint8Array>;
    } else {
      content = file as AsyncIterable<Uint8Array>;
    }
    const boundary = `----emailawesome${randomBytes(16).toString('hex')}`;
    return this.#client._requestObject<Wire, ValidationList>(
      {
        method: 'POST',
        path: '/api/validations/lists_bulk',
        safe: false,
        query: { include_emails: false },
        multipart: {
          contentType: `multipart/form-data; boundary=${boundary}`,
          stream: multipartBody(
            boundary,
            request.filename ?? defaultName,
            request.contactListId,
            content,
          ),
        },
      },
      toList,
    );
  }

  /** Fetches a list with its progress and metrics. Retried as a safe operation. */
  async get(listId: string): Promise<ValidationListDetails> {
    checkPathId(listId);
    return this.#client._requestObject<Wire, ValidationListDetails>(
      {
        method: 'GET',
        path: `/api/validations/lists/${encodeURIComponent(listId)}`,
        safe: true,
      },
      toDetails,
    );
  }

  /**
   * Creates a download link for the list's results, optionally limited to `statuses`. Creates no
   * list or charge, so it is retried as a safe operation.
   */
  async exportLink(listId: string, options: ExportOptions = {}): Promise<ListExport> {
    const { id, downloadLink, raw } = await this.#exportWithStatus(listId, options);
    const out: ListExport = { id, downloadLink, raw };
    return withDisplay(out, 'ListExport', { id });
  }

  /** Export call that also keeps the response status, so a rejected link can carry it. */
  async #exportWithStatus(
    listId: string,
    options: ExportOptions,
  ): Promise<ListExport & { status: number }> {
    checkPathId(listId);
    return this.#client._requestObject<Wire, ListExport & { status: number }>(
      {
        method: 'POST',
        path: `/api/validations/lists/${encodeURIComponent(listId)}/export`,
        safe: true,
        ...(options.statuses === undefined ? {} : { query: { status: options.statuses } }),
      },
      (raw, status) => {
        const link = raw['download_link'];
        if (typeof link !== 'string' || link === '' || !URL.canParse(link)) {
          throw new ApiError(`HTTP ${status}: export response has no usable download_link`, {
            httpStatus: status,
          });
        }
        return { id: str(raw['id']), downloadLink: link, raw, status };
      },
    );
  }

  /**
   * Streams the list's exported results to a file path or a `WritableStream`. Does not wait for the
   * list to finish: an unfinished list exports whatever the API returns.
   *
   * The download link must be https, or http on `localhost`, `127.0.0.1` or `[::1]`; otherwise `ApiError`
   * carries the export response's status and nothing is fetched. A stream that goes quiet for the
   * configured timeout raises `TimeoutError`; that idle timeout includes any wait on a slow source.
   *
   * The export link is created first (retried), then fetched with a streamed GET that carries no
   * credentials and never follows redirects (a 3xx throws `ApiError` with the status; this differs
   * from `upload`, where a 3xx surfaces as `ConnectionError` with `outcomeUnknown`). The GET is retried only until
   * the response arrives, before any bytes are written. A file path is written atomically: the
   * bytes go to a temp file `.ea-<hex>.tmp` in the same directory that is renamed over the destination
   * on success, so on any failure an existing destination is unchanged and the temp file is removed
   * (if that removal fails, the error is attached to the thrown one as `suppressed`). The result keeps
   * the replaced file's mode, or 0o666 & ~umask for a new file. A symlink or hard-link destination is
   * replaced by a regular file; the link target is not written. A crash can leave a `.ea-*.tmp` file
   * behind. Local filesystem failures throw the native Node error (with its `code`); only network and
   * stream failures are mapped to SDK errors. A link-host 401 or
   * 403 raises `AuthenticationError` reading "download link rejected (expired or invalid)".
   */
  async download(
    listId: string,
    destination: string | WritableStream<Uint8Array>,
    options: ExportOptions = {},
  ): Promise<void> {
    const link = await this.#exportWithStatus(listId, options);
    const body = await this.#client._stream(link.downloadLink, link.status);
    if (typeof destination === 'string') {
      await writeAtomically(destination, body);
      return;
    }
    try {
      if (body === null) {
        await destination.close();
      } else {
        await body.pipeTo(destination);
      }
    } catch (e) {
      if (e instanceof TimeoutError) throw e;
      throw new ConnectionError('Network error while streaming the export download', false);
    }
  }
}
