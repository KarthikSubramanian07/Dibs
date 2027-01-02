/**
 * Tolerant readers for event payloads.
 *
 * PROTOCOL section 8 names the fields of each event's `data` in prose, not as
 * a schema, so this module is the single place that commits to exact key
 * names. Each reader accepts the canonical key first and a short list of
 * plausible spellings after it, and returns a safe default instead of
 * throwing. A recorded run with a surprise in it should still replay.
 */

import type { DibsEvent, EntityRecord, FootprintEntry, HolderRecord, MapSnapshot, Receipt } from './types';

type Bag = Record<string, unknown> | undefined;

/** First string found under any of the keys. */
export function str(bag: Bag, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = bag?.[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/** First finite number found under any of the keys. */
export function num(bag: Bag, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = bag?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/** First array of strings found under any of the keys. */
export function strList(bag: Bag, ...keys: string[]): string[] {
  for (const key of keys) {
    const value = bag?.[key];
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  }
  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Milliseconds since the epoch for an RFC 3339 string, or NaN. */
export function parseTs(ts: string | undefined): number {
  return ts === undefined ? Number.NaN : Date.parse(ts);
}

/**
 * Holders of contested entities in a `claim.denied` event.
 * Canonical form: `data.holders = [{entity, agent, intent, expires_at}]`.
 * Also accepted: a map of entity id to agent name or to a holder object.
 */
export function holders(bag: Bag): HolderRecord[] {
  const raw = bag?.['holders'];
  const out: HolderRecord[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isRecord(item)) continue;
      const entity = str(item, 'entity', 'id');
      const agent = str(item, 'agent', 'holder');
      if (entity && agent) {
        out.push({ entity, agent, intent: str(item, 'intent'), expires_at: str(item, 'expires_at', 'expires') });
      }
    }
  } else if (isRecord(raw)) {
    for (const [entity, value] of Object.entries(raw)) {
      if (typeof value === 'string') out.push({ entity, agent: value });
      else if (isRecord(value)) {
        const agent = str(value, 'agent', 'holder');
        if (agent) out.push({ entity, agent, intent: str(value, 'intent'), expires_at: str(value, 'expires_at') });
      }
    }
  }
  return out;
}

/**
 * Footprint of a landing. Canonical form: `data.footprint = [{id, change}]`.
 * A bare list of entity ids is accepted and read as body changes.
 */
export function footprint(bag: Bag, fallbackEntities: string[] = []): FootprintEntry[] {
  const raw = bag?.['footprint'] ?? bag?.['entities'];
  const out: FootprintEntry[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') out.push({ id: item, change: 'body' });
      else if (isRecord(item)) {
        const id = str(item, 'id', 'entity');
        if (id) out.push({ id, change: str(item, 'change') ?? 'body' });
      }
    }
  }
  if (out.length === 0) return fallbackEntities.map((id) => ({ id, change: 'body' }));
  return out;
}

/** True when the value has the shape of a receipt (enough of it to display and verify). */
export function isReceipt(value: unknown): value is Receipt {
  return (
    isRecord(value) &&
    typeof value['seq'] === 'number' &&
    typeof value['hash'] === 'string' &&
    typeof value['agent'] === 'string' &&
    isRecord(value['check']) &&
    isRecord(value['cost']) &&
    Array.isArray(value['entities'])
  );
}

/**
 * The receipt carried by `receipt.issued`. Canonical form: `data.receipt`.
 * A receipt placed directly in `data` is accepted too.
 */
export function receipt(bag: Bag): Receipt | undefined {
  const nested = bag?.['receipt'];
  if (isReceipt(nested)) return nested;
  if (isReceipt(bag)) return bag;
  return undefined;
}

/** Cumulative counters carried by `cost.sample`. Missing counters read as undefined. */
export function costSample(bag: Bag): {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  microUsd?: number;
  model?: string;
} {
  return {
    inputTokens: num(bag, 'input_tokens'),
    outputTokens: num(bag, 'output_tokens'),
    cacheReadTokens: num(bag, 'cache_read_tokens'),
    microUsd: num(bag, 'micro_usd'),
    model: str(bag, 'model'),
  };
}

/** Coupling edges as `[from, to]` pairs. Objects `{from, to}` are accepted. */
export function edges(raw: unknown): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (Array.isArray(item) && typeof item[0] === 'string' && typeof item[1] === 'string') {
      out.push([item[0], item[1]]);
    } else if (isRecord(item)) {
      const from = str(item, 'from', 'a', 'source');
      const to = str(item, 'to', 'b', 'target');
      if (from && to) out.push([from, to]);
    }
  }
  return out;
}

/** Normalizes whatever `GET /v1/map` or a run's meta.json carries into a MapSnapshot. */
export function mapSnapshot(raw: unknown): MapSnapshot {
  if (!isRecord(raw)) return { entities: [] };
  const entities: EntityRecord[] = [];
  const rawEntities = raw['entities'];
  if (Array.isArray(rawEntities)) {
    for (const item of rawEntities) {
      if (!isRecord(item)) continue;
      const id = str(item, 'id');
      if (!id) continue;
      const parsed = parseEntityId(id);
      const start = num(item, 'start_line') ?? 1;
      entities.push({
        id,
        path: str(item, 'path') ?? parsed.path,
        kind: str(item, 'kind') ?? parsed.kind,
        name: str(item, 'name') ?? parsed.name,
        start_line: start,
        end_line: num(item, 'end_line') ?? start,
        refs: strList(item, 'refs'),
      });
    }
  }
  const trunkValue = raw['trunk'];
  const trunk = typeof trunkValue === 'string' ? trunkValue : isRecord(trunkValue) ? str(trunkValue, 'commit') : undefined;
  const agents: NonNullable<MapSnapshot['agents']> = [];
  for (const item of Array.isArray(raw['agents']) ? raw['agents'] : []) {
    if (!isRecord(item)) continue;
    const name = str(item, 'agent', 'name');
    if (name) agents.push({ name, color: num(item, 'color'), model: str(item, 'model') });
  }
  const queue: NonNullable<MapSnapshot['queue']> = [];
  for (const item of Array.isArray(raw['queue']) ? raw['queue'] : []) {
    if (!isRecord(item)) continue;
    const agent = str(item, 'agent');
    if (agent) queue.push({ agent, entities: strList(item, 'entities') });
  }
  return {
    trunk,
    seq: num(raw, 'seq'),
    entities,
    holders: holders(raw),
    edges: edges(raw['edges']),
    agents,
    queue,
  };
}

const KIND_MARK = /#(?:fn|type|macro|var|class|method|decl|file):/;

/**
 * Splits `<path>#<kind>:<name>` (PROTOCOL section 2) at the first `#` that a
 * known kind and a `:` follow: a path may contain `#`, and so does the name of
 * a private method (`method:A.#run`). An id that does not follow the grammar
 * is treated as a file-level entity so it still shows up.
 */
export function parseEntityId(id: string): { path: string; kind: string; name: string } {
  const mark = id.search(KIND_MARK);
  const hash = mark < 0 ? id.lastIndexOf('#') : mark;
  if (hash < 0) return { path: id, kind: 'file', name: '*' };
  const path = id.slice(0, hash);
  const rest = id.slice(hash + 1);
  const colon = rest.indexOf(':');
  if (colon < 0) return { path, kind: rest || 'file', name: '*' };
  return { path, kind: rest.slice(0, colon), name: rest.slice(colon + 1) };
}

/** The whole-file entity id for a path. */
export function fileEntityId(path: string): string {
  return `${path}#file:*`;
}

/** Parses one line of events.jsonl. Returns undefined for blank or malformed lines. */
export function parseEventLine(line: string): DibsEvent | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    if (!isRecord(value)) return undefined;
    const seq = value['seq'];
    const ts = value['ts'];
    const type = value['type'];
    if (typeof seq !== 'number' || typeof ts !== 'string' || typeof type !== 'string') return undefined;
    return {
      seq,
      ts,
      type,
      agent: typeof value['agent'] === 'string' ? value['agent'] : undefined,
      entities: strList(value, 'entities'),
      data: isRecord(value['data']) ? value['data'] : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Parses a whole events.jsonl document, dropping malformed lines and sorting by seq. */
export function parseEventLog(text: string): DibsEvent[] {
  const events: DibsEvent[] = [];
  for (const line of text.split('\n')) {
    const event = parseEventLine(line);
    if (event) events.push(event);
  }
  events.sort((a, b) => a.seq - b.seq);
  return events;
}
