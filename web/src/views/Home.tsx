/**
 * The home page: what Dibs is, in one screen, with the seating chart running
 * next to the words.
 */

import { SeatingChart } from '../chart/SeatingChart';
import { Stamp } from '../components/Provenance';
import { Wordmark } from '../components/Wordmark';
import { useMedia } from '../components/useMedia';
import { type LoadedRun, useResult, useRun, useRunIndex } from '../data/load';
import type { KeyResult, SummaryResult } from '../data/schema';
import { formatCount, formatPercent, formatUsd } from '../format';
import { prefersReducedMotion, useClock } from '../playback/useClock';
import { effectClock, useReplayState } from '../playback/useReplay';
import { Link } from '../router';
import { PROTOCOL_URL, REPO_URL } from '../site';
import { describe } from '../state/describe';
import type { ViewState } from '../state/reducer';
import './home.css';

const GUARANTEES = [
  {
    title: 'Agents see each other live, down to the function.',
    body: 'Before editing, an agent calls dibs on the functions it will change. Everyone can see who holds what.',
    to: '/chart',
    link: 'Open the seating chart',
  },
  {
    title: 'Nothing lands until it passes a check.',
    body: "Work reaches the trunk only through a gate that merges it onto the current trunk and runs the project's check on the result.",
    to: '/compare',
    link: 'See it against plain Git',
  },
  {
    title: 'Every change carries a receipt.',
    body: 'Each landing produces a signed, hash-chained record of what changed, which check passed, and what it cost.',
    to: '/receipts',
    link: 'Check the receipts yourself',
  },
];

function lastLine(state: ViewState): string {
  for (let i = state.recent.length - 1; i >= 0; i -= 1) {
    const event = state.recent[i];
    const line = event ? describe(event) : null;
    if (line && line.tone !== 'edit') return line.text;
  }
  return 'The run is about to start.';
}

/** The small seating chart on the home page: a recorded run, played on a loop. */
function HomeChart({ run }: { run: LoadedRun }) {
  const still = prefersReducedMotion();
  const wide = useMedia('(min-width: 62rem)');
  // The first frame is the first impression, so the loop opens a fifth of the way in, with
  // agents already seated. With motion turned off it stands still on a busy moment instead.
  const clock = useClock({ durationMs: run.timeline.durationMs, autoplay: !still, loop: true, speed: 6, startAt: run.timeline.durationMs * (still ? 0.35 : 0.2) });
  const state = useReplayState(run.timeline, clock.timeMs);
  const { now, effectMs } = effectClock(run.timeline, clock.timeMs, clock.speed);
  const held = Object.keys(state.holders).length;
  return (
    <figure className="home__live">
      <div className="home__chart">
        <SeatingChart state={state} now={now} effectMs={effectMs} compact fill={wide} />
      </div>
      <figcaption className="home__caption">
        <Stamp kind={run.meta.provenance.kind} flat />
        <p>
          <span className="home__now">{lastLine(state)}</span>
          <span className="num">
            {held} of {Object.keys(state.entities).length} functions held, {state.counts.landed} landed, {state.receipts.length} receipts.
          </span>
        </p>
        <Link to={`/chart?run=${encodeURIComponent(run.meta.id)}`} className="home__open">
          Open the full chart
        </Link>
      </figcaption>
    </figure>
  );
}

function printValue(item: KeyResult): string {
  if (item.unit === 'percent') return formatPercent(item.value);
  if (item.unit === 'times') return `${item.value >= 10 ? item.value.toFixed(0) : item.value.toFixed(1).replace(/\.0$/, '')}x`;
  if (item.unit === 'usd') return formatUsd(item.value * 1_000_000);
  return formatCount(item.value);
}

/** Headline numbers. Only drawn when the summary file exists, and only for the numbers it holds. */
function KeyResults({ summary }: { summary: SummaryResult }) {
  const items = summary.items.filter((item) => Number.isFinite(item.value));
  if (items.length === 0) return null;
  return (
    <section className="home__results" aria-labelledby="results-title">
      <header>
        <h2 className="section-title" id="results-title">
          What the measurements say
        </h2>
        <Stamp kind={summary.provenance.kind} flat />
      </header>
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            <b className="num">{printValue(item)}</b>
            <span>{item.label}</span>
            {item.detail && <small>{item.detail}</small>}
            {item.href && <Link to={item.href}>How this was measured</Link>}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function Home() {
  const index = useRunIndex();
  const runs = index.status === 'ok' ? index.data.runs : [];
  const featured = runs.find((run) => run.arm === 'dibs') ?? null;
  const run = useRun(featured?.id ?? null);
  const summary = useResult<SummaryResult>('summary');

  return (
    <div className="page home">
      <section className={`home__hero${run.status === 'ok' ? '' : ' home__hero--alone'}`}>
        <div className="home__words">
          <h1 className="home__brand">
            <Wordmark className="home__mark" />
            <span>Version control for teams of AI agents.</span>
          </h1>
          <p className="display home__line">Git has no concept of dibs.</p>
          <p className="home__lede">
            Git was built for people who talk to each other. Agents do not talk. They work in parallel, blind, and find out about each other at
            merge time, after the tokens are spent. Dibs moves that discovery to the start of the work.
          </p>
          <p className="home__actions">
            <Link to="/chart" className="button button--solid">
              Watch agents work
            </Link>
            <a className="button" href={PROTOCOL_URL}>
              Read the protocol
            </a>
            <a className="button" href={REPO_URL}>
              Source
            </a>
          </p>
        </div>
        {run.status === 'ok' && <HomeChart run={run.data} />}
      </section>

      <section className="home__guarantees" aria-labelledby="guarantees-title">
        <h2 className="sr-only" id="guarantees-title">
          Three guarantees
        </h2>
        <ul>
          {GUARANTEES.map((item) => (
            <li key={item.title}>
              <h3 className="display">{item.title}</h3>
              <p>{item.body}</p>
              <Link to={item.to}>{item.link}</Link>
            </li>
          ))}
        </ul>
      </section>

      {summary.status === 'ok' && <KeyResults summary={summary.data} />}

      <footer className="home__foot">
        <p>
          Dibs is open source under the MIT license. Built by Karthik Subramanian.
        </p>
        <p>
          <a href={REPO_URL}>Source on GitHub</a>
          <a href={PROTOCOL_URL}>The protocol</a>
          <Link to="/results">Results</Link>
          <Link to="/model">The scaling model</Link>
        </p>
      </footer>
    </div>
  );
}
