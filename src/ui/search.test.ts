import { expect, test } from 'bun:test';
import type { Item } from '../core/types';
import { searchText, searchWords } from '../core/search';
import { matches } from './archive';
import { findCards, recentCards } from './search';
import { offsets, visible } from './windowed';
import { testItem } from './testing';

const card = (title: string, more: Partial<Item> = {}) => testItem({ id: title, state: 'done', title, ...more });
const titles = (q: string, cards: Item[]) => findCards(q, cards).map((h) => h.item.title);

test('a search finds cards holding every word, in any case and without accents', () => {
  const cards = [card('Über den Klon warten'), card('Voice recognition with Whisper'), card('Phone remote control')];
  expect(titles('whisp', cards)).toEqual(['Voice recognition with Whisper']);
  expect(titles('uber KLON', cards)).toEqual(['Über den Klon warten']);
  expect(titles('klon whisper', cards)).toEqual([]);
  expect(titles('  ', cards)).toEqual([]);
});

test('cards with every word in the title come before those that hold them in their text', () => {
  const cards = [
    card('Gift cards', { body: 'Redeem the code at the checkout.' }),
    card('Order mail', { summary: 'The invoice goes along as a PDF.' }),
    card('Checkout page shows shipping costs'),
  ];
  expect(titles('checkout', cards)).toEqual(['Checkout page shows shipping costs', 'Gift cards']);
  expect(titles('invoice', cards)).toEqual(['Order mail']);
});

test('words split between title and text find the card, after the title matches', () => {
  const cards = [card('Voice', { body: 'Parakeet through uv is the default.' }), card('Voice and Parakeet')];
  expect(titles('voice parakeet', cards)).toEqual(['Voice and Parakeet', 'Voice']);
});

test('a card number finds its card first, typed as K42, K 42 or K-42, and none that only shares its digits', () => {
  const cards = [card('Follow-up', { number: 7, body: 'Builds on K42.' }), card('Share a demo', { number: 42 }), card('Other', { number: 420 })];
  for (const q of ['K42', 'k 42', 'K-42']) expect(titles(q, cards)).toEqual(['Share a demo', 'Follow-up']);
  expect(titles('K4', cards)).toEqual(['Follow-up']);
  // a bare number is a word of the text
  expect(titles('42', cards)).toEqual(['Follow-up']);
  expect(titles('K42 demo', cards)).toEqual(['Share a demo']);
  expect(findCards('K42', cards)[0]!.byTitle).toBe(true);
});

test('before the first word, every card on the canvas is listed, the one changed last first', () => {
  const cards = [
    card('Old', { changedAt: '2026-10-01T08:00:00.000Z' }),
    card('Newest', { changedAt: '2026-10-31T17:00:00.000Z' }),
    card('Never changed'),
    card('', { body: '' }),
    card('Middle', { changedAt: '2026-10-15T12:00:00.000Z' }),
  ];
  expect(recentCards(cards).map((h) => h.item.title)).toEqual(['Newest', 'Middle', 'Old', 'Never changed']);
});

test('a line that came into a card’s log since the snapshot moves it up by its time', () => {
  const cards = [card('Old', { changedAt: '2026-10-01T08:00:00.000Z' }), card('Newer', { changedAt: '2026-10-20T08:00:00.000Z' })];
  const lines = new Map([['Old', '2026-10-31T09:00:00.000Z'], ['Newer', '2026-10-02T09:00:00.000Z']]);
  expect(recentCards(cards, lines).map((h) => h.item.title)).toEqual(['Old', 'Newer']);
});

test("the archive finds a card by every word in its text, a project by its workstreams' titles", () => {
  const i = card('Über den Klon warten', { body: 'Nachfrage an fertige Karte' });
  expect(matches(i, searchWords('  KLON  karte '))).toBe(true);
  expect(matches(i, searchWords('klon demo'))).toBe(false);
  const p = card('Voice', { kind: 'project' });
  expect(searchText(p, [card('Local Whisper model', { parent: 'Voice' })])).toContain('whisper');
  expect(searchText(p)).not.toContain('whisper');
});

test("of the archive's long list, only the rows reaching into the stretch in view are on the page", () => {
  const starts = offsets([25, 60, 60, 80, 25, 60]);
  expect(starts).toEqual([0, 25, 85, 145, 225, 250, 310]);
  expect(visible(starts, 0, 100)).toEqual([0, 3]);
  expect(visible(starts, 90, 150)).toEqual([2, 4]);
  expect(visible(starts, 145, 146)).toEqual([3, 4]);
  // beyond either end: at least the row there, for the list to measure
  expect(visible(starts, -500, -100)).toEqual([0, 1]);
  expect(visible(starts, 900, 1000)).toEqual([5, 6]);
  expect(visible(offsets([]), 0, 100)).toEqual([0, 0]);
});
