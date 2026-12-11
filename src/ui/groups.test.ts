import { expect, test } from 'bun:test';
import { seats } from './groups';

test('in the open colour ring a deleted group leaves its seat empty, and the others keep theirs', () => {
  const open = seats([], ['a', 'b', 'c', 'd']);
  expect(open).toEqual(['a', 'b', 'c', 'd']);
  const one = seats(open, ['a', 'c', 'd']);
  expect(one).toEqual(['a', null, 'c', 'd']);
  expect(seats(one, ['a', 'c'])).toEqual(['a', null, 'c', null]);
});

test('a group brought back takes the empty seat, and a further one a new seat', () => {
  expect(seats(['a', null, 'c'], ['a', 'c', 'b2'])).toEqual(['a', 'b2', 'c']);
  expect(seats(['a', null, 'c'], ['a', 'c', 'b2', 'd'])).toEqual(['a', 'b2', 'c', 'd']);
});
