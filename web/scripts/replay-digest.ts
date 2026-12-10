/**
 * Small files derived from the large result files, so the browser never
 * downloads the large ones. `results/replay/summary.json` is about 13 MB
 * because it carries a touch count for every file and function; the site
 * needs a few hundred numbers from it.
 *
 * Every number in a digest is copied from its source file, never computed
 * from a model. Percentages are left to the page, which divides the counts
 * copied here. Each digest names its source file and that file's SHA-256.
 */

import type {
  CollideCell,
  CollideDigest,
  CollideRun2Arm,
  CollideRun2Digest,
  ConflictsDigest,
  ConflictsPool,
  EngineCounts,
  FleetDigest,
  FleetRepo,
  Point,
  ReplayDigest,
  ReplayRepo,
  Source,
  Spread,
  TaskSurfaceDigest,
  TaskSurfaceTask,
} from '../src/data/replay.ts';

export type { CollideDigest, CollideRun2Digest, ConflictsDigest, EngineCounts, FleetDigest, FleetRepo, Point, ReplayDigest, ReplayRepo, Source, TaskSurfaceDigest };

type Bag = Record<string, unknown>;

const bag = (value: unknown): Bag => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Bag) : {});
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function span(value: unknown): [string, string] | null {
  const [a, b] = list(value);
  return typeof a === 'string' && typeof b === 'string' ? [a, b] : null;
}

function points(value: unknown): Point[] {
  return list(value).flatMap((item) => {
    const point = bag(item);
    const n = num(point['n']);
    const p = num(point['p']);
    if (n === null || p === null) return [];
    return [{ n, p, lo: num(point['lo']) ?? p, hi: num(point['hi']) ?? p }];
  });
}

function curves(granularities: unknown): { file: Point[]; function: Point[] } {
  const g = bag(granularities);
  return { file: points(bag(g['file'])['collisions']), function: points(bag(g['function'])['collisions']) };
}

function counts(files: number | null, perEngine: unknown): EngineCounts | null {
  if (files === null) return null;
  const clean: Record<string, number> = {};
  const matched: Record<string, number> = {};
  for (const [engine, raw] of Object.entries(bag(perEngine))) {
    const tally = bag(raw);
    const c = num(tally['clean']);
    if (c === null) continue;
    clean[engine] = c;
    matched[engine] = num(tally['clean_ws_equal']) ?? num(tally['clean_matches_maintainer_ws']) ?? 0;
  }
  return Object.keys(clean).length > 0 ? { files, clean, matched } : null;
}

function engines(value: unknown): EngineCounts | null {
  const conflict = bag(bag(bag(value)['common'])['git_conflict']);
  return counts(num(conflict['files']), conflict['per_engine']);
}

function sameFunction(value: unknown): { files: number; both_sides: number } | null {
  const overlap = bag(bag(value)['entity_overlap']);
  const files = num(overlap['git_conflict']);
  const both = num(overlap['git_conflict_with_overlap']);
  return files === null || both === null ? null : { files, both_sides: both };
}

/** The digest of results/replay/summary.json. */
export function replayDigest(doc: unknown, from: Source): ReplayDigest {
  const root = bag(doc);
  return {
    kind: 'derived',
    schema: 'dibs-web/replay-digest/v1',
    from,
    provenance: root['provenance'] ?? null,
    repositories: list(root['repositories']).map((raw) => {
      const repo = bag(raw);
      const engine = bag(repo['engines']);
      return {
        repo: str(repo['repo']) ?? 'unknown',
        revision: str(repo['revision']),
        span: span(repo['span']),
        changes: num(repo['changes']),
        merges_replayed: num(bag(engine['progress'])['merges_replayed']),
        engines: engines(engine),
        same_function: sameFunction(engine),
        curves: curves(repo['granularities']),
      };
    }),
  };
}

/** The digest of results/replay/fleet/summary.json: the measured curves of each repository and the counts of the fleet. */
export function fleetDigest(doc: unknown, from: Source): FleetDigest {
  const root = bag(doc);
  const total = bag(root['total']);
  return {
    kind: 'derived',
    schema: 'dibs-web/fleet-digest/v1',
    from,
    runs: list(root['runs']).filter((item): item is string => typeof item === 'string'),
    totals: {
      listed: num(total['repos_listed']),
      replayed: num(total['repos_replayed']),
      counted_only: num(total['repos_counted_only']),
      dropped: num(total['repos_dropped']),
      failed: num(total['repos_failed']),
      merges: num(total['merges_extracted']),
    },
    engines: counts(num(total['git_conflicted_files']), total['engines_on_git_conflicted_files']),
    repositories: list(root['repositories']).map((raw) => {
      const repo = bag(raw);
      const collide = bag(repo['collide']);
      return {
        repo: str(repo['repo']) ?? 'unknown',
        span: span(collide['span']),
        changes: num(collide['topics_mainline']) ?? num(collide['topics']),
        curves: curves(collide['granularities']),
      };
    }),
  };
}

/** What the page may say about the task surface experiment: its verdict in its own words, and when it was preregistered. */
export function taskSurfaceDigest(summary: unknown, prereg: unknown, sources: { summary: Source | null; prereg: Source | null }): TaskSurfaceDigest {
  const root = bag(summary);
  const verdict = str(root['verdict']) ?? str(bag(root['result'])['verdict']);
  return {
    kind: 'derived',
    schema: 'dibs-web/tasksurface-digest/v1',
    verdict,
    one_line: str(root['one_line']) ?? str(bag(root['result'])['one_line']),
    tasks: list(root['tasks']).flatMap((item): TaskSurfaceTask[] => {
      const task = bag(item);
      const name = str(task['name']);
      const surface = num(task['surface_functions']);
      const headcount = num(task['headcount_50']);
      if (name === null || surface === null || headcount === null) return [];
      const after = bag(task['after_correction']);
      const afterSurface = num(after['surface_functions']);
      const afterHeadcount = num(after['headcount_50']);
      return [
        {
          name,
          bench_task: str(task['bench_task']),
          surface_functions: surface,
          headcount_50: headcount,
          published_speedup_32: num(task['published_speedup_32']),
          after_correction: afterSurface === null || afterHeadcount === null ? null : { surface_functions: afterSurface, headcount_50: afterHeadcount },
        },
      ];
    }),
    prereg_recorded_at: str(bag(prereg)['recorded_at']),
    summary: sources.summary,
    prereg: sources.prereg,
  };
}

function pool(value: unknown): ConflictsPool | null {
  const p = bag(value);
  const repos = num(p['repos']);
  const parsed = num(p['real_conflicts_parsed']);
  const same = num(p['real_conflicts_same_entity']);
  if (repos === null || parsed === null || same === null || parsed === 0) return null;
  const [lo, hi] = list(p['share_of_parsed_conflicts_same_entity_interval']);
  return {
    repos,
    merges_replayed: num(p['merges_replayed']) ?? 0,
    real_conflicts_parsed: parsed,
    real_conflicts_same_entity: same,
    share_lo: num(lo),
    share_hi: num(hi),
    same_entity_overlaps: num(p['same_entity_overlaps']) ?? 0,
    same_entity_overlaps_git_clean: num(p['same_entity_overlaps_git_clean']) ?? 0,
  };
}

/** The same-function share of real conflicts, pooled over every merge and with the sampled repositories added. */
export function conflictsDigest(doc: unknown, source: Source): ConflictsDigest {
  const root = bag(doc);
  const count = (value: unknown) => (Array.isArray(value) ? value.length : (num(value) ?? 0));
  return {
    kind: 'derived',
    schema: 'dibs-web/conflicts-digest/v1',
    every_merge: pool(root['pooled']),
    with_samples: pool(root['pooled_including_samples']),
    repos_every_merge: count(root['repos_every_merge']),
    repos_sampled: count(root['repos_sampled']),
    from: source,
  };
}

/** The team experiment's cells, real runs only: a dry run or an aborted cell is not a result. */
export function collideDigest(doc: unknown, source: Source): CollideDigest {
  const cells = list(bag(doc)['cells']).flatMap((item): CollideCell[] => {
    const cell = bag(item);
    const arm = str(cell['arm']);
    const agents = num(cell['agents']);
    const seed = num(cell['seed']);
    if (arm === null || agents === null || seed === null || cell['simulated'] !== false || (cell['aborted'] ?? null) !== null) return [];
    return [
      {
        arm,
        agents,
        seed,
        model: str(cell['model']),
        landed_agents: num(cell['agents_with_work_on_trunk']),
        wasted_share: num(cell['wasted_share']),
        micro_usd_spent: num(cell['micro_usd_spent']),
        micro_usd_wasted: num(cell['micro_usd_wasted']),
      },
    ];
  });
  return { kind: 'derived', schema: 'dibs-web/collide-digest/v1', cells, from: source };
}

function spread(value: unknown): Spread | null {
  const mean = num(bag(value)['mean']);
  const min = num(bag(value)['min']);
  const max = num(bag(value)['max']);
  return mean === null || min === null || max === null ? null : { mean, min, max };
}

/** The second team experiment: the mean and range of each arm at each team size, as its summary file states them. */
export function collideRun2Digest(doc: unknown, source: Source): CollideRun2Digest {
  const root = bag(doc);
  const arms = Object.entries(bag(root['by_arm_and_n'])).flatMap(([key, value]): CollideRun2Arm[] => {
    const match = /^([a-z]+) N=(\d+)$/.exec(key);
    if (!match) return [];
    const stats = bag(value);
    return [
      {
        arm: match[1] ?? '',
        agents: Number(match[2]),
        runs: list(stats['cells']).length,
        wasted_share: spread(stats['wasted_share']),
        usd_per_landed_change: spread(stats['usd_per_landed_change']),
        landed_changes: spread(stats['landed_changes']),
      },
    ];
  });
  return {
    kind: 'derived',
    schema: 'dibs-web/collide-run2-digest/v1',
    verdict: str(root['verdict']),
    prereg_recorded_at: str(root['prereg_recorded_at']),
    left_out: list(root['cells_left_out']).length,
    arms,
    from: source,
  };
}
