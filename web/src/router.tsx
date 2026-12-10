/**
 * A very small router. Six fixed routes do not need a library.
 *
 * Paths are real paths, not hash fragments. The build writes a copy of the
 * page shell at each route, so deep links work on any static file server
 * without a rewrite rule.
 */

import { type MouseEvent, type ReactNode, useCallback, useSyncExternalStore } from 'react';

import { ALIASES, ROUTES, type RouteInfo } from './routes';

export { ROUTES, type RouteInfo };

/** Strips a trailing slash, so `/map/` and `/map` are the same route. */
export function normalizePath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

export function matchRoute(pathname: string): RouteInfo | undefined {
  const path = normalizePath(pathname);
  const target = ALIASES[path] ?? path;
  return ROUTES.find((route) => route.path === target);
}

const NAVIGATE = 'dibs:navigate';

function subscribe(onChange: () => void): () => void {
  window.addEventListener('popstate', onChange);
  window.addEventListener(NAVIGATE, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(NAVIGATE, onChange);
  };
}

/** The current location, kept in step with the History API. */
export function useLocation(): { pathname: string; search: string } {
  const href = useSyncExternalStore(
    subscribe,
    () => `${window.location.pathname}?${window.location.search.slice(1)}`,
    () => '/?',
  );
  const split = href.indexOf('?');
  return { pathname: href.slice(0, split), search: href.slice(split + 1) };
}

export function navigate(to: string, options: { replace?: boolean } = {}): void {
  if (options.replace) window.history.replaceState(null, '', to);
  else window.history.pushState(null, '', to);
  window.dispatchEvent(new Event(NAVIGATE));
  if (!options.replace) window.scrollTo(0, 0);
}

/** Reads and writes one query parameter of the current location. */
export function useQueryParam(name: string): [string | null, (value: string | null) => void] {
  const { pathname, search } = useLocation();
  const value = new URLSearchParams(search).get(name);
  const set = useCallback(
    (next: string | null) => {
      const params = new URLSearchParams(window.location.search);
      if (next === null) params.delete(name);
      else params.set(name, next);
      const query = params.toString();
      navigate(query ? `${pathname}?${query}` : pathname, { replace: true });
    },
    [name, pathname],
  );
  return [value, set];
}

interface LinkProps {
  to: string;
  className?: string;
  children: ReactNode;
  'aria-current'?: 'page';
  'aria-label'?: string;
}

/** An internal link that navigates without a page load and still works as a plain link. */
export function Link({ to, children, ...rest }: LinkProps) {
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(to);
  };
  return (
    <a href={to} onClick={onClick} {...rest}>
      {children}
    </a>
  );
}
