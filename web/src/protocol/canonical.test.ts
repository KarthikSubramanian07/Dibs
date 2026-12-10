import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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

// The shared vectors are written by another part of the repository. When the
// file is present this implementation must agree with it; when it is not, the
// test says so instead of passing silently.
const vectorsPath = fileURLToPath(new URL('../../../spec/vectors/receipts.json', import.meta.url));

describe.skipIf(!existsSync(vectorsPath))('shared receipt vectors', () => {
  it('produces the canonical form the vectors expect', () => {
    const doc: unknown = JSON.parse(readFileSync(vectorsPath, 'utf8'));
    const cases = collectCases(doc);
    expect(cases.length).toBeGreaterThan(0);
    for (const { receipt, canonical } of cases) {
      expect(receiptHashInput(receipt)).toBe(canonical);
    }
  });
});

/** Finds every object that pairs a receipt with its expected canonical text, whatever the file's outer layout. */
function collectCases(node: unknown): Array<{ receipt: { [key: string]: Json }; canonical: string }> {
  const found: Array<{ receipt: { [key: string]: Json }; canonical: string }> = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      const receipt = record['receipt'];
      const canonical = record['canonical'] ?? record['canonical_form'] ?? record['hash_input'];
      if (receipt !== null && typeof receipt === 'object' && !Array.isArray(receipt) && typeof canonical === 'string') {
        found.push({ receipt: receipt as { [key: string]: Json }, canonical });
      }
      Object.values(record).forEach(visit);
    }
  };
  visit(node);
  return found;
}
