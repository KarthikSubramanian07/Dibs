import type { CSSProperties } from 'react';

import { formatClock } from '../format';
import { type Clock, SPEEDS } from '../playback/useClock';
import type { Mark } from '../playback/useReplay';
import './transport.css';

interface TransportProps {
  clock: Clock;
  /** Moments drawn above the scrubber. */
  marks?: Mark[];
}

/** Play, pause, speed and a scrubber for a recorded run. */
export function Transport({ clock, marks = [] }: TransportProps) {
  const position = clock.durationMs > 0 ? clock.timeMs / clock.durationMs : 0;
  const atEnd = clock.durationMs > 0 && clock.timeMs >= clock.durationMs;
  return (
    <div className="transport" role="group" aria-label="Playback">
      <button type="button" className="transport__play" onClick={clock.toggle} aria-label={clock.playing ? 'Pause' : atEnd ? 'Play again' : 'Play'}>
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          {clock.playing ? <path d="M2 1h3.5v12H2zM8.5 1H12v12H8.5z" fill="currentColor" /> : <path d="M2.5 1l10 6-10 6z" fill="currentColor" />}
        </svg>
      </button>
      <span className="transport__time num">
        {formatClock(clock.timeMs)} <span className="transport__total">of {formatClock(clock.durationMs)}</span>
      </span>
      <div className="transport__track" style={{ '--pos': position } as CSSProperties}>
        <div className="transport__marks" aria-hidden="true">
          {marks.map((mark, index) => (
            <i key={index} className={`transport__mark transport__mark--${mark.kind}`} style={{ left: `${mark.at * 100}%` }} />
          ))}
        </div>
        <input
          className="transport__range"
          type="range"
          min={0}
          max={Math.max(1, Math.round(clock.durationMs))}
          step={250}
          value={Math.round(clock.timeMs)}
          onChange={(event) => clock.seek(Number(event.target.value))}
          aria-label="Position in the run"
          aria-valuetext={`${formatClock(clock.timeMs)} of ${formatClock(clock.durationMs)}`}
        />
      </div>
      <div className="transport__speeds" role="group" aria-label="Speed">
        {SPEEDS.map((speed) => (
          <button key={speed} type="button" className="transport__speed" aria-pressed={clock.speed === speed} onClick={() => clock.setSpeed(speed)}>
            {speed}x
          </button>
        ))}
      </div>
    </div>
  );
}
