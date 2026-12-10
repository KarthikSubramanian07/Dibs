/**
 * The public address of the site: the copy that runs on Replit with Simon
 * behind it. Canonical links, the social card, the sitemap and robots.txt
 * all use it. One build-time setting changes it: SITE_URL=https://… pnpm build.
 * This file has no imports, so the build scripts and the app share it.
 */
export const DEFAULT_SITE_URL = 'https://dibs-vc.replit.app';

/** The site address from a SITE_URL value, without a trailing slash. */
export function siteUrlFrom(value: string | undefined): string {
  return (value && value.trim() !== '' ? value.trim() : DEFAULT_SITE_URL).replace(/\/+$/, '');
}
