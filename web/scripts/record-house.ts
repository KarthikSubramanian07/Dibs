/**
 * Records a stretch of a running `simon house` into a replayable run.
 *
 *   simon house --listen 127.0.0.1:7431 --bots 3 --seed 11 --dibs ../target/release/dibs &
 *   node scripts/record-house.ts --url http://127.0.0.1:7431 --seconds 90 --out public/data/runs/house
 *   simon check-trace public/data/runs/house/events.jsonl
 *
 * It reads the starting map, the public key and the event stream from
 * seq 1, and writes meta.json and events.jsonl in the shape every other run
 * uses. The coordinator, the gate and the receipts are real; the agents are
 * the house's scripted bots, which say so in every event they cause.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { summaryOf, updateIndex } from './run-index.ts';

function flag(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? (process.argv[at + 1] ?? fallback) : fallback;
}

/** Splits a server-sent event stream into the JSON payloads of its data lines. */
export function sseData(chunk: string): { payloads: string[]; rest: string } {
  const payloads: string[] = [];
  const blocks = chunk.split(/\r?\n\r?\n/);
  const rest = blocks.pop() ?? '';
  for (const block of blocks) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (data) payloads.push(data);
  }
  return { payloads, rest };
}

async function json(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

async function record(base: string, seconds: number): Promise<string[]> {
  const lines: string[] = [];
  const stop = AbortSignal.timeout(seconds * 1000);
  const response = await fetch(`${base}/v1/events?after=0`, { headers: { Accept: 'text/event-stream' }, signal: stop });
  if (!response.ok || !response.body) throw new Error(`the event stream answered ${response.status}`);
  const decoder = new TextDecoder();
  let rest = '';
  try {
    for await (const chunk of response.body) {
      const split = sseData(rest + decoder.decode(chunk as Uint8Array, { stream: true }));
      rest = split.rest;
      for (const payload of split.payloads) {
        try {
          JSON.parse(payload);
          lines.push(payload);
        } catch {
          // A heartbeat or a comment, not an event.
        }
      }
    }
  } catch (error) {
    if (!stop.aborted) throw error;
  }
  return lines;
}

if (import.meta.main) {
  const base = flag('url', 'http://127.0.0.1:7431').replace(/\/+$/, '');
  const seconds = Number(flag('seconds', '90'));
  const out = flag('out', 'public/data/runs/house');
  const [health, map, key] = await Promise.all([
    json(`${base}/v1/healthz`),
    json(`${base}/v1/map`),
    json(`${base}/v1/pubkey`).catch((): Record<string, unknown> => ({})),
  ]);
  const events = await record(base, seconds);
  // The run starts from the bare map: who holds what is rebuilt from the events.
  const bare: Record<string, unknown> = Object.fromEntries(Object.entries(map).filter(([name]) => !['holders', 'queue', 'agents', 'seq'].includes(name)));
  const entities = (Array.isArray(bare['entities']) ? bare['entities'] : []).map((entity) =>
    Object.fromEntries(Object.entries(entity as Record<string, unknown>).filter(([name]) => name !== 'holder')),
  );
  const first = events[0] ? (JSON.parse(events[0]) as { data?: { trunk?: string } }) : {};
  const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  const bots = new Set(events.map((line) => (JSON.parse(line) as { agent?: string }).agent).filter((name) => name?.startsWith('house-'))).size;
  const meta = {
    id: 'house',
    title: `${bots} scripted agents in the house sandbox`,
    arm: 'dibs',
    agents: bots,
    repo: 'pantry (the house sandbox)',
    task: 'Scripted house bots call dibs on functions of a small Python service, sometimes on a taken one, and land a one-line change through the gate. The coordinator, the gate and the receipts are real; the agents are scripts.',
    provenance: {
      kind: 'recorded',
      source: `simon house ${String(health['version'] ?? '')}`.trim(),
      commit,
      date: new Date().toISOString().slice(0, 10),
      command: `simon house --bots 3 --seed 11, then node scripts/record-house.ts --seconds ${seconds}`,
    },
    map: { ...bare, entities, trunk: first.data?.trunk ?? bare['trunk'] },
    ...(typeof (key['public_key'] ?? key['pubkey']) === 'string' ? { pubkey: String(key['public_key'] ?? key['pubkey']) } : {}),
  };
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'meta.json'), `${JSON.stringify(meta)}\n`);
  writeFileSync(join(out, 'events.jsonl'), `${events.join('\n')}\n`);
  updateIndex(join(dirname(out), 'index.json'), [summaryOf(meta as Parameters<typeof summaryOf>[0], events)]);
  console.log(`record-house: ${events.length} events from ${base} into ${out}`);
}
