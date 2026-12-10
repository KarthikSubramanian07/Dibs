/**
 * The gate: the one way onto the trunk.
 *
 * The event stream says when a change is submitted and how it came out. It
 * does not report each stage as it runs, so while a change is in the gate
 * every stage reads "pending". Once the outcome arrives, a rejection names
 * the stage that failed, and that settles the others.
 */

import { memo } from 'react';

import { AgentTag } from '../components/AgentTag';
import { shortHash } from '../format';
import { nameList, rejectReasonText } from '../state/describe';
import type { Landing, ViewState } from '../state/reducer';
import { PASS_STAGES, type PassStage, type StageResult, stageResults } from '../state/selectors';

const STAGE_LABELS: Record<PassStage, string> = {
  claims: 'Has dibs',
  fresh: 'Up to date',
  merge: 'Merges',
  check: 'Check passes',
};

const RESULT_WORDS: Record<StageResult, string> = {
  passed: 'passed',
  failed: 'failed',
  pending: 'pending',
  skipped: 'not run',
};

function StageMark({ result }: { result: StageResult }) {
  return (
    <svg className="pass__mark" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      {result === 'passed' && <path d="M3 8.5l3.2 3.2L13 4.6" fill="none" stroke="currentColor" strokeWidth="2.4" />}
      {result === 'failed' && <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="2.4" />}
      {result === 'pending' && <circle cx="8" cy="8" r="3" fill="currentColor" />}
      {result === 'skipped' && <path d="M4 8h8" fill="none" stroke="currentColor" strokeWidth="2" />}
    </svg>
  );
}

function outcome(landing: Landing): string {
  if (landing.status === 'in_pass') return 'Being checked now.';
  if (landing.status === 'landed') return landing.receiptSeq === null ? 'Landed on the trunk.' : `Landed on the trunk. Receipt ${landing.receiptSeq}.`;
  return `Sent back: ${rejectReasonText(landing.reason)}.`;
}

function PassLanding({ state, landing }: { state: ViewState; landing: Landing }) {
  const results = stageResults(landing);
  const count = landing.footprint.length;
  return (
    <div className={`pass__landing pass__landing--${landing.status}`}>
      <p className="pass__who">
        <AgentTag name={landing.agent} color={state.agents[landing.agent]?.color ?? 0} />
        <strong>{landing.agent}</strong>
        <span className="pass__what">{count > 0 ? nameList(landing.footprint.map((entry) => entry.id), 1) : 'a change'}</span>
      </p>
      <ol className="pass__stages">
        {PASS_STAGES.map((stage) => (
          <li key={stage} className={`pass__stage pass__stage--${results[stage]}`}>
            <StageMark result={results[stage]} />
            <span>{STAGE_LABELS[stage]}</span>
            <span className="sr-only">: {RESULT_WORDS[results[stage]]}</span>
          </li>
        ))}
      </ol>
      <p className="pass__outcome">{outcome(landing)}</p>
      {landing.status === 'rejected' && landing.detail && <p className="pass__detail mono">{landing.detail}</p>}
    </div>
  );
}

/** What stands in for the gate in a plain Git run: branches merged at the end, with nothing checking them first. */
function Merges({ state }: { state: ViewState }) {
  const merges = state.merges.slice(-6);
  return (
    <>
      <p className="panel__quiet">On plain Git nothing checks a change before it merges. Each agent works on a branch, and the branches merge at the end.</p>
      {merges.length > 0 && (
        <ul className="pass__merges">
          {merges.map((merge) => (
            <li key={merge.seq} className={merge.clean ? 'is-clean' : 'is-conflict'}>
              <AgentTag name={merge.agent} color={state.agents[merge.agent]?.color ?? 0} />
              <span>{merge.agent}</span>
              <strong>{merge.clean ? 'merged' : merge.entities.length > 0 ? `conflict in ${nameList(merge.entities, 1)}` : 'conflict'}</strong>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export const Pass = memo(function Pass({ state }: { state: ViewState }) {
  const plain = state.run?.arm === 'plain';
  const current = state.passQueue[0];
  const last = state.landings[state.landings.length - 1];
  const waiting = state.passQueue.slice(1);
  const shown = current ?? last;
  return (
    <section className="panel pass" aria-labelledby="pass-title">
      <header className="panel__head">
        <h2 className="panel__title" id="pass-title">
          {plain ? 'The merge' : 'The gate'}
        </h2>
        <p className={`pass__trunk${state.trunk.green ? '' : ' is-broken'}`}>
          trunk {state.trunk.commit && <span className="mono">{shortHash(state.trunk.commit, 7)}</span>} <strong>{state.trunk.green ? 'green' : 'broken'}</strong>
        </p>
      </header>
      {plain ? (
        <Merges state={state} />
      ) : shown ? (
        <PassLanding state={state} landing={shown} />
      ) : (
        <p className="panel__quiet">Nothing has been sent to the gate yet. A change lands only after it merges onto the trunk and the check passes.</p>
      )}
      {waiting.length > 0 && (
        <p className="pass__waiting">
          In line
          {waiting.map((landing) => (
            <AgentTag key={landing.id} name={landing.agent} color={state.agents[landing.agent]?.color ?? 0} />
          ))}
        </p>
      )}
    </section>
  );
});
