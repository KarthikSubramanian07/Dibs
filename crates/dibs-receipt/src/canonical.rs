//! The canonical form: the one byte string a receipt hashes to.
//!
//! Two programs that agree on a receipt's content must agree on its hash, so
//! the bytes that go into the hash cannot depend on a serializer's taste for
//! key order, whitespace, number format or escapes. This module fixes all
//! four (PROTOCOL.md section 7):
//!
//! - object keys sorted by Unicode code point at every level,
//! - no whitespace between tokens,
//! - integers only, in plain decimal,
//! - the shortest escape for each string character.
//!
//! The writer is written out by hand over [`serde_json::Value`] instead of
//! borrowing a serializer's defaults. Defaults change with crate features
//! (`preserve_order` changes key order, for one), and the hash must not.

use std::fmt;

use serde::de::{self, DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};
use thiserror::Error;

/// Largest integer magnitude the canonical form accepts: 2^53 - 1.
///
/// A receipt is read by the Go signer, this verifier and JavaScript in the
/// browser. JavaScript numbers are IEEE 754 doubles, exact only up to this
/// bound. Refusing larger integers means a receipt can pass through
/// `JSON.parse` and `JSON.stringify` on its way to the verifier and still hash
/// to the same value. This is the same limit I-JSON (RFC 7493) recommends.
pub const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// Why a JSON value has no canonical form.
#[derive(Debug, Error, PartialEq, Eq, Clone)]
pub enum CanonicalError {
    /// A number with a fraction or exponent, or one too large for 64 bits.
    #[error("{path}: number {number} is not an integer; receipts hold integers only")]
    NotAnInteger {
        /// Where the number sits, for example `$.cost.micro_usd`.
        path: String,
        /// The number as serde_json prints it.
        number: String,
    },
    /// An integer whose magnitude is above [`MAX_SAFE_INTEGER`].
    #[error("{path}: integer {number} is outside the safe range of plus or minus 2^53 - 1")]
    UnsafeInteger {
        /// Where the number sits.
        path: String,
        /// The integer in decimal.
        number: String,
    },
}

impl CanonicalError {
    /// Prefix the error's path with one more step, innermost first.
    fn under(mut self, step: fmt::Arguments<'_>) -> Self {
        let (Self::NotAnInteger { path, .. } | Self::UnsafeInteger { path, .. }) = &mut self;
        path.insert_str(0, &step.to_string());
        self
    }
}

/// Write `value` in canonical form.
///
/// The result is valid JSON and parses back to an equal value, so the
/// function is idempotent through a parse.
pub fn canonicalize(value: &Value) -> Result<String, CanonicalError> {
    let mut out = String::new();
    write_value(&mut out, value).map_err(|e| e.under(format_args!("$")))?;
    Ok(out)
}

/// Write the canonical form of an object after dropping the top-level keys in
/// `without`. Receipt hashing uses this to leave out `hash` and `sig`.
pub fn canonicalize_object_without(
    object: &Map<String, Value>,
    without: &[&str],
) -> Result<String, CanonicalError> {
    let mut out = String::new();
    write_object(&mut out, object, without).map_err(|e| e.under(format_args!("$")))?;
    Ok(out)
}

fn write_value(out: &mut String, value: &Value) -> Result<(), CanonicalError> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(number) => write_integer(out, number)?,
        Value::String(text) => write_string(out, text),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_value(out, item).map_err(|e| e.under(format_args!("[{index}]")))?;
            }
            out.push(']');
        }
        Value::Object(object) => write_object(out, object, &[])?,
    }
    Ok(())
}

fn write_object(
    out: &mut String,
    object: &Map<String, Value>,
    without: &[&str],
) -> Result<(), CanonicalError> {
    let mut members: Vec<(&String, &Value)> = object
        .iter()
        .filter(|(key, _)| !without.contains(&key.as_str()))
        .collect();
    // Comparing UTF-8 bytes orders strings by code point. Comparing UTF-16
    // units, as JavaScript's default sort does, puts U+10000 and above before
    // U+E000..U+FFFF and is the wrong order.
    members.sort_unstable_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));

    out.push('{');
    for (index, (key, member)) in members.into_iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        write_string(out, key);
        out.push(':');
        write_value(out, member).map_err(|e| e.under(format_args!(".{key}")))?;
    }
    out.push('}');
    Ok(())
}

fn write_integer(out: &mut String, number: &Number) -> Result<(), CanonicalError> {
    // `as_u64` and `as_i64` answer only for integers. A float, even one with
    // an integral value such as 1.0, falls through to the error. Rust prints
    // integers in plain decimal with no sign for zero and no leading zeros,
    // which is the canonical spelling.
    let (magnitude, decimal) = if let Some(unsigned) = number.as_u64() {
        (unsigned, unsigned.to_string())
    } else if let Some(signed) = number.as_i64() {
        (signed.unsigned_abs(), signed.to_string())
    } else {
        return Err(CanonicalError::NotAnInteger {
            path: String::new(),
            number: number.to_string(),
        });
    };
    if magnitude > MAX_SAFE_INTEGER {
        return Err(CanonicalError::UnsafeInteger {
            path: String::new(),
            number: decimal,
        });
    }
    out.push_str(&decimal);
    Ok(())
}

/// Write a JSON string with the shortest escape for every character.
///
/// Only the quote, the backslash and the control characters below U+0020 are
/// escaped. `<`, `>`, `&`, U+007F, U+2028, U+2029 and all other non-ASCII text
/// are written as they are, in UTF-8.
fn write_string(out: &mut String, text: &str) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            c if c < '\u{20}' => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Parse JSON text into a value, refusing what the canonical form cannot
/// carry or what would make the text ambiguous:
///
/// - a number with a fraction or an exponent (also `-0`, and integers that do
///   not fit in 64 bits, which the parser reads as floats),
/// - an object with the same key twice. A lenient parser keeps the last one
///   and drops the rest, so two readers could see two different receipts in
///   the same bytes.
///
/// Anything after the first value other than whitespace is an error too.
pub fn parse_strict(text: &str) -> Result<Value, serde_json::Error> {
    let mut deserializer = serde_json::Deserializer::from_str(text);
    let value = Strict.deserialize(&mut deserializer)?;
    deserializer.end()?;
    Ok(value)
}

/// Deserialization seed and visitor that builds a [`Value`] with the checks
/// described on [`parse_strict`].
struct Strict;

impl<'de> DeserializeSeed<'de> for Strict {
    type Value = Value;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Strict {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value without floats or duplicate keys")
    }

    fn visit_unit<E: de::Error>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_bool<E: de::Error>(self, value: bool) -> Result<Value, E> {
        Ok(Value::Bool(value))
    }

    fn visit_u64<E: de::Error>(self, value: u64) -> Result<Value, E> {
        Ok(Value::Number(value.into()))
    }

    fn visit_i64<E: de::Error>(self, value: i64) -> Result<Value, E> {
        Ok(Value::Number(value.into()))
    }

    fn visit_f64<E: de::Error>(self, _value: f64) -> Result<Value, E> {
        Err(E::custom(
            "number is not an integer in the 64 bit range; receipts hold integers only",
        ))
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<Value, E> {
        Ok(Value::String(value.to_owned()))
    }

    fn visit_string<E: de::Error>(self, value: String) -> Result<Value, E> {
        Ok(Value::String(value))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = seq.next_element_seed(Strict)? {
            items.push(item);
        }
        Ok(Value::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut object = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if object.contains_key(&key) {
                return Err(de::Error::custom(format_args!("duplicate key {key:?}")));
            }
            let member = map.next_value_seed(Strict)?;
            object.insert(key, member);
        }
        Ok(Value::Object(object))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn canon(text: &str) -> String {
        canonicalize(&parse_strict(text).unwrap()).unwrap()
    }

    #[test]
    fn sorts_keys_at_every_level_and_strips_whitespace() {
        let text = r#" { "b" : [ 1 , { "z" : null , "a" : true } ] , "a" : { "d" : false , "c" : "x" } } "#;
        assert_eq!(
            canon(text),
            r#"{"a":{"c":"x","d":false},"b":[1,{"a":true,"z":null}]}"#
        );
    }

    #[test]
    fn keeps_array_order() {
        assert_eq!(canon("[3, 1, 2]"), "[3,1,2]");
    }

    #[test]
    fn sorts_keys_by_code_point_not_utf16_unit() {
        // U+FF61 is one UTF-16 unit, 0xFF61. U+1F600 is the surrogate pair
        // 0xD83D 0xDE00. By code point U+FF61 comes first. By UTF-16 unit the
        // pair would come first.
        let text = "{\"\u{1F600}\":1,\"\u{FF61}\":2,\"z\":3,\"\":4,\"Z\":5,\"\u{e9}\":6}";
        assert_eq!(
            canon(text),
            "{\"\":4,\"Z\":5,\"z\":3,\"\u{e9}\":6,\"\u{FF61}\":2,\"\u{1F600}\":1}"
        );
    }

    #[test]
    fn a_key_sorts_before_its_extensions() {
        assert_eq!(
            canon(r#"{"ab":1,"a":2,"aa":3}"#),
            r#"{"a":2,"aa":3,"ab":1}"#
        );
    }

    #[test]
    fn uses_the_short_escapes() {
        let text = "\"q\\\" b\\\\ n\\n r\\r t\\t bs\\b ff\\f\"";
        assert_eq!(canon(text), text);
    }

    #[test]
    fn escapes_other_control_characters_as_lowercase_u00xx() {
        assert_eq!(
            canon(r#""\u0000\u0001\u000B\u001f\u001F""#),
            r#""\u0000\u0001\u000b\u001f\u001f""#
        );
        // Every code point below 0x20 has an escape and it is the right one.
        for code in 0u32..0x20 {
            let c = char::from_u32(code).unwrap();
            let expected = match c {
                '\n' => "\"\\n\"".to_owned(),
                '\r' => "\"\\r\"".to_owned(),
                '\t' => "\"\\t\"".to_owned(),
                '\u{08}' => "\"\\b\"".to_owned(),
                '\u{0c}' => "\"\\f\"".to_owned(),
                _ => format!("\"\\u{code:04x}\""),
            };
            assert_eq!(canonicalize(&json!(c.to_string())).unwrap(), expected);
        }
    }

    #[test]
    fn leaves_everything_else_as_is() {
        // HTML-sensitive characters, the solidus, DEL, the line and paragraph
        // separators, accents, CJK, a combining mark and an astral emoji.
        let raw = "<>&'/ \u{7f} \u{2028}\u{2029} \u{e9} e\u{301} \u{65e5}\u{672c} \u{1F600}";
        assert_eq!(canonicalize(&json!(raw)).unwrap(), format!("\"{raw}\""));
    }

    #[test]
    fn unescapes_what_does_not_need_an_escape() {
        assert_eq!(
            canon(r#""\u0041\u003c\/\u00e9\ud83d\ude00""#),
            "\"A</\u{e9}\u{1F600}\""
        );
    }

    #[test]
    fn writes_integers_in_plain_decimal() {
        assert_eq!(canon("[0, 7, -7, 1000000]"), "[0,7,-7,1000000]");
        assert_eq!(
            canon("[9007199254740991, -9007199254740991]"),
            "[9007199254740991,-9007199254740991]"
        );
    }

    #[test]
    fn refuses_integers_past_the_safe_range() {
        for text in [
            "9007199254740992",
            "-9007199254740992",
            "18446744073709551615",
        ] {
            let value = parse_strict(text).unwrap();
            assert!(
                matches!(
                    canonicalize(&value),
                    Err(CanonicalError::UnsafeInteger { .. })
                ),
                "{text}"
            );
        }
    }

    #[test]
    fn refuses_floats_built_in_code() {
        let value = json!({ "cost": { "micro_usd": 1.5 } });
        assert_eq!(
            canonicalize(&value),
            Err(CanonicalError::NotAnInteger {
                path: "$.cost.micro_usd".to_owned(),
                number: "1.5".to_owned(),
            })
        );
        // Integral floats are still floats.
        assert!(canonicalize(&json!(2.0)).is_err());
    }

    #[test]
    fn error_paths_name_the_array_index() {
        let value = json!({ "entities": [{ "n": 1 }, { "n": 9007199254740992u64 }] });
        let Err(CanonicalError::UnsafeInteger { path, .. }) = canonicalize(&value) else {
            panic!("expected an unsafe integer error");
        };
        assert_eq!(path, "$.entities[1].n");
    }

    #[test]
    fn strict_parse_refuses_floats() {
        for text in [
            "1.0",
            "1e2",
            "1E2",
            "-0",
            "0.5",
            "-0.0",
            // Does not fit in 64 bits, so the parser reads it as a float.
            "18446744073709551616",
            r#"{"cost":{"micro_usd":412000.0}}"#,
        ] {
            assert!(parse_strict(text).is_err(), "{text}");
        }
    }

    #[test]
    fn strict_parse_refuses_duplicate_keys() {
        let error = parse_strict(r#"{"seq":1,"agent":"a","seq":2}"#).unwrap_err();
        assert!(
            error.to_string().contains("duplicate key \"seq\""),
            "{error}"
        );
        // Also when nested, and when the two spellings differ only by escape.
        assert!(parse_strict(r#"{"cost":{"a":1,"a":1}}"#).is_err());
        assert!(parse_strict(r#"[{"a":1,"\u0061":2}]"#).is_err());
    }

    #[test]
    fn strict_parse_refuses_trailing_input_and_bad_text() {
        assert!(parse_strict("{} {}").is_err());
        assert!(parse_strict("{}x").is_err());
        assert!(parse_strict("").is_err());
        assert!(parse_strict("{\"a\":1,}").is_err());
        assert!(parse_strict("NaN").is_err());
        // A lone surrogate is not a Unicode scalar value.
        assert!(parse_strict(r#""\ud800""#).is_err());
        assert_eq!(parse_strict(" {} \n").unwrap(), json!({}));
    }

    #[test]
    fn strict_parse_reads_numbers_as_numbers() {
        // Guards against serde_json's `arbitrary_precision` feature being
        // turned on by another crate in the build: it would hand numbers to
        // the visitor as a private map and this would stop being a number.
        assert_eq!(parse_strict("42").unwrap(), json!(42));
        assert_eq!(parse_strict("-42").unwrap(), json!(-42));
    }

    #[test]
    fn drops_only_the_named_top_level_keys() {
        let Value::Object(object) = json!({
            "seq": 1,
            "hash": "x",
            "sig": "y",
            "check": { "hash": "kept", "sig": "kept" }
        }) else {
            unreachable!()
        };
        assert_eq!(
            canonicalize_object_without(&object, &["hash", "sig"]).unwrap(),
            r#"{"check":{"hash":"kept","sig":"kept"},"seq":1}"#
        );
    }

    #[test]
    fn canonical_form_is_a_fixed_point() {
        let once = canon(r#"{"b":"\u00e9\n","a":[1,{"d":null,"c":"<&>"}]}"#);
        assert_eq!(canon(&once), once);
    }
}
