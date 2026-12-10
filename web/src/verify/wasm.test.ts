/**
 * The real verifier, compiled to WebAssembly, run in Node against the
 * protocol's test vectors and the bundled runs. These tests are skipped when
 * the package has not been built (see src/wasm/README.md).
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import { type ReceiptVerifier, type WasmExports, adaptModule } from './verifier';

const PKG = fileURLToPath(new URL('../wasm/dibs_wasm/', import.meta.url));
const VECTORS = fileURLToPath(new URL('../../../spec/vectors/receipts.json', import.meta.url));
const RUN = fileURLToPath(new URL('../../public/data/runs/sim-dibs/', import.meta.url));
const built = existsSync(`${PKG}dibs_wasm_bg.wasm`);

interface Vectors {
  key: { public_key_b64: string };
  receipts: Array<{ name: string; receipt: Record<string, unknown>; hash: string }>;
}

let verifier: ReceiptVerifier;

beforeAll(async () => {
  if (!built) return;
  const module = (await import(/* @vite-ignore */ `${PKG}dibs_wasm.js`)) as WasmExports & { initSync: (input: { module: BufferSource }) => unknown };
  module.initSync({ module: readFileSync(`${PKG}dibs_wasm_bg.wasm`) });
  verifier = adaptModule(module);
});

describe.skipIf(!built)('the WebAssembly verifier', () => {
  it('accepts every receipt in the protocol test vectors and recomputes its hash', () => {
    const vectors = JSON.parse(readFileSync(VECTORS, 'utf8')) as Vectors;
    expect(vectors.receipts.length).toBeGreaterThan(0);
    for (const item of vectors.receipts) {
      const text = JSON.stringify(item.receipt);
      const verdict = verifier.verifyReceipt(text, vectors.key.public_key_b64);
      expect(verdict.failures, item.name).toEqual([]);
      expect(verdict.ok, item.name).toBe(true);
      expect(verifier.hashReceipt(text), item.name).toBe(item.hash);
    }
  });

  it('accepts the ledger of the bundled run and rejects it after one edit', () => {
    const meta = JSON.parse(readFileSync(`${RUN}meta.json`, 'utf8')) as { pubkey: string };
    const receipts = readFileSync(`${RUN}events.jsonl`, 'utf8')
      .split('\n')
      .filter((line) => line.includes('"receipt.issued"'))
      .map((line) => (JSON.parse(line) as { data: { receipt?: unknown } }).data)
      .map((data) => data.receipt ?? data) as Array<Record<string, unknown>>;
    expect(receipts.length).toBeGreaterThan(10);

    const report = verifier.verifyLedger(JSON.stringify(receipts), meta.pubkey);
    expect(report.first_failure).toBeNull();
    expect(report.ok).toBe(true);
    expect(report.count).toBe(receipts.length);

    // Change the intent of one receipt in the middle of the chain.
    const middle = Math.floor(receipts.length / 2);
    const forged = receipts.map((receipt, index) => (index === middle ? { ...receipt, intent: 'something else entirely' } : receipt));
    const broken = verifier.verifyLedger(JSON.stringify(forged), meta.pubkey);
    expect(broken.ok).toBe(false);
    expect(broken.first_failure?.index).toBe(middle);
    expect(broken.first_failure?.code).toBe('hash_mismatch');

    const single = verifier.verifyReceipt(JSON.stringify(forged[middle]), meta.pubkey);
    expect(single.ok).toBe(false);
  });

  it('rejects a receipt checked against the wrong key', () => {
    const vectors = JSON.parse(readFileSync(VECTORS, 'utf8')) as Vectors;
    const meta = JSON.parse(readFileSync(`${RUN}meta.json`, 'utf8')) as { pubkey: string };
    const first = vectors.receipts[0];
    if (!first) throw new Error('no vectors');
    const verdict = verifier.verifyReceipt(JSON.stringify(first.receipt), meta.pubkey);
    expect(verdict.ok).toBe(false);
  });
});
