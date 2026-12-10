# Verifier package

The Receipts view verifies receipts with the Rust verifier from
`crates/dibs-wasm`, compiled to WebAssembly. The wasm-pack output lives here:

```
web/src/wasm/dibs_wasm/dibs_wasm.js
web/src/wasm/dibs_wasm/dibs_wasm_bg.wasm
```

It is committed, so that every build of the site, on any host, includes the
verifier without needing Rust. Rebuild it from `web/` whenever the receipt
format or the verifier changes:

```sh
pnpm wasm
```

That runs `crates/dibs-wasm/build.sh` with this folder as the output. It needs
a Rust toolchain with the `wasm32-unknown-unknown` target, and wasm-pack.
`src/verify/wasm.test.ts` runs this exact module against the protocol test
vectors in `spec/vectors/receipts.json` and the bundled runs, so a stale
build fails the unit tests.

If the package is ever missing when the site is built, the build still
succeeds and the Receipts view shows "verifier not loaded". It never reports a
receipt as verified without running the verifier.
