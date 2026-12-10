/**
 * Two meters beside the map: what the team has spent, and how long its
 * agents have spent blocked. They answer the two ways coordination is known
 * to fail: locks that leave agents waiting, and work paid for that never
 * lands. Both are computed from events only.
 */

import { memo } from 'react';

import { formatDuration, formatPercent, formatUsd } from '../format';
import type { ViewState } from '../state/reducer';
import { blocked, spend } from '../state/selectors';

interface MetersProps {
  state: ViewState;
  /** The time the meters are read at: the playhead, or the newest event when live. */
  now: number;
}

function share(part: number, whole: number): string {
  return whole > 0 ? `${Math.max(0, Math.min(100, (part / whole) * 100))}%` : '0%';
}

export const Meters = memo(function Meters({ state, now }: MetersProps) {
  const money = spend(state);
  const wait = blocked(state, now);
  const budget = state.run?.budgetMicroUsd ?? null;
  const scale = budget ?? Math.max(money.microUsd, 1);
  const blockedShare = wait.agentMs > 0 ? wait.blockedMs / wait.agentMs : 0;
  const plain = state.run?.arm === 'plain';

  return (
    <section className="panel meters" aria-labelledby="meters-title">
      <h2 className="sr-only" id="meters-title">
        Spend and blocked time
      </h2>
      <div className="meter">
        <p className="meter__label">Spent</p>
        <p className="meter__value num">
          {formatUsd(money.microUsd)}
          {budget !== null && <span className="meter__of"> of {formatUsd(budget)}</span>}
        </p>
        <div className="meter__track" role="img" aria-label={`${formatUsd(money.landedMicroUsd)} landed, ${formatUsd(money.wastedMicroUsd)} wasted, ${formatUsd(money.inFlightMicroUsd)} in flight`}>
          <span className="meter__bar meter__bar--landed" style={{ width: share(money.landedMicroUsd, scale) }} />
          <span className="meter__bar meter__bar--wasted" style={{ width: share(money.wastedMicroUsd, scale) }} />
          <span className="meter__bar meter__bar--flight" style={{ width: share(money.inFlightMicroUsd, scale) }} />
        </div>
        <p className="meter__note meter__note--keys">
          <span>
            <span className="meter__key meter__key--landed" /> {formatUsd(money.landedMicroUsd)} landed
          </span>
          <span>
            <span className="meter__key meter__key--wasted" /> {formatUsd(money.wastedMicroUsd)} wasted
          </span>
        </p>
      </div>
      <div className="meter">
        <p className="meter__label">Blocked</p>
        {plain ? (
          <>
            <p className="meter__value num">none</p>
            <p className="meter__note">Plain Git never says no. Agents find out at merge time instead.</p>
          </>
        ) : (
          <>
            <p className="meter__value num">
              <span className="meter__num">{formatDuration(wait.blockedMs)}</span>
              <span className="meter__of"> {formatPercent(blockedShare)} of agent time</span>
            </p>
            <div className="meter__track" role="img" aria-label={`${formatPercent(blockedShare)} of agent time spent blocked`}>
              <span className="meter__bar meter__bar--blocked" style={{ width: share(wait.blockedMs, wait.agentMs) }} />
            </div>
            <p className="meter__note">
              {wait.blockedNow === 0 ? 'Nobody is blocked now.' : `${wait.blockedNow} blocked now.`} A spell runs from a denial to that agent&rsquo;s next
              grant.
            </p>
          </>
        )}
      </div>
    </section>
  );
});
