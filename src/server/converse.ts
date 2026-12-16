// The conversation mode: the owner talks with an open microphone and Obeya answers by voice, for the
// whole canvas. The page cuts their speech into utterances (src/ui/ear.ts); the speech recognition
// writes one down; a small, fast model (answerer.ts) answers, or says where the words go; each
// sentence is spoken as soon as it is complete (converse-voice.ts). What the owner asks done goes out
// in their own words: to the open card's agent, else to the Coordinator. Approving, stopping and
// deleting wait for a spoken yes, which the server itself asks for and understands: no model is
// trusted with it.

import { type ConverseEvent, type ConverseSignal, LINES, type Lines, ownVoice, type Route, routeOf, sentences, type Spoken, takesBack, yesOrNo } from '../core/converse';
import { agentListens, deletable, handedOver } from '../core/card';
import type { Language } from '../core/locale';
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
  private readonly lines: Lines;
  private answerer: Answerer;
  /** The one that takes its place, once it knows the cards. */
  private fresh?: Answerer;
  private renewing = false;
  private controller?: ReadableStreamDefaultController<Uint8Array>;
  private beat?: ReturnType<typeof setInterval>;
  private turns = 0;
  private current: Turn | null = null;
  /** The newest utterance, begun on before it was sure to be over. */
  private draft: { id: number; turn: Promise<Turn | null>; made?: Turn; stale: boolean } | null = null;
  private ready = false;
  private closed = false;
  private ownerSpeaks = false;
  /** The clips sent, and up to which the page has none left to play. */
  private clips = 0;
  private played = 0;
  private speaking: Promise<unknown> = Promise.resolve();
  /** The question that waits for a yes; `at`: when it was read out. */
  private confirm: { at: number; yes: () => Promise<string> | string; no?: () => void; timer?: ReturnType<typeof setTimeout> } | null = null;
  /** Takes back what went out last; false when that is no longer possible. `token`: the command that waits. */
  private last: { undo: () => boolean; token?: string } | undefined;
  /** What the answerer hears with the next message. */
  private note = '';
  /** The cards as it last heard of them. */
  private cards = '';
  /** What was said last, for a new answerer. */
  private recent: string[] = [];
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
    this.lines = LINES[this.language];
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
        this.beat = setInterval(() => this.send({ type: 'beat' }), 20_000);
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
    this.lapse();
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
        .then(() => Promise.all([this.lines.greeting, this.lines.bridge, this.lines.toAgent, this.lines.toObeya].map((text) => this.clip(text))));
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
    if (s.type === 'speaking') {
      this.ownerSpeaks = true;
      // perhaps to take it back
      if (this.last?.token) this.c.commander.postpone(this.last.token, UNDO_MS);
    } else if (s.type === 'done') return this.done(s.draft);
    else if (s.type === 'quiet') {
      this.ownerSpeaks = false;
      this.dropDraft();
    } else if (s.type === 'idle') this.played = Math.max(this.played, Math.min(Number(s.clip) || 0, this.clips));
    else if (s.type === 'sounded') console.log(`conversation on ${this.c.id}: turn ${s.turn} answered after ${(s.ms / 1000).toFixed(1)} s`);
    this.pump();
  }

  /**
   * An utterance that may be over: the page sends it after a fifth of a second of silence, and the
   * answer begins to be written. It counts once the page says the owner was done (`done`); if they
   * speak on, the next one takes its place.
   */
  hear(id: number, audio: Blob, focus: Focus, how: Spoken) {
    this.dropDraft();
    this.ownerSpeaks = true;
    const ended = Date.now() - how.ended;
    const draft: NonNullable<Conversation['draft']> = { id, stale: false, turn: Promise.resolve(null) };
    this.draft = draft;
    draft.turn = this.prepare(draft, audio, focus, ended, ended - how.length, how.over);
  }

  private async prepare(draft: NonNullable<Conversation['draft']>, audio: Blob, focus: Focus, ended: number, began: number, over: string | undefined): Promise<Turn | null> {
    const said = await transcribe(this.o.transcriber, this.c, audio);
    // a cough, a door, or Obeya itself out of the loudspeakers
    if (draft.stale || this.closed || !said || !/\p{L}{2}/u.test(said) || (over && ownVoice(said, over))) return null;
    const before = this.current;
    let text = said;
    let note = over ? `[They cut you off; of your last answer they heard at most: “${over}”]\n` : '';
    // the owner went on after a pause to think, before anything came of the first half: one thought
    if (before?.text && !before.out && !before.said.length && began - before.ended < SAME_THOUGHT_MS) {
      text = `${before.text} ${said}`;
      note = '[They went on speaking before you answered; this replaces what they said last]\n';
      before.written = false;
      this.cancel(before);
    }
    const t = (draft.made = this.make(text, focus, ended, began));
    // an answer to a question needs no model
    if (!this.confirm) void this.take(t, note);
    return t;
  }

  private dropDraft() {
    const d = this.draft;
    if (!d) return;
    this.draft = null;
    d.stale = true;
    if (d.made) this.cancel(d.made);
  }

  /** The owner was done: what the draft `id` prepared goes ahead. */
  private async done(id: number) {
    const draft = this.draft;
    if (draft?.id !== id) return;
    const t = await draft.turn.catch((e: unknown) => {
      console.error(`conversation on ${this.c.id}:`, messageOf(e));
      return undefined;
    });
    // they spoke on meanwhile
    if (draft.stale || this.closed) return;
    this.draft = null;
    this.ownerSpeaks = false;
    // what Obeya was saying goes on
    if (!t) this.send({ type: 'nothing' });
    if (t === null) return this.pump();
    if (this.current) this.cancel(this.current);
    this.played = this.clips;
    if (!t) return this.finish(this.begin(), this.lines.again);
    this.current = t;
    t.counts = true;
    this.send({ type: 'heard', turn: t.n, text: t.text });
    t.open(true);
    this.settle();
    if (this.confirm && !t.taken) return this.takeAnswer(t);
    // they had begun before the question came
    this.lapse();
    if (!t.taken) void this.take(t, '');
  }

  // ------------------------------------------------------------ a turn

  private make(text: string, focus: Focus, ended: number, began: number): Turn {
    const { promise: gate, resolve: open } = Promise.withResolvers<boolean>();
    return { n: ++this.turns, text, focus, ended, began, gate, open, counts: false, taken: false, out: false, cancelled: false, over: false, said: [], written: true };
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
        const mine = this.c.board.events(card.id).findLast((e) => e.id > before && e.author === 'owner' && e.unread);
        if (mine) this.c.press(card.id, { action: 'unsay', id: mine.id });
        return !!mine;
      },
    };
    this.send({ type: 'sent', turn: t.n, title: card.title });
    void this.finish(t, this.lines.toAgent);
  }

  /** Settles once the owner is not in the middle of something. */
  private ownerQuiet(): Promise<void> {
    return this.ownerSpeaks && !this.closed ? new Promise((r) => this.waiters.push(r)) : Promise.resolve();
  }

  private settle() {
    if (this.ownerSpeaks && !this.closed) return;
    for (const go of this.waiters.splice(0)) go();
  }

  /** Has the answerer write; `route` acts on its tag and says whether what follows is spoken. */
  private async answer(t: Turn, message: () => string, route: (r: Route) => Promise<boolean>) {
    let text = '';
    let rest = '';
    let spoken: Promise<boolean> | undefined;
    let first = true;
    const flow = (whole: boolean) => {
      if (t.cancelled) return;
      if (!spoken) {
        const tag = routeOf(text, whole);
        if (!tag) return;
        rest = tag.rest;
        spoken = route(tag.route).catch((e: unknown) => {
          console.error(`conversation on ${this.c.id}:`, messageOf(e));
          void this.say(t, this.lines.failed);
          return false;
        });
      }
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
    await this.ask(t, lines.ask[what](card.title), async () => {
      const now = this.c.board.item(card.id);
      if (!now || this.newsOf(now).key !== key) return lines.changed(card.title);
      await this.c.run({ do: what, card: card.id });
      this.note += `[The owner said yes: “${card.title}” was ${what === 'approve' ? 'approved' : what === 'stop' ? 'stopped' : 'deleted'}]\n`;
      // approved while its agent is still in a turn, it lands once that is done
      return this.c.board.item(card.id)?.approvesAfterReply ? lines.agreed : lines.done[what](card.title);
    });
  }

  /** Reads out `question`; `yes` runs once the owner agrees, `no` where they do not, or say nothing in time. */
  private async ask(t: Turn, question: string, yes: () => Promise<string> | string, no?: () => void) {
    this.lapse();
    const c: NonNullable<Conversation['confirm']> = { at: Infinity, yes, ...(no ? { no } : {}) };
    this.confirm = c;
    const seconds = await this.say(t, question);
    if (this.confirm !== c) return;
    // they said something else before it was read out
    if (t.cancelled) return this.lapse();
    c.at = Date.now();
    this.send({ type: 'confirm', question });
    const due = c.at + seconds * 1000 + (this.o.confirmMs ?? CONFIRM_MS);
    const look = () => {
      if (this.confirm !== c) return;
      // they are answering right now
      if ((this.ownerSpeaks || this.draft) && Date.now() < due + CONFIRM_GRACE_MS) c.timer = setTimeout(look, 500);
      else {
        this.lapse();
        this.pump();
      }
    };
    c.timer = setTimeout(look, due - Date.now());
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
    // a yes said before the question was read out answers something else
    const answer = t.began >= c.at ? yesOrNo(t.text) : null;
    if (answer !== true) this.lapse();
    if (answer === null) return void this.take(t, '[They did not say yes or no to the question, so nothing was done]\n');
    t.taken = true;
    if (!answer) return this.finish(t, this.lines.left);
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
    try {
      const heard = await commander.hear(t.text, t.focus, [], { aloud: true });
      commander.announce(heard, t.focus.card && this.c.board.item(t.focus.card) ? t.focus.card : undefined, heard.talk, true);
    } catch (e) {
      console.error(`conversation on ${this.c.id}:`, messageOf(e));
      this.replies.push({ begin: () => void this.finish(this.begin(), this.lines.failed) });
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
    const said = sentences(heard.confirm, true).done.slice(0, SPOKEN_SENTENCES).map((s) => this.say(t, s));
    if (token && commander.grave(token))
      return this.ask(
        t,
        this.lines.confirm,
        () => {
          commander.arm(token, 0);
          return this.lines.agreed;
        },
        () => void commander.undo(token),
      );
    const seconds = (await Promise.all(said)).reduce((a, b) => a + b, 0);
    // also where they spoke into it: the notice shows the rest
    if (token || heard.wish) commander.show(heard, card, talk, seconds * 1000 + UNDO_MS);
    // they heard it
    if (talk !== undefined && !t.cancelled) board.sheet.read([talk]);
    if (token) this.last = { token, undo: () => commander.undo(token) };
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
    if (this.renewing || this.fresh || this.closed || this.answerer.read < RENEW_AT) return;
    this.renewing = true;
    const next = this.c.answerer(prompt(this.language));
    void this.warm(next).then((failed) => {
      this.renewing = false;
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

  /** Says the next thing it has to say by itself: never while the owner or Obeya speaks, or a yes is awaited. */
  private pump() {
    this.settle();
    const busy = this.ownerSpeaks || !!this.draft || !!this.confirm || (!!this.current && !this.current.over);
    if (!this.closed) this.o.hold?.(busy || this.played < this.clips || this.replies.length > 0);
    if (!this.ready || this.closed || busy || this.played < this.clips) return;
    (this.replies.shift() ?? this.news.shift())?.begin();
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
