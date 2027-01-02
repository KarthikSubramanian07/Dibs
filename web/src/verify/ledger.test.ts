/**
 * A ledger checked in parts must get the same answer as one checked whole,
 * from the real verifier, whatever is wrong with it and wherever.
 */

import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { Receipt } from '../protocol/types';
import { type Checked, PART, checkNext, covers } from './ledger';
import { type ReceiptVerifier, type WasmExports, adaptModule } from './verifier';

const PKG = fileURLToPath(new URL('../wasm/dibs_wasm/', import.meta.url));
const VECTORS = fileURLToPath(new URL('../../../spec/vectors/receipts.json', import.meta.url));
const built = existsSync(`${PKG}dibs_wasm_bg.wasm`);

const LENGTH = 2 * PART + 50;
let verifier: ReceiptVerifier;
let pubkey: string;
let chain: Receipt[];

beforeAll(async () => {
  if (!built) return;
  const module = (await import(/* @vite-ignore */ `${PKG}dibs_wasm.js`)) as WasmExports & { initSync: (input: { module: BufferSource }) => unknown };
  module.initSync({ module: readFileSync(`${PKG}dibs_wasm_bg.wasm`) });
  verifier = adaptModule(module);

  const keys = generateKeyPairSync('ed25519');
  pubkey = keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
  const base = (JSON.parse(readFileSync(VECTORS, 'utf8')) as { receipts: Array<{ receipt: Receipt }> }).receipts[0]!.receipt;
  const key_id = verifier.verifyLedger('[]', pubkey).key_id;
  let prev = `b3:${'0'.repeat(64)}`;
  chain = Array.from({ length: LENGTH }, (_, index) => {
    const receipt = { ...base, seq: index + 1, prev, key_id };
    receipt.hash = verifier.hashReceipt(JSON.stringify(receipt));
    receipt.sig = sign(null, Buffer.from(receipt.hash.slice(3), 'hex'), keys.privateKey).toString('base64');
    prev = receipt.hash;
    return receipt;
  });
});

function checkAll(receipts: readonly Receipt[], from: Checked | null = null): Checked {
  let checked = from;
  do {
    checked = checkNext(checked, verifier, pubkey, receipts);
    // Every answer on the way is the answer for just the receipts it covers.
    expect(checked.report).toEqual(verifier.verifyLedger(JSON.stringify(checked.receipts), pubkey));
  } while (checked.receipts.length < receipts.length);
  return checked;
}

describe.skipIf(!built)('a ledger checked in parts', () => {
  it('verifies an unbroken chain', () => {
    const { report, receipts } = checkAll(chain);
    expect(receipts).toHaveLength(LENGTH);
    expect(report).toMatchObject({ ok: true, count: LENGTH, from_genesis: true, last_seq: LENGTH, head: chain.at(-1)?.hash });
  });

  it.each([0, 1, PART - 1, PART, PART + 1, LENGTH - 1])('finds an edit, a receipt that is not one and a missing one at %i', (at) => {
    const edited = chain.map((receipt, index) => (index === at ? { ...receipt, intent: 'something else' } : receipt));
    expect(checkAll(edited).report.first_failure).toMatchObject({ index: at, code: 'hash_mismatch' });
    const unreadable = chain.map((receipt, index) => (index === at ? ({ seq: index + 1 } as Receipt) : receipt));
    expect(checkAll(unreadable).report.first_failure).toMatchObject({ index: at, code: 'malformed' });
    const missing = chain.filter((_, index) => index !== at);
    // Without its first or its last receipt a chain has no gap in it.
    expect(checkAll(missing).report.ok).toBe(at === 0 || at === LENGTH - 1);
  });

  it('checks only what is new when a receipt is added', () => {
    const before = checkAll(chain.slice(0, -1));
    const spy = vi.spyOn(verifier, 'verifyLedger');
    const after = checkNext(before, verifier, pubkey, [...chain]);
    expect(spy).toHaveBeenCalledOnce();
    expect(JSON.parse(spy.mock.calls[0]![0])).toHaveLength(2);
    spy.mockRestore();
    expect(after.report).toMatchObject({ ok: true, count: LENGTH });

    // A new receipt that does not follow the last one is caught.
    const stray = checkNext(before, verifier, pubkey, [...chain.slice(0, -1), chain[3]!]);
    expect(stray.report).toMatchObject({ ok: false, head: null, first_failure: { index: LENGTH - 1 } });
  });

  it('does not carry an answer over to another ledger, key or verifier', () => {
    const checked = checkAll(chain);
    const swapped = chain.map((receipt, index) => (index === 5 ? { ...receipt } : receipt));
    expect(covers(checked, verifier, pubkey, chain)).toBe(true);
    expect(covers(checked, verifier, pubkey, swapped)).toBe(false);
    expect(covers(checked, verifier, pubkey, chain.slice(0, 3))).toBe(false);
    expect(covers(checked, verifier, 'another key', chain)).toBe(false);
    expect(covers(checked, { ...verifier }, pubkey, chain)).toBe(false);
    expect(checkNext(checked, verifier, pubkey, swapped).receipts).toHaveLength(PART);
  });

  it('verifies nothing when the verifier stops in the middle, and starts over after that', () => {
    const first = checkNext(null, verifier, pubkey, chain);
    const stopped = adaptModule({
      verify_receipt: () => null,
      verify_ledger: () => {
        throw new Error('out of memory');
      },
      canonical_form: () => '',
      hash_receipt: () => '',
    });
    const broken = checkNext({ ...first, verifier: stopped }, stopped, pubkey, chain);
    expect(broken.receipts).toHaveLength(LENGTH);
    expect(broken.report).toMatchObject({ ok: false, first_failure: { code: 'verifier_error' } });
    expect(checkNext({ ...broken, verifier }, verifier, pubkey, chain).receipts).toHaveLength(PART);
  });
});
