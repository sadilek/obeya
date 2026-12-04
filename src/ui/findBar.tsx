// The find bar of the app (find.ts): Cmd+F on a Mac, Ctrl+F elsewhere, or Find… in the Mac's Edit
// menu, opens it at the bottom right; it marks every match the owner can see, steps through
// them with Enter and Shift+Enter (Cmd/Ctrl+G, F3) and follows the page as it changes. On a Mac, Cmd+E
// (Use Selection for Find) searches for the text marked, as Mac apps do. A browser keeps its own find:
// the page brings this one only into the app's window.

import { useEffect, useRef, useState } from 'react';
import { findOnPage, type Match, paint, reveal } from './find';
import { t } from './strings';

type What = 'open' | 'next' | 'previous' | 'close' | 'selection';

declare global {
  interface Window {
    /** Called by the app's Edit menu: Find…, Find Next, Find Previous, Use Selection for Find. */
    obeyaFind?: (what: What) => void;
  }
}

/** The find bar's, once it is on the page. */
let control: ((what: What) => void) | null = null;

/** In the app: the keys of the find bar, heard before the page's own (which would close a card on
 *  Escape or talk on Space), and the Edit menu's items. Keys typed into the bar stay the bar's. */
export function listenForFind() {
  if (!window.obeyaApp) return;
  const mac = window.obeyaApp.platform === 'macos';
  addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const key = e.key.toLowerCase();
      const inBar = e.target instanceof Element && !!e.target.closest('#find');
      let what: What | null = null;
      if (mod && !e.altKey && !e.shiftKey && key === 'f') what = 'open';
      // with nothing marked, Cmd+E does nothing, as on a Mac
      else if (mac && mod && !e.altKey && !e.shiftKey && key === 'e' && selected()) what = 'selection';
      else if ((mod && !e.altKey && key === 'g') || e.key === 'F3') what = e.shiftKey ? 'previous' : 'next';
      else if (inBar && e.key === 'Enter' && !e.isComposing) what = e.shiftKey ? 'previous' : 'next';
      else if (inBar && e.key === 'Escape' && !e.isComposing) what = 'close';
      if (what && control) {
        e.preventDefault();
        control(what);
      }
      if ((what && control) || inBar) e.stopImmediatePropagation();
    },
    true,
  );
  window.obeyaFind = (what) => control?.(what);
}

/** The text marked on the page or in a text field, its white space as one space; empty for none. */
function selected(): string {
  const el = document.activeElement;
  let text = '';
  if (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && /^(text|search|url|email|tel)$/.test(el.type))) {
    const { selectionStart: from, selectionEnd: to } = el;
    if (from !== null && to !== null) text = el.value.slice(from, to);
  } else text = getSelection()?.toString() ?? '';
  return text.replace(/\s+/g, ' ').trim();
}

/** The first match at or after `from` in the document, else the first. */
function atOrAfter(matches: Match[], from: Range): number {
  try {
    const i = matches.findIndex((m) => m.range.compareBoundaryPoints(Range.START_TO_START, from) >= 0);
    return i < 0 ? 0 : i;
  } catch {
    return 0;
  }
}

export function FindBar() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState({ n: 0, i: -1 });
  const bar = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const marks = useRef<HTMLCanvasElement>(null);
  // `picked`: the owner brought the current match into view (typing, stepping), and it stays current while the page changes
  const now = useRef({ open: false, query: '', matches: [] as Match[], i: -1, picked: false, before: null as Element | null });

  /** Looks again for the query. After typing (`show`, which brings the match into view): the match at
   *  or after the one shown before. After the page changed: the one the owner went to while it is
   *  still there. Else the first in view. */
  const search = (show: boolean, from?: Range) => {
    const s = now.current;
    const matches = s.query.trim() ? findOnPage(s.query, bar.current) : [];
    const was = from ?? s.matches[s.i]?.range;
    const same = was && !show && s.picked ? matches.findIndex((m) => m.range.startContainer === was.startContainer && m.range.startOffset === was.startOffset) : -1;
    const i = !matches.length ? -1 : was && show ? atOrAfter(matches, was) : same >= 0 ? same : Math.max(matches.findIndex((m) => m.inView), 0);
    s.matches = matches;
    s.i = i;
    s.picked = show || same >= 0;
    setFound({ n: matches.length, i });
    if (show && matches[i]) reveal(matches[i].range, bar.current);
  };

  const step = (by: number) => {
    const s = now.current;
    const n = s.matches.length;
    if (!n) return;
    s.i = (s.i + by + n) % n;
    s.picked = true;
    setFound({ n, i: s.i });
    reveal(s.matches[s.i]!.range, bar.current);
  };

  const close = () => {
    const s = now.current;
    s.open = false;
    s.matches = [];
    s.i = -1;
    setOpen(false);
    // back where the owner was before searching
    if (s.before?.isConnected && s.before instanceof HTMLElement) s.before.focus({ preventScroll: true });
    s.before = null;
  };

  useEffect(() => {
    control = (what) => {
      const s = now.current;
      if (what === 'close') return close();
      // the marked text becomes the query, and the match it is the current one, so Cmd+G goes on from
      // there; the focus stays where it is
      const text = what === 'selection' ? selected() : '';
      if (what === 'selection' && !text) return;
      if (!s.open) {
        const active = document.activeElement;
        s.before = active && active !== document.body ? active : null;
        s.open = true;
        setOpen(true);
        if (what !== 'selection') search(false);
      }
      if (what === 'selection') {
        s.query = text;
        setQuery(text);
        const mark = getSelection();
        const inField = document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement;
        search(true, !inField && mark?.rangeCount ? mark.getRangeAt(0) : undefined);
      } else if (what === 'open') {
        requestAnimationFrame(() => {
          field.current?.focus();
          field.current?.select();
        });
      } else step(what === 'next' ? 1 : -1);
    };
    return () => {
      control = null;
    };
  });

  // the page changes as the owner reads (a card opens, a message comes in, the canvas moves): the matches follow,
  // and their marks with every frame, wherever the page scrolls or the canvas moves them
  useEffect(() => {
    if (!open) return;
    let pending = 0;
    const again = () => {
      if (!pending) pending = window.setTimeout(() => ((pending = 0), search(false)), 200);
    };
    const watch = new MutationObserver((records) => {
      if (records.some((r) => !bar.current?.contains(r.target))) again();
    });
    watch.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'open'] });
    // what moves by a transition (a card opening over the canvas) changes nothing in the page's tree
    const moved = (e: Event) => e.target instanceof Element && !bar.current?.contains(e.target) && again();
    addEventListener('resize', again);
    addEventListener('transitionend', moved, true);
    addEventListener('animationend', moved, true);
    let frame = 0;
    const draw = () => {
      const canvas = marks.current;
      if (canvas) {
        const css = getComputedStyle(canvas);
        paint(canvas, now.current.matches, now.current.i, { all: css.getPropertyValue('--all'), current: css.getPropertyValue('--current') });
      }
      frame = requestAnimationFrame(draw);
    };
    draw();
    return () => {
      watch.disconnect();
      removeEventListener('resize', again);
      removeEventListener('transitionend', moved, true);
      removeEventListener('animationend', moved, true);
      clearTimeout(pending);
      cancelAnimationFrame(frame);
    };
  }, [open]);

  if (!open) return null;
  const typed = !!query.trim();
  return (
    <>
      <canvas id="find-marks" ref={marks} aria-hidden="true" />
      <div id="find" ref={bar} role="search">
        <input
          ref={field}
          value={query}
          placeholder={t.find.field}
          aria-label={t.find.field}
          spellCheck={false}
          onChange={(e) => {
            setQuery(e.target.value);
            now.current.query = e.target.value;
            search(true);
          }}
        />
        {typed && <span className={found.n ? 'count' : 'count none'}>{found.n ? t.find.count(found.i + 1, found.n) : t.find.none}</span>}
        <button title={t.find.previous} aria-label={t.find.previous} disabled={!found.n} onClick={() => step(-1)}>
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path d="M3 8.5 7 4.5l4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button title={t.find.next} aria-label={t.find.next} disabled={!found.n} onClick={() => step(1)}>
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path d="M3 5.5 7 9.5l4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button className="x" title={t.find.close} aria-label={t.find.close} onClick={close}>
          ×
        </button>
      </div>
    </>
  );
}
