import { expect, test } from 'bun:test';
import type { CardEvent, Item } from '../../src/core/types';
import { outcomeOf } from './wait';

const card = (more: Partial<Item>) => ({ id: 'a', number: 1, kind: 'task', state: 'working', title: 'Export', body: '', x: 0, y: 0, source: 'manual', repo: 'repo', ...more }) as Item;
const line = (kind: CardEvent['kind'], text: string) => ({ id: 1, cardId: 'a', at: '', kind, author: 'worker', text }) as CardEvent;
/** What the wait says of the card as it stands from `from` to `to` ms, read every half second. */
const watch = (wait: ReturnType<typeof outcomeOf>, item: Item | undefined, events: CardEvent[], from: number, to: number) => {
  for (let now = from; now <= to; now += 500) {
    const found = wait(item, events, now);
    if (found) return found;
  }
};

test('a question, a handover and a card gone end the wait at once, the turn still running', () => {
  expect(outcomeOf()(card({ state: 'waiting', need: 'question', inTurn: true, question: { text: 'CSV or JSON?', options: ['CSV', 'JSON'] } }), [], 0)).toEqual({ what: 'question', line: 'CSV or JSON?\n- CSV\n- JSON' });
  expect(outcomeOf()(card({ state: 'waiting', need: 'review', inTurn: true, summary: 'Exports both.' }), [], 0)).toEqual({ what: 'handover', line: 'Exports both.' });
  expect(outcomeOf()(undefined, [], 0)!.what).toBe('error');
});

test('an agent at work, taking in words on its handover, or to come keeps the wait going', () => {
  for (const more of [{ inTurn: true }, { state: 'waiting', need: 'demo', answering: true }, { state: 'waiting', need: 'demo', landing: true }, { state: 'planned', queue: { checking: true } }] as Partial<Item>[])
    expect(watch(outcomeOf(), card(more), [line('say', 'Before.')], 0, 60_000)).toBeUndefined();
  // nobody has started it
  expect(watch(outcomeOf(), card({ state: 'planned' }), [], 0, 60_000)).toBeUndefined();
});

test('a turn that ended shows soon after the agent was seen at work, later where it never was', () => {
  const log = [line('talk', 'It is in src/export.ts.'), line('activity', 'Read src/export.ts')];
  const ended = { what: 'turn ended', line: 'It is in src/export.ts.' } as const;
  const wait = outcomeOf();
  wait(card({ inTurn: true }), [], 0);
  // between two turns of the same work nobody is at work for a moment
  expect(watch(wait, card({}), log, 500, 1000)).toBeUndefined();
  wait(card({ inTurn: true }), [], 1500);
  expect(watch(wait, card({}), log, 2000, 3000)).toEqual(ended);
  expect(watch(outcomeOf(), card({}), log, 0, 9000)).toBeUndefined();
  expect(watch(outcomeOf(), card({}), log, 0, 10_000)).toEqual(ended);
  // a reply on a handover, once its turn is over
  expect(outcomeOf()(card({ state: 'waiting', need: 'demo', summary: 'Exports both.', answered: true, inTurn: true }), log, 0)).toBeUndefined();
  expect(outcomeOf()(card({ state: 'waiting', need: 'demo', summary: 'Exports both.', answered: true }), log, 0)).toEqual(ended);
  expect(outcomeOf()(card({ state: 'live' }), log, 0)).toEqual(ended);
});

test('an error ends the wait: a start that failed, an agent that got stuck on one', () => {
  expect(watch(outcomeOf(), card({ state: 'planned' }), [line('error', 'No workspace.')], 0, 10_000)).toEqual({ what: 'error', line: 'No workspace.' });
  const stuck = card({ state: 'waiting', need: 'question', question: { text: 'The agent stopped.', options: ['Try again'], stuck: true } });
  expect(outcomeOf()(stuck, [line('error', 'API error')], 0)).toEqual({ what: 'error', line: 'The agent stopped.' });
  expect(outcomeOf()(stuck, [line('say', 'Hm.')], 0)).toEqual({ what: 'turn ended', line: 'The agent stopped.' });
});
