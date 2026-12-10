/**
 * Loading data files and telling "not there" apart from "broken".
 *
 * A static host answers a missing file with a 404, or with the page shell if
 * it has a catch-all rule. Both mean the dataset has not been produced yet,
 * which is a normal state for this site, so both are reported as "missing"
 * and the view shows its empty state.
 */

import { useEffect, useState } from 'react';

import { mapSnapshot, parseEventLog } from '../protocol/decode';
import { type Timeline, buildTimeline } from '../playback/timeline';
import { RESULT_FILES, type ResultsIndex, type RunIndex, type RunMeta } from './schema';

export type Loaded<T> =
  | { status: 'loading' }
  | { status: 'missing' }
  | { status: 'error'; message: string }
  | { status: 'ok'; data: T };

const cache = new Map<string, Promise<Loaded<unknown>>>();

async function fetchText(url: string): Promise<Loaded<string>> {
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json, text/plain' } });
    if (response.status === 404) return { status: 'missing' };
    if (!response.ok) return { status: 'error', message: `${url} answered ${response.status}` };
    const text = await response.text();
    // A catch-all rule serves the page shell for unknown paths.
    if (text.trimStart().startsWith('<')) return { status: 'missing' };
    return { status: 'ok', data: text };
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

/** Fetches and parses a JSON file once per page load. */
export function fetchJson<T>(url: string): Promise<Loaded<T>> {
  let pending = cache.get(url);
  if (!pending) {
    pending = fetchText(url).then((result): Loaded<unknown> => {
      if (result.status !== 'ok') return result;
      try {
        return { status: 'ok', data: JSON.parse(result.data) as unknown };
      } catch {
        return { status: 'error', message: `${url} is not valid JSON` };
      }
    });
    cache.set(url, pending);
  }
  return pending as Promise<Loaded<T>>;
}

/** A recorded run, ready to replay. */
export interface LoadedRun {
  meta: RunMeta;
  timeline: Timeline;
}

const runCache = new Map<string, Promise<Loaded<LoadedRun>>>();

export function fetchRun(id: string): Promise<Loaded<LoadedRun>> {
  let pending = runCache.get(id);
  if (!pending) {
    pending = (async (): Promise<Loaded<LoadedRun>> => {
      const base = `/data/runs/${encodeURIComponent(id)}`;
      const [meta, log] = await Promise.all([fetchJson<RunMeta>(`${base}/meta.json`), fetchText(`${base}/events.jsonl`)]);
      if (meta.status !== 'ok') return meta;
      if (log.status !== 'ok') return log;
      const map = mapSnapshot(meta.data.map);
      return { status: 'ok', data: { meta: meta.data, timeline: buildTimeline(parseEventLog(log.data), map) } };
    })();
    runCache.set(id, pending);
  }
  return pending;
}

function useLoaded<T>(key: string | null, load: (key: string) => Promise<Loaded<T>>): Loaded<T> {
  const [state, setState] = useState<{ key: string | null; value: Loaded<T> }>({ key, value: { status: 'loading' } });
  useEffect(() => {
    if (key === null) return;
    let live = true;
    void load(key).then((value) => {
      if (live) setState({ key, value });
    });
    return () => {
      live = false;
    };
  }, [key, load]);
  if (key === null) return { status: 'missing' };
  return state.key === key ? state.value : { status: 'loading' };
}

/** A JSON data file by URL. A null URL reads as missing. */
export function useJson<T>(url: string | null): Loaded<T> {
  return useLoaded<T>(url, fetchJson as (key: string) => Promise<Loaded<T>>);
}

/** A recorded run by id. A null id reads as missing. */
export function useRun(id: string | null): Loaded<LoadedRun> {
  return useLoaded(id, fetchRun);
}

export function useRunIndex(): Loaded<RunIndex> {
  return useJson<RunIndex>('/data/runs/index.json');
}

/**
 * A results file by its key in RESULT_FILES. The file is requested only when
 * the results index lists it, so a result that has not been produced yet
 * reads as missing without a failed request.
 */
export function useResult<T>(name: keyof typeof RESULT_FILES): Loaded<T> {
  const index = useJson<ResultsIndex>('/data/results/index.json');
  const listed = index.status === 'ok' && Array.isArray(index.data.files) && index.data.files.includes(RESULT_FILES[name]);
  const file = useJson<T>(listed ? `/data/results/${RESULT_FILES[name]}` : null);
  if (index.status === 'loading') return { status: 'loading' };
  if (index.status === 'error') return index;
  return file;
}
