import type { EmailAwesome } from './client.js';
import { withDisplay } from './display.js';
import { optBool, optInt, optObject, optString } from './malformed.js';

/** A subscription attached to the account. Dates are kept as the raw text from the API. */
export interface AccountSubscription {
  id?: string;
  /** Opaque plan object, as returned by the API. */
  plan?: Record<string, unknown>;
  /** Next renewal date, raw text. Undefined when null or absent. */
  nextRenewalDate?: string;
  cancelAtPeriodEnd?: boolean;
  /** Cancellation date, raw text. Undefined when null or absent. */
  cancelAt?: string;
  /** The wire object, unknown fields kept. */
  raw: Record<string, unknown>;
}

/** The account status: credit balance, subscription and top-up settings. */
export interface AccountStatus {
  /** Integer credits. */
  balance?: number;
  /** Null when the account has no subscription. */
  subscription: AccountSubscription | null;
  /** Opaque top-up object. Undefined when absent. */
  topUp?: Record<string, unknown>;
  /** The wire object, unknown fields kept. */
  raw: Record<string, unknown>;
}

function toSubscription(raw: Record<string, unknown>): AccountSubscription {
  const sub: AccountSubscription = { raw };
  const id = optString(raw['id']);
  if (id !== undefined) sub.id = id;
  const plan = optObject(raw['plan']);
  if (plan !== undefined) sub.plan = plan;
  const renewal = optString(raw['next_renewal_date']);
  if (renewal !== undefined) sub.nextRenewalDate = renewal;
  const cancelAtPeriodEnd = optBool(raw['cancel_at_period_end']);
  if (cancelAtPeriodEnd !== undefined) sub.cancelAtPeriodEnd = cancelAtPeriodEnd;
  const cancelAt = optString(raw['cancel_at']);
  if (cancelAt !== undefined) sub.cancelAt = cancelAt;
  return withDisplay(sub, 'AccountSubscription', {
    id: sub.id,
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
  });
}

function toStatus(raw: Record<string, unknown>): AccountStatus {
  const subscription = optObject(raw['subscription']);
  const status: AccountStatus = {
    subscription: subscription === undefined ? null : toSubscription(subscription),
    raw,
  };
  const balance = optInt(raw['balance']);
  if (balance !== undefined) status.balance = balance;
  const topUp = optObject(raw['top_up']);
  if (topUp !== undefined) status.topUp = topUp;
  return withDisplay(status, 'AccountStatus', {
    subscription:
      status.subscription === null
        ? null
        : {
            id: status.subscription.id,
            cancelAtPeriodEnd: status.subscription.cancelAtPeriodEnd,
          },
  });
}

/** Account status for the API key's owner. */
export class Account {
  readonly #client: EmailAwesome;

  constructor(client: EmailAwesome) {
    this.#client = client;
  }

  /**
   * Fetches the account status (`GET /api/billing/me`): credit balance, subscription and top-up.
   * Retried as a safe operation on 429, 502, 503, 504 and connection errors.
   */
  async status(): Promise<AccountStatus> {
    return this.#client._requestObject<Record<string, unknown>, AccountStatus>(
      { method: 'GET', path: '/api/billing/me', safe: true },
      toStatus,
    );
  }
}
