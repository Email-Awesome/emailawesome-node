import { inspect } from 'node:util';

/** Freezes `v` and everything reachable from it. Returns `v`. */
export function deepFreeze<T>(v: T): T {
  if (v === null || typeof v !== 'object') return v;
  const pending: object[] = [v];
  while (pending.length > 0) {
    const node = pending.pop() as object;
    if (Object.isFrozen(node)) continue;
    Object.freeze(node);
    for (const child of Object.values(node)) {
      if (child !== null && typeof child === 'object') pending.push(child);
    }
  }
  return v;
}

/**
 * Gives a result object a printed form (`util.inspect`, `toString`) that shows only the allow-listed
 * `fields`. Both hooks are non-enumerable, so JSON serialisation and `Object.keys` are unchanged.
 */
export function withDisplay<T extends object>(
  target: T,
  name: string,
  fields: Record<string, unknown>,
): T {
  const text = (options?: object): string => `${name} ${inspect(fields, options)}`;
  Object.defineProperty(target, inspect.custom, {
    value: (_depth: number, options: object) => text(options),
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(target, 'toString', {
    value: () => text(),
    enumerable: false,
    configurable: true,
  });
  return target;
}
