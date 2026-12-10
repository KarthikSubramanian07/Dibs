//! Verification of single receipts and of the ledger's hash chain.
//!
//! Verification never stops at the first problem. Every receipt gets its own
//! verdict with every check that failed, so a reader of a damaged ledger can
//! see exactly which entries are affected, and the report also names the
//! first failure for callers that only want a yes or no with a reason.

use ed25519_dalek::VerifyingKey;
use serde::Serialize;
use serde_json::value::RawValue;
use thiserror::Error;

use crate::digest::Digest;
use crate::keys;
use crate::receipt::Receipt;

/// Which check a receipt failed. The names are stable: they appear in the
/// shared test vectors and in the browser API.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureCode {
    /// The entry is not a receipt: bad JSON, a float, a duplicate key, a
    /// missing or unknown field, an unsupported version.
    Malformed,
    /// The content does not hash to the `hash` field. Something was edited.
    HashMismatch,
    /// `key_id` is not the id of the key the ledger is checked against.
    KeyMismatch,
    /// `sig` is not a valid signature over `hash` under the key.
    BadSignature,
    /// `seq` is not one more than the previous receipt's.
    SeqGap,
    /// `prev` is not the previous receipt's hash.
    PrevMismatch,
}

/// One failed check, with a sentence a person can read.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Failure {
    /// Which check failed.
    pub code: FailureCode,
    /// What was found.
    pub message: String,
}

impl Failure {
    fn new(code: FailureCode, message: impl Into<String>) -> Failure {
        Failure {
            code,
            message: message.into(),
        }
    }
}

/// The result for one ledger entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Verdict {
    /// Position of the entry in the input, from zero.
    pub index: usize,
    /// The receipt's `seq`, if the entry could be read.
    pub seq: Option<u64>,
    /// The receipt's `hash` field, if the entry could be read.
    pub hash: Option<Digest>,
    /// True when no check failed.
    pub ok: bool,
    /// Every check that failed, in the order the checks run: shape, hash,
    /// key, signature, sequence, link.
    pub failures: Vec<Failure>,
}

/// The first failed check in a ledger.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FirstFailure {
    /// Position of the entry in the input, from zero.
    pub index: usize,
    /// The receipt's `seq`, if the entry could be read.
    pub seq: Option<u64>,
    /// Which check failed.
    pub code: FailureCode,
    /// What was found.
    pub message: String,
}

/// The result for a whole ledger.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LedgerReport {
    /// True when every entry passed every check. An empty ledger is ok.
    pub ok: bool,
    /// Number of entries.
    pub count: usize,
    /// `seq` of the first entry, if it could be read.
    pub first_seq: Option<u64>,
    /// `seq` of the last entry, if it could be read.
    pub last_seq: Option<u64>,
    /// True when the first entry's `prev` is all zeros, which marks the start
    /// of a chain. A ledger fetched with `?after=seq` starts mid-chain: its
    /// internal links are still checked, but the link from its first entry
    /// back to the part that was not fetched cannot be.
    pub from_genesis: bool,
    /// Hash of the last receipt when the ledger is ok. Two readers who see
    /// the same head have seen the same history.
    pub head: Option<Digest>,
    /// Id of the key the ledger was checked against.
    pub key_id: Digest,
    /// The first failed check, if any.
    pub first_failure: Option<FirstFailure>,
    /// One verdict per entry, in input order.
    pub verdicts: Vec<Verdict>,
}

/// Check one receipt on its own: content hash, key id and signature.
///
/// Returns every failed check. An empty list means the receipt is what the
/// holder of `key` signed. The chain checks need the neighbouring receipts
/// and are done by [`verify_ledger`].
pub fn verify_receipt(receipt: &Receipt, key: &VerifyingKey) -> Vec<Failure> {
    let mut failures = Vec::new();

    match receipt.compute_hash() {
        Ok(computed) if computed == receipt.hash => {}
        Ok(computed) => failures.push(Failure::new(
            FailureCode::HashMismatch,
            format!(
                "content hashes to {computed}, the receipt says {}",
                receipt.hash
            ),
        )),
        Err(error) => failures.push(Failure::new(FailureCode::Malformed, error.to_string())),
    }

    let expected_key_id = keys::key_id(key);
    if receipt.key_id != expected_key_id {
        failures.push(Failure::new(
            FailureCode::KeyMismatch,
            format!(
                "receipt names key {}, checking against {expected_key_id}",
                receipt.key_id
            ),
        ));
    }

    // The signature is checked against the hash the receipt declares, not the
    // recomputed one. That keeps the two checks independent: an edited field
    // shows up as a hash mismatch only, a forged signature as a bad signature
    // only. `verify_strict` also refuses non-canonical and small order
    // encodings that some verifiers let through, so every verifier that
    // accepts a receipt accepts the same bytes.
    match keys::decode_signature(&receipt.sig) {
        None => failures.push(Failure::new(
            FailureCode::BadSignature,
            "sig is not 64 bytes of standard padded base64",
        )),
        Some(signature) => {
            if key
                .verify_strict(receipt.hash.as_bytes(), &signature)
                .is_err()
            {
                failures.push(Failure::new(
                    FailureCode::BadSignature,
                    "signature does not verify under the public key",
                ));
            }
        }
    }

    failures
}

/// Parse and check one receipt given as JSON text. Text that is not a
/// receipt gets a `malformed` verdict instead of an error.
pub fn verify_receipt_json(text: &str, key: &VerifyingKey) -> Verdict {
    let entry = Receipt::from_json(text).map_err(|error| error.to_string());
    let mut chain = Chain::default();
    chain.check(0, entry.as_ref().map_err(String::as_str), key)
}

/// Check a ledger: every receipt on its own, and the chain between them.
///
/// For each receipt after the first, `seq` must be one more than the previous
/// `seq` and `prev` must equal the previous `hash`. The first receipt's `seq`
/// and `prev` are taken as given, so a slice from the middle of a ledger can
/// be checked; [`LedgerReport::from_genesis`] says whether the slice starts
/// at the beginning of the chain.
pub fn verify_ledger(receipts: &[Receipt], key: &VerifyingKey) -> LedgerReport {
    report(receipts.iter().map(Ok), key)
}

/// The ledger text could not be split into entries.
#[derive(Debug, Error)]
#[error("ledger is not a JSON array of receipts: {0}")]
pub struct LedgerFormatError(#[from] serde_json::Error);

/// Check a ledger given as text: either a JSON array of receipts, or JSON
/// Lines with one receipt per line (blank lines are skipped).
///
/// Each entry is parsed strictly and on its own. A line that is not a receipt
/// gets a `malformed` verdict and the entries around it are still checked.
/// The only error is an array that cannot be read as an array at all.
pub fn verify_ledger_text(
    text: &str,
    key: &VerifyingKey,
) -> Result<LedgerReport, LedgerFormatError> {
    let entries: Vec<&str> = if text.trim_start().starts_with('[') {
        // Keep each element as raw text so that the strict parser sees it
        // exactly as written, duplicate keys included.
        serde_json::from_str::<Vec<&RawValue>>(text)?
            .into_iter()
            .map(RawValue::get)
            .collect()
    } else {
        text.lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect()
    };
    let parsed: Vec<Result<Receipt, String>> = entries
        .into_iter()
        .map(|entry| Receipt::from_json(entry).map_err(|error| error.to_string()))
        .collect();
    Ok(report(
        parsed
            .iter()
            .map(|entry| entry.as_ref().map_err(String::as_str)),
        key,
    ))
}

/// What the chain checks need to remember about the previous entry.
enum Previous {
    /// The previous entry was a readable receipt.
    Receipt { seq: u64, hash: Digest },
    /// The previous entry could not be read, so nothing can link to it.
    Unreadable,
}

/// Walks a ledger in order and checks each entry against the one before.
#[derive(Default)]
struct Chain {
    previous: Option<Previous>,
}

impl Chain {
    fn check(
        &mut self,
        index: usize,
        entry: Result<&Receipt, &str>,
        key: &VerifyingKey,
    ) -> Verdict {
        let receipt = match entry {
            Ok(receipt) => receipt,
            Err(reason) => {
                self.previous = Some(Previous::Unreadable);
                return Verdict {
                    index,
                    seq: None,
                    hash: None,
                    ok: false,
                    failures: vec![Failure::new(FailureCode::Malformed, reason)],
                };
            }
        };

        let mut failures = verify_receipt(receipt, key);
        match self.previous {
            None => {}
            Some(Previous::Unreadable) => failures.push(Failure::new(
                FailureCode::PrevMismatch,
                "the previous entry is unreadable, so the link to it cannot be checked",
            )),
            Some(Previous::Receipt { seq, hash }) => {
                if seq.checked_add(1) != Some(receipt.seq) {
                    failures.push(Failure::new(
                        FailureCode::SeqGap,
                        format!("seq is {}, the previous receipt has seq {seq}", receipt.seq),
                    ));
                }
                if receipt.prev != hash {
                    failures.push(Failure::new(
                        FailureCode::PrevMismatch,
                        format!(
                            "prev is {}, the previous receipt's hash is {hash}",
                            receipt.prev
                        ),
                    ));
                }
            }
        }
        // Links are checked against the hash the previous receipt declares.
        // If that receipt was edited it fails its own hash check, and the
        // blame stays on the edited entry instead of spreading to every
        // receipt after it.
        self.previous = Some(Previous::Receipt {
            seq: receipt.seq,
            hash: receipt.hash,
        });

        Verdict {
            index,
            seq: Some(receipt.seq),
            hash: Some(receipt.hash),
            ok: failures.is_empty(),
            failures,
        }
    }
}

fn report<'a>(
    entries: impl Iterator<Item = Result<&'a Receipt, &'a str>>,
    key: &VerifyingKey,
) -> LedgerReport {
    let mut chain = Chain::default();
    let mut from_genesis = false;
    let mut verdicts = Vec::new();
    for (index, entry) in entries.enumerate() {
        if index == 0 {
            from_genesis = entry.is_ok_and(|receipt| receipt.prev == Digest::ZERO);
        }
        verdicts.push(chain.check(index, entry, key));
    }

    let first_failure = verdicts.iter().find_map(|verdict| {
        let failure = verdict.failures.first()?;
        Some(FirstFailure {
            index: verdict.index,
            seq: verdict.seq,
            code: failure.code,
            message: failure.message.clone(),
        })
    });
    let ok = first_failure.is_none();
    LedgerReport {
        ok,
        count: verdicts.len(),
        first_seq: verdicts.first().and_then(|verdict| verdict.seq),
        last_seq: verdicts.last().and_then(|verdict| verdict.seq),
        from_genesis,
        head: verdicts
            .last()
            .filter(|_| ok)
            .and_then(|verdict| verdict.hash),
        key_id: keys::key_id(key),
        first_failure,
        verdicts,
    }
}

#[cfg(test)]
mod tests {
    use ed25519_dalek::SigningKey;

    use super::*;
    use crate::receipt::{Change, Check, Cost, Draft, EntityChange};

    fn key(first: u8) -> SigningKey {
        SigningKey::from_bytes(&std::array::from_fn(|i| first.wrapping_add(i as u8)))
    }

    fn draft(seq: u64, prev: Digest) -> Draft {
        Draft {
            seq,
            prev,
            ts: format!("2026-12-10T08:15:{:02}Z", seq % 60),
            agent: format!("agent-{}", seq % 3),
            intent: format!("change number {seq}"),
            trunk_before: format!("{:040x}", seq),
            trunk_after: format!("{:040x}", seq + 1),
            entities: vec![EntityChange {
                id: format!("src/lib.c#fn:f{seq}"),
                change: Change::Body,
            }],
            check: Check {
                cmd: "make check".into(),
                passed: true,
                duration_ms: 1000 + seq,
                log_hash: Digest::of(format!("log {seq}").as_bytes()),
            },
            cost: Cost {
                model: "test-model".into(),
                input_tokens: 10 * seq,
                output_tokens: seq,
                cache_read_tokens: 0,
                micro_usd: 100 * seq,
                wall_ms: 5000,
            },
            rejected_before: 0,
        }
    }

    /// A sound chain of `len` receipts starting at `first_seq`.
    fn chain(first_seq: u64, len: u64, signer: &SigningKey) -> Vec<Receipt> {
        let mut receipts: Vec<Receipt> = Vec::new();
        for seq in first_seq..first_seq + len {
            let prev = receipts.last().map_or(Digest::ZERO, |r| r.hash);
            receipts.push(draft(seq, prev).sign(signer).unwrap());
        }
        receipts
    }

    fn codes(verdict: &Verdict) -> Vec<FailureCode> {
        verdict.failures.iter().map(|f| f.code).collect()
    }

    #[test]
    fn a_sound_chain_verifies() {
        let signer = key(0);
        let receipts = chain(1, 5, &signer);
        let report = verify_ledger(&receipts, &signer.verifying_key());
        assert!(report.ok, "{report:?}");
        assert_eq!(report.count, 5);
        assert_eq!((report.first_seq, report.last_seq), (Some(1), Some(5)));
        assert!(report.from_genesis);
        assert_eq!(report.head, Some(receipts[4].hash));
        assert_eq!(report.key_id, receipts[0].key_id);
        assert_eq!(report.first_failure, None);
        assert!(
            report
                .verdicts
                .iter()
                .all(|v| v.ok && v.failures.is_empty())
        );
    }

    #[test]
    fn an_empty_ledger_is_ok_and_has_no_head() {
        let report = verify_ledger(&[], &key(0).verifying_key());
        assert!(report.ok);
        assert_eq!(report.count, 0);
        assert_eq!(report.head, None);
        assert!(!report.from_genesis);
    }

    #[test]
    fn a_slice_from_the_middle_verifies_but_is_not_from_genesis() {
        let signer = key(0);
        let receipts = chain(1, 5, &signer);
        let report = verify_ledger(&receipts[2..], &signer.verifying_key());
        assert!(report.ok);
        assert!(!report.from_genesis);
        assert_eq!((report.first_seq, report.last_seq), (Some(3), Some(5)));
    }

    #[test]
    fn an_edited_field_is_a_hash_mismatch_on_that_receipt_only() {
        let signer = key(0);
        let mut receipts = chain(1, 4, &signer);
        receipts[1].cost.micro_usd -= 1;
        let report = verify_ledger(&receipts, &signer.verifying_key());
        assert!(!report.ok);
        assert_eq!(report.head, None);
        let oks: Vec<bool> = report.verdicts.iter().map(|v| v.ok).collect();
        assert_eq!(oks, [true, false, true, true]);
        assert_eq!(codes(&report.verdicts[1]), [FailureCode::HashMismatch]);
        let first = report.first_failure.unwrap();
        assert_eq!((first.index, first.seq), (1, Some(2)));
        assert_eq!(first.code, FailureCode::HashMismatch);
    }

    #[test]
    fn an_edit_with_a_recomputed_hash_is_a_bad_signature_and_breaks_the_link() {
        let signer = key(0);
        let mut receipts = chain(1, 3, &signer);
        receipts[1].intent.push('!');
        receipts[1].hash = receipts[1].compute_hash().unwrap();
        let report = verify_ledger(&receipts, &signer.verifying_key());
        assert_eq!(codes(&report.verdicts[1]), [FailureCode::BadSignature]);
        assert_eq!(codes(&report.verdicts[2]), [FailureCode::PrevMismatch]);
    }

    #[test]
    fn a_receipt_resigned_by_another_key_is_a_key_mismatch() {
        let signer = key(0);
        let other = key(100);
        let mut receipts = chain(1, 2, &signer);
        receipts[1] = draft(2, receipts[0].hash).sign(&other).unwrap();
        let report = verify_ledger(&receipts, &signer.verifying_key());
        assert_eq!(
            codes(&report.verdicts[1]),
            [FailureCode::KeyMismatch, FailureCode::BadSignature]
        );
        // The same receipt is fine under the key that signed it.
        assert!(verify_receipt(&receipts[1], &other.verifying_key()).is_empty());
    }

    #[test]
    fn a_signature_from_another_receipt_is_a_bad_signature() {
        let signer = key(0);
        let mut receipts = chain(1, 2, &signer);
        receipts[1].sig = receipts[0].sig.clone();
        let report = verify_ledger(&receipts, &signer.verifying_key());
        assert_eq!(codes(&report.verdicts[1]), [FailureCode::BadSignature]);
    }

    #[test]
    fn a_signature_that_is_not_base64_is_a_bad_signature() {
        let signer = key(0);
        let mut receipt = chain(1, 1, &signer).remove(0);
        receipt.sig = receipt.sig.trim_end_matches('=').to_owned();
        let failures = verify_receipt(&receipt, &signer.verifying_key());
        assert_eq!(failures.len(), 1);
        assert_eq!(failures[0].code, FailureCode::BadSignature);
    }

    #[test]
    fn a_validly_signed_receipt_with_the_wrong_prev_is_a_prev_mismatch() {
        let signer = key(0);
        let mut receipts = chain(1, 3, &signer);
        receipts[2] = draft(3, receipts[0].hash).sign(&signer).unwrap();
        let report = verify_ledger(&receipts, &signer.verifying_key());
        assert_eq!(codes(&report.verdicts[2]), [FailureCode::PrevMismatch]);
        assert_eq!(report.first_failure.unwrap().index, 2);
    }

    #[test]
    fn a_validly_signed_receipt_with_the_wrong_seq_is_a_seq_gap() {
        let signer = key(0);
        let mut receipts = chain(1, 3, &signer);
        receipts[2] = draft(4, receipts[1].hash).sign(&signer).unwrap();
        let report = verify_ledger(&receipts, &signer.verifying_key());
        assert_eq!(codes(&report.verdicts[2]), [FailureCode::SeqGap]);
    }

    #[test]
    fn dropped_swapped_and_repeated_receipts_are_caught() {
        let signer = key(0);
        let public = signer.verifying_key();
        let receipts = chain(1, 4, &signer);

        let dropped = [
            receipts[0].clone(),
            receipts[2].clone(),
            receipts[3].clone(),
        ];
        let report = verify_ledger(&dropped, &public);
        assert_eq!(
            codes(&report.verdicts[1]),
            [FailureCode::SeqGap, FailureCode::PrevMismatch]
        );
        assert!(report.verdicts[2].ok);

        let mut swapped = receipts.clone();
        swapped.swap(1, 2);
        let report = verify_ledger(&swapped, &public);
        assert_eq!(report.first_failure.unwrap().code, FailureCode::SeqGap);
        assert!(!report.verdicts[1].ok && !report.verdicts[2].ok);

        let repeated = [
            receipts[0].clone(),
            receipts[1].clone(),
            receipts[1].clone(),
        ];
        let report = verify_ledger(&repeated, &public);
        assert_eq!(
            codes(&report.verdicts[2]),
            [FailureCode::SeqGap, FailureCode::PrevMismatch]
        );
    }

    #[test]
    fn a_second_genesis_in_the_middle_is_a_broken_link() {
        let signer = key(0);
        let mut receipts = chain(1, 2, &signer);
        receipts.push(draft(3, Digest::ZERO).sign(&signer).unwrap());
        let report = verify_ledger(&receipts, &signer.verifying_key());
        assert_eq!(codes(&report.verdicts[2]), [FailureCode::PrevMismatch]);
    }

    #[test]
    fn seq_does_not_wrap() {
        let signer = key(0);
        let mut last = draft(1, Digest::ZERO).sign(&signer).unwrap();
        // Built in code on purpose: text with a seq this large does not parse.
        last.seq = u64::MAX;
        let next = draft(0, last.hash).sign(&signer).unwrap();
        let report = verify_ledger(&[last, next], &signer.verifying_key());
        assert!(codes(&report.verdicts[1]).contains(&FailureCode::SeqGap));
    }

    fn jsonl(receipts: &[Receipt]) -> String {
        receipts
            .iter()
            .map(|r| serde_json::to_string(r).unwrap() + "\n")
            .collect()
    }

    #[test]
    fn reads_json_lines_and_json_arrays() {
        let signer = key(0);
        let public = signer.verifying_key();
        let receipts = chain(1, 3, &signer);
        let expected = verify_ledger(&receipts, &public);

        let lines = jsonl(&receipts);
        assert_eq!(verify_ledger_text(&lines, &public).unwrap(), expected);
        let spaced = format!("\n\n{}\r\n\n", lines.replace('\n', "\r\n\r\n"));
        assert_eq!(verify_ledger_text(&spaced, &public).unwrap(), expected);

        let array = serde_json::to_string_pretty(&receipts).unwrap();
        assert_eq!(verify_ledger_text(&array, &public).unwrap(), expected);

        assert!(verify_ledger_text("", &public).unwrap().ok);
        assert!(verify_ledger_text("[]", &public).unwrap().ok);
        assert!(verify_ledger_text("[{},", &public).is_err());
    }

    #[test]
    fn an_unreadable_line_is_malformed_and_unlinks_the_next() {
        let signer = key(0);
        let public = signer.verifying_key();
        let receipts = chain(1, 3, &signer);
        let mut lines: Vec<String> = receipts
            .iter()
            .map(|r| serde_json::to_string(r).unwrap())
            .collect();
        lines[1] = lines[1].replace("\"seq\":2", "\"seq\":2.0");
        let report = verify_ledger_text(&lines.join("\n"), &public).unwrap();
        assert!(report.verdicts[0].ok);
        assert_eq!(codes(&report.verdicts[1]), [FailureCode::Malformed]);
        assert_eq!(report.verdicts[1].seq, None);
        assert_eq!(codes(&report.verdicts[2]), [FailureCode::PrevMismatch]);
        assert_eq!(report.first_failure.unwrap().index, 1);
    }

    #[test]
    fn duplicate_keys_inside_an_array_are_still_seen() {
        let signer = key(0);
        let public = signer.verifying_key();
        let text = serde_json::to_string(&chain(1, 1, &signer)).unwrap();
        // A lenient parser would keep the last "seq" and verify happily.
        let doubled = text.replacen("\"seq\":1,", "\"seq\":9,\"seq\":1,", 1);
        assert_ne!(doubled, text);
        let report = verify_ledger_text(&doubled, &public).unwrap();
        assert_eq!(codes(&report.verdicts[0]), [FailureCode::Malformed]);
    }

    #[test]
    fn verify_receipt_json_reports_shape_errors_as_malformed() {
        let signer = key(0);
        let public = signer.verifying_key();
        let receipt = chain(7, 1, &signer).remove(0);
        let text = serde_json::to_string(&receipt).unwrap();

        let verdict = verify_receipt_json(&text, &public);
        assert!(verdict.ok);
        assert_eq!((verdict.index, verdict.seq), (0, Some(7)));
        assert_eq!(verdict.hash, Some(receipt.hash));

        let verdict = verify_receipt_json("{\"v\":1}", &public);
        assert_eq!(codes(&verdict), [FailureCode::Malformed]);
        let verdict = verify_receipt_json("not json", &public);
        assert_eq!(codes(&verdict), [FailureCode::Malformed]);
    }

    #[test]
    fn the_report_serializes_with_snake_case_codes() {
        let signer = key(0);
        let mut receipts = chain(1, 2, &signer);
        receipts[1].seq = 5;
        let report = verify_ledger(&receipts, &signer.verifying_key());
        let json = serde_json::to_value(&report).unwrap();
        assert_eq!(json["ok"], false);
        assert_eq!(json["first_failure"]["code"], "hash_mismatch");
        assert_eq!(json["verdicts"][1]["failures"][1]["code"], "seq_gap");
        assert_eq!(json["verdicts"][0]["hash"], receipts[0].hash.to_string());
        assert_eq!(json["head"], serde_json::Value::Null);
    }
}
