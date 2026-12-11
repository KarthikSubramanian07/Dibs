/**
 * The team experiment: real agents on one task, plain Git against claims,
 * the gate and both, read from results/collide/summary.json. One run per
 * cell, so it shows a direction, never a size.
 */

import type { CollideCell } from '../../data/replay';
import { MEASURED } from '../../data/load';
import { REPO_URL } from '../../site';
import { type CollideTable, percentOne } from './data';

function Cell({ cell }: { cell: CollideCell | null }) {
  if (!cell || cell.wasted_share === null) return <td className="num" />;
  return (
    <td className="num">
      {percentOne(cell.wasted_share)}
      {cell.landed_agents !== null && <span className="collide__landed">{`${cell.landed_agents} of ${cell.agents} landed`}</span>}
    </td>
  );
}

export function Collide({ table }: { table: CollideTable }) {
  const { headline } = table;
  const seeds = (agents: number) => table.columns.filter((column) => column.agents === agents).length;
  const model = table.rows.flatMap((row) => row.cells).find((cell) => cell?.model)?.model ?? null;
  return (
    <div className="collide">
      {headline && (
        <div className="collide__head">
          <p className="collide__value num">
            {percentOne(headline.none.wasted_share ?? 0)} <span className="collide__arrow">to</span> {percentOne(headline.both.wasted_share ?? 0)}
          </p>
          <div className="collide__text">
            <p className="collide__claim">of the spend wasted by {headline.agents} agents, plain Git against claims and the gate.</p>
            <p className="collide__detail">
              On plain Git, {headline.agents - (headline.none.landed_agents ?? 0)} of the {headline.agents} agents landed nothing. With claims and the
              gate, {headline.both.landed_agents} of {headline.agents} landed. Wasted spend is what agents with nothing on the trunk at the end cost.
            </p>
          </div>
        </div>
      )}
      <p className="collide__caption" id="collide-caption">
        Share of spend wasted, each cell one run{model ? ` of Claude ${model.charAt(0).toUpperCase()}${model.slice(1)} agents` : ''}
      </p>
      <div className="collide__scroll" tabIndex={0} role="group" aria-label="Table, scrolls sideways when it is wider than the screen">
        <table className="collide__table" aria-labelledby="collide-caption">
          <thead>
            <tr>
              <th scope="col">Arm</th>
              {table.columns.map((column) => (
                <th key={`${column.agents}:${column.seed}`} scope="col">
                  {column.agents} agents{seeds(column.agents) > 1 ? `, seed ${column.seed}` : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row) => (
              <tr key={row.arm}>
                <th scope="row">{row.label}</th>
                {row.cells.map((cell, index) => (
                  <Cell key={index} cell={cell} />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="collide__note">
        One run per cell: a direction, not a size. At four agents the result flips between seeds, which is why the second experiment repeats every cell three times. From{' '}
        <a href={`${MEASURED}/collide/digest.json`}>
          <code>results/collide/summary.json</code>
        </a>
        , against a <a href={`${REPO_URL}/tree/main/experiments/collide`}>preregistered plan</a>.
      </p>
    </div>
  );
}
