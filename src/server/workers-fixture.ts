// What the tests of the workers share (workers.test.ts and workers-*.test.ts, split so that
// `bun test --parallel` runs them side by side): a checkout with a clone, a board and the workers
// on it, set up afresh for each test. Tests read the bindings below; they replace one with its setter
// or, the workers, with `rebuild`.

import { afterEach, beforeEach } from 'bun:test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generic } from '../adapters/generic';
import type { RepoAdapter } from '../adapters/types';
import type { PlanDoc } from '../core/plan-doc';
import type { Board } from './board';
import { Store } from './db';
import { ReadTree } from './read-tree';
import { FakeRuntime, FakeWorkspaces, gitClone, gitRepo, handedOverOn, identify, primedClones, removeDir, stateOn, testBoard, ws } from './testing';
import { type WorkerOptions, Workers } from './workers';
import { type CardWorkspaces, Workspaces } from './workspaces';

export const doc: PlanDoc = { file: 'docs/plan/a.md', title: 'A', goal: 'Goal', workstreams: [ws('W1')], markdown: '' };

/** The repository's settings unless a test sets up with others: work lands on main from clones, with setup, checks and an app. */
export const defaultAdapter: RepoAdapter = {
  ...generic,
  land: 'main',
  workspaces: 'clones',
  setup: 'bun install',
  checks: ['bun test'],
  app: { run: 'Start it with `bun run stack`; after an API change, `bun run api:restart`. The URL is in `.stack.env` under WEB_URL.' },
};

export let dir: string;
export let main: string;
export let board: Board;
export let docs: PlanDoc[];
export let runtime: FakeRuntime;
export let workers: Workers;
/** The cards' workspaces, where the tests run on git (`eachTest`). */
export let spaces: Workspaces;
/** The cards' workspaces, where the tests run without git (`eachStateTest`). */
export let fake: FakeWorkspaces;
export let store: Store;
/** With `eachTest(adapter, true)`: the bare repository the clones come from and push to. */
export let origin: string;
/** The cards `onMerged` was called for. */
export let merged: string[];
/** What the workers were set up with: `rebuild` builds them again from it. */
let base: WorkerOptions;

/** The language of Obeya's interface in these tests. */
export let language: 'de' | 'en';
/** The owner's conversation language in these tests; the interface's where none is set. */
export let conversation: 'de' | 'en' | undefined;

/** Every `Workers` a test made here, the ones it replaced too: each is shut down after the test (`eachTest`). */
const made = new Set<Workers>();
export const setWorkers = (w: Workers) => void made.add((workers = w));
/** Workers a test makes beside the ones it works through (another canvas's, an Obeya started anew): shut down with them after the test. */
export const tracked = (w: Workers) => (made.add(w), w);
export const setDocs = (d: PlanDoc[]) => void (docs = d);
export const setLanguage = (l: 'de' | 'en') => void (language = l);
export const setConversation = (l: 'de' | 'en') => void (conversation = l);

/** `withOrigin`: clones come from a bare `origin`, as from a remote, instead of from the checkout. */
async function setup(adapter: RepoAdapter, withOrigin: boolean) {
  begin();
  gitRepo(main);
  origin = join(dir, 'origin.git');
  if (withOrigin) gitClone(main, origin, { bare: true });
  // the checkout is the read tree: work lands on its main
  const read = new ReadTree({ repoPath: main, dir: null, remote: false, onChange: () => {} });
  makeBoard((_repo, commit) => read.holds(commit, () => board.docsChanged()));
  const clones = adapter.workspaces === 'clones';
  const workspaces = clones
    ? await primedClones(store, main, dir, { source: withOrigin ? origin : main })
    : new Workspaces(store, 'c', { mode: adapter.workspaces, repoPath: main, dir: join(dir, 'ws') });
  spaces = workspaces;
  if (clones) for (const w of workspaces.list()) identify(w.path);
  makeWorkers(adapter, workspaces);
}

/** The setup without git: the checkout an empty directory, the workspaces `fake`. */
function setupState(adapter: RepoAdapter) {
  begin();
  mkdirSync(main);
  makeBoard((repo, commit) => fake.holds(repo, commit));
  fake = new FakeWorkspaces(store, { dir: join(dir, 'ws'), mode: adapter.workspaces });
  makeWorkers(adapter, fake);
}

function begin() {
  dir = mkdtempSync(join(tmpdir(), 'obeya-workers-'));
  main = join(dir, 'main');
  store = new Store(':memory:');
  docs = [doc];
  language = 'de';
  conversation = undefined;
}

function makeBoard(holds: (repo: string, commit: string) => boolean) {
  board = testBoard({ store, path: main, docs: () => docs, holds, language: () => language, conversation: () => conversation ?? language });
}

function makeWorkers(adapter: RepoAdapter, workspaces: CardWorkspaces) {
  runtime = new FakeRuntime();
  merged = [];
  base = {
    board,
    runtime,
    workspaces,
    adapter,
    onMerged: (cardId) => void merged.push(cardId),
    env: { OBEYA_URL: 'http://127.0.0.1:4417' },
    keptDemos: join(dir, 'kept'),
  };
  setWorkers(new Workers(base));
}

/** Workers built as the setup's, with `options` changed; shut down after the test with the others. */
export const newWorkers = (options: Partial<WorkerOptions> = {}) => tracked(new Workers({ ...base, ...options }));
/** Replaces `workers` with `newWorkers(options)`; those it replaces are shut down, as by a restart, and hear of nothing more. */
export const rebuild = (options: Partial<WorkerOptions> = {}) => {
  workers.shutdown();
  return (workers = newWorkers(options));
};

/**
 * Sets each test in the calling scope up afresh, with `adapter` and `withOrigin` (see `setup`), on real git repositories, and
 * removes it afterwards. A file calls it at its top, or in each describe where they differ; run one
 * after the other in one process, the files share this module, evaluated once.
 */
export function eachTest(adapter = defaultAdapter, withOrigin = false) {
  beforeEach(() => setup(adapter, withOrigin));
  afterEach(tearDown);
}

/**
 * As `eachTest`, without git (`FakeWorkspaces`, as `fake`): for tests of what becomes of a card,
 * not of what git does with its work, at a fraction of the time. A test commits through `fake.commit`.
 */
export function eachStateTest(adapter = defaultAdapter) {
  beforeEach(() => setupState(adapter));
  afterEach(tearDown);
}

/** No timer of a test's workers outlives the setup; git freeing a workspace in the background is done before its repository goes. */
async function tearDown() {
  const all = [...made];
  made.clear();
  for (const w of all) w.shutdown();
  await Promise.all(all.map((w) => w.freed()));
  await removeDir(dir);
}

export const manual = () => board.create({ title: 'Zählerstände exportieren', x: 0, y: 0 });

/** A card whose worker is at work on it. */
export const started = async () => {
  const card = manual();
  await workers.start(card.id);
  return card;
};

/** A card started and handed over on the setup's board, as `handedOverOn` has it. */
export const handedOver = (o: Parameters<typeof handedOverOn>[1] = {}) => handedOverOn({ board, workers, runtime, ...(base.workspaces === fake ? { fake } : {}) }, o);

export const state = (id: string) => stateOn(board, id);
