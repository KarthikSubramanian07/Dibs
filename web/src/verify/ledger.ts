/**
 * Checks a ledger a part at a time, and after that only the receipts that
 * are new. A check of the whole ledger takes seconds once it holds many
 * thousand receipts, and a live page gets a new receipt every few seconds.
 *
 * The result always says how far it reaches. Receipts it does not cover have
 * not been checked, and the page must not say they have.
 */

import type { Receipt } from '../protocol/types';
import type { LedgerReport, ReceiptVerifier } from './verifier';

/** How many receipts are checked in one go, a few tens of milliseconds of work. */
export const PART = 200;

export interface Checked {
  verifier: ReceiptVerifier;
  pubkey: string;
  /** The receipts that `report` is about, from the first of the ledger on. */
  receipts: readonly Receipt[];
  report: LedgerReport;
}

/** Whether an earlier result is about the beginning of this ledger: these very receipts, this key, this verifier. */
export function covers(checked: Checked | null, verifier: ReceiptVerifier, pubkey: string, receipts: readonly Receipt[]): checked is Checked {
  return (
    checked !== null &&
    checked.verifier === verifier &&
    checked.pubkey === pubkey &&
    checked.receipts.length <= receipts.length &&
    checked.receipts.every((receipt, index) => receipt === receipts[index])
  );
}

function complete(checked: Checked): boolean {
  return checked.report.verdicts.length === checked.receipts.length;
}

/** Checks the next part of the ledger and adds it to an earlier result, which is dropped if it is about anything else. */
export function checkNext(earlier: Checked | null, verifier: ReceiptVerifier, pubkey: string, receipts: readonly Receipt[]): Checked {
  // A result without a verdict for each receipt is from a verifier that could not run. There is nothing to add to.
  const before = covers(earlier, verifier, pubkey, receipts) && earlier.receipts.length > 0 && complete(earlier) ? earlier : null;
  const done = before?.receipts.length ?? 0;
  const reach = receipts.slice(0, done + PART);
  // The last receipt already checked goes in again, so that the verifier sees the link from it to the first new one.
  const overlap = before ? 1 : 0;
  const part = verifier.verifyLedger(JSON.stringify(reach.slice(done - overlap)), pubkey);
  // If the verifier cannot run on one part, the whole ledger counts as not verified.
  if (part.verdicts.length !== reach.length - done + overlap) return { verifier, pubkey, receipts, report: { ...part, ok: false } };
  if (!before) return { verifier, pubkey, receipts: reach, report: part };
  const ok = before.report.ok && part.ok;
  const failure = before.report.first_failure ?? part.first_failure;
  return {
    verifier,
    pubkey,
    receipts: reach,
    report: {
      ok,
      count: reach.length,
      first_seq: before.report.first_seq,
      last_seq: part.last_seq,
      from_genesis: before.report.from_genesis,
      head: ok ? part.head : null,
      key_id: part.key_id,
      first_failure: failure && failure === part.first_failure ? { ...failure, index: failure.index + done - overlap } : failure,
      verdicts: [...before.report.verdicts, ...part.verdicts.slice(overlap).map((verdict) => ({ ...verdict, index: verdict.index + done - overlap }))],
    },
  };
}
