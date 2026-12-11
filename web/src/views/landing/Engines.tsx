/**
 * The merge engines on the files Git could not merge, from the replay digest
 * and the fleet digest. Shown as it came out: dibs trails both other engines
 * that merge by syntax.
 */

import type { FleetDigest, ReplayDigest } from '../../data/replay';
import { formatCount } from '../../format';
import { Link } from '../../router';
import { type EngineRow, engineRows } from './data';

const NAMES: Record<string, string> = { mergiraf: 'Mergiraf', weave: 'weave', dibs: 'dibs' };

function pct1(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

/** Three bars for the lead repository, one per engine. */
function Bars({ row }: { row: EngineRow }) {
  const max = Math.max(...row.engines.map((engine) => engine.share), 0.01);
  return (
    <ol className="engines__bars" aria-label={`Files merged cleanly, of the ${formatCount(row.files)} Git could not merge in ${row.repo}`}>
      {row.engines.map((engine) => (
        <li key={engine.engine} className={engine.engine === 'dibs' ? 'is-dibs' : undefined}>
          <span className="engines__name">{NAMES[engine.engine] ?? engine.engine}</span>
          <span className="engines__track" aria-hidden="true">
            <span className="engines__fill" style={{ width: `${(engine.share / max) * 100}%` }} />
          </span>
          <b className="num">{pct1(engine.share)}</b>
          <span className="engines__count num">{formatCount(engine.clean)} files</span>
        </li>
      ))}
    </ol>
  );
}

/** The lead history as a sentence and three bars; in full, every history as a table too. */
export function Engines({ replay, fleet, compact = false }: { replay: ReplayDigest | null; fleet: FleetDigest | null; compact?: boolean }) {
  const rows = engineRows(replay, fleet);
  const lead = rows.find((row) => row.repo === 'git') ?? rows[0];
  if (!lead) {
    return (
      <div className="pending">
        <p className="pending__title">Not run yet</p>
        <p>
          This section fills in from <code>results/replay/summary.json</code> when the history replay has run and the site is rebuilt.
        </p>
      </div>
    );
  }
  const by = (name: string) => lead.engines.find((engine) => engine.engine === name);
  const sentence = ['mergiraf', 'weave', 'dibs']
    .map((name) => by(name))
    .filter((engine) => engine !== undefined)
    .map(
      (engine, i, list) => `${i === list.length - 1 && list.length > 1 ? 'and ' : ''}${NAMES[engine.engine] ?? engine.engine} ${pct1(engine.share)}`,
    )
    .join(', ');
  return (
    <>
      <div className="engines__lead">
        <p className="engines__text">
          On the <b className="num">{formatCount(lead.files)}</b> files in {lead.repo === 'git' ? "Git's own history" : lead.repo} that Git could not
          merge, {sentence} merged cleanly. dibs trails.
          {lead.sameFunction && (
            <>
              {' '}
              Of the {formatCount(lead.sameFunction.files)} of those files in languages dibs parses,{' '}
              <b className="num">{pct1(lead.sameFunction.share)}</b> had the same function changed on both sides.
            </>
          )}
        </p>
        <Bars row={lead} />
      </div>
      {compact ? (
        <p className="share__method">
          dibs is not built to repair a conflict after the fact; it is built so two agents never hold the same function at once.{' '}
          <Link to="/results">Every engine on every history, on the results page</Link>.
        </p>
      ) : (
        <>
          <div className="share__scroll" tabIndex={0} role="group" aria-label="Table, scrolls sideways when it is wider than the screen">
            <table className="share__table engines__table">
              <caption className="sr-only">Files merged cleanly by each engine, of the files Git could not merge</caption>
              <thead>
                <tr>
                  <th scope="col">History</th>
                  <th scope="col" className="is-num">
                    Git could not merge
                  </th>
                  {lead.engines.map((engine) => (
                    <th key={engine.engine} scope="col" className="is-num">
                      {NAMES[engine.engine] ?? engine.engine}
                    </th>
                  ))}
                  <th scope="col" className="is-num">
                    Same function, both sides
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.repo}>
                    <th scope="row">{row.repo}</th>
                    <td className="is-num num">{formatCount(row.files)}</td>
                    {lead.engines.map((column) => {
                      const engine = row.engines.find((item) => item.engine === column.engine);
                      return (
                        <td key={column.engine} className={`is-num num${column.engine === 'dibs' ? ' is-dibs' : ''}`}>
                          {engine ? (
                            <>
                              {pct1(engine.share)}
                              <span className="share__of">
                                {formatCount(engine.clean)} clean, {formatCount(engine.matched)} as the maintainer merged
                              </span>
                            </>
                          ) : (
                            ''
                          )}
                        </td>
                      );
                    })}
                    <td className="is-num num">{row.sameFunction ? pct1(row.sameFunction.share) : 'not counted'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="share__method">
            Merges from each history were replayed through Git, Mergiraf, weave and dibs, and every engine was run on each file Git reported as
            conflicted. Clean means the engine produced a file with no conflict markers; the second number counts the clean files that match what the
            maintainer committed, ignoring whitespace. dibs is not built to repair a conflict after the fact. It is built so that two agents do not
            hold the same function at the same time, which is the case in the last column. Whether refusing that early helps a real team of agents is
            not measured yet.
          </p>
        </>
      )}
    </>
  );
}
