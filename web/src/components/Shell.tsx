import { type ReactNode, useEffect, useRef, useState } from 'react';

import { usePresentMode } from '../present/flag';
import { Link, ROUTES, type RouteInfo } from '../router';
import { REPO_URL } from '../site';
import { Footer } from './Footer';
import { Wordmark } from './Wordmark';

type Theme = 'light' | 'dark';

function currentTheme(): Theme {
  return document.documentElement.dataset['theme'] === 'dark' ? 'dark' : 'light';
}

function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(currentTheme);
  const flip = () => {
    const next: Theme = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset['theme'] = next;
    try {
      localStorage.setItem('dibs-theme', next);
    } catch {
      // Private browsing may refuse storage. The theme still changes for this visit.
    }
    setTheme(next);
  };
  return (
    <button type="button" className="icon-button" onClick={flip} aria-label={`Switch to the ${theme === 'dark' ? 'light' : 'dark'} theme`}>
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r="7.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M9 1.75a7.25 7.25 0 0 1 0 14.5z" fill="currentColor" />
      </svg>
    </button>
  );
}

/** Pages reached from the foot of the page, not from the bar. */
const OFF_BAR = new Set<string>(['home', 'about', 'contact', 'privacy']);

interface ShellProps {
  current: RouteInfo['id'] | null;
  children: ReactNode;
}

export function Shell({ current, children }: ShellProps) {
  const nav = useRef<HTMLElement>(null);
  // Presentation mode is for the map and the receipts. Anywhere else the flag is ignored.
  const present = usePresentMode(current === 'chart' || current === 'receipts');
  // On a phone the navigation scrolls sideways. Keep the current page's link in sight.
  useEffect(() => {
    const bar = nav.current;
    const link = bar?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!bar || !link) return;
    bar.scrollTo({ left: link.offsetLeft - (bar.clientWidth - link.offsetWidth) / 2 });
  }, [current]);
  if (present) return <main id="main">{children}</main>;
  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <Link to="/" className="topbar__brand" aria-label="dibs home">
          <Wordmark />
        </Link>
        <nav className="topbar__nav" aria-label="Main" ref={nav}>
          {ROUTES.filter((route) => !OFF_BAR.has(route.id)).map((route) => (
            <Link key={route.id} to={route.path} className="topbar__link" aria-current={current === route.id ? 'page' : undefined}>
              {route.label}
            </Link>
          ))}
        </nav>
        <div className="topbar__tools">
          <a className="topbar__source" href={REPO_URL}>
            GitHub
          </a>
          <ThemeToggle />
        </div>
      </header>
      <main id="main">{children}</main>
      {/* The map fills the window, so it carries no foot. */}
      {current !== 'chart' && <Footer />}
    </>
  );
}
