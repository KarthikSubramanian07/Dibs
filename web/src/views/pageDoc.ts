/**
 * A page as plain data: one h1, a lede and a list of blocks. The build turns
 * a page into the HTML that sits in the page shell before JavaScript runs
 * and into the Markdown copy agents get with `Accept: text/markdown`, and
 * the about, contact and privacy views render the very same data, so the
 * three can never say different things.
 *
 * This file has no imports, so the build scripts can load it with plain
 * Node as well as through Vite.
 */

/** A run of text, a link, or inline code. A link that starts with "/" is a page of this site. */
export type Inline = string | { text: string; href: string } | { code: string };

export type Block =
  | { kind: 'h2'; text: string }
  | { kind: 'h3'; text: string }
  | { kind: 'p'; parts: Inline[] }
  | { kind: 'list'; items: Inline[][] }
  | { kind: 'table'; caption: string; head: string[]; rows: string[][] }
  | { kind: 'code'; text: string };

export interface PageDoc {
  /** The one h1 of the page. */
  title: string;
  lede: Inline[];
  blocks: Block[];
}

export function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function inlineHtml(parts: Inline[]): string {
  return parts
    .map((part) => {
      if (typeof part === 'string') return escapeHtml(part);
      if ('code' in part) return `<code>${escapeHtml(part.code)}</code>`;
      return `<a href="${escapeHtml(part.href)}">${escapeHtml(part.text)}</a>`;
    })
    .join('');
}

/** The page as HTML: an article with its h1 first and headings in order. */
export function docToHtml(doc: PageDoc): string {
  const out = [`<h1>${escapeHtml(doc.title)}</h1>`, `<p>${inlineHtml(doc.lede)}</p>`];
  for (const block of doc.blocks) {
    switch (block.kind) {
      case 'h2':
      case 'h3':
        out.push(`<${block.kind}>${escapeHtml(block.text)}</${block.kind}>`);
        break;
      case 'p':
        out.push(`<p>${inlineHtml(block.parts)}</p>`);
        break;
      case 'list':
        out.push(`<ul>${block.items.map((item) => `<li>${inlineHtml(item)}</li>`).join('')}</ul>`);
        break;
      case 'table': {
        const head = block.head.map((cell) => `<th scope="col">${escapeHtml(cell)}</th>`).join('');
        const rows = block.rows.map((row) => `<tr>${row.map((cell, i) => (i === 0 ? `<th scope="row">${escapeHtml(cell)}</th>` : `<td>${escapeHtml(cell)}</td>`)).join('')}</tr>`);
        out.push(`<table><caption>${escapeHtml(block.caption)}</caption><thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table>`);
        break;
      }
      case 'code':
        out.push(`<pre><code>${escapeHtml(block.text)}</code></pre>`);
        break;
    }
  }
  return out.join('\n');
}

function markdownText(value: string): string {
  return value.replace(/([\\`*_[\]<>|])/g, '\\$1');
}

/** A link for Markdown read outside the site: paths of this site become full addresses. */
function absolute(href: string, siteUrl: string): string {
  return href.startsWith('/') ? `${siteUrl}${href === '/' ? '/' : href}` : href;
}

function inlineMarkdown(parts: Inline[], siteUrl: string): string {
  return parts
    .map((part) => {
      if (typeof part === 'string') return markdownText(part);
      if ('code' in part) return `\`${part.code}\``;
      return `[${markdownText(part.text)}](${absolute(part.href, siteUrl)})`;
    })
    .join('');
}

/** The page as Markdown, for agents. */
export function docToMarkdown(doc: PageDoc, siteUrl: string): string {
  const out = [`# ${markdownText(doc.title)}`, inlineMarkdown(doc.lede, siteUrl)];
  for (const block of doc.blocks) {
    switch (block.kind) {
      case 'h2':
        out.push(`## ${markdownText(block.text)}`);
        break;
      case 'h3':
        out.push(`### ${markdownText(block.text)}`);
        break;
      case 'p':
        out.push(inlineMarkdown(block.parts, siteUrl));
        break;
      case 'list':
        out.push(block.items.map((item) => `- ${inlineMarkdown(item, siteUrl)}`).join('\n'));
        break;
      case 'table': {
        const row = (cells: string[]) => `| ${cells.map(markdownText).join(' | ')} |`;
        out.push([`${markdownText(block.caption)}:`, '', row(block.head), `|${block.head.map(() => ' --- |').join('')}`, ...block.rows.map(row)].join('\n'));
        break;
      }
      case 'code':
        out.push(['```', block.text, '```'].join('\n'));
        break;
    }
  }
  return `${out.join('\n\n')}\n`;
}

/** The readable text of a page, for checks on how much of it there is. */
export function docText(doc: PageDoc): string {
  const flat = (parts: Inline[]) => parts.map((part) => (typeof part === 'string' ? part : 'code' in part ? part.code : part.text)).join('');
  const blocks = doc.blocks.map((block) => {
    switch (block.kind) {
      case 'h2':
      case 'h3':
      case 'code':
        return block.text;
      case 'p':
        return flat(block.parts);
      case 'list':
        return block.items.map(flat).join(' ');
      case 'table':
        return [block.caption, ...block.head, ...block.rows.flat()].join(' ');
    }
  });
  return [doc.title, flat(doc.lede), ...blocks].join(' ');
}
