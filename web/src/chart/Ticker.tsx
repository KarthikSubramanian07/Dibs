import { memo, useMemo } from 'react';

import { AgentTag } from '../components/AgentTag';
import { formatClock } from '../format';
import { type TickerLine, describe } from '../state/describe';
import type { ViewState } from '../state/reducer';

const TIME_OF_DAY = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

interface TickerProps {
  state: ViewState;
  /** Most lines to show. */
  limit?: number;
}

/** What just happened, newest first, in plain words. */
export const Ticker = memo(function Ticker({ state, limit = 40 }: TickerProps) {
  const { recent, startedAt } = state;
  const lines = useMemo(() => {
    const out: TickerLine[] = [];
    for (let i = recent.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const event = recent[i];
      const line = event ? describe(event) : null;
      if (line) out.push(line);
    }
    return out;
  }, [recent, limit]);
  // A recorded run counts from its start. A live board joined mid-run has no
  // start, so it shows the time of day instead.
  const stamp = (at: number) => (startedAt === null ? TIME_OF_DAY.format(at) : formatClock(at - startedAt));
  return (
    <section className="panel ticker" aria-labelledby="ticker-title">
      <h2 className="sr-only" id="ticker-title">
        What just happened
      </h2>
      {lines.length === 0 ? (
        <p className="panel__quiet">Nothing has happened yet.</p>
      ) : (
        <div role="log" aria-live="off" aria-labelledby="ticker-title">
          <ol className={`ticker__list${startedAt === null ? ' ticker__list--clock' : ''}`}>
            {lines.map((line) => (
              <li key={line.seq} className={`ticker__line ticker__line--${line.tone}`}>
                <time className="num">{stamp(line.at)}</time>
                {line.agent ? <AgentTag name={line.agent} color={state.agents[line.agent]?.color ?? 0} /> : <span className="ticker__none" />}
                <span>{line.text}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
});
