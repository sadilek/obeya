// Watches the open pull requests of a canvas and passes what happens on them to the card's
// worker: new review comments, failed checks, conflicts. Once nothing is left for the worker, Obeya
// merges it (the owner's approval covered that), unless the repository's settings leave the merge
// to the people on the forge (`autoMerge` off). A card may have several pull requests (one in
// another repository its work also needed): each is watched alike, and the card is live once all of
// them are merged.

import type { RepoAdapter } from '../adapters/types';
import type { Board } from './board';
import { fromJson, type PrState, type StoredContribution, toJson } from './row';
import type { Forge, PrStatus } from './forge';
import { confidence, lastAsked, MIN_CONFIDENCE, passing, reviewOf, reviewStale, waitsOf } from './pr-review';
import type { PrWait } from '../core/types';
import type { Workers } from './workers';
import { messageOf } from '../core/text';
import { mergeBranch, mergeConflictHelp, ROUND_DEMO } from './worker-texts';

/** How long reading a PR fails before its card says so. */
const READ_ERROR_AFTER_MS = 10 * 60_000;

const watched = (state: string | undefined) => state === 'inPr' || state === 'waiting';

export class PrWatcher {
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling = false;
  /** Stopped (its canvas closed): a round still waiting for the forge leaves the cards alone. */
  private stopped = false;
  /** When the last round began. */
  private polled = 0;

  constructor(
    private board: Board,
    private workers: Workers,
    private forge: Forge,
    /** Where the forge's calls run for a card (its workspace, else the Obeya checkout). */
    private cwd: (cardId: string) => string,
    /**
     * The repository's settings, asked each round since they may change while the watcher runs:
     * accounts whose comments are not review feedback (`prNoise`), and whether Obeya merges (`autoMerge`).
     */
    private settings: () => Partial<Pick<RepoAdapter, 'prNoise' | 'autoMerge'>> = () => ({}),
    /** On a canvas with several repositories: the one whose pull requests this watches. */
    private repo?: string,
    /** Called at the end of every round (the read tree fetches then). */
    private onRound?: () => void,
  ) {}

  start(everyMs = 120_000) {
    this.stopped = false;
    this.timer = setInterval(() => this.round(), everyMs);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  /**
   * A round right away, unless one began within `gapMs`: the owner came back to Obeya, perhaps from
   * merging the PR, and should not wait for the next tick to see it.
   */
  soon(gapMs = 15_000) {
    if (this.polling || Date.now() - this.polled < gapMs) return;
    this.polled = Date.now();
    setTimeout(() => this.round());
  }

  /** A round from a timer: what goes wrong in it is logged. */
  private round() {
    this.poll().catch((e) => console.error('PR watcher:', messageOf(e)));
  }

  /**
   * One round over every card with an open pull request. The forge is asked for all of them side by
   * side, in the background: the server answers meanwhile, and a PR slow to read holds up only its
   * own card. Each card is handled as its answer comes in.
   */
  async poll() {
    if (this.polling || this.stopped) return;
    this.polling = true;
    this.polled = Date.now();
    try {
      const open = this.board
        .snapshot()
        // a card whose PR is merged already may wait for the owner again (its worker asks while it finishes): it is not watched again
        .items.filter((i) => watched(i.state) && !this.board.row(i.id).landed && (!this.repo || i.repo === this.repo))
        .flatMap((i) => this.openPrs(i.id).map((url) => ({ id: i.id, url })));
      // a card whose PRs are all merged but one closed meanwhile, which the owner left closed: nothing holds it up
      for (const i of this.board.snapshot().items) {
        if (i.state !== 'inPr' || this.board.row(i.id).landed || (this.repo && i.repo !== this.repo) || this.openPrs(i.id).length) continue;
        if (!this.allMerged(i.id) || this.workers.busyCards().includes(i.id)) continue;
        this.allMergedDone(i.id);
      }
      // a card whose pull requests are all closed unmerged, the owner's answer to that come to nothing: read again, else asked again
      const stuck = this.board
        .snapshot()
        .items.filter((i) => (!this.repo || i.repo === this.repo) && this.stuck(i.id))
        .map((i) => i.id);
      await Promise.all([
        ...open.map(({ id, url }) => this.check(id, url).catch((e) => console.error(`PR ${url}:`, messageOf(e)))),
        ...stuck.map((id) => this.allClosed(id).catch((e) => console.error(`PRs of ${id}:`, messageOf(e)))),
      ]);
    } finally {
      this.polling = false;
    }
    if (!this.stopped) this.onRound?.();
  }

  /** Reads the card's pull request and reacts to what it says, on the card as it is by then. */
  private async check(cardId: string, url: string) {
    let status: PrStatus | undefined;
    let error: unknown;
    try {
      status = await this.forge.status(this.cwd(cardId), url, this.prsOf(cardId).find((p) => p.url === url)?.openHead);
    } catch (e) {
      error = e;
    }
    const now = this.current(cardId, url);
    if (!now) return;
    const { state, pr } = now;
    if (!status) return this.unreadable(cardId, pr, error);
    if (pr.readError) delete pr.readError;
    await this.react(cardId, state, pr, status);
  }

  /**
   * The forge could not read the pull request: failing for a while (a login missing, say, not the
   * network gone for a moment), the card says why once, since it would otherwise wait for a merge it
   * never sees.
   */
  private unreadable(cardId: string, pr: PrState, error: unknown) {
    const reason = messageOf(error);
    console.error(`PR ${pr.url}:`, reason);
    const failing = pr.readError ?? { since: Date.now() };
    if (!failing.shown && Date.now() - failing.since >= READ_ERROR_AFTER_MS) {
      this.board.log(cardId, 'error', 'obeya', this.board.t.pr.unreadable(reason));
      failing.shown = true;
    }
    this.save(cardId, { ...pr, readError: failing });
  }

  /**
   * The card with its pull request at `url`, as it is after a wait for the forge; none where it
   * moved on meanwhile (approved, stopped, deleted, another PR, that one merged or closed) or the
   * watcher stopped (its canvas closed).
   */
  private current(cardId: string, url: string): { state: string; pr: PrState } | null {
    const item = this.board.item(cardId);
    if (this.stopped || !item || !watched(item.state) || this.board.row(cardId).landed) return null;
    const pr = this.prsOf(cardId).find((p) => p.url === url);
    return pr && !pr.merged && !pr.closed ? { state: item.state, pr } : null;
  }

  /** The card's first pull request as stored, with the further ones in `more`. */
  private stored(cardId: string): PrState | null {
    const row = this.board.row(cardId);
    return fromJson(row.pr);
  }

  /** Each of the card's pull requests on its own (the first without `more`), the first first. */
  private prsOf(cardId: string): PrState[] {
    const root = this.stored(cardId);
    if (!root) return [];
    const { more, ...first } = root;
    return [first, ...(more ?? [])];
  }

  /** The URLs of the card's pull requests still open as far as Obeya knows. */
  private openPrs(cardId: string): string[] {
    return this.prsOf(cardId).flatMap((p) => (p.url && !p.merged && !p.closed ? [p.url] : []));
  }

  /** Whether the card's work is merged: its first pull request and each further one not closed. */
  private allMerged(cardId: string): boolean {
    const [first, ...more] = this.prsOf(cardId);
    // after the work landed on main, none of them is the card's own: each is as any further one, and one merged is enough
    if (first?.onMain) return [first, ...more].every((p) => p.merged || p.closed) && [first, ...more].some((p) => p.merged);
    return !!first?.url && !!first.merged && more.every((m) => m.merged || m.closed);
  }

  /** The card's pull requests are all merged: it is live, with the first one's merge as its landing; its log says so with `note` where given. */
  private allMergedDone(cardId: string, note?: string) {
    const first = this.prsOf(cardId)[0]!;
    return this.workers.merged(cardId, typeof first.merged === 'string' ? first.merged : undefined, note);
  }

  /**
   * The pull request at `url` merged, with `commit` the merge put on its base where the forge said:
   * once the card's others are merged too, the card is live, with the first one's merge as its
   * landing; until then the card's log says what it still waits for. `note`: what the log says
   * instead of the merge, for one that only counts as merged.
   */
  private mergedPr(cardId: string, pr: PrState, commit?: string, head?: string, note?: string) {
    // its head as merged tells the commits the merge brought, should the approval be taken back
    if (head && this.prsOf(cardId)[0]?.url === pr.url) this.save(cardId, (pr = { ...pr, mergedHead: head }));
    if (this.prsOf(cardId).length === 1) return this.workers.merged(cardId, commit, note);
    this.save(cardId, { ...pr, merged: commit ?? true });
    if (this.allMerged(cardId)) return this.allMergedDone(cardId, note);
    if (note) this.board.log(cardId, 'state', 'obeya', note);
    const left = this.prsOf(cardId).filter((p) => !p.merged && !p.closed);
    this.board.log(cardId, 'state', 'obeya', this.board.t.pr.mergedOne(prLabel(pr), left.map((p) => (p.url ? prLabel(p) : null))));
  }

  /** The pull request was closed without a merge, but its changes are on its base branch: it counts as merged. */
  private closedOnBase(cardId: string, pr: PrState, head: string) {
    return this.mergedPr(cardId, pr, undefined, head, this.board.t.pr.closedOnBase(prLabel(pr)));
  }

  /**
   * A card in its pull requests with none open any more, each closed without a merge, after the
   * owner's answer to that (opening one again, say) came to nothing: each closed one is read again.
   * One whose changes are on its base counts as merged, one open on the forge again is watched again;
   * where none is merged or open after that, the owner is asked again what happens. One the forge
   * cannot read holds up none of the others; it is read again next round, and the owner is asked
   * again only once each was read.
   */
  private async allClosed(cardId: string) {
    const notes: string[] = [];
    let unread = false;
    for (const p of this.prsOf(cardId).filter((x) => x.closed)) {
      let s: PrStatus | undefined;
      let error: unknown;
      try {
        s = await this.forge.status(this.cwd(cardId), p.url!, p.openHead);
      } catch (e) {
        error = e;
      }
      const now = this.prsOf(cardId).find((x) => x.url === p.url);
      // moved on meanwhile
      if (this.stopped || !this.idle(cardId) || !now?.closed) return;
      if (!s) {
        unread = true;
        this.unreadable(cardId, now, error);
        continue;
      }
      const { readError: _r, closed: _c, ...read } = now;
      if (s.state === 'OPEN') {
        this.save(cardId, read);
        continue;
      }
      if (s.state === 'MERGED' || s.onBase) {
        if (s.state === 'CLOSED') notes.push(this.board.t.pr.closedOnBase(prLabel(now)));
        // merged now, it is no longer one closed without a merge
        this.save(cardId, { ...read, merged: s.mergeCommit ?? true, ...(this.prsOf(cardId)[0]?.url === now.url ? { mergedHead: s.state === 'CLOSED' ? (now.openHead ?? s.head) : s.head } : {}) });
      } else if (now.readError) this.save(cardId, { ...read, closed: true });
    }
    const going = !this.stopped && this.idle(cardId) && !this.openPrs(cardId).length;
    // the one that makes the card live is said as its landing
    const last = going && this.allMerged(cardId) ? notes.pop() : undefined;
    for (const n of notes) this.board.log(cardId, 'state', 'obeya', n);
    if (!going) return;
    if (this.allMerged(cardId)) return this.allMergedDone(cardId, last);
    if (!unread) this.workers.prClosed(cardId, true);
  }

  /**
   * Whether the card is in its pull requests with none of them open, each closed without a merge or
   * merged and at least one closed, none merged where that would make it live, and its worker not at it.
   */
  private stuck(cardId: string): boolean {
    if (!this.idle(cardId)) return false;
    const prs = this.prsOf(cardId);
    return prs.length > 0 && prs.every((p) => p.url && (p.closed || p.merged)) && prs.some((p) => p.closed) && !this.allMerged(cardId);
  }

  /** Whether the card is in its pull requests, not landed, and its worker not at it. */
  private idle(cardId: string): boolean {
    return this.board.item(cardId)?.state === 'inPr' && !this.board.row(cardId).landed && !this.workers.busyCards().includes(cardId);
  }

  private async react(cardId: string, state: string, pr: PrState, s: PrStatus) {
    const contribution = fromJson(this.board.row(cardId).contribution);
    // its head while open: closed later, that one tells whether its changes landed
    if (s.state === 'OPEN' && pr.openHead !== s.head) this.save(cardId, (pr = { ...pr, openHead: s.head }));
    // a fork's pull request to the original: what is pushed onto it goes onto the fork's main branch as well, the last of it before the card is live
    if (pr.upstream && !contribution && (state === 'inPr' || s.state === 'MERGED')) {
      const next = await this.intoMain(cardId, pr, s);
      if (!next) return;
      pr = next;
      if (s.state === 'MERGED' && pr.upstream?.merged !== s.head) return;
    }
    if (s.state === 'MERGED') return contribution ? this.workers.merged(cardId, s.mergeCommit) : this.mergedPr(cardId, pr, s.mergeCommit, s.head);
    // closed, but its changes are on its base already (merged by hand, say): as good as merged
    if (s.state === 'CLOSED' && s.onBase && !contribution && !pr.upstream) return this.closedOnBase(cardId, pr, pr.openHead ?? s.head);
    const settings = this.settings();
    const noise = settings.prNoise ?? [];
    if (contribution) return this.reactToContributor(cardId, state, pr, s, contribution, noise);
    const next: PrState = { ...pr, checks: s.checks, review: reviewOf(s, noise) };
    // while the owner is being asked, news waits: it is passed on once the card is back in the PR
    if (state !== 'inPr') {
      const waits = waitsOf(s, noise);
      if (waits.length) next.waits = waits;
      else delete next.waits;
      return this.save(cardId, next);
    }
    // which pull request a message is about, where the card has several
    const which = this.prsOf(cardId).length > 1 ? ` (${pr.url})` : '';
    if (s.state === 'CLOSED') {
      // a further one, closed, holds up nothing: the owner says whether it is opened again
      // so is each after the work landed on main
      this.save(cardId, (which && this.prsOf(cardId)[0]?.url !== pr.url) || this.stored(cardId)?.onMain ? { ...next, closed: true } : next);
      return this.workers.prClosed(cardId);
    }
    const told = this.tell(cardId, pr, s, next, which, noise);
    return this.settle(cardId, pr, s, next, told, settings.autoMerge !== false, noise);
  }

  /**
   * A fork's pull request to the original (`PrState.upstream`): its head, where the fork's main
   * branch lacks it, merged into that branch, once the worker is not at it (it may push again).
   * The head it was opened with, where its branch is a port of work on the main branch already, is
   * recorded as merged without its changes. A conflict goes to the worker, once per head, and is
   * tried again each round (the worker may have made the merge itself); what stands in the
   * checkout's way is the owner's, said once. Returns the pull request as stored then; none where
   * the card moved on meanwhile.
   */
  private async intoMain(cardId: string, pr: PrState, s: PrStatus): Promise<PrState | null> {
    const up = pr.upstream!;
    const ours = !up.merged && !!up.ported;
    // the head a port was opened with is recorded at once, before the worker pushes more onto it; a later one waits until the worker is through
    if (s.head === up.merged || (!ours && this.workers.busyCards().includes(cardId))) return pr;
    const r = await this.workers.mergeUpstreamHead(cardId, s.head, pr.number, ours);
    if (!r) return pr;
    const now = this.current(cardId, pr.url!);
    if (!now) return null;
    const next: PrState = { ...now.pr, upstream: { ...now.pr.upstream!, ...up } };
    const u = next.upstream!;
    const t = this.board.t.pr;
    if (!('code' in r)) {
      u.merged = s.head;
      delete u.conflict;
      delete u.blocked;
      if (!('already' in r)) {
        this.board.log(cardId, 'state', 'obeya', 'ours' in r && r.ours ? t.portRecorded(u.into) : t.intoMain(u.into, r.to.slice(0, 7)));
        const pushed = r.pushed;
        if (pushed && !pushed.problem) this.board.log(cardId, 'state', 'obeya', this.board.t.worker.pushedLanded(pushed.branch, r.to.slice(0, 7)));
        if (pushed?.problem) this.board.log(cardId, 'error', 'obeya', pushed.moved ? this.board.t.worker.landedPushMoved(pushed.branch) : this.board.t.worker.landedPushRefused(pushed.branch, pushed.problem));
      }
    } else if (r.worker) {
      if (u.conflict !== s.head) {
        u.conflict = s.head;
        this.save(cardId, next);
        this.workers.prEvent(
          cardId,
          t.intoMainConflict(u.into),
          [
            `Obeya could not merge your pull request's head (${s.head.slice(0, 7)}) into ${u.into}: ${r.detail}.`,
            r.code === 'landConflict' && !ours ? mergeConflictHelp(this.board.row(cardId).branch ?? 'your branch', u.into, mergeBranch(this.board.row(cardId).branch ?? '', u.into), s.head.slice(0, 7)) : '',
            'Then end your turn: Obeya tries again once you have.',
          ]
            .filter(Boolean)
            .join('\n\n'),
        );
        return next;
      }
    } else if (u.blocked?.head !== s.head || u.blocked.why !== r.detail) {
      u.blocked = { head: s.head, why: r.detail };
      this.board.log(cardId, 'error', 'obeya', t.intoMainBlocked(u.into, r.detail));
    }
    this.save(cardId, next);
    return next;
  }

  /**
   * Passes to the worker what is new on its pull request (review comments, failed checks, a conflict,
   * a branch behind its base, commits the reviewers have not seen), noting in `next` what it was told.
   * Returns whether it was told anything.
   */
  private tell(cardId: string, pr: PrState, s: PrStatus, next: PrState, which: string, noise: string[]): boolean {
    // an approval without words asks the worker for nothing
    // a comment rewritten into something other than a passing verdict is news again (a summary that now asks for a fix)
    const key = (c: PrStatus['comments'][number]) => (c.edited && !passing(c) ? `${c.id}@${c.edited}` : c.id);
    // the worker writes as the owner's account; a pull request open before the card (one the worker pushed onto) may be someone else's, whose words count
    const self = pr.adopted && s.viewer ? s.viewer : s.author;
    const comments = s.comments.filter((c) => !pr.seen.includes(key(c)) && c.author !== self && !noise.includes(c.author) && (c.body.trim() || c.verdict === 'changes'));
    if (comments.length) {
      next.seen = [...new Set([...pr.seen, ...comments.flatMap((c) => [c.id, key(c)])])];
      this.workers.prEvent(
        cardId,
        this.board.t.pr.comments(comments.length, comments[0]!.author),
        [
          `New review comments on your pull request${which}. Address them the way the repository does it (its own skill for review comments, if it has one; otherwise fix each, or leave it where a change is not right, and push). Each comment on the code gets a reply in its own thread, not one comment for all: what you changed, or why not. Then resolve each thread, unless you still want the reviewer’s answer. A summary or verdict that asks for nothing (a review without findings, an approval) needs no reply. Once you pushed, ask the reviewers for a new review the way the repository does it: Obeya merges only on a review of the latest commit. A comment of yours that mentions an account counts as such a request, and Obeya waits for its answer before it merges. ${ROUND_DEMO} End your turn. Use ask if one questions a decision only the owner can make.`,
          ...comments.map((c) => commentLine(c, true)),
        ].join('\n\n'),
      );
    }
    const failed = s.checks.filter((c) => c.state === 'failure' && !pr.reported.includes(`${c.name}@${s.head}`));
    if (failed.length) {
      next.reported = [...pr.reported, ...failed.map((c) => `${c.name}@${s.head}`)];
      this.workers.prEvent(
        cardId,
        this.board.t.pr.checkFailed(failed.map((c) => c.name).join(', ')),
        [`Checks failed on your pull request${which}. Find the cause (on GitHub, gh run view --log-failed helps), fix it, push, and end your turn.`, ...failed.map((c) => `- ${c.name}${c.url ? `: ${c.url}` : ''}`)].join('\n'),
      );
    }
    let told = !!(comments.length || failed.length);
    // the owner's branch the card took over is published: its base comes in by a merge, never a rewrite
    const update = pr.adopted || this.board.row(cardId).adopted ? 'by merging its base into your branch (its commits are published: no rebase, amend or force push)' : 'the way the repository does it (merge or rebase; push a rebase with --force-with-lease)';
    if (s.mergeable === 'CONFLICTING' && pr.conflictHead !== s.head) {
      next.conflictHead = s.head;
      told = true;
      this.workers.prEvent(
        cardId,
        this.board.t.pr.conflict,
        `Your pull request${which} conflicts with its base branch. Bring it up to date with the latest base ${update}, resolve the conflicts, run the checks, push, and end your turn. Use ask if a conflict needs a product decision.`,
      );
    } else if (s.mergeable === 'MERGEABLE') delete next.conflictHead;
    // a branch protection that wants the branch up to date with its base before a merge
    if (s.mergeState === 'BEHIND' && s.mergeable !== 'CONFLICTING' && pr.behindHead !== s.head) {
      next.behindHead = s.head;
      told = true;
      this.workers.prEvent(
        cardId,
        this.board.t.pr.behind,
        `Your pull request${which} is behind its base branch, and the repository merges only a branch that is up to date with it. Bring it up to date ${update}, run the checks, push, and end your turn.`,
      );
    }
    // a push the reviewer has not seen, and nobody asked for another look: the worker asks, once per
    // commit, and only while it has nothing else in hand
    // its maintainers review when they do: nobody is nudged
    if (!told && !theirs(pr, s) && !this.workers.busyCards().includes(cardId) && reviewStale(s, noise) && lastAsked(s, noise) < s.changedAt! && pr.staleHead !== s.head) {
      next.staleHead = s.head;
      told = true;
      this.workers.prEvent(
        cardId,
        this.board.t.pr.stale,
        `Your pull request${which} has commits its reviewers have not seen: their last word is older than the head commit, and nobody asked for another look since. Their verdict is about an older state, so Obeya does not merge on it. Ask them for a new review the way the repository does it (its own skill or script for this, if it has one; otherwise a comment mentioning the review bot), and end your turn.`,
      );
    }
    return told;
  }

  /**
   * What the pull request waits for, and once it waits for nothing, whether it is ready: held for the
   * owner on a reviewer's low confidence, left to the people on the forge (`autoMerge` off), or merged.
   */
  private async settle(cardId: string, pr: PrState, s: PrStatus, next: PrState, told: boolean, autoMerge: boolean, noise: string[]) {
    // ready only while the worker has nothing in hand: what it was told may still change the PR
    const busy = told || this.workers.busyCards().includes(cardId);
    const waits: PrWait[] = [...waitsOf(s, noise), ...(busy ? (['agent'] as const) : [])];
    if (theirs(pr, s)) {
      // a review the maintainers owe is theirs, as is the merge
      const blocking = waits.filter((w) => w !== 'review' && w !== 'answer');
      next.waits = blocking.length ? blocking : ['maintainer'];
      for (const k of ['readyHead', 'held', 'manual', 'mergeError'] as const) delete next[k];
      return this.save(cardId, next);
    }
    const ready = !waits.length;
    if (ready) delete next.waits;
    else next.waits = waits;
    // the reviewer doubts it: the owner decides, and merges or tells the worker what is missing
    const low = ready ? confidence(s, noise) : undefined;
    const held = low && low.score / low.of < MIN_CONFIDENCE ? { score: `${low.score}/${low.of}`, by: low.by } : undefined;
    // the repository leaves the merge to the people on the forge: the owner merges there
    const manual = ready && !held && !autoMerge;
    // set or cleared in place, so a round that changes nothing stores nothing
    if (ready) next.readyHead = s.head;
    else delete next.readyHead;
    if (held) next.held = held;
    else delete next.held;
    if (manual) next.manual = true;
    else delete next.manual;
    // a failed merge stays on the card until a merge succeeds
    if (!ready || held || manual) delete next.mergeError;
    if (held && (pr.readyHead !== s.head || pr.held?.score !== held.score)) this.board.log(cardId, 'state', 'obeya', this.board.t.pr.held(held.by, held.score));
    if (manual && (pr.readyHead !== s.head || pr.held || !pr.manual)) this.board.log(cardId, 'state', 'obeya', this.board.t.pr.readyManual);
    if (!ready || held || manual) return this.save(cardId, next);
    if (pr.readyHead !== s.head || pr.held || pr.manual) this.board.log(cardId, 'state', 'obeya', this.board.t.pr.ready);
    // the owner's approval covered the merge: Obeya merges, and tries again each round while the forge refuses
    let commit: string | void;
    try {
      commit = await this.forge.merge(this.cwd(cardId), pr.url!, s.head);
    } catch (e) {
      if (!this.current(cardId, pr.url!)) return;
      // the worker took up something meanwhile (on another of the card's PRs, say): not ready while it is at it
      if (this.workers.busyCards().includes(cardId)) {
        delete next.readyHead;
        next.waits = ['agent'];
        return this.save(cardId, next);
      }
      const reason = messageOf(e).replace(/^gh pr merge \S+: /, '');
      if (pr.mergeError !== reason || pr.readyHead !== s.head) this.board.log(cardId, 'state', 'obeya', this.board.t.pr.mergeFailed(reason));
      next.mergeError = reason;
      return this.save(cardId, next);
    }
    // merged on the forge: a card that moved on meanwhile, or one on a canvas closed since, sees it at its next round
    if (!this.current(cardId, pr.url!)) return;
    delete next.mergeError;
    this.save(cardId, next);
    return this.mergedPr(cardId, next, commit || undefined);
  }

  /**
   * A review card's pull request, which someone outside opened: Obeya never merges it here (only the
   * owner's approval of a reviewed head does), and what the contributor does reaches the worker only
   * while the card waits for them: after a change request, or handed over and set aside by the owner
   * until they respond. Their comments count, not the PR author's being skipped as on the
   * worker's own PRs: skipped are the owner's (the account Obeya acts as, the worker's too) and
   * `prNoise`. A new head counts once, whatever the worker reviewed before.
   */
  private reactToContributor(cardId: string, state: string, pr: PrState, s: PrStatus, c: StoredContribution, noise: string[]) {
    const self = s.viewer ?? '';
    const next: PrState = { ...pr, checks: s.checks, review: reviewOf(s, noise, self) };
    if (s.mergeable === 'CONFLICTING') next.conflictHead = s.head;
    else if (s.mergeable === 'MERGEABLE') delete next.conflictHead;
    // set aside by the owner until the contributor responds: what they did since the card came to wait for the owner counts
    const awaited = state === 'waiting' ? this.board.snoozedOf(cardId)?.contributor : undefined;
    const since = awaited?.since ?? c.requested?.at ?? '';
    const answers = () => s.comments.filter((x) => !pr.seen.includes(x.id) && x.author !== self && !noise.includes(x.author) && (x.edited ?? x.at ?? '') > since);
    if (s.state === 'CLOSED') {
      // what they wrote as they closed it goes to the worker with the closing
      const said = state === 'inPr' || awaited ? answers() : [];
      next.seen = [...pr.seen, ...said.map((x) => x.id)];
      this.save(cardId, next);
      this.workers.contributionClosed(cardId, said.map((x) => commentLine(x, false)));
      return;
    }
    if (state === 'inPr' || awaited) {
      const comments = answers();
      const reviewed = c.reviewed ?? pr.headSeen ?? s.head;
      next.headSeen ??= s.head;
      const pushed = s.head !== reviewed && pr.pushedHead !== s.head;
      if (comments.length || pushed) {
        next.seen = [...pr.seen, ...comments.map((x) => x.id)];
        if (pushed) next.pushedHead = s.head;
        this.save(cardId, next);
        const t = this.board.t.pr;
        return this.workers.contributorAnswered(
          cardId,
          pushed ? t.contributorPushed(c.author) : t.comments(comments.length, comments[0]!.author),
          [
            pushed
              ? `${c.author} pushed to the pull request since your review: its head is ${s.head.slice(0, 7)} now.`
              : `${c.author} answered on the pull request without pushing.`,
            pushed
              ? `Review the new head as you did the first: fetch it (refs/pull/${c.number}/head) into your branch, look at what changed before you run any of it, then the code review, a new demo before and after, the checks and the merge probe against the current main. Hand over again.`
              : 'Tell the owner what they said and what it means for the review: hand over again (the demo on the card stands), or ask where the owner has to decide.',
            ...comments.map((x) => commentLine(x, false)),
          ].join('\n\n'),
        );
      }
    }
    this.save(cardId, next);
    // the remote's main moves with others' pushes, the local one with landings: what the merge would collide with, looked at afresh
    if (state === 'waiting') this.workers.recheckClash(cardId);
  }

  /** Stores `pr` in its place among the card's pull requests, leaving the others as they are now. */
  private save(cardId: string, pr: PrState) {
    const row = this.board.row(cardId);
    const root = this.stored(cardId);
    if (!root) return;
    const { more: _, ...own } = pr;
    const next: PrState =
      root.url === pr.url ? { ...own, ...(root.more ? { more: root.more } : {}) } : { ...root, more: (root.more ?? []).map((m) => (m.url === pr.url ? own : m)) };
    if (row.pr !== JSON.stringify(next)) this.board.work(cardId, { pr: toJson(next) });
  }
}

/**
 * Whether a pull request is its maintainers' to merge: a fork's to the original, or one in a
 * repository the owner's account may not merge in, however the card came to it. Obeya never tries,
 * and it needs the owner for nothing. The permission is read with each status, so it holds for a
 * pull request already on a card, and one granted or taken away later counts from the next round.
 */
const theirs = (pr: PrState, s: PrStatus) => !!pr.upstream || !!pr.maintainers || s.mayMerge === false;

/** A pull request as the card's log names it: its number, after its repository where that is another than the card's. */
export const prLabel = (pr: Pick<PrState, 'number' | 'repo'>) => `${pr.repo ? `${pr.repo.split('/').pop()} ` : ''}#${pr.number}`;

/** A review comment as the worker is told it: who, where, and the text; `verdict` adds a request for changes after the author. */
const commentLine = (c: PrStatus['comments'][number], verdict: boolean) =>
  `- ${c.author}${verdict && c.verdict === 'changes' ? ' (requests changes)' : ''}${c.path ? ` on ${c.path}${c.line ? `:${c.line}` : ''}` : ''}${c.url ? ` (${c.url})` : ''}:\n${c.body}`;
