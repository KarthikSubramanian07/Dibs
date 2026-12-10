/**
 * The map view: the map, the gate, the agents, the ticker and the
 * receipt printer, for a live coordinator or a recorded run.
 */

import { type ReactNode, useEffect, useMemo, useState } from 'react';

import { Agents } from '../chart/Agents';
import { Meters } from '../chart/Meters';
import { TryIt } from '../chart/TryIt';
import { Pass } from '../chart/Pass';
import { Printer } from '../chart/Printer';
import { ChartLegend, SeatingChart } from '../chart/SeatingChart';
import { Ticker } from '../chart/Ticker';
import '../chart/panels.css';
import { Empty } from '../components/Empty';
import { ProvenanceLine, Stamp } from '../components/Provenance';
import { Transport } from '../components/Transport';
import { useMedia } from '../components/useMedia';
import { type LoadedRun, useRun, useRunIndex } from '../data/load';
import type { RunSummary } from '../data/schema';
import { prefersReducedMotion, useClock } from '../playback/useClock';
import { type Live, useCoordinatorPresent, useLive } from '../playback/useLive';
import { EFFECT_REAL_MS, effectClock, timelineMarks, useReplayState } from '../playback/useReplay';
import { usePresentMode } from '../present/flag';
import { PresentMap } from '../present/PresentMap';
import { useQueryParam } from '../router';
import type { ViewState } from '../state/reducer';
import './chartview.css';

const LIVE = 'live';

interface BoardProps {
  state: ViewState;
  now: number;
  effectMs: number;
  simulated: boolean;
  ledgerHref: string;
  /** Offer the visitor a seat at a live Simon. */
  tryIt?: boolean;
}

function Board({ state, now, effectMs, simulated, ledgerHref, tryIt = false }: BoardProps) {
  const wide = useMedia('(min-width: 64rem)');
  const paint = state.run?.arm === 'plain' ? 'editors' : 'holders';
  return (
    <div className="board">
      <div className="board__main">
        <div className="board__chart">
          <SeatingChart state={state} now={now} effectMs={effectMs} fill={wide} paint={paint} />
        </div>
        <ChartLegend paint={paint} />
        <Ticker state={state} limit={wide ? 6 : 8} />
      </div>
      <aside className="board__side" aria-label="Spend, blocked time, the gate, the agents and the receipts">
        {tryIt && <TryIt state={state} />}
        <Meters state={state} now={now} />
        <Pass state={state} />
        <Agents state={state} />
        <Printer state={state} simulated={simulated} ledgerHref={ledgerHref} />
      </aside>
    </div>
  );
}

interface RunPickerProps {
  runs: RunSummary[];
  value: string;
  liveOffered: boolean;
  onChange: (id: string) => void;
}

function RunPicker({ runs, value, liveOffered, onChange }: RunPickerProps) {
  return (
    <>
      <label className="sr-only" htmlFor="run-picker">
        Run
      </label>
      <select id="run-picker" className="select" value={value} onChange={(event) => onChange(event.target.value)}>
        {liveOffered && <option value={LIVE}>Live</option>}
        {runs.map((run) => (
          <option key={run.id} value={run.id}>
            {run.title}
          </option>
        ))}
      </select>
    </>
  );
}

function Replay({ run, picker, startAt }: { run: LoadedRun; picker: ReactNode; startAt: number | null }) {
  const { timeline, meta } = run;
  const clock = useClock({
    durationMs: timeline.durationMs,
    // A link to a moment opens on that moment, standing still.
    autoplay: startAt === null && !prefersReducedMotion(),
    speed: 8,
    startAt: startAt ?? 0,
  });
  const state = useReplayState(timeline, clock.timeMs);
  const { now, effectMs } = effectClock(timeline, clock.timeMs, clock.speed);
  const marks = useMemo(() => timelineMarks(timeline), [timeline]);
  const simulated = meta.provenance.kind === 'synthetic';
  return (
    <div className="chartview">
      <div className="runbar">
        <h1 className="sr-only">The map: {meta.title}</h1>
        {picker}
        <Stamp kind={meta.provenance.kind} />
        <Transport clock={clock} marks={marks} />
      </div>
      <Board state={state} now={now} effectMs={effectMs} simulated={simulated} ledgerHref={`/receipts?run=${encodeURIComponent(meta.id)}`} />
      <footer className="chartview__about">
        <p>
          <strong>{meta.repo}.</strong> {meta.task}
        </p>
        <ProvenanceLine provenance={meta.provenance} />
      </footer>
    </div>
  );
}

/**
 * The time a live board is read at: the newest event, or the wall clock when
 * that is later, so blocked time keeps counting between events. The wall
 * clock is only trusted within a minute of the newest event, in case this
 * computer's clock is off.
 */
function liveNow(clock: number): number {
  const wall = Date.now();
  return wall > clock && wall - clock < 60_000 ? wall : clock;
}

const LIVE_WORDS: Record<Live['status'], string> = {
  checking: 'Looking for a coordinator',
  absent: 'No coordinator',
  connecting: 'Connecting',
  live: 'Live',
  lost: 'Connection lost. Trying again.',
};

function LiveBoard({ live, picker }: { live: Live; picker: ReactNode }) {
  // Redraw once a second so the blocked-time meter keeps counting between events.
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);
  if (!live.state) return <div className="page" aria-busy="true" />;
  return (
    <div className="chartview">
      <div className="runbar">
        <h1 className="sr-only">The map, live</h1>
        {picker}
        <p className={`runbar__live runbar__live--${live.status}`} role="status">
          <i aria-hidden="true" />
          {LIVE_WORDS[live.status]}
        </p>
        <p className="runbar__note">Showing the coordinator at this address as it works.</p>
      </div>
      {/* A live board has no playhead. Effects fade against the time of the newest event. */}
      <Board state={live.state} now={liveNow(live.state.clock)} effectMs={EFFECT_REAL_MS * 1.5} simulated={false} ledgerHref="/receipts?run=live" tryIt />
    </div>
  );
}

export function ChartView() {
  return usePresentMode() ? <PresentMap /> : <MapView />;
}

function MapView() {
  const [runParam, setRunParam] = useQueryParam('run');
  const [timeParam] = useQueryParam('t');
  const index = useRunIndex();
  const coordinator = useCoordinatorPresent();
  const wantsLive = runParam === LIVE || runParam === null;
  const live = useLive(wantsLive && coordinator === true);

  const runs = index.status === 'ok' ? index.data.runs : [];
  const fallback = runs.find((run) => run.arm === 'dibs') ?? runs[0];
  const showLive = wantsLive && coordinator === true;
  const recordedId = showLive ? null : runParam !== null && runParam !== LIVE ? runParam : (fallback?.id ?? null);
  const run = useRun(recordedId);

  const picker = (
    <RunPicker runs={runs} value={showLive ? LIVE : (recordedId ?? '')} liveOffered={coordinator === true} onChange={(id) => setRunParam(id)} />
  );

  if (coordinator === null && wantsLive) return <div className="page" aria-busy="true" />;
  if (showLive) return <LiveBoard live={live} picker={picker} />;
  if (index.status === 'loading' || run.status === 'loading') return <div className="page" aria-busy="true" />;

  if (run.status === 'ok') {
    const seconds = timeParam === null ? Number.NaN : Number(timeParam);
    const startAt = Number.isFinite(seconds) ? Math.max(0, Math.min(seconds * 1000, run.data.timeline.durationMs)) : null;
    return <Replay key={run.data.meta.id} run={run.data} picker={picker} startAt={startAt} />;
  }

  return (
    <div className="page page--padded">
      <div className="page__head">
        <h1 className="display page__title">The map</h1>
      </div>
      {runs.length > 0 && <div className="runbar runbar--loose">{picker}</div>}
      <Empty title={run.status === 'error' ? 'This run could not be read.' : recordedId ? `There is no run called "${recordedId}".` : 'There is nothing to show yet.'}>
        {run.status === 'error' ? (
          <p>{run.message}</p>
        ) : (
          <p>
            No coordinator is answering at this address, and no recorded run was found. Start <code>simon</code> and open this page from it, or
            write a run with <code>pnpm simulate</code>.
          </p>
        )}
      </Empty>
    </div>
  );
}
