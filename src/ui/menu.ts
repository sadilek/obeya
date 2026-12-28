// A menu or list over the page, opened by a button: closing it on a press beside it, and keeping it
// on the screen beside its button.

import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLatest } from './latest';

/**
 * A list under a bar's button: while it is `on`, a press anywhere beside `box` (beside each of them,
 * for a menu in a portal apart from its button) closes it, and Esc does with `esc`.
 */
export function useMenuClose(on: boolean, box: RefObject<HTMLElement | null> | RefObject<HTMLElement | null>[], close: () => void, esc = false) {
  const latest = useLatest(close);
  useEffect(() => {
    if (!on) return;
    const boxes = Array.isArray(box) ? box : [box];
    const away = (e: PointerEvent) => boxes.some((b) => b.current?.contains(e.target as Node)) || latest.current();
    const key = (e: KeyboardEvent) => esc && e.key === 'Escape' && latest.current();
    addEventListener('pointerdown', away, true);
    addEventListener('keydown', key);
    return () => {
      removeEventListener('pointerdown', away, true);
      removeEventListener('keydown', key);
    };
  }, [on]);
}

/** Room kept between the menu and the edges of the screen. */
const EDGE = 8;

/** Puts the menu (fixed) below the button where it fits on the screen, else above it, else as low as fits, centred on the button. */
export function placeOnScreen(menu: HTMLElement, button: DOMRect) {
  const { width, height } = menu.getBoundingClientRect();
  const below = button.bottom + 6;
  const above = button.top - 6 - height;
  const top = below + height <= innerHeight - EDGE ? below : above >= EDGE ? above : Math.max(EDGE, innerHeight - EDGE - height);
  const left = Math.min(Math.max(EDGE, button.left + button.width / 2 - width / 2), innerWidth - EDGE - width);
  menu.style.top = `${top}px`;
  menu.style.left = `${Math.max(EDGE, left)}px`;
}

/**
 * Whether a menu `top` pixels down the screen stays there when it has come to hold `height` pixels,
 * scrolling within itself where it no longer fits: while more than half the screen is left for it.
 */
export const staysPut = (top: number, height: number, screen: number) => screen - EDGE - top >= Math.min(height, screen / 2);

/**
 * Keeps the fixed menu `menu` on the screen beside what `anchor` measures while `on`, as the page
 * scrolls and resizes and the menu grows. `still`: a menu whose list goes on loading while the owner
 * picks from it stays where it opened (`staysPut`), so nothing moves from under the pointer.
 */
export function usePlaced(on: boolean, menu: RefObject<HTMLElement | null>, anchor: () => DOMRect, still = false) {
  useLayoutEffect(() => {
    if (!on) return;
    const place = (e?: Event) => {
      const m = menu.current;
      // the menu's own list scrolls: it stays
      if (!m || (still && e?.target instanceof Node && m.contains(e.target))) return;
      if (still) m.style.maxHeight = '';
      placeOnScreen(m, anchor());
    };
    const grow = () => {
      const m = menu.current;
      const top = m?.getBoundingClientRect().top ?? 0;
      if (!m || !still || !staysPut(top, m.scrollHeight, innerHeight)) return place();
      m.style.maxHeight = `${innerHeight - EDGE - top}px`;
    };
    place();
    // what the menu holds can change while it is open (the field to pick a date and time, a list that loads)
    const grown = new ResizeObserver(grow);
    if (menu.current) grown.observe(menu.current);
    addEventListener('scroll', place, true);
    addEventListener('resize', place);
    return () => {
      grown.disconnect();
      removeEventListener('scroll', place, true);
      removeEventListener('resize', place);
    };
  }, [on]);
}

/** A picker's `menu`, in a portal apart from the button in `box` that opens it: kept beside that on the screen (`still`: as `usePlaced` has it), closed by a press beside both and by Esc. */
export function usePicker(still = false) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  usePlaced(open, menu, () => box.current!.getBoundingClientRect(), still);
  useMenuClose(open, [box, menu], () => setOpen(false), true);
  return { open, setOpen, box, menu };
}
