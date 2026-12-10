import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { CollideCell, ConflictsDigest, ConflictsPool, FleetDigest, RepoDigest } from '../../data/replay';
import { frontierJson } from '../../../scripts/sync-results';
import {
  BILL,
  benchHeadline,
  capacityRow,
  collideTable,
  conflictFacts,
  engineRow,
  headcount,
  headcountRows,
  heldOutHeadline,
  rankRows,
  shareRows,
  shortName,
  scaleFacts,
  tlaHeadline,
  tlaStates,
  percentOne,
} from './data';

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

  it('are the figures the headline prints', () => {
    expect(BILL.solo.speedup).toBe(`${git?.solo.speedup.toFixed(3)}x`);
    expect(BILL.team.speedup).toBe(`${git?.largest.speedup.toFixed(3)}x`);
    expect(BILL.solo.cost).toBe(`$${git?.solo.cost.toFixed(2)}`);
    expect(BILL.team.cost).toBe(`$${git?.largest.cost.toFixed(2)}`);
    expect(BILL.team.agents).toBe(git?.largest.agents);
    expect(BILL.model).toBe(git?.model);
    expect(BILL.source).toEqual(git?.source);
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
        file: { headline: { q: 0.09, capacity: { '50%': { agents: 4, range: [4, 4] }, '10%': { agents: 2 } } } },
        function: { headline: { q: 0.067, capacity: { '50%': { agents: 4, range: [4, 5] }, '10%': { agents: 2 } } } },
      },
    },
    { repo: 'toy', synthetic: true, grains: { file: { headline: { capacity: { '50%': { agents: 9 }, '10%': { agents: 3 } } } } } },
  ],
};

const fleet = {
  repositories: [
    {
      repo: 'git/git',
      mainline_merges_extracted: 15888,
      merges_in_history: 21544,
      whole_history: true,
      sample_note: null,
      span: ['2005-04-18T19:12:00Z', '2026-12-10T01:45:11Z'],
      run_url: 'https://example.test/run',
      file: { headcount_50: 4, headcount_10: 2, headcount_50_range: [4, 4], pair_overlap: 0.092 },
      function: { headcount_50: 4, headcount_10: 2, headcount_50_range: [4, 5], pair_overlap: 0.067 },
    },
    {
      repo: 'kubernetes/kubernetes',
      mainline_merges_extracted: 58856,
      mainline_topics_in_curves: 43851,
      merges_in_history: 59098,
      whole_history: false,
      sample_note: 'Sample: the oldest 43,851 mainline merges. Not the full history.',
      file: { headcount_50: 7, headcount_10: 3 },
      function: { headcount_50: 8, headcount_10: 3 },
    },
    {
      repo: 'sqlite/sqlite',
      mainline_merges_extracted: 1320,
      file: { headcount_50: 1, headcount_10: 1 },
      function: { headcount_50: 1, headcount_10: 1 },
    },
    {
      repo: 'numpy/numpy',
      mainline_merges_extracted: 10011,
      file: { headcount_50: 4, headcount_10: 2 },
      function: { headcount_50: 5, headcount_10: 2 },
    },
    { repo: 'broken/repo' },
  ],
};

describe('how often changes in flight share a unit', () => {
  it('reads one row per replayed repository and skips rows without a headcount', () => {
    const rows = headcountRows(fleet);
    expect(rows.map((row) => row.repo)).toEqual(['git/git', 'kubernetes/kubernetes', 'sqlite/sqlite', 'numpy/numpy']);
    expect(rows[0]).toMatchObject({
      merges: 15888,
      mergesInHistory: 21544,
      wholeHistory: true,
      basis: 'fleet',
      function: { at50: 4, at10: 2, range50: [4, 5], range10: null, q: 0.067 },
    });
  });

  it('falls back to the Git entry of the capacity model, never to a simulated one', () => {
    expect(capacityRow(capacity)).toMatchObject({ repo: 'git', merges: 15885, basis: 'capacity', file: { at50: 4, range50: [4, 4] } });
    expect(capacityRow(capacity, 'toy')).toBeNull();
    expect(shareRows(null, capacity).map((row) => row.basis)).toEqual(['capacity']);
    expect(shareRows(fleet, capacity)).toHaveLength(4);
    expect(shareRows(null, null)).toEqual([]);
  });

  it('ranks by agents at one in two by function, then by the size of the history, and filters by name', () => {
    const rows = headcountRows(fleet);
    expect(rankRows(rows).map((row) => shortName(row.repo))).toEqual(['kubernetes', 'numpy', 'git', 'sqlite']);
    expect(rankRows(rows, '', 'file').map((row) => shortName(row.repo))).toEqual(['kubernetes', 'git', 'numpy', 'sqlite']);
    expect(rankRows(rows, '', 'merges')[0]?.repo).toBe('kubernetes/kubernetes');
    expect(rows[1]).toMatchObject({ merges: 43851, mergesInHistory: 59098, wholeHistory: false });
    expect(rankRows(rows, '', 'repo')[0]?.repo).toBe('git/git');
    expect(rankRows(rows, '  NUM ').map((row) => row.repo)).toEqual(['numpy/numpy']);
    expect(rankRows(rows, 'nothing')).toEqual([]);
  });
});

describe('the merge engines', () => {
  it('reads clean merges as shares of the files Git could not merge, with dibs as it is', () => {
    const row = engineRow(
      'git',
      { files: 3211, clean: { dibs: 218, mergiraf: 1016, weave: 399, git: 0 }, matched: { dibs: 172, mergiraf: 813, weave: 275 } },
      { files: 1662, both_sides: 1492 },
    );
    expect(row?.engines.map((e) => e.engine)).toEqual(['mergiraf', 'weave', 'dibs']);
    expect(row?.engines.map((e) => (e.share * 100).toFixed(1))).toEqual(['31.6', '12.4', '6.8']);
    expect(((row?.sameFunction?.share ?? 0) * 100).toFixed(1)).toBe('89.8');
  });

  it('is null without counts', () => {
    expect(engineRow('x', null)).toBeNull();
    expect(engineRow('x', { files: 0, clean: {}, matched: {} })).toBeNull();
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

describe('the scale numbers', () => {
  const fleet = { totals: { listed: 239, replayed: 110, counted_only: 1, dropped: 127, failed: 1, merges: 1025356 } } as unknown as FleetDigest;
  const tla = {
    configurations: [
      { configuration: 'Dibs', distinct_states: 955818, result: 'ok', as_expected: true },
      { configuration: 'NoGate', distinct_states: 10, result: 'violation', as_expected: true },
    ],
  };
  const repo = { commit: 'abc1234', tests_total: 727, lines_total: 68078, rules: { tests: 'rule', lines: 'rule' } } as unknown as RepoDigest;

  it('copies each number from its file, in order', () => {
    const facts = scaleFacts(fleet, tla, repo);
    expect(facts.map((fact) => [fact.key, fact.value])).toEqual([
      ['merges', 1025356],
      ['codebases', 110],
      ['states', 955818],
      ['tests', 727],
      ['lines', 68078],
    ]);
    expect(facts.find((fact) => fact.key === 'states')?.note).toContain('2 configurations');
    expect(facts.find((fact) => fact.key === 'tests')?.file).toBe('the repository at abc1234');
    expect(facts.find((fact) => fact.key === 'codebases')).toMatchObject({ label: 'codebases', detail: 'histories extracted' });
  });

  it('counts codebases with every merge replayed from the conflicts file, and says the rest were extracted', () => {
    const every = { repos: 104, merges_replayed: 1, real_conflicts_parsed: 1, real_conflicts_same_entity: 1, share_lo: null, share_hi: null, same_entity_overlaps: 0, same_entity_overlaps_git_clean: 0 };
    const conflicts = { kind: 'derived', schema: 'dibs-web/conflicts-digest/v1', every_merge: every, with_samples: null, repos_every_merge: 104, repos_sampled: 8, from: { file: 'f', sha256: 'a', bytes: 1 } } as const;
    const facts = scaleFacts(fleet, tla, repo, conflicts);
    expect(facts.find((fact) => fact.key === 'codebases')).toMatchObject({ value: 104, label: 'codebases replayed', detail: 'every merge, through Git and dibs', file: 'results/replay/fleet/conflicts.json' });
    expect(facts.find((fact) => fact.key === 'merges')?.detail).toBe('extracted from 110 open source codebases');
  });

  it('leaves out what has no file, and a model check that did not come out as it must', () => {
    expect(scaleFacts(null, null, null)).toEqual([]);
    expect(tlaStates({ configurations: [{ configuration: 'Dibs', distinct_states: 5, result: 'ok', as_expected: false }] })).toBeNull();
    expect(scaleFacts(null, tla, null).map((fact) => fact.key)).toEqual(['states']);
  });
});

describe('the share of real conflicts inside one function', () => {
  const pool = (repos: number, parsed: number, same: number, overlaps = 100, clean = 70): ConflictsPool => ({
    repos,
    merges_replayed: 1,
    real_conflicts_parsed: parsed,
    real_conflicts_same_entity: same,
    share_lo: null,
    share_hi: null,
    same_entity_overlaps: overlaps,
    same_entity_overlaps_git_clean: clean,
  });
  const from = { file: 'results/replay/fleet/conflicts.json', sha256: 'a'.repeat(64), bytes: 1 };
  const digest = (every: ConflictsPool | null, withSamples: ConflictsPool | null): ConflictsDigest => ({
    kind: 'derived',
    schema: 'dibs-web/conflicts-digest/v1',
    every_merge: every,
    with_samples: withSamples,
    repos_every_merge: 32,
    repos_sampled: 80,
    from,
  });

  it('reads the every-merge pool, with its interval, and counts the repositories still on samples', () => {
    const every = { ...pool(104, 42128, 40431, 136342, 95911), share_lo: 0.9442, share_hi: 0.9715 };
    const facts = conflictFacts(digest(every, pool(112, 47644, 45812)));
    expect(facts).toMatchObject({ same: 40431, parsed: 42128, repos: 104, everyMerge: true, pending: 80, interval: [0.9442, 0.9715] });
    expect(percentOne(facts?.share ?? 0)).toBe('96.0%');
    expect(percentOne(facts?.gitClean?.share ?? 0)).toBe('70.3%');
  });

  it('falls back to the sampled pool as preliminary, and is absent without parsed conflicts', () => {
    expect(conflictFacts(digest(null, pool(112, 10, 9)))).toMatchObject({ everyMerge: false, repos: 112, interval: null });
    expect(conflictFacts(digest(pool(32, 0, 0), null))).toBeNull();
    expect(conflictFacts(null)).toBeNull();
  });
});

describe('the team experiment', () => {
  const cell = (arm: string, agents: number, seed: number, wasted: number, landed: number): CollideCell => ({
    arm,
    agents,
    seed,
    model: 'sonnet',
    landed_agents: landed,
    wasted_share: wasted,
    micro_usd_spent: 1,
    micro_usd_wasted: 0,
  });
  const from = { file: 'results/collide/summary.json', sha256: 'a'.repeat(64), bytes: 1 };

  it('lays the arms out by team size and seed, and leads with plain Git against claims and the gate at the largest team', () => {
    const cells = [cell('both', 8, 1, 0, 8), cell('none', 8, 1, 0.5478, 4), cell('none', 4, 2, 0.2363, 3), cell('both', 4, 1, 0.2804, 3), cell('claims', 4, 1, 0.2354, 3)];
    const table = collideTable({ kind: 'derived', schema: 'dibs-web/collide-digest/v1', cells, from });
    expect(table?.columns).toEqual([
      { agents: 4, seed: 1 },
      { agents: 4, seed: 2 },
      { agents: 8, seed: 1 },
    ]);
    expect(table?.rows.map((row) => row.arm)).toEqual(['none', 'claims', 'both']);
    expect(table?.rows[0]?.cells[0]).toBeNull();
    expect(table?.headline).toMatchObject({ agents: 8, none: { wasted_share: 0.5478, landed_agents: 4 }, both: { wasted_share: 0, landed_agents: 8 } });
  });

  it('is absent without cells', () => {
    expect(collideTable(null)).toBeNull();
    expect(collideTable({ kind: 'derived', schema: 'dibs-web/collide-digest/v1', cells: [], from })).toBeNull();
  });
});
