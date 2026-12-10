/**
 * Where Simon is. By default the API is at the same origin as the page,
 * which is how Simon serves the site. Set VITE_SIMON_URL at build time to
 * point a static copy of the site at a Simon somewhere else. Reads work
 * across origins (Simon allows any origin to read); joining and calling dibs
 * need the same origin, because writes carry a bearer token and Simon does
 * not open them to other origins.
 */

const configured = (import.meta.env['VITE_SIMON_URL'] as string | undefined)?.trim() ?? '';

/** The base address of Simon, without a trailing slash. Empty for the same origin. */
export const SIMON_URL = configured.replace(/\/+$/, '');

/** True when Simon is at another origin than the page. */
export const CROSS_ORIGIN = SIMON_URL !== '' && typeof window !== 'undefined' && new URL(SIMON_URL, window.location.href).origin !== window.location.origin;

/** The address of an API path such as `/v1/map`. */
export function api(path: string): string {
  return `${SIMON_URL}${path}`;
}
