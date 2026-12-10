/**
 * The guided sequence of presentation mode, as plain functions.
 *
 * Five steps, each a single press of "next": join as a visitor, call dibs on
 * a function a bot holds and be refused by name, call dibs on a free
 * function and get it, land it through the gate, and read its receipt.
 *
 * Against a live Simon every step picks its target from the live map at the
 * moment it runs, and copes with the world moving under it: a bot lets go of
 * the function a moment before the call, another visitor takes the free one
 * first, a lease runs out while the presenter talks, the house asks for a
 * pause between landings. Each of those is retried with a line saying what
 * happened, so a step never ends in a state the presenter cannot leave.
 *
 * Against a recording the same five steps are moments in the run: one bot's
 * refusal, its next claim, its landing and its receipt.
 */

import * as decode from '../protocol/decode';
import type { HolderRecord, Receipt } from '../protocol/types';
import type { Caller, Reply } from '../playback/http';
import { errorOf } from '../playback/http';
import type { Timeline } from '../playback/timeline';
import type { ViewState } from '../state/reducer';

/** The name the presenter joins under. A number is added when someone else has it. */
export const PRESENT_NAME = 'visitor-wren';

/** Entity kinds the house can write a change to. */
export const EDITABLE = new Set(['fn', 'method', 'var']);

export const STEPS = ['Join as an agent', 'Call dibs on a taken function', 'Call dibs on a free one', 'Land it through the gate', 'Read the receipt'] as const;

export interface Seat {
  agent: string;
  token: string;
  color: number;
}

/** A function another agent holds, as the live map shows it. */
export interface HeldTarget {
  entity: string;
  agent: string;
  since: number;
}

function isBot(agent: string): boolean {
  return agent.startsWith('house-');
}

function editable(state: ViewState, id: string): boolean {
  const entity = state.entities[id];
  return entity !== undefined && EDITABLE.has(entity.kind);
}

/**
 * Functions held by anyone but `me`: the scripted bots first, then the newest
 * claim first, because a fresh claim is the one most likely to still be held
 * when the call arrives.
 */
export function heldByOthers(state: ViewState, me: string): HeldTarget[] {
  return Object.entries(state.holders)
    .filter(([id, claim]) => claim.agent !== me && editable(state, id))
    .map(([entity, claim]) => ({ entity, agent: claim.agent, since: claim.since }))
    .sort((a, b) => Number(isBot(b.agent)) - Number(isBot(a.agent)) || b.since - a.since);
}

/** Functions nobody holds or waits for, in file order, with `prefer` first in its own order. */
export function freeEntities(state: ViewState, prefer: string[] = []): string[] {
  const free = (id: string) => editable(state, id) && !state.holders[id] && !(state.queues[id]?.length ?? 0);
  const inOrder = state.files.flatMap((file) =>
    Object.values(state.entities)
      .filter((entity) => entity.path === file)
      .sort((a, b) => a.startLine - b.startLine)
      .map((entity) => entity.id),
  );
  const preferred = prefer.filter(free);
  return [...preferred, ...inOrder.filter((id) => free(id) && !preferred.includes(id))];
}

/** The short name of an entity: the function name, or the path of a file. */
export function nameOf(id: string): string {
  const parsed = decode.parseEntityId(id);
  return parsed.kind === 'file' ? parsed.path : parsed.name;
}

/** A step that could not finish. The message says what to do. */
export class StepError extends Error {}

/** The seat was lost: Simon restarted, or the house sent an idle visitor away. */
export class SeatLost extends Error {}

export interface Env {
  call: Caller;
  /** The live map as it is now. */
  state: () => ViewState | null;
  /**
   * The map read straight from Simon, not from the stream. A step that finds
   * nothing to act on in the streamed map asks this before it waits longer,
   * so a stream that has stalled cannot hold a step up.
   */
  snapshot?: () => Promise<ViewState | null>;
  /** Waits, and throws if the sequence was restarted meanwhile. */
  wait: (ms: number) => Promise<void>;
  /** Shows a line under the running step. */
  note: (text: string) => void;
  now: () => number;
}

const INTENT = 'showing Dibs from the web page';

async function attempt(env: Env, run: () => Promise<Reply>, failures: { count: number }): Promise<Reply | null> {
  try {
    return await run();
  } catch (error) {
    failures.count += 1;
    if (failures.count > 4) throw new StepError(`Simon did not answer (${error instanceof Error ? error.message : String(error)}). Press next to try again.`);
    env.note('Simon did not answer. Trying again.');
    await env.wait(600);
    return null;
  }
}

/** Waits as long as Simon asked, at most `capS` seconds, saying why. */
async function backOff(env: Env, seconds: number | null, why: string, capS = 12): Promise<void> {
  const wait = Math.min(Math.max(seconds ?? 1, 0.5), capS);
  env.note(`${why} Trying again in ${Math.ceil(wait)} s.`);
  await env.wait(wait * 1000);
}

/** Step 1: join under PRESENT_NAME, or the first free numbered form of it. */
export async function join(env: Env, base = PRESENT_NAME): Promise<Seat> {
  const failures = { count: 0 };
  let suffix = 1;
  const deadline = env.now() + 30_000;
  while (env.now() < deadline) {
    const name = suffix === 1 ? base : `${base}-${suffix}`;
    const reply = await attempt(env, () => env.call('POST', '/v1/agents', { name, model: 'a person, presenting from the web page' }), failures);
    if (!reply) continue;
    if (reply.status === 200 && typeof reply.data['token'] === 'string') {
      return { agent: String(reply.data['agent'] ?? name), token: reply.data['token'], color: Number(reply.data['color']) || 0 };
    }
    const { code, message } = errorOf(reply.data);
    if (reply.status === 409 && code === 'agent_exists' && suffix < 9) {
      suffix += 1;
      continue;
    }
    if (reply.status === 429 || reply.status === 503) {
      await backOff(env, reply.retryAfter, reply.status === 503 ? 'The house is full.' : 'Simon asked for a pause.', 5);
      continue;
    }
    throw new StepError(message);
  }
  throw new StepError('Could not join in 30 s. Press next to try again.');
}

export interface Refusal {
  entity: string;
  holder: string;
  intent: string;
  suggestions: string[];
}

async function release(env: Env, seat: Seat, entity: string): Promise<void> {
  try {
    await env.call('DELETE', '/v1/claims', { entities: [entity] }, seat.token);
  } catch {
    // The lease ends it anyway.
  }
}

/** How often a step that finds nothing in the streamed map asks Simon directly. */
const SNAPSHOT_EVERY_MS = 1500;

/** Step 2: call dibs on a function another agent holds, and be refused by name. */
export async function refuse(env: Env, seat: Seat, limitMs = 20_000): Promise<Refusal> {
  const failures = { count: 0 };
  const started = env.now();
  const deadline = started + limitMs;
  const slipped = new Set<string>();
  const open = (state: ViewState | null) => (state ? heldByOthers(state, seat.agent).find((item) => !slipped.has(`${item.entity}@${item.since}`)) : undefined);
  let asked = started;
  while (env.now() < deadline) {
    let target = open(env.state());
    if (!target && env.snapshot && env.now() - asked >= SNAPSHOT_EVERY_MS) {
      asked = env.now();
      target = open(await env.snapshot().catch(() => null));
    }
    if (!target) {
      const left = Math.max(0, Math.ceil((deadline - env.now()) / 1000));
      env.note(`No bot holds a function at this moment. Waiting for the next one to call dibs (${left} s left).`);
      await env.wait(250);
      continue;
    }
    env.note(`Calling dibs on ${nameOf(target.entity)}, which ${target.agent} holds.`);
    const reply = await attempt(env, () => env.call('POST', '/v1/claims', { entities: [target.entity], intent: INTENT, wait: false }, seat.token), failures);
    if (!reply) continue;
    if (reply.status === 409) {
      const { bag } = errorOf(reply.data);
      const holders: HolderRecord[] = decode.holders(bag);
      const holder = holders.find((item) => item.entity === target.entity) ?? holders[0];
      return {
        entity: target.entity,
        holder: holder?.agent ?? target.agent,
        intent: holder?.intent ?? '',
        suggestions: decode.strList(bag, 'suggestions'),
      };
    }
    if (reply.status === 200 || reply.status === 202) {
      // The holder let go between the map and the call, so the dibs went to us. Hand it back and pick again.
      await release(env, seat, target.entity);
      slipped.add(`${target.entity}@${target.since}`);
      env.note(`${target.agent} let go of ${nameOf(target.entity)} a moment before the call. Picking another.`);
      continue;
    }
    if (reply.status === 401) throw new SeatLost();
    if (reply.status === 429) {
      await backOff(env, reply.retryAfter, 'Simon asked for a pause.', 4);
      continue;
    }
    throw new StepError(errorOf(reply.data).message);
  }
  throw new StepError('No bot held a function for 20 s. Press next to try again.');
}

export interface Grant {
  entity: string;
  leaseMs: number | null;
}

/** Step 3: call dibs on a free function, the ones Simon suggested first. */
export async function grab(env: Env, seat: Seat, prefer: string[] = [], limitMs = 15_000): Promise<Grant> {
  const failures = { count: 0 };
  const deadline = env.now() + limitMs;
  const taken = new Set<string>();
  while (env.now() < deadline) {
    const state = env.state();
    // Something already ours counts: a retry after a dropped answer may find the claim made.
    const mine = state ? Object.entries(state.holders).find(([id, claim]) => claim.agent === seat.agent && editable(state, id)) : undefined;
    if (mine) return { entity: mine[0], leaseMs: mine[1].expiresAt === null ? null : Math.max(0, mine[1].expiresAt - mine[1].since) };
    const entity = state ? freeEntities(state, prefer).find((id) => !taken.has(id)) : undefined;
    if (!entity) {
      env.note('Every function is taken at this moment. Waiting for one to come free.');
      taken.clear();
      await env.wait(300);
      continue;
    }
    env.note(`Calling dibs on ${nameOf(entity)}.`);
    const reply = await attempt(env, () => env.call('POST', '/v1/claims', { entities: [entity], intent: INTENT, wait: false }, seat.token), failures);
    if (!reply) continue;
    if (reply.status === 200) return { entity, leaseMs: typeof reply.data['lease_ms'] === 'number' ? reply.data['lease_ms'] : null };
    if (reply.status === 409 || reply.status === 202) {
      if (reply.status === 202) await release(env, seat, entity);
      taken.add(entity);
      env.note(`Someone called dibs on ${nameOf(entity)} first. Picking another.`);
      continue;
    }
    if (reply.status === 401) throw new SeatLost();
    if (reply.status === 429) {
      await backOff(env, reply.retryAfter, 'Simon asked for a pause.', 4);
      continue;
    }
    throw new StepError(errorOf(reply.data).message);
  }
  throw new StepError('No function came free for 15 s. Press next to try again.');
}

export interface Landed {
  entity: string;
  receipt: Receipt | null;
  gateMs: number | null;
  checkMs: number | null;
}

const REASONS: Record<string, string> = {
  unclaimed: 'it touched something without dibs',
  stale: 'the trunk had moved under it',
  merge_conflict: 'it did not merge cleanly',
  check_failed: 'the check failed',
};

/**
 * Step 4: the house writes a one-line change to the function and takes it
 * through the gate. If the dibs ran out meanwhile, it is called again, on
 * another free function if someone else took this one.
 */
export async function land(env: Env, seat: Seat, first: string, limitMs = 60_000): Promise<Landed> {
  const failures = { count: 0 };
  const deadline = env.now() + limitMs;
  let entity = first;
  while (env.now() < deadline) {
    env.note(`Landing ${nameOf(entity)}: the gate merges it onto the trunk and runs the check.`);
    const reply = await attempt(env, () => env.call('POST', '/v1/house/land', { entity }, seat.token, 45_000), failures);
    if (!reply) continue;
    const { code, bag, message } = errorOf(reply.data);
    if (reply.status === 200) {
      const raw = reply.data['receipt'];
      return {
        entity,
        receipt: typeof raw === 'object' && raw !== null ? (raw as Receipt) : null,
        gateMs: typeof reply.data['gate_ms'] === 'number' ? reply.data['gate_ms'] : null,
        checkMs: typeof reply.data['check_ms'] === 'number' ? reply.data['check_ms'] : null,
      };
    }
    if (reply.status === 401) throw new SeatLost();
    if (reply.status === 409 && code === 'no_dibs') {
      const again = await env.call('POST', '/v1/claims', { entities: [entity], intent: INTENT, wait: false }, seat.token).catch(() => null);
      if (again?.status === 200) {
        env.note(`The dibs on ${nameOf(entity)} had run out. Called again.`);
        continue;
      }
      const before = entity;
      entity = (await grab(env, seat, [], Math.max(1000, deadline - env.now()))).entity;
      env.note(`The dibs on ${nameOf(before)} had run out and someone else has it now. Landing ${nameOf(entity)} instead.`);
      continue;
    }
    if (reply.status === 409 || reply.status === 400) {
      // The index is catching up with a landing that just happened.
      await env.wait(400);
      continue;
    }
    if (reply.status === 422) {
      env.note(`The gate sent it back: ${REASONS[String(bag['reason'])] ?? message}. Nothing reached the trunk. Trying again.`);
      await env.wait(500);
      continue;
    }
    if (reply.status === 429) {
      await backOff(env, reply.retryAfter, 'The house lands one change per visitor every 10 s.');
      continue;
    }
    failures.count += 1;
    if (failures.count > 4) throw new StepError(`${message} Press next to try again.`);
    await env.wait(800);
  }
  throw new StepError('The landing did not finish in a minute. Press next to try again.');
}

/** Leaving releases every claim, so a restart starts from nothing. */
export async function leave(call: Caller, seat: Seat): Promise<void> {
  try {
    await call('DELETE', `/v1/agents/${encodeURIComponent(seat.agent)}`, undefined, seat.token, 4000);
  } catch {
    // Best effort. The seat's claims expire with their leases.
  }
}

/** The five moments of the sequence in a recorded run, all by one agent. */
export interface RecordedScript {
  agent: string;
  holder: string;
  holderIntent: string;
  refused: string;
  granted: string;
  receipt: Receipt;
  gateMs: number | null;
  /** Milliseconds from the start of the run to each step's moment. */
  at: [number, number, number, number, number];
}

/**
 * Finds an agent in a recording that was refused, then called dibs on a
 * function, then landed that function with a receipt: the sequence the
 * presenter runs live.
 */
export function recordedScript(timeline: Timeline): RecordedScript | null {
  const { events, offsets } = timeline;
  const after = (from: number, match: (index: number) => boolean): number => {
    for (let index = from + 1; index < events.length; index += 1) if (match(index)) return index;
    return -1;
  };
  for (let d = 0; d < events.length; d += 1) {
    const denied = events[d];
    if (denied?.type !== 'claim.denied' || !denied.agent) continue;
    const agent = denied.agent;
    const g = after(d, (index) => events[index]?.type === 'claim.granted' && events[index]?.agent === agent);
    const granted = events[g]?.entities?.[0];
    if (g < 0 || !granted) continue;
    const l = after(g, (index) => events[index]?.type === 'land.landed' && events[index]?.agent === agent && (events[index]?.entities ?? []).includes(granted));
    const r = l < 0 ? -1 : after(l - 1, (index) => events[index]?.type === 'receipt.issued' && events[index]?.agent === agent);
    if (l < 0 || r < 0) continue;
    const joined = events.findIndex((event) => event.type === 'agent.join' && event.agent === agent);
    const holders = decode.holders(denied.data ?? {});
    const holder = holders.find((item) => item.entity === denied.entities?.[0]) ?? holders[0];
    const offset = (index: number) => offsets[index] ?? 0;
    const gate = events[l]?.data?.['gate_ms'];
    return {
      agent,
      holder: holder?.agent ?? '',
      holderIntent: holder?.intent ?? '',
      refused: denied.entities?.[0] ?? '',
      granted,
      receipt: events[r]?.data as unknown as Receipt,
      gateMs: typeof gate === 'number' ? gate : null,
      at: [offset(Math.max(joined, 0)), offset(d), offset(g), offset(l), offset(r)],
    };
  }
  return null;
}
