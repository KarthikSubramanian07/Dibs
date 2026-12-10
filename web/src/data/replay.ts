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
