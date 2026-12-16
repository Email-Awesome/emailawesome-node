/** Internal signal: a 2xx body had the wrong shape. The client turns it into the base ApiError. */
export class MalformedBody extends Error {
  constructor() {
    super('malformed body');
    this.name = 'MalformedBody';
  }
}

export const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Absent or null is undefined; a string is kept; anything else is malformed. */
export function optString(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new MalformedBody();
  return v;
}

/** Absent or null is undefined; an integer exact in a double is kept; anything else is malformed. */
export function optInt(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new MalformedBody();
  return v;
}

/** Absent or null is undefined; a boolean is kept; anything else is malformed. */
export function optBool(v: unknown): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new MalformedBody();
  return v;
}

/** Absent or null is undefined; an object is kept; anything else is malformed. */
export function optObject(v: unknown): Record<string, unknown> | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isObject(v)) throw new MalformedBody();
  return v;
}

/** Absent or null is an empty list; a non-array is malformed. */
export function optList(v: unknown): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new MalformedBody();
  return v;
}

/** Deepest nesting accepted in a 2xx or callback body (top-level container is level 1). */
export const MAX_NESTING = 100;

/**
 * Iterative depth check: depth is the number of containers on the longest path, an empty container
 * counts, scalars add nothing. Throws MalformedBody beyond MAX_NESTING (or on a reference cycle).
 * Linear in distinct containers: a shared container is measured once.
 */
export function checkDepth(root: unknown): void {
  if (root === null || typeof root !== 'object') return;
  const height = new Map<object, number>();
  const onPath = new Set<object>();
  interface Frame {
    node: object;
    children: unknown[];
    i: number;
    best: number;
  }
  const stack: Frame[] = [];
  const push = (node: object): void => {
    if (onPath.has(node) || stack.length >= MAX_NESTING) throw new MalformedBody();
    onPath.add(node);
    stack.push({ node, children: Object.values(node), i: 0, best: 0 });
  };
  push(root);
  while (stack.length > 0) {
    const top = stack[stack.length - 1] as Frame;
    if (top.i < top.children.length) {
      const child = top.children[top.i++];
      if (child === null || typeof child !== 'object') continue;
      const known = height.get(child);
      if (known !== undefined) {
        // A memoised subtree still has to fit below the current path.
        if (stack.length + known > MAX_NESTING) throw new MalformedBody();
        top.best = Math.max(top.best, known);
      } else push(child);
    } else {
      stack.pop();
      onPath.delete(top.node);
      const h = top.best + 1;
      height.set(top.node, h);
      const parent = stack[stack.length - 1];
      if (parent !== undefined) parent.best = Math.max(parent.best, h);
    }
  }
}
