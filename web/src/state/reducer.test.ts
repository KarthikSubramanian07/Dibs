import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { DibsEvent } from '../protocol/types';
import { EFFECT_LIMIT, RECENT_LIMIT, initialState, reduce, reduceAll } from './reducer';
import { agentList, armTotals, fileLanes, heldCounts, holderOf, spend, stageResults } from './selectors';
import { A, B, D, E, G, T0, deepFreeze, eventFactory, fakeReceipt, smallMap } from './testkit';

describe('initialState', () => {
  it('starts empty without a map', () => {
    const state = initialState();
    expect(state.seq).toBe(-1);
    expect(state.files).toEqual([]);
    expect(state.trunk).toEqual({ commit: null, green: true });
  });

  it('lays out files and entities from a map', () => {
    const state = initialState(smallMap());
    expect(state.files).toEqual(['a.c', 'b.c']);
    expect(state.entities[B]).toMatchObject({ name: 'beta', lines: 30, startLine: 12, known: true });
    expect(state.trunk.commit).toBe('c0');
    expect(state.edges).toEqual([[A, D]]);
  });

  it('takes holders and the resume point from a live map', () => {
    const state = initialState({
      ...smallMap(),
      seq: 41,
      holders: [{ entity: A, agent: 'agent-1', intent: 'tidy', expires_at: '2026-12-10T08:02:00.000Z' }],
    });
    expect(state.seq).toBe(41);
    expect(state.holders[A]).toMatchObject({ agent: 'agent-1', intent: 'tidy', expiresAt: T0 + 120_000 });
  });

  it('takes the agents and the line from a live map', () => {
    const state = initialState({
      ...smallMap(),
      seq: 41,
      agents: [
        { name: 'agent-1', color: 3, model: 'model-a' },
        { name: 'agent-2' },
      ],
      queue: [
        { agent: 'agent-2', entities: [A, B] },
        { agent: 'agent-1', entities: [B] },
      ],
    });
    expect(state.agentOrder).toEqual(['agent-1', 'agent-2']);
    expect(state.agents['agent-1']).toMatchObject({ color: 3, model: 'model-a', present: true });
    expect(state.agents['agent-2']).toMatchObject({ color: 1, model: null });
    expect(state.queues).toEqual({ [A]: ['agent-2'], [B]: ['agent-2', 'agent-1'] });
  });
});

describe('ordering and tolerance', () => {
  it('skips events at or below the current sequence number', () => {
    const ev = eventFactory();
    const first = ev('agent.join', 'agent-1');
    const state = reduce(initialState(), first);
    const again = reduce(state, first);
    expect(again.agentOrder).toEqual(['agent-1']);
    expect(again.ignored).toBe(1);
    expect(again.seq).toBe(0);
  });

  it('counts unknown event types and keeps going', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(), [ev('something.new', 'agent-1'), ev('agent.join', 'agent-1')]);
    expect(state.ignored).toBe(1);
    expect(state.seq).toBe(1);
    expect(state.agents['agent-1']).toBeDefined();
  });

  it('skips events that lack what they need', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('claim.granted'),
      ev('claim.granted', 'agent-1', []),
      ev('claim.headsup', 'agent-1', [A], {}),
      ev('receipt.issued', 'agent-1', [], { receipt: { seq: 'nope' } }),
    ]);
    expect(state.ignored).toBe(4);
    expect(state.holders).toEqual({});
  });

  it('keeps the clock from running backwards on a late timestamp', () => {
    const state = reduceAll(initialState(), [
      { seq: 0, ts: '2026-12-10T08:00:05.000Z', type: 'agent.join', agent: 'agent-1' },
      { seq: 1, ts: '2026-12-10T08:00:01.000Z', type: 'agent.join', agent: 'agent-2' },
      { seq: 2, ts: 'not a time', type: 'agent.join', agent: 'agent-3' },
    ]);
    expect(state.clock).toBe(T0 + 5000);
    expect(state.agentOrder).toHaveLength(3);
  });

  it('caps the ticker and effect buffers', () => {
    const ev = eventFactory();
    const events: DibsEvent[] = [];
    for (let i = 0; i < RECENT_LIMIT + 25; i += 1) events.push(ev('claim.denied', 'agent-1', [A], { holders: [] }));
    const state = reduceAll(initialState(smallMap()), events);
    expect(state.recent).toHaveLength(RECENT_LIMIT);
    expect(state.recent.at(-1)?.seq).toBe(RECENT_LIMIT + 24);
    expect(state.denials).toHaveLength(EFFECT_LIMIT);
    expect(state.counts.denied).toBe(RECENT_LIMIT + 25);
  });
});

describe('run and agents', () => {
  it('records run metadata, start and end', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(), [
      ev('run.start', undefined, undefined, { arm: 'dibs', agents: 8, repo: 'demo', trunk: 'abc' }),
      ev('run.end'),
    ]);
    expect(state.run).toEqual({ arm: 'dibs', agents: 8, repo: 'demo', trunk: 'abc', budgetMicroUsd: null });
    expect(state.startedAt).toBe(T0);
    expect(state.endedAt).toBe(T0 + 1000);
    expect(state.trunk.commit).toBe('abc');
  });

  it('keeps agents in join order with the color the coordinator gave them', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(), [
      ev('agent.join', 'agent-1', undefined, { color: 3, model: 'model-x' }),
      ev('agent.join', 'agent-2', undefined, { color: 0 }),
      ev('agent.join', 'agent-1', undefined, { color: 3 }),
    ]);
    expect(agentList(state).map((agent) => [agent.name, agent.color, agent.model])).toEqual([
      ['agent-1', 3, 'model-x'],
      ['agent-2', 0, null],
    ]);
  });

  it('gives an agent that never joined a place and the next color', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('agent.join', 'agent-1'),
      ev('claim.granted', 'stranger', [A], { intent: 'x' }),
    ]);
    expect(state.agentOrder).toEqual(['agent-1', 'stranger']);
    expect(state.agents['stranger']?.color).toBe(1);
  });

  it('releases everything an agent holds or waits for when it leaves', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('claim.granted', 'agent-1', [A, B], { intent: 'x' }),
      ev('claim.granted', 'agent-2', [D], { intent: 'y' }),
      ev('claim.queued', 'agent-1', [D]),
      ev('agent.leave', 'agent-1'),
    ]);
    expect(Object.keys(state.holders)).toEqual([D]);
    expect(state.queues).toEqual({});
    expect(state.agents['agent-1']?.present).toBe(false);
  });
});

describe('claims', () => {
  it('grants a claim with intent and lease', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('claim.granted', 'agent-1', [A, B], { intent: 'Speed up alpha', lease_ms: 120_000 }),
    ]);
    expect(state.holders[A]).toEqual({ agent: 'agent-1', intent: 'Speed up alpha', since: T0, expiresAt: T0 + 120_000 });
    expect(state.holders[B]?.agent).toBe('agent-1');
    expect(heldCounts(state)).toEqual({ 'agent-1': 2 });
    expect(state.counts.granted).toBe(1);
  });

  it('records a denial with holders and suggestions without changing who holds what', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('claim.granted', 'agent-1', [A], { intent: 'first' }),
      ev('claim.denied', 'agent-2', [A], {
        holders: [{ entity: A, agent: 'agent-1', intent: 'first', expires_at: '2026-12-10T08:02:00Z' }],
        suggestions: [D, E],
      }),
    ]);
    expect(state.holders[A]?.agent).toBe('agent-1');
    expect(state.denials).toHaveLength(1);
    expect(state.denials[0]).toMatchObject({ agent: 'agent-2', entities: [A], suggestions: [D, E] });
    expect(state.denials[0]?.holders[0]?.agent).toBe('agent-1');
    expect(state.agents['agent-2']?.denied).toBe(1);
  });

  it('accepts holders as a map of entity to agent', () => {
    const ev = eventFactory();
    const state = reduce(initialState(smallMap()), ev('claim.denied', 'agent-2', [A], { holders: { [A]: 'agent-1' } }));
    expect(state.denials[0]?.holders).toEqual([{ entity: A, agent: 'agent-1' }]);
  });

  it('queues first in, first out, and leaves the queue on a grant', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('claim.granted', 'agent-1', [A], { intent: 'x' }),
      ev('claim.queued', 'agent-2', [A]),
      ev('claim.queued', 'agent-3', [A]),
      ev('claim.queued', 'agent-2', [A]),
    ]);
    expect(state.queues[A]).toEqual(['agent-2', 'agent-3']);
    const ev2 = eventFactory(10);
    const after = reduceAll(state, [ev2('claim.released', 'agent-1', [A]), ev2('claim.granted', 'agent-2', [A], { intent: 'y' })]);
    expect(after.holders[A]?.agent).toBe('agent-2');
    expect(after.queues[A]).toEqual(['agent-3']);
  });

  it('releases and expires only the claims of the agent named', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('claim.granted', 'agent-1', [A], { intent: 'x' }),
      ev('claim.granted', 'agent-2', [B], { intent: 'y' }),
      ev('claim.released', 'agent-2', [A]),
      ev('claim.expired', 'agent-2', [B]),
    ]);
    expect(Object.keys(state.holders)).toEqual([A]);
    expect(state.counts.released).toBe(1);
    expect(state.counts.expired).toBe(1);
  });

  it('takes an agent out of the line when its waiting request is given up', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('claim.granted', 'agent-1', [A], { intent: 'x' }),
      ev('claim.queued', 'agent-2', [A], { intent: 'y' }),
      ev('claim.queued', 'agent-3', [A], { intent: 'z' }),
      ev('claim.expired', 'agent-2', [A], { queued: true }),
    ]);
    expect(state.holders[A]?.agent).toBe('agent-1');
    expect(state.queues[A]).toEqual(['agent-3']);
  });

  it('lets a whole-file claim cover every entity in the file', () => {
    const ev = eventFactory();
    const state = reduce(initialState(smallMap()), ev('claim.granted', 'agent-1', ['a.c#file:*'], { intent: 'rewrite' }));
    expect(holderOf(state, G)?.agent).toBe('agent-1');
    expect(holderOf(state, D)).toBeUndefined();
    expect(fileLanes(state).find((lane) => lane.path === 'a.c')?.entities).toHaveLength(3);
  });

  it('adds an entity it has never seen, sized zero and marked unknown', () => {
    const ev = eventFactory();
    const state = reduce(initialState(smallMap()), ev('claim.granted', 'agent-1', ['c.c#fn:brand_new'], { intent: 'add' }));
    expect(state.entities['c.c#fn:brand_new']).toMatchObject({ path: 'c.c', name: 'brand_new', lines: 0, known: false });
    expect(state.files).toEqual(['a.c', 'b.c', 'c.c']);
  });

  it('records a heads-up between two coupled entities', () => {
    const ev = eventFactory();
    const state = reduce(initialState(smallMap()), ev('claim.headsup', 'agent-1', [A], { coupled: D, holder: 'agent-2' }));
    expect(state.headsups[0]).toMatchObject({ agent: 'agent-1', entity: A, coupled: D, holder: 'agent-2' });
    expect(state.counts.headsups).toBe(1);
  });
});

describe('edits', () => {
  it('adds up edit activity per entity and per agent', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('edit', 'agent-1', [A], { path: 'a.c', entity: A, added: 12, removed: 3 }),
      ev('edit', 'agent-1', [A], { path: 'a.c', entity: A, added: 1, removed: 0 }),
      ev('edit.blocked', 'agent-2', [A], { entity: A, holder: 'agent-1' }),
    ]);
    expect(state.activity[A]).toEqual({ edits: 2, added: 13, removed: 3, lastAt: T0 + 1000, lastAgent: 'agent-1', editors: ['agent-1'] });
    expect(state.agents['agent-1']).toMatchObject({ edits: 2, linesAdded: 13, linesRemoved: 3 });
    expect(state.counts.edits).toBe(2);
    expect(state.counts.editsBlocked).toBe(1);
  });

  it('lists each editor of an entity once, in order of first edit', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('edit', 'agent-2', [A], { path: 'a.c', entity: A, added: 1, removed: 0 }),
      ev('edit', 'agent-1', [A], { path: 'a.c', entity: A, added: 2, removed: 1 }),
      ev('edit', 'agent-2', [A], { path: 'a.c', entity: A, added: 4, removed: 0 }),
    ]);
    expect(state.activity[A]?.editors).toEqual(['agent-2', 'agent-1']);
    expect(state.activity[A]?.lastAgent).toBe('agent-2');
  });
});

describe('the gate', () => {
  it('walks a landing from submitted to landed and moves the trunk', () => {
    const ev = eventFactory();
    const submitted = reduceAll(initialState(smallMap()), [
      ev('claim.granted', 'agent-1', [A], { intent: 'x' }),
      ev('land.submitted', 'agent-1', [A], { commit: 'abc', footprint: [{ id: A, change: 'body' }] }),
    ]);
    expect(submitted.passQueue).toHaveLength(1);
    expect(submitted.passQueue[0]).toMatchObject({ agent: 'agent-1', commit: 'abc', status: 'in_pass' });
    expect(stageResults(submitted.passQueue[0]!)).toEqual({ claims: 'pending', fresh: 'pending', merge: 'pending', check: 'pending' });

    const ev2 = eventFactory(10);
    const landed = reduce(submitted, ev2('land.landed', 'agent-1', [A], { trunk_after: 'c1', receipt_seq: 7 }));
    expect(landed.passQueue).toHaveLength(0);
    expect(landed.landings[0]).toMatchObject({ status: 'landed', trunkAfter: 'c1', receiptSeq: 7, commit: 'abc' });
    expect(landed.trunk).toEqual({ commit: 'c1', green: true });
    expect(landed.counts.landed).toBe(1);
    expect(landed.agents['agent-1']?.landed).toBe(1);
    expect(stageResults(landed.landings[0]!)).toEqual({ claims: 'passed', fresh: 'passed', merge: 'passed', check: 'passed' });
  });

  it('records a rejection, its reason, and leaves the trunk where it was', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('land.submitted', 'agent-1', [A], { commit: 'abc', footprint: [A] }),
      ev('land.rejected', 'agent-1', [A], { reason: 'check_failed', log_tail: 'FAIL t0042' }),
    ]);
    expect(state.landings[0]).toMatchObject({ status: 'rejected', reason: 'check_failed', detail: 'FAIL t0042' });
    expect(state.landings[0]?.footprint).toEqual([{ id: A, change: 'body' }]);
    expect(state.trunk.commit).toBe('c0');
    expect(state.counts.rejectedBy).toEqual({ check_failed: 1 });
    expect(stageResults(state.landings[0]!)).toEqual({ claims: 'passed', fresh: 'passed', merge: 'passed', check: 'failed' });
  });

  it('marks stages after the failing one as never run', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('land.submitted', 'agent-1', [A], {}),
      ev('land.rejected', 'agent-1', [A], { reason: 'stale' }),
    ]);
    expect(stageResults(state.landings[0]!)).toEqual({ claims: 'passed', fresh: 'failed', merge: 'skipped', check: 'skipped' });
  });

  it('resolves landings by commit when several are waiting', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('land.submitted', 'agent-1', [A], { commit: 'one' }),
      ev('land.submitted', 'agent-2', [D], { commit: 'two' }),
      ev('land.submitted', 'agent-1', [B], { commit: 'three' }),
      ev('land.landed', 'agent-1', [B], { commit: 'three', trunk_after: 'c1' }),
    ]);
    expect(state.passQueue.map((landing) => landing.commit)).toEqual(['one', 'two']);
    expect(state.landings[0]?.commit).toBe('three');
  });

  it('accepts an outcome whose submission was never seen', () => {
    const ev = eventFactory();
    const state = reduce(initialState(smallMap()), ev('land.landed', 'agent-1', [A], { trunk_after: 'c9' }));
    expect(state.landings[0]).toMatchObject({ agent: 'agent-1', status: 'landed' });
    expect(state.landings[0]?.footprint).toEqual([{ id: A, change: 'body' }]);
  });

  it('files receipts once, from either payload shape', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(), [
      ev('receipt.issued', 'agent-1', [], { receipt: fakeReceipt(1, 'agent-1') }),
      ev('receipt.issued', 'agent-2', [], { ...fakeReceipt(2, 'agent-2') }),
      ev('receipt.issued', 'agent-1', [], { receipt: fakeReceipt(1, 'agent-1') }),
    ]);
    expect(state.receipts.map((receipt) => receipt.seq)).toEqual([1, 2]);
  });
});

describe('cost', () => {
  const sample = (microUsd: number, input = microUsd * 2) => ({
    input_tokens: input,
    output_tokens: 10,
    cache_read_tokens: 100,
    micro_usd: microUsd,
  });

  it('keeps the latest cumulative counters and never moves them down', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(), [
      ev('cost.sample', 'agent-1', undefined, sample(500)),
      ev('cost.sample', 'agent-1', undefined, sample(300)),
      ev('cost.sample', 'agent-2', undefined, sample(200)),
    ]);
    expect(state.agents['agent-1']?.cost).toEqual({ inputTokens: 1000, outputTokens: 10, cacheReadTokens: 100, microUsd: 500 });
    expect(spend(state)).toMatchObject({ microUsd: 700, tokens: 1000 + 400 + 20 + 200, inFlightMicroUsd: 700 });
  });

  it('attributes spend to the outcome that follows it', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('cost.sample', 'agent-1', undefined, sample(400)),
      ev('land.submitted', 'agent-1', [A], {}),
      ev('land.rejected', 'agent-1', [A], { reason: 'stale' }),
      ev('cost.sample', 'agent-1', undefined, sample(1000)),
      ev('land.submitted', 'agent-1', [A], {}),
      ev('land.landed', 'agent-1', [A], { trunk_after: 'c1' }),
      ev('cost.sample', 'agent-1', undefined, sample(1150)),
    ]);
    const agent = state.agents['agent-1']!;
    expect(agent.wastedMicroUsd).toBe(400);
    expect(agent.landedMicroUsd).toBe(600);
    expect(spend(state)).toMatchObject({ microUsd: 1150, wastedMicroUsd: 400, landedMicroUsd: 600, inFlightMicroUsd: 150 });
  });

  it('settles unlanded spend as waste when the run ends', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('cost.sample', 'agent-1', undefined, sample(900)),
      ev('run.end'),
    ]);
    expect(spend(state)).toMatchObject({ wastedMicroUsd: 900, inFlightMicroUsd: 0 });
  });
});

describe('the plain Git arm', () => {
  it('counts clean merges, conflicts and a broken trunk', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('run.start', undefined, undefined, { arm: 'plain', agents: 3 }),
      ev('cost.sample', 'agent-1', undefined, { micro_usd: 100 }),
      ev('cost.sample', 'agent-2', undefined, { micro_usd: 250 }),
      ev('cost.sample', 'agent-3', undefined, { micro_usd: 40 }),
      ev('merge.clean', 'agent-1', [A], { trunk_after: 'm1' }),
      ev('merge.conflict', 'agent-2', [A]),
      ev('merge.clean', 'agent-3', [D], { trunk_after: 'm2' }),
      ev('trunk.broken'),
    ]);
    const totals = armTotals(state);
    expect(totals).toMatchObject({ conflicts: 1, landed: 2, rejectedLandings: 0, trunkGreen: false, trunkBroken: 1 });
    expect(totals.spend).toMatchObject({ microUsd: 390, wastedMicroUsd: 250, landedMicroUsd: 140 });
    expect(state.merges.map((merge) => merge.clean)).toEqual([true, false, true]);
    expect(state.trunk.commit).toBe('m2');

    const ev2 = eventFactory(20);
    expect(reduce(state, ev2('trunk.green', undefined, undefined, { trunk: 'm3' })).trunk).toEqual({ commit: 'm3', green: true });
  });

  it('counts a merge_conflict rejection as a conflict under Dibs', () => {
    const ev = eventFactory();
    const state = reduceAll(initialState(smallMap()), [
      ev('land.submitted', 'agent-1', [A], {}),
      ev('land.rejected', 'agent-1', [A], { reason: 'merge_conflict' }),
    ]);
    expect(armTotals(state)).toMatchObject({ conflicts: 1, rejectedLandings: 1, landed: 0 });
  });
});

// Property tests. The generator below produces arbitrary, often nonsensical
// streams: the reducer must stay total, pure and consistent on all of them.

const agentArb = fc.constantFrom('agent-1', 'agent-2', 'agent-3');
const entityArb = fc.constantFrom(A, B, G, D, E, 'a.c#file:*', 'z.c#fn:new_one');
const typeArb = fc.constantFrom(
  'run.start',
  'run.end',
  'agent.join',
  'agent.leave',
  'claim.granted',
  'claim.denied',
  'claim.queued',
  'claim.released',
  'claim.expired',
  'claim.headsup',
  'edit',
  'edit.blocked',
  'land.submitted',
  'land.rejected',
  'land.landed',
  'merge.conflict',
  'merge.clean',
  'trunk.broken',
  'trunk.green',
  'receipt.issued',
  'cost.sample',
  'mystery.event',
);
const dataArb = fc.record(
  {
    intent: fc.string(),
    lease_ms: fc.integer({ min: 0, max: 200_000 }),
    reason: fc.constantFrom('unclaimed', 'stale', 'merge_conflict', 'check_failed', 'other'),
    micro_usd: fc.integer({ min: 0, max: 5_000_000 }),
    input_tokens: fc.integer({ min: 0, max: 1_000_000 }),
    coupled: entityArb,
    holder: agentArb,
    suggestions: fc.array(entityArb, { maxLength: 3 }),
    commit: fc.constantFrom('c1', 'c2'),
  },
  { requiredKeys: [] },
);
const streamArb = fc
  .array(
    fc.record(
      { type: typeArb, agent: agentArb, entities: fc.array(entityArb, { maxLength: 3 }), data: dataArb },
      { requiredKeys: ['type'] },
    ),
    { maxLength: 60 },
  )
  .map((items) =>
    items.map(
      (item, index): DibsEvent => ({ ...item, seq: index, ts: new Date(T0 + index * 750).toISOString() }),
    ),
  );

describe('properties', () => {
  it('never throws, never mutates its input, and applies every event exactly once', () => {
    fc.assert(
      fc.property(streamArb, (events) => {
        let state = deepFreeze(initialState(smallMap()));
        for (const event of events) state = deepFreeze(reduce(state, deepFreeze(event)));
        expect(state.seq).toBe(events.length - 1);
      }),
    );
  });

  it('gives the same result from any checkpoint', () => {
    fc.assert(
      fc.property(streamArb, fc.nat(60), (events, cut) => {
        const split = Math.min(cut, events.length);
        const whole = reduceAll(initialState(smallMap()), events);
        const resumed = reduceAll(reduceAll(initialState(smallMap()), events.slice(0, split)), events.slice(split));
        expect(resumed).toEqual(whole);
      }),
    );
  });

  it('accounts for every dollar exactly once', () => {
    fc.assert(
      fc.property(streamArb, (events) => {
        const total = spend(reduceAll(initialState(smallMap()), events));
        expect(total.landedMicroUsd + total.wastedMicroUsd + total.inFlightMicroUsd).toBe(total.microUsd);
      }),
    );
  });

  it('keeps one holder per entity and only holders that exist as agents', () => {
    fc.assert(
      fc.property(streamArb, (events) => {
        const state = reduceAll(initialState(smallMap()), events);
        for (const [id, claim] of Object.entries(state.holders)) {
          expect(state.entities[id]).toBeDefined();
          expect(state.agents[claim.agent]).toBeDefined();
        }
        for (const line of Object.values(state.queues)) {
          expect(new Set(line).size).toBe(line.length);
          expect(line.length).toBeGreaterThan(0);
        }
      }),
    );
  });

  it('keeps counters consistent with the records they count', () => {
    fc.assert(
      fc.property(streamArb, (events) => {
        const state = reduceAll(initialState(smallMap()), events);
        expect(state.landings.filter((landing) => landing.status === 'landed')).toHaveLength(state.counts.landed);
        expect(state.landings.filter((landing) => landing.status === 'rejected')).toHaveLength(state.counts.rejected);
        expect(state.merges).toHaveLength(state.counts.mergeClean + state.counts.mergeConflicts);
        expect(state.passQueue.every((landing) => landing.status === 'in_pass')).toBe(true);
        expect(Object.values(state.counts.rejectedBy).reduce((sum, n) => sum + n, 0)).toBe(state.counts.rejected);
      }),
    );
  });
});
