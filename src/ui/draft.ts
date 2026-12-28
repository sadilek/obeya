// What the owner is about to say or write, one draft per field: the text, the screenshots, the
// options picked for the questions above it and (in `reply.ts`) the message it replies to. The field of the open card and the one in Obeya's sidebar
// keep theirs here rather than in the field itself, so the microphone sends what stands in the field
// and dictates into it, and a draft outlives closing the card. Without a field to speak to, the
// screenshots for the next recording lie beside the microphone, in a draft of their own (`MIC`).
// These drafts (text, screenshots, picks, the message replied to) are written down per tab and canvas (`keepDrafts`), so they outlive a page load too:
// switching to another canvas and back, or a restart. So are the marks on screenshots (`Markup`).

import type { ChangeRoute } from '../core/types';
import { useEffect, useLayoutEffect, useSyncExternalStore } from 'react';
import type { Mark } from './marks';
import type { Reply } from './reply';
import { readJson, type Store, writeJson } from './stored';
import { signal } from '../core/signal';

export interface Draft {
  text: string;
  images: string[];
  /** Screenshots still uploading. */
  uploading: number;
  /** The screenshots whose marked version is still uploading, to take their place. */
  marking: string[];
  error: string;
  /** A recording dictated into the field: while the owner speaks, then while Whisper writes it down. */
  dictation: '' | 'listening' | 'writing';
  /** What the field says about the last dictation: nothing was heard, say. */
  note: string;
  /** The options picked for each of the questions above the field, and which questions they are (`questionsKey`). */
  picks?: Picks;
  /** The message the words reply to (`reply.ts`). */
  reply?: Reply;
  /** On a review card: what the owner decided for its findings, by number, which goes with the words. */
  findings?: Record<string, ChangeRoute>;
  /** On a review card: what the owner wrote on single findings, by number, which goes with the words. */
  comments?: Record<string, string>;
  /** The paths of dropped files among the words (`insertFiles`), which go back beside the microphone with the screenshots (`moveFiles`). */
  files?: string[];
  /** Texts pasted outside a text field among the words (`insertPasted`): beside the microphone they show apart from the paths, and they move with them (`moveFiles`). */
  pasted?: string[];
  /** The path of the file a paste too long for a message went into (`textAsFile`): while it stands in the words, the field says why. */
  pastedAsFile?: string;
  /**
   * Words were dictated into the field (`dictate`), also where the owner edited or extended them by
   * hand since: the text goes out as spoken, read as speech recognition may have written it. Gone
   * with the text.
   */
  dictated?: true;
}

export interface Picks {
  of: string;
  picks: string[][];
}

/** Which questions picks belong to: they count only while the same questions stand. */
export const questionsKey = (questions: unknown[]) => JSON.stringify(questions);

type Kept = Pick<Draft, 'text' | 'images' | 'picks' | 'reply' | 'files' | 'pasted' | 'findings' | 'comments' | 'pastedAsFile' | 'dictated'>;
const keptOf = ({ text, images, picks, reply, files, pasted, findings, comments, pastedAsFile, dictated }: Draft): Kept | null => {
  const picked = picks?.picks.some((p) => p.length) ? picks : undefined;
  const decided = findings && Object.keys(findings).length ? findings : undefined;
  const said = comments && Object.values(comments).some((c) => c.trim()) ? comments : undefined;
  const standing = filesIn(text, files);
  const texts = filesIn(text, pasted);
  return text.trim() || images.length || picked || reply || decided || said
    ? { text, images, ...(picked ? { picks: picked } : {}), ...(reply ? { reply } : {}), ...(standing.length ? { files: standing } : {}), ...(texts.length ? { pasted: texts } : {}), ...(decided ? { findings: decided } : {}), ...(said ? { comments: said } : {}), ...(pastedAsFile && text.includes(pastedAsFile) ? { pastedAsFile } : {}), ...(dictated && text.trim() ? { dictated } : {}) }
    : null;
};

const EMPTY: Draft = { text: '', images: [], uploading: 0, error: '', dictation: '', note: '', marking: [] };

/** The draft of a card's field. */
export const cardDraft = (id: string) => `card:${id}`;
/** The draft of the field in Obeya's sidebar. */
export const OBEYA_DRAFT = 'obeya';
/** The draft of the field under Obeya's conversation of a canvas, in the phone view, which shows every canvas. */
export const obeyaDraft = (canvas: string) => `${OBEYA_DRAFT}:${canvas}`;
/** The screenshots beside the microphone, where no field is spoken to. */
export const MIC_DRAFT = 'mic';
/** The field of the draft for Obeya's makers (`wish.tsx`). */
export const WISH_DRAFT = 'wish';

const drafts = new Map<string, Draft>();
/** The text field of each draft on the page. */
const fields = new Map<string, HTMLTextAreaElement>();
/** The fields that take no screenshots. */
const noImages = new Set<string>();
/** The fields where Enter does not send what is written (a task's text, say). */
const noEnter = new Set<string>();
/** Where the cursor stood when a dictation started, for when the field has lost it by the time the words come. */
const carets = new Map<string, [number, number]>();
/** Where the cursor stood when the field on the page last lost it, for a quote put in from the conversation (`cite`). */
const left = new Map<string, number>();
const draftsChanged = signal();
const changed = draftsChanged.emit;
const subscribe = draftsChanged.on;

/** The drafts that last beyond their field: the cards', the sidebar's (the phone view's per canvas) and the microphone's, not those of a field of its own. */
const lasting = (key: string) => key.startsWith('card:') || toObeya(key) || key === MIC_DRAFT || key === WISH_DRAFT;
const storeKey = (canvas: string) => `obeya-drafts-${canvas}`;
const markupsKey = (canvas: string) => `obeya-markups-${canvas}`;
/** The store and canvas the drafts are written down for. */
export type DraftsHome = { store: Store; canvas: string } | null;
let kept: DraftsHome = null;

/**
 * A screenshot the owner marked in a field: the original and the marks on it, by the id of the
 * marked image that the field holds in its place. Reopened, the original shows with its marks
 * still apart, to undo them; the agent gets the marked image.
 */
export interface Markup {
  original: string;
  marks: Mark[];
}
/** The latest markups, any field's (a planned card's task too): the newest last. */
const markups = new Map<string, Markup>();
/** How many markups are kept: the newest, more than the fields open at a time hold. */
const KEPT_MARKUPS = 100;

export const markupOf = (id: string): Markup | undefined => markups.get(id);

/** Keeps the marks of the marked image `id`, or forgets them (`null`). */
export function setMarkup(id: string, markup: Markup | null) {
  markups.delete(id);
  if (markup) markups.set(id, markup);
  for (const old of markups.keys()) if (markups.size > KEPT_MARKUPS) markups.delete(old);
  if (kept) writeJson(kept.store, markupsKey(kept.canvas), markups.size ? Object.fromEntries(markups) : null);
}

/**
 * Takes back the canvas's drafts that `store` kept (the phone view's, which shows every canvas, under
 * a name of its own) and writes them down there from now on, text,
 * screenshots, picks and the message replied to, whenever they change, and the marks on the screenshots. Called
 * again for the same canvas, it changes nothing; for another (a switch of canvas in the same page), that canvas's
 * drafts take the place of the one's before, which are written down already.
 */
export function keepDrafts(store: Store, canvas: string) {
  if (kept?.store === store && kept.canvas === canvas) return;
  const switched = !!kept;
  if (switched) {
    for (const key of [...drafts.keys()]) if (lasting(key)) drafts.delete(key);
    markups.clear();
  }
  kept = { store, canvas };
  // what was written down is pruned by `keptOf` already
  for (const [key, saved] of Object.entries(readJson<Record<string, Kept>>(store, storeKey(canvas)) ?? {})) if (!drafts.has(key)) drafts.set(key, { ...EMPTY, ...saved });
  for (const [id, m] of Object.entries(readJson<Record<string, Markup>>(store, markupsKey(canvas)) ?? {})) if (!markups.has(id)) markups.set(id, m);
  subscribe(writeDown);
  if (switched) changed();
}

function writeDown() {
  if (!kept) return;
  const out: Record<string, Kept> = {};
  for (const [key, d] of drafts) {
    const k = lasting(key) && keptOf(d);
    if (k) out[key] = k;
  }
  writeJson(kept.store, storeKey(kept.canvas), Object.keys(out).length ? out : null);
}

export const draftOf = (key: string): Draft => drafts.get(key) ?? EMPTY;
/** Whether the draft holds anything the owner entered and has not sent: what a reload would keep of it. */
export const drafted = (key: string) => !!keptOf(draftOf(key));

/** `d` changed by `change`: words dictated into it count only while it has words. */
function changedDraft(d: Draft, change: Partial<Draft> | ((d: Draft) => Partial<Draft>)): Draft {
  const { dictated, ...next } = { ...d, ...(typeof change === 'function' ? change(d) : change) };
  return dictated && next.text.trim() ? { ...next, dictated } : next;
}

export function updateDraft(key: string, change: Partial<Draft> | ((d: Draft) => Partial<Draft>)) {
  drafts.set(key, changedDraft(draftOf(key), change));
  changed();
}

/** Where the drafts are kept now, for what comes back to a draft later (an upload that arrives). */
export const draftsHome = (): DraftsHome => kept;
/** Whether `home` is where the drafts are kept now: the same canvas, also after a switch away and back. */
const keptAt = (home: NonNullable<DraftsHome>) => home.store === kept?.store && home.canvas === kept.canvas;

/**
 * `updateDraft` for the drafts kept at `home`: where the page has switched to another canvas since,
 * the change goes into what the canvas left behind has written down, not into a draft of the one
 * shown now; a draft that lasts no longer than its field is gone with it.
 */
export function updateDraftAt(home: DraftsHome, key: string, change: Partial<Draft> | ((d: Draft) => Partial<Draft>)) {
  if (!home || keptAt(home)) return updateDraft(key, change);
  if (!lasting(key)) return;
  const saved = readJson<Record<string, Kept>>(home.store, storeKey(home.canvas)) ?? {};
  const d = { ...EMPTY, ...saved[key] };
  const k = keptOf(changedDraft(d, change));
  if (k) saved[key] = k;
  else delete saved[key];
  writeJson(home.store, storeKey(home.canvas), Object.keys(saved).length ? saved : null);
}

/**
 * Words the owner took back before anyone read them go back into the draft, with their
 * screenshots, when it is empty; else they are gone, as the newer words in it count.
 */
export function giveBack(key: string, text: string, images: string[] = []) {
  const d = draftOf(key);
  if (d.text.trim() || d.images.length || d.uploading) return;
  updateDraft(key, { text, images });
}

/**
 * Words Obeya did not take go back into the draft with their screenshots, before what the owner
 * wrote or added there meanwhile, so neither is lost. `spoken`: they were spoken, and the draft goes
 * out as spoken.
 */
export function putBack(key: string, text: string, images: string[] = [], spoken = false) {
  updateDraft(key, (d) => ({
    text: [text, d.text].filter((x) => x.trim()).join(/\n/.test(text) ? '\n\n' : ' '),
    images: [...images, ...d.images.filter((id) => !images.includes(id))],
    ...(spoken ? { dictated: true as const } : {}),
  }));
}

/** Whether the draft's field speaks to Obeya, as the microphone does without one: the sidebar's, the phone view's under Obeya's conversation. */
export const toObeya = (key: string) => key === OBEYA_DRAFT || key.startsWith(`${OBEYA_DRAFT}:`);

/** The screenshots of draft `from` go into draft `to`, after those it has. */
export function moveImages(from: string, to: string) {
  const { images } = draftOf(from);
  if (!images.length || from === to) return;
  updateDraft(to, (d) => ({ images: [...d.images, ...images.filter((id) => !d.images.includes(id))] }));
  updateDraft(from, { images: [] });
}

/**
 * The paths of dropped files and the texts pasted outside a field that still stand in draft `from`'s
 * text leave it and go after the words of draft `to`, beside the microphone; the words the owner
 * wrote around them stay.
 */
export function moveFiles(from: string, to: string) {
  const { text, files, pasted, pastedAsFile } = draftOf(from);
  if ((!files && !pasted) || from === to) return;
  const moving = filesIn(text, files);
  const texts = filesIn(text, pasted);
  const asFile = pastedAsFile && moving.includes(pastedAsFile) ? { pastedAsFile } : {};
  updateDraft(from, { text: withoutPasted(withoutWords(text, moving), texts), files: [], pasted: [], ...(asFile.pastedAsFile ? { pastedAsFile: undefined } : {}) });
  if (moving.length) updateDraft(to, (d) => ({ text: appended(d.text, moving.join(' ')), ...asFile }));
  insertPasted(to, texts);
}

/** Forgets a draft whose field is gone for good. */
export function dropDraft(key: string) {
  if (drafts.delete(key)) changed();
}

/** Settles once nothing more is uploading into the draft: a screenshot or a file's path still on its way goes with it. */
export function uploaded(key: string): Promise<void> {
  return new Promise((done) => {
    if (!draftOf(key).uploading) return done();
    const off = subscribe(() => {
      if (draftOf(key).uploading) return;
      off();
      done();
    });
  });
}

/** The draft, live. */
export const useDraft = (key: string): Draft => useSyncExternalStore(subscribe, () => draftOf(key));
/** Whether there is a draft under `key` at all, even an empty one (until `dropDraft`). */
export const hasDraft = (key: string): boolean => drafts.has(key);
/** Whether there is a draft under `key` at all, even an empty one (until `dropDraft`), live. */
export const useDrafting = (key: string): boolean => useSyncExternalStore(subscribe, () => drafts.has(key));

/**
 * Makes `el` the text field of the draft while it is on the page; `images`: whether it takes
 * screenshots; `on`: whether the field shows, where it comes and goes; `sends`: whether Enter sends
 * what is written in it.
 */
export function useDraftField(key: string, el: () => HTMLTextAreaElement | null, images: boolean, on = true, sends = true) {
  // a field shown afresh has its cursor behind its text, where a quote put in before it showed
  // ends: the browser would put it before the text once the field gets the focus (the phone's
  // panel, which a quote brings up). Before the page draws, so that nothing focuses it sooner.
  useLayoutEffect(() => {
    const f = el();
    if (f && f !== document.activeElement) f.setSelectionRange(f.value.length, f.value.length);
  }, [key, on]);
  useEffect(() => {
    const f = el();
    if (!f) return;
    fields.set(key, f);
    if (!images) noImages.add(key);
    if (!sends) noEnter.add(key);
    changed();
    const blur = () => left.set(key, f.selectionEnd);
    f.addEventListener('blur', blur);
    return () => {
      f.removeEventListener('blur', blur);
      if (fields.get(key) !== f) return;
      // a field shown afresh has no cursor yet: a quote goes at its end
      left.delete(key);
      fields.delete(key);
      noImages.delete(key);
      noEnter.delete(key);
      changed();
    };
  }, [key, images, on, sends]);
}

/** Whether Enter sends what is written in the draft's field. */
export const sendsWithEnter = (key: string) => !noEnter.has(key);

/** Whether screenshots may go into the draft: its field takes them, or it has none. */
export const takesImages = (key: string) => !noImages.has(key);

/** Whether the draft has its field on the page, live. */
export const useFieldOn = (key: string | null) => useSyncExternalStore(subscribe, () => !!key && fields.has(key));
export const fieldOn = (key: string) => fields.has(key);
/** The draft a recording goes out with: `key`'s where its field is on the page, else the screenshots beside the microphone. */
export const fieldOrMic = (key: string | null) => (key && fields.has(key) ? key : MIC_DRAFT);

/** The draft whose field has the cursor, if any. */
export function focusedDraft(): string | null {
  for (const [key, el] of fields) if (el === document.activeElement) return key;
  return null;
}

/** The draft whose field has the cursor, live. */
export const useFocusedDraft = () =>
  useSyncExternalStore((fn) => {
    const off = subscribe(fn);
    addEventListener('focusin', fn);
    addEventListener('focusout', fn);
    return () => {
      off();
      removeEventListener('focusin', fn);
      removeEventListener('focusout', fn);
    };
  }, focusedDraft);

/** A dictation into the draft begins: its field is marked, and the cursor's place kept. */
export function beginDictation(key: string) {
  const el = fields.get(key);
  if (el) carets.set(key, [el.selectionStart, el.selectionEnd]);
  updateDraft(key, { dictation: 'listening', note: '' });
}

/** `words` with a space before and after where the text beside them has none. */
const spaced = (before: string, words: string, after: string) => `${before && !/\s$/.test(before) ? ' ' : ''}${words}${after && !/^\s/.test(after) ? ' ' : ''}`;

/**
 * Words dictated into the draft, at the cursor: typed into the field as if by hand while it has the
 * focus (⌘Z takes them back), else where the cursor stood. A space parts them from the words beside them.
 * A field still on the page gets them as typed words, whether its text is the draft's or its own (a
 * task's text, a rule's). The draft is `dictated` from then on.
 */
export function dictate(key: string, words: string) {
  const el = fields.get(key);
  const text = el?.value ?? draftOf(key).text;
  const focused = !!el && el === document.activeElement;
  const [start, end] = focused ? [el.selectionStart, el.selectionEnd] : ((carets.get(key) ?? [text.length, text.length]).map((n) => Math.min(n, text.length)) as [number, number]);
  carets.delete(key);
  const before = text.slice(0, start);
  const after = text.slice(end);
  const piece = spaced(before, words, after);
  if (focused) typeInto(el, piece);
  else if (el) {
    setText(el, piece, start, end);
  } else updateDraft(key, { text: before + piece + after });
  updateDraft(key, { dictated: true });
}

/**
 * Words put into the draft, a dropped file's path, say: at the cursor while the field has it, typed
 * in as by hand (⌘Z takes them back), else where the cursor stood when the field lost it, or at the
 * end. The focus stays where it is: the microphone sends what it was dropped on rather than dictating into the field.
 */
export function insert(key: string, words: string) {
  const el = fields.get(key);
  if (el && el === document.activeElement) return typeAtCursor(el, words);
  // the draft, not the field, which shows a path put in just before only once React has drawn it
  const { text } = draftOf(key);
  const at = Math.min(left.get(key) ?? text.length, text.length);
  const piece = spaced(text.slice(0, at), words, text.slice(at));
  // the next ones go after it, as typed ones would
  if (left.has(key)) left.set(key, at + piece.length);
  updateDraft(key, { text: text.slice(0, at) + piece + text.slice(at) });
}

/** The paths of dropped files (`words`, as put in by `pathWord`) put into the draft as `insert` puts words in, and known there as files' (`moveFiles`). */
export function insertFiles(key: string, words: string[]) {
  if (!words.length) return;
  insert(key, words.join(' '));
  updateDraft(key, (d) => ({ files: [...(d.files ?? []), ...words] }));
}

/** `insertFiles` for the drafts kept at `home`: after a switch of canvas, at the end of the draft the canvas left behind has written down (`updateDraftAt`). */
export function insertFilesAt(home: DraftsHome, key: string, words: string[]) {
  if (!home || keptAt(home)) return insertFiles(key, words);
  if (!words.length) return;
  updateDraftAt(home, key, (d) => ({ text: d.text + spaced(d.text, words.join(' '), ''), files: [...(d.files ?? []), ...words] }));
}

/** `insert` for the drafts kept at `home`: after a switch of canvas, at the end of the draft the canvas left behind has written down. */
export function insertAt(home: DraftsHome, key: string, words: string) {
  if (!home || keptAt(home)) return insert(key, words);
  updateDraftAt(home, key, (d) => ({ text: appended(d.text, words) }));
}

/** Paths of files put at the end of the draft at `home`, in a paragraph of their own, as a text pasted outside a field goes in (`insertPasted`), and known there as files'. */
export function insertFilesAfter(home: DraftsHome, key: string, words: string[]) {
  if (!words.length) return;
  updateDraftAt(home, key, (d) => ({ text: paragraphAfter(d.text, words.join(' ')), files: [...(d.files ?? []), ...words] }));
}

/** `insertPasted` for the drafts kept at `home`: after a switch of canvas, into the draft the canvas left behind has written down. */
export function insertPastedAt(home: DraftsHome, key: string, texts: string[]) {
  if (!home || keptAt(home)) return insertPasted(key, texts);
  texts = texts.map((s) => s.trim()).filter(Boolean);
  if (texts.length) updateDraftAt(home, key, (d) => ({ text: texts.reduce(paragraphAfter, d.text), pasted: [...(d.pasted ?? []), ...texts] }));
}

/** `text` with `piece` after it, in a paragraph of its own. */
const paragraphAfter = (text: string, piece: string) => (text.trim() ? `${text.replace(/\s+$/, '')}\n\n${piece}` : piece);

/**
 * Texts pasted outside a text field put into the draft, each at its end in a paragraph of its own,
 * and known there as pasted (`moveFiles`, `pastedIn`). A field on the page gets them as typed words,
 * whether its text is the draft's or its own; the focus stays where it is, so the microphone sends
 * them with what is said next.
 */
export function insertPasted(key: string, texts: string[]) {
  texts = texts.map((s) => s.trim()).filter(Boolean);
  if (!texts.length) return;
  const el = fields.get(key);
  const before = el?.value ?? draftOf(key).text;
  const after = texts.reduce(paragraphAfter, before);
  if (el) setText(el, after.slice(before.length), before.length, before.length);
  updateDraft(key, (d) => ({ ...(el ? {} : { text: after }), pasted: [...(d.pasted ?? []), ...texts] }));
}

/** The draft's text as `insertPasted` would leave it with `text` pasted outside a field. */
export const withPasted = (key: string, text: string) => paragraphAfter(fields.get(key)?.value ?? draftOf(key).text, text.trim());

/** The texts pasted outside a field that still stand in the draft's words, each once. */
export const pastedIn = ({ text, pasted }: Pick<Draft, 'text' | 'pasted'>) => filesIn(text, pasted);

/** `text` without the pasted `texts`, each where it first stands, with the space that parted it from the words after it, or at the end from those before. */
export function withoutPasted(text: string, texts: string[]) {
  for (const p of texts) {
    const i = wordAt(text, p);
    if (i < 0) continue;
    let [start, end] = [i, i + p.length];
    const space = /^\s*/.exec(text.slice(end))![0].length;
    if (end + space < text.length) end += space;
    else {
      end = text.length;
      while (start > 0 && /\s/.test(text[start - 1]!)) start--;
    }
    text = text.slice(0, start) + text.slice(end);
  }
  return text;
}

/** Where `word` stands in `text` as a word of its own, between spaces or at an end: -1 where it does not. */
const wordAt = (text: string, word: string) => {
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) if ((i === 0 || /\s/.test(text[i - 1]!)) && (i + word.length === text.length || /\s/.test(text[i + word.length]!))) return i;
  return -1;
};

/** Those of the `files` that still stand in `text`, each once. */
const filesIn = (text: string, files: string[] = []) => [...new Set(files)].filter((w) => wordAt(text, w) >= 0);

/** `text` without the `words`, each where it first stands, and without the space that parted it from the next. */
export function withoutWords(text: string, words: string[]) {
  for (const w of words) {
    const i = wordAt(text, w);
    if (i < 0) continue;
    let [start, end] = [i, i + w.length];
    while (end < text.length && /[ \t]/.test(text[end]!)) end++;
    // at the end of a line, the space before it
    if (end === text.length || text[end] === '\n') while (start > 0 && /[ \t]/.test(text[start - 1]!)) start--;
    text = text.slice(0, start) + text.slice(end);
  }
  return text;
}

/** A path as one word of the text: in quotes where it has a space (a home folder of `John Doe`, say). */
export const pathWord = (path: string) => (/\s/.test(path) ? `"${path}"` : path);

/** The words of a text, a path in quotes one of them with its quotes. */
export const wordsOf = (text: string) => text.match(/"[^"]*"|\S+/g) ?? [];

/** Types `words` into the focused field at its cursor, parted by spaces from the words beside them. */
export function typeAtCursor(el: HTMLTextAreaElement, words: string) {
  typeInto(el, spaced(el.value.slice(0, el.selectionStart), words, el.value.slice(el.selectionEnd)));
}

/** `text` with `words` after it, parted by a space. */
export const appended = (text: string, words: string) => text + spaced(text, words, '');

/**
 * Where a quote goes into `text` with the cursor at `caret`, and what goes in: at the end, on a line
 * of its own (after a line break unless the cursor stands at a line's start); from the middle of the
 * text, as the line after the cursor's.
 */
export function citeAt(text: string, caret: number, quote: string): { at: number; piece: string } {
  if (caret >= text.length) return { at: text.length, piece: `${text && !text.endsWith('\n') ? '\n' : ''}${quote}` };
  const end = text.indexOf('\n', caret);
  return { at: end < 0 ? text.length : end, piece: `\n${quote}` };
}

/**
 * Puts a quote into the draft (`citeAt`, from where the cursor stood when it left the field, or at the
 * end if it never was there) and the cursor behind it, in the field, to type on at once. Typed in as
 * by hand, so ⌘Z takes it back.
 */
export function cite(key: string, quote: string) {
  const el = fields.get(key);
  const text = el?.value ?? draftOf(key).text;
  const caret = el && el === document.activeElement ? el.selectionEnd : (left.get(key) ?? text.length);
  const { at, piece } = citeAt(text, caret, quote);
  if (!el) return updateDraft(key, { text: text.slice(0, at) + piece + text.slice(at) });
  el.focus();
  el.setSelectionRange(at, at);
  typeInto(el, piece);
}

/** Types `s` into the focused field at its cursor, as a keystroke would: React hears it, ⌘Z takes it back. */
export function typeInto(el: HTMLTextAreaElement, s: string) {
  if (document.execCommand('insertText', false, s)) return;
  // a browser without it
  setText(el, s, el.selectionStart, el.selectionEnd);
}

/** Puts `s` in place of the field's text from `start` to `end`, the way React notices, with the cursor after it. */
function setText(el: HTMLTextAreaElement, s: string, start: number, end: number) {
  el.setRangeText(s, start, end, 'end');
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
