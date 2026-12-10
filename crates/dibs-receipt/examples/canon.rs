//! Print the canonical form and the hash of a receipt read from standard
//! input. For comparing this implementation with another one by hand.
//!
//! ```text
//! cargo run -q -p dibs-receipt --example canon < receipt.json
//! ```
//!
//! Standard output gets exactly two lines: the canonical form (without the
//! top-level `hash` and `sig`), then `b3:` and the hex BLAKE3 hash of those
//! bytes. The input only has to be a JSON object, not a complete receipt, so
//! a half-built receipt from another implementation can be checked too.
//! If the input declares a `hash`, standard error says whether it matches.

use std::io::Read as _;
use std::process::ExitCode;

use dibs_receipt::{Digest, canonical_form_of_json, parse_strict};

fn main() -> ExitCode {
    let mut input = String::new();
    if let Err(error) = std::io::stdin().read_to_string(&mut input) {
        eprintln!("canon: cannot read standard input: {error}");
        return ExitCode::FAILURE;
    }
    let canonical = match canonical_form_of_json(&input) {
        Ok(canonical) => canonical,
        Err(error) => {
            eprintln!("canon: {error}");
            return ExitCode::FAILURE;
        }
    };
    let hash = Digest::of(canonical.as_bytes()).to_string();
    println!("{canonical}");
    println!("{hash}");

    let declared = parse_strict(&input)
        .ok()
        .and_then(|value| value.get("hash")?.as_str().map(str::to_owned));
    match declared {
        Some(declared) if declared == hash => eprintln!("canon: the declared hash matches"),
        Some(declared) => {
            eprintln!("canon: the declared hash is {declared}, which does not match");
            return ExitCode::FAILURE;
        }
        None => {}
    }
    ExitCode::SUCCESS
}
