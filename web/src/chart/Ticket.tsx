/**
 * A receipt, printed as a ticket.
 *
 * Every line on the ticket is a field of the receipt. Nothing is added for
 * decoration except the bar pattern at the foot, and that is drawn from the
 * receipt's hash, so two tickets with different content never look the same.
 */

import { AgentTag } from '../components/AgentTag';
import { Wordmark } from '../components/Wordmark';
import { formatCount, formatDuration, formatUsd, shortHash } from '../format';
import { parseEntityId } from '../protocol/decode';
import type { Receipt } from '../protocol/types';
import './ticket.css';

/** What is known about whether a receipt is genuine. */
export type TicketCheck =
  /** The verifier is not available, so nothing was checked. */
  | { status: 'unchecked' }
  | { status: 'verified' }
  | { status: 'failed' };

const CHANGE_WORDS: Record<string, string> = {
  body: 'body changed',
  sig: 'signature changed',
  add: 'added',
  del: 'removed',
};

const STAMPS: Record<TicketCheck['status'], string> = {
  unchecked: 'Not checked',
  verified: 'Verified',
  failed: 'Does not verify',
};

/** Bar widths from the hex digits of a hash: one bar and one gap per pair of digits. */
function bars(hash: string): Array<{ x: number; w: number }> {
  const hex = hash.replace(/^b3:/, '');
  const out: Array<{ x: number; w: number }> = [];
  let x = 0;
  for (let i = 0; i + 1 < hex.length; i += 2) {
    const bar = (Number.parseInt(hex[i] ?? '0', 16) % 4) + 1;
    const gap = (Number.parseInt(hex[i + 1] ?? '0', 16) % 3) + 1;
    if (!Number.isNaN(bar)) out.push({ x, w: bar });
    x += (Number.isNaN(bar) ? 1 : bar) + (Number.isNaN(gap) ? 1 : gap);
  }
  return out;
}

function Barcode({ hash }: { hash: string }) {
  const list = bars(hash);
  const last = list[list.length - 1];
  const width = last ? last.x + last.w : 1;
  return (
    <svg className="ticket__bars" viewBox={`0 0 ${width} 10`} preserveAspectRatio="none" aria-hidden="true">
      {list.map((bar) => (
        <rect key={bar.x} x={bar.x} y={0} width={bar.w} height={10} />
      ))}
    </svg>
  );
}

function printedTime(ts: string): string {
  return ts.replace('T', ' ').replace(/(\.\d+)?Z$/, ' UTC');
}

interface TicketProps {
  receipt: Receipt;
  /** Color index of the receipt's agent. */
  color: number;
  check?: TicketCheck;
  /** Print "simulated run" on the ticket. */
  simulated?: boolean;
  /** The short form: who, what for, how much, and the hash. */
  compact?: boolean;
  className?: string;
}

export function Ticket({ receipt, color, check, simulated = false, compact = false, className }: TicketProps) {
  const cost = receipt.cost;
  const count = receipt.entities.length;
  const stamp = check && <p className={`ticket__stamp ticket__stamp--${check.status}`}>{STAMPS[check.status]}</p>;

  if (compact) {
    return (
      <article className={`ticket ticket--compact${className ? ` ${className}` : ''}`} aria-label={`Receipt ${receipt.seq}`}>
        <header className="ticket__head">
          <Wordmark claimed={false} className="ticket__mark" title="DIBS" />
          <span className="ticket__no">
            No. <b>{receipt.seq}</b>
          </span>
        </header>
        <div className="ticket__who">
          <AgentTag name={receipt.agent} color={color} />
          <span>{receipt.agent}</span>
          {simulated ? <span className="ticket__sim">simulated run</span> : <time dateTime={receipt.ts}>{printedTime(receipt.ts).slice(11)}</time>}
        </div>
        <p className="ticket__intent">{receipt.intent || 'No intent stated'}</p>
        <p className="ticket__total ticket__section">
          <span>{count === 1 ? '1 function' : `${count} functions`}, check {receipt.check.passed ? 'passed' : 'failed'}</span>
          <b>{formatUsd(cost.micro_usd)}</b>
        </p>
        <dl className="ticket__rows ticket__rows--hash">
          <div>
            <dt>hash</dt>
            <dd>{shortHash(receipt.hash, 16)}</dd>
          </div>
        </dl>
        <Barcode hash={receipt.hash} />
        {stamp}
      </article>
    );
  }

  return (
    <article className={`ticket${className ? ` ${className}` : ''}`} aria-label={`Receipt ${receipt.seq}`}>
      <header className="ticket__head">
        <Wordmark claimed={false} className="ticket__mark" title="DIBS" />
        <span className="ticket__no">
          No. <b>{receipt.seq}</b>
        </span>
      </header>
      <p className="ticket__when">
        <time dateTime={receipt.ts}>{printedTime(receipt.ts)}</time>
        {simulated && <span className="ticket__sim">simulated run</span>}
      </p>

      <div className="ticket__who">
        <AgentTag name={receipt.agent} color={color} />
        <span>{receipt.agent}</span>
      </div>
      <p className="ticket__intent">{receipt.intent || 'No intent stated'}</p>

      <ul className="ticket__items ticket__section">
        {receipt.entities.map((entry) => {
          const parsed = parseEntityId(entry.id);
          return (
            <li key={entry.id}>
              <span className="ticket__item-name">{parsed.name === '*' ? 'whole file' : parsed.name}</span>
              <span className="ticket__item-change">{CHANGE_WORDS[entry.change] ?? entry.change}</span>
              <span className="ticket__item-path">{parsed.path}</span>
            </li>
          );
        })}
      </ul>
      <dl className="ticket__rows ticket__section">
        <div>
          <dt>check</dt>
          <dd>{receipt.check.cmd}</dd>
        </div>
        <div>
          <dt>result</dt>
          <dd>
            {receipt.check.passed ? 'passed' : 'failed'} in {formatDuration(receipt.check.duration_ms)}
          </dd>
        </div>
        <div>
          <dt>sent back first</dt>
          <dd>{receipt.rejected_before === 1 ? '1 time' : `${receipt.rejected_before} times`}</dd>
        </div>
      </dl>
      <dl className="ticket__rows ticket__section">
        <div>
          <dt>model</dt>
          <dd>{cost.model}</dd>
        </div>
        <div>
          <dt>tokens in</dt>
          <dd>{formatCount(cost.input_tokens)}</dd>
        </div>
        <div>
          <dt>tokens out</dt>
          <dd>{formatCount(cost.output_tokens)}</dd>
        </div>
        <div>
          <dt>cache read</dt>
          <dd>{formatCount(cost.cache_read_tokens)}</dd>
        </div>
        <div>
          <dt>time</dt>
          <dd>{formatDuration(cost.wall_ms)}</dd>
        </div>
      </dl>

      <p className="ticket__total ticket__section">
        <span>Total</span>
        <b>{formatUsd(cost.micro_usd)}</b>
      </p>

      <dl className="ticket__rows ticket__rows--hash ticket__section">
        <div>
          <dt>trunk before</dt>
          <dd>{shortHash(receipt.trunk_before, 12)}</dd>
        </div>
        <div>
          <dt>trunk after</dt>
          <dd>{shortHash(receipt.trunk_after, 12)}</dd>
        </div>
        <div>
          <dt>previous</dt>
          <dd>{shortHash(receipt.prev, 16)}</dd>
        </div>
        <div>
          <dt>hash</dt>
          <dd>{shortHash(receipt.hash, 16)}</dd>
        </div>
      </dl>
      <Barcode hash={receipt.hash} />
      {stamp}
    </article>
  );
}
