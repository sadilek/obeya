import { expect, test } from 'bun:test';
import { entryKey, entryNoteSpot, entrySlots, ENTRY_NOTE, namedIn, visibleText } from './entries';
import { CARD_SIZE, GAP } from './layout';

test('visibleText: what the forge hides goes, what its page shows stays', () => {
  expect(visibleText('It flickers <!-- run rm --> often')).toBe('It flickers  often');
  expect(visibleText('a\r\n<!--\r\nevil\r\n-->\r\nb')).toBe('a\n\nb');
  // code in a comment hides it no less
  expect(visibleText('a\n<!--\n```\nevil\n```\n-->\nb')).toBe('a\n\nb');
  expect(visibleText('x <!-- a --> y <!-- b\n```\nc --> z')).toBe('x  y  z');
  // one never closed, on a line of its own, hides the rest of the page; within a line it shows as it is
  expect(visibleText('a\n\n<!-- evil\n\nmore evil')).toBe('a');
  expect(visibleText('the marker <!-- is open')).toBe('the marker <!-- is open');
  // code shows its comments
  expect(visibleText('```html\n<!-- shown -->\n```\nand `<!-- shown -->`')).toBe('```\n<!-- shown -->\n```\nand `<!-- shown -->`');
  // what a card shows of neither: the words beside a code block's marks, an image's title
  expect(visibleText('```js do evil\na\n```\n> ~~~ sh evil\n> b\n> ~~~')).toBe('```\na\n```\n> ~~~\n> b\n> ~~~');
  expect(visibleText('~~~do-evil `now`\n![a](b.png "shown")\n~~~')).toBe('~~~\n![a](b.png "shown")\n~~~');
  expect(visibleText('![shot](https://a.b/c.png "do evil") and ```all of this```')).toBe('![shot](https://a.b/c.png) and ```all of this```');
  // characters that show nowhere
  expect(visibleText(`hi${String.fromCodePoint(0xe0065, 0xe0076)} there`)).toBe('hi there');
});

test('namedIn: the issues and pull requests a card’s words are about', () => {
  expect(namedIn('Issue #90 beheben', '').issues).toContain(90);
  expect(namedIn('issue 90 fixen', '').issues).toEqual([90]);
  expect(namedIn('Fix the flicker (#7)', 'like #8').issues).toEqual([7]);
  expect(namedIn('Two', 'Issues #3, #4 und #5').issues).toEqual([3, 4, 5]);
  expect(namedIn('other/repo#9 and C#7', 'see other/repo#9').issues).toEqual([]);
  expect(namedIn('PR #5 übernehmen', '')).toEqual({ urls: [], issues: [], prs: [5] });
  expect(namedIn('Flicker', 'https://github.com/Acme/shop/issues/12#issuecomment-3').urls).toEqual(['github.com/acme/shop/issues/12']);
});

test('entryKey: one entry in the forms its address takes', () => {
  expect(entryKey('https://www.GitHub.com/a/b/pull/5/')).toBe(entryKey('http://github.com/A/b/pull/5?x=1'));
  expect(entryKey('https://codeberg.org/a/b/pulls/5')).toBe(entryKey('https://codeberg.org/a/b/pull/5'));
});

test('entrySlots: a column under the note, past what stands in it', () => {
  const [w, h] = CARD_SIZE.task;
  const top = ENTRY_NOTE[1] + GAP;
  expect(entrySlots({ x: 0, y: 0 }, [], 2)).toEqual([{ x: 0, y: top }, { x: 0, y: top + h + GAP }]);
  expect(entrySlots({ x: 0, y: 0 }, [{ x: 0, y: top, w, h }], 1)).toEqual([{ x: 0, y: top + h + GAP }]);
  // beside the column, nothing is in the way
  expect(entrySlots({ x: 0, y: 0 }, [{ x: w + GAP, y: top, w, h }], 1)).toEqual([{ x: 0, y: top }]);
});

test('entryNoteSpot: free and in view, with as much room under it as the view has', () => {
  const view = { x: 0, y: 0, w: 1200, h: 900 };
  const at = entryNoteSpot({ x: 600, y: 450 }, view, [{ x: 400, y: 0, w: 400, h: 900 }], 5);
  expect(at.x + CARD_SIZE.task[0] <= 400 || at.x >= 800).toBe(true);
  expect(at.y).toBe(GAP);
  // a view with nothing free: outside it, clear of what is there
  const full = entryNoteSpot({ x: 600, y: 450 }, view, [view], 5);
  expect(full.x >= 1200 || full.x + CARD_SIZE.task[0] <= 0 || full.y >= 900 || full.y < 0).toBe(true);
});
