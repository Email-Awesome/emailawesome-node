import { toValidation } from './callback.js';
import type { EmailAwesome } from './client.js';
import { BadRequestError } from './errors.js';
import { checkFieldValue, isBlank } from './input.js';
import { withDisplay } from './display.js';
import { isObject, MalformedBody, optList } from './malformed.js';
import type {
  BulkValidationResult,
  Callback,
  CreateBulkValidationRequest,
  CreateValidationRequest,
  Validation,
} from './types.js';

const METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'PATCH']);

const MAX_BULK_EMAILS = 200;

function buildCallback(callback: Callback): { wire: Record<string, unknown>; secrets: string[] } {
  const url: unknown = (callback as { url?: unknown } | null | undefined)?.url;
  if (typeof url !== 'string' || isBlank(url)) {
    throw new BadRequestError('Invalid callback url: must not be blank', { httpStatus: 400 });
  }
  const rawMethod: unknown = callback.method ?? 'POST';
  const method = typeof rawMethod === 'string' ? rawMethod.toUpperCase() : rawMethod;
  if (typeof method !== 'string' || !METHODS.has(method)) {
    throw new BadRequestError(
      'Invalid callback method: must be one of GET, POST, PUT, DELETE, HEAD, PATCH',
      {
        httpStatus: 400,
      },
    );
  }
  const headers = callback.headers;
  return {
    wire: {
      url: callback.url,
      method,
      ...(headers === undefined ? {} : { headers }),
    },
    secrets: Object.values(headers ?? {}),
  };
}

export class Validations {
  readonly #client: EmailAwesome;

  constructor(client: EmailAwesome) {
    this.#client = client;
  }

  /**
   * Recommended. Most accurate result.
   *
   * Creates an asynchronous validation; the result is delivered to `callback` (see `parseCallback`)
   * or can be fetched with `get`. Never retried: on a timeout, network failure or 5xx the error has
   * `outcomeUnknown` set to true.
   */
  async create(request: CreateValidationRequest): Promise<Validation> {
    const email: unknown = request.email;
    if (typeof email !== 'string' || isBlank(email)) {
      throw new BadRequestError('Invalid email: must not be blank', { httpStatus: 400 });
    }
    const callback = buildCallback(request.callback);
    return this.#client._requestObject<Record<string, unknown>, Validation>(
      {
        method: 'POST',
        path: '/api/validations/email_validation',
        safe: false,
        body: {
          email: request.email,
          results_callback: callback.wire,
          force_cache_refresh: request.forceCacheRefresh ?? false,
        },
        secrets: callback.secrets,
      },
      toValidation,
    );
  }

  /**
   * Recommended. Most accurate result.
   *
   * Creates asynchronous validations for 1 to 200 emails in a single request (no chunking); results
   * are delivered to `callback` (see `parseCallback`). Never retried: on a timeout, network failure
   * or 5xx the error has `outcomeUnknown` set to true.
   */
  async createBulk(request: CreateBulkValidationRequest): Promise<BulkValidationResult> {
    const emails: unknown = request.emails;
    if (!Array.isArray(emails)) {
      throw new BadRequestError('Invalid emails: must be an array', { httpStatus: 400 });
    }
    checkFieldValue(request.contactListId);
    if (request.emails.length < 1 || request.emails.length > MAX_BULK_EMAILS) {
      throw new BadRequestError(
        `Invalid emails: must contain between 1 and ${MAX_BULK_EMAILS} emails`,
        { httpStatus: 400 },
      );
    }
    const callback = buildCallback(request.callback);
    return this.#client._requestObject<Record<string, unknown>, BulkValidationResult>(
      {
        method: 'POST',
        path: '/api/validations/email_validation_bulk',
        safe: false,
        body: {
          emails: request.emails,
          results_callback: callback.wire,
          ...(request.contactListId === undefined
            ? {}
            : { contact_list_id: request.contactListId }),
        },
        secrets: callback.secrets,
      },
      (raw) => {
        const objects = (v: unknown): Record<string, unknown>[] =>
          optList(v).map((item) => {
            if (!isObject(item)) throw new MalformedBody();
            return item;
          });
        const result: BulkValidationResult = {
          acceptedValidations: Object.freeze(
            objects(raw['accepted_validations']).map(toValidation),
          ) as Validation[],
          rejectedValidations: Object.freeze(objects(raw['rejected_validations'])) as Record<
            string,
            unknown
          >[],
          raw,
        };
        return withDisplay(result, 'BulkValidationResult', {
          accepted: result.acceptedValidations.length,
          rejected: result.rejectedValidations.length,
        });
      },
    );
  }

  /** Fetches a validation by id. Retried as a safe operation. */
  async get(id: string): Promise<Validation> {
    const rawId: unknown = id;
    if (typeof rawId !== 'string' || rawId === '' || rawId === '.' || rawId === '..') {
      throw new BadRequestError('Invalid id: must be a non-empty identifier', { httpStatus: 400 });
    }
    return this.#client._requestObject<Record<string, unknown>, Validation>(
      {
        method: 'GET',
        path: `/api/validations/email_validation/${encodeURIComponent(id)}`,
        safe: true,
      },
      toValidation,
    );
  }
}
