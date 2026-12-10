/**
 * Wire types from docs/PROTOCOL.md.
 *
 * These describe what the coordinator sends. They are deliberately loose
 * (`data` is an open record) because the dashboard must keep working when the
 * daemon adds a field or an event type. All interpretation of `data` happens
 * in one place, `decode.ts`, so a renamed field is a one-line fix.
 */

/** Entity kinds from PROTOCOL section 2. */
export type EntityKind = 'fn' | 'type' | 'macro' | 'var' | 'class' | 'method' | 'decl' | 'file';

/** One entity record as served by `GET /v1/map` and `dibs index`. */
export interface EntityRecord {
  id: string;
  path: string;
  kind: EntityKind | string;
  name: string;
  start_line: number;
  end_line: number;
  start_byte?: number;
  end_byte?: number;
  sig_hash?: string;
  body_hash?: string;
  refs?: string[];
}

/** One footprint entry from PROTOCOL section 3. */
export interface FootprintEntry {
  id: string;
  change: 'body' | 'sig' | 'add' | 'del' | string;
}

/** Event types from PROTOCOL section 8. */
export type EventType =
  | 'run.start'
  | 'run.end'
  | 'agent.join'
  | 'agent.leave'
  | 'claim.granted'
  | 'claim.denied'
  | 'claim.queued'
  | 'claim.released'
  | 'claim.expired'
  | 'claim.headsup'
  | 'edit'
  | 'edit.blocked'
  | 'land.submitted'
  | 'land.rejected'
  | 'land.landed'
  | 'merge.conflict'
  | 'merge.clean'
  | 'trunk.broken'
  | 'trunk.green'
  | 'receipt.issued'
  | 'cost.sample';

/** Every event type in PROTOCOL section 8, for code that has to subscribe to each by name. */
export const EVENT_TYPES: readonly EventType[] = [
  'run.start',
  'run.end',
  'agent.join',
  'agent.leave',
  'claim.granted',
  'claim.denied',
  'claim.queued',
  'claim.released',
  'claim.expired',
  'claim.headsup',
  'edit',
  'edit.blocked',
  'land.submitted',
  'land.rejected',
  'land.landed',
  'merge.conflict',
  'merge.clean',
  'trunk.broken',
  'trunk.green',
  'receipt.issued',
  'cost.sample',
];

/** One record of the event stream, exactly as it appears in events.jsonl. */
export interface DibsEvent {
  seq: number;
  /** RFC 3339 timestamp with milliseconds. */
  ts: string;
  type: EventType | (string & {});
  agent?: string;
  entities?: string[];
  data?: Record<string, unknown>;
}

/** Reasons the gate can reject a landing, PROTOCOL section 5. */
export type RejectReason = 'unclaimed' | 'stale' | 'merge_conflict' | 'check_failed';

/** The signed record of one landing, PROTOCOL section 7. Integers only. */
export interface Receipt {
  v: number;
  seq: number;
  prev: string;
  ts: string;
  agent: string;
  intent: string;
  trunk_before: string;
  trunk_after: string;
  entities: FootprintEntry[];
  check: { cmd: string; passed: boolean; duration_ms: number; log_hash: string };
  cost: {
    model: string;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    micro_usd: number;
    wall_ms: number;
  };
  rejected_before: number;
  key_id: string;
  hash: string;
  sig: string;
}

/** A holder as it appears in the map and in a denial. */
export interface HolderRecord {
  entity: string;
  agent: string;
  intent?: string;
  /** RFC 3339 time the lease runs out. */
  expires_at?: string;
}

/** `GET /v1/map`: the seating chart at one moment. */
export interface MapSnapshot {
  /** Trunk commit. */
  trunk?: string;
  /** Sequence number of the last event reflected in this snapshot, if the daemon reports it. */
  seq?: number;
  entities: EntityRecord[];
  holders?: HolderRecord[];
  /** Coupling edges: `[from, to]` means `from` uses `to`. */
  edges?: Array<[string, string]>;
  /** Agents present when the snapshot was taken. */
  agents?: Array<{ name: string; color?: number; model?: string }>;
  /** Requests waiting in line, in order. */
  queue?: Array<{ agent: string; entities: string[] }>;
}
