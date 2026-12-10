import { describe, expect, it } from 'vitest';

import { formatClock, formatCount, formatDuration, formatExact, formatPercent, formatUsd, shortHash } from './format';

describe('format', () => {
  it('prints dollars from millionths', () => {
    expect(formatUsd(412_000)).toBe('$0.41');
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(1_234_560_000)).toBe('$1,234.56');
  });

  it('prints counts in full under 10,000 and compact above', () => {
    expect(formatCount(0)).toBe('0');
    expect(formatCount(1284)).toBe('1,284');
    expect(formatCount(12_940)).toBe('12.9K');
    expect(formatCount(182_340)).toBe('182K');
    expect(formatCount(4_200_000)).toBe('4.2M');
    expect(formatCount(3_000_000_000)).toBe('3B');
  });

  it('prints a clock and a duration', () => {
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(61_500)).toBe('1:01');
    expect(formatClock(-5)).toBe('0:00');
    expect(formatDuration(840)).toBe('840 ms');
    expect(formatDuration(18_422)).toBe('18.4 s');
    expect(formatDuration(301_000)).toBe('5 min 1 s');
    expect(formatDuration(120_000)).toBe('2 min');
  });

  it('shortens hashes and keeps the b3 prefix', () => {
    expect(shortHash('b3:9f2c1a77aabbccdd')).toBe('b3:9f2c1a77aa');
    expect(shortHash('4462b3cba214c1d5b6ecffe2', 7)).toBe('4462b3c');
    expect(shortHash('abc')).toBe('abc');
    expect(shortHash(null)).toBe('');
  });

  it('prints percentages', () => {
    expect(formatPercent(0.5)).toBe('50%');
    expect(formatPercent(0.034)).toBe('3.4%');
    expect(formatPercent(0)).toBe('0%');
    expect(formatPercent(1)).toBe('100%');
  });
});

describe('formatExact', () => {
  it('keeps every digit and groups thousands', () => {
    expect(formatExact(1025356)).toBe('1,025,356');
    expect(formatExact(110)).toBe('110');
  });
});
