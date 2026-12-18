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
 * Common words that speakers of either language also say in the other, and speech recognition swaps
 * for their counterpart (it writes a German „Und“ as "And"): alone, they tell no turn to a language.
 */
const LOOSE = new Set(['and', 'und', 'yes', 'ja', 'no', 'nein']);

/**
 * The language of words said to Obeya, typed or spoken, in a talk that was in `talk` until then
 * (design: Language in Voice): as `writtenIn`, but a word or two whose language only one of `LOOSE`
 * tells ("And release." for a misheard „Und Release“, "Yes." in a German talk) do not turn the talk
 * to it: such words count as in the talk's language. `undefined` where the words tell none.
 */
export function spokenIn(text: string, talk: Language | undefined): Language | undefined {
  const language = writtenIn(text);
  if (!language || !talk || language === talk) return language;
  const lower = text.toLowerCase();
  const signs = (lower.match(/\p{L}+/gu) ?? []).filter((w) => COMMON[language].has(w));
  const words = lower.match(/[\p{L}'’]+/gu)?.length ?? 0;
  return words < 3 && signs.length === 1 && LOOSE.has(signs[0]!) ? talk : language;
}

/** The language a talk is in after the owner's words `said` (oldest first), begun in `start`. */
export const talkedIn = (said: readonly string[], start: Language): Language => said.reduce<Language>((talk, s) => spokenIn(ownWords(s), talk) ?? talk, start);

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

/** The marks that open a quotation, and those that close one: a model mixes them („Login page" for „Login page“). */
const OPENS = '„“"«»';
const CLOSES = '“”"»«';
const SPACE = /\s/;
/** What may stand before a quotation mark that opens, besides a space: a bracket, a dash, another such mark. */
const BEFORE_OPEN = /[([{\-–—/„“”"«»]/;
/** What may follow one that closes, besides a space: punctuation, a bracket, a dash, another such mark. */
const AFTER_CLOSE = /[.,;:!?…)\]}\-–—/„“”"«»]/;

/**
 * Where `text`'s quotations open and close, of the marks before `end`: a mark opens where a word
 * follows it, and closes where one stands before it, as a writer sets them, whichever of the marks
 * they took. `open`: those still open at `end`, on its line.
 */
function quotations(text: string, end = text.length): { found: { open: number; close: number }[]; open: number[] } {
  const found: { open: number; close: number }[] = [];
  const open: number[] = [];
  for (let i = 0; i < end; i++) {
    const c = text[i]!;
    if (c === '\n') open.length = 0;
    if (!OPENS.includes(c) && !CLOSES.includes(c)) continue;
    const before = text[i - 1];
    const after = text[i + 1];
    const closes = before !== undefined && !SPACE.test(before) && (after === undefined || SPACE.test(after) || AFTER_CLOSE.test(after));
    const opens = after !== undefined && !SPACE.test(after) && (before === undefined || SPACE.test(before) || BEFORE_OPEN.test(before));
    if (open.length && CLOSES.includes(c) && closes) {
      const at = open.pop()!;
      if (!open.length) found.push({ open: at, close: i });
    } else if (OPENS.includes(c) && opens) open.push(i);
  }
  return { found, open };
}

/**
 * Whether `at` in `text` lies inside a quotation, as far as `text` goes: one opened before it and not
 * closed before it on its line. One opened more than `reach` characters before counts as none (a
 * stray mark, never closed, would hold back all that follows).
 */
export function quotedAt(text: string, at: number, reach = 200): boolean {
  const [first] = quotations(text, at).open;
  return first !== undefined && at - first <= reach;
}

/**
 * A text cut into its own words and the passages it quotes, these without their outer quotation
 * marks. A passage may quote in turn (a card's title with a phrase in quotation marks in it: “Live
 * mode says “one moment” …”), and one not closed on its line stays the text's own.
 */
export function quoting(text: string): { text: string; quoted: boolean }[] {
  const parts: { text: string; quoted: boolean }[] = [];
  let own = 0;
  for (const q of quotations(text).found) {
    if (q.open > own) parts.push({ text: text.slice(own, q.open), quoted: false });
    parts.push({ text: text.slice(q.open + 1, q.close), quoted: true });
    own = q.close + 1;
  }
  if (own < text.length) parts.push({ text: text.slice(own), quoted: false });
  return parts;
}

/** What a prompt tells an agent whose work lands in a repository (or a folder without git) about the language of what lands there. */
export const repositoryLanguage = (repository: Language, folder = false) =>
  `What you ${folder ? 'write into the folder' : 'commit'} (code, comments, ${folder ? '' : 'commit messages, '}docs, plan docs, CLAUDE.md) is in ${LANGUAGE_NAMES[repository]}, whatever language the owner talks to you in.`;
