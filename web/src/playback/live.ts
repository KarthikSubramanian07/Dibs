/**
 * The connection behind live mode: one map from `GET /v1/map`, then the
 * event stream from the event the map was taken at.
 *
 * A stream that ends is opened again after the last event seen, with a
 * growing pause in between. Simon may have restarted in the meantime, and
 * then its event numbers can begin again at 1, its map is another one and so
 * may be its key. `started` in `GET /v1/healthz` tells, so it is compared
 * each time a stream opens, and nothing from the stream is shown before. On
 * a difference everything is read again.
 */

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
  /** Why there is no state although a coordinator answers. It is asked again. */
  problem: string | null;
}

export interface LiveOptions {
  /** Read every receipt in the ledger and not just the newest. On a long run that is many megabytes. */
  wholeLedger: boolean;
}

const READ_MS = 5000;
/** A whole ledger takes as long as its size and the network make it. */
const LEDGER_MS = 60_000;
const FIRST_PAUSE_MS = 1000;
const LONGEST_PAUSE_MS = 30_000;
/** A stream that lasted this long was a working one, so the next pause is short again. */
const STEADY_MS = 10_000;

async function getJson(url: string, timeoutMs: number): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const text = await response.text();
  if (text.trimStart().startsWith('<')) throw new Error(`${url} is not an API`);
  return JSON.parse(text) as unknown;
}

interface Health {
  /** When this process of the coordinator started, or null if it does not say. */
  started: string | null;
  receipts: number;
}

/**
 * The health of the coordinator at this origin, or null when there is none.
 *
 * The static site ships a file at /v1/healthz that says `{"static":true}`.
 * A coordinator answers the same path itself. Asking for a path that always
 * exists means a static host never logs a failed request for it.
 */
export async function readHealth(): Promise<Health | null> {
  try {
    const response = await fetch(api('/v1/healthz'), { signal: AbortSignal.timeout(2500) });
    if (!response.ok) return null;
    const text = await response.text();
    if (text.trimStart().startsWith('<') || text.includes('"static"')) return null;
    const value = JSON.parse(text) as Record<string, unknown> | null;
    return {
      started: typeof value?.['started'] === 'string' ? value['started'] : null,
      receipts: typeof value?.['receipts'] === 'number' ? value['receipts'] : 0,
    };
  } catch {
    return null;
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

function readLedger(value: unknown): Receipt[] {
  const list = Array.isArray(value) ? value : typeof value === 'object' && value !== null ? (value as Record<string, unknown>)['receipts'] : null;
  if (!Array.isArray(list)) throw new Error('the answer is not a list of receipts');
  return list as Receipt[];
}

/** The receipts the page starts with. Read after the map, so that none is missing between the two. */
async function startReceipts(health: Health, wholeLedger: boolean): Promise<Pick<ViewState, 'receipts' | 'earlierReceipts'>> {
  if (wholeLedger) return { receipts: readLedger(await getJson(api('/v1/receipts'), LEDGER_MS)), earlierReceipts: 0 };
  try {
    const receipts = health.receipts > 0 ? readLedger(await getJson(api(`/v1/receipts?after=${health.receipts - 1}`), READ_MS)) : [];
    return { receipts, earlierReceipts: receipts[0] ? receipts[0].seq - 1 : health.receipts };
  } catch {
    return { receipts: [], earlierReceipts: health.receipts };
  }
}

type Update = (change: (current: Live) => Live) => void;

export const NOT_CONNECTED: Live = { status: 'checking', state: null, pubkey: null, problem: null };

/**
 * Connects to the coordinator at this origin and reports every change until
 * the returned function is called. Events are applied in batches, once per
 * animation frame.
 */
export function follow({ wholeLedger }: LiveOptions, update: Update): () => void {
  let closed = false;
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame = 0;
  let buffer: DibsEvent[] = [];
  let failures = 0;
  let health: Health | null = null;
  /** The event to continue after, once there is a state to add to. */
  let cursor: number | null = null;

  const disconnect = () => {
    source?.close();
    source = null;
    if (frame !== 0) cancelAnimationFrame(frame);
    frame = 0;
  };

  const retry = (action: () => void) => {
    const pause = Math.min(LONGEST_PAUSE_MS, FIRST_PAUSE_MS * 2 ** failures);
    failures += 1;
    clearTimeout(timer);
    timer = setTimeout(action, pause);
  };

  const flush = () => {
    frame = 0;
    const batch = buffer;
    buffer = [];
    cursor = Math.max(cursor ?? 0, batch.at(-1)?.seq ?? 0);
    update((current) => (current.state ? { ...current, status: 'live', state: reduceAll(current.state, batch) } : current));
  };

  const open = (after: number) => {
    disconnect();
    // What was received and not yet shown is asked for again.
    buffer = [];
    const stream = new EventSource(api(`/v1/events?after=${after}`));
    source = stream;
    let openedAt = Number.POSITIVE_INFINITY;
    let checked = false;
    let ended = false;

    const lose = () => {
      if (source !== stream) return;
      if (buffer.length > 0 && checked) flush();
      disconnect();
      if (Date.now() - openedAt >= STEADY_MS) failures = 0;
      update((current) => ({ ...current, status: 'lost' }));
      retry(() => open(cursor ?? after));
    };
    const onEvent = (message: MessageEvent<string>) => {
      const event = parseEventLine(message.data);
      if (!event) return;
      buffer.push(event);
      if (checked) show();
    };
    const show = () => {
      if (frame === 0) frame = requestAnimationFrame(flush);
    };

    stream.onopen = () => {
      openedAt = Date.now();
      void readHealth().then((now) => {
        if (source !== stream) return;
        if (!now) {
          lose();
          return;
        }
        if (now.started !== health?.started) {
          disconnect();
          void start();
          return;
        }
        checked = true;
        update((current) => ({ ...current, status: 'live' }));
        if (ended) lose();
        else if (buffer.length > 0) show();
      });
    };
    // The stream may send plain messages or name each one by event type. Listen for both.
    stream.onmessage = onEvent;
    for (const type of EVENT_TYPES) stream.addEventListener(type, onEvent as EventListener);
    stream.onerror = () => {
      if (openedAt === Number.POSITIVE_INFINITY || checked) {
        lose();
        return;
      }
      // It sent something and ended before the check came back. Keep what it
      // sent until then, or a stream that is always short would never get on.
      ended = true;
      stream.close();
    };
  };

  const start = async () => {
    const first = cursor === null && failures === 0;
    health = await readHealth();
    if (closed) return;
    try {
      if (!health) throw new Error('no answer');
      const [rawMap, rawKey] = await Promise.all([getJson(api('/v1/map'), READ_MS), getJson(api('/v1/pubkey'), READ_MS).catch(() => null)]);
      const map = mapSnapshot(rawMap);
      // If the map says which event it reflects, resume after it. If not,
      // keep its entities and replay the whole stream on top, so nothing
      // is counted twice.
      const state =
        map.seq === undefined ? initialState({ ...map, holders: [] }) : { ...initialState(map), ...(await startReceipts(health, wholeLedger)) };
      if (closed) return;
      update(() => ({ status: 'connecting', state, pubkey: readPubkey(rawKey), problem: null }));
      cursor = map.seq ?? 0;
      open(cursor);
    } catch {
      if (closed) return;
      if (!wholeLedger && first) {
        update(() => ({ ...NOT_CONNECTED, status: 'absent' }));
        return;
      }
      update((current) => ({ ...current, status: 'lost', problem: 'Simon did not send what this page needs in time.' }));
      retry(() => void start());
    }
  };
  void start();

  return () => {
    closed = true;
    clearTimeout(timer);
    disconnect();
  };
}
