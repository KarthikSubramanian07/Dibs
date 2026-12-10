# dibs-wasm

The Dibs receipt verifier for the browser.

The dashboard does not ask a server whether the ledger is sound. It fetches
the receipts and the coordinator's public key and checks the hashes, the
signatures and the chain itself. The checking code is the `dibs-receipt` crate,
the same code the `dibs` command line tool runs, compiled to WebAssembly.

## Build

```sh
crates/dibs-wasm/build.sh            # into crates/dibs-wasm/pkg
crates/dibs-wasm/build.sh web/src/wasm   # or into a directory you name
```

Needs a Rust toolchain with the `wasm32-unknown-unknown` target and
[wasm-pack](https://github.com/wasm-bindgen/wasm-pack). The output is an ES
module for browsers (wasm-pack target `web`) with TypeScript types.

wasm-pack writes a `.gitignore` containing `*` into the output directory.
Delete it if you want to commit the built files.

## Use

```ts
import init, { verify_ledger, verify_receipt } from "./wasm/dibs_wasm.js";

await init(); // once; fetches dibs_wasm_bg.wasm from next to the .js file

const publicKey = (await (await fetch("/v1/pubkey")).text()).trim();
const ledger = await (await fetch("/v1/receipts")).text();

const report = verify_ledger(ledger, publicKey);
if (report.ok) {
  console.log(`${report.count} receipts verified, head ${report.head}`);
} else {
  const { index, code, message } = report.first_failure;
  console.log(`receipt at position ${index} failed: ${code}: ${message}`);
}
```

| Function | Returns |
| --- | --- |
| `verify_receipt(receipt_json, public_key_b64)` | `Verdict` for one receipt: shape, hash, key id, signature. |
| `verify_ledger(ledger, public_key_b64)` | `LedgerReport`: one `Verdict` per receipt plus the chain checks. `ledger` is a JSON array of receipts or JSON Lines. |
| `canonical_form(receipt_json)` | The exact text that is hashed: the receipt without `hash` and `sig`, in canonical form. |
| `hash_receipt(receipt_json)` | `b3:` and the hex BLAKE3 hash of that text. |
| `key_id(public_key_b64)` | The `key_id` receipts carry for a public key. |

Receipts go in as JSON text. Pass the text as it came over the network
(`response.text()`) when you can, not an object you parsed and serialized
again: `JSON.parse` silently keeps one of two duplicate keys, and the verifier
can only refuse a duplicate it gets to see. A problem with a receipt is
reported in the result (`ok: false` and a list of `failures`). Only a problem with the call
throws: a public key that is not a key, or ledger text that starts like an
array and is not one. `canonical_form` and `hash_receipt` throw on text that
has no canonical form.

The result types are in the generated `dibs_wasm.d.ts`. Failure codes:
`malformed`, `hash_mismatch`, `key_mismatch`, `bad_signature`, `seq_gap`,
`prev_mismatch`.

A ledger fetched with `?after=seq` starts in the middle of the chain. It
still verifies: `from_genesis` is `false` to say that the link from its first
receipt back to the part you did not fetch was not checked.

## Test

```sh
cargo test -p dibs-wasm                              # the Rust layer, natively
crates/dibs-wasm/build.sh
node --test crates/dibs-wasm/tests/vectors.test.mjs  # the built module, in Node
```

The Node test loads the built package over HTTP the way a page does, runs it
against the shared vectors in `spec/vectors/receipts.json`, and checks the
vectors themselves against a second canonicalizer and Node's own Ed25519.
