//! Property tests for the canonical form and for receipt verification.
//!
//! The unit tests pin down chosen examples. These tests state the rules and
//! let proptest look for a counterexample:
//!
//! - the canonical form does not depend on how the JSON text was written
//!   (member order, whitespace, choice of escapes),
//! - it is a fixed point: canonical(parse(canonical(x))) == canonical(x),
//! - it loses nothing and is never longer than any other spelling,
//! - a signed receipt verifies, and changing any one thing in it does not.

use dibs_receipt::{
    Change, Check, Cost, Digest, Draft, EntityChange, FailureCode, MAX_SAFE_INTEGER, Receipt,
    SigningKey, canonical_form_of_json, canonicalize, parse_strict, verify_ledger, verify_receipt,
    verify_receipt_json,
};
use proptest::prelude::*;
use serde_json::{Map, Value};

/// A JSON document as a tree whose objects remember member order, so the
/// tests can write the same document with its members in any order. (A
/// `serde_json::Value` cannot: its map decides the order.)
#[derive(Clone, Debug)]
enum Json {
    Null,
    Bool(bool),
    Int(i64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

impl Json {
    fn to_value(&self) -> Value {
        match self {
            Json::Null => Value::Null,
            Json::Bool(b) => Value::Bool(*b),
            Json::Int(n) => Value::from(*n),
            Json::Str(s) => Value::String(s.clone()),
            Json::Arr(items) => Value::Array(items.iter().map(Json::to_value).collect()),
            Json::Obj(members) => Value::Object(
                members
                    .iter()
                    .map(|(key, member)| (key.clone(), member.to_value()))
                    .collect::<Map<_, _>>(),
            ),
        }
    }

    fn from_value(value: &Value) -> Json {
        match value {
            Value::Null => Json::Null,
            Value::Bool(b) => Json::Bool(*b),
            Value::Number(n) => Json::Int(n.as_i64().expect("test values hold safe integers")),
            Value::String(s) => Json::Str(s.clone()),
            Value::Array(items) => Json::Arr(items.iter().map(Json::from_value).collect()),
            Value::Object(object) => Json::Obj(
                object
                    .iter()
                    .map(|(key, member)| (key.clone(), Json::from_value(member)))
                    .collect(),
            ),
        }
    }
}

/// A stream of small choices drawn from proptest's bytes. Reading past the
/// end wraps around, so any non-empty byte string drives a whole rendering
/// and shrinking the bytes shrinks the rendering toward the plain one.
struct Choices<'a> {
    bytes: &'a [u8],
    next: usize,
}

impl<'a> Choices<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Choices { bytes, next: 0 }
    }

    fn pick(&mut self, options: usize) -> usize {
        let byte = self.bytes[self.next % self.bytes.len()];
        // Mix in the position so that a short byte string does not make
        // every choice the same.
        let mixed = (byte as usize).wrapping_add(self.next.wrapping_mul(7));
        self.next += 1;
        mixed % options
    }
}

/// Write `json` as valid JSON text in a spelling picked by `choices`: object
/// members in a shuffled order, whitespace between tokens, and escapes where
/// none are needed.
fn write_sloppy(json: &Json, choices: &mut Choices<'_>, out: &mut String) {
    fn space(choices: &mut Choices<'_>, out: &mut String) {
        const SPACE: [&str; 6] = ["", "", " ", "\n", "\t", " \r\n  "];
        out.push_str(SPACE[choices.pick(SPACE.len())]);
    }

    space(choices, out);
    match json {
        Json::Null => out.push_str("null"),
        Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Json::Int(n) => out.push_str(&n.to_string()),
        Json::Str(s) => write_sloppy_string(s, choices, out),
        Json::Arr(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_sloppy(item, choices, out);
            }
            space(choices, out);
            out.push(']');
        }
        Json::Obj(members) => {
            // Fisher-Yates shuffle driven by the choices.
            let mut order: Vec<usize> = (0..members.len()).collect();
            for i in (1..order.len()).rev() {
                order.swap(i, choices.pick(i + 1));
            }
            out.push('{');
            for (position, index) in order.into_iter().enumerate() {
                if position > 0 {
                    out.push(',');
                }
                let (key, member) = &members[index];
                space(choices, out);
                write_sloppy_string(key, choices, out);
                space(choices, out);
                out.push(':');
                write_sloppy(member, choices, out);
            }
            space(choices, out);
            out.push('}');
        }
    }
    space(choices, out);
}

fn write_sloppy_string(text: &str, choices: &mut Choices<'_>, out: &mut String) {
    let unicode_escape = |c: char, upper: bool, out: &mut String| {
        let mut units = [0u16; 2];
        for unit in c.encode_utf16(&mut units) {
            if upper {
                out.push_str(&format!("\\u{unit:04X}"));
            } else {
                out.push_str(&format!("\\u{unit:04x}"));
            }
        }
    };

    out.push('"');
    for c in text.chars() {
        let short = match c {
            '"' => Some("\\\""),
            '\\' => Some("\\\\"),
            '\n' => Some("\\n"),
            '\r' => Some("\\r"),
            '\t' => Some("\\t"),
            '\u{08}' => Some("\\b"),
            '\u{0c}' => Some("\\f"),
            _ => None,
        };
        let must_escape = short.is_some() || c < '\u{20}';
        match (choices.pick(5), short) {
            // The long escape is always allowed.
            (0, _) => unicode_escape(c, false, out),
            (1, _) => unicode_escape(c, true, out),
            (_, Some(short)) => out.push_str(short),
            (_, None) if must_escape => unicode_escape(c, false, out),
            (2, None) if c == '/' => out.push_str("\\/"),
            (_, None) => out.push(c),
        }
    }
    out.push('"');
}

fn sloppy(json: &Json, noise: &[u8]) -> String {
    let mut out = String::new();
    write_sloppy(json, &mut Choices::new(noise), &mut out);
    out
}

fn noise() -> impl Strategy<Value = Vec<u8>> {
    prop::collection::vec(any::<u8>(), 1..64)
}

/// Integers across the whole safe range, with the edges made likely.
fn safe_int() -> impl Strategy<Value = i64> {
    let max = MAX_SAFE_INTEGER as i64;
    prop_oneof![
        4 => -1000i64..1000,
        4 => -max..=max,
        1 => Just(max),
        1 => Just(-max),
        1 => Just(max - 1),
        1 => Just(0),
    ]
}

/// Strings that mix ordinary text with every character class the canonical
/// form treats specially.
fn tricky_string() -> impl Strategy<Value = String> {
    let special = prop::sample::select(vec![
        '"',
        '\\',
        '/',
        '\n',
        '\r',
        '\t',
        '\u{08}',
        '\u{0c}',
        '\u{00}',
        '\u{01}',
        '\u{1f}',
        '\u{7f}',
        '<',
        '>',
        '&',
        '\'',
        '\u{2028}',
        '\u{2029}',
        '\u{e9}',
        '\u{301}',
        '\u{65e5}',
        '\u{d7ff}',
        '\u{e000}',
        '\u{ff61}',
        '\u{fffd}',
        '\u{1F600}',
        '\u{10ffff}',
        'a',
        'Z',
        ' ',
    ]);
    prop_oneof![
        2 => any::<String>(),
        3 => prop::collection::vec(prop_oneof![special, any::<char>()], 0..12)
            .prop_map(|chars| chars.into_iter().collect()),
        1 => "[a-z_]{1,8}",
    ]
}

fn json() -> impl Strategy<Value = Json> {
    let leaf = prop_oneof![
        Just(Json::Null),
        any::<bool>().prop_map(Json::Bool),
        safe_int().prop_map(Json::Int),
        tricky_string().prop_map(Json::Str),
    ];
    leaf.prop_recursive(4, 48, 6, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..6).prop_map(Json::Arr),
            prop::collection::vec((tricky_string(), inner), 0..6).prop_map(|mut members| {
                // Keys must be unique: keep the first of each.
                let mut seen = std::collections::HashSet::new();
                members.retain(|(key, _)| seen.insert(key.clone()));
                Json::Obj(members)
            }),
        ]
    })
}

fn digest() -> impl Strategy<Value = Digest> {
    any::<[u8; 32]>().prop_map(Digest::from_bytes)
}

fn counter() -> impl Strategy<Value = u64> {
    prop_oneof![
        3 => 0u64..2_000_000,
        2 => 0..=MAX_SAFE_INTEGER,
        1 => Just(MAX_SAFE_INTEGER),
        1 => Just(0),
    ]
}

fn change() -> impl Strategy<Value = Change> {
    prop::sample::select(vec![Change::Body, Change::Sig, Change::Add, Change::Del])
}

fn draft() -> impl Strategy<Value = Draft> {
    let entities = prop::collection::vec(
        (tricky_string(), change()).prop_map(|(id, change)| EntityChange { id, change }),
        0..4,
    );
    let check = (tricky_string(), any::<bool>(), counter(), digest()).prop_map(
        |(cmd, passed, duration_ms, log_hash)| Check {
            cmd,
            passed,
            duration_ms,
            log_hash,
        },
    );
    let cost = (
        tricky_string(),
        counter(),
        counter(),
        counter(),
        counter(),
        counter(),
    )
        .prop_map(
            |(model, input_tokens, output_tokens, cache_read_tokens, micro_usd, wall_ms)| Cost {
                model,
                input_tokens,
                output_tokens,
                cache_read_tokens,
                micro_usd,
                wall_ms,
            },
        );
    (
        (0..MAX_SAFE_INTEGER - 16, digest(), tricky_string()),
        (
            tricky_string(),
            tricky_string(),
            "[0-9a-f]{40}",
            "[0-9a-f]{40}",
        ),
        (entities, check, cost, counter()),
    )
        .prop_map(
            |(
                (seq, prev, ts),
                (agent, intent, trunk_before, trunk_after),
                (entities, check, cost, rejected_before),
            )| Draft {
                seq,
                prev,
                ts,
                agent,
                intent,
                trunk_before,
                trunk_after,
                entities,
                check,
                cost,
                rejected_before,
            },
        )
}

fn signing_key() -> impl Strategy<Value = SigningKey> {
    any::<[u8; 32]>().prop_map(|seed| SigningKey::from_bytes(&seed))
}

/// Every scalar in a JSON value, as the list of steps that leads to it.
fn leaf_paths(value: &Value, here: &mut Vec<String>, out: &mut Vec<Vec<String>>) {
    match value {
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                here.push(index.to_string());
                leaf_paths(item, here, out);
                here.pop();
            }
        }
        Value::Object(object) => {
            for (key, member) in object {
                here.push(key.clone());
                leaf_paths(member, here, out);
                here.pop();
            }
        }
        _ => out.push(here.clone()),
    }
}

fn at_path<'a>(value: &'a mut Value, path: &[String]) -> &'a mut Value {
    path.iter().fold(value, |value, step| match value {
        Value::Array(items) => &mut items[step.parse::<usize>().unwrap()],
        other => &mut other[step.as_str()],
    })
}

/// Change one scalar to a different scalar of the same JSON type, keeping
/// the receipt well formed where the field allows it.
fn mutate_leaf(leaf: &mut Value, pick: usize) {
    *leaf = match &*leaf {
        Value::Bool(b) => Value::Bool(!b),
        Value::Number(n) => {
            let n = n.as_u64().unwrap();
            Value::from(
                if n == 0 || (pick.is_multiple_of(2) && n < MAX_SAFE_INTEGER) {
                    n + 1
                } else {
                    n - 1
                },
            )
        }
        Value::String(s) => {
            let mut chars: Vec<char> = s.chars().collect();
            if chars.is_empty() {
                Value::String("x".to_owned())
            } else {
                // Swap one character for another that is valid in hex and in
                // base64, so digests and signatures stay well formed and the
                // failure is in the check itself, not in the parser.
                let position = pick % chars.len();
                chars[position] = if chars[position] == 'a' { 'b' } else { 'a' };
                Value::String(chars.into_iter().collect())
            }
        }
        _ => unreachable!("receipts hold no nulls"),
    };
}

proptest! {
    #[test]
    fn canonical_form_is_a_fixed_point(doc in json(), noise in noise()) {
        let first = canonicalize(&parse_strict(&sloppy(&doc, &noise)).unwrap()).unwrap();
        let second = canonicalize(&parse_strict(&first).unwrap()).unwrap();
        prop_assert_eq!(first, second);
    }

    #[test]
    fn canonical_form_ignores_order_whitespace_and_escapes(
        doc in json(),
        noise_a in noise(),
        noise_b in noise(),
    ) {
        let a = canonicalize(&parse_strict(&sloppy(&doc, &noise_a)).unwrap()).unwrap();
        let b = canonicalize(&parse_strict(&sloppy(&doc, &noise_b)).unwrap()).unwrap();
        prop_assert_eq!(&a, &b);
        // And it agrees with the form taken straight from the value.
        prop_assert_eq!(a, canonicalize(&doc.to_value()).unwrap());
    }

    #[test]
    fn canonical_form_loses_nothing(doc in json()) {
        let canonical = canonicalize(&doc.to_value()).unwrap();
        prop_assert_eq!(parse_strict(&canonical).unwrap(), doc.to_value());
    }

    #[test]
    fn canonical_form_is_the_shortest_spelling(doc in json(), noise in noise()) {
        let canonical = canonicalize(&doc.to_value()).unwrap();
        prop_assert!(canonical.len() <= sloppy(&doc, &noise).len());
    }

    /// serde_json's compact writer is an independent implementation that
    /// happens to use the same escapes. When its map is sorted (the default;
    /// the `preserve_order` feature changes that) the two must agree.
    #[test]
    fn canonical_form_matches_serde_json_when_its_map_is_sorted(doc in json()) {
        let mut probe = Map::new();
        probe.insert("b".to_owned(), Value::Null);
        probe.insert("a".to_owned(), Value::Null);
        if probe.keys().next().map(String::as_str) == Some("a") {
            let value = doc.to_value();
            prop_assert_eq!(
                canonicalize(&value).unwrap(),
                serde_json::to_string(&value).unwrap()
            );
        }
    }

    #[test]
    fn duplicate_keys_are_refused_wherever_they_are(
        doc in json(),
        key in tricky_string(),
        noise in noise(),
    ) {
        let twice = Json::Arr(vec![
            doc.clone(),
            Json::Obj(vec![(key.clone(), doc), (key, Json::Null)]),
        ]);
        // No shuffle can separate the two equal keys into different objects.
        prop_assert!(parse_strict(&sloppy(&twice, &noise)).is_err());
    }

}

proptest! {
    // Each case signs and verifies, which is slow in an unoptimized test
    // build, so these run fewer cases than the default. Random picks may
    // miss a field; `changing_each_field_in_turn_breaks_verification` below
    // walks all of them.
    #![proptest_config(ProptestConfig::with_cases(96))]

    #[test]
    fn a_signed_receipt_verifies_however_its_json_is_written(
        draft in draft(),
        key in signing_key(),
        noise in noise(),
    ) {
        let receipt = draft.sign(&key).unwrap();
        let public = key.verifying_key();
        prop_assert_eq!(verify_receipt(&receipt, &public), vec![]);

        let plain = serde_json::to_string(&receipt).unwrap();
        prop_assert_eq!(&Receipt::from_json(&plain).unwrap(), &receipt);

        let rewritten = sloppy(&Json::from_value(&serde_json::to_value(&receipt).unwrap()), &noise);
        prop_assert_eq!(&Receipt::from_json(&rewritten).unwrap(), &receipt);
        prop_assert!(verify_receipt_json(&rewritten, &public).ok);
        // Hashing the typed receipt is hashing the text.
        prop_assert_eq!(
            canonical_form_of_json(&rewritten).unwrap(),
            receipt.canonical_form().unwrap()
        );
    }

    #[test]
    fn changing_any_field_breaks_verification(
        draft in draft(),
        key in signing_key(),
        which in any::<prop::sample::Index>(),
        pick in any::<usize>(),
    ) {
        let receipt = draft.sign(&key).unwrap();
        let public = key.verifying_key();
        let mut value = serde_json::to_value(&receipt).unwrap();

        let mut paths = Vec::new();
        leaf_paths(&value, &mut Vec::new(), &mut paths);
        let path = which.get(&paths);
        mutate_leaf(at_path(&mut value, path), pick);

        let verdict = verify_receipt_json(&value.to_string(), &public);
        prop_assert!(!verdict.ok, "changing {:?} went unnoticed", path);

        // When the change leaves a well formed receipt, the failure is the
        // one the field calls for.
        let codes: Vec<FailureCode> = verdict.failures.iter().map(|f| f.code).collect();
        if codes != [FailureCode::Malformed] {
            let expected = match path[0].as_str() {
                "sig" => vec![FailureCode::BadSignature],
                "hash" => vec![FailureCode::HashMismatch, FailureCode::BadSignature],
                "key_id" => vec![FailureCode::HashMismatch, FailureCode::KeyMismatch],
                _ => vec![FailureCode::HashMismatch],
            };
            prop_assert_eq!(codes, expected, "after changing {:?}", path);
        }
    }

    #[test]
    fn adding_or_removing_an_entity_breaks_verification(
        draft in draft(),
        key in signing_key(),
        extra in (tricky_string(), change()),
        remove in any::<bool>(),
    ) {
        let mut receipt = draft.sign(&key).unwrap();
        if remove && !receipt.entities.is_empty() {
            receipt.entities.pop();
        } else {
            receipt.entities.push(EntityChange { id: extra.0, change: extra.1 });
        }
        let codes: Vec<FailureCode> = verify_receipt(&receipt, &key.verifying_key())
            .iter()
            .map(|f| f.code)
            .collect();
        prop_assert_eq!(codes, vec![FailureCode::HashMismatch]);
    }

    #[test]
    fn a_receipt_does_not_verify_under_another_key(
        draft in draft(),
        key in signing_key(),
        other in signing_key(),
    ) {
        prop_assume!(key.verifying_key() != other.verifying_key());
        let receipt = draft.sign(&key).unwrap();
        let codes: Vec<FailureCode> = verify_receipt(&receipt, &other.verifying_key())
            .iter()
            .map(|f| f.code)
            .collect();
        prop_assert_eq!(codes, vec![FailureCode::KeyMismatch, FailureCode::BadSignature]);
    }

    #[test]
    fn a_chain_verifies_and_any_reordering_does_not(
        drafts in prop::collection::vec(draft(), 2..6),
        key in signing_key(),
        first_seq in 0u64..1_000_000,
        a in any::<prop::sample::Index>(),
        b in any::<prop::sample::Index>(),
        edit in 0usize..3,
    ) {
        let public = key.verifying_key();
        let mut receipts: Vec<Receipt> = Vec::new();
        for (offset, mut draft) in drafts.into_iter().enumerate() {
            draft.seq = first_seq + offset as u64;
            draft.prev = receipts.last().map_or(Digest::ZERO, |r| r.hash);
            receipts.push(draft.sign(&key).unwrap());
        }

        let report = verify_ledger(&receipts, &public);
        prop_assert!(report.ok);
        prop_assert!(report.from_genesis);
        prop_assert_eq!(report.head, Some(receipts.last().unwrap().hash));
        // Any slice of a sound ledger is sound.
        let from = a.index(receipts.len());
        prop_assert!(verify_ledger(&receipts[from..], &public).ok);

        let (i, j) = (a.index(receipts.len()), b.index(receipts.len()));
        match edit {
            // Drop one receipt. Dropping the first or the last leaves a
            // shorter sound chain, which only the head and the first seq
            // reveal, so drop from the inside.
            0 if receipts.len() > 2 => {
                receipts.remove(1 + i % (receipts.len() - 2));
            }
            // Repeat one receipt.
            1 => {
                let repeated = receipts[i].clone();
                receipts.insert(i, repeated);
            }
            // Swap two receipts.
            _ => {
                prop_assume!(i != j);
                receipts.swap(i, j);
            }
        }
        let report = verify_ledger(&receipts, &public);
        prop_assert!(!report.ok);
        prop_assert!(report.head.is_none());
        let first = report.first_failure.unwrap();
        prop_assert!(matches!(first.code, FailureCode::SeqGap | FailureCode::PrevMismatch));
    }
}

/// The exhaustive counterpart of `changing_any_field_breaks_verification`:
/// one receipt with every kind of content, every scalar in it changed in
/// turn, in several ways. No change may go unnoticed.
#[test]
fn changing_each_field_in_turn_breaks_verification() {
    let key = SigningKey::from_bytes(&[42; 32]);
    let public = key.verifying_key();
    let receipt = Draft {
        seq: 7,
        prev: Digest::of(b"receipt 6"),
        ts: "2026-12-10T08:15:30Z".into(),
        agent: "agent-3".into(),
        intent: "Skip the rebuild".into(),
        trunk_before: "a".repeat(40),
        trunk_after: "b".repeat(40),
        entities: vec![
            EntityChange {
                id: "src/a.c#fn:f".into(),
                change: Change::Body,
            },
            EntityChange {
                id: "src/b.c#fn:g".into(),
                change: Change::Add,
            },
        ],
        check: Check {
            cmd: "make check".into(),
            passed: true,
            duration_ms: 18_422,
            log_hash: Digest::of(b"log"),
        },
        cost: Cost {
            model: "test-model".into(),
            input_tokens: 182_340,
            output_tokens: 9_120,
            cache_read_tokens: 1_650_200,
            micro_usd: 412_000,
            wall_ms: 301_000,
        },
        rejected_before: 1,
    }
    .sign(&key)
    .unwrap();
    let value = serde_json::to_value(&receipt).unwrap();
    assert!(verify_receipt_json(&value.to_string(), &public).ok);

    let mut paths = Vec::new();
    leaf_paths(&value, &mut Vec::new(), &mut paths);
    // 15 top-level members, of which entities, check and cost hold 4, 4 and 6
    // scalars: 12 + 4 + 4 + 6.
    assert_eq!(paths.len(), 26);

    for path in &paths {
        for pick in 0..100 {
            let mut changed = value.clone();
            mutate_leaf(at_path(&mut changed, path), pick);
            assert_ne!(changed, value);
            let verdict = verify_receipt_json(&changed.to_string(), &public);
            assert!(
                !verdict.ok,
                "changing {path:?} (pick {pick}) went unnoticed"
            );
        }
    }
}
