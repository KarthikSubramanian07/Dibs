import { Link } from '../router';
import { ARCHITECTURE_URL, COFFEE_URL, MODEL_DOC_URL, PROTOCOL_URL, REPO_URL } from '../site';
import { Wordmark } from './Wordmark';

/** The foot of every page: where the source and the documents are, who made it, and the pages that say so. */
export function Footer() {
  return (
    <footer className="foot">
      <div className="wrap foot__inner">
        <Wordmark className="foot__mark" large />
        <nav className="foot__links" aria-label="More">
          <a href={REPO_URL}>Source on GitHub</a>
          <a href={PROTOCOL_URL}>The protocol</a>
          <a href={ARCHITECTURE_URL}>Architecture</a>
          <a href={MODEL_DOC_URL}>The scaling model</a>
          <Link to="/results">Results</Link>
          <Link to="/about">About</Link>
          <Link to="/contact">Contact</Link>
          <Link to="/privacy">Privacy</Link>
        </nav>
        <p className="foot__by">
          Open source under the MIT license. Built by Karthik Subramanian. If dibs is useful to you,{' '}
          <a href={COFFEE_URL}>buy me a coffee</a>
          .
        </p>
      </div>
    </footer>
  );
}
