//! The Dibs receipt verifier for the browser.
//!
//! The dashboard does not ask a server whether the ledger is sound. It
//! fetches the receipts and the public key and checks them itself, with the
//! same Rust code the `dibs` command line tool uses, compiled to
//! WebAssembly. A page that only displayed a server's "verified" flag would
//! prove nothing.
//!
//! The exports take and return plain data. Receipts go in as JSON text, as
//! they came over the network. Pass the text you fetched (`response.text()`),
//! not a re-serialized object, so that what is verified is what was sent.
//!
//! Results come back as plain JavaScript objects described by the TypeScript
//! types below. Problems with a receipt are reported in the result. Only a
//! problem with the call itself, such as a public key that is not a key,
//! throws.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

pub mod verifier;

use serde_json::Value;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(typescript_custom_section)]
const TYPES: &'static str = r#"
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
"#;

/// Hand a report to JavaScript as a plain object.
///
/// The report goes through JSON text and `JSON.parse`. Every integer in a
/// report is at most 2^53 - 1 (the receipt format refuses larger ones), so
/// the numbers arrive exact.
fn to_js(report: Result<Value, serde_json::Error>) -> Result<JsValue, JsError> {
    let json = report.map_err(|error| JsError::new(&error.to_string()))?;
    js_sys::JSON::parse(&json.to_string())
        .map_err(|_| JsError::new("the verifier produced a report that is not JSON"))
}

/// Verify one receipt: shape, content hash, key id and signature.
///
/// `receipt_json` is the receipt as JSON text. `public_key_b64` is the
/// coordinator's Ed25519 public key in base64, as `GET /v1/pubkey` returns
/// it. Throws only if the public key is unusable.
#[wasm_bindgen(unchecked_return_type = "Verdict")]
pub fn verify_receipt(receipt_json: &str, public_key_b64: &str) -> Result<JsValue, JsError> {
    let verdict =
        verifier::verify_receipt(receipt_json, public_key_b64).map_err(|e| JsError::new(&e))?;
    to_js(serde_json::to_value(verdict))
}

/// Verify a ledger: every receipt on its own, and the chain between them.
///
/// `ledger` is either a JSON array of receipts or JSON Lines, one receipt
/// per line. Throws if the public key is unusable or if the text starts like
/// an array but is not one.
#[wasm_bindgen(unchecked_return_type = "LedgerReport")]
pub fn verify_ledger(ledger: &str, public_key_b64: &str) -> Result<JsValue, JsError> {
    let report = verifier::verify_ledger(ledger, public_key_b64).map_err(|e| JsError::new(&e))?;
    to_js(serde_json::to_value(report))
}

/// The canonical form of a receipt without `hash` and `sig`: the exact text
/// that is hashed. Throws if the text is not a JSON object or holds
/// something the canonical form refuses (a float, a duplicate key).
#[wasm_bindgen]
pub fn canonical_form(receipt_json: &str) -> Result<String, JsError> {
    verifier::canonical_form(receipt_json).map_err(|e| JsError::new(&e))
}

/// Recompute a receipt's hash from its content: `b3:` and 64 hex characters.
/// Throws in the same cases as `canonical_form`.
#[wasm_bindgen]
pub fn hash_receipt(receipt_json: &str) -> Result<String, JsError> {
    verifier::hash_receipt(receipt_json).map_err(|e| JsError::new(&e))
}

/// The key id receipts carry for a public key: `b3:` and the hex BLAKE3 hash
/// of the 32 key bytes. Throws if the public key is unusable.
#[wasm_bindgen]
pub fn key_id(public_key_b64: &str) -> Result<String, JsError> {
    verifier::key_id(public_key_b64).map_err(|e| JsError::new(&e))
}
