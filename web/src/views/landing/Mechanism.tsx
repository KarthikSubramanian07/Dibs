/**
 * The hero's moving picture: the actual mechanism, small. A code map of the
 * house sandbox, one row per file and one block per function, painted from
 * the same reducer state the map view uses. A block fills with the agent's
 * color when it calls dibs, a refused claim rings the block it wanted, the
 * gate checks each landing in order, and the newest receipt prints beside it.
 */

import { memo } from 'react';

import { YOU, agentColor, onAgentColor } from '../../components/AgentTag';

import { PASS_STAGES, type PassStage, stageResults } from '../../state/selectors';
import { describe, shortName } from '../../state/describe';
import type { Landing, ViewState } from '../../state/reducer';
import './mechanism.css';

const STAGE_LABEL: Record<PassStage, string> = {
  claims: 'Has dibs',
  fresh: 'Up to date',
  merge: 'Merges',
  check: 'Check passes',
};

function agentStyle(state: ViewState, agent: string | undefined, me: string | null | undefined): React.CSSProperties | undefined {
  if (!agent) return undefined;
  const color = agent === me ? YOU : (state.agents[agent]?.color ?? 0);
  return { '--who': agentColor(color), '--on-who': onAgentColor(color) } as React.CSSProperties;
}

function lastLine(state: ViewState): string {
  for (let i = state.recent.length - 1; i >= 0; i -= 1) {
    const event = state.recent[i];
    const line = event ? describe(event) : null;
    if (line && line.tone !== 'edit' && line.tone !== 'info') return line.text;
  }
  return 'Agents are joining.';
}

interface FileRow {
  path: string;
  entities: { id: string; name: string; lines: number }[];
}

function rows(state: ViewState): FileRow[] {
  const out: FileRow[] = [];
  for (const path of state.files) {
    const entities = Object.values(state.entities)
      .filter((entity) => entity.path === path && entity.kind !== 'file' && entity.name !== '*')
      .sort((a, b) => a.startLine - b.startLine)
      .map((entity) => ({ id: entity.id, name: shortName(entity.id), lines: Math.max(2, entity.lines) }));
    if (entities.length > 0) out.push({ path, entities });
  }
  return out;
}

function Gate({ state, landing, me }: { state: ViewState; landing: Landing | undefined; me: string | null }) {
  const stages = landing ? stageResults(landing) : null;
  return (
    <section className="mech__gate" aria-label="The gate">
      <p className="label">The gate</p>
      {landing ? (
        <div key={landing.id} className={`mech__landing mech__landing--${landing.status}`} style={agentStyle(state, landing.agent, me)}>
          <p className="mech__who">
            <i aria-hidden="true" />
            {landing.agent}
            <span>{landing.footprint.map((entry) => shortName(entry.id)).join(', ')}</span>
          </p>
          <ol className="mech__stages">
            {PASS_STAGES.map((stage, i) => (
              <li key={stage} className={`is-${stages?.[stage] ?? 'pending'}`} style={{ '--i': i } as React.CSSProperties}>
                {STAGE_LABEL[stage]}
              </li>
            ))}
          </ol>
        </div>
      ) : (
        <p className="mech__idle">Nothing has reached the gate yet.</p>
      )}
    </section>
  );
}

function ReceiptCard({ state, me }: { state: ViewState; me: string | null }) {
  const receipt = state.receipts.at(-1);
  return (
    <section className="mech__receipt" aria-label="The newest receipt">
      <p className="label">Receipt</p>
      {receipt ? (
        <div key={receipt.seq} className="mech__ticket" style={agentStyle(state, receipt.agent, me)}>
          <p className="mech__ticket-head">
            <b className="num">No. {receipt.seq}</b>
            <span className={receipt.check.passed ? 'mech__pass' : 'mech__fail'}>{receipt.check.passed ? 'check passed' : 'check failed'}</span>
          </p>
          <p className="mech__ticket-what">
            {receipt.agent} <span>{receipt.entities.map((entry) => shortName(entry.id)).join(', ')}</span>
          </p>
          <p className="mech__ticket-hash">
            {receipt.hash.slice(0, 18)}
            <span>signed {receipt.key_id ? receipt.key_id.slice(0, 11) : 'ed25519'}</span>
          </p>
        </div>
      ) : (
        <p className="mech__idle">No landings yet.</p>
      )}
    </section>
  );
}

interface MechanismProps {
  state: ViewState;
  now: number;
  effectMs: number;
  /** Show the gate and the newest receipt beside the map. */
  side?: boolean;
  /** An agent to pick out: its blocks are outlined and its name is marked in the list. */
  me?: string | null;
  /** The word beside that agent's name. */
  meLabel?: string;
  /**
   * A block held still: drawn as `holder`'s, with `by`'s refusal on it,
   * whatever the live map does meanwhile. Presentation mode pins the
   * function a refusal named for as long as that refusal is on screen, and
   * says so in its own text when the live map has moved on.
   */
  pin?: Pin | null;
}

export interface Pin {
  entity: string;
  holder: string;
  by: string;
}

export const Mechanism = memo(function Mechanism({ state, now, effectMs, side = true, me = null, meLabel = 'you', pin = null }: MechanismProps) {
  const files = rows(state);
  const refused = new Map<string, string>();
  for (const denial of state.denials) {
    if (now - denial.at >= 0 && now - denial.at < effectMs) for (const id of denial.entities) refused.set(id, denial.agent);
  }
  const atGate = new Set(state.passQueue.flatMap((landing) => landing.footprint.map((entry) => entry.id)));
  const landed = new Set(
    state.landings.filter((landing) => landing.status === 'landed' && landing.resolvedAt !== null && now - landing.resolvedAt < effectMs * 0.6).flatMap((landing) => landing.footprint.map((entry) => entry.id)),
  );
  const landing = state.passQueue[0] ?? state.landings.at(-1);
  const present = state.agentOrder.filter((name) => state.agents[name]?.present);
  const held = Object.keys(state.holders).length;

  return (
    <div className={side ? 'mech' : 'mech mech--solo'}>
      <div className="mech__map">
        <ul className="mech__agents" aria-label="Agents">
          {present.map((name) => (
            <li key={name} style={agentStyle(state, name, me)} className={name === me ? 'is-me' : undefined}>
              <i aria-hidden="true" />
              {name}
              {name === me && <span className="mech__you">{meLabel}</span>}
            </li>
          ))}
        </ul>
        {files.map((file) => (
          <div key={file.path} className="mech__file">
            <p className="mech__path">
              {file.path.includes('/') ? <span>{file.path.slice(0, file.path.lastIndexOf('/') + 1)}</span> : null}
              {file.path.slice(file.path.lastIndexOf('/') + 1)}
            </p>
            <ul className="mech__row">
              {file.entities.map((entity) => {
                const pinned = pin?.entity === entity.id ? pin : null;
                const claim = pinned ? { agent: pinned.holder } : state.holders[entity.id];
                const wanted = pinned ? pinned.by : refused.get(entity.id);
                const classes = [
                  'mech__fn',
                  claim ? 'is-held' : '',
                  wanted ? 'is-refused' : '',
                  !pinned && atGate.has(entity.id) ? 'is-gate' : '',
                  !pinned && landed.has(entity.id) ? 'is-landed' : '',
                  me && claim?.agent === me ? 'is-mine' : '',
                  pinned ? 'is-pinned' : '',
                ]
                  .filter(Boolean)
                  .join(' ');
                return (
                  <li key={entity.id} className={classes} style={{ flexGrow: entity.lines, ...agentStyle(state, claim?.agent, me) }}>
                    <span className="mech__name">{entity.name}</span>
                    <span className="mech__holder">{claim ? claim.agent : 'free'}</span>
                    {wanted && (
                      <span className="mech__refusal" style={agentStyle(state, wanted, me)} title={`${wanted} was refused`}>
                        <span className="sr-only">{wanted} </span>refused
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
      {side && (
        <div className="mech__side">
          <Gate state={state} landing={landing} me={me} />
          <ReceiptCard state={state} me={me} />
        </div>
      )}
      <p className="mech__now" aria-live="off">
        <span className="mech__line">{lastLine(state)}</span>
        <span className="mech__counts num">
          {held} held, {state.counts.denied} refused, {state.counts.landed} landed, {state.earlierReceipts + state.receipts.length} receipts
        </span>
      </p>
    </div>
  );
});
