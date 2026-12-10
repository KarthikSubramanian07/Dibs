//! Dibs receipts.
//!
//! Every landing on the trunk produces a receipt: what changed, which check
//! passed and what it cost. Receipts are chained by hash and signed with
//! Ed25519, so anyone holding the public key can check that a ledger is
//! complete, in order and unedited. The format is section 7 of
//! `docs/PROTOCOL.md`.
//!
//! This crate is the reading side. The coordinator, written in Go, writes
//! and signs receipts. This crate verifies them, in the `dibs` command line
//! tool and, compiled to WebAssembly, in the browser. Two implementations
//! exist on purpose: a format only one program can read is not a format. The
//! vectors in `spec/vectors/receipts.json` hold both to the same bytes.
//!
//! The pieces:
//!
//! - [`canonical`]: the one byte string a JSON value hashes to, and a strict
//!   JSON parser that refuses floats and duplicate keys.
//! - [`digest`]: BLAKE3 digests in their `b3:<hex>` text form.
//! - [`receipt`]: the [`Receipt`] type, and [`Draft`] for signing one.
//! - [`keys`]: public key encoding and key ids.
//! - [`verify`]: checks for one receipt and for a whole ledger.
//!
//! ```
//! use dibs_receipt::{verify_ledger_text, keys, SigningKey};
//!
//! // The coordinator's public key, as `GET /v1/pubkey` returns it.
//! let public = keys::public_key_to_base64(&SigningKey::from_bytes(&[7; 32]).verifying_key());
//! let key = keys::public_key_from_base64(&public).unwrap();
//!
//! // An empty ledger is sound. A real one comes from `GET /v1/receipts`.
//! let report = verify_ledger_text("[]", &key).unwrap();
//! assert!(report.ok);
//! ```
//!
//! The crate has no system dependencies and builds for
//! `wasm32-unknown-unknown`.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

pub mod canonical;
pub mod digest;
pub mod keys;
pub mod receipt;
pub mod verify;

pub use canonical::{CanonicalError, MAX_SAFE_INTEGER, canonicalize, parse_strict};
pub use digest::Digest;
pub use receipt::{
    Change, Check, Cost, Draft, EntityChange, Receipt, ReceiptError, VERSION,
    canonical_form_of_json,
};
pub use verify::{
    Failure, FailureCode, FirstFailure, LedgerFormatError, LedgerReport, Verdict, verify_ledger,
    verify_ledger_text, verify_receipt, verify_receipt_json,
};

/// The Ed25519 key types, re-exported so that callers do not need their own
/// dependency on the signature crate.
pub use ed25519_dalek::{SigningKey, VerifyingKey};

/// Compiles the Rust example in the README as a doc test, so it cannot rot.
#[cfg(doctest)]
#[doc = include_str!("../README.md")]
struct ReadmeDoctests;
