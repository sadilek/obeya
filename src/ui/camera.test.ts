import { expect, test } from 'bun:test';
import { besideSheet, type Cam, MAX_ZOOM, MIN_ZOOM, NO_SIDES, toWorld, wheelZoom, CHASE_MS, chaseStep, DROP_ROOM, dragLimit, EDGE_ZONE, edgeScroll, KEEP, keepInView, panWithin, placeIn, settleView, shows } from './camera';

const view = { left: 0, top: 70, right: 1000, bottom: 800 };
const cam: Cam = { x: 0, y: 0, s: 1 };
// the world shown is x 0..1000, y 70..800; the content reaches beyond it on every side
const wide = { x: -2000, y: -2000, w: 5000, h: 5000 };

test('a card dragged to an edge scrolls the view that way, faster the nearer the edge', () => {
  const from = { x: 500, y: 400 };
  expect(edgeScroll(cam, { x: 999, y: 400 }, from, view, wide, 100).x).toBeLessThan(0);
  expect(edgeScroll(cam, { x: 1, y: 400 }, from, view, wide, 100).x).toBeGreaterThan(0);
  expect(edgeScroll(cam, { x: 500, y: 71 }, from, view, wide, 100).y).toBeGreaterThan(0);
  expect(edgeScroll(cam, { x: 500, y: 799 }, from, view, wide, 100).y).toBeLessThan(0);
  const deep = edgeScroll(cam, { x: 1000, y: 400 }, from, view, wide, 100).x;
  const shallow = edgeScroll(cam, { x: 1000 - EDGE_ZONE / 2, y: 400 }, from, view, wide, 100).x;
  expect(deep).toBeLessThan(shallow);
  expect(shallow).toBeLessThan(0);
  // away from the edges nothing moves
  expect(edgeScroll(cam, { x: 1000 - EDGE_ZONE - 1, y: 400 }, from, view, wide, 100)).toEqual(cam);
});

test('only towards an edge the pointer moved to: a card picked up at an edge does not run off', () => {
  expect(edgeScroll(cam, { x: 990, y: 400 }, { x: 995, y: 400 }, view, wide, 100)).toEqual(cam);
  expect(edgeScroll(cam, { x: 990, y: 400 }, { x: 990, y: 400 }, view, wide, 100)).toEqual(cam);
});

test('the view scrolls no further than the content plus room for the card', () => {
  const content = { x: 0, y: 0, w: 1500, h: 600 };
  const limit = dragLimit(content, { w: 300, h: 136 });
  expect(limit).toEqual({ x: -300 - DROP_ROOM, y: -136 - DROP_ROOM, w: 1500 + 600 + 2 * DROP_ROOM, h: 600 + 272 + 2 * DROP_ROOM });
  let c = cam;
  for (let i = 0; i < 100; i++) c = edgeScroll(c, { x: 1000, y: 400 }, { x: 500, y: 400 }, view, limit, 16);
  // the right edge of the view stops at the content's right edge plus the card and its room
  expect((view.right - c.x) / c.s).toBeCloseTo(1500 + 300 + DROP_ROOM);
  for (let i = 0; i < 300; i++) c = edgeScroll(c, { x: 0, y: 400 }, { x: 500, y: 400 }, view, limit, 16);
  expect((view.left - c.x) / c.s).toBeCloseTo(-300 - DROP_ROOM);
  for (let i = 0; i < 100; i++) c = edgeScroll(c, { x: 500, y: 70 }, { x: 500, y: 400 }, view, limit, 16);
  expect((view.top - c.y) / c.s).toBeCloseTo(-136 - DROP_ROOM);
});

test('a limit counts in world units at any zoom', () => {
  const half = { x: 0, y: 0, s: 0.5 };
  const limit = { x: 0, y: 0, w: 2400, h: 1000 };
  let c = half;
  for (let i = 0; i < 100; i++) c = edgeScroll(c, { x: 1000, y: 400 }, { x: 500, y: 400 }, view, limit, 16);
  expect((view.right - c.x) / c.s).toBeCloseTo(2400);
});

test('a view already beyond the limit stays put rather than jump back', () => {
  const far: Cam = { x: -5000, y: 0, s: 1 };
  const limit = { x: 0, y: 0, w: 1200, h: 1000 };
  expect(edgeScroll(far, { x: 1000, y: 400 }, { x: 500, y: 400 }, view, limit, 16)).toEqual(far);
  // towards the content it scrolls as usual
  expect(edgeScroll(far, { x: 0, y: 400 }, { x: 500, y: 400 }, view, limit, 16).x).toBeGreaterThan(far.x);
});

// two cards far apart: x 0..300 and x 3000..3300, both at y 100..236
const cards = [
  { x: 0, y: 100, w: 300, h: 136 },
  { x: 3000, y: 100, w: 300, h: 136 },
];

test('a view that shows some content stays where it is', () => {
  expect(keepInView(cam, cards, view)).toEqual(cam);
  // a corner of a card is enough
  const corner: Cam = { x: 1000 - KEEP, y: 70 - 236 + KEEP, s: 1 };
  expect(keepInView(corner, cards, view)).toEqual(corner);
});

test('a view panned off the content stops with a strip of the nearest card in sight', () => {
  // far to the left of everything: the first card's left strip stays at the right edge
  const left = keepInView({ x: 5000, y: 0, s: 1 }, cards, view);
  expect(left.x).toBe(1000 - KEEP);
  // far above: the cards' top strip stays at the bottom edge
  const above = keepInView({ x: 0, y: 3000, s: 1 }, cards, view);
  expect(above.x).toBe(0);
  expect(above.y + 100).toBe(800 - KEEP);
  // between the two cards, nearer the second one
  const between = keepInView({ x: -2100, y: 0, s: 1 }, cards, view);
  expect(between.x + 3000).toBe(1000 - KEEP);
});

test('in a corner off the content the view moves both ways, at any zoom', () => {
  const c = keepInView({ x: 4000, y: 4000, s: 0.5 }, cards, view);
  expect(c.s).toBe(0.5);
  expect(c.x).toBe(1000 - KEEP);
  // the card is 68 pixels tall at this zoom, less than the strip: all of it shows
  expect(c.y + 100 * 0.5).toBe(800 - 68);
});

test('a card smaller than the strip is kept in whole', () => {
  const chip = [{ x: 0, y: 0, w: 60, h: 30 }];
  const c = keepInView({ x: -5000, y: 0, s: 1 }, chip, view);
  expect(c.x).toBe(0);
  expect(c.y + 30).toBe(70 + 30);
});

test('an empty canvas sets no limit', () => {
  const far: Cam = { x: -5000, y: 9000, s: 1 };
  expect(keepInView(far, [], view)).toEqual(far);
});

// a project, and another far above it that starts further right: a gap of more than two views between them
const column = [
  { x: 0, y: 3000, w: 860, h: 190 },
  { x: 900, y: 0, w: 300, h: 400 },
];
/** Wheel notches of 100 pixels, as they arrive one after the other. */
const wheel = (c: Cam, dx: number, dy: number, times: number, boxes = column) => {
  for (let i = 0; i < times; i++) c = panWithin(c, dx, dy, boxes, view);
  return c;
};
const inSight = (c: Cam, boxes = column) => keepInView(c, boxes, view) === c;

test('panning crosses a gap wider than the view, to the cards on its other side and back', () => {
  const below: Cam = { x: 100, y: -2500, s: 1 };
  expect(inSight(below)).toBe(true);
  const gap = wheel(below, 0, 100, 10);
  // straight on, with no card in sight
  expect(gap).toEqual({ x: 100, y: -1500, s: 1 });
  expect(inSight(gap)).toBe(false);
  // the upper card is a little off to the right, so the view slides over to it and ends there
  const top = wheel(gap, 0, 100, 60);
  expect(inSight(top)).toBe(true);
  expect(top.y).toBeCloseTo(800 - KEEP);
  expect(inSight(wheel(top, 0, -100, 80))).toBe(true);
});

test('panning ends at the outermost cards, wherever it goes', () => {
  for (const [dx, dy] of [[0, 100], [0, -100], [100, 0], [-100, 0]] as const) {
    const end = wheel({ x: 100, y: -2500, s: 1 }, dx, dy, 100);
    expect(wheel(end, dx, dy, 1).x).toBeCloseTo(end.x);
    expect(wheel(end, dx, dy, 1).y).toBeCloseTo(end.y);
  }
  expect(panWithin(cam, 0, 5000, [cards[0]!], view).y).toBe(800 - KEEP - 100);
  expect(panWithin(cam, 70, 5000, [cards[0]!], view).x).toBe(70);
  expect(panWithin(cam, 5000, 9000, [], view)).toEqual({ x: 5000, y: 9000, s: 1 });
});

test('a hard scroll up at the top does not drift towards a card only slightly higher far aside', () => {
  const row = [{ x: 0, y: 300, w: 300, h: 136 }, { x: 5000, y: 0, w: 300, h: 136 }];
  expect(wheel(cam, 0, 100, 50, row).x).toBe(0);
  expect(inSight(wheel(cam, -100, 0, 80, row), row)).toBe(true);
});

test('a zoom or a lost card leaves a view in a gap alone, and brings any other back to a card', () => {
  const gap: Cam = { x: 100, y: -1500, s: 1 };
  expect(settleView(gap, false, column, view)).toEqual(gap);
  expect(inSight(settleView(gap, true, column, view))).toBe(true);
  // off the cards' reach, a gap no longer is one
  expect(inSight(settleView(gap, false, [column[1]!], view), [column[1]!])).toBe(true);
});

test('a chased camera closes most of the way each frame and arrives without overshooting', () => {
  const to: Cam = { x: -900, y: 300, s: 1 };
  const one = chaseStep(cam, to, 16);
  expect(one.x).toBeLessThan(0);
  expect(one.x).toBeGreaterThan(to.x);
  // after CHASE_MS nearly two thirds of the way are done
  expect(chaseStep(cam, to, CHASE_MS).x).toBeCloseTo(to.x * (1 - Math.exp(-1)));
  let c = cam;
  for (let i = 0; i < 100 && c !== to; i++) c = chaseStep(c, to, 16);
  expect(c).toBe(to);
});

test('a sheet docked on the right moves the view by half its width, so the middle stays the middle', () => {
  const c: Cam = { x: 100, y: 50, s: 1.5 };
  const right = (w: number) => ({ left: 0, right: w });
  // opening a sheet 380 wide: the content moves left by 190
  expect(besideSheet(c, NO_SIDES, right(380))).toEqual({ x: -90, y: 50, s: 1.5 });
  // closing it, or dragging it wider, moves it back by as much
  expect(besideSheet(besideSheet(c, NO_SIDES, right(380)), right(380), NO_SIDES)).toEqual(c);
  expect(besideSheet(c, right(380), right(500))).toEqual({ x: 40, y: 50, s: 1.5 });
  expect(besideSheet(c, right(380), right(380))).toBe(c);
});

test('the navigation pinned on the left moves the view the other way, and as wide a sheet on the right cancels it out', () => {
  const c: Cam = { x: 100, y: 50, s: 1.5 };
  expect(besideSheet(c, NO_SIDES, { left: 340, right: 0 })).toEqual({ x: 270, y: 50, s: 1.5 });
  expect(besideSheet(c, NO_SIDES, { left: 380, right: 380 })).toBe(c);
});

test('a new card goes under the pointer over the canvas, else to the middle of the view', () => {
  const zoomed: Cam = { x: -100, y: 30, s: 2 };
  const shown = { x: 50, y: 20, w: 500, h: 365 };
  expect(placeIn(zoomed, view, { x: 300, y: 430 })).toEqual({ x: 200, y: 200, view: shown });
  // off the page, or over the top bar: the middle of what is in view
  expect(placeIn(zoomed, view, null)).toEqual({ x: 300, y: 202.5, view: shown });
  expect(placeIn(zoomed, view, { x: 300, y: 20 })).toEqual({ x: 300, y: 202.5, view: shown });
});

test('a card shows when it lies wholly in the view', () => {
  expect(shows(cam, view, { x: 100, y: 100, w: 300, h: 136 })).toBe(true);
  expect(shows(cam, view, { x: 800, y: 100, w: 300, h: 136 })).toBe(false);
  expect(shows(cam, view, { x: 100, y: 0, w: 300, h: 136 })).toBe(false);
});

test('a mouse wheel notch with Ctrl zooms one step, not from one end of the range to the other', () => {
  const at = { clientX: 500, clientY: 400, deltaMode: 0 };
  // Chrome on Linux and Windows: 100 or 120 pixels a notch
  for (const notch of [100, 120]) {
    const out = wheelZoom(cam, { ...at, deltaY: notch });
    expect(out.s).toBeGreaterThan(0.8);
    expect(out.s).toBeLessThan(0.9);
    const back = wheelZoom(out, { ...at, deltaY: -notch });
    expect(back.s).toBeCloseTo(1);
  }
  // Firefox counting lines: 3 a notch
  expect(wheelZoom(cam, { ...at, deltaMode: 1, deltaY: 3 }).s).toBeCloseTo(wheelZoom(cam, { ...at, deltaY: 100 }).s);
  // a trackpad's pinch, small deltas, follows the fingers as before
  expect(wheelZoom(cam, { ...at, deltaY: -5 }).s).toBeCloseTo(Math.exp(0.06));
  // the point under the pointer stays put
  const z = wheelZoom({ x: 30, y: 20, s: 1 }, { ...at, deltaY: -100 });
  expect(toWorld(z, 500, 400)).toEqual(toWorld({ x: 30, y: 20, s: 1 }, 500, 400));
  // the range still ends at MIN_ZOOM and MAX_ZOOM
  let c = cam;
  for (let i = 0; i < 20; i++) c = wheelZoom(c, { ...at, deltaY: -100 });
  expect(c.s).toBe(MAX_ZOOM);
  for (let i = 0; i < 20; i++) c = wheelZoom(c, { ...at, deltaY: 100 });
  expect(c.s).toBe(MIN_ZOOM);
});
