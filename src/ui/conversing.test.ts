import { expect, test } from 'bun:test';
import type { ConverseEvent } from '../core/converse';
import { after, FRESH } from './conversing';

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
