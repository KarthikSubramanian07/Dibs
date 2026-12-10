import { useEffect, useState } from 'react';

import { type VerifierState, loadVerifier } from './verifier';

/** The receipt verifier: loading, absent, failed or ready. */
export function useVerifier(): VerifierState {
  const [state, setState] = useState<VerifierState>({ status: 'loading' });
  useEffect(() => {
    let current = true;
    void loadVerifier().then((next) => {
      if (current) setState(next);
    });
    return () => {
      current = false;
    };
  }, []);
  return state;
}
