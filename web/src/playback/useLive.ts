/**
 * Live mode: the same reducer, fed by the coordinator.
 *
 * The map starts from `GET /v1/map` and then follows
 * `GET /v1/events` (server-sent events). When no coordinator answers, which
 * is the normal case on the public static site, the status is "absent" and
 * the app shows recorded runs only.
 */

import { useEffect, useState } from 'react';

import { type Live, NOT_CONNECTED, follow, readHealth } from './live';

export type { Live, LiveStatus } from './live';

let probe: Promise<boolean> | undefined;

/** Whether a coordinator answers at this origin: null while the question is open. Asked once per page load. */
export function useCoordinatorPresent(): boolean | null {
  const [present, setPresent] = useState<boolean | null>(null);
  useEffect(() => {
    let current = true;
    probe ??= readHealth().then((health) => health !== null);
    void probe.then((answer) => {
      if (current) setPresent(answer);
    });
    return () => {
      current = false;
    };
  }, []);
  return present;
}

/**
 * Connects to the coordinator at this origin when `enabled` is true. Only the
 * newest receipt is read at the start unless `wholeLedger` is set.
 */
export function useLive(enabled: boolean, { wholeLedger = false } = {}): Live {
  const [live, setLive] = useState<Live>(NOT_CONNECTED);
  useEffect(() => (enabled ? follow({ wholeLedger }, setLive) : undefined), [enabled, wholeLedger]);
  return enabled ? live : { ...NOT_CONNECTED, status: 'absent' };
}
