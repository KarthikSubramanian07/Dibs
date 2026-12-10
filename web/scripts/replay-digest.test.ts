import { describe, expect, it } from 'vitest';

import { collideDigest, collideRun2Digest, conflictsDigest, fleetDigest, replayDigest, taskSurfaceDigest } from './replay-digest';

const from = { file: 'results/replay/summary.json', sha256: 'a'.repeat(64), bytes: 10 };

const replay = {
  provenance: { kind: 'recorded', commit: 'abc' },
  repositories: [
    {
      repo: 'git',
      changes: 15885,
      span: ['2005-04-18T19:12:00Z', '2026-12-10T01:45:11Z'],
      revision: 'deadbeef',
      unit_touches: { 'huge.c': 1 },
      granularities: {
        file: {
          collisions: [
            { n: 2, p: 0.1, lo: 0.09, hi: 0.11, trials: 5 },
            { n: 8, p: 0.677604 },
          ],
        },
        function: {
          collisions: [
            { n: 8, p: 0.550636, lo: 0.52, hi: 0.57 },
            { n: 'x', p: 1 },
          ],
        },
      },
      engines: {
        progress: { merges_replayed: 13900 },
        common: {
          git_conflict: {
            files: 3211,
            per_engine: {
              dibs: { clean: 218, clean_ws_equal: 172 },
              mergiraf: { clean: 1016, clean_ws_equal: 813 },
              git: { clean: 0 },
              broken: { conflict: 3 },
            },
          },
        },
        entity_overlap: { git_conflict: 1662, git_conflict_with_overlap: 1492 },
      },
    },
    { repo: 'empty' },
  ],
};

describe('replayDigest', () => {
  it('keeps the counts and curves and drops everything else', () => {
    const digest = replayDigest(replay, from);
    expect(digest.kind).toBe('derived');
    expect(digest.from).toEqual(from);
    const [git, empty] = digest.repositories;
    expect(git).toEqual({
      repo: 'git',
      revision: 'deadbeef',
      span: ['2005-04-18T19:12:00Z', '2026-12-10T01:45:11Z'],
      changes: 15885,
      merges_replayed: 13900,
      engines: { files: 3211, clean: { dibs: 218, mergiraf: 1016, git: 0 }, matched: { dibs: 172, mergiraf: 813, git: 0 } },
      same_function: { files: 1662, both_sides: 1492 },
      curves: {
        file: [
          { n: 2, p: 0.1, lo: 0.09, hi: 0.11 },
          { n: 8, p: 0.677604, lo: 0.677604, hi: 0.677604 },
        ],
        function: [{ n: 8, p: 0.550636, lo: 0.52, hi: 0.57 }],
      },
    });
    expect(JSON.stringify(digest)).not.toContain('huge.c');
    expect(empty).toMatchObject({ repo: 'empty', engines: null, same_function: null, merges_replayed: null, curves: { file: [], function: [] } });
  });

  it('survives a document that is not the expected shape', () => {
    expect(replayDigest(null, from).repositories).toEqual([]);
    expect(replayDigest({ repositories: 'no' }, from).repositories).toEqual([]);
  });
});

describe('fleetDigest', () => {
  it('copies the fleet totals, the summed engine counts and each repository curve', () => {
    const digest = fleetDigest(
      {
        runs: ['https://example.test/run/1', 7],
        total: {
          repos_listed: 211,
          repos_replayed: 19,
          repos_counted_only: 66,
          repos_dropped: 125,
          repos_failed: 1,
          merges_extracted: 256616,
          git_conflicted_files: 16306,
          engines_on_git_conflicted_files: { dibs: { clean: 468, clean_matches_maintainer_ws: 326 } },
        },
        repositories: [
          {
            repo: 'git/git',
            collide: { span: ['a', 'b'], topics_mainline: 15888, granularities: { file: { collisions: [{ n: 8, p: 0.68, lo: 0.66, hi: 0.7 }] } } },
          },
        ],
      },
      from,
    );
    expect(digest.runs).toEqual(['https://example.test/run/1']);
    expect(digest.totals).toEqual({ listed: 211, replayed: 19, counted_only: 66, dropped: 125, failed: 1, merges: 256616 });
    expect(digest.engines).toEqual({ files: 16306, clean: { dibs: 468 }, matched: { dibs: 326 } });
    expect(digest.repositories).toEqual([
      { repo: 'git/git', span: ['a', 'b'], changes: 15888, curves: { file: [{ n: 8, p: 0.68, lo: 0.66, hi: 0.7 }], function: [] } },
    ]);
  });
});

describe('taskSurfaceDigest', () => {
  it('reads the verdict at the top or under result, and the preregistration time', () => {
    const sources = { summary: from, prereg: null };
    expect(taskSurfaceDigest({ verdict: 'overlap is low' }, undefined, sources).verdict).toBe('overlap is low');
    expect(taskSurfaceDigest({ result: { verdict: 'nested' } }, { recorded_at: '2026-12-09' }, sources)).toMatchObject({
      verdict: 'nested',
      prereg_recorded_at: '2026-12-09',
    });
    expect(taskSurfaceDigest({ verdict: 'fails', one_line: 'The two ends are swapped.' }, undefined, sources).one_line).toBe('The two ends are swapped.');
    expect(taskSurfaceDigest(undefined, { recorded_at: '2026-12-09' }, { summary: null, prereg: from })).toMatchObject({
      verdict: null,
      summary: null,
    });
  });

  it('keeps each task with its surface and headcount, and drops a task without them', () => {
    const doc = {
      tasks: [
        { name: 'git', bench_task: 'git-history', surface_functions: 100, headcount_50: 3, published_speedup_32: 1.287, extra: [1, 2] },
        { name: 'numpy', surface_functions: 24711, headcount_50: 46, after_correction: { surface_functions: 24292, headcount_50: 44 } },
        { name: 'broken', surface_functions: 'many' },
      ],
    };
    expect(taskSurfaceDigest(doc, undefined, { summary: from, prereg: null }).tasks).toEqual([
      { name: 'git', bench_task: 'git-history', surface_functions: 100, headcount_50: 3, published_speedup_32: 1.287, after_correction: null },
      {
        name: 'numpy',
        bench_task: null,
        surface_functions: 24711,
        headcount_50: 46,
        published_speedup_32: null,
        after_correction: { surface_functions: 24292, headcount_50: 44 },
      },
    ]);
  });
});

describe('conflictsDigest', () => {
  const pool = (repos: number, parsed: number, same: number) => ({
    repos,
    merges_replayed: 10,
    real_conflicts_parsed: parsed,
    real_conflicts_same_entity: same,
    share_of_parsed_conflicts_same_entity_interval: [0.9, 0.97],
    same_entity_overlaps: 50,
    same_entity_overlaps_git_clean: 35,
    engines_on_real_conflicts: { files: 1 },
  });

  it('copies both pools and counts the repositories replayed in full and sampled', () => {
    const digest = conflictsDigest({ pooled: pool(32, 100, 95), pooled_including_samples: pool(112, 400, 383), repos_every_merge: 32, repos_sampled: ['a', 'b'] }, from);
    expect(digest.with_samples).toEqual({
      repos: 112,
      merges_replayed: 10,
      real_conflicts_parsed: 400,
      real_conflicts_same_entity: 383,
      share_lo: 0.9,
      share_hi: 0.97,
      same_entity_overlaps: 50,
      same_entity_overlaps_git_clean: 35,
    });
    expect(digest.every_merge?.repos).toBe(32);
    expect(digest).toMatchObject({ repos_every_merge: 32, repos_sampled: 2, schema: 'dibs-web/conflicts-digest/v1', from });
  });

  it('leaves a pool out when it has no parsed conflicts to divide by', () => {
    const digest = conflictsDigest({ pooled: pool(32, 0, 0) }, from);
    expect(digest.every_merge).toBeNull();
    expect(digest.with_samples).toBeNull();
  });
});

describe('collideDigest', () => {
  it('keeps real cells and leaves out dry runs and aborted cells', () => {
    const cell = (extra: object) => ({ arm: 'both', agents: 8, seed: 1, model: 'sonnet', simulated: false, aborted: null, agents_with_work_on_trunk: 8, wasted_share: 0, micro_usd_spent: 10, micro_usd_wasted: 0, ...extra });
    const digest = collideDigest({ cells: [cell({}), cell({ simulated: true }), cell({ aborted: 'budget' }), cell({ arm: 'none', agents_with_work_on_trunk: 4, wasted_share: 0.5478 })] }, from);
    expect(digest.cells).toEqual([
      { arm: 'both', agents: 8, seed: 1, model: 'sonnet', landed_agents: 8, wasted_share: 0, micro_usd_spent: 10, micro_usd_wasted: 0 },
      { arm: 'none', agents: 8, seed: 1, model: 'sonnet', landed_agents: 4, wasted_share: 0.5478, micro_usd_spent: 10, micro_usd_wasted: 0 },
    ]);
    expect(digest.schema).toBe('dibs-web/collide-digest/v1');
  });
});

describe('collideRun2Digest', () => {
  it('copies the mean and range of each arm at each team size', () => {
    const stat = (mean: number, min: number, max: number) => ({ mean, min, max, sd: 0, n: 3 });
    const digest = collideRun2Digest(
      {
        verdict: 'supported',
        prereg_recorded_at: '2026-12-10T11:56:15Z',
        cells_left_out: [{ run_id: 'a' }, { run_id: 'b' }],
        by_arm_and_n: {
          'none N=8': { cells: ['a', 'b', 'c'], wasted_share: stat(0.479, 0.39, 0.54), usd_per_landed_change: stat(0.149, 0.12, 0.18), landed_changes: stat(23.3, 21, 27) },
          'both N=8': { cells: ['a', 'b', 'c'], wasted_share: stat(0.218, 0.18, 0.24), usd_per_landed_change: stat(0.138, 0.11, 0.15) },
          'not an arm': { cells: [] },
        },
      },
      from,
    );
    expect(digest.verdict).toBe('supported');
    expect(digest.left_out).toBe(2);
    expect(digest.arms).toEqual([
      { arm: 'none', agents: 8, runs: 3, wasted_share: { mean: 0.479, min: 0.39, max: 0.54 }, usd_per_landed_change: { mean: 0.149, min: 0.12, max: 0.18 }, landed_changes: { mean: 23.3, min: 21, max: 27 } },
      { arm: 'both', agents: 8, runs: 3, wasted_share: { mean: 0.218, min: 0.18, max: 0.24 }, usd_per_landed_change: { mean: 0.138, min: 0.11, max: 0.15 }, landed_changes: null },
    ]);
  });

  it('is empty when the summary has no arms', () => {
    expect(collideRun2Digest({}, from).arms).toEqual([]);
  });
});
