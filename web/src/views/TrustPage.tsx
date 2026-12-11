/**
 * The about, contact and privacy pages. Their words live in trust.ts as
 * plain data, which the build also writes into the page shells and the
 * Markdown copies; this view only lays them out with the site's own page
 * classes.
 */

import { Fragment, type ReactNode } from 'react';

import { Link } from '../router';
import type { Block, Inline, PageDoc } from './pageDoc';
import { TRUST_PAGES } from './trust';
import './pages.css';

function Text({ parts }: { parts: Inline[] }) {
  return (
    <>
      {parts.map((part, i) => {
        if (typeof part === 'string') return <Fragment key={i}>{part}</Fragment>;
        if ('code' in part) return <code key={i}>{part.code}</code>;
        return part.href.startsWith('/') ? (
          <Link key={i} to={part.href}>
            {part.text}
          </Link>
        ) : (
          <a key={i} href={part.href}>
            {part.text}
          </a>
        );
      })}
    </>
  );
}

function BlockView({ block }: { block: Block }): ReactNode {
  switch (block.kind) {
    case 'h2':
      return <h2 className="section-title doc__h2">{block.text}</h2>;
    case 'h3':
      return <h3 className="doc__h3">{block.text}</h3>;
    case 'p':
      return (
        <p>
          <Text parts={block.parts} />
        </p>
      );
    case 'list':
      return (
        <ul className="doc__list">
          {block.items.map((item, i) => (
            <li key={i}>
              <Text parts={item} />
            </li>
          ))}
        </ul>
      );
    case 'table':
      return (
        <table className="doc__table">
          <caption>{block.caption}</caption>
          <thead>
            <tr>
              {block.head.map((cell) => (
                <th key={cell} scope="col">
                  {cell}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, i) => (
              <tr key={i}>
                {row.map((cell, j) => (j === 0 ? <th key={j} scope="row">{cell}</th> : <td key={j}>{cell}</td>))}
              </tr>
            ))}
          </tbody>
        </table>
      );
    case 'code':
      return (
        <pre className="doc__code">
          <code>{block.text}</code>
        </pre>
      );
  }
}

export function DocPage({ doc, kicker }: { doc: PageDoc; kicker: string }) {
  return (
    <article className="page page--padded doc">
      <header className="page__head">
        <p className="label">{kicker}</p>
        <h1 className="display page__title">{doc.title}</h1>
        <p className="page__lede doc__lede">
          <Text parts={doc.lede} />
        </p>
      </header>
      <div className="doc__body">
        {doc.blocks.map((block, i) => (
          <BlockView key={i} block={block} />
        ))}
      </div>
    </article>
  );
}

const KICKERS = { about: 'About', contact: 'Contact', privacy: 'Privacy' } as const;

export function TrustPage({ page }: { page: keyof typeof TRUST_PAGES }) {
  return <DocPage doc={TRUST_PAGES[page]} kicker={KICKERS[page]} />;
}
