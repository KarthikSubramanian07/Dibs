/**
 * Builders for reducer and timeline tests: a small map and an event factory
 * that numbers and timestamps events the way the coordinator does.
 */

import type { DibsEvent, EntityRecord, MapSnapshot, Receipt } from '../protocol/types';

export const T0 = Date.parse('2026-12-10T08:00:00.000Z');

export function entity(path: string, name: string, start: number, lines: number): EntityRecord {
  return { id: `${path}#fn:${name}`, path, kind: 'fn', name, start_line: start, end_line: start + lines - 1 };
}

/** Two files, five functions, one coupling edge. */
export function smallMap(): MapSnapshot {
  return {
    trunk: 'c0',
    entities: [
      entity('a.c', 'alpha', 1, 10),
      entity('a.c', 'beta', 12, 30),
      entity('a.c', 'gamma', 44, 5),
      entity('b.c', 'delta', 1, 20),
      entity('b.c', 'epsilon', 23, 8),
    ],
    edges: [['a.c#fn:alpha', 'b.c#fn:delta']],
  };
}

export const A = 'a.c#fn:alpha';
export const B = 'a.c#fn:beta';
export const G = 'a.c#fn:gamma';
export const D = 'b.c#fn:delta';
export const E = 'b.c#fn:epsilon';

/** Returns a factory whose events have increasing seq and one-second spacing. */
export function eventFactory(startSeq = 0, stepMs = 1000) {
  let seq = startSeq;
  return function ev(
    type: string,
    agent?: string,
    entities?: string[],
    data?: Record<string, unknown>,
  ): DibsEvent {
    const event: DibsEvent = { seq, ts: new Date(T0 + seq * stepMs).toISOString(), type };
    if (agent !== undefined) event.agent = agent;
    if (entities !== undefined) event.entities = entities;
    if (data !== undefined) event.data = data;
    seq += 1;
    return event;
  };
}

export function fakeReceipt(seq: number, agent: string): Receipt {
  return {
    v: 1,
    seq,
    prev: 'b3:' + '0'.repeat(64),
    ts: new Date(T0).toISOString(),
    agent,
    intent: 'test',
    trunk_before: 'c0',
    trunk_after: 'c1',
    entities: [{ id: A, change: 'body' }],
    check: { cmd: 'make check', passed: true, duration_ms: 1000, log_hash: 'b3:00' },
    cost: { model: 'm', input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, micro_usd: 10, wall_ms: 5 },
    rejected_before: 0,
    key_id: 'b3:00',
    hash: `b3:${seq}`,
    sig: 'sig',
  };
}

/** Recursively freezes a value so a test fails loudly if the reducer mutates its input. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
