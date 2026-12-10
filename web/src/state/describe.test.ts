import { describe as suite, expect, it } from 'vitest';

import { describe, nameList, rejectReasonText, shortName } from './describe';
import { A, B, D, E, eventFactory } from './testkit';

suite('shortName and nameList', () => {
  it('uses the function name, or the file name for a whole-file entity', () => {
    expect(shortName('xdiff/xprepare.c#fn:xdl_cleanup_records')).toBe('xdl_cleanup_records');
    expect(shortName('xdiff/xprepare.c#file:*')).toBe('xprepare.c');
    expect(shortName('README')).toBe('README');
  });

  it('lists a few names and counts the rest', () => {
    expect(nameList([])).toBe('nothing');
    expect(nameList([A])).toBe('alpha');
    expect(nameList([A, B])).toBe('alpha and beta');
    expect(nameList([A, B, D, E])).toBe('alpha, beta and 2 more');
  });
});

suite('describe', () => {
  const ev = eventFactory();
  const text = (...args: Parameters<typeof ev>) => describe(ev(...args))?.text;

  it('says who called dibs on what', () => {
    expect(text('claim.granted', 'agent-3', [A], { intent: 'x' })).toBe('agent-3 called dibs on alpha.');
  });

  it('explains a denial and points somewhere else', () => {
    expect(
      text('claim.denied', 'agent-2', [A], { holders: [{ entity: A, agent: 'agent-1' }], suggestions: [D] }),
    ).toBe('agent-2 wanted alpha. Already called by agent-1. Try delta.');
    expect(text('claim.denied', 'agent-2', [A], {})).toBe('agent-2 wanted alpha. Already called.');
  });

  it('covers the life of a landing', () => {
    expect(text('land.submitted', 'agent-1', [A, B], {})).toBe('agent-1 sent 2 changes to the pass.');
    expect(text('land.submitted', 'agent-1', [A], {})).toBe('agent-1 sent 1 change to the pass.');
    expect(text('land.rejected', 'agent-1', [A], { reason: 'check_failed' })).toBe('The pass sent agent-1 back: the check failed.');
    expect(text('land.landed', 'agent-1', [A], { receipt_seq: 12 })).toBe('agent-1 landed. Receipt 12.');
    expect(text('land.landed', 'agent-1', [A], {})).toBe('agent-1 landed.');
  });

  it('covers the plain Git arm', () => {
    expect(text('merge.conflict', 'agent-2', [A])).toBe("Merging agent-2's branch: conflict in alpha.");
    expect(text('merge.clean', 'agent-2')).toBe("Merging agent-2's branch: clean.");
    expect(describe(ev('trunk.broken'))?.tone).toBe('alarm');
    expect(text('trunk.green')).toBe('The trunk is green.');
  });

  it('describes the start of a run for each arm', () => {
    expect(text('run.start', undefined, undefined, { arm: 'dibs', agents: 8 })).toBe('Run started: 8 agents, with Dibs.');
    expect(text('run.start', undefined, undefined, { arm: 'plain', agents: 1 })).toBe('Run started: 1 agent, plain Git.');
    expect(text('run.start')).toBe('Run started.');
  });

  it('covers edits, queues, heads-ups and expiry', () => {
    expect(text('edit', 'agent-1', [A], { entity: A, added: 4, removed: 1 })).toBe('agent-1 edited alpha (+4 -1).');
    expect(text('edit.blocked', 'agent-2', [A], { entity: A, holder: 'agent-1' })).toBe(
      'agent-2 tried to edit alpha without dibs. agent-1 has it. Blocked.',
    );
    expect(text('claim.queued', 'agent-2', [A])).toBe('agent-2 is in line for alpha.');
    expect(text('claim.headsup', 'agent-1', [A], { coupled: D, holder: 'agent-2' })).toBe(
      'Heads up, agent-1: agent-2 is in delta, next door to alpha.',
    );
    expect(text('claim.expired', 'agent-1', [A])).toBe('agent-1 went quiet. Dibs on alpha expired.');
    expect(text('claim.released', 'agent-1', [A, B])).toBe('agent-1 released alpha and beta.');
  });

  it('stays silent for events that are not news', () => {
    expect(describe(ev('cost.sample', 'agent-1', undefined, { micro_usd: 5 }))).toBeNull();
    expect(describe(ev('receipt.issued', 'agent-1'))).toBeNull();
    expect(describe(ev('claim.headsup', 'agent-1', [A], {}))).toBeNull();
    expect(describe(ev('mystery'))).toBeNull();
  });

  it('names every rejection reason', () => {
    expect(rejectReasonText('unclaimed')).toBe('it changed code it had no dibs on');
    expect(rejectReasonText('stale')).toBe('its copy was out of date');
    expect(rejectReasonText('merge_conflict')).toBe('the merge conflicted');
    expect(rejectReasonText(null)).toBe('no reason given');
  });
});
