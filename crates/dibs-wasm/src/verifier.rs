//! The verifier as plain Rust: strings in, reports out. Nothing here touches
//! JavaScript, so it is tested natively. The WebAssembly exports in the crate
//! root are thin wrappers around these functions.

use dibs_receipt::{Digest, LedgerReport, Verdict, VerifyingKey, keys};

/// Read the public key the caller passed. A bad key is the caller's mistake,
/// not a property of the receipt, so it is an error and not a verdict.
fn public_key(public_key_b64: &str) -> Result<VerifyingKey, String> {
    keys::public_key_from_base64(public_key_b64).map_err(|error| error.to_string())
}

/// Check one receipt given as JSON text: shape, hash, key id and signature.
pub fn verify_receipt(receipt_json: &str, public_key_b64: &str) -> Result<Verdict, String> {
    let key = public_key(public_key_b64)?;
    Ok(dibs_receipt::verify_receipt_json(receipt_json, &key))
}

/// Check a ledger given as a JSON array of receipts or as JSON Lines.
pub fn verify_ledger(ledger: &str, public_key_b64: &str) -> Result<LedgerReport, String> {
    let key = public_key(public_key_b64)?;
    dibs_receipt::verify_ledger_text(ledger, &key).map_err(|error| error.to_string())
}

/// The canonical form of a receipt without `hash` and `sig`: the exact text
/// whose UTF-8 bytes are hashed.
pub fn canonical_form(receipt_json: &str) -> Result<String, String> {
    dibs_receipt::canonical_form_of_json(receipt_json).map_err(|error| error.to_string())
}

/// The hash of a receipt's content, recomputed from the text: `b3:` and 64
/// hex characters. For a sound receipt it equals the `hash` member.
pub fn hash_receipt(receipt_json: &str) -> Result<String, String> {
    Ok(Digest::of(canonical_form(receipt_json)?.as_bytes()).to_string())
}

/// The id receipts carry for a public key.
pub fn key_id(public_key_b64: &str) -> Result<String, String> {
    Ok(keys::key_id(&public_key(public_key_b64)?).to_string())
}

#[cfg(test)]
mod tests {
    use dibs_receipt::{
        Change, Check, Cost, Draft, EntityChange, FailureCode, Receipt, SigningKey,
    };

    use super::*;

    fn signer() -> SigningKey {
        SigningKey::from_bytes(&std::array::from_fn(|i| i as u8))
    }

    fn public() -> String {
        keys::public_key_to_base64(&signer().verifying_key())
    }

    fn chain(len: u64) -> Vec<Receipt> {
        let mut receipts: Vec<Receipt> = Vec::new();
        for seq in 1..=len {
            let draft = Draft {
                seq,
                prev: receipts.last().map_or(Digest::ZERO, |r| r.hash),
                ts: "2026-12-10T08:15:30Z".into(),
                agent: "agent-1".into(),
                intent: format!("synthetic change {seq}"),
                trunk_before: format!("{seq:040x}"),
                trunk_after: format!("{:040x}", seq + 1),
                entities: vec![EntityChange {
                    id: "src/lib.c#fn:f".into(),
                    change: Change::Body,
                }],
                check: Check {
                    cmd: "make check".into(),
                    passed: true,
                    duration_ms: 100,
                    log_hash: Digest::of(b"synthetic log"),
                },
                cost: Cost {
                    model: "test-model".into(),
                    input_tokens: 1,
                    output_tokens: 2,
                    cache_read_tokens: 3,
                    micro_usd: 4,
                    wall_ms: 5,
                },
                rejected_before: 0,
            };
            receipts.push(draft.sign(&signer()).unwrap());
        }
        receipts
    }

    #[test]
    fn verifies_a_receipt_and_reports_its_hash() {
        let receipt = chain(1).remove(0);
        let json = serde_json::to_string(&receipt).unwrap();

        let verdict = verify_receipt(&json, &public()).unwrap();
        assert!(verdict.ok);
        assert_eq!(verdict.seq, Some(1));
        assert_eq!(hash_receipt(&json).unwrap(), receipt.hash.to_string());
        assert_eq!(
            canonical_form(&json).unwrap(),
            receipt.canonical_form().unwrap()
        );
        assert_eq!(key_id(&public()).unwrap(), receipt.key_id.to_string());
    }

    #[test]
    fn a_tampered_receipt_gets_a_verdict_not_an_error() {
        let mut receipt = chain(1).remove(0);
        receipt.intent.push('!');
        let json = serde_json::to_string(&receipt).unwrap();
        let verdict = verify_receipt(&json, &public()).unwrap();
        assert!(!verdict.ok);
        assert_eq!(verdict.failures[0].code, FailureCode::HashMismatch);

        let verdict = verify_receipt("{}", &public()).unwrap();
        assert_eq!(verdict.failures[0].code, FailureCode::Malformed);
    }

    #[test]
    fn a_bad_public_key_is_an_error() {
        let json = serde_json::to_string(&chain(1)[0]).unwrap();
        assert!(verify_receipt(&json, "").is_err());
        assert!(verify_receipt(&json, "AAAA").is_err());
        assert!(verify_ledger("[]", "not base64").is_err());
        assert!(key_id("AAAA").is_err());
    }

    #[test]
    fn reads_a_ledger_as_an_array_or_as_lines() {
        let receipts = chain(3);
        let array = serde_json::to_string(&receipts).unwrap();
        let lines: String = receipts
            .iter()
            .map(|r| serde_json::to_string(r).unwrap() + "\n")
            .collect();

        let from_array = verify_ledger(&array, &public()).unwrap();
        assert!(from_array.ok);
        assert_eq!(from_array.count, 3);
        assert_eq!(from_array.head, Some(receipts[2].hash));
        assert_eq!(verify_ledger(&lines, &public()).unwrap(), from_array);
        assert!(verify_ledger("[1,", &public()).is_err());
    }

    #[test]
    fn canonical_form_and_hash_refuse_what_is_not_canonical() {
        assert!(canonical_form(r#"{"a":1.5}"#).is_err());
        assert!(hash_receipt(r#"{"a":1,"a":2}"#).is_err());
        assert!(canonical_form("[]").is_err());
    }

    /// The JavaScript side receives the report as JSON. Its integers must be
    /// exact as JavaScript numbers, and absent values must be null.
    #[test]
    fn the_report_is_plain_json() {
        let report = verify_ledger("[]", &public()).unwrap();
        let json = serde_json::to_value(&report).unwrap();
        assert_eq!(json["ok"], true);
        assert_eq!(json["count"], 0);
        assert!(json["head"].is_null());
        assert!(json["first_failure"].is_null());
        assert!(json["verdicts"].as_array().unwrap().is_empty());
    }
}
