/**
 * Deterministic run simulator.
 *
 * Writes synthetic event logs that follow docs/PROTOCOL.md so the dashboard
 * can be built and demonstrated before real recorded runs exist. Nothing this
 * script writes is a measurement. Every file it produces carries
 * `provenance.kind = "synthetic"`, and the site stamps SIMULATED on anything
 * drawn from it.
 *
 * The repository, the agents, their tasks, their costs and the outcomes are
 * all invented from a seed. The protocol mechanics are real: claims are
 * exclusive and all or nothing, denials name the holder and suggest nearby
 * free entities, the gate handles one landing at a time, and receipts are
 * hash-chained and signed with Ed25519 over the BLAKE3 hash of their
 * canonical form, so the real verifier accepts them.
 *
 * Usage:
 *   node scripts/simulate-run.ts [--seed 7] [--agents 8] [--tasks 4] [--out public/data/runs]
 *
 * The signing key is derived from the seed. It is a fixture, not a secret.
 */

import { execFileSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, sign as edSign } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import type { Arm, Provenance, RunIndex, RunMeta, RunSummary } from '../src/data/schema.ts';
import { type Json, receiptHashInput } from '../src/protocol/canonical.ts';
import type { DibsEvent, EntityRecord, FootprintEntry, MapSnapshot, Receipt } from '../src/protocol/types.ts';
import { updateIndex } from './run-index.ts';

// Seeded randomness

/** mulberry32: a small, well-distributed 32-bit generator. Good enough for fixtures, deterministic everywhere. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rand = () => number;
const int = (rand: Rand, min: number, max: number): number => min + Math.floor(rand() * (max - min + 1));
const pick = <T>(rand: Rand, items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;

function hex(rand: Rand, length: number): string {
  let out = '';
  while (out.length < length) out += Math.floor(rand() * 16).toString(16);
  return out;
}

// The fictional repository

/** Files of "larder", a made-up key-value store. `hot` weights how often tasks land in the file. */
const FILES: Array<{ path: string; kind: 'fn' | 'mixed'; hot: number; names: string[] }> = [
  { path: 'src/btree.c', kind: 'fn', hot: 12, names: ['bt_search', 'bt_insert', 'bt_split_leaf', 'bt_split_branch', 'bt_merge_siblings', 'bt_rebalance', 'bt_delete', 'bt_first_key', 'bt_next_key', 'bt_node_alloc', 'bt_node_free', 'bt_depth', 'bt_validate', 'bt_dump'] },
  { path: 'src/pager.c', kind: 'fn', hot: 9, names: ['pg_open', 'pg_close', 'pg_read_page', 'pg_write_page', 'pg_alloc_page', 'pg_free_page', 'pg_flush', 'pg_sync', 'pg_checksum', 'pg_grow_file', 'pg_pin', 'pg_unpin', 'pg_stats', 'pg_truncate'] },
  { path: 'src/wal.c', kind: 'fn', hot: 8, names: ['wal_open', 'wal_close', 'wal_append', 'wal_commit', 'wal_rollback', 'wal_checkpoint', 'wal_replay', 'wal_truncate', 'wal_frame_checksum', 'wal_find_frame', 'wal_recover', 'wal_size'] },
  { path: 'src/cache.c', kind: 'fn', hot: 4, names: ['cache_get', 'cache_put', 'cache_evict', 'cache_touch', 'cache_resize', 'cache_stats', 'cache_clear', 'cache_pin_count', 'cache_lru_pop'] },
  { path: 'src/txn.c', kind: 'fn', hot: 4, names: ['txn_begin', 'txn_commit', 'txn_abort', 'txn_savepoint', 'txn_release', 'txn_lock_page', 'txn_unlock_all', 'txn_is_readonly', 'txn_snapshot_id', 'txn_conflict_check', 'txn_retry'] },
  { path: 'src/cursor.c', kind: 'fn', hot: 1, names: ['cur_open', 'cur_close', 'cur_seek', 'cur_next', 'cur_prev', 'cur_key', 'cur_value', 'cur_is_valid', 'cur_reset', 'cur_count'] },
  { path: 'src/codec.c', kind: 'fn', hot: 1, names: ['enc_varint', 'dec_varint', 'enc_key', 'dec_key', 'rec_pack', 'rec_unpack', 'crc32_update', 'zigzag'] },
  { path: 'src/hash.c', kind: 'fn', hot: 1, names: ['hash_init', 'hash_update', 'hash_final', 'hash_bytes', 'hash_combine', 'htab_grow', 'htab_find', 'htab_put', 'htab_del'] },
  { path: 'src/alloc.c', kind: 'fn', hot: 1, names: ['arena_new', 'arena_free', 'arena_alloc', 'arena_reset', 'pool_get', 'pool_put', 'mem_zero', 'mem_dup', 'mem_stats'] },
  { path: 'src/compact.c', kind: 'fn', hot: 1, names: ['cmp_plan', 'cmp_run', 'cmp_pick_level', 'cmp_merge_runs', 'cmp_drop_tombstones', 'cmp_write_run', 'cmp_finish', 'cmp_progress', 'cmp_cancel'] },
  { path: 'src/snapshot.c', kind: 'fn', hot: 1, names: ['snap_create', 'snap_open', 'snap_release', 'snap_list', 'snap_read_page', 'snap_prune', 'snap_export', 'snap_import', 'snap_verify'] },
  { path: 'src/net.c', kind: 'fn', hot: 1, names: ['net_listen', 'net_accept', 'net_read_frame', 'net_write_frame', 'net_close', 'net_set_timeout', 'net_poll', 'net_backoff', 'net_peer_name', 'net_keepalive'] },
  { path: 'src/proto.c', kind: 'fn', hot: 1, names: ['proto_parse_request', 'proto_write_reply', 'proto_parse_get', 'proto_parse_put', 'proto_parse_del', 'proto_parse_scan', 'proto_error_reply', 'proto_version'] },
  { path: 'src/cli.c', kind: 'fn', hot: 1, names: ['cli_main', 'cli_parse_args', 'cli_usage', 'cli_cmd_get', 'cli_cmd_put', 'cli_cmd_scan', 'cli_cmd_stats', 'cli_cmd_compact', 'cli_print_row', 'cli_repl'] },
  { path: 'include/larder.h', kind: 'mixed', hot: 1, names: ['type:db_t', 'type:txn_t', 'type:cursor_t', 'type:page_t', 'type:options_t', 'macro:LARDER_OK', 'macro:PAGE_SIZE', 'macro:MAX_KEY'] },
];

/** Files that the rest of the code calls into, so cross-file coupling looks like a real codebase. */
const SHARED = ['src/alloc.c', 'src/hash.c', 'src/codec.c', 'src/pager.c', 'include/larder.h'];

/** Builds the starting map of the fictional repository. */
export function buildRepo(seed: number): MapSnapshot {
  const rand = rng(seed ^ 0x9e3779b9);
  const entities: EntityRecord[] = [];
  const byPath = new Map<string, EntityRecord[]>();
  for (const file of FILES) {
    let line = int(rand, 8, 20);
    const list: EntityRecord[] = [];
    for (const raw of file.names) {
      const colon = raw.indexOf(':');
      const kind = colon < 0 ? 'fn' : raw.slice(0, colon);
      const name = colon < 0 ? raw : raw.slice(colon + 1);
      // Skewed sizes: most functions are short, a few are long.
      const lines = kind === 'macro' ? int(rand, 1, 3) : kind === 'type' ? int(rand, 6, 22) : 6 + Math.floor(rand() ** 2.6 * 130);
      const record: EntityRecord = {
        id: `${file.path}#${kind}:${name}`,
        path: file.path,
        kind,
        name,
        start_line: line,
        end_line: line + lines - 1,
        refs: [],
      };
      list.push(record);
      entities.push(record);
      line += lines + int(rand, 1, 3);
    }
    byPath.set(file.path, list);
  }
  const edges: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const from of entities) {
    if (from.kind !== 'fn') continue;
    const count = int(rand, 1, 3);
    for (let i = 0; i < count; i += 1) {
      const crossFile = rand() < 0.4;
      const pool = byPath.get(crossFile ? pick(rand, SHARED) : from.path) ?? [];
      const to = pick(rand, pool);
      const key = `${from.id}>${to.id}`;
      if (to.id === from.id || seen.has(key)) continue;
      seen.add(key);
      edges.push([from.id, to.id]);
      from.refs?.push(to.name);
    }
  }
  return { trunk: hex(rand, 40), entities, edges };
}

// Tasks

interface Task {
  /** First-choice entities. The first one is the target, the rest are coupled to it. */
  entities: string[];
  intent: string;
}

const INTENTS = [
  'Add a fast path to {name}',
  'Cut an allocation from {name}',
  'Handle the short read in {name}',
  'Return early from {name} on empty input',
  'Tighten the loop in {name}',
  'Fix the boundary case in {name}',
  'Reuse the buffer across calls in {name}',
  'Make {name} report its error code',
];

function neighbors(map: MapSnapshot): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (a: string, b: string): void => {
    const list = out.get(a);
    if (list) list.push(b);
    else out.set(a, [b]);
  };
  for (const [from, to] of map.edges ?? []) {
    add(from, to);
    add(to, from);
  }
  return out;
}

/** The same task list drives both arms, so they attempt the same work. */
export function buildTasks(seed: number, map: MapSnapshot, agents: number, perAgent: number): Task[][] {
  const rand = rng(seed ^ 0x51ed270b);
  const near = neighbors(map);
  const weighted: EntityRecord[] = [];
  for (const file of FILES) {
    const list = map.entities.filter((entity) => entity.path === file.path && entity.kind === 'fn');
    for (let i = 0; i < file.hot; i += 1) weighted.push(...list);
  }
  const plan: Task[][] = [];
  for (let agent = 0; agent < agents; agent += 1) {
    const tasks: Task[] = [];
    for (let i = 0; i < perAgent; i += 1) {
      const target = pick(rand, weighted);
      const entities = [target.id];
      const coupled = (near.get(target.id) ?? []).filter((id) => id.includes('#fn:'));
      const extra = rand() < 0.45 ? 1 : rand() < 0.15 ? 2 : 0;
      for (let k = 0; k < extra && coupled.length > 0; k += 1) {
        const id = pick(rand, coupled);
        if (!entities.includes(id)) entities.push(id);
      }
      tasks.push({ entities, intent: pick(rand, INTENTS).replace('{name}', target.name) });
    }
    plan.push(tasks);
  }
  return plan;
}

// Receipts

/** PKCS#8 prefix for a raw 32-byte Ed25519 seed. */
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

interface Signer {
  /** Base64 of the 32 raw public key bytes. */
  pubkey: string;
  keyId: string;
  seal(receipt: Omit<Receipt, 'key_id' | 'hash' | 'sig'>): Receipt;
}

const b3 = (bytes: Uint8Array): string => `b3:${bytesToHex(blake3(bytes))}`;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A signer whose key is derived from the seed, so the same seed always signs the same way. */
export function fixtureSigner(seed: number): Signer {
  const keySeed = blake3(utf8(`dibs simulator fixture key ${seed}`));
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, keySeed]), format: 'der', type: 'pkcs8' });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const raw = new Uint8Array(spki.subarray(spki.length - 32));
  const keyId = b3(raw);
  return {
    pubkey: Buffer.from(raw).toString('base64'),
    keyId,
    seal(receipt) {
      const body = { ...receipt, key_id: keyId };
      const digest = blake3(utf8(receiptHashInput(body as unknown as { [key: string]: Json })));
      const sig = edSign(null, digest, privateKey).toString('base64');
      return { ...body, hash: `b3:${bytesToHex(digest)}`, sig };
    },
  };
}

// The simulation

export interface SimOptions {
  seed: number;
  agents: number;
  tasksPerAgent: number;
  arm: Arm;
}

export interface SimResult {
  map: MapSnapshot;
  events: DibsEvent[];
  /** Base64 public key for the run's receipts. Empty for the plain arm. */
  pubkey: string;
}

const START = Date.parse('2026-01-01T00:00:00.000Z');
const LEASE_MS = 120_000;
const MODEL = 'simulated-model';
const CHECK_CMD = 'make check';

interface Counters {
  input: number;
  output: number;
  cache: number;
}

/** Synthetic price list, in millionths of a dollar per token. Integers only, like the receipt format. */
const microUsd = (c: Counters): number => c.input * 3 + c.output * 15 + Math.round(c.cache * 0.3);

interface AgentSim {
  index: number;
  name: string;
  tasks: Task[];
  taskIndex: number;
  /** Entities of the task in progress, after any retargeting. */
  current: string[];
  intent: string;
  counters: Counters;
  atLastReceipt: Counters;
  taskStartedAt: number;
  rejectedSinceReceipt: number;
  attempt: number;
  retargets: number;
  /** Commit id of the landing in the gate. */
  commit: string;
  /** One agent stalls once: 'no' before, 'pending' until its last edit, 'stalled' while silent, 'done' after. */
  quiet: 'no' | 'pending' | 'stalled' | 'done';
  /** Everything this agent changed, for the plain arm's merges. */
  touched: Set<string>;
}

type Step =
  | { kind: 'begin' }
  | { kind: 'claim' }
  | { kind: 'edit'; left: number }
  | { kind: 'submit' }
  | { kind: 'resolve' }
  | { kind: 'expire' };

interface Scheduled {
  at: number;
  order: number;
  agent: number;
  step: Step;
}

/** Runs one arm and returns its event log. Same options, same bytes. */
export function simulate(options: SimOptions): SimResult {
  const { seed, agents: agentCount, tasksPerAgent, arm } = options;
  const map = buildRepo(seed);
  const plan = buildTasks(seed, map, agentCount, tasksPerAgent);
  // Each arm draws from its own stream so a change in one does not disturb the other.
  const rand = rng(seed ^ (arm === 'dibs' ? 0x1b873593 : 0xcc9e2d51));
  const near = neighbors(map);
  const signer = fixtureSigner(seed);
  const fnIds = new Set(map.entities.filter((entity) => entity.kind === 'fn').map((entity) => entity.id));
  const pathOf = new Map(map.entities.map((entity) => [entity.id, entity.path]));

  const events: DibsEvent[] = [];
  let seq = 0;
  let now = START;
  const emit = (type: string, agent?: string, entities?: string[], data: Record<string, unknown> = {}): void => {
    seq += 1;
    const event: DibsEvent = { seq, ts: new Date(now).toISOString(), type };
    if (agent !== undefined) event.agent = agent;
    if (entities !== undefined && entities.length > 0) event.entities = entities;
    event.data = data;
    events.push(event);
  };

  const sims: AgentSim[] = plan.map((tasks, index) => ({
    index,
    name: `agent-${index + 1}`,
    tasks,
    taskIndex: 0,
    current: [],
    intent: '',
    counters: { input: 0, output: 0, cache: 0 },
    atLastReceipt: { input: 0, output: 0, cache: 0 },
    taskStartedAt: START,
    rejectedSinceReceipt: 0,
    attempt: 0,
    retargets: 0,
    commit: '',
    quiet: 'no',
    touched: new Set<string>(),
  }));

  // Scheduler: a time-ordered list. `order` breaks ties so the run is deterministic.
  const queue: Scheduled[] = [];
  let order = 0;
  const schedule = (delayMs: number, agent: number, step: Step): void => {
    queue.push({ at: now + delayMs, order: (order += 1), agent, step });
  };
  const nextScheduled = (): Scheduled | undefined => {
    if (queue.length === 0) return undefined;
    let best = 0;
    for (let i = 1; i < queue.length; i += 1) {
      const a = queue[i] as Scheduled;
      const b = queue[best] as Scheduled;
      if (a.at < b.at || (a.at === b.at && a.order < b.order)) best = i;
    }
    return queue.splice(best, 1)[0];
  };

  // Coordinator state for the Dibs arm.
  const holders = new Map<string, string>();
  const intents = new Map<string, string>();
  const waiting = new Map<string, number[]>();
  const waitingFor = new Map<number, string[]>();
  const passLine: number[] = [];
  let passBusy = false;
  let trunk = map.trunk ?? '';
  let receiptSeq = 0;
  let prevHash = `b3:${'0'.repeat(64)}`;

  const spendSome = (sim: AgentSim, scale: number): void => {
    sim.counters.input += Math.round(int(rand, 6_000, 18_000) * scale);
    sim.counters.output += Math.round(int(rand, 300, 1_400) * scale);
    sim.counters.cache += Math.round(int(rand, 40_000, 150_000) * scale);
  };
  const sampleCost = (sim: AgentSim): void => {
    emit('cost.sample', sim.name, undefined, {
      model: MODEL,
      input_tokens: sim.counters.input,
      output_tokens: sim.counters.output,
      cache_read_tokens: sim.counters.cache,
      micro_usd: microUsd(sim.counters),
    });
  };

  /** Up to five free functions near the contested ones in the coupling graph. */
  const suggest = (contested: string[]): string[] => {
    const out: string[] = [];
    const visit = (id: string): void => {
      if (out.length < 5 && fnIds.has(id) && !holders.has(id) && !waiting.has(id) && !out.includes(id) && !contested.includes(id)) {
        out.push(id);
      }
    };
    for (const id of contested) for (const other of near.get(id) ?? []) visit(other);
    for (const id of contested) {
      for (const entity of map.entities) if (entity.path === pathOf.get(id)) visit(entity.id);
    }
    return out;
  };

  const grant = (sim: AgentSim): void => {
    for (const id of sim.current) {
      holders.set(id, sim.name);
      intents.set(id, sim.intent);
    }
    emit('claim.granted', sim.name, sim.current, { intent: sim.intent, lease_ms: LEASE_MS, trunk });
    // Heads-up: tell both sides when a coupled entity is held by someone else.
    const told = new Set<string>();
    for (const id of sim.current) {
      for (const other of near.get(id) ?? []) {
        const holder = holders.get(other);
        if (!holder || holder === sim.name || told.has(`${id}|${other}`)) continue;
        told.add(`${id}|${other}`);
        emit('claim.headsup', sim.name, [id], { coupled: other, holder });
        emit('claim.headsup', holder, [other], { coupled: id, holder: sim.name });
      }
    }
    sim.taskStartedAt = now;
    sim.attempt = 0;
    // One agent stalls once, to show that a dead agent cannot block the team.
    if (sim.index === agentCount - 3 && sim.taskIndex === 1 && sim.quiet === 'no') {
      sim.quiet = 'pending';
      schedule(int(rand, 3_000, 6_000), sim.index, { kind: 'edit', left: 0 });
      return;
    }
    schedule(int(rand, 3_000, 7_000), sim.index, { kind: 'edit', left: int(rand, 3, 6) });
  };

  /** Hands freed entities to whoever is first in line, when everything they asked for is free. */
  const serveWaiters = (): void => {
    let served = true;
    while (served) {
      served = false;
      for (const [agentIndex, wanted] of waitingFor) {
        const sim = sims[agentIndex] as AgentSim;
        const first = wanted.every((id) => (waiting.get(id) ?? [])[0] === agentIndex || !waiting.has(id));
        if (!first || sim.current.some((id) => holders.has(id))) continue;
        for (const id of wanted) {
          const line = (waiting.get(id) ?? []).filter((index) => index !== agentIndex);
          if (line.length > 0) waiting.set(id, line);
          else waiting.delete(id);
        }
        waitingFor.delete(agentIndex);
        grant(sim);
        served = true;
        break;
      }
    }
  };

  const release = (sim: AgentSim, type: 'claim.released' | 'claim.expired'): void => {
    const held = sim.current.filter((id) => holders.get(id) === sim.name);
    for (const id of held) {
      holders.delete(id);
      intents.delete(id);
    }
    if (held.length > 0) emit(type, sim.name, held);
    serveWaiters();
  };

  const startPass = (): void => {
    if (passBusy || passLine.length === 0) return;
    passBusy = true;
    schedule(int(rand, 6_000, 14_000), passLine[0] as number, { kind: 'resolve' });
  };

  const finishTask = (sim: AgentSim): void => {
    sim.taskIndex += 1;
    if (sim.taskIndex < sim.tasks.length) schedule(int(rand, 2_000, 6_000), sim.index, { kind: 'begin' });
    else {
      sampleCost(sim);
      emit('agent.leave', sim.name);
    }
  };

  const footprintOf = (sim: AgentSim): FootprintEntry[] => sim.current.map((id) => ({ id, change: 'body' }));

  // Opening events.
  emit('run.start', undefined, undefined, { arm, agents: agentCount, repo: 'larder', trunk, ...(arm === 'dibs' ? { lease_ms: LEASE_MS } : {}) });
  for (const sim of sims) {
    now += int(rand, 150, 600);
    emit('agent.join', sim.name, undefined, { name: sim.name, color: sim.index, model: MODEL });
    schedule(int(rand, 1_500, 6_000), sim.index, { kind: 'begin' });
  }

  for (let next = nextScheduled(); next; next = nextScheduled()) {
    now = Math.max(now, next.at);
    const sim = sims[next.agent] as AgentSim;
    const step = next.step;

    if (step.kind === 'begin') {
      const task = sim.tasks[sim.taskIndex] as Task;
      sim.current = [...task.entities];
      sim.intent = task.intent;
      sim.retargets = 0;
      spendSome(sim, 1.4); // reading the code before touching it
      sampleCost(sim);
      if (arm === 'dibs') schedule(int(rand, 800, 2_500), sim.index, { kind: 'claim' });
      else {
        sim.taskStartedAt = now;
        schedule(int(rand, 3_000, 7_000), sim.index, { kind: 'edit', left: int(rand, 3, 6) });
      }
    } else if (step.kind === 'claim') {
      const contested = sim.current.filter((id) => {
        const holder = holders.get(id);
        return (holder !== undefined && holder !== sim.name) || waiting.has(id);
      });
      if (contested.length === 0) {
        grant(sim);
        continue;
      }
      const suggestions = suggest(contested);
      emit('claim.denied', sim.name, sim.current, {
        holders: contested
          .filter((id) => holders.has(id))
          .map((id) => ({
            entity: id,
            agent: holders.get(id),
            intent: intents.get(id) ?? '',
            expires_at: new Date(now + LEASE_MS).toISOString(),
          })),
        suggestions,
      });
      if (suggestions.length > 0 && sim.retargets < 2 && rand() < 0.6) {
        // Take the hint: work on a free neighbor instead.
        const target = suggestions[0] as string;
        sim.retargets += 1;
        sim.current = [target];
        sim.intent = pick(rand, INTENTS).replace('{name}', target.slice(target.indexOf(':') + 1));
        schedule(int(rand, 1_000, 2_500), sim.index, { kind: 'claim' });
      } else {
        // Get in line for everything the task needs.
        emit('claim.queued', sim.name, sim.current, { intent: sim.intent });
        for (const id of sim.current) waiting.set(id, [...(waiting.get(id) ?? []), sim.index]);
        waitingFor.set(sim.index, [...sim.current]);
        serveWaiters();
      }
    } else if (step.kind === 'edit') {
      if (arm === 'dibs' && sim.current.some((id) => holders.get(id) !== sim.name)) continue; // lost the claim meanwhile
      const id = pick(rand, sim.current);
      spendSome(sim, 1);
      emit('edit', sim.name, [id], { path: pathOf.get(id), entity: id, added: int(rand, 1, 24), removed: int(rand, 0, 12) });
      sim.touched.add(id);
      sampleCost(sim);
      if (arm === 'dibs' && rand() < 0.03) {
        // Reaching into a neighbor without dibs. The edit hook stops it.
        const stray = (near.get(id) ?? []).find((other) => fnIds.has(other) && holders.get(other) !== sim.name);
        if (stray) {
          now += int(rand, 400, 1_200);
          const holder = holders.get(stray);
          emit('edit.blocked', sim.name, [stray], holder ? { entity: stray, holder } : { entity: stray });
        }
      }
      if (sim.quiet === 'pending') {
        // The stalled agent stops here. Its lease runs out and the claim is released without it.
        sim.quiet = 'stalled';
        schedule(LEASE_MS, sim.index, { kind: 'expire' });
      } else if (step.left > 0) {
        schedule(int(rand, 3_000, 9_000), sim.index, { kind: 'edit', left: step.left - 1 });
      } else if (arm === 'dibs') {
        schedule(int(rand, 1_500, 4_000), sim.index, { kind: 'submit' });
      } else {
        finishTask(sim); // plain arm: commit on the branch and move on
      }
    } else if (step.kind === 'expire') {
      sim.quiet = 'done';
      release(sim, 'claim.expired');
      // The agent comes back later and asks again, like anyone else.
      schedule(int(rand, 20_000, 35_000), sim.index, { kind: 'claim' });
    } else if (step.kind === 'submit') {
      sampleCost(sim);
      sim.commit = hex(rand, 40);
      emit('land.submitted', sim.name, sim.current, { commit: sim.commit, footprint: footprintOf(sim) });
      passLine.push(sim.index);
      startPass();
    } else if (step.kind === 'resolve') {
      passLine.shift();
      passBusy = false;
      const commit = sim.commit;
      const roll = rand();
      const reason = sim.attempt > 0 ? null : roll < 0.14 ? 'check_failed' : roll < 0.19 ? 'stale' : null;
      const checkMs = int(rand, 5_000, 12_000);
      if (reason) {
        sim.attempt += 1;
        sim.rejectedSinceReceipt += 1;
        emit('land.rejected', sim.name, sim.current, {
          commit,
          reason,
          ...(reason === 'check_failed' ? { log_tail: `FAIL test_${sim.current[0]?.split(':').pop()} (exit 1)` } : {}),
        });
        // Rework, then try again.
        schedule(int(rand, 4_000, 9_000), sim.index, { kind: 'edit', left: int(rand, 0, 1) });
      } else {
        const trunkBefore = trunk;
        const trunkAfter = hex(rand, 40);
        receiptSeq += 1;
        const delta: Counters = {
          input: sim.counters.input - sim.atLastReceipt.input,
          output: sim.counters.output - sim.atLastReceipt.output,
          cache: sim.counters.cache - sim.atLastReceipt.cache,
        };
        const receipt = signer.seal({
          v: 1,
          seq: receiptSeq,
          prev: prevHash,
          ts: new Date(Math.floor(now / 1000) * 1000).toISOString().replace('.000Z', 'Z'),
          agent: sim.name,
          intent: sim.intent,
          trunk_before: trunk,
          trunk_after: trunkAfter,
          entities: footprintOf(sim),
          check: { cmd: CHECK_CMD, passed: true, duration_ms: checkMs, log_hash: b3(utf8(`${commit} ok`)) },
          cost: {
            model: MODEL,
            input_tokens: delta.input,
            output_tokens: delta.output,
            cache_read_tokens: delta.cache,
            micro_usd: microUsd(delta),
            wall_ms: now - sim.taskStartedAt,
          },
          rejected_before: sim.rejectedSinceReceipt,
        });
        prevHash = receipt.hash;
        trunk = trunkAfter;
        sim.atLastReceipt = { ...sim.counters };
        sim.rejectedSinceReceipt = 0;
        // Same payloads as the coordinator: the landing names its receipt by
        // number, and the receipt event carries the receipt itself as its data.
        emit('land.landed', sim.name, sim.current, { commit, trunk_before: trunkBefore, trunk_after: trunkAfter, receipt: receiptSeq });
        emit('receipt.issued', sim.name, [], { ...receipt });
        release(sim, 'claim.released');
        finishTask(sim);
      }
      startPass();
    }
  }

  if (arm === 'plain') {
    // Nobody saw anybody. Now the branches meet.
    const merged = new Map<string, string>();
    let anyCoupledClash = false;
    for (const sim of sims) {
      now += int(rand, 2_500, 5_000);
      const clash = [...sim.touched].filter((id) => merged.has(id));
      if (clash.length > 0) {
        emit('merge.conflict', sim.name, clash, { branch: sim.name, with: [...new Set(clash.map((id) => merged.get(id)))] });
        continue;
      }
      for (const id of sim.touched) {
        for (const other of near.get(id) ?? []) {
          const owner = merged.get(other);
          if (owner && owner !== sim.name) anyCoupledClash = true;
        }
      }
      for (const id of sim.touched) merged.set(id, sim.name);
      trunk = hex(rand, 40);
      emit('merge.clean', sim.name, [...sim.touched], { branch: sim.name, trunk_after: trunk });
    }
    now += int(rand, 8_000, 14_000);
    // Two branches that merged cleanly but changed coupled functions can still break the build.
    if (anyCoupledClash) emit('trunk.broken', undefined, undefined, { trunk, check: CHECK_CMD });
    else emit('trunk.green', undefined, undefined, { trunk, check: CHECK_CMD });
  }

  now += 1_000;
  emit('run.end', undefined, undefined, { arm, agents: agentCount, repo: 'larder', trunk });
  return { map, events, pubkey: arm === 'dibs' ? signer.pubkey : '' };
}

// Files

function provenance(seed: number, agents: number, tasks: number, commit: string, date: string): Provenance {
  return {
    kind: 'synthetic',
    source: 'web/scripts/simulate-run.ts',
    commit,
    date,
    command: `node scripts/simulate-run.ts --seed ${seed} --agents ${agents} --tasks ${tasks}`,
  };
}

function summarize(id: string, title: string, arm: Arm, agents: number, result: SimResult, prov: Provenance): RunSummary {
  const first = Date.parse(result.events[0]?.ts ?? '');
  const last = Date.parse(result.events.at(-1)?.ts ?? '');
  return { id, title, arm, agents, events: result.events.length, duration_ms: last - first, provenance: prov };
}

function gitCommit(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function main(argv: string[]): void {
  const arg = (name: string, fallback: string): string => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 && argv[index + 1] !== undefined ? (argv[index + 1] as string) : fallback;
  };
  const here = dirname(fileURLToPath(import.meta.url));
  const seed = Number(arg('seed', '7'));
  const agents = Number(arg('agents', '8'));
  const tasks = Number(arg('tasks', '4'));
  const outDir = resolve(arg('out', join(here, '..', 'public', 'data', 'runs')));
  const prov = provenance(seed, agents, tasks, arg('commit', gitCommit()), arg('date', new Date().toISOString().slice(0, 10)));

  const index: RunIndex = { runs: [], pairs: [] };
  // Runs written by other scripts, such as the house recording, stay in the list.
  const arms: Array<{ arm: Arm; id: string; title: string }> = [
    { arm: 'dibs', id: 'sim-dibs', title: `${agents} agents with Dibs` },
    { arm: 'plain', id: 'sim-plain', title: `${agents} agents on plain Git` },
  ];
  for (const { arm, id, title } of arms) {
    const result = simulate({ seed, agents, tasksPerAgent: tasks, arm });
    const meta: RunMeta = {
      id,
      title,
      arm,
      agents,
      repo: 'larder (fictional)',
      task: `Each agent makes ${tasks} small changes to a fictional key-value store. The repository, the agents and every number are generated.`,
      provenance: prov,
      map: result.map,
      ...(result.pubkey ? { pubkey: result.pubkey } : {}),
    };
    mkdirSync(join(outDir, id), { recursive: true });
    writeFileSync(join(outDir, id, 'meta.json'), `${JSON.stringify(meta)}\n`);
    writeFileSync(join(outDir, id, 'events.jsonl'), `${result.events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    index.runs.push(summarize(id, title, arm, agents, result, prov));
    console.log(`${id}: ${result.events.length} events`);
  }
  index.pairs.push({ id: 'sim-pair', title: `${agents} agents, same tasks, two ways`, plain: 'sim-plain', dibs: 'sim-dibs' });
  updateIndex(join(outDir, 'index.json'), index.runs, index.pairs);
}

if (import.meta.main) main(process.argv.slice(2));
