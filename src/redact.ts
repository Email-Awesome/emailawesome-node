/**
 * Email token rule: one deliberately aggressive,
 * hand-written single-pass scanner. No RegExp ever touches untrusted text, so there is no backtracking.
 */

/**
 * Test hook for the linear-time guarantee: incremented once per character (or token) visited in
 * every pass, including the secret-replacement pass. Not part of the public API.
 */
export const redactOps: { count: number; enabled: boolean } = { count: 0, enabled: false };

/** Counts work only when a test enabled the hook; production paths do no counting. */
const tick = (n: number): void => {
  if (redactOps.enabled) redactOps.count += n;
};

const MIN_SECRET_CHARS = 4;
const MAX_LOOK_BACK = 16;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;

function hexValue(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  return -1;
}

/** Reads `\uXXXX` at `i`; returns the code unit or -1. */
function readEscape(s: string, i: number): number {
  if (i + 6 > s.length || s.charCodeAt(i) !== BACKSLASH || s.charCodeAt(i + 1) !== 0x75) return -1;
  let v = 0;
  for (let k = 2; k < 6; k++) {
    const h = hexValue(s.charCodeAt(i + k));
    if (h < 0) return -1;
    v = v * 16 + h;
  }
  return v;
}

/** Single-pass `\uXXXX` decoding; surrogate pairs combine, lone surrogate escapes stay literal. */
function decodeEscapes(s: string): string {
  if (s.indexOf('\\u') < 0) {
    tick(s.length);
    return s;
  }
  const parts: string[] = [];
  let last = 0;
  let i = 0;
  while (i < s.length) {
    tick(1);
    if (s.charCodeAt(i) === BACKSLASH) {
      const v = readEscape(s, i);
      if (v >= 0) {
        if (v >= 0xd800 && v <= 0xdbff) {
          const lo = readEscape(s, i + 6);
          if (lo >= 0xdc00 && lo <= 0xdfff) {
            parts.push(s.slice(last, i), String.fromCharCode(v, lo));
            i += 12;
            last = i;
            continue;
          }
        } else if (v < 0xdc00 || v > 0xdfff) {
          parts.push(s.slice(last, i), String.fromCharCode(v));
          i += 6;
          last = i;
          continue;
        }
      }
    }
    i++;
  }
  parts.push(s.slice(last));
  return parts.join('');
}

export function isSeparator(c: number): boolean {
  return (
    (c >= 0x09 && c <= 0x0d) ||
    c === 0x20 ||
    c === 0x85 ||
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000
  );
}

function isLeadKeep(c: number): boolean {
  // ( [ { < '
  return c === 0x28 || c === 0x5b || c === 0x7b || c === 0x3c || c === 0x27;
}

function isTrailKeep(c: number): boolean {
  // . , ; : ! ? ) ] } > '
  return (
    c === 0x2e ||
    c === 0x2c ||
    c === 0x3b ||
    c === 0x3a ||
    c === 0x21 ||
    c === 0x3f ||
    c === 0x29 ||
    c === 0x5d ||
    c === 0x7d ||
    c === 0x3e ||
    c === 0x27
  );
}

/** Scans [start,end): `email` is true when the token contains an at-sign form, `quoted` when it has a quoted local part. */
function isEmailToken(s: string, start: number, end: number): { email: boolean; quoted: boolean } {
  tick(end - start);
  let email = false;
  let quoted = false;
  let sawQuote = false;
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x40 || c === 0xff20 || c === 0xfe6b) {
      email = true;
    } else if (
      c === 0x25 &&
      s.charCodeAt(i + 1) === 0x34 &&
      s.charCodeAt(i + 2) === 0x30 &&
      i + 2 < end
    ) {
      email = true;
    }
    if (c === QUOTE && !sawQuote) {
      sawQuote = true;
      if (i + 1 < end && s.charCodeAt(i + 1) === 0x40) quoted = true;
    }
  }
  return { email, quoted };
}

function redactEmails(s: string): string {
  // Tokenise: non-separator runs as [start,end) pairs.
  const starts: number[] = [];
  const ends: number[] = [];
  let tokenStart = -1;
  for (let i = 0; i < s.length; i++) {
    tick(1);
    if (isSeparator(s.charCodeAt(i))) {
      if (tokenStart >= 0) {
        starts.push(tokenStart);
        ends.push(i);
        tokenStart = -1;
      }
    } else if (tokenStart < 0) {
      tokenStart = i;
    }
  }
  if (tokenStart >= 0) {
    starts.push(tokenStart);
    ends.push(s.length);
  }

  const spanStarts: number[] = [];
  const spanEnds: number[] = [];
  for (let t = 0; t < starts.length; t++) {
    const { email, quoted } = isEmailToken(s, starts[t]!, ends[t]!);
    if (!email) continue;
    let spanStart = starts[t]!;
    if (quoted) {
      for (let back = 1; back <= MAX_LOOK_BACK && t - back >= 0; back++) {
        tick(1);
        if (s.charCodeAt(starts[t - back]!) === QUOTE) {
          spanStart = starts[t - back]!;
          break;
        }
      }
    }
    let spanEnd = ends[t]!;
    while (spanEnds.length > 0 && spanEnds[spanEnds.length - 1]! >= spanStart) {
      spanStart = Math.min(spanStart, spanStarts.pop()!);
      spanEnd = Math.max(spanEnd, spanEnds.pop()!);
    }
    spanStarts.push(spanStart);
    spanEnds.push(spanEnd);
  }
  if (spanStarts.length === 0) return s;

  const out: string[] = [];
  let last = 0;
  for (let k = 0; k < spanStarts.length; k++) {
    let a = spanStarts[k]!;
    let b = spanEnds[k]!;
    while (a < b && isLeadKeep(s.charCodeAt(a))) a++;
    while (b > a && isTrailKeep(s.charCodeAt(b - 1))) b--;
    out.push(s.slice(last, a), '[EMAIL]');
    last = b;
  }
  out.push(s.slice(last));
  return out.join('');
}

/** Lower-cases per code point, keeping a code point unchanged if folding would change its UTF-16 length (indices stay aligned). */
function fold(s: string): string {
  let out = '';
  for (const ch of s) {
    const lower = ch.toLowerCase();
    out += lower.length === ch.length ? lower : ch;
  }
  return out;
}

const codePointCount = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    n++;
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
  }
  return n;
};

/**
 * Each secret as given, as decoded + NFC (step 1) and in JSON string escaping without quotes then decoded + NFC
 * (step 1). Forms of 4+ code points only, case-folded (matching is case-insensitive), longest first, deduplicated.
 */
function prepareSecrets(secrets: readonly string[]): string[] {
  const forms = new Set<string>();
  for (const secret of secrets) {
    for (const form of [
      secret,
      decodeAndNormalize(secret),
      decodeAndNormalize(JSON.stringify(secret).slice(1, -1)),
    ]) {
      if (codePointCount(form) >= MIN_SECRET_CHARS) forms.add(fold(form));
    }
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

interface Segment {
  text: string;
  /** An inserted placeholder: never matched. */
  fixed: boolean;
}

const PLACEHOLDERS = ['[EMAIL]', '[REDACTED]'];

function splitPlaceholders(text: string): Segment[] {
  tick(text.length);
  const segments: Segment[] = [];
  let last = 0;
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x5b) {
      const ph = PLACEHOLDERS.find((p) => text.startsWith(p, i));
      if (ph !== undefined) {
        if (i > last) segments.push({ text: text.slice(last, i), fixed: false });
        segments.push({ text: ph, fixed: true });
        i += ph.length;
        last = i;
        continue;
      }
    }
    i++;
  }
  if (last < text.length) segments.push({ text: text.slice(last), fixed: false });
  return segments;
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  const out: string[] = [];
  for (const seg of splitPlaceholders(text)) {
    if (seg.fixed) {
      out.push(seg.text);
      continue;
    }
    // Fold the segment once; every form is searched in it. All match spans (overlapping ones included) are
    // merged: spans overlapping by at least one character become one, touching spans stay separate.
    const folded = secrets.length === 0 ? '' : fold(seg.text);
    const spans: Array<[number, number]> = [];
    for (const needle of secrets) {
      // Each form costs a scan of the folded segment plus its span bookkeeping.
      tick(2 * seg.text.length);
      let at = folded.indexOf(needle);
      while (at >= 0) {
        spans.push([at, at + needle.length]);
        tick(1);
        at = folded.indexOf(needle, at + 1);
      }
    }
    if (spans.length === 0) {
      out.push(seg.text);
      continue;
    }
    spans.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
    let last = 0;
    let curStart = spans[0]![0];
    let curEnd = spans[0]![1];
    const flush = (): void => {
      out.push(seg.text.slice(last, curStart), '[REDACTED]');
      last = curEnd;
    };
    for (let k = 1; k < spans.length; k++) {
      const [a, b] = spans[k]!;
      if (a < curEnd) {
        if (b > curEnd) curEnd = b;
      } else {
        flush();
        curStart = a;
        curEnd = b;
      }
    }
    flush();
    out.push(seg.text.slice(last));
  }
  return out.join('');
}

function redactWith(text: string, secrets: readonly string[]): string {
  return redactSecrets(redactEmails(decodeAndNormalize(text)), secrets);
}

function decodeAndNormalize(text: string): string {
  const decoded = decodeEscapes(text);
  tick(decoded.length);
  return decoded.normalize('NFC');
}

/** Plain-text entry: decode escapes, NFC, email tokens, then secrets (longest first) as `[REDACTED]`. */
export function redactText(text: string, secrets: readonly string[] = []): string {
  return redactWith(text, prepareSecrets(secrets));
}

/** Iterative (explicit stack) so depth is bounded by memory only; never truncates. */
function deepWith(value: unknown, secrets: readonly string[]): unknown {
  const isContainer = (v: unknown): v is object => v !== null && typeof v === 'object';
  const make = (v: object): object => (Array.isArray(v) ? [] : {});
  if (!isContainer(value)) return typeof value === 'string' ? redactWith(value, secrets) : value;
  const root = make(value);
  const stack: Array<{ src: object; dst: object }> = [{ src: value, dst: root }];
  while (stack.length > 0) {
    const { src, dst } = stack.pop()!;
    if (Array.isArray(src)) {
      const out = dst as unknown[];
      for (const item of src) {
        if (isContainer(item)) {
          const child = make(item);
          out.push(child);
          stack.push({ src: item, dst: child });
        } else out.push(typeof item === 'string' ? redactWith(item, secrets) : item);
      }
    } else {
      for (const [k, v] of Object.entries(src)) {
        const key = redactWith(k, secrets);
        let child: unknown = v;
        if (isContainer(v)) {
          child = make(v);
          stack.push({ src: v, dst: child as object });
        } else if (typeof v === 'string') child = redactWith(v, secrets);
        Object.defineProperty(dst, key, {
          value: child,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  }
  return root;
}

/** Decoded-JSON entry: every string value and key is redacted into a new structure; later colliding key wins. */
export function redactJson(value: unknown, secrets: readonly string[] = []): unknown {
  return deepWith(value, prepareSecrets(secrets));
}

export { prepareSecrets as _prepareSecrets, redactWith as _redactWith, deepWith as _deepWith };
