const BRAND = Symbol.for('emailawesome.error.names');

/** Class names from `ctor` up to (excluding) Error, used to match instances across ESM/CJS bundles. */
function nameChain(ctor: abstract new (...args: never[]) => unknown): string[] {
  const names: string[] = [];
  for (
    let c: unknown = ctor;
    typeof c === 'function' && c !== Error;
    c = Object.getPrototypeOf(c)
  ) {
    names.push((c as { name: string }).name);
  }
  return names;
}

export class EmailAwesomeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
    Object.defineProperty(this, BRAND, { value: nameChain(new.target), enumerable: false });
  }

  /**
   * Matches by prototype chain, or by brand and class name so that an error created by the other
   * (ESM or CJS) copy of this package still matches.
   *
   * Limitation: the brand is a plain, non-secret property, so a forged object that carries the
   * brand with a matching class name also passes `instanceof`. Do not use it as a security check.
   */
  static [Symbol.hasInstance](instance: unknown): boolean {
    if (Function.prototype[Symbol.hasInstance].call(this, instance)) return true;
    if (instance === null || typeof instance !== 'object') return false;
    const names = (instance as Record<symbol, unknown>)[BRAND];
    return Array.isArray(names) && names.includes(this.name);
  }
}

export class ConfigurationError extends EmailAwesomeError {}

export interface ApiErrorInit {
  httpStatus: number;
  codes?: string[];
  messages?: string[];
  requestId?: string | undefined;
  body?: unknown;
}

export class ApiError extends EmailAwesomeError {
  readonly httpStatus: number;
  readonly codes: string[];
  readonly messages: string[];
  readonly requestId: string | undefined;
  /** Parsed JSON body, or raw text, with the API key and request emails redacted. */
  readonly body: unknown;

  constructor(message: string, init: ApiErrorInit) {
    super(message);
    this.httpStatus = init.httpStatus;
    this.codes = init.codes ?? [];
    this.messages = init.messages ?? [];
    this.requestId = init.requestId;
    this.body = init.body;
  }
}

export class BadRequestError extends ApiError {}
export class AuthenticationError extends ApiError {}
export class NotFoundError extends ApiError {}

export interface EarlierList {
  id?: string;
  name?: string;
  creationDate?: string;
}

export class DuplicateListUploadError extends ApiError {
  readonly earlierList: EarlierList | undefined;

  constructor(message: string, init: ApiErrorInit & { earlierList?: EarlierList | undefined }) {
    super(message, init);
    this.earlierList = init.earlierList;
  }
}

export class RateLimitedError extends ApiError {
  /** Seconds from the Retry-After header, when present. */
  readonly retryAfter: number | undefined;

  constructor(message: string, init: ApiErrorInit & { retryAfter?: number | undefined }) {
    super(message, init);
    this.retryAfter = init.retryAfter;
  }
}

export class ServerError extends ApiError {
  /** true when the request was a create/upload that the server may have processed. */
  readonly outcomeUnknown: boolean;

  constructor(message: string, init: ApiErrorInit & { outcomeUnknown?: boolean }) {
    super(message, init);
    this.outcomeUnknown = init.outcomeUnknown ?? false;
  }
}

export class ConnectionError extends EmailAwesomeError {
  /** true when the request may have been processed (create/upload operations). */
  readonly outcomeUnknown: boolean;
  /** Errno-style code of the underlying failure (e.g. ECONNRESET); never any cause text. */
  readonly code: string | undefined;

  constructor(message: string, outcomeUnknown = false, code?: string) {
    super(message);
    this.outcomeUnknown = outcomeUnknown;
    this.code = code;
  }
}

export class TimeoutError extends EmailAwesomeError {
  readonly outcomeUnknown: boolean;

  constructor(message: string, outcomeUnknown = false) {
    super(message);
    this.outcomeUnknown = outcomeUnknown;
  }
}

export class CallbackParseError extends EmailAwesomeError {}
