# dibs-receipt

Receipts for Dibs: the signed, hash-chained record of every landing.

`maitred` writes one receipt each time a change lands on the trunk. This crate
is the reading side. Given a ledger and the coordinator's public key it
answers one question, without trusting whoever handed over the ledger: is
this the complete, ordered, unedited list of what was signed?

It is the second implementation of the format on purpose. `maitred` is Go,
this is Rust, and the two are held to the same bytes by the vectors in
[`spec/vectors/receipts.json`](../../spec/vectors/README.md). The same code
runs in the browser as WebAssembly through [`dibs-wasm`](../dibs-wasm).

The format is section 7 of [PROTOCOL.md](../../docs/PROTOCOL.md).

## What is in it

| Module | Job |
| --- | --- |
| `canonical` | The canonical form: the one byte string a JSON value hashes to. Keys sorted by code point, no whitespace, integers only, shortest escapes. Written by hand over `serde_json::Value` so that no serializer default can change a hash. Also a strict parser that refuses floats and duplicate keys. |
| `digest` | BLAKE3 digests as `b3:` and 64 lowercase hex characters. |
| `receipt` | The `Receipt` type, exactly the members of the protocol, nothing optional and nothing extra. `Draft::sign` makes one. |
| `keys` | Ed25519 public keys in base64 and the `key_id` of a key. |
| `verify` | Checks for one receipt (hash, key id, signature) and for a ledger (sequence and links), with a verdict per receipt. |

## Use

```rust
use dibs_receipt::{keys, verify_ledger_text};

fn check(ledger: &str, public_key_b64: &str) -> Result<(), String> {
    let key = keys::public_key_from_base64(public_key_b64).map_err(|e| e.to_string())?;
    // `ledger` is a JSON array of receipts or JSON Lines.
    let report = verify_ledger_text(ledger, &key).map_err(|e| e.to_string())?;
    match report.first_failure {
        None => Ok(()),
        Some(failure) => Err(format!(
            "receipt at position {}: {}",
            failure.index, failure.message
        )),
    }
}
```

The report holds a verdict for every receipt, with every check it failed:
`malformed`, `hash_mismatch`, `key_mismatch`, `bad_signature`, `seq_gap`,
`prev_mismatch`. Verification does not stop at the first problem, so a damaged
ledger shows exactly which entries are affected.

## What it refuses

A verifier that guesses is not a verifier. These are refused, not repaired:

- a float anywhere, including `1.0` and `1e3`,
- an integer outside plus or minus 2^53 - 1, which would change value in a
  browser's `JSON.parse`,
- an object with the same key twice,
- a receipt with a missing member or one this version does not define,
- a hash that is not lowercase hex, a signature that is not padded standard
  base64, a version other than 1.

## Test

```sh
cargo test -p dibs-receipt
```

- Unit tests next to each module.
- `tests/properties.rs`: property tests. The canonical form does not depend on
  key order, whitespace or the choice of escapes; it is a fixed point through
  a parse; changing any field of a signed receipt breaks verification.
- `tests/vectors.rs`: writes and checks the shared vectors. After a deliberate
  format change, regenerate them with
  `DIBS_BLESS=1 cargo test -p dibs-receipt --test vectors`.

To compare with another implementation by hand, print the canonical form and
hash of a receipt:

```sh
cargo run -q -p dibs-receipt --example canon < receipt.json
```

The crate has no system dependencies, no `unsafe`, and builds for
`wasm32-unknown-unknown`.
