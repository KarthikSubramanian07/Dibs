/**
 * Said beside a receipt whose bill is $0.00, so a zero is never read as
 * "free": the house sandbox writes its changes with scripts, which spend no
 * tokens. The receipts of real agents, from the eight-agent experiment,
 * carry their token bills, and the link goes there.
 */

import type { Receipt } from '../protocol/types';
import { Link } from '../router';

export function ZeroBill({ receipt, className }: { receipt: Receipt; className?: string }) {
  if (receipt.cost.micro_usd !== 0) return null;
  return (
    <p className={className ?? 'zero-bill'}>
      {receipt.agent.startsWith('house-') ? 'House bots are scripts' : 'The house writes a visitor’s change with a script'}, so this bill is $0.00.
      Real agents’ receipts carry real bills: <Link to="/results#collide">the eight-agent run</Link>.
    </p>
  );
}
