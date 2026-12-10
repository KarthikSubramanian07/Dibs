/**
 * The DIBS wordmark.
 *
 * Four letters drawn as solid blocks, the same shapes the seating chart uses
 * for functions. In the full mark the D sits in a yellow slot: it has been
 * claimed. The shapes are drawn by hand so the mark does not depend on any
 * font being loaded.
 */

const D = 'M0 0H26A50 50 0 0 1 26 100H0Z';
const I = 'M92 0H122V100H92Z';
const B = 'M138 0H176A24 24 0 0 1 176 48A26 26 0 0 1 176 100H138Z';
const S =
  'M246 0H292V22H246A8.5 8.5 0 0 0 246 39H262A30.5 30.5 0 0 1 262 100H218V78H262A8.5 8.5 0 0 0 262 61H246A30.5 30.5 0 0 1 246 0Z';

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
