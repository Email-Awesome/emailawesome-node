import {
  ApiError,
  AuthenticationError,
  BadRequestError,
  DuplicateListUploadError,
  NotFoundError,
  RateLimitedError,
  ServerError,
  type EarlierList,
} from './errors.js';
import { _deepWith, _prepareSecrets, _redactWith } from './redact.js';
import { parseRetryAfter } from './retry.js';

const MAX_TEXT_UNITS = 65_536;
/** Caps at 65,536 UTF-16 units without splitting a surrogate pair. */
const cap = (value: string): string => {
  if (value.length <= MAX_TEXT_UNITS) return value;
  const high = value.charCodeAt(MAX_TEXT_UNITS - 1);
  const low = value.charCodeAt(MAX_TEXT_UNITS);
  const split = high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
  return value.slice(0, split ? MAX_TEXT_UNITS - 1 : MAX_TEXT_UNITS);
};

const MAX_JSON_DEPTH = 1_000;

/** True when `[`/`{` nesting outside strings goes deeper than `limit`. Iterative, no recursion. */
function exceedsDepth(text: string, limit: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x5b || c === 0x7b) {
      if (++depth > limit) return true;
    } else if ((c === 0x5d || c === 0x7d) && depth > 0) depth--;
  }
  return false;
}

export interface Redactor {
  text(value: string): string;
  deep(value: unknown): unknown;
}

/** Redacts emails first (token rule), then the API key and extra secrets (callback header values). */
export function makeRedactor(apiKey: string, secrets: string[] = []): Redactor {
  // The API key is also matched percent-encoded (encodeURIComponent safe set; matching is case-insensitive,
  // so upper- and lowercase hex are one form).
  const all: string[] = [];
  for (const secret of [apiKey, ...secrets]) if (secret.trim() !== '') all.push(secret);
  if (apiKey.trim() !== '') all.push(encodeURIComponent(apiKey));
  const prepared = _prepareSecrets(all);
  return {
    text: (value) => _redactWith(value, prepared),
    deep: (value) => _deepWith(value, prepared),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Maps a non-2xx response to an ApiError. The class depends on the status alone. */
export function toApiError(
  status: number,
  rawText: string,
  headers: Headers,
  r: Redactor,
  outcomeUnknown = false,
): ApiError {
  let parsed: unknown;
  let isJson = true;
  try {
    // Bodies nested deeper than 1,000 levels are plain text (checked iteratively, never parsed).
    if (exceedsDepth(rawText, MAX_JSON_DEPTH)) throw new Error('too deep');
    parsed = JSON.parse(rawText);
  } catch {
    isJson = false;
  }
  // Redaction always runs on the full text; only plain-text bodies and message strings are capped afterwards.
  const body: unknown = isJson ? r.deep(parsed) : cap(r.text(rawText));

  const codes: string[] = [];
  const messages: string[] = [];
  let requestId: string | undefined;
  let first: Record<string, unknown> | undefined;
  let text: string | undefined;
  const rec = isJson ? asRecord(body) : undefined;
  if (rec && Array.isArray(rec['errors'])) {
    for (const e of rec['errors']) {
      const er = asRecord(e);
      if (!er) continue;
      first ??= er;
      const code = str(er['code']);
      const message = str(er['message']);
      if (code !== undefined) codes.push(code);
      if (message !== undefined && message !== '') messages.push(cap(message));
    }
    requestId = str(rec['uuid']);
  }
  if (rec) {
    const firstMessage = Array.isArray(rec['errors'])
      ? str(asRecord(rec['errors'][0])?.['message'])
      : undefined;
    const top = str(rec['message']);
    if (firstMessage !== undefined && firstMessage !== '') text = cap(firstMessage);
    else if (top !== undefined && top !== '') text = cap(top);
    if (messages.length === 0 && top !== undefined && top !== '') messages.push(cap(top));
  } else if (!isJson && typeof body === 'string' && body !== '') {
    text = body;
    messages.push(body);
  }

  const message = text !== undefined ? `HTTP ${status}: ${text}` : `HTTP ${status}`;
  const init = { httpStatus: status, codes, messages, requestId, body };

  if (status === 400) return new BadRequestError(message, init);
  if (status === 401 || status === 403) return new AuthenticationError(message, init);
  if (status === 404) return new NotFoundError(message, init);
  if (status === 409) {
    const earlierList: EarlierList = {};
    const id = str(first?.['id']);
    const name = str(first?.['name']);
    const creationDate = str(first?.['creation_date']);
    if (id !== undefined) earlierList.id = id;
    if (name !== undefined) earlierList.name = name;
    if (creationDate !== undefined) earlierList.creationDate = creationDate;
    return new DuplicateListUploadError(message, {
      ...init,
      earlierList: Object.keys(earlierList).length > 0 ? earlierList : undefined,
    });
  }
  if (status === 429) {
    return new RateLimitedError(message, {
      ...init,
      retryAfter: parseRetryAfter(headers.get('retry-after')),
    });
  }
  if (status >= 500) return new ServerError(message, { ...init, outcomeUnknown });
  return new ApiError(message, init);
}
