import { describe, expect, it } from 'vitest';

import { fleetDigest, replayDigest, taskSurfaceDigest } from './replay-digest';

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
});
