import { prefersReducedMotion } from './playback/useClock';

/** Blocks that rise into place the first time they scroll into view. */
const TARGETS = [
  '.page--padded > :not(.page__head)',
  '.measured > *',
  '.share__grid > *',
  '.landing .section > *',
  '.landing .band__inner',
  '.landing .try__inner',
  '.cards > li',
  '.losses__list > li',
].join(',');

/**
 * Starts the scroll reveal for the whole site and returns a function that stops it.
 * Only blocks that start below the fold are hidden, so nothing on the first screen flashes,
 * and nothing is hidden at all when motion is off or the page is shown inside the deck.
 */
export function startReveal(root: ParentNode = document): () => void {
  const off =
    prefersReducedMotion() ||
    typeof IntersectionObserver === 'undefined' ||
    typeof MutationObserver === 'undefined' ||
    new URLSearchParams(window.location.search).has('present');
  if (off) return () => {};

  const seen = new WeakSet<Element>();
  const show = (node: Element) => {
    node.classList.add('is-in');
    const done = () => node.classList.remove('reveal', 'is-in');
    node.addEventListener('transitionend', done, { once: true });
    window.setTimeout(done, 900);
  };
  const watcher = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        watcher.unobserve(entry.target);
        show(entry.target);
      }
    },
    { rootMargin: '0px 0px -6% 0px' },
  );

  const scan = () => {
    for (const node of root.querySelectorAll(TARGETS)) {
      if (seen.has(node)) continue;
      seen.add(node);
      if (node.getBoundingClientRect().top < window.innerHeight) continue;
      node.classList.add('reveal');
      watcher.observe(node);
    }
  };

  let queued = 0;
  const changes = new MutationObserver(() => {
    if (queued) return;
    queued = requestAnimationFrame(() => {
      queued = 0;
      scan();
    });
  });
  changes.observe(document.body, { childList: true, subtree: true });
  scan();

  return () => {
    changes.disconnect();
    watcher.disconnect();
    cancelAnimationFrame(queued);
    for (const node of document.querySelectorAll('.reveal')) node.classList.remove('reveal', 'is-in');
  };
}
