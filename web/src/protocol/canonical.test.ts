import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { CanonicalError, type Json, canonicalString, canonicalize, compareCodePoints, receiptHashInput } from './canonical';

describe('canonicalize', () => {
  it('sorts keys at every level and writes no whitespace', () => {
    expect(canonicalize({ b: 1, a: { d: [true, null], c: 'x' } })).toBe('{"a":{"c":"x","d":[true,null]},"b":1}');
  });

  it('uses the shortest escapes and leaves everything else alone', () => {
    expect(canonicalString('a"b\\c\n\r\t\b\f')).toBe('"a\\"b\\\\c\\n\\r\\t\\b\\f"');
    expect(canonicalString('\u0001\u001f')).toBe('"\\u0001\\u001f"');
    expect(canonicalString('<tag> & café 日本 /')).toBe('"<tag> & café 日本 /"');
    expect(canonicalString('\u007f')).toBe('"\u007f"');
  });

  it('orders keys by code point, not by UTF-16 unit', () => {
    // U+FF5E sorts after U+1F600 in UTF-16 order and before it by code point.
    const high = '\u{1F600}';
    const bmp = '～';
    expect(compareCodePoints(bmp, high)).toBeLessThan(0);
    expect(canonicalize({ [high]: 1, [bmp]: 2 })).toBe(`{"${bmp}":2,"${high}":1}`);
    expect(compareCodePoints('a', 'ab')).toBeLessThan(0);
  });

  it('refuses floats and unsafe integers', () => {
    expect(() => canonicalize(1.5)).toThrow(CanonicalError);
    expect(() => canonicalize(2 ** 60)).toThrow(CanonicalError);
    expect(() => canonicalize(Number.NaN)).toThrow(CanonicalError);
  });

  it('drops hash and sig from the hash input and nothing else', () => {
    expect(receiptHashInput({ v: 1, hash: 'b3:aa', sig: 'zz', agent: 'agent-1' })).toBe('{"agent":"agent-1","v":1}');
  });

  it('is independent of the order keys were inserted in', () => {
    const jsonArb: fc.Arbitrary<Json> = fc.letrec<{ value: Json }>((tie) => ({
      value: fc.oneof(
        { depthSize: 'small' },
        fc.constant(null),
        fc.boolean(),
        fc.integer(),
        fc.string(),
        fc.array(tie('value'), { maxLength: 4 }),
        fc.dictionary(fc.string(), tie('value'), { maxKeys: 4 }),
      ),
    })).value;
    const shuffle = (value: Json): Json => {
      if (Array.isArray(value)) return value.map(shuffle);
      if (value !== null && typeof value === 'object') {
        return Object.fromEntries(
          Object.entries(value)
            .reverse()
            .map(([key, child]) => [key, shuffle(child)]),
        );
      }
      return value;
    };
    fc.assert(
      fc.property(jsonArb, (value) => {
        const text = canonicalize(value);
        expect(canonicalize(shuffle(value))).toBe(text);
        // Canonical output is valid JSON that reads back to the same value.
        expect(canonicalize(JSON.parse(text) as Json)).toBe(text);
      }),
    );
  });
});

// The shared vectors pin the receipt format for every implementation in the
// repository. This one must agree with them byte for byte. The vectors live
// outside this package, so the tests skip, visibly, when the file is absent.
const vectorsPath = fileURLToPath(new URL('../../../spec/vectors/receipts.json', import.meta.url));

interface Vectors {
  receipts: Array<{ name: string; receipt: { [key: string]: Json }; canonical: string; hash: string }>;
  canonical: Array<{ name: string; input: string; canonical: string; hash: string }>;
}

describe.skipIf(!existsSync(vectorsPath))('shared receipt vectors', () => {
  const load = (): Vectors => JSON.parse(readFileSync(vectorsPath, 'utf8')) as Vectors;
  const b3 = (text: string): string => `b3:${bytesToHex(blake3(new TextEncoder().encode(text)))}`;

  it('writes every receipt in the canonical form the vectors expect, and hashes it to the same value', () => {
    const { receipts } = load();
    expect(receipts.length).toBeGreaterThan(0);
    for (const entry of receipts) {
      const text = receiptHashInput(entry.receipt);
      expect(text, entry.name).toBe(entry.canonical);
      expect(b3(text), entry.name).toBe(entry.hash);
      expect(entry.receipt['hash'], entry.name).toBe(entry.hash);
    }
  });

  it('canonicalizes the standalone cases: key order, nesting, whitespace and escapes', () => {
    const { canonical } = load();
    expect(canonical.length).toBeGreaterThan(0);
    for (const entry of canonical) {
      const text = canonicalize(JSON.parse(entry.input) as Json);
      expect(text, entry.name).toBe(entry.canonical);
      expect(b3(text), entry.name).toBe(entry.hash);
    }
  });
});
