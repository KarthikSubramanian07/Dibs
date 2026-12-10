import { type ReactNode, useState } from 'react';

import { Link, ROUTES, type RouteInfo } from '../router';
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

interface ShellProps {
  current: RouteInfo['id'] | null;
  children: ReactNode;
}

export function Shell({ current, children }: ShellProps) {
  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <Link to="/" className="topbar__brand" aria-label="DIBS home">
          <Wordmark claimed={false} />
        </Link>
        <nav className="topbar__nav" aria-label="Main">
          {ROUTES.filter((route) => route.id !== 'home').map((route) => (
            <Link key={route.id} to={route.path} className="topbar__link" aria-current={current === route.id ? 'page' : undefined}>
              {route.label}
            </Link>
          ))}
        </nav>
        <div className="topbar__tools">
          <ThemeToggle />
        </div>
      </header>
      <main id="main">{children}</main>
    </>
  );
}
