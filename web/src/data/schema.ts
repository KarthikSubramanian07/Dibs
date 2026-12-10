/**
 * Shapes of every data file the site reads from `public/data/`.
 *
 * This is the contract with the scripts that produce those files. The site
 * renders a dataset only when its file is present and well formed, and shows
 * a plain empty state otherwise. It never fills a gap with a made-up number.
 *
 * Every dataset carries a provenance object. Anything whose provenance kind
 * is "synthetic" is stamped SIMULATED wherever it appears.
 */

import type { MapSnapshot } from '../protocol/types';

/** Where a dataset came from and how to produce it again. */
export interface Provenance {
  /** "recorded" for data measured from a real run, "synthetic" for generated data. */
  kind: 'recorded' | 'synthetic';
  /** What produced the data: a script path, an experiment name. */
  source: string;
  /** Commit of this repository the producer ran at. */
  commit: string;
  /** ISO 8601 date or timestamp of the run. */
  date: string;
  /** The exact command that regenerates the file. */
  command: string;
}

// Runs: public/data/runs/index.json and public/data/runs/<id>/{meta.json,events.jsonl}

export type Arm = 'dibs' | 'plain';

/** One entry of `runs/index.json`. */
export interface RunSummary {
  id: string;
  title: string;
  arm: Arm;
  agents: number;
  /** Number of lines in events.jsonl. */
  events: number;
  duration_ms: number;
  provenance: Provenance;
}

/** Two runs of the same task, one per arm, for the Compare view. */
export interface RunPair {
  id: string;
  title: string;
  /** Run id of the plain Git arm. */
  plain: string;
  /** Run id of the Dibs arm. */
  dibs: string;
}

/** `runs/index.json`. */
export interface RunIndex {
  runs: RunSummary[];
  pairs: RunPair[];
}

/** `runs/<id>/meta.json`. */
export interface RunMeta {
  id: string;
  title: string;
  arm: Arm;
  agents: number;
  /** Name of the repository the agents worked on. */
  repo: string;
  /** One sentence on what the agents were asked to do. */
  task: string;
  provenance: Provenance;
  /**
   * The map before the first event: entities with line ranges,
   * coupling edges and the starting trunk commit. Without it the chart can
   * only show entities that events mention, at unknown size.
   */
  map: MapSnapshot;
  /** Base64 Ed25519 public key the run's receipts are signed with. Absent for a plain Git run. */
  pubkey?: string;
}

// Results: public/data/results/*.json

/** Granularities at which two parallel changes can collide. */
export type Granularity = 'lines' | 'file' | 'function';

/** One point of a collision curve. */
export interface CollisionPoint {
  /** Number of parallel changes drawn. */
  n: number;
  /** Probability that at least one pair among the n collides, from 0 to 1. */
  p: number;
  /** Bounds of the confidence interval, when the producer computed one. */
  lo?: number;
  hi?: number;
}

/**
 * `results/collisions.json`: from the history replay, the probability that
 * some pair among N parallel changes collides, at three granularities.
 */
export interface CollisionResult {
  provenance: Provenance;
  /** Repository whose history was replayed. */
  repo: string;
  /** Number of sampled groups behind each point. */
  trials: number;
  /** Confidence level of lo and hi, for example 0.95. */
  confidence?: number;
  series: Array<{ granularity: Granularity; points: CollisionPoint[] }>;
  /** Method notes, one short paragraph each. */
  method: string[];
}

/** One way a replayed merge conflict turned out. */
export interface ConflictOutcome {
  key: string;
  label: string;
  count: number;
  /** One sentence on what the outcome means. */
  description?: string;
}

/**
 * `results/conflicts.json`: real merge conflicts from history, replayed
 * through the entity merge and broken down by outcome.
 */
export interface ConflictResult {
  provenance: Provenance;
  repo: string;
  /** Merges examined. */
  merges: number;
  /** Merges where Git reported a conflict. */
  conflicted: number;
  /** Outcomes of the conflicted merges. Counts add up to `conflicted`. */
  outcomes: ConflictOutcome[];
  method: string[];
}

/** One headline number for the home page. */
export interface KeyResult {
  id: string;
  /** What the number is, as a short sentence fragment. */
  label: string;
  value: number;
  /** How to print the value. "percent" expects a fraction from 0 to 1. */
  unit: 'percent' | 'times' | 'count' | 'usd';
  /** One line of context: the comparison, the sample size. */
  detail?: string;
  /** Path of the view that shows the full result, for example "/results". */
  href?: string;
}

/** `results/summary.json`: headline numbers, each traceable to a results file. */
export interface SummaryResult {
  provenance: Provenance;
  items: KeyResult[];
}

/** One published measurement of multi-agent speedup. */
export interface ScalingPoint {
  agents: number;
  /** Speedup over one agent. */
  speedup: number;
  /** Short name for the point's series, for example a paper or a system. */
  series: string;
  /** Full citation. */
  source: string;
  url?: string;
}

/** A fitted parameter pair for the scaling law. */
export interface ScalingFit {
  label: string;
  /** Contention: the share of work that is serialized. */
  sigma: number;
  /** Coupling: the cost of each pair of agents keeping consistent with each other. */
  kappa: number;
  note?: string;
}

/** `results/model.json`: published data points and fits for the Model view. */
export interface ModelData {
  provenance: Provenance;
  points: ScalingPoint[];
  fits?: ScalingFit[];
  method?: string[];
}

/**
 * `results/index.json`: the result files that exist. The build writes it
 * from the contents of `public/data/results/`, so nobody maintains it by
 * hand. The site asks for a result only when this list names its file.
 */
export interface ResultsIndex {
  files: string[];
}

/** File names under `public/data/results/`. */
export const RESULT_FILES = {
  collisions: 'collisions.json',
  conflicts: 'conflicts.json',
  summary: 'summary.json',
  model: 'model.json',
} as const;

// Measured results: public/data/measured/, copied from the repository's
// results/ folder by scripts/sync-results.ts. Their shapes belong to the
// experiments that write them, so the site reads them loosely and shows the
// fields it does not know as they are.

/** One file of `measured/index.json`. */
export interface MeasuredFile {
  /** Path under results/, for example "bench/48495396126.json". */
  path: string;
  bytes: number;
  sha256: string;
  modified: string;
}

/** `measured/index.json`: the measured files that exist. */
export interface MeasuredIndex {
  synced_at: string;
  files: MeasuredFile[];
}

/** `results/bench/<run>.json`, as written by experiments/bench. Every field may be absent. */
export interface BenchResult {
  schema?: string;
  /** What the number is and is not, in the producer's words. Shown as is. */
  label?: string;
  task?: string;
  candidate?: string;
  mode?: string;
  run_url?: string;
  run_id?: string;
  commit?: string;
  benchmark?: { repository?: string; tag?: string; commit?: string };
  judge_exit_code?: number | null;
  score?: {
    status?: string | null;
    correct?: boolean | null;
    claimable?: boolean | null;
    provisional?: boolean | null;
    speedup?: number | null;
    optim_score?: number | null;
  } | null;
  image_check?: {
    public_check_passed?: boolean | null;
    upstream_suites?: { success?: number; failed?: number; broken?: number; total?: number } | null;
  } | null;
  host?: { cpu_model?: string; logical_cpus?: number; os?: string; virtualization?: string } | null;
  workflow_run?: { createdAt?: string; conclusion?: string } | null;
}
