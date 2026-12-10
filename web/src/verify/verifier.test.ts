import { describe, expect, it, vi } from 'vitest';

import { type LedgerReport, type Verdict, adaptModule, startVerifier } from './verifier';

const verdict: Verdict = { index: 0, seq: 1, hash: 'b3:aa', ok: true, failures: [] };
const report: LedgerReport = {
  ok: true,
  count: 1,
  first_seq: 1,
  last_seq: 1,
  from_genesis: true,
  head: 'b3:aa',
  key_id: 'b3:kk',
  first_failure: null,
  verdicts: [verdict],
};

function fakeModule(overrides: Record<string, unknown> = {}) {
  return {
    default: vi.fn(async () => undefined),
    verify_receipt: vi.fn(() => verdict),
    verify_ledger: vi.fn(() => report),
    canonical_form: vi.fn(() => '{"v":1}'),
    hash_receipt: vi.fn(() => 'b3:aa'),
    ...overrides,
  };
}

describe('startVerifier', () => {
  it('reports absent when the package was not there at build time', async () => {
    expect(await startVerifier({})).toEqual({ status: 'absent' });
  });

  it('initializes the module once and hands back a working verifier', async () => {
    const module = fakeModule();
    const state = await startVerifier({ './dibs_wasm.js': async () => module });
    expect(state.status).toBe('ready');
    expect(module.default).toHaveBeenCalledTimes(1);
    if (state.status !== 'ready') return;
    expect(state.verifier.verifyReceipt('{}', 'key')).toBe(verdict);
    expect(module.verify_receipt).toHaveBeenCalledWith('{}', 'key');
    expect(state.verifier.verifyLedger('[]', 'key')).toBe(report);
    expect(state.verifier.canonicalForm('{}')).toBe('{"v":1}');
    expect(state.verifier.hashReceipt('{}')).toBe('b3:aa');
  });

  it('reports failed when the module does not load, start, or has the wrong exports', async () => {
    const notFound = await startVerifier({
      a: async () => {
        throw new Error('fetch failed');
      },
    });
    expect(notFound).toEqual({ status: 'failed', message: 'fetch failed' });

    const noInit = await startVerifier({ a: async () => ({ verify_receipt: () => verdict }) });
    expect(noInit.status).toBe('failed');

    const missingExport = await startVerifier({ a: async () => fakeModule({ hash_receipt: undefined }) });
    expect(missingExport).toEqual({ status: 'failed', message: 'the verifier package has no hash_receipt export' });
  });
});

describe('adaptModule', () => {
  it('turns a thrown error into a failed verdict instead of a pass', () => {
    const verifier = adaptModule(
      fakeModule({
        verify_receipt: () => {
          throw new Error('public key must be 32 bytes');
        },
        verify_ledger: () => {
          throw new Error('public key must be 32 bytes');
        },
      }),
    );
    const single = verifier.verifyReceipt('{}', 'bad');
    expect(single.ok).toBe(false);
    expect(single.failures).toEqual([{ code: 'verifier_error', message: 'public key must be 32 bytes' }]);
    const ledger = verifier.verifyLedger('[]', 'bad');
    expect(ledger.ok).toBe(false);
    expect(ledger.first_failure?.code).toBe('verifier_error');
  });

  it('does not trust a result of the wrong shape', () => {
    const verifier = adaptModule(fakeModule({ verify_receipt: () => true, verify_ledger: () => ({ ok: true }) }));
    expect(verifier.verifyReceipt('{}', 'key').ok).toBe(false);
    expect(verifier.verifyLedger('[]', 'key').ok).toBe(false);
  });

  it('lets canonical form errors surface to the caller', () => {
    const verifier = adaptModule(
      fakeModule({
        canonical_form: () => {
          throw new Error('a receipt holds integers only');
        },
      }),
    );
    expect(() => verifier.canonicalForm('{"a":1.5}')).toThrow('integers only');
  });
});
