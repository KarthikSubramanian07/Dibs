import { describe, expect, it } from 'vitest';

import { type Inputs, collide2Block, collide3Block, collideBlock, fill, fleetBlock, modelBlock, tasksurfaceBlock, tlaBlock } from './readme-numbers.ts';

const cell = (arm: string, agents: number, seed: number, landed: number, wasted: number, wall: number, blocked = 0) => ({
  run_id: `${arm}-n${agents}-sonnet-s${seed}`,
  arm,
  agents,
  seed,
  model: 'sonnet',
  simulated: false,
  aborted: null,
  agents_with_work_on_trunk: landed,
  wasted_share: wasted,
  micro_usd_spent: 1_000_000,
  micro_usd_wasted: wasted * 1_000_000,
  conflicts: arm === 'none' ? 2 : 0,
  blocked_ms_total: blocked,
  wall_ms: wall,
  bench_verdict: 'no difference shown: the interval does not clear the A/A noise floor',
});

const INPUT: Inputs = {
  conflicts: {
    pooled: {
      repos: 108,
      real_conflicts_parsed: 49_442,
      real_conflicts_same_entity: 47_648,
      share_of_parsed_conflicts_same_entity: 0.9637,
      share_of_parsed_conflicts_same_entity_interval: [0.9492, 0.9746],
      same_entity_overlaps: 180_001,
      same_entity_overlaps_git_clean: 132_353,
      engines_on_real_conflicts: {
        files: 1000,
        per_engine: { mergiraf: { clean: 300 }, weave: { clean: 120 }, dibs: { clean: 30 }, git: { clean: 1 } },
      },
    },
    repos_sampled: ['a/a', 'b/b'],
  },
  fleet: { repositories: [{ repo: 'git/git', status: 'replayed', merges: 1000 }] },
  collide: {
    cells: [
      cell('none', 8, 1, 4, 0.548, 133_000),
      cell('both', 8, 1, 8, 0, 233_000, 302_500),
      { ...cell('claims', 8, 1, 6, 0.29, 174_000), simulated: true },
    ],
  },
  vsPrereg: { summary: { held: 2, failed: 1, inconclusive: 3 } },
  tasksurface: { verdict: 'fails', verdict_in_words: 'The pre-registered test fails.', tasks: [] },
  tasksurfacePrereg: null,
  model: {
    held_out_N32: {
      collision: { rmse_log: 0.136, median_abs_pct: 4.1, worst_abs_pct: 38.3 },
      carry_forward: { rmse_log: 0.133, median_abs_pct: 4.7, worst_abs_pct: 65.8 },
    },
    comparison: { amdahl: { bic: -212.2 }, collision: { bic: -209.3 } },
    cost: { 'git/opus': { cost_over_solo: 38.619, speedup_over_solo: 1.0145 } },
  },
  tla: {
    configurations: [
      { configuration: 'Dibs', result: 'ok', distinct_states: 955_818, as_expected: true },
      { configuration: 'Broken_DoubleGrant', result: 'invariant:Exclusive', as_expected: true },
    ],
  },
  commits: { fleet: 'abc1234' },
};

describe('the README numbers', () => {
  it('states the same-function share with its interval and what was left out, and names its commit', () => {
    const block = fleetBlock(INPUT, '');
    expect(block).toContain('**96.4% of real merge conflicts were two changes to the same function.** 47,648 of the 49,442');
    expect(block).toContain('across 108 codebases with every merge replayed (95% interval 94.9% to 97.5%');
    expect(block).toContain('2 large codebases are still on samples and left out.');
    expect(block).toContain('Git merged 73.5% of same-function overlaps cleanly anyway (132,353 of 180,001)');
    expect(block).toContain('Mergiraf 30.0%, weave 12.0%, dibs 3.0% (of the 1,000 files the recorded merge left conflicted, each engine on every file)');
    expect(block).not.toContain('Git 0.1%');
    expect(block).toContain('as of commit `abc1234`');
  });

  it('lists only real cells, says the limits, and claims longer runs only when every claims run was longer', () => {
    const block = collideBlock(INPUT, '../');
    expect(block).toContain('| Plain Git | 8 | 1 | 4 of 8 | 54.8% | 2 | 0.0 | 133 |');
    expect(block).toContain('| Claims and the gate | 8 | 1 | 8 of 8 | 0.0% | 0 | 302.5 | 233 |');
    expect(block).not.toContain('Claims only |');
    expect(block).toContain('2 held, 1 failed, 3 could not be decided');
    expect(block).toContain('a direction, not a size');
    expect(block).toContain('every run with claims took longer end to end');
    expect(block).toContain('all 2 benchmark verdicts read "no difference shown"');
    expect(block).toContain('](../results/collide/README.md)');
  });

  it('gives run 2 as means with ranges, and says the ranges are apart only when they are', () => {
    const spread = (mean: number, min: number, max: number) => ({ mean, min, max, n: 3 });
    const arm = (wasted: [number, number, number], speedup: number) => ({ cells: ['a', 'b', 'c'], wasted_share: spread(...wasted), speedup: { mean: speedup } });
    const run2 = {
      verdict: 'supported',
      prereg_recorded_at: '2026-12-10T11:56:15Z',
      cells_left_out: [{ run_id: 'x' }, { run_id: 'y' }],
      by_arm_and_n: { 'none N=8': arm([0.4789, 0.3888, 0.5401], 1.01), 'both N=8': arm([0.218, 0.1754, 0.2397], 0.98) },
    };
    const block = collide2Block({ ...INPUT, collideRun2: run2, commits: { collide2: 'def5678' } }, '');
    expect(block).toContain('| Arm | 8 agents |');
    expect(block).toContain('| Plain Git | 48% (39% to 54%) |');
    expect(block).toContain('| Claims and the gate | **22%** (18% to 24%) |');
    expect(block).toContain('the worst run with claims and the gate (24%) wasted less than the best run of plain Git (39%)');
    expect(block).toContain('between 0.98x and 1.01x');
    expect(block).toContain('2 cells are left out');
    expect(block).toContain('as of commit `def5678`');
    const close = { ...run2, by_arm_and_n: { 'none N=8': arm([0.3, 0.2, 0.4], 1), 'both N=8': arm([0.25, 0.1, 0.3], 1) } };
    expect(collide2Block({ ...INPUT, collideRun2: close }, '')).not.toContain('wasted less than the best run');
    expect(collide2Block(INPUT, '')).toBe('Run 2 is in progress.');
    // Run 3 shares the layout: its own file, its own prediction file, and the same waste measure as run 2.
    const third = collide3Block({ ...INPUT, collideRun3: { ...run2, by_arm_and_n: { 'none N=16': arm([0.569, 0.5457, 0.6103], 0.93), 'both N=16': arm([0.2275, 0.1825, 0.2806], 1.01) } } }, '');
    expect(third).toContain('| Plain Git | 57% (55% to 61%) |');
    expect(third).toContain('prereg_run3.json');
    expect(third).toContain('the same measure as run 2');
    expect(collide3Block(INPUT, '')).toBe('Run 3 is in progress.');
  });

  it('never rounds the cost ratio up to forty, and says when the naive guess wins', () => {
    const block = modelBlock(INPUT, '');
    expect(block).toContain('cost 38.6 times what one did, for 1.01 times its speedup');
    expect(block).toContain('| Carry the 16-agent result forward | **0.133** |');
    expect(block).toContain('No fit beats the naive guess');
    expect(block).toContain('the simpler Amdahl fit is preferred');
  });

  it('counts the TLC configurations and the broken ones', () => {
    expect(tlaBlock(INPUT, '')).toContain('2 TLC configurations, 1 of them protocols broken on purpose');
    expect(tasksurfaceBlock(INPUT, '')).toContain('The pre-registered test fails.');
  });

  it('rewrites only what sits between the markers, and is stable when run twice', () => {
    const page = 'Before.\n<!-- numbers:tla:begin -->\nold\n<!-- numbers:tla:end -->\nAfter.\n';
    const once = fill(page, INPUT, '');
    expect(once.startsWith('Before.\n<!-- numbers:tla:begin -->\n2 TLC')).toBe(true);
    expect(once.endsWith('<!-- numbers:tla:end -->\nAfter.\n')).toBe(true);
    expect(fill(once, INPUT, '')).toBe(once);
  });
});
