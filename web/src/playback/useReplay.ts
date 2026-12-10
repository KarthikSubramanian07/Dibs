/**
 * Glue between the playback clock and a recorded run: the view state at the
 * clock's position, and the clock readings the chart needs for its
 * short-lived effects.
 */

import { useMemo } from 'react';

import type { ViewState } from '../state/reducer';
import { type Timeline, TimelineCursor } from './timeline';

/** How long a denial, a heads-up or an edit flash stays on screen, in real milliseconds. */
export const EFFECT_REAL_MS = 2600;

/** How often the effect clock moves, in real milliseconds. */
const EFFECT_STEP_MS = 200;

/** The state of a run at a position on its own clock. */
export function useReplayState(timeline: Timeline, timeMs: number): ViewState {
  const cursor = useMemo(() => new TimelineCursor(timeline), [timeline]);
  return cursor.atTime(timeMs);
}

export interface EffectClock {
  /** The current moment in run time, ms since the epoch. */
  now: number;
  /** How long an effect lasts, in ms of run time. */
  effectMs: number;
}

/**
 * The clock the chart fades its effects against. It moves in steps instead
 * of every frame, so a memoized chart redraws a few times a second while the
 * scrubber next to it moves smoothly. Rounding up means an event that just
 * happened counts as present at once.
 */
export function effectClock(timeline: Timeline, timeMs: number, speed: number): EffectClock {
  const step = EFFECT_STEP_MS * speed;
  return { now: timeline.startAt + Math.ceil(timeMs / step) * step, effectMs: EFFECT_REAL_MS * speed };
}

export type MarkKind = 'landed' | 'rejected' | 'denied';

export interface Mark {
  /** Position along the run, from 0 to 1. */
  at: number;
  kind: MarkKind;
}

const MARK_KINDS: Record<string, MarkKind> = {
  'land.landed': 'landed',
  'merge.clean': 'landed',
  'land.rejected': 'rejected',
  'merge.conflict': 'rejected',
  'trunk.broken': 'rejected',
  'claim.denied': 'denied',
};

/** The moments worth finding with the scrubber: landings, rejections and denied claims. */
export function timelineMarks(timeline: Timeline, durationMs = timeline.durationMs): Mark[] {
  if (durationMs <= 0) return [];
  const marks: Mark[] = [];
  timeline.events.forEach((event, index) => {
    const kind = MARK_KINDS[event.type];
    if (kind) marks.push({ at: (timeline.offsets[index] ?? 0) / durationMs, kind });
  });
  return marks;
}
