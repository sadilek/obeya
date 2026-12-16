import { expect, test } from 'bun:test';
import type { CanvasInfo, EntryAnchor, Item, Talk } from '../core/types';
import { waitingIn } from '../core/card';
import { forYouCount, forYouOf, forYouTotal } from './forYou';
import { freshRow } from './entries';
import { setLanguage } from './strings';
import { testItem } from './testing';

const card = (id: string, more: Partial<Item> = {}) => testItem({ id, state: 'working', title: id, ...more });
const talk = (id: number, unread = false): Talk => ({ id, at: '2026-11-02T09:00:00Z', said: `q${id}`, reply: '', ...(unread ? { unread: true as const } : {}) });

test('a canvas lists what needs the owner in its order, and not what does not wait, nor what the owner snoozed while it waited', () => {
  const items = [
    card('snoozed', { state: 'waiting', need: 'review', snoozed: { by: 'owner', waiting: true, until: '2026-11-03T08:00:00Z' } }),
    card('review', { state: 'waiting', need: 'review' }),
    card('working'),
    card('proposal', { state: 'proposal' }),
  ];
  const w = waitingIn({ items, talk: [] });
  expect(w.items.map((i) => i.id)).toEqual(['review', 'proposal']);
  expect(forYouOf(w, () => false).cards.map((i) => i.id)).toEqual(['review', 'proposal']);
  // the phone hands it its whole snapshot
  expect(forYouOf({ items, talk: [] }, () => false).cards.map((i) => i.id)).toEqual(['review', 'proposal']);
});

test('a card the owner just acted on leaves the list before the server says so', () => {
  const w = waitingIn({ items: [card('a', { state: 'waiting', need: 'review' }), card('b', { state: 'proposal' })], talk: [] });
  expect(forYouOf(w, (id) => id === 'a').cards.map((i) => i.id)).toEqual(['b']);
});

test("Obeya's answers waiting unread stand as one entry, the latest", () => {
  const w = waitingIn({ items: [], talk: [talk(1, true), talk(2), talk(3, true)] });
  expect(w.talk.map((x) => x.id)).toEqual([1, 3]);
  expect(forYouOf(w, () => false).obeya?.id).toBe(3);
  expect(forYouOf(waitingIn({ items: [], talk: [talk(1)] }), () => false).obeya).toBeUndefined();
});

test('the count leaves out snoozed cards and those underway, and counts unread answers once, on every canvas', () => {
  const a = waitingIn({
    items: [card('review', { state: 'waiting', need: 'review' }), card('proposal', { state: 'proposal' }), card('snoozed', { state: 'waiting', need: 'review', snoozed: { by: 'owner', waiting: true, until: '2026-11-03T08:00:00Z' } })],
    talk: [talk(1, true), talk(2, true)],
  });
  const b = waitingIn({ items: [card('question', { state: 'waiting', need: 'question' })], talk: [] });
  expect(forYouCount(a, () => false)).toBe(3);
  expect(forYouCount(a, (id) => id === 'review')).toBe(2);
  const canvases = [{ id: 'a' }, { id: 'b' }, { id: 'c' }] as CanvasInfo[];
  expect(forYouTotal(canvases, { a, b }, () => false)).toBe(4);
});

test('what is new from the forge stands as one row and counts as one, its proposals not at all', () => {
  const proposed = card('issue', { state: 'proposal', entry: { kind: 'issue', url: 'https://github.com/acme/shop/issues/5', number: 5, author: 'octocat', at: '2026-11-02T09:00:00Z' } });
  const note = (kind: EntryAnchor['kind'], fresh?: EntryAnchor['fresh']): EntryAnchor => ({ kind, x: 0, y: 0, rev: '', more: 3, ...(fresh ? { fresh } : {}) });
  const both = [note('issue', { n: 3, since: '2026-11-02T09:00:00Z' }), note('pr', { n: 1, since: '2026-11-01T09:00:00Z' })];
  const w = waitingIn({ items: [proposed], talk: [], anchors: both });
  expect(forYouOf(w, () => false)).toEqual({ cards: [], fresh: both });
  expect(forYouCount(w, () => false)).toBe(1);
  setLanguage('en', []);
  expect(freshRow(both)).toEqual({ text: '3 new issues, 1 new pull request', since: '2026-11-01T09:00:00Z' });
  setLanguage('de', []);
  expect(freshRow(both).text).toBe('3 neue Issues, 1 neuer Pull Request');
  // a note the owner has seen is not among them
  const seen = waitingIn({ items: [proposed], talk: [], anchors: [note('issue')] });
  expect(seen).not.toHaveProperty('anchors');
  expect(forYouCount(seen, () => false)).toBe(0);
});
