// Loads the built WebAssembly package in Node and checks it against the
// shared vectors in spec/vectors/receipts.json.
//
//   crates/dibs-wasm/build.sh
//   node --test crates/dibs-wasm/tests/vectors.test.mjs
//
// Set DIBS_WASM_PKG to test a package built into another directory.
//
// The vectors were written by the Rust code this module is compiled from, so
// agreeing with them is only half a test. The other half is at the bottom:
// a canonicalizer written here in a few lines of JavaScript and Node's own
// Ed25519 (OpenSSL) must reproduce the same canonical forms and signatures
// without calling the module at all.

import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const pkgDir = resolve(process.env.DIBS_WASM_PKG ?? resolve(here, "../pkg"));
const vectorsPath = resolve(here, "../../../spec/vectors/receipts.json");

const wasm = await import(pathToFileURL(resolve(pkgDir, "dibs_wasm.js")).href);
// Load the module the way a web page does: `init` fetches the .wasm over HTTP
// and compiles it as it streams in. A throwaway server on localhost stands in
// for the site. (`initSync({ module: bytes })` would also work in Node, but
// would leave the path browsers take untested.)
{
  const bytes = readFileSync(resolve(pkgDir, "dibs_wasm_bg.wasm"));
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/wasm" });
    response.end(bytes);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await wasm.default({ module_or_path: new URL(`http://127.0.0.1:${port}/dibs_wasm_bg.wasm`) });
  server.close();
}

const vectors = JSON.parse(readFileSync(vectorsPath, "utf8"));
const publicKey = vectors.key.public_key_b64;

test("every receipt vector has the expected canonical form, hash and verdict", () => {
  assert.ok(vectors.receipts.length >= 8);
  for (const vector of vectors.receipts) {
    // The receipt has been through JSON.parse and JSON.stringify here, as it
    // would be in a web page. Integers stop at 2^53 - 1, so nothing is lost.
    const json = JSON.stringify(vector.receipt);
    assert.equal(wasm.canonical_form(json), vector.canonical, vector.name);
    assert.equal(wasm.hash_receipt(json), vector.hash, vector.name);

    const verdict = wasm.verify_receipt(json, publicKey);
    assert.deepEqual(
      verdict,
      { index: 0, seq: vector.receipt.seq, hash: vector.hash, ok: true, failures: [] },
      vector.name,
    );
  }
});

test("the chain verifies as a JSON array and as JSON Lines", () => {
  const receipts = vectors.receipts.map((vector) => vector.receipt);
  const fromArray = wasm.verify_ledger(JSON.stringify(receipts), publicKey);
  assert.equal(fromArray.ok, true);
  assert.equal(fromArray.count, vectors.ledger.count);
  assert.equal(fromArray.first_seq, vectors.ledger.first_seq);
  assert.equal(fromArray.last_seq, vectors.ledger.last_seq);
  assert.equal(fromArray.head, vectors.ledger.head);
  assert.equal(fromArray.from_genesis, true);
  assert.equal(fromArray.key_id, vectors.key.key_id);
  assert.equal(fromArray.first_failure, null);
  assert.equal(fromArray.verdicts.length, receipts.length);
  assert.ok(fromArray.verdicts.every((verdict) => verdict.ok && verdict.failures.length === 0));

  const lines = receipts.map((receipt) => JSON.stringify(receipt)).join("\n") + "\n";
  assert.deepEqual(wasm.verify_ledger(lines, publicKey), fromArray);
});

test("a slice from the middle verifies and says it does not start at the beginning", () => {
  const tail = vectors.receipts.slice(4).map((vector) => vector.receipt);
  const report = wasm.verify_ledger(JSON.stringify(tail), publicKey);
  assert.equal(report.ok, true);
  assert.equal(report.from_genesis, false);
  assert.equal(report.first_seq, 5);
});

test("the chain does not verify under another key", () => {
  const receipts = vectors.receipts.map((vector) => vector.receipt);
  const report = wasm.verify_ledger(JSON.stringify(receipts), vectors.other_key.public_key_b64);
  assert.equal(report.ok, false);
  assert.equal(report.head, null);
  assert.equal(report.first_failure.index, 0);
  assert.equal(report.first_failure.code, "key_mismatch");
});

test("every negative vector fails at the expected entry for the expected reason", () => {
  assert.ok(vectors.negative.length >= 3);
  for (const vector of vectors.negative) {
    const report = wasm.verify_ledger(vector.ledger.join("\n"), publicKey);
    assert.equal(report.ok, false, vector.name);
    assert.equal(report.head, null, vector.name);
    assert.equal(report.first_failure.index, vector.expect.index, vector.name);
    assert.equal(report.first_failure.code, vector.expect.code, vector.name);
    assert.equal(report.verdicts[vector.expect.index].ok, false, vector.name);
    assert.equal(report.verdicts[vector.expect.index].failures[0].code, vector.expect.code);
    assert.equal(typeof report.first_failure.message, "string");
  }
});

test("a single tampered receipt gets a verdict, not an exception", () => {
  const receipt = structuredClone(vectors.receipts[0].receipt);
  receipt.cost.micro_usd -= 1;
  const verdict = wasm.verify_receipt(JSON.stringify(receipt), publicKey);
  assert.equal(verdict.ok, false);
  assert.deepEqual(
    verdict.failures.map((failure) => failure.code),
    ["hash_mismatch"],
  );

  const garbage = wasm.verify_receipt("{", publicKey);
  assert.equal(garbage.ok, false);
  assert.equal(garbage.seq, null);
  assert.equal(garbage.failures[0].code, "malformed");
});

test("canonical vectors that are objects come out the same", () => {
  let checked = 0;
  for (const vector of vectors.canonical) {
    const parsed = JSON.parse(vector.input);
    // canonical_form is the receipt form: it wants an object and leaves out
    // a top-level hash and sig. The other vectors are covered natively.
    const isPlainObject = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
    if (!isPlainObject || "hash" in parsed || "sig" in parsed) continue;
    assert.equal(wasm.canonical_form(vector.input), vector.canonical, vector.name);
    assert.equal(wasm.hash_receipt(vector.input), vector.hash, vector.name);
    checked += 1;
  }
  assert.ok(checked >= 4, `only ${checked} canonical vectors were objects`);
});

test("rejected inputs throw", () => {
  for (const vector of vectors.rejected) {
    assert.throws(() => wasm.canonical_form(vector.input), Error, vector.name);
    assert.throws(() => wasm.hash_receipt(vector.input), Error, vector.name);
  }
});

test("key ids and bad keys", () => {
  assert.equal(wasm.key_id(publicKey), vectors.key.key_id);
  assert.equal(wasm.key_id(vectors.other_key.public_key_b64), vectors.other_key.key_id);
  assert.equal(wasm.key_id(`${publicKey}\n`), vectors.key.key_id);

  const receipt = JSON.stringify(vectors.receipts[0].receipt);
  for (const bad of ["", "AAAA", "not base64", publicKey.replace(/=+$/, "")]) {
    assert.throws(() => wasm.key_id(bad), Error);
    assert.throws(() => wasm.verify_receipt(receipt, bad), Error);
    assert.throws(() => wasm.verify_ledger("[]", bad), Error);
  }
  assert.throws(() => wasm.verify_ledger("[{", publicKey), Error);
});

// ---------------------------------------------------------------------------
// Independent checks: no call into the module below this line, except where a
// test says so.
// ---------------------------------------------------------------------------

/** Code point order is UTF-8 byte order. JavaScript's default sort is not. */
function byCodePoint(a, b) {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** The canonical form from PROTOCOL.md section 7, written from the text. */
function canonicalize(value) {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "number") {
    assert.ok(Number.isSafeInteger(value), `not a safe integer: ${value}`);
    return String(value);
  }
  // JSON.stringify escapes exactly the quote, the backslash and controls
  // below U+0020, with the short forms where JSON has them.
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const members = Object.keys(value)
    .sort(byCodePoint)
    .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`);
  return `{${members.join(",")}}`;
}

/** An Ed25519 private key object from a 32 byte seed (RFC 8410 PKCS#8). */
function privateKeyFromSeed(seedHex) {
  const prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  return createPrivateKey({
    key: Buffer.concat([prefix, Buffer.from(seedHex, "hex")]),
    format: "der",
    type: "pkcs8",
  });
}

test("independent: a JavaScript canonicalizer reproduces every canonical form", () => {
  for (const vector of vectors.receipts) {
    const { hash, sig, ...content } = vector.receipt;
    assert.equal(canonicalize(content), vector.canonical, vector.name);
  }
  for (const vector of vectors.canonical) {
    assert.equal(canonicalize(JSON.parse(vector.input)), vector.canonical, vector.name);
  }
});

test("independent: Node's Ed25519 reproduces every signature", () => {
  const key = privateKeyFromSeed(vectors.key.seed_hex);
  for (const vector of vectors.receipts) {
    const hashBytes = Buffer.from(vector.hash.slice("b3:".length), "hex");
    assert.equal(hashBytes.length, 32);
    assert.equal(sign(null, hashBytes, key).toString("base64"), vector.sig, vector.name);
  }
});

test("a chain signed here by Node verifies in the module, and a break in it is found", () => {
  // Synthetic receipts. Node signs, the module hashes and verifies: the
  // writer and the reader share no signing code.
  const key = privateKeyFromSeed(vectors.key.seed_hex);
  const count = 200;
  const receipts = [];
  let prev = `b3:${"0".repeat(64)}`;
  for (let seq = 1; seq <= count; seq += 1) {
    const receipt = {
      v: 1,
      seq,
      prev,
      ts: "2026-12-10T09:00:00Z",
      agent: `agent-${seq % 4}`,
      intent: `synthetic change ${seq}`,
      trunk_before: (seq - 1).toString(16).padStart(40, "0"),
      trunk_after: seq.toString(16).padStart(40, "0"),
      entities: [{ id: `src/file_${seq % 7}.c#fn:f_${seq}`, change: "body" }],
      check: { cmd: "make check", passed: true, duration_ms: 1000 + seq, log_hash: prev },
      cost: {
        model: "synthetic",
        input_tokens: 1000 * seq,
        output_tokens: 10 * seq,
        cache_read_tokens: 0,
        micro_usd: 250 * seq,
        wall_ms: 60000,
      },
      rejected_before: seq % 5 === 0 ? 1 : 0,
      key_id: vectors.key.key_id,
    };
    receipt.hash = wasm.hash_receipt(JSON.stringify(receipt));
    const hashBytes = Buffer.from(receipt.hash.slice(3), "hex");
    receipt.sig = sign(null, hashBytes, key).toString("base64");
    receipts.push(receipt);
    prev = receipt.hash;
  }

  const ledger = receipts.map((receipt) => JSON.stringify(receipt)).join("\n");
  const started = performance.now();
  const report = wasm.verify_ledger(ledger, publicKey);
  const elapsed = performance.now() - started;
  assert.equal(report.ok, true, JSON.stringify(report.first_failure));
  assert.equal(report.count, count);
  assert.equal(report.head, prev);
  console.log(
    `verified ${count} synthetic receipts in ${elapsed.toFixed(1)} ms ` +
      `(${(elapsed / count).toFixed(3)} ms per receipt, this machine, this run)`,
  );

  // Take one receipt out of the middle.
  const broken = receipts.filter((receipt) => receipt.seq !== 120);
  const brokenReport = wasm.verify_ledger(JSON.stringify(broken), publicKey);
  assert.equal(brokenReport.ok, false);
  assert.equal(brokenReport.first_failure.index, 119);
  assert.equal(brokenReport.first_failure.code, "seq_gap");
  assert.equal(brokenReport.verdicts.filter((verdict) => !verdict.ok).length, 1);
});
