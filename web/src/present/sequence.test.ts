import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { Reply } from '../playback/http';
import { buildTimeline } from '../playback/timeline';
import { mapSnapshot, parseEventLine } from '../protocol/decode';
import type { DibsEvent } from '../protocol/types';
import { type ViewState, initialState } from '../state/reducer';
import { type Env, type Seat, StepError, freeEntities, grab, heldByOthers, join, land, recordedScript, refuse } from './sequence';

const RUN = new URL('../../public/data/runs/house/', import.meta.url);
const meta = JSON.parse(readFileSync(new URL('meta.json', RUN), 'utf8')) as { map: unknown };
const events = readFileSync(new URL('events.jsonl', RUN), 'utf8')
  .split('\n')
  .map((line) => parseEventLine(line))
  .filter((event): event is DibsEvent => event !== undefined);
const timeline = buildTimeline(events, mapSnapshot(meta.map));

const TAKE = 'pantry/stock.py#fn:take';
const COUNT = 'pantry/stock.py#fn:count';
const ADD = 'pantry/stock.py#fn:add';
const SUMMARY = 'pantry/report.py#fn:summary';
const SEAT: Seat = { agent: 'visitor-wren', token: 't', color: 4 };

/** The sandbox map with the given claims, as the live board would hold it. */
function board(claims: Record<string, { agent: string; since: number }> = {}): ViewState {
  const base = initialState(mapSnapshot(meta.map));
  const holders = Object.fromEntries(Object.entries(claims).map(([id, claim]) => [id, { ...claim, intent: '', expiresAt: claim.since + 60_000 }]));
  return { ...base, holders };
}

const ok = (data: Record<string, unknown> = {}, status = 200, retryAfter: number | null = null): Reply => ({ status, data, retryAfter });
const no = (status: number, code: string, extra: Record<string, unknown> = {}, retryAfter: number | null = null): Reply => ({
  status,
  data: { error: { code, message: code, ...extra } },
  retryAfter,
});

/** A caller that answers from a script and records what it was asked, and a clock that only moves when the sequence waits. */
function fake(answers: Array<(method: string, path: string, body: unknown) => Reply>, state: () => ViewState | null) {
  const sent: Array<{ method: string; path: string; body: unknown }> = [];
  const notes: string[] = [];
  let clock = 0;
  const env: Env = {
    call: async (method, path, body) => {
      sent.push({ method, path, body });
      const answer = answers.shift();
      if (!answer) throw new Error(`no answer scripted for ${method} ${path}`);
      return answer(method, path, body);
    },
    state,
    wait: async (ms) => {
      clock += ms;
    },
    note: (text) => notes.push(text),
    now: () => clock,
  };
  return { env, sent, notes, waited: () => clock };
}

describe('picking targets from the live map', () => {
  it('puts the bots first, and the newest claim first among them', () => {
    const state = board({ [TAKE]: { agent: 'house-ada', since: 1 }, [COUNT]: { agent: 'house-lin', since: 5 }, [ADD]: { agent: 'visitor-otter', since: 9 } });
    expect(heldByOthers(state, SEAT.agent).map((item) => item.agent)).toEqual(['house-lin', 'house-ada', 'visitor-otter']);
    expect(heldByOthers(state, 'house-lin').map((item) => item.agent)).toEqual(['house-ada', 'visitor-otter']);
  });

  it('offers only free functions, the suggested ones first', () => {
    const state = { ...board({ [TAKE]: { agent: 'house-ada', since: 1 } }), queues: { [COUNT]: ['house-kay'] } };
    const free = freeEntities(state, [SUMMARY, TAKE]);
    expect(free[0]).toBe(SUMMARY);
    expect(free).not.toContain(TAKE);
    expect(free).not.toContain(COUNT);
    expect(free.every((id) => ['fn', 'method', 'var'].includes(state.entities[id]?.kind ?? ''))).toBe(true);
  });
});

describe('the live steps', () => {
  it('joins under a numbered name when the plain one is taken', async () => {
    const { env, sent } = fake([() => no(409, 'agent_exists'), (_m, _p, body) => ok({ agent: (body as { name: string }).name, token: 'k', color: 2 })], () => null);
    await expect(join(env)).resolves.toEqual({ agent: 'visitor-wren-2', token: 'k', color: 2 });
    expect(sent.map((item) => (item.body as { name: string }).name)).toEqual(['visitor-wren', 'visitor-wren-2']);
  });

  it('is refused by name, after handing back a function whose holder let go a moment before', async () => {
    let state = board({ [TAKE]: { agent: 'house-ada', since: 9 }, [COUNT]: { agent: 'house-lin', since: 1 } });
    const { env, sent, notes } = fake(
      [
        () => ok({ granted: [TAKE] }),
        () => {
          state = board({ [COUNT]: { agent: 'house-lin', since: 1 } });
          return ok();
        },
        () => no(409, 'claim_denied', { holders: [{ entity: COUNT, agent: 'house-lin', intent: 'count faster' }], suggestions: [ADD] }),
      ],
      () => state,
    );
    const refusal = await refuse(env, SEAT);
    expect(refusal).toEqual({ entity: COUNT, holder: 'house-lin', intent: 'count faster', suggestions: [ADD] });
    expect(sent.map((item) => `${item.method} ${item.path}`)).toEqual(['POST /v1/claims', 'DELETE /v1/claims', 'POST /v1/claims']);
    expect(notes.some((note) => note.includes('let go of take'))).toBe(true);
  });

  it('waits for a bot to call dibs when nobody holds anything, and says so at once', async () => {
    let state = board();
    const { env, notes } = fake([() => no(409, 'claim_denied', { holders: [{ entity: TAKE, agent: 'house-kay' }] })], () => state);
    const wait = env.wait;
    let waits = 0;
    env.wait = async (ms) => {
      waits += 1;
      if (waits === 3) state = board({ [TAKE]: { agent: 'house-kay', since: 3 } });
      await wait(ms);
    };
    await expect(refuse(env, SEAT)).resolves.toMatchObject({ entity: TAKE, holder: 'house-kay' });
    expect(notes[0]).toContain('Waiting for the next one');
  });

  it('asks Simon directly when the streamed map has stalled with nothing held', async () => {
    const { env, notes, sent } = fake([() => no(409, 'claim_denied', { holders: [{ entity: TAKE, agent: 'house-kay', intent: 'tidy' }] })], () => board());
    let asked = 0;
    env.snapshot = async () => {
      asked += 1;
      return board({ [TAKE]: { agent: 'house-kay', since: 3 } });
    };
    await expect(refuse(env, SEAT)).resolves.toMatchObject({ entity: TAKE, holder: 'house-kay' });
    expect(asked).toBe(1);
    expect(sent.map((item) => `${item.method} ${item.path}`)).toEqual(['POST /v1/claims']);
    // While it waits, the note counts down, so the step never looks frozen.
    expect(notes[0]).toMatch(/\(\d+ s left\)/);
  });

  it('gives up with a way forward when no bot holds anything for the whole limit', async () => {
    const { env } = fake([], () => board());
    await expect(refuse(env, SEAT, 2000)).rejects.toBeInstanceOf(StepError);
  });

  it('takes the next free function when another agent gets there first', async () => {
    const { env, sent } = fake([() => no(409, 'claim_denied'), () => ok({ lease_ms: 60000 })], () => board());
    const grant = await grab(env, SEAT, [SUMMARY]);
    expect((sent[0]?.body as { entities: string[] }).entities).toEqual([SUMMARY]);
    expect(grant.entity).not.toBe(SUMMARY);
    expect(grant.leaseMs).toBe(60000);
  });

  it('lands after calling dibs again when the lease ran out, and after the house asks for a pause', async () => {
    const receipt = { seq: 22, agent: SEAT.agent };
    const { env, sent, waited } = fake(
      [
        () => no(409, 'no_dibs'),
        () => ok({ granted: [ADD] }),
        () => no(429, 'rate_limited', {}, 3),
        () => no(422, 'land_rejected', { reason: 'merge_conflict' }),
        () => ok({ landed: true, receipt, gate_ms: 812, check_ms: 90 }),
      ],
      () => board(),
    );
    const landed = await land(env, SEAT, ADD);
    expect(landed).toMatchObject({ entity: ADD, gateMs: 812, checkMs: 90, receipt });
    expect(sent.map((item) => item.path)).toEqual(['/v1/house/land', '/v1/claims', '/v1/house/land', '/v1/house/land', '/v1/house/land']);
    expect(waited()).toBeGreaterThanOrEqual(3000);
  });

  it('lands another function when someone else took the one whose lease ran out', async () => {
    const { env, sent } = fake(
      [() => no(409, 'no_dibs'), () => no(409, 'claim_denied'), () => ok({ lease_ms: 60000 }), () => ok({ receipt: { seq: 3 } })],
      () => board({ [ADD]: { agent: 'visitor-otter', since: 1 } }),
    );
    const landed = await land(env, SEAT, ADD);
    expect(landed.entity).not.toBe(ADD);
    expect(sent.at(-1)?.body).toEqual({ entity: landed.entity });
  });
});

describe('the recorded sequence', () => {
  it('finds one bot refused, then granted, then landed with a receipt, in that order', () => {
    const script = recordedScript(timeline);
    expect(script).not.toBeNull();
    if (!script) return;
    expect(script.holder).not.toBe(script.agent);
    expect(script.holder).toMatch(/^house-/);
    expect(script.receipt.agent).toBe(script.agent);
    expect(script.receipt.entities.map((entry) => entry.id)).toContain(script.granted);
    const at = [...script.at];
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(script.at[1] < script.at[4]).toBe(true);
  });
});
