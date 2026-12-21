import { expect, test } from 'bun:test';
import { staysPut } from './menu';

test('a menu that grows stays where it opened while the screen has room for it, or half of it is left', () => {
  // it still fits
  expect(staysPut(600, 200, 844)).toBe(true);
  // it no longer fits, but shows enough of itself to scroll in
  expect(staysPut(200, 2000, 844)).toBe(true);
  // the line "Loading models …" low on the screen, which became the whole list
  expect(staysPut(600, 2000, 844)).toBe(false);
});
