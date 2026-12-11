/**
 * The second team experiment: the same task and arms as the first, on the
 * fixed build, three counted runs per arm at each team size. Every number is
 * a mean or a range copied from results/collide/run2/summary.json.
 */

import type { CollideRun2Arm, CollideRun2Digest } from '../../data/replay';
import { MEASURED } from '../../data/load';
import { REPO_URL } from '../../site';
import { ARM_NAMES } from './data';

const ARM_ORDER = ['none', 'claims', 'gate', 'both'];
const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;
const dollars = (usd: number) => `$${usd.toFixed(3)}`;

function Cell({ arm }: { arm: CollideRun2Arm | undefined }) {
  if (!arm?.wasted_share) return <td className="num" />;
  return (
    <td className="num">
      {percent(arm.wasted_share.mean)}
      <span className="collide__landed">{`${percent(arm.wasted_share.min)} to ${percent(arm.wasted_share.max)}`}</span>
      {arm.usd_per_landed_change && <span className="collide__landed">{`${dollars(arm.usd_per_landed_change.mean)} per landed change`}</span>}
    </td>
  );
}

export function CollideRun2({ digest, run = 2 }: { digest: CollideRun2Digest; run?: 2 | 3 }) {
  const sizes = [...new Set(digest.arms.map((arm) => arm.agents))].sort((a, b) => a - b);
  const arms = ARM_ORDER.filter((name) => digest.arms.some((arm) => arm.arm === name));
  if (sizes.length === 0 || arms.length === 0) return null;
  const find = (name: string, agents: number) => digest.arms.find((arm) => arm.arm === name && arm.agents === agents);
  const largest = sizes[sizes.length - 1] ?? 0;
  const none = find('none', largest);
  const both = find('both', largest);
  const runs = Math.min(...digest.arms.map((arm) => arm.runs));
  return (
    <div className="collide">
      {none?.wasted_share && both?.wasted_share && (
        <div className="collide__head">
          <p className="collide__value num">
            {percent(none.wasted_share.mean)} <span className="collide__arrow">to</span> {percent(both.wasted_share.mean)}
          </p>
          <div className="collide__text">
            <p className="collide__claim">
              of the spend wasted by {largest} agents, plain Git against claims and the gate, averaged over {runs} runs each.
            </p>
            <p className="collide__detail">
              {run === 2
                ? 'The second run, on the build with the first run’s defects fixed.'
                : 'The third run: the same design and the same binaries as the second, at twice the team size.'}{' '}
              Its predictions were written down before any agent started
              {digest.verdict ? `, and the verdict under that rule is “${digest.verdict}”` : ''}.
            </p>
          </div>
        </div>
      )}
      <p className="collide__caption" id={`collide-run${run}-caption`}>
        Run {run}: share of spend wasted, mean of {runs} runs, with the lowest and highest run
      </p>
      <div className="collide__scroll" tabIndex={0} role="group" aria-label="Table, scrolls sideways when it is wider than the screen">
        <table className="collide__table" aria-labelledby={`collide-run${run}-caption`}>
          <thead>
            <tr>
              <th scope="col">Arm</th>
              {sizes.map((agents) => (
                <th key={agents} scope="col">
                  {agents} agents
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {arms.map((name) => (
              <tr key={name}>
                <th scope="row">{ARM_NAMES[name] ?? name}</th>
                {sizes.map((agents) => (
                  <Cell key={agents} arm={find(name, agents)} />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="collide__note">
        Claims are what cut the waste: the gate alone wastes as much as plain Git or more, because overlaps become rejected landings that agents redo. No
        speedup showed. Wasted spend here is what an agent spent on attempts that were turned down, up to its next landing, plus what it spent
        after its last landing.{' '}
        {digest.left_out > 0 &&
          `${digest.left_out} plain Git runs are left out and were rerun with the next seed, because an agent in each ran a kill command that stopped the others; counting them changes no verdict. `}
        From{' '}
        <a href={`${MEASURED}/collide/run${run}-digest.json`}>
          <code>results/collide/run{run}/summary.json</code>
        </a>
        ; the full account is in the <a href={`${REPO_URL}/blob/main/results/collide/README.md`}>README</a>.
      </p>
    </div>
  );
}
