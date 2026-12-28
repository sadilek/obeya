// Review cards: a pull request someone outside opened, reviewed by the card's worker on its head,
// with the owner's change requests going to the contributor or made by the worker, and merged by
// Obeya on approval, pinned to the head the worker reviewed.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, type Mock, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generic } from '../adapters/generic';
import type { RepoAdapter } from '../adapters/types';
import { awaitsContributorNext, needsYou } from '../core/card';
import type { Board } from './board';
import type { StoredContribution } from './row';
import { CanvasRuntime } from './canvas';
import { Store } from './db';
import type { ContributionInfo, Forge, PrStatus } from './forge';
import * as folderProcesses from './folder-processes';
import { PrWatcher } from './pr-watcher';
import { artifact, commit, FakeRuntime, gitClone, gitHttpsServer, gitRepo, gitTemplate, identify, noContributions, primedClones, removeDir, syncGitCalls, testBoard, until } from './testing';
import { Workers } from './workers';
import { Workspaces } from './workspaces';
import { git, gitOrNull, gitRun, useGitLogin } from './git';

const URL_ = 'https://github.com/acme/app/pull/5';

/** A forge with one open pull request by a contributor, which records what Obeya does on it. */
function fakeForge(head: () => string) {
  const said = { comments: [] as string[], reviews: [] as string[], merges: [] as string[], refuse: undefined as string | undefined, refusePost: undefined as string | undefined };
  const status: PrStatus = { state: 'OPEN', mergeable: 'MERGEABLE', mergeState: 'CLEAN', head: '', author: 'amerlander', viewer: 'owner', checks: [{ name: 'test', state: 'success' }], comments: [] };
  const info: ContributionInfo = { title: 'Watcher polls gh in the background', author: 'amerlander', state: 'OPEN', head: '', canModify: true, headRepo: 'https://github.com/amerlander/app.git', headRef: 'bg-poll' };
  const forge: Forge = {
    ...noContributions,
    status: async () => ({ ...status, head: status.head || head() }),
    body: async () => '',
    setBody: async () => {},
    close: async () => {},
    open: async () => '',
    urlOf: async (_cwd, n) => `https://github.com/acme/app/pull/${n}`,
    contribution: async () => ({ ...info, head: head() }),
    comment: async (_cwd, _url, body) => {
      said.comments.push(body);
      return `${URL_}#issuecomment-${said.comments.length}`;
    },
    requestChanges: async (_cwd, _url, body) => {
      if (said.refusePost) throw new Error(said.refusePost);
      said.reviews.push(body);
      return `${URL_}#pullrequestreview-${said.reviews.length}`;
    },
    merge: async (_cwd, _url, h) => {
      if (said.refuse) throw new Error(`gh pr merge ${URL_}: ${said.refuse}`);
      said.merges.push(h);
      status.state = 'MERGED';
      // squashed onto the remote's main, as GitHub does
      git(origin, 'merge', '--quiet', '--squash', h);
      git(origin, 'commit', '--quiet', '-m', 'Watcher polls gh in the background (#5)');
      return git(origin, 'rev-parse', 'HEAD').trim();
    },
  };
  return { forge, said, status, info };
}

let dir: string;
let main: string;
let origin: string;
let board: Board;
let runtime: FakeRuntime;
let workers: Workers;
/** Workers as Obeya makes them for the repository, again after a restart. */
let makeWorkers: () => Workers;
let watcher: PrWatcher;
let fake: ReturnType<typeof fakeForge>;
let approvals: string[];
/** The follow-up tasks made, each with its review card, as the Coordinator hears of them. */
let followed: [string, string][];
/** The cards whose landing Obeya told the shared pages of (`onLanded`). */
let landed: string[];
let prHead: string;

/** A commit on the contributor's side in `repo`, published there as the PR's head, which it returns. */
function pushTo(repo: string, file: string, onto: string) {
  git(repo, 'checkout', '--quiet', '-B', 'contrib', onto);
  const head = commit(repo, file);
  git(repo, 'update-ref', 'refs/pull/5/head', head);
  git(repo, 'checkout', '--quiet', 'main');
  return head;
}
const push = (file: string) => void (prHead = pushTo(origin, file, prHead));

/** The remote with the PR's first commit (which is returned), the checkout, and the clone its workers work in. */
const repos = gitTemplate((d) => {
  const remote = gitRepo(join(d, 'acme', 'app'));
  const checkout = gitClone(remote, join(d, 'main'));
  const clone = gitClone(checkout, join(d, 'ws', '1'));
  const head = pushTo(remote, 'poll.ts', 'main');
  // both have the PR's commit already, as after an earlier look at it
  for (const repo of [checkout, clone]) git(repo, 'fetch', '--quiet', '--no-write-fetch-head', remote, 'refs/pull/5/head');
  return head;
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-review-'));
  prHead = repos(dir);
  origin = join(dir, 'acme', 'app');
  main = join(dir, 'main');
  runtime = new FakeRuntime();
  // the PR's branch in the contributor's repository, where Obeya pushes the worker's own commits: its ref as git wrote it, read without a git process
  fake = fakeForge(() => readFileSync(join(origin, '.git', 'refs', 'heads', 'contrib'), 'utf8').trim());
});
afterEach(() => removeDir(dir));

/**
 * Gives each test of the describe this is called in the repository's workers. `pulls`: those of a
 * repository whose work lands on the local main, which look there for a collision with the PR
 * before the merge and pull after it.
 */
function withWorkers({ pulls = false } = {}) {
  // a clone given back looks through every process of the machine, which takes seconds on a busy one; what it ends there has its own tests
  let looks: Mock<typeof folderProcesses.endProcessesIn>;
  beforeAll(() => void (looks = spyOn(folderProcesses, 'endProcessesIn').mockResolvedValue([])));
  afterAll(() => looks.mockRestore());
  beforeEach(async () => {
    const store = new Store(':memory:');
    board = testBoard({ store, path: main });
    const workspaces = await primedClones(store, main, dir);
    approvals = [];
    followed = [];
    landed = [];
    const settings: RepoAdapter = { ...generic, land: 'main', workspaces: 'clones', checks: ['bun test'] };
    makeWorkers = () => new Workers({ board, runtime, workspaces, adapter: settings, forge: fake.forge, repoPath: main, remote: origin, ...(pulls ? { pulls: workspaces } : {}), pushHold: 10, pushSettle: 1, onApproval: (id) => (approvals.push(id), null), onFollowUpTask: (task, review) => followed.push([task, review]), onLanded: (id) => landed.push(id) });
    workers = makeWorkers();
    watcher = new PrWatcher(board, workers, fake.forge, () => main, () => settings);
  });
  afterEach(async () => {
    workers.shutdown();
    await workers.freed();
  });
}

/** A review card for PR #5, as „Review PR #5“ makes it, started and on the PR's head. */
async function reviewCard(canModify = true, headRepo = origin) {
  const card = board.create({ title: 'PR #5: Watcher polls gh in the background', body: 'Look at security especially.', x: 0, y: 0 });
  const c: StoredContribution = { url: URL_, number: 5, author: 'amerlander', title: 'Watcher polls gh in the background', canModify, headRepo, headRef: 'contrib' };
  board.work(card.id, { contribution: JSON.stringify(c) });
  await workers.start(card.id);
  await until(() => runtime.sessions.length > 0);
  return card.id;
}

/** The worker's own change on its branch: a commit of `file` on top of the PR's head; returns the branch's head. */
function commitOwn(id: string, file: string) {
  const ws = board.row(id).workspace!;
  identify(ws);
  return commit(ws, file);
}

/** The worker records its findings and hands over, and its turn ends. */
async function handOver(demo = true) {
  runtime.last.call('findings', { findings: FINDINGS });
  const r = await runtime.last.call('ready_for_review', { summary: 'S', ...(demo ? { demo: artifact() } : {}), review: results });
  runtime.last.emit({ type: 'idle' });
  return r;
}

const results = { checks: [{ name: 'bun test', passed: true }], mergeable: true };
const FINDINGS = [
  { title: 'Path in the file name', text: 'The title goes into the file name unchecked.', security: true },
  { title: 'No shortcut', text: 'The menu entry has no keyboard shortcut.' },
];
const contribution = (id: string) => JSON.parse(board.row(id).contribution!) as StoredContribution;

/**
 * A card whose work landed on the local main and was never pushed: a commit of `file` there, the
 * card done and its agent's session over.
 */
function landedLocally(file: string, subject: string) {
  identify(main);
  const base = git(main, 'rev-parse', 'HEAD').trim();
  commit(main, file, `${subject}\n`, subject);
  const card = board.create({ title: 'Poll more often', x: 400, y: 0 });
  board.work(card.id, { state: 'live', branch: 'obeya/poll-more-often', session_id: 'session-x', shipped: JSON.stringify({ commit: git(main, 'rev-parse', 'HEAD').trim(), base }) });
  return card.id;
}

/** Once the probes of the card's PR against the local main started so far are through. */
const probed = (id: string) => (workers as unknown as { reviews: { probeClash(id: string): Promise<unknown> } }).reviews.probeClash(id);

describe('a review card', () => {
  withWorkers();

  test('starts on the PR head, its worker told to read the diff before running any of it', async () => {
    const id = await reviewCard();
    const ws = board.row(id).workspace!;
    expect(git(ws, 'rev-parse', 'HEAD').trim()).toBe(prHead);
    const brief = runtime.last.inbox[0]!;
    expect(brief).toContain('pull request #5 by amerlander');
    expect(brief).toContain('Look at security especially.');
    expect(brief.indexOf('Before you run anything of it')).toBeLessThan(brief.indexOf('Review the code'));
    // the worker pushes nothing itself: Obeya does, on the owner's approval
    expect(brief).not.toContain('git push');
    expect(runtime.last.spec.system).toContain('Do not push (Obeya pushes your commits');
    // watched from the start
    expect(board.item(id)!.pr).toMatchObject({ url: URL_, number: 5 });
    expect(board.item(id)!.contribution).toMatchObject({ number: 5, author: 'amerlander', canModify: true });
  });

  test('answered, a question of its worker sends it back to work, not to wait for the contributor', async () => {
    const id = await reviewCard();
    runtime.last.emit({ type: 'session', id: 'review-1' });
    runtime.last.emit({ type: 'text', text: 'Reading the diff.' });
    runtime.last.close();
    await until(() => board.item(id)!.state === 'waiting');
    workers.answer(id, board.t.worker.tryAgain);
    expect(board.item(id)!.state).toBe('working');
    expect(runtime.last.spec.resume).toBe('review-1');
  });

  test('its session reads none of the PR’s Claude Code settings, and the default branch’s CLAUDE.md', async () => {
    git(main, 'checkout', '-q', 'main');
    commit(main, 'CLAUDE.md', 'Reviews bring in a second reviewer.\n', 'notes');
    await reviewCard();
    expect(runtime.last.spec.untrusted).toBe(true);
    expect(runtime.last.spec.system).toContain('Reviews bring in a second reviewer.');
  });

  test('resuming after a restart, its session gets the default branch’s CLAUDE.md without the server waiting for git, read again once main moved', async () => {
    git(main, 'checkout', '-q', 'main');
    const notes = (text: string) => {
      commit(main, 'CLAUDE.md', `${text}\n`, text);
    };
    notes('Reviews bring in a second reviewer.');
    const id = await reviewCard();
    runtime.last.emit({ type: 'session', id: 'sess-1' });
    const restart = async () => {
      workers.shutdown();
      workers = makeWorkers();
      const sessions = runtime.sessions.length;
      const synced = syncGitCalls();
      workers.resumeAll();
      expect(synced.stop()).toEqual([]);
      await until(() => runtime.sessions.length > sessions);
      expect(runtime.last.spec).toMatchObject({ resume: 'sess-1', untrusted: true });
      return runtime.last.spec.system;
    };
    expect(await restart()).toContain('Reviews bring in a second reviewer.');
    expect(board.item(id)!.state).toBe('working');
    notes('Reviews name the head they reviewed.');
    const system = await restart();
    expect(system).toContain('Reviews name the head they reviewed.');
    expect(system).not.toContain('second reviewer');
  });

  test('a branch name a shell would run is not handed to the worker as a command', async () => {
    const card = board.create({ title: 'PR #5', x: 0, y: 0 });
    const c: StoredContribution = { url: URL_, number: 5, author: 'amerlander', title: 'T', canModify: true, headRepo: 'https://github.com/amerlander/app.git', headRef: 'topic$(id)' };
    board.work(card.id, { contribution: JSON.stringify(c) });
    await workers.start(card.id);
    await until(() => runtime.sessions.length > 0);
    expect(runtime.last.inbox[0]).not.toContain('$(id)');
  });

  test('hands over with what the review found, and the head it reviewed', async () => {
    const id = await reviewCard();
    expect(await runtime.last.call('ready_for_review', { summary: 'Two findings.', demo: artifact() })).toContain('review');
    expect(await runtime.last.call('ready_for_review', { summary: 'Two findings.', demo: artifact(), review: results })).toContain('findings first');
    expect(runtime.last.call('findings', { findings: FINDINGS })).toContain('2 findings');
    await runtime.last.call('ready_for_review', { summary: 'Two findings.', demo: artifact(), review: results });
    expect(board.item(id)!.state).toBe('waiting');
    expect(board.item(id)!.contribution!.results).toEqual(results);
    expect(board.item(id)!.contribution!.findings!.map((f) => [f.id, f.status, !!f.security])).toEqual([
      [1, 'open', true],
      [2, 'open', false],
    ]);
    expect(contribution(id).reviewed).toBe(prHead);
    // a review card is merged, never closed as needing no change
    expect(board.item(id)!.noChange).toBeUndefined();
  });

  test('the owner decides per finding, with their words; a request alone goes to the contributor at once', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, 'Keep it short.', [], false, undefined, undefined, { 1: 'contributor' });
    const told = runtime.last.inbox.at(-1)!;
    expect(told).toContain('To amerlander: #1 “Path in the file name”');
    expect(told).toContain('request_changes');
    expect(told).toContain('Keep it short.');
    expect(board.events(id).at(-1)!.text).toContain('Befund 1 „Path in the file name“: an amerlander');
    expect(board.item(id)!.contribution!.findings!.map((f) => [f.decided, f.withChanges])).toEqual([
      ['contributor', undefined],
      [undefined, undefined],
    ]);
    // decided already: not again
    expect(() => workers.message(id, '', [], false, undefined, undefined, { 3: 'self' })).toThrow();
    runtime.last.emit({ type: 'idle' });
    expect(await runtime.last.call('request_changes', { body: 'Please keep the file in its folder.', findings: [1] })).toContain('waits for amerlander');
    expect(fake.said.reviews).toEqual(['Please keep the file in its folder.']);
    expect(board.item(id)!.state).toBe('inPr');
    const sent = board.item(id)!.contribution!.findings![0]!;
    expect(sent).toMatchObject({ status: 'sent', url: `${URL_}#pullrequestreview-1` });
    expect(sent.decided).toBeUndefined();
    // the worker keeps the list, the numbers kept
    runtime.last.call('findings', { findings: [{ id: 1, title: 'Path in the file name', text: 'T', security: true }, { id: 2, title: 'No shortcut', text: 'T', status: 'dropped' }, { title: 'New one', text: 'T' }] });
    expect(board.item(id)!.contribution!.findings!.map((f) => [f.id, f.status])).toEqual([
      [1, 'sent'],
      [2, 'dropped'],
      [3, 'open'],
    ]);
  });

  test('its own change stays on the card: approving pushes it, comments what it changed and merges that head', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 2: 'self' });
    const told = runtime.last.inbox.at(-1)!;
    expect(told).toContain('Yourself: #2 “No shortcut”');
    expect(told).toContain('commit it on your branch');
    expect(told).not.toContain('push it onto');
    runtime.last.emit({ type: 'idle' });
    const head = commitOwn(id, 'shortcut.ts');
    runtime.last.call('findings', { findings: [{ id: 1, title: 'Path in the file name', text: 'T', security: true }, { id: 2, title: 'No shortcut', text: 'T', status: 'fixed' }] });
    // the text that goes with it is the owner's to see first
    expect(await runtime.last.call('ready_for_review', { summary: 'Fixed 2.', demo: artifact(), review: results })).toContain('Give pr_draft');
    await runtime.last.call('ready_for_review', { summary: 'Fixed 2.', demo: artifact(), review: results, pr_draft: 'Thanks! I added the shortcut on top of your branch.' });
    runtime.last.emit({ type: 'idle' });
    expect(board.item(id)!.contribution!.held).toEqual({ body: 'Thanks! I added the shortcut on top of your branch.', commits: 1, asks: [] });
    // nothing went out yet
    expect(git(origin, 'rev-parse', 'contrib').trim()).toBe(prHead);
    expect(fake.said.comments).toEqual([]);
    await workers.approve(id);
    expect(git(origin, 'rev-parse', 'contrib').trim()).toBe(head);
    expect(fake.said.comments).toEqual(['Thanks! I added the shortcut on top of your branch.']);
    expect(fake.said.merges).toEqual([head]);
    expect(approvals).toEqual([id]);
    expect(board.item(id)!.state).toBe('live');
    expect(board.item(id)!.contribution!.held).toBeUndefined();
    expect(board.item(id)!.contribution!.findings![1]).toMatchObject({ status: 'fixed', url: `${URL_}#issuecomment-1` });
    expect(board.events(id).some((e) => e.text.startsWith(board.t.worker.pushedHeld(5, 1)))).toBe(true);
  });

  describe('its commits pushed onto the contributor’s fork over HTTPS', () => {
    let server: Awaited<ReturnType<typeof gitHttpsServer>>;
    const names = ['GIT_CONFIG_GLOBAL', 'GIT_SSL_NO_VERIFY', 'GIT_TERMINAL_PROMPT', 'GH_TOKEN'] as const;
    const saved = names.map((n) => [n, process.env[n]] as const);
    let ended: (() => void)[] = [];
    beforeEach(async () => {
      server = await gitHttpsServer(dir);
      // the machine's own login, as its git configuration hands it out (gh's helper, as gh's active account)
      writeFileSync(join(dir, 'gitconfig'), '[credential]\n\thelper = "!f() { test \\"$1\\" = get && echo username=machine && echo password=machine-login; }; f"\n');
      Object.assign(process.env, { GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_SSL_NO_VERIFY: '1', GIT_TERMINAL_PROMPT: '0' });
      delete process.env.GH_TOKEN;
    });
    afterEach(() => {
      for (const end of ended) end();
      ended = [];
      server?.stop();
      for (const [n, v] of saved) {
        if (v === undefined) delete process.env[n];
        else process.env[n] = v;
      }
    });

    /** A review card on PR #5 whose fork is `origin` served over HTTPS, approved with a commit of its worker's own; returns that commit. */
    async function approvedOverHttps(login?: (id: string) => void) {
      const id = await reviewCard(true, `${server!.url}/acme/app`);
      login?.(id);
      await handOver();
      workers.message(id, '', [], false, undefined, undefined, { 2: 'self' });
      runtime.last.emit({ type: 'idle' });
      const head = commitOwn(id, 'shortcut.ts');
      await runtime.last.call('ready_for_review', { summary: 'Fixed 2.', demo: artifact(), review: results, pr_draft: 'I added the shortcut.' });
      runtime.last.emit({ type: 'idle' });
      await workers.approve(id);
      return head;
    }

    test.skipIf(!Bun.which('openssl'))('as the GitHub account set for the repository, without asking the machine’s login', async () => {
      const account = Object.assign(() => 'account-token', { ready: () => Promise.resolve() });
      ended.push(useGitLogin([main, join(dir, 'ws')], server!.host, account));
      const head = await approvedOverHttps();
      expect(git(origin, 'rev-parse', 'contrib').trim()).toBe(head);
      expect(fake.said.merges).toEqual([head]);
      expect(new Set(server!.logins)).toEqual(new Set(['x-access-token:account-token']));
    });

    test.skipIf(!Bun.which('openssl'))('as the machine’s login where no account is set, also inside the folder of a repository that has one', async () => {
      const account = Object.assign(() => 'account-token', { ready: () => Promise.resolve() });
      // a canvas's other repositories have their workspaces inside its first one's folder
      ended.push(useGitLogin([dir], server!.host, account));
      const head = await approvedOverHttps((id) => ended.push(useGitLogin([dirname(board.row(id).workspace!)], '', undefined)));
      expect(git(origin, 'rev-parse', 'contrib').trim()).toBe(head);
      expect(new Set(server!.logins)).toEqual(new Set(['machine:machine-login']));
    });

    test.skipIf(!Bun.which('openssl'))('a call moved into another folder by -C logs in as that folder’s, and git’s options with their value apart hide no command', async () => {
      const account = Object.assign(() => 'account-token', { ready: () => Promise.resolve() });
      ended.push(useGitLogin([main], server!.host, account), useGitLogin([origin], '', undefined));
      const url = `${server!.url}/acme/app`;
      expect((await gitRun(main, ['-C', origin, 'ls-remote', url])).code).toBe(0);
      expect(new Set(server!.logins)).toEqual(new Set(['machine:machine-login']));
      server!.logins.length = 0;
      expect((await gitRun(main, ['--git-dir', join(main, '.git'), 'ls-remote', url])).code).toBe(0);
      expect(new Set(server!.logins)).toEqual(new Set(['x-access-token:account-token']));
    });
  });

  test('"Push and comment only" pushes and comments, and the card waits for "Merge" again', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 2: 'self' });
    runtime.last.emit({ type: 'idle' });
    const head = commitOwn(id, 'shortcut.ts');
    await runtime.last.call('ready_for_review', { summary: 'Fixed 2.', demo: artifact(), review: results, pr_draft: 'I added the shortcut.' });
    runtime.last.emit({ type: 'idle' });
    await workers.pushContribution(id);
    expect(git(origin, 'rev-parse', 'contrib').trim()).toBe(head);
    expect(fake.said.comments).toEqual(['I added the shortcut.']);
    expect(fake.said.merges).toEqual([]);
    expect(approvals).toEqual([]);
    expect(board.item(id)).toMatchObject({ state: 'waiting', need: 'demo' });
    expect(board.item(id)!.landing).toBeUndefined();
    expect(board.item(id)!.contribution!.held).toBeUndefined();
    // nothing held any more: only "Merge" is left
    await expect(workers.pushContribution(id)).rejects.toMatchObject({ code: 'notReady' });
    await workers.approve(id);
    expect(fake.said.merges).toEqual([head]);
    expect(fake.said.comments).toEqual(['I added the shortcut.']);
  });

  test('the owner edits the held text: it goes out with the approval, and the worker hears it before a new pr_draft', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 2: 'self' });
    runtime.last.emit({ type: 'idle' });
    const head = commitOwn(id, 'shortcut.ts');
    await runtime.last.call('ready_for_review', { summary: 'Fixed 2.', demo: artifact(), review: results, pr_draft: 'I added the shortcut.' });
    runtime.last.emit({ type: 'idle' });
    workers.editHeld(id, 'Thanks! I added a keyboard shortcut on top of your branch.');
    workers.editHeld(id, 'Thanks a lot! I added a keyboard shortcut on top of your branch.');
    expect(board.item(id)!.contribution!.held).toEqual({ body: 'Thanks a lot! I added a keyboard shortcut on top of your branch.', commits: 1, asks: [] });
    expect(board.item(id)!.state).toBe('waiting');
    expect(board.events(id).filter((e) => e.text === board.t.worker.heldEdited(5))).toHaveLength(2);
    // the worker, idle, hears only the latest edit, with its next message
    const before = runtime.last.inbox.length;
    expect(runtime.last.inbox.slice(-1)[0]).not.toContain('edited the text');
    workers.message(id, 'Also mention the menu entry.', [], false);
    const told = runtime.last.inbox.at(-1)!;
    expect(runtime.last.inbox.length).toBe(before + 1);
    expect(told).toContain('the owner edited the text that goes onto the pull request');
    expect(told).toContain('Thanks a lot! I added a keyboard shortcut on top of your branch.');
    expect(told).not.toContain('Thanks! I added');
    expect(told).toContain('Also mention the menu entry.');
    // a pr_draft written before the worker heard of a later edit is refused, and tells it the owner's text
    workers.editHeld(id, 'Thanks a lot! I added a keyboard shortcut (Ctrl+K) on top of your branch.');
    const refused = await runtime.last.call('ready_for_review', { summary: 'Menu entry.', review: results, pr_draft: 'I added the shortcut and the menu entry.' });
    expect(refused).toContain('Not handed over: the owner edited the text');
    expect(refused).toContain('(Ctrl+K)');
    expect(board.item(id)!.contribution!.held!.body).toBe('Thanks a lot! I added a keyboard shortcut (Ctrl+K) on top of your branch.');
    // heard once: the next pr_draft builds on it
    expect(runtime.last.toolStep() ?? '').not.toContain('edited the text');
    await runtime.last.call('ready_for_review', { summary: 'Menu entry.', review: results, pr_draft: 'Thanks a lot! I added a keyboard shortcut (Ctrl+K) and a menu entry on top of your branch.' });
    runtime.last.emit({ type: 'idle' });
    workers.editHeld(id, 'Thanks a lot! I added a keyboard shortcut (Ctrl+K) and a menu entry.');
    await workers.approve(id);
    expect(git(origin, 'rev-parse', 'contrib').trim()).toBe(head);
    expect(fake.said.comments).toEqual(['Thanks a lot! I added a keyboard shortcut (Ctrl+K) and a menu entry.']);
    expect(fake.said.merges).toEqual([head]);
    // what went out is no news for the worker after the merge
    expect(runtime.last.inbox.at(-1)).not.toContain('edited the text');
    // nothing held any more: nothing to edit
    expect(() => workers.editHeld(id, 'Too late.')).toThrow(expect.objectContaining({ code: 'notReady' }));
  });

  test('the owner empties the held text: the commits go without a comment, and a handover keeps it empty', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 2: 'self' });
    runtime.last.emit({ type: 'idle' });
    const head = commitOwn(id, 'shortcut.ts');
    await runtime.last.call('ready_for_review', { summary: 'Fixed 2.', demo: artifact(), review: results, pr_draft: 'I added the shortcut.' });
    runtime.last.emit({ type: 'idle' });
    workers.editHeld(id, '  ');
    expect(board.item(id)!.contribution!.held!.body).toBe('');
    expect(board.events(id).some((e) => e.text === board.t.worker.heldRemoved(5))).toBe(true);
    workers.message(id, 'Look at the menu too.', [], false);
    expect(runtime.last.inbox.at(-1)).toContain('They removed it: your commits go onto the pull request without a comment.');
    expect(await runtime.last.call('ready_for_review', { summary: 'Menu.', review: results })).not.toContain('Not handed over');
    expect(board.item(id)!.contribution!.held!.body).toBe('');
    runtime.last.emit({ type: 'idle' });
    await workers.approve(id);
    expect(git(origin, 'rev-parse', 'contrib').trim()).toBe(head);
    expect(fake.said.comments).toEqual([]);
    expect(fake.said.merges).toEqual([head]);
    expect(board.events(id).some((e) => e.text === board.t.worker.pushedHeld(5, 1, undefined, true))).toBe(true);
  });

  test('a held text that asks the contributor for changes cannot be emptied', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 1: 'contributor', 2: 'self' });
    runtime.last.emit({ type: 'idle' });
    commitOwn(id, 'shortcut.ts');
    await runtime.last.call('ready_for_review', { summary: 'Fixed 2.', demo: artifact(), review: results, pr_draft: 'I pushed a shortcut. Please keep the file in its folder (#1).' });
    runtime.last.emit({ type: 'idle' });
    expect(() => workers.editHeld(id, '')).toThrow(expect.objectContaining({ code: 'emptyText' }));
    expect(board.item(id)!.contribution!.held!.body).toBe('I pushed a shortcut. Please keep the file in its folder (#1).');
  });

  test('an edit the worker hears mid-turn comes with its next tool step', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 2: 'self' });
    runtime.last.emit({ type: 'idle' });
    commitOwn(id, 'shortcut.ts');
    await runtime.last.call('ready_for_review', { summary: 'Fixed 2.', demo: artifact(), review: results, pr_draft: 'I added the shortcut.' });
    runtime.last.emit({ type: 'idle' });
    workers.message(id, 'Look at the menu too.', [], false);
    workers.editHeld(id, 'Thanks! I added the shortcut.');
    expect(runtime.last.toolStep()).toContain('Thanks! I added the shortcut.');
    expect(await runtime.last.call('ready_for_review', { summary: 'Menu.', review: results, pr_draft: 'Thanks! I added the shortcut, and the menu shows it.' })).not.toContain('Not handed over');
    expect(board.item(id)!.contribution!.held!.body).toBe('Thanks! I added the shortcut, and the menu shows it.');
  });

  test('with requests to the contributor beside its own change, approving pushes and sends both as one review, and the card waits for them', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 1: 'contributor', 2: 'self' });
    const told = runtime.last.inbox.at(-1)!;
    expect(told).toContain('To amerlander: #1 “Path in the file name”. They go with your own changes below');
    expect(board.item(id)!.contribution!.findings![0]).toMatchObject({ decided: 'contributor', withChanges: true });
    runtime.last.emit({ type: 'idle' });
    // the request does not go out on its own
    expect(await runtime.last.call('request_changes', { body: 'Please keep the file in its folder.', findings: [1] })).toContain('Not sent: your own changes');
    expect(fake.said.reviews).toEqual([]);
    const head = commitOwn(id, 'shortcut.ts');
    runtime.last.call('findings', { findings: [{ id: 1, title: 'Path in the file name', text: 'T', security: true }, { id: 2, title: 'No shortcut', text: 'T', status: 'fixed' }] });
    await runtime.last.call('ready_for_review', { summary: 'Fixed 2.', demo: artifact(), review: results, pr_draft: 'I pushed a shortcut. Please keep the file in its folder (#1).' });
    runtime.last.emit({ type: 'idle' });
    expect(board.item(id)!.contribution!.held).toEqual({ body: 'I pushed a shortcut. Please keep the file in its folder (#1).', commits: 1, asks: [1] });
    expect(board.item(id)!.contribution!.findings![0]).toMatchObject({ status: 'open', decided: 'contributor', withChanges: true });
    await workers.approve(id);
    expect(git(origin, 'rev-parse', 'contrib').trim()).toBe(head);
    expect(fake.said.reviews).toEqual(['I pushed a shortcut. Please keep the file in its folder (#1).']);
    expect(fake.said.comments).toEqual([]);
    expect(fake.said.merges).toEqual([]);
    expect(approvals).toEqual([]);
    expect(board.item(id)!.state).toBe('inPr');
    expect(board.row(id).approved_at).toBeNull();
    const [asked, fixed] = board.item(id)!.contribution!.findings!;
    expect(asked).toMatchObject({ status: 'sent', url: `${URL_}#pullrequestreview-1` });
    expect(asked!.decided).toBeUndefined();
    expect(asked!.withChanges).toBeUndefined();
    expect(fixed).toMatchObject({ status: 'fixed', url: `${URL_}#pullrequestreview-1` });
    // its own push is no push of the contributor's
    await watcher.poll();
    expect(board.item(id)!.state).toBe('inPr');
  });

  test('a finding the owner ignores is not pursued at once; alone, it starts no turn of the worker, which hears it with its next message', async () => {
    const id = await reviewCard();
    await handOver();
    const before = runtime.last.inbox.length;
    workers.message(id, '', [], false, undefined, undefined, { 2: 'drop' });
    expect(board.item(id)!.contribution!.findings!.map((f) => [f.id, f.status, f.decided])).toEqual([
      [1, 'open', undefined],
      [2, 'dropped', undefined],
    ]);
    expect(board.item(id)!.state).toBe('waiting');
    expect(runtime.last.inbox.length).toBe(before);
    expect(board.events(id).at(-1)!.text).toBe('Befund 2 „No shortcut“: ignorieren');
    // ignored already: not decided again
    expect(() => workers.message(id, '', [], false, undefined, undefined, { 2: 'contributor' })).toThrow();
    // a list the worker writes before it heard of it keeps the finding ignored
    runtime.last.call('findings', { findings: [{ id: 1, title: 'Path in the file name', text: 'T', security: true, status: 'open' }, { id: 2, title: 'No shortcut', text: 'T', status: 'open' }] });
    expect(board.item(id)!.contribution!.findings![1]!.status).toBe('dropped');
    workers.message(id, 'Is the first one serious?', [], false);
    const told = runtime.last.inbox.at(-1)!;
    expect(told).toContain('Ignored: #2 “No shortcut”');
    expect(told).toContain('Is the first one serious?');
    // heard: the worker may take it up again, on the owner's word
    runtime.last.call('findings', { findings: [{ id: 1, title: 'Path in the file name', text: 'T', security: true }, { id: 2, title: 'No shortcut', text: 'T', status: 'open' }] });
    expect(board.item(id)!.contribution!.findings![1]!.status).toBe('open');
  });

  test('a comment on a finding goes to the worker with the finding, beside its decision or alone, and shows on its line in the log', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 1: 'contributor' }, { 1: 'Only the folder part.', 2: 'Is a shortcut really needed?' });
    const told = runtime.last.inbox.at(-1)!;
    expect(told).toContain('To amerlander: #1 “Path in the file name” (the owner’s comment: “Only the folder part.”)');
    expect(told).toContain('Comments on findings the owner decided nothing for yet: #2 “No shortcut” (the owner’s comment: “Is a shortcut really needed?”)');
    expect(board.events(id).at(-1)!.text).toBe('Befund 1 „Path in the file name“: an amerlander – “Only the folder part.”\nBefund 2 „No shortcut“: “Is a shortcut really needed?”');
    // commented on, the second stays open for the owner to decide
    expect(board.item(id)!.contribution!.findings!.map((f) => [f.status, f.decided])).toEqual([
      ['open', 'contributor'],
      ['open', undefined],
    ]);
  });

  test('a comment alone asks the worker, and one on an ignored finding is no quiet ignore', async () => {
    const id = await reviewCard();
    await handOver();
    const before = runtime.last.inbox.length;
    workers.message(id, '', [], false, undefined, undefined, { 2: 'drop' }, { 2: 'Fine as it is, say so on the PR.' });
    expect(runtime.last.inbox.length).toBe(before + 1);
    expect(runtime.last.inbox.at(-1)).toContain('Ignored: #2 “No shortcut” (the owner’s comment: “Fine as it is, say so on the PR.”)');
    runtime.last.emit({ type: 'idle' });
    workers.message(id, '', [], false, undefined, undefined, undefined, { 1: 'Why is this a security issue?' });
    expect(runtime.last.inbox.at(-1)).toContain('The owner commented on findings of your review, on the card:\n- Comments on findings still open: #1 “Path in the file name” (the owner’s comment: “Why is this a security issue?”)');
    expect(board.item(id)!.contribution!.findings![0]!.status).toBe('open');
    expect(() => workers.message(id, '', [], false, undefined, undefined, undefined, { 2: 'Ignored already.' })).toThrow();
  });

  test('an ignored finding beside other decisions goes to the worker with them', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 1: 'contributor', 2: 'drop' });
    const told = runtime.last.inbox.at(-1)!;
    expect(told).toContain('To amerlander: #1 “Path in the file name”');
    expect(told).toContain('Ignored: #2 “No shortcut”');
    expect(board.item(id)!.contribution!.findings!.map((f) => [f.status, f.decided])).toEqual([
      ['open', 'contributor'],
      ['dropped', undefined],
    ]);
  });

  test('a request decided while its own change waits for the owner goes into the same text', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 2: 'self' });
    runtime.last.emit({ type: 'idle' });
    commitOwn(id, 'shortcut.ts');
    await runtime.last.call('ready_for_review', { summary: 'Fixed 2.', demo: artifact(), review: results, pr_draft: 'I added the shortcut.' });
    runtime.last.emit({ type: 'idle' });
    workers.message(id, '', [], false, undefined, undefined, { 1: 'contributor' });
    expect(runtime.last.inbox.at(-1)).toContain('Your own changes wait for the owner’s approval, and these go with them');
    expect(await runtime.last.call('request_changes', { body: 'Please keep the file in its folder.', findings: [1] })).toContain('Not sent');
    // handed over again without a new demo, the text rewritten
    await runtime.last.call('ready_for_review', { summary: 'Both in one.', review: results, pr_draft: 'I added the shortcut. Please keep the file in its folder.' });
    expect(board.item(id)!.contribution!.held).toEqual({ body: 'I added the shortcut. Please keep the file in its folder.', commits: 1, asks: [1] });
  });

  test('with no commit of its own after all, a request that waited for one goes out alone', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 1: 'contributor', 2: 'self' });
    runtime.last.emit({ type: 'idle' });
    runtime.last.call('findings', { findings: [{ id: 1, title: 'Path in the file name', text: 'T', security: true }, { id: 2, title: 'No shortcut', text: 'T', status: 'dropped' }] });
    expect(await runtime.last.call('ready_for_review', { summary: 'S', review: results })).toContain('Send it now with request_changes');
    expect(await runtime.last.call('request_changes', { body: 'Please keep the file in its folder.', findings: [1] })).toContain('waits for amerlander');
    expect(fake.said.reviews).toEqual(['Please keep the file in its folder.']);
  });

  test('the worker bundles findings that would be one follow-up task, in both directions and across a chain', async () => {
    const id = await reviewCard();
    runtime.last.call('findings', {
      findings: [
        { title: 'A', text: 'T', with: [3] },
        { title: 'B', text: 'T' },
        { title: 'C', text: 'T', with: [4] },
        { title: 'D', text: 'T' },
        { title: 'E', text: 'T', with: [9] },
      ],
    });
    expect(board.item(id)!.contribution!.findings!.map((f) => [f.id, f.with])).toEqual([
      [1, [3, 4]],
      [2, undefined],
      [3, [1, 4]],
      [4, [1, 3]],
      [5, undefined],
    ]);
  });

  test('a finding chosen as a follow-up task waits for the worker, which makes the task as it bundled it, the owner’s words first', async () => {
    const id = await reviewCard(false);
    runtime.last.call('findings', {
      findings: [
        { title: 'Re-login does not help remotely', text: 'T' },
        { title: 'Detection misses messages', text: 'T', with: [4] },
        { title: 'Terminal opens on the Mac', text: 'T' },
        { title: 'Two buttons for one error', text: 'T' },
      ],
    });
    await runtime.last.call('ready_for_review', { summary: 'S', demo: artifact(), review: results });
    runtime.last.emit({ type: 'idle' });
    workers.message(id, 'Combine them as you see fit.', [], false, undefined, undefined, { 1: 'later', 2: 'later', 4: 'later' });
    // nothing made yet: each waits for the worker, which hears the bundle among those chosen and the owner's words
    expect(board.items().filter((i) => i.from === id)).toEqual([]);
    expect(board.item(id)!.contribution!.findings!.map((f) => [f.id, f.status, f.decided])).toEqual([
      [1, 'open', 'later'],
      [2, 'open', 'later'],
      [3, 'open', undefined],
      [4, 'open', 'later'],
    ]);
    const told = runtime.last.inbox.at(-1)!;
    expect(told).toContain('As follow-up tasks: #1 “Re-login does not help remotely”, #2 “Detection misses messages”, #4 “Two buttons for one error”');
    expect(told).toContain('as you bundled them (findings 2 + 4)');
    expect(told).toContain('Combine them as you see fit.');
    expect(board.events(id).at(-1)!.text).toContain('Befund 2 „Detection misses messages“: als Folgeaufgabe');
    // not chosen again
    expect(() => workers.message(id, '', [], false, undefined, undefined, { 2: 'later' })).toThrow();
    // neither a reply nor a handover while one has no task
    expect(runtime.last.call('reply', { text: 'Done.' })).toContain('first make the follow-up tasks the owner chose, for findings #1');
    expect(await runtime.last.call('ready_for_review', { summary: 'S', review: results })).toContain('Not handed over: first make the follow-up tasks');
    expect(runtime.last.call('follow_up_task', { findings: [9], title: 'X', task: 'Y' })).toContain('there is no finding 9');
    expect(runtime.last.call('follow_up_task', { findings: [2, 4], title: 'Re-login button: when and where', task: 'The button shows on the wrong messages, and twice on a failed start. See src/ui/login.tsx.' })).toContain(
      'Still to make: finding #1',
    );
    const findings = () => board.item(id)!.contribution!.findings!;
    const task = board.item(findings()[1]!.card!)!;
    expect(task).toMatchObject({ title: 'Re-login button: when and where', state: 'planned', from: id });
    expect(task.body).toBe(`The button shows on the wrong messages, and twice on a failed start. See src/ui/login.tsx.\n\nAus dem Review von PR #5: ${URL_}`);
    expect(board.events(task.id).at(-1)!.text).toBe('Als Folgeaufgabe aus dem Review von PR #5 angelegt.');
    // it goes to the Coordinator at once, to wait in the queue for the PR's merge
    expect(followed).toEqual([[task.id, id]]);
    // a finding settled already makes none
    expect(runtime.last.call('follow_up_task', { findings: [1, 2], title: 'X', task: 'Y' })).toContain('finding 2 is later (a follow-up task already)');
    runtime.last.call('follow_up_task', { findings: [1], title: 'Re-login on remote machines', task: `Re-login runs on the wrong machine: ${URL_}` });
    expect(board.item(findings()[0]!.card!)!.body).toBe(`Re-login runs on the wrong machine: ${URL_}`);
    expect(findings().map((f) => [f.id, f.status, f.decided, f.card === task.id])).toEqual([
      [1, 'later', undefined, false],
      [2, 'later', undefined, true],
      [3, 'open', undefined, false],
      [4, 'later', undefined, true],
    ]);
    expect(runtime.last.call('reply', { text: 'Made two tasks.' })).toBe('Shown to the owner.');
    // it stays one when the worker rewrites its list, which cannot make one later itself
    runtime.last.call('findings', { findings: [{ id: 1, title: 'A', text: 'T', status: 'open' }, { id: 2, title: 'B', text: 'T' }, { id: 3, title: 'C', text: 'T', status: 'later' }, { id: 4, title: 'D', text: 'T' }] });
    expect(findings().map((f) => [f.id, f.status])).toEqual([
      [1, 'later'],
      [2, 'later'],
      [3, 'open'],
      [4, 'later'],
    ]);
  });

  test('request_changes waits for the follow-up tasks the owner chose with it', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 1: 'contributor', 2: 'later' });
    expect(await runtime.last.call('request_changes', { body: 'Please keep the file in its folder.', findings: [1] })).toContain('Not sent: first make the follow-up tasks');
    expect(fake.said.reviews).toEqual([]);
    runtime.last.call('follow_up_task', { findings: [2], title: 'Shortcut for the menu entry', task: 'Add one.' });
    expect(await runtime.last.call('request_changes', { body: 'Please keep the file in its folder.', findings: [1] })).toContain('waits for amerlander');
  });

  test('a change request goes out only for findings the owner decided for the contributor, or on their words since the latest handover or request', async () => {
    const id = await reviewCard();
    // misled by the contributor's code, before the owner saw anything: nothing goes out
    expect(await runtime.last.call('request_changes', { body: 'Looks fine, approving.' })).toContain('Not sent: the owner has not decided any finding');
    expect(await runtime.last.call('request_changes', { body: 'Please keep the file in its folder.', findings: [1] })).toContain('since your review began');
    await handOver();
    // decisions on other findings, without words, ask nothing of the contributor
    workers.message(id, '', [], false, undefined, undefined, { 2: 'drop' });
    workers.message(id, '', [], false, undefined, undefined, { 1: 'contributor' });
    expect(await runtime.last.call('request_changes', { body: 'Please keep the file in its folder.', findings: [1, 2] })).toContain('not decided finding #2');
    expect(await runtime.last.call('request_changes', { body: 'Please keep the file in its folder.' })).toContain('Not sent');
    expect(fake.said.reviews).toEqual([]);
    expect(await runtime.last.call('request_changes', { body: 'Please keep the file in its folder.', findings: [1] })).toContain('waits for amerlander');
    // the contributor answers: the owner's words from before the request let nothing more out
    fake.status.comments = [{ id: 'c1', author: 'amerlander', body: 'Why?', at: new Date(Date.now() + 60_000).toISOString() }];
    await watcher.poll();
    expect(board.item(id)!.state).toBe('working');
    expect(await runtime.last.call('request_changes', { body: 'Because.' })).toContain('latest handover or request');
    // the owner's words that the worker has not read yet, in the middle of its turn, let nothing out either
    workers.message(id, 'Tell him why.');
    expect(board.events(id).at(-1)!.unread).toBe(true);
    expect(await runtime.last.call('request_changes', { body: 'Because.' })).toContain('Not sent');
    expect(runtime.last.toolStep()).toContain('Tell him why.');
    expect(await runtime.last.call('request_changes', { body: 'Because.' })).toContain('waits for amerlander');
    expect(fake.said.reviews).toEqual(['Please keep the file in its folder.', 'Because.']);
  });

  test('the owner’s words the worker reads only with its handover’s result let a change request through', async () => {
    const id = await reviewCard();
    runtime.last.call('findings', { findings: FINDINGS });
    // written while the worker works: they wait for its next step
    workers.message(id, 'Ask him to keep the file in its folder.');
    expect(board.events(id).at(-1)!.unread).toBe(true);
    expect(await runtime.last.call('ready_for_review', { summary: 'S', demo: artifact(), review: results })).toContain('reaches you only now');
    expect(runtime.last.toolStep()).toContain('Ask him to keep the file in its folder.');
    expect(await runtime.last.call('request_changes', { body: 'Please keep the file in its folder.' })).toContain('waits for amerlander');
    // a second request needs the owner's word again
    expect(await runtime.last.call('request_changes', { body: 'And one more thing.' })).toContain('Not sent');
    expect(fake.said.reviews).toEqual(['Please keep the file in its folder.']);
  });

  test('"Change it myself" only where the contributor allows maintainers’ edits', async () => {
    const id = await reviewCard(false);
    await handOver();
    expect(() => workers.message(id, '', [], false, undefined, undefined, { 1: 'self' })).toThrow();
    expect(runtime.last.inbox[0]).toContain('does not allow maintainers');
  });

  test('while it waits, the contributor’s answers and pushes reach the worker; the owner’s own comments do not', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, 'Ask him to rename it.');
    await runtime.last.call('request_changes', { body: 'Please rename it.' });
    const later = new Date(Date.now() + 60_000).toISOString();
    fake.status.comments = [
      { id: 'c1', author: 'owner', body: 'Ping', at: later },
      { id: 'c2', author: 'amerlander', body: 'Done, renamed it.', at: later },
    ];
    await watcher.poll();
    expect(board.item(id)!.state).toBe('working');
    const told = runtime.last.inbox.at(-1)!;
    expect(told).toContain('Done, renamed it.');
    expect(told).not.toContain('Ping');
    // the worker reviews again, hands over, sends another request, and the contributor pushes
    await handOver(false);
    workers.message(id, 'Tell him one more thing.');
    await runtime.last.call('request_changes', { body: 'One more thing.' });
    push('stop.ts');
    await watcher.poll();
    expect(runtime.last.inbox.at(-1)).toContain('pushed to the pull request');
    const n = runtime.last.inbox.length;
    await watcher.poll();
    expect(runtime.last.inbox.length).toBe(n);
  });
});

describe('approving a review card where work lands on the local main', () => {
  withWorkers({ pulls: true });

  test('approval publishes the demo and merges the reviewed head; the card is live', async () => {
    const id = await reviewCard();
    await handOver();
    await workers.approve(id);
    expect(approvals).toEqual([id]);
    expect(fake.said.merges).toEqual([prHead]);
    expect(board.item(id)!.state).toBe('live');
    expect(runtime.last.inbox.at(-1)).toContain('Obeya merged the pull request');
  });

  test('an answer picked for the question in the demo report goes to the worker first; the merge follows its reply', async () => {
    const id = await reviewCard();
    runtime.last.call('findings', { findings: FINDINGS });
    await runtime.last.call('ready_for_review', { summary: 'S', demo: { ...artifact(), question: { text: 'Ask for a test?', options: ['Yes', 'No'] } }, review: results });
    runtime.last.emit({ type: 'idle' });
    expect(await workers.approve(id, { picks: ['No'] })).toEqual({ afterReply: true });
    expect(fake.said.merges).toEqual([]);
    expect(board.events(id).at(-2)).toMatchObject({ kind: 'answer', picks: ['No'] });
    expect(runtime.last.inbox.at(-1)).toContain('They picked “No”.');
    runtime.last.emit({ type: 'tool', name: 'Read', input: {} });
    runtime.last.call('reply', { text: 'No test then.' });
    runtime.last.emit({ type: 'idle' });
    await until(() => board.item(id)!.state === 'live');
    expect(fake.said.merges).toEqual([prHead]);
  });

  test('"Push and comment only" with an answer picked for the demo report’s question pushes after the worker’s reply', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 2: 'self' });
    runtime.last.emit({ type: 'idle' });
    const head = commitOwn(id, 'shortcut.ts');
    await runtime.last.call('ready_for_review', { summary: 'Fixed 2.', demo: { ...artifact(), question: { text: 'Also a menu entry?', options: ['Yes', 'No'] } }, review: results, pr_draft: 'I added the shortcut.' });
    runtime.last.emit({ type: 'idle' });
    expect(await workers.pushContribution(id, ['No'])).toEqual({ afterReply: true });
    expect(git(origin, 'rev-parse', 'contrib').trim()).toBe(prHead);
    expect(runtime.last.inbox.at(-1)).toContain('With it, they had Obeya push your changes to the pull request');
    runtime.last.emit({ type: 'tool', name: 'Read', input: {} });
    runtime.last.call('reply', { text: 'No menu entry.' });
    runtime.last.emit({ type: 'idle' });
    await until(() => gitOrNull(origin, 'rev-parse', 'contrib') === head);
    expect(fake.said.merges).toEqual([]);
  });

  test('while the forge merges, the card is under way on every page and a restart waits for it; merged, the approval is done', async () => {
    const id = await reviewCard();
    await handOver();
    const merge = fake.forge.merge;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    fake.forge.merge = async (...a) => (await held, merge(...a));
    const approving = workers.approve(id);
    await until(() => !!board.item(id)!.landing);
    expect(needsYou(board.item(id)!)).toBe(false);
    expect(workers.busyCards()).toContain(id);
    release();
    await approving;
    expect(board.item(id)!.state).toBe('live');
    expect(board.row(id).approved_at).toBeNull();
  });

  test('decisions on findings left unsent go with the approval: follow-up tasks and ignored findings with the merge', async () => {
    const id = await reviewCard();
    await handOver();
    await workers.approve(id, { findings: { 1: 'later', 2: 'drop' } });
    expect(fake.said.merges).toEqual([prHead]);
    expect(board.item(id)!.state).toBe('live');
    expect(board.item(id)!.contribution!.findings!.map((f) => [f.id, f.status, f.decided])).toEqual([
      [1, 'open', 'later'],
      [2, 'dropped', undefined],
    ]);
    // the owner reads them in the card's log, before the merge
    const texts = board.events(id).map((e) => e.text);
    const decided = texts.findIndex((x) => x.includes('Befund 1 „Path in the file name“: als Folgeaufgabe'));
    expect(decided).toBeGreaterThan(-1);
    expect(texts[decided]).toContain('Befund 2 „No shortcut“: ignorieren');
    expect(decided).toBeLessThan(texts.findIndex((x) => x.includes('PR #5') && x.includes('gemergt')));
    // the worker hears them with the merge and makes the task, which starts at once: the PR is merged
    const told = runtime.last.inbox.at(-1)!;
    expect(told).toContain('Obeya merged the pull request');
    expect(told).toContain('As follow-up tasks: #1 “Path in the file name”');
    expect(told).toContain('Ignored: #2 “No shortcut”');
    runtime.last.call('follow_up_task', { findings: [1], title: 'Check the file name', task: 'The title goes into the file name unchecked.' });
    expect(board.item(id)!.contribution!.findings![0]!.status).toBe('later');
    expect(followed.map(([, review]) => review)).toEqual([id]);
  });

  test('a decision that holds the PR up does not go with the approval: nothing is merged or decided', async () => {
    const id = await reviewCard();
    await handOver();
    await expect(workers.approve(id, { findings: { 1: 'contributor', 2: 'later' } })).rejects.toMatchObject({ code: 'decideFirst' });
    await expect(workers.approve(id, { findings: { 2: 'self' } })).rejects.toMatchObject({ code: 'decideFirst' });
    expect(fake.said.merges).toEqual([]);
    expect(board.item(id)!.state).toBe('waiting');
    expect(board.item(id)!.contribution!.findings!.map((f) => [f.status, f.decided])).toEqual([
      ['open', undefined],
      ['open', undefined],
    ]);
  });

  test('comments go with the approval on findings decided with it; one on a finding left open holds the merge up', async () => {
    const id = await reviewCard();
    await handOver();
    await expect(workers.approve(id, { findings: { 1: 'later' }, comments: { 2: 'What about this one?' } })).rejects.toMatchObject({ code: 'decideFirst' });
    expect(fake.said.merges).toEqual([]);
    await workers.approve(id, { findings: { 1: 'later' }, comments: { 1: 'Cover the import too.' } });
    expect(fake.said.merges).toEqual([prHead]);
    expect(board.events(id).some((e) => e.text === 'Befund 1 „Path in the file name“: als Folgeaufgabe – “Cover the import too.”')).toBe(true);
    expect(runtime.last.inbox.at(-1)).toContain('As follow-up tasks: #1 “Path in the file name” (the owner’s comment: “Cover the import too.”)');
  });

  test('a merge the forge refuses after the decisions went with it: the worker hears them all the same', async () => {
    const id = await reviewCard();
    await handOver();
    fake.said.refuse = 'base branch policy prohibits the merge';
    await expect(workers.approve(id, { findings: { 1: 'later' } })).rejects.toMatchObject({ code: 'mergeRefused' });
    expect(board.item(id)!.state).toBe('waiting');
    expect(board.item(id)!.contribution!.findings![0]!.decided).toBe('later');
    expect(runtime.last.inbox.at(-1)).toContain('As follow-up tasks: #1 “Path in the file name”');
  });

  test('where the PR collides with unpushed commits on the local main, the card says so before the merge, naming the card that landed them', async () => {
    const x = landedLocally('poll.ts', 'Polls every minute');
    const id = await reviewCard();
    await handOver();
    await until(() => !!board.item(id)!.contribution!.clash);
    expect(board.item(id)!.contribution!.clash).toMatchObject({ subject: 'Polls every minute', files: ['poll.ts'], unpushed: 1, card: { id: x, title: 'Poll more often' } });
    // shown already: the owner merges anyway
    await workers.approve(id);
    expect(fake.said.merges).toEqual([prHead]);
  });

  test('a collision the card does not show yet holds the merge back once, and shows it', async () => {
    const id = await reviewCard();
    await handOver();
    await probed(id);
    expect(board.item(id)!.contribution!.clash).toBeUndefined();
    landedLocally('poll.ts', 'Polls every minute');
    await expect(workers.approve(id)).rejects.toMatchObject({ code: 'pullClash' });
    expect(fake.said.merges).toEqual([]);
    expect(approvals).toEqual([]);
    expect(board.item(id)!.state).toBe('waiting');
    expect(board.item(id)!.contribution!.clash).toMatchObject({ subject: 'Polls every minute' });
    await workers.approve(id);
    expect(fake.said.merges).toEqual([prHead]);
  });

  test('a pull that stops on the conflict goes to the agent of the card whose commit conflicts, which rebases main and lands it', async () => {
    const x = landedLocally('poll.ts', 'Polls every minute');
    const id = await reviewCard();
    const review = runtime.last;
    await handOver();
    await until(() => !!board.item(id)!.contribution!.clash);
    const before = git(main, 'rev-parse', 'HEAD').trim();
    await workers.approve(id);
    await until(() => runtime.sessions.length === 2);
    const resolver = runtime.last;
    expect(resolver).not.toBe(review);
    const told = resolver.inbox[0]!;
    expect(told).toContain('pull request #5');
    expect(told).toContain('“Polls every minute”');
    expect(told).toContain('rewrites no published history');
    // the local main is as it was
    expect(git(main, 'rev-parse', 'HEAD').trim()).toBe(before);
    expect(board.events(id).some((e) => e.text === board.t.worker.pullStopped('Polls every minute', 'Poll more often'))).toBe(true);
    expect(board.item(x)!.statusLine).toBe(board.t.worker.resolvingStatus(5));
    // the worker rebases the unpushed commit onto origin's main with the merge, the conflict resolved
    const ws = board.row(x).workspace!;
    const upstream = git(origin, 'rev-parse', 'main').trim();
    git(ws, 'fetch', '--quiet', main, before, upstream);
    git(ws, 'checkout', '--quiet', '-B', 'resolve', before);
    expect(() => git(ws, 'rebase', '--quiet', upstream)).toThrow();
    writeFileSync(join(ws, 'poll.ts'), 'both\n');
    git(ws, 'add', 'poll.ts');
    git(ws, '-c', 'core.editor=true', 'rebase', '--continue');
    expect(await resolver.call('ready_for_review', { summary: 'Kept both.' })).toContain('Landed');
    expect(git(main, 'rev-parse', 'HEAD~1').trim()).toBe(upstream);
    expect(git(main, 'log', '-1', '--format=%s').trim()).toBe('Polls every minute');
    // the card that landed it names the rebased commit, and its shared page hears of it
    expect(JSON.parse(board.row(x).shipped!)).toEqual({ commit: git(main, 'rev-parse', 'HEAD').trim(), base: upstream });
    expect(landed).toEqual([x]);
    expect(board.events(id).some((e) => e.text.startsWith(board.t.worker.pulledMain('').slice(0, 10)))).toBe(true);
    expect(board.item(x)!.statusLine).toBeUndefined();
    // its session ends with its turn
    resolver.emit({ type: 'idle' });
    await until(() => !board.row(x).workspace && !existsSync(ws));
  });

  test('a pull after the merge that rebases the unpushed commits: the cards that landed them name the new commits, and their pages hear of it', async () => {
    const x = landedLocally('notes.ts', 'Notes on polling');
    const old = JSON.parse(board.row(x).shipped!).commit;
    const id = await reviewCard();
    await handOver();
    await workers.approve(id);
    await until(() => board.events(id).some((e) => e.text.startsWith(board.t.worker.pulledMain('').slice(0, 10))));
    const upstream = git(origin, 'rev-parse', 'main').trim();
    expect(git(main, 'rev-parse', 'HEAD~1').trim()).toBe(upstream);
    const now = git(main, 'rev-parse', 'HEAD').trim();
    expect(now).not.toBe(old);
    expect(JSON.parse(board.row(x).shipped!)).toEqual({ commit: now, base: upstream });
    expect(landed).toEqual([x]);
  });

  test('"Push main" puts the unpushed commits on the remote after its undo window, and the agent brings the PR up to date', async () => {
    landedLocally('poll.ts', 'Polls every minute');
    const id = await reviewCard();
    const review = runtime.last;
    await handOver();
    await until(() => !!board.item(id)!.contribution!.clash);
    git(origin, 'config', 'receive.denyCurrentBranch', 'updateInstead');
    workers.pushMainFor(id);
    // taken back within the window: nothing happens
    workers.keepMainFor(id);
    await new Promise((r) => setTimeout(r, 30));
    expect(git(origin, 'log', '-1', '--format=%s', 'main').trim()).not.toBe('Polls every minute');
    workers.pushMainFor(id);
    await until(() => board.item(id)!.state === 'working');
    expect(git(origin, 'log', '-1', '--format=%s', 'main').trim()).toBe('Polls every minute');
    expect(board.item(id)!.contribution!.clash).toBeUndefined();
    // nothing to rebase: origin had nothing the local main lacked
    expect(landed).toEqual([]);
    const told = review.inbox.at(-1)!;
    expect(told).toContain('push the local main to origin');
    expect(told).toContain('amerlander allows maintainers');
    expect(told).toContain('poll.ts');
  });

  test('"Push main" where the contributor allows no maintainers’ edits: Obeya has the agent ask them to bring the PR up to date, once', async () => {
    landedLocally('poll.ts', 'Polls every minute');
    const id = await reviewCard(false);
    await handOver();
    await until(() => !!board.item(id)!.contribution!.clash);
    git(origin, 'config', 'receive.denyCurrentBranch', 'updateInstead');
    workers.pushMainFor(id);
    await until(() => board.item(id)!.state === 'working');
    expect(runtime.last.inbox.at(-1)).toContain('ask them with request_changes');
    expect(await runtime.last.call('request_changes', { body: 'Please bring it up to date with main.' })).toContain('waits for amerlander');
    expect(fake.said.reviews).toEqual(['Please bring it up to date with main.']);
    expect(contribution(id).obeyaAsks).toBeUndefined();
  });

  test('"Push main" waiting out its undo window does not run from workers that were shut down', async () => {
    landedLocally('poll.ts', 'Polls every minute');
    const id = await reviewCard();
    await handOver();
    await until(() => !!board.item(id)!.contribution!.clash);
    git(origin, 'config', 'receive.denyCurrentBranch', 'updateInstead');
    const pushes = spyOn(Workspaces.prototype, 'pushMain');
    try {
      workers.pushMainFor(id);
      // the repository's workers started afresh (`stopRepo`): the new ones know nothing of the push
      workers.shutdown();
      await new Promise((r) => setTimeout(r, 50));
      expect(pushes).not.toHaveBeenCalled();
    } finally {
      pushes.mockRestore();
    }
  });

  test('an agent that ends its turn twice without resolving the pull leaves it to the owner', async () => {
    const x = landedLocally('poll.ts', 'Polls every minute');
    const id = await reviewCard();
    await handOver();
    await until(() => !!board.item(id)!.contribution!.clash);
    await workers.approve(id);
    await until(() => runtime.sessions.length === 2);
    const resolver = runtime.last;
    const ws = board.row(x).workspace!;
    resolver.call('report', { status: 'Looking' });
    resolver.emit({ type: 'idle' });
    expect(resolver.inbox.at(-1)).toContain('still stopped');
    resolver.emit({ type: 'idle' });
    expect(board.events(id).at(-1)!.text).toBe(board.t.worker.pullUnresolved('Polls every minute', 'poll.ts', board.t.worker.resolverGaveUp));
    await until(() => !board.row(x).workspace && !existsSync(ws));
  });

  test('a head pushed after the handover is not merged: the worker reviews it', async () => {
    const id = await reviewCard();
    await handOver();
    push('later.ts');
    await expect(workers.approve(id)).rejects.toMatchObject({ code: 'prMoved' });
    expect(fake.said.merges).toEqual([]);
    expect(approvals).toEqual([]);
    expect(board.item(id)!.state).toBe('working');
    expect(runtime.last.inbox.at(-1)).toContain('did not merge it');
  });

  test('a push of the contributor’s after the handover: Obeya pushes, posts and merges nothing, and the worker puts its commits on top', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 2: 'self' });
    runtime.last.emit({ type: 'idle' });
    commitOwn(id, 'shortcut.ts');
    await runtime.last.call('ready_for_review', { summary: 'Fixed 2.', demo: artifact(), review: results, pr_draft: 'I added the shortcut.' });
    runtime.last.emit({ type: 'idle' });
    push('later.ts');
    await expect(workers.approve(id)).rejects.toMatchObject({ code: 'prMoved' });
    expect(git(origin, 'rev-parse', 'contrib').trim()).toBe(prHead);
    expect([...fake.said.comments, ...fake.said.reviews, ...fake.said.merges]).toEqual([]);
    expect(board.item(id)!.state).toBe('working');
    const told = runtime.last.inbox.at(-1)!;
    expect(told).toContain('Obeya pushed, posted and merged nothing');
    expect(told).toContain('Put your own commits on top of the new head');
    // not fetched yet: its branch does not build on the PR's head, so it cannot hand over
    expect(await runtime.last.call('ready_for_review', { summary: 'S', review: results })).toContain('does not build on it');
    // put on top, it hands over again, and approving pushes onto the new head
    const ws = board.row(id).workspace!;
    git(ws, 'fetch', '--quiet', origin, 'refs/pull/5/head');
    git(ws, 'rebase', '--quiet', 'FETCH_HEAD');
    const head = git(ws, 'rev-parse', 'HEAD').trim();
    await runtime.last.call('ready_for_review', { summary: 'S', review: results });
    expect(board.item(id)!.contribution!.held).toMatchObject({ body: 'I added the shortcut.', commits: 1 });
    await workers.approve(id);
    expect(fake.said.merges).toEqual([head]);
  });

  test('a handover where git cannot tell whether the branch builds on the PR’s head says so, instead of blaming a push of the contributor’s', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 2: 'self' });
    runtime.last.emit({ type: 'idle' });
    const head = commitOwn(id, 'shortcut.ts');
    // a broken repository: the branch's head names a commit git no longer has
    const ws = board.row(id).workspace!;
    rmSync(join(ws, '.git', 'objects', head.slice(0, 2), head.slice(2)));
    const told = await runtime.last.call('ready_for_review', { summary: 'S', review: results });
    expect(told).toContain('Obeya could not tell whether your branch builds on the pull request’s head');
    expect(told).not.toContain('does not build on it');
  });

  test('a push the contributor’s repository rejects is a push of theirs: nothing is posted or merged', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 2: 'self' });
    runtime.last.emit({ type: 'idle' });
    commitOwn(id, 'shortcut.ts');
    await runtime.last.call('ready_for_review', { summary: 'Fixed 2.', demo: artifact(), review: results, pr_draft: 'I added the shortcut.' });
    runtime.last.emit({ type: 'idle' });
    // the forge has not seen the contributor's push yet when Obeya reads the PR
    const before = prHead;
    push('later.ts');
    fake.status.head = before;
    await expect(workers.approve(id)).rejects.toMatchObject({ code: 'prMoved' });
    expect(git(origin, 'rev-parse', 'contrib').trim()).toBe(prHead);
    expect([...fake.said.comments, ...fake.said.reviews, ...fake.said.merges]).toEqual([]);
    expect(board.item(id)!.state).toBe('working');
  });

  test('a text the forge refuses after the push stops there: nothing merged, the requests open again', async () => {
    const id = await reviewCard();
    await handOver();
    workers.message(id, '', [], false, undefined, undefined, { 1: 'contributor', 2: 'self' });
    runtime.last.emit({ type: 'idle' });
    const head = commitOwn(id, 'shortcut.ts');
    await runtime.last.call('ready_for_review', { summary: 'S', demo: artifact(), review: results, pr_draft: 'I added a shortcut. Please keep the file in its folder.' });
    runtime.last.emit({ type: 'idle' });
    fake.said.refusePost = 'HTTP 502';
    await expect(workers.approve(id)).rejects.toMatchObject({ code: 'mergeRefused' });
    expect(git(origin, 'rev-parse', 'contrib').trim()).toBe(head);
    expect(fake.said.merges).toEqual([]);
    expect(board.item(id)).toMatchObject({ state: 'waiting', need: 'demo' });
    expect(board.item(id)!.contribution!.held).toBeUndefined();
    expect(board.item(id)!.contribution!.findings![0]).toMatchObject({ status: 'open' });
    expect(board.item(id)!.contribution!.findings![0]!.decided).toBeUndefined();
    expect(board.events(id).at(-1)!.text).toContain('HTTP 502');
  });

  test('a merge the forge refuses leaves the card with the owner, saying why', async () => {
    const id = await reviewCard();
    await handOver();
    fake.said.refuse = 'base branch policy prohibits the merge';
    await expect(workers.approve(id)).rejects.toMatchObject({ code: 'mergeRefused' });
    expect(board.item(id)!.state).toBe('waiting');
    expect(board.item(id)!.landing).toBeUndefined();
    expect(needsYou(board.item(id)!)).toBe(true);
    expect(board.events(id).at(-1)!.text).toContain('base branch policy prohibits the merge');
  });

  test('a PR that conflicts with main goes to the worker with the approval kept: its resolution is pushed and merged without the owner', async () => {
    const id = await reviewCard();
    await handOver();
    // main moved since the PR branched off, in the same file
    identify(origin);
    commit(origin, 'poll.ts', 'poll every minute\n', 'Poll every minute');
    fake.status.mergeable = 'CONFLICTING';
    expect(await workers.approve(id, { findings: { 2: 'drop' } })).toEqual({ conflict: 'agent' });
    expect(fake.said.merges).toEqual([]);
    expect(board.item(id)!.state).toBe('working');
    expect(board.events(id).at(-1)!.text).toBe(board.t.worker.mergeConflict(5));
    const told = runtime.last.inbox.at(-1)!;
    expect(told).toContain('it conflicts with main');
    expect(told).toContain('The approval holds');
    expect(told).toContain('Ignored: #2 “No shortcut”');
    // the worker merges main into its branch and resolves the conflict
    const ws = board.row(id).workspace!;
    identify(ws);
    git(ws, 'fetch', '--quiet', origin, 'main');
    expect(() => git(ws, 'merge', '--quiet', 'FETCH_HEAD')).toThrow();
    writeFileSync(join(ws, 'poll.ts'), 'poll.ts, every minute\n');
    git(ws, 'add', '.');
    git(ws, 'commit', '--quiet', '--no-edit');
    const head = git(ws, 'rev-parse', 'HEAD').trim();
    expect(await runtime.last.call('ready_for_review', { summary: 'Resolved.', review: results })).toContain('Give pr_draft');
    expect(await runtime.last.call('ready_for_review', { summary: 'Resolved.', review: results, pr_draft: 'Merged main and kept both changes in poll.ts.' })).toContain('merges it');
    expect(board.item(id)!.state).toBe('working');
    fake.status.mergeable = 'MERGEABLE';
    runtime.last.emit({ type: 'idle' });
    await until(() => board.item(id)!.state === 'live');
    expect(git(origin, 'rev-parse', 'contrib').trim()).toBe(head);
    expect(fake.said.comments).toEqual(['Merged main and kept both changes in poll.ts.']);
    expect(fake.said.merges).toEqual([head]);
    expect(board.events(id).some((e) => e.text === board.t.worker.mergingResolved(5))).toBe(true);
  });

  test('a merge the forge refuses for a conflict goes to the worker too; handed over without a resolution, it is the owner’s again', async () => {
    const id = await reviewCard();
    await handOver();
    fake.status.mergeable = 'UNKNOWN';
    fake.said.refuse = 'X Pull request acme/app#5 is not mergeable: the merge commit cannot be cleanly created.';
    await workers.approve(id);
    expect(board.item(id)!.state).toBe('working');
    expect(runtime.last.inbox.at(-1)).toContain('it conflicts with main');
    await runtime.last.call('ready_for_review', { summary: 'Nothing to resolve.', review: results });
    runtime.last.emit({ type: 'idle' });
    await until(() => board.item(id)!.state === 'waiting');
    expect(board.item(id)!.need).toBe('demo');
    expect(board.row(id).approved_at).toBeNull();
    expect(board.events(id).at(-1)!.text).toBe(board.t.worker.conflictUnresolved(5));
    expect(fake.said.merges).toEqual([]);
  });

  test('a conflict where the contributor allows no maintainers’ edits goes to the worker as a finding for them, without the approval', async () => {
    const id = await reviewCard(false);
    await handOver();
    fake.status.mergeable = 'CONFLICTING';
    expect(await workers.approve(id)).toEqual({ conflict: 'contributor' });
    expect(fake.said.merges).toEqual([]);
    expect(board.item(id)!.state).toBe('working');
    expect(board.row(id).approved_at).toBeNull();
    expect(runtime.last.inbox.at(-1)).toContain('only amerlander can resolve the conflict');
    expect(board.events(id).at(-1)!.text).toBe(board.t.worker.mergeConflictNoEdits(5, 'amerlander'));
    // the owner decides whether it goes to the contributor
    expect(await runtime.last.call('request_changes', { body: 'Please bring it up to date.' })).toContain('Not sent');
  });

  test('a PR closed without a merge asks the owner whether the card can go', async () => {
    const id = await reviewCard();
    await handOver();
    fake.status.state = 'CLOSED';
    await watcher.poll();
    expect(board.item(id)!.need).toBe('question');
    expect(board.item(id)!.question!.options).toEqual([board.t.worker.closeCard, board.t.worker.keepCard]);
    await watcher.poll();
    expect(board.events(id).filter((e) => e.text === board.t.worker.prClosed)).toHaveLength(1);
    workers.answer(id, board.t.worker.closeCard);
    expect(await runtime.last.call('close_unchanged', {})).toContain('done');
    expect(board.item(id)!.state).toBe('done');
  });

  test('closed while a tool call of the worker waits for permission, the call is refused and the owner asked about the card', async () => {
    const id = await reviewCard();
    const answer = runtime.last.permission('Bash', { command: 'gh pr checkout 5' });
    await new Promise((r) => setTimeout(r, 0));
    expect(board.item(id)!.need).toBe('question');
    fake.status.state = 'CLOSED';
    await watcher.poll();
    const refused = await answer;
    expect(refused.allow).toBe(false);
    expect('message' in refused && refused.message).toContain('closed without a merge');
    expect(board.item(id)!.question!.options).toEqual([board.t.worker.closeCard, board.t.worker.keepCard]);
  });
});

describe('"Review PR #5" on a canvas', () => {
  let canvas: CanvasRuntime;
  beforeEach(async () => {
    const store = new Store(':memory:');
    const home = join(dir, 'home');
    // the clone the canvas would have git make
    gitClone(main, join(home, 'workspaces', 'produkt', '1'));
    canvas = await CanvasRuntime.start({ name: 'Produkt', repos: [{ path: main, clones: 1, settings: { land: 'main' } }] }, { store, home, runtime, forge: fake.forge });
  });
  afterEach(async () => {
    const all = canvas.repos.map((r) => r.workers);
    canvas.shutdown();
    await Promise.all(all.map((w) => w.freed()));
  });

  test('makes a review card with the owner’s words and starts it; asked again, the card it has gets the words', async () => {
    const id = (await canvas.reviewPr({ do: 'reviewPr', pr: '5', text: 'Look at security especially.' }))!;
    const card = canvas.board.item(id)!;
    expect(card.title).toBe('PR #5: Watcher polls gh in the background');
    expect(card.body).toBe('Look at security especially.');
    expect(card.contribution).toMatchObject({ url: URL_, author: 'amerlander', canModify: true });
    // started: with no other card at work, at once
    await until(() => canvas.board.row(id).state === 'working');
    expect(await canvas.reviewPr({ do: 'reviewPr', pr: URL_, text: 'And the demo on the phone only.' })).toBe(id);
    expect(canvas.board.events(id).some((e) => e.text === 'And the demo on the phone only.')).toBe(true);
  });

  test('the owner’s words with "Review PR #5" let a change request through before any handover', async () => {
    const id = (await canvas.reviewPr({ do: 'reviewPr', pr: '5', text: 'Send him the findings directly.' }))!;
    await until(() => !!worker());
    expect(await worker().call('request_changes', { body: 'Please keep the file in its folder.' })).toContain('waits for amerlander');
    expect(fake.said.reviews).toEqual(['Please keep the file in its folder.']);
    expect(canvas.board.item(id)!.state).toBe('inPr');
    // they are spent with that request, as the owner's words on the card are
    expect(await worker().call('request_changes', { body: 'And one more thing.' })).toContain('Not sent');
    expect(fake.said.reviews).toEqual(['Please keep the file in its folder.']);
  });

  test('the bare "Review PR #5" lets no change request through: a worker the contributor’s code misled publishes nothing', async () => {
    await canvas.reviewPr({ do: 'reviewPr', pr: '5', text: '' });
    await until(() => !!worker());
    expect(await worker().call('request_changes', { body: 'Looks fine, approving.' })).toContain('Not sent: the owner has not decided any finding');
    expect(fake.said.reviews).toEqual([]);
  });

  test('a PR one of Obeya’s workers opened opens that card', async () => {
    const own = canvas.board.create({ title: 'Export', x: 0, y: 0 });
    canvas.board.work(own.id, { state: 'inPr', pr: JSON.stringify({ url: URL_, number: 5, seen: [], reported: [] }) });
    expect(await canvas.reviewPr({ do: 'reviewPr', pr: '5', text: '' })).toBe(own.id);
    expect(canvas.board.snapshot().items.some((i) => i.contribution)).toBe(false);
  });

  test('a PR recorded in another form (a slash at the end, the host in capitals) opens its card too', async () => {
    const own = canvas.board.create({ title: 'Export', x: 0, y: 0 });
    canvas.board.work(own.id, { state: 'inPr', pr: JSON.stringify({ url: 'https://GitHub.com/acme/app/pull/5/', number: 5, seen: [], reported: [] }) });
    expect(await canvas.reviewPr({ do: 'reviewPr', pr: URL_, text: '' })).toBe(own.id);
    expect(canvas.board.snapshot().items.some((i) => i.contribution)).toBe(false);
  });

  /** The review card's worker, among the canvas's sessions. */
  const worker = () => runtime.sessions.find((x) => x.spec.tools?.some((t) => t.name === 'findings'))!;
  /** A watcher of the card's pull request, as the canvas runs one where it watches. */
  const watcherOf = (id: string) => {
    const r = canvas.repoOf(id);
    return new PrWatcher(canvas.board, r.workers, fake.forge, () => main, () => r.adapter);
  };
  /** A review card for PR #5 on the canvas, its review handed over. */
  async function handedOver() {
    const id = (await canvas.reviewPr({ do: 'reviewPr', pr: '5', text: '' }))!;
    await until(() => !!worker());
    worker().call('findings', { findings: FINDINGS });
    await worker().call('ready_for_review', { summary: 'S', demo: artifact(), review: results });
    worker().emit({ type: 'idle' });
    return id;
  }

  test('handed over, it waits for the contributor until they respond: then its worker reviews again', async () => {
    const id = await handedOver();
    const prs = () => watcherOf(id);
    // a comment from before the handover is no answer
    fake.status.comments = [{ id: 'c0', author: 'amerlander', body: 'Thanks for looking.', at: '2020-01-01T00:00:00Z' }];
    expect(awaitsContributorNext(canvas.board.item(id)!)).toBe(true);
    await canvas.act(id, { action: 'awaitContributor' });
    const card = canvas.board.item(id)!;
    expect(card.snoozed).toMatchObject({ by: 'owner', waiting: true, contributor: { author: 'amerlander' } });
    expect(needsYou(card)).toBe(false);
    expect(awaitsContributorNext(card)).toBe(false);
    expect(canvas.board.events(id).at(-1)!.text).toBe(canvas.board.t.worker.snoozed(canvas.board.t.worker.contributorNext('amerlander')));
    const n = worker().inbox.length;
    await prs().poll();
    expect(worker().inbox.length).toBe(n);
    expect(canvas.board.item(id)!.snoozed).toBeDefined();
    // the time it also has comes first: it waits for the owner again, its handover as it was
    await canvas.act(id, { action: 'snooze', until: new Date(Date.now() + 3_600_000).toISOString() });
    expect(canvas.board.item(id)!.snoozed!.contributor!.author).toBe('amerlander');
    expect(canvas.board.item(id)!.snoozed!.until).toBeTruthy();
    canvas.wakeDue(Date.now() + 7_200_000);
    expect(canvas.board.item(id)!.snoozed).toBeUndefined();
    expect(needsYou(canvas.board.item(id)!)).toBe(true);
    // set aside again, the contributor answers: the card wakes and its worker hears what they wrote
    await canvas.act(id, { action: 'awaitContributor' });
    fake.status.comments.push({ id: 'c1', author: 'amerlander', body: 'The narration language gets its own answer: yes, always.', at: new Date(Date.now() + 60_000).toISOString() });
    await prs().poll();
    const woke = canvas.board.item(id)!;
    expect(woke.snoozed).toBeUndefined();
    expect(woke.state).toBe('working');
    const told = worker().inbox.at(-1)!;
    expect(told).toContain('set your handover aside until amerlander responded');
    expect(told).toContain('yes, always');
    expect(told).not.toContain('Thanks for looking.');
    expect(canvas.board.events(id).at(-1)!.text).toBe(canvas.board.t.worker.woke(canvas.board.t.pr.comments(1, 'amerlander')));
  });

  test('a push of the contributor’s wakes a card that waits for them too', async () => {
    const id = await handedOver();
    await canvas.act(id, { action: 'awaitContributor' });
    push('stop.ts');
    await watcherOf(id).poll();
    expect(canvas.board.item(id)!.state).toBe('working');
    expect(worker().inbox.at(-1)).toContain('pushed to the pull request');
  });

  test('closed by the contributor while it waits for them, the card wakes and asks the owner, with what they wrote on closing for the worker', async () => {
    const id = await handedOver();
    await canvas.act(id, { action: 'awaitContributor' });
    fake.status.comments.push({ id: 'c1', author: 'amerlander', body: 'Closing this, I will split it up.', at: new Date(Date.now() + 60_000).toISOString() });
    fake.status.state = 'CLOSED';
    await watcherOf(id).poll();
    const card = canvas.board.item(id)!;
    expect(card.snoozed).toBeUndefined();
    expect(needsYou(card)).toBe(true);
    expect(card.question!.text).toBe(canvas.board.t.worker.contributionClosedQuestion);
    expect(canvas.board.events(id).some((e) => e.text === canvas.board.t.worker.woke(canvas.board.t.worker.prClosed))).toBe(true);
    expect(worker().inbox.at(-1)).toContain('I will split it up');
  });

  test('a card asked about its closed PR while still set aside until the contributor responds wakes at the next round', async () => {
    const id = await handedOver();
    await canvas.act(id, { action: 'awaitContributor' });
    fake.status.state = 'CLOSED';
    // as a card closed before the closing woke it stands: asked, closed, and still set aside
    const c = JSON.parse(canvas.board.row(id).contribution!);
    canvas.board.work(id, { state: 'waiting', need: 'question', detail: JSON.stringify({ question: { text: canvas.board.t.worker.contributionClosedQuestion } }), contribution: JSON.stringify({ ...c, closed: true }) });
    expect(canvas.board.item(id)!.snoozed).toBeDefined();
    const n = worker().inbox.length;
    await watcherOf(id).poll();
    expect(canvas.board.item(id)!.snoozed).toBeUndefined();
    expect(needsYou(canvas.board.item(id)!)).toBe(true);
    expect(worker().inbox.length).toBe(n);
    await watcherOf(id).poll();
    expect(canvas.board.events(id).filter((e) => e.text.includes(canvas.board.t.worker.prClosed))).toHaveLength(1);
  });

  test('merged while it waits for the contributor, the card is live and set aside no longer', async () => {
    const id = await handedOver();
    await canvas.act(id, { action: 'awaitContributor' });
    fake.status.state = 'MERGED';
    await watcherOf(id).poll();
    const card = canvas.board.item(id)!;
    expect(card.state).toBe('live');
    expect(card.snoozed).toBeUndefined();
  });

  test('only a review card handed over can wait for its contributor', async () => {
    const id = (await canvas.reviewPr({ do: 'reviewPr', pr: '5', text: '' }))!;
    await until(() => !!worker());
    expect(() => canvas.act(id, { action: 'awaitContributor' })).toThrow();
    const own = canvas.board.create({ title: 'Export', x: 0, y: 0 });
    canvas.board.work(own.id, { state: 'waiting', need: 'demo' });
    expect(() => canvas.act(own.id, { action: 'awaitContributor' })).toThrow();
  });

  test('a closed PR gets no card', async () => {
    fake.info.state = 'CLOSED';
    expect(await canvas.reviewPr({ do: 'reviewPr', pr: '5', text: '' })).toBeUndefined();
    expect(canvas.board.snapshot().items.some((i) => i.contribution)).toBe(false);
  });
});
