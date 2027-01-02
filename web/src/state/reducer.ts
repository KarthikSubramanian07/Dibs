/**
 * The view-state reducer.
 *
 * One pure function turns the PROTOCOL section 8 event stream into everything
 * the dashboard draws. Live mode feeds it events from the server as they
 * arrive, replay mode feeds it lines from events.jsonl, and both get the same
 * picture, which is the point of recording runs as event logs.
 *
 * Rules this module keeps:
 * - Pure and deterministic. No clocks, no randomness, no I/O. Time comes from
 *   event timestamps only.
 * - Never mutates its input. Untouched branches of the state are shared
 *   between versions, so keeping checkpoints for scrubbing is cheap.
 * - Never throws on odd input. Unknown event types and missing fields are
 *   counted in `ignored` and otherwise skipped.
 * - Only records what an event says. It does not guess at things the daemon
 *   did not announce (for example it does not expire a lease by itself).
 */

import * as decode from '../protocol/decode';
import type { DibsEvent, FootprintEntry, HolderRecord, MapSnapshot, Receipt } from '../protocol/types';

/** An entity as the map needs it. */
export interface EntityView {
  id: string;
  path: string;
  kind: string;
  name: string;
  /** Line count. Zero when the entity was first seen in an event and its size is unknown. */
  lines: number;
  startLine: number;
  /** False when the entity came from an event instead of the map. */
  known: boolean;
}

/** One active claim. */
export interface Claim {
  agent: string;
  intent: string;
  /** Event time the claim was granted, ms since the epoch. */
  since: number;
  /** Time the lease runs out if it is not renewed, when the event carried a lease. */
  expiresAt: number | null;
}

/** Cumulative model usage for one agent, straight from `cost.sample`. */
export interface Cost {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  microUsd: number;
}

export interface AgentView {
  name: string;
  /** Color index assigned by the coordinator. */
  color: number;
  model: string | null;
  joinedAt: number;
  present: boolean;
  cost: Cost;
  /**
   * Spend already attributed to an outcome. The gap between `cost.microUsd`
   * and this number is work still in flight.
   */
  settledMicroUsd: number;
  /** Spend attributed to attempts that reached the trunk. */
  landedMicroUsd: number;
  /** Spend attributed to attempts that did not reach the trunk. */
  wastedMicroUsd: number;
  edits: number;
  linesAdded: number;
  linesRemoved: number;
  landed: number;
  rejected: number;
  denied: number;
  /**
   * Time spent blocked, as Simon's /v1/stats counts it: a spell runs from the
   * first denial or queued answer to the agent's next granted claim. This is
   * the sum of the spells that have ended.
   */
  blockedMs: number;
  blockedSpells: number;
  /** Start of a blocked spell that has not ended, or null. */
  blockedSince: number | null;
}

export type LandingStatus = 'in_pass' | 'landed' | 'rejected';

/** One trip through the gate. */
export interface Landing {
  /** Sequence number of the `land.submitted` event. */
  id: number;
  agent: string;
  commit: string | null;
  footprint: FootprintEntry[];
  submittedAt: number;
  status: LandingStatus;
  reason: string | null;
  /** Tail of the check log or other detail sent with a rejection. */
  detail: string | null;
  resolvedAt: number | null;
  receiptSeq: number | null;
  trunkAfter: string | null;
}

/** One branch merged at the end of a plain Git run. */
export interface MergeRecord {
  seq: number;
  at: number;
  agent: string;
  clean: boolean;
  entities: string[];
}

/** A denied claim, kept briefly so the chart can show the bounce. */
export interface Denial {
  seq: number;
  at: number;
  agent: string;
  entities: string[];
  holders: HolderRecord[];
  suggestions: string[];
}

/** A heads-up between two coupled entities held by different agents. */
export interface Headsup {
  seq: number;
  at: number;
  agent: string;
  entity: string;
  coupled: string;
  holder: string;
}

/** Edit activity on one entity. */
export interface Activity {
  edits: number;
  added: number;
  removed: number;
  lastAt: number;
  lastAgent: string;
  /** Every agent that has edited the entity, in order of first edit. */
  editors: string[];
}

export interface RunInfo {
  arm: string | null;
  agents: number | null;
  repo: string | null;
  trunk: string | null;
  /** Spending limit for the whole run, when the coordinator announced one. */
  budgetMicroUsd: number | null;
}

export interface Counts {
  granted: number;
  denied: number;
  queued: number;
  released: number;
  expired: number;
  headsups: number;
  edits: number;
  editsBlocked: number;
  submitted: number;
  landed: number;
  rejected: number;
  rejectedBy: Record<string, number>;
  mergeConflicts: number;
  mergeClean: number;
  trunkBroken: number;
}

export interface ViewState {
  /** Sequence number of the last applied event, or -1. */
  seq: number;
  /** Time of the last applied event, ms since the epoch, or 0. */
  clock: number;
  startedAt: number | null;
  endedAt: number | null;
  run: RunInfo | null;
  /** File paths in display order. */
  files: string[];
  entities: Record<string, EntityView>;
  /** Coupling edges, `[from, to]` meaning `from` uses `to`. */
  edges: Array<[string, string]>;
  /** Entity id to the claim on it. */
  holders: Record<string, Claim>;
  /** Entity id to the agents waiting for it, first in line first. */
  queues: Record<string, string[]>;
  agents: Record<string, AgentView>;
  /** Agent names in join order. */
  agentOrder: string[];
  /** Landings submitted and not yet resolved. The first one is at the gate. */
  passQueue: Landing[];
  /** Resolved landings, oldest first. */
  landings: Landing[];
  merges: MergeRecord[];
  receipts: Receipt[];
  /** How many receipts the ledger holds before the first one in `receipts`. A live board starts with the newest only. */
  earlierReceipts: number;
  trunk: { commit: string | null; green: boolean };
  activity: Record<string, Activity>;
  counts: Counts;
  /** The most recent events, oldest first, for the ticker. */
  recent: DibsEvent[];
  denials: Denial[];
  headsups: Headsup[];
  /** Events that were skipped: unknown type, out of order, or missing what they need. */
  ignored: number;
}

/** How many events the ticker keeps. */
export const RECENT_LIMIT = 80;
/** How many denials and heads-ups are kept for transient effects. */
export const EFFECT_LIMIT = 12;

const ZERO_COST: Cost = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, microUsd: 0 };

function emptyCounts(): Counts {
  return {
    granted: 0,
    denied: 0,
    queued: 0,
    released: 0,
    expired: 0,
    headsups: 0,
    edits: 0,
    editsBlocked: 0,
    submitted: 0,
    landed: 0,
    rejected: 0,
    rejectedBy: {},
    mergeConflicts: 0,
    mergeClean: 0,
    trunkBroken: 0,
  };
}

/**
 * The state before any event. With a map snapshot the map starts
 * with every file and entity in place; without one, entities appear as events
 * mention them.
 */
export function initialState(map?: MapSnapshot): ViewState {
  const entities: Record<string, EntityView> = {};
  const files: string[] = [];
  const seenFiles = new Set<string>();
  for (const record of map?.entities ?? []) {
    entities[record.id] = {
      id: record.id,
      path: record.path,
      kind: record.kind,
      name: record.name,
      lines: Math.max(1, record.end_line - record.start_line + 1),
      startLine: record.start_line,
      known: true,
    };
    if (!seenFiles.has(record.path)) {
      seenFiles.add(record.path);
      files.push(record.path);
    }
  }
  const holders: Record<string, Claim> = {};
  for (const holder of map?.holders ?? []) {
    const expires = decode.parseTs(holder.expires_at);
    holders[holder.entity] = {
      agent: holder.agent,
      intent: holder.intent ?? '',
      since: 0,
      expiresAt: Number.isNaN(expires) ? null : expires,
    };
  }
  // A page that opens in the middle of a run starts with the agents and the
  // line the coordinator reports, so held blocks get their owner's color.
  const agents: Record<string, AgentView> = {};
  const agentOrder: string[] = [];
  for (const record of map?.agents ?? []) {
    if (agents[record.name]) continue;
    agents[record.name] = { ...newAgent(record.name, agentOrder.length, 0), color: record.color ?? agentOrder.length, model: record.model ?? null };
    agentOrder.push(record.name);
  }
  const queues: Record<string, string[]> = {};
  for (const waiting of map?.queue ?? []) {
    for (const id of waiting.entities) {
      const line = (queues[id] ??= []);
      if (!line.includes(waiting.agent)) line.push(waiting.agent);
    }
  }
  return {
    seq: map?.seq ?? -1,
    clock: 0,
    startedAt: null,
    endedAt: null,
    run: null,
    files,
    entities,
    edges: map?.edges ?? [],
    holders,
    queues,
    agents,
    agentOrder,
    passQueue: [],
    landings: [],
    merges: [],
    receipts: [],
    earlierReceipts: 0,
    trunk: { commit: map?.trunk ?? null, green: true },
    activity: {},
    counts: emptyCounts(),
    recent: [],
    denials: [],
    headsups: [],
    ignored: 0,
  };
}

/** Applies a list of events in order. */
export function reduceAll(state: ViewState, events: readonly DibsEvent[]): ViewState {
  let next = state;
  for (const event of events) next = reduce(next, event);
  return next;
}

/**
 * Applies one event. Events at or below the current sequence number are
 * skipped, which makes reconnecting to a live stream safe.
 */
export function reduce(state: ViewState, event: DibsEvent): ViewState {
  if (event.seq <= state.seq) return { ...state, ignored: state.ignored + 1 };
  const at = decode.parseTs(event.ts);
  const clock = Number.isNaN(at) ? state.clock : Math.max(state.clock, at);
  const base: ViewState = {
    ...state,
    seq: event.seq,
    clock,
    recent: appendCapped(state.recent, event, RECENT_LIMIT),
  };
  const handler = handlers[event.type];
  if (!handler) return { ...base, ignored: base.ignored + 1 };
  return handler(base, event, clock);
}

type Handler = (state: ViewState, event: DibsEvent, at: number) => ViewState;

const handlers: Record<string, Handler | undefined> = {
  'run.start': (state, event, at) => ({
    ...state,
    startedAt: at,
    endedAt: null,
    run: {
      arm: decode.str(event.data, 'arm') ?? null,
      agents: decode.num(event.data, 'agents', 'agent_count') ?? null,
      repo: decode.str(event.data, 'repo') ?? null,
      trunk: decode.str(event.data, 'trunk') ?? null,
      budgetMicroUsd: budgetOf(event.data),
    },
    trunk: { ...state.trunk, commit: decode.str(event.data, 'trunk') ?? state.trunk.commit },
  }),

  'run.end': (state, _event, at) => {
    // Whatever an agent spent and never landed is settled as waste when the
    // run closes. Before this point it is only "in flight".
    let agents = state.agents;
    for (const name of state.agentOrder) {
      const agent = agents[name];
      if (!agent) continue;
      const open = agent.cost.microUsd - agent.settledMicroUsd;
      if (open > 0) {
        agents = {
          ...agents,
          [name]: { ...agent, settledMicroUsd: agent.cost.microUsd, wastedMicroUsd: agent.wastedMicroUsd + open },
        };
      }
    }
    return { ...state, agents, endedAt: at };
  },

  'agent.join': (state, event, at) => {
    const name = event.agent ?? decode.str(event.data, 'name');
    if (!name) return skip(state);
    const existing = state.agents[name];
    const agent: AgentView = {
      ...(existing ?? newAgent(name, state.agentOrder.length, at)),
      color: decode.num(event.data, 'color', 'color_index') ?? existing?.color ?? state.agentOrder.length,
      model: decode.str(event.data, 'model') ?? existing?.model ?? null,
      present: true,
    };
    return {
      ...state,
      agents: { ...state.agents, [name]: agent },
      agentOrder: existing ? state.agentOrder : [...state.agentOrder, name],
    };
  },

  'agent.leave': (state, event) => {
    const name = event.agent ?? decode.str(event.data, 'name');
    if (!name) return skip(state);
    const next = touchAgent(state, name, state.clock, (agent) => ({ ...agent, present: false }));
    // Leaving releases every claim (PROTOCOL section 9), whether or not the
    // daemon also sends explicit release events.
    return {
      ...next,
      holders: omitWhere(next.holders, (claim) => claim.agent === name),
      queues: dropFromQueues(next.queues, name, null),
    };
  },

  'claim.granted': (state, event, at) => {
    const name = event.agent;
    const ids = event.entities ?? [];
    if (!name || ids.length === 0) return skip(state);
    const lease = decode.num(event.data, 'lease_ms');
    const claim: Claim = {
      agent: name,
      intent: decode.str(event.data, 'intent') ?? '',
      since: at,
      expiresAt: lease === undefined ? null : at + lease,
    };
    const holders = { ...state.holders };
    for (const id of ids) holders[id] = claim;
    const next = withEntities(touchAgent(state, name, at, endBlocked(at)), ids);
    return {
      ...next,
      holders,
      queues: dropFromQueues(next.queues, name, ids),
      counts: { ...next.counts, granted: next.counts.granted + 1 },
    };
  },

  'claim.denied': (state, event, at) => {
    const name = event.agent;
    const ids = event.entities ?? [];
    if (!name) return skip(state);
    const denial: Denial = {
      seq: event.seq,
      at,
      agent: name,
      entities: ids,
      holders: decode.holders(event.data),
      suggestions: decode.strList(event.data, 'suggestions'),
    };
    const next = withEntities(
      touchAgent(state, name, at, (agent) => ({ ...agent, denied: agent.denied + 1, blockedSince: agent.blockedSince ?? at })),
      [...ids, ...denial.suggestions],
    );
    return {
      ...next,
      denials: appendCapped(next.denials, denial, EFFECT_LIMIT),
      counts: { ...next.counts, denied: next.counts.denied + 1 },
    };
  },

  'claim.queued': (state, event, at) => {
    const name = event.agent;
    const ids = event.entities ?? [];
    if (!name || ids.length === 0) return skip(state);
    const queues = { ...state.queues };
    for (const id of ids) {
      const line = queues[id] ?? [];
      if (!line.includes(name)) queues[id] = [...line, name];
    }
    const next = withEntities(touchAgent(state, name, at, startBlocked(at)), ids);
    return { ...next, queues, counts: { ...next.counts, queued: next.counts.queued + 1 } };
  },

  'claim.released': (state, event) => releaseClaims(state, event, 'released'),
  'claim.expired': (state, event) => releaseClaims(state, event, 'expired'),

  'claim.headsup': (state, event, at) => {
    const name = event.agent;
    const entity = event.entities?.[0];
    const coupled = decode.str(event.data, 'coupled', 'coupled_entity', 'entity');
    const holder = decode.str(event.data, 'holder', 'agent');
    if (!name || !entity || !coupled || !holder) return skip(state);
    const headsup: Headsup = { seq: event.seq, at, agent: name, entity, coupled, holder };
    const next = withEntities(state, [entity, coupled]);
    return {
      ...next,
      headsups: appendCapped(next.headsups, headsup, EFFECT_LIMIT),
      counts: { ...next.counts, headsups: next.counts.headsups + 1 },
    };
  },

  edit: (state, event, at) => {
    const name = event.agent;
    if (!name) return skip(state);
    const entity = decode.str(event.data, 'entity') ?? event.entities?.[0];
    const added = decode.num(event.data, 'added', 'lines_added') ?? 0;
    const removed = decode.num(event.data, 'removed', 'lines_removed') ?? 0;
    let next = touchAgent(state, name, at, (agent) => ({
      ...agent,
      edits: agent.edits + 1,
      linesAdded: agent.linesAdded + added,
      linesRemoved: agent.linesRemoved + removed,
    }));
    if (entity) {
      next = withEntities(next, [entity]);
      const before = next.activity[entity];
      next = {
        ...next,
        activity: {
          ...next.activity,
          [entity]: {
            edits: (before?.edits ?? 0) + 1,
            added: (before?.added ?? 0) + added,
            removed: (before?.removed ?? 0) + removed,
            lastAt: at,
            lastAgent: name,
            editors: before?.editors.includes(name) ? before.editors : [...(before?.editors ?? []), name],
          },
        },
      };
    }
    return { ...next, counts: { ...next.counts, edits: next.counts.edits + 1 } };
  },

  'edit.blocked': (state, event, at) => {
    const name = event.agent;
    if (!name) return skip(state);
    const entity = decode.str(event.data, 'entity') ?? event.entities?.[0];
    const next = entity ? withEntities(touchAgent(state, name, at, same), [entity]) : touchAgent(state, name, at, same);
    return { ...next, counts: { ...next.counts, editsBlocked: next.counts.editsBlocked + 1 } };
  },

  'land.submitted': (state, event, at) => {
    const name = event.agent;
    if (!name) return skip(state);
    const landing: Landing = {
      id: event.seq,
      agent: name,
      commit: decode.str(event.data, 'commit') ?? null,
      footprint: decode.footprint(event.data, event.entities),
      submittedAt: at,
      status: 'in_pass',
      reason: null,
      detail: null,
      resolvedAt: null,
      receiptSeq: null,
      trunkAfter: null,
    };
    const next = withEntities(
      touchAgent(state, name, at, same),
      landing.footprint.map((entry) => entry.id),
    );
    return {
      ...next,
      passQueue: [...next.passQueue, landing],
      counts: { ...next.counts, submitted: next.counts.submitted + 1 },
    };
  },

  'land.rejected': (state, event, at) => {
    const name = event.agent;
    if (!name) return skip(state);
    const reason = decode.str(event.data, 'reason') ?? 'unknown';
    const [pending, passQueue] = takeLanding(state.passQueue, name, decode.str(event.data, 'commit'));
    const landing: Landing = {
      ...(pending ?? orphanLanding(event, name, at)),
      status: 'rejected',
      reason,
      detail: decode.str(event.data, 'log_tail', 'detail', 'message') ?? null,
      resolvedAt: at,
    };
    const next = settle(state, name, at, false);
    return {
      ...next,
      passQueue,
      landings: [...next.landings, landing],
      counts: {
        ...next.counts,
        rejected: next.counts.rejected + 1,
        rejectedBy: { ...next.counts.rejectedBy, [reason]: (next.counts.rejectedBy[reason] ?? 0) + 1 },
      },
    };
  },

  'land.landed': (state, event, at) => {
    const name = event.agent;
    if (!name) return skip(state);
    const trunkAfter = decode.str(event.data, 'trunk_after') ?? null;
    const [pending, passQueue] = takeLanding(state.passQueue, name, decode.str(event.data, 'commit'));
    const landing: Landing = {
      ...(pending ?? orphanLanding(event, name, at)),
      status: 'landed',
      resolvedAt: at,
      receiptSeq: decode.num(event.data, 'receipt_seq', 'receipt') ?? null,
      trunkAfter,
    };
    const next = settle(state, name, at, true);
    return {
      ...next,
      passQueue,
      landings: [...next.landings, landing],
      trunk: { commit: trunkAfter ?? next.trunk.commit, green: true },
      counts: { ...next.counts, landed: next.counts.landed + 1 },
    };
  },

  'merge.conflict': (state, event, at) => mergeOutcome(state, event, at, false),
  'merge.clean': (state, event, at) => mergeOutcome(state, event, at, true),

  'trunk.broken': (state) => ({
    ...state,
    trunk: { ...state.trunk, green: false },
    counts: { ...state.counts, trunkBroken: state.counts.trunkBroken + 1 },
  }),

  'trunk.green': (state, event) => ({
    ...state,
    trunk: { commit: decode.str(event.data, 'trunk', 'commit') ?? state.trunk.commit, green: true },
  }),

  'receipt.issued': (state, event) => {
    const receipt = decode.receipt(event.data);
    if (!receipt) return skip(state);
    if (state.receipts.some((known) => known.seq === receipt.seq)) return state;
    return { ...state, receipts: [...state.receipts, receipt] };
  },

  'cost.sample': (state, event, at) => {
    const name = event.agent;
    if (!name) return skip(state);
    const sample = decode.costSample(event.data);
    return touchAgent(state, name, at, (agent) => ({
      ...agent,
      model: sample.model ?? agent.model,
      // Counters are cumulative. A sample that goes backwards is a late
      // delivery, so each counter only ever moves up.
      cost: {
        inputTokens: Math.max(agent.cost.inputTokens, sample.inputTokens ?? 0),
        outputTokens: Math.max(agent.cost.outputTokens, sample.outputTokens ?? 0),
        cacheReadTokens: Math.max(agent.cost.cacheReadTokens, sample.cacheReadTokens ?? 0),
        microUsd: Math.max(agent.cost.microUsd, sample.microUsd ?? 0),
      },
    }));
  },
};

const same = (agent: AgentView): AgentView => agent;

const startBlocked =
  (at: number) =>
  (agent: AgentView): AgentView =>
    agent.blockedSince === null ? { ...agent, blockedSince: at } : agent;

const endBlocked =
  (at: number) =>
  (agent: AgentView): AgentView =>
    agent.blockedSince === null
      ? agent
      : { ...agent, blockedSince: null, blockedMs: agent.blockedMs + Math.max(0, at - agent.blockedSince), blockedSpells: agent.blockedSpells + 1 };

/** A run budget from `run.start`, in micro-dollars. Accepts dollars or micro-dollars. */
function budgetOf(data: DibsEvent['data']): number | null {
  const micro = decode.num(data, 'budget_micro_usd');
  if (micro !== undefined && micro > 0) return micro;
  const usd = decode.num(data, 'budget_usd');
  return usd !== undefined && usd > 0 ? Math.round(usd * 1e6) : null;
}

function skip(state: ViewState): ViewState {
  return { ...state, ignored: state.ignored + 1 };
}

function newAgent(name: string, index: number, at: number): AgentView {
  return {
    name,
    color: index,
    model: null,
    joinedAt: at,
    present: true,
    cost: ZERO_COST,
    settledMicroUsd: 0,
    landedMicroUsd: 0,
    wastedMicroUsd: 0,
    edits: 0,
    linesAdded: 0,
    linesRemoved: 0,
    landed: 0,
    rejected: 0,
    denied: 0,
    blockedMs: 0,
    blockedSpells: 0,
    blockedSince: null,
  };
}

/** Updates one agent, creating it first if an event names an agent that never joined. */
function touchAgent(state: ViewState, name: string, at: number, update: (agent: AgentView) => AgentView): ViewState {
  const existing = state.agents[name];
  const updated = update(existing ?? newAgent(name, state.agentOrder.length, at));
  if (existing && updated === existing) return state;
  return {
    ...state,
    agents: { ...state.agents, [name]: updated },
    agentOrder: existing ? state.agentOrder : [...state.agentOrder, name],
  };
}

/** Makes sure every id has an entity record, so events about new entities still show up on the chart. */
function withEntities(state: ViewState, ids: readonly string[]): ViewState {
  let entities = state.entities;
  let files = state.files;
  for (const id of ids) {
    if (entities[id]) continue;
    const parsed = decode.parseEntityId(id);
    if (entities === state.entities) entities = { ...entities };
    entities[id] = { id, path: parsed.path, kind: parsed.kind, name: parsed.name, lines: 0, startLine: 0, known: false };
    if (!files.includes(parsed.path)) files = [...files, parsed.path];
  }
  return entities === state.entities ? state : { ...state, entities, files };
}

function releaseClaims(state: ViewState, event: DibsEvent, kind: 'released' | 'expired'): ViewState {
  const name = event.agent;
  const ids = event.entities ?? [];
  if (!name || ids.length === 0) return skip(state);
  const holders = { ...state.holders };
  for (const id of ids) {
    // Only the holder's own claim goes away. A release that arrives after the
    // entity changed hands must not evict the new holder.
    if (holders[id]?.agent === name) delete holders[id];
  }
  // The coordinator sends the same event, marked `queued`, when a request
  // that was waiting in line is given up or times out. Either way the agent
  // is no longer in line for these entities.
  return { ...state, holders, queues: dropFromQueues(state.queues, name, ids), counts: { ...state.counts, [kind]: state.counts[kind] + 1 } };
}

/**
 * Attributes the agent's spend since its last outcome to this outcome.
 * Landed spend is productive, everything else is waste. See the method note
 * in the Compare view for what this does and does not capture.
 */
function settle(state: ViewState, name: string, at: number, landed: boolean): ViewState {
  return touchAgent(state, name, at, (agent) => {
    const open = Math.max(0, agent.cost.microUsd - agent.settledMicroUsd);
    return {
      ...agent,
      settledMicroUsd: agent.cost.microUsd,
      landedMicroUsd: agent.landedMicroUsd + (landed ? open : 0),
      wastedMicroUsd: agent.wastedMicroUsd + (landed ? 0 : open),
      landed: agent.landed + (landed ? 1 : 0),
      rejected: agent.rejected + (landed ? 0 : 1),
    };
  });
}

function mergeOutcome(state: ViewState, event: DibsEvent, at: number, clean: boolean): ViewState {
  const name = event.agent ?? decode.str(event.data, 'branch');
  if (!name) return skip(state);
  const record: MergeRecord = { seq: event.seq, at, agent: name, clean, entities: event.entities ?? [] };
  const next = withEntities(settle(state, name, at, clean), record.entities);
  return {
    ...next,
    merges: [...next.merges, record],
    trunk: clean ? { ...next.trunk, commit: decode.str(event.data, 'trunk_after', 'trunk') ?? next.trunk.commit } : next.trunk,
    counts: clean
      ? { ...next.counts, mergeClean: next.counts.mergeClean + 1 }
      : { ...next.counts, mergeConflicts: next.counts.mergeConflicts + 1 },
  };
}

/** Removes and returns the agent's pending landing: the one with the matching commit, or its oldest. */
function takeLanding(queue: Landing[], agent: string, commit: string | undefined): [Landing | undefined, Landing[]] {
  let index = commit ? queue.findIndex((item) => item.agent === agent && item.commit === commit) : -1;
  if (index < 0) index = queue.findIndex((item) => item.agent === agent);
  if (index < 0) return [undefined, queue];
  return [queue[index], [...queue.slice(0, index), ...queue.slice(index + 1)]];
}

/** A landing whose submission was never seen, for example when the stream was joined midway. */
function orphanLanding(event: DibsEvent, agent: string, at: number): Landing {
  return {
    id: event.seq,
    agent,
    commit: decode.str(event.data, 'commit') ?? null,
    footprint: decode.footprint(event.data, event.entities),
    submittedAt: at,
    status: 'in_pass',
    reason: null,
    detail: null,
    resolvedAt: null,
    receiptSeq: null,
    trunkAfter: null,
  };
}

function appendCapped<T>(list: readonly T[], item: T, limit: number): T[] {
  const start = Math.max(0, list.length + 1 - limit);
  return [...list.slice(start), item];
}

function omitWhere<T>(record: Record<string, T>, drop: (value: T) => boolean): Record<string, T> {
  let changed = false;
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (drop(value)) changed = true;
    else out[key] = value;
  }
  return changed ? out : record;
}

/** Removes an agent from the queues of the given entities, or from every queue when `ids` is null. */
function dropFromQueues(
  queues: Record<string, string[]>,
  agent: string,
  ids: readonly string[] | null,
): Record<string, string[]> {
  let out = queues;
  for (const id of ids ?? Object.keys(queues)) {
    const line = out[id];
    if (!line?.includes(agent)) continue;
    if (out === queues) out = { ...queues };
    const rest = line.filter((name) => name !== agent);
    if (rest.length > 0) out[id] = rest;
    else delete out[id];
  }
  return out;
}
