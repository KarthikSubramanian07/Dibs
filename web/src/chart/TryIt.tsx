/**
 * "Try it": a visitor joins the running Simon as an agent and calls dibs on
 * a function, through the same HTTP API the agents use (PROTOCOL section 9).
 * The claim shows up on the map through the event stream like anyone else's,
 * and a second visitor who reaches for the same function is turned away with
 * the holder's name and places to work instead.
 *
 * The bearer token lives in sessionStorage, so it belongs to this tab and is
 * gone when the tab closes. Leaving releases every claim.
 */

import { type FormEvent, useEffect, useMemo, useState } from 'react';

import { AgentTag } from '../components/AgentTag';
import * as decode from '../protocol/decode';
import type { HolderRecord } from '../protocol/types';
import { CROSS_ORIGIN, api } from '../playback/api';
import type { ViewState } from '../state/reducer';

interface Seat {
  agent: string;
  token: string;
  color: number;
}

type Outcome =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'granted'; entity: string; leaseMs: number | null; headsup: number }
  | { kind: 'denied'; entity: string; holders: HolderRecord[]; suggestions: string[] }
  | { kind: 'queued'; entity: string }
  | { kind: 'released'; entity: string }
  | { kind: 'landed'; entity: string; receiptSeq: number | null; gateMs: number | null }
  | { kind: 'rejected'; entity: string; reason: string }
  | { kind: 'error'; message: string };

const STORE = 'dibs-visitor';

/** Entity kinds a visitor is offered. */
const CALLABLE = new Set(['fn', 'method', 'function']);

function loadSeat(): Seat | null {
  try {
    const raw = sessionStorage.getItem(STORE);
    if (!raw) return null;
    const seat = JSON.parse(raw) as Partial<Seat>;
    return typeof seat.agent === 'string' && typeof seat.token === 'string' ? { agent: seat.agent, token: seat.token, color: Number(seat.color) || 0 } : null;
  } catch {
    return null;
  }
}

function saveSeat(seat: Seat | null): void {
  try {
    if (seat) sessionStorage.setItem(STORE, JSON.stringify(seat));
    else sessionStorage.removeItem(STORE);
  } catch {
    // Storage may be refused. The seat lasts until the page reloads.
  }
}

async function call(method: string, path: string, body: unknown, token?: string): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const response = await fetch(api(path), { method, headers, body: body === undefined ? null : JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === 'object' && parsed !== null) data = parsed as Record<string, unknown>;
  } catch {
    // Not JSON. The status code still says what happened.
  }
  return { status: response.status, data };
}

function errorOf(data: Record<string, unknown>): { code: string; message: string; bag: Record<string, unknown> } {
  const bag = typeof data['error'] === 'object' && data['error'] !== null ? (data['error'] as Record<string, unknown>) : data;
  return { code: String(bag['code'] ?? ''), message: String(bag['message'] ?? 'Simon said no.'), bag };
}

function randomName(): string {
  const words = ['otter', 'heron', 'lynx', 'wren', 'marten', 'ibis', 'kite', 'vole', 'tern', 'stoat'];
  const word = words[Math.floor(Math.random() * words.length)] ?? 'visitor';
  return `visitor-${word}-${Math.floor(Math.random() * 90 + 10)}`;
}

/** What `GET /v1/house` says, when this Simon runs the public sandbox. */
interface HouseInfo {
  bots: string[];
  botModel: string;
  leaseMs: number | null;
  landEveryMs: number | null;
}

let houseProbe: Promise<HouseInfo | null> | undefined;

function fetchHouse(): Promise<HouseInfo | null> {
  // Health says which mode Simon runs in; only a house Simon has /v1/house, so a plain one is never asked.
  houseProbe ??= call('GET', '/v1/healthz', undefined)
    .then(({ data }) => (data['mode'] === 'house' ? call('GET', '/v1/house', undefined) : null))
    .then((reply) => {
      if (!reply) return null;
      const { status, data } = reply;
      if (status !== 200 || data['mode'] !== 'house') return null;
      const limits = (typeof data['limits'] === 'object' && data['limits'] !== null ? data['limits'] : {}) as Record<string, unknown>;
      return {
        bots: Array.isArray(data['scripted_bots']) ? data['scripted_bots'].map(String) : [],
        botModel: String(data['bot_model'] ?? 'scripted'),
        leaseMs: typeof limits['lease_ms'] === 'number' ? limits['lease_ms'] : null,
        landEveryMs: typeof limits['visitor_land_every_ms'] === 'number' ? limits['visitor_land_every_ms'] : null,
      };
    })
    .catch(() => null);
  return houseProbe;
}

function nameOf(id: string): string {
  const parsed = decode.parseEntityId(id);
  return parsed.kind === 'file' ? parsed.path : parsed.name;
}

export function TryIt({ state }: { state: ViewState }) {
  const [seat, setSeat] = useState<Seat | null>(loadSeat);
  const [name, setName] = useState(randomName);
  const [target, setTarget] = useState('');
  const [intent, setIntent] = useState('');
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' });
  const [house, setHouse] = useState<HouseInfo | null>(null);

  useEffect(() => {
    let current = true;
    void fetchHouse().then((info) => {
      if (current) setHouse(info);
    });
    return () => {
      current = false;
    };
  }, []);

  // Functions in file order, free ones first, so the first choice is one that will be granted.
  const choices = useMemo(() => {
    // Functions and methods only: those are what the house can write a change to and land.
    const ids = state.files.flatMap((file) =>
      Object.values(state.entities)
        .filter((entity) => entity.path === file && CALLABLE.has(entity.kind))
        .map((entity) => entity.id),
    );
    const free = ids.filter((id) => !state.holders[id]);
    const held = ids.filter((id) => state.holders[id]);
    return { free, held };
  }, [state.files, state.entities, state.holders]);

  const mine = seat ? Object.entries(state.holders).filter(([, claim]) => claim.agent === seat.agent).map(([id]) => id) : [];
  const chosen = target || choices.free[0] || choices.held[0] || '';
  const landable = mine.find((id) => CALLABLE.has(decode.parseEntityId(id).kind));

  if (CROSS_ORIGIN) {
    return (
      <section className="panel tryit" aria-labelledby="tryit-title">
        <h2 className="panel__title" id="tryit-title">
          Try it
        </h2>
        <p className="panel__quiet">This page is reading a Simon at another address. Open the page that Simon serves itself to join and call dibs.</p>
      </section>
    );
  }

  const forget = () => {
    saveSeat(null);
    setSeat(null);
  };

  const join = async (event: FormEvent) => {
    event.preventDefault();
    setOutcome({ kind: 'busy' });
    try {
      const { status, data } = await call('POST', '/v1/agents', { name: name.trim(), model: 'a person, from the web page' });
      if (status !== 200 || typeof data['token'] !== 'string') {
        setOutcome({ kind: 'error', message: errorOf(data).message });
        return;
      }
      const next: Seat = { agent: String(data['agent'] ?? name), token: data['token'], color: Number(data['color']) || 0 };
      saveSeat(next);
      setSeat(next);
      setOutcome({ kind: 'idle' });
    } catch (error) {
      setOutcome({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  };

  const claim = async (entity: string) => {
    if (!seat || !entity) return;
    setTarget(entity);
    setOutcome({ kind: 'busy' });
    try {
      const { status, data } = await call('POST', '/v1/claims', { entities: [entity], intent: intent.trim() || 'trying Dibs from the web page', wait: false }, seat.token);
      if (status === 401) {
        forget();
        setOutcome({ kind: 'error', message: 'Simon no longer knows this seat (it may have restarted). Join again.' });
      } else if (status === 200) {
        const headsup = Array.isArray(data['headsup']) ? data['headsup'].length : 0;
        setOutcome({ kind: 'granted', entity, leaseMs: typeof data['lease_ms'] === 'number' ? data['lease_ms'] : null, headsup });
      } else if (status === 202) {
        setOutcome({ kind: 'queued', entity });
      } else if (status === 409) {
        const { bag } = errorOf(data);
        setOutcome({ kind: 'denied', entity, holders: decode.holders(bag), suggestions: decode.strList(bag, 'suggestions') });
      } else {
        setOutcome({ kind: 'error', message: errorOf(data).message });
      }
    } catch (error) {
      setOutcome({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  };

  const release = async (entity: string) => {
    if (!seat) return;
    setOutcome({ kind: 'busy' });
    try {
      const { status, data } = await call('DELETE', '/v1/claims', { entities: [entity] }, seat.token);
      setOutcome(status === 200 ? { kind: 'released', entity } : { kind: 'error', message: errorOf(data).message });
    } catch (error) {
      setOutcome({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  };

  const land = async (entity: string) => {
    if (!seat) return;
    setOutcome({ kind: 'busy' });
    try {
      const { status, data } = await call('POST', '/v1/house/land', { entity }, seat.token);
      if (status === 200) {
        const receipt = (typeof data['receipt'] === 'object' && data['receipt'] !== null ? data['receipt'] : {}) as Record<string, unknown>;
        setOutcome({
          kind: 'landed',
          entity,
          receiptSeq: typeof receipt['seq'] === 'number' ? receipt['seq'] : null,
          gateMs: typeof data['gate_ms'] === 'number' ? data['gate_ms'] : null,
        });
      } else if (status === 422) {
        const { bag, message } = errorOf(data);
        setOutcome({ kind: 'rejected', entity, reason: String(bag['reason'] ?? message) });
      } else {
        setOutcome({ kind: 'error', message: errorOf(data).message });
      }
    } catch (error) {
      setOutcome({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  };

  const leave = async () => {
    if (!seat) return;
    setOutcome({ kind: 'busy' });
    try {
      await call('DELETE', `/v1/agents/${encodeURIComponent(seat.agent)}`, undefined, seat.token);
    } catch {
      // Leaving is best effort. An abandoned seat's claims expire with their lease.
    }
    forget();
    setOutcome({ kind: 'idle' });
  };

  const busy = outcome.kind === 'busy';

  return (
    <section className="panel tryit" aria-labelledby="tryit-title">
      <header className="panel__head">
        <h2 className="panel__title" id="tryit-title">
          Try it
        </h2>
        {seat && (
          <button type="button" className="tryit__leave" onClick={() => void leave()} disabled={busy}>
            Leave
          </button>
        )}
      </header>

      {!seat ? (
        <form className="tryit__form" onSubmit={(event) => void join(event)}>
          <p className="panel__quiet">
            Join this Simon as an agent, the way a coding agent does, and call dibs on a function. Your claim shows up on the map for everyone
            watching.
          </p>
          {house && (
            <p className="tryit__house">
              This is a sandbox repository that resets when Simon restarts. {house.bots.length > 0 && `${house.bots.join(', ')} are scripted bots (${house.botModel}), not models.`}
            </p>
          )}
          <label className="tryit__field">
            <span>Your agent name</span>
            <input className="tryit__input" value={name} onChange={(event) => setName(event.target.value)} maxLength={40} required pattern="[A-Za-z0-9][A-Za-z0-9._\-]*" />
          </label>
          <button type="submit" className="button button--solid" disabled={busy}>
            Join as an agent
          </button>
        </form>
      ) : (
        <form
          className="tryit__form"
          onSubmit={(event) => {
            event.preventDefault();
            void claim(chosen);
          }}
        >
          <p className="tryit__me">
            <AgentTag name={seat.agent} color={seat.color} /> <b>{seat.agent}</b>
            {mine.length > 0 && <span className="tryit__holds"> holds {mine.map(nameOf).join(', ')}</span>}
          </p>
          <label className="tryit__field">
            <span>Function</span>
            <select className="select tryit__input" value={chosen} onChange={(event) => setTarget(event.target.value)}>
              <optgroup label="Free">
                {choices.free.map((id) => (
                  <option key={id} value={id}>
                    {nameOf(id)} ({decode.parseEntityId(id).path})
                  </option>
                ))}
              </optgroup>
              <optgroup label="Someone has dibs">
                {choices.held.map((id) => (
                  <option key={id} value={id}>
                    {nameOf(id)}, {state.holders[id]?.agent === seat.agent ? 'yours' : `held by ${state.holders[id]?.agent ?? 'someone'}`}
                  </option>
                ))}
              </optgroup>
            </select>
          </label>
          <label className="tryit__field">
            <span>What you would change</span>
            <input className="tryit__input" value={intent} onChange={(event) => setIntent(event.target.value)} maxLength={120} placeholder="tighten the loop" />
          </label>
          <div className="tryit__actions">
            <button type="submit" className="button button--solid" disabled={busy || !chosen}>
              Call dibs
            </button>
            {house && landable && (
              <button type="button" className="button" disabled={busy} onClick={() => void land(landable)}>
                Land {nameOf(landable)}
              </button>
            )}
            {mine.length > 0 && (
              <button type="button" className="button" disabled={busy} onClick={() => void Promise.all(mine.map((id) => release(id)))}>
                Release
              </button>
            )}
          </div>
        </form>
      )}

      <div className="tryit__result" role="status" aria-live="polite">
        {outcome.kind === 'granted' && (
          <p className="tryit__ok">
            <b>Dibs called</b> on <code>{nameOf(outcome.entity)}</code>.
            {outcome.leaseMs !== null && ` The lease runs ${Math.round(outcome.leaseMs / 1000)} s unless you act again.`}
            {outcome.headsup > 0 && ` ${outcome.headsup} coupled ${outcome.headsup === 1 ? 'function is' : 'functions are'} held by someone else, and they were told.`}
          </p>
        )}
        {outcome.kind === 'denied' && (
          <div className="tryit__no">
            <p>
              <b>Already called</b>
              {outcome.holders[0] ? (
                <>
                  {' '}
                  by <b>{outcome.holders[0].agent}</b>
                  {outcome.holders[0].intent ? ` (${outcome.holders[0].intent})` : ''}.
                </>
              ) : (
                '.'
              )}{' '}
              Nobody waits: here is free work nearby.
            </p>
            {outcome.suggestions.length > 0 && (
              <p className="tryit__suggest">
                {outcome.suggestions.map((id) => (
                  <button key={id} type="button" className="tryit__chip" onClick={() => void claim(id)} disabled={busy}>
                    {nameOf(id)}
                  </button>
                ))}
              </p>
            )}
          </div>
        )}
        {outcome.kind === 'queued' && <p>In line for {nameOf(outcome.entity)}.</p>}
        {outcome.kind === 'landed' && (
          <p className="tryit__ok">
            <b>Landed.</b> The house wrote a one-line change to <code>{nameOf(outcome.entity)}</code>, the gate merged it and ran the check
            {outcome.gateMs !== null && ` in ${(outcome.gateMs / 1000).toFixed(1)} s`}
            {outcome.receiptSeq !== null && `, and receipt No. ${outcome.receiptSeq} is in the ledger`}. Your dibs were released.
          </p>
        )}
        {outcome.kind === 'rejected' && (
          <p className="tryit__err">
            The gate sent it back: {outcome.reason.replaceAll('_', ' ')}. Nothing reached the trunk.
          </p>
        )}
        {outcome.kind === 'released' && <p>Released {nameOf(outcome.entity)}. It is free for anyone now.</p>}
        {outcome.kind === 'error' && <p className="tryit__err">{outcome.message}</p>}
      </div>
    </section>
  );
}
