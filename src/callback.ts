import { CallbackParseError } from './errors.js';
import { deepFreeze, withDisplay } from './display.js';
import { MalformedBody, checkDepth, optString } from './malformed.js';
import type { ValidationStatus, Validation } from './types.js';

const FINAL = new Set([
  'COMPLETE',
  'FAILED',
  'FAILED_EXPIRED',
  'IN_PROGRESS_EXPIRED',
  'PENDING_EXPIRED',
  'REJECTED_INSUFFICIENT_CREDITS',
  'BILLING_EXPIRED',
]);

/** Pure predicate: true when the validation status will not change again. Not a polling helper. */
export function isFinal(status: ValidationStatus): boolean {
  return FINAL.has(status);
}

/** Maps a decoded wire object to a Validation. Unknown fields stay reachable through `raw`. */
export function toValidation(raw: Record<string, unknown>): Validation {
  if (typeof raw['id'] !== 'string' || typeof raw['status'] !== 'string') throw new MalformedBody();
  const validation: Validation = {
    id: raw['id'] as string,
    status: raw['status'] as string,
    emailAddress: optString(raw['email_address']) as string,
    emailAddressStatus: optString(raw['email_address_status']) as string,
    creationDate: optString(raw['creation_date']) as string,
    lastModificationDate: optString(raw['last_modification_date']) as string,
    raw,
  };
  return withDisplay(validation, 'Validation', {
    id: validation.id,
    status: validation.status,
    emailAddressStatus: validation.emailAddressStatus,
  });
}

const MALFORMED = 'Malformed callback body';

/**
 * Parses an incoming results callback body. Throws CallbackParseError (fixed message, no cause,
 * never any part of the body) when it is not a JSON object, or when `id` or `status` is missing
 * or not a string.
 */
export function parseCallback(body: string | Uint8Array | object): Validation {
  try {
    let value: unknown = body;
    if (body instanceof Uint8Array) {
      // TextDecoder drops one leading BOM itself.
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    } else if (typeof body === 'string') {
      value = JSON.parse(body.startsWith('\uFEFF') ? body.slice(1) : body);
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new MalformedBody();
    }
    let obj = value as Record<string, unknown>;
    if (typeof obj['id'] !== 'string' || typeof obj['status'] !== 'string') {
      throw new MalformedBody();
    }
    checkDepth(obj);
    // A caller-supplied object stays mutable and unaliased: freeze a deep copy of it instead.
    if (value === body) obj = structuredClone(obj);
    return toValidation(deepFreeze(obj));
  } catch {
    // Bad JSON, wrong shape, hostile getter or Proxy, uncloneable value: never echo any of the body.
    throw new CallbackParseError(MALFORMED);
  }
}
