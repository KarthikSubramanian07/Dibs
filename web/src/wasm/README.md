# Verifier package

The Receipts view verifies receipts with the Rust verifier compiled to
WebAssembly. The site expects the wasm-pack output for `crates/dibs-wasm`
in this folder, at:

```
web/src/wasm/dibs_wasm/dibs_wasm.js
web/src/wasm/dibs_wasm/dibs_wasm_bg.wasm
```

Build it from `web/`:

```sh
pnpm wasm
```

That runs `crates/dibs-wasm/build.sh` with this folder as the output. It
needs a Rust toolchain with the `wasm32-unknown-unknown` target, and
wasm-pack. The output is not committed.

If the package is not here when the site is built, the build still succeeds
and the Receipts view shows "verifier not loaded". It never reports a
receipt as verified without running the verifier.
