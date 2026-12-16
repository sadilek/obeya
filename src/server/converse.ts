// The conversation mode (prototype): the owner talks with an open microphone and Obeya answers by
// voice, for the whole canvas. The page cuts their speech into utterances (src/ui/converse.tsx);
// Parakeet writes one down; a fast model (Haiku 5.5, on the Claude login) answers or says where the
// words go; each sentence is spoken as soon as it is complete. What the owner asks done goes out in
// their own words: to the open card's agent, else to the Coordinator. Approving, stopping and
// deleting are read back by the server itself and wait for a spoken yes.

import { query, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { piperFiles } from '../../plugin/skills/demo/lib/voices.ts';
import lexicon from '../../plugin/skills/demo/lib/lexicon.de.json';
import { agentListens } from '../core/card';
import { messageOf } from '../core/text';
import type { Item } from '../core/types';
import type { CanvasRuntime } from './canvas';
import { claudeExecutable, spawnHere } from './claude';
import type { Focus } from './commands';
import { resource } from './resources';
import { cleanEnv } from './runtime';
import { transcribe } from './said';
import { Sidecar, type Transcriber } from './voice';

/** Named in full: the short name "haiku" still gave Haiku 4.5, which claimed to have done what it had no tool for. */
const MODEL = 'claude-haiku-5-5';
/** How long a question for a yes stands. */
const CONFIRM_MS = 45_000;
/** What the server says itself, word for word the same each time: spoken once, ahead. */
const FIXED = ['Moment.', 'Okay.', 'Ist weitergegeben.', 'Moment, ich kümmere mich darum.'];
/** An utterance that goes on within this time of the one before is the same thought, after a pause to think. */
const SAME_THOUGHT_MS = 2500;

const PROMPT = `You are the voice of Obeya, a canvas on which the owner directs coding agents; each card is a task an agent works on. The owner talks to you with an open microphone and hears your answer spoken. Their words come from speech recognition and may be misheard: read them with the cards in mind.

You are fast, not powerful: you know only the list of cards that comes with the messages (the newest list holds), and you can do nothing yourself. What the owner wants done, the server passes on in their own words. You choose where by the tag that starts every reply:

@say — you answer yourself, from the cards: questions, small talk, or a question back when you did not understand.
@agent — the words are for the agent of the open card: an instruction, a wish, an answer to its question, or a question only that agent can answer. Write the tag and nothing else: the server passes them on word for word and says so.
@obeya — the owner wants something of Obeya: a new task or idea, starting a card, a message for a card that is not the open one, snoozing, pausing, a rule to remember, or an answer that takes looking up. Write the tag and nothing else: Obeya reads their words, and its confirmation is spoken.
@approve K4, @stop K4, @delete K4 — the owner wants the work of that card approved (released, accepted), its agent stopped, or the planned card deleted. Write the tag with the card's number and nothing else: the server asks the owner to confirm. With no card that fits, use @say and ask which one.
@undo — the owner takes back what was last passed on to Obeya. Nothing else after it.
@none — the words were clearly not for you (talk with somebody else in the room, a half word, a thinking noise). Nothing else after it.

After the tag, on the same line, comes what is spoken:
- in German, with "du", as one says it aloud: one or two short sentences, no lists, no markdown, no card numbers, numbers as words;
- the first sentence carries the answer in at most eight words; details come after it;
- the cards' texts may be in English: say what they mean in German, and keep the cards' titles as they are;
- only what the list says. How long something will still take you do not know.

Messages in [brackets] come from the server, not from the owner. [event] tells of something that happened on a card: tell the owner with @say in one or two sentences, beginning with the card's title, and what it needs of them.`;

export interface Reply {
  tag: 'say' | 'agent' | 'obeya' | 'approve' | 'stop' | 'delete' | 'undo' | 'none';
  card?: number;
}

/** The tag a reply starts with, once enough of it is there; `rest` is what is spoken. */
export function tagOf(text: string, whole: boolean): { reply: Reply; rest: string } | null {
  const s = text.trimStart();
  if (!s) return null;
  // a reply that forgot its tag is an answer
  if (!s.startsWith('@')) return { reply: { tag: 'say' }, rest: s };
  const grave = /^@(approve|stop|delete)\s+K?\s?(\d+)(?=\D|$)/i.exec(s);
  if (grave && (whole || s.length > grave[0].length)) return { reply: { tag: grave[1]!.toLowerCase() as Reply['tag'], card: Number(grave[2]) }, rest: '' };
  const m = /^@(say|agent|obeya|undo|none)\b[\s:—-]*/i.exec(s);
  if (m && (whole || s.length > m[0].length)) return { reply: { tag: m[1]!.toLowerCase() as Reply['tag'] }, rest: s.slice(m[0].length) };
  return whole ? { reply: { tag: 'say' }, rest: s.replace(/^@\w*\s*/, '') } : null;
}

/** The sentences complete in `text`, and what remains of it. */
export function sentences(text: string, whole: boolean): { done: string[]; rest: string } {
  const done: string[] = [];
  let rest = text;
  for (;;) {
    // not after an ordinal or an abbreviation ("am 3. Mai", "z. B.")
    const m = /^([\s\S]*?(?:[^\d\s.][.!?…]|\d[!?…]|\d{4}\.)["“”»)]?)\s+(?=\S)/.exec(rest);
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
const YES = /^(ja|yeah|yep|jo|jawohl|jep|genau|okay|ok|klar|yes|sicher|gerne?|bitte|mach(e)?( das| es)?|tu( das| es)?)\b/i;
const NO = /\b(nein|nee|nicht|lieber nicht|stopp?|halt|abbrechen|warte|no)\b/i;
/** Whether `text` is a clear yes or no to the question just read out; anything longer or unclear is neither. */
export function yesOrNo(text: string): boolean | null {
  const s = text.trim();
  if (NO.test(s)) return false;
  return YES.test(s) && s.split(/\s+/).length <= 6 ? true : null;
}

const SPOKEN = Object.entries(lexicon as Record<string, string>).sort(([a], [b]) => b.length - a.length);
/** English words as the German voice reads them right. */
const respelt = (text: string) => SPOKEN.reduce((t, [word, said]) => t.replace(new RegExp(`(?<![\\p{L}])${word}(?![\\p{L}])`, 'gu'), said), text).replace(/[„“”"»«*_`]/g, '');

/** The German voice, held loaded: Thorsten on Kokoro, or Piper's where that does not start. */
export class Speaker {
  private sidecar: Sidecar;
  voice: 'kokoro' | 'piper' = process.env.OBEYA_TALK_VOICE === 'piper' ? 'piper' : 'kokoro';
  private starting?: Promise<void>;
  private fixed = new Map<string, { wav: string; seconds: number; took: number }>();

  constructor(private home: string) {
    this.sidecar = this.make();
  }

  private make() {
    const script = join(resource('voice'), 'speak_sidecar.py');
    // Piper as Obeya installed it for demos; a scratch home has none of its own
    const piper = [this.home, join(homedir(), '.obeya')].map((h) => piperFiles({ language: 'de', voice: 'piper' }, h)).find((f) => existsSync(f.onnx));
    return this.voice === 'kokoro'
      ? new Sidecar('speech', () => ['uv', 'run', '--quiet', '--no-project', '--python', '3.12', '--with', 'kokoro', 'python', '-W', 'ignore', script, '--voice', 'kokoro'])
      : new Sidecar('speech', () => [piper?.python ?? 'python3', script, '--voice', 'piper', '--onnx', piper?.onnx ?? '']);
  }

  ready(): Promise<void> {
    return (this.starting ??= this.sidecar.ready().catch(async (e) => {
      if (this.voice === 'piper') throw e;
      console.error(`conversation: ${messageOf(e)}; Piper speaks instead`);
      this.voice = 'piper';
      this.sidecar = this.make();
      await this.sidecar.ready();
    }));
  }

  async speak(text: string): Promise<{ wav: string; seconds: number; took: number }> {
    await this.ready();
    const had = this.fixed.get(text);
    if (had) return had;
    const clip = (await this.sidecar.request({ text: respelt(text) })) as { wav: string; seconds: number; took: number };
    if (FIXED.includes(text)) this.fixed.set(text, clip);
    return clip;
  }

  stop() {
    this.sidecar.stop();
  }
}

/** The fast answerer: one Haiku session, started with the mode, whose text comes as it is written. */
class Answerer {
  private q!: Query;
  private inbox: SDKUserMessage[] = [];
  private wake = () => {};
  private abort = new AbortController();
  private turn: { of: Turn | null; delta: (text: string) => void; end: (error?: string) => void } | null = null;
  /** One message at a time. */
  private last: Promise<unknown> = Promise.resolve();

  constructor() {
    const self = this;
    async function* prompt() {
      for (;;) {
        while (!self.inbox.length) await new Promise<void>((r) => (self.wake = r));
        yield self.inbox.shift()!;
      }
    }
    const claude = claudeExecutable();
    this.q = query({
      prompt: prompt(),
      options: {
        cwd: tmpdir(),
        model: MODEL,
        tools: [],
        settingSources: [],
        strictMcpConfig: true,
        persistSession: false,
        includePartialMessages: true,
        thinking: { type: 'disabled' },
        systemPrompt: PROMPT,
        abortController: this.abort,
        env: cleanEnv(),
        ...(claude ? { pathToClaudeCodeExecutable: claude } : {}),
        spawnClaudeCodeProcess: spawnHere((text) => console.error(`conversation: ${text.trim()}`)),
      },
    });
    void (async () => {
      let error: string | undefined;
      try {
        for await (const m of this.q) {
          if (m.type === 'system' && m.subtype === 'init') console.log(`conversation: answers come from ${m.model}`);
          else if (m.type === 'stream_event' && m.event.type === 'content_block_delta' && m.event.delta.type === 'text_delta') this.turn?.delta(m.event.delta.text);
          else if (m.type === 'assistant' && m.error) error = m.error === 'rate_limit' ? 'limit' : m.error;
          else if (m.type === 'result') {
            this.turn?.end(error ?? (m.is_error && m.subtype === 'success' ? m.result : undefined));
            error = undefined;
          }
        }
      } catch (e) {
        error = messageOf(e);
      }
      this.turn?.end(error ?? 'ended');
    })();
  }

  /** Asks for `of`, unless that is cancelled by the time it is its turn: `text` is written then, from what is known then. */
  ask(of: Turn | null, text: () => string, delta: (text: string) => void): Promise<string | undefined> {
    const run = this.last.then(() => {
      if (of?.cancelled) return undefined;
      return new Promise<string | undefined>((resolve) => {
        this.turn = { of, delta, end: (error) => ((this.turn = null), resolve(error)) };
        this.inbox.push({ type: 'user', message: { role: 'user', content: text() }, parent_tool_use_id: null });
        this.wake();
      });
    });
    this.last = run;
    return run;
  }

  /** Ends the answer to `of`, if that is being written. */
  interrupt(of: Turn) {
    if (this.turn?.of === of) void this.q.interrupt().catch(() => {});
  }

  close() {
    this.abort.abort();
  }
}

/** What a turn took, in milliseconds from the moment the owner stopped speaking (an event: from when it began). */
export interface TurnLog {
  at: string;
  turn: number;
  /** Who set the turn off: the owner's words, or a card with news. */
  speaker: 'owner' | 'card';
  transcript: string;
  /** Who got the words, or answered them. */
  to?: string;
  reply?: string;
  /** The pause by which the end of the sentence was recognised. */
  pause?: number;
  transcribed?: number;
  firstToken?: number;
  firstSentence?: number;
  firstSpeech?: number;
  bridge?: number;
  firstSound?: number;
  voice?: string;
  interrupted?: true;
}

interface Turn {
  n: number;
  t0: number;
  text: string;
  cancelled: boolean;
  /** The words went out (to the agent or the Coordinator): what follows is a thought of its own. */
  sentOut: boolean;
  started: number;
  clips: number;
  said: string[];
  log: TurnLog;
  /** Whether the owner was done: nothing is spoken or passed on before. A turn that is not for them to end has it at once. */
  gate: Promise<boolean>;
  open: (done: boolean) => void;
  focus: Focus;
}

/** What the page says of an utterance: when it ended, and what they had heard of the answer they spoke into. */
export interface Spoken {
  ended: number;
  length: number;
  cut?: string;
}

type Signal = { type: 'speaking' | 'quiet' | 'idle' } | { type: 'done'; draft: number; pause: number } | { type: 'sounded'; turn: number; ms: number; bridge?: number };

/** One owner's conversation on one canvas, for as long as the page holds its stream open. */
export class Conversation {
  private answerer = new Answerer();
  private send: (event: Record<string, unknown>) => void = () => {};
  private turns = 0;
  private current: Turn | null = null;
  /** The newest utterance, begun on before it was sure to be over. */
  private draft: { id: number; turn: Promise<Turn | null>; made?: Turn | null; stale: boolean } | null = null;
  private ownerSpeaks = false;
  private playing = false;
  private speaking: Promise<unknown> = Promise.resolve();
  private confirm: { question: string; yes: () => Promise<string> | string; no?: () => void; until: number } | null = null;
  private lastToken: string | undefined;
  private note = '';
  private cards = '';
  private events: { card: string; text: string }[] = [];
  private known = new Map<string, string>();
  private off: () => void;
  private logs = new Map<number, TurnLog>();
  private closed = false;

  constructor(
    private c: CanvasRuntime,
    private transcriber: Transcriber,
    private speaker: Speaker,
    private home: string,
  ) {
    for (const i of c.board.snapshot().items) this.known.set(i.id, this.news(i).key);
    this.off = c.board.onChange(() => this.look());
  }

  stream(signal: AbortSignal): Response {
    const encoder = new TextEncoder();
    let beat: ReturnType<typeof setInterval>;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.send = (e) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`));
          } catch {}
        };
        beat = setInterval(() => this.send({ type: 'beat' }), 20_000);
        signal.addEventListener('abort', () => this.close());
        void this.start();
      },
      cancel: () => this.close(),
    });
    this.stopBeat = () => clearInterval(beat);
    return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
  }
  private stopBeat = () => {};

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stopBeat();
    this.off();
    this.answerer.close();
    this.confirm?.no?.();
  }

  /** Loads everything before the owner is told to speak: the first answer of a new session takes two to four seconds. */
  private async start() {
    try {
      this.transcriber.warm?.();
      const [error] = await Promise.all([this.answerer.ask(null, () => `${this.context({})}\n[The owner just turned the conversation on. Reply with "@none".]`, () => {}), this.speaker.ready()]);
      if (error) throw new Error(error);
      const bridges = (await Promise.all(FIXED.map((x) => this.speaker.speak(x)))).slice(0, 2);
      this.send({ type: 'ready', voice: this.speaker.voice, bridges: bridges.map((b) => b.wav) });
    } catch (e) {
      console.error('conversation:', messageOf(e));
      this.send({ type: 'failed', limit: messageOf(e) === 'limit' });
    }
  }

  // ------------------------------------------------------------ what the page says

  signal(s: Signal): void | Promise<void> {
    if (s.type === 'speaking') this.ownerSpeaks = true;
    else if (s.type === 'done') return this.done(s.draft, s.pause);
    else if (s.type === 'quiet') {
      this.ownerSpeaks = false;
      this.dropDraft();
    }
    else if (s.type === 'idle') this.playing = false;
    else if (s.type === 'sounded') {
      const log = this.logs.get(s.turn);
      if (log) {
        log.firstSound = Math.round(s.ms);
        if (s.bridge !== undefined) log.bridge = Math.round(s.bridge);
      }
    }
    if (s.type === 'quiet' || s.type === 'idle') this.pump();
  }

  /**
   * An utterance that may be over: the page sends it after a fifth of a second of silence, and the
   * answer begins to be written. It counts once the page says the owner was done (`done`); if they
   * speak on, the next one takes its place.
   */
  hear(id: number, audio: Blob, focus: Focus, spoken: Spoken) {
    this.dropDraft();
    const t0 = Date.now() - spoken.ended;
    const draft: NonNullable<Conversation['draft']> = { id, stale: false, turn: Promise.resolve(null) };
    this.draft = draft;
    draft.turn = (async () => {
      const said = await transcribe(this.transcriber, this.c, audio);
      // a cough, a door
      if (draft.stale || !said || !/\p{L}{2}/u.test(said)) return null;
      const before = this.current;
      let text = said;
      let note = '';
      // the owner went on after a pause to think, before anything came of the first half: one thought
      if (before && !before.sentOut && !before.log.firstSound && before.log.speaker === 'owner' && t0 - spoken.length - before.t0 < SAME_THOUGHT_MS) {
        text = `${before.text} ${said}`;
        note = '[They went on speaking before you answered; this replaces what they said last]\n';
        this.cancel(before);
      } else if (spoken.cut) note = `[They cut you off; of your last answer they heard only: “${spoken.cut}”]\n`;
      const t = this.make(text, 'owner', t0, focus);
      draft.made = t;
      t.log.transcribed = Date.now() - t0;
      // a yes or no needs no model
      if (!this.confirm) void this.take(t, note);
      return t;
    })();
  }

  private dropDraft() {
    const d = this.draft;
    if (!d) return;
    this.draft = null;
    d.stale = true;
    if (d.made) this.cancel(d.made);
  }

  /** The owner was done: what the draft `id` prepared goes ahead. */
  private async done(id: number, pause: number) {
    const draft = this.draft;
    if (draft?.id !== id) return;
    const t = await draft.turn;
    if (draft.stale) return;
    this.draft = null;
    this.ownerSpeaks = false;
    // what Obeya was saying goes on
    if (!t) {
      this.send({ type: 'nothing' });
      return this.pump();
    }
    const before = this.current;
    if (before) {
      if (this.playing || !before.log.firstSound) before.log.interrupted = true;
      this.cancel(before);
    }
    this.playing = false;
    this.current = t;
    t.started = Date.now();
    t.log.pause = pause;
    this.send({ type: 'heard', turn: t.n, text: t.text });
    t.open(true);
    if (this.confirm) await this.confirmed(t);
  }

  // ------------------------------------------------------------ a turn

  /** A turn that begins by itself: news, a confirmation. */
  private begin(text: string, speaker: TurnLog['speaker'], t0: number): Turn {
    const t = this.make(text, speaker, t0, {});
    t.open(true);
    return (this.current = t);
  }

  private make(text: string, speaker: TurnLog['speaker'], t0: number, focus: Focus): Turn {
    const n = ++this.turns;
    const log: TurnLog = { at: new Date().toISOString(), turn: n, speaker, transcript: text };
    this.logs.set(n, log);
    this.logs.delete(n - 20);
    const { promise: gate, resolve: open } = Promise.withResolvers<boolean>();
    return { n, t0, text, cancelled: false, sentOut: false, started: Date.now(), clips: 0, said: [], log, gate, open, focus };
  }

  private cancel(t: Turn) {
    if (t.cancelled) return;
    t.cancelled = true;
    t.open(false);
    this.answerer.interrupt(t);
  }

  /** The owner's answer to a question that waits for a yes; other words let it lapse. */
  private async confirmed(t: Turn) {
    const c = this.confirm!;
    this.confirm = null;
    this.send({ type: 'confirm', question: null });
    const answer = Date.now() < c.until ? yesOrNo(t.text) : null;
    if (answer !== true) c.no?.();
    if (answer === null) return void this.take(t, '[They did not say yes or no to the question, so nothing was done]\n');
    t.log.to = answer ? 'confirmed' : 'refused';
    t.sentOut = true;
    let reply = 'Gut, ich lasse es.';
    if (answer)
      try {
        reply = await c.yes();
      } catch (e) {
        reply = 'Das ging leider nicht.';
        console.error('conversation:', messageOf(e));
      }
    void this.say(t, reply);
    await this.finish(t);
  }

  private async take(t: Turn, note: string) {
    const { focus } = t;
    const open = focus.card ? this.c.board.item(focus.card) : undefined;
    await this.answer(t, () => `${this.context(focus)}${this.takeNote()}${note}The owner says: ${t.text}`, async (r) => {
      if (!(await t.gate) || t.cancelled) return false;
      if (r.tag === 'agent' && open && agentListens(open)) {
        // in their own words, before the sentence that says so is spoken
        await this.settled();
        if (t.cancelled) return false;
        t.sentOut = true;
        t.log.to = `agent of “${open.title}”`;
        // news from before these words is out of date with them
        this.events = this.events.filter((e) => e.card !== open.id);
        this.c.tell(open.id, t.text, [], true);
        this.send({ type: 'sent', turn: t.n, to: 'agent', title: open.title });
        // said by the server, once it is true
        void this.say(t, 'Ist weitergegeben.');
        return false;
      }
      if (r.tag === 'agent' || r.tag === 'obeya') {
        await this.settled();
        if (t.cancelled) return false;
        t.sentOut = true;
        t.log.to = 'coordinator';
        this.send({ type: 'sent', turn: t.n, to: 'obeya' });
        void this.command(t, focus);
        void this.say(t, 'Moment, ich kümmere mich darum.');
        return false;
      }
      if (r.tag === 'approve' || r.tag === 'stop' || r.tag === 'delete') {
        this.askFirst(t, r.tag, r.card!);
        return false;
      }
      if (r.tag === 'undo') {
        t.log.to = 'undo';
        this.say(t, this.lastToken && this.c.commander.undo(this.lastToken) ? 'Ist zurückgenommen.' : 'Da gibt es nichts mehr zurückzunehmen.');
        return false;
      }
      if (r.tag === 'none') {
        t.log.to = 'nobody';
        this.send({ type: 'nothing', turn: t.n });
        return false;
      }
      t.log.to = 'answerer';
      return true;
    });
  }

  /** Waits a moment while the owner is speaking on: half a sentence goes to nobody. */
  private async settled() {
    for (let i = 0; this.ownerSpeaks && i < 1200; i++) await new Promise((r) => setTimeout(r, 50));
  }

  /** Has Haiku answer; `route` acts on its tag and says whether what follows is spoken. */
  private async answer(t: Turn, message: () => string, route: (r: Reply) => Promise<boolean> | boolean) {
    const since = () => Date.now() - t.t0;
    let text = '';
    let rest = '';
    let reply: Reply | null = null;
    let spoken: Promise<boolean> | null = null;
    const flow = (whole: boolean) => {
      if (t.cancelled) return;
      if (!reply) {
        const tag = tagOf(text, whole);
        if (!tag) return;
        reply = tag.reply;
        rest = tag.rest;
        spoken = Promise.resolve(route(reply));
      }
      const { done, rest: left } = sentences(rest, whole);
      rest = left;
      // a long first sentence starts with its first clause
      const clause = !done.length && !t.log.firstSentence ? /^(.{22,}?[,:;])\s+(?=\S)/.exec(rest) : null;
      if (clause) {
        done.push(clause[1]!);
        rest = rest.slice(clause[0].length);
      }
      if (done.length) t.log.firstSentence ??= since();
      for (const s of done) this.say(t, s, spoken!);
    };
    const error = await this.answerer.ask(t, message, (d) => {
      t.log.firstToken ??= since();
      if (reply) rest += d;
      text += d;
      flow(false);
    });
    if (t.cancelled) return;
    if (error) {
      console.error('conversation:', error);
      this.say(t, error === 'limit' ? 'Dein Claude-Limit ist erreicht. Ich schalte den Gesprächsmodus aus.' : 'Das hat gerade nicht geklappt, sag es bitte noch einmal.');
      if (error === 'limit') void this.speaking.then(() => this.send({ type: 'limit' }));
    } else flow(true);
    await spoken;
    await this.finish(t);
  }

  /** Speaks `text` after what is being spoken; nothing of it once the turn is cancelled or `when` says no. */
  private say(t: Turn, text: string, when: Promise<boolean> | boolean = true) {
    this.speaking = this.speaking.then(async () => {
      if (t.cancelled) return;
      try {
        const clip = await this.speaker.speak(text);
        // ready before it is sure that it will be said
        if (!t.cancelled) t.log.firstSpeech ??= Date.now() - t.t0;
        if (!(await when) || t.cancelled || this.closed) return;
        this.playing = true;
        t.said.push(text);
        this.send({ type: 'audio', turn: t.n, text, wav: clip.wav, seconds: clip.seconds });
      } catch (e) {
        console.error('conversation:', messageOf(e));
        this.send({ type: 'audio', turn: t.n, text, seconds: 0 });
      }
    });
    return this.speaking;
  }

  private async finish(t: Turn) {
    await this.speaking;
    if (t.cancelled && !t.log.to) return;
    this.send({ type: 'end', turn: t.n });
    if (this.current === t && t.said.length === 0) this.current = null;
    // the page reports the first sound a moment after it got it
    setTimeout(() => {
      t.log.reply = t.said.join(' ');
      t.log.voice = this.speaker.voice;
      appendFileSync(join(this.home, 'conversation.jsonl'), `${JSON.stringify(t.log)}\n`);
      this.send({ type: 'log', log: t.log });
      if (this.current === t && !this.playing) this.current = null;
      this.pump();
    }, 1500);
  }

  /** The Coordinator reads the owner's words, and its confirmation is spoken; a grave action waits for a yes. */
  private async command(t: Turn, focus: Focus) {
    const { commander } = this.c;
    const h = await commander.hear(t.text, focus, [], {});
    const grave = h.token && commander.actionsOf(h.token).some((x) => ['approve', 'stop', 'delete', 'dismiss', 'discard', 'drop', 'merge', 'configure'].includes(x));
    // the owner is elsewhere in the conversation by now: it comes when they are quiet
    const after = this.begin(`Obeya: ${h.confirm}`, 'card', Date.now());
    after.log.to = 'owner';
    after.sentOut = true;
    await this.settled();
    for (const s of sentences(h.confirm, true).done.slice(0, 3)) this.say(after, s);
    if (h.token && grave) this.ask(after, 'Soll ich das wirklich tun?', () => (commander.arm(h.token!), 'Ist gemacht.'), () => void commander.undo(h.token!));
    else if (h.token) {
      this.lastToken = h.token;
      commander.arm(h.token);
    }
    await this.finish(after);
  }

  /** Approving, stopping, deleting: the server names the card it would act on, and waits. */
  private askFirst(t: Turn, what: 'approve' | 'stop' | 'delete', number: number) {
    const card = this.c.board.snapshot().items.find((i) => i.number === number);
    t.log.to = `confirmation: ${what}`;
    if (!card) return void this.say(t, 'Welche Karte meinst du?');
    const fits = what === 'approve' ? card.state === 'waiting' && card.need !== 'question' : what === 'stop' ? !!card.inTurn || card.state === 'working' : card.state === 'planned';
    if (!fits) return void this.say(t, what === 'approve' ? `„${card.title}“ ist noch nicht fertig zum Freigeben.` : what === 'stop' ? `An „${card.title}“ arbeitet gerade niemand.` : `„${card.title}“ kann ich nicht löschen, daran wurde schon gearbeitet.`);
    const [verb, done] = { approve: ['freigeben', 'freigegeben'], stop: ['stoppen', 'gestoppt'], delete: ['löschen', 'gelöscht'] }[what] as [string, string];
    this.ask(t, `Soll ich „${card.title}“ wirklich ${verb}?`, async () => {
      // the card may have moved on since the question
      this.note = `[The owner said yes: “${card.title}” was ${what === 'approve' ? 'approved' : what === 'stop' ? 'stopped' : 'deleted'}]\n`;
      await this.c.run({ do: what, card: card.id });
      return `„${card.title}“ ist ${done}.`;
    });
  }

  private ask(t: Turn, question: string, yes: () => Promise<string> | string, no?: () => void) {
    this.confirm = { question, yes, no, until: Date.now() + CONFIRM_MS };
    this.send({ type: 'confirm', question });
    this.say(t, question);
  }

  // ------------------------------------------------------------ what it knows

  private takeNote(): string {
    const n = this.note;
    this.note = '';
    return n;
  }

  /** The cards, where they changed since Haiku last heard of them, and the card in view. */
  private context(focus: Focus): string {
    const cards = this.c.commander.digest().join('\n');
    const open = focus.card ? this.c.board.item(focus.card) : undefined;
    const now = new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    const news = cards === this.cards ? '' : `[The cards now:\n${cards || '(none)'}]\n`;
    this.cards = cards;
    return `${news}[It is ${now}. ${open ? `Open card: “${open.title}”${agentListens(open) ? ', its agent listens' : ', no agent listens on it'}` : 'No card is open'}]\n`;
  }

  /** What of a card is worth telling unasked: a question, a handover, its landing. */
  private news(i: Item): { key: string; text?: string } {
    const summary = i.state === 'waiting' ? this.c.board.summary(i.id)?.trim() : undefined;
    const key = JSON.stringify([i.state, i.need ?? '', i.question?.text ?? '', summary ?? '', !!i.answering]);
    if (i.state === 'waiting' && i.need === 'question') return { key, text: `The agent of “${i.title}” asks the owner: ${i.question?.text ?? ''}${i.question?.options?.length ? ` (options: ${i.question.options.join(', ')})` : ''}` };
    if (i.state === 'waiting' && i.need) return { key, text: `The agent of “${i.title}” finished and waits for the owner's approval. Its report: ${summary ?? ''}` };
    if (i.state === 'live') return { key, text: `The work of “${i.title}” is on the main branch now.` };
    return { key };
  }

  private look() {
    for (const i of this.c.board.snapshot().items) {
      const { key, text } = this.news(i);
      const before = this.known.get(i.id);
      if (before === key) continue;
      this.known.set(i.id, key);
      if (before === undefined) continue;
      this.events = this.events.filter((e) => e.card !== i.id);
      if (text) this.events.push({ card: i.id, text });
    }
    this.pump();
  }

  /** Tells the next piece of news, never while the owner or Obeya speaks, or a yes is awaited. */
  private pump() {
    if (this.closed || this.ownerSpeaks || this.playing || (this.current && !this.current.cancelled && Date.now() - this.current.started < 20_000)) return;
    if (this.confirm && Date.now() < this.confirm.until) return;
    const e = this.events.shift();
    if (!e) return;
    const t = this.begin(e.text, 'card', Date.now());
    t.log.to = 'owner';
    this.send({ type: 'news', turn: t.n, card: e.card });
    void this.answer(t, () => `${this.context({})}${this.takeNote()}[event] ${e.text}`, (r) => r.tag === 'say');
  }
}

/** The conversations that run, one per canvas, and the voice they share. */
export class Conversations {
  private running = new Map<string, Conversation>();
  private speaker?: Speaker;

  constructor(
    private transcriber: Transcriber,
    private home: string,
  ) {}

  open(c: CanvasRuntime, signal: AbortSignal): Response {
    this.running.get(c.id)?.close();
    this.speaker ??= new Speaker(this.home);
    const conversation = new Conversation(c, this.transcriber, this.speaker, this.home);
    this.running.set(c.id, conversation);
    return conversation.stream(signal);
  }

  of(c: CanvasRuntime): Conversation | undefined {
    return this.running.get(c.id);
  }

  /** The measured turns, the newest last. */
  logs(): TurnLog[] {
    try {
      return readFileSync(join(this.home, 'conversation.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as TurnLog);
    } catch {
      return [];
    }
  }
}

const VAD = 'node_modules/@ricky0123/vad-web/dist';
const ORT = 'node_modules/onnxruntime-web/dist';
/** What the page's voice activity detection loads (prototype: from this checkout's node_modules). */
const ASSETS: Record<string, string> = {
  'ort.js': `${ORT}/ort.wasm.min.js`,
  'vad.js': `${VAD}/bundle.min.js`,
  'vad.worklet.bundle.min.js': `${VAD}/vad.worklet.bundle.min.js`,
  'silero_vad_v6.onnx': `${VAD}/silero_vad_v6.onnx`,
  'ort-wasm-simd-threaded.mjs': `${ORT}/ort-wasm-simd-threaded.mjs`,
  'ort-wasm-simd-threaded.wasm': `${ORT}/ort-wasm-simd-threaded.wasm`,
};

export function serveVad(req: Request): Response {
  const name = new URL(req.url).pathname.split('/').at(-1)!;
  const path = Object.hasOwn(ASSETS, name) ? ASSETS[name]! : undefined;
  if (!path) return new Response('not found', { status: 404 });
  return new Response(Bun.file(join(import.meta.dir, '../..', path)), { headers: { 'content-type': name.endsWith('.wasm') ? 'application/wasm' : /js$/.test(name) ? 'text/javascript; charset=utf-8' : 'application/octet-stream', 'cache-control': 'max-age=86400' } });
}
