//! The shared test vectors in `spec/vectors/receipts.json`.
//!
//! This file both writes the vectors and checks them.
//!
//! - `build` constructs every vector from the fixed public test seed. The
//!   test `committed_file_is_current` fails when the committed file differs
//!   from what `build` gives, so the file cannot drift from the code. To
//!   write the file after a deliberate change, run
//!
//!   ```text
//!   DIBS_BLESS=1 cargo test -p dibs-receipt --test vectors
//!   ```
//!
//! - Every other test reads the committed file from disk and checks it the
//!   way a second implementation would: recompute, compare, verify.
//!
//! Everything in the vectors is synthetic: the agents, intents, commit ids,
//! log hashes and costs are made up for the test and measure nothing.

use std::path::PathBuf;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use dibs_receipt::{
    Change, Check, Cost, Digest, Draft, EntityChange, FailureCode, MAX_SAFE_INTEGER, Receipt,
    SigningKey, canonical_form_of_json, canonicalize, keys, parse_strict, verify_ledger,
    verify_ledger_text, verify_receipt,
};
use serde::Serialize;
use serde_json::Value;

/// The public test seed: the bytes 0, 1, 2, ... 31.
fn test_key() -> SigningKey {
    SigningKey::from_bytes(&std::array::from_fn(|i| i as u8))
}

/// A second public test seed, the bytes 32, 33, ... 63. Negative vectors use
/// it to play a signer the reader does not trust.
fn other_key() -> SigningKey {
    SigningKey::from_bytes(&std::array::from_fn(|i| 32 + i as u8))
}

fn vectors_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../spec/vectors/receipts.json")
}

// ---------------------------------------------------------------------------
// The file format. Field order here is the field order in the file.
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct VectorFile {
    about: &'static str,
    synthetic: &'static str,
    format_version: u32,
    key: KeyVector,
    other_key: KeyVector,
    receipts: Vec<ReceiptVector>,
    ledger: LedgerVector,
    canonical: Vec<CanonicalVector>,
    rejected: Vec<RejectedVector>,
    negative: Vec<NegativeVector>,
}

#[derive(Serialize)]
struct KeyVector {
    warning: &'static str,
    seed_hex: String,
    seed_b64: String,
    public_key_hex: String,
    public_key_b64: String,
    key_id: Digest,
}

#[derive(Serialize)]
struct ReceiptVector {
    name: &'static str,
    covers: &'static str,
    receipt: Receipt,
    canonical: String,
    hash: Digest,
    sig: String,
}

#[derive(Serialize)]
struct LedgerVector {
    count: usize,
    first_seq: u64,
    last_seq: u64,
    head: Digest,
}

#[derive(Serialize)]
struct CanonicalVector {
    name: &'static str,
    input: String,
    canonical: String,
    hash: Digest,
}

#[derive(Serialize)]
struct RejectedVector {
    name: &'static str,
    rule: &'static str,
    input: String,
}

#[derive(Serialize)]
struct NegativeVector {
    name: &'static str,
    about: &'static str,
    reader: &'static str,
    ledger: Vec<String>,
    expect: Expect,
}

#[derive(Serialize)]
struct Expect {
    index: usize,
    code: FailureCode,
}

// ---------------------------------------------------------------------------
// Building the vectors.
// ---------------------------------------------------------------------------

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn key_vector(key: &SigningKey, warning: &'static str) -> KeyVector {
    let public = key.verifying_key();
    KeyVector {
        warning,
        seed_hex: hex(key.as_bytes()),
        seed_b64: STANDARD.encode(key.as_bytes()),
        public_key_hex: hex(public.as_bytes()),
        public_key_b64: keys::public_key_to_base64(&public),
        key_id: keys::key_id(&public),
    }
}

/// A made-up commit id: 40 hex characters derived from a label.
fn commit(n: u64) -> String {
    hex(&Digest::of(format!("synthetic trunk commit {n}").as_bytes()).as_bytes()[..20])
}

fn entity(id: &str, change: Change) -> EntityChange {
    EntityChange {
        id: id.to_owned(),
        change,
    }
}

/// The parts of a draft that differ between vectors. The rest (sequence,
/// link, timestamps, commits) follows from the position in the chain.
struct Case {
    name: &'static str,
    covers: &'static str,
    agent: &'static str,
    intent: String,
    entities: Vec<EntityChange>,
    cmd: &'static str,
    duration_ms: u64,
    cost: Cost,
    rejected_before: u64,
}

fn cost(model: &str, numbers: [u64; 5]) -> Cost {
    let [
        input_tokens,
        output_tokens,
        cache_read_tokens,
        micro_usd,
        wall_ms,
    ] = numbers;
    Cost {
        model: model.to_owned(),
        input_tokens,
        output_tokens,
        cache_read_tokens,
        micro_usd,
        wall_ms,
    }
}

fn cases() -> Vec<Case> {
    const MODEL: &str = "claude-sonnet-5-5";
    let ordinary = || cost(MODEL, [182_340, 9_120, 1_650_200, 412_000, 301_000]);
    vec![
        Case {
            name: "plain",
            covers: "The example from PROTOCOL.md section 7. First in the chain, so prev is 64 zeros.",
            agent: "agent-3",
            intent: "Skip the hash table rebuild when the window is unchanged".into(),
            entities: vec![entity(
                "xdiff/xprepare.c#fn:xdl_cleanup_records",
                Change::Body,
            )],
            cmd: "make check-xdiff",
            duration_ms: 18_422,
            cost: ordinary(),
            rejected_before: 0,
        },
        Case {
            name: "non_ascii",
            covers: "Non-ASCII text is written as is, in UTF-8: accents, a decomposed accent (e + U+0301) that must not be normalized, CJK, right-to-left text and a character outside the BMP.",
            agent: "agent-\u{df}",
            intent: "Am\u{e9}liorer la d\u{e9}tection des doublons, cafe\u{301}, \u{91cd}\u{8907}\u{691c}\u{51fa}\u{3092}\u{6539}\u{5584}, \u{5e2}\u{5d1}\u{5e8}\u{5d9}\u{5ea}, \u{1F680}".into(),
            entities: vec![entity(
                "src/\u{65e5}\u{672c}\u{8a9e}/\u{30d1}\u{30fc}\u{30b5}.c#fn:\u{89e3}\u{6790}",
                Change::Body,
            )],
            cmd: "make check",
            duration_ms: 20_310,
            cost: ordinary(),
            rejected_before: 0,
        },
        Case {
            name: "html_quotes_backslashes",
            covers: "The characters < > & ' and / are not escaped. The quote and the backslash are, with one backslash each.",
            agent: "agent-1",
            intent: "Escape <b>&amp;</b> in \"quoted\" 'text', keep C:\\path\\to and a/b, close </script>".into(),
            entities: vec![entity("src/html.c#fn:escape_text", Change::Sig)],
            cmd: "sh -c \"make check && echo \\\"ok\\\" > /dev/null\"",
            duration_ms: 7_001,
            cost: ordinary(),
            rejected_before: 0,
        },
        Case {
            name: "control_characters",
            covers: "Newline, carriage return, tab, backspace and form feed use the short escapes. Other controls below U+0020 use \\u00XX in lowercase hex, U+0000 included. U+007F, U+2028, U+2029 and U+FEFF are not escaped.",
            agent: "agent-2",
            intent: "line one\nline two\r\n\ttabbed, bs \u{08} ff \u{0c} nul \u{00} soh \u{01} vt \u{0b} esc \u{1b} us \u{1f} del \u{7f} ls \u{2028} ps \u{2029} bom \u{feff} end".into(),
            entities: vec![entity("src/log.c#fn:write_line", Change::Body)],
            cmd: "make\tcheck",
            duration_ms: 950,
            cost: ordinary(),
            rejected_before: 0,
        },
        Case {
            name: "empty_entities",
            covers: "An empty entities list is written as [], never as null or left out. The intent and the command are empty strings.",
            agent: "agent-1",
            intent: String::new(),
            entities: vec![],
            cmd: "",
            duration_ms: 12,
            cost: ordinary(),
            rejected_before: 0,
        },
        Case {
            name: "large_integers",
            covers: "Integers up to 2^53 - 1 are written in plain decimal. A reader that goes through 64 bit floats loses the low bits or prints an exponent. 2^32 catches 32 bit truncation.",
            agent: "agent-3",
            intent: "Count very large numbers".into(),
            entities: vec![entity("src/count.c#fn:total", Change::Body)],
            cmd: "make check",
            duration_ms: MAX_SAFE_INTEGER,
            cost: cost(
                MODEL,
                [
                    MAX_SAFE_INTEGER - 1,
                    (1 << 52) + 1,
                    1_000_000_000_000_000,
                    MAX_SAFE_INTEGER,
                    1 << 32,
                ],
            ),
            rejected_before: 4_294_967_297,
        },
        Case {
            name: "rejected_then_landed",
            covers: "A landing that the pass rejected twice before it went through: rejected_before is 2.",
            agent: "agent-2",
            intent: "Fix the off-by-one in the window scan, third attempt".into(),
            entities: vec![
                entity("xdiff/xdiffi.c#fn:xdl_recs_cmp", Change::Body),
                entity("xdiff/xdiffi.c#fn:xdl_split", Change::Body),
            ],
            cmd: "make check-xdiff",
            duration_ms: 31_877,
            cost: cost(MODEL, [912_004, 40_377, 7_300_112, 2_150_930, 1_204_000]),
            rejected_before: 2,
        },
        Case {
            name: "all_change_kinds",
            covers: "Several entities with every change kind and every id shape: a ~2 suffix, a method, a macro, a type, a whole-file entity. Array order is kept, arrays are never sorted.",
            agent: "agent-1",
            intent: "Split the parser and retire the old entry point".into(),
            entities: vec![
                entity("src/parser.ts#method:Parser.parse", Change::Sig),
                entity("src/parser.ts#class:Parser", Change::Body),
                entity("src/lexer.c#fn:next_token~2", Change::Body),
                entity("src/lexer.h#macro:TOKEN_MAX", Change::Add),
                entity("src/lexer.h#type:token_t", Change::Sig),
                entity("src/old_parser.c#fn:parse_legacy", Change::Del),
                entity("src/old_parser.c#file:*", Change::Del),
                entity("README.md#file:*", Change::Body),
                entity("a/z.c#fn:z", Change::Add),
                entity("a/a.c#fn:a", Change::Add),
            ],
            cmd: "make check",
            duration_ms: 44_100,
            cost: ordinary(),
            rejected_before: 0,
        },
        Case {
            name: "zero_cost",
            covers: "No cost was reported: the model is an empty string and every counter is 0. Zero is written as 0.",
            agent: "agent-3",
            intent: "Remove a stale comment".into(),
            entities: vec![entity("src/main.c#file:*", Change::Body)],
            cmd: "true",
            duration_ms: 0,
            cost: cost("", [0, 0, 0, 0, 0]),
            rejected_before: 0,
        },
        Case {
            name: "text_that_looks_like_json",
            covers: "String content is data. A backslash followed by u0041 stays six characters, and text that looks like a hash or sig member changes nothing about which members are hashed.",
            agent: "agent-2",
            intent: format!(
                "Literal \\u0041 and \\n stay as typed; {{\"hash\":\"b3:00\",\"sig\":\"AA==\"}} is just text. {}",
                "Long intents are kept whole. ".repeat(12).trim_end()
            ),
            entities: vec![entity("src/json.c#fn:write_string", Change::Body)],
            cmd: "make check JSON='{\"strict\":true}'",
            duration_ms: 5_500,
            cost: ordinary(),
            rejected_before: 1,
        },
    ]
}

/// Sign the cases into one chain, seq 1 upward.
fn chain() -> Vec<(Case, Receipt)> {
    let key = test_key();
    let mut out: Vec<(Case, Receipt)> = Vec::new();
    for (index, case) in cases().into_iter().enumerate() {
        let seq = index as u64 + 1;
        let draft = Draft {
            seq,
            prev: out.last().map_or(Digest::ZERO, |(_, receipt)| receipt.hash),
            ts: format!("2026-12-10T08:{:02}:30Z", 15 + 3 * index),
            agent: case.agent.to_owned(),
            intent: case.intent.clone(),
            trunk_before: commit(seq - 1),
            trunk_after: commit(seq),
            entities: case.entities.clone(),
            check: Check {
                cmd: case.cmd.to_owned(),
                passed: true,
                duration_ms: case.duration_ms,
                log_hash: Digest::of(format!("synthetic check log {seq}\n").as_bytes()),
            },
            cost: case.cost.clone(),
            rejected_before: case.rejected_before,
        };
        let receipt = draft.sign(&key).expect("test drafts hold safe integers");
        out.push((case, receipt));
    }
    out
}

fn canonical_vectors() -> Vec<CanonicalVector> {
    let cases: [(&'static str, &str); 9] = [
        (
            "key_order_is_by_code_point",
            // U+FF61 sorts before U+1F600 by code point and after it by
            // UTF-16 code unit. The empty key sorts first.
            "{\"\u{1F600}\":1,\"\u{FF61}\":2,\"z\":3,\"\":4,\"Z\":5,\"\u{e9}\":6,\"a\":7,\"aa\":8,\"B\":9}",
        ),
        (
            "nested_objects_are_sorted_arrays_are_not",
            r#"{"b":[3,1,2,{"y":1,"x":[{"b":1,"a":2}]}],"a":{"d":1,"c":{"f":1,"e":2}}}"#,
        ),
        (
            "whitespace_is_dropped",
            "\n{ \"a\" :\t[ 1 ,\r\n 2 ] , \"b\" : { } , \"c\" : [ ] , \"d\" : \"\" }\n",
        ),
        (
            "escapes_are_shortened",
            r#"{"s":"\u0041\u00e9\u00E9\u003c\u003E\u0026\/\ud83d\ude00\u2028\u007f"}"#,
        ),
        (
            "escapes_that_stay",
            r#"{"s":"\u0022\u005c\u000a\u000d\u0009\u0008\u000c\u0000\u001F"}"#,
        ),
        (
            "every_control_character",
            r#""\u0000\u0001\u0002\u0003\u0004\u0005\u0006\u0007\u0008\u0009\u000A\u000B\u000C\u000D\u000E\u000F\u0010\u0011\u0012\u0013\u0014\u0015\u0016\u0017\u0018\u0019\u001A\u001B\u001C\u001D\u001E\u001F""#,
        ),
        (
            "integers",
            "[0,-1,1,4294967296,9007199254740991,-9007199254740991]",
        ),
        ("literals", "[true,false,null,{},[],\"\"]"),
        (
            "nothing_is_removed_outside_a_receipt",
            // Only receipt hashing leaves out hash and sig, and only at the
            // top level. Plain canonicalization keeps every member.
            r#"{"sig":"s","hash":"h","check":{"sig":"s","hash":"h"}}"#,
        ),
    ];
    cases
        .into_iter()
        .map(|(name, input)| {
            let canonical = canonicalize(&parse_strict(input).expect(name)).expect(name);
            CanonicalVector {
                name,
                input: input.to_owned(),
                hash: Digest::of(canonical.as_bytes()),
                canonical,
            }
        })
        .collect()
}

fn rejected_vectors() -> Vec<RejectedVector> {
    [
        ("fraction", "float", r#"{"micro_usd":412000.5}"#),
        ("integral_float", "float", r#"{"micro_usd":412000.0}"#),
        ("exponent", "float", r#"{"micro_usd":412e3}"#),
        ("capital_exponent", "float", r#"{"micro_usd":4E5}"#),
        ("negative_zero", "float", r#"{"n":-0}"#),
        ("float_in_array", "float", "[1,2.5]"),
        (
            "duplicate_key",
            "duplicate_key",
            r#"{"seq":1,"agent":"a","seq":2}"#,
        ),
        (
            "duplicate_key_same_value",
            "duplicate_key",
            r#"{"seq":1,"seq":1}"#,
        ),
        (
            "duplicate_key_nested",
            "duplicate_key",
            r#"{"cost":{"model":"a","model":"b"}}"#,
        ),
        (
            "duplicate_key_spelled_with_an_escape",
            "duplicate_key",
            r#"{"a":1,"\u0061":2}"#,
        ),
        ("trailing_comma", "syntax", r#"{"a":1,}"#),
        ("two_documents", "syntax", "{} {}"),
        ("trailing_text", "syntax", "{}x"),
        ("empty_input", "syntax", ""),
        ("leading_zero", "syntax", r#"{"n":01}"#),
        ("plus_sign", "syntax", r#"{"n":+1}"#),
        ("nan", "syntax", r#"{"n":NaN}"#),
        ("single_quotes", "syntax", "{'a':1}"),
        ("unescaped_newline_in_string", "syntax", "\"a\nb\""),
        ("lone_high_surrogate", "lone_surrogate", r#""\ud800""#),
        ("lone_low_surrogate", "lone_surrogate", r#""\ude00""#),
        ("byte_order_mark", "syntax", "\u{feff}{}"),
        (
            "two_to_the_53",
            "safe_integer",
            r#"{"micro_usd":9007199254740992}"#,
        ),
        (
            "minus_two_to_the_53",
            "safe_integer",
            r#"{"n":-9007199254740992}"#,
        ),
        ("u64_max", "safe_integer", r#"{"n":18446744073709551615}"#),
        ("past_u64", "safe_integer", r#"{"n":18446744073709551616}"#),
    ]
    .into_iter()
    .map(|(name, rule, input)| RejectedVector {
        name,
        rule,
        input: input.to_owned(),
    })
    .collect()
}

fn line(receipt: &Receipt) -> String {
    serde_json::to_string(receipt).expect("receipts serialize")
}

/// Recompute `hash` and `sig` of a receipt held as a JSON value, so that the
/// result is correctly signed for its content whatever members it has.
fn reseal(value: &mut Value, key: &SigningKey) {
    use ed25519_dalek::Signer as _;
    let canonical =
        canonical_form_of_json(&value.to_string()).expect("resealed value is canonical");
    let hash = Digest::of(canonical.as_bytes());
    value["hash"] = hash.to_string().into();
    value["sig"] = STANDARD.encode(key.sign(hash.as_bytes()).to_bytes()).into();
}

fn negative_vectors(receipts: &[Receipt]) -> Vec<NegativeVector> {
    let key = test_key();
    let other = other_key();
    let base = &receipts[..3];
    let lines: Vec<String> = base.iter().map(line).collect();
    let values: Vec<Value> = base
        .iter()
        .map(|receipt| serde_json::to_value(receipt).expect("receipts serialize"))
        .collect();

    // A ledger made of the three base receipts with entry `index` replaced.
    let with = |index: usize, replacement: String| -> Vec<String> {
        let mut ledger = lines.clone();
        ledger[index] = replacement;
        ledger
    };
    // The same, where the replacement is an edit of the base receipt's JSON
    // value. `sealed` says whether the edit is hashed and signed again.
    let edited = |index: usize, sealed: Option<&SigningKey>, edit: &dyn Fn(&mut Value)| {
        let mut value = values[index].clone();
        edit(&mut value);
        if let Some(key) = sealed {
            reseal(&mut value, key);
        }
        with(index, value.to_string())
    };
    // The strict vectors stop after the edited receipt. With nothing after it
    // that could fail to link, the strict rule is the only reason to refuse
    // the ledger.
    let first_two = |mut ledger: Vec<String>| -> Vec<String> {
        ledger.truncate(2);
        ledger
    };
    let vector = |name, about, reader, ledger, index, code| NegativeVector {
        name,
        about,
        reader,
        ledger,
        expect: Expect { index, code },
    };

    let flipped_signature = {
        let mut bytes = STANDARD.decode(&base[1].sig).expect("sig is base64");
        bytes[40] ^= 0x01;
        STANDARD.encode(bytes)
    };
    let duration = format!("\"duration_ms\":{}", base[1].check.duration_ms);
    assert!(lines[1].contains(&duration));
    assert!(lines[1].starts_with("{\"v\":1,\"seq\":2,"));

    use FailureCode::*;
    vec![
        vector(
            "tampered_intent",
            "The intent of the second receipt was edited after signing.",
            "all",
            edited(1, None, &|v| v["intent"] = "Nothing to see here".into()),
            1,
            HashMismatch,
        ),
        vector(
            "tampered_cost",
            "The cost of the second receipt was lowered by one millionth of a dollar.",
            "all",
            edited(1, None, &|v| {
                v["cost"]["micro_usd"] = (base[1].cost.micro_usd - 1).into();
            }),
            1,
            HashMismatch,
        ),
        vector(
            "tampered_entities",
            "An entity was removed from the third receipt's footprint.",
            "all",
            edited(2, None, &|v| v["entities"] = Value::Array(vec![])),
            2,
            HashMismatch,
        ),
        vector(
            "tampered_prev",
            "The prev of the third receipt was pointed at the first receipt without signing again. The content no longer matches the hash.",
            "all",
            edited(2, None, &|v| v["prev"] = base[0].hash.to_string().into()),
            2,
            HashMismatch,
        ),
        vector(
            "rehashed_but_not_resigned",
            "The second receipt was edited and its hash recomputed, but the editor has no key, so the old signature is over the old hash. The third receipt then no longer links to it.",
            "all",
            edited(1, None, &|v| {
                v["intent"] = "Nothing to see here".into();
                let canonical = canonical_form_of_json(&v.to_string()).unwrap();
                v["hash"] = Digest::of(canonical.as_bytes()).to_string().into();
            }),
            1,
            BadSignature,
        ),
        vector(
            "signature_from_another_receipt",
            "The second receipt carries the first receipt's signature.",
            "all",
            edited(1, None, &|v| v["sig"] = base[0].sig.clone().into()),
            1,
            BadSignature,
        ),
        vector(
            "signature_bit_flipped",
            "One bit of the second receipt's signature was flipped.",
            "all",
            edited(1, None, &|v| v["sig"] = flipped_signature.clone().into()),
            1,
            BadSignature,
        ),
        vector(
            "signature_without_padding",
            "The second receipt's signature lost its base64 padding. It decodes to the same bytes in a lenient decoder, but a signature has one spelling.",
            "all",
            edited(1, None, &|v| {
                v["sig"] = base[1].sig.trim_end_matches('=').into();
            }),
            1,
            BadSignature,
        ),
        vector(
            "signed_by_another_key",
            "The second receipt was made and signed with other_key and says so in key_id. It is sound under that key, but the ledger is checked against key.",
            "all",
            edited(1, Some(&other), &|v| {
                v["key_id"] = keys::key_id(&other.verifying_key()).to_string().into();
            }),
            1,
            KeyMismatch,
        ),
        vector(
            "another_key_claims_the_key_id",
            "The second receipt was signed with other_key but keeps key's key_id.",
            "all",
            edited(1, Some(&other), &|_| {}),
            1,
            BadSignature,
        ),
        vector(
            "broken_prev_link",
            "The third receipt was signed again with prev set to the first receipt's hash. It is sound on its own and does not link to the second.",
            "all",
            edited(2, Some(&key), &|v| {
                v["prev"] = base[0].hash.to_string().into()
            }),
            2,
            PrevMismatch,
        ),
        vector(
            "second_genesis",
            "The third receipt was signed again with prev set to 64 zeros, as if a new chain started in the middle.",
            "all",
            edited(2, Some(&key), &|v| {
                v["prev"] = Digest::ZERO.to_string().into()
            }),
            2,
            PrevMismatch,
        ),
        vector(
            "seq_skips",
            "The third receipt was signed again with seq 4.",
            "all",
            edited(2, Some(&key), &|v| v["seq"] = 4.into()),
            2,
            SeqGap,
        ),
        vector(
            "seq_repeats",
            "The third receipt was signed again with seq 2.",
            "all",
            edited(2, Some(&key), &|v| v["seq"] = 2.into()),
            2,
            SeqGap,
        ),
        vector(
            "receipt_dropped",
            "The second receipt is missing from the ledger.",
            "all",
            vec![lines[0].clone(), lines[2].clone()],
            1,
            SeqGap,
        ),
        vector(
            "receipts_swapped",
            "The second and third receipts changed places.",
            "all",
            vec![lines[0].clone(), lines[2].clone(), lines[1].clone()],
            1,
            SeqGap,
        ),
        vector(
            "receipt_repeated",
            "The second receipt appears twice.",
            "all",
            vec![lines[0].clone(), lines[1].clone(), lines[1].clone()],
            2,
            SeqGap,
        ),
        vector(
            "float_field",
            "duration_ms of the second receipt is written with a fraction part.",
            "all",
            with(1, lines[1].replace(&duration, &format!("{duration}.0"))),
            1,
            Malformed,
        ),
        vector(
            "duplicate_key",
            "The second receipt has two seq members. A lenient parser keeps one of them and may verify.",
            "all",
            with(
                1,
                lines[1].replacen("{\"v\":1,\"seq\":2,", "{\"v\":1,\"seq\":9,\"seq\":2,", 1),
            ),
            1,
            Malformed,
        ),
        vector(
            "not_json",
            "The second line of the ledger is not JSON.",
            "all",
            with(1, "this line is not a receipt".to_owned()),
            1,
            Malformed,
        ),
        vector(
            "unsupported_version",
            "The second receipt says v is 2 and is correctly signed. A version 1 reader must not guess at a later format.",
            "all",
            edited(1, Some(&key), &|v| v["v"] = 2.into()),
            1,
            Malformed,
        ),
        vector(
            "uppercase_hash",
            "The hash of the second receipt is spelled in uppercase hex.",
            "all",
            edited(1, None, &|v| {
                let hash = base[1].hash.to_string();
                v["hash"] = format!("b3:{}", hash[3..].to_uppercase()).into();
            }),
            1,
            Malformed,
        ),
        vector(
            "unknown_field",
            "The second receipt has a member this version does not define, and is correctly hashed and signed with it. A strict reader refuses it instead of verifying a receipt it does not fully understand.",
            "strict",
            first_two(edited(1, Some(&key), &|v| v["note"] = "extra".into())),
            1,
            Malformed,
        ),
        vector(
            "missing_field",
            "The second receipt has no cost member and is correctly hashed and signed without it.",
            "strict",
            first_two(edited(1, Some(&key), &|v| {
                v.as_object_mut().unwrap().remove("cost");
            })),
            1,
            Malformed,
        ),
        vector(
            "unsafe_integer",
            "micro_usd of the second receipt is 2^53, one past the largest integer every reader holds exactly. Correctly hashed and signed.",
            "strict",
            {
                // The canonicalizer refuses this number, so this one vector
                // is sealed by writing the canonical form by hand: the
                // canonical form of the sound receipt with the number
                // replaced.
                use ed25519_dalek::Signer as _;
                let was = format!("\"micro_usd\":{}", base[1].cost.micro_usd);
                let now = format!("\"micro_usd\":{}", MAX_SAFE_INTEGER + 1);
                let canonical = base[1].canonical_form().unwrap();
                assert_eq!(canonical.matches(&was).count(), 1);
                let hash = Digest::of(canonical.replace(&was, &now).as_bytes());
                let mut value = values[1].clone();
                value["cost"]["micro_usd"] = (MAX_SAFE_INTEGER + 1).into();
                value["hash"] = hash.to_string().into();
                value["sig"] = STANDARD.encode(key.sign(hash.as_bytes()).to_bytes()).into();
                first_two(with(1, value.to_string()))
            },
            1,
            Malformed,
        ),
    ]
}

fn build() -> VectorFile {
    let chain = chain();
    let receipts: Vec<Receipt> = chain.iter().map(|(_, receipt)| receipt.clone()).collect();
    VectorFile {
        about: "Test vectors for Dibs receipts (docs/PROTOCOL.md section 7). The format is described in README.md next to this file. Generated by crates/dibs-receipt/tests/vectors.rs. Do not edit by hand.",
        synthetic: "Everything here is synthetic test data. The agents, intents, commit ids, log hashes and costs are made up and measure nothing.",
        format_version: 1,
        key: key_vector(
            &test_key(),
            "PUBLIC TEST KEY. The seed is the bytes 0 to 31 and is published here. Never use it to sign anything real.",
        ),
        other_key: key_vector(
            &other_key(),
            "PUBLIC TEST KEY. The seed is the bytes 32 to 63. Negative vectors use it as a signer the reader does not trust.",
        ),
        ledger: LedgerVector {
            count: receipts.len(),
            first_seq: receipts[0].seq,
            last_seq: receipts[receipts.len() - 1].seq,
            head: receipts[receipts.len() - 1].hash,
        },
        negative: negative_vectors(&receipts),
        receipts: chain
            .into_iter()
            .map(|(case, receipt)| ReceiptVector {
                name: case.name,
                covers: case.covers,
                canonical: receipt
                    .canonical_form()
                    .expect("test receipts are canonical"),
                hash: receipt.hash,
                sig: receipt.sig.clone(),
                receipt,
            })
            .collect(),
        canonical: canonical_vectors(),
        rejected: rejected_vectors(),
    }
}

fn render(file: &VectorFile) -> String {
    serde_json::to_string_pretty(file).expect("vectors serialize") + "\n"
}

// ---------------------------------------------------------------------------
// Checking the committed file.
// ---------------------------------------------------------------------------

/// With `DIBS_BLESS` set, write the file once before any test reads it.
fn bless_if_asked() {
    static DONE: std::sync::Once = std::sync::Once::new();
    DONE.call_once(|| {
        if std::env::var_os("DIBS_BLESS").is_some() {
            let path = vectors_path();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, render(&build())).unwrap();
        }
    });
}

fn committed() -> Value {
    bless_if_asked();
    let path = vectors_path();
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
    // The strict parser, so the file itself has no floats or duplicate keys.
    parse_strict(&text).expect("the vectors file is strict JSON")
}

fn text(value: &Value) -> &str {
    value
        .as_str()
        .expect("expected a string in the vectors file")
}

fn items(value: &Value) -> &[Value] {
    value
        .as_array()
        .expect("expected an array in the vectors file")
}

/// The public key as a second implementation would get it: from the file.
fn committed_key(file: &Value, which: &str) -> dibs_receipt::VerifyingKey {
    keys::public_key_from_base64(text(&file[which]["public_key_b64"])).unwrap()
}

#[test]
fn committed_file_is_current() {
    bless_if_asked();
    let expected = render(&build());
    let path = vectors_path();
    let found = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        found == expected,
        "{} is out of date. Run: DIBS_BLESS=1 cargo test -p dibs-receipt --test vectors",
        path.display()
    );
}

#[test]
fn keys_derive_from_their_seeds() {
    let file = committed();
    for (which, first_byte) in [("key", 0u8), ("other_key", 32)] {
        let entry = &file[which];
        let seed: [u8; 32] = std::array::from_fn(|i| first_byte + i as u8);
        assert_eq!(text(&entry["seed_hex"]), hex(&seed));
        assert_eq!(STANDARD.decode(text(&entry["seed_b64"])).unwrap(), seed);

        let public = SigningKey::from_bytes(&seed).verifying_key();
        assert_eq!(text(&entry["public_key_hex"]), hex(public.as_bytes()));
        assert_eq!(committed_key(&file, which), public);
        assert_eq!(
            text(&entry["key_id"]),
            Digest::of(public.as_bytes()).to_string()
        );
        assert!(text(&entry["warning"]).starts_with("PUBLIC TEST KEY"));
    }
}

#[test]
fn receipt_vectors_reproduce() {
    let file = committed();
    let signer = test_key();
    let public = committed_key(&file, "key");
    let vectors = items(&file["receipts"]);
    assert!(vectors.len() >= 8);

    for vector in vectors {
        let name = text(&vector["name"]);
        let json = vector["receipt"].to_string();
        let receipt = Receipt::from_json(&json).unwrap_or_else(|e| panic!("{name}: {e}"));

        // Canonical form, from the typed receipt and from the raw text.
        let canonical = text(&vector["canonical"]);
        assert_eq!(receipt.canonical_form().unwrap(), canonical, "{name}");
        assert_eq!(canonical_form_of_json(&json).unwrap(), canonical, "{name}");

        // Hash.
        let hash = Digest::of(canonical.as_bytes());
        assert_eq!(hash.to_string(), text(&vector["hash"]), "{name}");
        assert_eq!(receipt.hash, hash, "{name}");

        // Signature: deterministic, so signing again gives the same bytes.
        assert_eq!(receipt.sig, text(&vector["sig"]), "{name}");
        let draft = Draft {
            seq: receipt.seq,
            prev: receipt.prev,
            ts: receipt.ts.clone(),
            agent: receipt.agent.clone(),
            intent: receipt.intent.clone(),
            trunk_before: receipt.trunk_before.clone(),
            trunk_after: receipt.trunk_after.clone(),
            entities: receipt.entities.clone(),
            check: receipt.check.clone(),
            cost: receipt.cost.clone(),
            rejected_before: receipt.rejected_before,
        };
        assert_eq!(draft.sign(&signer).unwrap(), receipt, "{name}");

        assert_eq!(verify_receipt(&receipt, &public), vec![], "{name}");
    }
}

/// The canonical form of the first vector, typed by hand from the rules in
/// the protocol, not produced by this crate. It anchors the vectors to the
/// specification instead of to whatever the code happens to print.
#[test]
fn first_vector_matches_a_hand_written_canonical_form() {
    let file = committed();
    let vector = &items(&file["receipts"])[0];
    let by_hand = concat!(
        r#"{"agent":"agent-3","#,
        r#""check":{"cmd":"make check-xdiff","duration_ms":18422,"#,
        r#""log_hash":"b3:LOG","passed":true},"#,
        r#""cost":{"cache_read_tokens":1650200,"input_tokens":182340,"micro_usd":412000,"#,
        r#""model":"claude-sonnet-5-5","output_tokens":9120,"wall_ms":301000},"#,
        r#""entities":[{"change":"body","id":"xdiff/xprepare.c#fn:xdl_cleanup_records"}],"#,
        r#""intent":"Skip the hash table rebuild when the window is unchanged","#,
        r#""key_id":"b3:KEY","#,
        r#""prev":"b3:0000000000000000000000000000000000000000000000000000000000000000","#,
        r#""rejected_before":0,"seq":1,"#,
        r#""trunk_after":"AFTER","trunk_before":"BEFORE","#,
        r#""ts":"2026-12-10T08:15:30Z","v":1}"#
    )
    .replace("b3:LOG", text(&vector["receipt"]["check"]["log_hash"]))
    .replace("b3:KEY", text(&file["key"]["key_id"]))
    .replace("AFTER", text(&vector["receipt"]["trunk_after"]))
    .replace("BEFORE", text(&vector["receipt"]["trunk_before"]));
    assert_eq!(text(&vector["canonical"]), by_hand);
}

/// Spot checks, typed by hand, that the edge cases come out as the protocol
/// says and not merely as this crate prints them.
#[test]
fn edge_cases_are_spelled_as_the_protocol_says() {
    let file = committed();
    let canonical_of = |name: &str| -> String {
        let vector = items(&file["receipts"])
            .iter()
            .find(|vector| text(&vector["name"]) == name)
            .unwrap_or_else(|| panic!("no vector named {name}"));
        text(&vector["canonical"]).to_owned()
    };

    let controls = canonical_of("control_characters");
    assert!(controls.contains(
        "line one\\nline two\\r\\n\\ttabbed, bs \\b ff \\f nul \\u0000 soh \\u0001 vt \\u000b esc \\u001b us \\u001f del \u{7f} ls \u{2028} ps \u{2029} bom \u{feff} end"
    ));
    assert!(controls.contains(r#""cmd":"make\tcheck""#));

    let html = canonical_of("html_quotes_backslashes");
    assert!(html.contains(
        r#"Escape <b>&amp;</b> in \"quoted\" 'text', keep C:\\path\\to and a/b, close </script>"#
    ));

    let non_ascii = canonical_of("non_ascii");
    assert!(
        non_ascii.contains("cafe\u{301}, "),
        "must not be normalized"
    );
    assert!(non_ascii.contains("\u{1F680}"));
    assert!(!non_ascii.contains("\\u"));

    assert!(canonical_of("empty_entities").contains(r#""entities":[],"intent":"","#));

    let large = canonical_of("large_integers");
    for member in [
        r#""duration_ms":9007199254740991,"#,
        r#""cache_read_tokens":1000000000000000,"#,
        r#""input_tokens":9007199254740990,"#,
        r#""micro_usd":9007199254740991,"#,
        r#""output_tokens":4503599627370497,"#,
        r#""wall_ms":4294967296}"#,
        r#""rejected_before":4294967297,"#,
    ] {
        assert!(large.contains(member), "{member}");
    }

    assert!(canonical_of("rejected_then_landed").contains(r#""rejected_before":2,"#));
    assert!(canonical_of("zero_cost").contains(
        r#""cost":{"cache_read_tokens":0,"input_tokens":0,"micro_usd":0,"model":"","output_tokens":0,"wall_ms":0}"#
    ));
    assert!(canonical_of("text_that_looks_like_json").contains(
        r#"Literal \\u0041 and \\n stay as typed; {\"hash\":\"b3:00\",\"sig\":\"AA==\"} is just text."#
    ));
    // Entities keep their order: z before a.
    let kinds = canonical_of("all_change_kinds");
    assert!(kinds.find("a/z.c#fn:z").unwrap() < kinds.find("a/a.c#fn:a").unwrap());
}

#[test]
fn the_chain_verifies_as_a_ledger() {
    let file = committed();
    let public = committed_key(&file, "key");
    let vectors = items(&file["receipts"]);
    let receipts: Vec<Receipt> = vectors
        .iter()
        .map(|vector| Receipt::from_json(&vector["receipt"].to_string()).unwrap())
        .collect();

    let report = verify_ledger(&receipts, &public);
    assert!(report.ok, "{:?}", report.first_failure);
    assert!(report.from_genesis);
    let ledger = &file["ledger"];
    assert_eq!(report.count as u64, ledger["count"].as_u64().unwrap());
    assert_eq!(report.first_seq, ledger["first_seq"].as_u64());
    assert_eq!(report.last_seq, ledger["last_seq"].as_u64());
    assert_eq!(report.head.unwrap().to_string(), text(&ledger["head"]));
    assert_eq!(report.key_id.to_string(), text(&file["key"]["key_id"]));

    // The same ledger as JSON Lines and as one JSON array.
    let lines: String = vectors
        .iter()
        .map(|vector| vector["receipt"].to_string() + "\n")
        .collect();
    assert_eq!(verify_ledger_text(&lines, &public).unwrap(), report);
    let array = Value::Array(vectors.iter().map(|v| v["receipt"].clone()).collect());
    assert_eq!(
        verify_ledger_text(&array.to_string(), &public).unwrap(),
        report
    );

    // And not under the other key.
    assert!(!verify_ledger(&receipts, &committed_key(&file, "other_key")).ok);
}

#[test]
fn canonical_vectors_reproduce() {
    let file = committed();
    let vectors = items(&file["canonical"]);
    assert!(!vectors.is_empty());
    for vector in vectors {
        let name = text(&vector["name"]);
        let canonical = canonicalize(&parse_strict(text(&vector["input"])).unwrap()).unwrap();
        assert_eq!(canonical, text(&vector["canonical"]), "{name}");
        assert_eq!(
            Digest::of(canonical.as_bytes()).to_string(),
            text(&vector["hash"]),
            "{name}"
        );
    }

    // Two of them against forms typed by hand.
    let expected = |name: &str| -> &str {
        let vector = vectors.iter().find(|v| text(&v["name"]) == name).unwrap();
        text(&vector["canonical"])
    };
    assert_eq!(
        expected("key_order_is_by_code_point"),
        "{\"\":4,\"B\":9,\"Z\":5,\"a\":7,\"aa\":8,\"z\":3,\"\u{e9}\":6,\"\u{FF61}\":2,\"\u{1F600}\":1}"
    );
    assert_eq!(
        expected("escapes_are_shortened"),
        "{\"s\":\"A\u{e9}\u{e9}<>&/\u{1F600}\u{2028}\u{7f}\"}"
    );
    assert_eq!(
        expected("escapes_that_stay"),
        r#"{"s":"\"\\\n\r\t\b\f\u0000\u001f"}"#
    );
}

#[test]
fn rejected_vectors_are_refused() {
    let file = committed();
    let vectors = items(&file["rejected"]);
    assert!(!vectors.is_empty());
    for vector in vectors {
        let name = text(&vector["name"]);
        let refused = match parse_strict(text(&vector["input"])) {
            Err(_) => true,
            Ok(value) => canonicalize(&value).is_err(),
        };
        assert!(refused, "{name} was accepted");
        assert!(
            [
                "float",
                "duplicate_key",
                "syntax",
                "lone_surrogate",
                "safe_integer"
            ]
            .contains(&text(&vector["rule"])),
            "{name}"
        );
    }
}

#[test]
fn negative_vectors_fail_where_they_should() {
    let file = committed();
    let public = committed_key(&file, "key");
    let vectors = items(&file["negative"]);
    assert!(vectors.len() >= 3);
    for vector in vectors {
        let name = text(&vector["name"]);
        let lines: Vec<&str> = items(&vector["ledger"]).iter().map(text).collect();
        let report = verify_ledger_text(&lines.join("\n"), &public).unwrap();
        assert!(!report.ok, "{name} verified");
        assert_eq!(report.head, None, "{name}");

        let first = report
            .first_failure
            .expect("a failed ledger has a first failure");
        assert_eq!(
            first.index as u64,
            vector["expect"]["index"].as_u64().unwrap(),
            "{name}: {}",
            first.message
        );
        let code = serde_json::to_value(first.code).unwrap();
        assert_eq!(code, vector["expect"]["code"], "{name}: {}", first.message);
        // Everything before the first failure is sound.
        assert!(
            report.verdicts[..first.index].iter().all(|v| v.ok),
            "{name}"
        );
        assert!(
            ["all", "strict"].contains(&text(&vector["reader"])),
            "{name}"
        );
    }

    // The vector signed by the other key is sound under that key, apart
    // from not linking into this chain's signer. It shows that key_mismatch
    // is about which key, not about a bad signature.
    let vector = vectors
        .iter()
        .find(|v| text(&v["name"]) == "signed_by_another_key")
        .unwrap();
    let receipt = Receipt::from_json(text(&items(&vector["ledger"])[1])).unwrap();
    assert_eq!(
        verify_receipt(&receipt, &committed_key(&file, "other_key")),
        vec![]
    );
}
