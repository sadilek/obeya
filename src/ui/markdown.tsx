// Inline markdown as plan docs use it: `code`, **bold**, *emphasis* and _emphasis_, ~~strike~~, [links](url),
// and bare web addresses, as agents write them in their messages; ![images](bild.png) where the
// document says where its images are served (`DocImages`), else their text.
// An asterisk opens emphasis only before a non-space and closes it only after one, so `5 * 3` and
// a list's `* ` stay as they are; neither may touch a word outside, so `a*b*c` stays too.

import { createContext, Fragment, memo, type ReactNode, useContext, useRef } from 'react';
import { CopyIcon } from './cardNumber';
import { useCopied } from './copy';
import { t } from './strings';
import { FENCE, HEADING, LIST_ITEM, RULE, TOKEN, withoutComments } from '../core/plain';

export { excerpt, plain } from '../core/plain';

/**
 * Where a document's images are served, by the address its markdown gives (`![…](bild.png)`); null
 * for one it does not serve. Without it an image shows as its text: a message or a plan doc loads
 * nothing from the web or the disk.
 */
export const DocImages = createContext<((src: string) => string | null) | null>(null);

/**
 * Transforms plain text slices inside inline markdown (outside code, images, links and web
 * addresses), e.g. to turn named cards into links after parsing.
 */
export const WordLinks = createContext<((text: string) => ReactNode) | null>(null);

/**
 * A bare address without what the sentence put after it: closing punctuation, and a parenthesis
 * that closes one opened before the address (Wikipedia's `…/Foo_(bar)` keeps its own).
 */
function bareUrl(s: string): string {
  for (;;) {
    const cut = s.replace(/[.,;:!?'*_\]]+$/, '');
    const unbalanced = cut.endsWith(')') && cut.split('(').length < cut.split(')').length;
    const next = unbalanced ? cut.slice(0, -1) : cut;
    if (next === s) return s;
    s = next;
  }
}

export function Inline({ md }: { md: string }) {
  return <>{render(md, false, useContext(DocImages), useContext(WordLinks))}</>;
}

/** `inLink`: the text of a link, where an address is only words, since a link holds no other; `image`: where images are served; `wordLinks`: transforms plain text outside code and links. */
function render(md: string, inLink = false, image: ((src: string) => string | null) | null = null, wordLinks: ((text: string) => ReactNode) | null = null): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  const push = (slice: string) => {
    if (!slice) return;
    out.push(!inLink && wordLinks ? <Fragment key={k++}>{wordLinks(slice)}</Fragment> : slice);
  };
  for (const m of md.matchAll(TOKEN)) {
    if (m.index > last) push(md.slice(last, m.index));
    const [, code, bold, strike, em, star, text, href, bare, alt, src] = m;
    let end = m.index + m[0].length;
    if (code !== undefined) out.push(<code key={k++}>{code}</code>);
    else if (bold !== undefined) out.push(<b key={k++}>{render(bold, inLink, image, wordLinks)}</b>);
    else if (strike !== undefined) out.push(<s key={k++}>{render(strike, inLink, image, wordLinks)}</s>);
    else if (em !== undefined || star !== undefined) out.push(<em key={k++}>{render(em ?? star!, inLink, image, wordLinks)}</em>);
    else if (src !== undefined) {
      const url = image?.(src);
      out.push(url ? <img key={k++} className="doc-img" src={url} alt={alt} title={alt || undefined} /> : <span key={k++}>{alt}</span>);
    } else if (bare !== undefined) {
      const url = bareUrl(bare);
      end = m.index + url.length;
      // shown without its scheme, which says nothing in a sentence
      out.push(inLink ? url : <a key={k++} className="link" href={url} target="_blank" rel="noreferrer">{url.replace(/^https?:\/\/(www\.)?/, '')}</a>);
    } else if (/^https?:/.test(href!) && !inLink) out.push(<a key={k++} className="link" href={href} target="_blank" rel="noreferrer">{render(text!, true, image, wordLinks)}</a>);
    else out.push(<span key={k++}>{render(text!, inLink, image, wordLinks)}</span>);
    last = end;
  }
  if (last < md.length) push(md.slice(last));
  return out;
}

/** Collects the plain text slices `Inline` passes to `WordLinks` (excluding code, images, web addresses and links). */
function inlineSlices(md: string, out: string[]) {
  let last = 0;
  for (const m of md.matchAll(TOKEN)) {
    if (m.index > last) out.push(md.slice(last, m.index));
    const [, code, bold, strike, em, star, text, href, bare, , src] = m;
    let end = m.index + m[0].length;
    if (code !== undefined || src !== undefined) {
      // code spans and images are never linked
    } else if (bold !== undefined) inlineSlices(bold, out);
    else if (strike !== undefined) inlineSlices(strike, out);
    else if (em !== undefined || star !== undefined) inlineSlices(em ?? star!, out);
    else if (bare !== undefined) end = m.index + bareUrl(bare).length;
    else if (!/^https?:/.test(href!)) inlineSlices(text!, out);
    last = end;
  }
  if (last < md.length) out.push(md.slice(last));
}

/** Every plain text slice of `Body` that `WordLinks` will see, in document order. */
export function linkableSlices(md: string): string[] {
  const out: string[] = [];
  const walkList = (l: List) => {
    for (const it of l.items) {
      inlineSlices(it.text, out);
      for (const c of it.children) walkList(c);
    }
  };
  const walk = (bs: Block[]) => {
    for (const b of bs) {
      if (b.t === 'p' || b.t === 'h') inlineSlices(b.text, out);
      else if (b.t === 'list') walkList(b.list);
      else if (b.t === 'table') {
        for (const c of b.head) inlineSlices(c, out);
        for (const r of b.rows) for (const c of r) inlineSlices(c, out);
      } else if (b.t === 'quote') walk(b.blocks);
    }
  };
  walk(blocks(md, { breaks: true }));
  return out;
}

// ------------------------------------------------------------------ whole documents

export type Block =
  | { t: 'h'; level: number; text: string }
  | { t: 'p'; text: string }
  | { t: 'code'; text: string }
  | { t: 'quote'; blocks: Block[] }
  | { t: 'hr' }
  | { t: 'blank' }
  | { t: 'table'; head: string[]; rows: string[][] }
  | { t: 'list'; list: List };
export type List = { ordered: boolean; items: ListItem[] };
type ListItem = { text: string; mark: '' | 'open' | 'done'; children: List[] };


/**
 * Splits a markdown document into blocks: headings, paragraphs, lists, tables, quotes, code. A quote
 * holds blocks of its own.
 * `breaks`: every line break ends a paragraph, which keeps the line's indentation, a line that is
 * not indented ends a list, and each blank line between blocks stays as one (`blank`), as in a chat
 * message; a document joins wrapped lines.
 */
export function blocks(md: string, { breaks = false } = {}): Block[] {
  const lines = withoutComments(md.replace(/\r\n/g, '\n')).split('\n');
  const out: Block[] = [];
  let i = 0;
  const startsBlock = (l: string) => !l.trim() || FENCE.test(l) || HEADING.test(l) || RULE.test(l) || /^\s*>/.test(l) || /^\s*\|/.test(l) || LIST_ITEM.test(l);
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      if (breaks && out.length && lines.slice(i + 1).some((l) => l.trim())) out.push({ t: 'blank' });
      i++;
    } else if (FENCE.test(line)) {
      const fence = FENCE.exec(line)![1]!;
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i]!.trim().startsWith(fence); i++) code.push(lines[i]!);
      i++;
      out.push({ t: 'code', text: code.join('\n') });
    } else if (HEADING.test(line)) {
      const m = HEADING.exec(line)!;
      out.push({ t: 'h', level: m[1]!.length, text: m[2]! });
      i++;
    } else if (RULE.test(line)) {
      out.push({ t: 'hr' });
      i++;
    } else if (/^\s*>/.test(line)) {
      // a document's quote runs on through lazily continued lines of a paragraph
      const quote: string[] = [];
      for (; i < lines.length; i++) {
        const l = lines[i]!;
        const prev = quote.at(-1);
        if (/^\s*>/.test(l)) quote.push(l.replace(/^\s*>\s?/, ''));
        else if (!breaks && prev?.trim() && !startsBlock(prev) && !startsBlock(l)) quote.push(l);
        else break;
      }
      out.push({ t: 'quote', blocks: blocks(quote.join('\n'), { breaks }) });
    } else if (/^\s*\|/.test(line)) {
      const rows: string[][] = [];
      for (; i < lines.length && /^\s*\|/.test(lines[i]!); i++) rows.push(cells(lines[i]!));
      const sep = rows[1] && rows[1].every((c) => /^:?-+:?$/.test(c));
      out.push(sep ? { t: 'table', head: rows[0]!, rows: rows.slice(2) } : { t: 'table', head: [], rows });
    } else if (LIST_ITEM.test(line)) {
      const start = i;
      // a list runs on through indented and lazily continued lines, and across a blank line before
      // another item or an indented line
      for (i++; i < lines.length; i++) {
        const l = lines[i]!;
        if (LIST_ITEM.test(l) || /^\s+\S/.test(l)) continue;
        if (!l.trim()) {
          const next = lines.slice(i + 1).find((x) => x.trim());
          if (next && (LIST_ITEM.test(next) || /^\s/.test(next))) continue;
          break;
        }
        if (!breaks && lines[i - 1]!.trim() && !startsBlock(l)) continue;
        break;
      }
      out.push({ t: 'list', list: parseList(lines.slice(start, i)) });
    } else {
      const para: string[] = [];
      for (; i < lines.length && (para.length === 0 || (!breaks && !startsBlock(lines[i]!))); i++) para.push(breaks ? lines[i]!.trimEnd() : lines[i]!.trim());
      out.push({ t: 'p', text: para.join(' ') });
    }
  }
  return out;
}

function cells(row: string): string[] {
  return row
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'));
}

/** Nests list items by their indentation; a line that is no item continues the one before it. */
function parseList(lines: string[]): List {
  const root: List = { ordered: false, items: [] };
  const stack: { indent: number; list: List }[] = [];
  for (const line of lines) {
    const m = LIST_ITEM.exec(line);
    if (!m) {
      const last = stack.at(-1)?.list.items.at(-1);
      if (last && line.trim()) last.text += ' ' + line.trim();
      continue;
    }
    const indent = m[1]!.replace(/\t/g, '    ').length;
    const item: ListItem = { text: m[4]!, mark: m[3] === undefined ? '' : m[3] === ' ' ? 'open' : 'done', children: [] };
    while (stack.length && stack.at(-1)!.indent > indent) stack.pop();
    let top = stack.at(-1);
    if (!top || top.indent < indent) {
      const parent = top?.list.items.at(-1);
      const list: List = { ordered: /\d/.test(m[2]!), items: [] };
      if (parent) parent.children.push(list);
      else Object.assign(root, { ordered: list.ordered });
      top = { indent, list: parent ? list : root };
      stack.push(top);
    }
    top.list.items.push(item);
  }
  return root;
}

/**
 * A list with its sub-lists, ordered or not, open and done items marked. `mark` picks the top-level
 * item to highlight, `markRef` receives its element.
 */
export function ListTree({ list, className, mark, markRef }: { list: List; className?: string; mark?: (text: string) => boolean; markRef?: (el: HTMLElement | null) => void }) {
  const tree = (l: List, top: boolean): ReactNode => {
    const Tag = l.ordered ? 'ol' : 'ul';
    return (
      <Tag className={className}>
        {l.items.map((it, j) => {
          const hit = top && mark?.(it.text);
          return (
            <li key={j} className={[it.mark, hit ? 'mark' : ''].filter(Boolean).join(' ') || undefined} ref={hit ? markRef : undefined}>
              <Inline md={it.text} />
              {it.children.map((c, k) => (
                <div key={k}>{tree(c, false)}</div>
              ))}
            </li>
          );
        })}
      </Tag>
    );
  };
  return tree(list, true);
}

/** A table, with its header row when it has one. */
export function Table({ head, rows }: { head: string[]; rows: string[][] }) {
  return (
    <table>
      {head.length > 0 && (
        <thead>
          <tr>
            {head.map((c, j) => (
              <th key={j}>
                <Inline md={c} />
              </th>
            ))}
          </tr>
        </thead>
      )}
      <tbody>
        {rows.map((r, j) => (
          <tr key={j}>
            {r.map((c, k) => (
              <td key={k}>
                <Inline md={c} />
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A markdown document, as plan docs are written. `mark` highlights the item that starts with it (`W3`). */
export function Doc({ md, mark, markRef }: { md: string; mark?: string; markRef?: (el: HTMLElement | null) => void }) {
  const marked = mark ? new RegExp(`^\\*\\*${mark.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`) : null;
  const nodes = (bs: Block[]): ReactNode[] =>
    bs.map((b, i) => {
      switch (b.t) {
        case 'h': {
          const H = `h${Math.min(b.level + 1, 6)}` as 'h2';
          return (
            <H key={i}>
              <Inline md={b.text} />
            </H>
          );
        }
        case 'p':
          return (
            <p key={i}>
              <Inline md={b.text} />
            </p>
          );
        case 'code':
          return <pre key={i}>{b.text}</pre>;
        case 'quote':
          return <blockquote key={i}>{nodes(b.blocks)}</blockquote>;
        case 'hr':
          return <hr key={i} />;
        case 'blank':
          return null;
        case 'table':
          return (
            <div key={i} className="table">
              <Table head={b.head} rows={b.rows} />
            </div>
          );
        case 'list':
          return (
            <div key={i}>
              <ListTree list={b.list} mark={marked ? (text) => marked.test(text) : undefined} markRef={markRef} />
            </div>
          );
      }
    });
  return <div className="doc">{nodes(blocks(md))}</div>;
}

/**
 * Where in a markdown source a place in its rendered text lies: `offset` into the `nth` (from 0)
 * of the rendered text pieces that read `text`, found as the `nth` time `text` stands in the
 * source. The source's end where it does not stand there as rendered (an empty piece, say).
 */
export function sourceAt(md: string, text: string, nth: number, offset: number): number {
  if (!text) return md.length;
  let at = -1;
  for (let i = 0; i <= nth; i++) {
    at = md.indexOf(text, at + 1);
    if (at < 0) return md.length;
  }
  return at + Math.min(offset, text.length);
}

/**
 * Text from a plan doc or an agent, as markdown: each line a paragraph, a blank line one empty line,
 * lists (list items as a checklist), tables, code, quotes, and headings as bold lines.
 */
// the same text draws the same, so a long conversation does not lay out every message anew for each line that comes in
export const Body = memo(function Body({ md }: { md: string }) {
  const nodes = (bs: Block[]): ReactNode[] =>
    bs.map((b, i) => {
      switch (b.t) {
        case 'p':
          return (
            <p key={i} className="p-lead">
              <Inline md={b.text} />
            </p>
          );
        case 'h':
          return (
            <p key={i} className="p-lead">
              <b>
                <Inline md={b.text} />
              </b>
            </p>
          );
        case 'list':
          return <ListTree key={i} list={b.list} className="p-list" />;
        case 'table':
          return (
            <div key={i} className="p-table">
              <Table head={b.head} rows={b.rows} />
            </div>
          );
        case 'code':
          return <Code key={i} text={b.text} />;
        case 'quote':
          return (
            <blockquote key={i} className="p-quote">
              {nodes(b.blocks)}
            </blockquote>
          );
        case 'hr':
          return <hr key={i} className="p-hr" />;
        case 'blank':
          return (
            <p key={i} className="p-lead p-blank" aria-hidden="true">
              {'\u00a0'}
            </p>
          );
      }
    });
  return <>{nodes(blocks(md, { breaks: true }))}</>;
});

/**
 * A code block, with a button in its corner that puts its text on the clipboard as it is (a command,
 * a message the owner is to send on) and says so for a moment; where the page may not write the
 * clipboard, it selects the text instead. At the desk the button shows while the pointer is on the
 * block, on a touch screen always.
 */
function Code({ text }: { text: string }) {
  const pre = useRef<HTMLPreElement>(null);
  const [done, copy] = useCopied(2000, 4000);
  const label = done === 'copied' ? t.copied : done === 'selected' ? t.talk.selected : t.talk.copy;
  return (
    <div className="p-code-box">
      <pre ref={pre} className="p-code">
        {text}
      </pre>
      <button
        className={['p-copy', done].filter(Boolean).join(' ')}
        title={t.talk.copy}
        aria-label={label}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void copy(text, pre.current!)}
      >
        {done ? (
          <span>{label}</span>
        ) : (
          <CopyIcon />
        )}
      </button>
    </div>
  );
}
