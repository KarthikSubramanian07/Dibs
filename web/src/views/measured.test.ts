import { describe, expect, it } from 'vitest';

import { facts, firstTable, isSynthetic, tlcOutcome } from './Measured';

describe('measured fact sheets', () => {
  it('reads scalar fields one level deep and skips notes and provenance', () => {
    const rows = facts({ label: 'skip me', repo: 'git', counts: { merges: 1200, clean: 0.5 }, provenance: { kind: 'recorded' }, list: [1, 2] });
    expect(rows).toEqual([
      ['repo', 'git'],
      ['counts.merges', '1,200'],
      ['counts.clean', '0.5'],
    ]);
  });

  it('finds the first list of records and its scalar columns', () => {
    const table = firstTable({ runs: [{ name: 'Dibs', ok: true, states: 10, nested: { a: 1 } }, { name: 'Broken', ok: false }] });
    expect(table?.name).toBe('runs');
    expect(table?.columns).toEqual(['name', 'ok', 'states']);
    expect(firstTable({ counts: { a: 1 } })).toBeNull();
    expect(firstTable({ inner: { rows: [{ x: 1 }] } })?.name).toBe('inner.rows');
  });

  it('recognizes a file that says it is synthetic', () => {
    expect(isSynthetic({ synthetic: true })).toBe(true);
    expect(isSynthetic({ provenance: { kind: 'synthetic' } })).toBe(true);
    expect(isSynthetic({ provenance: { kind: 'recorded' } })).toBe(false);
    expect(isSynthetic([1])).toBe(false);
  });
});

describe('tlcOutcome', () => {
  it('reads what TLC must show or found in words', () => {
    expect(tlcOutcome('ok')).toBe('passes');
    expect(tlcOutcome('invariant:Exclusive')).toBe('breaks Exclusive');
    expect(tlcOutcome('property:Live')).toBe('breaks Live');
  });
});
