// The conversation mode, as its server (src/server/converse.ts) and its page (src/ui/converse.tsx)
// share it: what travels between them, and how Obeya reads words without a model.

import { quotedAt } from './locale.ts';
import type { TalkRef } from './types';
// as default imports with their type named, so that Node loads this module too (the hero video's
// render imports it through owner.ts), not only Bun
import vadPackage from '@ricky0123/vad-web/package.json' with { type: 'json' };
// by path: the package does not export it
import ortPackage from '../../node_modules/onnxruntime-web/package.json' with { type: 'json' };

/** Where the server serves the voice activity detection and what it loads: under its versions, so that a browser takes no other version's from its cache. */
export const VAD_BASE = `/vad/${vadPackage.version}-${ortPackage.version}/`;

/** What the server tells the page, in order, as long as the conversation runs. */
export type ConverseEvent =
  /** A voice is being fetched, once: about this many megabytes. Before `ready`, the conversation's; after it, that of a language the owner turned to. */
  | { type: 'installing'; mb: number }
  /** The voice is no longer being fetched: it is there, or fetching it failed. */
  | { type: 'installed' }
  /** Everything is loaded. `greeting` and `bridge`: what Obeya says now, and where an answer is slow in coming (`wav`: base64). */
  | { type: 'ready'; greeting: { text: string; wav: string }; bridge: { text: string; wav: string } }
  /** What Obeya says where an answer is slow in coming, from now on: the owner turned to another language. Without `wav`, nothing until the next. */
  | { type: 'bridge'; text?: string; wav?: string }
  /** The conversation ends: the usage limit, another window that took it over, or why it did not start. */
  | { type: 'over'; why: 'limit' | 'elsewhere' | 'noUv' | 'failed'; detail?: string }
  /** What the owner said counts, as turn `turn` (`draft`: when accepted early on a likely end of sentence). */
  | { type: 'heard'; turn: number; text: string; draft?: number }
  /** It was nothing (a cough), or with `turn` not meant for Obeya. */
  | { type: 'nothing'; turn?: number }
  /** Their words went on: to the agent of the card `title`, or without one to the Coordinator; `shots`: with so many screenshots of the field. */
  | { type: 'sent'; turn: number; title?: string; shots?: number }
  /**
   * What of the field `key` went on with the words of turn `turn`: the page takes it out of the field
   * (the screenshots `images`, the typed `text`, the quote), as push-to-talk does.
   */
  | { type: 'took'; turn: number; key: string; images: string[]; text?: string; quote?: number | TalkRef }
  /**
   * What turn `turn` took from the field goes back into it: the words were refused (`text`: all of
   * them, spoken, as push-to-talk gives them back), or taken back before anybody read them (`text`:
   * the typed words alone).
   */
  | { type: 'back'; turn: number; text?: string; spoken?: true }
  /** Obeya waits for a yes to `question`; null once it no longer does. */
  | { type: 'confirm'; question: string | null }
  /**
   * A sentence of Obeya's; without `wav` the voice failed on it. `clip` counts them. `hold`: it only
   * bridges the wait for what follows ("One moment, I'll see to it."), which the page's own "One
   * moment." did already where it played in this turn. `by`: the model that wrote it, where one did.
   */
  | { type: 'audio'; turn: number; clip: number; text: string; wav?: string; hold?: true; by?: AnsweredBy }
  /** Obeya has said all it says in this turn. */
  | { type: 'end'; turn: number }
  /** The owner asked to see the card `card` (its id): the page opens it; null closes the open one. */
  | { type: 'open'; card: string | null }
  /** The owner asked to see another canvas (its id): the page goes there; `moved`: the conversation went along already. */
  | { type: 'canvas'; canvas: string; moved?: true }
  /** Keeps the connection alive. */
  | { type: 'beat' };

/**
 * The model that answers in the conversation mode (`via`: the cloud service it runs on), and where it
 * stands in for the one set up to answer first: that one's name, why it does not answer (`rate`: at
 * the service's rate limit; `limit`: at its usage limit; `error`: it failed; `key`: it refused the
 * key; `unavailable`: not set up or not logged in), and in how many ms it answers again, where known.
 */
export interface AnsweredBy {
  model: string;
  via?: string;
  standsIn?: { for: string; why: 'rate' | 'limit' | 'error' | 'key' | 'unavailable'; back?: number };
}

/** What the page tells the server beside the owner's words. */
export type ConverseSignal =
  /** The owner began to speak. */
  | { type: 'speaking' }
  /** It was no speech after all. */
  | { type: 'quiet' }
  /** The silence reached the short threshold: complete sentences may go ahead without waiting for `done`. */
  | { type: 'likely'; draft: number }
  /** The utterance `draft` was all of it. */
  | { type: 'done'; draft: number }
  /** Nothing plays any more, everything up to clip `clip` being over; `heard`: the last one the owner heard to its end. */
  | { type: 'idle'; clip: number; heard: number; /** How long ago (ms), as it waits for what was told before it. */ ago?: number }
  /** The owner heard the first of the answer `ms` after their last word. */
  | { type: 'sounded'; turn: number; ms: number }
  /** What stands in the field the conversation mode reads now (`Drafted`), or nothing. */
  | { type: 'field'; field: Drafted | null }
  /** The card open on the page now (its id), or none: Obeya tells by itself only of that one. */
  | { type: 'shown'; card: string | null };

/**
 * The draft of the field the owner's words would go out with by push-to-talk (the open card's,
 * Obeya's sidebar's, or the screenshots beside the microphone), as the page tells it: the answerer
 * decides what of it goes with the words, but for the screenshots pasted while the conversation mode
 * was on, which go with the next words passed on.
 */
export interface Drafted {
  /** The draft's name on the page (`card:<id>`, `obeya`, `mic`), to which what was taken is told. */
  key: string;
  text: string;
  /** The screenshots, by their ids. */
  images: string[];
  /** Of `images`, those pasted into the field since the page last told it, while it stayed in view (not there when the conversation began, nor in a field just opened). */
  pasted?: string[];
  /** The message the field quotes, which the words reply to: who wrote it and what. */
  quote?: { to: number | TalkRef; by: string; text: string };
}

/** What of the field goes with the owner's words: screenshots by their number (from 1), the typed text, the quote. */
export interface Take {
  shots: number[];
  text?: true;
  quote?: true;
}

/** An utterance as the page sends it: how long ago it ended and how long it was (ms), and what Obeya had begun to say when the owner spoke into it. */
export interface Spoken {
  ended: number;
  length: number;
  /** The last clip they had heard then, but for a last word. */
  heard?: number;
  over?: string;
}

/** Where the owner's words go, as the answerer says with the tag its reply starts with. */
export interface Route {
  to: 'say' | 'ask' | 'agent' | 'obeya' | 'approve' | 'stop' | 'delete' | 'open' | 'close' | 'canvas' | 'read' | 'usage' | 'speed' | 'undo' | 'wait' | 'none';
  /** The number of the card to approve, stop, delete, open or read. */
  card?: number;
  /** The name of the canvas to go to, as the answerer wrote it. */
  canvas?: string;
  /** With `agent`, `obeya` and `ask`: what of the owner's field goes with the words (`[1 2 text quote]` after the tag). */
  take?: Take;
}

/** The routes that pass the owner's words on, and with them what of the field they take. */
const TAKERS: Route['to'][] = ['agent', 'obeya', 'ask'];

/** What the brackets after a tag name: "1 2 text quote", "screenshot 1, typed text"; null where they hold other words (a remark of the answerer's). */
function takeOf(inside: string): Take | undefined | null {
  if (inside.replace(/\b(screenshots?|shots?|nos?|and|with|text|typed|quote|quoted|reply|none|nothing)\b|#|\d+|[\s,;.+&]/gi, '')) return null;
  const shots = [...new Set((inside.match(/\d+/g) ?? []).map(Number).filter((n) => n > 0))];
  const text = /\b(text|typed)\b/i.test(inside);
  const quote = /\b(quote|quoted|reply)\b/i.test(inside);
  return shots.length || text || quote ? { shots, ...(text ? { text: true as const } : {}), ...(quote ? { quote: true as const } : {}) } : undefined;
}

/** The tag a reply starts with, once enough of it is there (`whole`: there is no more); `rest` is what is spoken. */
export function routeOf(text: string, whole: boolean): { route: Route; rest: string } | null {
  const s = text.trimStart();
  if (!s) return null;
  // markup is no answer before it is clear what it is (`markupAt`)
  if (s.startsWith('<') && !whole) return null;
  // a reply that forgot its tag is an answer
  if (!s.startsWith('@')) return { route: { to: 'say' }, rest: s };
  const numbered = /^@(approve|stop|delete|open|read)\s+K?\s?(\d+)(?=\D|$)/i.exec(s);
  if (numbered && (whole || s.length > numbered[0].length)) {
    const to = numbered[1]!.toLowerCase() as Route['to'];
    // only what follows a card that opens is spoken
    return { route: { to, card: Number(numbered[2]) }, rest: to === 'open' ? s.slice(numbered[0].length).replace(/^[\s:—-]+/, '') : '' };
  }
  // the canvas's name in brackets or quotes, as it may hold spaces; what follows is spoken
  const canvas = /^@canvas\b[\s:—-]*(?:\[([^\]\n]*)\]|["“„«»]([^"“”„«»\n]*)["“”«»])[\s:—-]*/i.exec(s);
  if (canvas && (whole || s.length > canvas[0].length)) return { route: { to: 'canvas', canvas: (canvas[1] ?? canvas[2]!).trim() }, rest: s.slice(canvas[0].length) };
  // without them, the whole line names it
  if (/^@canvas\b/i.test(s)) return whole ? { route: { to: 'canvas', canvas: s.replace(/^@canvas\b[\s:—-]*/i, '').split('\n')[0]!.trim() }, rest: '' } : null;
  const m = /^@(say|ask|agent|obeya|close|usage|speed|undo|wait|none)\b[\s:—-]*/i.exec(s);
  if (m && (whole || s.length > m[0].length)) {
    const to = m[1]!.toLowerCase() as Route['to'];
    const after = s.slice(m[0].length);
    // what of the field goes with the words, in brackets: the route is known once they close
    const bracket = TAKERS.includes(to) ? /^\[([^\]]*)(\])?/.exec(after) : null;
    if (!bracket) return { route: { to }, rest: after };
    if (!bracket[2] && !whole) return null;
    const take = takeOf(bracket[1]!);
    if (take === null) return { route: { to }, rest: after };
    return { route: { to, ...(take ? { take } : {}) }, rest: after.slice(bracket[0].length).replace(/^[\s:—-]+/, '') };
  }
  return whole ? { route: { to: 'say' }, rest: s.replace(/^@\w*\s*/, '') } : null;
}

/** A tag written outside a quotation (a card's title may hold one). */
const TAG_IN = /(?<![\w@])@(?:say|ask|agent|obeya|approve|stop|delete|open|close|canvas|read|usage|speed|undo|wait|none)\b/gi;
/** Words in which the answerer talks about how it is to reply, instead of to the owner. */
const ABOUT_ITSELF = /\b(?:(?:wrong|correct|right|my) tag|(?:my|the system) (?:instructions|prompt)|system prompt|correct(?:ed)? (?:response|reply|answer|format)|correction:|meine Anweisungen|Systemprompt)/i;

/**
 * Whether in `sentence` the answerer starts over in the middle of its reply ("Wait, the tag must be
 * only @say …"): it writes another tag, or talks about its tags or instructions. Neither it nor what
 * follows is for the owner's ears.
 */
export function startsOver(sentence: string): boolean {
  for (const m of sentence.matchAll(TAG_IN)) if (!quotedAt(sentence, m.index)) return true;
  return ABOUT_ITSELF.test(sentence);
}

/** The tags still acted on after a reply's first words were spoken: they look something up or show something, and change nothing. */
const AFTER_WORDS: Route['to'][] = ['read', 'usage', 'speed', 'ask', 'open', 'close', 'canvas'];

/**
 * The tag the answerer settles on where it started over, in what it wrote from there on (`aside`):
 * the last it wrote of those safe to act on after words already spoken (`@read K3`), or none. One
 * that does something to a card or passes the owner's words on stays undone: the words before it
 * said something else.
 */
export function settledOn(aside: string): Route | undefined {
  let found: Route | undefined;
  for (const m of aside.matchAll(TAG_IN)) {
    if (quotedAt(aside, m.index)) continue;
    const from = aside.slice(m.index);
    const r = routeOf(from, true)?.route;
    // a canvas named without brackets takes the rest of its line, which is no name here
    if (r && AFTER_WORDS.includes(r.to) && (r.to !== 'canvas' || /^@canvas\b[\s:—-]*[[“"„«]/i.test(from))) found = r;
  }
  return found;
}

/** The markup of a tool call, or a model's special tokens, that a model with no tools writes as text now and then. */
const MARKUP = /<\/?(?:[\w-]+:)?(?:invoke|parameters?|function_calls|function_results|functions?|tool_calls?|tool_use|tool_results?|tool)\b|<\|[\w-]+\|>/i;

/** Where a reply turns into markup that is no words to speak (a tool call written as text), or -1. */
export const markupAt = (text: string): number => text.search(MARKUP);

/** Where a sentence may end: not after an ordinal or an abbreviation ("am 3. Mai", "z. B."). */
const SENTENCE_END = /(?:[^\d\s.][!?…]|(?:\p{L}{2}|[^\p{L}\d\s.])\.|\d[!?…]|\d{4}\.)(["“”»)]?)\s+(?=\S)/gu;

/**
 * The sentences complete in `text` (`whole`: there is no more), and what remains of it. None ends
 * inside a quotation: a card's title is read by the rules of its own language only where it is said
 * in one piece („Fix v2. Then ship“, „Warum hängt der Build?“).
 */
export function sentences(text: string, whole: boolean): { done: string[]; rest: string } {
  const done: string[] = [];
  let rest = text;
  for (;;) {
    const m = cut(rest, SENTENCE_END, 4, whole);
    if (!m) break;
    done.push(m.head.trim());
    rest = rest.slice(m.next);
  }
  if (whole && rest.trim()) {
    done.push(rest.trim());
    rest = '';
  }
  return { done, rest };
}

const CLAUSE_END = /[,:;]()\s+(?=\S)/g;

/**
 * The first clause of `text` where a long first sentence may start with it, so the voice begins
 * sooner: after a comma, colon or semicolon outside a quotation (a card's title, „Live mode: a
 * spoken yes …“, is said whole), with at least 12 characters before it.
 */
export function firstClause(text: string): { head: string; next: number } | undefined {
  return cut(text, CLAUSE_END, 13, false);
}

/**
 * The first place `end` matches in `text` outside a quotation (its first group: a closing mark
 * after the punctuation, which counts as outside), with at least `min` characters before it unless
 * `whole`: what comes before it and where what follows starts.
 */
function cut(text: string, end: RegExp, min: number, whole: boolean): { head: string; next: number } | undefined {
  end.lastIndex = 0;
  for (let m = end.exec(text); m; m = end.exec(text)) {
    const at = m.index + m[0].length - m[0].replace(/^[^\s]*/, '').length;
    const mark = at - m[1]!.length - 1;
    if (quotedAt(text, mark)) continue;
    const head = text.slice(0, at);
    if (head.trim().length < min && !whole) {
      if (end === CLAUSE_END) continue;
      return undefined;
    }
    return { head, next: m.index + m[0].length };
  }
  return undefined;
}

// the recognition hears a short „Ja, bitte“ as English now and then ("Yeah, bitter")
const AGREES = "ja|yeah|yep|yes|yup|jo|jawohl|jep|genau|okay|ok|klar|sure|sicher|natürlich|absolut(?:ely)?|definitely|of course|gerne?|(?:please )?do (?:it|that|so)|go ahead|(?:bitte )?(?:mache?|tu) (?:das|es)";
const POLITE = 'bitte|bitter|please|doch|das|that|it|gerne?|mal|then|dann';
/** Nothing but agreement, from its first word to its last. */
const YES = new RegExp(`^(?:${POLITE} )?(?:${AGREES})(?: (?:${AGREES}|${POLITE}))*$`, 'iu');
const NO = /(?<!\p{L})(nein|nee|nicht|stopp?|halt|abbrechen|warte|no|nope|don['’]t|not|cancel|wait)(?!\p{L})/iu;
/** Naming the very action asked about agrees to it; naming another does not. */
const NAMES: Record<string, RegExp> = {
  approve: /(?<!\p{L})(?:approve (?:it|that)|gib (?:es |sie |das |ihn )?frei)(?!\p{L})/giu,
  stop: /(?<!\p{L})(?:stop|stoppe?) (?:it|that|es|das|ihn|sie)(?!\p{L})/giu,
  delete: /(?<!\p{L})(?:delete (?:it|that)|lösche? (?:es|das|ihn|sie))(?!\p{L})/giu,
};
/**
 * Whether `text` is a clear yes or no to the question just read out. A yes with anything else in it is
 * none („Ja, aber später“, "Please keep it"): it would do what cannot be taken back. `acts`: what the
 * question was about, so that "Yes, stop it" agrees to stopping, and is a no to approving.
 */
export function yesOrNo(text: string, acts: readonly string[] = []): boolean | null {
  const named = acts.length > 0 && acts.every((a) => a === acts[0]) ? NAMES[acts[0]!] : undefined;
  const s = named ? text.trim().replace(named, 'do it') : text.trim();
  if (NO.test(s)) return s.split(/\s+/).length <= 6 ? false : null;
  return !s.includes('?') && YES.test(s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()) ? true : null;
}

const TAKES_BACK = /^(nein,? |no,? )?(bitte |please )?((nimm|mach) (das|es) (bitte )?(wieder )?(zurück|rückgängig)|rückgängig( machen)?|undo( (that|it))?|take (that|it) back)(,? bitte|,? please)?[.!]?$/i;
/** Whether `text` takes back what was last passed on, in words that need no model. */
export const takesBack = (text: string) => TAKES_BACK.test(text.trim());

/** Trailing words that usually mean the owner paused in the middle of a sentence to think. */
const DANGLING = new Set([
  'und', 'oder', 'aber', 'denn', 'weil', 'dass', 'ob', 'für', 'mit', 'von', 'zu', 'bei', 'auf', 'in', 'an', 'aus', 'nach', 'über', 'unter', 'um', 'als', 'wie', 'wenn', 'falls', 'also', 'äh', 'ähm', 'hm', 'der', 'die', 'das', 'ein', 'eine', 'einen', 'einem', 'einer', 'dem', 'den', 'des',
  'and', 'or', 'but', 'because', 'that', 'if', 'for', 'with', 'from', 'to', 'at', 'on', 'of', 'by', 'about', 'as', 'like', 'so', 'um', 'uh', 'the', 'a', 'an',
]);

/**
 * Words no sentence ends on, though the speech recognition puts a full stop after them where the
 * owner paused to think ("Tell the new task that it shall analyze the."). Left out: those that end
 * one now and then ("Schalt es ein.", "Plan A.", "Ist gut, oder?").
 */
const NEVER_LAST = new Set([
  'the', 'and', 'because', 'my', 'your', 'our', 'their', 'uh', 'um', 'uhm', 'erm',
  'und', 'weil', 'dass', 'ob', 'eine', 'einen', 'einem', 'einer', 'eines', 'des', 'mein', 'meine', 'meinen', 'meinem', 'meiner', 'dein', 'deine', 'deinen', 'deinem', 'deiner', 'äh', 'ähm',
]);
/** And those that end none where the speech recognition put no full stop after them either. */
const UNFINISHED = new Set(['a', 'or', 'but', 'if', 'than', 'oder', 'aber', 'wenn', 'als']);

/**
 * Whether the owner plainly broke off in the middle of a sentence, so sure that no model needs to
 * tell: the rest is still to come, and nothing is to be answered or passed on before it.
 */
export function brokenOff(text: string): boolean {
  const s = text.trim();
  if (/[?!]["“”»)]?$/.test(s)) return false;
  const last = words(s).at(-1);
  if (!last) return false;
  return NEVER_LAST.has(last) || (!/[.…]["“”»)]?$/.test(s) && UNFINISHED.has(last));
}

/**
 * Whether a transcribed utterance looks like a finished sentence or short answer, so Obeya may
 * begin speaking after the short silence threshold instead of waiting the full pause.
 */
export function sentenceComplete(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  if (yesOrNo(s) !== null || takesBack(s)) return true;
  if (/\.{2,}$|…$/.test(s) || !/[.!?]["“”»)]?$/.test(s)) return false;
  const last = words(s).at(-1);
  return !!last && !DANGLING.has(last);
}

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Whether what the microphone heard is Obeya itself, out of the loudspeakers: most of its words come
 * in the same order in what Obeya was saying (`over`). A yes or no is always the owner's.
 */
export function ownVoice(heard: string, over: string): boolean {
  const a = words(heard);
  const b = words(over);
  if (!a.length || !b.length || yesOrNo(heard) !== null) return false;
  // the longest common subsequence: the recognition drops or mishears a word of an echo now and then
  let row = new Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    const next = [0];
    for (let j = 0; j < b.length; j++) next.push(x === b[j] ? row[j]! + 1 : Math.max(row[j + 1]!, next[j]!));
    row = next;
  }
  return row[b.length]! / a.length >= 0.75;
}
