import { siteUrlFrom } from './origin';

/** Addresses the site links to. */
export const REPO_URL = 'https://github.com/KarthikSubramanian07/Dibs';
export const PROTOCOL_URL = `${REPO_URL}/blob/main/docs/PROTOCOL.md`;
export const ARCHITECTURE_URL = `${REPO_URL}/blob/main/docs/ARCHITECTURE.md`;
export const MODEL_DOC_URL = `${REPO_URL}/blob/main/docs/MODEL.md`;
/** The public copy of the site, with Simon behind it so the map there is live. Set by SITE_URL at build time. */
export const LIVE_SITE_URL = siteUrlFrom(import.meta.env['VITE_SITE_URL'] as string | undefined);
export const HONESTY_URL = `${REPO_URL}/blob/main/docs/HONESTY.md`;
/** Where a reader can tip the author. */
export const COFFEE_URL = 'https://buymeacoffee.com/winnerkarthik';
