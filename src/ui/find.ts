// Find on the page, in the app: its webview (WebKit on macOS and Linux) has no find bar of its own, so
// the page brings one (findBar.tsx). This is what it looks through: the text the owner sees, as the
// browser's find does, and the marks over the matches, painted on a layer of their own so the page
// itself stays untouched. Not with the CSS Custom Highlight API: WebKit paints none on text that cannot
// be selected (the canvas's cards, `user-select: none`), nor anew on a layer of its own (a card that
// fades), so most matches on the canvas stayed unmarked in the app though not in Chrome (2026-12-04).

/** A run of text, and the block it stands in: runs of one block read on as one text, so a word split
 *  by markup (a bold part, a link) is still found, while no match reaches from one block into the next. */
export type Run = { text: string; block: unknown };

/** Where a match starts and ends: the run, and the offset in it (the end's exclusive). */
export type Span = { from: [number, number]; to: [number, number] };

/** Between the runs of different blocks: a character no query holds, so no match spans it. */
const BETWEEN = '\u0000';

/** Where `query` occurs in `runs`, ignoring case, any run of white space in it matching any other. */
export function spans(runs: Run[], query: string): Span[] {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const pattern = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'giu');
  const starts: number[] = [];
  let text = '';
  runs.forEach((r, i) => {
    if (i && r.block !== runs[i - 1]!.block) text += BETWEEN;
    starts.push(text.length);
    text += r.text;
  });
  /** The run holding the character at `at` (or, for an end, the one before it). */
  const at = (i: number, end: boolean): [number, number] => {
    let lo = 0;
    let hi = runs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (end ? starts[mid]! < i : starts[mid]! <= i) lo = mid;
      else hi = mid - 1;
    }
    return [lo, i - starts[lo]!];
  };
  const found: Span[] = [];
  for (const m of text.matchAll(pattern)) {
    if (!m[0]) continue;
    found.push({ from: at(m.index, false), to: at(m.index + m[0].length, true) });
  }
  return found;
}

/** What has no text the owner reads as such (an SVG's `title` is its tooltip). */
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'IFRAME', 'title', 'desc']);

/** A match on the page: its text, the elements around it that clip it (the panes it scrolls in), and
 *  whether it shows right now, without scrolling. */
export type Match = { range: Range; clips: Element[]; inView: boolean };

/** At most this many matches are looked at: enough for any word the owner looks for. */
const MOST = 1000;

/** The matches of `query` on the page, in the order of the document, leaving out what lies in `except`
 *  (the find bar) and what the owner cannot see: hidden, clipped away or covered (a card open over the
 *  canvas covers the canvas). What a pane can scroll to counts, as in the browser. */
export function findOnPage(query: string, except: Element | null): Match[] {
  const shown = new Map<Element, boolean>();
  const blocks = new Map<Element, Element>();
  const style = new Map<Element, CSSStyleDeclaration>();
  const css = (e: Element) => style.get(e) ?? (style.set(e, getComputedStyle(e)), style.get(e)!);
  const visible = (e: Element): boolean => {
    let v = shown.get(e);
    if (v === undefined) {
      v = e.checkVisibility ? e.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : e.getClientRects().length > 0;
      shown.set(e, v);
    }
    return v;
  };
  const blockOf = (e: Element): Element => {
    let b = blocks.get(e);
    if (!b) {
      const d = css(e).display;
      b = d === 'inline' || d === 'contents' ? (e.parentElement ? blockOf(e.parentElement) : e) : e;
      blocks.set(e, b);
    }
    return b;
  };
  const nodes: Text[] = [];
  const runs: Run[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => {
      if (n.nodeType === Node.ELEMENT_NODE) return SKIP.has((n as Element).tagName) || n === except ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      const parent = n.parentElement;
      return parent && n.nodeValue?.trim() && visible(parent) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    nodes.push(n as Text);
    runs.push({ text: n.nodeValue!, block: blockOf(n.parentElement!) });
  }
  const found: Match[] = [];
  for (const s of spans(runs, query).slice(0, MOST)) {
    const range = document.createRange();
    range.setStart(nodes[s.from[0]]!, s.from[1]);
    range.setEnd(nodes[s.to[0]]!, s.to[1]);
    const match = sees(range, css, except);
    if (match) found.push(match);
  }
  return found;
}

type Box = { l: number; t: number; r: number; b: number };
const cut = (a: Box, b: Box): Box | null => {
  const c = { l: Math.max(a.l, b.l), t: Math.max(a.t, b.t), r: Math.min(a.r, b.r), b: Math.min(a.b, b.b) };
  return c.r > c.l && c.b > c.t ? c : null;
};
const boxOf = (r: DOMRect): Box => ({ l: r.left, t: r.top, r: r.right, b: r.bottom });
/** Whether the element cuts off what overflows it: overflow applies to neither an inline box nor an
 *  element without a box of its own. */
const clips = (s: CSSStyleDeclaration) => (s.overflowX !== 'visible' || s.overflowY !== 'visible') && s.display !== 'inline' && s.display !== 'contents';
const scrolls = (e: Element, s: CSSStyleDeclaration) =>
  (/auto|scroll/.test(s.overflowY) && e.scrollHeight > e.clientHeight) || (/auto|scroll/.test(s.overflowX) && e.scrollWidth > e.clientWidth);

/** The match, if the owner sees it now or once a pane scrolls to it; none when hidden, clipped away or
 *  covered. What clips it starts at the element holding its text: a title cut off after two lines
 *  (`line-clamp`) clips its own text, whose rest lies below it, out of sight. Probed on its letters
 *  where they show, or for one scrolled away, where its pane shows. */
function sees(range: Range, css: (e: Element) => CSSStyleDeclaration, except: Element | null): Match | null {
  const el = range.startContainer.parentElement;
  const rects = textRects(range);
  const r = around(rects);
  if (!el || !r || (r.r <= r.l && r.b <= r.t)) return null;
  let box: Box | null = r;
  const own = holder(el, css);
  let target = own;
  let now = true;
  const clipping: Element[] = [];
  for (let a: Element | null = el; a && a !== document.documentElement; a = a.parentElement) {
    const s = css(a);
    const fixed = s.position === 'fixed';
    if (!clips(s)) {
      if (fixed) break;
      continue;
    }
    clipping.push(a);
    const pane = boxOf(a.getBoundingClientRect());
    const inside = cut(box, pane);
    if (inside) box = inside;
    else if (scrolls(a, s)) {
      // scrolled away in this pane: the pane is what has to show
      box = pane;
      target = a;
      now = false;
    } else return null;
    // what clips around a fixed element clips nothing in it
    if (fixed) break;
  }
  box = cut(box, { l: 0, t: 0, r: innerWidth, b: innerHeight });
  if (!box) return null;
  // on the letters of a line that shows, not the middle of the box around them, which for a match over
  // two lines can lie beside the element holding it
  const probe = now ? rects.map((t) => cut(boxOf(t), box!)).find((b) => b) : box;
  if (!probe) return null;
  const hit = document.elementsFromPoint((probe.l + probe.r) / 2, (probe.t + probe.b) / 2).find((h) => !except?.contains(h));
  if (!hit) return null;
  if (target.contains(hit)) return { range, clips: clipping, inView: now };
  // text the pointer passes through (a group's name on the canvas) is never hit itself, only what lies
  // under it: it shows unless something else is hit there, which covers it
  if (target === own && css(own).pointerEvents === 'none' && hit.contains(own)) return { range, clips: clipping, inView: now };
  return null;
}

/** The element whose box holds the text of `el`: itself, or for one without a box of its own, the
 *  nearest around it that has one. */
function holder(el: Element, css: (e: Element) => CSSStyleDeclaration): Element {
  let e = el;
  while (css(e).display === 'contents' && e.parentElement) e = e.parentElement;
  return e;
}

/** Scrolls the panes around the match so it shows, in the middle of each that has it out of sight or
 *  under `cover` (the find bar), starting with the element holding its text. Panes that only clip
 *  (the canvas) are left as they are. */
export function reveal(range: Range, cover: Element | null) {
  const el = range.startContainer.parentElement;
  for (let a: Element | null = el; a && a !== document.documentElement; a = a.parentElement) {
    const s = getComputedStyle(a);
    if (!scrolls(a, s)) continue;
    const r = around(textRects(range));
    if (!r) return;
    const pane = a.getBoundingClientRect();
    const covered = cover && cut(r, boxOf(cover.getBoundingClientRect()));
    if (/auto|scroll/.test(s.overflowY) && (covered || r.t < pane.top || r.b > pane.bottom)) {
      a.scrollTop += (r.t + r.b) / 2 - (pane.top + pane.bottom) / 2;
    }
    if (/auto|scroll/.test(s.overflowX) && (r.l < pane.left || r.r > pane.right)) {
      a.scrollLeft += (r.l + r.r) / 2 - (pane.left + pane.right) / 2;
    }
  }
}

/** Paints the marks over the matches where they show now, each cut to the panes that clip it, the
 *  current one in a colour of its own; `canvas` covers the window. */
export function paint(canvas: HTMLCanvasElement, matches: Match[], current: number, colours: { all: string; current: string }) {
  const dpr = devicePixelRatio || 1;
  const w = Math.round(innerWidth * dpr);
  const h = Math.round(innerHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, innerWidth, innerHeight);
  const view: Box = { l: 0, t: 0, r: innerWidth, b: innerHeight };
  matches.forEach((m, i) => {
    let clip: Box | null = view;
    for (const c of m.clips) {
      clip = cut(clip, boxOf(c.getBoundingClientRect()));
      if (!clip) return;
    }
    ctx.fillStyle = i === current ? colours.current : colours.all;
    for (const r of textRects(m.range)) {
      // a line's box a little wider and taller than its letters, as a highlighter draws
      const b = cut({ l: r.left - 1, t: r.top - 1, r: r.right + 1, b: r.bottom + 1 }, clip);
      if (!b) continue;
      ctx.beginPath();
      ctx.roundRect(b.l, b.t, b.r - b.l, b.b - b.t, 2);
      ctx.fill();
    }
  });
}

/** The boxes of the match's letters, line by line: those of a range over several text nodes would
 *  also hold the boxes of the elements between them (a bold word), which would mark it twice. */
export function textRects(range: Range): DOMRect[] {
  if (range.startContainer === range.endContainer) return partRects(range.startContainer as Text, range.startOffset, range.endOffset);
  const rects: DOMRect[] = [];
  const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!range.intersectsNode(n)) continue;
    rects.push(...partRects(n as Text, n === range.startContainer ? range.startOffset : 0, n === range.endContainer ? range.endOffset : n.nodeValue!.length));
  }
  return rects;
}

/** The boxes of letters `from` to `to` of a text node. In an SVG text (a group's name on the canvas) by
 *  the letters' own extents: WebKit puts a range's boxes there far off the letters (2026-12-04). */
function partRects(node: Text, from: number, to: number): DOMRect[] {
  const el = node.parentElement;
  if (typeof SVGTextContentElement !== 'undefined' && el instanceof SVGTextContentElement) {
    let before = 0;
    for (let s = node.previousSibling; s; s = s.previousSibling) if (s.nodeType === Node.TEXT_NODE) before += s.nodeValue!.length;
    const m = el.getScreenCTM();
    if (!m || to <= from) return [];
    try {
      const a = el.getExtentOfChar(before + from);
      const b = el.getExtentOfChar(before + to - 1);
      const p = new DOMPoint(Math.min(a.x, b.x), Math.min(a.y, b.y)).matrixTransform(m);
      const q = new DOMPoint(Math.max(a.x + a.width, b.x + b.width), Math.max(a.y + a.height, b.y + b.height)).matrixTransform(m);
      return [new DOMRect(Math.min(p.x, q.x), Math.min(p.y, q.y), Math.abs(q.x - p.x), Math.abs(q.y - p.y))];
    } catch {
      return [];
    }
  }
  const part = document.createRange();
  part.setStart(node, from);
  part.setEnd(node, to);
  return [...part.getClientRects()];
}

/** The box around boxes; none for none. */
function around(rects: DOMRect[]): Box | null {
  if (!rects.length) return null;
  return {
    l: Math.min(...rects.map((r) => r.left)),
    t: Math.min(...rects.map((r) => r.top)),
    r: Math.max(...rects.map((r) => r.right)),
    b: Math.max(...rects.map((r) => r.bottom)),
  };
}
