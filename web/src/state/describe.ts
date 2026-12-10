/**
 * Plain-language lines for the event ticker.
 *
 * The audience for the ticker is someone who has never read the protocol, so
 * each line says who did what to which function in ordinary words. Events
 * that carry no news for a person (cost samples, the receipt record that
 * follows every landing) produce no line.
 */

import * as decode from '../protocol/decode';
import type { DibsEvent } from '../protocol/types';

export type Tone = 'info' | 'claim' | 'deny' | 'wait' | 'edit' | 'land' | 'reject' | 'alarm';

export interface TickerLine {
  seq: number;
  /** Event time, ms since the epoch. */
  at: number;
  tone: Tone;
  agent: string | null;
  text: string;
}

/** The short name people use for an entity: the function name, or the file name for a whole-file claim. */
export function shortName(id: string): string {
  const parsed = decode.parseEntityId(id);
  if (parsed.kind === 'file' || parsed.name === '*') return parsed.path.split('/').pop() ?? parsed.path;
  return parsed.name;
}

/** "a", "a and b", "a, b and 2 more". */
export function nameList(ids: readonly string[], limit = 2): string {
  const names = ids.map(shortName);
  if (names.length === 0) return 'nothing';
  if (names.length <= limit) return names.join(' and ');
  return `${names.slice(0, limit).join(', ')} and ${names.length - limit} more`;
}

const REJECT_REASON: Record<string, string> = {
  unclaimed: 'it changed code it had no dibs on',
  stale: 'its copy was out of date',
  merge_conflict: 'the merge conflicted',
  check_failed: 'the check failed',
};

/** A short phrase for a rejection reason, for the ticker and the pass. */
export function rejectReasonText(reason: string | null): string {
  return (reason && REJECT_REASON[reason]) ?? 'no reason given';
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The ticker line for one event, or null when the event is not news. */
export function describe(event: DibsEvent): TickerLine | null {
  const at = decode.parseTs(event.ts);
  const agent = event.agent ?? null;
  const who = agent ?? 'An agent';
  const ids = event.entities ?? [];
  const line = (tone: Tone, text: string): TickerLine => ({ seq: event.seq, at, tone, agent, text });

  switch (event.type) {
    case 'run.start': {
      const count = decode.num(event.data, 'agents', 'agent_count');
      const arm = decode.str(event.data, 'arm');
      const crew = count === undefined ? null : plural(count, 'agent', 'agents');
      const mode = arm === 'plain' ? 'plain Git' : arm === 'dibs' ? 'with Dibs' : null;
      const detail = [crew, mode].filter((part) => part !== null).join(', ');
      return line('info', detail ? `Run started: ${detail}.` : 'Run started.');
    }
    case 'run.end':
      return line('info', 'Run ended.');
    case 'agent.join':
      return line('info', `${who} joined.`);
    case 'agent.leave':
      return line('info', `${who} left.`);
    case 'claim.granted':
      return line('claim', `${who} called dibs on ${nameList(ids)}.`);
    case 'claim.denied': {
      const holders = decode.holders(event.data);
      const suggestions = decode.strList(event.data, 'suggestions');
      const taken = holders[0] ? ` Already called by ${holders[0].agent}.` : ' Already called.';
      const hint = suggestions.length > 0 ? ` Try ${nameList(suggestions)}.` : '';
      return line('deny', `${who} wanted ${nameList(ids)}.${taken}${hint}`);
    }
    case 'claim.queued':
      return line('wait', `${who} is in line for ${nameList(ids)}.`);
    case 'claim.released':
      return line('info', `${who} released ${nameList(ids)}.`);
    case 'claim.expired':
      return line('info', `${who} went quiet. Dibs on ${nameList(ids)} expired.`);
    case 'claim.headsup': {
      const coupled = decode.str(event.data, 'coupled', 'coupled_entity', 'entity');
      const holder = decode.str(event.data, 'holder', 'agent');
      if (!coupled || !holder || ids.length === 0) return null;
      return line('wait', `Heads up, ${who}: ${holder} is in ${shortName(coupled)}, next door to ${nameList(ids, 1)}.`);
    }
    case 'edit': {
      const entity = decode.str(event.data, 'entity') ?? ids[0];
      const added = decode.num(event.data, 'added', 'lines_added') ?? 0;
      const removed = decode.num(event.data, 'removed', 'lines_removed') ?? 0;
      const where = entity ? shortName(entity) : (decode.str(event.data, 'path') ?? 'a file');
      return line('edit', `${who} edited ${where} (+${added} -${removed}).`);
    }
    case 'edit.blocked': {
      const entity = decode.str(event.data, 'entity') ?? ids[0];
      const holder = decode.str(event.data, 'holder');
      const where = entity ? shortName(entity) : 'code';
      return line('deny', `${who} tried to edit ${where} without dibs.${holder ? ` ${holder} has it.` : ''} Blocked.`);
    }
    case 'land.submitted': {
      const count = decode.footprint(event.data, ids).length;
      return line('land', `${who} sent ${plural(count, 'change', 'changes')} to the pass.`);
    }
    case 'land.rejected':
      return line('reject', `The pass sent ${who} back: ${rejectReasonText(decode.str(event.data, 'reason') ?? null)}.`);
    case 'land.landed': {
      const seq = decode.num(event.data, 'receipt_seq', 'receipt');
      return line('land', `${who} landed.${seq === undefined ? '' : ` Receipt ${seq}.`}`);
    }
    case 'merge.conflict':
      return line('reject', `Merging ${who}'s branch: conflict${ids.length > 0 ? ` in ${nameList(ids)}` : ''}.`);
    case 'merge.clean':
      return line('land', `Merging ${who}'s branch: clean.`);
    case 'trunk.broken':
      return line('alarm', 'The trunk is broken. The check fails on the merged code.');
    case 'trunk.green':
      return line('land', 'The trunk is green.');
    default:
      return null;
  }
}
