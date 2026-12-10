/**
 * Presentation mode: `?present=1` on the map or the receipts. It hides the
 * navigation, sets everything larger, and keeps only what the story needs,
 * so a page reads well in a 1280 by 720 frame after video compression.
 */

import { useEffect } from 'react';

import { useQueryParam } from '../router';

/**
 * True when the page was opened with `?present=1` and `applies` (the page
 * has a presentation mode). Marks the document so the styles can follow.
 */
export function usePresentMode(applies = true): boolean {
  const [value] = useQueryParam('present');
  const on = applies && value === '1';
  useEffect(() => {
    if (on) document.documentElement.dataset['present'] = '';
    else delete document.documentElement.dataset['present'];
  }, [on]);
  return on;
}

/** The keys a slide deck uses to move between slides. */
export const DECK_KEYS = ['ArrowRight', 'ArrowLeft', 'PageDown', 'PageUp', 'b', 'r'] as const;

/** True when this page is inside a frame, such as a slide in a deck. */
export function isFramed(): boolean {
  try {
    return window.parent !== window;
  } catch {
    return true;
  }
}

/**
 * In presentation mode inside a frame, hand the deck's keys to the parent
 * with `postMessage({ type: 'dibs-key', key }, '*')`, so the deck keeps
 * moving while the frame has focus. Any origin may receive it: the deck's
 * origin is not known in advance, and a key name is all that is sent.
 */
export function useForwardDeckKeys(on: boolean): void {
  useEffect(() => {
    if (!on || !isFramed()) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return;
      if (!(DECK_KEYS as readonly string[]).includes(event.key)) return;
      event.preventDefault();
      window.parent.postMessage({ type: 'dibs-key', key: event.key }, '*');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [on]);
}
