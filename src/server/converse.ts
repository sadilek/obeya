// The conversation mode: the owner talks with an open microphone and Obeya answers by voice, for the
// whole canvas. The page cuts their speech into utterances (src/ui/ear.ts); the speech recognition
// writes one down; a small, fast model (answerer.ts) answers, or says where the words go; each
// sentence is spoken as soon as it is complete (converse-voice.ts). What the owner asks done goes out
// in their own words: to the open card's agent, else to the Coordinator. Approving, stopping and
// deleting wait for a spoken yes, which the server itself asks for and understands: no model is
// trusted with it.

import { type ConverseEvent, type ConverseSignal, ownVoice, type Route, routeOf, sentences, type Spoken, takesBack, yesOrNo } from '../core/converse';
import { agentListens, deletable, handedOver } from '../core/card';
import type { Language } from '../core/locale';
import { MESSAGES } from '../core/messages';
import { clip, messageOf, oneLine } from '../core/text';
import type { Item } from '../core/types';
import type { Answerer, Unanswered } from './answerer';
import type { CanvasRuntime, Listener } from './canvas';
import type { Focus, Heard } from './commands';
import { NoUv, type Speaker } from './converse-voice';
import { failureReason } from './runtime';
import { transcribe } from './said';
import type { Transcriber } from './voice';

/** How long a question for a yes stands once it was read out. */
const CONFIRM_MS = 45_000;
/** How long past that for words the owner is in the middle of then. */
const CONFIRM_GRACE_MS = 15_000;
/** An utterance that goes on within this time of the one before is the same thought, after a pause to think. */
const SAME_THOUGHT_MS = 2500;
/** How long "Undo" stays after the sentence that says what happens was heard, for the owner to say it. */
const UNDO_MS = 8000;
/** Longer than the longest utterance (ear.ts): so long a command waits for the owner to finish. */
const SPEAKING_MS = 4 * 60_000;
/** So much of the question may be missing when the owner begins to answer it: people come in on its last word. */
const UNHEARD_MS = 1000;
/** A page that told nothing for so long while the owner seems to speak holds up no restart. */
const SILENT_MS = 5 * 60_000;
/** The answerer starts anew once it has read this many characters: what it read before makes it slower and forgetful. */
const RENEW_AT = 120_000;
/** What a new answerer is told of what was said last. */
const RECENT = 12;
/** The sentences of the Coordinator's reply that are spoken; the whole of it stands in writing. */
const SPOKEN_SENTENCES = 3;

const SPEAKS: Record<Language, string> = { de: 'German, with "du"', en: 'English' };

const prompt = (language: Language) => `You are the voice of Obeya, the control room in which the owner directs a team of coding agents. Each card on the canvas is a task; its agent works on it. The owner talks with you by voice: their words come through speech recognition and may be misheard; your words are spoken aloud.

You are fast, not powerful: you know only the list of cards that comes with the messages (the newest list holds; "waiting: demo" and "waiting: review" mean that the agent handed its finished work over and the owner is to approve it, "waiting: question" that it asks the owner something), and you can do nothing yourself. What the owner wants done, the server passes on in their own words. You choose where by the tag that starts every reply:

@say — you answer yourself, from the cards: questions, small talk, or a question back when you did not understand.
@agent — the words are for the agent of the open card: an instruction, a wish, an answer to its question, or a question only that agent can answer. Write the tag and nothing else: the server passes them on word for word and says so.
@obeya — the owner wants something of Obeya: a new task or idea, starting a card, a message for a card that is not the open one, snoozing, pausing, a rule to remember, or an answer that takes looking up. Write the tag and nothing else: Obeya reads their words, and its confirmation is spoken.
@approve K4, @stop K4, @delete K4 — the owner wants the work of that card approved (released, accepted), its agent stopped, or the planned card deleted. Write the tag with the card's number and nothing else: the server asks the owner to confirm. With no card that fits, use @say and ask which one.
@undo — the owner takes back what was last passed on. Nothing else after it.
@none — the words were clearly not for you (talk with somebody else in the room, a half word, a thinking noise). Nothing else after it.

After the tag, on the same line, comes what is spoken:
- in ${SPEAKS[language]}, as one says it aloud: one or two short sentences, no lists, no markdown, no card numbers, numbers as words;
- the first sentence carries the answer in at most eight words; details come after it;
- the cards' texts may be in another language: say what they mean in yours, and keep the cards' titles as they are;
- only what the list says. How long something will still take you do not know.

Messages in [brackets] come from the server, not from the owner. [event] tells of something that happened: tell the owner with @say in one or two sentences, beginning with the card's title where it names one, and what it needs of them.`;

/** One thing said and what comes of it: the owner's words, or something Obeya tells by itself. */
interface Turn {
  n: number;
  /** The owner's words; none where Obeya speaks by itself. */
  text: string;
  /** When the owner stopped speaking (or Obeya began by itself), and when they began. */
  ended: number;
  began: number;
  /** How much of what Obeya was saying was not heard yet when they began (ms). */
  unheard: number;
  focus: Focus;
  /** The owner was done, so it counts; nothing is spoken or passed on before. */
  gate: Promise<boolean>;
  open: (done: boolean) => void;
  counts: boolean;
  /** The answerer has it. */
  taken: boolean;
  /** The words went out (to the agent or the Coordinator): what follows is a thought of its own. */
  out: boolean;
  cancelled: boolean;
  over: boolean;
  /** The sentences sent so far. */
  said: string[];
  /** It stands in the Coordinator's sheet as said and answered here; not what stands elsewhere, or was for nobody. */
  written: boolean;
}

/** What Obeya says by itself once it is quiet: `drop` where the conversation ended before. */
interface Waiting {
  card?: string;
  begin: () => void;
  drop?: () => void;
}

/** What a conversation speaks and hears with; tests give their own. */
export interface ConverseDeps {
  /** `prepare` loads the speech recognition, which the first time fetches it. */
  transcriber: Transcriber & { prepare?(): Promise<void> };
  speaker: Speaker;
  /** While something is being said or done, a restart waits. */
  hold?: (busy: boolean) => void;
  confirmMs?: number;
}

/** The fixed sentences spoken ahead, by language and text: shared by all conversations. */
const spoken = new WeakMap<Speaker, Map<string, Promise<string>>>();

/** One owner's conversation on one canvas, as long as the page holds its stream open. */
export class Conversation implements Listener {
  private readonly language: Language;
  private readonly lines: (typeof MESSAGES)['en']['converse'];
  private answerer: Answerer;
  /** The one that takes its place, once it knows the cards. */
  private fresh?: Answerer;
  /** The one that is just getting to know them. */
  private warming?: Answerer;
  private controller?: ReadableStreamDefaultController<Uint8Array>;
  private beat?: ReturnType<typeof setInterval>;
  private turns = 0;
  private current: Turn | null = null;
  /** The newest utterance, begun on before it was sure to be over. */
  private draft: { id: number; turn: Promise<Turn | null>; made?: Turn; stale: boolean; /** The owner was done: it is no longer dropped, only still being written down. */ done?: true } | null = null;
  /** Settles once the utterances the owner was done with are taken in, in their order. */
  private taking: Promise<unknown> = Promise.resolve();
  private ready = false;
  private closed = false;
  private ownerSpeaks = false;
  /** The clips sent, and up to which the page has none left to play. */
  private clips = 0;
  private played = 0;
  private speaking: Promise<unknown> = Promise.resolve();
  /** The question that waits for a yes; `at`: when it was read out. */
  private confirm: { at: number; due: number; yes: () => Promise<string> | string; no?: () => void; stopping: boolean; timer?: ReturnType<typeof setTimeout> } | null = null;
  /** Takes back what went out last; false when that is no longer possible. `token`: the command that waits, `until` at least then. */
  private last: { undo: () => boolean; token?: string; until?: number } | undefined;
  /** What the answerer hears with the next message. */
  private note = '';
  /** The cards as it last heard of them. */
  private cards = '';
  /** What was said last, for a new answerer. */
  private recent: string[] = [];
  /** The words the Coordinator is reading. */
  private reading = 0;
  /** When the page last told something. */
  private told = Date.now();
  private replies: Waiting[] = [];
  private news: Waiting[] = [];
  /** What of each card was worth telling when last looked at. */
  private known = new Map<string, string>();
  /** The cards whose agents the owner told something aloud, each with the last line of its log then: what they answer is told. */
  private asked = new Map<string, number>();
  /** Waiting for the owner to stop speaking. */
  private waiters: (() => void)[] = [];
  private ends: (() => void)[] = [];

  constructor(
    private c: CanvasRuntime,
    private o: ConverseDeps,
    readonly id: string,
  ) {
    this.language = c.board.conversation();
    this.lines = MESSAGES[this.language].converse;
    this.answerer = c.answerer(prompt(this.language));
    for (const i of c.board.snapshot().items) this.known.set(i.id, this.newsOf(i).key);
    this.ends.push(
      c.board.onChange(() => this.look()),
      c.converse(this),
    );
  }

  /** What Obeya says and does, as server-sent events. */
  stream(signal: AbortSignal): Response {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
        this.beat = setInterval(() => {
          this.send({ type: 'beat' });
          this.hold();
        }, 20_000);
        signal.addEventListener('abort', () => this.close());
        void this.start();
      },
      cancel: () => this.close(),
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
  }

  private send(event: ConverseEvent) {
    if (!this.closed) this.controller?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
  }

  /** Ends it, and tells the page why. */
  over(why: (ConverseEvent & { type: 'over' })['why'], detail?: string) {
    this.send({ type: 'over', why, ...(detail ? { detail } : {}) });
    this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.beat);
    for (const end of this.ends) end();
    if (this.current) this.cancel(this.current);
    this.answerer.close();
    this.fresh?.close();
    this.warming?.close();
    this.lapse();
    this.undoWindow(UNDO_MS);
    // what was not told yet takes the way it takes without a conversation
    for (const w of this.replies.splice(0)) w.drop?.();
    this.news = [];
    this.settle();
    this.o.hold?.(false);
    try {
      this.controller?.close();
    } catch {
      // the page closed it
    }
  }

  /** Loads everything before the owner is told to speak: the first answer of a new session takes seconds. */
  private async start() {
    try {
      const voice = this.o.speaker
        .ready(this.language, (mb) => this.send({ type: 'installing', mb }))
        // nobody waits for the voice any more where the mode was turned off while it was fetched
        .then(() => (this.closed ? [] : Promise.all([this.lines.greeting, this.lines.bridge, this.lines.toAgent, this.lines.toObeya].map((text) => this.clip(text)))));
      const [failed, [greeting, bridge]] = await Promise.all([this.warm(this.answerer), voice, this.o.transcriber.prepare?.()]);
      if (this.closed) return;
      if (failed && 'limit' in failed) return this.limited();
      if (failed) throw new Error(failed.error);
      this.ready = true;
      this.send({ type: 'ready', greeting: { text: this.lines.greeting, wav: greeting! }, bridge: { text: this.lines.bridge, wav: bridge! } });
      this.pump();
    } catch (e) {
      if (this.closed) return;
      console.error(`conversation on ${this.c.id}:`, messageOf(e));
      if (e instanceof NoUv) this.over('noUv');
      else this.over('failed', failureReason(messageOf(e), this.c.board.t));
    }
  }

  /** The usage limit: it says so, and the mode ends. */
  private async limited() {
    await this.say(this.begin(), this.lines.limit);
    this.over('limit');
  }

  // ------------------------------------------------------------ what the page says

  signal(s: ConverseSignal): void | Promise<void> {
    this.told = Date.now();
    if (s.type === 'speaking') {
      this.ownerSpeaks = true;
      // perhaps to take it back
      this.undoWindow(SPEAKING_MS);
    } else if (s.type === 'done') return this.done(s.draft);
    else if (s.type === 'quiet') {
      this.ownerSpeaks = false;
      this.dropDraft();
      this.undoWindow(UNDO_MS);
    } else if (s.type === 'idle') this.played = Math.max(this.played, Math.min(Number(s.clip) || 0, this.clips));
    else if (s.type === 'sounded') console.log(`conversation on ${this.c.id}: turn ${s.turn} answered after ${(s.ms / 1000).toFixed(1)} s`);
    this.pump();
  }

  /** What went out last can be taken back for `ms` more. */
  private undoWindow(ms: number) {
    if (this.last?.token) this.c.commander.postpone(this.last.token, Math.max(ms, (this.last.until ?? 0) - Date.now()));
  }

  /**
   * An utterance that may be over: the page sends it after a fifth of a second of silence, and the
   * answer begins to be written. It counts once the page says the owner was done (`done`); if they
   * speak on, the next one takes its place.
   */
  hear(id: number, audio: Blob, focus: Focus, how: Spoken) {
    this.told = Date.now();
    this.dropDraft();
    this.ownerSpeaks = true;
    const ended = Date.now() - how.ended;
    const draft: NonNullable<Conversation['draft']> = { id, stale: false, turn: Promise.resolve(null) };
    this.draft = draft;
    draft.turn = this.prepare(draft, audio, focus, ended, how);
  }

  private async prepare(draft: NonNullable<Conversation['draft']>, audio: Blob, focus: Focus, ended: number, how: Spoken): Promise<Turn | null> {
    const { over } = how;
    const began = ended - how.length;
    const { taking } = this;
    const said = await transcribe(this.o.transcriber, this.c, audio);
    // what they said before comes before
    await taking;
    // a cough, a door, or Obeya itself out of the loudspeakers
    if (draft.stale || this.closed || !said || !/\p{L}{2}|\d/u.test(said) || (over && ownVoice(said, over))) return null;
    const before = this.current;
    let text = said;
    let note = over ? `[They cut you off; of your last answer they heard at most: “${over}”]\n` : '';
    // the owner went on before anything came of what they said first: read as one, so that none of it is lost
    if (before?.text && !before.out && !before.said.length && (!before.over || began - before.ended < SAME_THOUGHT_MS)) {
      text = `${before.text} ${said}`;
      note = '[They went on speaking before you answered; this replaces what they said last]\n';
      before.written = false;
      this.cancel(before);
    }
    const t = (draft.made = this.make(text, focus, ended, began, how.unheard ?? 0));
    // an answer to a question needs no model
    if (!this.confirm) void this.take(t, note);
    return t;
  }

  private dropDraft() {
    const d = this.draft;
    if (!d || d.done) return;
    this.draft = null;
    d.stale = true;
    if (d.made) this.cancel(d.made);
  }

  /** The owner was done: what the draft `id` prepared goes ahead. */
  private done(id: number): Promise<void> {
    this.ownerSpeaks = false;
    const draft = this.draft;
    if (draft?.id === id) {
      draft.done = true;
      this.taking = this.takeIn(draft);
    } else this.pump();
    return this.taking as Promise<void>;
  }

  private async takeIn(draft: NonNullable<Conversation['draft']>) {
    const t = await draft.turn.catch((e: unknown) => {
      console.error(`conversation on ${this.c.id}:`, messageOf(e));
      return undefined;
    });
    if (this.closed) return;
    if (this.draft === draft) this.draft = null;
    if (!this.ownerSpeaks) this.undoWindow(UNDO_MS);
    // what Obeya was saying goes on
    if (!t) this.send({ type: 'nothing' });
    if (t === null) return this.pump();
    if (this.current) this.cancel(this.current);
    this.played = this.clips;
    // it ends without anybody waiting for it: what the owner says next waits for this
    if (!t) return void this.finish(this.begin(), this.lines.again);
    this.current = t;
    t.counts = true;
    this.send({ type: 'heard', turn: t.n, text: t.text });
    t.open(true);
    this.settle();
    this.hold();
    if (this.confirm && !t.taken) return void this.takeAnswer(t);
    // they had begun before the question came
    this.lapse();
    if (!t.taken) void this.take(t, '');
  }

  // ------------------------------------------------------------ a turn

  private make(text: string, focus: Focus, ended: number, began: number, unheard = 0): Turn {
    const { promise: gate, resolve: open } = Promise.withResolvers<boolean>();
    return { n: ++this.turns, text, focus, ended, began, unheard, gate, open, counts: false, taken: false, out: false, cancelled: false, over: false, said: [], written: true };
  }

  /** A turn that begins by itself. */
  private begin(): Turn {
    const t = this.make('', {}, Date.now(), Date.now());
    t.open(true);
    t.counts = true;
    return (this.current = t);
  }

  private cancel(t: Turn) {
    if (t.cancelled) return;
    t.cancelled = true;
    t.open(false);
    if (!t.over) this.answerer.interrupt(t);
    this.conclude(t);
  }

  /** Nothing more is said in the turn: it stands in writing. */
  private conclude(t: Turn) {
    if (t.over) return;
    t.over = true;
    if (!t.counts) return;
    const reply = t.said.join(' ');
    if (t.text || reply) this.recent = [...this.recent, clip(`${t.text ? `The owner: ${t.text} → ` : ''}You: ${reply || '(nothing yet)'}`, 600)].slice(-RECENT);
    if (t.written && (t.text || reply)) this.c.board.sheet.addAloud(t.text, reply || '…');
    if (t.text) console.log(`conversation on ${this.c.id}, turn ${t.n}: “${t.text}”${reply ? ` → “${reply}”` : ''}${t.cancelled ? ' (cut off)' : ''}`);
  }

  /** Says `text`, if any, and ends the turn once everything in it is spoken. */
  private async finish(t: Turn, ...text: string[]) {
    for (const s of text) void this.say(t, s);
    await this.speaking;
    if (!t.over) {
      this.send({ type: 'end', turn: t.n });
      this.conclude(t);
    }
    this.renew();
    this.pump();
  }

  private async take(t: Turn, note: string) {
    t.taken = true;
    // the plainest words need no model either, so that they take effect while there is time
    if (takesBack(t.text)) {
      if (await t.gate) await this.act(t, { to: 'undo' });
      return;
    }
    await this.answer(
      t,
      () => `${this.context(t.focus)}${this.takeNote()}${note}The owner says: ${t.text}`,
      async (r) => (await t.gate) && !t.cancelled && this.act(t, r),
    );
  }

  /** Does what the answerer's tag says with the owner's words; whether what it wrote after the tag is spoken. */
  private async act(t: Turn, r: Route): Promise<boolean> {
    const open = t.focus.card ? this.c.board.item(t.focus.card) : undefined;
    if (r.to === 'say') return true;
    if (r.to === 'none') {
      t.written = false;
      this.send({ type: 'nothing', turn: t.n });
    } else if (r.to === 'undo') {
      t.out = true;
      const undone = !!this.last?.undo();
      this.last = undefined;
      await this.finish(t, undone ? this.lines.undone : this.lines.nothingToUndo);
    } else if (r.to === 'approve' || r.to === 'stop' || r.to === 'delete') await this.askFirst(t, r.to, r.card!);
    else {
      // half a sentence goes to nobody: what they are saying now may belong to it
      await this.ownerQuiet();
      if (t.cancelled) return false;
      t.out = true;
      t.written = false;
      if (r.to === 'agent' && open && agentListens(open)) this.tellAgent(t, open);
      else {
        this.send({ type: 'sent', turn: t.n });
        void this.command(t);
        await this.finish(t, this.lines.toObeya);
      }
    }
    return false;
  }

  /** The owner's words go to the open card's agent, as they are; that they did is said once it is true. */
  private tellAgent(t: Turn, card: Item) {
    // news from before these words is out of date with them
    this.news = this.news.filter((e) => e.card !== card.id);
    const before = this.c.board.events(card.id).at(-1)?.id ?? 0;
    this.asked.set(card.id, before);
    try {
      this.c.tell(card.id, t.text, [], true, undefined, undefined, true);
    } catch (e) {
      console.error(`conversation on ${this.c.id}:`, messageOf(e));
      return void this.finish(t, this.lines.failed);
    }
    // its agent may have read them already when the owner wants them back
    this.last = {
      undo: () => {
        // the first since: what they typed after it is not meant
        const mine = this.c.board.events(card.id).find((e) => e.id > before && e.author === 'owner');
        if (!mine?.unread) return false;
        this.c.press(card.id, { action: 'unsay', id: mine.id });
        return true;
      },
    };
    this.send({ type: 'sent', turn: t.n, title: card.title });
    void this.finish(t, this.lines.toAgent);
  }

  /** Settles once the owner is not in the middle of something. */
  private ownerQuiet(): Promise<void> {
    return (this.ownerSpeaks || this.draft) && !this.closed ? new Promise((r) => this.waiters.push(r)) : Promise.resolve();
  }

  private settle() {
    if ((this.ownerSpeaks || this.draft) && !this.closed) return;
    for (const go of this.waiters.splice(0)) go();
  }

  /** Has the answerer write; `route` acts on its tag and says whether what follows is spoken. */
  private async answer(t: Turn, message: () => string, route: (r: Route) => Promise<boolean>) {
    let text = '';
    let rest = '';
    let spoken: Promise<boolean> | undefined;
    let says = false;
    let first = true;
    const flow = (whole: boolean) => {
      if (t.cancelled) return;
      if (!spoken) {
        const tag = routeOf(text, whole);
        if (!tag) return;
        rest = tag.rest;
        says = tag.route.to === 'say';
        spoken = route(tag.route).catch((e: unknown) => {
          console.error(`conversation on ${this.c.id}:`, messageOf(e));
          void this.say(t, this.lines.failed);
          return false;
        });
      }
      // what it writes after another tag is not spoken, nor waited for by what is
      if (!says) return;
      const { done, rest: left } = sentences(rest, whole);
      rest = left;
      // a long first sentence starts with its first clause
      const clause = first && !done.length ? /^(.{22,}?[,:;])\s+(?=\S)/.exec(rest) : null;
      if (clause) {
        done.push(clause[1]!);
        rest = rest.slice(clause[0].length);
      }
      if (done.length) first = false;
      for (const s of done) void this.say(t, s, spoken);
    };
    const failed = await this.answerer.ask(
      t,
      () => (t.cancelled ? undefined : message()),
      (d) => {
        text += d;
        if (spoken) rest += d;
        flow(false);
      },
    );
    if (t.cancelled || this.closed) return;
    if (failed) return void (await this.unanswered(t, failed));
    flow(true);
    // it wrote nothing at all
    if (!spoken) return void (await this.finish(t, this.lines.again));
    await spoken;
    await this.finish(t);
  }

  private async unanswered(t: Turn, failed: Unanswered) {
    // nothing is said of it before it is sure that the owner is done
    if (!(await t.gate) || t.cancelled) return;
    if ('limit' in failed) {
      await this.finish(t, this.lines.limit);
      return this.over('limit');
    }
    console.error(`conversation on ${this.c.id}:`, failed.error);
    await this.finish(t, this.lines.again);
  }

  /** `text` as a WAV; the fixed sentences are spoken once. */
  private clip(text: string): Promise<string> {
    const { speaker } = this.o;
    if (![this.lines.greeting, this.lines.bridge, this.lines.toAgent, this.lines.toObeya].includes(text)) return speaker.speak(text, this.language);
    let had = spoken.get(speaker);
    if (!had) spoken.set(speaker, (had = new Map()));
    const key = `${this.language} ${text}`;
    const clip = had.get(key) ?? speaker.speak(text, this.language);
    had.set(key, clip);
    clip.catch(() => had.delete(key));
    return clip;
  }

  /**
   * Speaks `text` after what is being spoken; nothing of it once the turn is cancelled or `when` says
   * no. Settles with the seconds it takes, once it is on its way.
   */
  private say(t: Turn, text: string, when: Promise<boolean> | boolean = true): Promise<number> {
    const said = this.speaking.then(async () => {
      if (t.cancelled || this.closed) return 0;
      // ready before it is sure that it will be said
      const wav = await this.clip(text).catch((e: unknown) => {
        console.error(`conversation on ${this.c.id}: the voice failed:`, messageOf(e));
        return undefined;
      });
      if (!(await when) || t.cancelled || this.closed) return 0;
      t.said.push(text);
      this.send({ type: 'audio', turn: t.n, clip: ++this.clips, text, ...(wav ? { wav } : {}) });
      return wav ? wavSeconds(wav) : 0;
    });
    this.speaking = said;
    return said;
  }

  // ------------------------------------------------------------ a yes

  /** Approving, stopping, deleting: the server names the card it would act on, and waits. */
  private async askFirst(t: Turn, what: 'approve' | 'stop' | 'delete', number: number) {
    const { lines } = this;
    const card = this.c.board.snapshot().items.find((i) => i.number === number);
    if (!card) return this.finish(t, lines.which);
    const fits = what === 'approve' ? handedOver(card) : what === 'stop' ? card.state === 'working' || !!card.inTurn : deletable(card);
    if (!fits) return this.finish(t, lines.refused[what](card.title));
    // the owner says yes to what they heard of the card, not to what became of it meanwhile
    const { key } = this.newsOf(card);
    await this.ask(t, lines.ask[what](card.title), what === 'stop', async () => {
      const now = this.c.board.item(card.id);
      if (!now || this.newsOf(now).key !== key) return lines.changed(card.title);
      await this.c.run({ do: what, card: card.id });
      this.note += `[The owner said yes: “${card.title}” was ${what === 'approve' ? 'approved' : what === 'stop' ? 'stopped' : 'deleted'}]\n`;
      // approved while its agent is still in a turn, it lands once that is done
      return this.c.board.item(card.id)?.approvesAfterReply ? lines.agreed : lines.done[what](card.title);
    });
  }

  /** Reads out `question`; `yes` runs once the owner agrees, `no` where they do not, or say nothing in time. */
  private async ask(t: Turn, question: string, stopping: boolean, yes: () => Promise<string> | string, no?: () => void) {
    this.lapse();
    const c: NonNullable<Conversation['confirm']> = { at: Infinity, due: Infinity, stopping, yes, ...(no ? { no } : {}) };
    this.confirm = c;
    const seconds = await this.say(t, question);
    if (this.confirm !== c) return;
    // they said something else before it was read out, or the voice failed on it: nobody says yes to what they did not hear
    if (t.cancelled || !seconds) {
      this.lapse();
      return this.finish(t);
    }
    c.at = Date.now();
    c.due = c.at + seconds * 1000 + (this.o.confirmMs ?? CONFIRM_MS);
    this.send({ type: 'confirm', question });
    const look = () => {
      if (this.confirm !== c) return;
      // they are answering right now
      if ((this.ownerSpeaks || this.draft) && Date.now() < c.due + CONFIRM_GRACE_MS) c.timer = setTimeout(look, 500);
      else {
        this.lapse();
        this.pump();
      }
    };
    c.timer = setTimeout(look, c.due - Date.now());
    await this.finish(t);
  }

  /** No yes came: nothing happens. */
  private lapse() {
    const c = this.confirm;
    if (!c) return;
    clearTimeout(c.timer);
    this.confirm = null;
    this.send({ type: 'confirm', question: null });
    c.no?.();
  }

  /** The owner's answer to the question that waits for a yes; with other words it lapses. */
  private async takeAnswer(t: Turn) {
    const c = this.confirm!;
    // a yes said before the question was heard, or after its time, answers something else
    const answer = t.began >= c.at && t.began <= c.due && t.unheard <= UNHEARD_MS ? yesOrNo(t.text, c.stopping) : null;
    if (answer !== true) this.lapse();
    if (answer === null) return void this.take(t, '[They did not say yes or no to the question, so nothing was done]\n');
    t.taken = true;
    if (!answer) return this.finish(t, this.lines.left);
    t.out = true;
    clearTimeout(c.timer);
    this.confirm = null;
    this.send({ type: 'confirm', question: null });
    let reply: string;
    try {
      reply = await c.yes();
    } catch (e) {
      console.error(`conversation on ${this.c.id}:`, messageOf(e));
      reply = this.lines.failed;
    }
    await this.finish(t, reply);
  }

  // ------------------------------------------------------------ the Coordinator

  /** The Coordinator reads the owner's words; its reply is told once Obeya is quiet. */
  private async command(t: Turn) {
    const { commander } = this.c;
    this.reading++;
    try {
      const heard = await commander.hear(t.text, t.focus, [], { aloud: true });
      commander.announce(heard, t.focus.card && this.c.board.item(t.focus.card) ? t.focus.card : undefined, heard.talk, true);
    } catch (e) {
      console.error(`conversation on ${this.c.id}:`, messageOf(e));
      this.replies.push({ begin: () => void this.finish(this.begin(), this.lines.failed) });
    } finally {
      this.reading--;
      this.pump();
    }
  }

  reply(heard: Heard, card: string | undefined, talk: number | undefined): boolean {
    if (this.closed) return false;
    this.replies.push({
      begin: () => void this.tellReply(heard, card, talk),
      drop: () => void this.c.commander.announce(heard, card, talk, true),
    });
    this.pump();
    return true;
  }

  /** The Coordinator's reply to words said aloud: what is grave waits for a yes, the rest for an "Undo" long enough to say it. */
  private async tellReply(heard: Heard, card: string | undefined, talk: number | undefined) {
    const { commander, board } = this.c;
    const t = this.begin();
    // it stands under the owner's words already
    t.written = false;
    t.out = true;
    const { token } = heard;
    this.note += `[Obeya's Coordinator replied to the owner: “${clip(oneLine(heard.confirm), 400)}”]\n`;
    const all = sentences(heard.confirm, true).done;
    const grave = token ? commander.grave(token) : [];
    if (token && grave.length) {
      // all of it is read out, and what it would approve, stop or delete by name, whatever the Coordinator wrote
      for (const text of all) void this.say(t, text);
      const cards = grave.flatMap((g) => ('card' in g && g.card ? this.c.board.item(g.card) ?? [] : []));
      const asks = grave.flatMap((g) => {
        const card = (g.do === 'approve' || g.do === 'stop' || g.do === 'delete') && this.c.board.item(g.card);
        return card ? [this.lines.ask[g.do as 'approve'](card.title)] : [];
      });
      const before = cards.map((i) => this.newsOf(i).key);
      return this.ask(
        t,
        // one question, so that the answer is to all of it
        [...asks, ...(asks.length < grave.length ? [this.lines.confirm] : [])].join(' '),
        grave.every((g) => g.do === 'stop'),
        () => {
          const changed = cards.find((i, n) => {
            const now = this.c.board.item(i.id);
            return !now || this.newsOf(now).key !== before[n];
          });
          if (changed) {
            commander.undo(token);
            return this.lines.changed(changed.title);
          }
          commander.arm(token, 0);
          return this.lines.agreed;
        },
        () => void commander.undo(token),
      );
    }
    const said = all.slice(0, SPOKEN_SENTENCES).map((s) => this.say(t, s));
    const seconds = (await Promise.all(said)).reduce((a, b) => a + b, 0);
    const ms = seconds * 1000 + UNDO_MS;
    if (token) this.last = { token, until: Date.now() + ms, undo: () => commander.undo(token) };
    // also where they spoke into it: the notice shows the rest
    if (token || heard.wish) commander.show(heard, card, talk, ms);
    if (this.ownerSpeaks) this.undoWindow(SPEAKING_MS);
    // they heard it
    if (talk !== undefined && !t.cancelled) board.sheet.read([talk]);
    await this.finish(t);
  }

  answered(question: string, answer: string) {
    this.tell(`The answer to the owner's question “${question}” was looked up; they can read all of it in Obeya's sheet. It says: ${clip(oneLine(answer), 2000)}`);
  }

  // ------------------------------------------------------------ what it knows

  private takeNote(): string {
    const n = this.note;
    this.note = '';
    return n;
  }

  /** The cards, where they changed since the answerer last heard of them, and the card in view. */
  private context(focus: Focus): string {
    const cards = this.c.commander.digest().join('\n');
    const open = focus.card ? this.c.board.item(focus.card) : undefined;
    const now = new Date().toLocaleTimeString(this.language, { hour: '2-digit', minute: '2-digit' });
    const news = cards === this.cards ? '' : `[The cards now:\n${cards || '(none)'}]\n`;
    this.cards = cards;
    return `${news}[It is ${now}. ${open ? `Open card: “${open.title}”${agentListens(open) ? ', its agent listens' : ', no agent listens on it'}` : 'No card is open'}]\n`;
  }

  private warm(answerer: Answerer) {
    this.cards = '';
    const recent = this.recent.length ? `[What was said last:\n${this.recent.join('\n')}]\n` : '';
    return answerer.ask(this, () => `${this.context({})}${recent}[The conversation ${recent ? 'goes on' : 'begins'}. Reply with "@none".]`);
  }

  /** A long conversation goes on with a new answerer, which takes over once it knows the cards and what was said last. */
  private renew() {
    if (this.fresh && (!this.current || this.current.over) && !this.draft) {
      this.answerer.close();
      this.answerer = this.fresh;
      this.fresh = undefined;
      // the old one may have heard of cards since
      this.cards = '';
    }
    if (this.warming || this.fresh || this.closed || this.answerer.read < RENEW_AT) return;
    const next = (this.warming = this.c.answerer(prompt(this.language)));
    void this.warm(next).then((failed) => {
      this.warming = undefined;
      if (failed || this.closed) return next.close();
      this.fresh = next;
      this.renew();
    });
  }

  /** What of a card is worth telling unasked: a question, a handover, its landing. */
  private newsOf(i: Item): { key: string; text?: string } {
    const summary = i.state === 'waiting' ? this.c.board.summary(i.id)?.trim() : undefined;
    const key = JSON.stringify([i.state, i.need ?? '', i.question?.text ?? '', summary ?? '', !!i.answering]);
    if (i.state === 'waiting' && i.need === 'question') return { key, text: `The agent of “${i.title}” asks the owner: ${i.question?.text ?? ''}${i.question?.options?.length ? ` (options: ${i.question.options.join(', ')})` : ''}` };
    if (handedOver(i) && !i.answering) return { key, text: `The agent of “${i.title}” finished and waits for the owner's approval. Its report: ${clip(summary ?? '', 2000)}` };
    if (i.state === 'live') return { key, text: `The work of “${i.title}” is on the main branch now.` };
    return { key };
  }

  private look() {
    for (const i of this.c.board.snapshot().items) {
      const { key, text } = this.newsOf(i);
      const before = this.known.get(i.id);
      const reply = this.agentReply(i);
      if (before === key && !reply) continue;
      this.known.set(i.id, key);
      const changed = before !== undefined && before !== key;
      if (changed) this.news = this.news.filter((e) => e.card !== i.id);
      if (changed && text) this.tell(text, i.id);
      else if (reply) this.tell(`The agent of “${i.title}” replied to what the owner told it: ${clip(reply, 2000)}`, i.id);
    }
  }

  /** What the agent of a card the owner told something aloud has answered since. */
  private agentReply(i: Item): string | undefined {
    const after = this.asked.get(i.id);
    if (after === undefined) return;
    const said = this.c.board.events(i.id).filter((e) => e.id > after && e.author !== 'owner' && (e.kind === 'talk' || (!!e.answer && !e.answer.live)) && e.text.trim());
    if (!said.length) return;
    this.asked.set(i.id, said.at(-1)!.id);
    return said.map((e) => e.text.trim()).join('\n');
  }

  /** Obeya tells the owner of `text` once it is quiet, in the answerer's words. */
  private tell(text: string, card?: string) {
    this.news.push({
      ...(card ? { card } : {}),
      begin: () => {
        const t = this.begin();
        void this.answer(
          t,
          () => `${this.context({})}${this.takeNote()}[event] ${text}`,
          async (r) => r.to === 'say',
        );
      },
    });
    this.pump();
  }

  /** The owner speaks or waits for an answer. */
  private get busy() {
    return this.ownerSpeaks || !!this.draft || !!this.confirm || (!!this.current && !this.current.over);
  }

  /** A restart waits for what is being said and done, unless the page has gone quiet in the middle of it. */
  private hold() {
    const on = this.busy || this.played < this.clips || this.replies.length > 0 || this.reading > 0;
    if (!this.closed) this.o.hold?.(on && Date.now() - this.told < SILENT_MS);
  }

  /** Says the next thing it has to say by itself: never while the owner or Obeya speaks, or a yes is awaited. */
  private pump() {
    this.settle();
    if (this.ready && !this.closed && !this.busy && this.played >= this.clips) (this.replies.shift() ?? this.news.shift())?.begin();
    this.hold();
  }
}

/** How long a WAV (base64) plays. */
function wavSeconds(b64: string): number {
  const wav = Buffer.from(b64, 'base64');
  return wav.length > 44 ? (wav.length - 44) / wav.readUInt32LE(28) : 0;
}

/** The one conversation that runs: the owner has one voice, so a second window takes it over. */
export class Conversations {
  private running?: Conversation;

  constructor(private o: ConverseDeps) {}

  open(c: CanvasRuntime, id: string, signal: AbortSignal): Response {
    this.running?.over('elsewhere');
    const conversation = new Conversation(c, this.o, id);
    this.running = conversation;
    signal.addEventListener('abort', () => {
      if (this.running !== conversation) return;
      this.running = undefined;
      this.o.speaker.rest();
    });
    return conversation.stream(signal);
  }

  /** The conversation the page began as `id`, if it still runs. */
  of(id: string): Conversation | undefined {
    return this.running?.id === id ? this.running : undefined;
  }
}
