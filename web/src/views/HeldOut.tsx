/**
 * How well each law predicted the 32-agent point of every published curve
 * after being fitted to the 1, 8 and 16-agent points only. The plain
 * "repeat the last value" guess is a row like the others, so a law that does
 * not beat it is seen not to.
 */

import { type HeldOutScore, rankHeldOut } from '../model/frontier';

function pct(value: number): string {
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}%`;
}

export function HeldOut({ scores, target = 32, train = [1, 8, 16] }: { scores: Record<string, HeldOutScore>; target?: number; train?: number[] }) {
  const ranked = rankHeldOut(scores);
  if (ranked.length === 0) return null;
  const baseline = ranked.find((row) => row.id === 'carry_forward');
  const best = ranked[0];
  return (
    <div className="heldout">
      <div className="measured__scroll" tabIndex={0} role="group" aria-label="Table, scrolls sideways when it is wider than the screen">
        <table className="measured__table heldout__table">
          <caption>
            Predicting the {target}-agent point from the {train.join(', ')}-agent points
          </caption>
          <thead>
            <tr>
              <th scope="col">Predictor</th>
              <th scope="col">Log error (RMS)</th>
              <th scope="col">Median miss</th>
              <th scope="col">Worst miss</th>
            </tr>
          </thead>
          <tbody>
            {ranked.map((row) => (
              <tr key={row.id} className={row.id === 'carry_forward' ? 'heldout__baseline' : undefined}>
                <th scope="row">{row.name}</th>
                <td className="num">{row.score.rmse_log.toFixed(3)}</td>
                <td className="num">{pct(row.score.median_abs_pct)}</td>
                <td className="num">{pct(row.score.worst_abs_pct)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {baseline && best && (
        <p className={`heldout__verdict${best.id === 'carry_forward' ? ' is-loss' : ''}`}>
          {best.id === 'carry_forward'
            ? 'No law beats repeating the 16-agent value. On these curves the laws describe the shape after the fact, but they do not yet predict the next point better than the naive guess.'
            : `${best.name} predicts best, ahead of repeating the 16-agent value (${best.score.rmse_log.toFixed(3)} against ${baseline.score.rmse_log.toFixed(3)}).`}
        </p>
      )}
    </div>
  );
}
