import { Suspense, lazy, useEffect } from 'react';

import { Shell } from './components/Shell';
import { startReveal } from './reveal';
import { Link, ROUTES, matchRoute, navigate, normalizePath, useLocation } from './router';
import { ALIASES } from './routes';
import { Home } from './views/Home';

// The home page ships in the first chunk. Every other view loads when it is opened.
const ChartView = lazy(() => import('./views/ChartView').then((module) => ({ default: module.ChartView })));
const Compare = lazy(() => import('./views/Compare').then((module) => ({ default: module.Compare })));
const Receipts = lazy(() => import('./views/Receipts').then((module) => ({ default: module.Receipts })));
const Results = lazy(() => import('./views/Results').then((module) => ({ default: module.Results })));
const Model = lazy(() => import('./views/Model').then((module) => ({ default: module.Model })));
const TrustPage = lazy(() => import('./views/TrustPage').then((module) => ({ default: module.TrustPage })));

export function App() {
  const { pathname, search } = useLocation();
  const route = matchRoute(pathname);

  // An old address shows the page that replaced it, under the new address.
  useEffect(() => {
    const target = ALIASES[normalizePath(pathname)];
    if (target) navigate(search ? `${target}?${search}` : target, { replace: true });
  }, [pathname, search]);

  useEffect(() => startReveal(), []);

  useEffect(() => {
    const info = route ?? ROUTES[0];
    if (!info) return;
    document.title = route ? info.title : 'Not found | dibs';
    document.querySelector('meta[name="description"]')?.setAttribute('content', info.description);
  }, [route]);

  return (
    <Shell current={route?.id ?? null}>
      <Suspense fallback={<div className="page" aria-busy="true" />}>
        {route?.id === 'home' && <Home />}
        {route?.id === 'chart' && <ChartView />}
        {route?.id === 'compare' && <Compare />}
        {route?.id === 'receipts' && <Receipts />}
        {route?.id === 'results' && <Results />}
        {route?.id === 'model' && <Model />}
        {(route?.id === 'about' || route?.id === 'contact' || route?.id === 'privacy') && <TrustPage page={route.id} />}
        {!route && (
          <div className="page page--padded">
            <div className="page__head">
              <h1 className="display page__title">Nobody has dibs on this page.</h1>
              <p className="page__lede">There is nothing at this address.</p>
              <p>
                <Link to="/" className="button">
                  Go to the home page
                </Link>
              </p>
            </div>
          </div>
        )}
      </Suspense>
    </Shell>
  );
}
