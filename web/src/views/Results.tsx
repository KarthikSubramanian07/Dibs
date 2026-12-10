/**
 * Results of the history replay. Every chart here is drawn from a file under
 * public/data/results/. A file that is not there yet gets a plain empty
 * state, never a stand-in number.
 */

import { DataGate, Empty } from '../components/Empty';
import { ProvenanceLine, Stamp } from '../components/Provenance';
import { useResult } from '../data/load';
import { type CollisionResult, type ConflictResult, type Granularity, RESULT_FILES } from '../data/schema';
import { formatCount, formatPercent } from '../format';
import { type ChartSeries, LineChart } from '../viz/LineChart';
import { Measured } from './Measured';
import './results.css';

const GRANULARITY: Record<Granularity, { label: string; meaning: string; color: string; dash?: string }> = {
  file: { label: 'Same file', meaning: 'two changes touch the same file', color: 'var(--series-1)', dash: '6 4' },
  function: { label: 'Same function', meaning: 'two changes touch the same function', color: 'var(--series-0)' },
  lines: { label: 'Same lines', meaning: 'two changes touch overlapping lines', color: 'var(--series-2)', dash: '2 4' },
};
const ORDER: Granularity[] = ['file', 'function', 'lines'];

function Missing({ file, what }: { file: string; what: string }) {
  return (
    <Empty title="This result has not been produced yet.">
      <p>
        {what} The chart appears when <code>public/data/results/{file}</code> exists. Its shape is defined in <code>src/data/schema.ts</code>.
      </p>
    </Empty>
  );
}

function Method({ notes }: { notes: string[] }) {
  if (notes.length === 0) return null;
  return (
    <div className="results__method">
      <h3>Method</h3>
      {notes.map((note) => (
        <p key={note}>{note}</p>
      ))}
    </div>
  );
}

function Collisions({ data }: { data: CollisionResult }) {
  const series: ChartSeries[] = ORDER.flatMap((granularity) => {
    const found = data.series.find((item) => item.granularity === granularity);
    if (!found) return [];
    const style = GRANULARITY[granularity];
    const points = found.points
      .map((point) => {
        const mapped: ChartSeries['points'][number] = { x: point.n, y: point.p };
        if (point.lo !== undefined) mapped.lo = point.lo;
        if (point.hi !== undefined) mapped.hi = point.hi;
        return mapped;
      })
      .sort((a, b) => a.x - b.x);
    const item: ChartSeries = { id: granularity, label: style.label, color: style.color, points };
    if (style.dash) item.dash = style.dash;
    return [item];
  });
  const banded = data.confidence !== undefined && series.some((item) => item.points.some((point) => point.lo !== undefined));
  return (
    <>
      <p className="data-caption">
        <Stamp kind={data.provenance.kind} flat />
        <span>
          {data.repo}, {formatCount(data.trials)} sampled groups per point.
          {banded ? ` Bands show the ${formatPercent(data.confidence ?? 0)} interval.` : ''}
        </span>
      </p>
      <LineChart
        series={series}
        label={`Probability that some pair among N parallel changes collides, in ${data.repo}, at three granularities.`}
        xLabel="Changes in flight at once"
        yLabel="Chance that some pair collides"
        formatY={formatPercent}
        yDomain={[0, 1]}
        tableX="Changes"
      />
      <ul className="results__defs">
        {ORDER.map((granularity) => (
          <li key={granularity}>
            <b>{GRANULARITY[granularity].label}:</b> {GRANULARITY[granularity].meaning}.
          </li>
        ))}
      </ul>
      <Method notes={data.method} />
      <ProvenanceLine provenance={data.provenance} />
    </>
  );
}

function Conflicts({ data }: { data: ConflictResult }) {
  const outcomes = [...data.outcomes].sort((a, b) => b.count - a.count);
  const most = Math.max(1, ...outcomes.map((outcome) => outcome.count));
  const total = outcomes.reduce((sum, outcome) => sum + outcome.count, 0);
  return (
    <>
      <p className="data-caption">
        <Stamp kind={data.provenance.kind} flat />
        <span>
          {data.repo}: {formatCount(data.conflicted)} of {formatCount(data.merges)} merges conflicted
          {data.merges > 0 ? ` (${formatPercent(data.conflicted / data.merges)})` : ''}.
        </span>
      </p>
      <table className="bars">
        <caption className="sr-only">Conflicted merges by outcome</caption>
        <thead className="sr-only">
          <tr>
            <th scope="col">Outcome</th>
            <th scope="col">Merges</th>
            <th scope="col">Share</th>
          </tr>
        </thead>
        <tbody>
          {outcomes.map((outcome) => (
            <tr key={outcome.key}>
              <th scope="row">
                {outcome.label}
                {outcome.description && <span className="bars__about">{outcome.description}</span>}
              </th>
              <td>
                <div className="bars__track">
                  <span className="bars__bar" style={{ width: `${(outcome.count / most) * 88}%` }} />
                  <span className="bars__value num">{formatCount(outcome.count)}</span>
                </div>
              </td>
              <td className="bars__share num">{total > 0 ? formatPercent(outcome.count / total) : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Method notes={data.method} />
      <ProvenanceLine provenance={data.provenance} />
    </>
  );
}

export function Results() {
  const collisions = useResult<CollisionResult>('collisions');
  const conflicts = useResult<ConflictResult>('conflicts');
  return (
    <div className="page page--padded">
      <header className="page__head">
        <h1 className="display page__title">Results</h1>
        <p className="page__lede">
          What the experiments have measured so far, read straight from the files they write. A card with a dashed outline has no file yet, and shows
          no number until it does.
        </p>
      </header>

      <section className="results__section results__section--first" aria-labelledby="measured-title">
        <h2 className="section-title" id="measured-title">
          Measured so far
        </h2>
        <Measured />
      </section>

      <section className="results__section" aria-labelledby="collisions-title">
        <h2 className="section-title" id="collisions-title">
          How often do parallel changes collide?
        </h2>
        <p className="results__intro">
          Take N changes that were made close together in a real history and pretend they were in flight at once. Does any pair touch the same
          thing? The answer depends on what counts as the same thing.
        </p>
        <DataGate
          loaded={collisions}
          missing={<Missing file={RESULT_FILES.collisions} what="It comes from the history replay experiment." />}
        >
          {(data) => <Collisions data={data} />}
        </DataGate>
      </section>

      <section className="results__section" aria-labelledby="conflicts-title">
        <h2 className="section-title" id="conflicts-title">
          What happens to real merge conflicts?
        </h2>
        <p className="results__intro">
          Every merge in the history that Git could not complete, merged again function by function, and sorted by how it came out.
        </p>
        <DataGate
          loaded={conflicts}
          missing={<Missing file={RESULT_FILES.conflicts} what="It comes from replaying conflicted merges through the entity merge." />}
        >
          {(data) => <Conflicts data={data} />}
        </DataGate>
      </section>
    </div>
  );
}
