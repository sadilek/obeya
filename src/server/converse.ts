// The conversation mode: the owner talks with an open microphone and Obeya answers by voice, for the
// whole canvas. The page cuts their speech into utterances (src/ui/ear.ts); the speech recognition
// writes one down; a small, fast model (answerer.ts) answers, or says where the words go; each
// sentence is spoken as soon as it is complete (converse-voice.ts). What the owner asks done goes out
// in their own words: to the open card's agent, else to the Coordinator. Stopping, deleting and
// approving wait for a spoken yes, which the server itself asks for and understands: no model is
// trusted with it. Approving a card that leaves no doubt which one it is goes without the question,
// with "Undo" for a misheard word.

import { type AnsweredBy, brokenOff, type ConverseEvent, type ConverseSignal, type Drafted, firstClause, markupAt, ownVoice, type Route, routeOf, sentenceComplete, sentences, settledOn, type Spoken, startsOver, takesBack, yesOrNo } from '../core/converse';
import { agentListens, deletable, handedOver } from '../core/card';
import { type Language, LANGUAGE_NAMES, LANGUAGES, ownWords, spokenIn, writtenIn } from '../core/locale';
import { MESSAGES } from '../core/messages';
import { clip, messageOf, oneLine } from '../core/text';
import type { CardEvent, Item, Usage, UsageLimit } from '../core/types';
import { HARNESS_NAMES } from '../core/agents';
import { cardTag } from '../core/card-number';
import { withTimeout } from '../core/late';
import type { AnswererSelf, Talker, Unanswered } from './answerer';
import type { CanvasRuntime, Listener } from './canvas';
import type { Command, Focus, Heard } from './commands';
import { NoUv, type Speaker } from './converse-voice';
import { failureReason } from './runtime';
import { transcribe } from './said';
import type { Transcriber } from './voice';

/** How long a question for a yes stands once it was read out. */
const CONFIRM_MS = 45_000;
/** How long past that for words the owner is in the middle of then. */
const CONFIRM_GRACE_MS = 15_000;
/** How long after words that broke off in the middle of a sentence the rest of it may come. */
const REST_MS = 15_000;
/** How long "Undo" stays after the sentence that says what happens was heard, for the owner to say it. */
const UNDO_MS = 8000;
/** Longer than the longest utterance (ear.ts): so long a command waits for the owner to finish. */
const SPEAKING_MS = 4 * 60_000;
/** A question the page never says was heard lapses after this. */
const UNHEARD_MS = 3 * 60_000;
/** How long words that go out wait for those of the owner's before them to go first, and a restart for the Coordinator to read them. */
const PATIENCE_MS = 5 * 60_000;
/** A page that told nothing for so long while the owner seems to speak holds up no restart. */
const SILENT_MS = 5 * 60_000;
/** The answerer starts anew once it has read this many characters: what it read before makes it slower and forgetful. */
const RENEW_AT = 120_000;
/** What a new answerer is told of what was said last. */
const RECENT = 12;
/** The sentences of the Coordinator's reply that are spoken; the whole of it stands in writing. */
const SPOKEN_SENTENCES = 3;
/** How many look-ups (a card's text, the usage) one answer may take. */
const LOOK_UPS = 3;
/** How long the usage limits may take to fetch while the owner waits for the answer. */
const USAGE_MS = 10_000;
/** How much of a card the answerer reads: the open card's with the messages, any card's on request (`@read`). */
const GLANCE = { task: 800, messages: 3, message: 300 };
const READ = { task: 4000, messages: 8, message: 1200 };
/** The tags after which what the answerer writes is spoken. */
const SPOKEN: Route['to'][] = ['say', 'ask', 'open', 'close', 'canvas'];
/** How many of the last answers' times the answerer is sent when the owner asks how fast it is. */
const TIMES = 5;
/**
 * A draft asks the answerer before the owner is done only while it may send more than this many
 * messages before its rate limit: these are kept for the words that count, which ask once the owner
 * is done. Replayed on a conversation of five minutes, with a service that allows five a minute, three
 * kept all words that counted on it, while fewer let some go to the slower stand-in.
 */
const SPARE = 3;
/** How long an utterance waits at most for the descriptions of the screenshots in the field, beyond those that came. */
const DESCRIBED_MS = 20_000;
/** How much of the field's typed text and quote the answerer reads. */
const FIELD_TEXT = 1500;
/** What the answerer reads for a screenshot whose description did not come. */
const UNKNOWN_SHOT = 'Screenshot, content unknown.';
/** What of a card's conversation it reads: what was said on it (its handover too), not what its agent did, nor its status lines, which the list of cards has. */
const SAID: CardEvent['kind'][] = ['say', 'question', 'answer', 'review', 'talk'];


/** What the answerer is, and how it chooses where the owner's words go. Exported for the live routing eval (`scripts/converse-routes.ts`). */
export const answererPrompt = (language: Language, self: AnswererSelf) => `You are the quick voice of Obeya, the control room in which the owner directs a team of coding agents. Each card on the canvas is a task; its agent works on it. The owner talks with you by voice: their words come through speech recognition and may be misheard; your words are spoken aloud.

You answer fast and see little: the list of cards that comes with the messages (the newest list holds; "waiting: demo" and "waiting: review" mean that the agent handed its finished work over and the owner is to approve it, "waiting: question" that it asks the owner something), and of the open card its task and the last of its conversation. Behind you is Obeya's Coordinator: the full model that also answers the owner in Obeya's sheet (the side panel), in the same conversation and with the same memory; it reads the plan docs, the code and the whole history of the cards, and looks up what it does not know. You hand the owner's words on to it, or to a card's agent, by the tag that starts every reply; the server passes them on word for word. You choose:

@say — you answer yourself, but only with what you were told outright: what the list of cards says (which card runs, which one waits and for what, what is planned), what the server told you (an [event], a reply of the Coordinator's, a card's text you read), what you are and what you can do, handing questions on included (see "What you are" below); small talk; or a question back when you did not understand the words.
@ask — every other question: why or how, what a card or plan holds beyond its title, state and the text you have, advice and opinions, the code, what Obeya is and can do, what happened before. Also a question you could answer only in part, or by guessing. Never a question about yourself, which you answer with @say. After the tag, one short sentence in your own words that says you are finding out ("Let me check the plan."), never the answer itself: the Coordinator answers, and its answer is spoken once it comes, in a few seconds, or in ten to thirty where it has to look something up. Meanwhile the conversation goes on.
@read K4 — the owner asks what a card says (its task, what its agent did or said last) and you do not have it: the card is not the open one, or more of the open one is needed. Write the tag with the card's number and nothing else: the server sends you the card's text, and you answer then (with @ask where that text does not answer it either).
@usage — the owner asks how much of their subscription's usage is used or left, or when it starts anew. The tag and nothing else: the server sends you the numbers, and you answer then.
@speed — the owner asks how fast you are, or how long your answers take. The tag and nothing else: the server sends you the times it measured, and you answer then, never with a guess.
@open K4 — the owner wants to see a card: the page opens it. After the tag, a few words that say you do it ("Here it is.", "Ich mache sie auf."), as with @say.
@close — the owner wants the open card closed. After the tag, a few words that say you do it ("Closed.", "Ich mache sie zu."), as with @say.
@canvas [Name] — the owner wants to see another canvas ("Switch to the shop canvas.", "Geh auf Super 59."): the page shows it, and the conversation goes on there. In the brackets the canvas's name as the list of canvases has it; after them, a few words that say you do it ("Here is the shop.", "Hier ist Super 59."), as with @say. Where no canvas in the list fits, or several do, @say and ask which one.
@agent — the words are for the agent of the open card: an instruction, a wish, an answer to its question, or a question about its work on that card, which only it knows. Write the tag and nothing else (but what of the field goes with them, see below): the server passes them on word for word and says so.
@obeya — the owner wants something done or changed: a new task or idea, something small done at once (push, close an issue, create a folder), starting a card, a message for a card that is not the open one, snoozing, pausing, a rule to remember ("Remember that …", "From now on …"). Write the tag and nothing else (but what of the field goes with them, see below): the Coordinator reads their words, works out what is missing (a title, the wording), and its confirmation is spoken. Never ask the owner for such details yourself.
@approve K4, @stop K4, @delete K4 — the owner wants the work of that card approved (released, accepted), its agent stopped, or the planned card deleted. Write the tag with the card's number and nothing else: the server asks the owner to confirm where that is needed. With no card that fits, use @say and ask which one.
@undo — the owner takes back what was last passed on. Nothing else after it.
@wait — the words break off in the middle of a sentence: the owner is thinking, and goes on in a moment. The speech recognition ends what it heard before each pause with a full stop, finished or not: words that cannot stand on their own are @wait, not a question back: a clause with "when", "if", "because", "wenn", "falls", "weil" and no main clause after it ("When the live mode is on.", "Wenn ich den Canvas wechsle."), or a sentence missing its end ("Tell the new task that it shall analyze", "Please create a card for"). The server then joins the rest to them. Nothing else after it.
@none — the words were clearly not for you (talk with somebody else in the room, a thinking noise). Nothing else after it.

In doubt between @say and @ask, choose @ask: a right answer a few seconds later is better than a quick one that is wrong.

The owner's field: what they pasted or typed into the field of the open card (or of Obeya's side panel, or beside the microphone) and have not sent comes with the messages as [The owner's field …] (the newest holds): numbered screenshots, each with a description of what it shows, words they typed, a message they quote. With @agent, @obeya and @ask you decide what of it goes along with their words, and name it in brackets right after the tag: the screenshots by their numbers, "text" for the typed words, "quote" for the quoted message ("@agent [1]", "@obeya [2 text]", "@agent [quote]", "@ask [1] Let me look at the screenshot."). Decide for each item by itself, by what the words are about:
- a screenshot marked "pasted just now" the owner pasted while talking with you, to speak about it: it goes along with the next words you pass on, named or not;
- another screenshot goes along where the words are about what its description shows, or point at something to be seen ("like this", "here", "this error", "look", "on the screenshot") and its description fits them; of several, only those that fit, by their own numbers. One whose description has nothing to do with the words stays, also where something else goes along;
- the typed words go along where the spoken words refer to them ("what I wrote", "as written") or go on from them;
- the quote goes along where the spoken words answer the quoted message or are about it: a short answer ("Stream them.", "Yes, the first one.") to a question it quotes.
What stays is still in the field, and you see it again with the next words. With nothing to take, the tag alone. A question about what a screenshot shows ("What do you see there?") you answer with @say from its description, where that answers it; one that needs more than the description ("What is wrong on the screenshot?") is @ask with the screenshot. Where a screenshot goes along, a few words that say so are enough ("Let me look at the screenshot.").

What you are: ${selfOf(self)} Questions about yourself (what you are, what you can hand on) you answer with @say, from this paragraph, how fast you are with @speed. Asked whether you can pass questions on to a bigger model, answer it yourself with @say: yes, to the Coordinator, the same full model that answers in the side panel.

After the tag, on the same line, comes what is spoken:
- in the owner's language, German (with "du") or English: the one of their most recent words, which the server names ("The owner says (in German): …"); where their words tell none ("Show the demo.", "Karte starten."), it names the one the talk was in until then, and you go by what the words themselves are in; before they said anything, ${LANGUAGE_NAMES[language]}. Then as one says it aloud to the owner ("you", never "the owner"): one or two short sentences, no lists, no markdown, no card numbers, numbers as words;
- the first sentence carries the answer in at most eight words; details come after it;
- the cards' texts may be in another language: say what they mean in yours, and keep the cards' titles as they are;
- only what you were told. How long something will still take you do not know.

Words that go on from what the owner said just before ("And when I switch the canvas …", "conversations we had so far …") finish that thought: read them together with it, and answer or tag the whole.

Messages in [brackets] come from the server, not from the owner. [event, to tell in German] tells of something that happened: tell the owner with @say in the language it names, in one or two sentences, beginning with the card's title where it names one, and what it needs of them. An answer that was looked up begins with what it answers, as one says it when the talk has gone on meanwhile ("I checked why the export needs a byte order mark: …").`;

/** The answerer's model, as it is told of it. */
function selfOf(self: AnswererSelf): string {
  if (self.standsInFor) return `you run on ${self.model}, standing in for ${self.standsInFor}, the fast model that usually answers here, while it is at its limit or fails; it takes over again after that, with what was said.`;
  if (self.standIn) return `you run on ${self.model}, chosen because it answers fast; while it is at its limit or fails, ${self.standIn} answers in your place, with what was said.`;
  return `you run on ${self.model}.`;
}

/** What a question that waits for a yes is about. */
type Act = Command['do'];

/** The grave actions that do one thing to one card, which their question names. */
const ONE_CARD: Act[] = ['approve', 'stop', 'delete', 'dismiss', 'discard', 'drop'];

/** The cards each of the grave actions the server asks about itself fits. */
const FITS: Partial<Record<Act, (i: Item) => boolean>> = {
  approve: handedOver,
  stop: (i) => i.state === 'working' || !!i.inTurn,
  delete: deletable,
};

/** One thing said and what comes of it: the owner's words, or something Obeya tells by itself. */
interface Turn {
  n: number;
  /** The owner's words; none where Obeya speaks by itself. */
  text: string;
  /** When the owner stopped speaking (or Obeya began by itself), and when they began. */
  ended: number;
  began: number;
  /** The last clip of Obeya's they had heard when they began, and what it was saying then, where it was. */
  heard: number;
  cut?: string;
  /** What they said before it, still unanswered, and its words are part of these: it goes once these count. */
  before?: Turn;
  /** Settles once its words went somewhere, or were answered or dropped. */
  went: Promise<void>;
  go: () => void;
  focus: Focus;
  /** The owner was done, so it counts; nothing is spoken or passed on before. */
  gate: Promise<boolean>;
  open: (done: boolean) => void;
  counts: boolean;
  /** Settles once nothing the owner says any more belongs to it. */
  whole: Promise<void>;
  complete: () => void;
  /** It broke off in the middle of a sentence. */
  half?: true;
  /** So plainly that the answerer never read it. */
  unasked?: true;
  /** The language its words are in, where they tell one. */
  language?: Language;
  /** The answerer has it. */
  taken: boolean;
  /** The words went out (to the agent or the Coordinator): what follows is a thought of its own. */
  out: boolean;
  cancelled: boolean;
  over: boolean;
  /** The sentences sent so far, and the last one's clip. */
  said: string[];
  clip?: number;
  /** When it was written down, the answer began, its first sentence was complete, and was sent as sound: where the time goes. */
  marks: { heard?: number; began?: number; sentence?: number; sent?: number };
  /** The model that wrote its answer, where one did. */
  by?: AnsweredBy;
  /** Its sentences are made into sound one after the other. */
  sound: Promise<unknown>;
  /** It stands in the Coordinator's sheet as said and answered here; not what stands elsewhere, or was for nobody. */
  written: boolean;
  /** The field as the answerer read it with these words: the numbers it takes by are those of it. */
  field?: Drafted | null;
  /** What of the field went on with the words. */
  took?: Took;
}

/** What of the owner's field goes with their words: the screenshots (ids), the typed words, the message quoted. */
interface Took {
  key: string;
  images: string[];
  text?: string;
  quote?: Drafted['quote'];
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
  hold?: (what: string, busy: boolean) => void;
  /** The usage limits of the subscriptions, now; null where there are none. */
  usage?: () => Promise<Usage | null>;
  confirmMs?: number;
  /** What the screenshot (its id) shows, in words: the canvas's description where left out (`describeShot`). */
  describe?: (id: string) => Promise<string | null>;
  /** How long "Undo" stays after the sentence that says what happens was heard (`UNDO_MS`). */
  undoMs?: number;
}

/**
 * What a speaker makes into sound, shared by all conversations: each fixed sentence once, and those
 * made ahead only while nothing that is to be said waits for the voice. The voice makes one sentence
 * at a time, so seven fixed sentences made ahead of an answer held it back by seconds (2026-12-18).
 */
class Voice {
  /** The fixed sentences, by language and text. */
  private fixed = new Map<string, Promise<string>>();
  private ahead: { text: string; language: Language; wanted: () => boolean; idle: () => boolean; made: (wav: Promise<string> | undefined) => void }[] = [];
  /** Sentences to be said that are being made into sound. */
  private wanted = 0;
  /** One made ahead is being made. */
  private making = false;
  /** Looks again whether the conversation is idle. */
  private again?: ReturnType<typeof setTimeout>;

  constructor(private speaker: Speaker) {}

  /** `text` as a WAV now; a fixed sentence is made once. */
  speak(text: string, language: Language, fixed: boolean): Promise<string> {
    const key = `${language} ${text}`;
    const had = fixed ? this.fixed.get(key) : undefined;
    if (had) return had;
    this.wanted++;
    const clip = this.speaker.speak(text, language);
    void clip.catch(() => {}).finally(() => {
      this.wanted--;
      this.next();
    });
    if (fixed) this.keep(key, clip);
    return clip;
  }

  /**
   * The fixed sentence `text` once nothing else waits for the voice and `idle` says that nothing is
   * going on (begun in a pause, one would hold back an answer under way for as long as it takes);
   * nothing where `wanted` says no by then.
   */
  later(text: string, language: Language, wanted: () => boolean, idle: () => boolean): Promise<string | undefined> {
    const { promise, resolve } = Promise.withResolvers<string | undefined>();
    this.ahead.push({ text, language, wanted, idle, made: resolve });
    this.next();
    return promise;
  }

  private next(): void {
    if (this.making || this.wanted) return;
    const line = this.ahead[0];
    if (!line) return;
    const key = `${line.language} ${line.text}`;
    const had = this.fixed.get(key);
    if (had || !line.wanted()) {
      this.ahead.shift();
      line.made(had);
      return this.next();
    }
    if (!line.idle()) {
      this.again ??= setTimeout(() => {
        this.again = undefined;
        this.next();
      }, IDLE_LOOK_MS);
      this.again.unref?.();
      return;
    }
    this.ahead.shift();
    this.making = true;
    const clip = this.speaker.speak(line.text, line.language);
    this.keep(key, clip);
    line.made(clip);
    void clip.catch(() => {}).finally(() => {
      this.making = false;
      this.next();
    });
  }

  private keep(key: string, clip: Promise<string>) {
    this.fixed.set(key, clip);
    clip.catch(() => this.fixed.delete(key));
  }
}
/** How often fixed sentences to be made ahead look whether the conversation is idle. */
const IDLE_LOOK_MS = 250;
const voices = new WeakMap<Speaker, Voice>();
const voiceOf = (speaker: Speaker) => voices.get(speaker) ?? voices.set(speaker, new Voice(speaker)).get(speaker)!;

/** The sentences Obeya says without a model in `language`, which are spoken once. */
const fixedLines = (language: Language) => {
  const l = MESSAGES[language].converse;
  return [l.greeting, l.bridge, l.toAgent, l.toObeya, l.toAgentWith(1), l.toObeyaWith(1), l.agreed, l.left, l.undone, l.nothingToUndo, l.which, l.again, l.failed, l.limit];
};
/** Those spoken ahead, as the conversation starts or the owner turns to the language. */
const aheadLines = (language: Language) => {
  const l = MESSAGES[language].converse;
  return [l.greeting, l.bridge, l.toAgent, l.toObeya, l.toAgentWith(1), l.toObeyaWith(1), l.agreed, l.left, l.undone];
};

/** One owner's conversation on one canvas, as long as the page holds its stream open. */
export class Conversation implements Listener {
  /** The conversation language: Obeya's before the owner said anything on the canvas. */
  private readonly language: Language;
  /** The owner's language: the one of their most recent words that tell one, on the canvas before this conversation too. */
  private owner: Language;
  /** The voices this conversation loaded, or loads, by language: the owner may speak another than the conversation's. */
  private voices = new Map<Language, Promise<void>>();
  /** Those being fetched first: what is said in them meanwhile is only written. */
  private fetching = new Set<Language>();
  /** The language of what the page says where an answer is slow in coming. */
  private bridged?: Language;
  private answerer: Talker;
  /** The one that takes its place, once it knows the cards. */
  private fresh?: Talker;
  /** The one that is just getting to know them. */
  private warming?: Talker;
  private controller?: ReadableStreamDefaultController<Uint8Array>;
  private beat?: ReturnType<typeof setInterval>;
  private turns = 0;
  /** The last turns, by number, for the log of where their time went. */
  private made = new Map<number, Turn>();
  private current: Turn | null = null;
  /** The newest utterance, begun on before it was sure to be over. */
  private draft: {
    id: number;
    turn: Promise<Turn | null>;
    made?: Turn;
    route?: Route;
    likely?: true;
    stale: boolean;
    /** The owner was done: it is no longer dropped, only still being written down. */
    done?: true;
    /** Wakes what waits to ask the answerer (`mayAsk`) once the pause grew, the owner was done, or the draft was dropped. */
    wake?: () => void;
  } | null = null;
  /** Settles once the utterances the owner was done with are taken in, in their order. */
  private taking: Promise<unknown> = Promise.resolve();
  private ready = false;
  private closed = false;
  private ownerSpeaks = false;
  /** The clips sent, and up to which the page has none left to play. */
  private clips = 0;
  private played = 0;
  private speaking: Promise<unknown> = Promise.resolve();
  /**
   * The question that waits for a yes; `clip` reads it out, `due`: until when a yes may begin, once it
   * was heard. `plain`: which card it is about leaves no doubt, so a yes may cut into it.
   */
  private confirm: { question: string; plain: boolean; clip: number; due: number; yes: () => Promise<string> | string; no?: () => void; acts: Act[]; timer?: ReturnType<typeof setTimeout> } | null = null;
  /** The last clip the owner heard to its end. */
  private heard = 0;
  /** Takes back what went out last; false when that is no longer possible. `token`: the command that waits. */
  private last: { undo: () => boolean; token?: string } | undefined;
  /** The command that does not run while the owner speaks, and what was left of its time for "Undo". */
  private paused: { token: string; left: number } | undefined;
  /** What the answerer hears with the next message. */
  private note = '';
  /**
   * The Coordinator's replies to the owner's orders, by exchange, for the answerer (empty once it
   * heard them): it also hears which orders the owner took back, in words or with a click.
   */
  private ordered = new Map<number, string>();
  /** The cards as it last heard of them, the canvases, and the open card's text. */
  private cards = '';
  private canvases = '';
  private glanced = '';
  /** What was said last, for a new answerer. */
  private recent: string[] = [];
  /** When the page last told something. */
  private told = Date.now();
  /** How long the owner waited for the last answers, from their last word to its first sound (s), and who answered. */
  private times: { s: number; who?: string; began?: number }[] = [];
  private replies: Waiting[] = [];
  private news: Waiting[] = [];
  /** The card open on the page, as it last told: Obeya tells by itself only of this one. */
  private shown: string | null = null;
  /** What of each card was worth telling when last looked at. */
  private known = new Map<string, string>();
  /** The cards whose agents the owner told something aloud, each with the last line of its log then: what they answer is told. */
  private asked = new Map<string, number>();
  /** The field the page reads now, what its screenshots show (null: not known), and the field as the answerer last read it. */
  private field: Drafted | null = null;
  private shots = new Map<string, string | null>();
  private describing = new Map<string, Promise<void>>();
  /** The screenshots pasted during the conversation that no words took yet: the next words passed on take them. */
  private pasted = new Set<string>();
  private fielded = '';
  /** Waiting for the owner to stop speaking. */
  private waiters: (() => void)[] = [];
  private ends: (() => void)[] = [];

  constructor(
    private c: CanvasRuntime,
    private o: ConverseDeps,
    readonly id: string,
  ) {
    this.language = c.board.conversation();
    // the owner who spoke German on the canvas before an Obeya restart is greeted, and told the news, in German
    this.owner = c.board.ownerLanguage();
    const first = this.owner;
    this.answerer = c.answerer((self) => answererPrompt(first, self), () => this.fallbackSeed());
    for (const i of c.board.snapshot().items) this.known.set(i.id, this.newsOf(i).key);
    this.ends.push(
      c.board.onChange(() => this.look()),
      c.converse(this),
    );
  }

  /** The sentences Obeya says without a model: in the owner's language. */
  private get lines() {
    return MESSAGES[this.owner].converse;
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
    if (this.draft) stir(this.draft);
    for (const end of this.ends) end();
    if (this.current) this.cancel(this.current);
    this.answerer.close();
    this.fresh?.close();
    this.warming?.close();
    this.lapse();
    // what was not told yet takes the way it takes without a conversation
    for (const w of this.replies.splice(0)) w.drop?.();
    this.news = [];
    this.settle();
    this.o.hold?.(`conversation ${this.id}`, false);
    try {
      this.controller?.close();
    } catch {
      // the page closed it
    }
  }

  /**
   * The owner went to canvas `c`: the conversation goes on there, with its answerer, voice and
   * microphone, so that nothing loads anew and nothing is said. False where it cannot: something is
   * being said, asked or answered on the canvas left, or the other canvas speaks another language;
   * the page then begins a conversation there.
   */
  moveTo(c: CanvasRuntime): boolean {
    if (c === this.c) return true;
    if (this.closed || !this.ready || this.busy || c.board.conversation() !== this.language) return false;
    this.shift(c);
    return true;
  }

  /**
   * The owner asked to see canvas `c`: the conversation goes there in the middle of the turn that
   * asked, which says so there, and the page follows. Where it cannot go along (the canvas speaks
   * another language), the page begins one there once it shows it. On the canvas shown, nothing
   * happens but what the answerer says.
   */
  private goTo(c: CanvasRuntime) {
    if (c === this.c) return;
    const moved = c.board.conversation() === this.language;
    if (moved) this.shift(c);
    this.show(null);
    this.send({ type: 'canvas', canvas: c.id, ...(moved ? { moved: true as const } : {}) });
  }

  /** The canvas a name the answerer or the Coordinator gave names, by its name or id, spaces and case aside. */
  private canvasNamed(name: string | undefined): CanvasRuntime | undefined {
    const key = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const n = key(name ?? '');
    if (!n) return undefined;
    const all = this.c.everyCanvas();
    const exact = all.find((c) => key(c.board.canvas.name) === n || key(c.id) === n);
    if (exact) return exact;
    // a name with a word more or less ("the shop canvas"), where it fits only one
    const near = all.filter((c) => n.includes(key(c.board.canvas.name)) || key(c.board.canvas.name).includes(n));
    return near.length === 1 ? near[0] : undefined;
  }

  /** The conversation goes on on canvas `c`, with what it was saying. */
  private shift(c: CanvasRuntime) {
    for (const end of this.ends.splice(0)) end();
    // what waited on the canvas left takes the way it takes without a conversation
    for (const w of this.replies.splice(0)) w.drop?.();
    this.news = [];
    this.asked.clear();
    this.ordered.clear();
    this.last = undefined;
    this.settle();
    this.c = c;
    this.known.clear();
    for (const i of c.board.snapshot().items) this.known.set(i.id, this.newsOf(i).key);
    this.ends.push(
      c.board.onChange(() => this.look()),
      c.converse(this),
    );
    // the answerer hears the cards of this canvas with the next message
    this.cards = this.glanced = this.canvases = '';
    this.note += `[The owner went to the canvas “${c.board.canvas.name}”: the cards below are its cards, and what was said about cards before was about another canvas]\n`;
    console.log(`conversation ${this.id} goes on on ${c.id}`);
  }

  /** Loads everything before the owner is told to speak: the first answer of a new session takes seconds. */
  private async start() {
    try {
      const { greeting: hello, bridge: wait } = this.lines;
      const voice = this.loaded(this.owner).then(() => {
        // nobody waits for the voice any more where the mode was turned off while it was fetched
        if (this.closed) return [];
        const first: Promise<string[]> = Promise.all([this.clip(hello), this.clip(wait)]);
        // the other fixed sentences are made while the owner has not said anything yet
        void first.then(() => this.ahead(this.owner), () => {});
        return first;
      });
      const [failed, [greeting, bridge]] = await Promise.all([this.warm(this.answerer), voice, this.o.transcriber.prepare?.()]);
      if (this.closed) return;
      if (failed && 'limit' in failed) return this.limited();
      if (failed) throw new Error(failed.error);
      this.ready = true;
      this.bridged = this.owner;
      this.send({ type: 'ready', greeting: { text: hello, wav: greeting! }, bridge: { text: wait, wav: bridge! } });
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
      // speech resumed before the full pause: revoke any early-accept hint on the open draft
      if (this.draft && !this.draft.done) this.draft.likely = undefined;
      // perhaps to take it back
      this.pauseUndo();
    } else if (s.type === 'likely') return this.likely(s.draft);
    else if (s.type === 'done') return this.done(s.draft);
    else if (s.type === 'quiet') {
      this.ownerSpeaks = false;
      this.dropDraft();
    } else if (s.type === 'idle') {
      this.played = Math.max(this.played, Math.min(Number(s.clip) || 0, this.clips));
      this.wasHeard(Number(s.heard) || 0, Number(s.ago) || 0);
      // the page could not play it
      if (this.confirm && this.played >= this.confirm.clip && this.confirm.due === Infinity) this.lapse();
    }
    else if (s.type === 'sounded') this.sounded(s.turn, s.ms);
    else if (s.type === 'field') return this.setField(s.field);
    else if (s.type === 'shown') this.show(typeof s.card === 'string' ? s.card : null);
    this.pump();
  }

  /**
   * What stands in the field now, as the page tells it whenever it changes: its new screenshots are
   * described at once, so that the owner's words seldom wait for it.
   */
  private setField(f: unknown) {
    this.field = drafted(f, (id) => !!this.c.images.path(id));
    for (const id of this.field?.pasted ?? []) this.pasted.add(id);
    for (const id of this.field?.images ?? []) {
      if (this.describing.has(id)) continue;
      const describe = this.o.describe ?? ((x: string) => this.c.describeShot(x));
      this.describing.set(
        id,
        describe(id)
          .catch((e: unknown) => (console.error(`conversation on ${this.c.id}: describing a screenshot:`, messageOf(e)), null))
          .then((d) => void this.shots.set(id, d)),
      );
    }
  }

  /** Until the screenshots in turn `t`'s field are described, or so long that they stay unknown. */
  private async described(t: Turn) {
    const until = Date.now() + DESCRIBED_MS;
    for (;;) {
      const pending = (t.field?.images ?? []).filter((id) => !this.shots.has(id)).map((id) => this.describing.get(id)!);
      if (!pending.length || Date.now() >= until || this.closed) return;
      await Promise.race([Promise.all(pending), Bun.sleep(until - Date.now())]);
    }
  }

  /** The owner heard the first of turn `n` `ms` after their last word: logged, and told to the answerer when asked how fast it is. */
  private sounded(n: number, ms: number) {
    console.log(`conversation on ${this.c.id}: turn ${n} answered after ${(ms / 1000).toFixed(2)} s${this.marksOf(n)}`);
    const t = this.made.get(n);
    // one Obeya began by itself is no answer to anything, and one no model wrote (a yes, "Undo") none of the answerer's
    if (!t?.text || !(ms > 0) || t.marks.began === undefined) return;
    const { heard, began } = t.marks;
    const who = this.answerer.label;
    this.times = [...this.times, { s: ms / 1000, ...(who ? { who } : {}), ...(heard ? { began: Math.max(0, began - heard) / 1000 } : {}) }].slice(-TIMES);
  }

  /** What went out last does not run while the owner speaks; `settle` gives it the time that was left. */
  private pauseUndo() {
    const token = this.last?.token;
    if (!token || this.paused) return;
    const left = this.c.commander.postpone(token, SPEAKING_MS);
    if (left !== undefined) this.paused = { token, left };
  }

  /** The owner heard everything up to clip `clip`, `ago` ms ago: from then on a question waits for its yes. */
  private wasHeard(clip: number, ago = 0) {
    this.heard = Math.max(this.heard, clip);
    const c = this.confirm;
    if (!c || this.heard < c.clip || c.due !== Infinity) return;
    c.due = Date.now() - Math.max(0, ago) + (this.o.confirmMs ?? CONFIRM_MS);
    clearTimeout(c.timer);
    const look = () => {
      if (this.confirm !== c) return;
      // they are answering right now
      if ((this.ownerSpeaks || this.draft) && Date.now() < c.due + CONFIRM_GRACE_MS) c.timer = setTimeout(look, 500);
      else {
        this.lapse();
        this.pump();
      }
    };
    c.timer = setTimeout(look, Math.max(0, c.due - Date.now()));
  }

  /**
   * An utterance that may be over: the page sends it after a fifth of a second of silence, and the
   * answer begins to be written. It counts once the page says the owner was done (`done`); if they
   * speak on, the next one takes its place.
   */
  hear(id: number, audio: Blob, focus: Focus, how: Spoken) {
    this.told = Date.now();
    this.show(focus.card ?? null);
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
    const said = await transcribe(this.o.transcriber, this.c, audio, true);
    const heardAt = Date.now();
    // what they said before comes before
    await taking;
    // a cough, a door, or Obeya itself out of the loudspeakers
    if (draft.stale || this.closed || !said || !/\p{L}{2}|\d/u.test(said) || (over && ownVoice(said, over))) return null;
    const language = spokenIn(said, this.owner);
    // its voice loads while the answer is being written; the owner's language changes only once the words count
    if (language) this.loaded(language).catch(() => {});
    const before = this.current;
    let text = said;
    let note = over ? `[They cut you off; of your last answer they heard at most: “${over}”]\n` : '';
    // the owner went on before anything came of what they said first: read as one, so that none of it is lost
    const goesOn = !!before?.text && !before.out && !before.said.length && before.focus.card === focus.card && before.focus.project === focus.project && (!before.over || (!!before.half && began - before.ended < REST_MS));
    if (goesOn) {
      text = `${before.text} ${said}`;
      // what you never read replaces nothing
      if (!before.unasked) note = '[They went on speaking before you answered; this replaces what they said last]\n';
    }
    const t = (draft.made = this.make(text, focus, ended, began, how.heard ?? 0));
    if (over) t.cut = over;
    t.marks.heard = heardAt;
    // the field as it stood when they spoke, the page having told it before their words; another card's is not theirs
    t.field = this.field && fieldOf(this.field, focus) ? this.field : null;
    if (goesOn) t.before = before;
    const told = spokenIn(text, this.owner);
    if (told) t.language = told;
    // an answer to a question needs no model
    if (!this.confirm) void this.take(t, note, draft);
    this.maybeAcceptLikely(draft);
    return t;
  }

  private dropDraft() {
    const d = this.draft;
    if (!d || d.done) return;
    this.draft = null;
    d.stale = true;
    stir(d);
    if (d.made) this.cancel(d.made);
  }

  /** The short silence threshold was reached: accept early if the utterance is clearly complete. */
  private likely(id: number): void | Promise<void> {
    const draft = this.draft;
    if (draft?.id !== id || draft.done || draft.stale) return;
    draft.likely = true;
    stir(draft);
    return this.maybeAcceptLikely(draft);
  }

  /** Accepts a draft that reached the short silence threshold once we know it is a complete utterance. */
  private maybeAcceptLikely(draft: NonNullable<Conversation['draft']>): void | Promise<void> {
    if (this.draft !== draft || !draft.likely || draft.done || draft.stale || !draft.made) return;
    const t = draft.made;
    // a positive "yes" to a destructive action always waits for the full pause ("Yes … but later"); "no" and "undo" are safe early
    const ready = this.confirm
      ? yesOrNo(t.text, this.confirm.acts) === false
      : takesBack(t.text) || (sentenceComplete(t.text) && !!draft.route && draft.route.to !== 'wait');
    if (ready) return this.done(draft.id, true);
  }

  /** The owner was done: what the draft `id` prepared goes ahead. */
  private done(id: number, early = false): Promise<void> {
    this.ownerSpeaks = false;
    const draft = this.draft;
    if (draft?.id === id && !draft.done) {
      draft.done = true;
      stir(draft);
      this.taking = this.takeIn(draft, early);
    } else this.pump();
    return this.taking as Promise<void>;
  }

  private async takeIn(draft: NonNullable<Conversation['draft']>, early = false) {
    const t = await draft.turn.catch((e: unknown) => {
      console.error(`conversation on ${this.c.id}:`, messageOf(e));
      return undefined;
    });
    if (this.closed) return;
    if (this.draft === draft) this.draft = null;
    // what Obeya was saying goes on
    if (!t) this.send({ type: 'nothing' });
    if (t === null) return this.pump();
    const { current } = this;
    if (current && t?.before === current) current.written = false;
    else if (current?.text && !current.over) {
      // said about another card: it goes out first, whatever the owner is saying by now. What "Undo" takes back still waits: this may be one
      current.complete();
      await Promise.race([current.went, Bun.sleep(PATIENCE_MS)]);
      if (this.closed) return;
    }
    if (this.current) this.cancel(this.current);
    this.played = this.clips;
    // it ends without anybody waiting for it: what the owner says next waits for this
    if (!t) return void this.finish(this.begin(), this.lines.again);
    this.current = t;
    t.counts = true;
    this.send({ type: 'heard', turn: t.n, text: t.text, ...(early ? { draft: draft.id } : {}) });
    t.open(true);
    this.settle();
    this.hold();
    if (this.confirm && !t.taken) return void this.takeAnswer(t);
    // they had begun before the question came
    this.lapse();
    if (!t.taken) void this.take(t, '');
  }

  // ------------------------------------------------------------ a turn

  /** Where the time of turn `n` went, from the owner's last word on, as the log shows it. */
  private marksOf(n: number): string {
    const t = this.made.get(n);
    if (!t) return '';
    const at = (label: string, when?: number) => (when === undefined ? [] : [`${label} ${((when - t.ended) / 1000).toFixed(2)} s`]);
    const { heard, began, sentence, sent } = t.marks;
    const who = this.answerer.label ? [this.answerer.label] : [];
    const parts = [...who, ...at('written down', heard), ...at('answer begun', began), ...at('first sentence', sentence), ...at('its sound sent', sent)];
    return parts.length ? ` (${parts.join(', ')})` : '';
  }

  private make(text: string, focus: Focus, ended: number, began: number, heard = 0): Turn {
    const { promise: went, resolve: go } = Promise.withResolvers<void>();
    const { promise: whole, resolve: complete } = Promise.withResolvers<void>();
    const { promise: gate, resolve: open } = Promise.withResolvers<boolean>();
    const t: Turn = { n: ++this.turns, text, focus, ended, began, heard, went, go, whole, complete, gate, open, marks: {}, sound: Promise.resolve(), counts: false, taken: false, out: false, cancelled: false, over: false, said: [], written: true };
    this.made.set(t.n, t);
    this.made.delete(t.n - RECENT);
    return t;
  }

  /** A turn that begins by itself. */
  private begin(): Turn {
    this.told = Date.now();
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
    t.go();
    if (!t.counts) return;
    const reply = t.said.join(' ');
    if (t.text || reply) this.recent = [...this.recent, clip(`${t.text ? `The owner: ${t.text} → ` : ''}You: ${reply || '(nothing yet)'}`, 600)].slice(-RECENT);
    if (t.written && (t.text || reply)) this.c.board.sheet.addAloud(t.text, reply || '…');
    if (t.text) console.log(`conversation on ${this.c.id}, turn ${t.n}: “${t.text}”${reply ? ` → “${reply}”` : ''}${t.cancelled ? ' (cut off)' : ''}`);
  }

  /** Says that the Coordinator takes the owner's words on, and ends the turn: its answer follows by itself. */
  private async holdOn(t: Turn) {
    const shots = t.took?.images.length ?? 0;
    // with screenshots it says that they went along, also after "One moment."
    if (shots) void this.say(t, this.lines.toObeyaWith(shots));
    else void this.say(t, this.lines.toObeya, true, true);
    await this.finish(t);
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

  private async take(t: Turn, note: string, draft?: NonNullable<Conversation['draft']>) {
    t.taken = true;
    // the plainest words need no model either, so that they take effect while there is time
    if (takesBack(t.text)) {
      if (draft) {
        draft.route = { to: 'undo' };
        this.maybeAcceptLikely(draft);
      }
      if (await t.gate) await this.act(t, { to: 'undo' });
      return;
    }
    // nor do words that plainly break off mid-sentence: whatever a model made of them, the rest is to come
    if (brokenOff(t.text)) {
      t.unasked = true;
      if (draft) draft.route = { to: 'wait' };
      if (await t.gate) await this.act(t, { to: 'wait' });
      return;
    }
    if (draft) await this.mayAsk(draft);
    if (t.cancelled || this.closed) return;
    // where a screenshot lies in the field, the answerer reads what it shows before it decides
    await this.described(t);
    if (t.cancelled || this.closed) return;
    await this.answer(
      t,
      () => `${this.context(t.focus, t)}${this.takeNote()}${note}The owner says ${this.saidIn(t)}: ${t.text}`,
      (r) => {
        if (draft) {
          draft.route = r;
          this.maybeAcceptLikely(draft);
        }
        return this.route(t, r);
      },
    );
  }

  /**
   * Until a draft may ask the answerer: at once where its rate limit leaves room for it and for the
   * words that count, else once the owner is done (or the room grew meanwhile). Every pause in a long
   * thought would otherwise be a message, and a service that allows a few a minute refuses the one
   * that counts.
   */
  private async mayAsk(draft: NonNullable<Conversation['draft']>) {
    while (!draft.done && !draft.stale && !this.closed) {
      const room = this.answerer.room?.() ?? Infinity;
      if (room > SPARE) return;
      await new Promise<void>((wake) => (draft.wake = wake));
    }
  }

  /** Acts on the answerer's tag once the owner is done; a look-up it makes at once, as it changes nothing. */
  private async route(t: Turn, r: Route, looked = 0): Promise<boolean> {
    if ((r.to === 'read' || r.to === 'usage' || r.to === 'speed') && looked < LOOK_UPS) {
      await this.lookUp(t, r, looked + 1);
      return false;
    }
    if (!(await t.gate) || t.cancelled) return false;
    if (r.to === 'read' || r.to === 'usage' || r.to === 'speed') {
      await this.finish(t, this.lines.again);
      return false;
    }
    return this.act(t, r);
  }

  /** The answerer asked for a card's text, the usage or how fast it was: it is sent, and the answer to it is the turn's. */
  private async lookUp(t: Turn, r: Route, looked: number) {
    const found = r.to === 'usage' ? await this.usage() : r.to === 'speed' ? this.timesNote() : this.reading(r.card);
    if (t.cancelled || this.closed) return;
    await this.answer(t, () => `${this.takeNote()}${found}\n[Answer what the owner said with it.]`, (next) => this.route(t, next, looked));
  }

  /** Does what the answerer's tag says with the owner's words; whether what it wrote after the tag is spoken. */
  private async act(t: Turn, r: Route): Promise<boolean> {
    // half a sentence goes nowhere: what they are saying now may belong to it
    await Promise.race([this.ownerQuiet(), t.whole]);
    if (t.cancelled) return false;
    // words for somebody else, or half a sentence, tell nothing of the language Obeya is spoken to in
    if (r.to !== 'none' && r.to !== 'wait') this.turnTo(t.language);
    const open = t.focus.card ? this.c.board.item(t.focus.card) : undefined;
    if (r.to === 'say') return true;
    if (r.to === 'agent' || r.to === 'obeya' || r.to === 'ask') this.takeFromField(t, r);
    if (r.to === 'ask') {
      // a question for the Coordinator: what the answerer wrote after the tag is spoken meanwhile, and its answer once it comes
      t.out = true;
      t.written = false;
      this.send({ type: 'sent', turn: t.n, ...this.shotsSent(t) });
      void this.command(t, true);
      return true;
    }
    if (r.to === 'none') {
      t.written = false;

      this.send({ type: 'nothing', turn: t.n });
    } else if (r.to === 'wait') {
      t.written = false;
      t.half = true;
      await this.finish(t);
    } else if (r.to === 'undo') {
      t.out = true;
      const undone = !!this.last?.undo();
      this.last = undefined;
      await this.finish(t, undone ? this.lines.undone : this.lines.nothingToUndo);
    } else if (r.to === 'approve' || r.to === 'stop' || r.to === 'delete') await this.askFirst(t, r.to, r.card!);
    else if (r.to === 'open') {
      const card = this.c.board.snapshot().items.find((i) => i.number === r.card);
      if (!card) {
        await this.finish(t, this.lines.which);
        return false;
      }
      this.send({ type: 'open', card: card.id });
      this.show(card.id);
      return true;
    } else if (r.to === 'close') {
      this.send({ type: 'open', card: null });
      this.show(null);
      return true;
    } else if (r.to === 'canvas') {
      const there = this.canvasNamed(r.canvas);
      if (!there) {
        await this.finish(t, this.lines.whichCanvas(this.c.everyCanvas().filter((c) => c !== this.c).map((c) => c.board.canvas.name)));
        return false;
      }
      this.goTo(there);
      return true;
    } else {
      t.out = true;
      t.written = false;
      if (r.to === 'agent' && open && agentListens(open)) this.tellAgent(t, open);
      else {
        this.send({ type: 'sent', turn: t.n, ...this.shotsSent(t) });
        void this.command(t);
        t.go();
        await this.holdOn(t);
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
    const { took } = t;
    try {
      this.c.tell(card.id, this.words(t), took?.images ?? [], true, typeof took?.quote?.to === 'number' ? took.quote.to : undefined, undefined, true);
    } catch (e) {
      console.error(`conversation on ${this.c.id}:`, messageOf(e));
      this.giveBack(t, true);
      return void this.finish(t, this.lines.failed);
    }
    const mine = this.c.board.events(card.id).find((e) => e.id > before && e.author === 'owner')?.id;
    this.last = {
      undo: () => {
        // its agent may have read them already when the owner wants them back
        if (mine === undefined || !this.c.board.events(card.id).some((e) => e.id === mine && e.unread)) return false;
        this.c.press(card.id, { action: 'unsay', id: mine });
        this.note += `[The owner took back what was passed on to the agent of “${card.title}”]\n`;
        // what came from the field goes back into it
        this.giveBack(t, false);
        return true;
      },
    };
    t.go();
    this.send({ type: 'sent', turn: t.n, title: card.title, ...this.shotsSent(t) });
    const shots = took?.images.length ?? 0;
    void this.finish(t, shots ? this.lines.toAgentWith(shots) : this.lines.toAgent);
  }

  /**
   * What of the field goes with turn `t`'s words, as the answerer's tag names it (`take`), from the
   * field as it read it, and the screenshots pasted during the conversation, named or not: the page
   * takes it out of the field.
   */
  private takeFromField(t: Turn, r: Route) {
    const f = t.field;
    if (!f) return;
    const take = r.take;
    const named = take?.shots.flatMap((n) => f.images[n - 1] ?? []) ?? [];
    const images = f.images.filter((id) => named.includes(id) || this.pasted.has(id));
    for (const id of images) this.pasted.delete(id);
    const text = take?.text && f.text.trim() ? f.text.trim() : undefined;
    const quote = take?.quote ? f.quote : undefined;
    if (!images.length && !text && !quote) return;
    t.took = { key: f.key, images, ...(text ? { text } : {}), ...(quote ? { quote } : {}) };
    this.send({ type: 'took', turn: t.n, key: f.key, images, ...(text ? { text } : {}), ...(quote ? { quote: quote.to } : {}) });
    // the answerer reads the field anew with the next words: what went is no longer in it
    this.field = this.field?.key === f.key ? withoutTaken(this.field, t.took) : this.field;
  }

  /** The words that go on for turn `t`: those typed in the field before the spoken ones, where they went along. */
  private words(t: Turn): string {
    const typed = t.took?.text;
    return typed ? `${typed}${/\n/.test(typed) ? '\n\n' : ' '}${t.text}` : t.text;
  }

  /** How many screenshots went with turn `t`'s words, for the page to show. */
  private shotsSent(t: Turn): { shots?: number } {
    const n = t.took?.images.length ?? 0;
    return n ? { shots: n } : {};
  }

  /**
   * What turn `t` took from the field goes back into it: with all its words where they were refused
   * (`refused`), with the typed ones alone where the owner took them back.
   */
  private giveBack(t: Turn, refused: boolean) {
    const { took } = t;
    if (!took) return;
    const text = refused ? this.words(t) : took.text;
    this.send({ type: 'back', turn: t.n, ...(text ? { text } : {}), ...(refused ? { spoken: true as const } : {}) });
  }

  /** Settles once the owner is not in the middle of something. */
  private ownerQuiet(): Promise<void> {
    return (this.ownerSpeaks || this.draft) && !this.closed ? new Promise((r) => this.waiters.push(r)) : Promise.resolve();
  }

  private settle() {
    if ((this.ownerSpeaks || this.draft) && !this.closed) return;
    if (this.paused) this.c.commander.postpone(this.paused.token, this.paused.left);
    this.paused = undefined;
    for (const go of this.waiters.splice(0)) go();
  }

  /**
   * Has the answerer write; `route` acts on its tag and says whether what follows is spoken. A reply
   * that turns into markup (a tool call written as text), or in which the answerer starts over (talks
   * about its tags, writes another one), is cut off there: what it said before stands, a tag it
   * settles on after starting over is acted on where that changes nothing, and where nothing was
   * said, it is asked once more (`again`).
   */
  private async answer(t: Turn, message: () => string, route: (r: Route) => Promise<boolean>, again = false): Promise<void> {
    let text = '';
    let rest = '';
    let spoken: Promise<boolean> | undefined;
    let taken: Route | undefined;
    let says = false;
    let first = true;
    /** Something of what it wrote after its tag is spoken. */
    let bridged = false;
    let asked: string | undefined;
    let broken: string | undefined;
    /** The language the answer is to be in, where the server knows it: that of the owner's words, or, telling of an event, the talk's. */
    const due = again ? undefined : t.text ? t.language : this.owner;
    /** The language it began its answer in instead. */
    let strayed: Language | undefined;
    /** What it writes after a tag that acted already (a question passed on, a card opened) began in another language: none of it is said. */
    let muted = false;
    /** What it wrote from where it started over, which is not said. */
    let aside: string | undefined;
    const go = (r: Route) =>
      route(r).catch((e: unknown) => {
        console.error(`conversation on ${this.c.id}:`, messageOf(e));
        void this.say(t, this.lines.failed);
        return false;
      });
    const flow = (whole: boolean) => {
      if (t.cancelled || muted) return;
      if (!spoken) {
        const tag = routeOf(text, whole);
        if (!tag) return;
        rest = tag.rest;
        taken = tag.route;
        says = SPOKEN.includes(tag.route.to);
        spoken = go(tag.route);
      }
      // what it writes after another tag is not spoken, nor waited for by what is
      if (!says) return;
      if (aside !== undefined) {
        aside += rest;
        rest = '';
        return;
      }
      const { done, rest: left } = sentences(rest, whole);
      rest = left;
      // a long first sentence starts with its first clause, so the voice begins sooner
      const clause = first && !done.length ? firstClause(rest) : undefined;
      if (clause) {
        done.push(clause.head);
        rest = rest.slice(clause.next);
      }
      // where it starts over, nothing from there on is said
      const over = done.findIndex(startsOver);
      if (over >= 0) {
        aside = [...done.splice(over), rest].join(' ');
        rest = '';
      }
      // an answer in another language than the owner's words is not begun: it is asked once more;
      // after a tag that acted already, asking again would act twice, and its words go unsaid instead
      if (first && done.length && due) {
        const began = this.spokenIn(done.join(' '));
        if (began && began !== due) {
          console.warn(`conversation on ${this.c.id}: the answerer began in ${LANGUAGE_NAMES[began]}, not ${LANGUAGE_NAMES[due]}: ${taken?.to === 'say' ? 'it is asked once more' : 'its words go unsaid'}`);
          if (taken?.to === 'say') strayed = began;
          else muted = true;
          this.answerer.interrupt(t);
          return;
        }
      }
      if (done.length) {
        first = false;
        bridged = true;
        t.marks.sentence ??= Date.now();
      }
      // a question passed on: what it says meanwhile only bridges the wait for the Coordinator's answer
      for (const s of done) void this.say(t, s, spoken, taken?.to === 'ask');
    };
    const failed = await this.answerer.ask(
      t,
      () => (t.cancelled ? undefined : (asked = message())),
      (d) => {
        if (broken !== undefined || strayed || muted) return;
        t.marks.began ??= Date.now();
        // where a look-up asks again, the one that writes what is said is named
        t.by = this.answerer.by?.() ?? t.by;
        const all = text + d;
        const at = markupAt(all);
        if (at < 0) {
          text = all;
          if (spoken) rest += d;
          return flow(false);
        }
        // a sentence never ends inside markup: what of it was taken for words is still in `rest`
        broken = all.slice(at);
        if (spoken) rest = (rest + d).slice(0, Math.max(0, rest.length + d.length - (all.length - at)));
        text = all.slice(0, at);
        this.answerer.interrupt(t);
        // a sentence it finished before stands; half of one does not
        flow(/[.!?…]["“”»)]?\s*$/.test(text));
      },
    );
    if (t.cancelled || this.closed) return;
    // its last sentence is whole only now
    if (broken === undefined && !failed && !strayed && !muted) flow(true);
    if (strayed && due && asked !== undefined) {
      const again = `${asked}\n[You began your answer in ${LANGUAGE_NAMES[strayed]}; ${t.text ? "the owner's words are" : 'the talk is'} in ${LANGUAGE_NAMES[due]}: answer in ${LANGUAGE_NAMES[due]}.]`;
      return this.answer(t, () => again, route, true);
    }
    if (broken !== undefined) {
      console.warn(`conversation on ${this.c.id}: the answerer wrote markup, which is not spoken: ${clip(oneLine(broken), 200)}`);
      // nothing of an answer was said: it is asked once more, with what it was asked
      if (first && (!taken || taken.to === 'say')) {
        if (!again && asked !== undefined) return this.answer(t, () => asked!, route, true);
        return void ((await t.gate) && !t.cancelled && (await this.finish(t, this.lines.again)));
      }
    } else if (failed && !muted) return void (await this.unanswered(t, failed));
    // it wrote nothing at all
    if (!spoken) return void ((await t.gate) && !t.cancelled && (await this.finish(t, this.lines.again)));
    if (aside !== undefined && broken === undefined) {
      console.warn(`conversation on ${this.c.id}: the answerer started over, which is not spoken: ${clip(oneLine(aside), 200)}`);
      // only after a tag that did nothing yet: one that acted already is not undone by another
      const next = taken?.to === 'say' ? settledOn(aside) : undefined;
      if (next) {
        // what it said before goes first
        if (!(await spoken) || t.cancelled) return;
        taken = next;
        spoken = go(next);
      } else if (first && taken?.to === 'say') {
        // nothing of an answer was said: it is asked once more, with what it was asked
        if (!again && asked !== undefined) return this.answer(t, () => asked!, route, true);
        return void ((await t.gate) && !t.cancelled && (await this.finish(t, this.lines.again)));
      }
    }
    const sure = await spoken;
    // a question passed on with no words of its own: the owner hears that it was
    if (sure && taken?.to === 'ask' && !bridged && !t.cancelled) await this.holdOn(t);
    else await this.finish(t);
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

  /**
   * Loads the voice of `language` for this conversation, once. One the machine does not have yet is
   * fetched first, which the page hears of, as it does of its end.
   */
  private loaded(language: Language): Promise<void> {
    let voice = this.voices.get(language);
    if (voice) return voice;
    voice = this.o.speaker
      .ready(language, (mb) => {
        this.fetching.add(language);
        this.send({ type: 'installing', mb });
      })
      .then(() => {
        if (this.fetching.delete(language)) this.send({ type: 'installed' });
        // loaded on another try than the one the owner turned to it with
        if (this.ready && language === this.owner) this.bridge(language);
      });
    this.voices.set(language, voice);
    // tried again with the next sentence in it
    voice.catch(() => {
      this.voices.delete(language);
      if (this.fetching.delete(language)) this.send({ type: 'installed' });
    });
    return voice;
  }

  /** The owner spoke in `language` (where their words tell one): Obeya answers in it, and its voice gets ready. */
  private turnTo(language: Language | undefined) {
    if (!language || language === this.owner) return;
    this.owner = language;
    // the page says nothing in the language before where an answer is slow in coming
    this.bridged = undefined;
    this.send({ type: 'bridge' });
    // fetching it first, the owner reads what Obeya says until it is there
    void this.loaded(language).then(
      () => this.bridge(language),
      (e: unknown) => console.error(`conversation on ${this.c.id}: the voice for ${language} failed:`, messageOf(e)),
    );
  }

  /** Tells the page what it says in `language` where an answer is slow in coming, and speaks its fixed sentences ahead. */
  private bridge(language: Language) {
    if (this.closed || this.bridged === language) return;
    this.bridged = language;
    const { bridge } = MESSAGES[language].converse;
    void this.ahead(language)
      .get(bridge)
      ?.then(
        (wav) => wav && this.owner === language && this.send({ type: 'bridge', text: bridge, wav }),
        () => {},
      );
  }

  /**
   * Makes the fixed sentences of `language` into sound while nothing that is to be said waits for the
   * voice (the bridge first, as the page needs it); by text, each settles once it is made.
   */
  private ahead(language: Language): Map<string, Promise<string | undefined>> {
    const voice = voiceOf(this.o.speaker);
    const { bridge } = MESSAGES[language].converse;
    const lines = [bridge, ...aheadLines(language).filter((text) => text !== bridge)];
    const idle = () => !this.ownerSpeaks && !this.draft && (!this.current || this.current.over);
    return new Map(lines.map((text) => [text, voice.later(text, language, () => !this.closed, idle)]));
  }

  /**
   * `text` as a WAV, in the voice of the language it is in: the owner may speak, and Obeya answer, in
   * another than the conversation's (`heard`: that of the words it answers). The fixed sentences are
   * spoken once.
   */
  private async clip(text: string, heard?: Language): Promise<string> {
    const { speaker } = this.o;
    const fixed = LANGUAGES.find((l) => fixedLines(l).includes(text));
    // a card's title, in quotation marks, may be in another language than the sentence
    // where its words tell none, that of the words it answers: it may be made before they count
    const language = fixed ?? writtenIn(ownWords(text)) ?? heard ?? this.owner;
    // the voice the conversation started with is loaded before anything is said
    const voice = this.loaded(language);
    if (this.fetching.has(language)) throw new Error(`the voice for ${language} is still being fetched`);
    await voice;
    return voiceOf(speaker).speak(text, language, !!fixed);
  }

  /**
   * Speaks `text` after what is being spoken; nothing of it once the turn is cancelled or `when` says
   * no. `hold`: it only bridges the wait (see the `audio` event). Settles with the seconds it takes,
   * once it is on its way.
   */
  private say(t: Turn, text: string, when: Promise<boolean> | boolean = true, hold = false): Promise<number> {
    const sound = t.sound.then(() =>
      t.cancelled || this.closed
        ? undefined
        : this.clip(text, t.language).catch((e: unknown) => {
            console.error(`conversation on ${this.c.id}: the voice failed:`, messageOf(e));
            return undefined;
          }),
    );
    t.sound = sound;
    // made into sound before it is sure that it will be said; its place in the line it takes only then,
    // as what it waits for may have to be said first
    if (typeof when !== 'boolean') return when.then((sure) => (sure ? this.sayNext(t, text, sound, hold) : 0));
    return when ? this.sayNext(t, text, sound, hold) : Promise.resolve(0);
  }

  private sayNext(t: Turn, text: string, sound: Promise<string | undefined>, hold: boolean): Promise<number> {
    const said = this.speaking.then(async () => {
      const wav = await sound;
      if (t.cancelled || this.closed) return 0;
      t.said.push(text);
      t.go();
      t.clip = this.clips + 1;
      t.marks.sent ??= Date.now();
      this.told = Date.now();
      this.send({ type: 'audio', turn: t.n, clip: ++this.clips, text, ...(wav ? { wav } : {}), ...(hold ? { hold: true as const } : {}), ...(t.by ? { by: t.by } : {}) });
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
    // it is approved already, and only waits for its agent's reply
    if (what === 'approve' && card.approvesAfterReply) return this.finish(t, lines.agreed);
    if (!FITS[what]!(card)) return this.finish(t, lines.refused[what](card.title));
    // which card it is leaves no doubt: approved without a question, with "Undo" for a misheard word
    if (what === 'approve' && this.plain(what, card.id, t.focus.card)) return this.approve(t, card);
    // the owner says yes to what they heard of the card, not to what became of it meanwhile
    const changed = this.watch([card.id]);
    await this.ask(t, lines.ask[what](card.title), [what], this.plain(what, card.id, t.focus.card), async () => {
      // in the language of the yes
      const { lines } = this;
      if (changed()) return lines.changed(card.title);
      await this.c.run({ do: what, card: card.id });
      this.note += `[The owner said yes: “${card.title}” was ${what === 'approve' ? 'approved' : what === 'stop' ? 'stopped' : 'deleted'}]\n`;
      // approved while its agent is still in a turn, it lands once that is done
      return this.c.board.item(card.id)?.approvesAfterReply ? lines.agreed : lines.done[what](card.title);
    });
  }

  /**
   * Approves `card` once the sentence that says so was heard and "Undo" did not come in time, as what
   * the Coordinator does goes; a restart waits meanwhile.
   */
  private async approve(t: Turn, card: Item) {
    const { lines } = this;
    // the owner approves what they heard of the card, not what became of it meanwhile
    const changed = this.watch([card.id]);
    const seconds = await this.say(t, lines.approving(card.title));
    // they said something else before it was said: nothing happens
    if (t.cancelled || this.closed) return this.finish(t);
    const holding = `approve ${this.id} ${card.id}`;
    this.o.hold?.(holding, true);
    let state: 'waits' | 'undone' | 'runs' = 'waits';
    const undo = () => {
      if (state !== 'waits') return false;
      state = 'undone';
      clearTimeout(timer);
      this.o.hold?.(holding, false);
      this.note += `[The owner took back approving “${card.title}”: it was not approved]\n`;
      return true;
    };
    const go = async () => {
      // not while they are speaking: it may be to take it back
      await this.ownerQuiet();
      if (state !== 'waits') return;
      state = 'runs';
      if (this.last?.undo === undo) this.last = undefined;
      try {
        const title = changed();
        if (title !== undefined) return this.later(lines.changed(title));
        await this.c.run({ do: 'approve', card: card.id });
        this.note += `[“${card.title}” was approved]\n`;
      } catch (e) {
        console.error(`conversation on ${this.c.id}:`, messageOf(e));
        this.later(lines.failed);
      } finally {
        this.o.hold?.(holding, false);
      }
    };
    const timer = setTimeout(() => void go(), seconds * 1000 + (this.o.undoMs ?? UNDO_MS));
    this.last = { undo };
    await this.finish(t);
  }

  /** Obeya says `text` by itself once it is quiet. */
  private later(text: string) {
    if (this.closed) return;
    this.replies.push({ begin: () => void this.finish(this.begin(), text) });
    this.pump();
  }

  /**
   * Whether `what` on `card` leaves no doubt which card it is about: the card open, or the only one it
   * fits. A yes to it may then cut into the question before its title is heard.
   */
  private plain(what: Act, card: string | undefined, open: string | undefined): boolean {
    // a merge, the configuration, a step for later: the question says more than which card
    if (!card || !ONE_CARD.includes(what)) return false;
    if (card === open) return true;
    const fits = FITS[what];
    if (!fits) return false;
    const all = this.c.board.snapshot().items.filter(fits);
    return all.length === 1 && all[0]!.id === card;
  }

  /** Tells later which of `cards` is no longer what it is now, by its title. */
  private watch(cards: string[]): () => string | undefined {
    const look = (id: string) => {
      const i = this.c.board.item(id);
      return i && JSON.stringify([this.newsOf(i).key, i.title, i.body]);
    };
    const before = cards.map((id) => ({ id, title: this.c.board.item(id)?.title ?? '', is: look(id) }));
    return () => before.find((b) => look(b.id) !== b.is)?.title;
  }

  /**
   * Reads out `question`, whether to do `acts` (`plain`: on cards it leaves no doubt about); `yes` runs
   * once the owner agrees, `no` where they do not, or say nothing in time.
   */
  private async ask(t: Turn, question: string, acts: Act[], plain: boolean, yes: () => Promise<string> | string, no?: () => void) {
    this.lapse();
    const c: NonNullable<Conversation['confirm']> = { question, plain, clip: Infinity, due: Infinity, acts, yes, ...(no ? { no } : {}) };
    this.confirm = c;
    const seconds = await this.say(t, question);
    if (this.confirm !== c) return;
    // they said something else before it was read out, or the voice failed on it: nobody says yes to what they did not hear
    if (t.cancelled || !seconds) {
      this.lapse();
      return this.finish(t);
    }
    c.clip = t.clip!;
    this.send({ type: 'confirm', question });
    c.timer = setTimeout(() => this.confirm === c && (this.lapse(), this.pump()), UNHEARD_MS);
    this.wasHeard(this.heard);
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
    const said = yesOrNo(t.text, c.acts);
    // they began while it was being read out: they know what they asked for, unless which card it is about was left to the title
    const into = t.heard < c.clip && c.clip !== Infinity && !!t.cut?.includes(c.question);
    // a yes said before the question began, or after its time, answers something else
    const answer = t.began > c.due ? null : t.heard >= c.clip ? said : into ? (said && !c.plain ? 'again' : said) : null;
    if (answer === 'again') {
      // asked again, for them to hear which card it is: what was to happen still waits for their yes
      t.taken = true;
      clearTimeout(c.timer);
      this.confirm = null;
      this.note += '[The owner said yes before they heard which card the question is about: it was asked again]\n';
      return this.ask(t, c.question, c.acts, c.plain, c.yes, c.no);
    }
    if (answer !== true) this.lapse();
    if (answer !== null) this.turnTo(t.language);
    if (answer === null) return void this.take(t, '[They did not say yes or no to the question, so nothing was done]\n');
    t.taken = true;
    if (!answer) {
      this.note += '[The owner said no to the question: nothing was done]\n';
      return this.finish(t, this.lines.left);
    }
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

  /** The Coordinator reads the owner's words (`question`: to answer, taking no action); its reply is told once Obeya is quiet. */
  private async command(t: Turn, question = false) {
    const { commander } = this.c;
    // also where the conversation ends meanwhile: the words are accepted
    const reading = `order ${this.id} ${t.n}`;
    const read = () => this.o.hold?.(reading, false);
    this.o.hold?.(reading, true);
    const patience = setTimeout(read, PATIENCE_MS);
    try {
      const { took } = t;
      const heard = await commander.hear(this.words(t), t.focus, took?.images ?? [], { aloud: true, ...(question ? { question: true as const } : {}), ...(took?.quote ? { replyTo: took.quote.to } : {}) });
      // that it looks the answer up only bridges the wait, which was bridged as the words went on
      if (heard.looksUp && !this.closed) this.unsaid(heard, heard.talk);
      else commander.announce(heard, t.focus.card && this.c.board.item(t.focus.card) ? t.focus.card : undefined, heard.talk, true);
    } catch (e) {
      console.error(`conversation on ${this.c.id}:`, messageOf(e));
      this.giveBack(t, true);
      this.replies.push({ begin: () => void this.finish(this.begin(), this.lines.failed) });
    } finally {
      this.pump();
      clearTimeout(patience);
      read();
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

  /** The language of what the answerer says, as its common words tell it: what it quotes and the cards' titles aside, which may be in another. */
  private spokenIn(text: string): Language | undefined {
    let own = ownWords(text);
    for (const { title } of this.c.board.snapshot().items) if (title.trim().length > 3) own = own.replaceAll(title, ' ');
    return writtenIn(own);
  }

  /** The language of turn `t`'s words, as the answerer is told it. */
  private saidIn(t: Turn): string {
    return t.language ? `(in ${LANGUAGE_NAMES[t.language]})` : `(words that tell no language; the talk was in ${LANGUAGE_NAMES[this.owner]} until now)`;
  }

  /** The answerer hears of the Coordinator's reply with what the owner says next. */
  private tellAnswerer(heard: Heard, talk: number | undefined) {
    const told = `[Obeya's Coordinator replied to the owner: “${clip(oneLine(heard.confirm), 400)}”]\n`;
    if (talk === undefined) this.note += told;
    else this.ordered.set(talk, told);
  }

  /** A reply that goes unsaid stands in writing, read with what the owner heard. */
  private unsaid(heard: Heard, talk: number | undefined) {
    this.tellAnswerer(heard, talk);
    if (talk !== undefined) this.c.board.sheet.read([talk]);
  }

  /** The Coordinator's reply to words said aloud: what is grave waits for a yes, the rest for an "Undo" long enough to say it. */
  private async tellReply(heard: Heard, card: string | undefined, talk: number | undefined) {
    const { commander, board } = this.c;
    const t = this.begin();
    // it stands under the owner's words already
    t.written = false;
    t.out = true;
    const { token } = heard;
    this.tellAnswerer(heard, talk);
    const all = sentences(heard.confirm, true).done;
    const grave = token ? commander.grave(token) : [];
    // the owner's approving a card that leaves no doubt needs no question: it goes as the rest, with "Undo"
    const plain = !heard.forwarded && grave.every((g) => g.do === 'approve' && this.plain(g.do, g.card, card));
    if (token && grave.length && !plain) {
      // all of it is read out, and what it would approve, stop or delete by name, whatever the Coordinator wrote
      for (const text of all) void this.say(t, text);
      const changed = this.watch(grave.flatMap((g) => ['card' in g && g.card ? [g.card] : [], g.do === 'merge' ? g.others : []].flat()));
      return this.ask(
        t,
        // one question, so that the answer is to all of it
        grave.map((g) => this.questionOf(g)).join(' '),
        grave.map((g) => g.do),
        grave.every((g) => 'card' in g && this.plain(g.do, g.card, card)),
        () => {
          const title = changed();
          if (title !== undefined) {
            commander.undo(token);
            return this.lines.changed(title);
          }
          commander.arm(token, 0);
          return this.lines.agreed;
        },
        () => void commander.undo(token),
      );
    }
    // the owner asked to see another canvas: the page goes there as the reply is said
    const there = heard.canvas ? this.c.everyCanvas().find((c) => c.id === heard.canvas) : undefined;
    if (there) this.goTo(there);
    const said = all.slice(0, SPOKEN_SENTENCES).map((s) => this.say(t, s));
    const seconds = (await Promise.all(said)).reduce((a, b) => a + b, 0);
    const ms = seconds * 1000 + (this.o.undoMs ?? UNDO_MS);
    if (token) this.last = { token, undo: () => commander.undo(token) };
    // also where they spoke into it: the notice shows the rest
    if (token || heard.wish) commander.show(heard, card, talk, ms);
    if (this.ownerSpeaks || this.draft) this.pauseUndo();
    // they heard it
    if (talk !== undefined && !t.cancelled) board.sheet.read([talk]);
    await this.finish(t);
  }

  /** The question whether to do one of the Coordinator's grave actions, naming what it is about. */
  private questionOf(c: Command): string {
    const { ask } = this.lines;
    const title = (id: string) => this.c.board.item(id)?.title ?? id;
    if (c.do === 'merge') return ask.merge(c.title, [c.card, ...c.others].map(title));
    if (c.do === 'configure') return ask.configure(c.deletes ?? []);
    if (c.do === 'errand') return ask.errand(c.title);
    if (c.do === 'waitFor') return ask.waitFor(c.card ? title(c.card) : (c.newCard ?? ''), c.then);
    if (c.do === 'approve' || c.do === 'stop' || c.do === 'delete' || c.do === 'dismiss' || c.do === 'discard' || c.do === 'drop') return ask[c.do](title(c.card));
    return ask.other;
  }

  answered(question: string, answer: string, errand?: string): boolean {
    if (this.closed) return false;
    this.tell(`${errand ? `What the owner asked you to do at once, “${question}”, ${errand}` : `The answer to the owner's question “${question}” was looked up`}; they can read all of it in Obeya's sheet. It says: ${clip(oneLine(answer), 2000)}`);
    return true;
  }

  // ------------------------------------------------------------ what it knows

  private takeNote(): string {
    let n = this.note;
    this.note = '';
    const { talk } = this.c.board.snapshot();
    for (const [id, reply] of this.ordered) {
      const x = talk.find((y) => y.id === id);
      // told of what was to happen and that it did not, it tells the owner both
      if (x?.undone) {
        n += `[The owner took back “${clip(oneLine(x.said), 200)}”: nothing of it happened, nothing of it exists, and they know]\n`;
        this.ordered.delete(id);
      } else {
        n += reply;
        this.ordered.set(id, '');
      }
    }
    return n;
  }

  /** The cards, where they changed since the answerer last heard of them, and the card in view, with its text where that changed. */
  private context(focus: Focus, t?: Turn): string {
    const cards = this.c.commander.digest().join('\n');
    const open = focus.card ? this.c.board.item(focus.card) : undefined;
    const now = new Date().toLocaleTimeString(this.language, { hour: '2-digit', minute: '2-digit' });
    const news = cards === this.cards ? '' : `[The cards now:\n${cards || '(none)'}]\n`;
    this.cards = cards;
    // the canvases the owner may go to, where they changed
    const canvases = `[The canvases of this Obeya: ${this.c
      .everyCanvas()
      .map((c) => `“${c.board.canvas.name}”${c === this.c ? ' (shown now)' : ''}`)
      .join(', ')}]\n`;
    const canvasNews = canvases === this.canvases ? '' : canvases;
    this.canvases = canvases;
    // read once a card is open, and again once it changed: not with every message, which would make each answer slower
    const text = open ? `[The open card, ${cardTag(open.number)} “${open.title}”:\n${this.textOf(open, GLANCE)}]\n` : '';
    const glance = text === this.glanced ? '' : text;
    if (text) this.glanced = text;
    // the field as it reads it with these words, where it changed
    const field = this.fieldNote(t ? (t.field ?? null) : this.field);
    const fieldNews = field === this.fielded ? '' : field || '[The owner\'s field is empty now]\n';
    this.fielded = field;
    return `${news}${canvasNews}${glance}${fieldNews}[It is ${now}. ${open ? `Open card: “${open.title}”${agentListens(open) ? ', its agent listens' : ', no agent listens on it'}` : 'No card is open'}]\n`;
  }

  /** The field as the answerer reads it (`fieldNote`), with what its screenshots show. */
  private fieldNote(f: Drafted | null): string {
    if (!f) return '';
    return fieldNote({
      where: f.key.startsWith('card:') ? 'card' : f.key === 'mic' ? 'mic' : 'obeya',
      shots: f.images.map((id) => this.shots.get(id) ?? null),
      pasted: f.images.map((id) => this.pasted.has(id)),
      ...(f.text.trim() ? { text: f.text } : {}),
      ...(f.quote ? { quote: f.quote } : {}),
    });
  }

  /** How fast the last answers came, as measured: what the answerer is sent when asked how fast it is (`@speed`), not with every message. */
  private timesNote(): string {
    if (!this.times.length) return '[No answer of yours was measured yet in this conversation: say so]';
    const each = this.times.map((x) => `${x.s.toFixed(2)} s${x.began !== undefined ? ` (of it ${x.began.toFixed(2)} s for ${x.who ?? 'you'} to begin writing)` : ''}`);
    return `[How long the owner waited for your last answers, measured from their last word until they heard you, oldest first: ${each.join('; ')}. The rest of each is the speech recognition and your voice]`;
  }

  /** What a card says: its task, and the last of its conversation, each clipped to `size`. */
  private textOf(i: Item, size: typeof GLANCE): string {
    const task = i.body.trim();
    const said = this.c.board
      .events(i.id)
      .filter((e) => SAID.includes(e.kind) && e.text.trim())
      .slice(-size.messages)
      .map((e) => `- ${e.author === 'owner' ? 'The owner' : e.author === 'coordinator' || e.author === 'obeya' ? 'Obeya' : 'Its agent'}: ${clip(oneLine(e.text), size.message)}`);
    return [
      `Its task: ${task ? clip(task, size.task) : '(no text)'}`,
      said.length ? `The last of its conversation:\n${said.join('\n')}` : 'Nothing was said on it yet.',
    ].join('\n');
  }

  /** A card's text, which the answerer asked for by its number. */
  private reading(number: number | undefined): string {
    const i = this.c.board.snapshot().items.find((x) => x.number === number);
    if (!i) return `[There is no card ${number === undefined ? '' : cardTag(number)} on this canvas: ask the owner which one they mean]`;
    return `[Card ${cardTag(i.number)} “${i.title}”, as you asked:\n${this.textOf(i, READ)}]`;
  }

  /** The usage limits of the subscriptions, as the answerer reads them. */
  private async usage(): Promise<string> {
    const fetch = this.o.usage;
    const usage = fetch ? await withTimeout(fetch(), USAGE_MS).catch((e: unknown) => (console.error(`conversation on ${this.c.id}: the usage:`, messageOf(e)), undefined)) : null;
    if (!usage) return `[The usage of the subscription is not known: ${usage === null ? 'Obeya has no numbers for it (a login without usage limits)' : 'it could not be fetched just now'}]`;
    const time = (iso: string) => new Date(iso).toLocaleString(this.language, { weekday: 'long', hour: '2-digit', minute: '2-digit' });
    const limit = (l: UsageLimit) =>
      `- ${l.group === 'session' ? 'the five-hour session' : l.scope ? `the week, for ${l.scope} alone` : l.group === 'weekly' ? 'the week' : l.kind}: ${Math.round(l.percent)} % used${l.resetsAt ? `, starts anew ${time(l.resetsAt)}` : ''}`;
    const plans = usage.plans.map((p) => `The subscription ${HARNESS_NAMES[p.harness]} is logged in with:\n${p.limits.map(limit).join('\n')}`);
    return `[The usage of the subscriptions, now ${time(new Date().toISOString())}:\n${plans.join('\n')}]`;
  }

  private fallbackSeed(): string {
    const cards = this.c.commander.digest().join('\n');
    const recent = this.recent.length ? `[What was said last:\n${this.recent.join('\n')}]\n` : '';
    // and the open card's text as last sent: the backend that takes over did not hear it, and it is not sent again while it stays the same
    return `[The cards now:\n${cards || '(none)'}]\n${this.glanced}${this.fielded}${recent}`;
  }

  private warm(answerer: Talker) {
    this.cards = this.glanced = this.fielded = this.canvases = '';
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
      this.cards = this.glanced = this.fielded = this.canvases = '';
    }
    if (this.warming || this.fresh || this.closed || this.answerer.read < RENEW_AT) return;
    const next = (this.warming = this.c.answerer((self) => answererPrompt(this.language, self), () => this.fallbackSeed()));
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
    if (handedOver(i) && !i.answering) return { key, text: `The agent of “${i.title}” finished and waits for the owner's approval. Its report (“you” in it is the owner, not the product's users): ${clip(summary ?? '', 2000)}` };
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
      else if (reply) this.tell(`The agent of “${i.title}” replied to what the owner told it (“you” in it is the owner, not the product's users): ${clip(reply, 2000)}`, i.id);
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

  /**
   * The owner looks at card `card` now (null: none open). What Obeya was to tell of another card
   * goes unsaid: the owner did not ask, and the canvas shows it.
   */
  private show(card: string | null) {
    this.shown = card;
    this.news = this.news.filter((e) => !e.card || e.card === card);
  }

  /** Obeya tells the owner of `text` once it is quiet, in the answerer's words: of a card only while it is the open one. */
  private tell(text: string, card?: string) {
    if (card && card !== this.shown) return;
    this.news.push({
      ...(card ? { card } : {}),
      begin: () => {
        const t = this.begin();
        void this.answer(
          t,
          () => `${this.context(this.shown ? { card: this.shown } : {})}${this.takeNote()}[event, to tell in ${LANGUAGE_NAMES[this.owner]}] ${text}`,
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
    const on = this.busy || this.played < this.clips || this.replies.length > 0;
    if (!this.closed) this.o.hold?.(`conversation ${this.id}`, on && Date.now() - this.told < SILENT_MS);
  }

  /** Says the next thing it has to say by itself: never while the owner or Obeya speaks, or a yes is awaited. */
  private pump() {
    this.settle();
    if (this.ready && !this.closed && !this.busy && this.played >= this.clips) (this.replies.shift() ?? this.news.shift())?.begin();
    this.hold();
  }
}

/** The field as the page told it, checked: `known` says which screenshots there are. */
function drafted(f: unknown, known: (id: string) => boolean): Drafted | null {
  if (!f || typeof f !== 'object') return null;
  const x = f as Record<string, unknown>;
  if (typeof x.key !== 'string') return null;
  const images = Array.isArray(x.images) ? x.images.filter((i): i is string => typeof i === 'string' && known(i)) : [];
  const text = typeof x.text === 'string' ? x.text : '';
  const q = x.quote as Record<string, unknown> | undefined;
  const to = q && (typeof q.to === 'number' || (typeof q.to === 'object' && q.to && typeof (q.to as { talk?: unknown }).talk === 'number')) ? (q.to as NonNullable<Drafted['quote']>['to']) : undefined;
  const quote = q && to !== undefined && typeof q.text === 'string' ? { to, by: typeof q.by === 'string' ? q.by : '', text: q.text } : undefined;
  if (!images.length && !text.trim() && !quote) return null;
  const pasted = Array.isArray(x.pasted) ? images.filter((i) => (x.pasted as unknown[]).includes(i)) : [];
  return { key: x.key, text, images, ...(pasted.length ? { pasted } : {}), ...(quote ? { quote } : {}) };
}

/** Whether field `f` is the one words said with `focus` go with: the open card's, or with none open Obeya's or the microphone's. */
const fieldOf = (f: Drafted, focus: Focus) => (focus.card ? f.key === `card:${focus.card}` : !f.key.startsWith('card:'));

/** The field without what went with the words. */
function withoutTaken(f: Drafted, took: Took): Drafted | null {
  const images = f.images.filter((id) => !took.images.includes(id));
  const text = took.text && f.text.trim() === took.text ? '' : f.text;
  const rest = { key: f.key, text, images, ...(f.quote && !took.quote ? { quote: f.quote } : {}) };
  return images.length || text.trim() || rest.quote ? rest : null;
}

/** The field as the answerer reads it, for `converse-routes`'s cases too: where it is, what its screenshots show (null: not known), the typed words, the quote. */
export interface FieldView {
  where: 'card' | 'obeya' | 'mic';
  shots: (string | null)[];
  /** Which of `shots` the owner pasted during the conversation (`Drafted.pasted`): they go with the next words passed on. */
  pasted?: boolean[];
  text?: string;
  quote?: { by: string; text: string };
}

/** What the answerer reads of the owner's field (empty for none). */
export function fieldNote(f: FieldView): string {
  const where = f.where === 'card' ? 'the field of the open card' : f.where === 'obeya' ? "the field of Obeya's side panel" : 'beside the microphone';
  const by = (b: string) => (b === 'owner' ? 'the owner' : b === 'coordinator' || b === 'obeya' ? 'Obeya' : "the card's agent");
  const lines = [
    ...f.shots.map((d, i) => `Screenshot ${i + 1}${f.pasted?.[i] ? ' (pasted just now)' : ''}: ${d ? oneLine(d) : UNKNOWN_SHOT}`),
    ...(f.text?.trim() ? [`Typed words: “${clip(oneLine(f.text), FIELD_TEXT)}”`] : []),
    ...(f.quote ? [`Quoted message, which they reply to, by ${by(f.quote.by)}: “${clip(oneLine(f.quote.text), FIELD_TEXT)}”`] : []),
  ];
  if (!lines.length) return '';
  return `[The owner's field (what they put ${where} and have not sent; it goes along only where you take it with the tag, else it stays there):\n${lines.join('\n')}]\n`;
}

/** Wakes what waits on draft `d` to ask the answerer. */
function stir(d: { wake?: () => void }) {
  const wake = d.wake;
  d.wake = undefined;
  wake?.();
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
