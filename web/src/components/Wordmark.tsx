/**
 * The DIBS wordmark.
 *
 * Four letters drawn as solid blocks, the same shapes the map uses
 * for functions, with one rule: no two strokes touch, and every cut is one
 * lane wide. In the full mark the D sits in a yellow slot: it has been
 * claimed. The shapes are drawn by hand so the mark does not depend on any
 * font being loaded.
 */

import { B, D, I, S } from './wordmark-paths';

interface WordmarkProps {
  /** Draw the yellow slot behind the D. */
  claimed?: boolean;
  className?: string;
  title?: string;
}

export function Wordmark({ claimed = true, className, title = 'DIBS' }: WordmarkProps) {
  const pad = claimed ? 14 : 0;
  return (
    <svg
      className={className}
      viewBox={`${-pad} ${-pad} ${292 + pad * 2} ${100 + pad * 2}`}
      role="img"
      aria-label={title}
      fill="currentColor"
    >
      {claimed && <rect x={-pad} y={-pad} width={76 + pad * 2} height={100 + pad * 2} fill="var(--dibs)" />}
      <path d={D} fill={claimed ? 'var(--on-dibs)' : undefined} />
      <path d={I} />
      <path d={B} />
      <path d={S} />
    </svg>
  );
}
