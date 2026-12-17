// The top bar's buttons always fit into it, however wide the window, the sheet beside it, the canvas's
// name and branch, and whichever buttons are showing. The bar gives up what it can spare in steps until
// its contents fit (styles.css says what each step hides), measured rather than guessed from the bar's
// width: the same width holds a short branch or a long one, one machine's clones or three. The phone's
// bar fits the same way, in fewer steps: only its usage limits give up room (PHONE_STEPS).

import { type RefObject, useLayoutEffect } from 'react';

export const STEPS = 7;

/** The phone's bar: the usage limits without the plans' names, then a column per plan. */
export const PHONE_STEPS = 2;

/** The first step at which the contents fit, the last when none does. */
export function firstFit(fits: (step: number) => boolean, steps = STEPS): number {
  for (let s = 0; s < steps; s++) if (fits(s)) return s;
  return steps;
}

/** As an attribute the stylesheet can test for each step reached: "1 2" at step 2. */
export const stepsUpTo = (step: number) => Array.from({ length: step }, (_, i) => i + 1).join(' ');

/** Sets the bar's step: its right end (`end`, pushed out once the bar overflows) within its padding. */
export function fitBar(bar: HTMLElement, end = ':scope > .right', steps = STEPS) {
  const last = bar.querySelector<HTMLElement>(end);
  if (!last) return void delete bar.dataset.fit;
  const step = firstFit((s) => {
    bar.dataset.fit = stepsUpTo(s);
    const room = bar.getBoundingClientRect().right - parseFloat(getComputedStyle(bar).paddingRight);
    return last.getBoundingClientRect().right <= room + 0.5;
  }, steps);
  bar.dataset.fit = stepsUpTo(step);
}

/**
 * Fits the bar whenever it changes width (the window, a sheet opening or dragged wider) or its
 * contents change (a button appears, a count or the branch changes, the fonts arrive). Both
 * observers call back before the next paint, so a step never shows half-done.
 */
export function useBarFit(ref: RefObject<HTMLElement | null>, end?: string, steps?: number) {
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar) return;
    const fit = () => fitBar(bar, end, steps);
    fit();
    const size = new ResizeObserver(fit);
    size.observe(bar);
    const content = new MutationObserver(fit);
    content.observe(bar, { childList: true, subtree: true, characterData: true });
    void document.fonts?.ready.then(fit);
    return () => {
      size.disconnect();
      content.disconnect();
    };
  }, []);
}
