import type { EmailAwesome } from './client.js';
import { BadRequestError } from './errors.js';
import { isBlank } from './input.js';
import { withDisplay } from './display.js';
import { isObject, MalformedBody, optBool, optInt, optList, optString } from './malformed.js';

const STANDARD_PATH = '/api/validations/email_validation/realtime/direct';
const STANDARD_TIMEOUT_MS = 15_000;
const EXTENDED_TIMEOUT_MS = 40_000;

export interface MxRecord {
  pref?: number;
  hostname?: string;
  /** Read from the wire, never copied from `pref`. Undefined when absent. */
  priority?: number;
  /** Read from the wire, never copied from `hostname`. Undefined when absent. */
  exchange?: string;
}

export interface RealtimeResult {
  emailAddress?: string;
  /** Open value: unknown statuses are kept as raw strings. */
  status?: string;
  /** Open value: unknown classifications are kept as raw strings. */
  classification?: string;
  /** Empty when absent from the response. */
  mxRecords: MxRecord[];
  validator?: string;
  domain?: string;
  rootDomain?: string;
  inferredEmailProvider?: string;
  /** Empty when absent from the response. */
  ips: string[];
  /** Read from the wire, never computed from `status`. Undefined when absent. */
  deliverable?: boolean;
  /** Open value: unknown risk levels are kept as raw strings, case preserved. */
  riskLevel?: string;
  /** The wire object, unknown fields kept. */
  raw: Record<string, unknown>;
}

const str = optString;

function toMx(v: unknown): MxRecord[] {
  return optList(v).map((item) => {
    if (!isObject(item)) throw new MalformedBody();
    const mx: MxRecord = {};
    const pref = optInt(item['pref']);
    if (pref !== undefined) mx.pref = pref;
    const hostname = optString(item['hostname']);
    if (hostname !== undefined) mx.hostname = hostname;
    const priority = optInt(item['priority']);
    if (priority !== undefined) mx.priority = priority;
    const exchange = optString(item['exchange']);
    if (exchange !== undefined) mx.exchange = exchange;
    return Object.freeze(withDisplay(mx, 'MxRecord', { pref: mx.pref, priority: mx.priority }));
  });
}

/** Validates the list and returns the frozen `raw` subtree itself (aliased, not copied). */
function toIps(v: unknown): string[] {
  const list = optList(v);
  for (const ip of list) if (typeof ip !== 'string') throw new MalformedBody();
  return Object.freeze(list) as string[];
}

function toResult(raw: Record<string, unknown>): RealtimeResult {
  const result: RealtimeResult = {
    mxRecords: Object.freeze(toMx(raw['mx_records'])) as MxRecord[],
    ips: toIps(raw['ips']),
    raw,
  };
  const optional = {
    emailAddress: str(raw['email_address']),
    status: str(raw['status']),
    classification: str(raw['classification']),
    validator: str(raw['validator']),
    domain: str(raw['domain']),
    rootDomain: str(raw['root_domain']),
    inferredEmailProvider: str(raw['inferred_email_provider']),
    deliverable: optBool(raw['deliverable']),
    riskLevel: str(raw['risk_level']),
  };
  for (const [k, v] of Object.entries(optional)) {
    if (v !== undefined) (result as unknown as Record<string, unknown>)[k] = v;
  }
  return withDisplay(result, 'RealtimeResult', {
    status: result.status,
    classification: result.classification,
    deliverable: result.deliverable,
    riskLevel: result.riskLevel,
    mxRecords: result.mxRecords.length,
    ips: result.ips.length,
  });
}

/**
 * Realtime (synchronous) email validation. Faster, but may be less conclusive than async validation. Use async validation when accuracy matters.
 */
export class Realtime {
  readonly #client: EmailAwesome;

  constructor(client: EmailAwesome) {
    this.#client = client;
  }

  /**
   * Validates one email address in a single request. Faster, but may be less conclusive than async validation. Use async validation when accuracy matters.
   *
   * Client timeout: 15 s, or 40 s with `extended: true`, whatever the client `timeoutMs`. Never
   * retried (each call may be billed). A server-side `TIMEOUT` status is returned as a result.
   */
  async validate(email: string, options: { extended?: boolean } = {}): Promise<RealtimeResult> {
    if (typeof email !== 'string' || isBlank(email)) {
      throw new BadRequestError('Invalid email: must be a non-blank string', { httpStatus: 400 });
    }
    const extended = (options as { extended?: unknown } | null | undefined)?.extended;
    if (extended !== undefined && typeof extended !== 'boolean') {
      throw new BadRequestError('Invalid extended: must be a boolean', { httpStatus: 400 });
    }
    return this.#client._requestObject<Record<string, unknown>, RealtimeResult>(
      {
        method: 'POST',
        path: extended === true ? `${STANDARD_PATH}/extended` : STANDARD_PATH,
        safe: false,
        body: { email_address: email },
        secrets: [email],
        timeoutMs: extended === true ? EXTENDED_TIMEOUT_MS : STANDARD_TIMEOUT_MS,
      },
      toResult,
    );
  }
}
