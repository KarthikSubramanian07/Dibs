/**
 * Live mode: the same reducer, fed by the coordinator.
 *
 * The map starts from `GET /v1/map` and then follows
 * `GET /v1/events` (server-sent events). When no coordinator answers, which
 * is the normal case on the public static site, the status is "absent" and
 * the app shows recorded runs only.
 */

import { useEffect, useState } from 'react';

import { mapSnapshot, parseEventLine } from '../protocol/decode';
import { type DibsEvent, EVENT_TYPES, type Receipt } from '../protocol/types';
import { type ViewState, initialState, reduceAll } from '../state/reducer';
import { api } from './api';

export type LiveStatus = 'checking' | 'absent' | 'connecting' | 'live' | 'lost';

export interface Live {
  status: LiveStatus;
  state: ViewState | null;
  /** Base64 Ed25519 public key from `GET /v1/pubkey`, when the coordinator has one. */
  pubkey: string | null;
}

async function getJson(url: string, timeoutMs: number): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const text = await response.text();
  if (text.trimStart().startsWith('<')) throw new Error(`${url} is not an API`);
  return JSON.parse(text) as unknown;
}

/**
 * True when a coordinator answers at this origin.
 *
 * The static site ships a file at /v1/healthz that says `{"static":true}`.
 * A coordinator answers the same path itself. Asking for a path that always
 * exists means a static host never logs a failed request for it.
 */
export async function probeCoordinator(): Promise<boolean> {
  try {
    const response = await fetch(api('/v1/healthz'), { signal: AbortSignal.timeout(2500) });
    if (!response.ok) return false;
    const text = await response.text();
    return !text.trimStart().startsWith('<') && !text.includes('"static"');
  } catch {
    return false;
  }
}

function readPubkey(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of ['pubkey', 'public_key', 'key']) {
      if (typeof record[key] === 'string') return record[key];
    }
  }
  return null;
}

let probe: Promise<boolean> | undefined;

/** Whether a coordinator answers at this origin: null while the question is open. Asked once per page load. */
export function useCoordinatorPresent(): boolean | null {
  const [present, setPresent] = useState<boolean | null>(null);
  useEffect(() => {
    let current = true;
    probe ??= probeCoordinator();
    void probe.then((answer) => {
      if (current) setPresent(answer);
    });
    return () => {
      current = false;
    };
  }, []);
  return present;
}

/** Receipts already in the ledger when the page connects. */
function readLedger(value: unknown): Receipt[] {
  const list = Array.isArray(value) ? value : typeof value === 'object' && value !== null ? (value as Record<string, unknown>)['receipts'] : null;
  return Array.isArray(list) ? (list as Receipt[]) : [];
}

/**
 * Connects to the coordinator at this origin when `enabled` is true.
 * Events are applied in batches, once per animation frame.
 */
export function useLive(enabled: boolean): Live {
  const [live, setLive] = useState<Live>({ status: 'checking', state: null, pubkey: null });

  useEffect(() => {
    if (!enabled) return;
    let closed = false;
    let source: EventSource | null = null;
    let frame = 0;
    let buffer: DibsEvent[] = [];

    const flush = () => {
      frame = 0;
      const batch = buffer;
      buffer = [];
      setLive((current) => (current.state ? { ...current, status: 'live', state: reduceAll(current.state, batch) } : current));
    };
    const onEvent = (message: MessageEvent<string>) => {
      const event = parseEventLine(message.data);
      if (!event) return;
      buffer.push(event);
      if (frame === 0) frame = requestAnimationFrame(flush);
    };

    void (async () => {
      if (!(await probeCoordinator())) {
        if (!closed) setLive({ status: 'absent', state: null, pubkey: null });
        return;
      }
      try {
        const [rawMap, rawKey, rawLedger] = await Promise.all([
          getJson(api('/v1/map'), 5000),
          getJson(api('/v1/pubkey'), 5000).catch(() => null),
          getJson(api('/v1/receipts'), 5000).catch(() => null),
        ]);
        if (closed) return;
        const map = mapSnapshot(rawMap);
        // If the map says which event it reflects, resume after it. If not,
        // keep its entities and replay the whole stream on top, so nothing
        // is counted twice.
        const resumable = map.seq !== undefined;
        const start = initialState(resumable ? map : { ...map, holders: [] });
        const state = { ...start, receipts: resumable ? readLedger(rawLedger) : [] };
        setLive({ status: 'connecting', state, pubkey: readPubkey(rawKey) });
        source = new EventSource(api(`/v1/events?after=${resumable ? map.seq : 0}`));
        source.onopen = () => setLive((current) => ({ ...current, status: 'live' }));
        // The stream may send plain messages or name each one by event type. Listen for both.
        source.onmessage = onEvent;
        for (const type of EVENT_TYPES) source.addEventListener(type, onEvent as EventListener);
        source.onerror = () => setLive((current) => ({ ...current, status: 'lost' }));
      } catch {
        if (!closed) setLive({ status: 'absent', state: null, pubkey: null });
      }
    })();

    return () => {
      closed = true;
      source?.close();
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [enabled]);

  return enabled ? live : { status: 'absent', state: null, pubkey: null };
}
