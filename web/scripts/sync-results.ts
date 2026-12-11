/**
 * Copies the measured results of the other experiments into the site.
 *
 *   node scripts/sync-results.ts [RESULTS_DIR] [OUT_DIR]
 *
 * RESULTS_DIR defaults to ../results (the repository's results folder) and
 * OUT_DIR to public/data/measured. Only these files are copied, and only when
 * they exist:
 *
 *   model/*.json                 fits of the scaling model
 *   tla/summary.json             the TLA+ model check
 *   bench/*.json                 benchmark runs
 *   replay/fleet/headcount.json  derived headcounts of each replayed repository
 *   runs/index.json              recorded runs, with runs/<id>/meta.json and events.jsonl
 *
 * Three result files are too large or too detailed to send to a browser, so
 * the site gets a small digest of each instead (see replay-digest.ts):
 *
 *   replay/summary.json        becomes replay/digest.json
 *   replay/fleet/summary.json  becomes replay/fleet/digest.json
 *   replay/fleet/conflicts.json  becomes replay/fleet/conflicts-digest.json
 *   collide/summary.json       becomes collide/digest.json
 *   collide/run2/summary.json  becomes collide/run2-digest.json
 *   collide/run3/summary.json  becomes collide/run3-digest.json
 *   tasksurface/summary.json   becomes tasksurface/digest.json, with prereg.json
 *
 * It also turns the published table the scaling model reads,
 * model/data/frontier_headcount.csv next to RESULTS_DIR, into
 * published/frontier_headcount.json, so the home page can quote it with its
 * source. Those are someone else's numbers and the file says so.
 *
 * It then writes OUT_DIR/index.json, the list of what was copied, with sizes
 * and SHA-256 digests. The site reads a measured file only when this list
 * names it, and says "not run yet" otherwise. Nothing is ever filled in.
 *
 * The copy is rebuilt from scratch every time, so a result that was removed
 * from RESULTS_DIR disappears from the site too.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { type Source, collideDigest, collideRun2Digest, conflictsDigest, fleetDigest, replayDigest, taskSurfaceDigest } from './replay-digest.ts';
import { repoDigest } from './repo-digest.ts';

export interface MeasuredFile {
  /** Path under the results folder, with forward slashes. */
  path: string;
  bytes: number;
  sha256: string;
  /** Modification time of the source file, ISO 8601. */
  modified: string;
}

export interface MeasuredIndex {
  /** When this list was written. */
  synced_at: string;
  files: MeasuredFile[];
}

/** Which files under the results folder the site reads. */
export function wanted(path: string): boolean {
  if (path === 'replay/fleet/headcount.json' || path === 'tla/summary.json' || path === 'runs/index.json') return true;
  if (/^(model|bench)\/[^/]+\.json$/.test(path)) return true;
  return /^runs\/[A-Za-z0-9][A-Za-z0-9._-]*\/(meta\.json|events\.jsonl)$/.test(path);
}

function walk(root: string, at = root): string[] {
  if (!existsSync(at)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(at, { withFileTypes: true })) {
    const full = join(at, entry.name);
    if (entry.isDirectory()) found.push(...walk(root, full));
    else if (entry.isFile()) found.push(relative(root, full).split('\\').join('/'));
  }
  return found;
}

/** JSON files must parse. A half-written file is left out rather than shown broken. */
function readable(full: string, path: string): boolean {
  if (!path.endsWith('.json')) return true;
  try {
    JSON.parse(readFileSync(full, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

/** Splits CSV text into rows of fields. Handles quoted fields with commas and doubled quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charAt(i);
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  row.push(field);
  if (row.some((cell) => cell !== '')) rows.push(row);
  return rows;
}

export const FRONTIER_SOURCE = {
  publisher: 'Replit Frontier',
  title: 'Throwing Headcount at the Problem',
  date: '2026-11-19',
  url: 'https://frontier.replit.com/throwing-headcount-at-the-problem/',
} as const;

/** The published headcount table as JSON records, numbers parsed, with its source. */
export function frontierJson(csv: string): { kind: 'published'; source: typeof FRONTIER_SOURCE; file: string; rows: Record<string, string | number>[] } {
  const [header = [], ...body] = parseCsv(csv);
  const rows = body.map((cells) => {
    const record: Record<string, string | number> = {};
    header.forEach((name, i) => {
      const cell = cells[i] ?? '';
      const value = Number(cell);
      record[name] = cell !== '' && Number.isFinite(value) ? value : cell;
    });
    return record;
  });
  return { kind: 'published', source: FRONTIER_SOURCE, file: 'model/data/frontier_headcount.csv', rows };
}

function record(outDir: string, path: string, body: Buffer, modified: Date): MeasuredFile {
  const to = join(outDir, path);
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, body);
  return { path, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex'), modified: modified.toISOString() };
}

function parsed(full: string): { doc: unknown; source: Source; modified: Date } | null {
  if (!existsSync(full)) return null;
  const body = readFileSync(full);
  try {
    const doc: unknown = JSON.parse(body.toString('utf8'));
    return { doc, source: { file: '', sha256: createHash('sha256').update(body).digest('hex'), bytes: body.length }, modified: statSync(full).mtime };
  } catch {
    return null;
  }
}

/** Writes the small digests of the large result files. A source that is missing is skipped; one that does not parse is reported. */
export function digests(resultsDir: string, outDir: string, skipped: string[] = []): MeasuredFile[] {
  const files: MeasuredFile[] = [];
  const write = (path: string, value: unknown, modified: Date) =>
    files.push(record(outDir, path, Buffer.from(`${JSON.stringify(value)}\n`), modified));
  const load = (path: string) => {
    const full = join(resultsDir, path);
    const got = parsed(full);
    if (got) got.source.file = `results/${path}`;
    else if (existsSync(full)) skipped.push(path);
    return got;
  };
  const replay = load('replay/summary.json');
  if (replay) write('replay/digest.json', replayDigest(replay.doc, replay.source), replay.modified);
  const fleet = load('replay/fleet/summary.json');
  if (fleet) write('replay/fleet/digest.json', fleetDigest(fleet.doc, fleet.source), fleet.modified);
  const conflicts = load('replay/fleet/conflicts.json');
  if (conflicts) write('replay/fleet/conflicts-digest.json', conflictsDigest(conflicts.doc, conflicts.source), conflicts.modified);
  const collide = load('collide/summary.json');
  if (collide) write('collide/digest.json', collideDigest(collide.doc, collide.source), collide.modified);
  const run2 = load('collide/run2/summary.json');
  if (run2) write('collide/run2-digest.json', collideRun2Digest(run2.doc, run2.source), run2.modified);
  // Run 3 writes the same file layout as run 2.
  const run3 = load('collide/run3/summary.json');
  if (run3) write('collide/run3-digest.json', collideRun2Digest(run3.doc, run3.source), run3.modified);
  const summary = load('tasksurface/summary.json');
  const prereg = load('tasksurface/prereg.json');
  const surface = summary ?? prereg;
  if (surface) {
    const doc = taskSurfaceDigest(summary?.doc, prereg?.doc, { summary: summary?.source ?? null, prereg: prereg?.source ?? null });
    write('tasksurface/digest.json', doc, surface.modified);
  }
  return files;
}

/** Tests and lines of the checkout at `root`, or null when it is not a Git checkout. */
export function countRepo(root: string): ReturnType<typeof repoDigest> | null {
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const paths = git('ls-files', '-z').split('\0').filter(Boolean);
    const commit = git('rev-parse', '--short', 'HEAD').trim() || null;
    return repoDigest(
      paths,
      (path) => {
        try {
          return readFileSync(join(root, path), 'utf8');
        } catch {
          return null;
        }
      },
      commit,
    );
  } catch {
    return null;
  }
}

export function sync(resultsDir: string, outDir: string): { index: MeasuredIndex; skipped: string[] } {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const files: MeasuredFile[] = [];
  const skipped: string[] = [];
  for (const path of walk(resultsDir).filter(wanted).sort()) {
    const from = join(resultsDir, path);
    if (!readable(from, path)) {
      skipped.push(path);
      continue;
    }
    files.push(record(outDir, path, readFileSync(from), statSync(from).mtime));
  }
  const csv = join(resultsDir, '..', 'model', 'data', 'frontier_headcount.csv');
  if (existsSync(csv)) {
    const body = Buffer.from(`${JSON.stringify(frontierJson(readFileSync(csv, 'utf8')), null, 1)}\n`);
    files.push(record(outDir, 'published/frontier_headcount.json', body, statSync(csv).mtime));
  }
  files.push(...digests(resultsDir, outDir, skipped));
  const repo = countRepo(join(resultsDir, '..'));
  if (repo) files.push(record(outDir, 'repo/digest.json', Buffer.from(`${JSON.stringify(repo)}\n`), new Date()));
  const index: MeasuredIndex = { synced_at: new Date().toISOString(), files };
  writeFileSync(join(outDir, 'index.json'), `${JSON.stringify(index, null, 1)}\n`);
  return { index, skipped };
}

if (import.meta.main) {
  const here = dirname(fileURLToPath(import.meta.url));
  const resultsDir = process.argv[2] ?? process.env['DIBS_RESULTS_DIR'] ?? join(here, '..', '..', 'results');
  const outDir = process.argv[3] ?? join(here, '..', 'public', 'data', 'measured');
  const { index, skipped } = sync(resultsDir, outDir);
  console.log(`sync-results: ${index.files.length} measured files from ${resultsDir}`);
  for (const path of skipped) console.warn(`sync-results: left out ${path}, it is not valid JSON yet`);
}
