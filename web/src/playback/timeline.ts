/**
 * A recorded run as something you can scrub.
 *
 * The reducer only moves forward, so going back in time means replaying from
 * an earlier state. A timeline keeps a checkpoint of the state every
 * CHECKPOINT_EVERY events. Because reducer states share structure, the
 * checkpoints cost little, and any position is at most that many events away
 * from one.
 */

import { parseTs } from '../protocol/decode';
import type { DibsEvent, MapSnapshot } from '../protocol/types';
import { type ViewState, initialState, reduce } from '../state/reducer';

export const CHECKPOINT_EVERY = 64;

export interface Timeline {
  events: DibsEvent[];
  /** Milliseconds from the first event to each event. Never decreases. */
  offsets: number[];
  /** Time of the first event, ms since the epoch. */
  startAt: number;
  durationMs: number;
  /** `checkpoints[k]` is the state after `k * CHECKPOINT_EVERY` events. */
  checkpoints: ViewState[];
  /** The state after every event. */
  final: ViewState;
}

/** Builds a timeline from events sorted by seq. */
export function buildTimeline(events: DibsEvent[], map?: MapSnapshot): Timeline {
  const offsets: number[] = [];
  const first = events.length > 0 ? parseTs(events[0]?.ts) : Number.NaN;
  const startAt = Number.isNaN(first) ? 0 : first;
  let last = 0;
  let state = initialState(map);
  // A snapshot from a live server carries the seq it was taken at. A
  // recording is always replayed from its first event.
  state = { ...state, seq: -1 };
  const checkpoints: ViewState[] = [state];
  events.forEach((event, index) => {
    const at = parseTs(event.ts);
    if (!Number.isNaN(at)) last = Math.max(last, at - startAt);
    offsets.push(last);
    state = reduce(state, event);
    if ((index + 1) % CHECKPOINT_EVERY === 0) checkpoints.push(state);
  });
  return { events, offsets, startAt, durationMs: last, checkpoints, final: state };
}

/** Number of events at or before `timeMs` on the timeline's own clock. */
export function countAt(timeline: Timeline, timeMs: number): number {
  let lo = 0;
  let hi = timeline.offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((timeline.offsets[mid] as number) <= timeMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Walks a timeline and remembers where it is, so playing forward applies
 * only the new events and jumping back restarts from the nearest checkpoint.
 */
export class TimelineCursor {
  private readonly timeline: Timeline;
  private count = 0;
  private state: ViewState;

  constructor(timeline: Timeline) {
    this.timeline = timeline;
    this.state = timeline.checkpoints[0] as ViewState;
  }

  /** The state after the first `count` events. */
  at(count: number): ViewState {
    const target = Math.max(0, Math.min(count, this.timeline.events.length));
    const checkpointIndex = Math.floor(target / CHECKPOINT_EVERY);
    const checkpointCount = checkpointIndex * CHECKPOINT_EVERY;
    if (target < this.count || checkpointCount > this.count) {
      this.count = checkpointCount;
      this.state = this.timeline.checkpoints[checkpointIndex] as ViewState;
    }
    while (this.count < target) {
      this.state = reduce(this.state, this.timeline.events[this.count] as DibsEvent);
      this.count += 1;
    }
    return this.state;
  }

  /** The state at a time on the timeline's clock. */
  atTime(timeMs: number): ViewState {
    return this.at(countAt(this.timeline, timeMs));
  }
}
