// The languages Obeya speaks: the demo skill's, which runs without Obeya and so holds them.
import { type Language, LANGUAGE_NAMES, LANGUAGES } from '../../plugin/skills/demo/lib/locale.ts';

export { FALLBACK_LANGUAGE, knownLanguage, LANGUAGE_NAMES, LANGUAGES, type Language, languageName, languageOf, preferredTrack } from '../../plugin/skills/demo/lib/locale.ts';

/**
 * What a prompt tells an agent that talks with the owner about the language it writes them in
 * (design: Language): the one of the owner's most recent words to it; before those, the language of
 * what the agent starts from (`first`, written by the owner or for them), named outright where Obeya
 * can tell it (`written`), else the conversation language. Its tools then say "in the owner's language".
 */
export const ownersLanguage = (conversation: Language, first?: string, written?: Language) =>
  `The owner's language is the one of their most recent words to you, typed or spoken (words that tell no language, such as an option's letter, a name or "ok", change nothing); until they have said anything, ${
    written ? `${LANGUAGE_NAMES[written]}, the language ${first} is written in` : first ? `the language ${first} is written in (where it tells none, ${LANGUAGE_NAMES[conversation]})` : LANGUAGE_NAMES[conversation]
  }. What you write to the owner is in the owner's language, also where what you work on is in another.`;

/** Words frequent in prose or speech of one language and rare in the other's. */
const COMMON: Record<Language, Set<string>> = {
  de: new Set('der die das und ist nicht ein eine einen dem den des mit auf für sich auch wird werden wenn dann noch nur oder aber wie bei zu im zum zur von sie es er ich du wir ja nein dich dir mir mich hat hast habe sind gibt kein keine jetzt schon bitte gerade läuft wer warum'.split(' ')),
  en: new Set('the and is not a of to with on for it its this that be are when then only or but how at from by they you we what which yes no please your my me have has there were does do'.split(' ')),
};

/**
 * The language a text of some sentences is written in, as far as its most common words tell (an
 * answer a walkthrough is to tell, a card's task, a sentence said in the conversation mode);
 * `undefined` where they tell none.
 */
export function writtenIn(text: string): Language | undefined {
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const hits = LANGUAGES.map((l) => words.filter((w) => COMMON[l].has(w)).length);
  const best = Math.max(...hits);
  return best && hits.filter((h) => h === best).length === 1 ? LANGUAGES[hits.indexOf(best)] : undefined;
}

/**
 * A text without what its writer quoted rather than wrote: code, quoted lines and passages in
 * quotation marks (a pasted bug report or log is in its author's language, not the owner's).
 */
export const ownWords = (text: string) =>
  quoting(
    text
      .replace(/```[\s\S]*?(```|$)/g, ' ')
      .replace(/`[^`\n]*`/g, ' ')
      .replace(/^\s*>.*$/gm, ' '),
  )
    .map((p) => (p.quoted ? ' ' : p.text))
    .join('');

/** Each opening quotation mark, with the marks that close it. */
const CLOSING: Record<string, string> = { '„': '“”', '“': '”', '"': '"', '«': '»', '»': '«' };

/**
 * A text cut into its own words and the passages it quotes, these without their outer quotation
 * marks. A passage may quote in turn (a card's title with a phrase in quotation marks in it: “Live
 * mode says “one moment” …”), and one not closed on its line stays the text's own.
 */
export function quoting(text: string): { text: string; quoted: boolean }[] {
  const parts: { text: string; quoted: boolean }[] = [];
  const open: string[] = [];
  let own = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\n') open.length = 0;
    else if (open.length && open.at(-1)!.includes(c)) {
      open.pop();
      if (open.length) continue;
      if (from - 1 > own) parts.push({ text: text.slice(own, from - 1), quoted: false });
      parts.push({ text: text.slice(from, i), quoted: true });
      own = i + 1;
    } else if (CLOSING[c]) {
      if (!open.length) from = i + 1;
      open.push(CLOSING[c]);
    }
  }
  if (own < text.length) parts.push({ text: text.slice(own), quoted: false });
  return parts;
}

/** What a prompt tells an agent whose work lands in a repository (or a folder without git) about the language of what lands there. */
export const repositoryLanguage = (repository: Language, folder = false) =>
  `What you ${folder ? 'write into the folder' : 'commit'} (code, comments, ${folder ? '' : 'commit messages, '}docs, plan docs, CLAUDE.md) is in ${LANGUAGE_NAMES[repository]}, whatever language the owner talks to you in.`;
