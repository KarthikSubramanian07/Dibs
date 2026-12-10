import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { type MeasuredIndex, frontierJson, parseCsv, sync, wanted } from './sync-results';

function put(root: string, path: string, body: string) {
  const full = join(root, path);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, body);
}

describe('sync-results', () => {
  it('picks only the files the site reads', () => {
    expect(wanted('replay/summary.json')).toBe(false);
    expect(wanted('replay/git.json')).toBe(false);
    expect(wanted('replay/fleet/headcount.json')).toBe(true);
    expect(wanted('tla/summary.json')).toBe(true);
    expect(wanted('model/fit.json')).toBe(true);
    expect(wanted('bench/123.json')).toBe(true);
    expect(wanted('runs/index.json')).toBe(true);
    expect(wanted('runs/live-1/events.jsonl')).toBe(true);
    expect(wanted('replay/fleet/summary.json')).toBe(false);
    expect(wanted('replay/fleet/git__git.json')).toBe(false);
    expect(wanted('replay/merges.jsonl')).toBe(false);
    expect(wanted('model/deep/fit.json')).toBe(false);
    expect(wanted('runs/../x/meta.json')).toBe(false);
    expect(wanted('secrets.json')).toBe(false);
  });

  it('copies what exists, lists it with digests and leaves out broken JSON', () => {
    const results = mkdtempSync(join(tmpdir(), 'dibs-results-'));
    const out = mkdtempSync(join(tmpdir(), 'dibs-measured-'));
    put(results, 'bench/1.json', '{"schema":"x"}');
    put(results, 'tla/summary.json', '{"ok": tru');
    put(results, 'replay/merges.jsonl', 'not copied');
    const { index, skipped } = sync(results, out);
    expect(index.files.map((file) => file.path)).toEqual(['bench/1.json']);
    expect(index.files[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(skipped).toEqual(['tla/summary.json']);
    const written = JSON.parse(readFileSync(join(out, 'index.json'), 'utf8')) as MeasuredIndex;
    expect(written.files).toHaveLength(1);
    expect(readFileSync(join(out, 'bench/1.json'), 'utf8')).toBe('{"schema":"x"}');
  });

  it('sends a small digest of the replay summaries instead of the files themselves', () => {
    const results = mkdtempSync(join(tmpdir(), 'dibs-results-'));
    const out = mkdtempSync(join(tmpdir(), 'dibs-measured-'));
    put(results, 'replay/summary.json', JSON.stringify({ repositories: [{ repo: 'git', unit_touches: { 'a.c': 1 } }] }));
    put(results, 'replay/fleet/summary.json', '{"total": {"repos_replayed": 3}, "repositories": []}');
    put(results, 'replay/fleet/headcount.json', '{"repositories": []}');
    put(results, 'tasksurface/summary.json', '{"verdict": "pending"');
    const { index, skipped } = sync(results, out);
    expect(index.files.map((file) => file.path).sort()).toEqual(['replay/digest.json', 'replay/fleet/digest.json', 'replay/fleet/headcount.json']);
    expect(skipped).toEqual(['tasksurface/summary.json']);
    const digest = JSON.parse(readFileSync(join(out, 'replay/digest.json'), 'utf8')) as {
      from: { file: string; sha256: string };
      repositories: unknown[];
    };
    expect(digest.from.file).toBe('results/replay/summary.json');
    expect(digest.from.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(digest)).not.toContain('a.c');
  });

  it('writes the task surface digest once its files appear', () => {
    const results = mkdtempSync(join(tmpdir(), 'dibs-results-'));
    const out = mkdtempSync(join(tmpdir(), 'dibs-measured-'));
    put(results, 'tasksurface/prereg.json', '{"recorded_at": "2026-12-09T00:00:00Z"}');
    sync(results, out);
    const doc = JSON.parse(readFileSync(join(out, 'tasksurface/digest.json'), 'utf8')) as { verdict: string | null; prereg_recorded_at: string };
    expect(doc).toMatchObject({ verdict: null, prereg_recorded_at: '2026-12-09T00:00:00Z' });
  });

  it('writes an empty list when there is no results folder', () => {
    const out = mkdtempSync(join(tmpdir(), 'dibs-measured-'));
    const { index } = sync(join(out, 'nowhere'), out);
    expect(index.files).toEqual([]);
  });
  it('reads CSV with quoted fields, commas inside quotes and doubled quotes', () => {
    expect(parseCsv('a,b\n"x, y","say ""hi"""\r\n\n1,2\n')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['1', '2'],
    ]);
  });

  it('turns the published headcount table into records with its source', () => {
    const doc = frontierJson('task,task_subtitle,agents,cost_usd\ngit,"History change summary, 7 Intel workloads",32,202.75\n');
    expect(doc.kind).toBe('published');
    expect(doc.source.title).toBe('Throwing Headcount at the Problem');
    expect(doc.rows).toEqual([{ task: 'git', task_subtitle: 'History change summary, 7 Intel workloads', agents: 32, cost_usd: 202.75 }]);
  });

  it('adds the published table when model/data sits next to the results folder', () => {
    const root = mkdtempSync(join(tmpdir(), 'dibs-root-'));
    const out = mkdtempSync(join(tmpdir(), 'dibs-measured-'));
    put(root, 'model/data/frontier_headcount.csv', 'task,agents\ngit,1\n');
    mkdirSync(join(root, 'results'));
    const { index } = sync(join(root, 'results'), out);
    expect(index.files.map((file) => file.path)).toEqual(['published/frontier_headcount.json']);
    const doc = JSON.parse(readFileSync(join(out, 'published/frontier_headcount.json'), 'utf8')) as { rows: unknown[] };
    expect(doc.rows).toEqual([{ task: 'git', agents: 1 }]);
  });
});
