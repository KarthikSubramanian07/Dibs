import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Receipt } from '../protocol/types';
import { type Live, NOT_CONNECTED, follow } from './live';

/** A stand-in for Simon: the routes live mode reads, and a stream the test drives. */
const simon = {
  up: true,
  started: 'first',
  seq: 10,
  receipts: 3,
  ledgerFails: false,
};
let asked: string[] = [];
let streams: FakeStream[] = [];
let live: Live;
let stop: () => void;

class FakeStream {
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    streams.push(this);
  }
  addEventListener() {
    // Every event comes as a plain message here.
  }
  close() {
    this.closed = true;
  }
  send(seq: number) {
    this.onmessage?.({ data: JSON.stringify({ seq, ts: '2026-12-10T08:00:00.000Z', type: 'agent.join', agent: `agent-${seq}`, data: {} }) });
  }
}

const receipt = (seq: number) => ({ seq, hash: `b3:${simon.started}-${seq}` }) as Receipt;

function answer(url: string): unknown {
  const { pathname, searchParams } = new URL(url, 'http://simon');
  switch (pathname) {
    case '/v1/healthz':
      return { ok: true, started: simon.started, receipts: simon.receipts };
    case '/v1/map':
      return { seq: simon.seq, trunk: simon.started, entities: [] };
    case '/v1/pubkey':
      return { public_key: `key of ${simon.started}` };
    case '/v1/receipts': {
      if (simon.ledgerFails) return null;
      const after = Number(searchParams.get('after') ?? 0);
      return { receipts: Array.from({ length: simon.receipts - after }, (_, index) => receipt(after + index + 1)) };
    }
    default:
      return null;
  }
}

beforeEach(() => {
  Object.assign(simon, { up: true, started: 'first', seq: 10, receipts: 3, ledgerFails: false });
  asked = [];
  streams = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.stubGlobal('EventSource', FakeStream);
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  vi.stubGlobal('fetch', (url: string) => {
    asked.push(url);
    const body = simon.up ? answer(url) : null;
    return Promise.resolve(new Response(JSON.stringify(body), { status: body === null ? 502 : 200 }));
  });
});

afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const stream = () => streams.at(-1)!;

async function connect(wholeLedger = false) {
  live = NOT_CONNECTED;
  stop = follow({ wholeLedger }, (change) => {
    live = change(live);
  });
  await wait(20);
}

async function connected(wholeLedger = false) {
  await connect(wholeLedger);
  stream().onopen?.();
  await wait(20);
  expect(live.status).toBe('live');
}

describe('a live connection', () => {
  it('continues after the last event when the stream drops', async () => {
    await connected();
    expect(stream().url).toBe('/v1/events?after=10');
    stream().send(11);
    stream().send(12);
    stream().onerror?.();
    expect(live).toMatchObject({ status: 'lost', state: { seq: 12 } });
    await wait(1000);
    expect(streams).toHaveLength(2);
    expect(stream().url).toBe('/v1/events?after=12');
    stream().onopen?.();
    stream().send(13);
    await wait(20);
    expect(live).toMatchObject({ status: 'live', state: { seq: 13 } });
    expect(asked.filter((url) => url === '/v1/map')).toHaveLength(1);
  });

  it('reads everything again when Simon has restarted, although the events count from 1 again', async () => {
    await connected();
    stream().onerror?.();
    Object.assign(simon, { started: 'second', seq: 2, receipts: 1 });
    await wait(1000);
    stream().onopen?.();
    await wait(20);
    expect(live).toMatchObject({ pubkey: 'key of second', state: { seq: 2, trunk: { commit: 'second' }, receipts: [{ hash: 'b3:second-1' }] } });
    expect(stream().url).toBe('/v1/events?after=2');
    stream().onopen?.();
    stream().send(3);
    await wait(20);
    expect(live).toMatchObject({ status: 'live', state: { seq: 3 } });
    expect(streams.filter((item) => !item.closed)).toHaveLength(1);
  });

  it('keeps trying, less and less often, while a proxy answers for Simon', async () => {
    await connected();
    simon.up = false;
    // A browser gives up for good on an answer that is not a stream.
    for (const pause of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
      const before = streams.length;
      stream().onerror?.();
      expect(live.status).toBe('lost');
      await wait(pause - 1);
      expect(streams).toHaveLength(before);
      await wait(1);
      expect(streams).toHaveLength(before + 1);
    }
    simon.up = true;
    stream().onopen?.();
    await wait(20);
    expect(live.status).toBe('live');
  });

  it('does not say Live, or show an event, before it knows which Simon the stream is from', async () => {
    await connect();
    Object.assign(simon, { started: 'second', seq: 40 });
    stream().onopen?.();
    stream().send(41);
    expect(live).toMatchObject({ status: 'connecting', state: { seq: 10 } });
    await wait(20);
    expect(live).toMatchObject({ status: 'connecting', state: { seq: 40, trunk: { commit: 'second' } } });
  });

  it('keeps what a stream sent that ended before the check came back', async () => {
    await connect();
    stream().onopen?.();
    stream().send(11);
    stream().onerror?.();
    expect(live).toMatchObject({ status: 'connecting', state: { seq: 10 } });
    await wait(20);
    expect(live).toMatchObject({ status: 'lost', state: { seq: 11 } });
    await wait(1000);
    expect(stream().url).toBe('/v1/events?after=11');
  });

  it('reads only the newest receipt, and says how many came before', async () => {
    await connected();
    expect(asked.filter((url) => url.startsWith('/v1/receipts'))).toEqual(['/v1/receipts?after=2']);
    expect(live.state).toMatchObject({ receipts: [{ seq: 3 }], earlierReceipts: 2 });
  });

  it('reads the whole ledger when asked, and never shows an empty one in its place', async () => {
    simon.ledgerFails = true;
    await connect(true);
    expect(live).toMatchObject({ status: 'lost', state: null });
    expect(live.problem).toBeTruthy();
    simon.ledgerFails = false;
    await wait(1020);
    expect(live).toMatchObject({ status: 'connecting', problem: null, state: { receipts: [{ seq: 1 }, { seq: 2 }, { seq: 3 }], earlierReceipts: 0 } });
  });

  it('stops for good when it is told to', async () => {
    await connected();
    const last = stream();
    last.onerror?.();
    stop();
    await wait(60_000);
    expect(stream()).toBe(last);
    expect(last.closed).toBe(true);
  });
});
