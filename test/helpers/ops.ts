/**
 * the redaction OPS counter is off by default (production paths do no counting). Tests turn it on through the
 * internal hook `redactOps.enabled` before reading `redactOps.count`. The hook is not part of the public API.
 */
import { redactOps } from '../../src/redact.js';

type OpsHook = { count: number; enabled: boolean };

/** Enables counting and zeroes the counter. */
export function enableOps(): void {
  (redactOps as unknown as OpsHook).enabled = true;
  redactOps.count = 0;
}

/** Restores the default (counting off) and zeroes the counter. */
export function disableOps(): void {
  (redactOps as unknown as OpsHook).enabled = false;
  redactOps.count = 0;
}
