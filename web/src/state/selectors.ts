/**
 * Read-only questions about the view state. Kept apart from the reducer so
 * the state stores each fact once and every total is derived from it.
 */

import { fileEntityId } from '../protocol/decode';
import type { AgentView, Claim, EntityView, Landing, ViewState } from './reducer';

/** The claim covering an entity: its own, or a whole-file claim on its file. */
export function holderOf(state: ViewState, id: string): Claim | undefined {
  const direct = state.holders[id];
  if (direct) return direct;
  const entity = state.entities[id];
  return entity ? state.holders[fileEntityId(entity.path)] : undefined;
}

/** Number of entities each agent holds. */
export function heldCounts(state: ViewState): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const claim of Object.values(state.holders)) counts[claim.agent] = (counts[claim.agent] ?? 0) + 1;
  return counts;
}

export interface FileLane {
  path: string;
  /** Named entities in source order. The whole-file entity is not listed. */
  entities: EntityView[];
  /** Sum of entity line counts. */
  lines: number;
}

/** Files with their entities in source order, for the map. */
export function fileLanes(state: Pick<ViewState, 'files' | 'entities'>): FileLane[] {
  const byPath = new Map<string, EntityView[]>();
  for (const path of state.files) byPath.set(path, []);
  for (const entity of Object.values(state.entities)) {
    if (entity.kind === 'file') continue;
    const list = byPath.get(entity.path);
    if (list) list.push(entity);
    else byPath.set(entity.path, [entity]);
  }
  const lanes: FileLane[] = [];
  for (const [path, entities] of byPath) {
    entities.sort((a, b) => a.startLine - b.startLine || (a.id < b.id ? -1 : 1));
    lanes.push({ path, entities, lines: entities.reduce((sum, entity) => sum + entity.lines, 0) });
  }
  return lanes;
}

export interface Spend {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Input, output and cache-read tokens together. */
  tokens: number;
  microUsd: number;
  /** Spend on attempts that reached the trunk. */
  landedMicroUsd: number;
  /** Spend on attempts the gate rejected or that failed to merge, plus spend left unlanded at the end of the run. */
  wastedMicroUsd: number;
  /** Spend not yet attributed to any outcome. */
  inFlightMicroUsd: number;
}

/** Spend across all agents. */
export function spend(state: ViewState): Spend {
  const total: Spend = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    tokens: 0,
    microUsd: 0,
    landedMicroUsd: 0,
    wastedMicroUsd: 0,
    inFlightMicroUsd: 0,
  };
  for (const agent of Object.values(state.agents)) {
    total.inputTokens += agent.cost.inputTokens;
    total.outputTokens += agent.cost.outputTokens;
    total.cacheReadTokens += agent.cost.cacheReadTokens;
    total.microUsd += agent.cost.microUsd;
    total.landedMicroUsd += agent.landedMicroUsd;
    total.wastedMicroUsd += agent.wastedMicroUsd;
    total.inFlightMicroUsd += Math.max(0, agent.cost.microUsd - agent.settledMicroUsd);
  }
  total.tokens = total.inputTokens + total.outputTokens + total.cacheReadTokens;
  return total;
}

/** The numbers the Compare view shows for one arm. */
export interface ArmTotals {
  /** Merge conflicts: failed branch merges in a plain run, `merge_conflict` rejections under Dibs. */
  conflicts: number;
  rejectedLandings: number;
  /** Changes that reached the trunk: landings under Dibs, clean merges in a plain run. */
  landed: number;
  spend: Spend;
  trunkGreen: boolean;
  trunkBroken: number;
}

export function armTotals(state: ViewState): ArmTotals {
  return {
    conflicts: state.counts.mergeConflicts + (state.counts.rejectedBy['merge_conflict'] ?? 0),
    rejectedLandings: state.counts.rejected,
    landed: state.counts.landed + state.counts.mergeClean,
    spend: spend(state),
    trunkGreen: state.trunk.green,
    trunkBroken: state.counts.trunkBroken,
  };
}

/** Agents in join order. */
export function agentList(state: ViewState): AgentView[] {
  const list: AgentView[] = [];
  for (const name of state.agentOrder) {
    const agent = state.agents[name];
    if (agent) list.push(agent);
  }
  return list;
}

/** The stages of the gate in the order PROTOCOL section 5 runs them. */
export const PASS_STAGES = ['claims', 'fresh', 'merge', 'check'] as const;
export type PassStage = (typeof PASS_STAGES)[number];
export type StageResult = 'passed' | 'failed' | 'pending' | 'skipped';

const FAILED_STAGE: Record<string, PassStage> = {
  unclaimed: 'claims',
  stale: 'fresh',
  merge_conflict: 'merge',
  check_failed: 'check',
};

/**
 * What is known about each stage for one landing. The event stream reports
 * only the submission and the outcome, so stages are "pending" until the
 * outcome arrives. A rejection reason names the stage that failed, which
 * means every stage before it passed and every stage after it never ran.
 */
export function stageResults(landing: Landing): Record<PassStage, StageResult> {
  const result: Record<PassStage, StageResult> = { claims: 'pending', fresh: 'pending', merge: 'pending', check: 'pending' };
  if (landing.status === 'in_pass') return result;
  if (landing.status === 'landed') {
    for (const stage of PASS_STAGES) result[stage] = 'passed';
    return result;
  }
  const failed = landing.reason ? FAILED_STAGE[landing.reason] : undefined;
  if (!failed) return result;
  let reached = false;
  for (const stage of PASS_STAGES) {
    if (stage === failed) {
      result[stage] = 'failed';
      reached = true;
    } else {
      result[stage] = reached ? 'skipped' : 'passed';
    }
  }
  return result;
}

/** Time the team spent blocked, against the time its agents were present. */
export interface Blocked {
  /** Ended spells plus spells still open, measured to `now`. */
  blockedMs: number;
  /** Spells that have ended in a grant. */
  spells: number;
  /** Agents blocked right now. */
  blockedNow: number;
  /** Sum over agents of the time from joining to `now` (or the end of the run). */
  agentMs: number;
}

/**
 * Blocked time across the team at time `now`. A spell runs from a denial or
 * a queued answer to the agent's next grant, the same rule Simon's
 * /v1/stats uses, so the two agree for the same events.
 */
export function blocked(state: ViewState, now: number): Blocked {
  const end = state.endedAt !== null ? Math.min(now, state.endedAt) : now;
  const total: Blocked = { blockedMs: 0, spells: 0, blockedNow: 0, agentMs: 0 };
  for (const agent of Object.values(state.agents)) {
    total.blockedMs += agent.blockedMs;
    total.spells += agent.blockedSpells;
    if (agent.blockedSince !== null) {
      total.blockedNow += 1;
      total.blockedMs += Math.max(0, end - agent.blockedSince);
    }
    total.agentMs += Math.max(0, end - agent.joinedAt);
  }
  return total;
}
