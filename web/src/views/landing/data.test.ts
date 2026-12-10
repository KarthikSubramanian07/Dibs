import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { frontierJson } from '../../../scripts/sync-results';
import { allCapacityRows, benchHeadline, capacityRows, fleetRows, headcount, heldOutHeadline, tlaHeadline, windowCapacity } from './data';

const csv = readFileSync(new URL('../../../../model/data/frontier_headcount.csv', import.meta.url), 'utf8');

describe('the published headcount numbers', () => {
  const git = headcount(frontierJson(csv));

  it('match the published table for Git with Claude Opus 5.5', () => {
    expect(git).not.toBeNull();
    expect(git?.model).toBe('Claude Opus 5.5');
    expect(git?.solo).toEqual({ agents: 1, speedup: 1.269058, cost: 5.25 });
    expect(git?.largest).toEqual({ agents: 32, speedup: 1.287441, cost: 202.75 });
    expect(git?.points.map((p) => p.agents)).toEqual([1, 8, 16, 32]);
    expect(git?.speedupGain).toBeCloseTo(0.0145, 4);
    expect(git?.costRatio).toBeCloseTo(38.62, 2);
    expect(git?.source.date).toBe('2026-11-19');
  });

  it('are null when the file or the task is missing, never a stand-in', () => {
    expect(headcount(null)).toBeNull();
    expect(headcount({ rows: [] })).toBeNull();
    expect(headcount(frontierJson(csv), 'no-such-task')).toBeNull();
  });
});

const capacity = {
  repositories: [
    {
      repo: 'git',
      changes: 15885,
      synthetic: false,
      grains: {
        file: { headline: { q: 0.09, capacity: { '50%': { agents: 4 }, '10%': { agents: 2 } } } },
        function: {
          headline: { q: 0.067, capacity: { '50%': { agents: 4 }, '10%': { agents: 2 } } },
          measured_windows: { capacity: { '50%': { at_least: 6, below: 8 } } },
        },
      },
    },
  ],
};

const fleet = {
  repos: [
    { repo: 'git/git', git: { records: 900 }, collisions: { file: { '2': { p: 0.1 }, '4': { p: 0.4 }, '8': { p: 0.7 } } } },
    { repo: 'redis/redis', git: { records: 300 }, collisions: { function: { '2': { p: 0.05 }, '4': { p: 0.2 }, '8': { p: 0.45 }, '16': { p: 0.8 } } } },
    { repo: 'tiny/repo', status: 'dropped' },
  ],
};

describe('agent capacity', () => {
  it('reads the derived capacity per grain, with the measured windows next to it', () => {
    const rows = capacityRows(capacity);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ repo: 'git', grain: 'function', at50: 4, at10: 2, windows50: { atLeast: 6, below: 8 }, basis: 'derived' });
  });

  it('reads the largest measured team size below the threshold from a curve', () => {
    expect(windowCapacity({ '2': { p: 0.1 }, '4': { p: 0.4 }, '8': { p: 0.7 } })).toEqual({ atLeast: 4, below: 8 });
    expect(windowCapacity({ '2': { p: 0.6 } })).toBeNull();
    expect(windowCapacity({ '2': { p: 0.1 }, '16': { p: 0.2 } })).toEqual({ atLeast: 16, below: null });
  });

  it('takes fleet rows only for repositories the capacity model does not cover', () => {
    expect(fleetRows(fleet)).toHaveLength(2);
    const rows = allCapacityRows(capacity, fleet);
    expect(rows.map((row) => `${row.repo}:${row.grain}`)).toEqual(['git:file', 'git:function', 'redis/redis:function']);
    expect(rows[2]).toMatchObject({ basis: 'measured windows', windows50: { atLeast: 8, below: 16 }, at50: null, changes: 300 });
  });

  it('is empty when neither file exists', () => {
    expect(allCapacityRows(null, null)).toEqual([]);
  });
});

describe('the results strip', () => {
  it('counts TLC configurations that came out as expected', () => {
    expect(tlaHeadline({ configurations: [{ as_expected: true }, { as_expected: false }] })).toEqual({ expected: 1, total: 2 });
    expect(tlaHeadline({})).toBeNull();
  });

  it('reads the held-out errors of each law', () => {
    expect(heldOutHeadline({ held_out_N32: { collision: { median_abs_pct: 4.07 }, amdahl: { median_abs_pct: 4.04 } } })).toEqual([
      { law: 'Collision law', medianPct: 4.07 },
      { law: 'Amdahl', medianPct: 4.04 },
    ]);
  });

  it('counts benchmark runs that passed their public check', () => {
    expect(benchHeadline([{ image_check: { public_check_passed: true } }, { score: { status: 'invalid run' } }])).toEqual({ passed: 1, total: 2 });
    expect(benchHeadline([])).toBeNull();
  });
});
