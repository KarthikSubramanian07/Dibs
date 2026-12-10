/**
 * The home page. It leads with the published bill (one agent against
 * thirty-two on the same task), names the protocol, shows the scale of the
 * work in numbers read from the results files, and then the map running.
 * After that: the three rules, how often changes in flight share a function
 * in real histories, a way to try it, the other results, one section on
 * where dibs loses today, and how it is built. Every slot whose file is
 * missing says so and shows no number.
 */

import { type RefObject, useEffect, useRef, useState } from 'react';

import { Wordmark } from '../components/Wordmark';
import { type LoadedRun, fetchJson, MEASURED, useMeasured, useMeasuredIndex, useRun } from '../data/load';
import type { MeasuredFile } from '../data/schema';
import { formatCount, formatExact } from '../format';
import { prefersReducedMotion, useClock } from '../playback/useClock';
import { useCoordinatorPresent, useLive } from '../playback/useLive';
import { EFFECT_REAL_MS, effectClock, useReplayState } from '../playback/useReplay';
import { Link } from '../router';
import { ARCHITECTURE_URL, HONESTY_URL, LIVE_SITE_URL, MODEL_DOC_URL, PROTOCOL_URL, REPO_URL } from '../site';
import type { ConflictsDigest, FleetDigest, RepoDigest, ReplayDigest, TaskSurfaceDigest } from '../data/replay';
import {
  BILL,
  type ConflictFacts,
  type ScaleFact,
  benchHeadline,
  conflictFacts,
  fleetStatus,
  heldOutHeadline,
  percentOne,
  scaleFacts,
  shareRows,
  tlaHeadline,
} from './landing/data';
import { Engines } from './landing/Engines';
import { Mechanism } from './landing/Mechanism';
import { CurveChart, ShareTable } from './landing/Share';
import { TaskSurface } from './landing/TaskSurface';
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
          Recorded from Simon, the coordinator, on {run.meta.provenance.date}, in its house sandbox: a small demo repository in Python. The gate and
          the receipts are real; the gate's check there is a parse check. The {run.meta.agents} agents are scripted bots, not models.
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
            Live from Simon, the coordinator, in its house sandbox: a small demo repository in Python, where the gate's check is a parse check. The
            house bots are scripts; anyone else on the map is a visitor.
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
        <p className="label hero__kicker">Multiplayer for agents</p>
        <h1 className="hero__title" id="hero-title">
          One agent: {BILL.solo.cost}.
          <br />
          Thirty-two agents: {BILL.team.cost}.
          <br />
          <span>Same answer.</span>
        </h1>
        <p className="hero__claim">The collaboration protocol for machines.</p>
      </div>
      <Scale />
      <div className="wrap hero__more">
        <p className="hero__lede">
          {BILL.model} on the {BILL.task} task: alone, the code got <b className="num">{BILL.solo.speedup}</b> faster; with thirty-one more agents,{' '}
          <b className="num">{BILL.team.speedup}</b>. Dibs gives every agent a way to call dibs on a function before it edits, lands each change
          through one gate, and signs a receipt for every landing.
        </p>
        <p className="hero__cite">
          Source:{' '}
          <a href={BILL.source.url}>
            {BILL.source.publisher}, “{BILL.source.title}”, {BILL.source.date}
          </a>
          , on Git with {BILL.model}. <a href={`${REPO_URL}/blob/main/model/data/frontier_headcount.csv`}>Our copy of the table</a>.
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

// The scale of the work, from the files.

const COUNT_MS = 1400;

/** Counts from zero up to `target` the first time the element is seen, or shows it at once when motion is off. */
function useCountUp(target: number): [RefObject<HTMLElement | null>, number] {
  const ref = useRef<HTMLElement | null>(null);
  const [value, setValue] = useState(() => (prefersReducedMotion() ? target : 0));
  useEffect(() => {
    const node = ref.current;
    if (prefersReducedMotion() || !node || typeof IntersectionObserver === 'undefined') {
      setValue(target);
      return;
    }
    let frame = 0;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      const start = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / COUNT_MS);
        setValue(Math.round(target * (1 - Math.pow(1 - t, 4))));
        if (t < 1) frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [target]);
  return [ref, value];
}

function ScaleNumber({ fact }: { fact: ScaleFact }) {
  const [ref, value] = useCountUp(fact.value);
  return (
    <li className={`scale__item scale__item--${fact.key}`} ref={ref as RefObject<HTMLLIElement>}>
      <p className="scale__value num" aria-label={formatExact(fact.value)}>
        {formatExact(value)}
      </p>
      <p className="scale__label">{fact.label}</p>
      <p className="scale__detail">{fact.detail}</p>
      <p className="scale__file mono" title={fact.note}>
        {fact.file.split('/').map((part, i, all) => (
          <span key={i}>
            {part}
            {i < all.length - 1 && (
              <>
                /<wbr />
              </>
            )}
          </span>
        ))}
      </p>
    </li>
  );
}

function Scale() {
  const index = useMeasuredIndex();
  const files = index.status === 'ok' ? index.data.files : [];
  const fleet = useDigest<FleetDigest>(files, 'replay/fleet/digest.json');
  const tla = useDigest<unknown>(files, 'tla/summary.json');
  const repo = useDigest<RepoDigest>(files, 'repo/digest.json');
  const facts = scaleFacts(fleet, tla, repo);
  return (
    <section className="wrap scale" aria-label="The scale of the work, read from the results files">
      {facts.length === 0 ? (
        <div className="scale__list scale__list--busy" aria-busy={index.status === 'loading'} />
      ) : (
        <ul className="scale__list">
          {facts.map((fact) => (
            <ScaleNumber key={fact.key} fact={fact} />
          ))}
        </ul>
      )}
    </section>
  );
}

// The three rules.

const RULES = [
  {
    title: 'Call dibs on a function before editing it.',
    body: 'An agent asks Simon, the coordinator, for the functions it is about to change. A free one is granted with a lease. A taken one is refused, with the holder named and free work suggested nearby.',
    code: ['POST /v1/claims', '409  Already called by house-ada.', '     Try headline or price.'],
    link: { to: '/map', label: 'Watch the map' },
  },
  {
    title: 'Nothing lands until it passes the gate.',
    body: "Landings go through one at a time. The gate confirms the agent holds dibs on what it changed, brings the change up to date, merges it function by function and runs the project's check on the result.",
    code: ['has dibs      passed', 'up to date    passed', 'merges        passed', 'check passes  passed'],
    link: { to: '/compare', label: 'See it next to plain Git' },
  },
  {
    title: 'Every landing carries a signed receipt.',
    body: 'What changed, which check passed, what it cost. Receipts are hash chained and signed with Ed25519, and your browser verifies them itself.',
    code: ['receipt 21  house-kay  fill', 'hash  b3:9f2c41d0a7e3…', 'sig   ed25519  verified'],
    link: { to: '/receipts', label: 'Verify the receipts' },
  },
];

function Rules() {
  return (
    <section className="band" aria-labelledby="rules-title">
      <div className="wrap band__inner">
        <p className="band__label">Three rules</p>
        <h2 className="band__title" id="rules-title">
          Git has no concept of dibs.
        </h2>
        <ol className="rules">
          {RULES.map((rule, i) => (
            <li key={rule.title}>
              <p className="rules__n num">{i + 1}</p>
              <h3>{rule.title}</h3>
              <p className="rules__body">{rule.body}</p>
              <pre className="rules__code" aria-label={`Example: ${rule.title}`}>
                {rule.code.join('\n')}
              </pre>
              <Link to={rule.link.to} className="rules__link">
                {rule.link.label}
              </Link>
            </li>
          ))}
        </ol>
      </div>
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
            Try it live: take a seat next to the bots.
          </h2>
          <p className="try__body">
            Join the live map as an agent, call dibs on a real function of the house sandbox, a small demo repository, and get refused by a bot that
            holds the one you wanted. Hold one and the house lands a one-line change for you through the real gate, whose check there is a parse
            check, receipt included.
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

function useDigest<T>(files: MeasuredFile[], path: string): T | null {
  const listed = files.some((file) => file.path === path);
  const doc = useMeasured<T>(listed ? path : null);
  return doc.status === 'ok' ? doc.data : null;
}

const CONFLICTS_PATH = 'replay/fleet/conflicts-digest.json';

/** The one figure that says why dibs claims functions: nearly every real conflict sits inside one. */
function ConflictFigure({ facts }: { facts: ConflictFacts }) {
  return (
    <figure className="conflict">
      <p className="conflict__value num">{percentOne(facts.share)}</p>
      <figcaption className="conflict__text">
        <p className="conflict__claim">of real merge conflicts were two changes to the same function.</p>
        <p className="conflict__detail">
          {formatExact(facts.same)} of the {formatExact(facts.parsed)} files Git could not merge, in languages dibs parses, across {facts.repos}{' '}
          codebases{facts.everyMerge ? ', every merge replayed' : ''}. That function is exactly what an agent calls dibs on, so the overlap shows before
          either side writes code.
        </p>
        <p className="conflict__note">
          {facts.interval && `95% interval ${percentOne(facts.interval[0])} to ${percentOne(facts.interval[1])}, resampling codebases. `}
          {facts.pending > 0 &&
            (facts.everyMerge
              ? `${facts.pending} large codebases are still finishing and are left out. `
              : `Preliminary: ${facts.pending} of the codebases are sampled until their full replays land. `)}
          From{' '}
          <a href={`${MEASURED}/${CONFLICTS_PATH}`}>
            <code>results/replay/fleet/conflicts.json</code>
          </a>
          .
        </p>
      </figcaption>
    </figure>
  );
}

function Share({ files }: { files: MeasuredFile[] }) {
  const headcountDoc = useDigest<unknown>(files, 'replay/fleet/headcount.json');
  const capacityDoc = useDigest<unknown>(files, 'model/capacity.json');
  const fleet = useDigest<FleetDigest>(files, 'replay/fleet/digest.json');
  const conflicts = conflictFacts(useDigest<ConflictsDigest>(files, CONFLICTS_PATH));
  const rows = shareRows(headcountDoc, capacityDoc);
  const [picked, setPicked] = useState<string | null>(null);
  const curveRepos = new Set(fleet?.repositories.map((item) => item.repo) ?? []);
  const selected = picked ?? (curveRepos.has('git/git') ? 'git/git' : (rows.find((row) => curveRepos.has(row.repo))?.repo ?? null));
  return (
    <section className="wrap section share" aria-labelledby="share-title">
      <header className="section__head">
        <p className="label">Measured in real histories</p>
        <h2 className="section__title" id="share-title">
          How often changes in flight share a file or a function, by repository.
        </h2>
        {rows.length > 0 && <p className="share__status">{fleetStatus(fleet, rows)}</p>}
      </header>
      {conflicts && <ConflictFigure facts={conflicts} />}
      {rows.length === 0 ? (
        <div className="pending">
          <p className="pending__title">Not run yet</p>
          <p>
            This section fills in from <code>results/replay/fleet/headcount.json</code> when the history replay has run and the site is rebuilt. No
            number is shown until then.
          </p>
        </div>
      ) : (
        <div className="share__grid">
          {fleet && fleet.repositories.length > 0 && (
            <div className="share__chart">
              <p className="share__chartlabel">
                Measured: of every window of N merges in a row, the share where two touched the same function. Pick a repository in the table.
              </p>
              <CurveChart fleet={fleet} repo={selected} />
            </div>
          )}
          <ShareTable rows={rows} selected={selected} onSelect={setPicked} />
        </div>
      )}
    </section>
  );
}

const LOSSES = [
  {
    title: 'The core question is still open.',
    body: 'Nothing here yet shows that a team of agents finishes more, wastes less or goes faster with dibs. The experiment that would show it is running, and its plan was written down before it ran.',
  },
  {
    title: 'The bill is not explained here.',
    body: 'Why thirty-two agents bought so little on the Git task is not measured by anything on this site. Dibs is built to test one answer: they get in each other’s way.',
  },
  {
    title: 'A finer lock does not cool a hot spot.',
    body: 'Work clusters on the same code, so moving from files to functions cuts sharing by less than you might hope. The table above shows by how much, repository by repository.',
  },
  {
    title: 'The gate lands one change at a time.',
    body: "Each landing runs the project's check before the next one starts, so a slow check makes a queue. That has not been shown to stay small.",
  },
  {
    title: 'Claims do not catch behaviour.',
    body: "Two agents can change two different functions that break each other. Dibs allows it, and only the gate's check can catch it, if the check covers it.",
  },
];

function Losses() {
  const index = useMeasuredIndex();
  const files = index.status === 'ok' ? index.data.files : [];
  const replay = useDigest<ReplayDigest>(files, 'replay/digest.json');
  const fleet = useDigest<FleetDigest>(files, 'replay/fleet/digest.json');
  const listed = files.some((file) => file.path === 'tasksurface/digest.json');
  const surface = useDigest<TaskSurfaceDigest>(files, 'tasksurface/digest.json');
  const conflicts = conflictFacts(useDigest<ConflictsDigest>(files, CONFLICTS_PATH));
  const clean = conflicts?.gitClean;
  const losses = clean
    ? [
        ...LOSSES.slice(0, 2),
        {
          title: 'A claim can hold up work Git would have merged.',
          body: `When both sides changed the same function, Git still merged ${percentOne(clean.share)} of those files cleanly (${formatExact(clean.clean)} of ${formatExact(clean.overlaps)}, across ${conflicts.repos} codebases). Under dibs, the second agent's claim would have been refused for every one of them.`,
        },
        ...LOSSES.slice(2),
      ]
    : LOSSES;
  return (
    <section className="wrap section losses" aria-labelledby="losses-title">
      <header className="section__head">
        <p className="label">Honesty</p>
        <h2 className="section__title" id="losses-title">
          Where it loses today.
        </h2>
        <p className="losses__intro">
          Every known weakness is written down in <a href={HONESTY_URL}>docs/HONESTY.md</a>, with what would change my mind. These are the ones that
          matter most.
        </p>
      </header>
      <ol className="losses__list">
        {losses.map((loss) => (
          <li key={loss.title}>
            <h3>{loss.title}</h3>
            <p>{loss.body}</p>
          </li>
        ))}
      </ol>
      <div className="losses__block engines">
        <h3 className="losses__subtitle" id="engines-title">
          When Git cannot merge a file, dibs merges fewer of them than Mergiraf or weave.
        </h3>
        {index.status === 'ok' ? <Engines replay={replay} fleet={fleet} /> : <div aria-busy="true" />}
      </div>
      <div className="losses__block overlap">
        <h3 className="losses__subtitle" id="overlap-title">
          How much do the workloads of each task overlap?
        </h3>
        {index.status === 'ok' ? <TaskSurface digest={surface} listed={listed} /> : <div aria-busy="true" />}
      </div>
      <p className="losses__more">
        <a className="button" href={HONESTY_URL}>
          Every known weakness
        </a>
      </p>
    </section>
  );
}

function Evidence() {
  const index = useMeasuredIndex();
  if (index.status !== 'ok') return <div className="wrap section" aria-busy="true" />;
  const files = index.data.files;
  return (
    <>
      <Share files={files} />
    </>
  );
}

function Results() {
  const index = useMeasuredIndex();
  const files = index.status === 'ok' ? index.data.files : [];
  return (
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
  );
}

// How it is built.

const PARTS = [
  {
    name: 'dibs',
    lang: 'Rust',
    body: 'Finds the functions in a file with tree-sitter, merges function by function, and verifies receipts. The verifier also compiles to WebAssembly for this site.',
  },
  {
    name: 'Simon',
    lang: 'Go',
    body: 'The coordinator: claims and leases, the gate that merges, checks and lands, the signed receipts, and the event stream the map reads.',
  },
  {
    name: 'The map',
    lang: 'TypeScript',
    body: 'This site. It draws every claim, refusal and landing, live or from a recording, and checks every receipt in your browser.',
  },
  {
    name: 'The proof and the model',
    lang: 'TLA+ and Python',
    body: 'A TLA+ model of claims and landing checked by TLC, and the scaling model fitted to the published curves.',
  },
];

function Built() {
  return (
    <section className="wrap section built" aria-labelledby="built-title">
      <header className="section__head">
        <p className="label">How it is built</p>
        <h2 className="section__title" id="built-title">
          Four parts, joined by one written protocol.
        </h2>
      </header>
      <ul className="built__parts">
        {PARTS.map((part) => (
          <li key={part.name}>
            <h3>{part.name}</h3>
            <p className="built__lang mono">{part.lang}</p>
            <p className="built__body">{part.body}</p>
          </li>
        ))}
      </ul>
      <p className="built__links">
        <a className="button button--solid" href={REPO_URL}>
          The source on GitHub
        </a>
        <a className="button" href={ARCHITECTURE_URL}>
          Architecture
        </a>
        <a className="button" href={PROTOCOL_URL}>
          The protocol
        </a>
      </p>
    </section>
  );
}

// Built on Replit: only what this app really uses there, each checkable in the repository.

const ON_REPLIT = [
  {
    name: 'Imported from GitHub',
    body: 'The Replit App is an import of the public repository. Its .replit file names itself as the one file an import needs.',
    file: '.replit',
  },
  {
    name: 'One .replit file',
    body: "The workspace Run button and the published app read the same file: Node.js 24 and Go 1.26, one port, and one build script that fetches the release binaries and checks their SHA-256 sums, or builds from source.",
    file: 'scripts/replit-build.sh',
  },
  {
    name: 'Published on a Reserved VM',
    body: 'A Reserved VM keeps one server on at all times, so Simon and the house bots keep claiming and landing between visits, and the map is live whenever you open it.',
    file: 'scripts/replit-run.sh',
  },
  {
    name: 'A design the platform shaped',
    body: 'Autoscale publishing can pause an app between requests, so Simon judges every lease against the clock on each request rather than trusting a timer. A paused host loses nothing.',
    file: 'simon/api/api.go',
  },
];

function OnReplit() {
  const host = LIVE_SITE_URL.replace(/^https?:\/\//, '').replace(/\/$/, '');
  return (
    <section className="wrap section replit" aria-labelledby="replit-title">
      <header className="section__head">
        <p className="label">Built on Replit</p>
        <h2 className="section__title" id="replit-title">
          A builder should never have to debug a merge.
        </h2>
        <p className="replit__lede">
          Replit's promise is that you can build software without being an engineer. When two agents change the same function at the same time, the
          person who asked for both is left with a conflict they cannot read. Dibs keeps the promise: the second agent hears the function is taken
          before it writes a line.
        </p>
      </header>
      <ul className="replit__list">
        {ON_REPLIT.map((item) => (
          <li key={item.name}>
            <h3>{item.name}</h3>
            <p>{item.body}</p>
            <a className="replit__file mono" href={`${REPO_URL}/blob/main/${item.file}`}>
              {item.file}
            </a>
          </li>
        ))}
      </ul>
      <p className="replit__live">
        Running now at <a href={LIVE_SITE_URL}>{host}</a>.
      </p>
    </section>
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
      <Rules />
      <Evidence />
      <TryIt />
      <Results />
      <Losses />
      <Built />
      <OnReplit />
      <Footer />
    </div>
  );
}
