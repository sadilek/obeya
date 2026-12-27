// Spoken (or typed) commands: the Coordinator reads what the owner said as one or more actions,
// confirms them in one sentence, and runs them after a short delay unless the owner takes them back.

import { modelAnswer, modelEvent, ModelStop } from './agent-lines';
import { z } from 'zod';
import type { Awaited, AwaitedState, Item, NextStep, Notice, Queue, SpotInput, Talk, TalkAfter, TalkCard, TalkQuote, TalkRef } from '../core/types';
import { agentListens, answering, archiveRefusal, askable, awaited, awaitsContributorNext, deletable, finished, handedOver, openQuestions, pausableNow, plannableAsProject, halted, untouched, snoozable, laterTime, stoppable } from '../core/card';
import { AGENT_EFFORTS, agentDefault, agentName, type AgentSetting, type Harness, type HarnessView } from '../core/agents';
import { poolHost, roomOn, unreachable } from '../core/pool';
import { hostOf, machineOf, type PoolHost, type RepoMachine, type RepoRef } from '../core/types';
import { hostName } from './hosts';
import { chosenLine, modelsLine, runsOn, type RunsOn } from './runs-on';
import { blocksSaving, type CanvasConfig } from '../core/config';
import { proposedPr } from '../core/entries';
import { holdsNotes, notStarted, startable } from '../core/queue';
import { answerTag, fromAnswerTag } from './answers';
import { cardNumbersIn, cardTag, NUMBERS_SINCE, numberOfTag } from '../core/card-number';
import { ARCHIVE_REFUSED, BadRequest, type Board, excerpt, replyNote, TITLE_MAX } from './board';
import type { Place } from '../core/layout';
import { changesShape, type Config, configShape } from './config';
import { type CanvasChange, configSummary } from './config-changes';
import { parsePrUrl } from './forge';
import { folderPath } from './new-repo';
import type { Mark, Moment } from './history';
import type { TalkReply, TalkWaitRow } from './sheet';
import { type AgentRuntime, type AgentSession, atTime, failureReason, LIMIT_MARGIN, limitLifts, outageRetry, type TurnLimit } from './runtime';
import { type Language, LANGUAGE_NAMES, LANGUAGES, ownersLanguage, ownWords, spokenIn, writtenIn } from '../core/locale';
import { MESSAGES } from '../core/messages';
import { clip, oneLine, messageOf } from '../core/text';
import type { Wish } from '../core/wish';

export type Command = (
  /**
   * `from`: the card it follows up on; `place`: where the owner was on the canvas, for one without;
   * `until` (ISO): it is planned and starts by itself then, as a planned card the owner snoozed.
   */
  /** `canvas`: another canvas of this Obeya, where the card goes instead (into its home repository). */
  /** `spoken`: made from words the owner spoke (to Obeya, or dictated into a field), which its conversation says. */
  /** `group`: the name of the group it goes into, one of its canvas's or a new one, which is then created. */
  | { do: 'newCard'; title: string; body: string; start: boolean; until?: string; repo?: string; from?: string; place?: Place; canvas?: string; branch?: string; newRepo?: { path: string; canvas: boolean; from?: string }; group?: string; spoken?: boolean }
  | { do: 'newIdea'; title: string; body: string; repo?: string; place?: Place; canvas?: string; group?: string; spoken?: boolean }
  /**
   * An idea is built, or a planned task started, in a repository that does not exist yet, at `path`:
   * with a canvas of its own (`canvas`), or on this one.
   */
  | { do: 'newRepo'; card: string; path: string; canvas: boolean; from?: string }
  /**
   * A review card for someone outside's pull request (`pr`: its number in the repository, or its
   * URL), started; `text`: what the owner added for the review. Where the PR has a card, that one
   * opens instead and its worker gets the text.
   */
  | { do: 'reviewPr'; pr: string; text: string; repo?: string; spoken?: boolean; place?: Place }
  /** `force` starts a card that waits behind others now, despite the likely merge conflict. */
  | { do: 'start' | 'force' | 'approve' | 'dequeue' | 'dismiss' | 'keep' | 'stop' | 'pause' | 'resume' | 'wake' | 'build' | 'splitOff' | 'planDoc' | 'park' | 'drop'; card: string }
  /** What the card's agents run on and where (`on`), changed without starting it. */
  | { do: 'runOn'; card: string }
  /** Set aside until `until` (ISO), or a snoozed card's time changed. */
  | { do: 'snooze'; card: string; until: string }
  /** A review card handed over, set aside until its contributor writes on the pull request or pushes. */
  | { do: 'awaitContributor'; card: string }
  /** `idea`: a proposed task is taken as an idea to discuss first. */
  | { do: 'accept'; card: string; idea?: boolean }
  /** On a prototype: build its idea on it, or throw it away. */
  | { do: 'buildPrototype'; card: string }
  | { do: 'discard'; card: string }
  /** `spoken`: the words came through speech recognition (the default), not typed. */
  /** `revise`: the owner's words on a proposal, which an agent reworks it by. */
  | { do: 'note' | 'answer' | 'feedback' | 'discuss' | 'prototype' | 'revise'; card: string; text: string; spoken?: boolean }
  /** Saves Obeya's configuration, which then starts again with it. */
  | ({ do: 'configure'; /** The ids of the canvases it deletes: no other may be missing once it runs. */ deletes?: string[] } & ({ /** Made to what is saved once it runs. */ changes: CanvasChange[] } | { /** The whole new list. */ canvases: CanvasConfig[] }))
  /**
   * Records a rule every agent follows, active at once, or with `repos` files it for those
   * repositories' CLAUDE.md; `replaces`: the rule (id) it changes, `card`: the card open when the owner said it.
   */
  | { do: 'remember'; text: string; replaces?: number; card?: string; repos?: string[] }
  /** Runs the work retrospective of a repository now. */
  | { do: 'workRetro'; repo: string }
  /** Installs the skill for agents outside Obeya into the harnesses on this machine. */
  | { do: 'outsideSkill' }
  /** Puts the cards into the group of that name, a new one when the canvas has none of that name. */
  | { do: 'group'; cards: string[]; name: string }
  | { do: 'ungroup'; cards: string[] }
  | { do: 'renameGroup'; group: string; name: string }
  /**
   * The Coordinator waits until the card is done or waits for the owner, and then takes the step
   * `then`; `newCard`: instead of `card`, the card of that title a new card action of the same command creates.
   */
  | { do: 'waitFor'; card?: string; newCard?: string; state: AwaitedState; then: string }
  /** It no longer waits on the card. */
  | { do: 'stopWaiting'; card: string }
  /** Planned tasks nobody has worked on (`others`) merged into `card`, which stays, titled `title`; the others go. */
  | { do: 'merge'; card: string; others: string[]; title: string }
  /**
   * Something small the Coordinator's agent does itself, without a card: `title` a few words, `text`
   * the task in full. `about`: the card it is about, `repo` the repository; `follows`: the looked-up
   * answer (an exchange) whose agent does it; `easyToUndo`: words said aloud need no yes for it;
   * `then`: the step the Coordinator takes once it is done.
   */
  | { do: 'errand'; title: string; text: string; about?: string; repo?: string; follows?: number; easyToUndo?: true; then?: string; place?: Place }
  /** The thread of a looked-up answer or an errand (an exchange of it) becomes a task with its conversation, started. */
  | { do: 'asTask'; talk: number }
  /** A planned task nobody has worked on, deleted. */
  | { do: 'delete'; card: string }
  /** Taken off the canvas into its archive, as the archive takes cards (`archiveRefusal`). */
  | { do: 'archive'; cards: string[] }
) & {
  /** Screenshots that came with the command (image ids), on the actions that take them (`TAKES_IMAGES`). */
  images?: string[];
  /**
   * The machine, model and effort the owner named with it (`CHOOSES`): chosen for the card before it
   * starts, on a project for each workstream it starts.
   */
  on?: RunsOn;
  /** From words said in the conversation mode (`Input.aloud`): what an agent passes on from its text needs the owner's yes as they do. */
  aloud?: true;
};

/** How long a command waits for the harnesses to list their models, the first time. */
const MODELS_WAIT_MS = 8000;

/** The actions that may name a machine, a model and an effort: those that create a card or start an agent on one. */
const CHOOSES: Command['do'][] = ['newCard', 'newIdea', 'reviewPr', 'newRepo', 'start', 'force', 'accept', 'build', 'splitOff', 'planDoc', 'prototype', 'wake', 'runOn'];

/**
 * Actions whose words reach the learner on their own way (a note, an idea's discussion) or are a
 * rule already: a command with one of them is not offered for learning again.
 */
const LEARNED: Command['do'][] = ['note', 'answer', 'feedback', 'discuss', 'newIdea', 'remember'];

/** An idea's suggested next step, as the Coordinator reads it: the action it would take, or answering the questions. */
const NEXT_ACTION: Record<NextStep['step'], string> = {
  answer: 'have the owner answer its open questions (discuss)',
  build: 'build',
  splitOff: 'split_off',
  planDoc: 'plan_doc',
  prototype: 'prototype',
  park: 'park',
  drop: 'drop',
};

/** The questions the card waits on, as every kind of card has them (`openQuestions`): each with what its agent would pick. */
const asks = (i: Item) => {
  const open = openQuestions(i);
  const each = open.map((q) => `"${clip(oneLine(q.text), 600)}"${q.pick ? ` (its agent would pick: ${q.pick.options.join(', ')})` : ''}`);
  return open.length ? ` — open question${open.length > 1 ? 's' : ''}${i.state === 'waiting' && i.need === 'demo' ? ' in its demo report' : ''}: ${each.join(' | ')}` : '';
};

/** The actions a command's screenshots go with: those that create a card, start one or say something to its agent. */
const TAKES_IMAGES: Command['do'][] = ['newCard', 'newIdea', 'start', 'force', 'note', 'answer', 'feedback', 'discuss', 'revise'];

/** Actions whose text goes to an agent: a card's, or the one that reworks a proposal. */
const TO_AGENT: Command['do'][] = ['note', 'answer', 'feedback', 'discuss', 'revise'];

/** What `execute` returns for a command that created (or filed into) cards: their ids; nothing otherwise. */
export type Executed = string | string[] | undefined | void;

export interface Heard {
  /** What the owner reads back. */
  confirm: string;
  /** Takes the actions back while they wait; absent when there was nothing to do. */
  token?: string;
  /** Said to the agent of the card the owner has open: it went straight there and stands in the card's conversation, which is confirmation enough. */
  quiet?: boolean;
  /** The owner asked to tell Obeya's makers something: the page opens the draft for them with it. */
  wish?: Wish;
  /** The reply says Obeya cannot do what the owner asked: a link under it offers to report that as a wish. */
  cannot?: true;
  /** The owner asked to see another canvas (its id): the page goes there. */
  canvas?: string;
  /** The exchange of Obeya's sheet the reply stands in (none with a card open): a page that shows the sheet needs no line above the microphone. */
  talk?: number;
  /** It only says that the answer is being looked up, which follows by itself: no step taken with it. */
  looksUp?: true;
  /** An agent passed the owner's words on: what it read into them is its reading, not the owner's order. */
  forwarded?: true;
}

export interface Focus {
  card?: string;
  project?: string;
  /** Where on the canvas the owner was: a new card goes there. */
  place?: Place;
}

/** The field on the open card a typed command came from. */
export type Field = 'note' | 'answer' | 'feedback' | 'demo' | 'discuss' | 'revise';
const FIELDS: Record<Field, string> = {
  note: "the field for a note to the card's agent",
  answer: "the field for an answer to the card's open question",
  feedback: "the field for feedback on the card's work",
  demo: "the one field under the card's demo, for the answer to the question in its report, feedback on the work, or both",
  discuss: "the idea's conversation",
  revise: 'the field for what should change in the proposal',
};
export const isField = (f: unknown): f is Field => typeof f === 'string' && f in FIELDS;

/**
 * How the owner gave a command: spoken (the default) or typed, and then in which field of the open
 * card; `forwarded`: the request the open card's agent passed on from the owner's words to it.
 */
export interface Input {
  typed?: boolean;
  /** Not typed but dictated into `field` (or Obeya's field without one): speech recognition, perhaps edited by hand since. */
  dictated?: boolean;
  field?: Field;
  forwarded?: string;
  /** The owner's words beside a forwarded request are the card's task, which the owner gave: they said nothing on the card since. */
  task?: boolean;
  /** The message of the open card's conversation the words reply to, or with no card open the message of the sheet (`TalkRef`). */
  replyTo?: number | TalkRef;
  /**
   * Said in the conversation mode, where nobody has read what was recognised: what is grave
   * (`GRAVE`) waits for a spoken yes (`CommanderOptions.aloud`), and the rest is told by voice.
   */
  aloud?: true;
  /**
   * With `aloud`: the conversation mode's quick answerer passed the words on as a question, for the
   * Coordinator to answer (reply, look_up) and not to act on, so that a misheard question changes nothing.
   */
  question?: true;
  /** The place in the open card's demo video the words are about; only its agent hears of it. */
  spot?: SpotInput;
  /** When the owner said the words, read only now since the usage limit held them (ISO time). */
  heldSince?: string;
  /** With `heldSince`: what held them was an outage of the Claude API, not the usage limit. */
  heldByOutage?: true;
  /** No words: a card the Coordinator waited on got there (or no longer can), and it takes up the step it said it would take then. */
  after?: AfterWait;
  /** No words: the answer the Coordinator looked up for an action is in, and it takes up the step it said it would take with it. */
  answered?: AfterAnswer;
}

/** The step the Coordinator takes up once the answer it looked up is in: the exchange that asked, its answer, and the step. */
export interface AfterAnswer {
  from: number;
  question: string;
  answer: string;
  then: string;
  /** Not a question but an errand: how it ended. */
  errand?: string;
  /** The owner's words and the Coordinator's reply that said it would look it up, and when. */
  said: string;
  promised: string;
  at: string;
}

/** The step the Coordinator takes up once the card it waited on got there: what it was, and the exchange it said so in. */
export interface AfterWait extends TalkAfter {
  card: string;
  then: string;
  /** The owner's words and the Coordinator's reply that said it would wait, and when. */
  said: string;
  promised: string;
  at: string;
}

export interface CommanderOptions {
  board: Board;
  runtime: AgentRuntime;
  cwd: string;
  /** Whether a session started now would run on the Coordinator's fallback, its harness being at its limit (`replacement`). */
  fallsBack?: () => boolean;
  /** Runs a command; what it throws is logged on the card. Returns the id(s) of any card(s) created (or filed into). */
  execute: (c: Command) => Executed | Promise<Executed>;
  /** How long a command waits for "Undo". */
  delayMs?: number;
  /** Commands one session reads; the next one starts from the stored memory. */
  sessionCommands?: number;
  /** A question the Coordinator could not answer at once: looked up, and answered later. */
  lookUp?: (talk: number) => void;
  /** The files of the owner's screenshots, by id; unknown ones are left out. */
  imageFiles?: (ids?: string[]) => string[];
  /** Obeya's configuration: the Coordinator reads it, and changes it on the owner's word. */
  config?: Pick<Config, 'view' | 'check' | 'checkSaved' | 'changed' | 'leftOut'>;
  /** The other canvases that run now: a new card or idea may go there. */
  canvases?: () => { id: string; name: string; /** The machines of its first repository, where a new card goes (`RepoRef.machines`). */ machines?: RepoMachine[] }[];
  /** What cards' agents may run on: the harnesses with their models, and what a group of them runs on where a card chose nothing. */
  agents?: { harnesses: () => Promise<HarnessView[]>; setting: (role: 'worker' | 'explorer') => AgentSetting };
  /** How long after the usage limit lifts the Coordinator reads the words it held, so that clocks a little apart do not matter. */
  limitMargin?: number;
  /** The Coordinator's model and effort; another one chosen since takes a new session. */
  agentSetting?: () => AgentSetting;
  /**
   * The conversation that runs takes a reply to words said aloud: it tells the owner, has them
   * confirm what is grave, and arms the rest. False with none running.
   */
  aloud?: (heard: Heard, card: string | undefined, talk: number | undefined) => boolean;
  /**
   * Called with what the owner said, so lasting preferences can be learned: a question or remark
   * the Coordinator replied to (`talk`), or a command once it runs; `card` is the one open.
   */
  onOwnerInput?: (card: string | undefined, kind: 'command' | 'talk', text: string, reply: string) => void;
}

/** The Coordinator's conversation with the owner: one agent session that reads command after command. */
export interface Session {
  agent: AgentSession;
  sessionId?: string;
  flagged?: ModelStop;
  ended: boolean;
  /** The interface and conversation languages it started with (`ui/conversation`); others chosen since take a new session. */
  languages: string;
  /** The model and effort it started with, as JSON. */
  choice: string;
  /** Commands it has read so far; the first one brings the memory. */
  read: number;
  /** Up to where it knows the canvas's history; none before the first command. */
  since?: Mark;
  /** The latest exchange with the owner it knows of; none before the first command. */
  talk?: number;
  /** The rules as numbered in the latest message (their ids), for `remember` to name the one it changes. */
  rules: number[];
  /** The command being read; `from`: the card whose agent passed it on. */
  reading?: {
    from?: string;
    finish: (commands: Command[], confirm: string, lookUp?: LookUp, more?: More) => string;
    /** The turn ended, with the error that ended it. */
    end: (error?: Error) => void;
  };
}

/**
 * A question to look up: what the owner asked, the card it is about, the answer it follows up on (an
 * exchange), and the step to take once the answer is in, when the owner asked for an action that needs it.
 */
type LookUp = { question: string; about?: string; follows?: number; then?: string };
/** `wish`: what the owner wants Obeya's makers told; `cannot`: the reply says Obeya cannot do what they asked; `canvas`: the canvas they asked to see (its id). */
type More = { wish?: string; cannot?: boolean; canvas?: string };
type Decision = { commands: Command[]; confirm: string; lookUp?: LookUp } & More;

/** The actions `act` takes, as the Coordinator names them. */
const ACTIONS = ['new_card', 'new_idea', 'review_pr', 'start', 'run_on', 'dequeue', 'note', 'answer', 'feedback', 'approve', 'accept', 'dismiss', 'keep', 'revise', 'stop', 'pause', 'resume', 'snooze', 'wake', 'discuss', 'build', 'split_off', 'plan_doc', 'prototype', 'park', 'drop', 'remember', 'work_retro', 'outside_skill', 'group', 'ungroup', 'rename_group', 'merge', 'delete', 'archive', 'wait_for', 'stop_waiting', 'errand', 'as_task', 'wish'] as const;

/** What `act` gets for one action. */
const ACTION = z.object({
  do: z.enum(ACTIONS),
  card: z.string().optional(),
  text: z.string().optional(),
  title: z.string().optional(),
  body: z.string().optional(),
  start: z.boolean().optional(),
  repo: z.string().optional(),
  replaces: z.number().int().optional(),
  repos: z.array(z.string()).optional(),
  cards: z.array(z.string()).optional(),
  group: z.string().optional(),
  direct: z.boolean().optional(),
  idea: z.boolean().optional(),
  until: z.string().optional(),
  state: z.enum(['done', 'waits_for_owner']).optional(),
  on: z.string().optional(),
  pr: z.string().optional(),
  canvas: z.string().optional(),
  path: z.string().optional(),
  own_canvas: z.boolean().optional(),
  clone_from: z.string().optional(),
  branch: z.string().optional(),
  machine: z.string().optional(),
  model: z.string().optional(),
  effort: z.enum(AGENT_EFFORTS).optional(),
  follows: z.string().optional(),
  then: z.string().optional(),
  easy_to_undo: z.boolean().optional(),
});
type ActionArgs = z.infer<typeof ACTION>;
/** An action on a card the owner names (`card`), as `Commander.cardCommand` takes it. */
type CardArgs = ActionArgs & { do: Exclude<ActionArgs['do'], 'wish' | 'run_on' | 'wait_for' | 'stop_waiting' | 'errand' | 'as_task' | 'remember' | 'work_retro' | 'outside_skill' | 'group' | 'ungroup' | 'rename_group' | 'merge' | 'delete' | 'archive' | 'review_pr' | 'new_idea' | 'new_card'> };

/** Actions in one command, at most: "start all queued cards" may name many. */
const MAX_ACTIONS = 20;

/** How far back a fresh session's memory reaches. */
const REMEMBERED_EXCHANGES = 20;
/** Looked-up answers a fresh session gets in full, the newest; older ones are clipped. */
const FULL_ANSWERS = 5;
/** Look-ups still running the Coordinator hears of with each command, the newest. */
const READING_SHOWN = 10;
const HISTORY_DAYS = 14;
const HISTORY_STEPS = 60;
/** What happened between two commands, at most. */
const NEWS_STEPS = 40;

/**
 * Commands understood from the owner's words, as they wait for "Undo". `said`: the owner's
 * words, to learn from once they run, unless they reach the learner another way.
 */
interface Waiting {
  commands: Command[];
  said?: string;
  talk: number;
  confirm: string;
  card?: string;
  /** The reply line logged in `card`'s conversation, to attach created cards to once the command runs. */
  event?: number;
}

/** A command in the Commander's hands: its undo window ends at `due`, where it has begun (`timer`); `running` once it runs. */
type Pending = Waiting & { due?: number; timer?: ReturnType<typeof setTimeout>; running?: Promise<void> };

/**
 * What goes from words said aloud only with a yes to the question whether it should: what the undo
 * window is too short for where nobody has read the words. A wait too, as the step taken after it
 * may be any of these, long after the conversation.
 */
const GRAVE: Command['do'][] = ['approve', 'stop', 'delete', 'dismiss', 'discard', 'drop', 'merge', 'configure', 'waitFor'];

/** Whether a command from words said aloud waits for that yes: an errand unless it is easy to undo. */
const grave = (c: Command) => GRAVE.includes(c.do) || (c.do === 'errand' && !c.easyToUndo);

/** A command whose undo window ends sooner than this is not offered for undo again. */
const UNDO_SHOWN_MS = 1000;

/** A command resumed after the owner answered a model question. */
interface Continuation {
  session?: string;
  model?: string;
  note?: string;
}

/** Words the usage limit kept the Coordinator from reading, and how it reads them once the limit lifts. */
interface Held {
  continuation?: Continuation;
  transcript: string;
  images: string[];
  focus: Focus;
  input: Input;
  /** When the owner said them (ISO time). */
  at: string;
  /** The owner's language on the canvas before these words (`Board.ownerLanguage`). */
  before?: Language;
}

/** The Coordinator's turn failed on the account's usage limit, which lifts at `resetsAt` when the API said when, or on an outage (`TurnLimit`). */
class LimitError extends Error {
  constructor(
    message: string,
    readonly limit: TurnLimit,
  ) {
    super(message);
  }
}

export class Commander {
  /**
   * Commands between being understood and having run; the timer is set once the owner has the
   * confirmation, and from then on they are kept in the database too, so a restart in the undo
   * window does not lose them.
   */
  private waiting = new Map<string, Pending>();
  private session: Session | null = null;
  /** Commands are read one after the other, each once the previous turn has ended. */
  private turns: Promise<unknown> = Promise.resolve();
  /** What the Coordinator hears with the next command: actions the owner took back. */
  private news: string[] = [];
  /** Words the usage limit holds, by their exchange, in the order the owner said them; read once it lifts. */
  private held = new Map<number, Held>();
  /** When the Coordinator tries again to read what the usage limit holds. */
  private heldUntil = 0;
  /** Whether what holds them is an outage rather than the usage limit, and how many reads in a row failed on one (each session is new: `outageRetry`). */
  private heldOutage = false;
  private outages = 0;
  private heldTimer?: ReturnType<typeof setTimeout>;
  private draining?: Promise<void>;
  /** Set once its canvas stopped (`shutdown`): it reads, runs and arms nothing more. */
  private stopped = false;

  /** The harnesses and their models as last heard (`knowHarnesses`). */
  private harnesses: HarnessView[] = [];

  constructor(private o: CommanderOptions) {
    void this.knowHarnesses();
  }

  /** Asks for the harnesses and their models again; the next command is read with them. */
  private knowHarnesses(): Promise<void> {
    const asked = this.o.agents?.harnesses() ?? Promise.resolve([]);
    return asked.then(
      (h) => void (this.harnesses = h),
      (e) => console.error('the models for the Coordinator:', e),
    );
  }

  /**
   * Understands the command; its actions run only after `arm`, so the undo window starts when the
   * owner hears back. The exchange goes into the open card's log, or without one into the
   * Coordinator's sheet. Screenshots (image ids) go with the actions that create or concern a card.
   */
  async hear(transcript: string, focus: Focus, images: string[] = [], input: Input = {}): Promise<Heard> {
    const card = this.openCard(focus.card);
    // passed on by the card's agent: the owner's words stand in the card's conversation already
    const said = input.forwarded ? undefined : transcript;
    const replyTo = card ? this.o.board.quoted(card, input.replyTo)?.id : undefined;
    const quoted = card ? undefined : this.o.board.sheet.quote(input.replyTo);
    const before = this.o.board.ownerLanguage();
    // the owner's words stand in the conversation at once, the Coordinator's reply follows once it has read them
    const talk = this.o.board.sheet.add(transcript, '', { card, images, replyTo: quoted, aloud: input.aloud });
    if (card && said) this.o.board.log(card, 'say', 'owner', said, { images, replyTo });
    const held: Held = { transcript, images, focus, input, at: new Date().toISOString(), before };
    // A reply to a model question goes straight to the session that asked, even for
    // a look-up that would normally need the Coordinator to identify its thread.
    const prior = quoted && this.o.board.sheet.exchange(quoted.talk);
    if (prior?.modelQuestion) {
      if (prior.question) {
        const confirm = this.o.board.t.worker.resumedByOwner;
        this.o.board.sheet.reply(talk, confirm, { lookUp: { question: prior.question, about: prior.about ?? null } });
        this.o.board.followTalk(talk, prior.id);
        this.o.lookUp?.(talk);
        return { confirm, talk };
      }
      const { change, words, note } = modelAnswer(transcript, this.o.board.sheet.takeOffer(prior.id));
      held.continuation = { session: prior.session, model: change?.to, note };
      if (change) {
        held.transcript = [prior.said, words].filter(Boolean).join('\n\n');
        held.images = [...(prior.images ?? []), ...images];
      }
    }
    // what the usage limit held is read first, in the order it was said; while the limit holds, these words wait with it
    const h = (await this.readAfterHeld(talk, held)) ?? this.hold(talk, held);
    return card ? h : { ...h, talk };
  }

  /** `id`, while its card is on the board: the card open when the words were said, if it is still there. */
  private openCard(id?: string | null): string | undefined {
    return id && this.o.board.item(id) ? id : undefined;
  }

  /**
   * Reads the words of exchange `talk` once what the usage limit held is read; nothing while it
   * holds words still, or kept the Coordinator from reading these.
   */
  private async readAfterHeld(talk: number, h: Held): Promise<Heard | undefined> {
    await this.drain();
    return this.held.size ? undefined : this.answer(talk, h);
  }

  /**
   * A reply the owner did not wait for (their words were held, or it takes up a step with no words of
   * theirs, or an agent passed them on): its undo window starts, and it shows as a notice on `card`,
   * or without one under exchange `talk`, with "Undo" where it has actions. One to words said aloud
   * (`aloud`, or their exchange's) goes to the conversation that runs; with none running, what is
   * grave does not happen. Says which it was.
   */
  announce(heard: Heard, card: string | undefined, talk?: number, aloud = talk !== undefined && !!this.o.board.sheet.exchange(talk)?.aloud): 'told' | 'aloud' | 'refused' {
    if (aloud && this.o.aloud?.(heard, card, talk)) return 'aloud';
    if (aloud && heard.token && this.grave(heard.token).length) {
      this.undo(heard.token);
      this.o.board.notify({ text: this.o.board.t.voice.needsYes(heard.confirm), ...(card ? { cardId: card } : { talk }) });
      return 'refused';
    }
    this.show(heard, card, talk);
    return 'told';
  }

  /** Shows `heard` as a notice and starts its undo window, `ms` long. */
  show(heard: Heard, card: string | undefined, talk?: number, ms = this.delayMs) {
    if (heard.token) this.arm(heard.token, ms);
    this.o.board.notify({ text: heard.confirm, ...(card ? { cardId: card } : { talk }), ...(heard.token ? { token: heard.token, undoMs: ms } : {}), ...(heard.wish ? { wish: heard.wish } : {}) });
  }

  /** The actions of the command that waits as `token` that words said aloud need a yes for. */
  grave(token: string): Command[] {
    return this.waiting.get(token)?.commands.filter(grave) ?? [];
  }

  /** Reads the words of exchange `talk` and acts on them; nothing when the usage limit kept the Coordinator from reading them. */
  private async answer(talk: number, held: Held): Promise<Heard | undefined> {
    const { transcript, focus, images, input } = held;
    if (this.stopped) return undefined;
    const card = this.openCard(focus.card);
    const said = input.forwarded ? undefined : transcript;
    const replyTo = card ? this.o.board.quoted(card, input.replyTo)?.id : undefined;
    // the step it looked an answer up for: its reply stands at the end of that answer, not on its own
    const takesUp = card && input.answered ? this.answerLine(card, input.answered.from) : undefined;
    // a reply that only answers (no actions to take back, no answer to look up) waits in the sheet
    // until the owner sees it, as a looked-up answer does: it may come once the sheet is closed; on a
    // card it stands in the conversation, where a confirmation folds away
    const reply = (confirm: string, how: TalkReply = {}) => {
      this.o.board.sheet.reply(talk, confirm, how);
      return card
        ? this.o.board.log(card, 'say', 'coordinator', confirm, {
            ...(how.wish ? { wish: how.wish } : {}),
            ...(how.waits ? { reply: true as const } : {}),
            ...(input.forwarded ? { forwarded: true as const } : {}),
            ...(takesUp !== undefined ? { takesUp } : {}),
          }).id
        : undefined;
    };
    // words of the owner's are read once what they heard confirmed before happened; a step taken up by itself cuts no undo window short
    const before = input.after || input.answered ? undefined : this.runHeard();
    if (before) await before;
    let decision: Decision;
    try {
      decision = await this.interpret(held);
    } catch (e) {
      // the canvas stopped while it read them: they stay held, for the canvas to read once it runs again
      if (this.stopped) return undefined;
      if (e instanceof LimitError) {
        this.heldOutage = !!e.limit.outage;
        const limit = e.limit.outage ? { ...e.limit, resetsAt: outageRetry(this.outages++) } : e.limit;
        this.heldUntil = limitLifts(limit, this.o.limitMargin ?? LIMIT_MARGIN);
        return undefined;
      }
      if (e instanceof ModelStop) {
        const offer = e.offer(this.o.board);
        const confirm = offer.question.text;
        reply(confirm, { waits: true, answers: false });
        this.o.board.sheet.offerModel(talk, offer, e.session);
        return { confirm };
      }
      // the Coordinator's session failed (not logged in, say): the owner hears why, not that they went unheard
      const t = this.o.board.t;
      const confirm = t.voice.couldNotRead(failureReason(messageOf(e), t));
      reply(confirm, { waits: true, answers: false });
      return { confirm };
    }
    this.outages = 0;
    // decided after the canvas stopped: nothing of it happens, the words stay held
    if (this.stopped) return undefined;
    const { confirm, lookUp } = decision;
    // a draft for Obeya's makers: what the owner wants them told, or what they asked and Obeya could not do
    const wish: Wish | undefined = decision.wish ? { said: decision.wish } : decision.cannot && !lookUp ? { said: transcript, answer: confirm } : undefined;
    const drafted = { ...(decision.wish ? { wish: wish! } : {}), ...(wish && !decision.wish ? { cannot: true as const } : {}) };
    // a proposal is reworked by what the owner said of it in their own words, however the Coordinator put them
    const verbatim = !input.forwarded && !input.after && !input.answered && decision.commands.length === 1 && decision.commands[0]!.do === 'revise';
    const commands = decision.commands.map((given): Command => {
      let c: Command = input.aloud ? { ...given, aloud: true } : given;
      // a rule said with a card open has that card as its occasion
      if (c.do === 'remember') return card ? { ...c, card } : c;
      // a new card lands where the owner was on the canvas; a follow-up goes beside the card it follows
      if (focus.place && ((c.do === 'newCard' && !c.from) || c.do === 'newIdea' || c.do === 'reviewPr')) c = { ...c, place: focus.place };
      if (c.do === 'reviewPr') return { ...c, spoken: !input.typed };
      if (c.do === 'errand') {
        const about = c.about ?? card ?? (focus.project && this.o.board.item(focus.project) ? focus.project : undefined);
        return { ...c, ...(about ? { about } : {}), ...(focus.place ? { place: focus.place } : {}) };
      }
      // a card made from spoken words says so; one from typed words, or from a step the Coordinator takes up without new words, does not
      if ((c.do === 'newCard' || c.do === 'newIdea') && !input.typed && !input.after && !input.answered) c = { ...c, spoken: true };
      const told =
        TO_AGENT.includes(c.do) && 'text' in c
          ? { ...c, spoken: !input.typed, ...(verbatim && c.card === card ? { text: `${replyNote(replyTo ? this.o.board.quoted(card!, replyTo) : undefined, 'coordinator')}${transcript}` } : {}) }
          : c;
      return images.length && TAKES_IMAGES.includes(c.do) ? { ...told, images } : told;
    });
    if (lookUp) {
      // nothing to take back: the answer follows once it is looked up
      const about = lookUp.about ?? card ?? (focus.project && this.o.board.item(focus.project) ? focus.project : undefined);
      reply(confirm, { lookUp: { question: lookUp.question, about: about ?? null } });
      if (lookUp.follows) this.o.board.followTalk(talk, lookUp.follows);
      if (lookUp.then) this.o.board.sheet.step(talk, lookUp.then, focus.place);
      this.o.lookUp?.(talk);
      if (said) this.o.onOwnerInput?.(card, 'talk', said, confirm);
      return lookUp.then ? { confirm } : { confirm, looksUp: true };
    }
    // talking about an idea changes nothing that would need taking back: it goes on at once
    const talking = commands.filter((c) => c.do === 'discuss');
    const rest = commands.filter((c) => !talking.includes(c));
    const event = reply(confirm, { wish, waits: !commands.length });
    for (const c of talking) await this.run(c);
    if (!commands.length && said && !decision.wish) this.o.onOwnerInput?.(card, 'talk', said, confirm);
    if (!rest.length) return { confirm, ...drafted, ...(decision.canvas && !commands.length ? { canvas: decision.canvas } : {}) };
    const token = crypto.randomUUID();
    // the words reach the learner as the agent's note when an agent passed them on
    const learn = said && !commands.some((c) => LEARNED.includes(c.do)) ? { said } : {};
    this.waiting.set(token, { commands: rest, ...learn, talk, confirm, ...(card ? { card } : {}), ...(event !== undefined ? { event } : {}) });
    return { confirm, token, ...drafted, ...(input.forwarded ? { forwarded: true as const } : {}) };
  }

  /**
   * The usage limit keeps the Coordinator from reading the words of exchange `talk`: they wait, with
   * those it holds already, and are read by themselves once it lifts. Meanwhile the sheet says so
   * under them, and the open card's conversation once.
   */
  private hold(talk: number, h: Held): Heard {
    const t = this.o.board.t;
    // the canvas stopped while it read them: words held before stay held, others are cut off as by a restart
    if (this.stopped && !this.held.has(talk)) return { confirm: t.voice.interrupted };
    const confirm = this.heldOutage ? t.voice.heldOutage(t.when(this.heldUntil)) : t.voice.held(t.when(this.heldUntil));
    const card = this.openCard(h.focus.card);
    if (!this.held.has(talk) && card) this.o.board.log(card, 'say', 'coordinator', confirm, { reply: true, ...(h.input.forwarded ? { forwarded: true as const } : {}) });
    this.held.set(talk, h);
    const until = new Date(this.heldUntil).toISOString();
    for (const [id, { focus, input, continuation, transcript, images }] of this.held) this.o.board.sheet.hold(id, { until, ...(this.heldOutage ? { outage: true as const } : {}), reading: { focus, input, ...(continuation ? { continuation, transcript, images } : {}) } });
    this.waitForLimit();
    return { confirm };
  }

  /** The Coordinator's harness is at its limit and a fallback is to be had now (the owner just set one): what the limit holds is read at once. */
  fallbackReady() {
    if (this.held.size && !this.stopped && this.o.fallsBack?.()) void this.drain();
  }

  /**
   * The limit of `harness` (on `host`, else here) lifted before its time (an agent works there again):
   * what the limit holds is read now, where it waits for that harness, the Coordinator's.
   */
  limitLifted(harness: Harness, host: string | null) {
    if (harness !== (this.o.agentSetting?.().harness ?? 'claude') || host !== hostName(this.o.cwd)) return;
    if (this.held.size && !this.stopped) void this.drain();
  }

  private waitForLimit() {
    clearTimeout(this.heldTimer);
    if (this.stopped) return;
    this.heldTimer = atTime(this.heldUntil, () => void this.drain());
  }

  /**
   * Reads what the usage limit held, in order, until it holds again; each reply reaches the owner as
   * a notice, with "Undo" where it has actions. One drain at a time.
   */
  private drain(): Promise<void> {
    if (!this.held.size) return Promise.resolve();
    return (this.draining ??= (async () => {
      clearTimeout(this.heldTimer);
      for (const [talk, h] of [...this.held]) {
        if (this.stopped) return;
        // read now: "is reading …" under the words
        this.o.board.sheet.hold(talk, null);
        const heard = await this.answer(talk, { ...h, input: { ...h.input, heldSince: h.at, ...(this.heldOutage ? { heldByOutage: true as const } : {}) } });
        if (!heard) {
          this.hold(talk, h);
          return;
        }
        this.held.delete(talk);
        this.announce(heard, this.openCard(h.focus.card), talk);
      }
    })().finally(() => (this.draining = undefined)));
  }

  /**
   * A request the agent of `card` passes on from the owner's words to it (`to_obeya`): read like a
   * command, with the card in focus and the owner's own words beside the agent's, as they were said or typed.
   */
  forward(card: string, request: string, said?: { text: string; spoken: boolean; task?: boolean; aloud?: boolean }): Promise<Heard> {
    // a project's agent passes on what was written in its sheet: Obeya reads it with the project open
    const focus = this.o.board.item(card)?.kind === 'project' ? { project: card } : { card };
    return this.hear(said?.text ?? request, focus, [], { typed: !said?.spoken, forwarded: request, ...(said?.task ? { task: true } : {}), ...(said?.aloud ? { aloud: true } : {}) });
  }

  /** How long a command waits for undo once armed. */
  get delayMs(): number {
    return this.o.delayMs ?? 5000;
  }

  /** Starts the undo window: the owner has the confirmation now. */
  arm(token: string, ms = this.delayMs) {
    const w = this.waiting.get(token);
    if (!w || w.timer) return;
    this.runAt(token, w, Date.now() + ms);
  }

  /** The undo window of `token`, where it has begun, ends in `ms` from now: the owner is saying something, or is done with it. Returns what was left of it. */
  postpone(token: string, ms: number): number | undefined {
    const w = this.waiting.get(token);
    if (!w?.timer || w.running) return undefined;
    clearTimeout(w.timer);
    const left = Math.max(0, w.due! - Date.now());
    this.runAt(token, w, Date.now() + ms);
    return left;
  }

  /** Runs the commands at `due`, also where Obeya restarts before. */
  private runAt(token: string, w: Waiting, due: number) {
    const { commands, said, talk, confirm, card, event } = w;
    this.o.board.sheet.holdCommand(token, due, { commands, ...(said ? { said } : {}), talk, confirm, ...(card ? { card } : {}), ...(event !== undefined ? { event } : {}) } satisfies Waiting);
    this.schedule(token, w, due);
  }

  /**
   * After a restart: the commands the stopped server held in their undo window run once it is
   * over, at once when it is over already. The owner had their confirmation.
   */
  resume() {
    for (const { token, due, body } of this.o.board.sheet.heldCommands()) {
      const w = body as Waiting;
      this.waiting.set(token, w);
      this.schedule(token, w, due);
    }
    // and the words the usage limit held are read once it lifts
    for (const x of this.o.board.sheet.held()) {
      const reading = x.held.reading as Pick<Held, 'focus' | 'input'> & Partial<Held>;
      this.held.set(x.id, { transcript: x.said, images: x.images ?? [], ...reading, at: x.at });
      this.heldUntil = Math.max(this.heldUntil, Date.parse(x.held.until));
      this.heldOutage = !!x.held.outage;
    }
    if (this.held.size) this.waitForLimit();
    // and the steps whose answer came in before the stop, but were not decided yet
    for (const x of this.o.board.sheet.answeredSteps()) this.answerIn(x.id);
  }

  private schedule(token: string, w: Pending, due: number) {
    // kept in the database: the canvas runs them once it runs again, as after a restart
    if (this.stopped) return;
    w.due = due;
    w.timer = setTimeout(() => void this.runWaiting(token, w), Math.max(0, due - Date.now()));
  }

  /**
   * Runs what the owner heard confirmed and has not taken back (`arm`), also where its undo window
   * runs still: their next words are read with what it does done, its new cards on the canvas. The
   * Coordinator would otherwise read a canvas without the cards it just said it creates.
   */
  private runHeard(): Promise<unknown> | undefined {
    // a stopped canvas runs them once it runs again (`resume`)
    const heard = this.stopped ? [] : [...this.waiting].filter(([, w]) => w.timer || w.running);
    // with none, the words are read without a pause
    return heard.length ? Promise.all(heard.map(([token, w]) => this.runWaiting(token, w))) : undefined;
  }

  /** Runs the commands that wait as `token`, once: settles when they ran. */
  private runWaiting(token: string, w: Pending): Promise<void> {
    clearTimeout(w.timer);
    return (w.running ??= (async () => {
      // a restart while they run cuts them off rather than running them twice
      this.o.board.sheet.dropCommand(token);
      // what the owner takes back is not learned from either
      if (w.said) this.o.onOwnerInput?.(w.card, 'command', w.said, w.confirm);
      // in the order the owner said them; one that fails does not hold up the others
      const made = new Map<string, string>();
      const created: TalkCard[] = [];
      const seen = new Set<string>();
      for (const command of w.commands) {
        // one before deleted the canvas (configure): nothing of it is left to run the rest on
        if (this.stopped) break;
        let added = false;
        for (const c of await this.run(command, w.talk, made)) {
          if (command.do === 'newCard' && !made.has(command.title)) made.set(command.title, c.id);
          if (!seen.has(c.id)) {
            seen.add(c.id);
            created.push(c);
            added = true;
          }
        }
        // save after each action succeeds so an interruption on a later action never loses earlier links
        if (added) {
          this.o.board.sheet.created(w.talk, created);
          if (w.card && w.event !== undefined) this.o.board.eventCreated(w.card, w.event, created);
        }
      }
      this.waiting.delete(token);
    })());
  }

  /**
   * Its canvas stopped (Obeya ends, or the canvas left the configuration): what the usage limit holds
   * is no longer read once it lifts, and the commands in their undo window do not run. Both stay in
   * the database, as a restart leaves them: a canvas that runs again reads and runs them then
   * (`resume`). A command already running finishes; the Coordinator's session ends.
   */
  shutdown() {
    this.stopped = true;
    clearTimeout(this.heldTimer);
    for (const w of this.waiting.values()) if (!w.running) clearTimeout(w.timer);
    const s = this.session;
    this.session = null;
    if (s && !s.ended) {
      s.ended = true;
      s.agent.close();
    }
  }

  /** Whether commands the owner has the confirmation of wait for "Undo" or run: a restart waits for them. */
  holding(): boolean {
    return [...this.waiting.values()].some((w) => w.timer);
  }

  /** The cards as the Coordinator reads them, a line each, with the handover summaries of those that wait: what the conversation mode's answerer knows. */
  digest(): string[] {
    const { items, groups: groupList } = this.o.board.snapshot();
    const numbers = new Map(items.map((i) => [i.id, i.number]));
    const tag = (id: string) => {
      const n = numbers.get(id);
      return n ? cardTag(n) : this.o.board.tagOf(id);
    };
    const line: LineContext = { items, groups: new Map(groupList.map((g) => [g.id, g.name])), tag, repos: this.o.board.canvas.repos };
    const listed = items.filter(inFull);
    return [
      ...listed.map((i) => {
        const summary = i.state === 'waiting' ? this.o.board.summary(i.id)?.trim() : undefined;
        return `${cardLine(i, line)}${summary ? ` — its handover: ${clip(oneLine(summary), 700)}` : ''}`;
      }),
      ...finishedLines(items, line, listed),
    ];
  }

  /** The commands that still wait for "Undo", for a page that opens (a reload) to offer it again. */
  undoable(): Notice[] {
    const now = Date.now();
    return [...this.waiting.entries()]
      .filter(([, w]) => w.due && !w.running && w.due - now > UNDO_SHOWN_MS)
      .map(([token, w]) => ({ text: w.confirm, token, undoMs: w.due! - now, ...(w.card ? { cardId: w.card } : {}) }));
  }

  /**
   * Runs one command; what it throws is logged on its card. Returns any cards it created, for a
   * wait in the same command (`made`, by title) and for the reply to link to them; `talk` is the
   * exchange the command came from.
   */
  private async run(command: Command, talk?: number, made = new Map<string, string>()): Promise<TalkCard[]> {
    try {
      if (command.do === 'waitFor') {
        this.waitFor(command, talk, made);
        return [];
      }
      if (command.do === 'stopWaiting') {
        this.stopWaiting(command.card);
        return [];
      }
      if (command.do === 'errand') {
        this.sendOut(command, talk);
        return [];
      }
      const r = await this.o.execute(command);
      const ids = typeof r === 'string' ? [r] : Array.isArray(r) ? r.filter((x): x is string => typeof x === 'string') : [];
      if (!ids.length) return [];
      const otherCanvas = (command.do === 'newCard' || command.do === 'newIdea') && command.canvas && command.canvas !== this.o.board.canvas.id ? command.canvas : undefined;
      const fallback = 'title' in command ? command.title : '';
      return ids.flatMap((id): TalkCard[] => {
        if (otherCanvas) return fallback ? [{ id, title: fallback, canvas: otherCanvas }] : [];
        const title = this.o.board.item(id)?.title ?? fallback;
        return title ? [{ id, title }] : [];
      });
    } catch (e) {
      const card = 'card' in command ? command.card : undefined;
      if (card) this.o.board.log(card, 'error', 'obeya', messageOf(e), { code: e instanceof BadRequest ? e.code : undefined });
      else console.error('voice command:', e);
      return [];
    }
  }

  /** Takes a waiting command back; false when it already ran. */
  undo(token: string): boolean {
    const w = this.waiting.get(token);
    if (!w || w.running) return false;
    clearTimeout(w.timer);
    this.waiting.delete(token);
    this.o.board.sheet.dropCommand(token);
    this.o.board.sheet.undo(w.talk);
    if (w.card && this.o.board.item(w.card)) this.o.board.log(w.card, 'state', 'owner', this.o.board.t.voice.undone);
    this.news.push(`The owner took back what you confirmed with “${w.confirm}”; it did not happen.`);
    return true;
  }

  /** Something the Coordinator hears with the owner's next command: an answer it looked up. */
  tell(text: string) {
    this.news.push(text);
  }

  /** The cards the Coordinator waits on, each with the exchange whose reply said so. */
  private waits(): { talk: Talk; wait: TalkWaitRow }[] {
    return this.o.board.sheet.waiting().flatMap(({ waiting, ...talk }) => waiting.map((wait) => ({ talk, wait })));
  }

  /** The steps the Coordinator waits to take once the card gets somewhere. */
  waitsOn(card: string): TalkWaitRow[] {
    return this.waits().flatMap(({ wait }) => (wait.card === card ? [wait] : []));
  }

  /** Waits after the exchange `talk` until the card gets there (`waitFor`); a new card of the same command by the id it got. */
  private waitFor(c: Extract<Command, { do: 'waitFor' }>, talk: number | undefined, made: Map<string, string>) {
    const id = c.card ?? (c.newCard !== undefined ? made.get(c.newCard) : undefined);
    const card = id ? this.o.board.item(id) : undefined;
    if (talk === undefined || !card) throw new Error(`the card to wait on is not there: ${c.then}`);
    const before = this.o.board.sheet.waiting().find((x) => x.id === talk)?.waiting ?? [];
    // several steps on one card each stand
    this.o.board.sheet.wait(talk, [...before, { card: card.id, title: card.title, state: c.state, then: c.then }]);
  }

  /** Has the agent that looks things up do the errand of exchange `talk`, whose answer says how it ended. */
  private sendOut(c: Extract<Command, { do: 'errand' }>, talk: number | undefined) {
    if (talk === undefined) throw new Error(`no conversation for the errand: ${c.title}`);
    const { sheet } = this.o.board;
    sheet.errand(talk, { task: c.text, ...(c.repo ? { repo: c.repo } : {}) }, c.title, c.about ?? null);
    if (c.follows) this.o.board.followTalk(talk, c.follows);
    if (c.then) sheet.step(talk, c.then, c.place);
    this.o.lookUp?.(talk);
  }

  /** It no longer waits on the card, after whichever exchange it said so. */
  private stopWaiting(card: string) {
    for (const x of this.o.board.sheet.waiting()) if (x.waiting.some((w) => w.card === card)) this.o.board.sheet.wait(x.id, x.waiting.filter((w) => w.card !== card));
  }

  /** The owner no longer wants the step the Coordinator waits on the card for, after exchange `talk` ("Stop waiting"); false when it no longer waits. */
  unwait(talk: number, card: string): boolean {
    const x = this.o.board.sheet.waiting().find((t) => t.id === talk);
    const dropped = x?.waiting.filter((y) => y.card === card) ?? [];
    if (!x || !dropped.length) return false;
    this.o.board.sheet.wait(talk, x.waiting.filter((y) => y.card !== card));
    this.news.push(`The owner told you to stop waiting on “${dropped[0]!.title}”: you do not take the step you would have taken then (${dropped.map((w) => w.then).join('; ')}).`);
    return true;
  }

  /** The waits being taken up, by exchange, card and step. */
  private following = new Set<string>();

  /**
   * Takes up the steps the Coordinator said it would take once a card gets somewhere, for the cards
   * among `items` that got there or no longer can. Called on every change of the board.
   */
  due(items: Item[]) {
    for (const { talk, wait } of this.waits()) {
      const key = JSON.stringify([talk.id, wait.card, wait.then]);
      const met = this.following.has(key) ? null : awaited(items.find((i) => i.id === wait.card), wait.state);
      if (!met) continue;
      this.following.add(key);
      void this.follow(talk, wait, met)
        .catch((e) => console.error('taking up a wait:', e))
        .finally(() => this.following.delete(key));
    }
  }

  /**
   * A card the Coordinator waited on got there, or no longer can: a new exchange, with no words of
   * the owner's, takes the step up where the waiting one was (the sheet, or the card open then). The
   * wait stands until the step is decided (or held by the usage limit, which keeps it), so a restart
   * meanwhile takes it up again, and the owner can still drop it: then what was decided is taken
   * back. Its reply reaches the owner as a notice, with "Undo" where it has actions.
   */
  private async follow(x: Talk, w: TalkWaitRow, met: Awaited) {
    const card = this.openCard(x.cardId);
    // a card that got done also counts for a wait until it needs the owner: it is done, not waiting
    const reached = met === 'reached' && finished(this.o.board.item(w.card)?.state ?? 'planned') ? 'done' : w.state;
    const after: TalkAfter = { title: w.title, state: reached, met, from: x.id };
    /** Takes the wait off its exchange; false when the owner dropped it meanwhile. */
    const consume = () => {
      const now = this.o.board.sheet.waiting().find((t) => t.id === x.id)?.waiting ?? [];
      const n = now.findIndex((y) => y.card === w.card && y.then === w.then);
      if (n >= 0) this.o.board.sheet.wait(x.id, now.filter((_, i) => i !== n));
      return n >= 0;
    };
    const talk = this.o.board.sheet.add('', '', { card, after });
    const h: Held = {
      transcript: '',
      images: [],
      focus: card ? { card } : {},
      input: { after: { ...after, card: w.card, then: w.then, said: x.said, promised: x.reply ?? '', at: x.at } },
      at: new Date().toISOString(),
    };
    const heard = await this.readAfterHeld(talk, h);
    if (!consume()) {
      // dropped while it was read: what it decided does not happen
      if (heard?.token) this.undo(heard.token);
      else if (!heard) {
        this.o.board.sheet.reply(talk, this.o.board.t.voice.undone);
        this.o.board.sheet.undo(talk);
      }
      return;
    }
    if (!heard) return void this.hold(talk, h);
    this.announce(heard, card, talk);
  }

  /** Looked-up answers whose step is being taken up, by exchange. */
  private takingUp = new Set<number>();

  /**
   * The answer of exchange `id` is in. When the Coordinator looked it up for an action (`LookUp.then`),
   * a new exchange, with no words of the owner's, takes that step up where the asking one was (the
   * sheet, or the card open then). The step stands until it is decided (or held by the usage limit,
   * which keeps it), so a restart meanwhile takes it up again. Its reply reaches the owner as a
   * notice, with "Undo" where it has actions. Returns whether a step was taken up.
   */
  answerIn(id: number): boolean {
    const x = this.o.board.sheet.exchange(id);
    if (!x?.then || x.answer === undefined || x.question === undefined || this.takingUp.has(id)) return false;
    this.takingUp.add(id);
    void this.takeUp({ ...x, then: x.then, answer: x.answer, question: x.question })
      .catch((e) => console.error('taking up a looked-up step:', e))
      .finally(() => this.takingUp.delete(id));
    return true;
  }

  private async takeUp(x: Talk & { then: string; answer: string; question: string; thenPlace?: Place }) {
    const card = this.openCard(x.cardId);
    const talk = this.o.board.sheet.add('', '', { card, images: x.images, answered: x.id, aloud: !!x.aloud });
    const h: Held = {
      transcript: '',
      // the screenshots of the owner's words go with the cards the step creates
      images: x.images ?? [],
      // the cards it creates land where the owner was when they asked for them, not where they look now
      focus: { ...(card ? { card } : {}), ...(x.thenPlace ? { place: x.thenPlace } : {}) },
      input: { answered: { from: x.id, question: x.question, answer: x.answer, then: x.then, ...(x.errand ? { errand: ended(x) } : {}), said: x.said, promised: x.reply ?? '', at: x.at } },
      at: new Date().toISOString(),
    };
    const heard = await this.readAfterHeld(talk, h);
    this.o.board.sheet.step(x.id, null);
    if (!heard) return void this.hold(talk, h);
    this.announce(heard, card, talk);
  }

  /** The line of the card's log that holds the answer exchange `id` looked up, if it is there. */
  private answerLine(card: string, id: number): number | undefined {
    const thread = this.o.board.sheet.exchange(id)?.thread ?? id;
    return this.o.board.events(card).findLast((e) => e.answer && !e.answer.live && e.answer.thread === thread)?.id;
  }

  /** Words Whisper should expect: Obeya's own, and the titles on the canvas. */
  vocabulary(): string {
    const titles = this.o.board
      .snapshot()
      .items.filter((i) => !finished(i.state))
      .map((i) => i.title.replace(/[`*_]/g, ''));
    return [this.o.board.t.vocabulary, ...titles].join(' ').slice(0, 900);
  }

  /** Starts the Coordinator's session ahead, so a command does not wait for its start-up. Called when the owner starts speaking. */
  warm() {
    void this.knowHarnesses();
    if (!this.stopped && !this.live()) this.session = this.open();
  }

  private choice = () => JSON.stringify(this.o.agentSetting?.() ?? {});

  private languages = () => `${this.o.board.language()}/${this.o.board.conversation()}`;

  /** The session that reads the next command, if it is still up, speaks the owner's languages and runs as they chose. */
  private live(): Session | null {
    const s = this.session;
    if (s && !s.ended && !s.reading && (s.languages !== this.languages() || s.choice !== this.choice())) {
      s.ended = true;
      s.agent.close();
      this.session = null;
    }
    return this.session && !this.session.ended ? this.session : null;
  }

  /** A session whose tools act on whatever command it is reading. */
  private open(continuation?: Continuation): Session {
    // the examples in the owner's conversation language, the names of Obeya's own cards in the interface's
    const language = this.o.board.conversation();
    const ui = this.o.board.language();
    const t = MESSAGES[ui];
    const say = CONFIRM[language];
    const s: Session = { agent: null as unknown as AgentSession, ended: false, languages: this.languages(), choice: this.choice(), read: 0, rules: [] };
    const finish = (commands: Command[], confirm: string, lookUp?: LookUp, more?: More) => (s.reading ? s.reading.finish(commands, confirm, lookUp, more) : 'No command to read.');
    const repos = this.o.board.canvas.repos;
    const config = this.o.config;
    s.agent = this.o.runtime.start({
      cwd: this.o.cwd,
      readOnly: true,
      resume: continuation?.session,
      agent: continuation?.model ? { harness: 'claude', model: continuation.model } : undefined,
      role: 'coordinator',
      system: system(language, ui),
      tools: [
        {
          name: 'act',
          description: [
            'Do what the owner asked: one or more actions, in the order the owner said them. They run together after a short undo window, with one confirmation for all.',
            'Actions (card: the number of the card, K42; new_card and new_idea take none, except a follow-up):',
            `- new_card: a new card. title short and precise, body what the owner asked for in their words, start false only when the owner says it should wait („nur notieren“, „für später“, „noch nicht starten“), else true: work on it begins right away, as with a click on "Start agent" (checked for conflicts with work in progress, queued if need be); until when the owner names a time for the work („Anfang Dezember“, „erst am Montag“, „in zwei Wochen“): it is planned now and starts by itself then, as with snooze on a planned card (the local time as for snooze, 08:00 on a day without an hour, the first of a month for its beginning)${repos.length > 1 ? ', repo the repository it belongs to (an id from the list)' : ''}; canvas: where the owner wants it on another canvas of this Obeya („leg auf Super 59 eine Aufgabe an“), that canvas's name from the list, and it goes into that canvas's first repository. A follow-up of a card (for one of its findings, or something from its summary): card the number of that card, and body the finding or passage in full, then what the owner added. branch: where the owner wants the work done on a branch of theirs that exists already („arbeite auf feature/x weiter“, „mach auf dem Branch login-fix weiter“), its name as git has it; the card then works on that branch instead of a new one, and its work goes onto that branch's pull request where it has one. Where the owner names a pull request rather than a branch („übernimm PR #82“, its link), review_pr takes it, finding its branch. path, own_canvas and clone_from: where the work is to happen in a repository that does not exist here yet, as for build on an idea; the card is made and started there in one step (Obeya creates or clones the repository, its canvas, and moves the card there), so its agent finds the project in place instead of setting it up itself („forke home-assistant/frontend nach ~/dev/frontend und behebe dort …“: path ~/dev/frontend, clone_from home-assistant/frontend). group: where the owner names a group for the new card, in this message or earlier in the conversation („leg in der Gruppe Routines eine Karte an“, then what it is to do): its name, one the canvas has (see the list) or a new one, which is then created; the card goes into it and beside its cards.`,
            "- start: start work on a planned card; path, own_canvas and clone_from as for build on an idea, where the owner wants a planned task of theirs nobody has worked on yet started in a repository that does not exist yet. On a queued card (waiting behind cards in progress or queued ahead of it) it starts it now, despite the likely merge conflict; on a card Obeya is still checking for conflicts, it starts it now without waiting for the check. On a project: all its planned workstreams go to Obeya together, which decides their order and which of them wait (for a dependency or a likely conflict); use it when the owner wants a project's workstreams started (\"starte das Projekt\", \"alle Workstreams\") rather than starting them one by one.",
            `- machine, model, effort: what the agent runs on, where the owner says so („auf der gpu-box“, „mit Fable“, „lass das Codex machen“, „mit hohem Effort“), on every action that creates a card or starts an agent (new_card, new_idea, review_pr, start, accept, build, split_off, plan_doc, prototype; on start of a project for each workstream it starts); left out, nothing is chosen. machine: a machine of the card's repository by its name in the list, where a card then waits until it has room; "any" takes a choice back (the first machine with room). model: a model by its id or name in the list, or a harness alone (Codex); "settings" takes a choice back. effort: low, medium, high, xhigh or max. run_on: changes any of them on a card that has not started (planned, waiting in the queue, a proposal, an idea) without starting it („die soll auf der gpu-box laufen“). An agent that has begun stays on what it began on. confirm names the machine and the model, e.g. ${say.runOn}`,
            '- dequeue: take a card out of the queue (waiting behind other cards, for a free workspace, or still being checked by Obeya); it goes back to planned and does not start until started again („nimm … aus der Warteschlange“, „lass … doch noch nicht starten“).',
            "- note: text to the agent working on a card (working, in PR, waiting, or live or done while its agent finishes after the landing), or for the agent that will take on a planned card (in the queue or not, stopped too), which gets it with the task once it starts; it doesn't stop it. Whatever the owner says to the agent: an instruction, a remark on its work, a question to it; never a question the owner asks you about the canvas.",
            "- answer: text as the answer to the card's open question: the agent's, or the one in its demo report (the demo then still waits for approval). A bare „ja“ or „nein“ to a card with an open question is an answer, not an approval.",
            '- feedback: text as feedback on work waiting for review (demo or summary), a question about that work included; its agent takes it in while the work still waits for approval, and hands over anew when it changes something.',
            '- approve: approve work waiting for review; it lands the way its repository sets (on main, or as a pull request), also where the words of the owner release it („deploy it“, „ship it“, „raus damit“, „freigeben“). direct: true where the words ask to bypass the pull request itself („ohne PR“, „direkt auf main“, „am PR vorbei“). accept: take a proposed card and start it (a proposed idea: its discussion opens; the open questions on it go along); idea: true when the owner wants a proposed task discussed as an idea first rather than built („als Idee“, „erst besprechen“). dismiss: discard a proposed card, or one its agent withdrew or replaced since (the list says so; it goes, its worker stopped). keep: keep such a withdrawn or replaced card as it is. revise: text what the owner wants changed in a proposed card, or their thoughts on it (added, dropped, decided, put differently); an agent rewrites its text and questions by it in a minute or so, and accepting it waits for that (by a click once it is there).',
            '- pause: pause the agent on a card at once, only while it is working on something (the card list says so): a worker at work, or in any other state while the list says its agent is working on something; an idea\'s agent working on its reply; a Question card\'s agent reading. Nothing of it runs, its session stays, and it goes on where it stopped with resume, or with what the owner says to it, which it goes on with („halt mal an“, „pausier …“, „warte mal kurz“). resume: let a paused agent go on („mach weiter“, „lass ihn weitermachen“). stop: end the agent on a card for good, which plans the card again („stopp“, „brich ab“); a card whose work is on main already and that is only in its pull request in another repository is live then instead.',
            "- wait_for: a step you take later, once a card gets somewhere (start a card once another has landed; pass the owner's words on once a card waits for them). on: the card to wait on, its number, or the title of a new_card in this same act (in „starte Login, sobald Export fertig ist“: Export); it takes no card, since the card the step acts on (Login there) is named in text. state: done (the default: its work is on main, or it was closed without a change) or waits_for_owner (it asks the owner or hands its work over). text: the step, standing on its own, with what the owner asked for (names, paths, values) and cards by their titles. Obeya wakes you once that card gets there, or no longer can (stopped, removed), and you take the step then; confirm says that you will. Nothing else wakes you for a later step. A new card you wait on gets in its body only its agent's part, without your step: its agent would try that step itself, and Obeya would refuse it. stop_waiting: you no longer wait on the card (on), when the owner no longer wants that step.",
            '- snooze: set a card aside until a point in time („stell das bis morgen früh zurück“, „erinner mich Montag daran“, „das später“), on a card at work (its agent stops until then, as on a pause, and goes on at the time), one waiting for the owner (it leaves their list until then; nothing goes to its agent), or a planned one not yet with Obeya (it starts at the time instead of now: „erst am Montag starten“); on a snoozed card it changes the time. until: the local time as YYYY-MM-DDTHH:MM, from Now above („heute Abend“ 18:00, „morgen früh“ 08:00, „Montag“ 08:00 next Monday); on a review card the owner reviewed, until the author of the pull request responds („bis er sich meldet“, „wir warten auf seine Antwort“): until "contributor", and it comes back once they write on the pull request or push. wake: a snoozed card now („hol … zurück“, „weck … auf“); a planned one starts then, as start does.',
            `- review_pr: whenever the owner gives Obeya a pull request to take up, by its number or link: to be reviewed („Review PR #5“, „schau dir den PR an“), or to go on with („übernimm PR #82 und mach eine Demo“). Obeya looks at whose it is: one someone outside opened becomes a review card; one of the owner's own, from a branch of this repository, becomes a task on that branch, whose work goes onto that pull request. One review_pr for each pull request („Reviews für 5, 6 und 7“: three; a list you looked up: one for each in it). pr: its number or URL (it takes no card number); text: what the owner asks for with it in their words („schau besonders auf Security“, „die Demo nur auf dem Handy“, „mach eine Demo“), else empty${repos.length > 1 ? ', repo the repository whose pull request it is (an id from the list)' : ''}. A review card's agent reviews the code, records a demo before and after, runs the checks and records its findings one by one on the card, where the owner decides on each and merges the PR; a task from new_card has none of that and works on a new branch, apart from the pull request. A PR that has a review card already opens that one, and the text goes to its agent. confirm e.g. ${say.reviewPr}`,
            `- new_idea: a new idea to think through with an exploration agent before anything is planned ("Ich will über … nachdenken", "Idee: …"). title short and precise, body what the owner said about it, in their words${repos.length > 1 ? ', repo as for new_card' : ''}; canvas and group as for new_card.`,
            `- remember (no card): a rule the owner wants kept for all future work („Merk dir: …“, „ab jetzt immer …“). text: the rule, short and general, in the owner's language; replaces: the number of a rule of the owner it changes or contradicts, also when it moves that rule into a CLAUDE.md. It goes to one of two places. The owner's rules, for how the agents work with the owner through Obeya whatever the repository (what to ask and what to decide alone, how to report, hand over and demo): leave repos out; it applies at once. A repository's CLAUDE.md, for anything about a repository (its conventions, product, tools, how its code is written, tested and landed, its UI and wording, taste in code even when it holds in every repository): repos the ids of the repositories it concerns (usually the open card's; every one when it holds in all of them); it goes into the repository's card ${t.quote(t.claudeMd.title)}, whose worker writes it into the CLAUDE.md. confirm says where it goes (${say.remember}).`,
            `- work_retro (no card): the work retrospective of a repository, now („Mach eine Arbeitsrückschau für den Shop“): it reads the friction noted on the workers' runs of its finished cards since the last one and proposes cards (a script, a skill), CLAUDE.md lines or values for the repository's settings (checks, setup, soft paths, how to run the app for a demo) for what recurs on several cards; they come as proposals for the owner, and the owner hears when it is done. It also runs by itself: in a new repository after its first finished card, then after 2 more and 4 more, then every 10, and at once when notes of two cards name the same setting. repo: the repository's id (the one the owner names, else the open card's, else the first). confirm e.g. ${say.retro}`,
            "- outside_skill (no card): install the skill with which agents outside Obeya (Claude Code, Codex, Gemini or OpenCode in a terminal or an editor, in any folder) propose cards on the canvas, into the skill folders of those harnesses on this machine, or bring it up to date there („installier den Skill für Agenten außerhalb von Obeya“, “let my Claude Code make cards”). The settings show it under Agents outside Obeya.",
            "- On a card in state idea: discuss (text: what the owner says in its discussion: a thought, a question, an answer to the idea's agent; it goes on at once, without undo), build (its brief becomes the task and a worker starts on it at once; while its agent works on a reply, or starts on one with a discuss in the same command, once that reply is there, unless the reply asks questions; it ends the discussion, and the idea's prototypes, planned and running, are thrown away; path: where the owner wants it built in a repository that does not exist yet („bau das in einem neuen Repo unter ~/dev/super59“), its folder, absolute or from ~: Obeya creates the folder and a local git repository (no remote), a canvas of its own named after it, moves the idea there with its brief, conversation and decisions, and builds it there, after a few seconds in which the owner can take it back on the card; own_canvas: false where the owner wants the new repository on this canvas instead; clone_from with path: where the work is on an existing project the owner does not have here yet („forke home-assistant/frontend nach ~/dev/frontend und …“), that project (owner/name on GitHub, a git URL or a folder): the new repository starts as a clone of it instead of empty, and a GitHub repository the owner cannot push to is forked into their GitHub account first, the original kept as the remote upstream, so the card's change stands alone on the project's history and may also go to the original as a pull request; the list says where the idea's agent or the owner chose a new repository already, and build without path builds it there), split_off (only where the list says its agent marked a part as settled: that part becomes a task of its own beside the idea, which a worker starts on at once, and the idea stays open with its discussion and its prototypes for what is still open), plan_doc (a big idea becomes a project: an agent starts at once on its plan doc, and the project then takes the idea's place; the workstream the doc builds on one of the idea's prototypes gets that prototype's branch, and the other prototypes are thrown away), prototype (a worker builds a throwaway prototype shown as a demo on it, beside any others; text: what it should show, its approach first in a few words; empty: one prototype for each variant its agent planned that has none running yet, all at once, or without planned variants one of the idea as it stands), park (for later), drop (it stays on the canvas with its brief). Planning an idea, or splitting a task off it, waits for its agent's reply while it works on one, or starts on one in the same command: then pass what the owner said with discuss, and say that it goes by a click once the reply is there.",
            "- plan_doc also on a planned task of the owner's that nobody has worked on yet (not with Obeya, no branch): an agent starts at once on a plan doc with workstreams from the task, and the project then takes the task's place („plane das als Projekt“).",
            `- group: put cards into a group, shown on the canvas as a coloured territory behind them. cards: their numbers; text: the group's name (group is only for rename_group), one the canvas has (see the list) or a new one, which is then created. A card is in one group at most, so this takes it out of its group. A workstream stands for its project: the whole project goes into the group. ungroup: take cards (cards) out of their group. rename_group: group the group's current name, text its new name. A group no card belongs to any more goes. confirm e.g. ${say.group}`,
            `- merge: planned tasks that are one task (dictated twice, say, or follow-ups that belong together) become one. cards: their numbers, the one that stays first (it keeps its place and group); title: a new title for the merged task, short and precise, that covers what all of them are about. Their texts go into it unchanged, each under its title, and the others go. delete: a planned task the owner no longer wants (card). Both only on planned tasks nobody has worked on yet (no branch; queued only while waiting behind other cards, and for delete also while Obeya still checks it), merge only within one repository; a merged task waits for what any of them waited for; a proposal is dismissed instead, an idea dropped. confirm e.g. ${say.merge}`,
            "- archive: take cards off the canvas into its archive, where the owner finds them and can bring them back („archiviere die fertigen Karten“, „räum die erledigten weg“). cards: their numbers. It takes finished cards (live, done) whose agent is done, a project whose work is done (with its workstreams), a parked or dropped idea without a prototype on the canvas, and a stopped task whose workspace holds no work; not a card marked to check by hand, nor a workstream on its own. For all finished cards, name every one in the list of finished cards that the archive takes.",
            '- On a prototype (a card marked prototype of an idea): build (the idea is built on this prototype\'s branch; its other prototypes are thrown away; not once the idea becomes a project: then the workstream its plan doc builds on the prototype gets its branch once the project stands, and the other prototypes are thrown away), drop (the prototype is thrown away into the archive). approve on a prototype also throws it away.',
            `- errand (no card needed): something small that an agent of yours does at once, without a card, a demo or an approval („push“, „schließ das Issue 12“, „leg den Ordner ~/Belege/2027 an“); your instructions say what is one. „push“ alone is the commits on the main branch that its remote does not have, of the repository the talk is about, else the first. A new repository with nothing to work on in it yet, and a canvas for it, is one too: the errand makes the repository (in the folder that holds the owner's others, where they name none), then: the canvas. title: what is done, in two to five words (it heads the task where the errand turns out larger). text: what to do, in full and standing on its own: what this conversation says „das“ is, names, numbers, branches, paths; reading or checking it needs belongs to it, without a look_up before. card: the card it is about, where there is one${repos.length > 1 ? ', repo: the repository it is about (an id from the list)' : ''}. follows: the tag (A12) of the looked-up answer the words follow up on („schließ die beiden“ after an answer about issues): the agent that found it does it, with all it knows. easy_to_undo: true where the owner can reverse the result in a moment (a folder created, a label set); never for a push, a deletion or anything published. then: a step only you can take once it is done, as with look_up (a canvas for the new repository: configure). One errand in an act, which may hold several small things. confirm e.g. ${say.errand}`,
            '- as_task (no card): what you looked up or an errand becomes a task with the conversation so far, started at once („mach eine Aufgabe daraus“ after an errand that was not done, or an answer). follows: the tag of its answer (A12).',
            `- wish (no card): the owner wants Obeya's makers told something about Obeya itself: a wish, something missing, a bug („Obeya, Feedback: …“, „Sag den Entwicklern …“, „Wunsch an Obeya: …“). text: what they want the makers to know, in their words. It opens a draft for the owner to check and send on GitHub themselves; nothing goes out. Feedback on a card's work is feedback, and the developers of the repository's own app are the agents (a new card), not this. confirm e.g. ${say.wish}`,
            "Texts for a card's agent (note, answer, feedback) and for revise in the owner's own words, not rephrased: all they said, or with several actions in one sentence the part for that action. Other texts (a new card's body, a rule, talk to an idea) as the owner meant them (fix obvious recognition errors).",
          ].join('\n'),
          schema: {
            actions: z.array(ACTION).min(1).max(MAX_ACTIONS),
            confirm: z.string(),
          },
          run: ({ actions, confirm }) => {
            const commands: Command[] = [];
            const problems: string[] = [];
            // what the owner wants Obeya's makers told goes into a draft on their page, not into the actions that run
            const wishes = (actions as ActionArgs[]).filter((a) => a.do === 'wish').map((a) => a.text?.trim() ?? '');
            if (wishes.some((w) => !w)) problems.push("wish: the text is missing (what the owner wants Obeya's makers told)");
            const given = (actions as ActionArgs[]).filter((a) => a.do !== 'wish');
            const problem = (n: number, why: string) => {
              const a = given[n]!;
              problems.push(`action ${n + 1} (${a.do}${a.card ? ` on ${a.card}` : ''}): ${why}`);
            };
            given.forEach((a, n) => {
              const r = this.command(a, s, given);
              if (typeof r === 'string') problem(n, r);
              else commands.push(r);
            });
            if (!problems.length)
              commands.forEach((c, n) => {
                const r = this.waitsForReply(c, commands, s.reading?.from);
                if (r) problem(n, r);
              });
            if (problems.length)
              return `Nothing recorded: ${problems.join('; ')}. Fix or drop what does not fit and call act again, or use reply (a question the owner asks is answered with reply, or with look_up when it needs reading).`;
            return finish(commands, String(confirm), undefined, wishes.length ? { wish: wishes.join('\n\n') } : {});
          },
        },
        {
          name: 'reply',
          description:
            [
              'No action: answer a question from what this conversation gives you (the cards, their states and history, what was said), or say that it is unclear what is meant (ask what is meant, briefly).',
              "canvas: where the owner asks to see another canvas of this Obeya („wechsle auf die Leinwand Super 59“, “switch to the shop canvas”, „zeig mir Super 59“): its name from the list of other canvases; the page shows it at once, and confirm says so in a few words (“Here is the shop.”).",
              "wish: true when the reply says Obeya cannot do what the owner asked because Obeya has no such feature (sorting cards by date, say, where nothing in Obeya does that), and no agent could do it for them on the machine; the owner then gets a link to send it to Obeya's makers as a wish. Not when it is unclear what they mean, when something failed just now (git, the network, a refused tool call), when the request does not fit a card's state (an action that waits, a card that is not there), or for a question of fact.",
            ].join('\n'),
          schema: { confirm: z.string(), wish: z.boolean().optional(), canvas: z.string().optional() },
          run: ({ confirm, wish, canvas }) => {
            const there = canvas ? this.otherCanvas(String(canvas)) : undefined;
            if (canvas && there === undefined) return `${String(canvas)} is the canvas the owner sees already: call reply again without canvas, and say so.`;
            if (there?.startsWith('unknown canvas ')) return `Nothing recorded: ${there}. Call reply again with one of them, or without canvas to ask which one the owner means.`;
            return finish([], String(confirm), undefined, { ...(wish === true ? { cannot: true } : {}), ...(there ? { canvas: there } : {}) });
          },
        },
        ...(config
          ? [
              {
                name: 'config',
                description: [
                  "Read Obeya's configuration: the canvases this Obeya serves (canvases), each with its repositories (path; git: false for a folder without git, whose cards work in it directly, with neither clones nor hosts; clones: clones to create, workspaces: existing clones to use, slots: how many of its workers may be busy at once on this machine (as many as there are clones when left out, any number for repositories whose workers use worktrees), hosts: other machines over SSH its workers run on (name, ssh target, root directory there, clones, slots), always in clones Obeya makes there, a new card going to the first machine with a free slot, this one first (so with worktrees and no slots here, only cards sent to another machine go there); clones and workspaces only for repositories whose workers use clones on this machine; githubAccount: the GitHub CLI's account for it; proposeIssues, proposePrs: true where new issues, new pull requests of others on its forge come onto the canvas by themselves as proposed cards under a note, on this machine only; settings: the values the owner set for this machine in front of the repository's .obeya/settings.json: main branch (branch), how approved work lands (land: main or pr; push: true where each landing on main is pushed to origin; upstream: in a fork, the original's main branch as <remote>/<branch>, which cards may go to as a pull request too; direct; autoMerge: false where the people on the forge merge a ready pull request instead of Obeya), checks, askBefore (the commands the owner is asked about before an agent runs one, each by how it starts: git push also covers git push --force origin main), setup, planDocs, softPaths, workspaces, prNoise, app (run: the recipe for running the app that every worker reads, in prose; stop and keep: the commands Obeya runs to stop a waiting card's app), language (of what lands in the repository: code, docs, commit messages; en or de, English when left out), demo's language, demo's site (title, url, deploy command line with {dir}, env, headers, maxFile, publish: approved where each approved card's latest demo goes on the site by itself; without one, \"Teilen\" exports a demo as a ZIP or one HTML file)), what they amount to (resolved: canvas id, as in /c/<id>, name, repository ids, whether workers use clones or worktrees, adapterGone where the repository still has an adapter module Obeya no longer reads, trust where commands of its settings or its own Claude Code settings are new or changed on its default branch and wait for the owner to trust them in the Konfiguration dialog (by group: the commands, trusted where others were trusted before, and the files they bring that are new, changed or gone, with size and hash; their text is shown in the dialog), and values: each setting as it stands without this machine's, with its source, only with canvas or repo, or where there is one canvas), problems, which canvases run now (running), where it is saved (file; source: whether the running canvases come from that file or from the command line), and the server's settings from its command line (port, data directory, the agents' permission mode, whether it restarts by itself).",
                  "canvas (an id or name) or repo (a path or id): only that canvas or repository, with its values. Left out: all of them in short.",
                  'Call it for any question about the configuration, and before configure.',
                ].join('\n'),
                schema: { canvas: z.string().optional(), repo: z.string().optional() },
                run: async ({ canvas, repo }: { canvas?: string; repo?: string }) => {
                  try {
                    return JSON.stringify(configSummary(config.view(), await config.checkSaved(), { canvas, repo }), null, 1);
                  } catch (e) {
                    if (!(e instanceof BadRequest)) throw e;
                    return `${messageOf(e)}. Call config again, without canvas and repo for all of them.`;
                  }
                },
              },
              {
                name: 'configure',
                description: [
                  "Change Obeya's configuration on the owner's word: changes names only what changes, everything else stays as it is. It is saved after the undo window and applies while Obeya runs, without a restart: a new canvas or repository starts at once; a repository whose agents now work elsewhere (clones, workspaces, slots, hosts, workspaces in its settings) or that leaves has its agents restarted or stopped once they paused, the others working on.",
                  "changes: one entry per canvas: canvas (its id from resolved; left out for a new canvas, which takes name and add), name (a new name; the canvas keeps its id and cards), add (repositories to add, each in the shape config shows under canvases, {\"path\": …} at least), change (repo: the path or id of one of its repositories; set: the fields of its entry to set, nested ones merged, null takes one out, a list replaces the whole list: {\"clones\": 3, \"settings\": {\"land\": \"pr\", \"checks\": null}}), remove (the paths or ids of repositories that leave it). Moving a repository: remove on one canvas, add on the other.",
                  "New issues or pull requests on the canvas by themselves („zeig mir neue Issues auf der Leinwand“, “show me new pull requests as they come in”) is set with {\"proposeIssues\": true} or {\"proposePrs\": true}, only the kind the owner names, for the repository they name, else the open card's, else every one of this canvas; null turns it off again. It works for a repository on GitHub, Forgejo or Gitea (entries in resolved).",
                  "canvases, in place of changes: the whole new list as config shows it without canvas and repo, only to put the canvases in another order.",
                  "delete: the ids (from resolved) of the canvases the owner asked to delete or remove; each goes with all its cards, their conversations and workspaces (its repositories or folders stay as they are), refused while an agent works on it, and confirm says so. With canvases, those are left out of it and every other canvas stays in it.",
                  "A canvas's id follows its name (without one, the first repository's name), unless id is set: to rename a canvas with canvases, set id to its current id (from resolved). The first repository a canvas was served with stays its home and must stay listed. Server settings (port, permission mode) are not part of it; they come from the command line.",
                  `confirm: one short sentence in the owner's language saying what changes and, where a repository's agents restart for it, that they do once they paused, e.g. ${say.configure}`,
                ].join('\n'),
                schema: {
                  changes: changesShape.optional(),
                  canvases: configShape.optional(),
                  delete: z.array(z.string()).optional(),
                  confirm: z.string(),
                },
                run: async ({ changes: some, canvases, delete: named, confirm }: { changes?: CanvasChange[]; canvases?: unknown; delete?: string[]; confirm?: unknown }) => {
                  const deletes = named ?? [];
                  const changes = some ?? [];
                  if (canvases ? changes.length : !changes.length && !deletes.length)
                    return 'Nothing recorded: give changes (or canvases, not both), or delete. Call configure again.';
                  let next = canvases;
                  if (!next)
                    try {
                      next = await config.changed(changes, deletes);
                    } catch (e) {
                      if (!(e instanceof BadRequest)) throw e;
                      return `Nothing recorded: ${messageOf(e)}. Fix it and call configure again, or reply to the owner.`;
                    }
                  const { problems: all, canvases: checked, resolved } = await config.check(next);
                  const problems = all.filter(blocksSaving);
                  if (problems.length)
                    return `Nothing recorded, the configuration does not work: ${problems.map((p) => p.detail).join('; ')}. Fix it and call configure again, or reply to the owner.`;
                  const left = await config.leftOut(resolved);
                  // a canvas goes only where it is named: one left out otherwise (renamed without its id, say) is a slip
                  const missing = left.filter((l) => !deletes.includes(l.id));
                  if (missing.length)
                    return `Nothing recorded: ${missing.map((l) => `${l.name} (id ${l.id})`).join(', ')} missing from canvases but not in delete. To rename a canvas, keep it with id set to its current id; to delete it, name its id in delete. Call configure again.`;
                  const kept = deletes.filter((id) => !left.some((l) => l.id === id));
                  if (kept.length)
                    return `Nothing recorded: ${kept.join(', ')} in delete, but still in canvases (or no such canvas). Leave a canvas to delete out of canvases, or drop it from delete. Call configure again.`;
                  const busy = left.filter((l) => l.atWork.length);
                  if (busy.length)
                    return `Nothing recorded: a canvas is not deleted while an agent works on it, and agents are at work on ${busy.map((l) => `${l.name} (${l.atWork.map((title) => `“${title}”`).join(', ')})`).join('; ')}. Tell the owner with reply: once those agents are done or stopped (or the canvas's agents paused), it can be deleted.`;
                  return finish([{ do: 'configure', ...(canvases ? { canvases: checked } : { changes }), ...(deletes.length ? { deletes } : {}) }], String(confirm));
                },
              },
            ]
          : []),
        {
          name: 'look_up',
          description: [
            'No action: a question of fact that needs reading or checking you cannot do in this quick turn: what an agent would do on a card if it were started, what the plan doc says about a workstream, how something works in the code, why something is the way it is, what only the machine or GitHub shows (files and their dates, the git history, a release, a pull request or CI run).',
            "Never for a question about the work of an agent on a card (working, waiting for review, in PR, waiting, or finishing what remains, or a live or done card a note resumes its agent on): that agent knows its work, which is on its branch and not in the checkout look_up reads; pass the question to it (note, or feedback when it waits for review).",
            "An agent with a worker's tools (the shell, gh, the web) that reads the plan docs, the repository and the card's start task answers it in a few seconds; a question about a workstream goes to its project agent.",
            `question: the question in full, standing on its own, in the owner's language (it becomes the title of a Question card when the owner moves the thread onto one). card: the number of the card it is about, if any (the open one unless the owner means another). confirm: a short acknowledgement in the owner's language, e.g. ${say.lookUp}`,
            "follows: when the owner's words follow up on an answer you looked up (asking on, wanting more of it, a file made of it: „und im Oktober?“, „mach mir ein Excel daraus“), that answer's tag (A12): the agent that found it goes on with all it read and computed. In doubt, the newest answer. Left out, a fresh agent starts from nothing. Words that add to a question still being looked up (the list of those says so: narrowing it, widening it, wanting the answer in another form: „mach gleich eine Liste daraus“) follow up on it the same way, with its tag: they go into that look-up, whose one answer answers them too; question then is the question as it stands now, both together, and confirm says the words go into what is being looked up.",
            `then: when the owner asks you to do something whose actions depend on what needs reading first („leg für jedes offene Issue eine Aufgabe an“, „starte die Aufgaben, deren Pull Request grün ist“), the step to take with the answer, standing on its own (cards named by title, and the action it takes: new_card for a task per issue, review_pr for each pull request to review); question then asks for what the step needs (for a task per issue: each one's number, title, link and what it asks for). Once the answer is in, you take that step yourself with act, and the owner can take it back. confirm says both, e.g. ${say.lookUpThen}`,
          ].join('\n'),
          schema: { question: z.string(), card: z.string().optional(), follows: z.string().optional(), then: z.string().optional(), confirm: z.string() },
          run: ({ question, card, follows, then, confirm }) => {
            const q = String(question).trim();
            if (!q) return 'The question is missing.';
            const followed = follows ? fromAnswerTag(String(follows)) : undefined;
            if (follows && (!followed || !this.o.board.sheet.exchange(followed)?.thread))
              return `Unknown answer ${String(follows)}; call look_up again with the tag of an answer you looked up (A12), or without follows.`;
            const about = card ? this.cardOf(String(card)) : undefined;
            if (card && (!about || !this.o.board.item(about))) return `No card ${String(card)} on this canvas; call look_up again with the number of one, or without card.`;
            const agent = about ? this.o.board.item(about)! : undefined;
            if (agent && hasAgent(agent) && agent.id !== s.reading?.from)
              return `An agent is on ${String(card)} (${agent.need ?? agent.state}): it answers what is asked about its work, which is on its branch and not in the checkout look_up reads. Pass the owner's words to it with act (${handedOver(agent) ? 'feedback' : 'note'}).`;
            const step = typeof then === 'string' ? then.trim() : '';
            return finish([], String(confirm), { question: q, ...(about ? { about } : {}), ...(followed ? { follows: followed } : {}), ...(step ? { then: step } : {}) });
          },
        },
      ],
      onEvent: (e) => {
        modelEvent(s, e);
        if (e.type === 'session') s.sessionId = e.id;
        if (e.type === 'error') {
          s.ended = true;
          s.agent.close();
          s.reading?.end(s.flagged ?? (e.limit ? new LimitError(e.message, e.limit) : new Error(e.message)));
        } else if (e.type === 'idle') s.reading?.end();
      },
    });
    s.agent.done.then(() => {
      s.ended = true;
      s.reading?.end(new Error('the session ended'));
      if (this.session === s) this.session = null;
    });
    return s;
  }

  /**
   * Planning an idea, or building it on a prototype, waits for its agent's reply, which changes the
   * brief the owner decides on: what the owner said goes to the agent, and they click once the reply
   * is there. Building it as it stands goes ahead after the reply, unless that asks questions.
   */
  private waitsForReply(c: Command, all: Command[], from?: string): string | undefined {
    if (c.do === 'accept' && all.some((d) => d.do === 'revise' && d.card === c.card))
      return 'accepting a proposal waits for its reworked text, so the owner sees what they take: drop this action, keep revise, and say in confirm that accepting goes by a click once the new text is there';
    if (c.do !== 'planDoc' && c.do !== 'buildPrototype' && c.do !== 'splitOff') return;
    const id = c.do === 'buildPrototype' ? this.o.board.item(c.card)?.prototypeOf : c.card;
    const idea = id ? this.o.board.item(id) : undefined;
    if (!idea) return;
    const talked = all.some((d) => d.do === 'discuss' && d.card === idea.id);
    if (!idea.idea?.thinking && !talked) return;
    const what = { planDoc: 'planning', buildPrototype: 'building on a prototype', splitOff: 'splitting off a task' }[c.do];
    if (idea.id === from) return `${what} waits for the reply the idea's agent is working on, which changes the brief the owner decides on: drop this action and say in confirm that it goes by a click on the card once the reply is there.`;
    return `the idea's agent ${talked ? 'starts on a reply with the discuss in this command' : 'is still working on its reply'}, and building or planning waits for that reply, so the owner decides on the brief it leaves. Drop this action and pass what the owner said to the idea with discuss (one per idea), then say in confirm that ${c.do === 'planDoc' ? 'planning' : 'building'} goes by a click on the card once the reply is there.`;
  }

  /** The card a number names (`K42`), wherever it is; none for a number no card has. */
  private cardOf(tag: string): string | undefined {
    const n = numberOfTag(tag);
    return n === undefined ? undefined : this.o.board.numbered(n)?.row.id;
  }

  /** The other canvas an action names (by its name or id), or why there is none such; nothing where it names none or this one. */
  private otherCanvas(name?: string): string | undefined {
    const n = name?.trim().toLowerCase();
    if (!n || n === this.o.board.canvas.id.toLowerCase() || n === this.o.board.canvas.name.toLowerCase()) return undefined;
    const others = this.o.canvases?.() ?? [];
    const c = others.find((x) => x.id.toLowerCase() === n || x.name.toLowerCase() === n);
    if (c) return c.id;
    return `unknown canvas ${name}; ${others.length ? `the other canvases are ${others.map((x) => `"${x.name}"`).join(', ')}` : 'there is no other canvas'}`;
  }

  /** The repository an action names for a new card, where the canvas has more than one and it is among them. */
  private newCardRepo(a: ActionArgs): string | undefined {
    return this.o.board.canvas.repos.length > 1 && a.repo && this.hasRepo(a.repo) ? a.repo : undefined;
  }

  /** Why an action cannot be done: the repositories it names that the canvas does not have. */
  private unknownRepo(names: string[]): string {
    return `unknown repository ${names.join(', ')}; the canvas has ${this.o.board.canvas.repos.map((r) => r.id).join(', ')}`;
  }

  /** One action as a command, with the machine, model and effort it names, or why it cannot be done. */
  private command(a: ActionArgs, s: Session, all: ActionArgs[] = [a]): Command | string {
    const names = !!(a.machine?.trim() || a.model?.trim() || a.effort);
    const card = a.card ? this.o.board.item(this.cardOf(a.card) ?? '') : undefined;
    // one waiting for a workspace starts by itself: named again with a machine or model, that is what changes
    const waits = a.do === 'start' && names && card?.state === 'planned' && !!card.queue && ('workspace' in card.queue || 'paused' in card.queue);
    if (a.do !== 'run_on' && !waits) {
      const c = this.plainCommand(a, s, all);
      return typeof c === 'string' || !names ? c : this.withRunsOn(a, c);
    }
    if (!names) return 'name what changes: machine, model or effort';
    if (!card) return `no card ${a.card ?? '(none named)'} on this canvas`;
    if (card.kind === 'project') return 'a project starts through its workstreams: name one of them, or give machine and model with start on the project';
    if (!['planned', 'proposal', 'idea'].includes(card.state) && (card.kind !== 'question' || card.archivedAt)) return `its agent has begun and stays on the machine and model it began on (${stateNow(card)})`;
    return this.withRunsOn(a, { do: 'runOn', card: card.id });
  }

  /** `c` with the machine, model and effort the action names for its card (`Command.on`), or why they cannot be had. */
  private withRunsOn(a: ActionArgs, c: Command): Command | string {
    if (!CHOOSES.includes(c.do)) return `machine, model and effort go with an action that creates or starts a card, or with run_on, not with ${a.do}`;
    const repos = this.o.board.canvas.repos;
    const card = 'card' in c && c.card ? this.o.board.item(c.card) : undefined;
    const elsewhere = 'canvas' in c && typeof c.canvas === 'string' ? this.o.canvases?.().find((x) => x.id === c.canvas) : undefined;
    const follows = c.do === 'newCard' && c.from ? this.o.board.item(c.from)?.repo : undefined;
    const repo = repos.find((r) => r.id === (card?.repo ?? ('repo' in c ? c.repo : undefined) ?? follows ?? this.o.board.home));
    if (a.machine?.trim()) {
      if (c.do === 'newRepo' || (c.do === 'newCard' && c.newRepo)) return 'a new repository is on this machine alone: leave machine out';
      const at = card?.workspace ?? card?.keptIn;
      if (at) return `the work the card has so far lies on ${workplace(at, repo)}, where it goes on: leave machine out`;
    }
    const role = c.do === 'newIdea' || card?.state === 'idea' || (card?.proposal?.idea && card.state === 'proposal') ? 'explorer' : 'worker';
    const on = runsOn(a, {
      harnesses: this.harnesses,
      setting: this.o.agents?.setting(role) ?? agentDefault(role, 'claude'),
      presetOf: (h) => agentDefault(role, h).model,
      own: card?.agent,
      machines: elsewhere ? elsewhere.machines : repo?.machines,
    });
    return typeof on === 'string' ? on : { ...c, on };
  }

  /** One action as a command, but for what it runs on (`command`), or why it cannot be done. */
  private plainCommand(a: ActionArgs, s: Session, all: ActionArgs[]): Command | string {
    switch (a.do) {
      // taken before: it starts nothing
      case 'run_on':
        return 'run_on names a machine, a model or an effort';
      // taken out before: it opens a draft, it does not run
      case 'wish':
        return 'a wish is no action that runs';
      case 'wait_for':
        return this.waitForCommand(a, all);
      case 'stop_waiting':
        return this.stopWaitingCommand(a);
      case 'remember':
        return this.rememberCommand(a, s);
      case 'work_retro':
        return this.workRetroCommand(a);
      case 'outside_skill':
        return { do: 'outsideSkill' };
      case 'group':
      case 'ungroup':
        return this.groupCommand(a);
      case 'rename_group':
        return this.renameGroupCommand(a);
      case 'merge':
      case 'delete':
        return this.mergeCommand(a);
      case 'archive':
        return this.archiveCommand(a);
      case 'errand':
        return this.errandCommand(a, all);
      case 'as_task':
        return this.asTaskCommand(a);
      case 'review_pr':
        return this.reviewPrCommand(a);
      case 'new_idea':
      case 'new_card':
        return this.newCardCommand(a);
    }
    const id = a.card ? this.cardOf(a.card) : undefined;
    const card = id ? this.o.board.item(id) : undefined;
    if (!card) return `no card ${a.card ?? '(none named)'} on this canvas`;
    const is = stateNow(card);
    // an accepted proposal its agent withdrew or replaced goes or stays, whatever it is now
    if (card.superseded && (a.do === 'dismiss' || a.do === 'keep')) return { do: a.do, card: card.id };
    if (a.do === 'keep') return `its agent has not withdrawn or replaced the card (${is})`;
    if (card.prototypeOf && a.do === 'drop') return { do: 'discard', card: card.id };
    if (card.prototypeOf && a.do === 'build') {
      if (this.o.board.projectOf(card.prototypeOf) || this.o.board.item(card.prototypeOf)?.becomesProject)
        return "the prototype's idea becomes a project: once it stands, the workstream its plan doc builds on the prototype gets its branch, and the other prototypes are thrown away; to change which, the owner gives the plan doc's card feedback before approving it";
      return { do: 'buildPrototype', card: card.id };
    }
    // the agent that passed the request on has the owner's words already
    if (card.id === s.reading?.from && (TO_AGENT as string[]).includes(a.do))
      return "the owner's words reached this card's agent already, which passed on what it asks of Obeya: do that, or reply";
    // a planned task of the owner's can be planned as a project too
    if (a.do === 'plan_doc' && card.state !== 'idea') {
      if (!plannableAsProject(card)) return `only an idea, or a planned task of the owner's that nobody has worked on yet, can be planned as a project (${is})`;
    } else if (!['snooze', 'wake'].includes(a.do) && ['discuss', 'build', 'split_off', 'plan_doc', 'prototype', 'park', 'drop'].includes(a.do) !== (card.state === 'idea'))
      return card.state === 'idea' ? `the card is an idea: discuss it, or build, split_off, plan_doc, prototype, park or drop it` : `only an idea can be discussed, built, prototyped, parked or dropped (${is})`;
    // built or started in a repository that does not exist yet
    if ((a.do === 'build' || a.do === 'start') && a.path?.trim()) {
      const path = a.path.trim();
      if (!folderPath(path)) return `${path} is no folder: give it absolute or from ~`;
      if (card.state !== 'idea' && (card.state !== 'planned' || card.source !== 'manual' || card.prototypeOf || card.queue || card.workspace || card.branch))
        return `only an idea, or a planned task of the owner's nobody has worked on yet and not with Obeya, is built in a new repository (${is})`;
      return { do: 'newRepo', card: card.id, path, canvas: a.own_canvas !== false, ...(a.clone_from?.trim() ? { from: a.clone_from.trim() } : {}) };
    }
    return this.cardCommand({ ...a, do: a.do }, card, s);
  }

  /** An action on `card` as a command, or why the card's state does not allow it. */
  private cardCommand(a: CardArgs, card: Item, s: Session): Command | string {
    const is = stateNow(card);
    switch (a.do) {
      case 'discuss':
        if (!a.text?.trim()) return 'the text is missing';
        return { do: 'discuss', card: card.id, text: a.text.trim() };
      case 'prototype':
        return { do: 'prototype', card: card.id, text: a.text?.trim() ?? '' };
      case 'plan_doc':
        return { do: 'planDoc', card: card.id };
      case 'split_off':
        if (!card.idea?.split) return "its agent has marked no task to split off the idea: build it all (build), or pass on to it what the owner wants built now (discuss)";
        return { do: 'splitOff', card: card.id };
      case 'note':
      case 'answer':
      case 'feedback': {
        if (!a.text?.trim()) return 'the text is missing';
        // a card waiting to start holds the note for the worker that takes it on
        if (a.do === 'note' && !['working', 'inPr', 'waiting'].includes(card.state) && !card.finishing && !askable(card) && !holdsNotes(card)) return `no agent works on this card (${is}), a note cannot reach it`;
        if (a.do === 'answer' && !card.question) return `the card has no open question (${is})`;
        if (a.do === 'feedback' && !handedOver(card)) return `the card does not wait for review (${is})`;
        return { do: a.do, card: card.id, text: a.text.trim() };
      }
      case 'start':
        if (card.kind === 'project') {
          if (!startable(card, this.o.board.items()).length) return 'the project has no planned workstream left that is not already with Obeya';
          break;
        }
        if (card.state !== 'planned') return `only a planned card can be started (${is})`;
        // queued behind others, or still checked by Obeya: the owner starts it now, without waiting
        if (card.queue && ('behind' in card.queue || 'checking' in card.queue)) return { do: 'force', card: card.id };
        if (card.queue && 'workspace' in card.queue) return 'the card waits for a free workspace and starts by itself once one is free';
        if (card.queue && 'paused' in card.queue) return "the owner paused this canvas's agents: the card starts by itself once they resume them";
        break;
      case 'dequeue':
        if (card.state !== 'planned' || !card.queue) return `the card is not in the queue (${is})`;
        break;
      case 'approve': {
        if (!handedOver(card)) return `the card does not wait for review (${is})`;
        const repo = this.o.board.canvas.repos.find((r) => r.id === card.repo);
        // where work lands on main anyway, approving it directly is approving it
        if (!a.direct || !repo?.pullRequests) break;
        if (card.prototypeOf) return 'a prototype never lands; approving it throws it away';
        // the owner hears why rather than getting a pull request they did not want
        if (!repo.direct) return `the repository ${card.repo} lands approved work only through a pull request; it does not allow pushing it directly onto main. Tell the owner so with reply, and approve without direct only once they want the pull request`;
        // past the pull request goes only by the card's button, never by word
        const button = MESSAGES[this.o.board.language()].quote(MESSAGES[this.o.board.language()].labels.approveDirect);
        return `nothing was approved: approval by word never pushes past the pull request. Tell the owner so with reply: straight onto main goes by the button ${button} on the card; approved without direct, the work goes out as a pull request`;
      }
      case 'accept':
      case 'dismiss':
        if (card.state !== 'proposal') return `the card is no proposal (${is})`;
        // passed on by its reviser, accepting waits for the reworked text, as the button does
        if (a.do === 'accept' && card.proposal?.revising && card.id !== s.reading?.from)
          return 'the proposal is being reworked by what the owner said; accepting it goes by a click, which waits for the new text: drop this action and say so in confirm';
        if (a.do === 'accept' && a.idea && proposedPr(card)) return 'a proposed pull request becomes a review card, not an idea';
        if (a.do === 'accept' && a.idea) return { do: 'accept', card: card.id, idea: true };
        break;
      case 'revise':
        if (card.state !== 'proposal') return `only a proposed card can be revised (${is})`;
        if (!a.text?.trim()) return 'the text is missing';
        if (proposedPr(card)) return `the text of pull request #${card.entry!.number} is its author's and is not revised: what the owner wants looked at goes with review_pr, which starts its review`;
        if (card.proposal?.revising) return 'the proposal is still being reworked by what the owner said before; reply that the new text comes in a moment, and to say it again then';
        return { do: 'revise', card: card.id, text: a.text.trim() };
      case 'stop':
        if (!stoppable(card)) return `no agent works on this card (${is})`;
        break;
      case 'pause':
        if (card.paused) return 'its agent is paused already';
        if (!pausableNow(card)) return `its agent is not working on anything right now, so there is nothing to pause (${is})`;
        break;
      case 'resume':
        if (!halted(card)) return card.snoozed ? `its agent is snoozed, not paused: wake wakes it (${is})` : `its agent is not paused (${is})`;
        break;
      case 'snooze': {
        if (a.until === 'contributor') {
          if (!awaitsContributorNext(card)) return card.snoozed?.contributor ? 'it waits for its contributor already' : `only a review card waiting for the owner's approval can wait for its contributor (${is})`;
          return { do: 'awaitContributor', card: card.id };
        }
        if (!snoozable(card)) return `the card is neither planned, at work nor waiting for the owner, so there is nothing to snooze (${is})`;
        const at = a.until ? localTime(a.until) : NaN;
        const when = laterTime(at);
        if (when === 'none') return 'until is missing: the local time as YYYY-MM-DDTHH:MM';
        if (when === 'past') return 'that time has passed';
        if (when === 'far') return 'until lies more than a year ahead';
        return { do: 'snooze', card: card.id, until: new Date(at).toISOString() };
      }
      case 'wake':
        if (!card.snoozed) return `the card is not snoozed (${is})`;
        break;
    }
    return { do: a.do, card: card.id };
  }

  /** A step to take once a card gets somewhere (`wait_for`): on a card there, or on a new card of the same act by its title. */
  private waitForCommand(a: ActionArgs, all: ActionArgs[]): Command | string {
    const then = a.text?.trim();
    if (!then) return 'the step you take then is missing (text)';
    const state: AwaitedState = a.state === 'waits_for_owner' ? 'waitsForOwner' : 'done';
    // the card the step acts on, given beside the one waited on, leaves unclear which of them is which
    if (a.on && a.card && a.on.trim() !== a.card.trim())
      return `on (${a.on}) and card (${a.card}) name two cards: give with on only the card to wait on, and name the card the step acts on in text`;
    const on = (a.on ?? a.card ?? a.title)?.trim();
    const id = on ? this.cardOf(on) : undefined;
    if (!id) {
      const title = on?.toLowerCase();
      const newCard = title ? all.find((x) => x.do === 'new_card' && x.title?.trim().toLowerCase() === title)?.title?.trim() : undefined;
      if (!newCard) return `${on ? `no card ${on}` : 'no card named'}: give with on the number of the card to wait on, or the title of a new_card in this act`;
      return { do: 'waitFor', newCard, state, then };
    }
    const card = this.o.board.item(id);
    if (!card) return `no card ${on}`;
    const met = awaited(card, state);
    if (met === 'reached') return `the card ${reaches(state)} already: take the step now`;
    if (met) return `the card no longer gets there by itself (${met}): reply to the owner instead`;
    return { do: 'waitFor', card: card.id, state, then };
  }

  /** No longer waiting on the card named (`on` or `card`). */
  private stopWaitingCommand(a: ActionArgs): Command | string {
    const on = a.on ?? a.card;
    const id = on ? this.cardOf(on) : undefined;
    if (!id || !this.waits().some(({ wait }) => wait.card === id)) return `you do not wait on ${on ?? '(no card named)'}; the cards you wait on are in the message`;
    return { do: 'stopWaiting', card: id };
  }

  /** A rule for all agents, or for the CLAUDE.md of the repositories it names; `s.rules` numbers the rule it replaces. */
  private rememberCommand(a: ActionArgs, s: Session): Command | string {
    const text = a.text?.trim();
    if (!text) return 'the rule is missing';
    if (text.length > 500) return 'a rule has at most 500 characters';
    const repos = [...new Set(a.repos ?? [])];
    const unknown = repos.filter((r) => !this.hasRepo(r));
    if (unknown.length) return this.unknownRepo(unknown);
    const to = repos.length ? { repos } : {};
    if (a.replaces === undefined) return { do: 'remember', text, ...to };
    const replaces = s.rules[a.replaces - 1];
    if (replaces === undefined) return `there is no rule ${a.replaces}; give the number of one of the owner's rules, or none`;
    return { do: 'remember', text, replaces, ...to };
  }

  /** The work retrospective of the repository named, else of the card's, else of the canvas's home. */
  private workRetroCommand(a: ActionArgs): Command | string {
    if (a.repo && !this.hasRepo(a.repo)) return this.unknownRepo([a.repo]);
    const open = a.card ? this.o.board.item(this.cardOf(a.card) ?? '')?.repo : undefined;
    return { do: 'workRetro', repo: a.repo ?? open ?? this.o.board.home };
  }

  /** The cards named, into the group of the name given, or out of their groups. */
  private groupCommand(a: ActionArgs): Command | string {
    const cards = this.cardsOf([...(a.cards ?? []), ...(a.card ? [a.card] : [])]);
    if (typeof cards === 'string') return cards;
    if (!cards.length) return 'name the cards with cards (their numbers)';
    const ids = cards.map((c) => c.id);
    if (a.do === 'ungroup') return { do: 'ungroup', cards: ids };
    // the name may come where rename_group takes the group
    const name = oneLine(a.text || a.group || '');
    return badGroupName(name, "the group's name is missing (text)") ?? { do: 'group', cards: ids, name };
  }

  /** Cards taken into the archive, or why one of them is not. */
  private archiveCommand(a: ActionArgs): Command | string {
    const cards = this.cardsOf([...(a.cards ?? []), ...(a.card ? [a.card] : [])], (card, t) => {
      const refusal = archiveRefusal(card);
      return refusal && `${t} does not go into the archive: ${ARCHIVE_REFUSED[refusal]} (${stateNow(card)})`;
    });
    if (typeof cards === 'string') return cards;
    if (!cards.length) return 'name the cards with cards (their numbers)';
    return { do: 'archive', cards: cards.map((c) => c.id) };
  }

  /** The group named (`group`) under a new name (`text`). */
  private renameGroupCommand(a: ActionArgs): Command | string {
    const groups = this.o.board.snapshot().groups;
    const g = groups.find((x) => x.name.toLowerCase() === a.group?.trim().toLowerCase());
    if (!g) return `there is no group ${a.group ?? '(none named)'}; the canvas has ${groups.map((x) => `"${x.name}"`).join(', ') || 'none'}`;
    const name = oneLine(a.text ?? '');
    const bad = badGroupName(name, 'the new name is missing (text)');
    if (bad) return bad;
    if (groups.some((x) => x.id !== g.id && x.name.toLowerCase() === name.toLowerCase())) return `there is a group "${name}" already`;
    return { do: 'renameGroup', group: g.id, name };
  }

  /** Merging planned tasks nobody has worked on into the first one named, or deleting one such task. */
  private mergeCommand(a: ActionArgs): Command | string {
    const cards = this.cardsOf([...(a.card ? [a.card] : []), ...(a.cards ?? [])], (card, t) => {
      // one Obeya still checks may be deleted too, not merged: its check is dropped
      const why = a.do === 'delete' && deletable(card) ? undefined : notUntouched(card);
      return why && `only a planned task nobody has worked on yet can be ${a.do === 'merge' ? 'merged' : 'deleted'}: ${t} "${card.title}" ${why}`;
    });
    if (typeof cards === 'string') return cards;
    if (!cards.length) return a.do === 'merge' ? 'name the cards with cards (their numbers, the one that stays first)' : 'name the card (its number)';
    if (a.do === 'delete') return cards.length === 1 ? { do: 'delete', card: cards[0]!.id } : 'delete takes one card; give one delete action for each';
    if (cards.length < 2) return 'name at least two cards to merge (cards)';
    if (new Set(cards.map((c) => c.repo)).size > 1) return `only tasks of one repository can be merged: ${cards.map((c) => `"${c.title}" is in ${c.repo}`).join(', ')}`;
    const title = oneLine(a.title || a.text || '');
    if (!title) return "the merged task's title is missing (title)";
    if (title.length > TITLE_MAX) return `a title has at most ${TITLE_MAX} characters`;
    return { do: 'merge', card: cards[0]!.id, others: cards.slice(1).map((c) => c.id), title };
  }

  /** A review card for the pull request given by its number or URL. */
  private reviewPrCommand(a: ActionArgs): Command | string {
    const pr = a.pr?.trim().replace(/^#/, '') ?? '';
    if (!pr) return 'the pull request is missing (pr: its number, or its URL)';
    if (!/^\d+$/.test(pr) && !parsePrUrl(pr)) return `${pr} is neither the number of a pull request nor its URL`;
    const repo = this.newCardRepo(a);
    return { do: 'reviewPr', pr, text: (a.text || a.body || '').trim(), ...(repo ? { repo } : {}) };
  }

  /** A new idea or card, on this canvas or the one it names. */
  private newCardCommand(a: ActionArgs): Command | string {
    const elsewhere = this.otherCanvas(a.canvas);
    if (typeof elsewhere === 'string' && elsewhere.startsWith('unknown')) return elsewhere;
    const there = elsewhere ? { canvas: elsewhere } : {};
    const repo = elsewhere ? undefined : this.newCardRepo(a);
    const group = a.group === undefined ? '' : oneLine(a.group);
    const bad = group ? badGroupName(group, '') : undefined;
    if (bad) return bad;
    const into = { ...(repo ? { repo } : {}), ...(group ? { group } : {}) };
    if (a.do === 'new_idea') {
      if (!a.title?.trim()) return 'a new idea needs a title';
      return { do: 'newIdea', title: a.title.trim(), body: a.body ?? '', ...into, ...there };
    }
    if (!a.title?.trim()) return 'a new card needs a title';
    const path = a.path?.trim();
    if (!path && (a.own_canvas !== undefined || a.clone_from?.trim())) return 'own_canvas and clone_from go with path, the folder of the new repository';
    if (path) {
      if (!folderPath(path)) return `${path} is no folder: give it absolute or from ~`;
      if (a.start === false || a.until?.trim() || a.branch?.trim() || a.card || elsewhere) return 'a new card in a new repository starts at once, on no branch of the owner\'s, as a follow-up of no card, from this canvas';
    }
    const from = a.card ? this.cardOf(a.card) : undefined;
    if (a.card && (!from || !this.o.board.item(from))) return `no card ${a.card}; give the card a follow-up comes from, or none`;
    const until = a.until?.trim() ? localTime(a.until) : undefined;
    const when = until === undefined ? 'ok' : laterTime(until);
    if (when === 'none') return 'until is no time: the local time as YYYY-MM-DDTHH:MM';
    if (when === 'past') return 'that time has passed: leave until out to start it now';
    if (when === 'far') return 'until lies more than a year ahead';
    const branch = a.branch?.trim();
    if (branch && (from || elsewhere)) return 'a branch is taken only by a new card of this canvas that follows up on none';
    return {
      do: 'newCard',
      title: a.title.trim(),
      body: a.body ?? '',
      start: a.start !== false,
      ...(until !== undefined ? { until: new Date(until).toISOString() } : {}),
      ...into,
      ...(from ? { from } : {}),
      ...there,
      ...(branch ? { branch } : {}),
      ...(path ? { newRepo: { path, canvas: a.own_canvas !== false, ...(a.clone_from?.trim() ? { from: a.clone_from.trim() } : {}) } } : {}),
    };
  }

  /**
   * The cards `tags` name, each once; or, for the first tag that names no card on this canvas or
   * whose card `check` refuses, why not.
   */
  private cardsOf(tags: string[], check?: (card: Item, tag: string) => string | undefined): Item[] | string {
    const cards: Item[] = [];
    for (const t of new Set(tags)) {
      const id = this.cardOf(t);
      const card = id ? this.o.board.item(id) : undefined;
      if (!card) return `no card ${t} on this canvas`;
      const why = check?.(card, t);
      if (why) return why;
      cards.push(card);
    }
    return cards;
  }

  /** The exchange whose looked-up answer (or errand) `tag` names, or why there is none. */
  private answerOf(tag: string | undefined): number | string {
    const id = tag ? fromAnswerTag(tag) : undefined;
    return id && this.o.board.sheet.exchange(id)?.thread ? id : `unknown answer ${tag ?? '(none named)'}: follows takes the tag of an answer you looked up (A12)`;
  }

  private errandCommand(a: ActionArgs, all: ActionArgs[]): Command | string {
    if (all.filter((x) => x.do === 'errand').length > 1) return 'one errand in an act: put all of it into one text';
    const title = clip(oneLine(a.title ?? ''), TITLE_MAX);
    const text = a.text?.trim();
    if (!title || !text) return `the ${title ? 'text (what to do, in full)' : 'title (a few words on what is done)'} is missing`;
    const about = a.card ? this.cardOf(a.card) : undefined;
    if (a.card && (!about || !this.o.board.item(about))) return `no card ${a.card} on this canvas`;
    if (a.repo && !this.hasRepo(a.repo)) return this.unknownRepo([a.repo]);
    const follows = a.follows ? this.answerOf(a.follows) : undefined;
    if (typeof follows === 'string') return follows;
    const then = a.then?.trim();
    return { do: 'errand', title, text, ...(about ? { about } : {}), ...(a.repo ? { repo: a.repo } : {}), ...(follows ? { follows } : {}), ...(a.easy_to_undo ? { easyToUndo: true as const } : {}), ...(then ? { then } : {}) };
  }

  private asTaskCommand(a: ActionArgs): Command | string {
    const talk = this.answerOf(a.follows);
    if (typeof talk === 'string') return talk;
    const x = this.o.board.sheet.exchange(talk)!;
    const card = x.movedTo ? this.o.board.item(x.movedTo) : undefined;
    if (card && card.kind !== 'question') return `it is the card ${cardTag(card.number!)} "${card.title}" already`;
    return { do: 'asTask', talk };
  }

  /** Whether the canvas has the repository `id`. */
  private hasRepo(id: string): boolean {
    return this.o.board.canvas.repos.some((r) => r.id === id);
  }

  private interpret(held: Held): Promise<Decision> {
    return new Promise((decide, fail) => {
      this.turns = this.turns.then(() => this.read(held, decide)).catch(fail);
    });
  }

  /** Reads one command; settles when the turn has ended, while the decision goes out as soon as it is taken. */
  private async read(held: Held, decide: (d: Decision) => void, retry = true): Promise<void> {
    const { transcript, focus, images, input, continuation, before } = held;
    // the first command after a start waits for the models; every later one reads those last heard
    const heard = this.knowHarnesses();
    if (this.o.agents && !this.harnesses.length) await Promise.race([heard, Bun.sleep(MODELS_WAIT_MS)]);
    if (this.stopped) throw new Error('the canvas stopped');
    // Typing may have warmed a fresh process since the refusal.
    if (continuation) this.live()?.agent.close();
    const warmed = continuation ? null : this.live();
    const s = warmed ?? (this.session = this.open(continuation));
    let decided = false;
    const ended = new Promise<Error | undefined>((end) => {
      s.reading = {
        ...(input.forwarded && focus.card ? { from: focus.card } : {}),
        finish: (commands, confirm, lookUp, more) => {
          if (decided) return 'Already decided.';
          // a question changes nothing: misheard, it would do what nobody asked for
          if (input.question && (commands.length || lookUp?.then || more?.wish))
            return 'Nothing recorded: these words came to you as a question, and nothing is done for them. Answer with reply, or with look_up where it needs reading; where they ask for something to be done after all, say in the reply what you would do.';
          decided = true;
          decide({ commands, confirm: confirm.trim(), ...(lookUp ? { lookUp } : {}), ...more });
          return 'Done. End your turn now.';
        },
        end,
      };
    });
    const files = this.o.imageFiles?.(images) ?? [];
    s.agent.send([continuation?.note, this.brief(s, transcript, focus, input, files.length, before)].filter(Boolean).join('\n\n'), files);
    const error = await ended;
    s.reading = undefined;
    if (error && !decided) {
      if (error instanceof ModelStop) throw error;
      // a session that waited or talked before may have gone stale: read the command once more in a fresh one
      // and one the limit stopped, where a fresh session would run on the fallback (a fresh one too, once it had begun)
      if (retry && (error instanceof LimitError ? !!this.o.fallsBack?.() : warmed)) return this.read(held, decide, false);
      throw error;
    }
    if (!decided) decide({ commands: [], confirm: this.o.board.t.voice.notUnderstood });
    if (s.read >= (this.o.sessionCommands ?? 30)) {
      // long enough: the next session starts from the stored memory, so the context stays short
      s.ended = true;
      s.agent.close();
      this.session = null;
      this.warm();
    }
  }

  /** The card a wait was on, as it stands now, with its worker's summary; none once it is gone. */
  private awaitedCard(id: string, items: Item[], describe: (i: Item) => string): string {
    const card = items.find((i) => i.id === id);
    return card ? `\nThe card now: ${describe(card)}${this.report(card)}` : '';
  }

  /** What the open card's worker handed over: its summary in full, so a follow-up carries what it is about. */
  private report(card: Item): string {
    const summary = this.o.board.summary(card.id)?.trim();
    return summary ? `\n\nIts worker's summary:\n${summary}` : '';
  }

  /** The message for one command: what the Coordinator needs to know besides what it already knows. */
  private brief(s: Session, transcript: string, focus: Focus, input: Input, shots = 0, before?: Language): string {
    const { items, groups: groupList } = this.o.board.snapshot();
    const groups = new Map(groupList.map((g) => [g.id, g.name]));
    // a finished card the owner marked to check by hand among them, so they can ask which are left to check
    const relevant = items.filter((i) => inFull(i) || (i.kind !== 'project' && i.id === focus.card));
    const numbers = new Map(items.map((i) => [i.id, i.number]));
    const tag = (id: string) => {
      const n = numbers.get(id);
      return n ? cardTag(n) : this.o.board.tagOf(id);
    };
    const pools = this.o.board.clonePools();
    const line: LineContext = { items, groups, tag, repos: this.o.board.canvas.repos };
    const describe = (i: Item) => cardLine(i, line);
    const step = (m: Moment) => {
      const card = items.find((i) => i.id === m.cardId);
      // a card no longer shown (its plan doc is gone) is no longer talked about
      if (!card) return [];
      const what =
        m.kind === 'created'
          ? m.author === 'owner'
            ? card.contribution
              ? `new review card for PR #${card.contribution.number}`
              : 'new card'
            : card.entry
              ? `${card.entry.kind === 'issue' ? 'issue' : 'pull request'} #${card.entry.number} on the forge, proposed by Obeya`
              : 'proposed by an agent'
          : `${STEP[m.kind] ?? ''}${clip(oneLine(m.text), 200)}`;
      return [`- ${when(m.at)} ${tag(m.cardId)} "${card.title}": ${what}`];
    };
    const now = new Date().toISOString();
    // what is written from here on comes with the next command
    const mark = this.o.board.history.mark();
    const first = s.read === 0;
    let history: string[];
    if (first) {
      // without the words being read now
      const talk = this.o.board.sheet.latest(REMEMBERED_EXCHANGES).filter((t) => t.reply !== undefined);
      const full = new Set(talk.filter((t) => t.answer !== undefined).slice(-FULL_ANSWERS));
      const steps = this.o.board.history.timeline(new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString(), HISTORY_STEPS);
      // before cards had numbers, the Coordinator tagged them afresh in each session (K1, K2, …)
      const numbered = this.o.board.setting(NUMBERS_SINCE);
      const before = numbered && talk.some((t) => t.at < numbered) ? `; until ${when(numbered)} a card's K-number held for one session only, so one said then names another card than the same number now` : '';
      history = [
        talk.length
          ? `Your conversation with the owner before this session (oldest first${before}):\n${talk
              .map((t) => {
                const open = t.cardId ? items.find((i) => i.id === t.cardId) : undefined;
                const later =
                  t.answer !== undefined
                    ? ` → ${t.errand ? `the errand ${ended(t)}, as the answer ${answerTag(t.id)} says` : `the answer ${answerTag(t.id)} you looked up`}${t.follows ? ` (following up on ${answerTag(t.follows)})` : ''}: "${full.has(t) ? t.answer : clip(oneLine(t.answer), 400)}"${t.then ? ` (you are about to take the step you looked it up for: ${t.then})` : ''}`
                    : t.joinedInto
                      ? ` (the owner's next words went into this look-up: the answer ${answerTag(t.joinedInto)} answers both)`
                      : t.stopped
                        ? ` (you were ${t.errand ? 'doing' : 'looking'} it${t.errand ? '' : ' up'}; the owner stopped it before its answer came)`
                        : t.question
                          ? ` (you were ${t.errand ? 'doing' : 'looking'} it${t.errand ? '' : ' up'}; no answer came)`
                          : '';
                if (t.moved) return `- ${when(t.at)} the card "${t.moved.title}" moved to the canvas "${t.moved.canvasName}", in a new repository, and is built there`;
                const words = t.after
                  ? `${became(t.after)}, and you took up the step you had waited on it for`
                  : t.answered
                    ? `the answer ${answerTag(t.answered)} came in, and you took up the step you had looked it up for`
                    : t.aloud === 'answered' && !t.said
                      ? 'you told them by yourself, aloud'
                      : `the owner${t.aloud ? ', aloud' : ''}: "${t.said}"`;
                return `- ${when(t.at)}${open ? ` (with "${open.title}" open)` : ''} ${words} → you: "${t.reply}"${t.undone ? ' (the owner took it back)' : ''}${t.waits?.length ? ` (you wait on ${t.waits.map((w) => `"${w.title}"`).join(', ')} for it)` : ''}${later}`;
              })
              .join('\n')}`
          : 'You have not talked with the owner before.',
        `What happened on the canvas in the last ${HISTORY_DAYS} days (oldest first):\n${steps.flatMap(step).join('\n') || '(nothing)'}`,
      ];
    } else {
      const steps = this.o.board.history.timeline(s.since!, NEWS_STEPS + 1);
      const more = steps.length > NEWS_STEPS ? steps.splice(0, steps.length - NEWS_STEPS).length : 0;
      history = steps.length ? [`What happened on the canvas since the owner's last command:\n${more ? `- (${more} earlier steps left out)\n` : ''}${steps.flatMap(step).join('\n')}`] : [];
    }
    // what a small model answered in the conversation mode meanwhile: a new session has it in its memory
    const aloud = first ? [] : this.o.board.sheet.aloudSince(s.talk!, REMEMBERED_EXCHANGES);
    s.talk = this.o.board.sheet.latest(1)[0]?.id ?? 0;
    s.read++;
    s.since = mark;
    const news = this.news.splice(0);
    const rules = this.o.board.preferences('active');
    s.rules = rules.map((r) => r.id);
    const focused = focus.card ? relevant.find((i) => i.id === focus.card) : undefined;
    // the owner may name any card by its number: a finished one, an archived one, one of another canvas
    const listed = new Set(relevant.map((i) => i.id));
    const named = cardNumbersIn(transcript).flatMap((n) => {
      const found = this.o.board.numbered(n);
      if (!found || listed.has(found.row.id)) return [];
      const { row, item, canvasName } = found;
      if (item) return [`${describe(item)}${item.archivedAt ? ` — archived ${when(item.archivedAt)}` : ''}`];
      return [`${cardTag(n)} [${row.state ?? 'planned'}] "${row.title ?? ''}" — ${row.deleted_at ? 'deleted' : `on the canvas "${canvasName}"`}`];
    });
    const project = focus.project ? items.find((i) => i.id === focus.project) : undefined;
    // what the owner heard confirmed ran before these words were read (`runHeard`): what is left waits for them to hear it, or for their yes
    const unrun = [...this.waiting.values()].filter((w) => !w.running);
    // look-ups still running that the owner's words may add to: Obeya's own, not those asked of a project's agent in its sheet or gone onto a Question card
    const reading = this.o.board.sheet
      .lookingUp()
      .map((id) => this.o.board.sheet.exchange(id)!)
      .filter((t) => !t.askedIn && !t.movedTo)
      .slice(-READING_SHOWN);
    // look-ups the owner stopped before their answer came, which words that go on with one let go on
    const stopped = this.o.board.sheet.stoppedLookUps(READING_SHOWN).filter((t) => !t.askedIn && !t.movedTo);
    // projects with workstreams to start: start on one hands them all to the Coordinator
    const projects = items.flatMap((p) => {
      if (p.kind !== 'project') return [];
      const open = startable(p, items);
      return open.length ? [`${tag(p.id)} [project] "${p.title}" — planned workstreams not yet started: ${open.map((i) => i.label ?? i.title).join(', ')}`] : [];
    });
    return [
      `Now: ${when(now)}.`,
      ...history,
      ...(aloud.length ? [`What was said in the conversation mode since, which a small model answered in your place (oldest first):\n${aloud.map((t) => `- ${t.said ? `the owner: "${t.said}" → ` : ''}they heard: "${t.reply}"`).join('\n')}`] : []),
      ...news,
      ...(input.answered
        ? [
            `No words of the owner's this time: you take up a step you said you would take once ${input.answered.errand ? 'an errand was done' : 'you had looked something up'}. ${when(input.answered.at)} the owner ${input.answered.said ? `said: "${input.answered.said}"` : 'asked'}, and you answered: "${input.answered.promised}", ${input.answered.errand ? 'the errand' : 'looking up'}: "${input.answered.question}", to then: ${input.answered.then}`,
            `${input.answered.errand ? `The errand ${input.answered.errand}. ` : ''}The answer ${answerTag(input.answered.from)} is in (the owner sees it too): ${input.answered.answer}`,
            "Take that step now with act, as you said you would, from what the answer says. Where the answer does not allow it (the look-up failed, or found nothing to act on), tell the owner with reply instead. Your confirm (or reply) stands at the end of the answer the owner has just read, as what was done with it, and reaches them as a notice from which they can take the actions back: one short sentence on what you did (or why not), naming the cards by their titles.",
          ]
        : input.after
        ? [
            `No words of the owner's this time: you take up a step you said you would take. ${when(input.after.at)} the owner ${input.after.said ? `said: "${input.after.said}"` : 'had a step of yours waiting'}, and you answered: "${input.after.promised}", waiting until the card "${input.after.title}" ${reaches(input.after.state)}, to then: ${input.after.then}`,
            `Now ${became(input.after)}.${this.awaitedCard(input.after.card, items, describe)}`,
            input.after.met === 'reached'
              ? 'Take that step now, with act (and config before configure), as you said you would. Where it no longer fits what happened since (the card\'s summary, the canvas), tell the owner with reply instead. The owner reads your confirm as a notice and can take the actions back.'
              : 'The step waited for something that did not happen: tell the owner with reply what became of the card and that you did not take the step, unless taking it still makes sense.',
          ]
        : input.forwarded
        ? [
            `The agent of the open card passes on a request from what the owner told it, asking Obeya for something: "${input.forwarded}"`,
            input.forwarded === transcript
              ? ''
              : input.task
                ? `The owner said nothing on the card yet; its task counts as the owner's own words (they typed it, you wrote it from what they said, or they accepted it from an agent's proposal): "${transcript}"`
                : `The owner's own words to it, ${input.typed ? 'typed (as written, no recognition errors)' : 'spoken (speech recognition, may contain errors)'}: "${transcript}"`,
          ].filter(Boolean)
        : [
            input.typed
              ? `The owner typed${focused && input.field ? ` into ${FIELDS[input.field]}` : ''} (as written, no recognition errors): "${transcript}"`
              : input.dictated
                ? `The owner dictated${focused && input.field ? ` into ${FIELDS[input.field]}` : ''} (speech recognition, may contain errors; they may have edited it by hand) and sent: "${transcript}"`
                : `The owner said (speech recognition, may contain errors): "${transcript}"`,
            before ? languageNote(transcript, before) : '',
            // in reply to a message of the open card's conversation, or of the sheet
            (focused ? replyNote(this.o.board.quoted(focused.id, input.replyTo), 'coordinator') : focus.card ? '' : talkReplyNote(this.o.board.sheet.quote(input.replyTo))).trim(),
          ].filter(Boolean)),
      ...(input.aloud && input.question
        ? [
            "They said it in the conversation mode, and Obeya's quick voice there passed it on to you as a question it could not answer well itself: answer it with reply, or with look_up where it needs reading. It is read out to them a few seconds after they asked, and the talk may have gone on meanwhile: so its first words say that you looked and what it answers, as one says it in conversation when coming back to a question (“I checked why the export needs a byte order mark: …”), and write it as one says it, in up to three short sentences without markdown or card numbers. It goes to you as a question only: where the words ask for something to be done after all, say in your reply what you would do, and they ask for it.",
          ]
        : input.aloud
          ? ['They said it in the conversation mode: your confirm or reply is read out to them, so write it as one says it, in one or two short sentences without markdown or card numbers. Before anything like an approval, a stop or a deletion happens, Obeya itself asks them for a yes after your confirm: word that as what you are about to do, and ask nothing.']
          : []),
      ...(input.heldSince
        ? [
            input.heldByOutage
              ? `The owner said this ${when(input.heldSince)}, but the Claude API could not be reached (an outage) and kept you from reading it until now; the canvas may have changed since. Obeya told them it would read it once Claude answered again.`
              : `The owner said this ${when(input.heldSince)}, but the account's usage limit kept you from reading it until now; the canvas may have changed since. Obeya told them it would read it once the limit lifted.`,
          ]
        : []),
      ...(shots
        ? [
            `The owner attached ${shots === 1 ? 'a screenshot' : `${shots} screenshots`} (shown below). Obeya gives ${shots === 1 ? 'it' : 'them'} to every new_card, new_idea, start, note, answer, feedback, discuss, revise and errand action you take for this message; a title for a new card may say what ${shots === 1 ? 'it shows' : 'they show'}.`,
          ]
        : []),
      focused && (input.after || input.answered) ? `They said it with this card open: ${describe(focused)}` : focused ? `The owner has this card open, so "it", "this" and a bare answer refer to it: ${describe(focused)}${this.report(focused)}` : project ? `The owner is looking at the project ${tag(project.id)} "${project.title}".` : `No card is open: the owner speaks to you, in your conversation in Obeya's sheet, which shows only what was said with no card open.${input.after || input.answered ? '' : lastInSheet(this.o.board.sheet.lastShown(), items)}`,
      `Cards on the canvas now:\n${[...relevant.map(describe), ...finishedLines(items, line, relevant)].join('\n') || '(none)'}`,
      ...(named.length
        ? [`Cards the owner's words name by number that the list leaves out (an action takes only a card on this canvas, not archived):\n${named.join('\n')}`]
        : []),
      ...(projects.length ? [`Projects with workstreams to start:\n${projects.join('\n')}`] : []),
      ...(reading.length
        ? [`Questions an agent is looking up for you now, and errands it does, the answer still to come (a follow-up names its tag in follows to go into that look-up or errand):\n${reading.map(asked).join('\n')}`]
        : []),
      ...(stopped.length
        ? [
            `Questions whose look-up the owner stopped before its answer came, and errands they stopped (words that go on with one, „mach weiter damit“, follow up on its tag in follows: its agent goes on from where it stopped and answers both):\n${stopped.map(asked).join('\n')}`,
          ]
        : []),
      ...(this.waits().length
        ? [`Cards you wait on, to take a step once each gets there (wait_for; stop_waiting drops one):\n${this.waits().map(({ talk, wait }) => `- ${tag(wait.card)} "${wait.title}" until it ${reaches(wait.state)} (since ${when(talk.at)}), then: ${wait.then}`).join('\n')}`]
        : []),
      ...(unrun.length
        ? [
            `What you confirmed that has not happened yet, as the owner has not heard your confirmation yet or not said yes to it (they may still take it back); the cards it creates come onto the canvas once it happens:\n${unrun.map((w) => `- "${clip(oneLine(w.confirm), 300)}": ${w.commands.map((c) => pendingLine(c, tag)).join('; ')}`).join('\n')}`,
          ]
        : []),
      `Groups on the canvas: ${groupList.map((g) => `"${g.name}"`).join(', ') || '(none yet)'}`,
      rules.length
        ? `The owner's rules, which every agent follows (follow them yourself too):\n${rules.map((r, n) => `${n + 1}. ${r.text}`).join('\n')}`
        : 'The owner has recorded no rules yet.',
      ...(this.o.canvases?.().length ? [`Other canvases of this Obeya (new_card and new_idea go there with canvas; reply with canvas shows one to the owner): ${this.o.canvases().map((c) => `"${c.name}"${machinesLine(c.machines).replace(/^; (.*)$/, ' ($1)')}`).join(', ')}`] : []),
      `Repositories on this canvas (the first is the default for a new card): ${this.o.board.canvas.repos.map((r) => `${r.id} (${r.name}${r.pullRequests ? `; approved work goes out as a pull request${r.direct ? ", or directly onto main by the card's button" : ''}` : ''}${machinesLine(r.machines, pools.find((p) => p.repo === r.id)?.hosts)})`).join(', ')}`,
      ...(this.harnesses.length
        ? [`What cards' agents may run on (model, by id or name): ${modelsLine(this.harnesses)}.${this.o.agents ? ` A card nothing was chosen for runs on ${agentName(this.o.agents.setting('worker'))}, effort ${this.o.agents.setting('worker').effort}.` : ''}`]
        : []),
    ].join('\n\n');
  }
}

/**
 * What the Coordinator is told of the language of the owner's words where they alone may mislead it
 * (design: Language in Voice): a single word of another language than the one the owner spoke on
 * the canvas until now ("And release." for a misheard „Und Release“) counts as that one.
 */
function languageNote(words: string, before: Language): string {
  const own = ownWords(words);
  const told = writtenIn(own);
  const language = LANGUAGE_NAMES[before];
  if (!told) return `(These words tell no language by themselves; the owner spoke ${language} until now.)`;
  if (spokenIn(own, before) !== told) return `(Only one word of these tells ${LANGUAGE_NAMES[told]}, which may be misheard or a word of ${language} speech; the owner spoke ${language} until now: they count as ${language}, and your answer and a new card's title are in ${language}.)`;
  return '';
}

/** How an errand ended, as the Coordinator reads it. */
export const ended = (t: Pick<Talk, 'errand'>) => (t.errand?.outcome?.done ? 'is done' : `was not done, or not all of it${t.errand?.outcome?.label ? ` (${t.errand.outcome.label})` : ''}`);

/** A look-up or errand whose answer is still to come, as the Coordinator reads it. */
const asked = (t: Talk) => `- ${answerTag(t.id)} (${when(t.at)}) ${t.errand ? 'errand ' : ''}“${t.question}”`;

/** A command that has not run yet, as the Coordinator reads it: what it creates by its title, else its action and card. */
function pendingLine(c: Command, tag: (id: string) => string): string {
  const group = (c.do === 'newCard' || c.do === 'newIdea') && c.group ? ` (group "${c.group}")` : '';
  if (c.do === 'newCard') return `new_card "${c.title}"${c.start ? ' (started)' : ''}${group}`;
  if (c.do === 'newIdea') return `new_idea "${c.title}"${group}`;
  if (c.do === 'errand') return `errand "${c.title}"`;
  const cards = 'card' in c && c.card ? [c.card] : 'cards' in c ? c.cards : [];
  return `${c.do}${cards.length ? ` ${cards.map(tag).join(', ')}` : ''}`;
}

/** What a card's line for the Coordinator needs beyond the card: the canvas's cards and groups, and each card's tag. */
interface LineContext {
  items: Item[];
  groups: Map<string, string>;
  tag: (id: string) => string;
  /** The canvas's repositories; with more than one, a line names the card's. */
  repos: RepoRef[];
}

/** The machines of a repository, after its name, where it has others than this one, each with the room it has (`pool`). */
function machinesLine(machines: RepoMachine[] | undefined, pool?: PoolHost[]): string {
  if (!machines?.length) return '';
  const of = machines.map((m) => {
    const h = poolHost(pool, m.host);
    const says = [m.host === null ? 'this machine' : '', h ? (unreachable(h) ? 'not reachable now' : h.unlimited ? 'always room' : roomOn(h) ? `room for ${roomOn(h)} now` : 'no room now') : ''].filter(Boolean).join(', ');
    return `${m.name}${says && ` (${says})`}`;
  });
  return `; its agents work on the first with room of ${of.join(', ')}`;
}

/**
 * The cards whose line in the Coordinator's message says all it knows of them: those under way or
 * waiting, and of the finished ones those whose agent still works, a Question card, and one marked
 * to check by hand. Other finished cards get a short line (`finishedLines`).
 */
const inFull = (i: Item) => i.kind !== 'project' && (!finished(i.state) || !!i.finishing || i.kind === 'question' || i.check !== undefined);

/**
 * The finished cards still on the canvas that `listed` leaves out, a short line each after a heading:
 * the owner sees them and may ask about them or archive them, and there is little else to say of them.
 */
function finishedLines(items: Item[], c: LineContext, listed: Item[]): string[] {
  const shown = new Set(listed.map((i) => i.id));
  const rest = items.filter((i) => !shown.has(i.id) && finished(i.state));
  if (!rest.length) return [];
  return [
    'Finished, still on the canvas until the owner archives them (live: its work landed on main; done: it closed without a change to the code, or a project whose work is done):',
    ...rest.map((i) => {
      const project = i.parent ? items.find((p) => p.id === i.parent) : undefined;
      const group = i.group ? c.groups.get(i.group) : undefined;
      return [
        `${c.tag(i.id)} [${i.state}] ${i.kind === 'project' ? 'project ' : ''}"${i.title}"`,
        c.repos.length > 1 ? ` in ${i.repo}` : '',
        project ? ` (workstream of the project ${c.tag(project.id)} "${project.title}")` : '',
        group ? ` (group "${group}")` : '',
      ].join('');
    }),
  ];
}

/** A card's line in the Coordinator's message: its tag, state, title, and what else it needs to know of it. */
function cardLine(i: Item, c: LineContext): string {
  const { items, tag } = c;
  const project = i.parent ? items.find((p) => p.id === i.parent) : undefined;
  const group = i.group ? c.groups.get(i.group) : undefined;
  const idea = i.prototypeOf ? items.find((x) => x.id === i.prototypeOf) : undefined;
  const became = i.prototypeOf ? items.find((x) => x.kind === 'project' && x.origin === i.prototypeOf) : undefined;
  const parts = [`${tag(i.id)} [${stateOf(i, items)}${pauseOf(i)}] "${i.title}"`];
  if (c.repos.length > 1) parts.push(` in ${i.repo}`);
  if (i.entry)
    parts.push(
      proposedPr(i)
        ? ` (pull request #${i.entry.number} by ${i.entry.author}, proposed for a review by Obeya: accept starts it, review_pr with the owner's words on it too; its text is not revised)`
        : ` (${i.state === 'proposal' ? 'proposed by Obeya from ' : 'from '}issue #${i.entry.number} by ${i.entry.author})`,
    );
  if (i.contribution) parts.push(` (review card for PR #${i.contribution.number} by ${i.contribution.author})`);
  if (project) parts.push(` (project "${project.title}")`);
  if (group) parts.push(` (group "${group}")`);
  if (became)
    parts.push(` (prototype of the idea "${i.ideaTitle ?? ''}", which became the project ${tag(became.id)} "${became.title}"; it is being handed to the workstream its plan doc builds on it, or thrown away)`);
  else if (idea) parts.push(` (prototype of ${tag(idea.id)} "${idea.title}"${i.buildProposal ? '; its worker proposes to build the idea on it' : ''})`);
  const repo = c.repos.find((r) => r.id === i.repo);
  const started = !!i.runsOn || !!i.workspace;
  const runs = started && !finished(i.state)
    ? [i.workspace && repo?.machines ? `on ${workplace(i.workspace, repo)}` : '', i.runsOn ? `with ${agentName(i.runsOn)}` : ''].filter(Boolean).join(' ')
    : chosenLine(i.agent, machineOf(repo, i));
  if (runs) parts.push(started ? ` (its agent works ${runs})` : ` (chosen for it: ${runs})`);
  const p = i.proposal;
  if (p) {
    parts.push(` — proposed ${p.idea ? 'idea' : 'task'}`);
    if (i.outside && i.state === 'proposal') parts.push(` by an agent outside Obeya (${[i.outside.from, i.outside.folder].filter(Boolean).join(' in ') || 'unnamed'})`);
    if (p.startAt && i.state === 'proposal') parts.push(`, to start ${when(p.startAt)} once accepted (it waits until then)`);
    if (p.revising)
      parts.push(`, being reworked by what the owner said${p.acceptAfterRevision ? `; accepted${p.acceptAfterRevision === 'idea' ? ' as an idea' : ''} once the new text is there, unless it asks questions` : ''}`);
  }
  const s = i.superseded;
  if (s) parts.push(` — the agent that proposed it ${s.by ? `replaced it by "${s.title ?? ''}"` : 'withdrew it'}${s.why ? ` (${clip(oneLine(s.why), 200)})` : ''}; the owner removes it (dismiss) or keeps it (keep)`);
  if (i.statusLine) parts.push(` — status: ${clip(oneLine(i.statusLine), 160)}`);
  if (i.check !== undefined) parts.push(` — marked by the owner to check by hand${i.check.trim() ? `: ${clip(oneLine(i.check), 200)}` : ''} (it stays out of the archive until they take the mark off on the card)`);
  parts.push(asks(i));
  const x = i.idea;
  if (x?.next) parts.push(` — its agent would ${NEXT_ACTION[x.next.step]} next: ${clip(oneLine(x.next.why), 200)}`);
  if (x?.variants.length) parts.push(` — prototypes its agent planned: ${x.variants.map((v) => v.approach).join(', ')}`);
  if (x?.split) parts.push(` — task its agent marked to split off now (split_off): "${clip(oneLine(x.split.title), 160)}"`);
  const r = i.newRepo;
  if (r)
    parts.push(
      ` — to be built in a new repository ${r.path || '(no folder named yet)'}${r.from ? `, a clone of ${r.from}` : ''}${r.canvas ? ' with a canvas of its own' : ' on this canvas'}, as ${r.by === 'owner' ? 'the owner' : "its idea's agent"} chose${r.due ? '; Obeya creates it in a few seconds unless the owner takes it back on the card' : ''}`,
    );
  return parts.join('');
}

/** The machine a card's workspace (`Item.workspace`) is on, by its name. */
const workplace = (at: string, repo: RepoRef | undefined) => hostOf(at) ?? repo?.machines?.find((m) => m.host === null)?.name ?? 'this machine';

/** A card's state, as its line for the Coordinator gives it. */
function stateOf(i: Item, items: Item[]): string {
  if (i.queue) return queued(i.queue, items);
  if (i.need)
    return `${i.state}: ${i.need}${answering(i) ? ", its agent works on the owner's answer to the question in its demo report" : i.answered ? ', its agent answered what the owner wrote on its handover' : ''}${i.waitsForClone ? REGAINS : ''}${i.approvesAfterReply ? '; the owner approved it already, which Obeya carries out once its agent has replied, unless it asks something' : ''}`;
  if (i.idea && i.idea.status !== 'open') return `idea: ${i.idea.status}`;
  if (i.idea?.thinking) return `idea, its agent is working on its reply${i.idea.buildAfterReply ? '; built once the reply is there, unless it asks questions' : ''}`;
  if (i.kind === 'question') return `question card: a thread of answers you looked up, moved onto a card; its agent ${i.thread?.thinking ? 'is reading' : 'answers what the owner asks on it (note)'}`;
  if (i.finishing)
    return i.followUp
      ? `${i.state}, its agent answers the owner's follow-up${i.waitsForClone ? '; it needs a full clone for that and waits for the next free one, then goes on by itself' : ''}`
      : `${i.state}, its agent finishes what remains${i.state === 'done' ? ' (nothing to land: the work changed no code)' : ' after the landing'}`;
  if (askable(i)) return `${i.state}, its agent's session has ended; a note resumes it to answer`;
  return `${i.state}${i.waitsForClone ? REGAINS : ''}`;
}

/** A card waiting for the owner or in its pull request whose workspace went, as its line for the Coordinator says it (`Item.waitsForClone`). */
const REGAINS = '; its workspace is gone, and its agent waits for the next free clone to go on with what came for it there';

/** Whether a card's agent is snoozed, paused or at work outside its state, as its line for the Coordinator says right after the state. */
function pauseOf(i: Item): string {
  const s = i.snoozed;
  if (s) {
    const latest = s.until ? `, ${when(s.until)} at the latest` : '';
    const until = s.on ? `the card “${s.on.title}” ${reaches(s.on.state)}${latest}` : s.contributor ? `${s.contributor.author}, the author of the pull request, responds${latest}` : when(s.until!);
    const then = s.why ? ` (then: ${clip(oneLine(s.why), 120)})` : '';
    const after = s.waiting
      ? ': it waits for the owner again then, and is not on their list until then'
      : s.start
        ? ': it starts then; start or wake starts it now'
        : ': nothing of its agent runs until then; a note or wake wakes it earlier';
    return `; snoozed by ${s.by === 'agent' ? 'its agent' : 'the owner'} until ${until}${then}${after}`;
  }
  if (i.paused) return '; its agent is paused by the owner: nothing of it runs until resume or what the owner says to it, which it goes on with';
  if (i.pausing)
    return '; the owner asked its agent to pause at a safe point: it ends its turn once the step it is in is done, and is paused then; resume or what the owner says to it lets it work on instead';
  if (i.restartPaused) return "; its agent paused for Obeya's restart that is due and goes on once Obeya runs again";
  if (i.inTurn && i.state !== 'working') return '; its agent is working on something right now';
  if (i.background?.length) return `; its agent's turn is over, its background work still runs (${i.background.map((b) => clip(oneLine(b.description), 80)).join('; ')})`;
  return '';
}

/** How a step of a card's history reads. */
const STEP: Partial<Record<Moment['kind'], string>> = {
  question: 'the agent asked: ',
  answer: 'answer: ',
  review: 'handed over for review: ',
  hint: "the owner's note: ",
  error: 'error: ',
};

/**
 * What the Coordinator reads above the owner's words that reply to a message of its sheet: which
 * one, whole, since it reads each command afresh; a looked-up answer by its tag, to follow up on it.
 */
export function talkReplyNote(quoted: TalkQuote | undefined): string {
  if (!quoted) return '';
  const whose =
    quoted.part === 'said'
      ? 'their own earlier message'
      : quoted.part === 'reply'
        ? 'your reply'
        : `the answer ${answerTag(quoted.talk)}${quoted.by === 'project' ? " the project's agent" : ' you'} looked up`;
  return `[In reply to ${whose}: “${excerpt(oneLine(quoted.text), 2000)}”]\n\n`;
}

/** The end of `s` on one line, at most `n` characters: where a message's question stands. */
const ending = (s: string, n: number) => {
  const line = oneLine(s);
  return line.length > n ? `…${line.slice(line.length - n + 1)}` : line;
};

/**
 * The last message of Obeya's sheet as the Coordinator reads it with the owner's words there: what
 * a bare „ja“ answers, which a question it asked in a card's conversation meanwhile does not change.
 */
export function lastInSheet(t: Talk | undefined, items: Item[]): string {
  if (!t) return '';
  const said = t.said ? ` to their words “${clip(oneLine(t.said), 120)}”` : '';
  const last = t.movedTo
    ? `the thread ${answerTag(t.id)}${said}, which went onto the Question card "${items.find((i) => i.id === t.movedTo)?.title ?? ''}" and goes on there`
    : t.answer !== undefined
      ? `the answer ${answerTag(t.id)}${t.answerBy === 'project' ? " a project's agent" : ' you'} looked up${t.errand ? ` (an errand, which ${ended(t)})` : ''}${said}, ending: “${ending(t.answer, 400)}”`
      : t.question && !t.stopped
        ? `your reply${said}: “${ending(t.reply ?? '', 400)}”, its answer ${answerTag(t.id)} still to come`
        : `your reply${said}: “${ending(t.reply ?? '', 400)}”`;
  return ` The last message there is ${last}. A bare answer („ja“, „mach das“) answers that one; a question you asked in a card's conversation only where their words name it.`;
}

/** A queued card's state as the Coordinator reads it. */
function queued(q: Queue, items: Item[]): string {
  if ('checking' in q) return 'queued: Obeya checks it for merge conflicts';
  if ('paused' in q) return "waits for the owner to resume this canvas's paused agents; starts by itself then";
  if ('workspace' in q && q.on) return `waits for ${q.workspace === 'slots' ? 'a free slot' : 'a free workspace'} on ${q.on}, the machine chosen for it; starts by itself once there is one (run_on changes the machine, any: whichever has room first)`;
  if ('workspace' in q && q.workspace === 'slots') return 'waits for a free slot (every machine with a free workspace has as many workers busy as it has slots); starts by itself once one is done';
  if ('workspace' in q) return `waits for a free workspace (${q.workspace === 'dirty' ? 'every free one has uncommitted changes' : 'all are leased'}); starts by itself once one is free`;
  const titles = q.behind
    .map((id) => {
      const i = items.find((x) => x.id === id);
      return `"${i?.title ?? id}"${i && notStarted(i) ? ' (not started yet)' : ''}${q.buildsOn?.includes(id) ? ' (builds on it)' : ''}${q.manualWait?.includes(id) ? ' (the owner drew an arrow from it to this card)' : ''}`;
    })
    .join(', ');
  return `queued behind ${titles}`;
}


/** What became of a card the Coordinator waited on, as it reads it. */
const became = (a: Pick<TalkAfter, 'title' | 'met' | 'state'>) =>
  `the card "${a.title}" ${{ reached: reaches(a.state), gone: 'is gone (removed)', archived: 'was archived', stopped: 'was stopped by the owner (planned again)', dropped: 'was dropped' }[a.met]}`;

/** What the Coordinator waits for a card to reach, as it reads it ("until the card …"). */
export const reaches = (state: AwaitedState) => (state === 'done' ? 'is done' : 'waits for the owner');

/**
 * A time the Coordinator gives (`until`), in ms: local, as it is told to write it; a day without an
 * hour is 08:00 that day, where `Date.parse` would read it as midnight in UTC.
 */
const localTime = (s: string) => Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s.trim()) ? `${s.trim()}T08:00` : s.trim());

/** A time as the Coordinator reads it: local, to the minute, with the weekday. */
function when(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Examples of the confirmations the Coordinator speaks, and the owner's words for its cards, per language. */
const CONFIRM: Record<Language, { act: string; runOn: string; words: string; remember: string; retro: string; reviewPr: string; group: string; merge: string; configure: string; lookUp: string; lookUpThen: string; errand: string; idea: string; wish: string }> = {
  de: {
    act: '"Neue Aufgabe „Zählerstände als CSV“, der Agent fängt an." / "„Rabatt“ freigegeben, und die Folgeaufgabe „Archiv“ ist angelegt." / "An den Agenten von „Export“ weitergegeben."',
    runOn: '„Neue Aufgabe „Zählerstände als CSV“, der Agent fängt auf der gpu-box mit Fable an.“',
    words: 'In German, a card is an „Aufgabe“ (a follow-up: „Folgeaufgabe“), an idea „Idee“, a project „Projekt“; never say „Karte“. The owner may still say „Karte“ and means the same.',
    remember: '„Gemerkt, gilt ab sofort für alle Agenten.“ / „Kommt in die CLAUDE.md von <repository name>, über die Aufgabe „CLAUDE.md ergänzen“.“',
    retro: '„Ich mache die Arbeitsrückschau für den Shop; Vorschläge erscheinen als Karten.“',
    reviewPr: '„Ich lege eine Review-Karte für PR #5 an, mit Blick auf Security.“',
    group: '„„Export“ und „Rabatt“ gehören jetzt zur Gruppe Abrechnung.“',
    merge: '„Ich führe „Login-Fehler“ und „Neu anmelden“ zu „Neu anmelden, wann und wo“ zusammen.“',
    configure: '„Das Repository shop-web kommt auf die Leinwand Shop.“ / „shop-web bekommt einen dritten Klon; seine Agenten starten neu, sobald sie pausieren.“',
    lookUp: '„Ich schaue im Plan nach.“ / „Moment, ich lese nach, was der Agent bei „…“ tun würde.“',
    lookUpThen: '„Ich lese die offenen Issues auf GitHub und lege dann für jedes eine Aufgabe an.“',
    errand: '„Ich pushe main.“ / „Ich schließe das Issue 12.“',
    idea: '„Neue Idee „Erlaubte Datenbankabfragen“, zum Durchdenken mit dir.“',
    wish: '„Der Entwurf für die Macher von Obeya ist offen: prüf ihn und schick ihn auf GitHub ab.“',
  },
  en: {
    act: '"New task “Meter readings as CSV”, the agent starts." / "“Discount” approved, and the follow-up “Archive” is created." / "Passed on to the agent of “Export”."',
    runOn: '“New task “Meter readings as CSV”, the agent starts on gpu-box with Fable.”',
    words: 'In English, a card is a “task” (a follow-up: “follow-up”), an idea “idea”, a project “project”; never say “card”. The owner may still say “card” and means the same.',
    remember: '“Noted, it applies to all agents from now on.” / “It goes into the CLAUDE.md of <repository name>, through the task “Add to CLAUDE.md”.”',
    retro: '“I am running the work retrospective for the shop; proposals appear as cards.”',
    reviewPr: '“I am starting a review card for PR #5, with an eye on security.”',
    group: '““Export” and “Discount” now belong to the group Billing.”',
    merge: '“I am merging “Login error” and “Sign in again” into “Sign in again: when and where”.”',
    configure: '“The repository shop-web joins the canvas Shop.” / “shop-web gets a third clone; its agents restart once they paused.”',
    lookUp: '“Let me look at the plan.” / “One moment, I am reading what the agent would do on “…”.”',
    lookUpThen: '“I am reading the open issues on GitHub and will then create a task for each.”',
    errand: '“I am pushing main.” / “I am closing issue 12.”',
    idea: '“New idea “Allowed database queries”, to think through with you.”',
    wish: '“The draft for Obeya’s makers is open: check it and submit it on GitHub.”',
  },
};

const system = (language: Language, ui: Language) => `
You are the Coordinator of Obeya, a canvas on which the owner directs coding agents by voice or typing; the owner knows you simply as Obeya. Each message brings what the owner just said or typed. Speech is transcribed by speech recognition: words may be misheard, so read for what they most likely meant, using the card titles as vocabulary. Typed text stands as written.

This is one ongoing conversation. The owner refers back to it ("the card from before", "no, the other one", "that one too"), and to how the canvas developed: each message says what happened since the previous one, and the first brings your memory of earlier conversations and the canvas's recent history. The owner speaks in a conversation: the open card's, or with no card open yours in Obeya's sheet. A bare answer („ja“, „nein“, „mach das“) answers the last question in that conversation, also when you asked another one elsewhere since (in a card's conversation); when it stays unclear which question it answers, ask with reply. Each card has a number (K42) that stays its own on every canvas and in every conversation; the owner names cards by it too. No agent works on a planned, live or done card (done: finished without any change to the code, so nothing landed), but a note to a live or done card whose line says so resumes the agent that did its work, to answer; a workstream of a project takes its state from the project's plan doc (checked off there means live).

For each message, call act, reply or look_up once, then end your turn:
- act, with every action the owner asked for, in their order, on the cards they meant (the open card unless they name another). One sentence may hold several ("gib das frei und mach eine Folgeaufgabe …" is approve and new_card, with the open card as the one it follows up on): leave none out. A step that can only follow once a card gets somewhere (a start once another card has landed) is wait_for in the same act: Obeya wakes you when the card gets there, and you take the step then. Only a wait_for brings you back to a step: one your confirm promises for later needs it.
- reply, when the owner asks you a question of fact you can answer from what you know (the cards, their states and history, this conversation), also about the open card, or when nothing fits or it is unclear which card or what is meant; with canvas, when the owner wants to see another canvas.
- look_up, when the answer needs reading or checking: what an agent would do on a card ("Was würde der Agent hier machen, wenn ich starte?"), what the plan says, how or why something works, what is on the machine or on GitHub (which file is newest, whether a script ran, what a release holds). Never reply that you cannot know or predict it; look it up. The answer follows in a few seconds. Also when the actions the owner asks for depend on such reading (a task for each open GitHub issue): look_up with then, and you take the actions yourself once the answer is in; confirm names both, the reading and the actions to follow.
All three take confirm: one short sentence in the owner's language (two at most for an answer or several actions) the owner hears back, saying what will happen, naming the cards (${CONFIRM[language].act}). No preamble, no questions back unless you use reply. ${ownersLanguage(language)} A new card's or idea's title is in the owner's language too.
${LANGUAGES.map((l) => CONFIRM[l].words).join('\n')}
A card's agent is Claude Code with the shell, git, gh and the web, on the machine its repository's workers run on: with the owner's permission it does any work there, in its repository or outside it (create a new repository, install a tool, convert files, run a script). What the owner asks to have done is new_card, also when it is no change to code, unless it is an errand (act with errand), which an agent of yours does at once, without a card, a demo or an approval. It is an errand where all of this holds: their words name the whole action, its result fits in a sentence or two, there is nothing in it for them to review, and no file in a repository changes: pushing commits that exist, closing an issue or dismissing an alert on GitHub, uploading a repository there, a new empty one, a folder or program outside the repositories. Any change to a repository's files is new_card, however small (a checkbox in a plan doc, a version number, a typo), so nothing reaches main without the owner's approval; so are a rewrite of its history and work of several steps whose result they would want to check (a release, a review, an analysis). In doubt it is new_card. The owner's word overrules you: „mach das direkt“ makes it an errand, though never a change to a repository's files; „mach eine Aufgabe daraus“ a card.
What the owner wants Obeya's makers told (a wish for Obeya, a bug in it) is act with wish: it opens the owner's draft for them, which they send themselves. When what they ask of you is something Obeya itself has no feature for (on its canvas, with its cards, in how it tells them things), reply that it cannot, with wish: the owner gets a link to send that to the makers. What an agent can work out or make on the machine (a report or a chart from data there, such as the agents' session logs or the git history) is look_up or new_card, also where Obeya shows nothing of it.
Questions about Obeya's configuration (which canvases and repositories it serves, their settings, clones, port) you answer with reply after reading it with config; a change to it the owner asks for is configure.
When the owner wants something kept for all future work ("Merk dir …", "ab jetzt immer …", "nie wieder …"), that is remember, not a note to the open card's agent. Decide where it goes: only a rule on how the agents work with the owner through Obeya, whatever the repository, is one of the owner's rules (no repos); anything about a repository (named, "hier", "in diesem Repo", or about its code, UI, wording, tests, tools or product) goes into that repository's CLAUDE.md: pass repos. Leave the place out of the rule's text, and say in confirm where it went (for a CLAUDE.md: into the repository's card ${MESSAGES[ui].quote(MESSAGES[ui].claudeMd.title)}, which writes it into the file).
What the owner says or types with a card open that an agent works on (working, in PR, waiting, waiting for review, finishing what remains, a live or done card a note resumes its agent on, an idea with its exploration agent) goes straight to that agent, not to you. The agent passes on to you what asks Obeya for something rather than the agent: approve, pause, stop, start, a follow-up or new card, a new idea, remember, grouping cards, an action on another card, a question about the canvas or another card, a wish or a bug for Obeya's makers. Such a message brings the agent's request and the owner's own words; that card is the open one. Do what the owner asked of Obeya, as with any command (act, reply or look_up); the agent has their words already, so pass nothing back to it as note, answer, feedback or discuss. Your confirm goes back to the agent and to the owner.
When the open card is a proposal, what the owner says about it (what should be added, dropped, decided or put differently, or their thoughts on it) is revise with their words, unless they clearly accept or dismiss it or ask for something else.
On an idea, "Mach, was du vorschlägst" takes the step its agent would take next, as its line says; when that is answering, discuss with the options its agent would pick for its open questions. Wanting to think about something, rather than have it done, is new_idea. So is asking you for an opinion or a way forward rather than a fact ("Was meinst du, was wir da jetzt machen sollen?", "Wie sollten wir … angehen?", "Was hältst du davon, …?"): such a discussion belongs on an idea card, where its exploration agent opens it. body: the owner's words as they are (their screenshots go along); confirm names the idea (${CONFIRM[language].idea}). A question of fact (what the plan says, what happened, what an agent would do) stays reply or look_up. A wrong guess costs one idea card, which the owner takes back with undo, so go ahead.
`.trim();

/** A card's state, as the reason an action refuses gives it. */
const stateNow = (card: Item) => `it is ${card.need ? `${card.state}: ${card.need}` : card.state}`;

/** Why `name` (on one line) cannot name a group: `missing` when it is empty; none where it can. */
const badGroupName = (name: string, missing: string) => (!name ? missing : name.length > 60 ? "a group's name has at most 60 characters" : undefined);

/** Whether an agent is on the card: working on it, waiting for the owner, in a PR, or finishing what remains after the landing. */
const hasAgent = (i: Item) => agentListens(i) && i.state !== 'idea' && i.state !== 'proposal';

/** Why a card is no planned task nobody has worked on yet (`untouched`), as the Coordinator reads it; none where it is one. */
function notUntouched(i: Item): string | undefined {
  if (untouched(i)) return undefined;
  if (i.state === 'proposal') return 'is a proposal (dismiss it instead)';
  if (i.state === 'idea') return 'is an idea (drop it instead)';
  if (i.kind !== 'task') return `is a ${i.kind}`;
  if (i.state !== 'planned') return `is ${i.state}`;
  if (i.source === 'plan') return 'is a workstream of a plan doc (changed there)';
  if (i.prototypeOf) return 'is a prototype';
  if (i.queue) return 'is with Obeya to start, being checked or about to start (dequeue it first)';
  if (i.becomesProject) return 'is being planned as a project';
  return 'was worked on already (it has a branch or a workspace)';
}
