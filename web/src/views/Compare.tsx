/**
 * Compare: the same tasks run twice, once on plain Git and once with Dibs,
 * played on one clock with running totals for each.
 */

import { type ReactNode, useMemo } from 'react';

import { ChartLegend, SeatingChart } from '../chart/SeatingChart';
import { Empty } from '../components/Empty';
import { ProvenanceLine, Stamp } from '../components/Provenance';
import { Transport } from '../components/Transport';
import { type LoadedRun, useRun, useRunIndex } from '../data/load';
import type { RunPair } from '../data/schema';
import { formatClock, formatCount, formatUsd } from '../format';
import { prefersReducedMotion, useClock } from '../playback/useClock';
import { effectClock, timelineMarks, useReplayState } from '../playback/useReplay';
import { useQueryParam } from '../router';
import { describe } from '../state/describe';
import type { ViewState } from '../state/reducer';
import { type ArmTotals, armTotals } from '../state/selectors';
import './compare.css';

/** The newest event that has a plain-language line. */
function lastLine(state: ViewState): string | null {
  for (let i = state.recent.length - 1; i >= 0; i -= 1) {
    const event = state.recent[i];
    const line = event ? describe(event) : null;
    if (line) return line.text;
  }
  return null;
}

interface ArmProps {
  title: string;
  about: string;
  run: LoadedRun;
  state: ViewState;
  timeMs: number;
  speed: number;
}

function Arm({ title, about, run, state, timeMs, speed }: ArmProps) {
  const { now, effectMs } = effectClock(run.timeline, Math.min(timeMs, run.timeline.durationMs), speed);
  const done = timeMs >= run.timeline.durationMs;
  const paint = run.meta.arm === 'plain' ? 'editors' : 'holders';
  return (
    <section className="arm" aria-label={title}>
      <header className="arm__head">
        <h2 className="display arm__title">{title}</h2>
        <p className="arm__about">{about}</p>
      </header>
      <div className="arm__chart">
        <SeatingChart state={state} now={now} effectMs={effectMs} compact paint={paint} />
      </div>
      <ChartLegend paint={paint} />
      <p className="arm__line" role="status" aria-live="off">
        <b className="num">{done ? `Finished at ${formatClock(run.timeline.durationMs)}.` : 'Running.'}</b> {lastLine(state)}
      </p>
    </section>
  );
}

interface Row {
  label: string;
  note?: string;
  plain: string;
  dibs: string;
  /** Which side to print in the warning color. */
  bad?: { plain: boolean; dibs: boolean };
}

function rows(plain: ArmTotals, dibs: ArmTotals): Row[] {
  return [
    { label: 'Changes on the trunk', plain: formatCount(plain.landed), dibs: formatCount(dibs.landed) },
    {
      label: 'Merge conflicts',
      plain: formatCount(plain.conflicts),
      dibs: formatCount(dibs.conflicts),
      bad: { plain: plain.conflicts > 0, dibs: dibs.conflicts > 0 },
    },
    {
      label: 'Landings sent back',
      note: 'Plain Git has no gate, so nothing is checked before it merges.',
      plain: 'no gate',
      dibs: formatCount(dibs.rejectedLandings),
    },
    { label: 'Tokens spent', plain: formatCount(plain.spend.tokens), dibs: formatCount(dibs.spend.tokens) },
    { label: 'Dollars spent', plain: formatUsd(plain.spend.microUsd), dibs: formatUsd(dibs.spend.microUsd) },
    {
      label: 'Dollars wasted',
      note: 'Spent on work that never reached the trunk.',
      plain: formatUsd(plain.spend.wastedMicroUsd),
      dibs: formatUsd(dibs.spend.wastedMicroUsd),
    },
    {
      label: 'Trunk',
      plain: plain.trunkGreen ? 'green' : 'broken',
      dibs: dibs.trunkGreen ? 'green' : 'broken',
      bad: { plain: !plain.trunkGreen, dibs: !dibs.trunkGreen },
    },
  ];
}

function Scoreboard({ plain, dibs }: { plain: ViewState; dibs: ViewState }) {
  const list = rows(armTotals(plain), armTotals(dibs));
  return (
    <table className="score">
      <caption className="sr-only">Running totals for each arm</caption>
      <thead>
        <tr>
          <td />
          <th scope="col">Plain Git</th>
          <th scope="col">With Dibs</th>
        </tr>
      </thead>
      <tbody>
        {list.map((row) => (
          <tr key={row.label}>
            <th scope="row">
              {row.label}
              {row.note && <span>{row.note}</span>}
            </th>
            <td className={`num${row.bad?.plain ? ' is-bad' : ''}`}>{row.plain}</td>
            <td className={`num${row.bad?.dibs ? ' is-bad' : ''}`}>{row.dibs}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Race({ pair, plain, dibs, startAt, picker }: { pair: RunPair; plain: LoadedRun; dibs: LoadedRun; startAt: number | null; picker: ReactNode }) {
  const durationMs = Math.max(plain.timeline.durationMs, dibs.timeline.durationMs);
  const clock = useClock({ durationMs, autoplay: startAt === null && !prefersReducedMotion(), speed: 8, startAt: Math.min(startAt ?? 0, durationMs) });
  const plainState = useReplayState(plain.timeline, clock.timeMs);
  const dibsState = useReplayState(dibs.timeline, clock.timeMs);
  const marks = useMemo(
    () => [...timelineMarks(plain.timeline, durationMs), ...timelineMarks(dibs.timeline, durationMs)].filter((mark) => mark.kind !== 'denied'),
    [plain.timeline, dibs.timeline, durationMs],
  );
  const synthetic = plain.meta.provenance.kind === 'synthetic' || dibs.meta.provenance.kind === 'synthetic';
  return (
    <>
      <div className="runbar compare__bar">
        {picker}
        <Stamp kind={synthetic ? 'synthetic' : 'recorded'} />
        <Transport clock={clock} marks={marks} />
      </div>
      <div className="compare__arms">
        <Arm
          title="Plain Git"
          about="Each agent works on a branch and meets the others at merge time."
          run={plain}
          state={plainState}
          timeMs={clock.timeMs}
          speed={clock.speed}
        />
        <Arm
          title="With Dibs"
          about="Each agent calls dibs on functions before it edits, and lands through the gate."
          run={dibs}
          state={dibsState}
          timeMs={clock.timeMs}
          speed={clock.speed}
        />
      </div>
      <section className="compare__score" aria-labelledby="score-title">
        <div className="compare__score-head">
          <h2 className="section-title" id="score-title">
            Running totals at {formatClock(clock.timeMs)}
          </h2>
          {synthetic && <Stamp kind="synthetic" flat />}
        </div>
        <Scoreboard plain={plainState} dibs={dibsState} />
      </section>
      <footer className="compare__about">
        <p>
          <strong>{pair.title}.</strong> {dibs.meta.task}
        </p>
        <ProvenanceLine provenance={dibs.meta.provenance} />
      </footer>
    </>
  );
}

export function Compare() {
  const index = useRunIndex();
  const [pairParam, setPairParam] = useQueryParam('pair');
  const [timeParam] = useQueryParam('t');
  const pairs = index.status === 'ok' ? index.data.pairs : [];
  const pair = pairs.find((candidate) => candidate.id === pairParam) ?? pairs[0];
  const plain = useRun(pair?.plain ?? null);
  const dibs = useRun(pair?.dibs ?? null);
  const seconds = timeParam === null ? Number.NaN : Number(timeParam);
  const loading = index.status === 'loading' || (pair !== undefined && (plain.status === 'loading' || dibs.status === 'loading'));

  const picker =
    pairs.length > 1 ? (
      <>
        <label className="sr-only" htmlFor="pair-picker">
          Pair of runs
        </label>
        <select id="pair-picker" className="select" value={pair?.id ?? ''} onChange={(event) => setPairParam(event.target.value)}>
          {pairs.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.title}
            </option>
          ))}
        </select>
      </>
    ) : null;

  return (
    <div className="page page--padded compare">
      <header className="page__head">
        <h1 className="display page__title">Same tasks, two ways</h1>
        <p className="page__lede">The same agents and the same task list, run once on plain Git and once with Dibs, on one clock.</p>
      </header>
      {loading ? (
        <div aria-busy="true" style={{ minHeight: '20rem' }} />
      ) : pair && plain.status === 'ok' && dibs.status === 'ok' ? (
        <Race
          key={pair.id}
          pair={pair}
          plain={plain.data}
          dibs={dibs.data}
          startAt={Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : null}
          picker={picker}
        />
      ) : (
        <Empty title="There is no pair of runs to compare yet.">
          <p>
            A comparison needs two recorded runs of the same tasks, listed as a pair in <code>public/data/runs/index.json</code>.{' '}
            <code>pnpm simulate</code> writes a simulated pair.
          </p>
        </Empty>
      )}
    </div>
  );
}
