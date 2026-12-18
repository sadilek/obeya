// What the conversation mode's voice is given to say: a sentence's quoted passages in their own language.

import { expect, test } from 'bun:test';
import { spokenParts } from './converse-voice';

test("a card's title in the other language is said by that language's rules", () => {
  expect(spokenParts('Die Karte „Live mode says one moment and then another filler“ wartet auf dich.', 'de')).toEqual([
    { text: 'Die Karte ', language: 'de' },
    { text: 'Live mode says one moment and then another filler', language: 'en', quoted: true },
    { text: ' wartet auf dich.', language: 'de' },
  ]);
  expect(spokenParts('“Gesprächsmodus spricht deutsche Antworten mit englischer Stimme” is on main now.', 'en')).toEqual([
    { text: 'Gesprächsmodus spricht deutsche Antworten mit englischer Stimme', language: 'de', quoted: true },
    { text: ' is on main now.', language: 'en' },
  ]);
});

test('a passage whose words tell no language is left to the voice to tell', () => {
  expect(spokenParts('Ich öffne „Login page“.', 'de')).toEqual([
    { text: 'Ich öffne ', language: 'de' },
    { text: 'Login page', language: null, quoted: true },
    { text: '.', language: 'de' },
  ]);
});
