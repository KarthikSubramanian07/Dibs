/**
 * Copies the measured results of the other experiments into the site.
 *
 *   node scripts/sync-results.ts [RESULTS_DIR] [OUT_DIR]
 *
 * RESULTS_DIR defaults to ../results (the repository's results folder) and
 * OUT_DIR to public/data/measured. Only these files are copied, and only when
 * they exist:
 *
 *   replay/summary.json      the history replay
 *   model/*.json             fits of the scaling model
 *   tla/summary.json         the TLA+ model check
 *   bench/*.json             benchmark runs
 *   runs/index.json          recorded runs, with runs/<id>/meta.json and events.jsonl
 *
 * It then writes OUT_DIR/index.json, the list of what was copied, with sizes
 * and SHA-256 digests. The site reads a measured file only when this list
 * names it, and says "not run yet" otherwise. Nothing is ever filled in.
 *
 * The copy is rebuilt from scratch every time, so a result that was removed
 * from RESULTS_DIR disappears from the site too.
 */

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  if (path === 'replay/summary.json' || path === 'tla/summary.json' || path === 'runs/index.json') return true;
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
    const to = join(outDir, path);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    const body = readFileSync(from);
    files.push({
      path,
      bytes: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
      modified: statSync(from).mtime.toISOString(),
    });
  }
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
