// Workers: one agent session per card, in a leased clone. Obeya is the mailbox between the
// worker and the owner; every exchange lands in the card's conversation.

import { z } from 'zod';
import type { CardDiff } from '../core/diff';
import { LANGUAGES } from '../core/locale';
import { MESSAGES, type Messages, type Pause } from '../core/messages';
import { changeSize, docImages, fileKind, isImage, normalPath, shownFiles } from '../core/files';
import { type Awaited, type MoveTo, type WorkerTurn, type ChangeSize, type Item, type Question, type RestartReason, type Share, type Snooze, type Spot, type SpotInput, type ChangeRoute, type UpstreamRef, type AdoptedPr, type ApproveResult } from '../core/types';
import { answering, askable, pausable, pausableNow, formatQuestion, handedOver, needsYou, stoppable } from '../core/card';
import { AGENT_EFFORTS, agentName, type AgentSetting, type CardAgent, cardAgentOf, type Harness, HARNESS_NAMES, HARNESSES, modelFits, storedModel } from '../core/agents';
import { cardEnv } from './card-mark';
import { findTranscript } from './transcript';
import type { CardLanding } from '../core/config';
import { BadRequest, type Board, notPaused, pauseRefused, replyNote } from './board';
import { fromJson, type ApproveAfter, type Detail, type AskedPermission, type Json, type HeldComment, type LandedState, type ModelSwitch, type PageHeard, type PausedState, type PrState, type Resolving, type Shipped, type Unheard, toJson } from './row';
import { decisionLog } from './advisor';
import { OBEYA_PLUGIN, placeIn } from './demo';
import { imageNote } from './images';
import { isPlanDoc, outsidePlanDir } from './repo';
import { type AgentEvent, type AgentSpec, appendSystem, BackgroundWait, atTime, LIMIT_LIFTED, LIMIT_MARGIN, limitLifts, OUTAGE_OVER, type OwnersWords, type PermissionAnswer, type PermissionRequest, sessionHarness, startingLater } from './runtime';
import { hostName, remote } from './hosts';
import { runAppCommand } from './app-command';
import { readSettingsAt, REPO_SETTINGS_FILE } from '../adapters';
import { type AdoptStart, BranchGone, type FileAt, type Lease, shortageOf, textOf } from './workspaces';
import { AdoptedBranches, adoptedPrName, adoptedPrState } from './adopted';
import { branchName } from './branches';
import { gitAsync, WorkspaceError } from './git';
import type { FolderWorkspaces, UndoReport } from './folder';
import type { CardRow, RowUpdate } from './db';
import { clip, messageOf } from '../core/text';
import { within } from '../core/late';
import { holdsNotes } from '../core/queue';
import { awaitsClone, goesOnElsewhere } from './items';
import { CardApps } from './card-app';
import { CardTimers } from './card-timers';
import { hasComments, ReviewCards } from './review-cards';
import { Revocations } from './revoke';
import { WorkerBriefing } from './worker-briefing';
import { appRunning, type Live, newLive, onlyApp } from './worker-live';
import { WorkerTools } from './worker-tools';
import { folderOf, sharesOf, type WorkerOptions } from './worker-options';
import { describeTool, modelAnswer, modelEvent, modelSwitched, permissionWhat, SPOKEN } from './agent-lines';
import { mergeBranch, mergeConflictHelp, takeoverNote } from './worker-texts';
import { AFTER_DONE, AFTER_LANDING, AFTER_RESTART, answerNote, regainedNote, UNPUSHED_LINK, FOLLOW_UP, FOLLOW_UP_FOLDER, ASK_FOR_LINK, failureText, hostResumed, IN_WORKTREE, LINK_DEMO, NOT_LANDED, PAUSE_STILL, PAUSE_TAKEN_BACK, pauseNotice, REPO_RESTARTED, RESTART_OFF, RESTARTED, RESUMED, restartNotice, restartWaits, ROUND_DEMO, RUNS_YOUR_CHANGE, sentence, SESSION_ENDED, spotNote, stillDue, wokeNote } from './worker-texts';

export type { WorkerOptions } from './worker-options';

/** The owner's comments on places in the demo video that go with their approval, as the worker reads them. */
export type Comments = { text: string; images: string[] };

/** The owner's answer as the log holds it: the options picked, then their own words. */
export const pickedAnswer = (picks: string[], words: string) => [picks.join(', '), words.trim()].filter(Boolean).join('\n\n');

/** Landed work's state once what it waited for (the restart) has happened. */
const settled = ({ restarts: _, waits: __, ...l }: LandedState): LandedState => l;



/**
 * Where a live card's landed work starts and ends, where both are known: `base..commit` is what it
 * changed. A fork's card whose work went to the original as a pull request is on the main branch
 * since the approval: what it changed is its pull request's, from where its branch started to the
 * head merged into the main branch last. Work landed on main whose card is in a pull request in
 * another repository is what landed.
 */
function landedAt(row: CardRow): { base: string; commit: string } | undefined {
  const up = row.state === 'inPr' || row.state === 'live' || row.state === 'waiting' ? fromJson(row.pr)?.upstream : undefined;
  if (up?.start && up.merged) return { base: up.start, commit: up.merged };
  // also while a card whose work landed on main is in a pull request in another repository
  const s = row.state === 'live' || fromJson(row.pr)?.onMain ? fromJson(row.shipped) : null;
  return s?.commit && s.base ? { base: s.base, commit: s.commit } : undefined;
}

/** What the card's row becomes when it is planned again, its worker stopped (`Workers.stop`, also where its repository does not run). */
export const PLANNED_AGAIN = { state: 'planned', need: null, detail: null, pr: null, approved_at: null, approve_after: null, paused: null, pausing: null, snoozed: null, app: null, awaits_clone: null } satisfies RowUpdate;

/** What the card's row becomes once landed work's worker is done (`Workers.finish`, also where its repository does not run). */
export const finishedRow = (row: CardRow): RowUpdate => ({
  landed: null,
  workspace: null,
  status_line: null,
  parked: null,
  paused: null,
  pausing: null,
  snoozed: null,
  app: null,
  // one in its pull request in another repository after its landing (stopped there) is over too
  ...(row.state === 'waiting' || row.state === 'inPr' ? { state: fromJson(row.landed)?.unchanged ? 'done' : 'live', need: null, detail: null } : {}),
});

/** What the card's row becomes where the owner's approval holds while its worker fixes what stands in the way of landing it. */
export const approvalKept = (row: CardRow): RowUpdate => ({ state: 'working', need: null, detail: null, status_line: null, approved_at: row.approved_at ?? new Date().toISOString() });

/** Which of the owner's approvals waits for the worker's reply, as its lines in the conversation name it. */
const approvalHow = (how: ApproveAfter) => (how.push ? 'push' : how.direct ? 'direct' : 'approve');

/** What the card's row becomes where its work is the owner's to approve again. */
export const ownersAgain = (row: CardRow): RowUpdate => ({ state: 'waiting', need: row.demo ? 'demo' : 'review', status_line: null, approved_at: null });

/**
 * The comments held back for the card's worker (`CardRow.held`) are held no more: they stand in the
 * conversation as read where they go now, never shown meanwhile as words waiting for a step. Returns them.
 */
export function releaseHeld(board: Board, cardId: string): HeldComment[] {
  const comments = fromJson(board.row(cardId).held) ?? [];
  if (!comments.length) return [];
  board.readNow(cardId, comments.map((h) => h.id));
  board.work(cardId, { held: null });
  return comments;
}

/**
 * The owner's words to the worker: their text, the screenshots they attached, whether they spoke
 * them, the message of the card's conversation they reply to and the place in the demo video they
 * are about.
 */
interface OwnerWords {
  text: string;
  images: string[];
  spoken: boolean;
  replyTo?: number;
  place?: Spot;
}

/**
 * The owner's `words` after the comments on the demo video still held back (`takeHeld`), which go
 * first, their frames and screenshots before the words' `images`.
 */
const heldFirst = (held: { text: string; images: string[] } | null, words: string, images: string[], verb: 'wrote' | 'answered' = 'wrote') => ({
  text: held ? `${held.text}\n\nThen they ${verb}:\n\n${words}` : words,
  images: [...(held?.images ?? []), ...images],
});

/** What the owner's words do to the worker at work: a paused one goes on with them. */
const goesOn = (card: Item) => (card.paused ? 'with which they let you go on' : 'it does not stop you; adjust your plan if it changes anything');

/** Why a snoozed worker wakes, where `deliver` wakes it: its time came (`timeUp`), or the card it waits on got there or no longer can (`met`). */
type Woken = { timeUp?: boolean; met?: Awaited };

/**
 * How `deliver` passes a message: as the owner's (`owner`), which lets a paused worker go on, with
 * the log's lines of their words it holds (`said`), and why it wakes a snoozed worker (`woke`).
 */
export type Delivery = { owner?: boolean; said?: number[]; woke?: Woken };

/** What holds of the owner's words on a handover. */
const STILL_AWAITS_APPROVAL = 'The card still waits for their approval of what you handed over; a change their words call for goes into a new handover';

/** The owner's words that go with a refused call (`PermissionAnswer`), in the order they wrote them. */
const withWords = (...said: (string | undefined)[]): { words?: string } => {
  const words = said.filter(Boolean).join('\n\n---\n\n');
  return words ? { words } : {};
};

/** Whether what waits for the worker is the owner's words, rather than news of Obeya's. */
const isOwners = (u: Unheard) => u.said.length > 0;

/** The same, where the owner approved with the answer (`answerFirst`); `approvalNote` tells a worker already at work on their words. */
const approvedWithAnswer = (how: 'approve' | 'direct' | 'push') =>
  `${how === 'push' ? 'With it, they had Obeya push your changes to the pull request' : how === 'direct' ? 'With it, they approved your work to go directly onto main' : 'With it, they approved your work'}: once you have taken in their answer and replied (a change it calls for goes into a new handover), and your turn is over, Obeya carries that out with your work as it stands then, without asking them again. Should you ask them something instead, it lapses, and the card waits for them. Their answer`;

/** What `f` returns; a workspace it cannot have is the request's error. */
function asBadRequest<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof WorkspaceError) throw new BadRequest(e.code, e.message);
    throw e;
  }
}

/** `asBadRequest` for what settles later. */
async function asBadRequestAsync<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof WorkspaceError) throw new BadRequest(e.code, e.message);
    throw e;
  }
}

function pageHeardOf(share: Share | undefined): PageHeard {
  if (share?.state === 'publishing') return { page: 'going' };
  if (share?.state === 'shared' && share.url) return { page: 'online', url: share.url, ...(share.stale ? { stale: true as const } : {}) };
  return { page: 'none' };
}

/** A restart that waits for workers to finish their turns: why, and when it goes ahead at the latest. */
export interface DueRestart {
  reason: RestartReason;
  deadline: number;
  /** Only the agents of these workers' repository restart, for a change to its configuration; Obeya runs on. */
  repo?: boolean;
}

/** What the worker pauses for, as the card's log says it. */
const pauseOf = (due: DueRestart): Pause => (due.reason === 'stop' ? 'stop' : due.repo ? 'repo' : 'restart');

/** The owner may pause the demo video for a while; a browser gone away leaves no other sign. */
const HOLD_GRACE = 10 * 60_000;
/** Closing the card with "Approve" also ends the watching: the approval takes the comments then. */
const RELEASE_DELAY = 1500;
/** Whether the card's status line is the one it shows while its worker waits for a usage limit or an outage, in either language. */
/** The model and effort the owner picked for "Continue with …" (`AgentSetting` from the page), on the harness `on` it moves to. */
function pickedOn(pick: unknown, from: Harness): AgentSetting {
  const p = (pick && typeof pick === 'object' ? pick : {}) as Record<string, unknown>;
  const on = HARNESSES.find((h) => h === p.harness && h !== from);
  if (!on) throw new BadRequest('invalid', `the agent that takes over runs on another harness than ${from}`);
  if (typeof p.model !== 'string' || !modelFits(on, p.model)) throw new BadRequest('invalid', 'model is not one that harness takes');
  const effort = AGENT_EFFORTS.find((e) => e === p.effort);
  if (!effort) throw new BadRequest('invalid', `effort must be one of ${AGENT_EFFORTS.join(', ')}`);
  return { harness: on, model: storedModel(on, p.model), effort };
}

const limitLine = (line: string | null | undefined) => !!line && LANGUAGES.some((l) => line.startsWith(MESSAGES[l].worker.limitStatus) || line.startsWith(MESSAGES[l].worker.outageStatus));

/** How often Obeya asks whether a machine whose connection was lost answers again. */
const RECONNECT_MS = 30_000;

/** How long a worker asked to pause at a safe point has for it at most, as a due restart waits for it. */
const PAUSE_LIMIT = 15 * 60_000;

/** How long taking a card's workspace waits for its ended session to finish its step before git keeps its work. */
const EVICT_SESSION_WAIT = 30_000;

export class Workers {
  private live = new Map<string, Live>();
  /** Cards whose approved work is landing: the server answers meanwhile, but approving again is refused, and a restart waits. */
  private landing = new Set<string>();
  /** Cards approved while git tells what the approval does (`approve`), or while a review card's pull request is pushed to and merged (`mergeContribution`): a restart waits for them too. */
  private approving = new Set<string>();
  /** Merged cards whose branch git reads the added plan docs of: their workspace goes once it has (`finish`). */
  private reading = new Map<string, Promise<void>>();
  /**
   * Cards whose workspace git is making ready before their worker goes on (`whenReady`), with the
   * machine it is on: the server answers meanwhile, the card holds a slot there, and a restart waits.
   */
  private preparing = new Map<string, { host: string | null; done: Promise<void> }>();
  /** Whether these workers were shut down: a workspace made ready afterwards starts no worker. */
  private shut = false;
  /** Bumped whenever a card's work starts, stops or ends: replies and tool calls from before are stale. */
  private generation = new Map<string, number>();
  /** The last run handed out to a card (`bump`). */
  private runs = 0;
  /** The restart that waits for workers, if one does. */
  private restart: DueRestart | null = null;
  /** Cards whose session on another machine was cut off, waiting for that machine to answer again. */
  private reconnecting = new CardTimers();
  /** When Obeya pauses at once a worker that the owner asked to pause at a safe point, by card. */
  private pausing = new CardTimers();
  /** Tool calls the owner allowed after the session that asked was gone (a restart), by card: each runs once, without asking again. */
  private granted = new Map<string, Set<string>>();
  /** Whether settling the leases is due once the change at hand is through (`settleLater`). */
  private settling = false;
  /** Worktrees their cards are done with that still hold uncommitted changes: they stay (`settleLeases`). */
  private kept = new Set<string>();
  /**
   * Workspaces git is freeing now (a landed card's, a discarded prototype's, one its card is done
   * with), by path, with the card that held them: the server answers meanwhile, and a restart waits.
   */
  private freeing = new Map<string, { card: string; done: Promise<void> }>();
  /** Cards whose clone the owner is taking from them (`evict`) while git keeps their work there: they do not start meanwhile. */
  private evicting = new Set<string>();
  /** Cards with comments on places in the demo video held back: when they go to the worker without the owner's sign. */
  private holding = new CardTimers();

  /** Ends the subscription to the board's changes. */
  private unwatch: () => void;
  private unlimits?: () => void;
  private unlifts?: () => void;
  /** What the card's worker is told before it does anything: its instructions and its task. */
  private brief: WorkerBriefing;
  /** The app in the card's workspace while its worker is away from it. */
  private apps: CardApps;
  /** Review cards: the contributor's pull request, its findings, push and merge. */
  private reviews: ReviewCards;
  /** The tools the card's worker calls. */
  private tools: WorkerTools;
  /** Taking back the owner's approval: a pull request closed, landed work reverted. */
  private revocations: Revocations;
  /** Tasks on a branch of the owner's that existed before them, and its pull request. */
  private adopted: AdoptedBranches;

  constructor(private o: WorkerOptions) {
    this.apps = new CardApps(o, { busy: (id) => !!this.live.get(id)?.busy, sameRun: (id) => this.sameRun(id), shut: () => this.shut });
    this.reviews = new ReviewCards(o, {
      sameRun: (id) => this.sameRun(id),
      approving: this.approving,
      card: (id) => this.card(id),
      deliver: (id, text, images, o) => this.deliver(id, text, images, o),
      unheard: (id) => this.unheard(id),
      unheardBut: (id, prefix) => this.unheardBut(id, prefix),
      unheardWith: (id, text, o) => this.unheardWith(id, text, o),
      untell: (id, prefix) => this.untell(id, prefix),
      held: (id) => this.held(id),
      holdOff: (id) => this.holding.clear(id),
      releaseSoon: (id) => this.releaseLater(id, this.o.releaseDelay ?? RELEASE_DELAY),
      approvalComments: (id) => this.approvalComments(id),
      merged: (id, commit, note, comments) => this.merged(id, commit, note, comments),
      resumeFinished: (...args) => this.resumeFinished(...args),
      toOwner: (id, q) => this.toOwner(id, q),
      refuseAsked: (id, why) => this.refuseAsked(id, why),
    });
    this.revocations = new Revocations(o, {
      landing: this.landing,
      sameRun: (id) => this.sameRun(id),
      card: (id) => this.card(id),
      deliver: (id, text, images, o) => this.deliver(id, text, images, o),
      tellLater: (id, text) => this.tellLater(id, text),
      inTurn: (id) => !!this.live.get(id)?.busy,
      end: (id) => this.end(id),
      bump: (id) => this.bump(id),
      removeTree: (path) => this.removeTree(path),
      free: (id) => this.freeWorkspace(id),
      freed: async (id) => {
        await this.reading.get(id)?.catch(() => {});
        await Promise.all([...this.freeing.values()].filter((f) => f.card === id).map((f) => f.done));
      },
    });
    this.adopted = new AdoptedBranches(o);
    this.brief = new WorkerBriefing(o, { prSource: (c) => this.reviews.prSource(c), proposalBoards: () => this.tools.proposalBoards() });
    this.tools = new WorkerTools(o, {
      liveOf: (id) => this.live.get(id),
      somethingWaits: (id) => this.unheard(id).length > 0,
      toOwner: (id, q) => this.toOwner(id, q),
      diff: (id, full) => this.diff(id, full),
      changedFiles: (id) => this.changedFiles(id),
      showsFiles: (id) => this.showsFiles(id),
      close: (id, by) => this.close(id, by),
      inWorktree: (id) => this.inWorktree(id),
      offerApp: (id, url) => this.apps.offer(id, url),
      landingOf: (id) => this.landingOf(id),
      reviews: this.reviews,
      brief: this.brief,
    });
    // what a worker does shows on its card while it is in a turn, and only then can it be paused
    o.board.showTurns(() => this.turnsShown());
    // a card whose worker waits for a limit offers to go on elsewhere as soon as the other harness can take over
    this.unlimits = o.limits?.onChange(() => {
      if ([...this.live.values()].some((l) => l.limited !== undefined)) o.board.changed();
    });
    // and goes on at once when the limit lifts before its time (the owner reset it)
    this.unlifts = o.limits?.onLift?.((harness, host) => this.limitLifted(harness, host));
    // a forward to a card's app ends once the card no longer offers it: cleared, parked, its workspace gone
    this.unwatch = o.board.onChange(() => {
      // a forward to a card's app ends once the card no longer offers it: cleared, parked, its workspace gone
      this.apps.unforwardGone();
      this.forget();
      this.settleLater();
    });
  }

  /** What is kept by card goes once its card is deleted or archived: the maps would otherwise grow for the life of the process. */
  private forget() {
    const maps = [this.generation, this.apps.tried, this.granted];
    const ids = [...new Set(maps.flatMap((m) => [...m.keys()]))];
    if (!ids.length) return;
    // one look at the rows alone: reading the items here would make the board's own notes on them earlier
    const gone = new Set(this.o.board.gone(ids));
    for (const m of maps) for (const id of gone) m.delete(id);
  }

  /** The folder without git the cards work in, where the repository is one (design: Folders without git). */
  private get folder(): FolderWorkspaces | null {
    return folderOf(this.o);
  }

  /** Whether a video demo here may go to a page for colleagues, which the worker then writes. */
  private get shares(): boolean {
    return sharesOf(this.o);
  }

  // ---------------------------------------------------------------- owner actions

  /**
   * Starts the card's worker. The card is at work at once, its workspace taken; the worker starts
   * once git has made that ready, which the promise waits for. Refusals (`notPlanned`, no workspace
   * free) throw at once; where the clone it took turns out not to be clean and no other is, the card
   * is planned again and the promise rejects with that shortage.
   */
  start(cardId: string): Promise<void> {
    const card = this.card(cardId);
    if (card.kind === 'project') throw new BadRequest('project', 'a project is worked on through its workstreams');
    if (card.state !== 'planned') throw new BadRequest('notPlanned', 'only a planned card can be started');
    if (this.evicting.has(card.id)) throw new BadRequest('evicting', 'its workspace is being given to another card');
    // once work has begun the branch stays the card's, whatever the title says now
    const row = this.o.board.row(card.id);
    // a workstream planned again after a part landed: the branch of that part may still be in a clone
    const shipped = fromJson(row.shipped);
    // a branch of the owner's the task works on, before its first start: the card's from then on
    const adopted = row.branch ? null : fromJson(row.adopted);
    const branch = row.branch ?? adopted?.branch ?? `${branchName(card.title, card.id)}${shipped ? `-${shipped.commit?.slice(0, 7) ?? 'rest'}` : ''}`;
    // a fork's card that starts on the original's main branch: its newest state, the fork's copy of it brought forward on the way
    const up = card.upstream && !row.branch && !adopted ? this.o.upstream?.() : undefined;
    let startedAt: string | null = null;
    const start =
      up && this.o.workspaces.upstreamStart
        ? async () => {
            const r = await this.o.workspaces.upstreamStart!(up.ref);
            startedAt = r?.start ?? null;
            if (r) this.o.board.log(card.id, 'state', 'obeya', this.o.board.t.worker.upstreamStarted(up.name, up.branch, r.start.slice(0, 7), r.mirror));
            return startedAt;
          }
        : undefined;
    // the owner's branch: the newer of the checkout's copy and origin's, the checkout's brought forward on the way
    let adoptedAt: AdoptStart | null = null;
    const adopt =
      adopted && this.o.workspaces.adoptStart
        ? async () => {
            adoptedAt = await this.o.workspaces.adoptStart!(adopted.branch);
            if (adoptedAt) this.o.board.log(card.id, 'state', 'obeya', this.o.board.t.worker.adoptedStarted(adopted.branch, adoptedAt.start.slice(0, 7), adoptedAt.diverged));
            return adoptedAt?.start ?? null;
          }
        : undefined;
    const { path, ready } = asBadRequest(() => this.o.workspaces.lease(card.id, branch, { from: row.kept_in, ...onMachine(card), ...(start ? { start } : {}), ...(adopt ? { adopt } : {}) }));
    this.bump(card.id);
    // the run before is not resumed, but the work retrospective still reads it
    if (row.session_id) this.o.board.log(card.id, 'state', 'obeya', this.o.board.t.worker.restarted(this.o.board.t.worker.earlierRun(row.session_id)));
    // a review card's pull request is watched from the start, afresh
    const contribution = fromJson(row.contribution);
    const pr = contribution ? toJson<PrState>({ url: contribution.url, number: contribution.number, seen: [], reported: [] }) : null;
    // a fresh session knows of no app that was stopped
    this.o.board.work(card.id, { state: 'working', need: null, detail: null, status_line: null, workspace: path, branch, session_id: null, pr, approved_at: null, approve_after: null, parked: null, paused: null, pausing: null, snoozed: null, app: null, awaits_clone: null });
    const t = this.o.board.t.worker;
    this.o.board.log(card.id, 'state', 'obeya', this.folder ? t.startedInFolder : contribution ? t.reviewStarted(contribution.number, contribution.author) : t.started(branch));
    const launch = (headProblem?: string | null) =>
      this.launch(card.id, this.brief.briefing(card, branch, !!row.branch, headProblem, up && startedAt ? { up, start: startedAt } : undefined, adoptedAt ?? undefined), undefined, this.brief.taskImages(card));
    return this.whenReady(
      card.id,
      ready,
      () => {
        // the branch is in this workspace now
        if (row.kept_in) this.o.board.work(card.id, { kept_in: null });
        // a review card's workspace stands on the pull request's head before its worker starts
        if (contribution) this.reviews.onPrHead(card.id, branch, contribution, launch);
        else launch();
      },
      // planned again, as before the start
      () => this.o.board.work(card.id, { state: 'planned', workspace: null, branch: row.branch, paused: null, pausing: null, snoozed: null }),
      true,
    );
  }

  /**
   * Runs `go` (the worker starts, or goes on) once git has made the card's workspace ready
   * (`Lease.ready`; at once when it is), unless the card was stopped, snoozed or started anew
   * meanwhile; until then its status line says that its workspace is being prepared. Where git
   * fails, `undo` puts the card back as it was, whatever came meanwhile, as long as the card still
   * names the workspace, and its conversation says why. `queues`: where no clean clone was left, the
   * promise rejects with the shortage instead, for the Coordinator to queue the card as when there is
   * none at once.
   */
  private whenReady(cardId: string, ready: Promise<string> | null, go: () => void, undo: () => void, queues = false): Promise<void> {
    if (!ready) {
      go();
      return Promise.resolve();
    }
    const still = this.sameRun(cardId);
    const line = this.o.board.t.worker.preparingWorkspace;
    const path = this.o.board.row(cardId).workspace;
    const settle = (then: () => void, always = false) => {
      if (this.preparing.get(cardId)?.done === waited) this.preparing.delete(cardId);
      // Obeya stopped meanwhile: a new run takes the card on
      if (this.shut) return;
      // a deleted card keeps its row, to be restored
      if (this.o.board.row(cardId).status_line === line) this.o.board.work(cardId, { status_line: null });
      else this.o.board.changed();
      // what was given back meanwhile (the card deleted, say) is freed now
      this.settleLater();
      if (!(always ? this.o.board.item(cardId) : still())) return;
      try {
        then();
      } catch (e) {
        console.error(`starting the worker of ${cardId}:`, e);
        this.o.board.log(cardId, 'error', 'obeya', messageOf(e));
      }
    };
    const done: Promise<void> = ready.then(
      (at) => {
        // the clone it was given had uncommitted changes when git looked again: it holds the one that took its place,
        // also where it was snoozed or started anew meanwhile
        if (at !== path && !this.shut && this.o.board.row(cardId).workspace === path) this.o.board.work(cardId, { workspace: at });
        settle(go);
      },
      (e: unknown) => {
        const short = queues && e instanceof WorkspaceError && !!shortageOf(e.code);
        let undone = false;
        settle(() => {
          if (this.o.board.row(cardId).workspace !== path) return;
          undo();
          undone = true;
          if (!short) this.o.board.log(cardId, 'error', 'obeya', this.o.board.t.worker.workspaceFailed(messageOf(e)));
        }, true);
        if (short && undone) throw new BadRequest((e as WorkspaceError).code, messageOf(e));
      },
    );
    const waited = done.catch(() => {});
    this.preparing.set(cardId, { host: hostName(path), done: waited });
    this.o.board.work(cardId, { status_line: line });
    return done;
  }

  /**
   * A hint while the worker runs, words on its handover, or a question once its work is done;
   * `images` are screenshot files the owner attached; `replyTo`: the message of the card's
   * conversation the words reply to, which the worker reads above them; `spot`: the place in the
   * demo video they are about. Such words on a handover are held back while the owner watches (`hold`).
   */
  message(cardId: string, text: string, images: string[] = [], spoken = false, replyTo?: number, spot?: SpotInput, findings?: Record<number, ChangeRoute>, comments?: Record<number, string>) {
    const card = this.card(cardId);
    const place = spot ? this.place(cardId, spot) : undefined;
    const w: OwnerWords = { text, images, spoken, replyTo, place };
    const handover = handedOver(card);
    if (place && handover && !findings && !comments) return this.hold(card, { ...w, place });
    // on a review card, what the owner decided for its findings and wrote on them goes with the words, above them
    const decided = findings || comments ? this.reviews.decide(cardId, findings ?? {}, comments) : undefined;
    // decisions on findings without words of the owner's own let the worker ask the contributor for nothing else
    const bare = !!decided && !text && !images.length && !hasComments(comments);
    const logged = (id: number) => {
      if (bare) this.reviews.decisionsOnly(cardId, id);
      return id;
    };
    // findings ignored, and nothing else: done as they stand, the worker hears it with its next message or step
    if (decided?.quiet && !text && !images.length) {
      logged(this.o.board.log(cardId, 'hint', 'owner', decided.log, { replyTo }).id);
      this.tellLater(cardId, decided.note);
      return;
    }
    const words = `${decided ? `${decided.note}\n\n` : ''}${this.words(cardId, w)}`;
    // the worker sees the frame the words are about; the log shows the owner's screenshots alone
    const seen = [...this.stills(place), ...images];
    // words that reach the worker in the middle of a turn wait for its next step, unread until then
    const log = (later = false) => [logged(this.o.board.log(cardId, 'hint', 'owner', [decided?.log, text].filter(Boolean).join('\n\n'), { images, replyTo, spot: place, unread: later && this.takesLater(cardId) }).id)];
    // comments on the demo video still held back go first, and stand above the words; on a handover (`ends`)
    // the words end the watching, and go at once with the comments held back where there are any
    const send = (header: string, kind: 'feedback' | 'note', ends = false) => {
      const held = this.takeHeld(cardId);
      // no session takes them in now (one that starts later, `startsLater`): they wait for it, unread
      const later = !(ends && held) || this.startsLater(cardId);
      const said = log(later);
      if (text) this.o.onOwnerInput?.(card, kind, text);
      const m = heldFirst(held, words, seen);
      this.deliver(cardId, `${header}\n\n${m.text}`, m.images, { owner: true, said: later ? said : [] });
    };
    const how = spoken ? ` (${SPOKEN})` : '';
    if (handover) {
      // under a demo whose report asks a question, the words answer it, whatever else they say
      if (card.question) {
        logged(this.answerDemo(card, { ...w, text: decided ? `${decided.note}\n\n${text}` : text, images: seen, place: undefined }, []));
        return;
      }
      // the work still waits for approval while the worker takes the words in; a change they call for comes as a new handover
      this.takingIn(cardId);
      send(`The owner wrote on your handover${how}. ${STILL_AWAITS_APPROVAL}:`, 'feedback', true);
    } else if (card.state === 'waiting' && card.need === 'question') {
      // a note instead of an answer takes the question back: it may have settled it, else the worker asks anew
      const waiting = this.live.get(cardId)?.permission;
      this.backToWork(cardId);
      if (waiting) {
        // the tool call waits for the owner, so the worker reads nothing else meanwhile: the note refuses it
        const live = this.live.get(cardId)!;
        // what they wrote before, while the worker was at work, goes before it
        const earlier = this.wordsNow(cardId, live);
        log();
        if (text) this.o.onOwnerInput?.(card, 'note', text);
        waiting({ allow: false, message: `Not run: the owner wrote a note instead of allowing it. If the note settles it, go on; if not, ask again.`, ...withWords(earlier?.text, `The owner's note${how}:\n\n${words}`) });
        const shots = [...(earlier?.images ?? []), ...seen];
        if (shots.length) live.session.send('The screenshots of the owner’s note.', shots);
        return;
      }
      send(`A note from the owner instead of an answer${how}. It withdraws your question (“${card.question?.text ?? ''}”): if the note settles it, go on; if not, ask again.`, 'note');
    }
    // no agent works on the card yet: the words go with the task to the one that takes it on
    else if (holdsNotes(card)) this.leaveNote(card, w, `A note the owner left on the card while no agent worked on it${how}`, words);
    // no session to take them in now: they go with the message that resumes it in the clone
    else if (this.waitsForClone(cardId)) this.leaveNote(card, w, `A note from the owner while you waited for the clone${how}`, words);
    // a note to a paused worker lets it go on, with the note
    else if (card.state === 'working' || card.state === 'inPr' || card.finishing) send(`A note from the owner${how} (${goesOn(card)}):`, 'note');
    else if (askable(card)) this.followUp(card, w);
    else throw new BadRequest('noAgent', 'no agent works on this card');
  }

  /** Words of the owner's no agent takes in now (`header` above them, as the worker reads them): they go with the message that starts the next one. */
  private leaveNote(card: Item, w: OwnerWords, header: string, words: string) {
    const said = [this.o.board.log(card.id, 'hint', 'owner', w.text, { images: w.images, replyTo: w.replyTo, spot: w.place, unread: true }).id];
    if (w.text) this.o.onOwnerInput?.(card, 'note', w.text);
    this.tellLater(card.id, `${header}:\n\n${words}`, { said, images: [...this.stills(w.place), ...w.images] });
  }

  /**
   * The owner asks about a card whose work is over: its worker's session is resumed in a fresh
   * workspace on the card's branch, as after a landing, and ends again once the worker has answered.
   */
  private followUp(card: Item, w: OwnerWords) {
    const row = this.o.board.row(card.id);
    const commit = fromJson(row.shipped)?.commit;
    const how = w.spoken ? ` (${SPOKEN})` : '';
    this.resumeFinished(
      card,
      {},
      (path, worktree) =>
        [
          this.folder
            ? `The owner asks about this card${how}. It is done, and your session had ended; it goes on in the folder ${path}, which other cards and the owner may have changed since.`
            : `The owner asks about this card${how}. ${card.state === 'done' ? 'It was closed without a change to the repository' : `Its work is on main${commit ? ` (${commit.slice(0, 7)})` : ''}`}, and your session had ended; it goes on in a fresh workspace ${worktree ? 'at the head of' : 'on'} the branch ${row.branch}, where main may have moved on since.`,
          this.words(card.id, w),
          this.folder ? FOLLOW_UP_FOLDER : FOLLOW_UP,
          ...(worktree ? [IN_WORKTREE] : []),
        ].join('\n\n'),
      [...this.stills(w.place), ...w.images],
      () => {
        this.o.board.log(card.id, 'hint', 'owner', w.text, { images: w.images, replyTo: w.replyTo, spot: w.place });
        if (w.text) this.o.onOwnerInput?.(card, 'note', w.text);
      },
    );
  }

  /**
   * Resumes the session of a card whose work is over in a fresh workspace on its branch, a temporary
   * worktree where no clone is free (the worker hears `message` for it), `extra` in its landed state
   * (`followUp`). `before` runs once the workspace is taken, before the worker hears anything.
   * Throws where the card can have no workspace.
   */
  private resumeFinished(card: Item, extra: LandedState, message: (path: string, worktree: boolean) => string, images: string[] = [], before?: () => void, failed?: () => void) {
    const row = this.o.board.row(card.id);
    let lease: Lease;
    let worktree = false;
    try {
      // the owner's question does not wait for a slot
      lease = this.leaseNearSession(row, row.branch!);
    } catch (e) {
      if (!(e instanceof WorkspaceError)) throw e;
      if (!shortageOf(e.code)) throw new BadRequest(e.code, e.message);
      // nor for a clone: a worktree takes none
      lease = asBadRequest(() => this.o.workspaces.followUpTree(card.id, row.branch!));
      worktree = true;
    }
    const { path, ready } = lease;
    this.bump(card.id);
    const commit = fromJson(row.shipped)?.commit;
    const landed: LandedState = { ...(card.state === 'done' ? { unchanged: true } : commit ? { commit } : {}), followUp: true, ...(worktree ? { worktree } : {}), ...extra };
    this.o.board.work(card.id, { workspace: path, landed: toJson(landed), status_line: null, app: null });
    before?.();
    const text = message(path, worktree);
    void this.whenReady(
      card.id,
      ready,
      () => {
        // a card that never reported a session: a new one needs the card first
        if (row.session_id) this.launch(card.id, text, row.session_id, images);
        else this.launch(card.id, `You worked on the card “${card.title}”:\n\n${card.body}\n\n${text}`, undefined, [...this.brief.taskImages(card), ...images]);
      },
      // the question stands in the conversation, without a workspace to answer it in
      () => {
        this.o.workspaces.release(card.id);
        this.o.board.work(card.id, { workspace: null, landed: row.landed });
        failed?.();
      },
    );
  }

  /**
   * A workspace for a finished card's follow-up, whatever the slots: on the machine its session ran
   * on, where it can be resumed, while that one has a workspace for it; else on any.
   */
  private leaseNearSession(row: CardRow, branch: string): Lease {
    if (row.session_id && row.session_host !== null)
      try {
        return this.o.workspaces.lease(row.id, branch, { overSlots: true, on: row.session_host || null });
      } catch (e) {
        if (!(e instanceof WorkspaceError && shortageOf(e.code))) throw e;
      }
    return this.o.workspaces.lease(row.id, branch, { overSlots: true });
  }

  /**
   * Whether the card's session ran on another machine than its workspace is on now: it cannot be
   * resumed there. Of one from before Obeya kept the machine, its transcript tells, where the
   * repository's cards work on several.
   */
  private sessionElsewhere(cardId: string): boolean {
    const row = this.o.board.row(cardId);
    if (!row.session_id || !row.workspace) return false;
    const on = hostName(row.workspace) ?? '';
    if (row.session_host !== null) return row.session_host !== on;
    if (!this.o.workspaces.list().some((w) => hostName(w.path) !== null)) return false;
    return !findTranscript(row.session_id, row.workspace) === (on === '');
  }

  /** Whether the card's follow-up waits for a full clone, its worker without a workspace. */
  private waitsForClone(cardId: string): boolean {
    const row = this.o.board.row(cardId);
    return !row.workspace && !!fromJson(row.landed)?.needsClone;
  }

  /**
   * The follow-up's worker asked for a full clone (`need_clone`) and ended its turn: its session and
   * temporary worktree end, and the card waits for the next free clone, which resumes the session.
   */
  private awaitClone(cardId: string) {
    this.end(cardId);
    this.bump(cardId);
    const row = this.o.board.row(cardId);
    const { worktree: _, ...landed } = fromJson(row.landed)!;
    this.removeTree(row.workspace);
    this.o.board.work(cardId, { workspace: null, landed: toJson(landed), status_line: this.o.board.t.worker.waitsForWorkspace });
    this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.waitsForClone);
    this.takeClone(cardId);
  }

  /**
   * A follow-up waiting for a full clone takes the next clean free one, on any machine whatever its
   * slots, and its worker goes on there. Returns whether it did; the Coordinator asks again as the board changes.
   */
  takeClone(cardId: string): boolean {
    if (awaitsClone(this.o.board.row(cardId))) return this.regain(cardId);
    if (!this.waitsForClone(cardId)) return false;
    const row = this.o.board.row(cardId);
    let lease: Lease;
    try {
      lease = this.leaseNearSession(row, row.branch!);
    } catch (e) {
      if (!(e instanceof WorkspaceError && shortageOf(e.code))) console.error(`a clone for the follow-up on ${cardId}:`, e);
      return false;
    }
    const { needsClone: _, ...landed } = fromJson(row.landed)!;
    this.bump(cardId);
    this.o.board.work(cardId, { workspace: lease.path, landed: toJson(landed), status_line: null, app: null });
    this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.cloneFree);
    void this.whenReady(
      cardId,
      lease.ready,
      () => this.deliver(cardId, `A clone is free now: you go on in it, a full clone on the branch ${row.branch}. Answer the owner's question there.\n\n${FOLLOW_UP}`),
      // it waits for the next free clone again
      () => this.o.board.work(cardId, { workspace: null, landed: row.landed, status_line: this.o.board.t.worker.waitsForWorkspace }),
    );
    return true;
  }

  /** Whether the card's follow-up runs in a temporary worktree. */
  private inWorktree(cardId: string): boolean {
    return !!fromJson(this.o.board.row(cardId).landed)?.worktree;
  }

  /** Removes a follow-up's temporary worktree; one left behind does no harm. */
  private removeTree(path: string | null) {
    if (!path) return;
    this.o.workspaces.removeFollowUpTree(path).catch((e: unknown) => console.error(`removing the follow-up worktree ${path}:`, e));
  }

  /**
   * The owner answered the card's question: `words` are their own, `picks` the options they picked
   * (those not among the question's are dropped). The log holds both as one text, picks first
   * (`pickedAnswer`); the worker reads which is which.
   */
  answer(cardId: string, words: string, images: string[] = [], spoken = false, replyTo?: number, picks: string[] = [], spot?: SpotInput) {
    const card = this.card(cardId);
    const options = card.question?.options ?? [];
    const picked = options.filter((o) => picks.includes(o));
    const w: OwnerWords = { text: pickedAnswer(picked, words), images, spoken, replyTo };
    if (card.state === 'waiting' && card.need === 'demo' && card.question) return this.answerDemo(card, w, picked);
    if (!(card.state === 'waiting' && card.need === 'question')) throw new BadRequest('noQuestion', 'the card has no open question');
    const row = this.o.board.row(cardId);
    const detail = fromJson(row.detail) ?? {};
    if (detail.permission) return this.answerPermission(card, detail.permission, w);
    const { change, words: comment } = modelAnswer(w.text, detail);
    if (change) return this.switchModel(card, change, w, comment);
    const question = detail.question;
    const q = question?.text ?? this.pendingQuestion(cardId) ?? '';
    // an answer given at a place in the demo video (one the question brought, say) is about that place
    const at: OwnerWords = { ...w, place: spot ? this.place(cardId, spot) : undefined };
    // comments on the demo video still held back, made before the question came, go first, and stand above the answer
    const held = this.takeHeld(cardId);
    // a fork's pull request the original closed: kept on the main branch alone, the card is live
    const upstream = fromJson(row.pr)?.upstream;
    if (upstream && picked.includes(this.o.board.t.worker.keepOnMain(upstream.into))) {
      this.recordAnswer(card, q, at, picked);
      const words = at.text.split('\n\n').slice(1).join('\n\n').trim();
      return this.upstreamOver(cardId, this.o.board.t.worker.keptOnMain(upstream.into), `The owner keeps the work on ${upstream.into} alone: the pull request to ${upstream.name} stays closed, and the card is live.${words ? '' : ' Leave the pull request as it is.'}`, words ? { text: `Their words with it:\n\n${words}`, images } : undefined);
    }
    // a pull request in another repository, after the work landed on main, closed: kept on main alone, it holds up nothing
    const elsewhere = fromJson(row.pr);
    if (elsewhere?.onMain && picked.includes(this.o.board.t.worker.keepOnMain('main'))) {
      this.recordAnswer(card, q, at, picked);
      const words = at.text.split('\n\n').slice(1).join('\n\n').trim();
      return this.keptOnMain(cardId, elsewhere, words ? { text: `Their words with it:\n\n${words}`, images } : undefined);
    }
    this.backToWork(cardId);
    this.recordAnswer(card, q, at, picked);
    const m = heldFirst(held, this.words(cardId, at, answerNote(picked, at.text)), [...this.stills(at.place), ...images], 'answered');
    this.deliver(cardId, `Answer to your question (from the owner${spoken ? `; ${SPOKEN}` : ''}):\n\n${m.text}`, m.images, { owner: true });
  }

  /**
   * The owner answered whether a tool call may run: the call waiting for it runs or is refused, with
   * their words. Allowed after the session that asked was gone (a restart), it runs once the worker
   * makes it again. No decision for the log: it is about one call, not the work.
   */
  private answerPermission(card: Item, asked: AskedPermission, w: OwnerWords) {
    const { text, images } = w;
    const [first = '', ...rest] = text.split('\n\n');
    const is = (option: (t: Messages) => string) => LANGUAGES.some((l) => option(MESSAGES[l]).toLowerCase() === first.trim().toLowerCase());
    const allowed = is((t) => t.worker.allow);
    const words = (allowed || is((t) => t.worker.deny) ? rest.join('\n\n') : text).trim();
    this.backToWork(card.id);
    this.o.board.log(card.id, 'answer', 'owner', text, { images, replyTo: w.replyTo });
    if (words) this.o.onOwnerInput?.(card, 'answer', words, { question: card.question?.text ?? '' });
    const said = words ? `${w.spoken ? ` (${SPOKEN})` : ''}:\n\n${this.words(card.id, w, words)}` : images.length ? `, with screenshots:${imageNote(images)}` : '.';
    const live = this.live.get(card.id);
    if (live?.permission) {
      // what they wrote before, while the worker was at work, goes before it
      const earlier = this.wordsNow(card.id, live);
      live.permission(allowed ? { allow: true } : { allow: false, message: 'Not run: the owner did not allow it.', ...withWords(earlier?.text, words || images.length ? `The owner did not allow the call${said}` : undefined) });
      // the call's result can carry no words, the next message can
      const shots = [...(earlier?.images ?? []), ...images];
      if (allowed && (words || images.length || earlier)) live.session.send([earlier?.text, words || images.length ? `The owner allowed it${said}` : ''].filter(Boolean).join('\n\n---\n\n'), shots);
      else if (shots.length) live.session.send('The screenshots of the owner’s answer.', shots);
      return;
    }
    // the session that asked is gone: the worker hears the answer when it goes on, and the call runs once it makes it again
    if (allowed) this.granted.set(card.id, (this.granted.get(card.id) ?? new Set()).add(permissionKey(asked)));
    const call = describeTool(asked.name, asked.input, this.o.board.t);
    this.deliver(
      card.id,
      allowed
        ? `Before Obeya restarted, a tool call of yours (${call}) waited for the owner's permission. The owner allowed it${said}\n\nMake the call again if you still need it; it runs without asking again.`
        : `Before Obeya restarted, a tool call of yours (${call}) waited for the owner's permission. The owner did not allow it${said}`,
      images,
      { owner: true },
    );
  }

  /**
   * The owner has the worker go on with the other model (`offerModel`), where its turn stopped. The
   * card runs on that model from then on, after a restart too: it is the card's own choice, as one
   * picked before the start. No decision for the log: it is about the model, not the work.
   */
  private switchModel(card: Item, to: ModelSwitch, w: OwnerWords, words: string) {
    this.backToWork(card.id);
    this.o.board.log(card.id, 'answer', 'owner', w.text, { images: w.images, replyTo: w.replyTo });
    if (words) this.o.onOwnerInput?.(card, 'answer', words, { question: card.question?.text ?? '' });
    this.o.board.switchedTo(card.id, to.to);
    this.live.get(card.id)?.session.switchModel?.(to.to);
    const said = words ? `\n\nThe owner's words with it${w.spoken ? ` (${SPOKEN})` : ''}:\n\n${this.words(card.id, w, words)}` : imageNote(w.images);
    this.deliver(card.id, `${modelSwitched(to)}${said}`, w.images, { owner: true });
  }

  /**
   * The safeguards of the worker's model stopped its turn, as they would the next: the owner decides
   * whether it goes on with the model its harness offers instead, or (without one) what it does
   * differently. Asking again by itself, as after another failure, would fail the same way. A
   * question or handover of the worker's own that waits for the owner stands.
   */
  private offerModel(cardId: string, live: Live, stop: NonNullable<Live['flagged']>) {
    this.setBusy(live, false);
    // resumed after a restart, it would only fail the same way
    live.restartPaused = false;
    live.nudged = false;
    // should its background work wake it to a turn that works after all, the question goes
    live.stalled = true;
    const card = this.o.board.item(cardId);
    if (!card || (card.state === 'waiting' && !answering(card))) return;
    const offer = stop.offer(this.o.board, cardId);
    this.lapseApproval(cardId);
    this.wokenForOwner(cardId);
    this.o.board.work(cardId, { state: 'waiting', need: 'question', detail: toJson(offer) });
  }

  /**
   * The question in a demo report, answered: the worker hears it, and the demo still waits for
   * approval, or, answered with the approval (`approved`, `answerFirst`), the approval waits for its
   * reply. While the worker takes in the answer (it may rework the demo), the card is not the
   * owner's; once its turn ends without a new handover, the demo is theirs again.
   */
  private answerDemo(card: Item, w: OwnerWords, picks: string[], approved?: 'approve' | 'direct' | 'push'): number {
    const q = card.question!.text;
    const held = this.takeHeld(card.id);
    const demo = fromJson(this.o.board.row(card.id).demo!);
    this.o.board.work(card.id, { demo: toJson({ ...demo, answer: w.text || '(Screenshot)' }) });
    this.takingIn(card.id);
    const answer = this.recordAnswer(card, q, w, picks);
    const m = heldFirst(held, this.words(card.id, w, answerNote(picks, w.text)), w.images, 'answered');
    const then = approved ? approvedWithAnswer(approved) : STILL_AWAITS_APPROVAL;
    this.deliver(card.id, `The owner answered the question in your demo report (“${q}”)${w.spoken ? ` (${SPOKEN})` : ''}. ${then}:\n\n${m.text}`, m.images, { owner: true });
    return answer;
  }

  /**
   * The owner's words as the worker reads them: the place in the demo video and the message they
   * reply to above them, the frame's and the screenshots' files below.
   */
  private words(cardId: string, w: OwnerWords, text = w.text) {
    const { images, replyTo, place } = w;
    const still = this.stills(place);
    return `${place ? `${spotNote(place)}\n` : ''}${replyNote(replyTo ? this.o.board.quoted(cardId, replyTo) : undefined, 'worker')}${text}${this.o.board.numbersNote(text, cardId)}${still.length ? `\n\nThe frame at that place in the video is shown below (file: ${still[0]}).` : ''}${imageNote(images)}`;
  }

  /**
   * A place in the card's demo video, with the chapter there and what the narration says: in the
   * card's demo, or in an earlier one the owner went back to (`spot.demo`).
   */
  private place(cardId: string, spot: SpotInput): Spot {
    const at = Math.max(0, Math.round(spot.at * 10) / 10);
    const row = this.o.board.row(cardId);
    const current = fromJson(row.demo) ?? undefined;
    const earlier = spot.demo !== undefined && spot.demo !== current?.handover ? (fromJson(row.demos) ?? []).findLast((d) => d.handover === spot.demo) : undefined;
    const d = earlier ?? current;
    return {
      at,
      ...(d && d.kind !== 'html' ? placeIn(d.dir, d.chapters, at) : {}),
      ...(spot.still ? { still: spot.still } : {}),
      ...(d?.handover !== undefined ? { demo: d.handover } : {}),
      ...(earlier ? { earlier: true as const } : {}),
    };
  }

  /** The file of the frame at a place in the video, if it has one. */
  private stills(place: Spot | undefined): string[] {
    return place?.still ? (this.o.imageFiles?.([place.still]) ?? []) : [];
  }

  /**
   * Words on a place in the demo video, while the card waits for the owner's approval: they stand in
   * the conversation at once, but reach the worker together once the owner has finished watching
   * (`release`, words without a place, an approval), so that it reworks the demo once rather than
   * for each comment. Ten minutes after the last one without a sign, they go anyway.
   */
  private hold(card: Item, { text, images, spoken, replyTo, place }: OwnerWords & { place: Spot }) {
    // unread until they go: they stand below whatever the worker does meanwhile, and where they went once sent
    const e = this.o.board.log(card.id, 'hint', 'owner', text, { images, replyTo, spot: place, unread: true });
    if (text) this.o.onOwnerInput?.(card, 'feedback', text);
    this.o.board.work(card.id, { held: toJson([...this.held(card.id), { id: e.id, ...(spoken ? { spoken: true } : {}) }]) });
    this.releaseLater(card.id, this.o.holdGrace ?? HOLD_GRACE);
  }

  private held(cardId: string): HeldComment[] {
    return fromJson(this.o.board.row(cardId).held) ?? [];
  }

  private releaseLater(cardId: string, ms: number) {
    this.holding.set(cardId, ms, () => {
      // no request to answer with the error: it goes into the card's log
      try {
        this.release(cardId);
      } catch (e) {
        if (this.o.board.item(cardId)) this.o.board.log(cardId, 'error', 'obeya', messageOf(e));
      }
    });
  }

  /**
   * The owner has finished watching the demo video (it ended, the card closed, it stood still for a
   * while): the comments held back go to the worker, after a moment in which an approval clicked
   * with the closing takes them instead.
   */
  released(cardId: string, now = false) {
    this.card(cardId);
    if (!this.held(cardId).length) return;
    // sent by the owner ("Send now"): no approval is on its way to take them instead
    if (now) this.release(cardId);
    else this.releaseLater(cardId, this.o.releaseDelay ?? RELEASE_DELAY);
  }

  /**
   * The owner takes back words the worker has not taken in: a comment on a place in the demo video
   * that is still held back, or words Obeya holds until its next step. They leave the conversation,
   * and the worker never hears them.
   */
  unsay(cardId: string, id: number) {
    this.card(cardId);
    const unheard = this.unheard(cardId);
    const words = unheard.find((u) => u.said.includes(id));
    if (words && this.o.board.unread(cardId, id)) {
      const rest = unheard.filter((u) => u !== words);
      this.o.board.work(cardId, { unheard: rest.length ? toJson(rest) : null });
      for (const said of words.said) this.o.board.withdraw(cardId, said);
      return;
    }
    const held = this.held(cardId);
    if (!held.some((h) => h.id === id)) throw new BadRequest('notHeld', 'the comment is not held back: the worker has it already');
    const rest = held.filter((h) => h.id !== id);
    this.o.board.work(cardId, { held: rest.length ? toJson(rest) : null });
    if (!rest.length) this.holding.clear(cardId);
    this.o.board.unlog(cardId, id);
  }

  /**
   * The comments held back go to the worker as one message, the card still waiting for approval.
   * Once it no longer waits (its worker, taking in earlier words, asked a question or went back to
   * work), they go as a note, or with the answer to the question that is open.
   */
  private release(cardId: string) {
    const card = this.o.board.item(cardId);
    if (!card) return void this.takeHeld(cardId);
    if (!handedOver(card)) {
      if (card.state === 'waiting' && card.need === 'question') return;
      if (!(card.state === 'working' || card.state === 'inPr' || card.finishing)) return void this.takeHeld(cardId);
      const held = this.takeHeld(cardId);
      if (!held) return;
      return this.deliver(cardId, `The owner watched your demo video and commented on places in it (${goesOn(card)}):\n\n${held.text}`, held.images, { owner: true });
    }
    const held = this.takeHeld(cardId);
    if (!held) return;
    this.takingIn(cardId);
    this.deliver(cardId, `The owner watched your demo video and commented on places in it. ${STILL_AWAITS_APPROVAL}:\n\n${held.text}`, held.images, { owner: true });
  }

  /** The comments held back as the worker reads them, each with its place, and their frames and screenshots; none are held afterwards. */
  private takeHeld(cardId: string): { text: string; images: string[] } | null {
    this.holding.clear(cardId);
    const held = releaseHeld(this.o.board, cardId);
    if (!held.length) return null;
    const events = new Map(this.o.board.events(cardId).map((e) => [e.id, e]));
    const images: string[] = [];
    const comments = held.flatMap(({ id, spoken }) => {
      const e = events.get(id);
      if (!e) return [];
      const still = this.stills(e.spot);
      const shots = this.o.imageFiles?.(e.images) ?? [];
      images.push(...still, ...shots);
      const files = [...still.map((f) => `frame: ${f}`), ...shots.map((f) => `screenshot: ${f}`)];
      return [
        `${e.spot ? spotNote(e.spot) : ''}${spoken ? ` (${SPOKEN})` : ''}\n${replyNote(e.replyTo ? this.o.board.quoted(cardId, e.replyTo) : undefined, 'worker')}${e.text}${this.o.board.numbersNote(e.text, cardId)}${files.length ? `\n(${files.join('; ')})` : ''}`,
      ];
    });
    if (!comments.length) return null;
    const many = comments.length > 1;
    return {
      text: `${many ? `${comments.length} comments` : 'A comment'} on places in your demo video${images.length ? ` (${many ? 'their frames and screenshots are' : 'its frame is'} shown below, in this order)` : ''}:\n\n${comments.join('\n\n')}`,
      images,
    };
  }

  /** Comments on places in the demo video the owner made before approving: they go with the approval. */
  private approvalComments(cardId: string): Comments | undefined {
    const held = this.takeHeld(cardId);
    return held
      ? { text: `Before approving, the owner watched your demo video. ${held.text}\n\nThey approved the work as it is all the same: what still matters of these comments, propose as a card of its own (propose_card).`, images: held.images }
      : undefined;
  }

  /**
   * `direct`: the work goes onto the default branch at once instead of into a pull request, where
   * the repository's settings allow it. `findings`: on a review card, what the owner decided for its
   * findings and had not sent yet, which goes with the approval (`mergeContribution`), with
   * `comments`, what they wrote on those. `picks`: the options they picked for the question of the
   * demo report and had not sent, which go to the worker first (`answerFirst`). Clicked while
   * the worker is still at work on the owner's words, the approval waits for its reply (`approveAfterReply`).
   */
  async approve(
    cardId: string,
    { direct = false, findings, comments: remarks, upstream, picks = [] }: { direct?: boolean; findings?: Record<number, ChangeRoute> | undefined; comments?: Record<number, string> | undefined; upstream?: boolean; picks?: string[] } = {},
  ): Promise<ApproveResult | void> {
    const card = this.card(cardId);
    if (!handedOver(card) || this.landing.has(cardId) || this.approving.has(cardId)) throw new BadRequest('notReady', 'the card is not ready for review');
    const decided = findings && Object.keys(findings).length ? findings : undefined;
    const said = remarks && Object.keys(remarks).length ? remarks : undefined;
    if (card.contribution && direct) throw new BadRequest('noDirect', 'a review card merges its pull request');
    if (!card.contribution) {
      if (decided || said) throw new BadRequest('notReview', 'only a review card has findings to decide on');
      if (upstream && (!this.o.upstream?.() || direct || card.prototypeOf || this.folder)) throw new BadRequest('noUpstream', 'this repository is no fork whose work lands on its main branch, with an original repository to send a pull request to');
      if (direct && card.prototypeOf) throw new BadRequest('noDirect', 'a prototype never lands');
      if (direct && card.adopted?.pr) throw new BadRequest('branchPr', `the branch ${card.adopted.branch} has an open pull request, which the work goes onto`);
    }
    const how: ApproveAfter = { ...(direct ? { direct } : {}), ...(decided ? { findings: decided } : {}), ...(said ? { comments: said } : {}), ...(upstream !== undefined ? { upstream } : {}) };
    if (this.answerFirst(card, picks, approvalHow(how))) return this.approveAfterReply(cardId, this.card(cardId), how, true);
    if (this.atWorkOn(cardId, card)) return this.approveAfterReply(cardId, card, how);
    if (card.contribution) return this.reviews.mergeContribution(cardId, { ...(decided ? { findings: decided } : {}), ...(said ? { comments: said } : {}) });
    // a prototype never lands: approving it is having seen enough
    if (card.prototypeOf) {
      this.takeHeld(cardId);
      return this.endPrototype(cardId, 'discarded');
    }
    // approved, a card its worker snoozed on its handover wakes no more: the check it was to make again is done with
    const unsnooze = () => card.snoozed && this.o.board.work(cardId, { snoozed: null });
    // in a folder without git, what it changed is in the folder already
    if (this.folder) {
      unsnooze();
      return void this.close(cardId, 'owner', this.approvalComments(cardId));
    }
    // git tells where the work lands and whether there is any, without blocking the server; the click ends the owner's turn meanwhile,
    // and the comments held back wait for the approval
    this.holding.clear(cardId);
    const before = this.o.board.row(cardId).approved_at;
    this.o.board.work(cardId, { approved_at: new Date().toISOString() });
    this.approving.add(cardId);
    const still = this.sameRun(cardId);
    let lands: { land: 'main' | 'pr'; direct: boolean };
    let work: boolean;
    // a branch of the owner's: whether it has an open pull request now, which the work goes onto then
    let branchPr: AdoptedPr | null;
    try {
      [lands, work, branchPr] = await Promise.all([this.landingOf(cardId), this.o.workspaces.hasWork(cardId), this.adopted.lookUp(cardId)]);
    } finally {
      this.approving.delete(cardId);
    }
    // a pull request opened on the branch since: the work goes there, not straight to main
    if (direct && branchPr) {
      this.o.board.work(cardId, { approved_at: before });
      throw new BadRequest('branchPr', `the branch ${card.adopted?.branch ?? ''} has an open pull request, which the work goes onto`);
    }
    // stopped meanwhile (and perhaps started and handed over anew: that is not what the owner approved)
    if (!handedOver(this.card(cardId)) || !still()) throw new BadRequest('notReady', 'the card is not ready for review');
    // where work lands on main anyway, approving it directly is approving it
    if (direct && lands.land === 'pr' && !lands.direct) {
      this.o.board.work(cardId, { approved_at: before });
      if (this.held(cardId).length) this.releaseLater(cardId, this.o.releaseDelay ?? RELEASE_DELAY);
      throw new BadRequest('noDirect', 'this repository lands approved work only through a pull request; its settings do not allow pushing it directly');
    }
    unsnooze();
    // in a fork, the button the owner clicked says whether the work goes to the original as a pull request too
    if (upstream !== undefined && !!card.upstream !== upstream) this.o.board.work(cardId, { upstream: upstream ? 1 : null });
    const comments = this.approvalComments(cardId);
    // work that changed nothing (a demo, an analysis) has nothing to land and no pull request to open,
    // unless it went onto pull requests open already, which the card follows then
    const follows = fromJson(this.o.board.row(cardId).detail)?.followsPrs;
    // the branch took work since a handover that said the work is on those pull requests instead: that is not what the owner saw
    if (work && follows?.length) {
      this.o.board.work(cardId, { approved_at: before });
      this.deliver(
        cardId,
        ['The owner approved your handover, but your branch holds commits or uncommitted changes since, while the handover named pull requests your work went onto instead of the branch. Nothing landed, and the card waits for the owner again. Throw away what is not meant to land and hand over again, or hand over without pull_requests if the branch is to land.', comments?.text ?? ''].filter(Boolean).join('\n\n'),
        comments?.images,
        { owner: true },
      );
      throw new BadRequest('workSinceHandover', 'the branch holds work since the handover, which said the work is on the pull requests it names: the agent hands over again');
    }
    if (!work && follows?.length) return this.followPrs(cardId, follows, comments);
    if (!work) return void this.close(cardId, 'owner', comments);
    if (lands.land === 'main' || direct || branchPr) return this.land(cardId, 'owner', comments);
    // the worker opens the PR the way the repository does it, then Obeya watches it
    const pr: PrState = { url: null, seen: [], reported: [] };
    // the line the worker reported before handing over is about work that is done
    this.o.board.work(cardId, { state: 'inPr', need: null, detail: null, status_line: null, approved_at: null, pr: toJson(pr) });
    this.o.board.log(cardId, 'state', 'owner', this.o.board.t.worker.approvedPr);
    // a page that goes out now gets the pull request's link from Obeya once both are there
    this.o.onApproval?.(cardId);
    // a demo shared later gets its line from Obeya once the pull request is open
    const shared = card.share?.url;
    if (shared) this.pageHeard(cardId);
    // a remote without the main branch yet (a clone of an empty one) gets it, so the pull request has a base
    const base = await this.o.workspaces.baseOnOrigin?.().catch(() => null);
    // Obeya shut down or the card went while origin was asked: no worker starts for it now
    if (this.shut || !this.o.board.item(cardId)) return;
    const t = this.o.board.t.worker;
    if (base && 'pushed' in base) this.o.board.log(cardId, 'state', 'obeya', t.pushedBase(base.pushed));
    if (base && 'problem' in base) this.o.board.log(cardId, 'error', 'obeya', t.baseRefused(base.branch, base.problem));
    this.deliver(
      cardId,
      [
        `The owner approved your work. In this repository it goes out as a pull request, opened the way the repository does it (its own skills and conventions): from now on you may push this branch. Whoever reads the pull request has not seen Obeya, the card or the plan doc. Do not merge it: ${this.o.adapter.autoMerge === false ? 'the people on the forge merge it' : 'Obeya merges it'} once its checks have passed and its review is through.`,
        card.adopted ? `Your branch ${card.adopted.branch} is the owner's and existed before this card: open the pull request from it under that name${card.adopted.remote ? `, pushing onto ${card.adopted.branch}${this.o.remote ? ` at ${this.o.remote}` : ''} fast-forward only (never force: what is there is published)` : ''}.` : '',
        shared ? `Your demo video is shared with the team on a page of its own: ${shared}. Link it in the pull request's description.` : '',
        base && 'pushed' in base ? `\`origin\` had no ${base.pushed} branch yet: Obeya pushed the local ${base.pushed} there, as the pull request's base.` : '',
        base && 'problem' in base ? `\`origin\` has no ${base.branch} branch yet, which the pull request needs as its base, and Obeya's push of the local ${base.branch} there was refused: ${base.problem}` : '',
        'Once you report its URL with pr_opened, Obeya watches it and passes you review comments, failed checks and conflicts; you handle them the way the repository does (its skill for review comments, if it has one). A comment that questions a decision, or a conflict that needs a product call, is the owner’s (ask). Where the work also needs a pull request in another repository, report that one with pr_opened too: Obeya watches each, and the card is live once all are merged.',
        ROUND_DEMO,
        comments?.text ?? '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      comments?.images,
      { owner: true },
    );
  }

  /**
   * "Discard changes" in a folder without git, on a card waiting for approval: what its worker
   * changed there is put back as it was (`FolderWorkspaces.undo`), but what someone changed since
   * and what no copy was kept of. The card goes on waiting for the owner, its log says what was put
   * back and what not, and its worker hears it with its next message.
   */
  async undo(cardId: string): Promise<UndoReport> {
    const card = this.card(cardId);
    if (!this.folder) throw new BadRequest('notFolder', 'only the changes of a card in a folder without git are undone');
    if (!handedOver(card) || this.landing.has(cardId)) throw new BadRequest('notReady', 'only a card waiting for approval has its changes discarded');
    // what the worker still changes in the folder would come after the undo
    if (this.atWorkOn(cardId, card)) throw new BadRequest('agentAtWork', 'the agent is still at work on the owner’s words: its changes are discarded once it has replied');
    const report = await this.folder.undo(cardId);
    const t = this.o.board.t.worker;
    const files = (list: string[]) => list.join(', ');
    this.o.board.log(
      cardId,
      'state',
      'owner',
      [t.undone(report.undone.filter((p) => !p.endsWith('/')).length), report.changedSince.length ? t.undoChangedSince(files(report.changedSince)) : '', report.lost.length ? t.undoLost(files(report.lost)) : '', report.shared.length ? t.undoShared(files(report.shared)) : ''].filter(Boolean).join(' '),
    );
    const row = this.o.board.row(cardId);
    const detail = fromJson(row.detail) ?? {};
    const told = [
      `The owner discarded your changes in the folder: Obeya put back what your card changed (${report.undone.join(', ') || 'nothing'}) as it was before.`,
      report.changedSince.length ? `Left as they are, since someone changed them after you: ${files(report.changedSince)}.` : '',
      report.lost.length ? `Left as they are, since no copy from before your change was kept: ${files(report.lost)}.` : '',
      report.shared.length ? `Left as they are, since another card's agent was at work when they changed: ${files(report.shared)}.` : '',
      'The card still waits for the owner.',
    ];
    this.o.board.work(cardId, {
      detail: toJson({ ...detail, noChange: !this.folder.changed(cardId).length || undefined }),
      unheard: this.unheardWith(cardId, told.filter(Boolean).join(' ')),
    });
    return report;
  }

  /**
   * How the card's work lands: as the repository's settings say, except where its own branch
   * changes that in `.obeya/settings.json` (the card that sets up the settings, say) and the
   * settings of this machine do not say otherwise. Then as the branch says: the owner approves the
   * change with the work, and has answered how work lands in the card that makes it. `own` holds
   * what the branch decides.
   */
  private async landingOf(cardId: string): Promise<{ land: 'main' | 'pr'; direct: boolean; own?: CardLanding }> {
    const repo = { land: this.o.adapter.land, direct: !!this.o.adapter.direct };
    const fork = await this.o.workspaces.forkPoint(cardId, REPO_SETTINGS_FILE);
    if (!fork) return repo;
    const [now, before] = await Promise.all([readSettingsAt(fork.ws, 'HEAD'), readSettingsAt(fork.ws, fork.base)]);
    const machine = this.o.machineSettings?.();
    const own: CardLanding = {};
    for (const field of ['land', 'direct'] as const) {
      const v = now.settings?.[field];
      if (v !== undefined && v !== before.settings?.[field] && machine?.[field] === undefined) Object.assign(own, { [field]: v });
    }
    if (own.land === undefined && own.direct === undefined) return repo;
    return { land: own.land ?? repo.land, direct: own.direct ?? repo.direct, own };
  }

  /**
   * Lands approved work on main: on the Obeya checkout, or, where work otherwise goes out as a pull
   * request, pushed directly onto `origin`'s default branch. What the worker can fix (main moved on
   * and the change conflicts, uncommitted work) goes back to it with the approval kept: its next
   * handover lands without the owner approving again, the same way. What blocks the Obeya checkout,
   * or a push turned away, stays with the owner and needs a new approval.
   */
  private async land(cardId: string, by: 'owner' | 'obeya', comments?: Comments) {
    if (this.landing.has(cardId)) return;
    this.landing.add(cardId);
    try {
      await this.landNow(cardId, by, comments);
    } catch (e) {
      // a landing that broke off gives the card back to the owner, who approves again
      if (this.o.board.row(cardId).state === 'waiting') this.o.board.work(cardId, { approved_at: null });
      throw e;
    } finally {
      this.landing.delete(cardId);
    }
  }

  /**
   * Approved work of a task on a branch of the owner's that has an open pull request: Obeya pushes
   * the card's branch onto that branch, fast-forward only, and follows the pull request as the card's
   * own (`PrWatcher`), where the owner's account may merge it, as any; where its maintainers merge it
   * (a fork's pull request to the original), until they did. What the worker can fix (uncommitted
   * work, commits pushed there from elsewhere meanwhile) goes back to it with the approval kept; a
   * push turned away otherwise goes to the owner.
   */
  private async pushOntoPr(cardId: string, by: 'owner' | 'obeya', branch: string, found: AdoptedPr, comments?: Comments) {
    const result = this.o.workspaces.pushAdopted ? await this.o.workspaces.pushAdopted(cardId, branch) : ({ code: 'land', worker: false, detail: 'its workspace cannot push' } as const);
    if ('code' in result && !result.worker) {
      const text = `${NOT_LANDED} ${result.detail}\n\nThat is not in your work: the owner sees on the card what to do, and the card waits for their approval again.`;
      this.o.board.work(cardId, { approved_at: null, unheard: this.unheardWith(cardId, text, { replaces: NOT_LANDED }) });
      throw new BadRequest(result.code, result.detail);
    }
    const name = adoptedPrName(found);
    if ('code' in result) {
      this.o.board.work(cardId, approvalKept(this.o.board.row(cardId)));
      this.o.board.log(cardId, 'error', 'obeya', result.detail, { code: result.code });
      this.deliver(
        cardId,
        [
          `The owner approved your work, but Obeya could not push it onto ${branch}, the branch of pull request ${name}: ${result.detail}.`,
          'The approval holds for what it takes to push the work: once you hand over again, Obeya pushes it without asking the owner again, with the demo already on the card. A change to what the owner approved is theirs to decide.',
          ...(comments ? [comments.text] : []),
        ].join('\n\n'),
        comments?.images,
        { owner: by === 'owner' },
      );
      return;
    }
    this.untell(cardId, NOT_LANDED);
    this.o.board.work(cardId, { state: 'inPr', need: null, detail: null, status_line: null, approved_at: null, pr: toJson(adoptedPrState(found)) });
    this.o.board.log(cardId, 'state', by, this.o.board.t.worker.approvedPushed(branch, name));
    // a page that goes out now gets the pull request's link from Obeya
    this.o.onApproval?.(cardId);
    this.o.onPrOpened?.(cardId);
    const shared = this.card(cardId).share?.url;
    if (shared) this.pageHeard(cardId);
    const merger = found.maintainers ? `its maintainers${found.repo ? ` in ${found.repo}` : ''} merge it, never Obeya, and nobody is asked for a review on your behalf` : this.o.adapter.autoMerge === false ? 'the people on the forge merge it' : 'Obeya merges it once its checks have passed and its review is through';
    this.deliver(
      cardId,
      [
        `${by === 'owner' ? 'The owner approved your work, and Obeya' : 'Obeya'} pushed it onto ${branch}, the branch of the open pull request ${name} (${found.url})${result.from === result.to ? ', which had it already' : ''}. Do not merge it: ${merger}.`,
        `From now on Obeya passes you review comments, failed checks and conflicts on it; handle them on your branch the way the repository does, and push them onto ${branch} yourself${this.o.remote ? ` there, at ${this.o.remote} (git push ${this.o.remote} HEAD:${branch}; your workspace's origin may be the local checkout instead)` : ''}. Its commits are published: never rewrite them (no rebase, amend or force push); to bring its base in, merge it. End your turn after each round instead of handing over.`,
        ROUND_DEMO,
        shared ? `Your demo video is shared on a page of its own: ${shared}. Link it on the pull request where it helps its readers.` : '',
        comments?.text ?? '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      comments?.images,
      { owner: by === 'owner' },
    );
  }

  /**
   * Approved work that went onto pull requests open already instead of onto the card's branch (the
   * worker named them at its handover): nothing lands from the branch, and the card follows them
   * (`PrWatcher`), the first as its own, until they are merged, by Obeya where the owner's account may
   * merge them, as any, else by their maintainers.
   */
  private followPrs(cardId: string, prs: AdoptedPr[], comments?: Comments) {
    const [first, ...rest] = prs.map(adoptedPrState);
    this.o.board.work(cardId, { state: 'inPr', need: null, detail: null, status_line: null, approved_at: null, pr: toJson({ ...first!, ...(rest.length ? { more: rest } : {}) }) });
    const names = prs.map(adoptedPrName);
    this.o.board.log(cardId, 'state', 'owner', this.o.board.t.worker.approvedFollows(names));
    // a page that goes out now gets the pull request's link from Obeya
    this.o.onApproval?.(cardId);
    this.o.onPrOpened?.(cardId);
    const shared = this.card(cardId).share?.url;
    if (shared) this.pageHeard(cardId);
    const merger = (p: AdoptedPr) => (p.maintainers ? `its maintainers${p.repo ? ` in ${p.repo}` : ''} merge it, never Obeya, and nobody is asked for a review on your behalf` : this.o.adapter.autoMerge === false ? 'the people on the forge merge it' : 'Obeya merges it once its checks have passed and its review is through');
    this.deliver(
      cardId,
      [
        `The owner approved your work. Nothing lands from your branch: the card follows the pull request${prs.length > 1 ? 's' : ''} your work went onto until ${prs.length > 1 ? 'all are' : 'it is'} merged. ${prs.map((p) => `${adoptedPrName(p)} (${p.url}): do not merge it; ${merger(p)}.`).join(' ')}`,
        `From now on Obeya passes you review comments, failed checks and conflicts on ${prs.length > 1 ? 'them' : 'it'}; handle them the way its repository does, on its branch, and push them there yourself. Its commits are published: never rewrite them (no rebase, amend or force push); to bring its base in, merge it. End your turn after each round instead of handing over.`,
        ROUND_DEMO,
        shared ? `Your demo video is shared on a page of its own: ${shared}. Link it on the pull request where it helps its readers.` : '',
        comments?.text ?? '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      comments?.images,
      { owner: true },
    );
  }

  /** The original repository the card's work goes to as a pull request too, where the owner chose so in a fork whose work lands on its main branch. */
  private upstreamFor(cardId: string) {
    return this.o.board.row(cardId).upstream ? this.o.upstream?.() : undefined;
  }

  private async landNow(cardId: string, by: 'owner' | 'obeya', comments?: Comments) {
    // a branch of the owner's with an open pull request: the work goes onto that one
    const adopted = fromJson(this.o.board.row(cardId).adopted);
    if (adopted?.pr) return this.pushOntoPr(cardId, by, adopted.branch, adopted.pr, comments);
    const up = this.upstreamFor(cardId);
    if (up && this.o.adapter.land === 'main') return this.landUpstreamNow(cardId, by, up, comments);
    const row = this.o.board.row(cardId);
    // only a direct approval is held where work goes out as a pull request
    const direct = (await this.landingOf(cardId)).land === 'pr';
    // read before landing: the landed branch adds nothing against main
    const added = await this.planDocsAdded(cardId);
    // the demo goes out with the approval, also where it holds for the worker's next handover
    const trailer = this.o.onApproval?.(cardId) ?? undefined;
    const result = await (direct ? this.o.workspaces.pushToMain(cardId, trailer) : this.o.workspaces.landOnMain(cardId, row.branch!, trailer, !!this.o.adapter.push));
    if ('code' in result && !result.worker) {
      // the worker hears it with its next step, so it does not tell the owner the card still waits for their approval as if nothing had happened
      const text = `${NOT_LANDED} ${result.detail}\n\nThat is not in your work: the owner sees on the card what to do, and the card waits for their approval again.`;
      this.o.board.work(cardId, { approved_at: null, unheard: this.unheardWith(cardId, text, { replaces: NOT_LANDED }) });
      throw new BadRequest(result.code, result.detail);
    }
    if ('code' in result) {
      this.o.board.work(cardId, approvalKept(row));
      this.o.board.log(cardId, 'error', 'obeya', result.detail, { code: result.code });
      this.deliver(
        cardId,
        [
          `The owner approved your work, but it could not land on main: ${result.detail}`,
          'The approval holds for what it takes to land the work: once you hand over again, Obeya lands it without asking the owner again, with the demo already on the card. A change to what the owner approved is theirs to decide.',
          ...(comments ? [comments.text] : []),
        ].join('\n\n'),
        comments?.images,
        { owner: by === 'owner' },
      );
      return;
    }
    // an earlier approval that could not land is no news any more
    this.untell(cardId, NOT_LANDED);
    this.o.board.planDocsLanded(cardId, added);
    this.bump(cardId);
    const restartFor = (await this.o.restartsFor?.(result, direct ? (row.workspace ?? undefined) : undefined)) ?? false;
    const restarts = !!restartFor;
    const page = this.workOver(cardId, 'live', { commit: result.to, ...(restarts ? { restarts } : {}) }, { shipped: toJson<Shipped>({ commit: result.to, base: result.from, ...(direct ? { direct: true } : {}) }) });
    const t = this.o.board.t.worker;
    if (direct) this.o.board.log(cardId, 'state', by, by === 'owner' ? t.approvedDirect : t.landedDirect);
    else this.o.board.log(cardId, 'state', by, by === 'owner' ? t.approvedMain : t.landedMain);
    const sw = result.switched;
    if (sw) this.o.board.log(cardId, 'state', 'obeya', t.switchedToMain(sw.branch, sw.commit));
    const pushed = result.pushed;
    if (pushed && !pushed.problem) this.o.board.log(cardId, 'state', 'obeya', t.pushedLanded(pushed.branch, result.to.slice(0, 7)));
    if (pushed?.problem) {
      // the work stays landed: the owner hears why origin is behind, on the card and above the microphone
      const text = pushed.moved ? t.landedPushMoved(pushed.branch) : t.landedPushRefused(pushed.branch, pushed.problem);
      this.o.board.log(cardId, 'error', 'obeya', text);
      this.o.board.notify({ cardId, text, inTalk: true });
    }
    if (direct) this.o.onMerged?.(cardId);
    else this.reviews.reprobeClashes();
    this.o.onLanded?.(cardId);
    this.tellOver(
      cardId,
      [
        direct
          ? `${by === 'owner' ? 'The owner approved your work to go directly onto main, and Obeya' : 'Obeya'} pushed it there without a pull request (${result.to.slice(0, 7)}); the card is live.`
          : `${by === 'owner' ? 'The owner approved your work, and it' : 'Your work'} is on main now (${result.to.slice(0, 7)}); the card is live.` +
            (pushed && !pushed.problem ? ` Obeya pushed ${pushed.branch} to origin as well.` : '') +
            (pushed?.problem ? ` Obeya could not push ${pushed.branch} to origin, so origin does not have your work yet (${pushed.moved ? `origin's ${pushed.branch} has commits the local one lacks` : pushed.problem}); the owner sees why on the card. ${UNPUSHED_LINK}` : '') +
            (!pushed && this.o.remote ? ` Origin does not have it yet: main goes there later, and a pull of origin's main before then gives your commit a new hash. ${UNPUSHED_LINK}` : ''),
        sw
          ? `The Obeya checkout was on ${sw.branch ? `the branch ${sw.branch}` : `a detached HEAD at ${sw.commit}`}, not on main: Obeya switched it to main to land your work.` +
            (sw.commits
              ? ` ${sw.branch ?? sw.commit} has ${sw.commits === 1 ? 'a commit' : `${sw.commits} commits`} main does not: if ${sw.commits === 1 ? 'it is' : 'they are'} work of yours, made there instead of in your workspace, ${sw.commits === 1 ? 'it' : 'they'} did not land with it; tell the owner.`
              : '')
          : '',
        restartFor === 'obeya'
          ? `Obeya runs from that checkout and starts again with your change as soon as no worker is in the middle of a turn, which stops whatever you run then. ${AFTER_RESTART}`
          : restartFor === 'repo'
            ? `Your change moves where this repository's agents work: Obeya restarts them with it as soon as none of them is in the middle of a turn, you among them, which stops whatever you run then. ${AFTER_RESTART}`
            : '',
        page.text,
      ],
      comments,
      by === 'owner',
    );
  }

  /**
   * Approved work of a fork's card that goes to the original repository as a pull request too
   * (`RepoSettings.upstream`): it lands on the main branch first, then the worker opens the pull
   * request against the original and Obeya follows it (`PrWatcher`) until its maintainers merge
   * it, merging what is pushed onto it into the main branch as well. A branch that carries nothing
   * of the main branch's own (it started from `upstreamStart`) is the pull request's branch: it
   * merges into the main branch as it is, never rebased. Any other lands as usual, and the worker
   * carries the change over onto a branch of its own for the pull request (`ported`). What keeps
   * it from landing goes where it does for any landing (`landNow`).
   */
  private async landUpstreamNow(cardId: string, by: 'owner' | 'obeya', up: UpstreamRef, comments?: Comments) {
    const row = this.o.board.row(cardId);
    const ws = this.o.workspaces;
    const based = (await ws.upstreamBased?.(cardId, up.ref)) ?? false;
    const added = await this.planDocsAdded(cardId);
    const trailer = this.o.onApproval?.(cardId) ?? undefined;
    const branch = row.branch!;
    const resolved = mergeBranch(branch, up.into);
    const push = !!this.o.adapter.push;
    const result = based
      ? await ws.mergeIntoMain!(cardId, { branch }, { message: [`Merge branch '${branch}' into ${up.into}`, trailer].filter(Boolean).join('\n\n'), resolved, push })
      : await ws.landOnMain(cardId, branch, trailer, push);
    if ('code' in result && !result.worker) {
      const text = `${NOT_LANDED} ${result.detail}\n\nThat is not in your work: the owner sees on the card what to do, and the card waits for their approval again.`;
      this.o.board.work(cardId, { approved_at: null, unheard: this.unheardWith(cardId, text, { replaces: NOT_LANDED }) });
      throw new BadRequest(result.code, result.detail);
    }
    if ('code' in result) {
      this.o.board.work(cardId, approvalKept(row));
      this.o.board.log(cardId, 'error', 'obeya', result.detail, { code: result.code });
      this.deliver(
        cardId,
        [
          `The owner approved your work, to go onto ${up.into} and to ${up.name} as a pull request, but it could not land on ${up.into}: ${result.detail}`,
          based && result.code === 'landConflict'
            ? mergeConflictHelp(branch, up.into, resolved, 'your branch')
            : '',
          'The approval holds for what it takes to land the work: once you hand over again, Obeya lands it without asking the owner again, with the demo already on the card. A change to what the owner approved is theirs to decide.',
          ...(comments ? [comments.text] : []),
        ]
          .filter(Boolean)
          .join('\n\n'),
        comments?.images,
        { owner: by === 'owner' },
      );
      return;
    }
    this.untell(cardId, NOT_LANDED);
    this.o.board.planDocsLanded(cardId, added);
    const landed = 'already' in result ? { from: result.already, to: result.already } : result;
    // where its branch meets the original (the pull request's change starts there), or for a port the original's newest state, which the port is made on
    const start = based ? (await ws.upstreamBase?.(cardId, up.ref))?.base : (await ws.upstreamStart?.(up.ref))?.start;
    const head = based ? ((await this.branchHead(cardId, branch)) ?? undefined) : undefined;
    const pr: PrState = { url: null, seen: [], reported: [], upstream: { ref: up.ref, name: up.name, into: up.into, ...(start ? { start } : {}), ...(head ? { merged: head } : {}), ...(based ? {} : { ported: true }) } };
    this.o.board.work(cardId, { state: 'inPr', need: null, detail: null, status_line: null, approved_at: null, pr: toJson(pr), shipped: toJson<Shipped>({ commit: landed.to, base: landed.from, upstream: true }) });
    const t = this.o.board.t.worker;
    this.o.board.log(cardId, 'state', by, t.approvedUpstream(up.into, up.name));
    if ('switched' in landed && landed.switched) this.o.board.log(cardId, 'state', 'obeya', t.switchedToMain(landed.switched.branch, landed.switched.commit));
    const pushed = 'pushed' in landed ? landed.pushed : undefined;
    if (pushed && !pushed.problem) this.o.board.log(cardId, 'state', 'obeya', t.pushedLanded(pushed.branch, landed.to.slice(0, 7)));
    if (pushed?.problem) {
      const text = pushed.moved ? t.landedPushMoved(pushed.branch) : t.landedPushRefused(pushed.branch, pushed.problem);
      this.o.board.log(cardId, 'error', 'obeya', text);
      this.o.board.notify({ cardId, text, inTalk: true });
    }
    this.o.onLanded?.(cardId);
    const shared = this.o.board.item(cardId)?.share?.url;
    if (shared) this.pageHeard(cardId);
    const pushedNote = pushed?.problem ? ` Obeya could not push ${pushed.branch} to origin (${pushed.moved ? `origin's ${pushed.branch} has commits the local one lacks` : pushed.problem}); the owner sees why on the card.` : '';
    this.deliver(
      cardId,
      [
        based
          ? `The owner approved your work, and it goes to ${up.name}, the original repository of this fork, as a pull request too. Obeya merged your branch into ${up.into} as it is (${landed.to.slice(0, 7)}), without rebasing it: your branch stays the pull request's branch.${pushedNote}`
          : `The owner approved your work, and it goes to ${up.name}, the original repository of this fork, as a pull request too. It landed on ${up.into} as usual (${landed.to.slice(0, 7)}).${pushedNote} Your branch started from ${up.into}, so it was built and tested on ${up.into}, with this fork's own work, which does not belong in the pull request: make the pull request's branch anew from ${start ? `${start.slice(0, 7)}, the newest commit of ${up.ref}` : `the newest commit of ${up.ref}`}, in a worktree of its own (git worktree add -b ${branch}-pr <dir> <that commit>), leaving this branch as it is, and carry the change over without what only this fork has. It has not run on the original's state yet: run the checks there and look whether it still does what the demo showed; where it does not, tell the owner (ask) before you open the pull request.`,
        `Open the pull request against ${up.ref.slice(up.ref.indexOf('/') + 1)} of ${up.name} the way the repository does it (its own skills and conventions; with gh: gh pr create --repo ${up.name} --base ${up.branch} --head <owner of origin>:<branch>), after pushing its branch to origin. Whoever reads it has not seen Obeya, the card, nor ${up.into}. ${shared ? `Your demo video is shared on a page of its own: ${shared}. Link it in the description where it helps the maintainers. ` : ''}Then report it with pr_opened${based ? '' : ': what the pull request holds then counts as on ' + up.into + ' already'}.`,
        `Its maintainers merge it, not Obeya. Obeya watches it and passes you review comments, failed checks and conflicts; you handle them the way the repository does. Every commit you push onto the pull request later, Obeya merges into ${up.into} as well: make each fix on the pull request's branch alone, and never merge ${up.into} into it, which would carry this fork's own work into the pull request. A comment that questions a decision is the owner's (ask). The card is live once the maintainers merged it.`,
        ROUND_DEMO,
        comments?.text ?? '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      comments?.images,
      { owner: by === 'owner' },
    );
  }

  /** The commit the card's branch is at in its workspace; none where git cannot tell. */
  private async branchHead(cardId: string, branch: string): Promise<string | null> {
    const ws = this.o.workspaces.leasedBy(cardId);
    if (!ws) return null;
    try {
      return await gitAsync(ws, 'rev-parse', `refs/heads/${branch}`);
    } catch {
      return null;
    }
  }

  /**
   * Approved work that changed nothing in the repository: nothing lands, and the card is `done`.
   * Its worker hears so and may finish what remains, as after a landing. Returns what it hears of
   * its demo's page.
   */
  private close(cardId: string, by: 'owner' | 'worker', comments?: Comments): string {
    // a demo, an analysis: what the approval was for goes public as any approved demo
    if (by === 'owner') this.o.onApproval?.(cardId);
    this.bump(cardId);
    const page = this.workOver(cardId, 'done', { unchanged: true }, { pr: null });
    const t = this.o.board.t.worker;
    const folder = !!this.folder?.changed(cardId).length;
    // what it changed in the folder stays: nothing of it is undone any more
    this.folder?.done(cardId);
    this.o.board.log(cardId, 'state', by, by === 'owner' ? (folder ? t.approvedFolder : t.approvedUnchanged) : t.doneUnchanged);
    // the worker that closed it is told by the tool's result, and its turn's end finishes it (unless it waits for its demo's page)
    if (by === 'owner')
      this.tellOver(
        cardId,
        [
          folder ? 'The owner approved your work. Your changes stay in the folder as they are, and the card is done: they can no longer be undone from the card.' : 'The owner approved your work. It changed nothing in the repository, so nothing lands and there is no pull request: the card is done.',
          page.text,
        ],
        comments,
        true,
        this.folder ? AFTER_DONE : AFTER_LANDING,
      );
    return page.text;
  }

  /**
   * The card's work is over, `live` once landed or merged, `done` where it changed nothing: its row
   * says so with what the landing leaves for the worker (`landed`, with whether it waits for its
   * demo's page) and `more`. Returns what the worker hears of its demo's page (`pageNote`).
   */
  private workOver(cardId: string, state: 'live' | 'done', landed: LandedState, more: RowUpdate = {}): { text: string } {
    const page = this.pageNote(cardId);
    this.o.board.work(cardId, { state, need: null, detail: null, status_line: null, approved_at: null, landed: toJson({ ...landed, ...(page.waits ? { page: true } : {}) }), ...more });
    return page;
  }

  /** The worker hears that its work is over (`lines`), the owner's comments and what it may still do (`after`) below them (`afterLanding`). */
  private tellOver(cardId: string, lines: string[], comments: Comments | undefined, owner: boolean, after = AFTER_LANDING) {
    this.afterLanding(cardId, [...lines, comments?.text ?? '', after].filter(Boolean).join('\n\n'), comments?.images, owner);
  }

  /**
   * What the worker of work that landed (or closed) hears about its demo's page, which it links
   * wherever it points people at the work (an issue it closes, say), and whether it waits for that
   * page to go out: Obeya tells it the address once the page is online (`pageSettled`). Without a
   * page, it hears so, and asks the owner rather than leave the link out.
   */
  private pageNote(cardId: string): { text: string; waits?: boolean } {
    const card = this.card(cardId);
    if (!card.demo || card.prototypeOf) return { text: '' };
    this.pageHeard(cardId);
    if (!this.shares) return { text: `This repository has no demo site, so your demo is on no page the team can open. ${ASK_FOR_LINK}` };
    const s = card.share;
    if (s?.state === 'publishing')
      return { text: 'Your demo is going out on a page of its own for the team right now. Obeya tells you its address once it is online: wait for that before you link the demo anywhere (an issue you close, say).', waits: true };
    if (s?.state === 'shared' && s.url)
      return {
        text: s.stale
          ? `Your demo's page for the team shows an earlier demo of yours, not the latest: ${s.url}. Link it wherever you point people at this work (an issue you close, say), or ask the owner to share the latest first.`
          : `Your demo is shared with the team on a page of its own: ${s.url}. ${LINK_DEMO}`,
      };
    return { text: `Your demo is not shared on a page the team can open. ${ASK_FOR_LINK}` };
  }

  /**
   * The card's demo page went out (`url`), or did not (`why`): landed work's worker that waits for
   * it hears so, and its session ends once it has done what that leads to.
   */
  pageSettled(cardId: string, r?: { url: string } | { why: string }) {
    if (!this.o.board.card(cardId)) return;
    const row = this.o.board.row(cardId);
    const l = fromJson(row.landed);
    // landed, and in a pull request in another repository since: it waits there
    const pr = fromJson(row.pr);
    if (!l?.page && !pr?.onMain?.page) return;
    if (l?.page) {
      const { page: _, ...rest } = l;
      this.o.board.work(cardId, { landed: toJson(rest) });
    } else {
      const { page: _, ...rest } = pr!.onMain!;
      this.o.board.work(cardId, { pr: toJson({ ...pr!, onMain: rest }) });
    }
    if (r) this.pageHeard(cardId);
    this.deliver(
      cardId,
      !r
        ? this.pageNote(cardId).text
        : 'url' in r
          ? `Your demo is online on a page of its own for the team: ${r.url}. ${LINK_DEMO}`
          : `Your demo's page did not go out (${r.why}); the owner sees why on the card. ${ASK_FOR_LINK}`,
    );
  }

  /**
   * What became of the card's demo page since its worker last heard of it: the owner shared it or
   * stopped sharing it, a share went online or failed. The worker hears it with its next message or
   * tool step (no turn of its own: nothing waits on it), so it knows where its demo is when the
   * owner asks, and where Obeya links it once the work lands.
   */
  private pageNews(cardId: string): string | undefined {
    const card = this.o.board.item(cardId);
    if (!card || card.prototypeOf || !card.demo) return;
    const now = pageHeardOf(card.share);
    const row = this.o.board.row(cardId);
    const before: PageHeard = fromJson(row.page_heard) ?? { page: 'none' };
    if (JSON.stringify(now) === JSON.stringify(before)) return;
    this.o.board.work(cardId, { page_heard: toJson(now) });
    if (now.page === 'going') return 'The owner is sharing your demo with the team on a page of its own; it is going online right now. You hear its address once it is there.';
    if (now.page === 'online') {
      const trailer = card.demo.kind === 'html' ? 'Demo-Page' : 'Demo-Video';
      return [
        `The owner shared your demo with the team on a page of its own: ${now.url}.`,
        now.stale ? 'It shows an earlier demo of yours, not the latest.' : '',
        fromJson(row.contribution)
          ? 'Once the owner approves, Obeya comments its link on the pull request.'
          : `Obeya links it in what your work lands with: a \`${trailer}: <url>\` trailer on the commit that lands on main, or a line in the pull request's description.`,
        LINK_DEMO,
      ]
        .filter(Boolean)
        .join(' ');
    }
    if (before.page === 'going' && !card.share?.url) return 'Sharing your demo did not work (the owner sees why on the card): it is on no page the team can open.';
    return 'The owner stopped sharing your demo: it is on no page the team can open any more.';
  }

  /** The worker has just heard where its demo's page stands (the landing's message, say): no news of it follows. */
  private pageHeard(cardId: string) {
    const card = this.o.board.item(cardId);
    if (card) this.o.board.work(cardId, { page_heard: toJson(pageHeardOf(card.share)) });
  }

  /** A message that starts a turn, with what became of the demo's page before it. */
  private withPageNews(cardId: string, text: string): string {
    const news = this.pageNews(cardId);
    return news ? [news, text].filter(Boolean).join('\n\n') : text;
  }

  /**
   * Landed work's worker hears about it and may finish what remains (a migration, say) in its
   * workspace, which stays until then. Without a session to tell, the workspace goes at once.
   */
  private afterLanding(cardId: string, message: string, images: string[] = [], owner = false) {
    const row = this.o.board.row(cardId);
    if (!row.workspace || (!this.live.has(cardId) && !row.session_id)) return this.finish(cardId);
    this.deliver(cardId, message, images, { owner });
  }

  /** Landed work's worker is done: its session ends and its workspace is freed. */
  private finish(cardId: string) {
    this.end(cardId);
    this.bump(cardId);
    const row = this.o.board.row(cardId);
    const worktree = this.inWorktree(cardId);
    // the plan docs its branch adds are read before its workspace goes
    const reading = this.reading.get(cardId);
    if (worktree) {
      if (reading) void reading.finally(() => this.removeTree(row.workspace));
      else this.removeTree(row.workspace);
    } else if (row.workspace) {
      const removeLanded = () => this.o.workspaces.removeLanded(cardId, row.branch ?? '');
      // the card is done either way; a leftover worktree does no harm
      this.whileFreeing(cardId, row.workspace, reading ? reading.catch(() => {}).then(removeLanded) : removeLanded(), 'freeing a landed workspace');
    }
    const landed = fromJson(row.landed);
    this.o.board.work(cardId, finishedRow(row));
    this.o.board.workDone(cardId);
    // the work retrospective read the card's runs when its work ended
    if (!landed?.followUp) this.o.onWorkEnded?.(cardId, row.workspace);
  }

  /** The plan docs the card's branch adds, as plan references of the canvas. */
  private async planDocsAdded(cardId: string): Promise<string[]> {
    // a plan folder outside the repository has nothing in the branch: such a card named its doc when it started
    if (!this.o.board.row(cardId).idea || outsidePlanDir(this.o.adapter.planDocs.dir)) return [];
    const home = !this.o.repo || this.o.repo === this.o.board.home;
    return (await this.o.workspaces.addedFiles(cardId, this.o.adapter.planDocs.dir))
      .filter((f) => isPlanDoc(f, this.o.adapter.planDocs.exclude))
      .map((f) => (home ? f : `${this.o.repo}:${f}`));
  }

  /**
   * A prototype has served its purpose, whatever its state: its worker stops and the card goes into
   * the archive with its log, demo and summary. Discarded, its workspace and branch are thrown away;
   * built, they went to its idea, or the workstream `into`, before (`buildOn`). Git cleans the
   * workspace in the background; it is free once git is done.
   */
  endPrototype(cardId: string, end: 'discarded' | 'built', by: 'owner' | 'obeya' = 'owner', into?: string) {
    const card = this.card(cardId);
    if (!card.prototypeOf) throw new BadRequest('notPrototype', 'not a prototype');
    this.o.onWorkEnded?.(cardId, this.o.board.row(cardId).workspace);
    this.end(cardId);
    this.bump(cardId);
    this.o.board.work(cardId, { paused: null, pausing: null, snoozed: null });
    const workspace = this.o.workspaces.leasedBy(cardId);
    const { branch } = this.o.board.row(cardId);
    // the card goes anyway, its workspace once git has cleaned it; a leftover worktree does no harm
    if (workspace) this.whileFreeing(cardId, workspace, this.o.workspaces.discard(cardId, branch ?? ''), 'discarding a prototype');
    const idea = this.o.board.card(card.prototypeOf);
    const t = this.o.board.t.worker;
    this.o.board.log(cardId, 'state', by, end === 'discarded' ? t.prototypeDiscarded : into ? t.prototypeBuiltInto(into) : t.prototypeBuilt(idea?.title ?? ''));
    this.o.board.endPrototype(cardId, end, into);
    if (end === 'discarded' && this.o.board.item(card.prototypeOf)) this.o.board.log(card.prototypeOf, 'state', by, t.prototypeDiscardedOnIdea(card.title));
  }

  /**
   * The idea, or the workstream `into` names of the project it became (as its plan doc says, `by`
   * Obeya), is built on this prototype: its workspace and branch (renamed for that card) go to the
   * card, which names them before the prototype ends as built (a lease its card does not name is
   * freed). Settles with the workspace and branch the card has now, once git has renamed the branch.
   */
  buildOn(prototypeId: string, idea: Item, into?: string, by: 'owner' | 'obeya' = 'owner'): Promise<{ path: string; branch: string }> {
    const { workspace, branch } = this.o.board.row(prototypeId);
    if (!workspace || !branch) throw new BadRequest('noWorkspace', 'the prototype has no workspace to build on');
    const built = asBadRequestAsync(this.o.workspaces.transfer(prototypeId, idea.id, branch, branchName(idea.title, idea.id))).then((moved) => {
      this.o.board.work(idea.id, { workspace: moved.path, branch: moved.branch, built_on: prototypeId });
      this.endPrototype(prototypeId, 'built', by, into);
      return moved;
    });
    // until the card names the workspace, its lease is not settled, and a restart waits for git
    this.whileFreeing(prototypeId, workspace, built, 'building on a prototype');
    return built;
  }

  /**
   * What the card's work changes: once it landed, what the landing put on the default branch;
   * before, its branch in its workspace so far. Null when neither is there to read.
   */
  async diff(cardId: string, full: boolean): Promise<CardDiff | null> {
    const landed = landedAt(this.o.board.row(cardId));
    // landed work's workspace, while its worker finishes, has nothing left against the default branch
    const diff = landed ? await this.o.workspaces.landedDiff(landed.base, landed.commit, full) : await this.o.workspaces.diff(cardId, full);
    // its size, for the page to lay out the card's change list before it has read the change
    const size = diff && toJson<ChangeSize>(changeSize(diff));
    try {
      if (size && size !== this.o.board.row(cardId).change_size) this.o.board.work(cardId, { change_size: size });
    } catch {
      // the card went while its change was read
    }
    return diff;
  }

  /** The files of the card's change as they are now, as `diff` reads it, by a list no file name can pass for another in (`CardWorkspaces.changedFiles`). */
  changedFiles(cardId: string): Promise<string[]> {
    const landed = landedAt(this.o.board.row(cardId));
    return landed ? this.o.workspaces.changedFiles(cardId, landed) : this.o.workspaces.changedFiles(cardId);
  }

  /**
   * A file of the card's work, as its left column shows it: only one its change made or changed
   * (`changedFiles`), or an image a Markdown file of it shows from beside it, never any other file
   * of the workspace or the folder, nor a link standing for one. From its workspace (or the folder)
   * while it has one here, else from the commit it landed with or its branch. `local`: a file on
   * disk to open, for a landed card the checkout's copy. Null where it is none of those, or nothing
   * holds it.
   */
  async file(cardId: string, asked: string, local = false): Promise<FileAt | null> {
    const path = normalPath(asked);
    if (!path) return null;
    const row = this.o.board.row(cardId);
    const shipped = fromJson(row.shipped);
    // a fork's pull request to the original: its head merged into the main branch last holds the work as it is now
    const landed = row.state === 'live' ? (fromJson(row.pr)?.upstream?.merged ?? shipped?.commit) : fromJson(row.pr)?.onMain ? shipped?.commit : undefined;
    // to open: the checkout's copy only of what landed there, never for a branch elsewhere
    const ref = landed ?? (local ? undefined : (row.branch ?? undefined));
    const changed = await this.changedFiles(cardId);
    const at = (p: string, onDisk = local) => this.o.workspaces.fileOf(cardId, p, ref, onDisk);
    if (changed.includes(path)) return at(path);
    if (!isImage(path)) return null;
    for (const doc of changed.filter((p) => fileKind(p) === 'markdown')) {
      const md = await at(doc, false);
      const text = md && (await textOf(md));
      if (text && docImages(doc, text).includes(path)) return at(path);
    }
    return null;
  }

  /**
   * The card's pull request was merged, with `commit` the merge put on the base branch where GitHub
   * said: the work is live, the workspace free.
   */
  merged(cardId: string, commit?: string, note = this.o.board.t.worker.merged, comments?: Comments) {
    // the pull request that takes the card's work back: the work goes back onto its branch, for the owner to approve again
    if (fromJson(this.o.board.row(cardId).pr)?.rollback) return void this.revocations.rolledBack(cardId);
    // a fork's pull request to the original: its work is on the main branch since the approval, and the maintainers merged it there
    const upstream = fromJson(this.o.board.row(cardId).pr)?.upstream;
    if (upstream) return this.upstreamOver(cardId, this.o.board.t.pr.mergedUpstream(upstream.name), `${upstream.name} merged your pull request; the card is live.`);
    // one in another repository the work also needed: its landing on main stands, and nothing lands again
    const elsewhere = fromJson(this.o.board.row(cardId).pr);
    if (elsewhere?.onMain) return this.onMainOver(cardId, note, `Your pull request${elsewhere.more?.length ? 's' : ''} in ${[elsewhere, ...(elsewhere.more ?? [])].filter((p) => !p.closed).map((p) => `${p.repo ?? ''}#${p.number}`).join(', ')} ${elsewhere.more?.length ? 'were' : 'was'} merged; your work is on main since its landing, and the card is live.`);
    // merged in the original by its maintainers: nothing of it is on this repository's main branch to take back by
    const theirs = fromJson(this.o.board.row(cardId).pr);
    if (theirs?.adopted && theirs.repo && note === this.o.board.t.worker.merged) note = this.o.board.t.pr.mergedByMaintainers(adoptedPrName({ number: theirs.number ?? 0, repo: theirs.repo }));
    this.bump(cardId);
    this.refuseAsked(cardId, 'meanwhile your pull request was merged, and the card is live.');
    // a review card's PR where work lands on the local main: the checkout gets the merge, as the owner would pull it
    if (fromJson(this.o.board.row(cardId).contribution) && this.reviews.pulls()) void this.reviews.pullAfterMerge(cardId);
    // git reads them without blocking the server; the workspace goes only once it has (`finish`)
    const added = this.planDocsAdded(cardId).then((a) => this.o.board.planDocsLanded(cardId, a));
    this.reading.set(cardId, added);
    void added.finally(() => this.reading.get(cardId) === added && this.reading.delete(cardId));
    const { url, number, mergedHead } = fromJson(this.o.board.row(cardId).pr) ?? { url: null, number: undefined };
    const shipped: Shipped = { ...(commit ? { commit, base: `${commit}^` } : { fetch: true }), ...(url && number ? { pr: { url, number } } : {}), ...(mergedHead ? { head: mergedHead } : {}) };
    const page = this.workOver(cardId, 'live', commit ? { commit } : {}, { shipped: toJson(shipped) });
    this.o.board.log(cardId, 'state', 'obeya', note);
    this.o.onMerged?.(cardId);
    const review = !!fromJson(this.o.board.row(cardId).contribution);
    this.tellOver(
      cardId,
      [review ? 'The owner approved your handover, and Obeya merged the pull request; the card is live. Leave the PR as it is: Obeya comments the demo’s link on it.' : 'Your pull request was merged; the card is live.', page.text],
      comments,
      !!comments,
    );
  }

  /** The branches of the owner's a new task may work on (`AdoptedBranches.choices`). */
  branchChoices() {
    return this.adopted.choices();
  }

  /** Before work begins on a task: the owner's branch it works on, or a new one again with null (`AdoptedBranches.adopt`). */
  adoptBranch(cardId: string, branch: string | null) {
    if (this.folder) throw new BadRequest('inFolder', 'a folder without git has no branches');
    return this.adopted.adopt(cardId, branch);
  }

  /** "Take back approval": once its undo window is through, as `Item.revocable` says (`Revocations.revoke`). */
  revoke(cardId: string) {
    this.revocations.revoke(cardId);
  }

  /** The owner takes back "Take back approval" within its undo window (`Revocations.keep`). */
  keepApproval(cardId: string) {
    this.revocations.keep(cardId);
  }

  /** "Push only" on a review card (`ReviewCards.pushContribution`); clicked while its worker is still at work on the owner's words, it waits for the reply. */
  pushContribution(cardId: string, picks: string[] = []): Promise<ApproveResult | void> {
    const card = this.card(cardId);
    if (card.contribution && handedOver(card) && !this.approving.has(cardId) && !this.landing.has(cardId) && this.answerFirst(card, picks, 'push')) return this.approveAfterReply(cardId, this.card(cardId), { push: true }, true);
    if (card.contribution && handedOver(card) && !this.approving.has(cardId) && this.atWorkOn(cardId, card)) return this.approveAfterReply(cardId, card, { push: true });
    return this.reviews.pushContribution(cardId);
  }

  /**
   * Options the owner picked for the question of the demo report, not sent, as they approve (or push
   * a review card's changes): the worker hears them as their answer, which stands checked at the
   * question, and the approval waits for its reply, as one clicked while it is at work does. Returns
   * whether there was such an answer (options not among the question's are dropped).
   */
  private answerFirst(card: Item, picks: string[], how: 'approve' | 'direct' | 'push'): boolean {
    if (!(card.state === 'waiting' && card.need === 'demo' && card.question)) return false;
    const picked = card.question.options.filter((o) => picks.includes(o));
    if (!picked.length) return false;
    this.answerDemo(card, { text: pickedAnswer(picked, ''), images: [], spoken: false }, picked, how);
    return true;
  }

  /**
   * Whether the worker of the handed-over card is still at work on it: taking in the owner's words
   * (the card says so), or in a turn of its own that has not handed over (yet). Its work may still
   * change meanwhile; a turn that handed over only ends.
   */
  private atWorkOn(cardId: string, card: Item): boolean {
    return answering(card) || (this.takesLater(cardId) && !this.live.get(cardId)?.turn.handedOver);
  }

  /**
   * The owner approved (or pushed a review card's changes) while the worker is still at work on
   * their words: the approval waits for its reply (`afterReply`), which may change the work, the way
   * "Build it like this" waits for an idea's. The worker hears of it with its next step. A second
   * click while it waits says how instead of the first. A review card's approval goes out with the
   * PR's head its worker handed over, so it notes the handover it saw and the workspace's head then:
   * work changed since without a new handover would not go out with it. `told`: the worker heard of
   * the approval with the owner's answer it went with (`answerFirst`).
   */
  private async approveAfterReply(cardId: string, card: Item, how: ApproveAfter, told = false): Promise<ApproveResult> {
    const row = this.o.board.row(cardId);
    const handover = this.o.board.events(cardId).findLast((e) => e.kind === 'review' && e.author === 'worker')?.id;
    const head = card.contribution && row.workspace && !hostName(row.workspace) ? await gitAsync(row.workspace, 'rev-parse', 'HEAD').catch(() => undefined) : undefined;
    const before = this.o.board.row(cardId).approve_after;
    this.o.board.work(cardId, { approve_after: toJson({ ...how, ...(handover !== undefined ? { handover } : {}), ...(head ? { head } : {}) }) });
    if (!before) {
      this.o.board.log(cardId, 'state', 'owner', this.o.board.t.worker.approveAfterReply(approvalHow(how)));
      const live = this.live.get(cardId);
      if (live) live.toldApproval = told;
    }
    // the turn may have ended while git read the head
    this.afterReply(cardId, true);
    return { afterReply: true };
  }

  /** The worker asks the owner something while an approval waits for its reply: the approval lapses, and the card waits for them. */
  private lapseApproval(cardId: string) {
    const how = fromJson(this.o.board.row(cardId).approve_after);
    if (!how) return;
    this.o.board.work(cardId, { approve_after: null });
    this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.notApproved(approvalHow(how), 'question'));
  }

  /** "Don't approve after all": the approval that waited for the worker's reply is taken back, and the card waits for the owner once it replies. */
  unapprove(cardId: string) {
    const how = fromJson(this.o.board.row(cardId).approve_after);
    if (!how) return;
    this.o.board.work(cardId, { approve_after: null });
    this.o.board.log(cardId, 'state', 'owner', this.o.board.t.worker.unapproved(!!how.push));
    const live = this.live.get(cardId);
    if (live?.toldApproval) this.tellLater(cardId, 'The owner took back the approval they gave while you were at work: once your turn is over, the card waits for them again, as after any handover.');
  }

  /** The owner's approval that waits for the worker's reply, passed once with its next tool result. */
  private approvalNote(cardId: string, live: Live): string | undefined {
    if (live.toldApproval || this.live.get(cardId) !== live || !this.o.board.row(cardId).approve_after) return;
    live.toldApproval = true;
    return 'The owner approved your work while you are still at it on their words. Once you have replied and your turn is over, Obeya carries out their approval with your work as it stands then (your new handover, if you hand over again), without asking them again. Should you ask them something instead, it lapses, and the card waits for them.';
  }

  /**
   * The worker may be done with the owner's words (`replied`: with words for them or a new handover;
   * not: its turn broke off, its session ended): an approval that waited for that is carried out now,
   * after the code that ended the turn has run, unless the worker is still at work or asks the owner
   * something. What refuses it then (a landing turned away) shows on the card, which waits for the owner.
   */
  private afterReply(cardId: string, replied: boolean) {
    queueMicrotask(() => void this.approveAfterAll(cardId, replied));
  }

  /** Whether the worker handed over again after the handover `id` (none: after none). */
  private handedOverSince(cardId: string, id: number | undefined): boolean {
    return this.o.board.events(cardId).some((e) => e.kind === 'review' && e.author === 'worker' && (id === undefined || e.id > id));
  }

  private async approveAfterAll(cardId: string, replied: boolean) {
    const card = this.o.board.item(cardId);
    const how = card && fromJson(this.o.board.row(cardId).approve_after);
    if (!card || !how) return;
    if (card.state === 'waiting' && card.need !== 'question' && this.atWorkOn(cardId, card)) return;
    this.o.board.work(cardId, { approve_after: null });
    const t = this.o.board.t.worker;
    // a question of its own, also one in a new demo report, is the owner's to answer first
    const asks = card.need === 'question' || (handedOver(card) && !!card.question);
    if (!handedOver(card) || asks || !replied) return this.o.board.log(cardId, 'state', 'obeya', t.notApproved(approvalHow(how), asks ? 'question' : 'noReply'));
    if (card.contribution && how.head && !this.handedOverSince(cardId, how.handover)) {
      const ws = this.o.board.row(cardId).workspace;
      const now = ws ? await gitAsync(ws, 'rev-parse', 'HEAD').catch(() => undefined) : undefined;
      if (now !== how.head) return this.o.board.log(cardId, 'state', 'obeya', t.notApproved(approvalHow(how), 'unhanded'));
    }
    try {
      await (how.push ? this.reviews.pushContribution(cardId) : this.approve(cardId, how));
    } catch (e) {
      this.o.board.log(cardId, 'error', 'obeya', messageOf(e), e instanceof BadRequest ? { code: e.code } : {});
    }
  }

  /** The owner's own wording of the text that goes onto the PR with the worker's held changes (`ReviewCards.editHeld`). */
  editHeld(cardId: string, body: unknown) {
    this.reviews.editHeld(cardId, body);
  }

  /** A review card's pull request was closed without a merge (`ReviewCards.contributionClosed`). */
  contributionClosed(cardId: string, comments: string[] = []) {
    this.reviews.contributionClosed(cardId, comments);
  }

  /** The contributor answered while the review card waited for them, or pushed (`ReviewCards.contributorAnswered`). */
  contributorAnswered(cardId: string, note: string, message: string) {
    this.reviews.contributorAnswered(cardId, note, message);
  }

  /** "Push main, adapt the PR" on a review card (`ReviewCards.pushMainFor`). */
  pushMainFor(cardId: string) {
    this.reviews.pushMainFor(cardId);
  }

  /** The owner takes back "Push main" within its undo window (`ReviewCards.keepMainFor`). */
  keepMainFor(cardId: string) {
    this.reviews.keepMainFor(cardId);
  }

  /** A review card waiting for the owner looks again at whether its PR collides with the local main (`ReviewCards.recheckClash`). */
  recheckClash(cardId: string) {
    this.reviews.recheckClash(cardId);
  }

  /** Passes what happened on the pull request to the worker; the owner's log gets `note`. */
  prEvent(cardId: string, note: string, message: string) {
    this.o.board.log(cardId, 'state', 'obeya', note);
    this.deliver(cardId, message);
  }

  /**
   * The pull request was closed without a merge: the owner decides what happens. `again` where the
   * owner was asked before and what they answered came to nothing (it could not be opened again, say).
   */
  prClosed(cardId: string, again = false) {
    const pr = fromJson(this.o.board.row(cardId).pr);
    if (pr?.rollback) return void this.revocations.rollbackClosed(cardId);
    const t = this.o.board.t.worker;
    this.o.board.log(cardId, 'state', 'obeya', again ? t.prStillClosed : t.prClosed);
    // a fork's work is on its main branch already: it stays there, or the pull request is opened again
    if (pr?.upstream) return this.toOwner(cardId, { text: t.upstreamClosedQuestion(pr.upstream.name, pr.upstream.into), options: [t.reopen, t.keepOnMain(pr.upstream.into)] });
    // the work landed on main before: it stays there, or the pull request is opened again
    if (pr?.onMain) return this.toOwner(cardId, { text: t.elsewhereClosedQuestion, options: [t.reopen, t.keepOnMain('main')] });
    this.toOwner(cardId, {
      text: t.prClosedQuestion,
      options: [t.reopen, t.discardWork],
    });
  }

  /**
   * The pull requests in other repositories that the card's work, landed on main before, also needed
   * are over (merged, or closed and the owner keeps the work on main alone): the card is live with
   * that landing, and its worker hears `told`.
   */
  private onMainOver(cardId: string, note: string, told: string, comments?: Comments) {
    this.bump(cardId);
    this.refuseAsked(cardId, 'meanwhile the card is live.');
    const commit = fromJson(this.o.board.row(cardId).shipped)?.commit;
    const page = this.workOver(cardId, 'live', commit ? { commit } : {});
    this.o.board.log(cardId, 'state', 'obeya', note);
    this.tellOver(cardId, [told, page.text], comments, !!comments);
  }

  /**
   * The owner keeps the card's work on main without the pull request in another repository that was
   * closed unmerged: it stays closed, and once none of the card's others is open any more, the card is
   * live; until then it stays in them.
   */
  private keptOnMain(cardId: string, root: PrState, comments?: Comments) {
    const prs = [root, ...(root.more ?? [])];
    const closed = prs.filter((p) => p.closed).map((p) => `${p.repo ?? ''}#${p.number}`).join(', ');
    if (prs.every((p) => p.merged || p.closed))
      return this.onMainOver(cardId, this.o.board.t.worker.keptOnMain('main'), `The owner keeps the work on main without the pull request ${closed}: it stays closed, and the card is live.${comments ? '' : ' Leave it as it is.'}`, comments);
    this.backToWork(cardId);
    this.deliver(cardId, [`The owner keeps the work on main without the pull request ${closed}: it stays closed. The card stays in its other pull requests until they are merged.`, comments?.text ?? ''].filter(Boolean).join('\n\n'), comments?.images, { owner: true });
  }

  /**
   * A fork's pull request to the original is over (merged by its maintainers, or closed and the
   * owner keeps the work on the main branch alone): the card is live with what landed on the main
   * branch since the approval, and its worker hears `told`.
   */
  private upstreamOver(cardId: string, note: string, told: string, comments?: Comments) {
    this.bump(cardId);
    this.refuseAsked(cardId, 'meanwhile the card is live.');
    const page = this.workOver(cardId, 'live', {});
    this.o.board.log(cardId, 'state', 'obeya', note);
    this.tellOver(cardId, [told, page.text], comments, !!comments);
  }

  /**
   * What is pushed onto a fork's pull request to the original (`head`, PR `number`), merged into the
   * fork's main branch as well (`mergeIntoMain`); `ours` for the head the pull request was opened with
   * where its branch is a port of work that landed already. Null where the card no longer goes to the
   * original as the settings stand.
   */
  mergeUpstreamHead(cardId: string, head: string, number: number | undefined, ours: boolean) {
    const up = this.o.upstream?.();
    const pr = fromJson(this.o.board.row(cardId).pr)?.upstream;
    const branch = this.o.board.row(cardId).branch;
    if (!up || !pr || !branch || !this.o.workspaces.mergeIntoMain) return null;
    return this.o.workspaces.mergeIntoMain(cardId, { commit: head }, {
      message: `Merge ${number ? `pull request #${number} of ${pr.name}` : `the pull request to ${pr.name}`} into ${pr.into}${ours ? ' (on it already)' : ''}`,
      resolved: mergeBranch(branch, pr.into),
      push: !!this.o.adapter.push,
      ...(ours ? { ours: true, upstream: pr.ref } : {}),
      ...(number ? { fetch: { remote: up.remote, ref: `refs/pull/${number}/head` } } : {}),
    });
  }

  /**
   * The owner stops the card's worker: the card is planned again at once. Its workspace stays with
   * it where it holds work, so that starting again goes on from there, and is given back otherwise
   * once git has told (`hasWork`, without blocking the server), unless the card started again meanwhile.
   */
  stop(cardId: string): Promise<void> {
    const card = this.card(cardId);
    if (this.landing.has(cardId)) throw new BadRequest('notReady', 'the card’s work is landing or being taken back');
    if (card.finishing) {
      this.o.board.log(cardId, 'state', 'owner', this.o.board.t.worker.stopped);
      this.finish(cardId);
      return Promise.resolve();
    }
    if (!stoppable(card)) throw new BadRequest('noAgent', 'no agent works on this card');
    // its work is on main since its landing: stopped while in or asking about its pull request in another repository, the card is live with that landing, and nothing follows the pull request any more
    if (card.onMain) {
      this.o.board.log(cardId, 'state', 'owner', this.o.board.t.worker.stopped);
      this.finish(cardId);
      return Promise.resolve();
    }
    return this.planAgain(cardId, () => this.o.board.log(cardId, 'state', 'owner', card.pr ? this.o.board.t.worker.stoppedPrOpen(card.pr.number) : this.o.board.t.worker.stopped));
  }

  /**
   * The card is planned again, its worker ended (`stop`), after `said` logged why. Its workspace
   * stays with it where it holds work, and is given back otherwise once git has told.
   */
  private planAgain(cardId: string, said: () => void): Promise<void> {
    // comments held back for the worker stay in the conversation
    this.takeHeld(cardId);
    this.end(cardId);
    this.bump(cardId);
    const still = this.sameRun(cardId);
    const path = this.o.board.row(cardId).workspace;
    this.o.board.work(cardId, PLANNED_AGAIN);
    said();
    return this.o.workspaces.hasWork(cardId).then((keep) => {
      if (keep || !still() || this.o.board.row(cardId).workspace !== path) return;
      this.o.workspaces.release(cardId);
      this.o.board.work(cardId, { workspace: null });
    });
  }

  /**
   * Whether the owner may take the card's workspace from it for another card (`evict`): a clone it
   * holds while at work, waiting for the owner, or stopped with work in it; not once its work has
   * landed, nor a prototype's.
   */
  evictable(cardId: string): boolean {
    if (this.evicting.has(cardId)) return false;
    // from the row: the pools the board's snapshot shows ask for each card
    let row: CardRow;
    try {
      row = this.o.board.row(cardId);
    } catch {
      return false;
    }
    const state = row.state ?? 'planned';
    return !!row.workspace && this.o.workspaces.inClone(row.workspace) && !row.landed && !row.prototype_of && (state === 'working' || state === 'waiting' || state === 'planned');
  }

  /**
   * The owner takes the card's clone from it for a card waiting for one: its worker stops as with
   * `stop` (the card planned), the app there stops (`app.stop`, whatever `app.keep` says: another
   * card works there next), and its uncommitted work goes into a commit on its branch, which stays in
   * that clone (`kept_in`) until the card's next start takes it to the clone it gets then, the work
   * uncommitted again (`Workspaces.evict`). Settles once the clone is free, with whether the card's
   * worker was on it (the Coordinator queues it again then); where git fails, the card keeps the
   * clone, as a stopped card with work does.
   */
  async evict(cardId: string): Promise<boolean> {
    if (!this.evictable(cardId)) throw new BadRequest('notEvictable', 'the card holds no clone that can be taken from it');
    const card = this.card(cardId);
    const active = card.state !== 'planned';
    const path = this.o.board.row(cardId).workspace!;
    this.evicting.add(cardId);
    try {
      // its session ends before git keeps its work, and a stop still asking git (`stop`) gives nothing back afterwards
      const session = this.live.get(cardId)?.session;
      if (active) {
        // comments held back for the worker stay in the conversation
        this.takeHeld(cardId);
        this.end(cardId);
        this.o.board.work(cardId, PLANNED_AGAIN);
      }
      this.bump(cardId);
      this.o.board.work(cardId, { status_line: this.o.board.t.worker.evicting });
      await within(session?.done.catch(() => {}) ?? Promise.resolve(), EVICT_SESSION_WAIT);
      // parking the app may be under way already: it is through before the clone changes hands
      await this.apps.stopping.get(cardId)?.catch(() => {});
      const stop = this.o.adapter.app?.stop;
      if (stop) {
        const result = await runAppCommand(path, stop, { card: cardId, trusted: this.o.trustedProgram });
        // one Obeya did not run: what the card's agents started there ends as the clone changes hands (`Workspaces.quiet`)
        if (!result.ok && !result.refused) this.o.board.log(cardId, 'error', 'obeya', this.o.board.t.worker.parkFailed(clip(result.output, 600)));
      }
      let kept: string | null;
      try {
        kept = await this.o.workspaces.evict(cardId);
      } catch (e) {
        this.o.board.log(cardId, 'error', 'obeya', this.o.board.t.worker.evictFailed(messageOf(e)));
        return false;
      }
      // deleted meanwhile: its row stays, to be restored without the clone
      this.o.board.work(cardId, { workspace: null, parked: null, app: null, ...(kept ? { kept_in: kept } : {}) });
      this.o.board.log(cardId, 'state', 'owner', this.o.board.t.worker.evicted(path));
      return active;
    } finally {
      this.evicting.delete(cardId);
      if (this.o.board.row(cardId).status_line === this.o.board.t.worker.evicting) this.o.board.work(cardId, { status_line: null });
    }
  }

  /**
   * The owner pauses the card's worker while it is in a turn: its session ends at once, in the
   * middle of a step if need be, and whatever it ran with it (background work included). Card,
   * state, workspace, branch and session stay; the slot it held is free. It goes on where it stopped
   * once the owner resumes it or writes to it (`deliver`); what Obeya has for it meanwhile waits
   * until then, and its app is parked like a waiting card's. A worker taking in the owner's
   * words on its handover is paused the same way: the card still waits for approval, and the
   * worker finishes taking them in once it goes on.
   */
  pause(cardId: string) {
    const card = this.card(cardId);
    if (!pausableNow(card)) throw pauseRefused(card, true);
    this.halt(cardId);
  }

  /**
   * The owner pauses the card's worker at a safe point (the card's pause, the canvas's): it hears so
   * and ends its turn once the step it is in is done, as for a restart, and is paused then as on
   * `pause`. Should it not have ended its turn after a while, it is paused at once. One with nothing
   * running that could be cut off midway (its workspace is being made ready, it waits for the usage
   * limit) is paused at once.
   */
  pauseAtSafePoint(cardId: string) {
    const card = this.card(cardId);
    if (!pausable(card)) throw pauseRefused(card, false);
    const live = this.live.get(cardId);
    if (!live?.busy || live.limited) return this.halt(cardId);
    const limit = this.o.pauseLimit ?? PAUSE_LIMIT;
    this.o.board.pausing(cardId);
    live.session.send(pauseNotice(limit));
    this.pausing.set(cardId, limit, () => {
      if (this.o.board.item(cardId)?.pausing) this.halt(cardId);
    });
  }

  /**
   * Pauses the card's worker: its session ends at once with whatever it ran, and the message it had
   * not taken in yet goes to it with the rest once it goes on.
   */
  private halt(cardId: string) {
    const held = this.suspend(cardId);
    this.o.board.paused(cardId, held.length ? { held } : {});
    this.apps.parkLater(cardId);
  }

  /**
   * The worker's session ends at once, with whatever it ran, for the owner's pause or snooze: what
   * waits for it once it goes on, the message it had not taken in yet after what a pause held already.
   */
  private suspend(cardId: string): NonNullable<PausedState['held']> {
    const pending = this.live.get(cardId)?.pending;
    const held = this.pausedOf(cardId)?.held ?? [];
    this.end(cardId);
    this.bump(cardId);
    this.reconnecting.clear(cardId);
    this.pausing.clear(cardId);
    return [...held, ...(pending ? [pending] : [])];
  }

  /**
   * The worker ended its turn while the owner waited for it to pause at a safe point: it is paused
   * now. What its turn did stands: words for the owner on its handover answer theirs, and work the
   * owner approved already lands once handed over.
   */
  private pausedAtSafePoint(cardId: string, card: Item, approved: boolean, handedOver: boolean, spoke: boolean) {
    if (answering(card) && (handedOver || spoke)) this.answerTaken(cardId, spoke);
    this.halt(cardId);
    if (handedOver && card.state === 'working' && approved) void this.landApproved(cardId);
  }

  /**
   * The owner lets the paused worker go on, whatever the card's state; it hears what came for it
   * meanwhile. One about to pause at a safe point hears that it works on instead.
   */
  resume(cardId: string) {
    const card = this.card(cardId);
    if (card.pausing) {
      this.pauseTakenBack(cardId);
      this.live.get(cardId)?.session.send(PAUSE_TAKEN_BACK);
      return;
    }
    if (!card.paused) throw notPaused();
    this.deliver(cardId, '', [], { owner: true });
  }

  /** The owner lets the worker about to pause at a safe point go on after all (`resume`, or their words to it). */
  private pauseTakenBack(cardId: string) {
    this.pausing.clear(cardId);
    this.o.board.pauseTakenBack(cardId);
    const live = this.live.get(cardId);
    if (live) live.pauseHeld = false;
  }

  /**
   * A scratch Obeya's idle workers (`--idle-workers`): a script acts as the card's agent
   * (`scripts/scratch-obeya.ts --say`), for a check of what the owner sees while one works. Its
   * words go into the conversation as an agent's text does, and its tools (report, reply, ask,
   * ready_for_review, …) run as the agent's do, through the same code; no turn starts or ends by
   * itself, `end` ends the one under way as the agent would. A card without a session (one staged at
   * work) gets a stand-in for it. Returns what the agent would have read as the tool's result.
   */
  async standIn(cardId: string, act: { say: string } | { tool: string; args?: Record<string, unknown> } | { end: true } | { limit: number } | { background: string }): Promise<string> {
    const card = this.card(cardId);
    const live = this.live.get(cardId);
    // the agent starts background work (a command run in the background), beside what already runs of it
    if ('background' in act) {
      const description = String(act.background).trim();
      if (!live || !description) throw new BadRequest('invalid', 'background takes the work\'s description, on a card whose agent is at work');
      const running = [...live.tasks].map(([id, t]) => ({ id, description: t.description }));
      this.onEvent(cardId, live, { type: 'background', tasks: [...running, { id: `stand-in-${running.length + 1}`, description }] });
      return 'Runs in the background.';
    }
    // its harness's usage limit stops the agent's turn, for `limit` minutes
    if ('limit' in act) {
      const minutes = Number(act.limit);
      if (!live || !(minutes > 0)) throw new BadRequest('invalid', 'limit takes the minutes it holds, on a card whose agent is at work');
      const resetsAt = Date.now() + minutes * 60_000;
      this.onEvent(cardId, live, { type: 'error', message: `You've hit your session limit · resets ${new Date(resetsAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`, limit: { resetsAt } });
      this.onEvent(cardId, live, { type: 'idle' });
      return 'The usage limit stopped its turn.';
    }
    // the agent ends its turn, as an idle worker never does by itself
    if ('end' in act) {
      if (live) this.onEvent(cardId, live, { type: 'idle' });
      return 'Turn ended.';
    }
    if ('say' in act) {
      const text = String(act.say).trim();
      if (!text) throw new BadRequest('emptyText', 'say must be a non-empty string');
      if (live) this.onEvent(cardId, live, { type: 'text', text });
      else this.o.board.log(cardId, 'say', 'worker', clip(text, 12000));
      return 'Shown on the card.';
    }
    const stand: Live = live ?? newLive({ host: null, acted: true, busy: false, work: new BackgroundWait(() => {}), preferences: '', standIn: true });
    const tool = this.tools.for(cardId, stand, !!card.prototypeOf).find((t) => t.name === act.tool);
    if (!tool) throw new BadRequest('invalid', `the card's agent has no tool ${act.tool}`);
    // as the SDK checks a call against the tool's schema
    const args = z.object(tool.schema).safeParse(act.args ?? {});
    if (!args.success) throw new BadRequest('invalid', `${act.tool}: ${args.error.message}`);
    // a tool call is a step of the turn, as the agent's own calls are: it takes in the owner's words that waited for it
    if (live) live.turn.acted = true;
    this.takeUnheard(cardId);
    return await tool.run(args.data);
  }

  /**
   * The owner snoozes the card's worker until `until` (ISO), whether it is in a turn or between
   * turns: as on a pause, its session ends at once and what Obeya has for it meanwhile waits; at the
   * time it goes on where it stopped. A worker snoozed already only gets the new time.
   */
  snooze(cardId: string, until: string) {
    const card = this.card(cardId);
    if (card.snoozed) return this.o.board.snooze(cardId, { ...card.snoozed, until, ...(card.snoozed.by === 'agent' ? { moved: true as const } : {}) }, 'owner');
    this.o.board.work(cardId, { paused: toJson({ held: this.suspend(cardId) }), pausing: null });
    this.o.board.snooze(cardId, { until, by: 'owner' });
    this.apps.parkLater(cardId);
  }

  /** The snoozed worker wakes and goes on: at its time (`timeUp`), as the card it waits on got there or no longer can (`met`), or because the owner wakes it now. */
  wake(cardId: string, timeUp = false, met?: Awaited) {
    this.card(cardId);
    const s = this.o.board.snoozedOf(cardId);
    if (!s || s.waiting) throw new BadRequest('notSnoozed', 'the agent is not snoozed');
    this.deliver(cardId, '', [], { owner: true, woke: { timeUp, met } });
  }

  /**
   * A planned card snoozed to start later starts now: at its time (`timeUp`), or because the owner
   * starts it earlier. Its worker hears with its task when the card was to start, so a task that
   * says "in two weeks" is read as due now.
   */
  startsNow(cardId: string, timeUp: boolean) {
    const s = this.o.board.unsnooze(cardId, timeUp ? 'time' : 'owner');
    if (s?.until) this.startsAt(cardId, s.until, s.by, timeUp);
  }

  /**
   * What the card's worker hears with its task: when the card was set to start (`by` its proposing
   * agent or the owner), and that the time has come (`due`) or the owner started it earlier.
   */
  startsAt(cardId: string, until: string, by: Snooze['by'], due: boolean) {
    const at = MESSAGES.en.at(Date.parse(until));
    const who = by === 'agent' ? 'The agent that proposed this card set it to start' : 'The owner set this card aside to start';
    const text = due ? `${who} at ${at}, and that time has come: what the task leaves for later is due now.` : `${who} at ${at}; the owner started it earlier, now.`;
    this.tellLater(cardId, text);
  }

  /** What the owner's pause holds for the worker, or null when it is not paused. */
  private pausedOf(cardId: string): PausedState | null {
    return fromJson(this.o.board.row(cardId).paused);
  }

  /** The repository's settings changed, which apply where they are read. */
  settingsChanged() {
    this.apps.follow();
  }

  /** After a restart (`repo`: of this repository's agents alone): resume every card whose worker was in the middle of a turn. */
  resumeAll(repo = false) {
    const restarted = repo ? REPO_RESTARTED : RESTARTED;
    this.reviews.reprobeClashes();
    for (const i of this.o.board.items()) {
      if (this.o.repo && i.repo !== this.o.repo) continue;
      // the page reloaded: the owner may watch on, or have gone
      if (i.held?.length) this.releaseLater(i.id, this.o.holdGrace ?? HOLD_GRACE);
      const row = this.o.board.row(i.id);
      // its worker was at work when the workers stopped (`shutdown`)
      const cutOff = !!row.resumes;
      if (cutOff) this.o.board.work(i.id, { resumes: null });
      const landed = fromJson(row.landed);
      // taking back its approval was cut off (a restart waits for it; a crash does not)
      if (landed?.revoking) {
        void this.revocations.recover(i.id).catch((e: unknown) => console.error(`taking back the approval of ${i.id} after a restart:`, e));
        continue;
      }
      // a snoozed worker sleeps on until its time, a restart notwithstanding
      if (row.snoozed && !fromJson(row.snoozed).waiting) {
        // the owner's snooze holds what Obeya has for the worker, as a pause does; a restart the worker
        // waited for after the landing has happened, which wakes one that snoozed by itself
        this.pausedOverRestart(i.id, landed);
        continue;
      }
      // about to pause at a safe point, it paused for the restart: it stays paused (an idea's or
      // Question card's agent, which a restart of this repository's agents leaves running, pauses by itself)
      if (row.pausing && !row.paused && i.kind !== 'question' && i.state !== 'idea') this.o.board.paused(i.id);
      // the owner's pause holds across the restart
      if (row.paused || (row.pausing && i.kind !== 'question' && i.state !== 'idea')) {
        this.pausedOverRestart(i.id, landed);
        continue;
      }
      if (landed && row.workspace) {
        this.resumeLanded(i, landed, row.session_id, repo);
        continue;
      }
      // an approval that waited for a turn the restart cut off after its handover: that turn is over
      if (row.approve_after && !answering(i)) this.afterReply(i.id, true);
      // a worker taking in the owner's words on its handover was in the middle of a turn too
      if (answering(i)) {
        if (row.workspace && row.session_id) this.launch(i.id, restarted, row.session_id);
        else this.answerTaken(i.id);
        continue;
      }
      // landed on main, and in a pull request in another repository since: the restart for that landing
      // has happened, which a worker that waited for it hears
      const elsewhere = fromJson(row.pr);
      if (elsewhere?.onMain?.restarts) {
        const { restarts: _, waits, ...rest } = elsewhere.onMain;
        this.o.board.work(i.id, { pr: toJson({ ...elsewhere, onMain: rest }) });
        if (waits && row.workspace && row.session_id && i.state === 'inPr') {
          this.launch(i.id, `${repo ? 'Obeya runs' : 'Obeya has started again and runs'} main with your change now. ${restarted}`, row.session_id);
          continue;
        }
      }
      // a landing the restart cut off: the card waits for the owner's approval again
      if (i.landing) this.o.board.work(i.id, { approved_at: null });
      // a pull request waits for its reviewers, but a worker that was at work on it (review comments,
      // a failed check) and paused for the restart goes on with what it left for after it
      if (this.apps.waitsForOwner(i.id) && !(cutOff && i.state === 'inPr')) {
        this.apps.parkLater(i.id);
        continue;
      }
      if (i.state !== 'working' && i.state !== 'inPr') continue;
      if (!row.workspace) continue;
      if (row.session_id) this.launch(i.id, restarted, row.session_id);
      // it never reported a session: start one with the card
      else if (i.state === 'working') this.launch(i.id, this.brief.briefing(i, row.branch ?? '', true), undefined, this.brief.taskImages(i));
    }
    // what stood taken for good before the restart is freed now, not only at the next change
    this.settleLeases();
    void this.listFiles();
  }

  /**
   * A folder's cards handed over without a demo before Obeya kept which of them have files to show
   * (`files` empty), on the canvas or archived: those whose change still has some get the list.
   */
  private async listFiles() {
    if (!this.folder) return;
    const unlisted = (items: Item[]) => items.filter((i) => i.kind === 'task' && (!this.o.repo || i.repo === this.o.repo) && !i.files && !i.demo && i.state !== 'working');
    const list = async (cards: Item[]) => {
      for (const i of cards) {
        if (!this.o.board.events(i.id).some((e) => e.kind === 'review')) continue;
        if (!(await this.showsFiles(i.id))) continue;
        const row = this.o.board.row(i.id);
        if (!row.files && !row.demo) this.o.board.work(i.id, { files: '[]' });
      }
    };
    await list(unlisted(this.o.board.items()));
    // the archive a page at a time, the server answering between them
    for await (const page of this.o.board.archived.pages()) await list(unlisted(page));
  }

  /** Whether the card's change has files its left column shows (`shownFiles`), beside the ones its worker named. */
  private async showsFiles(cardId: string): Promise<boolean> {
    return shownFiles(await this.diff(cardId, false).catch(() => null)).length > 0;
  }

  /** Settles the leases once the change that called is through, not in the middle of it. */
  private settleLater() {
    if (this.settling) return;
    this.settling = true;
    queueMicrotask(() => {
      this.settling = false;
      this.settleLeases();
    });
  }

  /**
   * Frees the workspaces of cards that will not work in them again, which would otherwise stay
   * taken for good, a restart notwithstanding (`leaseEnded`): one its card no longer names or is done
   * with, a deleted card's, and a workstream's that no worker is on (stopped, say, and its work
   * merged by hand) once the plan doc on the default branch ticks it off or no longer has it. A
   * workstream still in its pull request then counts as merged, which its worker hears as from the
   * pull request's watcher: the doc says so, though the watcher may not see it.
   */
  private settleLeases() {
    if (this.folder) return;
    for (const { path, card_id: id } of this.o.workspaces.list()) {
      // a workspace being made ready is freed once git is done, and so is one git is freeing
      if (!id || this.kept.has(path) || this.preparing.has(id) || this.freeing.has(path)) continue;
      const ended = this.o.board.leaseEnded(id, path);
      if (!ended) continue;
      if (ended === 'archived') {
        this.whileFreeing(id, path, this.archivedLease(id, path), 'giving back the workspace of an archived card');
        continue;
      }
      if (ended === 'merged') {
        this.merged(id, undefined, this.o.board.t.worker.mergedTicked);
        continue;
      }
      const abandoned = this.o.workspaces.abandon(path).then(
        (freed) => {
          // a worktree with uncommitted changes stays, and is not looked at again until Obeya starts anew
          if (!freed) return void this.kept.add(path);
          // a deleted card brought back and started meanwhile works there again: its worktree is made anew
          if (!this.o.board.leaseEnded(id, path)) return;
          this.o.board.freed(id, path);
          if (ended === 'ticked') this.o.board.log(id, 'state', 'obeya', this.o.board.t.worker.tickedFreed);
          if (ended === 'gone') this.o.board.log(id, 'state', 'obeya', this.o.board.t.worker.goneFreed);
        },
        (e: unknown) => {
          console.error('freeing the workspace of a card done with it:', e);
          this.kept.add(path);
        },
      );
      this.whileFreeing(id, path, abandoned, 'freeing the workspace of a card done with it');
    }
  }

  /**
   * The archive took a stopped card with its workspace at `path` while its repository did not run on
   * the canvas; now that it runs, the workspace goes back to the pool. A clone goes as when the owner
   * takes it for another card (`Workspaces.evict`): the card's branch stays there, its uncommitted
   * work in a commit on it, for its next start; where git cannot reach it, the clone stays the card's.
   * A worktree takes nothing from the pool: it goes where it holds no work, and stays the card's
   * otherwise. The card does not start meanwhile (`evicting`), brought back onto the canvas or not.
   */
  private async archivedLease(cardId: string, path: string) {
    const still = () => this.o.board.leaseEnded(cardId, path) === 'archived';
    this.evicting.add(cardId);
    try {
      if (this.o.workspaces.inClone(path)) {
        const kept = await this.o.workspaces.evict(cardId);
        if (!kept) return;
        // brought back and deleted meanwhile, the card keeps where its branch is, for its restore
        this.o.board.keptIn(cardId, kept);
        this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.archivedFreed(kept));
        return;
      }
      const work = await this.o.workspaces.hasWork(cardId);
      if (!still()) return;
      if (work) return void this.kept.add(path);
      this.o.workspaces.release(cardId);
      this.o.board.work(cardId, { workspace: null, parked: null, app: null });
    } catch (e) {
      this.kept.add(path);
      this.o.board.log(cardId, 'error', 'obeya', this.o.board.t.worker.evictFailed(messageOf(e)));
    } finally {
      this.evicting.delete(cardId);
    }
  }

  /**
   * Git frees the card's workspace at `path` in the background (`freeing`), or puts it back on the
   * branch of a restored card: the board changes once it is done, the pool having a workspace more
   * where it was freed. What goes wrong is logged under `what`.
   */
  private whileFreeing(cardId: string, path: string, done: Promise<unknown>, what: string) {
    const freeing: { card: string; done: Promise<void> } = { card: cardId, done: Promise.resolve() };
    freeing.done = done
      .then(() => {})
      .catch((e: unknown) => console.error(`${what}:`, e))
      .finally(() => {
        if (this.freeing.get(path) === freeing) this.freeing.delete(path);
        this.o.board.changed();
      });
    this.freeing.set(path, freeing);
  }

  /** The card's workspace goes back (`Workspaces.removeLanded`), its session ended: it holds none any more. */
  private freeWorkspace(cardId: string) {
    this.end(cardId);
    this.bump(cardId);
    const row = this.o.board.row(cardId);
    if (row.workspace) this.whileFreeing(cardId, row.workspace, this.o.workspaces.removeLanded(cardId, row.branch ?? ''), 'freeing a workspace');
    this.o.board.work(cardId, { workspace: null, landed: null, app: null, status_line: null });
  }

  /** Settles once the workspaces git is freeing now are free: for tests, as `prepared`. */
  async freed(): Promise<void> {
    while (this.freeing.size) await Promise.all([...this.freeing.values()].map((f) => f.done));
  }

  /**
   * A deleted card is restored: it takes back the workspace it had, where it can, on its own branch;
   * else its session, still open in its pull request, ends, and its next start (or what comes next for
   * its worker, `regain`) takes another, with its branch from that clone where it is still there.
   */
  restored(cardId: string) {
    const row = this.o.board.row(cardId);
    const path = row.workspace;
    if (!path) return;
    this.kept.delete(path);
    const retaken = row.branch ? this.o.workspaces.retake(cardId, path, row.branch) : null;
    if (!retaken) {
      // another card works in that clone now: the card's branch stays there, for its next start to take from it,
      // or for the fresh workspace its session goes on in once something comes for it (`regain`), not in that clone
      const taken = this.o.workspaces.inClone(path) && this.o.workspaces.list().some((w) => w.path === path && w.card_id);
      if (this.live.has(cardId)) {
        this.end(cardId);
        this.bump(cardId);
      }
      return void this.o.board.work(cardId, { workspace: null, app: null, parked: null, ...(taken ? { kept_in: path } : {}) });
    }
    this.o.board.changed();
    if (!retaken.ready) return;
    const back = retaken.ready.then(
      () => {},
      (e: unknown) => {
        if (this.o.board.row(cardId).workspace !== path) return;
        // the card's branch stays in that clone, unless it is gone, for the next start to take from it
        const kept = e instanceof BranchGone ? {} : { kept_in: path };
        // a start waiting for it puts the card back itself
        this.o.board.work(cardId, this.preparing.has(cardId) ? kept : { workspace: null, app: null, parked: null, ...kept });
      },
    );
    // deleted again meanwhile, the card gives it back once git is done
    this.whileFreeing(cardId, path, back, 'taking back the workspace of a restored card');
  }

  /**
   * After a restart, a paused or snoozed worker stays so: a restart it waited for has happened, which
   * it hears once it goes on (`deliver`, which wakes a worker that snoozed by itself).
   */
  private pausedOverRestart(cardId: string, l: LandedState | null) {
    this.apps.parkLater(cardId);
    if (!l?.restarts) return;
    this.o.board.work(cardId, { landed: toJson(settled(l)) });
    this.deliver(cardId, RUNS_YOUR_CHANGE);
  }

  /** After a restart (`repo`: of this repository's agents alone): landed work's worker goes on with what remains; the restart it waited for has happened. */
  private resumeLanded(card: Item, l: LandedState, session: string | null, repo: boolean) {
    if (!session) return this.finish(card.id);
    this.o.board.work(card.id, { landed: toJson(settled(l)) });
    // an open question waits for its answer, which resumes the session
    if (card.state === 'waiting') return this.apps.parkLater(card.id);
    const restarted = repo ? REPO_RESTARTED : RESTARTED;
    this.launch(card.id, l.restarts ? `${repo ? 'Obeya runs' : 'Obeya has started again and runs'} main with your change now. ${restarted}` : restarted, session);
  }

  /** Settles once the workspaces git is making ready now are ready (or failed), their workers started: for a start begun elsewhere (the Coordinator, the owner's question). */
  async prepared(): Promise<void> {
    while (this.preparing.size) await Promise.all([...this.preparing.values()].map((p) => p.done));
  }

  /** The cards whose worker is in a turn, and those whose workspace is made ready for it, each holding a slot on its machine. */
  inTurn(): string[] {
    return [...new Set([...[...this.live].filter(([, l]) => l.busy).map(([id]) => id), ...this.preparing.keys()])];
  }

  /** The cards whose worker is in a turn, each with its background work that runs and whether the turn waits only for that work, and those whose worker paused for the restart that is due. */
  private turnsShown(): Map<string, WorkerTurn> {
    const turns = new Map<string, WorkerTurn>();
    for (const [id, l] of this.live) {
      const moveTo = this.moveTo(id, l);
      const elsewhere = moveTo ? { moveTo } : {};
      if (l.busy) turns.set(id, { tasks: [...l.tasks.values()].map(({ description, since }) => ({ description, since })), over: l.work.waiting, ...elsewhere });
      else if (this.pausedForDue(l)) turns.set(id, { tasks: [], over: true, restart: true });
      else if (moveTo) turns.set(id, { tasks: [], over: true, waits: true, moveTo });
    }
    return turns;
  }

  /**
   * What the card's worker could go on with instead of waiting for its harness's limit ("Continue
   * with …"): while it waits for it at work on the card (or its pull request), and the other harness
   * is to be had now.
   */
  private moveTo(cardId: string, l: Live): MoveTo | undefined {
    if (l.limited === undefined || !this.o.moveTo) return undefined;
    // the row alone: the board's items ask this as they are built
    const row = this.o.board.row(cardId);
    if (row.state !== 'working' && row.state !== 'inPr') return undefined;
    // a host's harnesses and logins are its own: there the worker waits
    if (hostName(row.workspace)) return undefined;
    const from = l.on?.harness ?? sessionHarness(row.session_id ?? '');
    const to = this.o.moveTo(from, l.on?.effort);
    return to && { to, from, until: new Date(l.limited).toISOString(), ...(l.outage ? { outage: true as const } : {}) };
  }

  /**
   * "Continue with …" on a card whose worker waits for its harness's limit: its session ends, and a
   * new one on another harness (`moveTo`, or the one picked) takes over the card's work, told what the one before did
   * (its conversation on the card, its transcript, the branch). The card runs there from then on,
   * after a restart too: its own harness and model become that one's.
   */
  continueElsewhere(cardId: string, pick?: unknown): Promise<void> {
    const live = this.live.get(cardId);
    if (!live) throw new BadRequest('notLimited', "no agent works on the card");
    const move = this.moveTo(cardId, live);
    if (!move) throw new BadRequest('notLimited', "the card's agent does not wait for a limit, or the other harness cannot take over now");
    const { from } = move;
    const picked = pick === undefined || pick === null ? undefined : pickedOn(pick, from);
    // a harness picked that cannot take over now (not ready, at its own limit) is refused
    if (picked && picked.harness !== move.to.harness && !this.o.moveTo?.(from, live.on?.effort, picked.harness)) throw new BadRequest('notLimited', `${HARNESS_NAMES[picked.harness]} cannot take over now`);
    const to = picked ?? move.to;
    const card = this.card(cardId);
    const row = this.o.board.row(cardId);
    const until = live.limited!;
    const outage = !!live.outage;
    const transcript = row.session_id && !hostName(row.workspace ?? '') ? findTranscript(row.session_id, row.workspace) : null;
    const t = this.o.board.t;
    const still = this.sameRun(cardId);
    // the new agent starts once the one before has gone (its background work with it), so the two never work in the workspace at once
    const gone = live.session.done;
    this.end(cardId);
    this.unlimited(cardId, live);
    this.o.board.work(cardId, { agent: toJson<CardAgent>({ harness: to.harness, model: to.model, effort: to.effort }), session_id: null });
    this.o.board.log(cardId, 'state', 'obeya', t.worker.movedByOwner(HARNESS_NAMES[from], agentName(to)));
    const briefing = this.brief.briefing(card, row.branch ?? '', true);
    const takeover = takeoverNote(from, until, outage, this.conversationText(cardId), transcript);
    return gone.then(() => {
      // stopped, or taken on otherwise, meanwhile
      if (!still() || this.live.has(cardId) || this.o.board.item(cardId)?.state !== card.state) return;
      this.launch(cardId, `${briefing}\n\n${takeover}`, undefined, this.brief.taskImages(card));
    });
  }

  /** The card's conversation as an agent that takes it over reads it: who said what, oldest first, the newest last. */
  private conversationText(cardId: string): string {
    const who: Record<string, string> = { owner: 'The owner', worker: 'The agent', coordinator: 'Obeya', obeya: 'Obeya', project: "The project's agent", explorer: "The idea's agent" };
    const lines = this.o.board
      .events(cardId)
      .filter((e) => ['say', 'question', 'answer', 'hint', 'review', 'report'].includes(e.kind))
      .map((e) => `${who[e.author] ?? e.author}${e.kind === 'report' ? ' (status)' : e.kind === 'review' ? ' (handover)' : e.kind === 'question' ? ' (question)' : ''}: ${clip(e.text, 4000)}`);
    return lines.slice(-60).join('\n\n');
  }

  /**
   * Whether the worker ended its turn for the restart that is due and waits for it: not while its
   * background work still runs, which the restart waits for in turn.
   */
  private pausedForDue(l: Live): boolean {
    return !!this.restart && !!l.restartPaused && !l.busy;
  }

  /** How many of these workers are in a turn on a machine (null: the one Obeya runs on). */
  busyOn(host: string | null): number {
    const on = (id: string) => {
      const live = this.live.get(id);
      if (live) return live.host;
      // a clone that turned out dirty gave way to one on another machine, perhaps
      const at = this.o.workspaces.leasedBy(id);
      return at ? hostName(at) : this.preparing.get(id)!.host;
    };
    return this.inTurn().filter((id) => on(id) === host).length;
  }

  /**
   * The cards whose workspace git works in now, apart from a turn: being made ready, landing, being
   * approved, freed or taken from them. They hold their canvas from being deleted whatever their state.
   */
  gitBusy(): string[] {
    return [...new Set([...this.preparing.keys(), ...this.landing, ...this.approving, ...[...this.freeing.values()].map((f) => f.card), ...this.evicting])];
  }

  /**
   * The cards whose worker is in the middle of a turn (or whose ended turn waits for its background
   * work), and those whose workspace is being made ready, freed or taken from them (`evict`) or whose work is landing or being
   * approved (a review card's push, comment and merge): a restart would cut off git, or the forge, midway.
   */
  busyCards(): string[] {
    return [...new Set([...this.inTurn(), ...this.landing, ...this.approving, ...[...this.freeing.values()].map((f) => f.card), ...this.evicting])];
  }

  /**
   * Obeya is about to restart (or no longer is): workers in the middle of a turn hear so and pause
   * at a safe point, and those that start a turn before the restart hear it with their message.
   */
  restartDue(due: DueRestart | null) {
    this.restart = due;
    if (!due) {
      // a card whose worker paused for it showed so while it was due; a later restart is told anew
      const paused = [...this.live].filter(([, l]) => l.restartPaused).map(([id]) => id);
      for (const live of this.live.values()) {
        live.restartPaused = false;
        live.toldRestart = false;
      }
      if (paused.length) this.o.board.changed();
      // a worker that paused for it goes on, with the owner's words that waited meanwhile; one that
      // asked or handed over before it paused waits for the owner
      for (const cardId of this.live.keys()) {
        if (this.takesLater(cardId)) continue;
        const card = this.o.board.item(cardId);
        if (paused.includes(cardId) && card && !needsYou(card)) this.deliver(cardId, RESTART_OFF);
        else if (this.unheard(cardId).length) this.deliver(cardId, '');
      }
      return;
    }
    for (const [cardId, live] of this.live) {
      if (!live.busy || live.toldRestart) continue;
      this.tellRestart(cardId, live);
      live.session.send(restartNotice(due));
      this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.restartDue(pauseOf(due)));
    }
  }

  shutdown() {
    // workers of a repository started afresh are its new ones: these settle no lease any more
    this.unwatch();
    this.unlimits?.();
    this.unlifts?.();
    this.shut = true;
    // a worker in a turn, or paused for the restart, is resumed by the next start whatever its card's state
    for (const [id, l] of this.live) if ((l.busy || l.restartPaused) && this.o.board.item(id)) this.o.board.work(id, { resumes: 1 });
    for (const id of [...this.live.keys()]) this.end(id);
    this.reconnecting.clearAll();
    this.pausing.clearAll();
    // comments held back go from the new workers, which hold them again as they resume
    this.holding.clearAll();
    // nor an approval still in its undo window before it is taken back
    this.revocations.shutdown();
    // a "Push main" still in its undo window goes undone: the new workers could not take it back
    this.reviews.shutdown();
    this.apps.shutdown();
  }

  // ---------------------------------------------------------------- sessions

  /**
   * What a worker's environment gets: where Obeya is, the language the repository names for its
   * demos (`DEMO_LANGUAGE`, read by the demo skill), the token of the GitHub account set for it, and
   * the card's mark, by which what the worker starts is found as the card gives its workspace back (`card-mark.ts`).
   */
  private env(cardId: string): Record<string, string> {
    const language = this.o.adapter.demo?.language;
    return { ...this.o.env, ...cardEnv(cardId), ...(language ? { DEMO_LANGUAGE: language } : {}), ...this.o.githubLogin?.env() };
  }

  private launch(cardId: string, message: string, resume?: string, images: string[] = []) {
    const row = this.o.board.row(cardId);
    if (!row.workspace) throw new Error(`card ${cardId} has no workspace to work in`);
    const card = resume && resume === row.session_id && this.sessionElsewhere(cardId) ? this.o.board.item(cardId) : undefined;
    if (card) {
      // a session of its own here, which knows of the one before by the card's conversation
      const said = this.conversationText(cardId);
      message = [`You worked on the card “${card.title}”:`, card.body, said && `Your session of then is on another machine. The card's conversation, oldest first:\n\n${said}`, message].filter(Boolean).join('\n\n');
      images = [...this.brief.taskImages(card), ...images];
      resume = undefined;
    }
    const preferences = this.o.preferences?.() ?? '';
    const live: Live = newLive({
      host: hostName(row.workspace),
      acted: false,
      busy: true,
      work: new BackgroundWait(() => this.waitedOut(cardId, live), { grace: this.o.backgroundGrace, limit: this.o.backgroundLimit }, (waiting) => this.waitChanged(live, waiting)),
      preferences,
    });
    const project = this.o.board.item(cardId)?.parent;
    if (project) live.project = { id: project, decision: this.o.board.decisions(project).at(-1)?.id ?? 0 };
    this.live.set(cardId, live);
    this.o.board.changed();
    ({ text: message, images } = this.opening(cardId, live, message, images));
    // the GitHub account's token, where one is set, the session starts with once it is read
    const login = this.o.githubLogin?.ready();
    const env = this.env(cardId);
    // a plan folder outside the repository is the worker's to tick its workstream in, on this machine
    const plans = live.host ? null : outsidePlanDir(this.o.adapter.planDocs.dir);
    // a review card's workspace holds a stranger's code: its Claude Code settings (hooks, MCP servers) and
    // CLAUDE.md are the contributor's, so the session reads none of them, the default branch's CLAUDE.md instead
    const review = !!fromJson(row.contribution);
    const notes = review ? this.reviews.mainNotes() : '';
    // the harness and model the owner chose for this card, over the group's; a session resumed stays on its own harness
    const agent = row.agent ? cardAgentOf(row.agent) : undefined;
    const harness = resume ? sessionHarness(resume) : (agent?.harness ?? this.o.harness?.() ?? 'claude');
    const spec: AgentSpec = {
      cwd: row.workspace,
      role: 'worker',
      spendOn: cardId,
      ...(agent ? { agent } : {}),
      ...(plans ? { dirs: [plans] } : {}),
      ...(review ? { untrusted: true } : {}),
      system: this.brief.system(preferences, harness, !!row.prototype_of, this.o.board.item(cardId)),
      // on the group's fallback it waits as that harness does
      systemFor: (on) => this.brief.system(preferences, on, !!row.prototype_of, this.o.board.item(cardId)),
      tools: this.tools.for(cardId, live, !!row.prototype_of),
      plugins: [OBEYA_PLUGIN],
      env,
      contextUpdate: () =>
        [this.restartStillDue(cardId, live), this.pauseStillDue(live), this.pageNewsNow(cardId, live), this.newsNow(cardId, live), this.approvalNote(cardId, live), this.preferencesUpdate(live), this.decisionsUpdate(cardId, live)].filter(Boolean).join('\n\n') || undefined,
      ownersWords: () => this.wordsNow(cardId, live),
      askOwner: (request, signal) => this.askOwner(cardId, live, request, signal),
      askBefore: () => this.o.adapter.askBefore,
      checks: () => this.o.adapter.checks,
      ...(this.folder ? { watch: this.folder.watch(cardId) } : {}),
      ...(resume ? { resume } : {}),
      ...(this.o.permissionMode ? { permissionMode: this.o.permissionMode } : {}),
      onEvent: (e) => this.onEvent(cardId, live, e),
    };
    const start = (notes: string, withEnv = spec) => this.o.runtime.start(notes ? appendSystem(withEnv, `The repository's CLAUDE.md, as its default branch has it:\n\n${notes}`) : withEnv, message, images);
    // what git still reads of the default branch, and the GitHub login, the session starts once it has; what it is sent meanwhile reaches it then
    if (typeof notes === 'string' && !login) live.session = start(notes);
    else {
      const read = Promise.all([notes, login?.catch(() => undefined)]).then(([n]) => {
        const now = this.env(cardId);
        return () => start(n, { ...spec, env: now });
      });
      live.session = startingLater(read, spec);
    }
    live.session.done.then(() => {
      if (this.live.get(cardId) !== live) return;
      this.live.delete(cardId);
      // the card no longer shows its worker in a turn (an error after its turn ended counted as one)
      this.o.board.changed();
      // a session that ended without ending its turn takes in no answer any more
      this.answerTaken(cardId);
      if (!this.shut) this.endedByItself(cardId, live);
    });
  }

  /**
   * The worker's session ended without Obeya ending it (it failed to start, its harness died in a
   * turn): no agent works on the card any more. At work, a session that had worked is the owner's to
   * try again, resumed with its conversation; one that never did (it failed to start, or to resume)
   * has the card planned again as if the owner had stopped it, its log ending with the error (or
   * that the agent stopped), which the card then shows as why it does not run. After the landing,
   * or approved with its pull request still to open, the owner hears what was left undone. A card
   * waiting for the owner needs no session until their next words, nor one its worker snoozed until
   * the snooze wakes it.
   */
  private endedByItself(cardId: string, live: Live) {
    const card = this.o.board.item(cardId);
    const row = this.o.board.row(cardId);
    // it snoozed before its session ended: the snooze resumes it
    if (!card || row.snoozed) return;
    const landed = fromJson(row.landed);
    const t = this.o.board.t;
    const ended = sentence(live.failed ? failureText(live.failed, t) : t.worker.stalled);
    if (landed) {
      if (card.state === 'waiting' || landed.waits || landed.page || landed.needsClone) return;
      this.toOwner(cardId, { text: t.worker.remainsUndone(ended), options: [t.worker.tryAgain], stuck: true });
      return;
    }
    // approved, its pull request still to open: the owner's "Try again" has it opened, the approval standing
    if (card.state === 'inPr' && !card.pr && !card.contribution) {
      this.toOwner(cardId, { text: t.worker.prNotOpened(ended), options: [t.worker.tryAgain], stuck: true });
      return;
    }
    if (card.state !== 'working') return;
    // it had worked: the owner's "Try again" resumes its session, keeping the conversation
    if (row.session_id && live.ran) {
      this.toOwner(cardId, { text: t.worker.sessionEnded(ended), options: [t.worker.tryAgain], stuck: true });
      return;
    }
    void this.planAgain(cardId, () => {
      if (this.o.board.events(cardId).at(-1)?.kind !== 'error') this.o.board.log(cardId, 'error', 'obeya', live.failed ?? t.worker.stalled);
    }).catch((e) => console.error(`giving back the workspace of ${cardId}:`, e));
  }

  /**
   * Passes a message to the worker, resuming its session if it has none. While the owner has paused
   * it, Obeya's messages wait (`owner` false); the owner's let it go on, after what waited. The
   * owner's words of the log's lines `said` wait for the worker's next step while it is in a turn
   * (`takesLater`), unread until then; other words go into the session's input at once.
   */
  private deliver(cardId: string, text: string, images: string[] = [], { owner = false, said = [], woke: { timeUp = false, met } = {} }: Delivery = {}) {
    const paused = this.pausedOf(cardId);
    if (paused && !owner) {
      this.o.board.work(cardId, { paused: toJson({ held: [...(paused.held ?? []), { text, images }] }) });
      return;
    }
    // a snoozed worker wakes: at its time, by the owner's words, or (snoozed by itself) by whatever Obeya has for it
    const snoozed = this.o.board.snoozedOf(cardId);
    const woke = snoozed && !snoozed.waiting ? snoozed : null;
    if (woke) {
      this.o.board.unsnooze(cardId, met ? { met } : timeUp ? 'time' : owner ? 'owner' : 'news');
      const live = this.live.get(cardId);
      if (live) live.turn.snoozed = false;
      // snoozed on its handover, it goes on towards what it told the owner: the card is at work again
      const card = this.o.board.item(cardId);
      if (card && handedOver(card)) this.takingIn(cardId, true);
    }
    const wokeText = woke ? wokeNote(woke, timeUp, owner, !!text, met) : '';
    // the owner's words let a worker about to pause go on, as they do a paused one
    if (owner && this.o.board.row(cardId).pausing) {
      this.pauseTakenBack(cardId);
      text = [PAUSE_TAKEN_BACK, text].filter(Boolean).join('\n\n');
    }
    if (paused) {
      this.o.board.resumed(cardId, !woke);
      const held = paused.held ?? [];
      text = [woke ? wokeText : RESUMED, ...(held.length ? [`While you were ${woke ? 'snoozed' : 'paused'}, Obeya had this for you:\n\n${held.map((h) => h.text).join('\n\n---\n\n')}`] : []), ...(text ? [`Then:\n\n${text}`] : [])].join('\n\n');
      images = [...held.flatMap((h) => h.images), ...images];
    } else if (woke) text = [wokeText, text].filter(Boolean).join('\n\n');
    this.apps.unpark(cardId);
    const stopping = this.apps.stopping.get(cardId);
    if (stopping) {
      // the worker might start the app again while the stop still runs, and lose it
      const still = this.sameRun(cardId);
      void stopping.then(() => {
        if (still()) this.deliver(cardId, text, images, { said });
      });
      return;
    }
    // its worker starts once its workspace is ready and hears them then, or, should git fail, the next start's does;
    // one whose workspace went takes a fresh one first
    if ((said.length && this.takesLater(cardId)) || this.startsLater(cardId)) {
      this.tellLater(cardId, text, { said, images });
      this.regain(cardId);
      return;
    }
    this.o.board.readNow(cardId, said);
    const parked = this.o.board.row(cardId).parked;
    if (parked) {
      this.o.board.work(cardId, { parked: null });
      text = `${text}\n\n${this.apps.parkedNote()}`;
    }
    const live = this.live.get(cardId);
    if (live) {
      // the turn this starts reports the background work that is still running
      this.stopWaiting(live);
      this.setBusy(live, true);
      const message = this.opening(cardId, live, text, images);
      live.session.send(message.text, message.images);
      return;
    }
    const row = this.o.board.row(cardId);
    if (row.session_id && !this.sessionElsewhere(cardId)) return this.launch(cardId, text, row.session_id, images);
    // no session to resume (it never reported one, or it is on another machine): a new one needs the card first
    const card = this.card(cardId);
    this.launch(cardId, `${this.brief.briefing(card, row.branch ?? '', true)}\n\n${text}`, undefined, [...this.brief.taskImages(card), ...images]);
  }

  /** Whether the worker is in the middle of a turn, so that the owner's words wait for its next step. */
  private takesLater(cardId: string): boolean {
    if (this.startsLater(cardId)) return true;
    const live = this.live.get(cardId);
    return !!live && live.busy && !live.work.waiting && !this.apps.stopping.has(cardId) && !this.pausedOf(cardId);
  }

  /** Whether the card's worker waits for git to make its workspace ready, without a session yet. */
  private preparingFor(cardId: string): boolean {
    return this.preparing.has(cardId) && !this.live.has(cardId);
  }

  /**
   * Whether what comes for the card waits for a worker that starts later, as no session can take it
   * in now: git still makes its workspace ready; or the card has none and no session: with idle
   * workers (one a scratch Obeya staged at work) no session can start, else its worker goes on in a
   * fresh workspace (`regain`), where the card's state lets it.
   */
  private startsLater(cardId: string): boolean {
    if (this.preparingFor(cardId)) return true;
    if (this.live.has(cardId)) return false;
    const row = this.o.board.row(cardId);
    return !row.workspace && (!!this.o.idleWorkers || goesOnElsewhere(row));
  }

  /**
   * Something came for the worker of a card that has no workspace any more and no session (its
   * folder gone, or a restored card's clone taken by another card), and waits for it (`unheard`):
   * the card takes a fresh workspace on its branch, on any machine whatever its slots, as the owner's
   * question to a finished card does, and the worker's session goes on there and hears it. Where no
   * clone is free, the card waits for the next (`awaits_clone`; the Coordinator asks `takeClone` as
   * the board changes). Returns whether the card took one or needs none any more.
   */
  private regain(cardId: string): boolean {
    if (this.o.idleWorkers || this.live.has(cardId) || this.preparing.has(cardId)) return true;
    const row = this.o.board.row(cardId);
    if (!goesOnElsewhere(row)) return true;
    let lease: Lease;
    try {
      lease = this.o.workspaces.lease(cardId, row.branch!, { overSlots: true, from: row.kept_in, ...onMachine(this.card(cardId)), keep: true });
    } catch (e) {
      if (e instanceof WorkspaceError && shortageOf(e.code)) {
        if (!row.awaits_clone) {
          this.o.board.work(cardId, { awaits_clone: 1, status_line: this.o.board.t.worker.waitsForWorkspace });
          this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.awaitsClone);
        }
        return false;
      }
      // what came waits on; the next that comes tries again
      this.o.board.work(cardId, { awaits_clone: null, status_line: null, detail: this.notAnswering(cardId) });
      this.o.board.log(cardId, 'error', 'obeya', this.o.board.t.worker.workspaceFailed(messageOf(e)));
      return true;
    }
    this.bump(cardId);
    this.o.board.work(cardId, { workspace: lease.path, awaits_clone: null, status_line: null, app: null, parked: null });
    this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.workspaceRegained(lease.path));
    void this.whenReady(
      cardId,
      lease.ready,
      () => {
        if (row.kept_in) this.o.board.work(cardId, { kept_in: null });
        const now = this.o.board.row(cardId);
        const text = regainedNote(now.workspace!, row.branch!);
        if (now.session_id && !this.sessionElsewhere(cardId)) return this.launch(cardId, text, now.session_id);
        // a card that never reported a session, or whose session is on another machine: a new one needs the card first
        const card = this.card(cardId);
        this.launch(cardId, `${this.brief.briefing(card, row.branch!, true)}\n\n${text}`, undefined, this.brief.taskImages(card));
      },
      // without a workspace again, what came waits on for the next try; nothing works on the owner's words meanwhile
      () => this.o.board.work(cardId, { workspace: null, detail: this.notAnswering(cardId) }),
      true,
    ).catch((e: unknown) => {
      // the clone found free turned out dirty, and no other is left: the card waits for the next
      if (!(e instanceof BadRequest && shortageOf(e.code)) || this.o.board.row(cardId).workspace) return;
      this.o.board.work(cardId, { awaits_clone: 1, status_line: this.o.board.t.worker.waitsForWorkspace });
      this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.awaitsClone);
    });
    return true;
  }

  /** The card's handover as stored, no longer at work on the owner's words (`takingIn`). */
  private notAnswering(cardId: string): Json<Detail> | null {
    const detail = this.o.board.row(cardId).detail;
    const parsed = fromJson(detail);
    if (!parsed?.answering) return detail;
    const { answering: _, ...rest } = parsed;
    return toJson(rest);
  }

  /** What waits for the worker, without what starts with `prefix` (news an event since has made stale). */
  private unheardBut(cardId: string, prefix: string): Unheard[] {
    return this.unheard(cardId).filter((u) => !u.text.startsWith(prefix));
  }

  /**
   * What waits for the worker with `text` after it, as `CardRow.unheard` holds it: `said`, the log's
   * lines of the owner's words it holds; `replaces`, the start of earlier news of the same kind, which
   * it takes the place of.
   */
  private unheardWith(cardId: string, text: string, { said = [], images = [], replaces }: { said?: number[]; images?: string[]; replaces?: string } = {}): Json<Unheard[]> {
    return toJson([...(replaces ? this.unheardBut(cardId, replaces) : this.unheard(cardId)), { said, text, images }]);
  }

  /** The worker hears `text` with its next message or step (`unheardWith`). */
  private tellLater(cardId: string, text: string, o: { said?: number[]; images?: string[]; replaces?: string } = {}) {
    this.o.board.work(cardId, { unheard: this.unheardWith(cardId, text, o) });
  }

  /** News for the worker that starts with `prefix` is no news any more: it does not hear it. */
  private untell(cardId: string, prefix: string) {
    if (this.unheard(cardId).some((u) => u.text.startsWith(prefix))) this.o.board.work(cardId, { unheard: toJson(this.unheardBut(cardId, prefix)) });
  }

  private unheard(cardId: string): Unheard[] {
    return fromJson(this.o.board.row(cardId).unheard) ?? [];
  }

  /** What Obeya held for the worker, taken out, or of it only the `wanted`: the owner's words among it are read from now on. */
  private takeUnheard(cardId: string, wanted: (u: Unheard) => boolean = () => true): Unheard[] {
    const unheard = this.unheard(cardId);
    const taken = unheard.filter(wanted);
    if (!taken.length) return [];
    const rest = unheard.filter((u) => !taken.includes(u));
    this.o.board.work(cardId, { unheard: rest.length ? toJson(rest) : null });
    this.o.board.readNow(cardId, taken.flatMap((u) => u.said));
    return taken;
  }

  /** The planned card became an idea: the notes the owner left on it for a worker go to its exploration agent instead. */
  takeNotes(cardId: string): { text: string; images: string[] } {
    return this.withUnheard(cardId, '', []);
  }

  /**
   * A message that starts a turn as the worker reads it, the turn's `pending` until it shows it took
   * it: with the owner's words that waited for its next step after it, what became of its demo's
   * page before it, and the restart that is due (`withRestart`).
   */
  private opening(cardId: string, live: Live, text: string, images: string[]): { text: string; images: string[] } {
    const words = this.withUnheard(cardId, text, images);
    live.pending = { text: this.withRestart(cardId, live, this.withPageNews(cardId, words.text)), images: words.images };
    return live.pending;
  }

  /** A message that starts a turn, with the owner's words that waited for the worker's next step after it. */
  private withUnheard(cardId: string, text: string, images: string[]): { text: string; images: string[] } {
    const unheard = this.takeUnheard(cardId);
    if (!unheard.length) return { text, images };
    return { text: [text, ...unheard.map((u) => u.text)].filter(Boolean).join('\n\n---\n\n'), images: [...images, ...unheard.flatMap((u) => u.images)] };
  }

  /** The owner's words that waited for the worker's next step (`AgentSpec.ownersWords`): never what Obeya itself had for it (`newsNow`). */
  private wordsNow(cardId: string, live: Live): OwnersWords | undefined {
    if (this.live.get(cardId) !== live) return;
    const words = this.takeUnheard(cardId, isOwners);
    if (!words.length) return;
    const now = { text: words.map((u) => u.text).join('\n\n---\n\n'), images: words.flatMap((u) => u.images) };
    // a session cut off before it took them gets them again, as it does the message that started its turn
    live.pending = live.pending ? { text: `${live.pending.text}\n\n---\n\n${now.text}`, images: [...live.pending.images, ...now.images] } : now;
    return now;
  }

  /** Obeya's own news that waited for the worker's next step (`tellLater`), passed with that step's result. */
  private newsNow(cardId: string, live: Live): string | undefined {
    if (this.live.get(cardId) !== live) return;
    return this.takeUnheard(cardId, (u) => !isOwners(u)).map((u) => u.text).join('\n\n---\n\n') || undefined;
  }

  /**
   * The worker's turn ended before a step took in the owner's words that waited for it: they start
   * its next turn. Not while it stops for a restart or a usage limit, which it goes on from with them.
   */
  private unheardStarts(cardId: string, live: Live): boolean {
    if (this.restart || live.limited || !this.unheard(cardId).length) return false;
    this.setBusy(live, true);
    const message = this.opening(cardId, live, '', []);
    live.session.send(message.text, message.images);
    return true;
  }

  /** What became of the demo's page since the worker last heard of it, passed with its next tool result. */
  private pageNewsNow(cardId: string, live: Live): string | undefined {
    if (this.live.get(cardId) !== live) return;
    return this.pageNews(cardId);
  }

  /** Preferences the owner gave or changed since the worker last heard them, passed with its next tool result. */
  private preferencesUpdate(live: Live): string | undefined {
    const now = this.o.preferences?.() ?? '';
    if (now === live.preferences) return;
    live.preferences = now;
    return now ? `The owner's preferences changed while you work; they now read:\n\n${now}` : 'The owner withdrew their standing preferences; none apply any more.';
  }

  /** Decisions taken in the card's project since the worker last heard of them, passed with its next tool result; those on its own card it heard as answers. */
  private decisionsUpdate(cardId: string, live: Live): string | undefined {
    if (!live.project) return;
    const fresh = this.o.board.decisions(live.project.id).filter((d) => d.id > live.project!.decision);
    if (!fresh.length) return;
    live.project.decision = fresh.at(-1)!.id;
    const others = fresh.filter((d) => d.card_id !== cardId);
    return others.length ? `Decisions taken in this project while you work:\n${decisionLog(others)}` : undefined;
  }

  /**
   * A message that starts a turn while a restart is due tells the worker of it, once: that the
   * work the message asks for waits until Obeya resumes it (workers in a turn heard of it already).
   */
  private withRestart(cardId: string, live: Live, text: string): string {
    const still = this.restartStillDue(cardId, live);
    if (still) return `${text}\n\n${still}`;
    if (!this.restart || live.toldRestart) return text;
    this.tellRestart(cardId, live);
    this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.restartWaits(pauseOf(this.restart)));
    return `${text}\n\n${restartWaits(this.restart)}`;
  }

  /**
   * A turn that starts after the worker paused for the restart, before it happened, hears once that
   * Obeya still waits: with its message, or with its first tool step when nothing of Obeya's started
   * it (a background command that finished, which the worker would otherwise go on from).
   */
  private restartStillDue(cardId: string, live: Live): string | undefined {
    if (!this.restart || !live.restartPaused) return;
    live.restartPaused = false;
    this.o.board.changed();
    this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.restartStillDue(pauseOf(this.restart)));
    return stillDue(this.restart);
  }

  /** A turn that the worker's background work starts after it ended one for the owner's pause hears once, with its first tool step, that the owner still waits. */
  private pauseStillDue(live: Live): string | undefined {
    if (!live.pauseHeld) return;
    live.pauseHeld = false;
    return PAUSE_STILL;
  }

  private tellRestart(cardId: string, live: Live) {
    live.toldRestart = true;
    live.statusBeforeRestart = this.o.board.row(cardId).status_line;
  }

  /** The worker ended its turn for the restart: the card says so, and its status line is again the one from before it heard of it. */
  private pausedForRestart(cardId: string, live: Live) {
    if (live.statusBeforeRestart !== undefined) this.o.board.work(cardId, { status_line: live.statusBeforeRestart });
    this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.paused(pauseOf(this.restart!)));
  }

  /**
   * Whether what begins now is still under way when asked later, after an await: the card's run is
   * the same (`bump`), the card is on the canvas, and the workers were not shut down.
   */
  private sameRun(cardId: string): () => boolean {
    const run = this.generation.get(cardId);
    return () => !this.shut && this.generation.get(cardId) === run && !!this.o.board.item(cardId);
  }

  private bump(cardId: string) {
    // counted across cards, so a card's run forgotten (`forget`) is never taken for a later one
    this.generation.set(cardId, ++this.runs);
    this.apps.unpark(cardId);
  }

  private end(cardId: string) {
    const live = this.live.get(cardId);
    this.live.delete(cardId);
    if (live) this.stopWaiting(live);
    live?.session.close();
    // its slot is free again
    if (live?.busy) this.o.board.changed();
  }

  /**
   * Whether the worker is in a turn. It holds a slot on its machine meanwhile: the board hears of
   * each change, so the Workspaces pill shows it and a card waiting for a slot starts once one frees.
   */
  private setBusy(live: Live, busy: boolean) {
    if (live.busy === busy) return;
    live.busy = busy;
    if ([...this.live.values()].includes(live)) this.o.board.changed();
  }

  private onEvent(cardId: string, live: Live, e: AgentEvent) {
    if (this.live.get(cardId) !== live) return;
    if (e.type === 'background') return this.backgroundChanged(cardId, live, e.tasks);
    if (e.type === 'context') {
      const n = (x: number) => x.toLocaleString(this.o.board.t === MESSAGES.de ? 'de-DE' : 'en-US');
      return void this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.contextFull(n(e.used), n(e.size), e.model.replace(/^[^/]+\//, '')));
    }
    // a turn may also start without a message from Obeya (a finished background command)
    this.setBusy(live, e.type !== 'idle');
    this.stopWaiting(live);
    if (e.type === 'text' || e.type === 'tool') {
      // a turn of its own (a finished background command woke it) after it answered the owner's
      // words on its handover: it works on towards what it told them, so the card is at work again
      if (!live.turn.acted && this.o.board.item(cardId)?.answered) this.takingIn(cardId, true);
      this.resumed(cardId, live);
      this.unlimited(cardId, live);
      live.failed = undefined;
      live.ran = true;
    }
    if (e.type === 'text' || e.type === 'tool' || e.type === 'error') live.turn.acted = true;
    modelEvent(live, e, this.o.board, cardId);
    if (e.type === 'text' || e.type === 'tool' || (e.type === 'idle' && !e.more)) live.pending = undefined;
    switch (e.type) {
      case 'moved': {
        // the session it started afresh in takes the place of the one before, which did nothing
        this.o.board.work(cardId, { session_id: null });
        const t = this.o.board.t;
        this.o.board.log(cardId, 'state', 'obeya', (e.outage ? t.worker.movedOutage : t.worker.movedLimit)(HARNESS_NAMES[e.from], t.when(e.until), agentName(e.to)));
        break;
      }
      case 'session': {
        live.on = { harness: sessionHarness(e.id), ...(e.effort ? { effort: e.effort } : {}) };
        // a session that replaces another (none resumed, say) keeps the one before for the work retrospective
        const before = this.o.board.row(cardId).session_id;
        if (before && before !== e.id) this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.newSession(this.o.board.t.worker.earlierRun(before)));
        this.o.board.work(cardId, { session_id: e.id, session_host: live.host ?? '', model: e.model ?? null, effort: e.effort ?? null });
        break;
      }
      case 'text':
        live.lastText = e.text;
        // after handing over the worker's closing words repeat the handover the card shows: the
        // conversation leaves them out; after a reply its words wait to see whether work follows them
        // or they close the turn, repeating the reply
        if (live.turn.handedOver || live.turn.snoozed) break;
        live.turn.spoke = true;
        if (live.turn.answered) live.turn.held = clip(e.text, 12000);
        else this.o.board.log(cardId, 'say', 'worker', clip(e.text, 12000));
        break;
      case 'tool':
        if (live.turn.held !== undefined) this.o.board.log(cardId, 'say', 'worker', live.turn.held);
        live.turn.held = undefined;
        if (!e.name.startsWith('mcp__obeya__')) this.o.board.log(cardId, 'activity', 'worker', describeTool(e.name, e.input, this.o.board.t));
        else if (e.name === 'mcp__obeya__app_running') appRunning(live, String(e.input.url ?? '').trim());
        break;
      case 'denied': {
        const t = this.o.board.t;
        this.o.board.log(cardId, 'denied', 'worker', t.worker.denied(describeTool(e.name, e.input, t), t.worker.deniedBy[e.by], e.reason && clip(e.reason, 600)));
        break;
      }
      case 'error':
        if (e.limit) {
          // a try during an outage that failed again, with nothing of the agent's since: the card's line stands, its status line moves on
          const again = !!e.limit.outage && live.outage && live.limited !== undefined;
          live.limited = limitLifts(e.limit, this.o.limitMargin ?? LIMIT_MARGIN);
          // a try after a lift before its time that met the limit again: the card's line stands too
          const sameAgain = !e.limit.outage && live.tryingEarly !== undefined;
          live.tryingEarly = undefined;
          live.outage = !!e.limit.outage;
          const t = this.o.board.t;
          if (e.limit.outage) {
            if (!again) this.o.board.log(cardId, 'state', 'obeya', `${t.failure.unreachable(e.message)} ${t.worker.outageRetries(t.when(live.limited))}`);
          } else if (!sameAgain) this.o.board.log(cardId, 'state', 'obeya', `${e.message}. ${e.limit.resetsAt ? t.worker.limitResumes(t.when(live.limited)) : t.worker.limitRetries(t.when(live.limited))}`);
          break;
        }
        // a failure that is no wait ends the one before: the worker does not go on by itself
        if (live.limited !== undefined) this.unlimited(cardId, live);
        live.failed = e.message;
        // the question about the model says it (`offerModel`)
        if (!live.flagged) this.o.board.log(cardId, 'error', 'obeya', e.message, { token: e.token });
        break;
      case 'lost':
        this.lost(cardId, live);
        break;
      case 'idle':
        live.work.running = e.background ?? 0;
        if (!live.work.running) live.tasks.clear();
        this.turnEnded(cardId, live, live.work.running, false, this.unheardStarts(cardId, live) || e.more);
        // a turn that broke off with an error brought no reply
        this.afterReply(cardId, !live.failed);
        this.apps.parkLater(cardId);
        break;
    }
  }

  private async landApproved(cardId: string) {
    if (this.o.board.row(cardId).contribution) return this.reviews.mergeApproved(cardId);
    try {
      await this.land(cardId, 'obeya');
    } catch (e) {
      // the Obeya checkout is in the way: the card waits for the owner, who approves again
      if (!(e instanceof BadRequest)) return this.o.board.log(cardId, 'error', 'obeya', messageOf(e));
      this.o.board.work(cardId, ownersAgain(this.o.board.row(cardId)));
      this.o.board.log(cardId, 'error', 'obeya', e.message, { code: e.code });
    }
  }

  /**
   * A turn that ends without handing over gets one nudge; after that the owner is asked. A turn
   * that ends while the worker's background work runs (a demo render, say) waits for that work
   * to wake the worker instead, unless nothing happens for a long while; so does a turn in which
   * the worker did nothing, as it never ended a turn of its own there. A turn that ends with a
   * message from Obeya still to come (`more`) is not the worker's last: the turn that message starts
   * is, so the landing of its work, told while the worker ended its reply, is not lost with the session.
   */
  private turnEnded(cardId: string, live: Live, background: number, waited = false, more = false) {
    // calls whose end its hooks never heard of (refused, cut off) end with the turn
    void this.folder?.settle(cardId);
    // the next turn starts afresh; a snooze holds across a turn a message from Obeya still starts (a
    // restart notice): its session ends after that one
    const { handedOver, snoozed, held: closing, ...turn } = live.turn;
    live.turn = { handedOver: false, acted: false, ...(more && snoozed ? { snoozed } : {}) };
    const acted = turn.acted || waited;
    const spoke = !!turn.spoke;
    // what runs now was started before any later turn
    for (const t of live.tasks.values()) t.earlier = true;
    // a turn that took in the restart pauses for it, whatever else keeps the worker busy
    if (this.toldOfRestart(live) && !more) {
      live.restartPaused = true;
      this.o.board.changed();
    }
    const card = this.o.board.item(cardId);
    if (!card) return;
    if (closing !== undefined) this.o.board.log(cardId, 'closing', 'worker', closing);
    const row = this.o.board.row(cardId);
    // it snoozed: its session ends (its background work with it), and Obeya resumes it at the time;
    // on its handover the snooze answers the owner's words, so waking it is at work again
    if (snoozed && !handedOver && !more && row.snoozed) {
      if (answering(card)) this.answerTaken(cardId, true);
      return this.end(cardId);
    }
    if (row.pausing && !more) {
      // it paused at a safe point, as the owner asked: its session ends, and it goes on once they let it
      if (!background) return this.pausedAtSafePoint(cardId, card, !!row.approved_at, handedOver, spoke);
      // its background work keeps the owner waiting, and the turn it starts hears so
      live.pauseHeld = true;
    }
    // the safeguards of its model stopped it: nothing it started in the background can wake it to more
    const { flagged } = live;
    live.flagged = undefined;
    if (flagged && !handedOver && !more) return this.offerModel(cardId, live, flagged);
    if (background > 0) {
      // the usage limit cut the worker's turn off while its work runs on: the card says so, and the
      // worker goes on once it lifts, without waiting for that work to wake it
      if (live.limited && !handedOver && this.goesOnAfterLimit(cardId)) return this.waitForLimit(cardId, live, live.limited, background);
      // the background work still belongs to the turn, whatever the card's state (a worker may ask
      // while its render runs): a restart now would cut it off
      this.waitForWorker(live);
      if (!handedOver) {
        // words for the owner on its handover answer theirs though the app it serves for them to try
        // runs on: the card is theirs again. Other work (a test run, a render) wakes the worker to go
        // on towards what it told them, so the card stays at work while it runs.
        if (spoke && answering(card) && onlyApp(live)) this.answerTaken(cardId, true);
        return;
      }
    }
    if (more && !handedOver) return this.waitForWorker(live);
    if (answering(card)) {
      // a resumed session may first end a turn of its own before it takes in the owner's words
      if (!acted && !handedOver) return this.waitForWorker(live);
      // it goes on still taking in the answer
      if (!handedOver && this.standsBy(cardId, live)) return;
      this.answerTaken(cardId, spoke);
    }
    if (handedOver) {
      // work the owner approved already lands once its worker handed over what stood in the way
      if (card.state === 'working' && row.approved_at) void this.landApproved(cardId);
      return;
    }
    // in the PR phase a turn ends normally once the PR is open; one that took in the restart paused for it
    if (card.state === 'inPr' && card.pr) {
      if (this.toldOfRestart(live)) this.pausedForRestart(cardId, live);
      return;
    }
    const landed = fromJson(row.landed);
    if (landed) return this.afterLandedTurn(cardId, live, card, landed);
    if (card.state !== 'working' && card.state !== 'inPr') return;
    if (this.standsBy(cardId, live)) return;
    this.nudgeOrStall(cardId, live, card, acted);
  }

  /** Whether the worker heard of the restart that is due, so that the end of its turn pauses for it. */
  private toldOfRestart(live: Live): boolean {
    return !!this.restart && !!live.toldRestart;
  }

  /**
   * Whether the worker whose turn ended stands by: paused for the restart that is due, which resumes
   * it, or cut off by the usage limit, after which it goes on by itself.
   */
  private standsBy(cardId: string, live: Live): boolean {
    if (this.toldOfRestart(live)) this.pausedForRestart(cardId, live);
    else if (live.limited) this.waitForLimit(cardId, live, live.limited);
    else return false;
    return true;
  }

  /**
   * The turn of landed work's worker ended: what remained after the landing is done, unless the
   * worker waits for its question, the restart, its demo's page, a clone, or the usage limit, or
   * leaves a pull it resolves unresolved, or broke off with an error.
   */
  private afterLandedTurn(cardId: string, live: Live, card: Item, landed: LandedState) {
    if (card.state === 'waiting' || landed.waits) return;
    if (landed.page) {
      // the page went out (or did not) without the worker hearing it (Obeya was not running, say): it hears now
      if (card.share?.state !== 'publishing') this.pageSettled(cardId);
      return;
    }
    if (landed.needsClone) return this.awaitClone(cardId);
    if (landed.resolve && !live.failed && !live.limited && !this.toldOfRestart(live)) return this.unresolved(cardId, live, landed.resolve);
    // it paused for the restart, which resumes it with its workspace (one that failed is tried again by it)
    if (this.toldOfRestart(live) && !live.failed) return this.pausedForRestart(cardId, live);
    if (live.limited) return this.waitForLimit(cardId, live, live.limited);
    if (live.failed) return this.failedAfterLanding(cardId, live);
    this.finish(cardId);
  }

  /**
   * The worker at work ended its turn without handing over: one in which it did nothing waits for its
   * own turn; otherwise it is nudged once, and the next such turn goes to the owner as a question.
   */
  private nudgeOrStall(cardId: string, live: Live, card: Item, acted: boolean) {
    if (!acted && !live.nudged) {
      // the worker's own turn is still to come; should it not, it counts as ended after a while
      // (silence after a nudge, though, is the worker having stopped)
      this.waitForWorker(live);
      return;
    }
    if (!live.nudged) {
      live.nudged = true;
      this.setBusy(live, true);
      // a refusal its worker never read (Codex's code mode drops a result its script does not print) reaches it here
      const refused = live.refused ? `\n\nYour last call of ${live.refused.tool} came back with: ${clip(live.refused.text, 1500)}` : '';
      live.session.send(
        (card.state === 'inPr'
          ? 'Your turn ended, and Obeya has no pull request for this card yet (pr_opened), nor did you close it as needing none (close_unchanged).'
          : 'Your turn ended without a handover (ready_for_review) or a question (ask), so the card still shows you at work. Should you end your turn again like this, Obeya passes your last words to the owner as a question.') + refused,
      );
      live.refused = undefined;
      return;
    }
    live.nudged = false;
    live.stalled = true;
    // a session that fails again after the nudge cannot go on by itself: the owner hears why, not its last words
    const text = live.failed ? failureText(live.failed, this.o.board.t) : live.lastText ? clip(live.lastText, 1200) : this.o.board.t.worker.stalled;
    this.toOwner(cardId, { text, options: [], stuck: true });
  }

  /**
   * The worker resolving a stopped pull (`resolvePull`) ended its turn without handing the
   * resolution over: it is reminded once; ending again, it gives the pull up, and the review card
   * says what is left to do.
   */
  private unresolved(cardId: string, live: Live, r: Resolving) {
    const landed = fromJson(this.o.board.row(cardId).landed)!;
    if (!r.reminded) {
      this.o.board.work(cardId, { landed: toJson({ ...landed, resolve: { ...r, reminded: true } }) });
      this.setBusy(live, true);
      live.session.send(
        `Your turn ended, and the pull of pull request #${r.pr} into the local main is still stopped: resolve it and hand it over with ready_for_review, or ask the owner where it needs their decision. Should you end your turn again like this, Obeya leaves the pull to the owner.`,
      );
      return;
    }
    const { resolve: _, ...rest } = landed;
    this.o.board.work(cardId, { landed: toJson(rest), status_line: null });
    const t = this.o.board.t.worker;
    if (this.o.board.card(r.card)) this.o.board.log(r.card, 'error', 'obeya', t.pullUnresolved(r.stopped.subject, r.stopped.files.join(', '), t.resolverGaveUp));
    this.finish(cardId);
  }

  /**
   * A turn after the landing that an error cut off (the API overloaded, say) has not done what
   * remained: it is tried once more, then the owner hears why. A restart that is due tries it
   * again by resuming the worker, and need not wait for a turn that may fail the same way.
   */
  private failedAfterLanding(cardId: string, live: Live) {
    if (this.restart) {
      this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.paused(pauseOf(this.restart)));
      return;
    }
    if (!live.nudged) {
      live.nudged = true;
      this.setBusy(live, true);
      live.session.send(`Your last turn broke off with an error (${clip(live.failed!, 300)}). Your work is on main; go on with what remained after the landing.`);
      return;
    }
    live.nudged = false;
    live.stalled = true;
    const t = this.o.board.t;
    this.toOwner(cardId, { text: t.worker.remainsUndone(sentence(failureText(live.failed!, t))), options: [t.worker.tryAgain], stuck: true });
  }

  /**
   * The worker takes in the owner's words on its handover: the card is at work meanwhile, and still
   * waits for approval. New words are not answered yet; a worker that its background work woke
   * after it answered (`woke`) works on towards that answer, which stands.
   */
  private takingIn(cardId: string, woke = false) {
    const { answered, ...rest } = fromJson(this.o.board.row(cardId).detail) ?? {};
    this.o.board.work(cardId, { detail: toJson({ ...rest, ...(woke && answered ? { answered } : {}), answering: true }) });
  }

  /**
   * The worker has taken in the owner's words on its handover: work still waiting is the owner's
   * again, `answered` when its turn ended with words for them rather than a new demo (or a turn
   * before did, `takingIn`). Without any (its session ended, its turn broke off) the owner hears
   * that their words went unanswered.
   */
  private answerTaken(cardId: string, spoke = false) {
    const detail = fromJson(this.o.board.row(cardId).detail);
    if (!detail) return;
    const { answering, answered: before, ...rest } = detail;
    if (!answering) return;
    const answered = spoke || !!before;
    this.o.board.work(cardId, { detail: toJson({ ...rest, ...(answered ? { answered: true } : {}) }) });
    if (!answered) this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.unanswered);
    this.afterReply(cardId, answered);
  }

  /** The worker's ended turn waits no more: neither for its background work to wake it, nor for the usage limit to lift. */
  private stopWaiting(live: Live) {
    live.work.stop();
    clearTimeout(live.lifts);
    live.lifts = undefined;
  }

  /**
   * Waits for a sign of life from the worker; without one for a long while, its turn counts as ended.
   * While its background work runs (a watcher waiting for a deploy, say) that may take long: the
   * wait is the work's own, which wakes the worker when it ends.
   */
  private waitForWorker(live: Live) {
    this.setBusy(live, true);
    live.work.start();
  }

  /** The worker gave no sign of life for as long as its ended turn waits (`Live.work`): its turn counts as ended. */
  private waitedOut(cardId: string, live: Live) {
    this.setBusy(live, false);
    if (this.live.get(cardId) !== live) return;
    this.turnEnded(cardId, live, 0, true);
    this.afterReply(cardId, false);
    this.apps.parkLater(cardId);
  }

  /**
   * An ended turn began or stopped waiting for the worker's background work: a card waiting for the
   * owner shows nobody at work once only that work holds the turn, and someone again once the worker
   * gave a sign of life.
   */
  private waitChanged(live: Live, waiting: boolean) {
    if ((waiting || live.busy) && [...this.live.values()].includes(live)) this.o.board.changed();
  }

  /** The worker's background work started or ended: an ended turn waiting for it waits as long as it runs. */
  private backgroundChanged(cardId: string, live: Live, running: { id: string; description: string }[]) {
    live.work.changed(running.length);
    // what it changes in a folder without git meanwhile is the card's
    this.folder?.background(cardId, running.length > 0);
    const now = Date.now();
    live.tasks = new Map(running.map((t) => [t.id, { ...live.tasks.get(t.id), description: t.description, since: live.tasks.get(t.id)?.since ?? now }]));
    // the card shows what runs while the worker is in a turn
    if (live.busy) this.o.board.changed();
  }


  /**
   * The connection to the machine the card's workspace is on is gone, and the session with it (as
   * at a restart of Obeya): once that machine answers again, the session resumes by its id, with
   * the message it had not yet taken, else told what happened if it was at work (or waited for its
   * background work). A session that never started there (the host could not be reached to get
   * it ready) has no id: a new one starts with the message it was to begin with. A card that waits
   * for the owner meanwhile needs no session until their next message.
   */
  private lost(cardId: string, live: Live) {
    const there = remote(this.o.board.row(cardId).workspace);
    if (!there) return;
    this.live.delete(cardId);
    this.stopWaiting(live);
    const pending = live.pending;
    // in a turn, or its ended turn waiting for background work that woke it: that work went with the session
    const busy = live.busy;
    const still = this.sameRun(cardId);
    this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.hostLost(there.host.name));
    const again = async () => {
      const current = () => still() && !this.live.has(cardId);
      if (!current()) return;
      if (!(await there.host.reachable())) {
        if (current()) this.reconnecting.set(cardId, this.o.reconnectMs ?? RECONNECT_MS, again);
        return;
      }
      const row = this.o.board.row(cardId);
      const card = this.o.board.item(cardId);
      if (!current() || !card || !row.workspace || (!row.session_id && !pending) || card.snoozed) return;
      const working = busy || card.state === 'working' || card.state === 'inPr' || answering(card) || !!row.landed;
      if (!pending && !working) return;
      this.o.board.log(cardId, 'state', 'obeya', this.o.board.t.worker.hostBack(there.host.name));
      if (pending) this.launch(cardId, pending.text, row.session_id ?? undefined, pending.images);
      else this.launch(cardId, hostResumed(there.host.name), row.session_id!);
    };
    this.reconnecting.set(cardId, this.o.reconnectMs ?? RECONNECT_MS, again);
  }

  /**
   * The usage limit stopped the worker, at work, taking in the owner's words on its handover or after
   * the landing: it goes on by itself once the limit lifts. Meanwhile it is not busy (a restart need
   * not wait for it, and resumes it into the same limit), unless its `background` work runs on,
   * which a restart would cut off; a message from the owner reaches it at once and finds out whether
   * the limit still holds.
   */
  private waitForLimit(cardId: string, live: Live, at: number, background = 0) {
    if (background > 0) this.waitForWorker(live);
    else this.setBusy(live, false);
    if (live.statusBefore === undefined) {
      // after a restart the line may still be the one this shows
      const line = this.o.board.row(cardId).status_line;
      live.statusBefore = line && limitLine(line) ? null : line;
    }
    const t = this.o.board.t;
    this.o.board.work(cardId, { status_line: live.outage ? t.worker.outageStatusUntil(t.when(at)) : t.worker.limitStatusUntil(t.when(at)) });
    clearTimeout(live.lifts);
    live.lifts = atTime(at, () => this.limitOver(cardId, live));
  }

  /** The limit the worker waits for is over: it goes on where it stopped, if it is still at work on the card. */
  private limitOver(cardId: string, live: Live) {
    clearTimeout(live.lifts);
    live.lifts = undefined;
    if (this.live.get(cardId) !== live || !this.goesOnAfterLimit(cardId)) return;
    this.deliver(cardId, live.outage ? OUTAGE_OVER : LIMIT_LIFTED);
  }

  /** The limit of `harness` (on `host`, else here) lifted before its time: the workers waiting for it go on now. */
  private limitLifted(harness: Harness, host: string | null) {
    for (const [cardId, live] of [...this.live]) {
      if (!live.lifts || live.host !== host || (live.on && live.on.harness !== harness)) continue;
      if (!live.outage) live.tryingEarly = live.limited;
      this.limitOver(cardId, live);
    }
  }

  /** Whether the card's worker goes on by itself once the usage limit lifts: it is at work on the card, not waiting for the owner. */
  private goesOnAfterLimit(cardId: string): boolean {
    const card = this.o.board.item(cardId);
    if (!card) return false;
    const landed = !!this.o.board.row(cardId).landed;
    return card.state === 'working' || card.state === 'inPr' || answering(card) || (landed && card.state !== 'waiting');
  }

  /** A worker that waited for the usage limit works again: its status line is back. */
  private unlimited(cardId: string, live: Live) {
    live.limited = undefined;
    live.outage = undefined;
    live.tryingEarly = undefined;
    const before = live.statusBefore;
    live.statusBefore = undefined;
    if (before !== undefined) this.o.board.work(cardId, { status_line: before });
    // it waited before a restart
    else if (limitLine(this.o.board.row(cardId).status_line)) this.o.board.work(cardId, { status_line: null });
  }

  /** A worker that went to the owner for having stopped and then works on by itself takes the question back. */
  private resumed(cardId: string, live: Live) {
    if (!live.stalled) return;
    live.stalled = false;
    const card = this.o.board.item(cardId);
    if (card?.state !== 'waiting' || card.need !== 'question') return;
    this.backToWork(cardId);
  }

  /** Whether the app the card's worker said runs answers at its address now (`CardApps.appUp`). */
  appUp(cardId: string): Promise<boolean> {
    return this.apps.appUp(cardId);
  }

  /** The owner opens the card's app to try it by hand: its address (`CardApps.openApp`). */
  openApp(cardId: string): Promise<string | null> {
    return this.apps.openApp(cardId);
  }

  /** Where the card's app answers now, as long as it is the card's (`CardApps.target`). */
  appTarget(cardId: string): Promise<string | null> {
    return this.apps.target(cardId);
  }

  /**
   * A tool call that needs a person's permission becomes the question the card waits on; the call
   * runs or is refused with the owner's answer. Meanwhile the worker waits for the owner as after
   * `ask`: a restart need not wait for it.
   */
  private askOwner(cardId: string, live: Live, request: PermissionRequest, signal: AbortSignal): Promise<PermissionAnswer> {
    const asked = (live.asking ?? Promise.resolve()).then(() => this.askNow(cardId, live, request, signal));
    live.asking = asked.catch(() => {});
    return asked;
  }

  private askNow(cardId: string, live: Live, request: PermissionRequest, signal: AbortSignal): Promise<PermissionAnswer> {
    const asked: AskedPermission = { name: request.name, input: request.input };
    if (this.granted.get(cardId)?.delete(permissionKey(asked))) return Promise.resolve({ allow: true });
    if (this.live.get(cardId) !== live || signal.aborted) return Promise.resolve({ allow: false, message: SESSION_ENDED });
    const t = this.o.board.t;
    const q: Question = { text: t.worker.permission(permissionWhat(request.name, request.input, t), request.before ? t.worker.askedBefore(request.before) : request.reason ? clip(request.reason, 600) : request.asker && t.worker.harnessAsks(request.asker)), options: [t.worker.allow, t.worker.deny] };
    this.o.board.log(cardId, 'question', 'worker', formatQuestion(q, this.o.board.language()));
    this.wokenForOwner(cardId);
    this.o.board.work(cardId, { state: 'waiting', need: 'question', detail: toJson({ question: q, permission: asked }) });
    this.lapseApproval(cardId);
    this.setBusy(live, false);
    return new Promise((resolve) => {
      live.permission = (answer) => {
        live.permission = undefined;
        this.setBusy(live, true);
        resolve(answer);
      };
      // the session ended (stopped, Obeya restarting): the question stays on the card for the next one
      signal.addEventListener('abort', () => (live.permission = undefined), { once: true });
    });
  }

  /**
   * The card moves on without the owner's answer (its PR merged, a review card's closed) while a tool call of its
   * worker waits for their permission: the call is refused with `why`, so that the worker's turn goes
   * on and it hears what happened, instead of waiting for an answer to a question no longer on the card.
   */
  private refuseAsked(cardId: string, why: string) {
    this.live.get(cardId)?.permission?.({ allow: false, message: `Not run: ${why} If you still need the call, make it again; the owner is asked anew.` });
  }

  private toOwner(cardId: string, q: Question) {
    this.wokenForOwner(cardId);
    this.o.board.work(cardId, { state: 'waiting', need: 'question', detail: toJson({ question: q }) });
  }

  /**
   * The card needs the owner now (its pull request closed, a tool call to allow): a snooze of its
   * worker's is over, so the card reaches them. One the owner snoozed stays paused, holding what
   * came for it meanwhile, until their answer lets it go on.
   */
  private wokenForOwner(cardId: string) {
    const s = this.o.board.snoozedOf(cardId);
    if (s && !s.waiting) this.o.board.unsnooze(cardId, 'needsYou');
  }

  private pendingQuestion(cardId: string): string | undefined {
    return this.o.board
      .events(cardId)
      .filter((e) => e.kind === 'question')
      .at(-1)?.text;
  }

  /** The owner's answer to the question `q`: in the card's log, as a decision, and for whoever learns from it. */
  private recordAnswer(card: Item, q: string, { text, images, replyTo, place }: OwnerWords, picks: string[]): number {
    const e = this.o.board.log(card.id, 'answer', 'owner', text, { images, replyTo, picks, ...(place ? { spot: place } : {}) });
    this.o.board.decide({ project_id: card.parent ?? null, card_id: card.id, question: q, answer: text || '(Screenshot)', by: 'owner' });
    if (text) this.o.onOwnerInput?.(card, 'answer', text, { question: q });
    if (card.prototypeOf) this.o.onPrototypeAnswer?.(card, q, text || '(Screenshot)');
    return e.id;
  }

  /** The card's question is settled: it goes back to its work, in its pull request, or finished (`done` when nothing landed, else `live`). */
  private backToWork(cardId: string) {
    const row = this.o.board.row(cardId);
    const landed = fromJson(row.landed);
    // a review card has its pull request from the start: it waits in it only for the contributor
    const contribution = fromJson(row.contribution);
    const inPr = !!row.pr && (!contribution || !!contribution.requested);
    this.o.board.work(cardId, { state: landed ? (landed.unchanged ? 'done' : 'live') : inPr ? 'inPr' : 'working', need: null, detail: null });
  }

  /** The task the card's worker gets at its start, as Obeya would send it now (one that already ran goes on from its branch). */
  startBrief(card: Item): string {
    const row = this.o.board.row(card.id);
    return this.brief.briefing(card, row.branch ?? branchName(card.title, card.id), !!row.branch);
  }

  private card(id: string): Item {
    const i = this.o.board.item(id);
    if (!i) throw new BadRequest('unknownCard', 'unknown card');
    return i;
  }
}

/** The machine the owner chose for the card, as `lease` takes it. */
const onMachine = (card: Item) => (card.machine ? { on: card.machine.host } : {});

const permissionKey = (p: AskedPermission) => JSON.stringify([p.name, p.input]);
