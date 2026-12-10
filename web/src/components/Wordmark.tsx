/**
 * The wordmark: "dibs", typed in Bricolage Grotesque at weight 700, letters
 * left as the typeface draws them. Tracking is a touch tight at large sizes
 * and neutral at small ones, so no two letters ever touch (.wordmark in
 * base.css). It is text, so it stays sharp at any size; the label names the
 * product for assistive technology.
 */

interface WordmarkProps {
  className?: string;
  /** Large sizes take slightly tighter tracking. */
  large?: boolean;
}

export function Wordmark({ className, large = false }: WordmarkProps) {
  return (
    <span className={['wordmark', large ? 'wordmark--large' : '', className ?? ''].filter(Boolean).join(' ')} role="img" aria-label="DIBS">
      <span aria-hidden="true">dibs</span>
    </span>
  );
}
