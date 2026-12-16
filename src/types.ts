import type { Readable } from 'node:stream';

export interface EmailAwesomeOptions {
  /** API key. Defaults to the EMAIL_AWESOME_API_KEY environment variable. */
  apiKey?: string;
  /** Defaults to https://api.emailawesome.com. */
  baseUrl?: string;
  /** Timeout in milliseconds for each attempt (a retried call gets a fresh timeout per attempt). Defaults to 30000. */
  timeoutMs?: number;
  /** Maximum retries for safe operations. Defaults to 3. */
  maxRetries?: number;
  /** @internal Injected transport; defaults to globalThis.fetch. */
  fetch?: typeof fetch;
  /** @internal Injected backoff wait; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** @internal Injected jitter source in [0, 1); defaults to Math.random. */
  random?: () => number;
}

export interface RequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  /** true: the retry policy applies; false: never retried. */
  safe: boolean;
  body?: unknown;
  /** Array values are sent as repeated parameters (`status=A&status=B`). */
  query?: Record<string, string | number | boolean | string[] | undefined>;
  /** Streamed multipart body; mutually exclusive with `body`. The caller guarantees it is never retried. */
  multipart?: { contentType: string; stream: AsyncIterable<Uint8Array> };
  /** Extra values (callback header values) redacted from any error produced by this request. */
  secrets?: string[];
  /** Per-call client timeout in ms, overriding the client default (realtime). */
  timeoutMs?: number;
}

export type KnownValidationStatus =
  | 'PENDING_BILLING'
  | 'PENDING'
  | 'IN_PROGRESS'
  | 'COMPLETE'
  | 'FAILED'
  | 'FAILED_EXPIRED'
  | 'IN_PROGRESS_EXPIRED'
  | 'PENDING_EXPIRED'
  | 'REJECTED_INSUFFICIENT_CREDITS'
  | 'BILLING_EXPIRED';

export type KnownEmailAddressStatus = 'PENDING' | 'VALID' | 'INVALID' | 'UNKNOWN' | 'CATCH_ALL';

/** Open enum: unknown values from newer API versions are kept as raw strings. */
export type ValidationStatus = KnownValidationStatus | (string & {});
export type EmailAddressStatus = KnownEmailAddressStatus | (string & {});

export interface Validation {
  id: string;
  status: ValidationStatus;
  emailAddress: string;
  emailAddressStatus: EmailAddressStatus;
  creationDate: string;
  lastModificationDate: string;
  /** The decoded wire object (snake_case keys, unknown fields included). */
  raw: Record<string, unknown>;
}

/**
 * Where the API delivers results. A plain caller-owned object: unlike the Java and Python SDKs,
 * Node has no `toString` equivalent that hides `headers` values, so printing or logging a
 * `Callback` shows them. The SDK itself never logs it; keep it out of your own logs.
 */
export interface Callback {
  url: string;
  /** GET, POST, PUT, DELETE, HEAD or PATCH. Defaults to POST. */
  method?: string;
  /** Sent back unchanged with the callback request. Values are treated as secrets. */
  headers?: Record<string, string>;
}

export interface CreateValidationRequest {
  email: string;
  callback: Callback;
  forceCacheRefresh?: boolean;
}

export interface CreateBulkValidationRequest {
  /** 1 to 200 emails; checked locally, sent in a single request. */
  emails: string[];
  callback: Callback;
  contactListId?: string;
}

export interface BulkValidationResult {
  acceptedValidations: Validation[];
  /** Rejected entries as decoded from the wire (snake_case keys). */
  rejectedValidations: Record<string, unknown>[];
  /** The decoded wire object (snake_case keys, unknown fields included). */
  raw: Record<string, unknown>;
}

/** A source for `lists.upload`. A path string is streamed from disk; Node and web streams are streamed as given. */
export type UploadSource = string | Readable | ReadableStream<Uint8Array> | Blob;

export interface UploadListRequest {
  /** File path, Node `Readable`, web `ReadableStream` or `Blob`. Streamed, never buffered whole. */
  file: UploadSource;
  /** File name sent to the API. Defaults to the path's base name, or `upload.csv` for streams and Blobs. */
  filename?: string;
  /** Adds the uploaded emails to this contact list. */
  contactListId?: string;
}

export interface ExportOptions {
  /** Only export addresses with these statuses. Sent as repeated `status` query parameters. */
  statuses?: EmailAddressStatus[];
}

export interface ValidationList {
  id: string;
  name: string;
  status: string;
  totalEmails: number;
  creationDate: string;
  lastModificationDate: string;
  /** The decoded wire object (snake_case keys, unknown fields included). */
  raw: Record<string, unknown>;
}

/** Counts are undefined when the API does not send them (never defaulted to 0). */
export interface EmailMetrics {
  validEmails: number | undefined;
  invalidEmails: number | undefined;
  unknownEmails: number | undefined;
  catchAllEmails: number | undefined;
  pendingEmails: number | undefined;
}

/** Counts are undefined when the API does not send them (never defaulted to 0). */
export interface ValidationEmailMetrics {
  pending: number | undefined;
  completed: number | undefined;
  failed: number | undefined;
  inProgress: number | undefined;
  /** Read from the wire, never computed from the four counts. */
  total: number | undefined;
}

export interface BillingDebitTransaction {
  id: string;
  /** Decimal string, as sent by the API. */
  credits: string;
}

export interface ValidationListDetails {
  id: string;
  name: string;
  status: string;
  progress: number;
  emailMetrics: EmailMetrics;
  validationEmailMetrics: ValidationEmailMetrics;
  billingDebitTransaction: BillingDebitTransaction | null;
  creationDate: string;
  lastModificationDate: string;
  /** The decoded wire object (snake_case keys, unknown fields included). */
  raw: Record<string, unknown>;
}

export interface ListExport {
  id: string;
  /** Signed, time-limited link: treat it like a credential and do not log or print it. */
  downloadLink: string;
  /** The decoded wire object (snake_case keys, unknown fields included). */
  raw: Record<string, unknown>;
}
