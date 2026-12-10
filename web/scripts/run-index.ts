/**
 * The list of bundled runs, `public/data/runs/index.json`, is written by more
 * than one script: the simulator writes its two runs and the house recorder
 * writes its one. Each replaces its own entries and keeps the rest, and
 * recorded runs are listed before simulated ones, so a view that opens on
 * the first run opens on a real one.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import type { RunIndex, RunPair, RunSummary } from '../src/data/schema.ts';

/** Recorded first, then the rest, each group in the order given. */
export function orderRuns(runs: RunSummary[]): RunSummary[] {
  const real = runs.filter((run) => run.provenance.kind !== 'synthetic');
  return [...real, ...runs.filter((run) => run.provenance.kind === 'synthetic')];
}

/** `index` with `runs` and `pairs` put in place of any entries with the same ids. */
export function mergeIndex(index: RunIndex, runs: RunSummary[], pairs: RunPair[] = []): RunIndex {
  const runIds = new Set(runs.map((run) => run.id));
  const pairIds = new Set(pairs.map((pair) => pair.id));
  const kept = index.runs.filter((run) => !runIds.has(run.id));
  // A new run takes the place of the one it replaces; a run that is new to the list goes after the others.
  const merged = index.runs.map((run) => runs.find((item) => item.id === run.id) ?? run).filter((run) => runIds.has(run.id) || kept.includes(run));
  for (const run of runs) if (!merged.some((item) => item.id === run.id)) merged.push(run);
  return {
    runs: orderRuns(merged),
    pairs: [...index.pairs.filter((pair) => !pairIds.has(pair.id)), ...pairs],
  };
}

/** Reads the index at `path` (empty when absent), merges, and writes it back. */
export function updateIndex(path: string, runs: RunSummary[], pairs: RunPair[] = []): RunIndex {
  const current: RunIndex = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as RunIndex) : { runs: [], pairs: [] };
  const next = mergeIndex({ runs: current.runs ?? [], pairs: current.pairs ?? [] }, runs, pairs);
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** The index entry for a run, from its meta and its event lines. */
export function summaryOf(meta: Omit<RunSummary, 'events' | 'duration_ms'>, lines: string[]): RunSummary {
  const ts = (line: string | undefined) => Date.parse((line ? (JSON.parse(line) as { ts?: string }).ts : '') ?? '');
  const first = ts(lines[0]);
  const last = ts(lines.at(-1));
  return {
    id: meta.id,
    title: meta.title,
    arm: meta.arm,
    agents: meta.agents,
    events: lines.length,
    duration_ms: Number.isFinite(first) && Number.isFinite(last) ? last - first : 0,
    provenance: meta.provenance,
  };
}
