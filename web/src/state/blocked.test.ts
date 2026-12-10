import { describe, expect, it } from 'vitest';

import { initialState, reduceAll } from './reducer';
import { blocked } from './selectors';
import { A, B, T0, eventFactory, smallMap } from './testkit';

describe('blocked time', () => {
  it('runs from the first denial to the next grant, and counts an open spell to now', () => {
    const ev = eventFactory(0, 1000);
    const state = reduceAll(initialState(smallMap()), [
      ev('agent.join', 'agent-1'), // t=0
      ev('agent.join', 'agent-2'), // t=1
      ev('claim.granted', 'agent-1', [A], { lease_ms: 120000 }), // t=2
      ev('claim.denied', 'agent-2', [A], { holders: [] }), // t=3, spell starts
      ev('claim.denied', 'agent-2', [A], { holders: [] }), // t=4, same spell
      ev('claim.granted', 'agent-2', [B], { lease_ms: 120000 }), // t=5, spell ends: 2 s
      ev('claim.queued', 'agent-2', [A]), // t=6, a new spell
    ]);
    const agent = state.agents['agent-2'];
    expect(agent?.blockedMs).toBe(2000);
    expect(agent?.blockedSpells).toBe(1);
    expect(agent?.blockedSince).toBe(T0 + 6000);

    const at = blocked(state, T0 + 10_000);
    expect(at.blockedMs).toBe(2000 + 4000);
    expect(at.spells).toBe(1);
    expect(at.blockedNow).toBe(1);
    expect(at.agentMs).toBe(10_000 + 9000);
  });

  it('reads a run budget in dollars or micro-dollars', () => {
    const ev = eventFactory();
    expect(reduceAll(initialState(), [ev('run.start', undefined, undefined, { budget_usd: 2.5 })]).run?.budgetMicroUsd).toBe(2_500_000);
    expect(reduceAll(initialState(), [ev('run.start', undefined, undefined, { budget_micro_usd: 7 })]).run?.budgetMicroUsd).toBe(7);
    expect(reduceAll(initialState(), [ev('run.start')]).run?.budgetMicroUsd).toBeNull();
  });
});
