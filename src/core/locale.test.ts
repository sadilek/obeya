// The language a text is written in, as far as Obeya tells it itself, and what a prompt says of the owner's language.

import { describe, expect, test } from 'bun:test';
import { ownersLanguage, ownWords, writtenIn } from './locale';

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

  test("of a task is that of the owner's own words, not of what they quoted", () => {
    // a user's bug report, pasted in quotation marks: the decimal comma tells nothing of the owner's language
    expect(writtenIn(ownWords('Bug report from a user: “I typed 84,50 and Tipjar says the tip is $0.00.” It should also accept a comma as the decimal point.'))).toBe('en');
    expect(writtenIn(ownWords('Ein Nutzer schreibt: "When I open the settings, the page is blank and the console shows an error." Bitte schau dir das an, es ist dringend.'))).toBe('de');
    expect(writtenIn(ownWords('Das hier geht nicht:\n```\nError: the file is not readable and the process exits with 1\n```\nund `it is not the cache` auch nicht.'))).toBe('de');
    expect(writtenIn(ownWords('> The build fails on Windows when the path has a space in it.\n\nBitte beheben, auch für die anderen Skripte.'))).toBe('de');
    expect(writtenIn(ownWords('„Das ist nicht gut und wird so nicht gehen“ — that is what the review said, and it is right.'))).toBe('en');
  });
});

test("the owner's language names that of the task outright where Obeya can tell it", () => {
  // told by the task: that language, whatever the conversation's
  expect(ownersLanguage('de', "the card's task", 'en')).toMatch(/until they have said anything, English\b/);
  // the task's own, with the conversation's where the task tells none
  expect(ownersLanguage('en', "the card's task")).toMatch(/until they have said anything, the language the card's task is written in \(where it tells none, English\)/);
  expect(ownersLanguage('de')).toMatch(/until they have said anything, German\b/);
});
