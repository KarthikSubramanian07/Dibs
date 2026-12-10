import { memo } from 'react';

import { AgentTag } from '../components/AgentTag';
import { formatUsd } from '../format';
import type { AgentView, ViewState } from '../state/reducer';
import { agentList, heldCounts, spend } from '../state/selectors';

/** What an agent is doing right now, in two or three words. */
function doing(state: ViewState, agent: AgentView, held: number): string {
  if (!agent.present) return 'left';
  const place = state.passQueue.findIndex((landing) => landing.agent === agent.name);
  if (place === 0) return 'at the pass';
  if (place > 0) return 'in line';
  if (Object.values(state.queues).some((queue) => queue.includes(agent.name))) return 'waiting';
  if (held > 0) return `holds ${held}`;
  return 'idle';
}

/** The agents, what each is doing, and what each has cost so far. */
export const Agents = memo(function Agents({ state }: { state: ViewState }) {
  const agents = agentList(state);
  const held = heldCounts(state);
  const total = spend(state);
  const plain = state.run?.arm === 'plain';
  return (
    <section className="panel agents" aria-labelledby="agents-title">
      <header className="panel__head">
        <h2 className="panel__title" id="agents-title">
          Agents
        </h2>
      </header>
      {agents.length === 0 ? (
        <p className="panel__quiet">No agent has joined yet.</p>
      ) : (
        <table className="agents__table">
          <thead>
            <tr>
              <th scope="col">Agent</th>
              <th scope="col">Now</th>
              <th scope="col" className="is-num">
                Landed
              </th>
              <th scope="col" className="is-num">
                {plain ? 'Edits' : 'Sent back'}
              </th>
              <th scope="col" className="is-num">
                Spent
              </th>
            </tr>
          </thead>
          <tbody>
            {agents.map((agent) => (
              <tr key={agent.name} className={agent.present ? undefined : 'is-gone'}>
                <th scope="row">
                  <AgentTag name={agent.name} color={agent.color} />
                  <span>{agent.name}</span>
                </th>
                <td>{plain && agent.present ? (agent.edits > 0 ? 'on a branch' : 'idle') : doing(state, agent, held[agent.name] ?? 0)}</td>
                <td className="is-num num">{agent.landed}</td>
                <td className={`is-num num${!plain && agent.rejected > 0 ? ' is-bad' : ''}`}>{plain ? agent.edits : agent.rejected}</td>
                <td className="is-num num">{formatUsd(agent.cost.microUsd)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={2}>
                All agents
              </th>
              <td className="is-num num">{state.counts.landed + state.counts.mergeClean}</td>
              <td className="is-num num">{plain ? state.counts.edits : state.counts.rejected}</td>
              <td className="is-num num">{formatUsd(total.microUsd)}</td>
            </tr>
          </tfoot>
        </table>
      )}
    </section>
  );
});
