/**
 * Writes the measured numbers into README.md and docs/RESULTS.md, between
 * marker comments, straight from the files under results/:
 *
 *   <!-- numbers:fleet:begin --> ... <!-- numbers:fleet:end -->
 *
 * Blocks: fleet, collide, tasksurface, model, tla. Each block names the
 * files it read and the commit that last changed them, so a reader can tell
 * which freeze of the fleet a page shows. Text outside the markers is never
 * touched.
 *
 *   node scripts/readme-numbers.ts          rewrite the blocks
 *   node scripts/readme-numbers.ts --check  exit 1 if a block is out of date
 *
 * Run from web/. The rendering functions are pure, and tested in
 * readme-numbers.test.ts.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { collideDigest, collideRun2Digest as collideRunDigest, fleetDigest, taskSurfaceDigest } from './replay-digest.ts';

type Json = Record<string, unknown>;

const bag = (value: unknown): Json => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {});
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** 47648 -> "47,648". */
export function exact(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

/** 0.9648 -> "96.5%". */
export function pct(fraction: number, digits = 1): string {
  return `${(fraction * 100).toFixed(digits)}%`;
}

/** Where a link from a page points: README.md sits at the root, docs/RESULTS.md one level down. */
export type Prefix = '' | '../';

function link(prefix: Prefix, path: string, text = path): string {
  return `[\`${text}\`](${prefix}${path})`;
}

function stamp(prefix: Prefix, files: string[], commit: string | null): string {
  const named = files.map((file) => link(prefix, file)).join(', ');
  return `<sub>Written by \`web/scripts/readme-numbers.ts\` from ${named}${commit ? ` as of commit \`${commit}\`` : ''}. Do not edit by hand.</sub>`;
}

export interface Inputs {
  conflicts: unknown;
  fleet: unknown;
  collide: unknown;
  vsPrereg: unknown;
  /** The second team experiment's summary; a block with no file says so. */
  collideRun2?: unknown;
  collideRun3?: unknown;
  tasksurface: unknown;
  tasksurfacePrereg: unknown;
  model: unknown;
  tla: unknown;
  /** The short commit that last changed each block's files, when known. */
  commits: Partial<Record<Block, string>>;
}

export type Block = 'fleet' | 'collide' | 'collide2' | 'collide3' | 'tasksurface' | 'model' | 'tla';
export const BLOCKS: Block[] = ['fleet', 'collide', 'collide2', 'collide3', 'tasksurface', 'model', 'tla'];

/** The engines on every file the recorded merge left conflicted (git merge-tree), in the order they did best. */
function engines(pool: Json): string {
  const sample = bag(pool['engines_on_real_conflicts']);
  const files = num(sample['files']);
  const per = bag(sample['per_engine']);
  // Git is left out: these are the files it could not merge.
  const names: Record<string, string> = { mergiraf: 'Mergiraf', weave: 'weave', dibs: 'dibs' };
  if (!files) return '';
  const rows = Object.entries(names)
    .map(([key, name]) => ({ name, clean: num(bag(per[key])['clean']) }))
    .filter((row): row is { name: string; clean: number } => row.clean !== null)
    .sort((a, b) => b.clean - a.clean);
  return rows.map((row) => `${row.name} ${pct(row.clean / files)}`).join(', ') + ` (of the ${exact(files)} files the recorded merge left conflicted, each engine on every file)`;
}

export function fleetBlock(input: Inputs, prefix: Prefix): string {
  const root = bag(input.conflicts);
  const pool = bag(root['pooled']);
  const same = num(pool['real_conflicts_same_entity']);
  const parsed = num(pool['real_conflicts_parsed']);
  const share = num(pool['share_of_parsed_conflicts_same_entity']);
  const [lo, hi] = list(pool['share_of_parsed_conflicts_same_entity_interval']).map(num);
  const repos = num(pool['repos']);
  const sampled = list(root['repos_sampled']).length;
  const overlaps = num(pool['same_entity_overlaps']);
  const gitClean = num(pool['same_entity_overlaps_git_clean']);
  const totals = fleetDigest(input.fleet, { file: 'results/replay/fleet/summary.json', sha256: '', bytes: 0 }).totals;
  const lines: string[] = [];
  if (same !== null && parsed !== null && share !== null && repos !== null) {
    const interval =
      lo !== null && lo !== undefined && hi !== null && hi !== undefined ? ` (95% interval ${pct(lo)} to ${pct(hi)}, resampling codebases)` : '';
    const left = sampled > 0 ? ` ${sampled} large ${sampled === 1 ? 'codebase is' : 'codebases are'} still on samples and left out.` : '';
    lines.push(
      `- **${pct(share)} of real merge conflicts were two changes to the same function.** ${exact(same)} of the ${exact(parsed)} files Git could not merge, in languages dibs parses, across ${exact(repos)} codebases with every merge replayed${interval}.${left}`,
    );
  }
  if (overlaps !== null && gitClean !== null && overlaps > 0) {
    lines.push(
      `- **The cost:** Git merged ${pct(gitClean / overlaps)} of same-function overlaps cleanly anyway (${exact(gitClean)} of ${exact(overlaps)}). A claim would have held each of those up for nothing.`,
    );
  }
  const engineLine = engines(pool);
  if (engineLine) lines.push(`- **Merge engines on the files Git could not merge:** ${engineLine}. Cleaning up after the fact resolves a minority.`);
  const { merges, replayed: extractedFrom, listed, dropped, failed } = totals;
  if (merges !== null && merges > 0 && extractedFrom !== null) {
    const detail =
      listed !== null
        ? ` (${exact(listed)} listed; ${exact(dropped ?? 0)} dropped, each with its reason in the summary; ${exact(failed ?? 0)} failed)`
        : '';
    lines.push(`- **The corpus:** ${exact(merges)} two-parent merges extracted from ${exact(extractedFrom)} open source codebases${detail}.`);
  }
  lines.push('', stamp(prefix, ['results/replay/fleet/conflicts.json', 'results/replay/fleet/summary.json'], input.commits.fleet ?? null));
  return lines.join('\n');
}

const ARMS: Record<string, string> = { none: 'Plain Git', claims: 'Claims only', gate: 'Gate only', both: 'Claims and the gate' };
const ARM_ORDER = ['none', 'claims', 'gate', 'both'];

export function collideBlock(input: Inputs, prefix: Prefix): string {
  const raw = list(bag(input.collide)['cells']).map(bag);
  const digest = collideDigest(input.collide, { file: 'results/collide/summary.json', sha256: '', bytes: 0 });
  if (digest.cells.length === 0)
    return `No real cell has run yet.\n\n${stamp(prefix, ['results/collide/summary.json'], input.commits.collide ?? null)}`;
  const extra = (arm: string, agents: number, seed: number) =>
    raw.find((cell) => cell['arm'] === arm && cell['agents'] === agents && cell['seed'] === seed) ?? {};
  const cells = [...digest.cells].sort((a, b) => a.agents - b.agents || a.seed - b.seed || ARM_ORDER.indexOf(a.arm) - ARM_ORDER.indexOf(b.arm));
  const model = cells.find((cell) => cell.model)?.model ?? null;
  const rows = cells.map((cell) => {
    const more = extra(cell.arm, cell.agents, cell.seed);
    const blocked = num(more['blocked_ms_total']);
    const wall = num(more['wall_ms']);
    const conflicts = num(more['conflicts']);
    return `| ${ARMS[cell.arm] ?? cell.arm} | ${cell.agents} | ${cell.seed} | ${cell.landed_agents ?? ''} of ${cell.agents} | ${cell.wasted_share === null ? '' : pct(cell.wasted_share)} | ${conflicts ?? ''} | ${blocked === null ? '' : (blocked / 1000).toFixed(1)} | ${wall === null ? '' : (wall / 1000).toFixed(0)} |`;
  });
  const summary = bag(bag(input.vsPrereg)['summary']);
  const held = num(summary['held']);
  const failed = num(summary['failed']);
  const inconclusive = num(summary['inconclusive']);
  const verdicts = raw
    .filter((cell) => cell['simulated'] === false && (cell['aborted'] ?? null) === null)
    .map((cell) => String(cell['bench_verdict'] ?? ''));
  const noDifference = verdicts.filter((verdict) => verdict.startsWith('no difference shown')).length;
  // Said only when every cell with claims took longer than plain Git at the same size and seed.
  const wallOf = (arm: string, agents: number, seed: number) => num(extra(arm, agents, seed)['wall_ms']);
  const withClaims = cells.filter((cell) => cell.arm === 'claims' || cell.arm === 'both');
  const slower =
    withClaims.length > 0 &&
    withClaims.every((cell) => {
      const mine = wallOf(cell.arm, cell.agents, cell.seed);
      const plain = wallOf('none', cell.agents, cell.seed);
      return mine !== null && plain !== null && mine > plain;
    });
  const lines = [
    `Each cell is one run${model ? ` of Claude ${model.charAt(0).toUpperCase()}${model.slice(1)} agents` : ''} on the same task. Wasted spend is what agents with nothing on the trunk at the end cost.`,
    '',
    '| Arm | Agents | Seed | Agents that landed | Spend wasted | Conflicts | Blocked, agent-seconds | Wall, s |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...rows,
    '',
  ];
  if (held !== null && failed !== null && inconclusive !== null) {
    lines.push(
      `Against the predictions written down before the first cell (${link(prefix, 'results/collide/vs_prereg.json', 'vs_prereg.json')}): ${held} held, ${failed} failed, ${inconclusive} could not be decided.`,
      '',
    );
  }
  lines.push(
    '**Its limits.** One run per cell: a direction, not a size. At four agents the result flips between seeds; run 2 repeats every cell. ' +
      'Claims cost waiting: the blocked column is time agents spent held up by a claim' +
      (slower ? ', and every run with claims took longer end to end than plain Git at the same size and seed. ' : '. ') +
      (verdicts.length > 0 && noDifference === verdicts.length
        ? `No cell made the code measurably faster: all ${verdicts.length} benchmark verdicts read "no difference shown". What dibs changed is whether paid work landed, not how good it was. `
        : '') +
      `The run found bugs in dibs and confounds in the harness; they are listed in ${link(prefix, 'results/collide/README.md')}, and these cells ran before the fixes.`,
    '',
    stamp(prefix, ['results/collide/summary.json', 'results/collide/vs_prereg.json'], input.commits.collide ?? null),
  );
  return lines.join('\n');
}

/** A repeated team experiment (runs 2 and 3 share one file layout). */
function repeatedBlock(run: 2 | 3, doc: unknown, commit: string | null, prefix: Prefix): string {
  const file = `results/collide/run${run}/summary.json`;
  const digest = collideRunDigest(doc ?? {}, { file, sha256: '', bytes: 0 });
  if (digest.arms.length === 0) return `Run ${run} is in progress.`;
  const whole = (fraction: number) => pct(fraction, 0);
  const sizes = [...new Set(digest.arms.map((arm) => arm.agents))].sort((a, b) => a - b);
  const order = ['none', 'claims', 'gate', 'both'].filter((arm) => digest.arms.some((cell) => cell.arm === arm));
  const at = (arm: string, agents: number) => digest.arms.find((cell) => cell.arm === arm && cell.agents === agents);
  const cell = (arm: string, agents: number): string => {
    const found = at(arm, agents);
    if (!found?.wasted_share) return '';
    const share = found.wasted_share;
    const mean = arm === 'both' ? `**${whole(share.mean)}**` : whole(share.mean);
    return `${mean} (${whole(share.min)} to ${whole(share.max)})`;
  };
  const runs = [...new Set(digest.arms.map((arm) => arm.runs))];
  const rows = order.map((arm) => `| ${ARMS[arm] ?? arm} | ${sizes.map((agents) => cell(arm, agents)).join(' | ')} |`);
  const lines = [
    `Every arm ran ${runs.length === 1 ? `${runs[0]} times` : 'several times'} at each team size, on one build, ${run === 2 ? 'after the fixes that run 1 forced' : 'the same binaries as run 2'}. ` +
      `The predictions were recorded${digest.prereg_recorded_at ? ` at ${digest.prereg_recorded_at}` : ''}, before the first cell (${link(prefix, `results/collide/prereg_run${run}.json`, `prereg_run${run}.json`)})` +
      (digest.verdict ? `, and the pre-registered verdict is "${digest.verdict}". ` : '. ') +
      'Share of spend wasted: the mean over the runs, with the lowest and highest run. Wasted here is what an agent spent on attempts that were turned down, up to its next landing, plus what it spent after its last landing' +
      (run === 2 ? ', so these shares are not comparable with run 1.' : ', the same measure as run 2.'),
    '',
    `| Arm | ${sizes.map((agents) => `${agents} agents`).join(' | ')} |`,
    `| --- | ${sizes.map(() => '---:').join(' | ')} |`,
    ...rows,
    '',
  ];
  const notes: string[] = [];
  const largest = sizes[sizes.length - 1];
  const on = largest === undefined ? undefined : at('both', largest)?.wasted_share;
  const off = largest === undefined ? undefined : at('none', largest)?.wasted_share;
  // Said only when the ranges do not touch.
  if (on && off && on.max < off.min) {
    notes.push(`At ${largest} agents the worst run with claims and the gate (${whole(on.max)}) wasted less than the best run of plain Git (${whole(off.min)}).`);
  }
  const speedups = Object.values(bag(bag(doc)['by_arm_and_n']))
    .map((stats) => num(bag(bag(stats)['speedup'])['mean']))
    .filter((value): value is number => value !== null);
  if (speedups.length > 0) {
    notes.push(`No arm made the code faster: the mean measured speedup sits between ${Math.min(...speedups).toFixed(2)}x and ${Math.max(...speedups).toFixed(2)}x in every arm.`);
  }
  if (digest.left_out > 0) {
    notes.push(`${digest.left_out} ${digest.left_out === 1 ? 'cell is' : 'cells are'} left out, each with its reason in the file.`);
  }
  notes.push(
    run === 2
      ? 'One task and one model, at teams of four and eight; run 3 repeats it at sixteen.'
      : 'One task and one model. The harness passes each agent its prompt on standard input here, the one change from run 2, so one agent cannot end the others by name.',
  );
  lines.push(notes.join(' '), '', stamp(prefix, [file], commit));
  return lines.join('\n');
}

/** The second team experiment: every arm repeated at each team size, as means with the lowest and highest run. */
export function collide2Block(input: Inputs, prefix: Prefix): string {
  return repeatedBlock(2, input.collideRun2, input.commits.collide2 ?? null, prefix);
}

/** The third: the same design at sixteen agents. */
export function collide3Block(input: Inputs, prefix: Prefix): string {
  return repeatedBlock(3, input.collideRun3, input.commits.collide3 ?? null, prefix);
}



const TASKS: Record<string, string> = { git: 'Git', numpy: 'NumPy', sqlite: 'SQLite', sqlglot: 'SQLGlot' };

function both(corrected: number, preregistered: number): string {
  return corrected === preregistered ? exact(corrected) : `${exact(corrected)} (${exact(preregistered)} preregistered)`;
}

export function tasksurfaceBlock(input: Inputs, prefix: Prefix): string {
  const digest = taskSurfaceDigest(input.tasksurface, input.tasksurfacePrereg, { summary: null, prereg: null });
  const words = String(bag(input.tasksurface)['verdict_in_words'] ?? '');
  const lines: string[] = [];
  if (words) lines.push(words, '');
  else if (digest.verdict) lines.push(`The preregistered test ${digest.verdict}.`, '');
  if (digest.tasks.length > 0) {
    lines.push('| Task | Functions agents can edit | Team it holds at even odds | Published speedup, 32 agents |', '| --- | ---: | ---: | ---: |');
    for (const task of digest.tasks) {
      const after = task.after_correction ?? { surface_functions: task.surface_functions, headcount_50: task.headcount_50 };
      lines.push(
        `| ${TASKS[task.name] ?? task.name} | ${both(after.surface_functions, task.surface_functions)} | ${both(after.headcount_50, task.headcount_50)} | ${task.published_speedup_32 === null ? '' : `${task.published_speedup_32.toFixed(2)}x`} |`,
      );
    }
    lines.push(
      '',
      'Figures after the correction made once the run was over, with the preregistered figure beside each one that moved. The file reports the correction beside the preregistered run, never instead of it.',
      '',
    );
  }
  lines.push(stamp(prefix, ['results/tasksurface/summary.json', 'results/tasksurface/prereg.json'], input.commits.tasksurface ?? null));
  return lines.join('\n');
}

export function modelBlock(input: Inputs, prefix: Prefix): string {
  const root = bag(input.model);
  const held = bag(root['held_out_N32']);
  const comparison = bag(root['comparison']);
  const git = bag(bag(root['cost'])['git/opus']);
  const names: Record<string, string> = {
    amdahl: 'Amdahl, per curve',
    usl: 'Universal Scalability Law, per curve',
    collision: 'Collision model, joint',
    carry_forward: 'Carry the 16-agent result forward',
  };
  const lines: string[] = [];
  const costOver = num(git['cost_over_solo']);
  const speedOver = num(git['speedup_over_solo']);
  if (costOver !== null && speedOver !== null) {
    lines.push(
      `On the published Git task with Claude Opus 5.5, thirty-two agents cost ${costOver.toFixed(1)} times what one did, for ${speedOver.toFixed(2)} times its speedup.`,
      '',
    );
  }
  const rows = Object.entries(names).flatMap(([key, name]) => {
    const row = bag(held[key]);
    const rmse = num(row['rmse_log']);
    const median = num(row['median_abs_pct']);
    const worst = num(row['worst_abs_pct']);
    return rmse === null ? [] : [{ key, name, rmse, median, worst }];
  });
  if (rows.length > 0) {
    const best = Math.min(...rows.map((row) => row.rmse));
    lines.push(
      'Each fit, trained on 1, 8 and 16 agents and asked for 32:',
      '',
      '| Method | RMSE (log) | Median error | Worst error |',
      '| --- | ---: | ---: | ---: |',
    );
    for (const row of rows) {
      const rmse = row.rmse.toFixed(3);
      lines.push(
        `| ${row.name} | ${row.rmse === best ? `**${rmse}**` : rmse} | ${row.median === null ? '' : `${row.median.toFixed(1)}%`} | ${row.worst === null ? '' : `${row.worst.toFixed(1)}%`} |`,
      );
    }
    lines.push('');
    const carry = rows.find((row) => row.key === 'carry_forward');
    if (carry && carry.rmse === best) lines.push('No fit beats the naive guess that thirty-two agents do what sixteen did.');
  }
  const amdahl = num(bag(comparison['amdahl'])['bic']);
  const collision = num(bag(comparison['collision'])['bic']);
  if (amdahl !== null && collision !== null) {
    lines.push(
      amdahl < collision
        ? `By BIC the simpler Amdahl fit is preferred (${amdahl.toFixed(1)} against ${collision.toFixed(1)}); the collision model is kept because it splits the cost into a model part and a task part.`
        : `By BIC the collision model is preferred (${collision.toFixed(1)} against ${amdahl.toFixed(1)} for Amdahl).`,
    );
  }
  lines.push('', stamp(prefix, ['results/model/summary.json'], input.commits.model ?? null));
  return lines.join('\n');
}

export function tlaBlock(input: Inputs, prefix: Prefix): string {
  const root = bag(input.tla);
  const configurations = list(root['configurations']).map(bag);
  const broken = configurations.filter((item) => String(item['configuration']).startsWith('Broken_')).length;
  const asExpected = configurations.filter((item) => item['as_expected'] === true).length;
  const main = configurations.find((item) => item['configuration'] === 'Dibs');
  const states = num(main?.['distinct_states']);
  const lines = [
    `${configurations.length} TLC configurations, ${broken} of them protocols broken on purpose that must each fail the property they target: ${asExpected} of ${configurations.length} showed what they must.` +
      (states !== null ? ` The main configuration (3 agents, 3 functions, up to 2 landings) explored ${exact(states)} distinct states.` : '') +
      ' The bounds are small, and the model checks the protocol, not the Go code.',
    '',
    stamp(prefix, ['results/tla/summary.json'], input.commits.tla ?? null),
  ];
  return lines.join('\n');
}

const RENDER: Record<Block, (input: Inputs, prefix: Prefix) => string> = {
  fleet: fleetBlock,
  collide: collideBlock,
  collide2: collide2Block,
  collide3: collide3Block,
  tasksurface: tasksurfaceBlock,
  model: modelBlock,
  tla: tlaBlock,
};

/** Replaces the content of every marked block found in a page. Blocks the page does not have are left out. */
export function fill(page: string, input: Inputs, prefix: Prefix): string {
  let out = page;
  for (const block of BLOCKS) {
    const begin = `<!-- numbers:${block}:begin -->`;
    const end = `<!-- numbers:${block}:end -->`;
    let from = 0;
    for (;;) {
      const start = out.indexOf(begin, from);
      if (start < 0) break;
      const stop = out.indexOf(end, start);
      if (stop < 0) throw new Error(`${begin} has no ${end}`);
      const body = `${begin}\n${RENDER[block](input, prefix)}\n${end}`;
      out = out.slice(0, start) + body + out.slice(stop + end.length);
      from = start + body.length;
    }
  }
  return out;
}

const FILES: Record<Block, string[]> = {
  fleet: ['results/replay/fleet/conflicts.json', 'results/replay/fleet/summary.json'],
  collide: ['results/collide/summary.json', 'results/collide/vs_prereg.json'],
  collide2: ['results/collide/run2/summary.json'],
  collide3: ['results/collide/run3/summary.json'],
  tasksurface: ['results/tasksurface/summary.json', 'results/tasksurface/prereg.json'],
  model: ['results/model/summary.json'],
  tla: ['results/tla/summary.json'],
};

function main(): void {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const read = (path: string): unknown => JSON.parse(readFileSync(join(root, path), 'utf8'));
  const commit = (paths: string[]): string | undefined => {
    try {
      return execFileSync('git', ['log', '-1', '--format=%h', '--', ...paths], { cwd: root, encoding: 'utf8' }).trim() || undefined;
    } catch {
      return undefined;
    }
  };
  const commits: Partial<Record<Block, string>> = {};
  for (const block of BLOCKS) {
    const found = commit(FILES[block]);
    if (found) commits[block] = found;
  }
  const input: Inputs = {
    conflicts: read('results/replay/fleet/conflicts.json'),
    fleet: read('results/replay/fleet/summary.json'),
    collide: read('results/collide/summary.json'),
    vsPrereg: read('results/collide/vs_prereg.json'),
    collideRun2: read('results/collide/run2/summary.json'),
    collideRun3: read('results/collide/run3/summary.json'),
    tasksurface: read('results/tasksurface/summary.json'),
    tasksurfacePrereg: read('results/tasksurface/prereg.json'),
    model: read('results/model/summary.json'),
    tla: read('results/tla/summary.json'),
    commits,
  };
  const check = process.argv.includes('--check');
  let stale = false;
  for (const [path, prefix] of [
    ['README.md', ''],
    ['docs/RESULTS.md', '../'],
  ] as const) {
    const full = join(root, path);
    const page = readFileSync(full, 'utf8');
    const next = fill(page, input, prefix);
    if (next === page) continue;
    stale = true;
    if (check) console.error(`${path}: the numbers are out of date. Run node scripts/readme-numbers.ts from web/.`);
    else {
      writeFileSync(full, next);
      console.log(`${path}: numbers rewritten`);
    }
  }
  if (check && stale) process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
