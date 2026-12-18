// The language a text is written in, as far as Obeya tells it itself, and what a prompt says of the owner's language.

import { describe, expect, test } from 'bun:test';
import { ownersLanguage, ownWords, quotedAt, quoting, spokenIn, talkedIn, writtenIn } from './locale';

describe('the language of a text', () => {
  test('shows in its common words', () => {
    expect(writtenIn('Eine Präferenz wirkt nur, während ein Agent ohnehin arbeitet. Review-Karten entstehen nur auf dein Wort hin.')).toBe('de');
    expect(writtenIn('A preference only applies while an agent is working anyway. Review cards for pull requests come only when you say so.')).toBe('en');
    expect(writtenIn('Review-Karten, PRs.')).toBeUndefined();
  });

  test('shows in a sentence said aloud', () => {
    expect(writtenIn('Ja, mache ich.')).toBe('de');
    expect(writtenIn('Was gibt es Neues bei dir?')).toBe('de');
    expect(writtenIn('Zwei Karten warten auf dich, Export for landlords und Login.')).toBe('de');
    expect(writtenIn('Yes, two cards have news.')).toBe('en');
    expect(writtenIn('No, please cancel.')).toBe('en');
    expect(writtenIn('Was läuft gerade?')).toBe('de');
    expect(writtenIn('Okay.')).toBeUndefined();
  });

  test('of words said in a talk: an "and", "yes" or "no" alone does not turn it', () => {
    // „Und Release“, misheard
    expect(spokenIn('And release.', 'de')).toBe('de');
    expect(spokenIn('Yes.', 'de')).toBe('de');
    expect(spokenIn('Nein.', 'en')).toBe('en');
    // more words, or another common word, do
    expect(spokenIn('Yes, please.', 'de')).toBe('en');
    expect(spokenIn('And what is planned?', 'de')).toBe('en');
    expect(spokenIn('Bitte fixen.', 'en')).toBe('de');
    expect(spokenIn('Lösche das Projekt.', 'en')).toBe('de');
    // without a talk before, they tell their own; words that tell none stay so
    expect(spokenIn('Yes.', undefined)).toBe('en');
    expect(spokenIn('Karte starten.', 'en')).toBeUndefined();
    expect(talkedIn(['Mach bitte ein Release.', 'Okay.', 'And release.'], 'en')).toBe('de');
    expect(talkedIn(['Mach bitte ein Release.', 'What is planned?'], 'de')).toBe('en');
    expect(talkedIn([], 'en')).toBe('en');
  });

  test("of a task is that of the owner's own words, not of what they quoted", () => {
    // a user's bug report, pasted in quotation marks: the decimal comma tells nothing of the owner's language
    expect(writtenIn(ownWords('Bug report from a user: “I typed 84,50 and Tipjar says the tip is $0.00.” It should also accept a comma as the decimal point.'))).toBe('en');
    expect(writtenIn(ownWords('Ein Nutzer schreibt: "When I open the settings, the page is blank and the console shows an error." Bitte schau dir das an, es ist dringend.'))).toBe('de');
    expect(writtenIn(ownWords('Das hier geht nicht:\n```\nError: the file is not readable and the process exits with 1\n```\nund `it is not the cache` auch nicht.'))).toBe('de');
    expect(writtenIn(ownWords('> The build fails on Windows when the path has a space in it.\n\nBitte beheben, auch für die anderen Skripte.'))).toBe('de');
    expect(writtenIn(ownWords('„Das ist nicht gut und wird so nicht gehen“ — that is what the review said, and it is right.'))).toBe('en');
    // a card's title that quotes in turn: its words after the inner quote are no more the sentence's own
    expect(writtenIn(ownWords('Öffne die Aufgabe “Live mode says “one moment” and then another filler right after”.'))).toBe('de');
  });
});

describe('the passages a text quotes', () => {
  test('in either language, without their outer quotation marks', () => {
    expect(quoting('Die Karte „Login page“ ist fertig.')).toEqual([
      { text: 'Die Karte ', quoted: false },
      { text: 'Login page', quoted: true },
      { text: ' ist fertig.', quoted: false },
    ]);
    expect(quoting('"Gesprächsmodus" is on main, «Export» too.')).toEqual([
      { text: 'Gesprächsmodus', quoted: true },
      { text: ' is on main, ', quoted: false },
      { text: 'Export', quoted: true },
      { text: ' too.', quoted: false },
    ]);
  });

  test('as one passage where it quotes in turn', () => {
    expect(quoting('Die Karte “Live mode says “one moment”…” hat jetzt eine Demo.')).toEqual([
      { text: 'Die Karte ', quoted: false },
      { text: 'Live mode says “one moment”…', quoted: true },
      { text: ' hat jetzt eine Demo.', quoted: false },
    ]);
    expect(quoting('„Sag „Moment“ nicht zweimal“')).toEqual([{ text: 'Sag „Moment“ nicht zweimal', quoted: true }]);
  });

  test('whichever marks a model takes to open and close it', () => {
    // as models wrote them in the conversation mode
    expect(quoting('Die Karte „Conversation mode: switch the answerer" ist gelandet.')).toEqual([
      { text: 'Die Karte ', quoted: false },
      { text: 'Conversation mode: switch the answerer', quoted: true },
      { text: ' ist gelandet.', quoted: false },
    ]);
    expect(quoting('Die Karte „Live mode says “one moment” and then another filler“ wartet.')).toEqual([
      { text: 'Die Karte ', quoted: false },
      { text: 'Live mode says “one moment” and then another filler', quoted: true },
      { text: ' wartet.', quoted: false },
    ]);
    expect(quoting('The card "Live mode says \'one moment\' and then" is approved, »Export« too.')).toEqual([
      { text: 'The card ', quoted: false },
      { text: "Live mode says 'one moment' and then", quoted: true },
      { text: ' is approved, ', quoted: false },
      { text: 'Export', quoted: true },
      { text: ' too.', quoted: false },
    ]);
    // a mark in a word or after a number opens nothing
    expect(quoting('A 5" screen, it\'s fine.')).toEqual([{ text: 'A 5" screen, it\'s fine.', quoted: false }]);
  });

  test('none where a quotation mark is not closed on its line', () => {
    expect(quoting('Die Karte „Login page\nist fertig.“')).toEqual([{ text: 'Die Karte „Login page\nist fertig.“', quoted: false }]);
  });
});

test("the owner's language names that of the task outright where Obeya can tell it", () => {
  // told by the task: that language, whatever the conversation's
  expect(ownersLanguage('de', "the card's task", 'en')).toMatch(/until they have said anything, English\b/);
  // the task's own, with the conversation's where the task tells none
  expect(ownersLanguage('en', "the card's task")).toMatch(/until they have said anything, the language the card's task is written in \(where it tells none, English\)/);
  expect(ownersLanguage('de')).toMatch(/until they have said anything, German\b/);
});

test('a place lies inside a quotation opened before it on its line, and not long before', () => {
  const text = 'Ja, die Karte „Live mode: a spoken yes';
  expect(quotedAt(text, text.indexOf(':'))).toBe(true);
  expect(quotedAt(text, text.indexOf(','))).toBe(false);
  expect(quotedAt('Die Karte „Login“, sie läuft.', 'Die Karte „Login“'.length)).toBe(false);
  expect(quotedAt('„Login\nläuft, gut', 12)).toBe(false);
  // a stray mark, never closed, holds back nothing for long
  const stray = `Sie sagt „${'so geht es weiter '.repeat(12)}, und dann`;
  expect(quotedAt(stray, stray.lastIndexOf(','))).toBe(false);
});
