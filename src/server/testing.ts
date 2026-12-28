// Test doubles, and git repositories for tests.

import { cardEnv } from './card-mark';
import { dlopen, FFIType, ptr } from 'bun:ffi';
import { afterAll, afterEach, beforeAll, beforeEach, jest, type Mock, spyOn } from 'bun:test';
import { appendFileSync, copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Forge } from './forge';
import { type AgentEvent, type AgentRuntime, type AgentSession, type AgentSpec, type PermissionAnswer, stepNews } from './runtime';
import { MEASURES, PATIENCE } from './patience';
import type { Running } from './folder-processes';
import { runs } from './process-start';
import { windowsProcesses } from './windows-processes';
import { type CardWorkspaces, type Change, HERE, type Landed, type LandProblem, type Lease, type LeaseOptions, Workspaces } from './workspaces';
import { GIT, git, WorkspaceError } from './git';
import { BadRequest, Board } from './board';
import { wavBytes } from '../../plugin/skills/demo/lib/wav.ts';
import { cardTag } from '../core/card-number';
import { Store } from './db';
import { MANIFEST, type RunDeploy } from './site';
import { NOT_FOUND } from './site-pages';
import type { PlanDoc } from '../core/plan-doc';
import type { Item, ListenBackend, PoolHost } from '../core/types';
import type { Workers } from './workers';
import { KEY_HEADER, keyOf } from './owner';
import { Voicing } from './walkthrough';
import type { Language } from '../core/locale';
import type { Transcriber } from './voice';
import { answerTailscale } from './fixtures/fake-tailscale';
import type { TailscaleCli } from './tailscale';

/** The calls of a forge that only review cards, adopted branches, the proposals of its entries and taking back an approval make, for a fake forge of a test that has none. */
export const noContributions: Omit<Forge, 'status' | 'body' | 'setBody' | 'merge' | 'open' | 'visibility'> = {
  urlOf: async () => '',
  contribution: async () => ({}) as never,
  comment: async () => {},
  requestChanges: async () => {},
  close: async () => {},
  branchPr: async () => null,
  mayMerge: async () => null,
  entries: async () => ({ entries: [] }),
  entry: async () => null,
};

/** A forge for tests that never reach a pull request. */
export const noForge: Forge = { status: async () => ({}) as never, body: async () => '', setBody: async () => {}, merge: async () => {}, open: async () => '', ...noContributions };

/** A session whose tools and events the test drives. */
export class FakeSession implements AgentSession {
  inbox: string[] = [];
  /** The images sent with each message of `inbox`, by index. */
  images: string[][] = [];
  closed = false;
  done: Promise<void>;
  private finish!: () => void;
  constructor(
    readonly spec: AgentSpec,
    first?: string,
    images: string[] = [],
  ) {
    if (first !== undefined) this.send(first, images);
    this.done = new Promise((r) => (this.finish = r));
  }
  send(text: string, images: string[] = []) {
    this.inbox.push(text);
    this.images.push(images);
  }
  /** The models it was switched to, in order. */
  models: string[] = [];
  switchModel(model: string) {
    this.models.push(model);
  }
  close() {
    this.closed = true;
    this.abort.abort();
    this.finish();
  }
  private abort = new AbortController();
  /** A tool call that needs a person's permission: settles with the answer the session got. */
  permission(name: string, input: Record<string, unknown>, reason?: string): Promise<PermissionAnswer> {
    return this.spec.askOwner!({ name, input, ...(reason ? { reason } : {}) }, this.abort.signal);
  }
  call(name: string, args: Record<string, unknown>) {
    return this.spec.tools.find((t) => t.name === name)!.run(args);
  }
  /** A tool call of the agent that does `act` in its workspace, with the hooks that watch it before and after. */
  async use(name: string, input: Record<string, unknown>, act: () => unknown = () => {}) {
    const call = { id: `call-${++FakeSession.calls}`, name, input };
    await this.spec.watch?.before(call);
    await act();
    await this.spec.watch?.after(call);
  }
  private static calls = 0;
  /** A tool step of the agent: what the session hands it with the step's result. */
  toolStep(): string | undefined {
    return stepNews(this.spec);
  }
  emit(e: AgentEvent) {
    this.spec.onEvent(e);
  }
}

export class FakeRuntime implements AgentRuntime {
  sessions: FakeSession[] = [];
  start(spec: AgentSpec, first?: string, images?: string[]) {
    const s = new FakeSession(spec, first, images);
    this.sessions.push(s);
    return s;
  }
  get last() {
    return this.sessions.at(-1)!;
  }
  /** The sessions given tool `name`: the kind of agent that alone has it (`update_brief`, say). */
  withTool(name: string): FakeSession[] {
    return this.sessions.filter((s) => s.spec.tools.some((t) => t.name === name));
  }
}

/** How much longer a test may take on this machine: `patience.ts`. */
export { MEASURES, PATIENCE };

/**
 * Whether the tests run in a sandbox of the system's (Obeya's own, where a Gemini agent runs them:
 * the sandbox runtime sets `SANDBOX_RUNTIME`): a test of what only the machine outside one can do
 * (start a sandbox of its own, which does not nest; write outside the places it lets through; see
 * other processes' power assertions; start WebKit) cannot pass there, and is skipped.
 */
export const IN_SANDBOX = !!process.env.SANDBOX_RUNTIME;

const templates = new Map<string, string>();
let templateDir: string | undefined;
/** The repositories `gitRepo` and `gitClone` copied, each with the template it is a copy of. */
const copies = new Map<string, string>();
/** The clones of templates, themselves templates: by the template cloned and whether bare. */
const clones = new Map<string, string>();
/** Whether a test watches git's calls now (`syncGitCalls`). */
let gitWatched = false;

/** Lets git trust a copy of a repository: it keeps mtime and size, not inode and ctime. */
const trustCopies = (gitDir: string) => appendFileSync(join(gitDir, 'config'), '[core]\n\tcheckStat = minimal\n\ttrustctime = false\n');

/**
 * Makes `path` a git repository on `main` with `files` committed as "init", in which tests can
 * commit. Spawning git is what makes the tests slow, so each set of files is committed once into
 * a template, and the repository is a copy of it.
 */
export function gitRepo(path: string, files: Record<string, string> = { 'README.md': 'hello\n' }): string {
  const key = JSON.stringify(files);
  let template = templates.get(key);
  if (!template) {
    templateDir ??= mkdtempSync(join(tmpdir(), 'obeya-template-'));
    template = join(templateDir, String(templates.size));
    git(templateDir, 'init', '--quiet', '--template=', '-b', 'main', template);
    identify(template);
    trustCopies(join(template, '.git'));
    // git's automatic maintenance after a commit would run in the background and could add or
    // remove files (objects/maintenance.lock) while another test copies the template
    appendFileSync(join(template, '.git/config'), '[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n');
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(template, file)), { recursive: true });
      writeFileSync(join(template, file), text);
    }
    git(template, 'add', '.');
    git(template, 'commit', '--quiet', '-m', 'init');
    templates.set(key, template);
  }
  cpSync(template, path, { recursive: true, preserveTimestamps: true });
  copies.set(resolve(path), template);
  return path;
}

/** A folder without git at `path` with `files` (`RepoConfig.git` false), for canvases whose tests need no repository: starting one on a repository runs a dozen git processes. */
export function plainFolder(path: string, files: Record<string, string> = { 'README.md': 'hello\n' }): string {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    writeFileSync(join(path, file), text);
  }
  return path;
}

/**
 * `git clone` of `source` into `path` (`bare`: `--bare`), as tests set up the clones of a
 * repository. A git clone costs a second on Windows, where starting git and the processes it starts
 * for a clone is slow: where `source` is a copy `gitRepo` or `gitClone` made whose branches have not
 * moved since, the clone is a copy of a clone of its template, made once.
 */
export function gitClone(source: string, path: string, { bare = false } = {}): string {
  if (copyClone(source, path, bare)) return path;
  mkdirSync(dirname(path), { recursive: true });
  git(dirname(path), 'clone', '--quiet', ...(bare ? ['--bare'] : []), source, path);
  return path;
}

/** The clone of `source` as a copy at `path`, as `gitClone` makes it; false, with nothing made, where only git can clone it. */
function copyClone(source: string, path: string, bare: boolean): boolean {
  const template = copies.get(resolve(source));
  // refsOf reads the files backend's refs: a reftable repository's (init.defaultRefFormat) it cannot compare
  if (!template || existsSync(join(gitDir(source), 'reftable')) || refsOf(source) !== refsOf(template)) return false;
  const key = `${template}\n${bare}`;
  let clone = clones.get(key);
  if (!clone) {
    clone = join(templateDir!, `clone-${clones.size}${bare ? '.git' : ''}`);
    // with git's template, as `git clone` makes it: tests put hooks into hooks/. Its examples of hooks
    // go: they are most of the files each copy would have to copy
    git(templateDir!, 'clone', '--quiet', ...(bare ? ['--bare'] : []), template, clone);
    const hooks = join(gitDir(clone), 'hooks');
    for (const name of existsSync(hooks) ? readdirSync(hooks) : []) if (name.endsWith('.sample')) rmSync(join(hooks, name));
    trustCopies(gitDir(clone));
    clones.set(key, clone);
  }
  cpSync(clone, path, { recursive: true, preserveTimestamps: true });
  // the clone's origin is `source`: its url line, however git wrote it (quoted where the path has a
  // # or ;), becomes a quoted one. A copy whose origin stayed the template would push into it
  const config = join(gitDir(path), 'config');
  const text = readFileSync(config, 'utf8');
  const url = /(\[remote "origin"\]\n(?:\t.*\n)*?)\turl = .*\n/;
  if (!url.test(text)) throw new Error(`gitClone: no origin url in ${config}`);
  writeFileSync(config, text.replace(url, (_, section: string) => `${section}\turl = ${quoted(source)}\n`));
  copies.set(resolve(path), clone);
  return true;
}

/**
 * In the tests of the scope this is called in, the clones a canvas makes for its workers
 * (`Workspaces.ensureClones`) are there at once, copied as `gitClone` copies them, instead of
 * cloned by git in the background. Git still makes those whose source is no untouched copy (its
 * branches moved, its origin gone) or whose place is taken (a link to nowhere), and all of them
 * while a test watches git's calls (`syncGitCalls`).
 */
export function primeCanvasClones() {
  let primed: Mock<Workspaces['ensureClones']> | undefined;
  beforeAll(() => {
    const ensure = Workspaces.prototype.ensureClones;
    primed = spyOn(Workspaces.prototype, 'ensureClones').mockImplementation(function (this: Workspaces, source, n, wanted) {
      if (!gitWatched) for (const path of this.clonePaths(n)) if (!lstatSync(path, { throwIfNoEntry: false })) copyClone(source, path, false);
      return ensure.call(this, source, n, wanted);
    });
  });
  afterAll(() => primed?.mockRestore());
}

/** Whether the test left a program running (`leftBehind`). */
let programLeft = false;

/**
 * In the tests of the scope this is called in, a workspace given back or removed is searched for
 * programs still running from it (`Workspaces`' `endIn`) only where the test left one
 * (`leftBehind`): the search lists every process of the machine, a third of a second each time on an
 * idle Mac. The workspace's stop command runs all the same.
 */
export function searchOnlyForPrograms() {
  let searched: Mock<(path: string, card?: string) => Promise<void>> | undefined;
  beforeAll(() => {
    const spaces = Workspaces.prototype as unknown as { endIn: (path: string, card?: string) => Promise<void> };
    const search = spaces.endIn;
    searched = spyOn(spaces, 'endIn').mockImplementation(function (this: Workspaces, path, card) {
      return programLeft ? search.call(this, path, card) : Promise.resolve();
    });
  });
  afterEach(() => void (programLeft = false));
  afterAll(() => searched?.mockRestore());
}

/** A value as git's configuration holds it between quotes. */
const quoted = (value: string) => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`;

/**
 * Several repositories that belong together, as each test of a suite starts with them (a remote
 * with its branches, the checkout, the workspaces' clones): `build` makes them in the folder it is
 * given, once per suite, and returns what the tests need to know of them (a commit, say). The
 * function this returns copies them into a test's folder, without a git process, and gives back
 * what `build` returned; a remote that is one of them is the copy beside it. They hold no linked
 * worktrees, which name their repository by its path.
 */
export function gitTemplate<T>(build: (dir: string) => T): (dir: string) => T {
  let made: { at: string; repos: string[]; value: T } | undefined;
  const make = () => {
    templateDir ??= mkdtempSync(join(tmpdir(), 'obeya-template-'));
    const at = mkdtempSync(join(templateDir, 'repos-'));
    const value = build(at);
    const repos = reposIn(at);
    for (const repo of repos) {
      const dir = gitDir(repo);
      // one git itself cloned, its source's branches having moved
      if (!readFileSync(join(dir, 'config'), 'utf8').includes('checkStat')) trustCopies(dir);
      // git's sample hooks, which never run, are half the files of a clone
      if (existsSync(join(dir, 'hooks'))) for (const f of readdirSync(join(dir, 'hooks'))) if (f.endsWith('.sample')) rmSync(join(dir, 'hooks', f));
    }
    return { at, repos: repos.map((r) => relative(at, r)), value };
  };
  return (dir) => {
    const { at, repos, value } = (made ??= make());
    cpSync(at, dir, { recursive: true, preserveTimestamps: true });
    for (const repo of repos) {
      const config = join(gitDir(join(dir, repo)), 'config');
      const text = readFileSync(config, 'utf8').replace(/^\turl = (.*)$/gm, (line, url: string) => {
        const there = relative(at, url.replace(/^"(.*)"$/, '$1').replace(/\\(.)/g, '$1'));
        return there.startsWith('..') || isAbsolute(there) ? line : `\turl = ${quoted(join(dir, there))}`;
      });
      // a copy that still named the template would fetch from it and push into it
      if (text.includes(basename(at))) throw new Error(`gitTemplate: ${config} names the template`);
      writeFileSync(config, text);
      copies.set(resolve(dir, repo), join(at, repo));
    }
    return value;
  };
}

/** The repositories in `dir`, whatever depth. */
function reposIn(dir: string): string[] {
  if (existsSync(join(gitDir(dir), 'HEAD'))) return [dir];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? reposIn(join(dir, e.name)) : []));
}

/**
 * Git's global configuration for each test of the scope this is called in: a file of its own that
 * holds `text`, in place of the machine's (which may set a name, a way of pulling, signing), and
 * the machine's again after the test. What it returns writes the file anew, for one test.
 */
export function ownGlobalGitConfig(text = '') {
  let before: string | undefined;
  let file = '';
  beforeEach(() => {
    before = process.env.GIT_CONFIG_GLOBAL;
    file = join(mkdtempSync(join(tmpdir(), 'obeya-gitconfig-')), 'gitconfig');
    writeFileSync(file, text);
    process.env.GIT_CONFIG_GLOBAL = file;
  });
  afterEach(async () => {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
    // a git call the test left running may still read it
    await removeDir(dirname(file));
  });
  return (again: string) => writeFileSync(file, again);
}

/**
 * Writes `file` in `repo` (making its directory), commits everything there as `message` and
 * returns the new HEAD: a repository's or a workspace's next commit in a test. The repository
 * needs an identity (`identify`; `gitRepo`'s copies and the workers fixture's clones have one).
 */
export function commit(repo: string, file: string, text = `${file}\n`, message = file): string {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/**
 * A board on the test canvas "C" (id `c`) with one repository "Home" (id `home`) at `path`, as tests
 * use one without a canvas around it: plan docs from `docs`, `holds` and the languages as `Board`
 * takes them (German where left out).
 */
export function testBoard({
  store = new Store(':memory:'),
  path = '/r',
  docs = () => [],
  holds,
  language,
  conversation,
}: {
  store?: Store;
  path?: string;
  docs?: () => PlanDoc[];
  holds?: (repo: string, commit: string) => boolean;
  language?: () => Language;
  conversation?: () => Language;
} = {}): Board {
  return new Board(store, { id: 'c', name: 'C', repos: [{ id: 'home', name: 'Home', path, branch: 'main' }] }, () => ({ docs: docs(), dirs: [] }), undefined, holds, language, conversation);
}

/**
 * The workspaces of the test canvas `c` for `repo`, with `n` clones under `<dir>/ws` registered,
 * cloned from `source`, as `ensureClones` makes them but through `gitClone`, which is quicker;
 * those there already (a `gitTemplate`'s) stay as they are.
 */
export async function primedClones(store: Store, repo: string, dir: string, { n = 1, source = repo } = {}): Promise<Workspaces> {
  const spaces = new Workspaces(store, 'c', { mode: 'clones', repoPath: repo, dir: join(dir, 'ws') });
  for (const path of spaces.clonePaths(n)) if (!existsSync(path)) gitClone(source, path);
  await spaces.ensureClones(source, n);
  return spaces;
}

/** A branch as `FakeWorkspaces` keeps it: what it started from, what it holds now, and its commits since. */
interface FakeBranch {
  base: Map<string, string>;
  files: Map<string, string>;
  commits: string[];
  /** What its card had not committed when its clone was taken from it (`evict`). */
  saved: Map<string, string>;
}

/**
 * The cards' workspaces without git, for tests of what Obeya does with a card rather than of what
 * git does with its work: leases, branches and commits are kept in memory, a workspace is a plain
 * directory (what a worker is said to write there counts as uncommitted until `commit`), and work
 * lands on `main` without ever conflicting. The workspaces come from the store, as the real ones
 * do, so workers made anew find them as after a restart.
 *
 * What only git can tell (patches, conflicts, pushes refused, reverts, the owner's own branches) it
 * does not pretend to: those calls throw or are left out, and a test of them runs on `Workspaces`.
 */
export class FakeWorkspaces implements CardWorkspaces {
  readonly mode: 'clones' | 'worktrees';
  readonly dir: string;
  /** What the main branch holds, by file. */
  readonly main: Map<string, string>;
  /** The commits that landed on the main branch, oldest first, each with the files it added or changed. */
  readonly landed: { from: string; to: string; files: string[] }[] = [];
  /** Why the next landing does not go through, as git would find it (a conflict, say); it goes through again after that. */
  refuses: LandProblem | null = null;
  private head: string;
  private ids = 0;
  private branches = new Map<string, FakeBranch>();
  /** The branch each workspace is on. */
  private on = new Map<string, string>();
  private repo: string | null;

  /** `clones`: how many there are, under `dir` as `1`, `2`, …, registered at once. */
  constructor(
    private store: Store,
    { dir, mode = 'clones', clones = 1, repo = null, files = { 'README.md': 'hello\n' } }: { dir: string; mode?: 'clones' | 'worktrees'; clones?: number; repo?: string | null; files?: Record<string, string> },
  ) {
    this.mode = mode;
    this.dir = dir;
    this.repo = repo;
    this.main = new Map(Object.entries(files));
    this.head = this.id();
    for (let n = 1; mode === 'clones' && n <= clones; n++) {
      const path = join(dir, String(n));
      mkdirSync(path, { recursive: true });
      write(path, this.main);
      store.addWorkspace('c', path, repo);
    }
  }

  /** Commits `file` in the workspace at `path`, or in the card's, with whatever else is uncommitted there, as `commit` does in a repository. */
  commit(at: string, file: string, text = `${file}\n`): string {
    const path = this.leasedBy(at) ?? at;
    const branch = this.branchOf(path);
    if (!branch) throw new Error(`${path} is on no card's branch`);
    write(path, new Map([[file, text]]));
    for (const [name, now] of this.uncommitted(path)) {
      if (now === null) branch.files.delete(name);
      else branch.files.set(name, now);
    }
    branch.commits.push(this.id());
    return branch.commits.at(-1)!;
  }

  /** The commits of the branch `name` that have not landed. */
  commitsOf(name: string): string[] {
    return [...(this.branches.get(name)?.commits ?? [])];
  }

  /** The branch checked out at `path`. */
  current(path: string): string | undefined {
    return this.on.get(path);
  }

  /** Whether the main branch holds a commit, as a board asks (`testBoard`'s `holds`). */
  readonly holds = (_repo: string, commit: string) => this.landed.some((l) => l.to === commit);

  inClone(): boolean {
    return this.mode === 'clones';
  }

  private id() {
    return new Bun.CryptoHasher('sha1').update(`${this.dir}\n${++this.ids}`).digest('hex');
  }

  private branchOf(path: string) {
    return this.branches.get(this.on.get(path) ?? '');
  }

  /** What differs on disk from the commit checked out there, each file with its text now (null: deleted). */
  private uncommitted(path: string): Map<string, string | null> {
    const committed = this.branchOf(path)?.files ?? this.main;
    const out = new Map<string, string | null>();
    if (!existsSync(path)) return out;
    const there = new Set<string>();
    for (const e of readdirSync(path, { recursive: true, withFileTypes: true })) {
      if (!e.isFile()) continue;
      const file = relative(path, join(e.parentPath, e.name)).replaceAll('\\', '/');
      there.add(file);
      const text = readFileSync(join(path, file), 'utf8');
      if (committed.get(file) !== text) out.set(file, text);
    }
    for (const file of committed.keys()) if (!there.has(file)) out.set(file, null);
    return out;
  }

  /** Puts the workspace on `name`, a new branch off the main branch where there is none yet. */
  private checkout(path: string, name: string) {
    let branch = this.branches.get(name);
    if (!branch) this.branches.set(name, (branch = { base: new Map(this.main), files: new Map(this.main), commits: [], saved: new Map() }));
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path, { recursive: true });
    write(path, branch.files);
    write(path, branch.saved);
    branch.saved = new Map();
    this.on.set(path, name);
  }

  /** The files the card's branch changes, committed or not. */
  private changed(cardId: string): string[] {
    const path = this.leasedBy(cardId);
    const branch = path && this.branchOf(path);
    if (!path || !branch) return [];
    return [...new Set([...[...branch.base.keys(), ...branch.files.keys()].filter((f) => branch.base.get(f) !== branch.files.get(f)), ...this.uncommitted(path).keys()])].sort();
  }

  get pooled() {
    return this.mode === 'clones';
  }

  list() {
    return this.store.workspaces('c', this.repo);
  }

  leasedBy(cardId: string): string | null {
    return this.list().find((w) => w.card_id === cardId)?.path ?? null;
  }

  /** A free clean clone, as `Workspaces.lease` finds one; all are on this machine, so none on another the owner chose (`on`). */
  private place(near?: string | null, on?: string | null): { path: string } | { short: 'none' | 'dirty' } {
    if (on && !near) return { short: 'none' };
    const free = this.list()
      .filter((w) => !w.card_id)
      .map((w) => w.path)
      .sort((a, b) => Number(b === near) - Number(a === near));
    const path = free.find((p) => !this.uncommitted(p).size);
    return path ? { path } : { short: free.length ? 'dirty' : 'none' };
  }

  /** As `Workspaces.lease`: taken at once, ready a moment later, a card's own at once. */
  lease(cardId: string, branch: string, o: LeaseOptions = {}): Lease {
    const own = this.leasedBy(cardId);
    if (own) return { path: own, ready: null };
    let path = join(this.dir, cardId.slice(0, 8));
    if (this.mode === 'clones') {
      const at = this.place(o.from, o.on);
      if ('short' in at) throw new WorkspaceError(`no workspace free: ${at.short}`, at.short === 'dirty' ? 'dirtyWorkspaces' : 'noWorkspace');
      path = at.path;
    } else this.store.addWorkspace('c', path, this.repo);
    this.store.setLease(path, cardId);
    if (this.mode === 'worktrees' && existsSync(path)) return { path, ready: null };
    this.checkout(path, branch);
    return { path, ready: Promise.resolve(path) };
  }

  leasable(_overSlots = false, near: string | null = null, on?: string | null): boolean {
    return this.mode === 'worktrees' || 'path' in this.place(near, on);
  }

  pool(busy: string[]): PoolHost[] {
    const all = this.list();
    const cards = all.flatMap((w) => w.card_id ?? []);
    return [{ name: HERE, here: true, slots: all.length, total: all.length, cards, busy: cards.filter((c) => busy.includes(c)), workspaces: all.map((w) => ({ path: w.path, ...(w.card_id ? { card: w.card_id } : {}) })) }];
  }

  async hasWork(cardId: string): Promise<boolean> {
    const path = this.leasedBy(cardId);
    return !!path && (!!this.branchOf(path)?.commits.length || this.uncommitted(path).size > 0);
  }

  release(cardId: string) {
    const path = this.leasedBy(cardId);
    if (path) this.store.setLease(path, null);
  }

  async evict(cardId: string): Promise<string | null> {
    const path = this.leasedBy(cardId);
    const branch = path && this.branchOf(path);
    if (!path || !branch || this.mode !== 'clones') return null;
    for (const [file, text] of this.uncommitted(path)) if (text !== null) branch.saved.set(file, text);
    for (const file of branch.saved.keys()) rmSync(join(path, file));
    write(path, branch.files);
    this.release(cardId);
    return path;
  }

  async abandon(path: string): Promise<boolean> {
    if (this.mode === 'clones') this.store.setLease(path, null);
    else if (this.uncommitted(path).size) return false;
    else this.remove(path);
    return true;
  }

  /** A worktree goes from the pool and from disk. */
  private remove(path: string) {
    this.store.removeWorkspace(path);
    this.on.delete(path);
    rmSync(path, { recursive: true, force: true });
  }

  retake(cardId: string, path: string, branch: string): Lease | null {
    const own = this.leasedBy(cardId);
    if (own) return { path: own, ready: null };
    if (this.mode !== 'clones' || !this.list().some((w) => w.path === path && !w.card_id)) return null;
    this.store.setLease(path, cardId);
    if (this.on.get(path) !== branch) this.checkout(path, branch);
    return { path, ready: Promise.resolve(path) };
  }

  /** The branch's work goes onto the main branch, as it would where nothing conflicts. */
  async landOnMain(cardId: string, _branch?: string, _trailer?: string, push = false): Promise<LandProblem | Landed> {
    const path = this.leasedBy(cardId);
    const branch = path && this.branchOf(path);
    if (!path || !branch) return { code: 'land', worker: true, detail: 'the card has no workspace' };
    if (this.uncommitted(path).size) return { code: 'landDirty', worker: true, detail: 'uncommitted changes in the workspace' };
    if (!branch.commits.length) return { code: 'landEmpty', worker: true, detail: 'the branch has no commits' };
    const problem = this.refuses;
    this.refuses = null;
    if (problem) return problem;
    const files = this.changed(cardId);
    for (const file of files) {
      const text = branch.files.get(file);
      if (text === undefined) this.main.delete(file);
      else this.main.set(file, text);
    }
    const from = this.head;
    this.head = branch.commits.at(-1)!;
    this.landed.push({ from, to: this.head, files: files.filter((f) => branch.files.has(f)) });
    // rebased onto what it landed on: it holds nothing of its own any more
    Object.assign(branch, { base: new Map(this.main), files: new Map(this.main), commits: [] });
    write(path, this.main);
    return { from, to: this.head, ...(push ? { pushed: { branch: 'main' } } : {}) };
  }

  pushToMain(cardId: string): Promise<LandProblem | Landed> {
    return this.landOnMain(cardId);
  }

  async removeLanded(cardId: string) {
    const path = this.leasedBy(cardId);
    if (!path) return;
    if (this.mode === 'clones') this.release(cardId);
    else this.remove(path);
  }

  async discard(cardId: string, branch: string) {
    const path = this.leasedBy(cardId);
    this.branches.delete(branch);
    if (!path) return;
    if (this.mode === 'worktrees') return this.remove(path);
    this.on.delete(path);
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path);
    write(path, this.main);
    this.release(cardId);
  }

  async transfer(from: string, to: string, branch: string, rename?: string): Promise<{ path: string; branch: string }> {
    const path = this.leasedBy(from);
    if (!path) throw new WorkspaceError('the card has no workspace', 'noWorkspace');
    const now = rename && !this.branches.has(rename) ? rename : branch;
    const held = this.branches.get(branch);
    if (held && now !== branch) {
      this.branches.delete(branch);
      this.branches.set(now, held);
      this.on.set(path, now);
    }
    this.store.setLease(path, to);
    return { path, branch: now };
  }

  followUpTree(cardId: string, branch: string): Lease {
    const path = join(this.dir, 'follow-up', cardId.slice(0, 8));
    mkdirSync(path, { recursive: true });
    write(path, this.branches.get(branch)?.files ?? this.main);
    return { path, ready: Promise.resolve(path) };
  }

  async removeFollowUpTree(path: string) {
    rmSync(path, { recursive: true, force: true });
  }

  async changes(cardId: string): Promise<Change[]> {
    return this.changed(cardId).map((file) => ({ file, regions: [] }));
  }

  /** As `Workspaces.changedFiles`, without the deleted ones. */
  async changedFiles(cardId: string, landed?: { commit: string }): Promise<string[]> {
    if (landed) return this.landed.find((l) => l.to === landed.commit)?.files ?? [];
    const path = this.leasedBy(cardId);
    return this.changed(cardId).filter((f) => existsSync(join(path!, f)));
  }

  async addedFiles(cardId: string, dir: string): Promise<string[]> {
    const path = this.leasedBy(cardId);
    const branch = path && this.branchOf(path);
    return branch ? [...branch.files.keys()].filter((f) => f.startsWith(`${dir}/`) && !branch.base.has(f)) : [];
  }

  /** The repository's settings are read as on the main branch: no branch here changes them. */
  async forkPoint() {
    return null;
  }

  async keepLeftovers() {
    return null;
  }

  // what only git can tell

  diff = notFaked('diff');
  landedDiff = notFaked('landedDiff');
  fileOf = notFaked('fileOf');
  revertLanded = notFaked('revertLanded');
  reapply = notFaked('reapply');
  pushAs = notFaked('pushAs');
  resetBranch = notFaked('resetBranch');
}

/** Writes `files` under `path`. */
function write(path: string, files: Map<string, string>) {
  for (const [file, text] of files) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    writeFileSync(join(path, file), text);
  }
}

const notFaked = (name: string) => (): Promise<never> => Promise.reject(new Error(`FakeWorkspaces has no ${name}: a test of it runs on the real Workspaces`));

/**
 * A card started by `workers` and handed over as a worker hands over: with `sessionId` the id its
 * session reports, with `commit` (a file name) a commit of that file in its workspace (through `fake`,
 * where the workspaces are, else with `message` as its subject), `ready_for_review` with `summary` and `demo`, and with `idle` the end of
 * the worker's turn. The card is a new one on `board` titled `title`, or `card`.
 */
export async function handedOverOn(
  { board, workers, runtime, fake }: { board: Board; workers: Workers; runtime: FakeRuntime; fake?: FakeWorkspaces },
  {
    card,
    title = 'Zählerstände exportieren',
    sessionId,
    commit: file,
    message,
    summary = 'S',
    demo = artifact(),
    idle = true,
  }: { card?: Item; title?: string; sessionId?: string; commit?: string; message?: string; summary?: string; demo?: object; idle?: boolean } = {},
) {
  card ??= board.create({ title, x: 0, y: 0 });
  await workers.start(card.id);
  const session = runtime.last;
  if (sessionId) session.emit({ type: 'session', id: sessionId });
  const workspace = board.row(card.id).workspace!;
  if (file && fake) fake.commit(workspace, file);
  else if (file) {
    identify(workspace);
    commit(workspace, file, undefined, message);
  }
  await session.call('ready_for_review', { summary, demo });
  if (idle) session.emit({ type: 'idle' });
  return { card, session, workspace };
}

const gitDir = (repo: string) => (existsSync(join(repo, '.git')) ? join(repo, '.git') : repo);

/** A repository's branches and tags, and where its HEAD points: what a clone of it takes. */
function refsOf(repo: string): string {
  const dir = gitDir(repo);
  const read = (p: string) => {
    try {
      return readFileSync(p, 'utf8');
    } catch {
      // none there, or a directory
      return '';
    }
  };
  // a copy deleted since has none
  const names = existsSync(join(dir, 'refs')) ? (readdirSync(join(dir, 'refs'), { recursive: true }) as string[]) : [];
  const refs = names.sort().map((r) => `${r}:${read(join(dir, 'refs', r)).trim()}`);
  return [read(join(dir, 'HEAD')), read(join(dir, 'packed-refs')), ...refs].join('\n');
}

/** Removes the templates of `gitRepo`; test-setup.ts calls it once all tests have run. */
export async function removeTemplates() {
  const dir = templateDir;
  templateDir = undefined;
  templates.clear();
  copies.clear();
  clones.clear();
  programs.clear();
  if (dir) await removeDir(dir);
}

let certificate: { cert: string; key: string } | null | undefined;

/** A certificate for 127.0.0.1 of its own, made once per test process; null where the machine has no `openssl`. */
function ownCertificate() {
  if (certificate !== undefined) return certificate;
  if (!Bun.which('openssl')) return (certificate = null);
  const dir = mkdtempSync(join(tmpdir(), 'obeya-https-'));
  try {
    const made = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stderr: 'pipe' });
    return (certificate = made.exitCode === 0 ? { cert: readFileSync(join(dir, 'cert.pem'), 'utf8'), key: readFileSync(join(dir, 'key.pem'), 'utf8') } : null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A git server over HTTPS for the repositories under `root` (`<url>/<path in root>`), with a
 * certificate of its own (git takes it with `GIT_SSL_NO_VERIFY`), through git's `http-backend`. It
 * answers only a request that logs in (HTTP Basic), and records each login it was given (`logins`,
 * as `user:password`). Null where the machine has no `openssl` to make the certificate.
 */
export async function gitHttpsServer(root: string): Promise<{ url: string; host: string; logins: string[]; stop: () => void } | null> {
  const tls = ownCertificate();
  if (!tls) return null;
  const logins: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    tls,
    async fetch(req) {
      const auth = req.headers.get('authorization');
      if (!auth?.startsWith('Basic ')) return new Response('log in\n', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="git"' } });
      logins.push(atob(auth.slice(6)));
      const u = new URL(req.url);
      const body = req.body ? new Uint8Array(await req.arrayBuffer()) : undefined;
      const p = Bun.spawn([GIT, 'http-backend'], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: u.pathname,
          QUERY_STRING: u.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers.get('content-type') ?? '',
          ...(body ? { CONTENT_LENGTH: String(body.length) } : {}),
          HTTP_CONTENT_ENCODING: req.headers.get('content-encoding') ?? '',
          GIT_PROTOCOL: req.headers.get('git-protocol') ?? '',
          REMOTE_USER: 'contributor',
          REMOTE_ADDR: '127.0.0.1',
        },
        stdin: body ?? 'ignore',
        stdout: 'pipe',
        stderr: 'ignore',
      });
      const out = Buffer.from(await new Response(p.stdout).arrayBuffer());
      await p.exited;
      // CGI: headers, an empty line, the body
      const end = out.indexOf('\r\n\r\n');
      const headers = new Headers();
      let status = 200;
      for (const line of out.subarray(0, end).toString().split('\r\n')) {
        const [name, ...value] = line.split(':');
        if (name!.toLowerCase() === 'status') status = Number.parseInt(value.join(':').trim(), 10);
        else headers.append(name!, value.join(':').trim());
      }
      return new Response(out.subarray(end + 4), { status, headers });
    },
  });
  return {
    url: `https://127.0.0.1:${server.port}`,
    host: `127.0.0.1:${server.port}`,
    logins,
    stop: () => void server.stop(true),
  };
}

/**
 * Removes `path` with all in it, as a test's cleanup does. On Windows a file a process still has
 * open cannot go (EBUSY): git freeing a workspace, a program the test started and stopped, may
 * hold one for a moment after the test is through, and a closed database stays open until its last
 * statement is garbage, which nothing collects while the test only waits. So it collects that and
 * tries again for a while; Bun ignores `rmSync`'s own `maxRetries`.
 */
export async function removeDir(path: string) {
  for (const end = Date.now() + 10_000; ; await Bun.sleep(50)) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (e) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes((e as NodeJS.ErrnoException).code ?? '') || Date.now() > end) throw e;
      Bun.gc(true);
    }
  }
}

/** The programs `executable` has written, by their text. */
const programs = new Map<string, string>();

/**
 * The program `script` (a `#!` text) at `path`, in place of what is there, for a stand-in of a CLI.
 * macOS looks at a program whose text it has not seen before it starts it the first time (130 ms,
 * one after the other), so each text is written once and `path` is a link to it. A script finds
 * what lies beside it by `$0`, the link's path, rather than with that path in its text. To
 * change a program, call this again: writing to `path` would change it wherever it is linked.
 */
export function executable(path: string, script: string): string {
  let file = programs.get(script);
  if (!file) {
    templateDir ??= mkdtempSync(join(tmpdir(), 'obeya-template-'));
    file = join(templateDir, `program-${programs.size}`);
    writeFileSync(file, script, { mode: 0o755 });
    programs.set(script, file);
  }
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  symlinkSync(file, path);
  return path;
}

let launcher: string | undefined;

/**
 * A program `name` in `dir` that runs the TypeScript `script` with Bun, for a stand-in of a CLI
 * (gh, tailscale). Elsewhere it is a shell script; Windows starts only an `.exe` that way (a
 * `.cmd` refuses arguments with `&` or `|`), so there it is a small program compiled once per
 * test process that imports the script beside it of its own name.
 */
export function bunProgram(dir: string, name: string, script: string): string {
  const source = join(dir, `${name}.ts`);
  writeFileSync(source, script);
  if (process.platform !== 'win32') return executable(join(dir, name), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$0.ts" "$@"\n`);
  if (!launcher || !existsSync(launcher)) {
    templateDir ??= mkdtempSync(join(tmpdir(), 'obeya-template-'));
    const main = join(templateDir, 'launcher.ts');
    writeFileSync(main, "await import(process.execPath.replace(/\\.exe$/i, '.ts'));\n");
    launcher = join(templateDir, 'launcher.exe');
    const r = Bun.spawnSync([process.execPath, 'build', '--compile', main, '--outfile', launcher], { stdout: 'pipe', stderr: 'pipe' });
    if (r.exitCode !== 0) throw new Error(`compiling the launcher failed: ${r.stderr.toString()}`);
  }
  const program = join(dir, `${name}.exe`);
  if (existsSync(program)) return program;
  try {
    linkSync(launcher, program);
  } catch {
    copyFileSync(launcher, program);
  }
  return program;
}

let sh: string | undefined;

/** Git for Windows' sh: git's exec path is `<root>/mingw64/libexec/git-core`, sh is in `<root>/usr/bin`. */
export function gitSh(): string {
  if (sh) return sh;
  const exec = Bun.spawnSync(['git', '--exec-path'], { stdout: 'pipe' }).stdout.toString().trim();
  const root = resolve(exec, '..', '..', '..');
  sh = [join(root, 'usr', 'bin', 'sh.exe'), join(root, 'bin', 'sh.exe')].find((p) => existsSync(p)) ?? Bun.which('sh') ?? undefined;
  if (!sh) throw new Error(`no sh beside git (${exec})`);
  return sh;
}

/**
 * A program `name` in `dir` whose behaviour is the shell script `body`, as tests make a machine's
 * programs (claude, git, a folder dialog) answer: on Windows it runs in Git for Windows' sh. Its path.
 */
export function fakeProgram(dir: string, name: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  if (process.platform !== 'win32') return executable(join(dir, name), `#!/bin/sh\n${body}\n`);
  const script = join(dir, `${name}.sh`);
  writeFileSync(script, `${body}\n`);
  return bunProgram(dir, name, `const r = Bun.spawnSync([${JSON.stringify(gitSh())}, ${JSON.stringify(script)}, ...process.argv.slice(2)], { stdio: ['inherit', 'inherit', 'inherit'] });\nprocess.exit(r.exitCode ?? 1);\n`);
}

/** Lets tests commit in `repo`, a repository or a clone of one, as T. */
export function identify(repo: string) {
  appendFileSync(join(repo, '.git/config'), '[user]\n\temail = t@example.com\n\tname = T\n');
}

/**
 * `fetch` and `WebSocket` with the owner's key of the server `of` gives (one of `serve`), as the
 * page, the app's shell and Obeya's scripts send it. A request without it goes through the global ones.
 */
export function asOwner(of: () => object) {
  const withKey = (given?: HeadersInit) => {
    const headers = new Headers(given);
    if (!headers.has(KEY_HEADER)) headers.set(KEY_HEADER, keyOf(of()));
    return headers;
  };
  return {
    fetch: (input: string | URL | Request, init: RequestInit = {}) => globalThis.fetch(input, { ...init, headers: withKey(init.headers) }),
    WebSocket: class extends globalThis.WebSocket {
      // `{ headers }` as Bun takes it (the DOM's type knows only protocols there)
      constructor(url: string | URL, given: unknown = {}) {
        const o = given as { headers?: HeadersInit };
        super(url, { ...o, headers: Object.fromEntries(withKey(o.headers)) } as unknown as string[]);
      }
    },
  };
}

/**
 * A turn of the event loop: what was set off without a wait has run, such as the board's listeners
 * hearing of what changed so far (they hear of it once the code that changed it is through:
 * `Board.changed`).
 */
export const heard = () => Bun.sleep(0);

/** A few milliseconds: what timers set a moment ahead (a command's `delayMs: 1`, say) has run. */
export const settle = () => Bun.sleep(5);

/**
 * On the faked timers (`jest.useFakeTimers()`, which fakes `Date` too), moves the clock `ms` on: the
 * timers due by then have run, and what follows from them in promises has happened.
 */
export async function pass(ms: number) {
  jest.advanceTimersByTime(ms);
  // not faked
  await new Promise((r) => setImmediate(r));
}

/** The code of the `BadRequest` that `act` throws, if it throws one: why the action was refused. */
export function refusal(act: () => unknown): string | undefined {
  try {
    act();
  } catch (e) {
    if (e instanceof BadRequest) return e.code;
    throw e;
  }
}

/** A card's state as tests compare it: with its need after a colon where it has one (`waiting:review`). */
export const stateOn = (board: Board, id: string) => {
  const i = board.item(id)!;
  return i.need ? `${i.state}:${i.need}` : i.state;
};

/** A workstream of a plan doc. */
export const ws = (key: string, done = false) => ({ key, label: key, title: `Title ${key}`, body: `Body ${key}`, done, inReview: false });

/** The content of a file that is not text: `n` bytes, other ones for each `seed`. */
export const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * seed + 7) % 251);

/** The tag a card goes by in what agents read (`K42`). */
export const tag = (c: { number: number }) => cardTag(c.number);

/**
 * Windows and Linux count the CPU time `process.threadCpuUsage` reads in ticks, of about 15.6 ms
 * and of 1 to 4 ms, coarser than a read of the cards; the clock's time counted the waits for a
 * core with it, which a busy runner made the larger part of a run's cost or a rebuild's, by turns.
 * Exact are the CPU cycles the thread ran on Windows, of which only the ratios count, and the
 * thread's own clock on Linux. macOS counts exactly by itself.
 */
const exact = (() => {
  if (process.platform === 'win32') {
    const { symbols } = dlopen('kernel32.dll', { QueryThreadCycleTime: { args: [FFIType.i64, FFIType.ptr], returns: FFIType.i32 } });
    const out = new BigUint64Array(1);
    // GetCurrentThread's handle, which stands for the calling thread
    return () => (symbols.QueryThreadCycleTime(-2n, ptr(out)), Number(out[0]));
  }
  if (process.platform === 'linux') {
    const { symbols } = dlopen('libc.so.6', { clock_gettime: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 } });
    // seconds and nanoseconds
    const out = new BigInt64Array(2);
    const CLOCK_THREAD_CPUTIME_ID = 3;
    return () => (symbols.clock_gettime(CLOCK_THREAD_CPUTIME_ID, ptr(out)), Number(out[0]) * 1000 + Number(out[1]) / 1e6);
  }
  return null;
})();

/**
 * The CPU time the thread that runs the server's code has used so far (its CPU cycles on Windows),
 * which leaves out the waits for a core of a busy machine: the difference of two reads is what ran
 * in between. Only ratios of such differences, measured on the same machine, say anything.
 */
export function cpuNow(): number {
  if (exact) return exact();
  const used = process.threadCpuUsage();
  return (used.user + used.system) / 1000;
}

/** What `run` costs the thread that runs the server's code (`cpuNow`), once what listens to changes heard of those before it. */
export async function cpuTime(run: () => unknown): Promise<number> {
  await heard();
  const start = cpuNow();
  await run();
  return cpuNow() - start;
}

/** A program a test knows by its process number, told from another that got the number since. */
export interface Program {
  pid: number;
  /** Throws where the system does not tell whether it is this program that has the number. */
  runs(): boolean;
  /** Kills it if it still runs, and no other program; throws as `runs` does, rather than leave it running unsaid. */
  end(): void;
}

/**
 * The program that had the number `pid` at the time `at` (ms since the epoch), when it ran for
 * certain. Tests ask it rather than the number (`alive`): Windows gives the number of a program that
 * ended to another within seconds, one of another test's, say, which would then count as this one
 * still running, or be killed in its place.
 */
export function program(pid: number, at = Date.now()): Program {
  const still = () => runs(pid, at);
  return {
    pid,
    runs: still,
    end() {
      if (!still()) return;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // it ended meanwhile
      }
    },
  };
}

/**
 * Starts a program that runs on in `cwd` the way an app's start script leaves one behind: detached,
 * its starter gone. It ends by itself within a second of this test process, should the test not get
 * to end it (a run cut off, a failure in its cleanup).
 */
export async function leftBehind(cwd: string, o: { card?: string; code?: string } = {}): Promise<Program> {
  programLeft = true;
  const watch = `setInterval(() => { try { process.kill(${process.pid}, 0) } catch (e) { if (e.code === 'ESRCH') process.exit() } }, 1000).unref();`;
  const code = `${watch} ${o.code ?? 'setInterval(() => {}, 1000)'}`;
  const script = `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(code)}], { cwd: ${JSON.stringify(cwd)}, detached: true, stdio: 'ignore' }); c.unref(); console.log(c.pid);`;
  const starter = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', env: { ...process.env, ...(o.card ? cardEnv(o.card) : {}) } });
  const pid = Number((await new Response(starter.stdout).text()).trim());
  await starter.exited;
  return program(pid);
}

/**
 * On Windows, runs `run` while the listing of the machine's processes (`localProcesses`) says what
 * `change` makes of it. A program listed with an earlier start than its own stands for one that
 * ended after the listing and whose number the program has got since.
 */
export async function withListing<T>(change: (p: Running) => Partial<Running>, run: () => Promise<T>): Promise<T> {
  const real = globalThis.Worker;
  class Listing extends EventTarget {
    onmessage?: (e: { data: Running[] }) => void;
    postMessage(o: { since: number; until: number }) {
      const data = windowsProcesses(o.since, o.until).map((p) => ({ ...p, ...change(p) }));
      queueMicrotask(() => this.onmessage?.({ data }));
    }
    terminate() {}
  }
  // only for the listing: a command's deadline has a thread of its own too (`spawn.ts`)
  globalThis.Worker = function (url: string | URL, o?: WorkerOptions) {
    return String(url).endsWith('/windows-processes.ts') ? new Listing() : new real(url, o);
  } as unknown as typeof Worker;
  try {
    return await run();
  } finally {
    globalThis.Worker = real;
  }
}

/**
 * Waits until `done` holds. A request reaches the server only after a round trip, which on a
 * loaded machine (other workers' test runs) takes longer than any fixed pause; a test that went
 * on too early failed and left its request open, and stopping the server reset it in the next test.
 */
export const until = async (done: () => unknown, ms = 3000 * PATIENCE) => {
  // on a clock `setSystemTime` leaves running: Date.now() stands still after it
  for (const end = performance.now() + ms; !(await done()); await Bun.sleep(2)) if (performance.now() > end) throw new Error(`timed out after ${ms} ms: ${done}`);
};

/**
 * Runs `fn` with the time of day standing still, until what it returns has settled. For a usage limit
 * that lifts in a moment: one whose time has passed when Obeya hears of it counts as one that should
 * have lifted, which is tried again only after a minute, and a busy machine takes that moment easily.
 */
export function stillClock<T>(fn: () => T): T {
  const now = Date.now();
  const clock = spyOn(Date, 'now').mockReturnValue(now);
  const on = () => clock.mockRestore();
  let result: T | undefined;
  try {
    result = fn();
  } finally {
    if (!(result instanceof Promise)) on();
  }
  return result instanceof Promise ? (result.finally(on) as T) : result;
}

/** Shuts a canvas down (Obeya stopping) and waits for git freeing its workspaces, so their directory can go. */
export async function ended(canvas: { shutdown(): void; repos: { workers: Workers }[] }) {
  canvas.shutdown();
  await Promise.all(canvas.repos.map((r) => r.workers.freed()));
}

/**
 * Records the git calls the server waits for (git through `Bun.spawnSync`, as `git` makes them),
 * from now until `stop`, which gives them back, each as its arguments after `git`.
 */
export function syncGitCalls() {
  const calls: string[] = [];
  const spawnSync = Bun.spawnSync;
  gitWatched = true;
  Bun.spawnSync = ((...args: Parameters<typeof Bun.spawnSync>) => {
    const first = args[0] as string[] | { cmd: string[] };
    const argv = Array.isArray(first) ? first : first.cmd;
    if (/(^|[/\\])git(\.exe)?$/.test(argv[0] ?? '')) calls.push(argv.slice(1).join(' '));
    return spawnSync(...args);
  }) as typeof Bun.spawnSync;
  return {
    stop: () => {
      Bun.spawnSync = spawnSync;
      gitWatched = false;
      return calls;
    },
  };
}

/**
 * A stand-in for `ssh` that runs the command on this machine, as a host's login shell would; the
 * host counts as unreachable (exit 255, as ssh's own) while `<dir>/down` exists. Its home is
 * `<dir>/home`. As with a real ssh, this machine's GitHub login in the environment (Obeya hands
 * its workers one in `GH_TOKEN`) does not reach the host. Each command it ran is appended to `<dir>/log`, with the target first; each
 * connection it tried, reachable or not, adds a line to `<dir>/tries`. A forward (`-L` from here,
 * `-R` from there, the same on one machine) goes through a proxy on this machine for as long as the
 * command runs, one process for all of a command's forwards; the command starts once every forward
 * takes connections, as with `ExitOnForwardFailure=yes`, which Obeya gives every command with
 * forwards, and one that cannot be made (its port taken) ends the connection with 255 instead. The
 * command's pid goes to `<dir>/forwards`, its proxy's to `<dir>/proxies`. The host's
 * login shell (`SHELL` there) is a stand-in too, not this machine's: it reads `<dir>/profile` where
 * that exists, as a login shell reads the owner's profile, then runs its command.
 */
export function fakeSsh(dir: string): string {
  mkdirSync(dir, { recursive: true });
  executable(
    join(dir, 'login-shell'),
    `#!/bin/sh
while [ $# -gt 0 ] && [ "$1" != -c ]; do shift; done
[ -f "\${0%/*}/profile" ] && . "\${0%/*}/profile"
exec sh -c "$2"
`,
  );
  writeFileSync(
    join(dir, 'forward.ts'),
    `import { once } from 'node:events';
import { connect, createServer } from 'node:net';
for (const f of process.argv.slice(2)) {
  const [, port, host, to] = /^(?:.*?:)?(\\d+):(\\[[^\\]]*\\]|[^:]*):(\\d+)$/.exec(f)!;
  const server = createServer((c) => {
    const t = connect(Number(to), host!.replace(/^\\[|\\]$/g, ''));
    c.pipe(t).pipe(c);
    t.on('error', () => c.destroy());
    c.on('error', () => t.destroy());
  }).listen(Number(port), '127.0.0.1');
  await once(server, 'listening').catch(() => {
    console.error('Error: port forwarding failed for ' + f);
    process.exit(1);
  });
}
// what the stand-in waits for before it runs the command
console.log('listening');
`,
  );
  mkdirSync(join(dir, 'home'), { recursive: true });
  return executable(
    join(dir, 'ssh'),
    `#!/bin/sh
dir="\${0%/*}"
fwd=
while [ $# -gt 1 ]; do
  case "$1" in -L|-R) fwd="$fwd $2"; shift 2 ;; -o) shift 2 ;; -T|-n) shift ;; *) break ;; esac
done
target="$1"; shift
echo x >> "$dir/tries"
[ -e "$dir/down" ] && { echo "ssh: connect to host $target: Connection refused" >&2; exit 255; }
printf '%s %s\\n' "$target" "$*" >> "$dir/log"
HOME="$dir/home"; export HOME
SHELL="$dir/login-shell"; export SHELL
unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN
[ -z "$fwd" ] && exec sh -c "$*"
echo $$ >> "$dir/forwards"
proxy=
command=
trap 'kill $proxy $command 2>/dev/null; exit 255' TERM INT
# as ssh with ExitOnForwardFailure: the command runs once every forward is made, or not at all. The
# proxy says so through a pipe, whose end comes with the proxy's own where one cannot be made
ready="$dir/ready-$$"
mkfifo "$ready"
${JSON.stringify(process.execPath)} "$dir/forward.ts" $fwd > "$ready" & proxy=$!
echo $proxy >> "$dir/proxies"
listening=
read listening < "$ready"
rm -f "$ready"
[ -n "$listening" ] || exit 255
# a command in the background reads /dev/null in dash, even with <&0: stdin goes by another fd
exec 3<&0
sh -c "$*" <&3 3<&- & command=$!
wait $command; code=$?
kill $proxy 2>/dev/null
# as ssh does: the command's exit code
exit $code
`,
  );
}

/**
 * For the tests of a file whose sessions run on hosts: each host gets a `playwright-core` of one
 * small file rather than the real one (14 MB in 125 files), which every test would pack, unpack
 * and delete again. Returns what runs `f` with the real one.
 */
export function smallPlaywright(): <T>(f: () => Promise<T>) => Promise<T> {
  let before: string | undefined;
  let dir = '';
  const set = (value: string | undefined) => {
    if (value === undefined) delete process.env.OBEYA_RESOURCES;
    else process.env.OBEYA_RESOURCES = value;
  };
  beforeAll(() => {
    before = process.env.OBEYA_RESOURCES;
    dir = mkdtempSync(join(tmpdir(), 'obeya-resources-'));
    mkdirSync(join(dir, 'node_modules', 'playwright-core'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'playwright-core', 'package.json'), '{ "name": "playwright-core" }\n');
    set(dir);
  });
  afterAll(async () => {
    set(before);
    await removeDir(dir);
  });
  return async (f) => {
    set(before);
    try {
      return await f();
    } finally {
      set(dir);
    }
  };
}

/** A demo for a handover in a test that is not about demos: an HTML artifact in a directory of its own. */
export function artifact(): { kind: 'html'; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-artifact-'));
  writeFileSync(join(dir, 'index.html'), '<p>Ergebnis</p>\n');
  return { kind: 'html', dir };
}

/** A video demo's directory as a worker hands it over, with its video and captions: `dir`, made where it is not there yet. */
export function videoDemo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'demo.mp4'), 'video');
  writeFileSync(join(dir, 'captions.vtt'), 'WEBVTT\n');
  return dir;
}

/** What the stand-in for a demo site's host does besides serving the files (`fakeSiteHost`): all off unless a test turns them on. */
interface SiteHostSwitches {
  /** It answers 503. */
  down?: boolean;
  /** It sends a request without this `X-Token` header to a login. */
  token?: string;
  /** Runs before a read of the manifest is answered. */
  onManifest?: () => void;
  /** A missing file gets the root's `index.html`, as Cloudflare Pages answers for a site without a `404.html`. */
  fallback?: boolean;
  /** The manifest gets the root's `index.html`. */
  garbled?: boolean;
  /** `…/index.html` redirects (308) to `…/`, as Cloudflare Pages does. */
  pretty?: boolean;
  /** What the host makes of each HTML file it serves (`path` from the site's root), as a host adding an analytics script does. */
  html?: (text: string, path: string) => string;
}

/**
 * The host of a demo site, for the tests of a file: it serves what the deploy line's stand-in
 * (`deployScript`) copied to `<out()>/deployed` last, and a missing file with that deployment's
 * `404.html` (HTTP 404) where it has one, as Cloudflare Pages, GitHub Pages and Netlify do. Its
 * switches (`host`) go off after each test.
 */
export function fakeSiteHost(out: () => string) {
  const host: SiteHostSwitches = {};
  const deployed = () => join(out(), 'deployed');
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      if (host.down) return new Response('down', { status: 503 });
      if (host.token && req.headers.get('X-Token') !== host.token) return Response.redirect('https://login.example.dev/', 302);
      let path = decodeURIComponent(new URL(req.url).pathname);
      if (path === `/${MANIFEST}`) host.onManifest?.();
      if (host.pretty && path.endsWith('/index.html')) return new Response(null, { status: 308, headers: { location: path.slice(0, -'index.html'.length) } });
      if (path.endsWith('/')) path += 'index.html';
      const file = join(deployed(), path);
      const root = join(deployed(), 'index.html');
      if (host.garbled && path === `/${MANIFEST}`) return new Response(Bun.file(root));
      if (!path.includes('..') && existsSync(file) && statSync(file).isFile()) {
        if (host.html && /\.html?$/.test(path)) return new Response(host.html(readFileSync(file, 'utf8'), path), { headers: { 'content-type': 'text/html' } });
        return new Response(Bun.file(file));
      }
      const missing = join(deployed(), NOT_FOUND);
      if (existsSync(missing)) return new Response(Bun.file(missing), { status: 404 });
      return host.fallback && existsSync(root) ? new Response(Bun.file(root)) : new Response('not found', { status: 404 });
    },
  });
  afterEach(() => {
    for (const key of Object.keys(host) as (keyof SiteHostSwitches)[]) delete host[key];
  });
  afterAll(() => server.stop(true));
  return { url: `http://localhost:${server.port}/`, host, deployed };
}

/**
 * The deploy line's stand-in, a script for Bun called with the site's directory, `out` and more
 * arguments (`more`): it copies the site's directory to `<out>/deployed`, the host's snapshot
 * (`fakeSiteHost`). `before` and `after` are code that runs before and after the copy, with
 * node:fs's functions at hand; `before` may end the script first.
 */
export const deployScript = ({ before = '', after = '' } = {}) => `
const { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const [site, out, ...more] = process.argv.slice(2);
${before}
rmSync(out + '/deployed', { recursive: true, force: true });
cpSync(site, out + '/deployed', { recursive: true });
${after}
`;

/** A script's `process.exit`, where it runs in this process (`runDeployHere`). */
class Exit extends Error {
  constructor(public code: number) {
    super(`exit ${code}`);
  }
}

/**
 * Runs a deploy line's stand-in (`deployScript`) in this process instead of a Bun of its own, which
 * costs a tenth of a second and up to seconds under load: the script as it lies there, with the
 * arguments, environment and working directory its process would have. Relative paths are the test
 * process's, so a script names its working directory itself (`process.cwd()`). `share.test.ts` and
 * `site.test.ts` keep a few deploys that run for real.
 */
export const runDeployHere: RunDeploy = async (argv, { cwd, env }) => {
  const [bun, script] = argv;
  if (bun !== process.execPath || !script) throw new Error(`no script for Bun: ${argv.join(' ')}`);
  const said: string[] = [];
  const say = (...a: unknown[]) => void said.push(a.join(' '));
  const run = new Function('require', 'process', 'console', `return (async () => {${readFileSync(script, 'utf8')}})()`) as (...a: unknown[]) => Promise<void>;
  let code = 0;
  try {
    await run(
      createRequire(script),
      {
        argv,
        env,
        cwd: () => realpathSync(cwd),
        exit: (c = 0) => {
          throw new Exit(c);
        },
      },
      { log: say, error: say },
    );
  } catch (e) {
    code = e instanceof Exit ? e.code : 1;
    if (!(e instanceof Exit)) say(e);
  }
  return { code, out: said.join('\n') };
};

/**
 * A stand-in for GitHub's CLI, in `dir`, slow as GitHub can be: it answers a call on pull request
 * number `n` after `delays[n]` milliseconds (none for others) or, where that is a path, once a file
 * is there (failing after 10 s without one), with an open PR whose one comment is by `lead`;
 * `auth token` answers at once with `token:<host>:<user>`. Each call is appended to `<dir>/calls`,
 * with the host and tokens gh would use from its environment.
 */
export function fakeGh(dir: string, delays: Record<number, number | string>): string {
  mkdirSync(dir, { recursive: true });
  return bunProgram(
    dir,
    'gh',
    `import { appendFileSync, existsSync } from 'node:fs';
const args = process.argv.slice(2);
const env = ['GH_HOST', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'].map((k, i) => (process.env[k] || !i ? k + '=' + (process.env[k] ?? '') : '')).filter(Boolean);
appendFileSync(${JSON.stringify(join(dir, 'calls'))}, args.join(' ') + ' | ' + env.join(' ') + '\\n');
const opt = (name: string) => args[args.indexOf(name) + 1];
if (args[0] === 'auth') { console.log('token:' + opt('--hostname') + ':' + opt('--user')); process.exit(0); }
const n = Number(/pulls?\\/(\\d+)|number=(\\d+)/.exec(args.join(' '))?.slice(1).find(Boolean));
const delay = (${JSON.stringify(delays)} as Record<number, number | string>)[n] ?? 0;
if (typeof delay === 'number') await Bun.sleep(delay);
else for (let i = 0; !existsSync(delay); i++) {
  if (i === 1000) process.exit(1);
  await Bun.sleep(10);
}
if (args[0] === 'pr') console.log(JSON.stringify({ state: 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', headRefOid: 'aaa', author: { login: 'owner' }, statusCheckRollup: [], comments: [{ id: 'IC_' + n, author: { login: 'lead' }, body: 'Rename it.', url: 'https://gh/c' + n }], reviews: [] }));
else if (args[1] === 'graphql') console.log('{}');
else console.log('[]');
`,
  );
}

const TAILSCALE: TailscaleStatus = { state: 'Running', name: 'mac.tail1234.ts.net', https: true };

/** Tailscale's CLI as `answerTailscale` answers for it from `dir`, in this process instead of one per call. */
export function tailscaleHere(dir: string, status = TAILSCALE): TailscaleCli {
  mkdirSync(dir, { recursive: true });
  tailscaleStatus(dir, status);
  const call = (args: string[], input?: string) => {
    const { code, stdout, stderr } = answerTailscale(dir, args, input);
    return { ok: code === 0, out: code === 0 ? stdout : stderr };
  };
  return { run: async (args, _timeout, input) => call(args, input), runSync: (args, _timeout, input) => call(args, input) };
}

/**
 * The same as a program in `dir`, for the few tests that call a CLI for real. `status` answers after
 * 5 s while `<dir>/slow` exists.
 */
export function fakeTailscale(dir: string, status = TAILSCALE): string {
  mkdirSync(dir, { recursive: true });
  tailscaleStatus(dir, status);
  return bunProgram(
    dir,
    'tailscale',
    `import { existsSync } from 'node:fs';
import { answerTailscale } from ${JSON.stringify(join(import.meta.dirname, 'fixtures', 'fake-tailscale.ts'))};
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
if (args[0] === 'status' && existsSync(dir + '/slow')) await Bun.sleep(5000);
const { code, stdout, stderr } = answerTailscale(dir, args, args[1] === 'set-raw' ? await Bun.stdin.text() : '');
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = code;
`,
  );
}

/**
 * What the fake `tailscale status --json` says: its backend's state, the machine's tailnet name,
 * whether HTTPS is on, the account it runs as and how many other devices the tailnet has (one).
 */
export interface TailscaleStatus {
  state: 'Running' | 'NeedsLogin' | 'Stopped';
  name: string;
  https: boolean;
  account?: string;
  others?: number;
  /** The machine's addresses in the tailnet. */
  ips?: string[];
}

export function tailscaleStatus(dir: string, s: TailscaleStatus) {
  const peers = Object.fromEntries(Array.from({ length: s.others ?? 1 }, (_, i) => [`nodekey:${i}`, { HostName: `phone-${i}` }]));
  writeFileSync(
    join(dir, 'status.json'),
    JSON.stringify({
      BackendState: s.state,
      Self: { DNSName: `${s.name}.`, UserID: 1, TailscaleIPs: s.ips ?? ['100.101.102.103', 'fd7a:115c:a1e0::1'] },
      CertDomains: s.https ? [s.name] : null,
      Peer: peers,
      User: { 1: { LoginName: s.account ?? 'owner@example.com' } },
    }),
  );
}

/** A speech recognition on this machine that hears `text` after `ms`, with the model it is meant to have. */
export const hearing = (text: string, ms = 0) => ({
  backend: 'parakeet' as ListenBackend,
  current: true,
  prepare: async () => {},
  fetch: async () => {},
  onCurrent: (_: () => void) => {},
  transcribe: async () => (await Bun.sleep(ms), { text, doubtful: false }),
});

/** A WAV of `seconds` of silence, mono 16-bit at `rate` (16 kHz, as a voice writes one). */
export function silentWav(seconds: number, rate = 16000) {
  return Buffer.from(wavBytes({ rate, samples: new Int16Array(Math.round(seconds * rate)) }));
}

/**
 * The voice of walkthroughs, for a test: each sentence it speaks is in `said` (with its language)
 * and lasts a second; `held` keeps it from speaking until `go`, so a test sees the order it takes;
 * a sentence with "mute" in it fails.
 */
export function fakeVoicing() {
  const said: string[] = [];
  const warmed: Language[] = [];
  let gate: { promise: Promise<void>; open: () => void } | undefined;
  /** What each clip says, by its file: what hearing it back hears. */
  const spoken = new Map<string, string>();
  const voicing = new Voicing({
    speak: async (text, out, language) => {
      if (gate) await gate.promise;
      if (/\bmute\b/i.test(text)) throw new Error('the voice failed\nno model');
      said.push(`${language}:${text}`);
      writeFileSync(out, silentWav(1));
      spoken.set(out.replace(/\.part\.wav$/, ''), text);
    },
    warm: (language) => void warmed.push(language),
    // hears each word a tenth of a second after the one before; a sentence with "deaf" in it not at all
    hear: async (wav) => {
      const text = spoken.get(wav) ?? '';
      if (/\bdeaf\b/i.test(text)) throw new Error('no recognition');
      return text.split(/\s+/).map((w, k): [string, number] => [` ${w}`, k / 10]);
    },
  });
  return {
    voicing,
    said,
    warmed,
    hold() {
      let open = () => {};
      const promise = new Promise<void>((r) => (open = r));
      gate = { promise, open };
    },
    go() {
      const g = gate;
      gate = undefined;
      g?.open();
    },
  };
}

/** A transcriber that hears nothing, for a server under test that takes no recordings. */
export const silent: Transcriber = { transcribe: async () => ({ text: '', doubtful: false }) };
