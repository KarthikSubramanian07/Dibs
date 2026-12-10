import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { type MeasuredIndex, sync, wanted } from './sync-results';

function put(root: string, path: string, body: string) {
  const full = join(root, path);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, body);
}

describe('sync-results', () => {
  it('picks only the files the site reads', () => {
    expect(wanted('replay/summary.json')).toBe(true);
    expect(wanted('tla/summary.json')).toBe(true);
    expect(wanted('model/fit.json')).toBe(true);
    expect(wanted('bench/123.json')).toBe(true);
    expect(wanted('runs/index.json')).toBe(true);
    expect(wanted('runs/live-1/events.jsonl')).toBe(true);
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

  it('writes an empty list when there is no results folder', () => {
    const out = mkdtempSync(join(tmpdir(), 'dibs-measured-'));
    const { index } = sync(join(out, 'nowhere'), out);
    expect(index.files).toEqual([]);
  });
});
