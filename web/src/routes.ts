/**
 * The routes of the site. Kept free of React so the build script that
 * writes a page for each route can read the same list.
 */

export interface RouteInfo {
  id: 'home' | 'chart' | 'compare' | 'receipts' | 'results' | 'model' | 'about' | 'contact' | 'privacy';
  path: string;
  /** Label in the navigation bar. */
  label: string;
  title: string;
  description: string;
}

export const ROUTES: RouteInfo[] = [
  {
    id: 'home',
    path: '/',
    label: 'Home',
    title: 'dibs: a coordination protocol for teams of coding agents',
    description:
      'dibs is an open source coordination protocol for teams of coding agents. Agents call dibs on the functions they will change, a merge gate checks every landing, and every landing carries a signed receipt.',
  },
  {
    id: 'chart',
    path: '/map',
    label: 'The map',
    title: 'The map | dibs',
    description: 'The live map of who holds dibs on which function, with the gate, the agents, the time anyone spent blocked, and their receipts.',
  },
  {
    id: 'compare',
    path: '/compare',
    label: 'Compare',
    title: 'Plain Git against Dibs | dibs',
    description: 'Two runs of the same tasks on one clock: agents on plain Git, and agents that call dibs.',
  },
  {
    id: 'receipts',
    path: '/receipts',
    label: 'Receipts',
    title: 'Receipts | dibs',
    description: 'The ledger of landings as signed, hash-chained tickets, each verified in your browser.',
  },
  {
    id: 'results',
    path: '/results',
    label: 'Results',
    title: 'Results | dibs',
    description: 'How often changes in flight share a line, a file or a function in real history, with method and provenance.',
  },
  {
    id: 'model',
    path: '/model',
    label: 'Model',
    title: 'The scaling model | dibs',
    description: 'Speedup against number of agents under contention and coupling, with published data points.',
  },
  {
    id: 'about',
    path: '/about',
    label: 'About',
    title: 'About | dibs',
    description: 'What dibs is, who builds it, its four parts, and where its results and known weaknesses are written down.',
  },
  {
    id: 'contact',
    path: '/contact',
    label: 'Contact',
    title: 'Contact | dibs',
    description: 'How to reach the dibs project: GitHub Issues for questions, bugs and weaknesses, and the public repository.',
  },
  {
    id: 'privacy',
    path: '/privacy',
    label: 'Privacy',
    title: 'Privacy | dibs',
    description: 'What this site and its coordinator store and log, and what they do not: no accounts, no cookies, no analytics.',
  },
];

/** Old addresses that still answer, mapped to the route that replaced them. */
export const ALIASES: Record<string, string> = { '/chart': '/map' };

/** The Markdown copy of a page, relative to the site root: index.md for the home page, map.md for /map. */
export function markdownPath(path: string): string {
  return path === '/' ? 'index.md' : `${path.replace(/^\/+|\/+$/g, '')}.md`;
}
