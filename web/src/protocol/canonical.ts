/**
 * Canonical form of a receipt, PROTOCOL section 7.
 *
 * The browser does not use this to verify receipts. Verification is the job
 * of the Rust verifier compiled to WebAssembly, so that the check a visitor
 * runs is the same code the command line runs. This TypeScript version exists
 * for two reasons: the run simulator has to sign the synthetic receipts it
 * writes, and the Receipts view shows the exact bytes that get hashed.
 *
 * This file has no imports on purpose, so Node can load it directly from the
 * simulator script.
 */

/** Any JSON value. Numbers must be integers; a receipt has no floats. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Thrown when a value cannot be written in canonical form. */
export class CanonicalError extends Error {}

const SHORT_ESCAPES: Record<number, string> = {
  0x22: '\\"',
  0x5c: '\\\\',
  0x08: '\\b',
  0x09: '\\t',
  0x0a: '\\n',
  0x0c: '\\f',
  0x0d: '\\r',
};

/** A JSON string with the shortest escapes: only quote, backslash and control characters are escaped. */
export function canonicalString(text: string): string {
  let out = '"';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const short = SHORT_ESCAPES[code];
    if (short !== undefined) out += short;
    else if (code < 0x20) out += `\\u00${code.toString(16).padStart(2, '0')}`;
    else out += text[i];
  }
  return `${out}"`;
}

/** Compares strings by Unicode code point, which differs from UTF-16 order for characters above U+FFFF. */
export function compareCodePoints(a: string, b: string): number {
  const left = Array.from(a);
  const right = Array.from(b);
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = ((left[i] as string).codePointAt(0) ?? 0) - ((right[i] as string).codePointAt(0) ?? 0);
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}

/**
 * Writes a JSON value in canonical form: keys sorted by code point at every
 * level, no whitespace, integers only.
 */
export function canonicalize(value: Json): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new CanonicalError(`not an integer: ${value}`);
    return String(value);
  }
  if (typeof value === 'string') return canonicalString(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const keys = Object.keys(value).sort(compareCodePoints);
  return `{${keys.map((key) => `${canonicalString(key)}:${canonicalize(value[key] as Json)}`).join(',')}}`;
}

/** The exact text that is hashed for a receipt: its canonical form without `hash` and `sig`. */
export function receiptHashInput(receipt: { [key: string]: Json }): string {
  const body: { [key: string]: Json } = {};
  for (const [key, value] of Object.entries(receipt)) {
    if (key !== 'hash' && key !== 'sig') body[key] = value;
  }
  return canonicalize(body);
}
