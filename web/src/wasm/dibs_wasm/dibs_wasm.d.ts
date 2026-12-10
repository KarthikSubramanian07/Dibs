/* tslint:disable */
/* eslint-disable */

/** Which check failed. */
export type FailureCode =
| "malformed"
| "hash_mismatch"
| "key_mismatch"
| "bad_signature"
| "seq_gap"
| "prev_mismatch";

/** One failed check. */
export interface Failure {
    code: FailureCode;
    /** A sentence for people. */
    message: string;
}

/** The result for one receipt. */
export interface Verdict {
    /** Position in the input, from zero. */
    index: number;
    /** The receipt's seq, or null if the entry could not be read. */
    seq: number | null;
    /** The receipt's hash member, or null if the entry could not be read. */
    hash: string | null;
    /** True when no check failed. */
    ok: boolean;
    /** Every failed check, in the order: shape, hash, key, signature, sequence, link. */
    failures: Failure[];
}

/** The result for a ledger. */
export interface LedgerReport {
    /** True when every receipt passed every check. An empty ledger is ok. */
    ok: boolean;
    count: number;
    first_seq: number | null;
    last_seq: number | null;
    /** True when the first receipt's prev is all zeros: the ledger starts at the beginning of the chain. */
    from_genesis: boolean;
    /** Hash of the last receipt when ok, otherwise null. */
    head: string | null;
    /** Id of the key the ledger was checked against. */
    key_id: string;
    first_failure: (Failure & { index: number; seq: number | null }) | null;
    /** One verdict per receipt, in input order. */
    verdicts: Verdict[];
}



/**
 * The canonical form of a receipt without `hash` and `sig`: the exact text
 * that is hashed. Throws if the text is not a JSON object or holds
 * something the canonical form refuses (a float, a duplicate key).
 */
export function canonical_form(receipt_json: string): string;

/**
 * Recompute a receipt's hash from its content: `b3:` and 64 hex characters.
 * Throws in the same cases as `canonical_form`.
 */
export function hash_receipt(receipt_json: string): string;

/**
 * The key id receipts carry for a public key: `b3:` and the hex BLAKE3 hash
 * of the 32 key bytes. Throws if the public key is unusable.
 */
export function key_id(public_key_b64: string): string;

/**
 * Verify a ledger: every receipt on its own, and the chain between them.
 *
 * `ledger` is either a JSON array of receipts or JSON Lines, one receipt
 * per line. Throws if the public key is unusable or if the text starts like
 * an array but is not one.
 */
export function verify_ledger(ledger: string, public_key_b64: string): LedgerReport;

/**
 * Verify one receipt: shape, content hash, key id and signature.
 *
 * `receipt_json` is the receipt as JSON text. `public_key_b64` is the
 * coordinator's Ed25519 public key in base64, as `GET /v1/pubkey` returns
 * it. Throws only if the public key is unusable.
 */
export function verify_receipt(receipt_json: string, public_key_b64: string): Verdict;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly canonical_form: (a: number, b: number) => [number, number, number, number];
    readonly hash_receipt: (a: number, b: number) => [number, number, number, number];
    readonly key_id: (a: number, b: number) => [number, number, number, number];
    readonly verify_ledger: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly verify_receipt: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
