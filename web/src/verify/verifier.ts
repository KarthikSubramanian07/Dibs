/**
 * The receipt verifier, behind a small interface.
 *
 * Verification is done by the Rust verifier compiled to WebAssembly
 * (crates/dibs-wasm, built with `wasm-pack --target web`). The package is
 * expected at `src/wasm/dibs_wasm/`. It is built by another part of the
 * repository and may not be there, so it is looked up at build time with a
 * glob: when the package is missing the site still builds, and the Receipts
 * view says "verifier not loaded" instead of pretending to have checked
 * anything.
 *
 * There is deliberately no JavaScript fallback verifier. The claim the page
 * makes is that the browser runs the same code as the command line tool.
 */

/** One failed check, as the verifier reports it. */
export interface Failure {
  /** "malformed", "hash_mismatch", "key_mismatch", "bad_signature", "seq_gap" or "prev_mismatch". */
  code: string;
  /** A sentence for people. */
  message: string;
}

/** The result for one receipt. */
export interface Verdict {
  index: number;
  seq: number | null;
  hash: string | null;
  ok: boolean;
  failures: Failure[];
}

/** The result for a ledger. */
export interface LedgerReport {
  ok: boolean;
  count: number;
  first_seq: number | null;
  last_seq: number | null;
  from_genesis: boolean;
  head: string | null;
  key_id: string;
  first_failure: (Failure & { index: number; seq: number | null }) | null;
  verdicts: Verdict[];
}

export interface ReceiptVerifier {
  /** Checks one receipt: shape, content hash, key id and signature. */
  verifyReceipt(receiptJson: string, publicKeyB64: string): Verdict;
  /** Checks every receipt and the chain between them. Takes a JSON array or JSON Lines. */
  verifyLedger(ledger: string, publicKeyB64: string): LedgerReport;
  /** The exact text that is hashed. Throws if the receipt has no canonical form. */
  canonicalForm(receiptJson: string): string;
  /** The hash recomputed from the receipt's content. Throws like `canonicalForm`. */
  hashReceipt(receiptJson: string): string;
}

export type VerifierState =
  | { status: 'loading' }
  /** The WebAssembly package was not present when the site was built. */
  | { status: 'absent' }
  /** The package is present but did not start. */
  | { status: 'failed'; message: string }
  | { status: 'ready'; verifier: ReceiptVerifier };

/** The exports of the wasm-pack `--target web` module that this site uses. */
export interface WasmExports {
  default: (input?: unknown) => Promise<unknown>;
  verify_receipt: (receiptJson: string, publicKeyB64: string) => unknown;
  verify_ledger: (ledger: string, publicKeyB64: string) => unknown;
  canonical_form: (receiptJson: string) => string;
  hash_receipt: (receiptJson: string) => string;
}

const REQUIRED = ['verify_receipt', 'verify_ledger', 'canonical_form', 'hash_receipt'] as const;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isVerdict(value: unknown): value is Verdict {
  return typeof value === 'object' && value !== null && typeof (value as Verdict).ok === 'boolean' && Array.isArray((value as Verdict).failures);
}

function isLedgerReport(value: unknown): value is LedgerReport {
  return typeof value === 'object' && value !== null && typeof (value as LedgerReport).ok === 'boolean' && Array.isArray((value as LedgerReport).verdicts);
}

/**
 * Wraps the raw exports. A call that throws (for example on an unusable
 * public key) or returns something unexpected becomes a failed result with
 * the code "verifier_error", so a view never shows a success it did not get.
 */
export function adaptModule(module: Partial<WasmExports>): ReceiptVerifier {
  for (const name of REQUIRED) {
    if (typeof module[name] !== 'function') throw new Error(`the verifier package has no ${name} export`);
  }
  const exports = module as WasmExports;
  const failed = (message: string): Verdict => ({
    index: 0,
    seq: null,
    hash: null,
    ok: false,
    failures: [{ code: 'verifier_error', message }],
  });
  return {
    verifyReceipt(receiptJson, publicKeyB64) {
      try {
        const verdict = exports.verify_receipt(receiptJson, publicKeyB64);
        return isVerdict(verdict) ? verdict : failed('the verifier returned something that is not a verdict');
      } catch (error) {
        return failed(errorText(error));
      }
    },
    verifyLedger(ledger, publicKeyB64) {
      const broken = (message: string): LedgerReport => ({
        ok: false,
        count: 0,
        first_seq: null,
        last_seq: null,
        from_genesis: false,
        head: null,
        key_id: '',
        first_failure: { code: 'verifier_error', message, index: 0, seq: null },
        verdicts: [],
      });
      try {
        const report = exports.verify_ledger(ledger, publicKeyB64);
        return isLedgerReport(report) ? report : broken('the verifier returned something that is not a report');
      } catch (error) {
        return broken(errorText(error));
      }
    },
    canonicalForm: (receiptJson) => exports.canonical_form(receiptJson),
    hashReceipt: (receiptJson) => exports.hash_receipt(receiptJson),
  };
}

type Loader = () => Promise<unknown>;

/**
 * Starts the verifier from whatever the glob found. Exported with the
 * loaders as a parameter so the three outcomes can be tested without a
 * WebAssembly build.
 */
export async function startVerifier(loaders: Record<string, Loader>): Promise<VerifierState> {
  const load = Object.values(loaders)[0];
  if (!load) return { status: 'absent' };
  try {
    const module = (await load()) as Partial<WasmExports>;
    if (typeof module.default !== 'function') throw new Error('the verifier package has no init function');
    await module.default();
    return { status: 'ready', verifier: adaptModule(module) };
  } catch (error) {
    return { status: 'failed', message: errorText(error) };
  }
}

let started: Promise<VerifierState> | undefined;

/** Loads the verifier once per page. */
export function loadVerifier(): Promise<VerifierState> {
  started ??= startVerifier(import.meta.glob('../wasm/dibs_wasm/dibs_wasm.js'));
  return started;
}
