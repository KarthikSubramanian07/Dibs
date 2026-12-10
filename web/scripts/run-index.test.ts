import { describe, expect, it } from 'vitest';

import type { RunSummary } from '../src/data/schema.ts';
import { mergeIndex, summaryOf } from './run-index.ts';

const run = (id: string, kind: 'synthetic' | 'recorded', title = id): RunSummary => ({
  id,
  title,
  arm: 'dibs',
  agents: 1,
  events: 1,
  duration_ms: 0,
  provenance: { kind, source: 's', commit: 'c', date: '2026-12-10', command: 'x' },
});

describe('the run index', () => {
  it('keeps the runs another script wrote and replaces only its own', () => {
    const index = { runs: [run('sim-dibs', 'synthetic'), run('house', 'recorded', 'old')], pairs: [] };
    const next = mergeIndex(index, [run('house', 'recorded', 'new')]);
    expect(next.runs.map((item) => `${item.id}:${item.title}`)).toEqual(['house:new', 'sim-dibs:sim-dibs']);
  });

  it('lists recorded runs before simulated ones', () => {
    const next = mergeIndex({ runs: [run('sim-dibs', 'synthetic'), run('sim-plain', 'synthetic')], pairs: [] }, [run('house', 'recorded')]);
    expect(next.runs.map((item) => item.id)).toEqual(['house', 'sim-dibs', 'sim-plain']);
  });

  it('replaces a pair with the same id and keeps the others', () => {
    const pair = { id: 'p', title: 'new', plain: 'a', dibs: 'b' };
    const next = mergeIndex({ runs: [], pairs: [{ ...pair, title: 'old' }, { ...pair, id: 'q' }] }, [], [pair]);
    expect(next.pairs.map((item) => `${item.id}:${item.title}`)).toEqual(['q:new', 'p:new']);
  });

  it('measures a run from its first and last event', () => {
    const lines = ['{"ts":"2026-12-10T00:00:00Z"}', '{"ts":"2026-12-10T00:00:05.5Z"}'];
    expect(summaryOf(run('house', 'recorded'), lines)).toMatchObject({ events: 2, duration_ms: 5500 });
  });
});
