import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { DibsEvent } from '../protocol/types';
import { initialState, reduceAll } from '../state/reducer';
import { A, B, D, T0, eventFactory, smallMap } from '../state/testkit';
import { CHECKPOINT_EVERY, TimelineCursor, buildTimeline, countAt } from './timeline';

function longRun(length: number): DibsEvent[] {
  const ev = eventFactory(1, 500);
  const events: DibsEvent[] = [];
  const pool = [A, B, D];
  for (let i = 0; i < length; i += 1) {
    const agent = `agent-${(i % 3) + 1}`;
    const id = pool[i % pool.length] as string;
    switch (i % 5) {
      case 0:
        events.push(ev('claim.granted', agent, [id], { intent: `task ${i}` }));
        break;
      case 1:
        events.push(ev('edit', agent, [id], { entity: id, added: i, removed: 1 }));
        break;
      case 2:
        events.push(ev('cost.sample', agent, undefined, { micro_usd: i * 100, input_tokens: i * 10 }));
        break;
      case 3:
        events.push(ev('land.submitted', agent, [id], { commit: `c${i}` }));
        break;
      default:
        events.push(ev('land.landed', agent, [id], { commit: `c${i - 1}`, trunk_after: `t${i}` }));
    }
  }
  return events;
}

describe('buildTimeline', () => {
  it('handles an empty recording', () => {
    const timeline = buildTimeline([], smallMap());
    expect(timeline.durationMs).toBe(0);
    expect(timeline.checkpoints).toHaveLength(1);
    expect(timeline.final.files).toEqual(['a.c', 'b.c']);
    expect(new TimelineCursor(timeline).at(5)).toBe(timeline.final);
  });

  it('measures offsets from the first event and never lets them decrease', () => {
    const timeline = buildTimeline([
      { seq: 1, ts: new Date(T0 + 1000).toISOString(), type: 'agent.join', agent: 'agent-1' },
      { seq: 2, ts: new Date(T0 + 4000).toISOString(), type: 'agent.join', agent: 'agent-2' },
      { seq: 3, ts: new Date(T0 + 2000).toISOString(), type: 'agent.join', agent: 'agent-3' },
      { seq: 4, ts: 'garbage', type: 'agent.join', agent: 'agent-4' },
    ]);
    expect(timeline.startAt).toBe(T0 + 1000);
    expect(timeline.offsets).toEqual([0, 3000, 3000, 3000]);
    expect(timeline.durationMs).toBe(3000);
  });

  it('replays a live snapshot from its first event even when the snapshot carries a seq', () => {
    const events = longRun(10);
    const timeline = buildTimeline(events, { ...smallMap(), seq: 9999 });
    expect(timeline.final.seq).toBe(events.at(-1)?.seq);
    expect(timeline.final.ignored).toBe(0);
  });

  it('keeps a checkpoint every CHECKPOINT_EVERY events', () => {
    const events = longRun(CHECKPOINT_EVERY * 3 + 7);
    const timeline = buildTimeline(events, smallMap());
    expect(timeline.checkpoints).toHaveLength(4);
    expect(timeline.checkpoints[2]).toEqual(reduceAll(initialState(smallMap()), events.slice(0, CHECKPOINT_EVERY * 2)));
    expect(timeline.final).toEqual(reduceAll(initialState(smallMap()), events));
  });
});

describe('countAt', () => {
  const timeline = buildTimeline(longRun(20));

  it('counts events at or before a time', () => {
    expect(countAt(timeline, -1)).toBe(0);
    expect(countAt(timeline, 0)).toBe(1);
    expect(countAt(timeline, 499)).toBe(1);
    expect(countAt(timeline, 500)).toBe(2);
    expect(countAt(timeline, timeline.durationMs)).toBe(20);
    expect(countAt(timeline, 1e12)).toBe(20);
  });
});

describe('TimelineCursor', () => {
  const events = longRun(CHECKPOINT_EVERY * 4 + 11);
  const timeline = buildTimeline(events, smallMap());
  const expected = (count: number) => reduceAll(initialState(smallMap()), events.slice(0, count));

  it('matches a from-scratch replay at any position, in any visiting order', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: -5, max: events.length + 5 }), { minLength: 1, maxLength: 12 }), (visits) => {
        const cursor = new TimelineCursor(timeline);
        for (const count of visits) {
          const clamped = Math.max(0, Math.min(count, events.length));
          expect(cursor.at(count)).toEqual(expected(clamped));
        }
      }),
      { numRuns: 40 },
    );
  });

  it('returns the same object when the position has not moved', () => {
    const cursor = new TimelineCursor(timeline);
    const first = cursor.at(100);
    expect(cursor.at(100)).toBe(first);
  });

  it('finds the state for a time', () => {
    const cursor = new TimelineCursor(timeline);
    expect(cursor.atTime(0)).toEqual(expected(1));
    expect(cursor.atTime(timeline.durationMs)).toEqual(timeline.final);
  });
});
