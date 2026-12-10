/**
 * The playback clock: a position in run time that advances at a chosen speed.
 * It knows nothing about events. Views hand its time to a timeline cursor,
 * which is how two runs can share one clock in the Compare view.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

export const SPEEDS = [1, 4, 8, 16, 32] as const;

export interface Clock {
  /** Position in run time, ms from the start. */
  timeMs: number;
  durationMs: number;
  playing: boolean;
  speed: number;
  play(): void;
  pause(): void;
  toggle(): void;
  seek(timeMs: number): void;
  setSpeed(speed: number): void;
}

interface ClockOptions {
  durationMs: number;
  /** Start playing as soon as there is something to play. */
  autoplay?: boolean;
  /** Start over after reaching the end. */
  loop?: boolean;
  speed?: number;
  /** Where to start, ms from the start of the run. */
  startAt?: number;
}

/** True when the visitor asked the system for less motion. */
export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function useClock({ durationMs, autoplay = false, loop = false, speed: initialSpeed = 8, startAt = 0 }: ClockOptions): Clock {
  const [timeMs, setTimeMs] = useState(startAt);
  const [playing, setPlaying] = useState(autoplay);
  const [speed, setSpeed] = useState(initialSpeed);
  const position = useRef(startAt);

  useEffect(() => {
    if (!playing || durationMs <= 0) return;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      // Cap the step so a background tab does not jump minutes ahead on return.
      const elapsed = Math.min(now - last, 100);
      last = now;
      let next = position.current + elapsed * speed;
      if (next >= durationMs) {
        if (loop) next = 0;
        else {
          position.current = durationMs;
          setTimeMs(durationMs);
          setPlaying(false);
          return;
        }
      }
      position.current = next;
      setTimeMs(next);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, speed, durationMs, loop]);

  const seek = useCallback(
    (next: number) => {
      const clamped = Math.max(0, Math.min(next, durationMs));
      position.current = clamped;
      setTimeMs(clamped);
    },
    [durationMs],
  );

  const play = useCallback(() => {
    if (position.current >= durationMs) {
      position.current = 0;
      setTimeMs(0);
    }
    setPlaying(true);
  }, [durationMs]);

  const pause = useCallback(() => setPlaying(false), []);
  const toggle = useCallback(() => (playing ? pause() : play()), [playing, pause, play]);

  return { timeMs: Math.min(timeMs, durationMs), durationMs, playing, speed, play, pause, toggle, seek, setSpeed };
}
