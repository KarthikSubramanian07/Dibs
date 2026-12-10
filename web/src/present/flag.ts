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
