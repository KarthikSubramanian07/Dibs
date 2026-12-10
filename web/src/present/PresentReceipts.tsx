/**
 * The receipts in presentation mode: the newest receipt, checked in the
 * browser, one large control that forges its cost, the failure shown so it
 * cannot be missed, and a control that puts it back. The receipt is chosen when the page opens
 * (or put back), so the ledger growing behind it never swaps it mid-sentence,
 * and a forged receipt stays on screen until "Put it back".
 *
 * With no coordinator answering, or none of its receipts printed yet, the
 * receipt comes from the recorded house run, under a banner that says so,
 * and gives way to the first live receipt unless it is forged on screen.
 * Each receipt is checked against the key of the run that signed it.
 */

import { useEffect, useState } from 'react';

import { Ticket, type TicketCheck } from '../chart/Ticket';
import { ZeroBill } from '../components/ZeroBill';
import { useRun } from '../data/load';
import { formatUsd, shortHash } from '../format';
import { useCoordinatorPresent, useLive } from '../playback/useLive';
import type { Receipt } from '../protocol/types';
import { useVerifier } from '../verify/useVerifier';
import type { Verdict } from '../verify/verifier';
import { FAILURE_WORDS } from '../verify/words';
import { useForwardDeckKeys } from './flag';
import './present.css';

const RECORDED = 'house';
const LIVE_PATIENCE_MS = 4500;

/** The forged cost: one cent, or $9.99 when the real cost was already about that low. */
function forge(receipt: Receipt): Receipt {
  const microUsd = receipt.cost.micro_usd > 20_000 ? 10_000 : 9_990_000;
  return { ...receipt, cost: { ...receipt.cost, micro_usd: microUsd } };
}

/** The receipt on screen, with the key and colour of the source it came from. */
interface Pinned {
  receipt: Receipt;
  pubkey: string | null;
  kind: 'recorded' | 'live';
  color: number;
}

export function PresentReceipts() {
  useForwardDeckKeys(true);
  const coordinator = useCoordinatorPresent();
  const live = useLive(coordinator === true);
  const [gaveUp, setGaveUp] = useState(false);
  const waiting = coordinator === true && (!live.state || live.status === 'lost');
  useEffect(() => {
    if (!waiting || gaveUp) return;
    const timer = window.setTimeout(() => setGaveUp(true), LIVE_PATIENCE_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, gaveUp]);

  const liveReceipts = coordinator === true && !gaveUp && live.state ? live.state.receipts : null;
  // A live Simon that has not printed a receipt yet has nothing to show, so the recording stands in.
  const recorded = coordinator === false || live.status === 'absent' || gaveUp || (liveReceipts !== null && liveReceipts.length === 0);
  const run = useRun(recorded ? RECORDED : null);
  const verifier = useVerifier();

  const source = recorded ? (run.status === 'ok' ? run.data.timeline.final.receipts : null) : liveReceipts;
  const pubkey = recorded ? (run.status === 'ok' ? (run.data.meta.pubkey ?? null) : null) : live.pubkey;
  const agents = recorded ? (run.status === 'ok' ? run.data.timeline.final.agents : {}) : (live.state?.agents ?? {});

  const [pinned, setPinned] = useState<Pinned | null>(null);
  const [forged, setForged] = useState(false);
  const newest = source?.at(-1) ?? null;
  const kind: Pinned['kind'] = recorded ? 'recorded' : 'live';
  const candidate: Pinned | null = newest ? { receipt: newest, pubkey, kind, color: agents[newest.agent]?.color ?? 0 } : null;
  // The first receipt seen is pinned, with the key it was signed under, so new landings behind it do not swap it while the presenter
  // talks. A recorded stand in gives way to the live house once the house prints its first receipt, unless it is forged on screen.
  if (candidate && (!pinned || (pinned.kind !== kind && kind === 'live' && !forged) || (pinned.kind === kind && pinned.pubkey === null && pubkey !== null))) {
    if (!pinned || pinned.kind !== candidate.kind) setPinned(candidate);
    else setPinned({ ...pinned, pubkey });
  }

  const reset = () => {
    setForged(false);
    if (candidate) setPinned(candidate);
  };

  if (!pinned) return <div className="present" aria-busy="true" />;

  const shown = forged ? forge(pinned.receipt) : pinned.receipt;
  const json = JSON.stringify(shown);
  const key = pinned.pubkey;
  const ready = verifier.status === 'ready' && key !== null;
  const verdict: Verdict | null = ready ? verifier.verifier.verifyReceipt(json, key) : null;
  let recomputed: string | null = null;
  if (verifier.status === 'ready') {
    try {
      recomputed = verifier.verifier.hashReceipt(json);
    } catch {
      recomputed = null;
    }
  }
  const check: TicketCheck = verdict === null ? { status: 'unchecked' } : verdict.ok ? { status: 'verified' } : { status: 'failed' };
  const color = pinned.color;
  const state = verdict === null ? 'unchecked' : verdict.ok ? 'ok' : 'bad';

  return (
    <div className={`present present--receipts present--${state}${pinned.kind === 'recorded' ? ' present--recorded' : ''}`}>
      <h1 className="sr-only">Receipt {pinned.receipt.seq}, checked in this browser</h1>
      {pinned.kind === 'recorded' && (
        <p className="present__banner" role="note">
          <b>Replaying a recorded run.</b>{' '}
          {coordinator === true && live.state ? 'The live house has not printed a receipt yet' : 'The live coordinator is not answering'}, so this receipt comes
          from a run of the house sandbox recorded from Simon{run.status === 'ok' ? ` on ${run.data.meta.provenance.date}` : ''}. The check is real.
        </p>
      )}
      <div className="forgery__ticket">
        <Ticket receipt={shown} color={color} check={check} compact className="forgery__card" />
      </div>
      <section className="forgery" aria-label="Forge the receipt">
        <div className={`forgery__verdict forgery__verdict--${state}`} role="status" aria-live="polite">
          <p className="forgery__answer">{verdict === null ? 'Not checked.' : verdict.ok ? 'Verifies.' : 'Does not verify.'}</p>
          {verdict === null ? (
            <p className="forgery__why">The verifier is not loaded, so this page cannot tell a real receipt from a forged one.</p>
          ) : verdict.ok ? (
            <p className="forgery__why">
              Receipt {shown.seq}, exactly as Simon signed it, checked in this browser by the same Rust verifier the <code>dibs</code> command uses.
              It records a landing in the house sandbox, a small demo repository whose check is a parse check.
            </p>
          ) : (
            <p className="forgery__why">{FAILURE_WORDS[verdict.failures[0]?.code ?? ''] ?? verdict.failures[0]?.message ?? 'The check failed.'}</p>
          )}
        </div>
        <dl className="forgery__facts">
          <div>
            <dt>Cost on the receipt</dt>
            <dd className={forged ? 'is-forged' : undefined}>{formatUsd(shown.cost.micro_usd)}</dd>
          </div>
          <div>
            <dt>Hash printed on it</dt>
            <dd className="mono">{shortHash(shown.hash, 18)}</dd>
          </div>
          {recomputed && (
            <div>
              <dt>Hash of what it says now</dt>
              <dd className={`mono ${recomputed === shown.hash ? 'is-same' : 'is-different'}`}>{shortHash(recomputed, 18)}</dd>
            </div>
          )}
        </dl>
        <ZeroBill receipt={pinned.receipt} className="forgery__bill" />
        <div className="forgery__controls">
          <button type="button" className="button button--accent forgery__forge" onClick={() => setForged(true)} disabled={forged}>
            Forge the cost
          </button>
          <button type="button" className={`button forgery__reset${forged ? ' button--accent' : ''}`} onClick={reset}>
            Put it back
          </button>
        </div>
      </section>
    </div>
  );
}
