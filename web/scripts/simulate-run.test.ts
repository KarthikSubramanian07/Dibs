import { createPublicKey, verify as edVerify } from 'node:crypto';

import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';

import { type Json, receiptHashInput } from '../src/protocol/canonical.ts';
import * as decode from '../src/protocol/decode.ts';
import type { DibsEvent, Receipt } from '../src/protocol/types.ts';
import { reduceAll, initialState } from '../src/state/reducer.ts';
import { armTotals, spend } from '../src/state/selectors.ts';
import { buildRepo, buildTasks, simulate } from './simulate-run.ts';

const OPTIONS = { seed: 7, agents: 8, tasksPerAgent: 4 } as const;
const dibs = simulate({ ...OPTIONS, arm: 'dibs' });
const plain = simulate({ ...OPTIONS, arm: 'plain' });

/** SPKI prefix for a raw 32-byte Ed25519 public key. */
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

describe('the fictional repository', () => {
  const map = buildRepo(7);

  it('has 15 files and about 150 entities, with unique ids and ordered line ranges', () => {
    expect(new Set(map.entities.map((entity) => entity.path)).size).toBe(15);
    expect(map.entities.length).toBeGreaterThanOrEqual(140);
    expect(map.entities.length).toBeLessThanOrEqual(160);
    expect(new Set(map.entities.map((entity) => entity.id)).size).toBe(map.entities.length);
    const lastLine = new Map<string, number>();
    for (const entity of map.entities) {
      expect(entity.id).toBe(`${entity.path}#${entity.kind}:${entity.name}`);
      expect(entity.end_line).toBeGreaterThanOrEqual(entity.start_line);
      expect(entity.start_line).toBeGreaterThan(lastLine.get(entity.path) ?? 0);
      lastLine.set(entity.path, entity.end_line);
    }
  });

  it('only couples entities that exist', () => {
    const ids = new Set(map.entities.map((entity) => entity.id));
    for (const [from, to] of map.edges ?? []) {
      expect(ids.has(from) && ids.has(to)).toBe(true);
      expect(from).not.toBe(to);
    }
  });

  it('gives both arms the same tasks', () => {
    expect(buildTasks(7, map, 8, 4)).toEqual(buildTasks(7, map, 8, 4));
    expect(buildTasks(7, map, 8, 4)).not.toEqual(buildTasks(8, map, 8, 4));
  });
});

describe('determinism', () => {
  it('writes the same bytes for the same options', () => {
    expect(JSON.stringify(simulate({ ...OPTIONS, arm: 'dibs' }))).toBe(JSON.stringify(dibs));
    expect(JSON.stringify(simulate({ ...OPTIONS, arm: 'plain' }))).toBe(JSON.stringify(plain));
  });

  it('changes with the seed', () => {
    expect(JSON.stringify(simulate({ ...OPTIONS, seed: 8, arm: 'dibs' }).events)).not.toBe(JSON.stringify(dibs.events));
  });
});

describe.each([
  ['dibs', dibs.events],
  ['plain', plain.events],
])('event stream of the %s arm', (_name, events) => {
  it('numbers events from 1 without gaps and never goes back in time', () => {
    events.forEach((event, index) => {
      expect(event.seq).toBe(index + 1);
      if (index > 0) expect(Date.parse(event.ts)).toBeGreaterThanOrEqual(Date.parse(events[index - 1]!.ts));
      expect(event.ts).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    });
  });

  it('opens with run.start and closes with run.end', () => {
    expect(events[0]?.type).toBe('run.start');
    expect(events.at(-1)?.type).toBe('run.end');
  });

  it('survives a round trip through events.jsonl', () => {
    const text = events.map((event) => JSON.stringify(event)).join('\n');
    expect(decode.parseEventLog(text)).toHaveLength(events.length);
  });

  it('is fully understood by the reducer', () => {
    expect(reduceAll(initialState(dibs.map), events).ignored).toBe(0);
  });
});

describe('protocol rules in the Dibs arm', () => {
  it('keeps claims exclusive and all or nothing, and only lands what the agent holds', () => {
    const holders = new Map<string, string>();
    for (const event of dibs.events) {
      const ids = event.entities ?? [];
      const agent = event.agent ?? '';
      if (event.type === 'claim.granted') {
        for (const id of ids) {
          expect(holders.has(id), `${id} granted twice at seq ${event.seq}`).toBe(false);
          holders.set(id, agent);
        }
      } else if (event.type === 'claim.released' || event.type === 'claim.expired') {
        for (const id of ids) {
          expect(holders.get(id)).toBe(agent);
          holders.delete(id);
        }
      } else if (event.type === 'claim.denied') {
        const named = decode.holders(event.data);
        for (const holder of named) {
          expect(holders.get(holder.entity)).toBe(holder.agent);
          expect(holder.agent).not.toBe(agent);
        }
        const suggestions = decode.strList(event.data, 'suggestions');
        expect(suggestions.length).toBeLessThanOrEqual(5);
        for (const id of suggestions) expect(holders.has(id)).toBe(false);
      } else if (event.type === 'land.submitted' || event.type === 'land.landed' || event.type === 'edit') {
        for (const id of ids) expect(holders.get(id), `${event.type} without dibs at seq ${event.seq}`).toBe(agent);
      } else if (event.type === 'edit.blocked') {
        for (const id of ids) expect(holders.get(id)).not.toBe(agent);
      } else if (event.type === 'claim.headsup') {
        expect(holders.get(ids[0]!)).toBe(agent);
        const coupled = decode.str(event.data, 'coupled')!;
        expect(holders.get(coupled)).toBe(decode.str(event.data, 'holder'));
        const edges = dibs.map.edges ?? [];
        expect(edges.some(([a, b]) => (a === ids[0] && b === coupled) || (b === ids[0] && a === coupled))).toBe(true);
      }
    }
    expect(holders.size).toBe(0);
  });

  it('lets one landing through the gate at a time', () => {
    let lastOutcome = -1;
    const waiting: DibsEvent[] = [];
    for (const event of dibs.events) {
      if (event.type === 'land.submitted') waiting.push(event);
      if (event.type === 'land.landed' || event.type === 'land.rejected') {
        const head = waiting.shift();
        expect(head?.agent).toBe(event.agent);
        expect(head?.data?.['commit']).toBe(event.data?.['commit']);
        expect(event.seq).toBeGreaterThan(lastOutcome);
        lastOutcome = event.seq;
      }
    }
    expect(waiting).toHaveLength(0);
  });

  it('announces the lease in run.start, as simon check-trace requires, and only in the Dibs arm', () => {
    const lease = (events: DibsEvent[]) => (events[0]?.data as Record<string, unknown> | undefined)?.['lease_ms'];
    expect(lease(dibs.events)).toBe(120_000);
    expect(lease(plain.events)).toBeUndefined();
  });

  it('releases a stalled claim when its lease runs out', () => {
    const expired = dibs.events.find((event) => event.type === 'claim.expired')!;
    const granted = [...dibs.events]
      .reverse()
      .find((event) => event.type === 'claim.granted' && event.agent === expired.agent && event.seq < expired.seq)!;
    expect(Date.parse(expired.ts) - Date.parse(granted.ts)).toBeGreaterThanOrEqual(120_000);
  });

  it('shows every kind of event the map has to draw', () => {
    const types = new Set(dibs.events.map((event) => event.type));
    for (const type of ['claim.denied', 'claim.queued', 'claim.headsup', 'claim.expired', 'edit.blocked', 'land.rejected', 'land.landed']) {
      expect(types.has(type), type).toBe(true);
    }
  });
});

describe('receipts', () => {
  const receipts = dibs.events.filter((event) => event.type === 'receipt.issued').map((event) => decode.receipt(event.data)!);
  const publicKey = createPublicKey({
    key: Buffer.concat([SPKI_ED25519, Buffer.from(dibs.pubkey, 'base64')]),
    format: 'der',
    type: 'spki',
  });

  it('issues one receipt per landing, numbered from 1', () => {
    expect(receipts).toHaveLength(dibs.events.filter((event) => event.type === 'land.landed').length);
    receipts.forEach((receipt, index) => expect(receipt.seq).toBe(index + 1));
  });

  it('chains each receipt to the one before it', () => {
    let prev = `b3:${'0'.repeat(64)}`;
    let trunk = dibs.map.trunk;
    for (const receipt of receipts) {
      expect(receipt.prev).toBe(prev);
      expect(receipt.trunk_before).toBe(trunk);
      prev = receipt.hash;
      trunk = receipt.trunk_after;
    }
  });

  it('hashes the canonical form with BLAKE3 and signs the raw hash with Ed25519', () => {
    for (const receipt of receipts) {
      const digest = blake3(new TextEncoder().encode(receiptHashInput(receipt as unknown as { [key: string]: Json })));
      expect(receipt.hash).toBe(`b3:${bytesToHex(digest)}`);
      expect(edVerify(null, digest, publicKey, Buffer.from(receipt.sig, 'base64'))).toBe(true);
      expect(receipt.key_id).toBe(`b3:${bytesToHex(blake3(Buffer.from(dibs.pubkey, 'base64')))}`);
    }
  });

  it('fails verification when a field is changed', () => {
    const tampered: Receipt = { ...receipts[0]!, intent: `${receipts[0]!.intent}!` };
    const digest = blake3(new TextEncoder().encode(receiptHashInput(tampered as unknown as { [key: string]: Json })));
    expect(`b3:${bytesToHex(digest)}`).not.toBe(tampered.hash);
    expect(edVerify(null, digest, publicKey, Buffer.from(tampered.sig, 'base64'))).toBe(false);
  });

  it('accounts for the agent spend between receipts', () => {
    const state = reduceAll(initialState(dibs.map), dibs.events);
    const total = spend(state);
    const receiptTotal = receipts.reduce((sum, receipt) => sum + receipt.cost.micro_usd, 0);
    expect(receiptTotal).toBeGreaterThan(0);
    expect(receiptTotal).toBeLessThanOrEqual(total.microUsd);
    for (const receipt of receipts) {
      for (const value of Object.values(receipt.cost)) {
        if (typeof value === 'number') expect(Number.isInteger(value)).toBe(true);
      }
    }
  });
});

describe('the plain Git arm', () => {
  it('has no claims, no pass and no receipts', () => {
    const types = new Set(plain.events.map((event) => event.type));
    for (const type of types) expect(type.startsWith('claim.') || type.startsWith('land.') || type === 'receipt.issued').toBe(false);
    expect(plain.pubkey).toBe('');
  });

  it('merges every branch once, at the end', () => {
    const merges = plain.events.filter((event) => event.type === 'merge.clean' || event.type === 'merge.conflict');
    expect(merges).toHaveLength(OPTIONS.agents);
    expect(new Set(merges.map((event) => event.agent)).size).toBe(OPTIONS.agents);
    const lastEdit = plain.events.findLast((event) => event.type === 'edit')!;
    expect(merges[0]!.seq).toBeGreaterThan(lastEdit.seq);
  });

  it('reports a conflict only where an earlier branch changed the same entity', () => {
    const merged = new Set<string>();
    const touched = new Map<string, Set<string>>();
    for (const event of plain.events) {
      if (event.type === 'edit') {
        const set = touched.get(event.agent!) ?? new Set<string>();
        for (const id of event.entities ?? []) set.add(id);
        touched.set(event.agent!, set);
      } else if (event.type === 'merge.conflict') {
        expect(event.entities!.length).toBeGreaterThan(0);
        for (const id of event.entities ?? []) expect(merged.has(id)).toBe(true);
      } else if (event.type === 'merge.clean') {
        for (const id of touched.get(event.agent!) ?? []) {
          expect(merged.has(id)).toBe(false);
          merged.add(id);
        }
      }
    }
  });

  it('reduces to totals that add up', () => {
    const totals = armTotals(reduceAll(initialState(plain.map), plain.events));
    expect(totals.conflicts + totals.landed).toBe(OPTIONS.agents);
    expect(totals.spend.inFlightMicroUsd).toBe(0);
    expect(totals.spend.landedMicroUsd + totals.spend.wastedMicroUsd).toBe(totals.spend.microUsd);
  });
});
