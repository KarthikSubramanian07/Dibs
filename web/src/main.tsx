import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';
import './styles/tokens.css';
import './styles/base.css';

// The build writes a static copy of each page's text into #root
// (scripts/prerender-routes.ts), so crawlers and agents that run no
// JavaScript still read the page. That copy is generated from the same
// result files and route list the app reads, so it says what the app
// shows. It is not a server render of the React tree: the views draw
// live data, clocks and the visitor's theme, so markup made at build time
// could never match them and hydration would fail or flash. Instead, a
// rule in index.html hides the copy the moment JavaScript runs, before
// first paint, and it is removed here so the app starts from an empty
// root. A visitor with JavaScript sees exactly what they saw before.
const root = document.getElementById('root') as HTMLElement;
root.replaceChildren();

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
