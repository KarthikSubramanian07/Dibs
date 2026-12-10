/**
 * The map in presentation mode: the code map of the house sandbox, large,
 * beside a guide that walks one visitor through the protocol in five
 * presses of "next".
 *
 * Next is the one control. It also answers the N key, the right arrow when
 * the page is not framed, and
 * `postMessage({ type: "dibs-present", action: "next" })` from a parent
 * window of any origin, so a slide deck that frames this page can drive it.
 * Restart puts everything back, and leaves Simon, which releases every claim.
 *
 * When no coordinator answers, or the stream stays down, the same five steps
 * run on a recorded run of the house, under a banner that says so.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { Ticket, type TicketCheck } from '../chart/Ticket';
import { AgentTag, YOU } from '../components/AgentTag';
import { type LoadedRun, useRun } from '../data/load';
import { api } from '../playback/api';
import { call } from '../playback/http';
import { useClock } from '../playback/useClock';
import { type Live, useCoordinatorPresent, useLive } from '../playback/useLive';
import { EFFECT_REAL_MS, effectClock, useReplayState } from '../playback/useReplay';
import type { Receipt } from '../protocol/types';
import { type ViewState, initialState } from '../state/reducer';
import { mapSnapshot } from '../protocol/decode';
import { useVerifier } from '../verify/useVerifier';
import type { VerifierState } from '../verify/verifier';
import { Mechanism, type Pin } from '../views/landing/Mechanism';
import {
  type Env,
  type Grant,
  type Landed,
  type RecordedScript,
  type Refusal,
  STEPS,
  type Seat,
  SeatLost,
  StepError,
  grab,
  join,
  land,
  leave,
  nameOf,
  recordedScript,
  refuse,
} from './sequence';
import { isFramed, useForwardDeckKeys } from './flag';
import './present.css';

/** The recorded run the sequence falls back to. */
const RECORDED = 'house';
const STORE = 'dibs-present-seat';
/** How long the live view may stay without a map, or with a lost stream, before the recorded run takes over. */
const LIVE_PATIENCE_MS = 4500;

type Status = 'todo' | 'running' | 'done' | 'failed';

interface StepView {
  status: Status;
  note: string;
}

interface Results {
  seat?: { agent: string; color: number };
  refusal?: Refusal;
  grant?: Grant;
  landed?: Landed;
}

interface Sequence {
  steps: StepView[];
  results: Results;
  /** The agent the sequence acts as: the presenter's seat, or the bot followed in a recording. */
  me: string | null;
  next: () => void;
  restart: () => void;
}

const fresh = (): StepView[] => STEPS.map(() => ({ status: 'todo', note: '' }));

function loadSeat(): Seat | null {
  try {
    const raw = sessionStorage.getItem(STORE);
    return raw ? (JSON.parse(raw) as Seat) : null;
  } catch {
    return null;
  }
}

function saveSeat(seat: Seat | null): void {
  try {
    if (seat) sessionStorage.setItem(STORE, JSON.stringify(seat));
    else sessionStorage.removeItem(STORE);
  } catch {
    // Storage may be refused. A seat left behind is sent away by the house when idle.
  }
}

class Restarted extends Error {}

/**
 * N, a message from the frame's parent, and (when the page is not framed) the
 * right arrow all mean next. Inside a frame the arrows belong to the deck,
 * which receives them from `useForwardDeckKeys`.
 */
function useAdvance(next: () => void): void {
  useForwardDeckKeys(true);
  useEffect(() => {
    const framed = isFramed();
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return;
      if (event.key === 'n' || event.key === 'N' || (!framed && event.key === 'ArrowRight')) {
        event.preventDefault();
        next();
      }
    };
    // Any origin may send it: the page that frames this one is not known in advance, and next is all it can ask for.
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; action?: unknown } | null;
      if (data && typeof data === 'object' && data.type === 'dibs-present' && data.action === 'next') next();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('message', onMessage);
    };
  }, [next]);
}

function useLiveSequence(state: ViewState | null): Sequence {
  const stateRef = useRef(state);
  const [steps, setSteps] = useState<StepView[]>(fresh);
  const stepsRef = useRef(steps);
  useLayoutEffect(() => {
    stateRef.current = state;
    stepsRef.current = steps;
  });
  const [results, setResults] = useState<Results>({});
  const resultsRef = useRef<Results>({});
  const seat = useRef<Seat | null>(null);
  const epoch = useRef(0);
  const running = useRef(false);
  const leaving = useRef<Promise<void>>(Promise.resolve());

  // A seat left from an earlier visit of this tab is given up, so the name is free again.
  useEffect(() => {
    const old = loadSeat();
    saveSeat(null);
    if (old) leaving.current = leave(call, old);
  }, []);

  const next = useCallback(() => {
    const k = stepsRef.current.findIndex((step) => step.status !== 'done');
    if (running.current || k < 0) return;
    running.current = true;
    const mine = epoch.current;
    const update = (patch: Partial<StepView>) => {
      if (epoch.current === mine) setSteps((current) => current.map((step, index) => (index === k ? { ...step, ...patch } : step)));
    };
    update({ status: 'running', note: '' });
    const env: Env = {
      call,
      state: () => stateRef.current,
      snapshot: async () => {
        const reply = await call('GET', '/v1/map', undefined, undefined, 4000);
        return reply.status === 200 ? initialState(mapSnapshot(reply.data)) : null;
      },
      now: () => Date.now(),
      note: (text) => update({ note: text }),
      wait: (ms) =>
        new Promise((resolve, reject) => {
          window.setTimeout(() => (epoch.current === mine ? resolve() : reject(new Restarted())), ms);
        }),
    };
    const sit = (next: Seat) => {
      seat.current = next;
      saveSeat(next);
      resultsRef.current = { ...resultsRef.current, seat: { agent: next.agent, color: next.color } };
    };
    // Simon may have restarted, or sent the seat away: join again and carry on.
    const seated = async <T,>(work: (current: Seat, rejoined: boolean) => Promise<T>): Promise<T> => {
      if (!seat.current) sit(await join(env));
      try {
        return await work(seat.current as Seat, false);
      } catch (error) {
        if (!(error instanceof SeatLost)) throw error;
        env.note('Simon no longer knew this seat. Joining again.');
        sit(await join(env));
        return work(seat.current as Seat, true);
      }
    };
    const run = async (): Promise<Results> => {
      await leaving.current;
      if (k === 0) {
        sit(await join(env));
        return {};
      }
      if (k === 1) return { refusal: await seated((current) => refuse(env, current)) };
      if (k === 2) return { grant: await seated((current) => grab(env, current, resultsRef.current.refusal?.suggestions ?? [])) };
      if (k === 3) {
        return {
          landed: await seated(async (current, rejoined) => {
            const held = rejoined ? undefined : resultsRef.current.grant?.entity;
            return land(env, current, held ?? (await grab(env, current)).entity);
          }),
        };
      }
      return {};
    };
    void run()
      .then((found) => {
        if (epoch.current !== mine) return;
        resultsRef.current = { ...resultsRef.current, ...found };
        setResults(resultsRef.current);
        update({ status: 'done', note: '' });
      })
      .catch((error: unknown) => {
        if (epoch.current !== mine || error instanceof Restarted) return;
        const message = error instanceof StepError ? error.message : `Something went wrong: ${error instanceof Error ? error.message : String(error)}. Press next to try again.`;
        update({ status: 'failed', note: message });
      })
      .finally(() => {
        if (epoch.current === mine) running.current = false;
      });
  }, []);

  const restart = useCallback(() => {
    epoch.current += 1;
    running.current = false;
    const old = seat.current;
    seat.current = null;
    saveSeat(null);
    if (old) leaving.current = leave(call, old);
    resultsRef.current = {};
    setResults({});
    setSteps(fresh());
  }, []);

  // Leaving the page gives the seat up too, so a reload or a second take starts under the same name.
  useEffect(() => {
    const onHide = () => {
      const current = seat.current;
      if (!current) return;
      void fetch(api(`/v1/agents/${encodeURIComponent(current.agent)}`), { method: 'DELETE', headers: { Authorization: `Bearer ${current.token}` }, keepalive: true }).catch(
        () => undefined,
      );
      seat.current = null;
      saveSeat(null);
    };
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      epoch.current += 1;
      if (seat.current) void leave(call, seat.current);
      seat.current = null;
      saveSeat(null);
    };
  }, []);

  return { steps, results, me: results.seat?.agent ?? null, next, restart };
}

function useRecordedSequence(script: RecordedScript | null, seek: (ms: number) => void): Sequence {
  const [done, setDone] = useState(0);
  const next = useCallback(() => {
    if (!script) return;
    setDone((current) => {
      if (current >= STEPS.length) return current;
      // Just after the moment, so the event has happened and its effect is on screen.
      seek((script.at[current] ?? 0) + 300);
      return current + 1;
    });
  }, [script, seek]);
  const restart = useCallback(() => {
    setDone(0);
    seek(0);
  }, [seek]);
  const results = useMemo<Results>(() => {
    if (!script) return {};
    const out: Results = {};
    if (done >= 1) out.seat = { agent: script.agent, color: 0 };
    if (done >= 2) out.refusal = { entity: script.refused, holder: script.holder, intent: script.holderIntent, suggestions: [] };
    if (done >= 3) out.grant = { entity: script.granted, leaseMs: null };
    if (done >= 4) out.landed = { entity: script.granted, receipt: script.receipt, gateMs: script.gateMs, checkMs: script.receipt.check.duration_ms ?? null };
    return out;
  }, [script, done]);
  const steps = STEPS.map((_, index): StepView => ({ status: index < done ? 'done' : 'todo', note: '' }));
  return { steps, results, me: done >= 1 ? (script?.agent ?? null) : null, next, restart };
}

function Mark({ status }: { status: Status }) {
  return (
    <svg className="guide__mark" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
      {status === 'done' && <path d="M4.5 10.5l3.8 3.8L15.8 6" fill="none" stroke="currentColor" strokeWidth="2.6" />}
      {status === 'failed' && <path d="M5.5 5.5l9 9M14.5 5.5l-9 9" fill="none" stroke="currentColor" strokeWidth="2.6" />}
      {status === 'running' && <circle cx="10" cy="10" r="4.5" fill="currentColor" />}
      {status === 'todo' && <circle cx="10" cy="10" r="4" fill="none" stroke="currentColor" strokeWidth="1.6" />}
    </svg>
  );
}

const STAGES = ['Has dibs', 'Up to date', 'Merges', 'Check passes'];

function seconds(ms: number | null): string {
  return ms === null ? '' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

interface ResultProps {
  sequence: Sequence;
  colorOf: (agent: string) => number;
  pubkey: string | null;
  verifier: VerifierState;
  recorded: boolean;
  /** The live map, to say when it has moved on from what a pinned block shows. */
  live: ViewState | null;
}

function verdictOf(receipt: Receipt, pubkey: string | null, verifier: VerifierState): TicketCheck {
  if (verifier.status !== 'ready' || !pubkey) return { status: 'unchecked' };
  return verifier.verifier.verifyReceipt(JSON.stringify(receipt), pubkey).ok ? { status: 'verified' } : { status: 'failed' };
}

/** What the newest step did, in large type. */
function Result({ sequence, colorOf, pubkey, verifier, recorded, live }: ResultProps) {
  const { steps, results } = sequence;
  const active = steps.findIndex((step) => step.status === 'running' || step.status === 'failed');
  const last = steps.reduce((found, step, index) => (step.status === 'done' ? index : found), -1);
  const k = active >= 0 ? active : last;
  const step = steps[k];
  const me = results.seat?.agent ?? '';

  if (k < 0 || !step) {
    return (
      <div className="guide__card">
        <p className="guide__big">{recorded ? 'Five steps of one agent.' : 'Five steps as an agent.'}</p>
        <p className="guide__text">Press next or N to begin.</p>
      </div>
    );
  }
  if (step.status === 'running') {
    return (
      <div className="guide__card guide__card--running">
        <p className="guide__big">{STEPS[k]}</p>
        {k === 3 && (
          <ol className="guide__stages">
            {STAGES.map((label) => (
              <li key={label} className="is-pending">
                {label}
              </li>
            ))}
          </ol>
        )}
        <p className="guide__text">{step.note || 'Working.'}</p>
      </div>
    );
  }
  if (step.status === 'failed') {
    return (
      <div className="guide__card guide__card--failed">
        <p className="guide__big">Not yet.</p>
        <p className="guide__text">{step.note}</p>
      </div>
    );
  }
  if (k === 0 && results.seat) {
    return (
      <div className="guide__card">
        <p className="guide__big">
          <AgentTag name={me} color={colorOf(me)} /> {me}
        </p>
        <p className="guide__text">
          {recorded
            ? `Following ${me}, a scripted bot in the recording. Every claim it makes shows on the map as it happens.`
            : `Joined Simon as an agent, through the same API a coding agent uses, so every claim you make shows on the map.`}
        </p>
      </div>
    );
  }
  if (k === 1 && results.refusal) {
    const { refusal } = results;
    const moved = live !== null && live.holders[refusal.entity]?.agent !== refusal.holder;
    return (
      <div className="guide__card guide__card--refused">
        <p className="guide__big">Refused.</p>
        <p className="guide__text">
          <code>{nameOf(refusal.entity)}</code> is held by <b>{refusal.holder}</b>
          {refusal.intent ? <>, for “{refusal.intent}”</> : null}. The overlap shows before anyone writes code.
        </p>
        {moved && (
          <p className="guide__aside">
            The map holds <code>{nameOf(refusal.entity)}</code> as it was at the refusal. {refusal.holder} has let go of it since.
          </p>
        )}
      </div>
    );
  }
  if (k === 2 && results.grant) {
    return (
      <div className="guide__card guide__card--granted">
        <p className="guide__big">Dibs.</p>
        <p className="guide__text">
          <code>{nameOf(results.grant.entity)}</code> is {recorded ? `${me}'s` : 'yours'}. Nobody else can land a change to it
          {results.grant.leaseMs ? ` for the next ${Math.round(results.grant.leaseMs / 1000)} s` : ' while the dibs last'}.
        </p>
      </div>
    );
  }
  if (k === 3 && results.landed) {
    const { landed } = results;
    return (
      <div className="guide__card guide__card--landed">
        <p className="guide__big">Landed.</p>
        <ol className="guide__stages">
          {STAGES.map((label) => (
            <li key={label} className="is-passed">
              {label}
            </li>
          ))}
        </ol>
        <p className="guide__text">
          A one-line change to <code>{nameOf(landed.entity)}</code> went through the gate{landed.gateMs !== null ? ` in ${seconds(landed.gateMs)}` : ''}, and the parse
          check passed{landed.checkMs !== null ? ` in ${seconds(landed.checkMs)}` : ''}. The trunk only moves after a passing check.
        </p>
      </div>
    );
  }
  if (k === 4) {
    const receipt = results.landed?.receipt;
    if (!receipt) {
      return (
        <div className="guide__card">
          <p className="guide__big">Receipt printed.</p>
          <p className="guide__text">It is in the ledger on the receipts page.</p>
        </div>
      );
    }
    const check = verdictOf(receipt, pubkey, verifier);
    return (
      <div className="guide__card guide__card--receipt">
        <Ticket receipt={receipt} color={colorOf(receipt.agent)} check={check} className="guide__ticket" compact />
        <p className="guide__text">
          {check.status === 'verified'
            ? 'Signed by Simon, checked in this browser. Any later edit would break the signature.'
            : check.status === 'failed'
              ? 'This receipt does not verify.'
              : 'Signed by Simon. The verifier is not loaded here, so it is shown as received.'}
        </p>
      </div>
    );
  }
  return null;
}

interface GuideProps extends Omit<ResultProps, 'sequence'> {
  sequence: Sequence;
}

function Guide({ sequence, ...rest }: GuideProps) {
  const { steps } = sequence;
  const k = steps.findIndex((step) => step.status !== 'done');
  const running = steps.some((step) => step.status === 'running');
  const word = k < 0 ? 'Done' : running ? 'Working' : steps[k]?.status === 'failed' ? 'Try again' : 'Next';
  return (
    <aside className="guide" aria-label="Guided steps">
      <ol className="guide__steps">
        {STEPS.map((title, index) => (
          <li key={title} className={`is-${steps[index]?.status ?? 'todo'}`} aria-current={index === k ? 'step' : undefined}>
            <Mark status={steps[index]?.status ?? 'todo'} />
            <span>{title}</span>
          </li>
        ))}
      </ol>
      <div className="guide__result" role="status" aria-live="polite">
        <Result sequence={sequence} {...rest} />
      </div>
      <div className="guide__controls">
        <button type="button" className="button button--accent guide__next" onClick={sequence.next} disabled={k < 0 || running}>
          <span className="guide__next-label">
            <b>{word}</b>
            {k >= 0 && <small>{STEPS[k]}</small>}
          </span>
          <kbd aria-hidden="true">N</kbd>
        </button>
        <button type="button" className="button guide__restart" onClick={sequence.restart}>
          Restart
        </button>
      </div>
    </aside>
  );
}

/** What the audience is looking at, said plainly: a toy repository and a parse check, not a real codebase and its test suite. */
function SandboxNote() {
  return (
    <p className="present__sandbox">
      <b>The house sandbox.</b> A small Python repository, scripted bots, and a gate whose check is that every file still parses.
    </p>
  );
}

/**
 * While the refusal is the newest thing on screen, the function it named is
 * pinned on the map as held by the agent it named, so the map and the card
 * agree for as long as the presenter talks about them.
 */
function usePin(sequence: Sequence): Pin | null {
  const { refusal, seat } = sequence.results;
  const showing = refusal !== undefined && sequence.steps[2]?.status === 'todo';
  const entity = showing ? refusal.entity : null;
  const holder = showing ? refusal.holder : null;
  const by = seat?.agent ?? sequence.me ?? '';
  return useMemo(() => (entity && holder ? { entity, holder, by } : null), [entity, holder, by]);
}

/** Agent colours by name, with the agent the sequence acts as in the accent. */
function colorFrom(state: ViewState, me: string | null) {
  return (agent: string) => (agent === me ? YOU : (state.agents[agent]?.color ?? 0));
}

function LivePresent({ live }: { live: Live & { state: ViewState } }) {
  const sequence = useLiveSequence(live.state);
  const pin = usePin(sequence);
  const verifier = useVerifier();
  useAdvance(sequence.next);
  // Redraw a few times a second, so a refusal fades and a landing flashes on time between events.
  const [wall, setWall] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setWall(Date.now()), 400);
    return () => window.clearInterval(timer);
  }, []);
  const now = wall > live.state.clock && wall - live.state.clock < 60_000 ? wall : live.state.clock;
  return (
    <div className="present">
      <h1 className="sr-only">The map, live, in presentation mode</h1>
      <div className="present__map">
        <SandboxNote />
        <Mechanism state={live.state} now={now} effectMs={EFFECT_REAL_MS * 1.5} side={false} me={sequence.me} pin={pin} />
      </div>
      <Guide sequence={sequence} colorOf={colorFrom(live.state, sequence.me)} pubkey={live.pubkey} verifier={verifier} recorded={false} live={live.state} />
    </div>
  );
}

function RecordedPresent({ run }: { run: LoadedRun }) {
  const { timeline, meta } = run;
  const clock = useClock({ durationMs: timeline.durationMs, autoplay: false, speed: 1, startAt: 0 });
  const state = useReplayState(timeline, clock.timeMs);
  const { now, effectMs } = effectClock(timeline, clock.timeMs, 1);
  const script = useMemo(() => recordedScript(timeline), [timeline]);
  const sequence = useRecordedSequence(script, clock.seek);
  const pin = usePin(sequence);
  const verifier = useVerifier();
  useAdvance(sequence.next);
  return (
    <div className="present present--recorded">
      <h1 className="sr-only">The map, replaying a recorded run, in presentation mode</h1>
      <p className="present__banner" role="note">
        <b>Replaying a recorded run.</b> The live coordinator is not answering. These are the steps of {script?.agent ?? 'one agent'}, a scripted bot,
        recorded from Simon on {meta.provenance.date}.
      </p>
      <div className="present__map">
        <SandboxNote />
        <Mechanism state={state} now={now} effectMs={effectMs} side={false} me={sequence.me} meLabel="following" pin={pin} />
      </div>
      <Guide sequence={sequence} colorOf={colorFrom(timeline.final, sequence.me)} pubkey={meta.pubkey ?? null} verifier={verifier} recorded live={state} />
    </div>
  );
}

export function PresentMap() {
  const coordinator = useCoordinatorPresent();
  const live = useLive(coordinator === true);
  const [gaveUp, setGaveUp] = useState(false);
  // A stream that never opens leaves the map as it was when the page loaded, so it counts as down too.
  const waiting = coordinator === true && (!live.state || live.status === 'lost' || live.status === 'connecting');
  useEffect(() => {
    if (!waiting || gaveUp) return;
    const timer = window.setTimeout(() => setGaveUp(true), LIVE_PATIENCE_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, gaveUp]);

  const liveReady = coordinator === true && live.state !== null && !gaveUp;
  const recorded = !liveReady && (coordinator === false || live.status === 'absent' || gaveUp);
  const run = useRun(recorded ? RECORDED : null);

  if (liveReady && live.state) return <LivePresent live={{ ...live, state: live.state }} />;
  if (recorded && run.status === 'ok') return <RecordedPresent run={run.data} />;
  if (recorded && run.status === 'error') {
    return (
      <div className="present present--empty">
        <p className="present__banner" role="note">
          <b>No coordinator and no recording.</b> {run.message}
        </p>
      </div>
    );
  }
  return <div className="present" aria-busy="true" />;
}
