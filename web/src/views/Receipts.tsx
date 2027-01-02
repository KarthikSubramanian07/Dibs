/**
 * The ledger: every landing of a run as a ticket, checked in the browser by
 * the Rust verifier compiled to WebAssembly.
 *
 * The page never claims a check it did not run. Without the verifier the
 * tickets are stamped "not checked" and the page says why. With it, a
 * visitor can change a field of any receipt and watch the check fail.
 */

import { useState } from 'react';

import { Ticket, type TicketCheck } from '../chart/Ticket';
import { Empty } from '../components/Empty';
import { ZeroBill } from '../components/ZeroBill';
import { ProvenanceLine, Stamp } from '../components/Provenance';
import { useRun, useRunIndex } from '../data/load';
import type { Provenance } from '../data/schema';
import { formatUsd, shortHash } from '../format';
import { useCoordinatorPresent, useLive } from '../playback/useLive';
import type { Receipt } from '../protocol/types';
import { useQueryParam } from '../router';
import type { AgentView } from '../state/reducer';
import { useLedgerReport } from '../verify/useLedgerReport';
import { useVerifier } from '../verify/useVerifier';
import type { LedgerReport, ReceiptVerifier, Verdict, VerifierState } from '../verify/verifier';
import { FAILURE_WORDS } from '../verify/words';
import { usePresentMode } from '../present/flag';
import { PresentReceipts } from '../present/PresentReceipts';
import './receipts.css';

const LIVE = 'live';
/** How many receipts the roll shows at first, and how many more each time it is asked for more. */
const ROLL = 60;

function ledgerSentence(report: LedgerReport): string {
  if (report.ok) {
    const chain = report.from_genesis ? 'the chain is unbroken from the first receipt' : `the chain is unbroken from receipt ${report.first_seq ?? '?'}`;
    return `Every hash and every signature checks out, and ${chain}.`;
  }
  const failure = report.first_failure;
  if (!failure) return 'The ledger does not verify.';
  const where = failure.seq === null ? `entry ${failure.index + 1}` : `receipt ${failure.seq}`;
  return `The ledger does not verify. First problem, at ${where}: ${failure.message}`;
}

function VerifierNotice({ verifier, pubkey }: { verifier: VerifierState; pubkey: string | null }) {
  if (verifier.status === 'loading') return <p className="ledger__state">Loading the verifier.</p>;
  if (verifier.status === 'absent') {
    return (
      <Empty title="Verifier not loaded.">
        <p>
          Nothing on this page has been checked. The verifier is the Rust crate <code>crates/dibs-wasm</code> compiled to WebAssembly, and it was
          not part of this build. Run <code>pnpm wasm</code> in <code>web/</code> and build again. The receipts below are shown as recorded.
        </p>
      </Empty>
    );
  }
  if (verifier.status === 'failed') {
    return (
      <Empty title="The verifier did not start.">
        <p>Nothing on this page has been checked. {verifier.message}</p>
      </Empty>
    );
  }
  if (!pubkey) {
    return (
      <Empty title="This ledger has no public key.">
        <p>Receipts are checked against the coordinator's public key. This source did not provide one, so nothing has been checked.</p>
      </Empty>
    );
  }
  return null;
}

interface Draft {
  intent: string;
  agent: string;
  dollars: string;
  passed: boolean;
}

function draftOf(receipt: Receipt): Draft {
  return { intent: receipt.intent, agent: receipt.agent, dollars: (receipt.cost.micro_usd / 1_000_000).toFixed(2), passed: receipt.check.passed };
}

/** The receipt with the visitor's changes applied. Untouched fields keep their exact original values. */
function applyDraft(receipt: Receipt, draft: Draft): Receipt {
  const original = draftOf(receipt);
  const dollars = Number(draft.dollars);
  const microUsd = draft.dollars === original.dollars || !Number.isFinite(dollars) ? receipt.cost.micro_usd : Math.max(0, Math.round(dollars * 1_000_000));
  return {
    ...receipt,
    intent: draft.intent,
    agent: draft.agent,
    cost: { ...receipt.cost, micro_usd: microUsd },
    check: { ...receipt.check, passed: draft.passed },
  };
}

/** A believable forgery: the cost cut to one cent, or raised when it was already that low. */
function forgedDollars(receipt: Receipt): string {
  return receipt.cost.micro_usd > 20_000 ? '0.01' : '9.99';
}

function recompute(verifier: ReceiptVerifier, json: string): { canonical: string; hash: string } | null {
  try {
    return { canonical: verifier.canonicalForm(json), hash: verifier.hashReceipt(json) };
  } catch {
    return null;
  }
}

interface ForgeProps {
  receipt: Receipt;
  color: number;
  pubkey: string | null;
  verifier: VerifierState;
  simulated: boolean;
}

/** The selected receipt, editable, with the verifier's answer next to it. */
function Forge({ receipt, color, pubkey, verifier, simulated }: ForgeProps) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(receipt));
  const edited = applyDraft(receipt, draft);
  const changed = JSON.stringify(edited) !== JSON.stringify(receipt);
  const ready = verifier.status === 'ready' && pubkey !== null;
  const json = JSON.stringify(edited);
  const verdict: Verdict | null = ready ? verifier.verifier.verifyReceipt(json, pubkey) : null;
  const recomputed = verifier.status === 'ready' ? recompute(verifier.verifier, json) : null;
  const check: TicketCheck = verdict === null ? { status: 'unchecked' } : verdict.ok ? { status: 'verified' } : { status: 'failed' };
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));

  return (
    <div className="forge">
      <Ticket receipt={edited} color={color} check={check} simulated={simulated} className="forge__ticket" />
      <section className="forge__panel" aria-labelledby="forge-title">
        <h2 className="section-title" id="forge-title">
          Try to forge it
        </h2>
        <p className="forge__lede">
          Change anything on receipt {receipt.seq}. Its hash and signature were made from the original, so the verifier notices.
        </p>
        <ZeroBill receipt={receipt} className="forge__bill" />
        <div className="forge__quick">
          <button type="button" className="button button--solid" onClick={() => set({ dollars: forgedDollars(receipt) })}>
            Forge the cost
          </button>
          <button type="button" className="button" onClick={() => setDraft(draftOf(receipt))} disabled={!changed}>
            Put it back
          </button>
        </div>

        <div className={`forge__verdict forge__verdict--${check.status}`} role="status" aria-live="polite">
          {verdict === null ? (
            <>
              <p className="forge__answer">Not checked.</p>
              <p>{verifier.status === 'ready' ? 'There is no public key to check against.' : 'The verifier is not loaded, so this page cannot tell a real receipt from a forged one.'}</p>
            </>
          ) : verdict.ok ? (
            <>
              <p className="forge__answer">Verifies.</p>
              <p>{changed ? 'The change did not alter any signed field.' : 'This is the receipt exactly as the coordinator signed it.'}</p>
            </>
          ) : (
            <>
              <p className="forge__answer">Does not verify.</p>
              <ul>
                {verdict.failures.map((failure) => (
                  <li key={failure.code}>
                    <code>{failure.code}</code>
                    <span>
                      {FAILURE_WORDS[failure.code] ?? failure.message}
                      {FAILURE_WORDS[failure.code] && <small>{failure.message}</small>}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>

        <div className="forge__fields">
          <label>
            <span>What it was for</span>
            <input type="text" value={draft.intent} onChange={(event) => set({ intent: event.target.value })} spellCheck={false} />
          </label>
          <label>
            <span>Who did it</span>
            <input type="text" value={draft.agent} onChange={(event) => set({ agent: event.target.value })} spellCheck={false} />
          </label>
          <label>
            <span>What it cost, in dollars</span>
            <input type="number" min={0} step={0.01} value={draft.dollars} onChange={(event) => set({ dollars: event.target.value })} inputMode="decimal" />
          </label>
          <label className="forge__toggle">
            <input type="checkbox" checked={draft.passed} onChange={(event) => set({ passed: event.target.checked })} />
            <span>The check passed</span>
          </label>
        </div>

        {recomputed && (
          <details className="forge__canonical">
            <summary>See exactly what is hashed</summary>
            <p>The receipt without its hash and signature, keys sorted, no spaces. BLAKE3 of this text is the hash. The signature is Ed25519 over the hash.</p>
            <pre tabIndex={0}>{recomputed.canonical}</pre>
            <dl>
              <div>
                <dt>Hash of this text</dt>
                <dd className={recomputed.hash === edited.hash ? 'is-same' : 'is-different'}>{recomputed.hash}</dd>
              </div>
              <div>
                <dt>Hash printed on the receipt</dt>
                <dd>{edited.hash}</dd>
              </div>
            </dl>
          </details>
        )}
      </section>
    </div>
  );
}

interface LedgerProps {
  receipts: Receipt[];
  pubkey: string | null;
  agents: Record<string, AgentView>;
  simulated: boolean;
  verifier: VerifierState;
}

function Ledger({ receipts, pubkey, agents, simulated, verifier }: LedgerProps) {
  const [picked, setPicked] = useState<string | null>(null);
  const [limit, setLimit] = useState(ROLL);
  const check = useLedgerReport(verifier, pubkey, receipts);
  const report = check?.report ?? null;
  const unfinished = verifier.status === 'ready' && pubkey !== null && (check?.reach ?? 0) < receipts.length;
  // Good news waits until every receipt has been checked. Bad news does not.
  const answer = report && (!unfinished || !report.ok) ? report : null;
  const selected = receipts.find((receipt) => receipt.hash === picked) ?? receipts[receipts.length - 1];
  const total = receipts.reduce((sum, receipt) => sum + receipt.cost.micro_usd, 0);
  const colorOf = (agent: string) => agents[agent]?.color ?? 0;
  // The roll reads like paper off a printer: the newest receipt is at the top.
  const start = Math.max(0, receipts.length - limit);
  const newestFirst = receipts.slice(start).map((receipt, offset) => ({ receipt, index: start + offset })).reverse();

  return (
    <>
      <div className={`ledger__summary${answer ? (answer.ok ? ' is-ok' : ' is-bad') : ''}`}>
        <p className="ledger__count">
          <b className="num">{receipts.length}</b> {receipts.length === 1 ? 'receipt' : 'receipts'}, <b className="num">{formatUsd(total)}</b> in all.
        </p>
        {(answer ?? unfinished) && (
          <p className="ledger__checked" role="status">
            {answer ? ledgerSentence(answer) : 'Checking the ledger.'}
          </p>
        )}
        {unfinished && (
          <p className="ledger__how">
            <b className="num">{check?.reach ?? 0}</b> of <b className="num">{receipts.length}</b> receipts checked so far.
          </p>
        )}
        {answer && (
          <p className="ledger__how">
            Checked in your browser by the same Rust verifier the <code>dibs</code> command uses, compiled to WebAssembly, against key{' '}
            <code>{shortHash(answer.key_id, 16)}</code>.
          </p>
        )}
      </div>
      <VerifierNotice verifier={verifier} pubkey={pubkey} />

      {selected && (
        <div className="ledger__body">
          <nav className="roll" aria-label="All receipts">
            <ol>
              {newestFirst.map(({ receipt, index }) => {
                const verdict = report?.verdicts[index];
                const check: TicketCheck = verdict ? (verdict.ok ? { status: 'verified' } : { status: 'failed' }) : { status: 'unchecked' };
                return (
                  <li key={receipt.hash}>
                    <button type="button" className="roll__item" aria-current={receipt.hash === selected.hash ? 'true' : undefined} onClick={() => setPicked(receipt.hash)}>
                      <Ticket receipt={receipt} color={colorOf(receipt.agent)} check={check} simulated={simulated} compact />
                    </button>
                  </li>
                );
              })}
              {start > 0 && (
                <li className="roll__more">
                  <button type="button" className="button" onClick={() => setLimit(limit + ROLL)}>
                    Show {Math.min(ROLL, start)} of {start} older
                  </button>
                </li>
              )}
            </ol>
          </nav>
          <Forge key={selected.hash} receipt={selected} color={colorOf(selected.agent)} pubkey={pubkey} verifier={verifier} simulated={simulated} />
        </div>
      )}
    </>
  );
}

export function Receipts() {
  return usePresentMode() ? <PresentReceipts /> : <LedgerView />;
}

function LedgerView() {
  const [runParam, setRunParam] = useQueryParam('run');
  const index = useRunIndex();
  const coordinator = useCoordinatorPresent();
  const verifier = useVerifier();

  const runs = index.status === 'ok' ? index.data.runs.filter((run) => run.arm === 'dibs') : [];
  const wantsLive = runParam === LIVE || runParam === null;
  const showLive = wantsLive && coordinator === true;
  const live = useLive(showLive, { wholeLedger: true });
  const recordedId = showLive ? null : runParam !== null && runParam !== LIVE ? runParam : (runs[0]?.id ?? null);
  const run = useRun(recordedId);

  const waiting = (wantsLive && coordinator === null) || index.status === 'loading' || (!showLive && run.status === 'loading') || (showLive && !live.state && !live.problem);

  let receipts: Receipt[] = [];
  let pubkey: string | null = null;
  let agents: Record<string, AgentView> = {};
  let provenance: Provenance | null = null;
  if (showLive && live.state) {
    receipts = live.state.receipts;
    pubkey = live.pubkey;
    agents = live.state.agents;
  } else if (run.status === 'ok') {
    receipts = run.data.timeline.final.receipts;
    pubkey = run.data.meta.pubkey ?? null;
    agents = run.data.timeline.final.agents;
    provenance = run.data.meta.provenance;
  }
  const simulated = provenance?.kind === 'synthetic';

  return (
    <div className="page page--padded receipts">
      <header className="page__head">
        <h1 className="display page__title">Every change carries a receipt</h1>
        <p className="page__lede">
          Each landing prints one: what changed, which check passed, what it cost. Each is signed, and each names the one before it, so the ledger
          cannot be edited quietly. Replit shows the cost of each checkpoint; a receipt shows the cost of each change, names the agent that made it,
          and signs it.
        </p>
      </header>

      {(runs.length > 0 || coordinator === true) && (
        <div className="runbar receipts__bar">
          <label className="sr-only" htmlFor="ledger-picker">
            Ledger
          </label>
          <select id="ledger-picker" className="select" value={showLive ? LIVE : (recordedId ?? '')} onChange={(event) => setRunParam(event.target.value)}>
            {coordinator === true && <option value={LIVE}>Live</option>}
            {runs.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </select>
          {provenance && <Stamp kind={provenance.kind} />}
        </div>
      )}

      {showLive && live.state && live.status === 'lost' && (
        <p className="ledger__state" role="status">
          The connection to Simon is lost. Trying again. Receipts printed since then are not shown.
        </p>
      )}
      {waiting ? (
        <div aria-busy="true" style={{ minHeight: '20rem' }}>
          {showLive && <p className="ledger__state">Reading the ledger.</p>}
        </div>
      ) : showLive && !live.state ? (
        <Empty title="The ledger could not be read.">
          <p>{live.problem} Nothing has been checked. Trying again.</p>
        </Empty>
      ) : receipts.length > 0 ? (
        <>
          <Ledger key={recordedId ?? LIVE} receipts={receipts} pubkey={pubkey} agents={agents} simulated={simulated} verifier={verifier} />
          {provenance && (
            <footer className="receipts__about">
              <ProvenanceLine provenance={provenance} />
            </footer>
          )}
        </>
      ) : (
        <Empty title={run.status === 'error' ? 'This ledger could not be read.' : 'No receipts yet.'}>
          <p>
            {run.status === 'error'
              ? run.message
              : showLive
                ? 'The first change to land prints the first receipt.'
                : 'A receipt is printed each time a change lands through the gate. No recorded run with receipts was found.'}
          </p>
        </Empty>
      )}
    </div>
  );
}
