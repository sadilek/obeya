// Questions the Coordinator looks up: what it cannot answer in its quick reading of a command (what
// an agent would do on a card, what the plan says, what a release holds) goes to an agent with a
// worker's tools that takes the time to read and check.
// A workstream's question goes to its project agent, any other to a thorough Coordinator turn. The
// answer comes later: in full in the log of the card that was open (else in the Coordinator's
// sheet), and summed up aloud.
// A look-up starts a thread: a follow-up on its answer resumes the same agent, which still has all
// it read and computed, and the thread's output directory holds the files its answers come with.
// The owner can move a thread onto a Question card of its own, where their words go straight to
// that agent.
// The same agent does errands: something small the owner wants done at once ("push"), which runs as a
// look-up does, its answer saying whether it is done.

import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import { oneAtATime } from '../core/one-at-a-time';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AnswerFile, AnswerRef, CardEvent, Errand, ErrandOutcome, Item, Talk, TalkRef } from '../core/types';
import { pausable, pausableNow } from '../core/card';
import { type Briefing, type Hear, INFORM_RULES, inform, Interrupted, type OwnerAnswer } from './advisor';
import { BadRequest, type Board, notPaused, pauseRefused, replyNote } from './board';
import { imageNote } from './images';
import type { ProjectAgents } from './project-agents';
import type { AgentRuntime, OnLimit } from './runtime';
import { TO_OBEYA } from './to-obeya';
import { describeTool, modelAnswer, ModelStop, SPOKEN } from './agent-lines';
import { clip, messageOf } from '../core/text';
import { AnswerWalkthrough, prepareWalkthrough, readWalkthrough, type Told, type Voicing, WALKTHROUGH_RULES } from './walkthrough';
import { isWalkthrough, type Walkthrough } from '../core/walkthrough';
import { writtenIn } from '../core/locale';
import type { Place } from '../core/layout';

export interface AnswerOptions {
  board: Board;
  runtime: AgentRuntime;
  /** The checkout the answer is read from: the card's repository, or the canvas's home. */
  pathFor: (card: Item | undefined) => string;
  /** The commands its settings ask before (`AgentSpec.askBefore`). */
  askBefore?: (card: Item | undefined) => string[];
  /** Where an errand about the card, or in the repository `repo`, is done: the owner's checkout, and what its settings ask before. */
  checkout: (card: Item | undefined, repo?: string) => { id: string; path: string; askBefore: () => string[] };
  /** The task the card's worker gets at its start. */
  startBrief: (card: Item) => string | undefined;
  /** The project agent of a project answers what is asked about it and its workstreams. */
  projectAgent: (project: Item) => Pick<ProjectAgents, 'inform'>;
  /** A thread's output directory, outside every repository. */
  dirOf: (thread: number) => string;
  /** The files of the owner's screenshots, by id; unknown ones are left out. */
  imageFiles?: (ids?: string[]) => string[];
  preferences?: () => string;
  /** The workers' permission mode, which the answering Coordinator turn runs in too. */
  permissionMode?: PermissionMode;
  /** The answer to an exchange is in: the Coordinator hears it with the owner's next command. */
  /** True where the answer is told in the conversation mode, which the owner listens to: no notice then. */
  onAnswer?: (talk: number, question: string, answer: string) => boolean | void;
  /** Passes on what the owner's words on a Question card ask of Obeya (`to_obeya`). */
  toObeya?: (cardId: string, request: string) => Promise<string>;
  /** The voice of walkthroughs: without it, answers come as text only. */
  voicing?: Voicing;
}

/** Log lines of a card the answering agent reads. */
const LOG_LINES = 25;

type Exchange = Talk & { about?: string; session?: string; thenPlace?: Place };

/**
 * A look-up whose agent reads now: the exchanges its answer answers (the one it began with, then
 * those whose words joined it), its session, the walkthrough it tells so far, and how it hears
 * more words while it reads (until its answer is given).
 */
interface Running {
  talks: number[];
  session?: string;
  files: AnswerFile[];
  /** It does an errand, or one joined it. */
  errand: boolean;
  hear?: Hear;
  /** Ends the look-up at once, for the owner's stop. */
  end: AbortController;
}
type By = 'coordinator' | 'project';

/** Words of the owner on a Question card its agent has not read yet. */
type Pending = NonNullable<ReturnType<Board['thread']>['pending']>[number];

/**
 * How a Question card's turn takes what the owner writes while its agent reads (`passOn`): the words
 * passed in that the agent has not got yet, by their first message, each with how to take it back
 * (`held`); and whether the turn waits for the agent's background work (`waiting`), which gets them at once.
 */
interface Listening {
  passOn: () => void;
  held: Map<number, () => boolean>;
  waiting: boolean;
}

/** What "Show as walkthrough" asked for: the walkthrough's thread and file, which the page that clicked plays once it can. */
export interface Asked {
  thread: number;
  file: string;
}

export class Answers {
  /** "Show as walkthrough": the walkthrough each exchange asked for, shown before its first slide. */
  private prepared = new Map<number, Told>();
  /** The same on a Question card: by the owner's words that asked for it. */
  private preparedOn = new Map<number, Told>();
  /** Exchanges being looked up, so a resume does not ask twice. */
  private busy = new Set<number>();
  /** The look-up whose agent reads in each thread now (`Running`). */
  private running = new Map<number, Running>();
  /** The turns of each thread, one after the other: two never run in one session at once. */
  private turns = new Map<number, Promise<unknown>>();
  /** Question cards whose agent is in a turn. */
  private reading = new Set<string>();
  /** Question cards whose agent is in a turn, each with how that turn takes what the owner writes meanwhile (`Listening`). */
  private listening = new Map<string, Listening>();
  /** Ends the running turn of a Question card's agent, for the owner's pause. */
  private turnEnds = new Map<string, AbortController>();
  /** Question cards whose agent the owner let go on after a pause: its next turn hears so. */
  private resumed = new Set<string>();
  /** Question cards whose agent a restart cut off: its next turn hears so. */
  private restarted = new Set<string>();
  /** Exchanges whose look-up the owner let go on after stopping it: it goes on in its session, which hears so. */
  private goingOn = new Set<number>();

  /** Its canvas stopped for good (`shutdown`): nothing more is looked up. */
  private closed = false;

  constructor(private o: AnswerOptions) {}

  /** The exchanges whose question is being looked up now, or waits for its turn: their agents are at work. */
  lookingUp(): { id: number; question: string }[] {
    return [...this.busy].flatMap((id) => {
      const q = this.o.board.sheet.exchange(id)?.question;
      return q ? [{ id, question: q }] : [];
    });
  }

  /** The canvas is deleted: the look-ups under way end at once, in the middle of a step if need be, and none waiting starts. */
  shutdown() {
    this.closed = true;
    for (const run of this.running.values()) run.end.abort();
  }

  /**
   * Looks up the question of an exchange with the Coordinator, or does its errand; a follow-up goes
   * on in its thread. `restarted`: Obeya's restart cut it off, so an errand may have happened in part.
   */
  lookUp(talkId: number, restarted = false) {
    if (this.closed || this.busy.has(talkId)) return;
    const t = this.o.board.sheet.exchange(talkId);
    // words joined to a later look-up are answered with it
    if (!t?.question || t.answer !== undefined || t.joinedInto || t.stopped) return;
    const thread = t.thread ?? t.id;
    const root = thread === t.id ? t : (this.o.board.sheet.exchange(thread) ?? t);
    // a thread on a Question card goes on there, with the card's agent
    const card = root.movedTo ? this.o.board.item(root.movedTo) : undefined;
    if (card?.kind === 'question') {
      if (!t.movedTo) this.o.board.sheet.moveThread(thread, card.id);
      if (!(this.o.board.thread(card.id).pending ?? []).some((p) => p.talk === talkId)) this.ask(card.id, this.wordsOf(t), { images: this.o.imageFiles?.(t.images), spoken: true, talk: talkId });
      return;
    }
    const follow = t.id !== thread;
    // words that go on with what is being looked up now go into that look-up
    if (follow && this.join(talkId, t, thread)) return;
    // words that go on with a look-up the owner stopped let it go on: its answer answers both
    // (the look-up the followed words went into, if they went into another)
    let stopped = follow && t.follows !== undefined ? this.o.board.sheet.exchange(t.follows) : undefined;
    while (stopped?.joinedInto) stopped = this.o.board.sheet.exchange(stopped.joinedInto);
    const goesOn = !!stopped?.stopped && !stopped.joinedInto;
    if (goesOn) this.absorb([stopped!.id], talkId, t, stopped!.session);
    // an errand of its own, or the one its words let go on
    const errand = t.errand ?? (goesOn ? stopped!.errand : undefined);
    this.busy.add(talkId);
    // a walkthrough the look-up began before a restart: the one it tells now takes its place
    const prepared = this.prepared.get(talkId);
    if (t.files?.length && !prepared) this.o.board.sheet.showFiles(talkId, []);
    const { by, about, project } = this.agentFor(root);
    const reading = t.cardId && this.o.board.item(t.cardId) ? t.cardId : undefined;
    // what it reads shows on the open card, as an exploration agent's reading does
    const onTool = (name: string, input: Record<string, unknown>) => {
      if (reading && !name.startsWith('mcp__')) this.o.board.log(reading, 'activity', by, describeTool(name, input, this.o.board.t));
    };
    // the session of the answer it continues, else the thread's latest; a thread moved onto a card that is gone has the card's
    const resume = follow ? (this.o.board.sheet.thread(thread).findLast((x) => x.session && x.id <= (t.follows ?? t.id))?.session ?? this.cardSession(root)) : undefined;
    const offer = stopped?.modelQuestion && stopped.stopped ? this.o.board.sheet.takeOffer(stopped.id) : undefined;
    const { change, message } = modelAnswer(t.said, offer);
    if (change) this.switchModel(thread, project, change.to);
    // looked up for an action: Obeya takes it with the answer, which brings what it needs
    const step = t.then ? stepNote(t.then) : '';
    const task = errand && this.errandNote(errand, about);
    const said = this.wordsOf(t);
    const fresh = `${this.message(this.wordsOf(root), root.question!, about, project, root.askedIn, root.errand && (follow ? `The errand, as you understood it then: ${root.errand.task}` : task))}${follow ? '' : step}`;
    // written in the project's sheet: Obeya did not read the words, so the agent passes on what asks Obeya
    const asked = t.askedIn ? { images: this.o.imageFiles?.(t.images) ?? [], from: t.askedIn } : undefined;
    // following up on a question not answered yet (Obeya restarted while words joined its look-up): it answers both
    const unanswered = follow && t.follows !== undefined && this.o.board.sheet.exchange(t.follows)?.answer === undefined;
    const question = t.askedIn ? undefined : t.question;
    const next = unanswered ? added(said, question, stopped?.stopped ? 'stopped' : 'restarted', task) : followUp(said, question, false, task);
    // what may have been done in part: an errand, or words straight to a project's agent that may hold one
    const acts = !!errand || !!t.askedIn;
    const letGoOn = this.goingOn.delete(talkId);
    const cutOff = acts && (restarted || letGoOn || (goesOn && !!stopped!.errand));
    const goOn = [offer ? message : next, cutOff ? ONCE : ''].filter(Boolean).join('\n\n') + step;
    // let go on after the owner stopped it: the session it read in goes on, and hears so
    // so does an errand a restart cut off, whose agent knows best how far it got
    const again = !t.session
      ? undefined
      : errand && (letGoOn || restarted)
        ? `${letGoOn ? STOPPED_ERRAND : RESTARTED_ERRAND}\n\nThe owner said: "${said}"\n\n${task}\n\n${ONCE}${step}`
        : letGoOn
          ? `${STOPPED_RESUMED}\n\n${t.askedIn ? `They wrote: "${t.said}"\n\n${ONCE}` : `The question, as Obeya understood it: ${t.question}`}${step}`
          : undefined;
    const first = cutOff ? `${fresh}\n\n${ONCE}` : fresh;
    // a session that began and broke off may have done part of it already
    const retold = (message: string, failed: boolean) => ({ message: acts && failed && !message.includes(ONCE) ? `${message}\n\n${ONCE}` : message, images });
    const images = (offer && !asked) || errand ? this.o.imageFiles?.(t.images) : undefined;
    // the exchanges this turn answers: its own, and those whose words join it while it reads; the last shows the answer
    const run: Running = { talks: [talkId], files: [], errand: !!errand, end: new AbortController() };
    const last = () => run.talks.at(-1)!;
    this.queue(thread, () => {
      // stopped while it waited for its turn, or its canvas was deleted meanwhile
      if (this.closed || this.o.board.sheet.exchange(last())?.stopped) return Promise.resolve();
      this.running.set(thread, run);
      return this.consult({
        thread,
        by,
        about,
        project,
        ...(asked ? { asked } : {}),
        model: change?.to ?? root.threadModel,
        images,
        ...this.placeOf(root, errand, about),
        errand: () => run.errand,
        onTool,
        onSession: (id) => {
          run.session = id;
          for (const x of run.talks) this.o.board.sheet.lookedUpIn(x, id);
        },
        onHearing: (hear) => (run.hear = hear),
        // under the question while the agent tells on, and in the log of the card it was asked on
        onShown: (files) => {
          run.files = files;
          this.o.board.sheet.showFiles(last(), files);
          if (reading) this.showLive(reading, 'say', by, thread, files);
        },
        ...(prepared ? { prepared } : {}),
        // under the question in the sheet, and in the conversation of the card it was asked on
        onLimit: (until, outage, again) => {
          this.o.board.waitsForLimit({ talk: last() }, until, outage);
          const t = this.o.board.t;
          if (reading && until !== undefined && !again) this.o.board.log(reading, 'state', 'obeya', (run.errand ? (outage ? t.answer.errandUnreachable : t.answer.errandLimited) : outage ? t.answer.unreachable : t.answer.limited)(t.when(until)));
        },
        signal: run.end.signal,
        ...(again
          ? {
              resume: t.session,
              message: again,
              fallback: () => retold(follow ? `${fresh}\n\n${this.history(thread)}\n\n${goOn}` : fresh, true),
            }
          : follow
            ? {
                resume,
                message: goOn,
                fallback: (failed) => retold(`${fresh}\n\n${this.history(thread)}\n\n${goOn}`, failed),
              }
            : { message: first }),
      })
        .catch((e): OwnerAnswer | Interrupted | ModelStop => 
          e instanceof Interrupted || e instanceof ModelStop ? e : { text: (run.errand ? this.o.board.t.answer.errandFailed : this.o.board.t.answer.failed)(messageOf(e)) },
        )
        .then((a) => {
          this.running.delete(thread);
          // stopped by the owner: no answer, and a walkthrough it began goes with the turn
          if (a instanceof Interrupted || a instanceof ModelStop) {
            this.o.board.waitsForLimit({ talk: last() }, undefined);
            this.o.board.sheet.showFiles(last(), []);
            if (reading) this.dropLive(reading, thread);
            this.o.board.sheet.stop(last(), true);
            if (a instanceof ModelStop) {
              const offer = a.offer(this.o.board);
              this.o.board.sheet.offerModel(last(), offer);
              this.o.board.notify({ talk: last(), ...(project ? { project: project.id } : {}), text: offer.question.text });
            }
            return;
          }
          const answered = this.o.board.sheet.exchange(last()) ?? t;
          // asked on another card than the words it began with, or in the sheet: the answer stands there
          const card = answered.cardId && this.o.board.item(answered.cardId) ? answered.cardId : undefined;
          if (reading && reading !== card) this.dropLive(reading, thread);
          this.deliver(answered.id, thread, by, answered.question ?? t.question!, { ...a, outcome: run.errand ? (a.outcome ?? UNTOLD) : t.askedIn ? a.outcome : undefined }, card, project);
        });
    }).finally(() => {
      for (const x of run.talks) this.busy.delete(x);
      this.prepared.delete(talkId);
    });
  }

  /**
   * The owner's words of the follow-up `t` go into the look-up still running in the thread, when they
   * follow up on what it looks up: its answer answers them too, and stands under them. False where
   * they come too late for it (its answer is given) or follow up on an answer given before.
   */
  private join(talkId: number, t: Exchange, thread: number): boolean {
    const run = this.running.get(thread);
    if (!run?.hear || t.follows === undefined || !run.talks.includes(t.follows)) return false;
    const about = this.agentFor(this.o.board.sheet.exchange(thread) ?? t).about;
    if (!run.hear(`${added(this.wordsOf(t), t.askedIn ? undefined : t.question, 'reading', t.errand && this.errandNote(t.errand, about))}${t.then ? stepNote(t.then) : ''}`)) return false;
    if (t.errand) run.errand = true;
    const before = [...run.talks];
    run.talks.push(talkId);
    this.busy.add(talkId);
    this.absorb(before, talkId, t, run.session);
    // a walkthrough it tells already plays under the latest words
    if (run.files.length) this.o.board.sheet.showFiles(talkId, run.files);
    return true;
  }

  /**
   * The exchanges `before` are answered with the answer to `talkId`, which goes on in their look-up
   * (`session`): the step an earlier question was looked up for is taken with that answer.
   */
  private absorb(before: number[], talkId: number, t: Exchange, session: string | undefined) {
    const sheet = this.o.board.sheet;
    const earlier = before.map((id) => sheet.exchange(id)).filter((x) => x?.then);
    if (earlier.length) {
      sheet.step(talkId, [...earlier.map((x) => x!.then!), ...(t.then ? [t.then] : [])].join('\n'), earlier[0]!.thenPlace ?? t.thenPlace);
      for (const x of earlier) sheet.step(x!.id, null);
    }
    const errand = t.errand ? undefined : before.map((id) => sheet.exchange(id)?.errand).findLast((e) => e);
    if (errand) sheet.passErrand(talkId, errand);
    sheet.join(before, talkId, session);
  }

  /**
   * The owner stops the look-up of an exchange's question before its answer came: its agent's
   * session ends at once, in the middle of a step if need be. It goes on once they let it
   * (`goOnWith`) or follow up on it.
   */
  stop(talkId: number) {
    const t = this.o.board.sheet.exchange(talkId);
    if (!t?.question || t.answer !== undefined || t.joinedInto || t.stopped || t.movedTo) throw new BadRequest('notLookingUp', 'nothing is being looked up for these words');
    const run = [...this.running.values()].find((r) => r.talks.includes(talkId));
    // at once, also where its agent has not begun (a project's agent busy with another thread, a turn
    // of its thread before it): it never starts then, and a restart meanwhile does not look it up again
    this.o.board.sheet.stop(run?.talks.at(-1) ?? talkId, true);
    run?.end.abort();
  }

  /** "Resume" on a look-up the owner stopped: it goes on where it stopped, in the session it read in. */
  goOnWith(talkId: number) {
    const t = this.o.board.sheet.exchange(talkId);
    if (!t?.stopped || t.joinedInto || t.modelQuestion) throw new BadRequest('notStopped', 'the look-up is not stopped');
    this.o.board.sheet.stop(talkId, false);
    this.goingOn.add(talkId);
    this.lookUp(talkId);
  }

  /**
   * The owner's words in a project's sheet: a question straight to its project agent, which Obeya
   * does not read first. In reply to a message there, it follows up on that message's thread, as a
   * follow-up in Obeya's sheet does. `images`: the screenshots' ids.
   */
  askProject(projectId: string, text: string, images: string[], replyTo?: TalkRef): number {
    const project = this.o.board.item(projectId);
    if (project?.kind !== 'project' || !project.plan) throw new BadRequest('invalid', 'not a project with a plan doc');
    const quoted = this.o.board.sheet.quote(replyTo);
    const prior = quoted && this.o.board.sheet.exchange(quoted.talk);
    const question = prior?.modelQuestion && prior.question ? prior.question : text;
    const talk = this.o.board.sheet.add(text, '', { lookUp: { question, about: projectId }, images, replyTo: quoted, askedIn: projectId });
    if (prior?.thread) this.o.board.followTalk(talk, prior.id);
    this.lookUp(talk);
    return talk;
  }

  /**
   * The owner's words to the agent of a Question card, maybe with screenshots and in reply to a
   * message of its conversation; `talk`: asked in Obeya's sheet as a follow-up of its thread, whose
   * exchange gets the answer too. Words that come while it reads go into the turn it is in, which
   * answers them too: the agent gets them with its next step, or at once while it waits for its
   * background work; once its answer is given, they go in with the next turn. `aloud`: said in the
   * conversation mode. `walkthrough`: the words are "Show as
   * walkthrough" on one of its answers: what the agent hears instead, and the walkthrough prepared.
   */
  ask(cardId: string, text: string, { images = [], spoken = false, aloud = false, replyTo, talk, walkthrough }: { images?: string[]; spoken?: boolean; aloud?: boolean; replyTo?: number; talk?: number; walkthrough?: { heard: string; prepared: Told; files: AnswerFile[] } }) {
    const card = this.questionCard(cardId);
    const e = this.o.board.log(cardId, 'talk', 'owner', text, { images, replyTo, unread: this.reading.has(cardId) && !this.listening.get(cardId)?.waiting && !talk });
    const quoted = replyTo ? this.o.board.quoted(cardId, replyTo) : undefined;
    const thread = this.o.board.thread(cardId);
    const { change, message } = modelAnswer(text, thread.offer);
    if (change) this.switchModel(thread.talk, this.agentFor(this.o.board.sheet.exchange(thread.talk)!).project, change.to);
    // "Show as walkthrough": the agent hears what the button asks, and the walkthrough's player shows
    // at once, unless its agent is in a turn, which may be telling a walkthrough of its own
    const said = walkthrough?.heard ?? `${replyNote(quoted, 'coordinator')}${message}${imageNote(images)}`;
    if (walkthrough) {
      this.preparedOn.set(e.id, walkthrough.prepared);
      if (!this.reading.has(cardId)) this.showLive(cardId, 'talk', this.agentFor(this.o.board.sheet.exchange(thread.talk)!).by, thread.talk, walkthrough.files);
    }
    // the errand Obeya read in them, passed on to the thread's agent
    const errand = talk ? this.o.board.sheet.exchange(talk)?.errand : undefined;
    const task = errand ? `\n\n${this.errandNote(errand, this.agentFor(this.o.board.sheet.exchange(thread.talk)!).about)}` : '';
    const pending = [...(thread.pending ?? []), { text: `${spoken ? `(${SPOKEN}:) ` : ''}${said}${task}${aloud ? `\n\n${ALOUD}` : ''}`, images, said: [e.id], ...(talk ? { talk } : {}) }];
    // the owner's words let a paused agent go on, with what it had not answered yet, and one about to pause read on
    if (card.paused) this.goOn(cardId);
    else if (card.pausing) this.o.board.pauseTakenBack(cardId);
    this.o.board.setThread(cardId, { thinking: true, pending, offer: undefined });
    this.listening.get(cardId)?.passOn();
    this.queue(thread.talk, () => this.cardTurn(card.id));
  }

  /**
   * The owner pauses the Question card's agent while it reads: its session ends at once, in the
   * middle of a step if need be. What it was asked stays pending, for when the owner resumes it or
   * asks more.
   */
  pause(cardId: string) {
    const card = this.questionCard(cardId);
    if (!pausableNow(card)) throw pauseRefused(card, true);
    this.halt(cardId);
    this.turnEnds.get(cardId)?.abort();
  }

  /**
   * The owner pauses the Question card's agent at a safe point (the card's pause, the canvas's): it
   * finishes the answer it reads for, and is paused then, before it reads for what was asked
   * meanwhile. One whose turn has not begun yet is paused at once.
   */
  pauseAtSafePoint(cardId: string) {
    const card = this.questionCard(cardId);
    if (!pausable(card)) throw pauseRefused(card, false);
    if (!this.reading.has(cardId)) return this.halt(cardId);
    this.o.board.pausing(cardId);
  }

  /** Pauses the agent: what it was asked and has not answered stays pending. */
  private halt(cardId: string) {
    this.o.board.paused(cardId);
    this.o.board.setThread(cardId, { thinking: false });
  }

  /** The owner lets the paused agent go on: it answers what it was asked. One about to pause after its answer reads on instead. */
  resume(cardId: string) {
    const card = this.questionCard(cardId);
    if (card.pausing) return this.o.board.pauseTakenBack(cardId);
    if (!card.paused) throw notPaused();
    this.goOn(cardId);
    const thread = this.o.board.thread(cardId);
    // the owner may have taken back all it was asked meanwhile
    if (!thread.pending?.length) return;
    this.o.board.setThread(cardId, { thinking: true });
    this.queue(thread.talk, () => this.cardTurn(cardId));
  }

  private goOn(cardId: string) {
    this.o.board.resumed(cardId);
    this.resumed.add(cardId);
  }

  /**
   * The owner takes back words the card's agent has not read: those for its next turn, or those
   * passed into the turn it is in that it has not got yet (its next step brings them). They leave
   * the conversation, and the agent never hears them. A follow-up asked in Obeya's sheet waits for
   * its answer there, so it stays.
   */
  unsay(cardId: string, id: number) {
    this.questionCard(cardId);
    const pending = this.o.board.thread(cardId).pending ?? [];
    const words = pending.find((p) => p.said.includes(id));
    const notHeld = new BadRequest('notHeld', 'the agent has read these words already');
    if (!words || words.talk || !this.o.board.unread(cardId, id)) throw notHeld;
    const held = this.listening.get(cardId)?.held;
    const back = held?.get(words.said[0]!);
    if (back && !back()) throw notHeld;
    held?.delete(words.said[0]!);
    this.o.board.setThread(cardId, { pending: pending.filter((p) => p !== words) });
    this.o.board.withdraw(cardId, id);
  }

  /** After a restart: questions still being looked up are looked up again, and Question cards answer what waited (not while paused). */
  resumeAll() {
    for (const i of this.o.board.items()) {
      if (i.kind !== 'question' || !i.thread?.thinking) continue;
      // about to pause after its answer, which the restart cut off: it stays paused, what it was asked pending
      if (i.pausing) {
        this.halt(i.id);
        continue;
      }
      if (this.o.board.thread(i.id).pending?.length) {
        this.restarted.add(i.id);
        this.queue(i.thread.talk, () => this.cardTurn(i.id));
      } else this.o.board.setThread(i.id, { thinking: false });
    }
    for (const id of this.o.board.sheet.lookingUp()) this.lookUp(id, true);
  }

  /**
   * "Show as walkthrough" on an answer of the sheet, or of a card's log (`on`: its card and message):
   * a looked-up answer's thread is asked to tell it as a walkthrough, as a follow-up; a direct
   * answer of the Coordinator's has no thread, so a look-up thread starts for it. Either comes as
   * the next answer, its player there at once. The voice loads meanwhile, so the walkthrough sounds
   * soon after its first slide.
   */
  showAsWalkthrough(talkId: number, on?: { card: string; ev: number }): Asked {
    const t = this.o.board.sheet.exchange(talkId);
    const follow = !!t?.thread && t.answer !== undefined;
    const direct = !!t && !t.question && !!t.replyOnly && !!t.reply && !t.undone;
    if (!t || !(follow || direct) || !this.o.voicing) throw new BadRequest('invalid', 'no text answer to tell as a walkthrough');
    // a thread on a Question card goes on there: its answers are asked for there
    if (follow && this.o.board.sheet.exchange(t.thread!)?.movedTo) throw new BadRequest('invalid', 'the thread goes on on its Question card');
    const words = this.o.board.t.answer;
    const told = follow ? t.answer! : t.reply!;
    const question = follow ? asWalkthrough(t.question ?? t.said, told) : asWalkthroughOf(t.said, told);
    const about = follow ? (t.about ?? null) : (t.about ?? t.cardId ?? null);
    // in the sheet, quoting the direct answer it tells; a follow-up shows the answer it continues
    const quote = !on && direct ? { talk: talkId, part: 'reply' as const } : undefined;
    const talk = this.o.board.sheet.add(words.walkthroughAsked, words.walkthroughReply, { card: on?.card, lookUp: { question, about }, replyTo: quote });
    if (follow) this.o.board.followTalk(talk, talkId);
    if (on) {
      this.o.board.log(on.card, 'say', 'owner', words.walkthroughAsked, { replyTo: on.ev });
      this.o.board.log(on.card, 'say', 'coordinator', words.walkthroughReply);
    }
    const thread = follow ? t.thread! : talk;
    const { by } = this.agentFor(this.o.board.sheet.exchange(thread)!);
    // its player stands there at once, at full size, until the first slide comes
    const { prepared, files } = this.prepare(thread, follow ? (t.question ?? t.said) : t.said || told, told);
    this.prepared.set(talk, prepared);
    this.o.board.sheet.showFiles(talk, files);
    if (on) this.showLive(on.card, 'say', by, thread, files);
    this.lookUp(talk);
    return { thread, file: files[0]!.name };
  }

  /**
   * "Show as walkthrough" on a message of a card's conversation: a Question card's answer is asked
   * of the card's agent, any other answer as in the sheet (`showAsWalkthrough`), the exchange found
   * by the answer's words.
   */
  showEventAsWalkthrough(cardId: string, ev: number): Asked {
    const card = this.o.board.item(cardId);
    const e = card ? this.o.board.event(cardId, ev) : undefined;
    if (!card || !e || e.author === 'owner' || !e.text || e.answer?.live) throw new BadRequest('invalid', 'no text answer to tell as a walkthrough');
    if (card.kind === 'question' && e.answer && e.answer.thread === card.thread?.talk) return this.showOnQuestionCard(card, e);
    const talk = e.answer
      ? this.o.board.sheet.thread(e.answer.thread).findLast((r) => r.answer === e.text)?.id
      : e.author === 'coordinator' && e.reply
        ? this.o.board.sheet.cardReply(cardId, e.text)
        : undefined;
    if (talk === undefined) throw new BadRequest('invalid', 'no text answer to tell as a walkthrough');
    return this.showAsWalkthrough(talk, { card: cardId, ev });
  }

  /** "Show as walkthrough" on an answer of a Question card: the owner's words to its agent, its player there at once. */
  private showOnQuestionCard(card: Item, e: CardEvent): Asked {
    if (!this.o.voicing) throw new BadRequest('invalid', 'no voice to tell a walkthrough');
    const thread = this.o.board.thread(card.id);
    // the words it answered: the owner's last before it, else the thread's question
    const question = this.o.board.events(card.id).findLast((x) => x.id < e.id && x.author === 'owner' && x.kind === 'talk')?.text ?? this.o.board.sheet.exchange(thread.talk)?.question ?? card.title;
    const { prepared, files } = this.prepare(thread.talk, question, e.text);
    this.ask(card.id, this.o.board.t.answer.walkthroughAsked, { replyTo: e.id, walkthrough: { heard: asWalkthrough(question, e.text), prepared, files } });
    return { thread: thread.talk, file: files[0]!.name };
  }

  /** The walkthrough "Show as walkthrough" asked for in the thread, named after `question`; the voice loads for the language `told` is written in. */
  private prepare(thread: number, question: string, told: string): { prepared: Told; files: AnswerFile[] } {
    // most likely the language of the answer it tells, which the title slide then names
    const language = writtenIn(told) ?? this.o.board.conversation();
    this.o.voicing!.warm(language);
    const dir = this.o.dirOf(thread);
    mkdirSync(dir, { recursive: true });
    const prepared = prepareWalkthrough(dir, question, language);
    return { prepared, files: [{ name: prepared.file.slice(dir.length + 1), caption: '' }] };
  }

  /**
   * A walkthrough of the thread as its player reads it, `playing` the slide it plays (`-1`: none),
   * which the voice speaks first what it needs of; `undefined` for none.
   */
  walkthrough(thread: number, name: string, playing?: number): Walkthrough | undefined {
    return readWalkthrough(this.o.dirOf(thread), name, this.o.voicing, playing);
  }

  /**
   * A walkthrough's first slide is there while its agent tells on: its answer shows in the card's
   * conversation with the player and no words yet, until the answer takes its place.
   */
  private showLive(cardId: string, kind: 'say' | 'talk', by: By, thread: number, files: AnswerFile[]) {
    this.dropLive(cardId, thread);
    this.o.board.log(cardId, kind, by, '', { answer: { thread, files, live: true } });
  }

  /** The answer of the thread that showed in the card's conversation before its words came, if one did. */
  private dropLive(cardId: string, thread: number) {
    for (const e of this.o.board.events(cardId)) if (e.answer?.live && e.answer.thread === thread) this.o.board.unlog(cardId, e.id);
  }

  /**
   * "Make it a card": the thread moves onto a Question card, near the card whose log holds it: the
   * question as its title, its exchanges as its conversation, the same agent going on. A thread that
   * moved before has its card, put back from the archive if need be. `errand`: for its errand to
   * become a task, so the card is titled by that.
   */
  toCard(thread: number, errand = false): Item {
    const rows = this.o.board.sheet.thread(thread);
    const root = rows[0];
    if (!root?.question || root.id !== thread) throw new BadRequest('invalid', 'no looked-up thread');
    if (root.movedTo && this.o.board.card(root.movedTo)) {
      const moved = this.o.board.row(root.movedTo);
      if (moved.archived_at) this.o.board.unarchive(root.movedTo);
      return this.o.board.card(root.movedTo)!;
    }
    const { by, about } = this.agentFor(root);
    const answered = rows.filter((r) => r.answer !== undefined);
    const files = answered.reduce((n, r) => n + (r.files?.length ?? 0), 0);
    const session = rows.findLast((r) => r.session)?.session;
    const title = (errand && rows.findLast((r) => r.errand)?.question) || root.question;
    const card = this.o.board.addQuestion(title, { talk: thread, answers: answered.length, files }, session, about?.repo, root.cardId ?? root.askedIn);
    for (const r of rows) {
      const words = this.wordsOf(r);
      if (words) this.o.board.log(card.id, 'talk', 'owner', words, { images: r.images, at: r.at });
      if (r.answer !== undefined) this.o.board.log(card.id, 'talk', r.answerBy ?? by, r.answer, { answer: answerRef(thread, r.files, r.continues, r.errand?.outcome), at: r.at });
    }
    this.o.board.sheet.moveThread(thread, card.id);
    return this.o.board.item(card.id)!;
  }

  /**
   * How an idea that was a Question card opens its discussion: with the thread, its files, and the
   * directory they are in.
   */
  opening(cardId: string): string {
    const { talk } = this.o.board.thread(cardId);
    return [
      'The owner looked a question up with Obeya and asked on, then chose to discuss it as an idea. The conversation so far, oldest first, is where this discussion starts:',
      this.o.board
        .events(cardId)
        .filter(inConversation)
        .map((e) => (e.author === 'owner' ? `The owner: "${e.text}"` : `Obeya: ${e.text}${fileList(e.answer?.files)}`))
        .join('\n\n'),
      `The files of its answers are in ${this.o.dirOf(talk)}. They have not said more yet. Look into it and open the discussion.`,
    ].join('\n\n');
  }

  /**
   * "Start as a task" on a Question card: its agent stops at once, in the middle of a step if need
   * be, and its session ends with the card's change. What it was asked and had not answered counts
   * as read: the task's worker gets it with the rest of the conversation (`questionTask`). A
   * follow-up asked in Obeya's sheet stops there.
   */
  release(cardId: string) {
    const pending = this.o.board.thread(cardId).pending ?? [];
    this.o.board.readNow(cardId, pending.flatMap((p) => p.said));
    for (const p of pending) if (p.talk) this.o.board.sheet.stop(p.talk, true);
    this.turnEnds.get(cardId)?.abort();
  }

  /** One turn of a Question card's agent: what the owner asked since its last answer, answered on the card. */
  private async cardTurn(cardId: string) {
    const card = this.o.board.item(cardId);
    const stored = card?.kind === 'question' ? this.o.board.thread(cardId) : undefined;
    const taken = [...(stored?.pending ?? [])];
    // paused while it waited for its turn: it goes on once the owner lets it
    if (!card || !stored || !taken.length || stored.offer || card.paused) return;
    const root = this.o.board.sheet.exchange(stored.talk);
    if (!root?.question) return;
    const { by, about, project } = this.agentFor(root);
    const words = taken.map((p) => p.text).join('\n\n');
    const heard = (p: { said: number[] }) => p.said.some((id) => taken.some((t) => t.said.includes(id)));
    const intro = this.message(root.said, root.question, about, project);
    const paused = this.resumed.delete(cardId);
    const cutOff = this.restarted.delete(cardId) && !!this.o.board.row(cardId).session_id;
    const resumed = paused || cutOff ? `${paused ? RESUMED : RESTARTED}\n\n` : '';
    /** Whether the turn does an errand Obeya passed on: the owner asked for it in the sheet. */
    const errand = () => taken.some((p) => p.talk && this.o.board.sheet.exchange(p.talk)?.errand);
    // "Show as walkthrough" among the words: its player shows already
    const asked = taken.flatMap((p) => p.said).filter((id) => this.preparedOn.has(id));
    const prepared = asked.length ? this.preparedOn.get(asked.at(-1)!) : undefined;
    this.o.board.readNow(cardId, taken.flatMap((p) => p.said));
    this.reading.add(cardId);
    // what the owner writes while the agent reads goes into this turn: with the agent's next step
    // (`hear`), or at once while it waits for its background work (`pass`); read once the agent has it
    let hear: Hear | undefined;
    let pass: ((text: string, images: string[]) => void) | undefined;
    const got = (p: Pending) => {
      taken.push(p);
      this.o.board.readNow(cardId, p.said);
    };
    const listen: Listening = {
      waiting: false,
      held: new Map(),
      passOn: () => {
        const more = (this.o.board.thread(cardId).pending ?? []).filter((p) => !heard(p) && !listen.held.has(p.said[0]!));
        if (!more.length) return;
        if (pass) {
          for (const p of more) got(p);
          return pass(meanwhile(more.map((p) => p.text).join('\n\n')), more.flatMap((p) => p.images));
        }
        // "Show as walkthrough" waits for the next turn, which tells the walkthrough prepared for it
        for (const p of more.filter((p) => !p.said.some((id) => this.preparedOn.has(id)))) {
          const back = hear?.(whileReading(p.text, p.images), () => {
            listen.held.delete(p.said[0]!);
            got(p);
          });
          if (back && !heard(p)) listen.held.set(p.said[0]!, back);
        }
      },
    };
    this.listening.set(cardId, listen);
    const end = new AbortController();
    this.turnEnds.set(cardId, end);
    let a: OwnerAnswer;
    try {
      a = await this.consult({
        thread: stored.talk,
        by,
        about,
        project,
        card: cardId,
        model: root.threadModel,
        images: taken.flatMap((p) => p.images),
        ...this.placeOf(root, undefined, about),
        errand,
        onTool: (name, input) => {
          if (!name.startsWith('mcp__')) this.o.board.log(cardId, 'activity', by, describeTool(name, input, this.o.board.t));
        },
        onSession: (id, model) => this.o.board.work(cardId, { session_id: id, model: model ?? null }),
        onLimit: (until, outage) => this.o.board.waitsForLimit({ card: cardId }, until, outage),
        onShown: (files) => this.showLive(cardId, 'talk', by, stored.talk, files),
        ...(prepared ? { prepared } : {}),
        resume: this.o.board.row(cardId).session_id ?? undefined,
        message: `${resumed}${followUp(words, undefined, true)}`,
        // with the words passed in meanwhile, which the session that failed had heard
        fallback: (failed) => ({
          message: `${intro}\n\n${this.history(stored.talk, cardId)}\n\n${followUp(taken.map((p) => p.text).join('\n\n'), undefined, true)}${failed ? `\n\n${ONCE}` : ''}`,
          images: taken.flatMap((p) => p.images),
        }),
        signal: end.signal,
        onWaiting: (p) => {
          pass = p;
          listen.waiting = !!p;
          listen.passOn();
        },
        // a fresh session in place of one that could not be resumed hears again what the other had not got
        onHearing: (h) => {
          hear = h;
          listen.held.clear();
          listen.passOn();
        },
      });
    } catch (e) {
      // paused: what it was asked stays pending, and a walkthrough it began goes with the turn
      if (e instanceof Interrupted) return this.dropLive(cardId, stored.talk);
      if (e instanceof ModelStop && this.o.board.item(cardId)?.kind === 'question') {
        this.dropLive(cardId, stored.talk);
        const offer = e.offer(this.o.board, cardId, by);
        this.o.board.setThread(cardId, { thinking: false, offer });
        this.o.board.notify({ cardId, text: offer.question.text, inTalk: true });
        return;
      }
      a = { text: (errand() ? this.o.board.t.answer.errandFailed : this.o.board.t.answer.failed)(messageOf(e)) };
    } finally {
      for (const id of asked) this.preparedOn.delete(id);
      this.reading.delete(cardId);
      this.listening.delete(cardId);
      if (this.turnEnds.get(cardId) === end) this.turnEnds.delete(cardId);
    }
    const text = clip(a.text, 12000);
    // the card may have become an idea meanwhile; the answer stands in its conversation all the same
    this.dropLive(cardId, stored.talk);
    // Obeya's reply to what the agent passed on stands there already, as the answer: the agent's
    // closing words fold under it, and nothing more comes up above the microphone
    const byObeya = a.passedOn !== undefined;
    const outcome = byObeya ? undefined : (a.outcome ?? (errand() ? UNTOLD : undefined));
    if (!byObeya) this.o.board.log(cardId, 'talk', by, text, { answer: answerRef(stored.talk, a.files, undefined, outcome) });
    else if (text) this.o.board.log(cardId, 'closing', by, text);
    const now = this.o.board.row(cardId).thread ? this.o.board.thread(cardId) : undefined;
    if (now) {
      const left = (now.pending ?? []).filter((p) => !heard(p));
      this.o.board.setThread(cardId, { ...(byObeya ? {} : { answers: now.answers + 1, files: now.files + (a.files?.length ?? 0) }), thinking: left.length > 0, pending: left });
    }
    // the owner asked it to pause once its answer was given: what was asked meanwhile waits for them to let it go on
    if (this.o.board.row(cardId).pausing) this.halt(cardId);
    if (!byObeya) this.o.board.notify({ cardId, text, inTalk: true });
    // words that came from the sheet get Obeya's reply there as their answer
    const answer = byObeya ? a.passedOn!.join('\n\n') : text;
    for (const p of taken) if (p.talk) this.answer(p.talk, root.question, answer, byObeya ? 'coordinator' : by, byObeya ? [] : a.files, outcome);
  }

  /**
   * Asks the thread's agent: a project's agent in its own session, else the look-up's session,
   * resumed when there is one. A session that cannot be resumed (its transcript is gone) is
   * replaced by a fresh agent that gets the thread so far (`fallback`).
   */
  private consult(c: {
    thread: number;
    by: By;
    about: Item | undefined;
    project: Item | undefined;
    message: string;
    resume?: string | undefined;
    model?: string;
    /** `failed`: a session was there, and broke off or could not be resumed. */
    fallback?: (failed: boolean) => { message: string; images?: string[] };
    card?: string;
    /** Where it works, and the commands its settings ask before (`placeOf`). */
    cwd: string;
    askBefore: () => string[];
    /** Whether the turn does an errand (`Briefing.errand`). */
    errand: () => boolean;
    images?: string[];
    /** Written in a project's sheet (`from`), straight to its project agent, with these screenshot files. */
    asked?: { images: string[]; from: string };
    signal?: AbortSignal;
    /** The turn waits for the agent's background work, or no longer (`Briefing.onWaiting`). */
    onWaiting?: Briefing['onWaiting'];
    /** The turn takes the owner's words while it reads (`Briefing.onHearing`). */
    onHearing?: Briefing['onHearing'];
    onTool: (name: string, input: Record<string, unknown>) => void;
    onSession: (id: string, model?: string) => void;
    /** Where it shows that it waits for the usage limit. */
    onLimit: OnLimit;
    /** The walkthrough of the answer has its first slide: its player shows before the answer's words. */
    onShown: (files: AnswerFile[]) => void;
    /** The walkthrough the owner asked for, showing already. */
    prepared?: Told;
  }): Promise<OwnerAnswer> {
    const dir = this.o.dirOf(c.thread);
    mkdirSync(dir, { recursive: true });
    const voicing = this.o.voicing;
    const told = voicing && new AnswerWalkthrough({ dir, checkout: this.o.pathFor(c.about), voicing, onShown: c.onShown, ...(c.prepared ? { prepared: c.prepared } : {}) });
    if (!told) return this.consulted(c, dir);
    // the walkthrough comes with the answer, first among its files
    return this.consulted(c, dir, told)
      .then((a) => {
        const shown = told.files();
        // a walkthrough is the one the agent told, never a file of that name it passes on
        const files = [...shown, ...(a.files ?? []).filter((f) => !isWalkthrough(f.name))];
        return { ...a, ...(files.length ? { files } : {}) };
      })
      .finally(() => told.finish());
  }

  private consulted(c: Parameters<Answers['consult']>[0], dir: string, told?: AnswerWalkthrough): Promise<OwnerAnswer> {
    const rules = told ? `\n\n${WALKTHROUGH_RULES}` : '';
    if (c.by === 'project') {
      const from = c.asked?.from;
      return this.o.projectAgent(c.project!).inform(c.project!, `${c.message}\n\n${filesNote(dir)}`, c.onLimit, {
        onTool: c.onTool,
        dir,
        errand: c.errand,
        ...(c.signal ? { signal: c.signal } : {}),
        ...(c.onWaiting ? { onWaiting: c.onWaiting } : {}),
        ...(c.onHearing ? { onHearing: c.onHearing } : {}),
        ...(c.asked ? { images: c.asked.images } : {}),
        ...(from && this.o.toObeya ? { toObeya: (request: string) => this.o.toObeya!(from, request) } : {}),
        ...(told ? { tools: [told.tool()], rules } : {}),
      });
    }
    const toObeya = c.card && this.o.toObeya ? this.o.toObeya : undefined;
    const ask = (message: string, images: string[] | undefined, resume?: string) =>
      inform({
        runtime: this.o.runtime,
        agent: c.model ? { harness: 'claude', model: c.model } : undefined,
        cwd: c.cwd,
        system: `You are the Coordinator of Obeya, a canvas on which the owner directs coding agents; the owner knows you simply as Obeya.\n\n${INFORM_RULES}${rules}${toObeya ? `\n\n${TO_OBEYA}` : ''}`,
        message: [message, filesNote(dir), this.o.preferences?.() ?? ''].filter(Boolean).join('\n\n'),
        dir,
        errand: c.errand,
        onTool: c.onTool,
        onSession: c.onSession,
        onLimit: c.onLimit,
        language: this.o.board.conversation(),
        ...(resume ? { resume } : {}),
        ...(images?.length ? { images } : {}),
        tools: told ? [told.tool()] : [],
        ...(toObeya ? { toObeya: (request: string) => toObeya(c.card!, request) } : {}),
        ...(this.o.permissionMode ? { permissionMode: this.o.permissionMode } : {}),
        askBefore: c.askBefore,
        ...(c.signal ? { signal: c.signal } : {}),
        ...(c.onWaiting ? { onWaiting: c.onWaiting } : {}),
        ...(c.onHearing ? { onHearing: c.onHearing } : {}),
      });
    const fresh = (failed = false) => {
      const f = c.fallback?.(failed) ?? { message: c.message, images: c.images };
      return ask(f.message, f.images);
    };
    if (!c.resume) return fresh();
    return ask(c.message, c.images, c.resume).catch((e) => {
      if (e instanceof Interrupted || e instanceof ModelStop) throw e;
      return fresh(true);
    });
  }

  /** A project shares its session across threads. Else the choice belongs to the
   * thread, separate from the worker the owner may start on a Question card. */
  private switchModel(thread: number, project: Item | undefined, model: string) {
    if (project) this.o.board.switchedTo(project.id, model);
    else this.o.board.sheet.threadModel(thread, model);
  }

  /** The owner's words of an exchange; for a step Obeya took up by itself, those it said it would take it after. */
  private wordsOf(t: Talk): string {
    const from = t.after?.from ?? t.answered;
    return t.said || (from !== undefined ? (this.o.board.sheet.exchange(from)?.said ?? '') : '');
  }

  /** What the agent hears of an errand it does now: the task, and the repository it is about with the owner's checkout. */
  private errandNote(errand: Errand, about: Item | undefined): string {
    const { id, path } = this.o.checkout(about, errand.repo);
    return `This is an errand, as your instructions describe them. What to do, as Obeya understood it: ${errand.task}\nWhere it is about a repository, that is ${id}, the owner's checkout of which is ${path}.\nDo it now, then call answer_owner once, with outcome.`;
  }

  /**
   * Where the thread's agent works: a thread that began with an errand in the owner's checkout, any
   * other where the repository is read, always the same for one thread (its session is kept by the
   * directory). The commands asked before are those of the repository of the errand done now.
   */
  private placeOf(root: Exchange, errand: Errand | undefined, about: Item | undefined): { cwd: string; askBefore: () => string[] } {
    const began = startsAsErrand(root);
    const now = errand ?? (began ? root.errand : undefined);
    return {
      cwd: began ? this.o.checkout(about, root.errand!.repo).path : this.o.pathFor(about),
      askBefore: now ? this.o.checkout(about, now.repo).askBefore : () => this.o.askBefore?.(about) ?? [],
    };
  }

  /** Who answers a thread: the project agent for a project or one of its workstreams, else a Coordinator turn, which also does the errands that begin one. */
  private agentFor(root: Exchange): { by: By; about: Item | undefined; project: Item | undefined } {
    const about = root.about ? this.o.board.item(root.about) : undefined;
    const project = about?.kind === 'project' ? about : about?.parent ? this.o.board.item(about.parent) : undefined;
    return { by: project?.plan && !startsAsErrand(root) ? 'project' : 'coordinator', about, project };
  }

  /** The session of the Question card a thread moved onto, archived or deleted since. */
  private cardSession(root: Exchange): string | undefined {
    if (!root.movedTo) return;
    try {
      return this.o.board.row(root.movedTo).session_id ?? undefined;
    } catch {
      return;
    }
  }

  /** One turn after the other in each thread; with none running, it starts at once. */
  private queue(thread: number, fn: () => Promise<unknown>): Promise<unknown> {
    return oneAtATime(this.turns, thread, fn);
  }

  /** `project`: the project whose agent answered, whose sheet shows the answer in full too. */
  private deliver(talkId: number, thread: number, by: By, question: string, a: OwnerAnswer, card: string | undefined, project: Item | undefined) {
    // all the answer was Obeya's reply to what the agent passed on, which the owner has seen: it answers the exchange too
    if (a.passedOn) return this.byObeya(talkId, thread, question, a.passedOn, card);
    const text = clip(a.text, 12000);
    const t = this.o.board.sheet.exchange(talkId);
    // in the log of the card that was open; with the thread moved onto a Question card meanwhile, there too
    const moved = t?.movedTo && this.o.board.item(t.movedTo)?.kind === 'question' ? t.movedTo : undefined;
    this.o.board.sheet.answer(talkId, text, by, a.files, a.outcome);
    // an answer to words that went into the look-up answers its question too: it continues nothing
    const ref = answerRef(thread, a.files, t?.addsTo ? undefined : t?.continues, a.outcome);
    if (card) {
      this.dropLive(card, thread);
      this.o.board.log(card, 'say', by, text, { answer: ref });
    }
    if (moved) {
      this.dropLive(moved, thread);
      this.o.board.log(moved, 'talk', by, text, { answer: ref });
      const s = this.o.board.thread(moved);
      this.o.board.setThread(moved, { answers: s.answers + 1, files: s.files + (a.files?.length ?? 0) });
    }
    const aloud = this.o.onAnswer?.(talkId, question, text);
    // above the microphone too, wherever the owner is by now, unless the conversation mode tells it; in full on the card or in the sheet
    if (!aloud) this.o.board.notify({ ...(card || moved ? { cardId: card ?? moved, inTalk: true as const } : { talk: talkId, ...(by === 'project' && project ? { project: project.id } : {}) }), text });
  }

  /**
   * The agent of an exchange's look-up passed on what the owner's words asked of Obeya and added no
   * answer: Obeya's reply, which the owner saw as it came, answers the exchange.
   */
  private byObeya(talkId: number, thread: number, question: string, replies: string[], card: string | undefined) {
    const text = clip(replies.join('\n\n'), 12000);
    if (card) this.dropLive(card, thread);
    this.o.board.sheet.answer(talkId, text, 'coordinator');
    this.o.onAnswer?.(talkId, question, text);
  }

  /** An exchange from the sheet answered on its thread's Question card. */
  private answer(talkId: number, question: string, text: string, by: By, files: AnswerFile[] = [], outcome?: ErrandOutcome) {
    this.o.board.sheet.answer(talkId, text, by, files, this.o.board.sheet.exchange(talkId)?.errand && outcome);
    this.o.onAnswer?.(talkId, question, text);
  }

  /** The thread so far, for an agent that starts afresh: the owner's words and the answers, with their files. */
  private history(thread: number, cardId?: string): string {
    const lines = cardId
      ? this.o.board
          .events(cardId)
          // words not read yet come with a later turn
          .filter((e) => inConversation(e) && !e.unread)
          .map((e) => said(e))
      : this.o.board.sheet
          .thread(thread)
          .flatMap((r) => [`The owner: "${r.said}"`, ...(r.answer !== undefined ? [`You: ${r.answer}${fileList(r.files)}`] : [])]);
    // the words being asked now come after it
    return `You answered the owner before, in a session that cannot be resumed. The conversation so far, oldest first:\n\n${lines.join('\n\n')}`;
  }

  private questionCard(id: string): Item {
    const i = this.o.board.item(id);
    if (!i) throw new BadRequest('unknownCard', 'unknown card');
    if (i.kind !== 'question') throw new BadRequest('notQuestion', 'the card is no Question card');
    return i;
  }

  /** `errand`: what stands for the question in a thread that began with one. */
  private message(said: string, question: string, about: Item | undefined, project: Item | undefined, askedIn?: string, errand?: string): string {
    const parts = askedIn
      ? [`The owner wrote to you in the project's sheet in Obeya, where your answer stands below their words: "${said}"`]
      : [`The owner said: "${said}"`, errand ?? `The question, as you understood it then: ${question}`];
    if (about && about.kind !== 'project') {
      const state = about.queue ? 'planned, queued' : about.need ? `${about.state}: ${about.need}` : about.state;
      parts.push(
        [
          `It is about the ${about.kind} "${about.title}"${about.label ? ` (workstream ${about.label} of the project "${project?.title ?? ''}")` : ''}, state ${state}.`,
          about.statusLine ? `Its last status line: ${about.statusLine}` : '',
          about.question ? `Its open question: ${about.question.text}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      );
      const brief = ['planned', 'proposal', 'working', 'waiting', 'inPr', 'approved'].includes(about.state) ? this.o.startBrief(about) : undefined;
      if (brief)
        parts.push(
          `${about.state === 'planned' || about.state === 'proposal' ? 'The task its worker would get if the owner started it now' : 'The task its worker got at its start'} (the worker also follows the repository's CLAUDE.md and docs):\n\n<task>\n${brief}\n</task>`,
        );
      const log = this.o.board
        .events(about.id)
        .filter((e) => e.kind !== 'activity')
        .slice(-LOG_LINES);
      if (log.length) parts.push(`The card's log, latest last:\n${log.map((e) => `- ${e.at.slice(0, 16)} ${e.author} (${e.kind}): ${clip(e.text, 300)}`).join('\n')}`);
    } else if (project) parts.push(`It is about the project "${project.title}".`);
    if (project?.plan) parts.push(`The project's plan doc: ${project.plan.file}.`);
    return parts.join('\n\n');
  }
}

/** What the agent hears when the owner goes on: in Obeya's sheet (with the question as Obeya understood it) or on the Question card. */
const followUp = (said: string, question: string | undefined, onCard: boolean, errand?: string) =>
  [
    onCard
      ? `The owner moved this conversation onto a card of its own, and goes on there; their words come to you directly:\n\n${said}`
      : `The owner follows up on your answer. They said: "${said}"`,
    ...(errand
      ? [errand]
      : [
          question ? `The question, as Obeya understood it: ${question}` : '',
          'Answer it the same way: read and check what you need (what you read and computed before is still yours), then call answer_owner once.',
        ]),
  ]
    .filter(Boolean)
    .join('\n\n');

/**
 * What the agent hears when the owner adds to what it looks up before it has answered: while it
 * reads, or (`restarted`) in a session resumed after Obeya restarted.
 */
const added = (said: string, question: string | undefined, when: 'reading' | 'restarted' | 'stopped', errand?: string) =>
  [
    when === 'reading'
      ? `While you look this up, the owner added to it. They said: "${said}"`
      : when === 'restarted'
        ? `Obeya restarted before you had answered. Meanwhile the owner added to what you were looking up. They said: "${said}"`
        : `The owner stopped you before you had answered. Stopping ended your session at once: whatever you had running was stopped with it (a command still running shows exit code 137). Now they go on with what you were looking up. They said: "${said}"`,
    errand ?? (question ? `The question now, as Obeya understood it: ${question}` : ''),
    when === 'reading' ? 'Take this into what you look up: your one answer (answer_owner) answers it too.' : 'Read and check what you need (what you read and computed before is still yours), then call answer_owner once.',
  ]
    .filter(Boolean)
    .join('\n\n');

/** What the agent hears of the step Obeya takes with its answer, when it was looked up for an action. */
const stepNote = (then: string) => `\n\nObeya takes this step itself once your answer is in: ${then}\nYour answer gives what the step needs.`;

/** What the agent of a Question card hears with its next step when the owner writes while it reads. */
const whileReading = (said: string, images: string[]) =>
  `While you read, the owner wrote on the card:\n\n${said}${images.length ? '\n\nThe screenshots named above come as files only here: read them to see them.' : ''}\n\nTake this into what you look up: your one answer (answer_owner) answers it too.`;

/** What the agent of a Question card hears when the owner writes while its turn waits for its background work. */
const meanwhile = (said: string) =>
  `While your background work runs, the owner wrote on the card; their words come to you at once:\n\n${said}\n\nYour answer (answer_owner, once, when you have it) answers these words too.`;

/** What an agent hears whose turn was cut off, or begun before in a session that is gone: what was done is not done again. */
const ONCE = 'Where something was to be done, some of it may have happened already: look at how things stand first, then do only what remains, so nothing happens twice. Where all of it happened, say so.';

/** What the agent of a Question card hears when the owner lets it go on after a pause. */
const RESUMED =
  'The owner paused you while you worked on your answer and has now let you go on. Pausing ended your session at once: whatever you had running was stopped with it (a command still running shows exit code 137). What they asked is still unanswered. ' +
  ONCE;

/** What a look-up's agent hears when the owner lets it go on after stopping it. */
const STOPPED_RESUMED =
  'The owner stopped you while you looked this up and has now let you go on. Stopping ended your session at once: whatever you had running was stopped with it (a command still running shows exit code 137). What they asked is still unanswered: read and check what you need (what you read and computed before is still yours), then call answer_owner once.';

/** What an errand's agent hears when the owner lets it go on after stopping it, or after Obeya restarted. */
const STOPPED_ERRAND =
  'The owner stopped you while you did this errand and has now let you go on. Stopping ended your session at once: whatever you had running was stopped with it (a command still running shows exit code 137).';
const RESTARTED_ERRAND = 'Obeya restarted while you did this errand, which ended your session at once: whatever you had running was stopped with it (a command still running shows exit code 137).';

/** What the agent of a Question card hears when a restart cut it off. */
const RESTARTED = `Obeya restarted while you worked on your answer, which ended your session at once: whatever you had running was stopped with it. What the owner asked is still unanswered. ${ONCE}`;

/** What the agent of a Question card hears with words said in the conversation mode, where nobody read what was recognised. */
const ALOUD =
  '(They said this in the conversation mode, where nobody read what was recognised. Should it have you do something that is hard to take back (a push, a deletion, something published), say with answer_owner what you would do and ask for their yes; do it once they gave it.)';

/** How an errand ended whose agent did not say. */
const UNTOLD: ErrandOutcome = { done: false };

/** Whether a thread began with an errand Obeya passed on; one the owner asked a project's agent for in its sheet stays with that agent. */
const startsAsErrand = (root: Talk) => !!root.errand && !root.askedIn;

/** Where the thread's files go, as every turn of it hears. */
const filesNote = (dir: string) =>
  `Your output directory for this conversation is ${dir}, outside every repository; it stays with the conversation, so what you wrote there before is there still, and earlier answers still show their files: leave those as they are and write a changed version under a new name. Files the owner asks for, or that help your answer, go there and never into a repository: a spreadsheet of the numbers, a chart or a page, the queries and scripts behind them, a draft as a document, whatever fits. Pass those the owner should see with answer_owner's files, each with a one-line caption; a page (HTML) or an image shows under your answer, any other file opens with the owner's app for it.`;

/**
 * What the agent of a thread is asked when the owner wants an answer of it as a walkthrough ("Show
 * as walkthrough"): that answer, which need not be its last.
 */
const asWalkthrough = (question: string, answer: string) =>
  `Tell this answer of yours as a walkthrough, as your instructions describe, rather than as text: the same content, walked through.\n\nThe question: ${question}\n\nYour answer:\n<answer>\n${clip(answer, 6000)}\n</answer>`;

/**
 * The same for an answer Obeya gave straight away, without looking anything up: the look-up that
 * tells it starts afresh, and checks what it walks through.
 */
const asWalkthroughOf = (said: string, answer: string) =>
  `${said ? `The owner said to Obeya: "${clip(said, 2000)}". Obeya answered straight away, without looking anything up:` : 'Obeya told the owner, without being asked:'}\n<answer>\n${clip(answer, 6000)}\n</answer>\n\nTell that answer as a walkthrough, as your instructions describe, rather than as text: the same content, walked through. Check what it says where you walk through how something works, and correct it where it is wrong.`;

const answerRef = (thread: number, files?: AnswerFile[], continues?: string, outcome?: ErrandOutcome): AnswerRef => ({
  thread,
  ...(files?.length ? { files } : {}),
  ...(continues ? { continues } : {}),
  ...(outcome ? { outcome } : {}),
});

const fileList = (files?: AnswerFile[]) => (files?.length ? `\n(files: ${files.map((f) => `${f.name} – ${f.caption}`).join('; ')})` : '');

/** Whether a line of a Question card's log is a message of its conversation: the owner's words or an answer. */
const inConversation = (e: CardEvent) => e.kind === 'talk' || (e.kind === 'say' && !!e.answer);

/**
 * What a task that was a Question card holds as its task: the conversation up to its start as a
 * task (the owner's words with their screenshots, the answers with their files) and the directory
 * those files are in (`dirOf`). Nothing for any other card. Free of the canvas's look-ups, so a
 * worker resumed as Obeya starts reads it before they are there.
 */
export function questionTask(board: Board, cardId: string, dirOf: (thread: number) => string, imageFiles?: (ids?: string[]) => string[]): string | undefined {
  const row = board.row(cardId);
  const thread = row.thread ? board.thread(cardId) : undefined;
  if (!thread?.tasked || row.kind !== 'task' || row.state === 'idea') return;
  const lines = board
    .events(cardId)
    .filter((e) => e.id < thread.tasked! && inConversation(e))
    .map((e) => {
      const shots = e.author === 'owner' ? (imageFiles?.(e.images) ?? []) : [];
      return `${e.author === 'owner' ? `The owner: "${e.text}"` : `Obeya: ${e.text}${fileList(e.answer?.files)}`}${shots.length ? `\n(screenshots: ${shots.join(', ')})` : ''}`;
    });
  // an errand that turned out larger: what it was to do, as Obeya understood it, beside the owner's few words
  const errand = board.sheet.thread(thread.talk).findLast((r) => r.errand)?.errand;
  return [
    errand
      ? `This card was something small the owner asked Obeya to do at once, without a task, then made a task: ${errand.task}${errand.outcome?.done ? '' : '\n\nIt was not done, or only in part: the conversation says how far it got. Look at how things stand, then do what remains.'}\n\nIts conversation, oldest first:`
      : 'This card was a question the owner looked up with Obeya and asked on, then made a task. Its conversation, oldest first:',
    lines.join('\n\n'),
    `The files of its answers are in ${dirOf(thread.talk)}.`,
  ].join('\n\n');
}

/** A message of a Question card's conversation, as an agent that starts afresh reads it. */
const said = (e: CardEvent) => (e.author === 'owner' ? `The owner: "${e.text}"` : `You: ${e.text}${fileList(e.answer?.files)}`);

/** How the Coordinator names an answer it looked up, to say which one the owner's words follow up on. */
export const answerTag = (talk: number) => `A${talk}`;
export const fromAnswerTag = (tag: string): number | undefined => {
  const m = /^A?(\d+)$/i.exec(tag.trim());
  return m ? Number(m[1]) : undefined;
};

/** A thread's output directory under Obeya's home: never in a repository, like demos. */
export const answersDir = (home: string, canvas: string, thread: number) => join(home, 'answers', canvas, String(thread));

