/**
 * The scaling model: speedup against number of agents, with sliders for the
 * two things that hold a team back. The curve is a formula, so it is always
 * there. Published measurements are data: they are drawn when the file that
 * holds them exists, and their absence is stated when it does not. When the
 * model's fits (results/model/fits.json) exist, any of the published curves
 * can be drawn as points, with the sliders set to that curve's fit.
 */

import { useId, useMemo, useState } from 'react';

import { Empty } from '../components/Empty';
import { ProvenanceLine, Stamp } from '../components/Provenance';
import { MEASURED, useMeasured, useMeasuredIndex, useResult } from '../data/load';
import { type ModelData, RESULT_FILES, type ScalingFit } from '../data/schema';
import { type FrontierCurve, type FrontierFits, isFits, overOneAgent } from '../model/frontier';
import { type Usl, bestWholeTeam, curve, peakAgents, speedup } from '../model/usl';
import { HeldOut } from './HeldOut';
import { type ChartDot, type ChartSeries, LineChart } from '../viz/LineChart';
import './model.css';
import './measured.css';

const FITS_PATH = 'model/fits.json';

function useFits(): FrontierFits | null {
  const index = useMeasuredIndex();
  const listed = index.status === 'ok' && index.data.files.some((file) => file.path === FITS_PATH);
  const loaded = useMeasured<unknown>(listed ? FITS_PATH : null);
  return loaded.status === 'ok' && isFits(loaded.data) ? loaded.data : null;
}

function percent(value: number, digits: number): string {
  return `${(value * 100).toFixed(digits)}%`;
}

/** A fitted parameter with its verdict when the fit could only bound it. */
function bound(fit: FrontierCurve['laws']['usl'], key: 'sigma' | 'kappa', digits: number): string {
  if (!fit) return '';
  const interval = fit.intervals?.[key];
  const value = percent(fit[key], digits);
  if (!interval || interval.verdict === 'identified') return value;
  return `${value} (${interval.verdict}, ${percent(interval.lo, digits)} to ${percent(interval.hi, digits)})`;
}

const LIMIT = 64;
const DOT_COLORS = ['var(--series-1)', 'var(--series-2)', 'var(--ink-2)'];

function times(value: number): string {
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, '')}x`;
}

interface SliderProps {
  label: string;
  hint: string;
  value: number;
  max: number;
  step: number;
  format: (value: number) => string;
  onChange: (value: number) => void;
}

function Slider({ label, hint, value, max, step, format, onChange }: SliderProps) {
  const id = useId();
  return (
    <div className="slider">
      <label htmlFor={id}>
        <span>{label}</span>
        <output htmlFor={id} className="num">
          {format(value)}
        </output>
      </label>
      <input id={id} type="range" min={0} max={max} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} aria-describedby={`${id}-hint`} />
      <p id={`${id}-hint`}>{hint}</p>
    </div>
  );
}

export function Model() {
  const loaded = useResult<ModelData>('model');
  const [params, setParams] = useState<Usl>({ sigma: 0.08, kappa: 0.004 });
  const data = loaded.status === 'ok' ? loaded.data : null;
  const fits = useFits();
  const [picked, setPicked] = useState('');
  const published = fits?.curves.find((item) => item.curve === picked) ?? null;
  const tasks = fits ? [...new Set(fits.curves.map((item) => item.task))] : [];

  const series = useMemo<ChartSeries[]>(() => {
    const ideal = Array.from({ length: LIMIT }, (_, index) => ({ x: index + 1, y: index + 1 }));
    return [
      { id: 'ideal', label: 'No interference', color: 'var(--ink-3)', dash: '4 4', reference: true, points: ideal },
      { id: 'model', label: 'This team', color: 'var(--series-0)', points: curve(params, LIMIT) },
    ];
  }, [params]);

  const dots = useMemo<ChartDot[]>(() => {
    const own = published
      ? (overOneAgent(published) ?? []).map((point) => ({ x: point.agents, y: point.speedup, label: `${published.task}, ${published.model}`, color: 'var(--series-1)' }))
      : [];
    if (!data) return own;
    const names = [...new Set(data.points.map((point) => point.series))];
    return own.concat(data.points
      .filter((point) => point.agents <= LIMIT)
      .map((point) => ({
        x: point.agents,
        y: point.speedup,
        label: point.series,
        color: DOT_COLORS[names.indexOf(point.series) % DOT_COLORS.length] ?? 'var(--ink-2)',
      })));
  }, [data, published]);

  const best = bestWholeTeam(params, LIMIT);
  const peak = peakAgents(params);
  const yMax = Math.max(8, Math.ceil(Math.max(best.speedup, ...dots.map((dot) => dot.y)) * 1.25));
  const visible = series.map((item) => (item.reference ? { ...item, points: item.points.filter((point) => point.y <= yMax) } : item));
  const apply = (fit: ScalingFit) => setParams({ sigma: fit.sigma, kappa: fit.kappa });
  const pick = (id: string) => {
    setPicked(id);
    const fit = fits?.curves.find((item) => item.curve === id)?.laws.usl;
    if (fit) setParams({ sigma: fit.sigma, kappa: fit.kappa });
  };

  return (
    <div className="page page--padded">
      <header className="page__head">
        <h1 className="display page__title">More agents, less speedup</h1>
        <p className="page__lede">
          A team of agents is held back by two things: work that has to wait its turn, and work spent staying consistent with each other. Move
          the sliders and watch the curve.
        </p>
      </header>

      <div className="model">
        <div className="model__controls">
          <Slider
            label="Contention"
            hint="The share of the work that happens one at a time: waiting for the gate, waiting for a function someone else holds."
            value={params.sigma}
            max={1}
            step={0.005}
            format={(value) => `${(value * 100).toFixed(1).replace(/\.0$/, '')}%`}
            onChange={(sigma) => setParams((current) => ({ ...current, sigma }))}
          />
          <Slider
            label="Coupling"
            hint="What each pair of agents pays to stay consistent: resolving a conflict, redoing work after someone else lands. It grows with the square of the team."
            value={params.kappa}
            max={0.05}
            step={0.0002}
            format={(value) => `${(value * 100).toFixed(2)}%`}
            onChange={(kappa) => setParams((current) => ({ ...current, kappa }))}
          />
          <dl className="model__readout">
            <div>
              <dt>Best team size</dt>
              <dd className="num">{Number.isFinite(peak) && peak <= LIMIT ? `${best.agents} agents` : `more than ${LIMIT} agents`}</dd>
            </div>
            <div>
              <dt>Speedup there</dt>
              <dd className="num">{times(best.speedup)}</dd>
            </div>
            <div>
              <dt>Speedup with 8 agents</dt>
              <dd className="num">{times(speedup(8, params))}</dd>
            </div>
            <div>
              <dt>Speedup with 32 agents</dt>
              <dd className="num">{times(speedup(32, params))}</dd>
            </div>
          </dl>
          {fits && (
            <div className="model__curve">
              <label className="model__pick">
                <span>Draw a published curve</span>
                <select className="select" value={picked} onChange={(event) => pick(event.target.value)}>
                  <option value="">None</option>
                  {tasks.map((task) => (
                    <optgroup key={task} label={task}>
                      {fits.curves
                        .filter((item) => item.task === task)
                        .map((item) => (
                          <option key={item.curve} value={item.curve}>
                            {item.task}, {item.model}
                          </option>
                        ))}
                    </optgroup>
                  ))}
                </select>
              </label>
              {published?.laws.usl && (
                <p className="model__fitnote">
                  Sliders set to this curve's fit. Contention {bound(published.laws.usl, 'sigma', 1)}, coupling {bound(published.laws.usl, 'kappa', 2)}.
                  The dots are its published speedups divided by its one-agent speedup.
                </p>
              )}
            </div>
          )}
          {data?.fits && data.fits.length > 0 && (
            <div className="model__fits">
              <p>Set the sliders to a published fit:</p>
              {data.fits.map((fit) => (
                <button key={fit.label} type="button" className="button" onClick={() => apply(fit)} title={fit.note}>
                  {fit.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="model__chart">
          <LineChart
            series={visible}
            dots={dots}
            label={`Speedup against number of agents with contention ${params.sigma} and coupling ${params.kappa}.`}
            xLabel="Agents"
            yLabel="Speedup over one agent"
            formatY={times}
            xDomain={[1, LIMIT]}
            yDomain={[0, yMax]}
            xTicks={[1, 8, 16, 24, 32, 40, 48, 56, 64]}
            height={380}
            {...(Number.isFinite(peak) && peak <= LIMIT ? { marker: { x: peak, label: `peak at ${peak.toFixed(1)}` } } : {})}
          />
          <p className="model__formula">
            <span className="mono">speedup(N) = N / (1 + contention × (N − 1) + coupling × N × (N − 1))</span>
            This is the Universal Scalability Law. With coupling at zero the curve flattens toward a ceiling of 1 / contention. With any coupling
            at all it peaks and then falls.
          </p>
        </div>
      </div>

      <section className="model__published" aria-labelledby="published-title">
        <h2 className="section-title" id="published-title">
          Published measurements
        </h2>
        {loaded.status === 'loading' ? (
          <div aria-busy="true" style={{ minHeight: '4rem' }} />
        ) : !data && fits ? (
          <FrontierSection fits={fits} />
        ) : data ? (
          <>
            <p className="data-caption">
              <Stamp kind={data.provenance.kind} flat />
              <span>
                {data.points.length} {data.points.length === 1 ? 'point' : 'points'} drawn on the chart above.
              </span>
            </p>
            <div className="viz__scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Source</th>
                    <th scope="col">Agents</th>
                    <th scope="col">Speedup</th>
                  </tr>
                </thead>
                <tbody>
                  {data.points.map((point, index) => (
                    <tr key={index}>
                      <th scope="row">{point.url ? <a href={point.url}>{point.source}</a> : point.source}</th>
                      <td>{point.agents}</td>
                      <td>{times(point.speedup)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data.method?.map((note) => (
              <p key={note} className="model__note">
                {note}
              </p>
            ))}
            <ProvenanceLine provenance={data.provenance} />
          </>
        ) : (
          <Empty title={loaded.status === 'error' ? 'The published points could not be read.' : 'No published points have been added yet.'}>
            <p>
              {loaded.status === 'error' ? `${loaded.message}. ` : ''}The curve above is the formula alone. Measured points appear on it when{' '}
              <code>public/data/results/{RESULT_FILES.model}</code> exists.
            </p>
          </Empty>
        )}
      </section>
    </div>
  );
}

function FrontierSection({ fits }: { fits: FrontierFits }) {
  const source = fits.provenance?.data?.source;
  const tasks = new Set(fits.curves.map((item) => item.task)).size;
  const models = new Set(fits.curves.map((item) => item.model)).size;
  const scores = fits.held_out?.summary;
  return (
    <div className="model__frontier">
      <p className="model__note">
        {fits.curves.length} curves, {tasks} {tasks === 1 ? 'task' : 'tasks'} by {models} {models === 1 ? 'model' : 'models'}, published in{' '}
        {source?.url ? <a href={source.url}>{source.title ?? 'the source'}</a> : (source?.title ?? 'the source')}
        {source?.publisher ? ` (${source.publisher}${source.published ? `, ${source.published}` : ''})` : ''}. {source?.quantity} Pick one in
        the list under the sliders to draw it. These are someone else's measurements; the fits are this project's.
      </p>
      {scores && <HeldOut scores={scores} target={fits.held_out?.target ?? 32} train={fits.held_out?.train_sizes ?? [1, 8, 16]} />}
      <p className="model__note">
        {fits.provenance?.command && (
          <>
            Regenerate with <code>{fits.provenance.command}</code>
            {fits.provenance.working_directory && (
              <>
                {' '}
                in <code>{fits.provenance.working_directory}</code>
              </>
            )}
            .{' '}
          </>
        )}
        <a href={`${MEASURED}/${FITS_PATH}`}>
          <code>results/{FITS_PATH}</code>
        </a>
      </p>
    </div>
  );
}
