import { memo } from 'react';

import { Link } from '../router';
import type { ViewState } from '../state/reducer';
import { Ticket } from './Ticket';

interface PrinterProps {
  state: ViewState;
  simulated: boolean;
  /** Where the full ledger for this run is. */
  ledgerHref: string;
}

/** The latest receipt, coming out of the printer as each change lands. */
export const Printer = memo(function Printer({ state, simulated, ledgerHref }: PrinterProps) {
  const receipt = state.receipts[state.receipts.length - 1];
  return (
    <section className="panel printer" aria-labelledby="printer-title">
      <header className="panel__head">
        <h2 className="panel__title" id="printer-title">
          Receipts
        </h2>
        {(receipt !== undefined || state.earlierReceipts > 0) && (
          <Link to={ledgerHref} className="panel__link">
            All {state.earlierReceipts + state.receipts.length}
          </Link>
        )}
      </header>
      {receipt ? (
        <div>
          <Ticket key={receipt.hash} receipt={receipt} color={state.agents[receipt.agent]?.color ?? 0} simulated={simulated} compact className="printer__ticket" />
        </div>
      ) : (
        <p className="panel__quiet">{state.run?.arm === 'plain' ? 'Plain Git prints no receipts.' : state.earlierReceipts > 0 ? 'The next landing prints the next receipt.' : 'The first landing prints the first receipt.'}</p>
      )}
    </section>
  );
});
