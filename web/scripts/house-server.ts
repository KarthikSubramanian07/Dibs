/**
 * Starts the house sandbox for the live browser tests: `simon house` with
 * three scripted bots, serving the built site from `dist`.
 *
 *   node scripts/house-server.ts [--port 4177]
 *
 * It uses SIMON_BIN when set, and otherwise builds simon from ../simon into
 * a temporary directory. The gate's check needs the dibs binary: DIBS_BIN,
 * or ../target/release/dibs (built with `cargo build --release -j 4`).
 * Stopping this process stops simon.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const here = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const portFlag = args.indexOf('--port');
const port = portFlag >= 0 ? (args[portFlag + 1] ?? '4177') : '4177';

function simonBinary(): string {
  const given = process.env['SIMON_BIN'];
  if (given) return given;
  const out = join(mkdtempSync(join(tmpdir(), 'dibs-house-')), 'simon');
  execFileSync('go', ['build', '-o', out, './cmd/simon'], { cwd: resolve(here, '..', 'simon'), stdio: 'inherit' });
  return out;
}

const dibs = process.env['DIBS_BIN'] ?? resolve(here, '..', 'target', 'release', 'dibs');
if (!existsSync(dibs)) {
  console.error(`house-server: no dibs binary at ${dibs}. Build it with cargo build --release -j 4, or set DIBS_BIN.`);
  process.exit(1);
}

const child = spawn(
  simonBinary(),
  ['house', '--listen', `127.0.0.1:${port}`, '--bots', '3', '--seed', '11', '--dibs', dibs, '--web', join(here, 'dist'), '--trust-proxy=false', '--log-format', 'text', '--log-level', 'warn'],
  { stdio: 'inherit' },
);
const stop = () => {
  child.kill('SIGTERM');
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
child.on('exit', (code) => process.exit(code ?? 0));
