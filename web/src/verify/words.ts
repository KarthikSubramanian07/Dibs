/** Plain words for the verifier's failure codes. */

/** One sentence for each way a check can fail, in the words of someone who has not read the protocol. */
export const FAILURE_WORDS: Record<string, string> = {
  malformed: 'The receipt is not in the form the protocol requires.',
  hash_mismatch: 'The content no longer matches the hash printed on the receipt.',
  key_mismatch: 'The receipt names a different signing key.',
  bad_signature: 'The signature was not made by the coordinator over this hash.',
  seq_gap: 'A receipt is missing before this one.',
  prev_mismatch: 'This receipt does not point at the one before it.',
  verifier_error: 'The verifier could not run on this receipt.',
};
