// The conversation mode, as its server (src/server/converse.ts) and its page (src/ui/converse.tsx)
// share it: what travels between them, and how Obeya reads words without a model.

import { version as vadVersion } from '@ricky0123/vad-web/package.json';
// by path: the package does not export it
import { version as ortVersion } from '../../node_modules/onnxruntime-web/package.json';
import type { Language } from './locale';

/** Where the server serves the voice activity detection and what it loads: under its versions, so that a browser takes no other version's from its cache. */
export const VAD_BASE = `/vad/${vadVersion}-${ortVersion}/`;

/** What the server tells the page, in order, as long as the conversation runs. */
export type ConverseEvent =
  /** The voice is being fetched, once: about this many megabytes. */
  | { type: 'installing'; mb: number }
  /** Everything is loaded. `greeting` and `bridge`: what Obeya says now, and where an answer is slow in coming (`wav`: base64). */
  | { type: 'ready'; greeting: { text: string; wav: string }; bridge: { text: string; wav: string } }
  /** The conversation ends: the usage limit, another window that took it over, or why it did not start. */
  | { type: 'over'; why: 'limit' | 'elsewhere' | 'noUv' | 'failed'; detail?: string }
  /** What the owner said counts, as turn `turn`. */
  | { type: 'heard'; turn: number; text: string }
  /** It was nothing (a cough), or with `turn` not meant for Obeya. */
  | { type: 'nothing'; turn?: number }
  /** Their words went on: to the agent of the card `title`, or without one to the Coordinator. */
  | { type: 'sent'; turn: number; title?: string }
  /** Obeya waits for a yes to `question`; null once it no longer does. */
  | { type: 'confirm'; question: string | null }
  /** A sentence of Obeya's; without `wav` the voice failed on it. `clip` counts them. */
  | { type: 'audio'; turn: number; clip: number; text: string; wav?: string }
  /** Obeya has said all it says in this turn. */
  | { type: 'end'; turn: number }
  /** Keeps the connection alive. */
  | { type: 'beat' };

/** What the page tells the server beside the owner's words. */
export type ConverseSignal =
  /** The owner began to speak. */
  | { type: 'speaking' }
  /** It was no speech after all. */
  | { type: 'quiet' }
  /** The utterance `draft` was all of it. */
  | { type: 'done'; draft: number }
  /** Nothing plays any more, everything up to clip `clip` being over. */
  | { type: 'idle'; clip: number }
  /** The owner heard the first of the answer `ms` after their last word. */
  | { type: 'sounded'; turn: number; ms: number };

/** An utterance as the page sends it: how long ago it ended and how long it was (ms), and what Obeya had begun to say when the owner spoke into it. */
export interface Spoken {
  ended: number;
  length: number;
  over?: string;
}

/** Where the owner's words go, as the answerer says with the tag its reply starts with. */
export interface Route {
  to: 'say' | 'agent' | 'obeya' | 'approve' | 'stop' | 'delete' | 'undo' | 'none';
  /** The number of the card to approve, stop or delete. */
  card?: number;
}

/** The tag a reply starts with, once enough of it is there (`whole`: there is no more); `rest` is what is spoken. */
export function routeOf(text: string, whole: boolean): { route: Route; rest: string } | null {
  const s = text.trimStart();
  if (!s) return null;
  // a reply that forgot its tag is an answer
  if (!s.startsWith('@')) return { route: { to: 'say' }, rest: s };
  const grave = /^@(approve|stop|delete)\s+K?\s?(\d+)(?=\D|$)/i.exec(s);
  if (grave && (whole || s.length > grave[0].length)) return { route: { to: grave[1]!.toLowerCase() as Route['to'], card: Number(grave[2]) }, rest: '' };
  const m = /^@(say|agent|obeya|undo|none)\b[\s:—-]*/i.exec(s);
  if (m && (whole || s.length > m[0].length)) return { route: { to: m[1]!.toLowerCase() as Route['to'] }, rest: s.slice(m[0].length) };
  return whole ? { route: { to: 'say' }, rest: s.replace(/^@\w*\s*/, '') } : null;
}

/** The sentences complete in `text` (`whole`: there is no more), and what remains of it. */
export function sentences(text: string, whole: boolean): { done: string[]; rest: string } {
  const done: string[] = [];
  let rest = text;
  for (;;) {
    // not after an ordinal or an abbreviation ("am 3. Mai", "z. B.")
    const m = /^([\s\S]*?(?:[^\d\s.][!?…]|(?:\p{L}{2}|[^\p{L}\d\s.])\.|\d[!?…]|\d{4}\.)["“”»)]?)\s+(?=\S)/u.exec(rest);
    if (!m || (m[1]!.trim().length < 4 && !whole)) break;
    done.push(m[1]!.trim());
    rest = rest.slice(m[0].length);
  }
  if (whole && rest.trim()) {
    done.push(rest.trim());
    rest = '';
  }
  return { done, rest };
}

// the recognition hears a short „Ja, bitte“ as English now and then ("Yeah, bitter")
const YES = /^(ja|yeah|yep|yes|yup|jo|jawohl|jep|genau|okay|ok|klar|sure|sicher|gerne?|bitte|please|do it|go ahead|mach(e)?( das| es)?|tu( das| es)?)(?!\p{L})/iu;
const NO = /(?<!\p{L})(nein|nee|nicht|stopp?|halt|abbrechen|warte|no|nope|don['’]t|not|cancel|wait)(?!\p{L})/iu;
/** Whether `text` is a clear yes or no to the question just read out; anything longer or unclear is neither. */
export function yesOrNo(text: string): boolean | null {
  const s = text.trim();
  if (NO.test(s)) return s.split(/\s+/).length <= 6 ? false : null;
  return YES.test(s) && s.split(/\s+/).length <= 6 ? true : null;
}

const TAKES_BACK = /^(nein,? |no,? )?(bitte |please )?((nimm|mach) (das|es) (bitte )?(wieder )?(zurück|rückgängig)|rückgängig( machen)?|undo( (that|it))?|take (that|it) back)(,? bitte|,? please)?[.!]?$/i;
/** Whether `text` takes back what was last passed on, in words that need no model. */
export const takesBack = (text: string) => TAKES_BACK.test(text.trim());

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

/** What Obeya says in the conversation in words of its own, in the language of its voice. */
export interface Lines {
  greeting: string;
  /** Where an answer is slow in coming. */
  bridge: string;
  toAgent: string;
  toObeya: string;
  which: string;
  undone: string;
  nothingToUndo: string;
  left: string;
  /** Said to a yes, as it begins to happen. */
  agreed: string;
  failed: string;
  again: string;
  limit: string;
  changed: (title: string) => string;
  confirm: string;
  /** The question before approving, stopping or deleting, what is said once it is done, and why it cannot be. */
  ask: Record<'approve' | 'stop' | 'delete', (title: string) => string>;
  done: Record<'approve' | 'stop' | 'delete', (title: string) => string>;
  refused: Record<'approve' | 'stop' | 'delete', (title: string) => string>;
}

export const LINES: Record<Language, Lines> = {
  de: {
    greeting: 'Ich höre zu.',
    bridge: 'Moment.',
    toAgent: 'Ist weitergegeben.',
    toObeya: 'Moment, ich kümmere mich darum.',
    which: 'Welche Karte meinst du?',
    undone: 'Ist zurückgenommen.',
    nothingToUndo: 'Da gibt es nichts mehr zurückzunehmen.',
    left: 'Gut, ich lasse es.',
    agreed: 'Gut, mache ich.',
    failed: 'Das ging leider nicht.',
    again: 'Das hat gerade nicht geklappt, sag es bitte noch einmal.',
    limit: 'Dein Claude-Limit ist erreicht. Ich schalte den Gesprächsmodus aus.',
    changed: (title) => `An „${title}“ hat sich gerade etwas geändert, deshalb habe ich nichts getan.`,
    confirm: 'Soll ich das wirklich tun?',
    ask: { approve: (t) => `Soll ich „${t}“ wirklich freigeben?`, stop: (t) => `Soll ich „${t}“ wirklich stoppen?`, delete: (t) => `Soll ich „${t}“ wirklich löschen?` },
    done: { approve: (t) => `„${t}“ ist freigegeben.`, stop: (t) => `„${t}“ ist gestoppt.`, delete: (t) => `„${t}“ ist gelöscht.` },
    refused: {
      approve: (t) => `„${t}“ wartet gerade nicht auf deine Freigabe.`,
      stop: (t) => `An „${t}“ arbeitet gerade niemand.`,
      delete: (t) => `„${t}“ kann ich nicht löschen, daran wurde schon gearbeitet.`,
    },
  },
  en: {
    greeting: 'I’m listening.',
    bridge: 'One moment.',
    toAgent: 'Passed on.',
    toObeya: 'One moment, I’ll see to it.',
    which: 'Which card do you mean?',
    undone: 'Taken back.',
    nothingToUndo: 'There is nothing left to take back.',
    left: 'All right, I’ll leave it.',
    agreed: 'All right, doing it.',
    failed: 'That did not work, sorry.',
    again: 'That did not work just now, please say it again.',
    limit: 'Your Claude limit is reached. I’m turning conversation mode off.',
    changed: (title) => `Something just changed on “${title}”, so I did nothing.`,
    confirm: 'Shall I really do that?',
    ask: { approve: (t) => `Shall I really approve “${t}”?`, stop: (t) => `Shall I really stop “${t}”?`, delete: (t) => `Shall I really delete “${t}”?` },
    done: { approve: (t) => `“${t}” is approved.`, stop: (t) => `“${t}” is stopped.`, delete: (t) => `“${t}” is deleted.` },
    refused: {
      approve: (t) => `“${t}” is not waiting for your approval right now.`,
      stop: (t) => `Nobody is working on “${t}” right now.`,
      delete: (t) => `I can’t delete “${t}”, it has been worked on already.`,
    },
  },
};
