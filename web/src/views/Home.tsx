/**
 * The home page. One idea, then the evidence: teams of agents stall on
 * coordination, Dibs is a protocol for it, here it is running, here are the
 * published numbers that motivate it, how it works, and what has been
 * measured so far, with every unmeasured slot saying so.
 */

import { useEffect, useState } from 'react';

import { Wordmark } from '../components/Wordmark';
import { type LoadedRun, fetchJson, MEASURED, useMeasured, useMeasuredIndex, useRun } from '../data/load';
import type { MeasuredFile } from '../data/schema';
import { formatCount } from '../format';
import { prefersReducedMotion, useClock } from '../playback/useClock';
import { useCoordinatorPresent, useLive } from '../playback/useLive';
import { EFFECT_REAL_MS, effectClock, useReplayState } from '../playback/useReplay';
import { Link } from '../router';
import { ARCHITECTURE_URL, LIVE_SITE_URL, MODEL_DOC_URL, PROTOCOL_URL, REPO_URL } from '../site';
import { type CapacityRow, type Headcount, allCapacityRows, benchHeadline, headcount, heldOutHeadline, tlaHeadline } from './landing/data';
import { Mechanism } from './landing/Mechanism';
import './home.css';

/** The recorded house run the hero replays when no coordinator answers. */
const HOUSE_RUN = 'house';
/** Replay speed of the hero: the 105 second recording loops in about 42 seconds. */
const HERO_SPEED = 2.5;
/** With motion turned off, the hero stands still here: a refused claim, two holders and three receipts. */
const STILL_AT_MS = 22_400;

function PlayToggle({ playing, onToggle }: { playing: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="hero__play" onClick={onToggle} aria-label={playing ? 'Pause the animation' : 'Play the animation'}>
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        {playing ? <path d="M2 1h2v8H2zM6 1h2v8H6z" fill="currentColor" /> : <path d="M2 1l7 4-7 4z" fill="currentColor" />}
      </svg>
      {playing ? 'Pause' : 'Play'}
    </button>
  );
}

function RecordedStage({ run }: { run: LoadedRun }) {
  const still = prefersReducedMotion();
  const clock = useClock({ durationMs: run.timeline.durationMs, autoplay: !still, loop: true, speed: HERO_SPEED, startAt: still ? STILL_AT_MS : 0 });
  const state = useReplayState(run.timeline, clock.timeMs);
  const { now, effectMs } = effectClock(run.timeline, clock.timeMs, clock.speed);
  return (
    <figure className="hero__stage">
      <Mechanism state={state} now={now} effectMs={effectMs} />
      <figcaption className="hero__caption">
        <span className="hero__source">
          <i className="hero__dot" aria-hidden="true" />
          Recorded from Simon, the coordinator, in its house sandbox on {run.meta.provenance.date}. The gate and the receipts are real. The {run.meta.agents}{' '}
          agents are scripted bots, not models.
        </span>
        <PlayToggle playing={clock.playing} onToggle={clock.toggle} />
      </figcaption>
    </figure>
  );
}

function liveNow(clock: number): number {
  const wall = Date.now();
  return wall > clock && wall - clock < 60_000 ? wall : clock;
}

/** The hero follows Simon when one answers here, and replays the recording otherwise. */
function HeroStage() {
  const present = useCoordinatorPresent();
  const live = useLive(present === true);
  const run = useRun(present === false || live.status === 'absent' ? HOUSE_RUN : null);
  if (present === true && live.state && (live.status === 'live' || live.status === 'connecting')) {
    return (
      <figure className="hero__stage">
        <Mechanism state={live.state} now={liveNow(live.state.clock)} effectMs={EFFECT_REAL_MS * 1.5} />
        <figcaption className="hero__caption">
          <span className="hero__source">
            <i className="hero__dot hero__dot--live" aria-hidden="true" />
            Live from Simon, the coordinator, running the house sandbox. The house bots are scripts; anyone else on the map is a visitor.
          </span>
        </figcaption>
      </figure>
    );
  }
  if (run.status === 'ok') return <RecordedStage run={run.data} />;
  return <div className="hero__stage hero__stage--empty" aria-busy={run.status === 'loading'} />;
}

function TryLink({ className }: { className: string }) {
  const present = useCoordinatorPresent();
  if (present === true) {
    return (
      <Link to="/map?run=live" className={className}>
        Join the map as an agent
      </Link>
    );
  }
  return (
    <a href={`${LIVE_SITE_URL}/map?run=live`} className={className}>
      Join the live map as an agent
    </a>
  );
}

function Hero() {
  return (
    <section className="hero" aria-labelledby="hero-title">
      <div className="wrap hero__words">
        <p className="label hero__kicker">Version control for teams of AI agents</p>
        <h1 className="hero__title" id="hero-title">
          It is not the model.
          <br />
          <span>It is the protocol.</span>
        </h1>
        <p className="hero__lede">
          Teams of AI agents stall on coordination, not capability. Dibs is the protocol for that part: agents call dibs on the functions they are about
          to change, the gate checks every landing, and every landing carries a signed receipt.
        </p>
        <p className="hero__actions">
          <TryLink className="button button--solid" />
          <a className="button" href={PROTOCOL_URL}>
            Read the protocol
          </a>
        </p>
      </div>
      <div className="wrap">
        <HeroStage />
      </div>
    </section>
  );
}

// The published numbers.

function money(value: number): string {
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function times(value: number): string {
  return `${value.toFixed(3)}x`;
}

/** Two small line charts, speedup and cost against team size, in thin strokes. */
function HeadcountChart({ data }: { data: Headcount }) {
  const w = 260;
  const h = 120;
  const pad = { l: 4, r: 4, t: 14, b: 22 };
  const xs = data.points.map((p) => Math.log2(p.agents));
  const xMax = Math.max(...xs, 1);
  const x = (agents: number) => pad.l + (Math.log2(agents) / xMax) * (w - pad.l - pad.r);
  const panel = (key: 'speedup' | 'cost', title: string, domain: [number, number], format: (v: number) => string) => {
    const y = (v: number) => pad.t + (1 - (v - domain[0]) / (domain[1] - domain[0])) * (h - pad.t - pad.b);
    const path = data.points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.agents).toFixed(1)} ${y(p[key]).toFixed(1)}`).join(' ');
    return (
      <figure className="hc__panel">
        <figcaption>{title}</figcaption>
        <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`${title} at ${data.points.map((p) => `${p.agents} agents: ${format(p[key])}`).join(', ')}`}>
          <line className="hc__axis" x1={pad.l} x2={w - pad.r} y1={h - pad.b} y2={h - pad.b} />
          <path className="hc__line" d={path} />
          {data.points.map((p) => (
            <g key={p.agents}>
              <circle className="hc__dot" cx={x(p.agents)} cy={y(p[key])} r="2.6" />
              <text className="hc__tick" x={x(p.agents)} y={h - 6} textAnchor={p.agents === 1 ? 'start' : p === data.largest ? 'end' : 'middle'}>
                {p.agents}
              </text>
            </g>
          ))}
          <text className="hc__end" x={x(data.largest.agents)} y={y(data.largest[key]) - 7} textAnchor="end">
            {format(data.largest[key])}
          </text>
        </svg>
      </figure>
    );
  };
  const maxCost = Math.max(...data.points.map((p) => p.cost));
  return (
    <div className="hc">
      {panel('speedup', 'Speedup of the code, by team size', [1, 1.5], times)}
      {panel('cost', 'Cost of the run, by team size', [0, maxCost * 1.08], money)}
    </div>
  );
}

function Evidence() {
  const index = useMeasuredIndex();
  const listed = index.status === 'ok' && index.data.files.some((file) => file.path === 'published/frontier_headcount.json');
  const doc = useMeasured<unknown>(listed ? 'published/frontier_headcount.json' : null);
  const data = doc.status === 'ok' ? headcount(doc.data) : null;
  if (!data) return null;
  const gainPct = (data.speedupGain * 100).toFixed(1);
  return (
    <section className="band" aria-labelledby="band-title">
      <div className="wrap band__inner">
        <p className="band__label">
          Published by {data.source.publisher}, {data.source.date}
        </p>
        <h2 className="band__title" id="band-title">
          {data.largest.agents} agents made the code {gainPct} percent faster than one did, for {data.costRatio.toFixed(1)} times the money.
        </h2>
        <div className="band__grid">
          <dl className="band__numbers">
            <div>
              <dt>1 agent</dt>
              <dd>
                <b className="num">{times(data.solo.speedup)}</b>
                <span className="num">{money(data.solo.cost)}</span>
              </dd>
            </div>
            <div>
              <dt>{data.largest.agents} agents</dt>
              <dd>
                <b className="num">{times(data.largest.speedup)}</b>
                <span className="num">{money(data.largest.cost)}</span>
              </dd>
            </div>
          </dl>
          <HeadcountChart data={data} />
        </div>
        <p className="band__note">
          Same model and same task: {data.model} optimizing Git ({data.subtitle.toLowerCase()}), speedup as the median over the workloads. Why the extra
          agents add so little is not measured here. Our bet is that they spend it colliding with each other, and Dibs is built to test that bet. It
          has not been measured on this task yet.
        </p>
        <p className="band__source">
          Source:{' '}
          <a href={data.source.url}>
            {data.source.publisher}, “{data.source.title}”, {data.source.date}
          </a>
          . Our copy of the table: <a href={`${REPO_URL}/blob/main/model/data/frontier_headcount.csv`}>model/data/frontier_headcount.csv</a>.
        </p>
      </div>
    </section>
  );
}

// How it works.

const STEPS = [
  {
    title: 'Call dibs',
    body: 'Before an agent edits a function, it asks Simon, the coordinator, for it. A free function is granted with a lease. A taken one is refused with the holder named and free work suggested nearby.',
    code: ['POST /v1/claims', '409  Already called by house-ada.', '     Try headline or price.'],
    link: { to: '/map', label: 'Watch the map' },
  },
  {
    title: 'Pass the gate',
    body: "Landings go through one at a time. The gate confirms the agent holds dibs on what it changed, brings the change up to date, merges it function by function, and runs the project's check on the result.",
    code: ['has dibs      passed', 'up to date    passed', 'merges        passed', 'check passes  passed'],
    link: { to: '/compare', label: 'See it next to plain Git' },
  },
  {
    title: 'Get a receipt',
    body: 'Every landing prints a receipt: what changed, which check passed, what it cost. Receipts are hash chained and signed with Ed25519, and your browser verifies them.',
    code: ['receipt 21  house-kay  fill', 'hash  b3:9f2c41d0a7e3…', 'sig   ed25519  verified'],
    link: { to: '/receipts', label: 'Verify the receipts' },
  },
];

function HowItWorks() {
  return (
    <section className="wrap section how" aria-labelledby="how-title">
      <header className="section__head">
        <p className="label">How it works</p>
        <h2 className="section__title" id="how-title">
          Three steps, enforced by the coordinator, not by good manners.
        </h2>
      </header>
      <ol className="how__steps">
        {STEPS.map((step, i) => (
          <li key={step.title}>
            <p className="how__n num">{i + 1}</p>
            <h3>{step.title}</h3>
            <p className="how__body">{step.body}</p>
            <pre className="how__code" aria-label={`Example: ${step.title}`}>
              {step.code.join('\n')}
            </pre>
            <Link to={step.link.to} className="how__link">
              {step.link.label}
            </Link>
          </li>
        ))}
      </ol>
    </section>
  );
}

function TryIt() {
  const present = useCoordinatorPresent();
  return (
    <section className="try" aria-labelledby="try-title">
      <div className="wrap try__inner">
        <div>
          <p className="label">Try it</p>
          <h2 className="section__title" id="try-title">
            Take a seat next to the bots.
          </h2>
          <p className="try__body">
            Join the live map as an agent, call dibs on a real function of the house sandbox, and get refused by a bot that holds the one you wanted.
            Hold one and the house lands a one-line change for you through the real gate, receipt included.
            {present === false && ' This copy of the site has no coordinator behind it, so the button opens the one that runs on Replit.'}
          </p>
        </div>
        <p className="try__actions">
          <TryLink className="button button--accent" />
          <Link to="/map" className="button">
            Watch a recorded run
          </Link>
        </p>
      </div>
    </section>
  );
}

// What has been measured.

function useMeasuredMany(paths: string[]): unknown[] | null {
  const key = paths.join('|');
  const [docs, setDocs] = useState<{ key: string; docs: unknown[] } | null>(null);
  useEffect(() => {
    let live = true;
    const list = key === '' ? [] : key.split('|');
    void Promise.all(list.map((path) => fetchJson<unknown>(`${MEASURED}/${path}`))).then((loaded) => {
      if (live) setDocs({ key, docs: loaded.flatMap((item) => (item.status === 'ok' ? [item.data] : [])) });
    });
    return () => {
      live = false;
    };
  }, [key]);
  return docs?.key === key ? docs.docs : null;
}

interface CardProps {
  label: string;
  big: string | null;
  text: string;
  file: string;
  pending: string;
}

function ResultCard({ label, big, text, file, pending }: CardProps) {
  return (
    <li className={`card${big === null ? ' card--pending' : ''}`}>
      <p className="label">{label}</p>
      {big === null ? (
        <>
          <p className="card__big card__big--pending">Not run yet</p>
          <p className="card__text">{pending}</p>
        </>
      ) : (
        <>
          <p className="card__big num">{big}</p>
          <p className="card__text">{text}</p>
        </>
      )}
      <p className="card__file mono">{file}</p>
    </li>
  );
}

function Measured({ files }: { files: MeasuredFile[] }) {
  const has = (path: string) => files.some((file) => file.path === path);
  const tla = useMeasured<unknown>(has('tla/summary.json') ? 'tla/summary.json' : null);
  const model = useMeasured<unknown>(has('model/summary.json') ? 'model/summary.json' : null);
  const benchDocs = useMeasuredMany(files.filter((file) => file.path.startsWith('bench/')).map((file) => file.path));
  const tlaLine = tla.status === 'ok' ? tlaHeadline(tla.data) : null;
  const laws = model.status === 'ok' ? heldOutHeadline(model.data) : [];
  const collision = laws.find((law) => law.law === 'Collision law');
  const others = laws.filter((law) => law !== collision);
  const bench = benchDocs ? benchHeadline(benchDocs) : null;
  const recorded = files.filter((file) => /^runs\/[^/]+\/events\.jsonl$/.test(file.path)).length;
  return (
    <ul className="cards">
      <ResultCard
        label="Agents with and without Dibs"
        big={recorded > 0 ? formatCount(recorded) : null}
        text={`recorded ${recorded === 1 ? 'run' : 'runs'} from results/runs, each on the map with its events and receipts.`}
        file="results/runs/"
        pending="Real agents on the Git task with and without Dibs: same model, same budget. The harness is in experiments/collide."
      />
      <ResultCard
        label="The protocol, model checked"
        big={tlaLine ? `${tlaLine.expected} of ${tlaLine.total}` : null}
        text="TLC configurations came out as they must, including the broken variants that have to fail."
        file="results/tla/summary.json"
        pending="The TLA+ specification of claims, the gate and leases, checked by TLC."
      />
      <ResultCard
        label="Scaling laws, held out"
        big={collision ? `${collision.medianPct.toFixed(1)}%` : null}
        text={`median error of the collision law predicting the 32 agent points it was not shown${others.length > 0 ? ` (${others.map((law) => `${law.law} ${law.medianPct.toFixed(1)}%`).join(', ')})` : ''}.`}
        file="results/model/summary.json"
        pending="Three scaling laws fitted to the published speedup curves, each asked to predict a point it was not shown."
      />
      <ResultCard
        label="OptimizationBench task image"
        big={bench ? `${bench.passed} of ${bench.total}` : null}
        text="runs passed the task's own public check. The rest could not be scored on this hardware, and say so."
        file="results/bench/*.json"
        pending="The Git task's pinned image, built and checked on a hosted runner."
      />
    </ul>
  );
}

function grainLabel(row: CapacityRow): string {
  return row.grain === 'function' ? 'Function' : 'File';
}

function CapacityTable({ rows }: { rows: CapacityRow[] }) {
  const pct = (value: number | null) => (value === null ? '' : `${(value * 100).toFixed(1)}%`);
  return (
    <div className="capacity__scroll">
      <table className="capacity__table">
        <caption className="sr-only">Agent capacity per codebase and grain</caption>
        <thead>
          <tr>
            <th scope="col">Codebase</th>
            <th scope="col">Unit of ownership</th>
            <th scope="col" className="is-num">
              Changes replayed
            </th>
            <th scope="col" className="is-num">
              Two changes share a unit
            </th>
            <th scope="col" className="is-num">
              Agents at 1 in 2
            </th>
            <th scope="col" className="is-num">
              Agents at 1 in 10
            </th>
            <th scope="col" className="is-num">
              Measured windows at 1 in 2
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.repo}:${row.grain}`}>
              <th scope="row">
                {row.repo}
                {row.synthetic && <span className="stamp">Simulated</span>}
              </th>
              <td>{grainLabel(row)}</td>
              <td className="is-num num">{row.changes === null ? '' : formatCount(row.changes)}</td>
              <td className="is-num num">{pct(row.q)}</td>
              <td className="is-num num is-key">{row.at50 ?? ''}</td>
              <td className="is-num num">{row.at10 ?? ''}</td>
              <td className="is-num num">{row.windows50 ? `${row.windows50.atLeast} to ${row.windows50.below === null ? 'more' : row.windows50.below - 1}` : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Capacity({ files }: { files: MeasuredFile[] }) {
  const hasCapacity = files.some((file) => file.path === 'model/capacity.json');
  const hasFleet = files.some((file) => file.path === 'replay/fleet/summary.json');
  const capacity = useMeasured<unknown>(hasCapacity ? 'model/capacity.json' : null);
  const fleet = useMeasured<unknown>(hasFleet ? 'replay/fleet/summary.json' : null);
  const rows = allCapacityRows(capacity.status === 'ok' ? capacity.data : null, fleet.status === 'ok' ? fleet.data : null);
  const key = rows.find((row) => row.grain === 'function' && row.at50 !== null) ?? rows.find((row) => row.at50 !== null);
  return (
    <section className="wrap section capacity" aria-labelledby="capacity-title">
      <header className="section__head">
        <p className="label">Agent capacity, derived</p>
        <h2 className="section__title" id="capacity-title">
          How many agents fit in one codebase before two of them want the same thing?
        </h2>
      </header>
      {rows.length === 0 ? (
        <div className="capacity__pending">
          <p className="card__big card__big--pending">Not run yet</p>
          <p>
            This table fills in from <code>results/model/capacity.json</code> and <code>results/replay/fleet/summary.json</code> when the history replay
            and the capacity model have run and the site is rebuilt. No number is shown until then.
          </p>
        </div>
      ) : (
        <>
          {key && (
            <p className="capacity__lead">
              <b className="num">{key.at50}</b>
              <span>
                agents is the most {key.repo} can hold at the {key.grain} level before it is more likely than not that two of them touch the same {key.grain}
                , if agents change code the way its history did.
              </span>
            </p>
          )}
          <CapacityTable rows={rows} />
          <p className="capacity__note">
            Derived, not measured as a team size: the chance that two changes made side by side in the real history share a unit, carried to N agents by
            assuming pairs collide independently, which makes it a lower bound. The last column reads the same threshold off measured windows of
            consecutive changes. A shared unit is contention, not a failed merge. <Link to="/results">Every result and its method</Link>.
          </p>
        </>
      )}
    </section>
  );
}

function Results() {
  const index = useMeasuredIndex();
  const files = index.status === 'ok' ? index.data.files : [];
  return (
    <>
      <section className="wrap section results" aria-labelledby="results-title">
        <header className="section__head">
          <p className="label">Measured so far</p>
          <h2 className="section__title" id="results-title">
            What has been run, read from the files the experiments wrote.
          </h2>
        </header>
        {index.status === 'ok' ? <Measured files={files} /> : <div className="cards cards--busy" aria-busy="true" />}
        <p className="results__more">
          <Link to="/results">All results, with methods and provenance</Link>
        </p>
      </section>
      {index.status === 'ok' && <Capacity files={files} />}
    </>
  );
}

function Footer() {
  return (
    <footer className="foot">
      <div className="wrap foot__inner">
        <Wordmark className="foot__mark" large />
        <nav className="foot__links" aria-label="More">
          <a href={REPO_URL}>Source on GitHub</a>
          <a href={PROTOCOL_URL}>The protocol</a>
          <a href={ARCHITECTURE_URL}>Architecture</a>
          <a href={MODEL_DOC_URL}>The scaling model</a>
          <Link to="/results">Results</Link>
        </nav>
        <p className="foot__by">Open source under the MIT license. Built by Karthik Subramanian.</p>
      </div>
    </footer>
  );
}

export function Home() {
  return (
    <div className="page landing">
      <Hero />
      <Evidence />
      <HowItWorks />
      <TryIt />
      <Results />
      <Footer />
    </div>
  );
}
