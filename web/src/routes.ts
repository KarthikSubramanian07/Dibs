/**
 * The routes of the site. Kept free of React so the build script that
 * writes a page for each route can read the same list.
 */

export interface RouteInfo {
  id: 'home' | 'chart' | 'compare' | 'receipts' | 'results' | 'model';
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
    title: 'DIBS: version control for teams of AI agents',
    description:
      'Version control for teams of AI agents. Agents call dibs on the functions they are about to change, the gate checks every landing, and every landing carries a signed receipt.',
  },
  {
    id: 'chart',
    path: '/map',
    label: 'The map',
    title: 'The map | DIBS',
    description: 'The live map of who holds dibs on which function, with the gate, the agents, the time anyone spent blocked, and their receipts.',
  },
  {
    id: 'compare',
    path: '/compare',
    label: 'Compare',
    title: 'Plain Git against Dibs | DIBS',
    description: 'Two runs of the same tasks on one clock: agents on plain Git, and agents that call dibs.',
  },
  {
    id: 'receipts',
    path: '/receipts',
    label: 'Receipts',
    title: 'Receipts | DIBS',
    description: 'The ledger of landings as signed, hash-chained tickets, each verified in your browser.',
  },
  {
    id: 'results',
    path: '/results',
    label: 'Results',
    title: 'Results | DIBS',
    description: 'How often parallel changes collide in real history, by line, by file and by function, with method and provenance.',
  },
  {
    id: 'model',
    path: '/model',
    label: 'Model',
    title: 'The scaling model | DIBS',
    description: 'Speedup against number of agents under contention and coupling, with published data points.',
  },
];

/** Old addresses that still answer, mapped to the route that replaced them. */
export const ALIASES: Record<string, string> = { '/chart': '/map' };
