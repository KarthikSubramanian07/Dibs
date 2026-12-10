//! The receipt: the signed record of one landing (PROTOCOL.md section 7).

use ed25519_dalek::{Signer as _, SigningKey};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use crate::canonical::{self, CanonicalError};
use crate::digest::Digest;
use crate::keys;

/// The receipt format version this crate reads and writes.
pub const VERSION: u32 = 1;

/// Top-level fields that are not part of the hashed content.
const UNHASHED: [&str; 2] = ["hash", "sig"];

/// How a landing changed one entity (PROTOCOL.md section 3).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Change {
    /// The entity text changed, its signature did not.
    Body,
    /// The signature changed.
    Sig,
    /// The entity is new.
    Add,
    /// The entity was removed.
    Del,
}

/// One entry of a receipt's footprint.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EntityChange {
    /// Entity id, `<path>#<kind>:<name>`.
    pub id: String,
    /// What happened to it.
    pub change: Change,
}

/// The check that ran in the pass.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Check {
    /// The command that was run.
    pub cmd: String,
    /// Whether it passed.
    pub passed: bool,
    /// How long it ran, in milliseconds.
    pub duration_ms: u64,
    /// BLAKE3 of the check's log.
    pub log_hash: Digest,
}

/// What the work cost, as reported by the agent harness.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cost {
    /// Model name.
    pub model: String,
    /// Input tokens.
    pub input_tokens: u64,
    /// Output tokens.
    pub output_tokens: u64,
    /// Tokens read from the prompt cache.
    pub cache_read_tokens: u64,
    /// Money in millionths of a dollar. Integers only, never a float.
    pub micro_usd: u64,
    /// Wall clock time, in milliseconds.
    pub wall_ms: u64,
}

/// A signed receipt.
///
/// Every level denies unknown fields and every field is required. Together
/// with [`canonical::parse_strict`], which denies duplicate keys and floats,
/// this means a parsed `Receipt` carries exactly the information that was in
/// the JSON text, no more and no less. So the hash of the re-serialized
/// struct equals the hash of the text's canonical form, and verification can
/// work on the typed value. A receipt with a field this version does not know
/// is refused instead of being verified with the field silently dropped.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    /// Format version, always [`VERSION`].
    pub v: u32,
    /// Position in the ledger. Each receipt is one more than the one before.
    pub seq: u64,
    /// Hash of the previous receipt, or [`Digest::ZERO`] for the first.
    pub prev: Digest,
    /// Time of the landing, RFC 3339 in UTC.
    pub ts: String,
    /// Name of the agent that landed the change.
    pub agent: String,
    /// The agent's stated intent.
    pub intent: String,
    /// Trunk commit before the landing.
    pub trunk_before: String,
    /// Trunk commit after the landing.
    pub trunk_after: String,
    /// The footprint of the change.
    pub entities: Vec<EntityChange>,
    /// The check that passed.
    pub check: Check,
    /// What the work cost.
    pub cost: Cost,
    /// Landings by this agent that the pass rejected since its last receipt.
    pub rejected_before: u64,
    /// Id of the signing key: BLAKE3 of the 32 public key bytes.
    pub key_id: Digest,
    /// BLAKE3 of the canonical form without `hash` and `sig`.
    pub hash: Digest,
    /// Base64 (standard alphabet, padded) Ed25519 signature over the 32 raw
    /// bytes of `hash`.
    pub sig: String,
}

/// The facts of a landing before it is signed: a receipt without `key_id`,
/// `hash` and `sig`. [`Draft::sign`] is the only way this crate makes a
/// [`Receipt`], so a half-signed receipt cannot be built by accident.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Draft {
    /// See [`Receipt::seq`].
    pub seq: u64,
    /// See [`Receipt::prev`].
    pub prev: Digest,
    /// See [`Receipt::ts`].
    pub ts: String,
    /// See [`Receipt::agent`].
    pub agent: String,
    /// See [`Receipt::intent`].
    pub intent: String,
    /// See [`Receipt::trunk_before`].
    pub trunk_before: String,
    /// See [`Receipt::trunk_after`].
    pub trunk_after: String,
    /// See [`Receipt::entities`].
    pub entities: Vec<EntityChange>,
    /// See [`Receipt::check`].
    pub check: Check,
    /// See [`Receipt::cost`].
    pub cost: Cost,
    /// See [`Receipt::rejected_before`].
    pub rejected_before: u64,
}

/// Why JSON text is not a receipt.
#[derive(Debug, Error)]
pub enum ReceiptError {
    /// The text is not JSON, has a float or a duplicate key, or does not have
    /// the receipt's shape (a missing, unknown or mistyped field).
    #[error("not a receipt: {0}")]
    Json(#[from] serde_json::Error),
    /// The text is valid JSON but not an object.
    #[error("not a receipt: the JSON value is not an object")]
    NotAnObject,
    /// The receipt is from a format version this crate does not read.
    #[error("unsupported receipt version {found}, this verifier reads version {VERSION}")]
    Version {
        /// The `v` field of the receipt.
        found: u32,
    },
    /// The receipt holds a value the canonical form cannot carry.
    #[error(transparent)]
    Canonical(#[from] CanonicalError),
}

impl Receipt {
    /// Parse one receipt from JSON text, strictly.
    ///
    /// This checks the shape only. It does not check the hash, the signature
    /// or the chain: see [`crate::verify`].
    pub fn from_json(text: &str) -> Result<Receipt, ReceiptError> {
        Receipt::from_value(&canonical::parse_strict(text)?)
    }

    /// Read a receipt from an already parsed JSON value. Prefer
    /// [`Receipt::from_json`]: a value built by a lenient parser may already
    /// have lost a duplicate key.
    pub fn from_value(value: &Value) -> Result<Receipt, ReceiptError> {
        let receipt = Receipt::deserialize(value)?;
        if receipt.v != VERSION {
            return Err(ReceiptError::Version { found: receipt.v });
        }
        // Fails for integers past the safe range, so that a receipt that
        // parses always has a canonical form.
        receipt.canonical_form()?;
        Ok(receipt)
    }

    /// The canonical form of the hashed content: everything except `hash`
    /// and `sig`.
    pub fn canonical_form(&self) -> Result<String, CanonicalError> {
        let Value::Object(object) = serde_json::to_value(self)
            .expect("a receipt is plain data with string keys and always converts to JSON")
        else {
            unreachable!("a struct serializes to a JSON object")
        };
        canonical::canonicalize_object_without(&object, &UNHASHED)
    }

    /// Recompute the hash from the content. For a sound receipt this equals
    /// the `hash` field.
    pub fn compute_hash(&self) -> Result<Digest, CanonicalError> {
        Ok(Digest::of(self.canonical_form()?.as_bytes()))
    }
}

impl Draft {
    /// Hash and sign the draft.
    ///
    /// Ed25519 signatures are deterministic, so the same draft and key always
    /// give the same receipt, byte for byte, in any implementation.
    pub fn sign(self, key: &SigningKey) -> Result<Receipt, CanonicalError> {
        let mut receipt = Receipt {
            v: VERSION,
            seq: self.seq,
            prev: self.prev,
            ts: self.ts,
            agent: self.agent,
            intent: self.intent,
            trunk_before: self.trunk_before,
            trunk_after: self.trunk_after,
            entities: self.entities,
            check: self.check,
            cost: self.cost,
            rejected_before: self.rejected_before,
            key_id: keys::key_id(&key.verifying_key()),
            // Placeholders. Neither field is part of the hashed content.
            hash: Digest::ZERO,
            sig: String::new(),
        };
        receipt.hash = receipt.compute_hash()?;
        receipt.sig = keys::encode_base64(&key.sign(receipt.hash.as_bytes()).to_bytes());
        Ok(receipt)
    }
}

/// The canonical form of receipt JSON text without requiring the full receipt
/// shape: the text must be one JSON object, and its top-level `hash` and
/// `sig` are left out. Useful for comparing two implementations by hand.
pub fn canonical_form_of_json(text: &str) -> Result<String, ReceiptError> {
    match canonical::parse_strict(text)? {
        Value::Object(object) => Ok(canonical::canonicalize_object_without(&object, &UNHASHED)?),
        _ => Err(ReceiptError::NotAnObject),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_key() -> SigningKey {
        SigningKey::from_bytes(&std::array::from_fn(|i| i as u8))
    }

    fn draft() -> Draft {
        Draft {
            seq: 42,
            prev: Digest::of(b"receipt 41"),
            ts: "2026-12-10T08:15:30Z".into(),
            agent: "agent-3".into(),
            intent: "Skip the hash table rebuild when the window is unchanged".into(),
            trunk_before: "1111111111111111111111111111111111111111".into(),
            trunk_after: "2222222222222222222222222222222222222222".into(),
            entities: vec![EntityChange {
                id: "xdiff/xprepare.c#fn:xdl_cleanup_records".into(),
                change: Change::Body,
            }],
            check: Check {
                cmd: "make check-xdiff".into(),
                passed: true,
                duration_ms: 18422,
                log_hash: Digest::of(b"log"),
            },
            cost: Cost {
                model: "claude-sonnet-5-5".into(),
                input_tokens: 182_340,
                output_tokens: 9_120,
                cache_read_tokens: 1_650_200,
                micro_usd: 412_000,
                wall_ms: 301_000,
            },
            rejected_before: 1,
        }
    }

    #[test]
    fn canonical_form_has_sorted_keys_and_no_hash_or_sig() {
        let receipt = draft().sign(&test_key()).unwrap();
        let prev = receipt.prev;
        let log = receipt.check.log_hash;
        let key_id = receipt.key_id;
        let expected = format!(
            concat!(
                r#"{{"agent":"agent-3","check":{{"cmd":"make check-xdiff","duration_ms":18422,"#,
                r#""log_hash":"{log}","passed":true}},"cost":{{"cache_read_tokens":1650200,"#,
                r#""input_tokens":182340,"micro_usd":412000,"model":"claude-sonnet-5-5","#,
                r#""output_tokens":9120,"wall_ms":301000}},"#,
                r#""entities":[{{"change":"body","id":"xdiff/xprepare.c#fn:xdl_cleanup_records"}}],"#,
                r#""intent":"Skip the hash table rebuild when the window is unchanged","#,
                r#""key_id":"{key_id}","prev":"{prev}","rejected_before":1,"seq":42,"#,
                r#""trunk_after":"2222222222222222222222222222222222222222","#,
                r#""trunk_before":"1111111111111111111111111111111111111111","#,
                r#""ts":"2026-12-10T08:15:30Z","v":1}}"#
            ),
            log = log,
            key_id = key_id,
            prev = prev,
        );
        assert_eq!(receipt.canonical_form().unwrap(), expected);
        assert_eq!(receipt.hash, Digest::of(expected.as_bytes()));
    }

    #[test]
    fn json_round_trip_keeps_the_receipt() {
        let receipt = draft().sign(&test_key()).unwrap();
        let text = serde_json::to_string(&receipt).unwrap();
        let back = Receipt::from_json(&text).unwrap();
        assert_eq!(back, receipt);
        assert_eq!(back.compute_hash().unwrap(), receipt.hash);
        assert_eq!(
            canonical_form_of_json(&text).unwrap(),
            receipt.canonical_form().unwrap()
        );
    }

    #[test]
    fn signing_is_deterministic() {
        let a = draft().sign(&test_key()).unwrap();
        let b = draft().sign(&test_key()).unwrap();
        assert_eq!(a, b);
        assert_eq!(a.sig.len(), 88, "64 bytes in padded base64");
    }

    /// Replace one top-level member of the signed receipt's JSON object.
    fn with_member(key: &str, member: Value) -> Value {
        let mut value = serde_json::to_value(draft().sign(&test_key()).unwrap()).unwrap();
        value[key] = member;
        value
    }

    #[test]
    fn refuses_unknown_fields_at_every_level() {
        let extra = with_member("note", "hello".into());
        assert!(matches!(
            Receipt::from_value(&extra),
            Err(ReceiptError::Json(_))
        ));

        for parent in ["check", "cost"] {
            let mut value = with_member("seq", 42.into());
            value[parent]["extra"] = 1.into();
            assert!(Receipt::from_value(&value).is_err(), "{parent}");
        }
        let mut value = with_member("seq", 42.into());
        value["entities"][0]["extra"] = 1.into();
        assert!(Receipt::from_value(&value).is_err());
    }

    #[test]
    fn refuses_missing_and_mistyped_fields() {
        let mut value = with_member("seq", 42.into());
        value.as_object_mut().unwrap().remove("cost");
        assert!(Receipt::from_value(&value).is_err());

        assert!(Receipt::from_value(&with_member("seq", "42".into())).is_err());
        assert!(Receipt::from_value(&with_member("seq", (-1).into())).is_err());
        assert!(Receipt::from_value(&with_member("prev", "b3:00".into())).is_err());
        assert!(Receipt::from_value(&with_member("entities", Value::Null)).is_err());

        let mut value = with_member("seq", 42.into());
        value["entities"][0]["change"] = "rename".into();
        assert!(Receipt::from_value(&value).is_err());
        let mut value = with_member("seq", 42.into());
        value["check"]["passed"] = 1.into();
        assert!(Receipt::from_value(&value).is_err());
    }

    #[test]
    fn refuses_other_versions() {
        assert!(matches!(
            Receipt::from_value(&with_member("v", 2.into())),
            Err(ReceiptError::Version { found: 2 })
        ));
    }

    #[test]
    fn refuses_integers_past_the_safe_range() {
        let mut value = with_member("seq", 42.into());
        value["cost"]["micro_usd"] = (1u64 << 53).into();
        assert!(matches!(
            Receipt::from_value(&value),
            Err(ReceiptError::Canonical(
                CanonicalError::UnsafeInteger { .. }
            ))
        ));
    }

    #[test]
    fn refuses_floats_and_duplicate_keys_in_text() {
        let text = serde_json::to_string(&draft().sign(&test_key()).unwrap()).unwrap();
        let float = text.replace("\"duration_ms\":18422", "\"duration_ms\":18422.0");
        assert_ne!(float, text);
        assert!(Receipt::from_json(&float).is_err());

        let duplicate = text.replacen("{\"v\":1,", "{\"v\":1,\"seq\":7,", 1);
        assert_ne!(duplicate, text);
        assert!(Receipt::from_json(&duplicate).is_err());
    }

    #[test]
    fn canonical_form_of_json_wants_an_object() {
        assert!(matches!(
            canonical_form_of_json("[1,2]"),
            Err(ReceiptError::NotAnObject)
        ));
        assert_eq!(
            canonical_form_of_json(r#"{"sig":"s","b":1,"hash":"h","a":2}"#).unwrap(),
            r#"{"a":2,"b":1}"#
        );
    }
}
