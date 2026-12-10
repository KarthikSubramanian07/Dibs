/**
 * What the home page reads out of the result files. Pure functions over
 * parsed JSON: every one returns null (or an empty list) when the file is
 * missing a field, so the page shows "not run yet" instead of a made-up
 * number.
 */

import type { CollideCell, CollideDigest, ConflictsDigest, FleetDigest, RepoDigest, ReplayDigest } from '../../data/replay';
import { formatCount } from '../../format';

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

/**
 * The published bill the page leads with, written out so the headline is in
 * the prerendered HTML. data.test.ts checks every figure against
 * model/data/frontier_headcount.csv, so it cannot drift from the source.
 */
export const BILL = {
  solo: { agents: 1, speedup: '1.269x', cost: '$5.25' },
  team: { agents: 32, speedup: '1.287x', cost: '$202.75' },
  model: 'Claude Opus 5.5',
  task: 'Git',
  source: {
    publisher: 'Replit Frontier',
    title: 'Throwing Headcount at the Problem',
    date: '2026-11-19',
    url: 'https://frontier.replit.com/throwing-headcount-at-the-problem/',
  },
} as const;

// How often changes in flight share a unit, by repository.

export type Grain = 'file' | 'function';

export interface GrainHeadcount {
  /** Largest team for which the chance that some two share a unit stays at or below one in two. */
  at50: number;
  at10: number;
  /** Range of at50 over the interval of the pair overlap. */
  range50: [number, number] | null;
  range10: [number, number] | null;
  /** Measured chance that two changes merged next to each other share a unit. */
  q: number | null;
}

export interface ShareRow {
  repo: string;
  /** Mainline merges replayed into the curves. */
  merges: number | null;
  /** All merges in the history, when known. */
  mergesInHistory: number | null;
  /** Whether the whole history was replayed, or a sample. */
  wholeHistory: boolean | null;
  sampleNote: string | null;
  span: [string, string] | null;
  runUrl: string | null;
  file: GrainHeadcount | null;
  function: GrainHeadcount | null;
  /** Which file the row came from. */
  basis: 'fleet' | 'capacity';
}

function pair(value: unknown): [number, number] | null {
  if (!Array.isArray(value)) return null;
  const [a, b] = value as unknown[];
  const lo = num(a);
  const hi = num(b);
  return lo === null || hi === null ? null : [lo, hi];
}

function spanOf(value: unknown): [string, string] | null {
  if (!Array.isArray(value)) return null;
  const [a, b] = value as unknown[];
  const from = str(a);
  const to = str(b);
  return from && to ? [from, to] : null;
}

function grainOf(value: unknown): GrainHeadcount | null {
  const g = obj(value);
  const at50 = num(g?.['headcount_50']);
  const at10 = num(g?.['headcount_10']);
  if (!g || at50 === null || at10 === null) return null;
  return { at50, at10, range50: pair(g['headcount_50_range']), range10: pair(g['headcount_10_range']), q: num(g['pair_overlap']) };
}

/** Rows of results/replay/fleet/headcount.json, one per replayed repository. */
export function headcountRows(doc: unknown): ShareRow[] {
  const repos = obj(doc)?.['repositories'];
  if (!Array.isArray(repos)) return [];
  return repos.flatMap((item): ShareRow[] => {
    const repo = obj(item);
    const name = str(repo?.['repo']);
    if (!repo || !name) return [];
    const file = grainOf(repo['file']);
    const fn = grainOf(repo['function']);
    if (!file && !fn) return [];
    return [
      {
        repo: name,
        merges: num(repo['mainline_topics_in_curves']) ?? num(repo['mainline_merges_extracted']) ?? num(repo['topics_used']),
        mergesInHistory: num(repo['merges_in_history']),
        wholeHistory: typeof repo['whole_history'] === 'boolean' ? repo['whole_history'] : null,
        sampleNote: str(repo['sample_note']),
        span: spanOf(repo['span']),
        runUrl: str(repo['run_url']),
        file,
        function: fn,
        basis: 'fleet',
      },
    ];
  });
}

function capacityGrain(value: unknown): GrainHeadcount | null {
  const headline = obj(obj(value)?.['headline']);
  const cap = obj(headline?.['capacity']);
  const at50 = num(obj(cap?.['50%'])?.['agents']);
  const at10 = num(obj(cap?.['10%'])?.['agents']);
  if (!headline || at50 === null || at10 === null) return null;
  return { at50, at10, range50: pair(obj(cap?.['50%'])?.['range']), range10: pair(obj(cap?.['10%'])?.['range']), q: num(headline['q']) };
}

/** The Git entry of results/model/capacity.json, as a row, for when the fleet has not reported yet. */
export function capacityRow(doc: unknown, repoName = 'git'): ShareRow | null {
  const repos = obj(doc)?.['repositories'];
  if (!Array.isArray(repos)) return null;
  const repo = repos.map(obj).find((item) => item !== null && item['repo'] === repoName);
  if (!repo || repo['synthetic'] === true) return null;
  const grains = obj(repo['grains']);
  const file = capacityGrain(grains?.['file']);
  const fn = capacityGrain(grains?.['function']);
  if (!file && !fn) return null;
  return {
    repo: repoName,
    merges: num(repo['changes']),
    mergesInHistory: null,
    wholeHistory: null,
    sampleNote: null,
    span: null,
    runUrl: null,
    file,
    function: fn,
    basis: 'capacity',
  };
}

/** The fleet rows when there are any, the capacity model's Git row otherwise. */
export function shareRows(headcount: unknown, capacity: unknown): ShareRow[] {
  const fleet = headcountRows(headcount);
  if (fleet.length > 0) return fleet;
  const git = capacityRow(capacity);
  return git ? [git] : [];
}

export type ShareSort = 'function' | 'file' | 'merges' | 'repo';

/**
 * Rows matching the query, ranked. By default the repository where the most
 * agents fit at the function level comes first; ties go to the larger history.
 */
export function rankRows(rows: ShareRow[], query = '', sort: ShareSort = 'function'): ShareRow[] {
  const needle = query.trim().toLowerCase();
  const kept = needle === '' ? rows : rows.filter((row) => row.repo.toLowerCase().includes(needle));
  const merges = (row: ShareRow) => row.merges ?? -1;
  const by = (grain: Grain) => (a: ShareRow, b: ShareRow) =>
    (b[grain]?.at50 ?? -1) - (a[grain]?.at50 ?? -1) || (b[grain]?.at10 ?? -1) - (a[grain]?.at10 ?? -1) || merges(b) - merges(a);
  const order: Record<ShareSort, (a: ShareRow, b: ShareRow) => number> = {
    function: by('function'),
    file: by('file'),
    merges: (a, b) => merges(b) - merges(a),
    repo: (a, b) => a.repo.localeCompare(b.repo),
  };
  return [...kept].sort((a, b) => order[sort](a, b) || a.repo.localeCompare(b.repo));
}

/** The short name of a repository: git/git is git, numpy/numpy is numpy. */
export function shortName(repo: string): string {
  return repo.replace(/^.*\//, '').toLowerCase();
}

/** One line on how much of the fleet is in. */
export function fleetStatus(fleet: FleetDigest | null, rows: ShareRow[]): string {
  if (rows.length > 0 && rows.every((row) => row.basis === 'capacity'))
    return 'Only Git so far, from the capacity model. The replay fleet has not reported yet.';
  const t = fleet?.totals;
  if (!t || t.replayed === null) return `${rows.length} ${rows.length === 1 ? 'repository' : 'repositories'} replayed so far.`;
  const parts = [`${t.replayed} of ${t.listed ?? '?'} listed repositories are in`];
  if (t.merges !== null) parts[0] += `, ${formatCount(t.merges)} merges extracted`;
  const rest: string[] = [];
  if (t.counted_only) rest.push(`${t.counted_only} more are counted and not yet replayed`);
  if (t.dropped) rest.push(`${t.dropped} were dropped, each with its reason in the fleet summary`);
  if (t.failed) rest.push(`${t.failed} failed`);
  return `${parts.join('')}. ${rest.length > 0 ? `${rest.join(', ')}. ` : ''}The site shows whatever had finished when it was built.`;
}

// The merge engines on the files Git could not merge.

export interface EngineRow {
  repo: string;
  files: number;
  /** Clean merges by engine, in the order the page shows them. */
  engines: { engine: string; clean: number; matched: number; share: number }[];
  /** Files in languages dibs parses, and how many had the same function changed on both sides. */
  sameFunction: { files: number; bothSides: number; share: number } | null;
}

const ENGINE_ORDER = ['mergiraf', 'weave', 'dibs'];

export function engineRow(
  repo: string,
  counts: { files: number; clean: Record<string, number>; matched: Record<string, number> } | null,
  same: { files: number; both_sides: number } | null = null,
): EngineRow | null {
  if (!counts || counts.files <= 0) return null;
  const engines = ENGINE_ORDER.filter((engine) => counts.clean[engine] !== undefined).map((engine) => {
    const clean = counts.clean[engine] ?? 0;
    return { engine, clean, matched: counts.matched[engine] ?? 0, share: clean / counts.files };
  });
  if (engines.length === 0) return null;
  return {
    repo,
    files: counts.files,
    engines,
    sameFunction: same && same.files > 0 ? { files: same.files, bothSides: same.both_sides, share: same.both_sides / same.files } : null,
  };
}

/** One row per repository of the replay digest, then the fleet's total. */
export function engineRows(replay: ReplayDigest | null, fleet: FleetDigest | null): EngineRow[] {
  const rows: EngineRow[] = [];
  for (const repo of replay?.repositories ?? []) {
    const row = engineRow(repo.repo, repo.engines, repo.same_function);
    if (row) rows.push(row);
  }
  const all = fleet ? engineRow(`All ${fleet.totals.replayed ?? fleet.repositories.length} fleet repositories`, fleet.engines) : null;
  if (all) rows.push(all);
  return rows;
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
  const passed = docs.filter(
    (doc) => obj(obj(doc)?.['image_check'])?.['public_check_passed'] === true || obj(obj(doc)?.['score'])?.['correct'] === true,
  ).length;
  return { passed, total: docs.length };
}

/** The distinct states TLC explored for the main configuration of the protocol, when it came out as it must. */
export function tlaStates(doc: unknown): { states: number; configurations: number; config: string } | null {
  const configurations = obj(doc)?.['configurations'];
  if (!Array.isArray(configurations)) return null;
  const main = configurations.map(obj).find((c) => c?.['configuration'] === 'Dibs');
  const states = num(main?.['distinct_states']);
  if (!main || states === null || main['as_expected'] !== true || main['result'] !== 'ok') return null;
  return { states, configurations: configurations.length, config: 'Dibs' };
}

export interface ScaleFact {
  key: string;
  value: number;
  label: string;
  detail: string;
  /** How the number was taken, in full. */
  note: string;
  file: string;
}

/** The scale of the work, each number copied from a results file or the build-time count of the repository. */
export function scaleFacts(fleet: FleetDigest | null, tla: unknown, repo: RepoDigest | null, conflicts: ConflictsDigest | null = null): ScaleFact[] {
  const facts: ScaleFact[] = [];
  const merges = fleet?.totals.merges ?? null;
  const replayed = fleet?.totals.replayed ?? null;
  if (merges !== null && merges > 0 && replayed !== null && replayed > 0) {
    const file = 'results/replay/fleet/summary.json';
    facts.push({
      key: 'merges',
      value: merges,
      label: 'merges from real history',
      detail: `extracted from ${formatCount(replayed)} open source codebases`,
      note: `Mainline merges extracted from the history of ${formatCount(replayed)} repositories and measured function by function.`,
      file,
    });
    const full = conflicts?.every_merge ?? null;
    facts.push(
      full && full.repos > 0
        ? {
            key: 'codebases',
            value: full.repos,
            label: 'codebases replayed',
            detail: 'every merge, through Git and dibs',
            note: `Repositories whose every merge with a file changed on both sides was merged again by Git and by dibs, of ${formatCount(replayed)} extracted. The rest are still on samples.`,
            file: 'results/replay/fleet/conflicts.json',
          }
        : {
            key: 'codebases',
            value: replayed,
            label: 'codebases',
            detail: 'histories extracted',
            note: `Repositories whose history was extracted, of ${formatCount(fleet?.totals.listed ?? replayed)} listed.`,
            file,
          },
    );
  }
  const checked = tlaStates(tla);
  if (checked) {
    facts.push({
      key: 'states',
      value: checked.states,
      label: 'protocol states checked',
      detail: 'by TLC, with no property broken',
      note: `Distinct states TLC explored in the TLA+ model of claims, the gate and leases, within its bounds; ${checked.configurations} configurations came out as they must.`,
      file: 'results/tla/summary.json',
    });
  }
  if (repo && repo.tests_total > 0) {
    const file = `the repository${repo.commit ? ` at ${repo.commit}` : ''}`;
    facts.push({ key: 'tests', value: repo.tests_total, label: 'tests', detail: 'in Rust, Go, TypeScript and Python', note: repo.rules.tests, file });
    facts.push({
      key: 'lines',
      value: repo.lines_total,
      label: 'lines of source',
      detail: 'Rust, Go, TypeScript, Python, TLA+',
      note: repo.rules.lines,
      file,
    });
  }
  return facts;
}

/** A share as a percentage with one decimal, so 0.9576 reads 95.8%. */
export function percentOne(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

export interface ConflictFacts {
  /** Of the real conflicts in files dibs parses, the share that were two changes to one function or other named entity. */
  share: number;
  same: number;
  parsed: number;
  repos: number;
  /** The file's 95% interval for the share, resampling repositories, when it gives one. */
  interval: [number, number] | null;
  /** True when every merge of every counted repository was replayed; false when the figure leans on sampled merges. */
  everyMerge: boolean;
  /** Repositories still on samples: left out of an every-merge figure, or sampled inside a preliminary one. */
  pending: number;
  /** When both sides changed one entity, how often Git merged it cleanly anyway. */
  gitClean: { share: number; clean: number; overlaps: number } | null;
}

/** The same-function share of real conflicts, from the every-merge pool when the file has one, or null when it has neither pool. */
export function conflictFacts(digest: ConflictsDigest | null): ConflictFacts | null {
  if (!digest) return null;
  const full = digest.every_merge && digest.every_merge.real_conflicts_parsed > 0 ? digest.every_merge : null;
  const pool = full ?? (digest.with_samples && digest.with_samples.real_conflicts_parsed > 0 ? digest.with_samples : null);
  if (!pool) return null;
  return {
    share: pool.real_conflicts_same_entity / pool.real_conflicts_parsed,
    same: pool.real_conflicts_same_entity,
    parsed: pool.real_conflicts_parsed,
    repos: pool.repos,
    interval: pool.share_lo !== null && pool.share_hi !== null ? [pool.share_lo, pool.share_hi] : null,
    everyMerge: pool === full,
    pending: digest.repos_sampled,
    gitClean:
      pool.same_entity_overlaps > 0
        ? { share: pool.same_entity_overlaps_git_clean / pool.same_entity_overlaps, clean: pool.same_entity_overlaps_git_clean, overlaps: pool.same_entity_overlaps }
        : null,
  };
}

export const ARM_NAMES: Record<string, string> = { none: 'Plain Git', claims: 'Claims only', gate: 'Gate only', both: 'Claims and the gate' };
const ARM_ORDER = ['none', 'claims', 'gate', 'both'];

export interface CollideTable {
  /** One column per team size and seed, smallest team first. */
  columns: { agents: number; seed: number }[];
  rows: { arm: string; label: string; cells: (CollideCell | null)[] }[];
  /** Plain Git against claims and the gate at the largest team, when both ran. */
  headline: { agents: number; none: CollideCell; both: CollideCell } | null;
}

/** The team experiment as a table of arms by team size and seed. */
export function collideTable(digest: CollideDigest | null): CollideTable | null {
  const cells = digest?.cells.filter((cell) => cell.wasted_share !== null) ?? [];
  if (cells.length === 0) return null;
  const keys = [...new Set(cells.map((cell) => `${cell.agents}:${cell.seed}`))];
  const columns = keys.map((key) => ({ agents: Number(key.split(':')[0]), seed: Number(key.split(':')[1]) })).sort((a, b) => a.agents - b.agents || a.seed - b.seed);
  const arms = [...new Set(cells.map((cell) => cell.arm))].sort((a, b) => (ARM_ORDER.indexOf(a) + 99) % 99 - (ARM_ORDER.indexOf(b) + 99) % 99);
  const find = (arm: string, agents: number, seed: number) => cells.find((cell) => cell.arm === arm && cell.agents === agents && cell.seed === seed) ?? null;
  const rows = arms.map((arm) => ({ arm, label: ARM_NAMES[arm] ?? arm, cells: columns.map((column) => find(arm, column.agents, column.seed)) }));
  const largest = Math.max(...columns.map((column) => column.agents));
  const at = cells.filter((cell) => cell.agents === largest);
  const none = at.find((cell) => cell.arm === 'none');
  const both = at.find((cell) => cell.arm === 'both');
  const single = new Set(at.map((cell) => cell.seed)).size === 1;
  return { columns, rows, headline: none && both && single ? { agents: largest, none, both } : null };
}
