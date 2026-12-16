// Markdown as plain text, for places that clamp, truncate or search a text: shared by the canvas and
// the server, which searches the archive as the canvas shows it.

export const TOKEN = /`([^`]+)`|\*\*(.+?)\*\*(?!\*)|~~(.+?)~~|(?<![\w])_(.+?)_(?![\w])|(?<![\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])|\[([^\]]+)\]\(([^)\s]+)\)|(?<![\w/])(https?:\/\/[^\s<>`"]+)|!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;

export const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/;
/** What opens a code block; ```` ```one line``` ```` is code within a line. */
export const FENCE = /^\s*(```(?!`*[^`\n]+`)|~~~)/;
export const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
export const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;

const CODE_SPAN = /(`+)(?!`)[^\n]*?[^`\n]\1(?!`)/g;
const COMMENT = /(`+)(?!`)[^\n]*?[^`\n]\1(?!`)|<!--[\s\S]*?-->/g;
/** One never closed runs to the end where it starts a line of its own, as a forge's page hides it. */
const COMMENT_OR_OPEN = /(`+)(?!`)[^\n]*?[^`\n]\1(?!`)|<!--[\s\S]*?-->|^ {0,3}<!--[\s\S]*/gm;

/**
 * Markdown without its HTML comments; code, in blocks and in lines, keeps its own. `unclosed`: one
 * that is never closed goes too, with all after it. `text` and `fence` change what is outside code
 * blocks and the line that opens one.
 */
export function withoutComments(md: string, { unclosed = false, text: outside, fence: head }: { unclosed?: boolean; text?: (t: string) => string; fence?: (line: string) => string } = {}): string {
  if (!md.includes('<!--') && !outside && !head) return md;
  const out: string[] = [];
  let fence: string | undefined;
  let text: string[] = [];
  let comment = false;
  const flush = () => {
    if (text.length) {
      const t = text.join('\n').replace(unclosed ? COMMENT_OR_OPEN : COMMENT, (m) => (m.startsWith('`') ? m : ''));
      out.push(outside ? outside(t) : t);
    }
    text = [];
  };
  const opens = (line: string) => line.lastIndexOf('<!--') > line.lastIndexOf('-->');
  const lines = md.split('\n');
  // a comment never closed hides nothing unless `unclosed`: the code after it is code
  const lastEnd = unclosed ? lines.length : lines.findLastIndex((l) => l.includes('-->'));
  lines.forEach((line, n) => {
    if (comment) {
      // an open comment runs on over whatever looks like code in it
      text.push(line);
      if (line.includes('-->')) comment = opens(line) && n < lastEnd;
      return;
    }
    const open = FENCE.exec(line)?.[1];
    if (fence) {
      out.push(line);
      if (line.trim().startsWith(fence)) fence = undefined;
    } else if (open) {
      flush();
      fence = open;
      out.push(head ? head(line) : line);
    } else {
      text.push(line);
      comment = opens(line.replace(CODE_SPAN, '')) && n < lastEnd;
    }
  });
  flush();
  return out.join('\n');
}

/**
 * Plain text for places that clamp or truncate: without the marks of inline markdown nor those of
 * blocks (code fences, headings, list and quote marks, rules, a table's pipes). What a code block
 * holds stays as it is.
 */
export function plain(md: string): string {
  const out: string[] = [];
  let text: string[] = [];
  let fence: string | undefined;
  const flush = () => {
    if (text.length) out.push(inlinePlain(text.join('\n')));
    text = [];
  };
  for (const line of md.split('\n')) {
    const open = FENCE.exec(line)?.[1];
    if (fence) {
      if (line.trim().startsWith(fence)) fence = undefined;
      else out.push(line);
    } else if (open) {
      flush();
      fence = open;
    } else if (!RULE.test(line) && !/^\s*\|[\s|:-]+$/.test(line)) text.push(blockPlain(line));
  }
  flush();
  return out.join('\n');
}

/**
 * A text on one line, for a card's excerpt: plain, its lines joined by a space after a sentence
 * that ends, else by a dot between them, as a heading or a list item does not end in one.
 */
export function excerpt(md: string): string {
  return plain(md)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .reduce((out, l) => (out ? `${out}${/[.!?:;…,]$/.test(out) ? ' ' : ' · '}${l}` : l), '');
}

/** A line of text without the marks that make it a heading, a quote, a list item or a table row. */
function blockPlain(line: string): string {
  const quoted = line.replace(/^(\s*>)+\s?/, '');
  const heading = HEADING.exec(quoted);
  if (heading) return heading[2]!;
  const item = LIST_ITEM.exec(quoted);
  if (item) return item[4]!;
  if (/^\s*\|/.test(quoted)) return quoted.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()).join(' · ');
  return quoted;
}

function inlinePlain(md: string): string {
  return md.replace(TOKEN, (_, code, bold, strike, em, star, text, _href, bare, alt) => code ?? bare ?? inlinePlain(bold ?? strike ?? em ?? star ?? text ?? alt ?? ''));
}

/** The first line of a text with words, without Markdown: an agent's reply or handover as its card's status line. */
export function gist(md: string): string {
  return plain(md).split('\n').map((l) => l.trim()).find(Boolean) ?? '';
}
