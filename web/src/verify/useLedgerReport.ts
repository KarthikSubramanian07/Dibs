import { useLayoutEffect, useState } from 'react';

import type { Receipt } from '../protocol/types';
import { type Checked, PART, checkNext, covers } from './ledger';
import type { LedgerReport, VerifierState } from './verifier';

export interface LedgerCheck {
  report: LedgerReport;
  /** How many receipts, from the first on, the report is about. */
  reach: number;
}

/**
 * The report on as much of the ledger as has been checked so far, or null
 * when nothing has been.
 *
 * A few new receipts are checked before the page is drawn. A long ledger is
 * checked in parts, with the page free in between.
 */
export function useLedgerReport(verifier: VerifierState, pubkey: string | null, receipts: readonly Receipt[]): LedgerCheck | null {
  const [checked, setChecked] = useState<Checked | null>(null);
  const ready = verifier.status === 'ready' ? verifier.verifier : null;
  const current = ready && pubkey && covers(checked, ready, pubkey, receipts) ? checked : null;
  const left = receipts.length - (current?.receipts.length ?? 0);

  useLayoutEffect(() => {
    if (!ready || !pubkey || left === 0) return;
    const next = () => setChecked((earlier) => checkNext(earlier, ready, pubkey, receipts));
    if (left <= PART) {
      next();
      return;
    }
    const timer = window.setTimeout(next, 0);
    return () => window.clearTimeout(timer);
  }, [ready, pubkey, receipts, left]);

  return current && { report: current.report, reach: current.receipts.length };
}
