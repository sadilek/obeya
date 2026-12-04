import { expect, test } from 'bun:test';
import { spans } from './find';

test('finds every occurrence, whatever its case', () => {
  expect(spans([{ text: 'Tip, tip and TIP', block: 1 }], 'tip')).toEqual([
    { from: [0, 0], to: [0, 3] },
    { from: [0, 5], to: [0, 8] },
    { from: [0, 13], to: [0, 16] },
  ]);
});

test('a match runs on across the runs of one block (a bold part), never into the next block', () => {
  const runs = [
    { text: 'a shared ', block: 'p' },
    { text: 'list', block: 'p' },
    { text: ' of bills', block: 'p' },
    { text: 'bills', block: 'li' },
  ];
  expect(spans(runs, 'shared list of')).toEqual([{ from: [0, 2], to: [2, 3] }]);
  // the end of the paragraph and the start of the item do not read as one word
  expect(spans(runs, 'billsbills')).toEqual([]);
  expect(spans(runs, 'bills bills')).toEqual([]);
  expect(spans(runs, 'bills')).toEqual([
    { from: [2, 4], to: [2, 9] },
    { from: [3, 0], to: [3, 5] },
  ]);
});

test('a match that ends where a run ends belongs to that run, not the next', () => {
  expect(spans([{ text: 'Tip', block: 1 }, { text: 'jar', block: 1 }], 'tip')).toEqual([{ from: [0, 0], to: [0, 3] }]);
});

test('white space in the query matches any white space, and the query is taken literally', () => {
  expect(spans([{ text: 'who\n  pays (whom)?', block: 1 }], ' who pays ')).toEqual([{ from: [0, 0], to: [0, 10] }]);
  expect(spans([{ text: 'who\n  pays (whom)?', block: 1 }], '(whom)?')).toEqual([{ from: [0, 11], to: [0, 18] }]);
  expect(spans([{ text: 'a.b', block: 1 }], '.')).toEqual([{ from: [0, 1], to: [0, 2] }]);
});

test('an empty query finds nothing', () => {
  expect(spans([{ text: 'anything', block: 1 }], '  ')).toEqual([]);
});

test('letters beyond ASCII match regardless of case', () => {
  expect(spans([{ text: 'Größe und ÄRGER', block: 1 }], 'ärger')).toEqual([{ from: [0, 10], to: [0, 15] }]);
});
