import { expect, test } from 'bun:test';
import type { ConverseEvent } from '../core/converse';
import { after, FRESH, pastedInto } from './conversing';

const through = (...events: ConverseEvent[]) => events.reduce(after, FRESH);
const heard = (turn: number, text: string): ConverseEvent => ({ type: 'heard', turn, text });
const says = (turn: number, clip: number, text: string): ConverseEvent => ({ type: 'audio', turn, clip, text });

test('the panel shows the last words, where they went, and what Obeya says to them', () => {
  const v = through(heard(1, 'Hi'), says(1, 1, 'Hello.'), heard(2, 'Use semicolons'), { type: 'sent', turn: 2, title: 'Export' }, says(2, 2, 'Passed on.'), says(2, 3, 'Anything else?'));
  expect(v.lines).toEqual([
    { who: 'you', turn: 2, text: ['Use semicolons'], to: 'Export' },
    { who: 'obeya', turn: 2, text: ['Passed on.', 'Anything else?'] },
  ]);
  // news stands after them, the oldest going first
  expect([says(3, 4, 'A'), says(4, 5, 'B'), says(5, 6, 'C')].reduce(after, v).lines.map((l) => l.turn)).toEqual([3, 4, 5]);
});

test('the panel shows how many screenshots of the field went with the words', () => {
  const v = through(heard(1, 'Like this'), { type: 'sent', turn: 1, title: 'Export', shots: 2 });
  expect(v.lines).toEqual([{ who: 'you', turn: 1, text: ['Like this'], to: 'Export', shots: 2 }]);
});

test('the panel names the model that wrote Obeya\'s answer, and what it stands in for', () => {
  const by = { model: 'Claude Haiku 5.5', standsIn: { for: 'Cerebras', why: 'rate' as const, back: 40_000 } };
  const v = through(heard(1, 'Hi'), { type: 'audio', turn: 1, clip: 1, text: 'Hello.', by }, { type: 'audio', turn: 1, clip: 2, text: 'What now?', by });
  expect(v.lines[1]).toEqual({ who: 'obeya', turn: 1, text: ['Hello.', 'What now?'], by });
  // what no model wrote (a confirmation) names none
  expect(through(says(2, 3, 'Done.')).lines[0]!.by).toBeUndefined();
});

test('words that were not meant for Obeya go from the panel', () => {
  expect(through(heard(1, 'Dinner is ready'), { type: 'nothing', turn: 1 }).lines).toEqual([]);
  expect(through(heard(1, 'Hi'), { type: 'nothing' }).lines).toHaveLength(1);
});

test('the panel says that the voice is fetched, and what waits for a yes', () => {
  expect(through({ type: 'installing', mb: 330 })).toMatchObject({ installing: 330, phase: 'loading' });
  const v = through({ type: 'installing', mb: 330 }, { type: 'ready', greeting: { text: '', wav: '' }, bridge: { text: '', wav: '' } }, { type: 'confirm', question: 'Shall I?' });
  expect(v).toMatchObject({ installing: null, phase: 'open', question: 'Shall I?' });
  expect(after(v, { type: 'confirm', question: null }).question).toBeNull();
  // the voice of a language the owner turned to, fetched while the conversation runs
  const fetching = after(v, { type: 'installing', mb: 330 });
  expect(fetching).toMatchObject({ installing: 330, phase: 'open' });
  expect(after(fetching, { type: 'installed' }).installing).toBeNull();
});

test('a screenshot that comes into the field in view was pasted; one in a field just opened, or there from the start, was not', () => {
  // the conversation began: what stands in the field was there before
  expect(pastedInto({ key: null }, 'mic', { images: ['a'] })).toEqual([]);
  expect(pastedInto({ key: 'mic', draft: { images: ['a'] } }, 'mic', { images: ['a', 'b'] })).toEqual(['b']);
  // into a field that was empty
  expect(pastedInto({ key: 'obeya' }, 'obeya', { images: ['c'] })).toEqual(['c']);
  // another card opened, with its own
  expect(pastedInto({ key: 'mic', draft: { images: [] } }, 'card:x', { images: ['d'] })).toEqual([]);
  expect(pastedInto({ key: 'card:x', draft: { images: ['d'] } }, 'card:x', undefined)).toEqual([]);
});
