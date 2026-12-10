/**
 * The small files the site reads instead of the large replay results. They
 * are written by scripts/replay-digest.ts at build time; see there for what
 * each field is copied from.
 */

export interface Point {
  /** Changes in flight at once. */
  n: number;
  /** Measured share of windows of n consecutive changes in which two touched the same unit. */
  p: number;
  lo: number;
  hi: number;
}

export interface EngineCounts {
  /** Files Git reported as conflicted, in the sample every engine ran on. */
  files: number;
  /** Files each engine merged with no conflict. */
  clean: Record<string, number>;
  /** Of those, files whose result matched the maintainer's commit, ignoring whitespace. */
  matched: Record<string, number>;
}

export interface ReplayRepo {
  repo: string;
  revision: string | null;
  span: [string, string] | null;
  /** Changes (topics) in the replayed history. */
  changes: number | null;
  merges_replayed: number | null;
  engines: EngineCounts | null;
  /** Git-conflicted files in languages dibs parses, and how many of them had a function changed on both sides. */
  same_function: { files: number; both_sides: number } | null;
  curves: { file: Point[]; function: Point[] };
}

export interface Source {
  file: string;
  sha256: string;
  bytes: number;
}

export interface ReplayDigest {
  kind: 'derived';
  schema: 'dibs-web/replay-digest/v1';
  from: Source;
  provenance: unknown;
  repositories: ReplayRepo[];
}

export interface FleetRepo {
  repo: string;
  span: [string, string] | null;
  changes: number | null;
  curves: { file: Point[]; function: Point[] };
}

export interface FleetDigest {
  kind: 'derived';
  schema: 'dibs-web/fleet-digest/v1';
  from: Source;
  runs: string[];
  totals: {
    listed: number | null;
    replayed: number | null;
    /** Repositories whose merges were counted but not yet replayed. */
    counted_only: number | null;
    dropped: number | null;
    failed: number | null;
    merges: number | null;
  };
  /** Every engine on every Git-conflicted file across the replayed repositories, summed by the fleet run. */
  engines: EngineCounts | null;
  repositories: FleetRepo[];
}

export interface TaskSurfaceDigest {
  kind: 'derived';
  schema: 'dibs-web/tasksurface-digest/v1';
  /** The verdict as the experiment wrote it, or null when it has not written one. */
  verdict: string | null;
  /** The experiment's own one sentence summary of the result, copied as written. */
  one_line: string | null;
  /** Each benchmark task as the experiment measured it, before any later correction. */
  tasks: TaskSurfaceTask[];
  /** When the plan was preregistered, from prereg.json. */
  prereg_recorded_at: string | null;
  summary: Source | null;
  prereg: Source | null;
}

/** Tests and lines of source in the repository, counted at build time by the rules it carries. */
export interface RepoDigest {
  schema: 'dibs-web/repo-digest/v1';
  /** The commit the count was taken at, or null outside a Git checkout. */
  commit: string | null;
  rules: { tests: string; lines: string };
  files: number;
  tests: { rust: number; go: number; typescript: number; python: number };
  tests_total: number;
  lines: { rust: number; go: number; typescript: number; python: number; tla: number };
  lines_total: number;
}

/** One benchmark task in the task overlap experiment. */
export interface TaskSurfaceTask {
  name: string;
  bench_task: string | null;
  /** Functions a team could edit on the task. */
  surface_functions: number;
  /** Agents at which two of them more likely than not share a function. */
  headcount_50: number;
  /** The published speedup of thirty-two agents. */
  published_speedup_32: number | null;
  /** The same two counts after a correction made once the run was over, reported beside the run and never instead of it. */
  after_correction: { surface_functions: number; headcount_50: number } | null;
}

/** The same-function share of real conflicts, from results/replay/fleet/conflicts.json. */
export interface ConflictsPool {
  repos: number;
  merges_replayed: number;
  /** Files Git could not merge, in a language dibs parses. */
  real_conflicts_parsed: number;
  /** Of those, the ones where both sides changed the same function or other named entity. */
  real_conflicts_same_entity: number;
  share_lo: number | null;
  share_hi: number | null;
  /** Times both sides changed one entity, and how many of those Git merged cleanly anyway. */
  same_entity_overlaps: number;
  same_entity_overlaps_git_clean: number;
}

export interface ConflictsDigest {
  kind: 'derived';
  schema: 'dibs-web/conflicts-digest/v1';
  /** Every merge of the repositories replayed in full. */
  every_merge: ConflictsPool | null;
  /** Those, with a sample of merges from the rest: preliminary until every repository is replayed in full. */
  with_samples: ConflictsPool | null;
  repos_every_merge: number;
  repos_sampled: number;
  from: Source;
}

/** One cell of the team experiment: one arm, one team size, one seed. */
export interface CollideCell {
  arm: string;
  agents: number;
  seed: number;
  model: string | null;
  /** Agents with at least one change on the trunk at the end. */
  landed_agents: number | null;
  /** Share of spend that went to agents with nothing on the trunk. */
  wasted_share: number | null;
  micro_usd_spent: number | null;
  micro_usd_wasted: number | null;
}

export interface CollideDigest {
  kind: 'derived';
  schema: 'dibs-web/collide-digest/v1';
  /** Real cells only: dry runs with scripted agents and aborted cells are left out. */
  cells: CollideCell[];
  from: Source;
}

/** A mean over the counted runs of one arm at one team size, with the lowest and highest run. */
export interface Spread {
  mean: number;
  min: number;
  max: number;
}

/** One arm at one team size in the second team experiment. */
export interface CollideRun2Arm {
  arm: string;
  agents: number;
  /** Counted runs behind each mean. */
  runs: number;
  wasted_share: Spread | null;
  usd_per_landed_change: Spread | null;
  landed_changes: Spread | null;
}

export interface CollideRun2Digest {
  kind: 'derived';
  schema: 'dibs-web/collide-run2-digest/v1';
  /** The verdict the scorer gave under the rule written down before the run. */
  verdict: string | null;
  /** When the predictions were recorded, ISO 8601. */
  prereg_recorded_at: string | null;
  /** Runs that finished but are not counted; the README says why. */
  left_out: number;
  arms: CollideRun2Arm[];
  from: Source;
}
