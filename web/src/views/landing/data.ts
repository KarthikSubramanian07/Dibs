/**
 * What the home page reads out of the result files. Pure functions over
 * parsed JSON: every one returns null (or an empty list) when the file is
 * missing a field, so the page shows "not run yet" instead of a made-up
 * number.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

function obj(value: unknown): JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

// The published headcount table.

export interface HeadcountPoint {
  agents: number;
  speedup: number;
  cost: number;
}

export interface Headcount {
  task: string;
  subtitle: string;
  model: string;
  points: HeadcountPoint[];
  solo: HeadcountPoint;
  largest: HeadcountPoint;
  /** Largest team's speedup over one agent's, minus one: 0.0145 is 1.45 percent more. */
  speedupGain: number;
  /** Largest team's cost over one agent's. */
  costRatio: number;
  source: { publisher: string; title: string; date: string; url: string };
}

/** One task and model from published/frontier_headcount.json, or null if it is not there. */
export function headcount(doc: unknown, task = 'git', modelKey = 'opus'): Headcount | null {
  const root = obj(doc);
  const source = obj(root?.['source']);
  const rows = Array.isArray(root?.['rows']) ? (root['rows'] as Json[]) : [];
  const mine = rows.map(obj).filter((row): row is JsonObject => row !== null && row['task'] === task && row['model_key'] === modelKey);
  const points = mine
    .map((row) => ({ agents: num(row['agents']), speedup: num(row['median_speedup_x']), cost: num(row['cost_usd']) }))
    .filter((p): p is HeadcountPoint => p.agents !== null && p.speedup !== null && p.cost !== null)
    .sort((a, b) => a.agents - b.agents);
  const solo = points.find((p) => p.agents === 1);
  const largest = points.at(-1);
  const first = mine[0];
  if (!solo || !largest || largest === solo || !first || !source) return null;
  const publisher = str(source['publisher']);
  const title = str(source['title']);
  const date = str(source['date']);
  const url = str(source['url']);
  if (!publisher || !title || !date || !url) return null;
  return {
    task,
    subtitle: str(first['task_subtitle']) ?? '',
    model: str(first['model']) ?? modelKey,
    points,
    solo,
    largest,
    speedupGain: largest.speedup / solo.speedup - 1,
    costRatio: largest.cost / solo.cost,
    source: { publisher, title, date, url },
  };
}

// Agent capacity.

export type Grain = 'file' | 'function';

export interface CapacityRow {
  repo: string;
  grain: Grain;
  /** Changes in the replayed history, when known. */
  changes: number | null;
  /** Pair overlap: chance that two changes made at the same time share a unit. */
  q: number | null;
  /** Largest team below a 50 percent chance that some pair collides, closed form. */
  at50: number | null;
  /** Largest team below a 10 percent chance, closed form. */
  at10: number | null;
  /** From measured windows of real history: at least this many, fewer than `below`. */
  windows50: { atLeast: number; below: number | null } | null;
  /** Where the row came from: the capacity model or the replay fleet's measured curve only. */
  basis: 'derived' | 'measured windows';
  synthetic: boolean;
}

function capacityAgents(capacity: unknown, key: string): number | null {
  return num(obj(obj(capacity)?.[key])?.['agents']);
}

/** Rows of results/model/capacity.json, one per repository and grain. */
export function capacityRows(doc: unknown): CapacityRow[] {
  const repos = obj(doc)?.['repositories'];
  if (!Array.isArray(repos)) return [];
  const rows: CapacityRow[] = [];
  for (const item of repos) {
    const repo = obj(item);
    const name = str(repo?.['repo']);
    const grains = obj(repo?.['grains']);
    if (!repo || !name || !grains) continue;
    for (const grain of ['file', 'function'] as const) {
      const g = obj(grains[grain]);
      const headline = obj(g?.['headline']);
      if (!g || !headline) continue;
      const cap = headline['capacity'];
      const windows = obj(obj(obj(g['measured_windows'])?.['capacity'])?.['50%']);
      const atLeast = num(windows?.['at_least']);
      rows.push({
        repo: name,
        grain,
        changes: num(repo['changes']),
        q: num(headline['q']),
        at50: capacityAgents(cap, '50%'),
        at10: capacityAgents(cap, '10%'),
        windows50: atLeast === null ? null : { atLeast, below: num(windows?.['below']) },
        basis: 'derived',
        synthetic: repo['synthetic'] === true,
      });
    }
  }
  return rows;
}

/**
 * The largest measured team size whose chance of a collision stays at or
 * below `threshold`, and the next measured size, from a fleet curve keyed by
 * team size. Null when even the smallest size is above it.
 */
export function windowCapacity(curve: unknown, threshold = 0.5): { atLeast: number; below: number | null } | null {
  const points = Object.entries(obj(curve) ?? {})
    .map(([n, point]) => ({ n: Number(n), p: num(obj(point)?.['p']) }))
    .filter((point): point is { n: number; p: number } => Number.isFinite(point.n) && point.p !== null)
    .sort((a, b) => a.n - b.n);
  let atLeast: number | null = null;
  let below: number | null = null;
  for (const point of points) {
    if (point.p <= threshold) atLeast = point.n;
    else {
      below = point.n;
      break;
    }
  }
  return atLeast === null ? null : { atLeast, below };
}

/** Rows of results/replay/fleet/summary.json: the measured collision curves of each repository. */
export function fleetRows(doc: unknown): CapacityRow[] {
  const repos = obj(doc)?.['repos'];
  if (!Array.isArray(repos)) return [];
  const rows: CapacityRow[] = [];
  for (const item of repos) {
    const repo = obj(item);
    const name = str(repo?.['repo']);
    const collisions = obj(repo?.['collisions']);
    if (!repo || !name || !collisions) continue;
    const changes = num(obj(repo['git'])?.['records']) ?? num(repo['merges_extracted']);
    for (const grain of ['file', 'function'] as const) {
      const curve = obj(collisions[grain]);
      const two = num(obj(curve?.['2'])?.['p']);
      const windows = windowCapacity(curve);
      if (!curve || (two === null && !windows)) continue;
      rows.push({ repo: name, grain, changes, q: two, at50: null, at10: null, windows50: windows, basis: 'measured windows', synthetic: false });
    }
  }
  return rows;
}

/** Capacity rows from both files; a repository the capacity model covers is not repeated from the fleet. */
export function allCapacityRows(capacity: unknown, fleet: unknown): CapacityRow[] {
  const derived = capacityRows(capacity);
  const covered = new Set(derived.map((row) => row.repo.replace(/^.*\//, '').toLowerCase()));
  const measured = fleetRows(fleet).filter((row) => !covered.has(row.repo.replace(/^.*\//, '').toLowerCase()));
  return [...derived, ...measured];
}

// Small headlines for the results strip.

/** How many TLC configurations came out as their row said they must. */
export function tlaHeadline(doc: unknown): { expected: number; total: number } | null {
  const configurations = obj(doc)?.['configurations'];
  if (!Array.isArray(configurations) || configurations.length === 0) return null;
  const expected = configurations.filter((c) => obj(c)?.['as_expected'] === true).length;
  return { expected, total: configurations.length };
}

/** Median absolute error of each law when it predicts the 32 agent point it was not shown, in percent. */
export function heldOutHeadline(doc: unknown): { law: string; medianPct: number }[] {
  const held = obj(obj(doc)?.['held_out_N32']);
  if (!held) return [];
  const names: Record<string, string> = { collision: 'Collision law', amdahl: 'Amdahl', usl: 'USL' };
  return Object.entries(names).flatMap(([key, law]) => {
    const median = num(obj(held[key])?.['median_abs_pct']);
    return median === null ? [] : [{ law, medianPct: median }];
  });
}

/** Benchmark runs that passed the task's own public check, and how many runs there are. */
export function benchHeadline(docs: unknown[]): { passed: number; total: number } | null {
  if (docs.length === 0) return null;
  const passed = docs.filter((doc) => obj(obj(doc)?.['image_check'])?.['public_check_passed'] === true || obj(obj(doc)?.['score'])?.['correct'] === true).length;
  return { passed, total: docs.length };
}
