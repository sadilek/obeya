// How Obeya runs git: the binary it calls, here or in a workspace on another machine
// (`ssh://<host>/…`, see `hosts.ts`), and how a failure reads.

import { existsSync } from 'node:fs';
import { constants } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { messageOf } from '../core/text';
import { type GithubLogin, remote, TOKEN_HELPER, TOKEN_HELPER_ARGS } from './hosts';
import { failureText, spawnOutput } from './spawn';

export class WorkspaceError extends Error {
  constructor(
    message: string,
    readonly code: 'noWorkspace' | 'dirtyWorkspaces' | 'noSlot' | 'workspace' = 'workspace',
  ) {
    super(message);
  }
}

/**
 * The git binary. On macOS `/usr/bin/git` is a shim that asks xcrun for the real one on every
 * call, which more than doubles what a call costs; Obeya calls git often, so it asks once. On
 * Windows the `git` on the PATH is usually Git for Windows' `cmd\git.exe`, a launcher that starts
 * the real one as a second process: starting a process costs a lot there (a virus scanner looks at
 * each), so it is the real one in git's exec path, which finds its helpers (sh, ssh) by itself.
 */
export const GIT = gitBinary();

/**
 * Put first in every git call on this machine. On Windows, Git for Windows stops at paths longer
 * than 260 characters unless `core.longpaths` is on, and leaves the work half done: removing a
 * worktree with a deep `node_modules` takes it off git's list, fails on its folder ("Filename too
 * long") and leaves that on disk.
 */
const HERE = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];

function gitBinary(): string {
  if (process.platform === 'win32') {
    const r = Bun.spawnSync(['git', '--exec-path'], { stderr: 'ignore', windowsHide: true });
    const path = r.exitCode === 0 ? join(r.stdout.toString().trim(), 'git.exe') : '';
    return path && existsSync(path) ? path : 'git';
  }
  if (process.platform !== 'darwin' || Bun.which('git') !== '/usr/bin/git') return 'git';
  const r = Bun.spawnSync(['xcrun', '--find', 'git'], { stderr: 'ignore' });
  const path = r.exitCode === 0 ? r.stdout.toString().trim() : '';
  return path && existsSync(path) ? path : 'git';
}

/** The host of a workspace on another machine, as `remote` finds it; a host gone from the configuration is a workspace error. */
export function remoteWorkspace(path: string) {
  try {
    return remote(path);
  } catch (e) {
    throw new WorkspaceError(messageOf(e));
  }
}

/** How long a login read from git or gh is taken as it stands, before it is read again. */
export const LOGIN_TTL = 10 * 60_000;

/**
 * The login git has for what `input` names (`url=…`, or `protocol=…` and `host=…`), as `git
 * credential fill` in `cwd` finds it: the keychain, the credential manager, whatever the machine set
 * up, a repository's own helper too. Its fields by name (`username`, `password`); null where git has
 * none. Asks nobody: no terminal, no askpass program (an empty one ends git's search for one), no
 * dialog of Git Credential Manager; a keyring that opens one anyway is cut off. `git`: the program,
 * a stand-in in tests.
 */
export async function gitCredential(cwd: string, input: string, git = GIT): Promise<Map<string, string> | null> {
  const r = await spawnOutput([git, '-C', cwd, 'credential', 'fill'], {
    stdin: new Blob([`${input}\n\n`]),
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GCM_INTERACTIVE: 'never' },
    timeout: 15_000,
  });
  if (r.code !== 0) return null;
  const fields = r.stdout.split('\n').filter((l) => l.includes('='));
  return new Map(fields.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

/**
 * The GitHub login git uses for a repository here (`gitCredential` in its checkout, so the account
 * its own configuration picks), for its clones on a host; none for a remote not on HTTPS. Read in
 * the background, without the server waiting for git: from the start, and again once it is older
 * than `LOGIN_TTL`, the login read before standing meanwhile.
 */
export function githubToken(repoPath: string, remoteUrl: string | undefined, git = GIT): GithubLogin {
  const url = remoteUrl?.match(/^https:\/\/([^/]+)\//);
  let cached: { token: string | undefined; at: number } | undefined;
  let reading: Promise<void> | undefined;
  const read = () =>
    (reading ??= (async () => {
      const fields = await gitCredential(repoPath, `protocol=https\nhost=${url![1]}`, git).catch(() => null);
      cached = { token: fields?.get('password'), at: Date.now() };
    })().finally(() => (reading = undefined)));
  if (url) void read();
  const login: GithubLogin = () => {
    if (url && (!cached || Date.now() - cached.at >= LOGIN_TTL)) void read();
    return cached?.token;
  };
  login.ready = () => (url && !cached ? read() : Promise.resolve());
  return login;
}

/** What a git call answered: its exit code and its output, untrimmed. */
export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * A git call in the repository `repo` on this machine that takes commits from or brings them into the
 * workspace (or bare repository) `at`, which may be on another machine: there git here talks to
 * git there over the host's `ssh` (`SshHost.gitUrl`). `args`: the call with the address to use. Its
 * submodules are left alone: their addresses come from a commit, and `ext::` would run them.
 */
async function across(repo: string, at: string, service: 'upload-pack' | 'receive-pack', args: (address: string) => string[]): Promise<void> {
  const there = remoteWorkspace(at);
  const lost = await there?.host.pathKnown();
  const address = there ? there.host.gitUrl(there.path, service) : at;
  const r = lost ?? (await gitRun(repo, [...(there ? ['-c', 'protocol.ext.allow=always'] : []), ...args(address)]));
  if (r.code !== 0) throw failed(repo, args(at), { ...r, stdout: r.stdout.replaceAll(address, at), stderr: r.stderr.replaceAll(address, at) });
}

/** Fetches `refs` (branches, commits) of the workspace `at`, here or on another machine, into the repository `repo` on this one. */
export const fetchFrom = (repo: string, at: string, refs: string[], flags: string[] = []) =>
  across(repo, at, 'upload-pack', (address) => ['fetch', '--quiet', '--no-recurse-submodules', ...flags, address, ...refs]);

/** Pushes `refspecs` of the repository `repo` on this machine into the one at `at`, on another. */
export const pushInto = (repo: string, at: string, refspecs: string[]) => across(repo, at, 'receive-pack', (address) => ['push', '--quiet', '--no-verify', '--recurse-submodules=no', address, ...refspecs]);

/** The error of a git call that failed, naming the call and where it ran. */
const failed = (cwd: string, args: string[], r: GitResult) => new WorkspaceError(`git ${args.join(' ')} in ${cwd}: ${failureText(r)}`);

/**
 * The environment of a git call that may reach a remote (a fetch, a push) and that no one is there
 * to answer: a remote that asks for a password asks no one, and the call fails instead of waiting.
 */
export const NO_PROMPT = { GIT_TERMINAL_PROMPT: '0' };

/**
 * The GitHub logins of repositories on this machine, by the folders git runs in for them
 * (`useGitLogin`): a repository without one set has its entry too, with none, so that a folder
 * inside another's (a canvas's other repositories have their workspaces inside its first one's)
 * does not take the outer one's.
 */
const gitLogins: { root: string; host: string; login: GithubLogin | undefined }[] = [];

/**
 * git's calls that reach a remote, in `roots` on this machine (a repository's checkout, the folder
 * of its workspaces), log in to `host` over HTTPS as `login` from now on (a repository's GitHub
 * account, see `accountLogin`), or with the machine's own login where `login` is none or has no
 * token; returns what ends that.
 */
export function useGitLogin(roots: string[], host: string, login: GithubLogin | undefined): () => void {
  const added = roots.map((root) => ({ root: resolve(root), host, login }));
  gitLogins.push(...added);
  return () => {
    for (const a of added) {
      const i = gitLogins.indexOf(a);
      if (i >= 0) gitLogins.splice(i, 1);
    }
  };
}

/** git's commands that reach a remote, and so may need a login. */
const NETWORK = new Set(['fetch', 'push', 'pull', 'ls-remote', 'clone']);

/** git's own options that take their value as the next argument. */
const WITH_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']);

/**
 * The git command in `args`, after git's own options (`-c <name>=<value>`, `-C <path>`), and the
 * folder it runs in: `cwd`, moved by each `-C`.
 */
function commandOf(cwd: string, args: string[]): { command: string | undefined; dir: string } {
  let dir = resolve(cwd);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (WITH_VALUE.has(a)) {
      if (a === '-C' && args[i + 1]) dir = resolve(dir, args[i + 1]!);
      i++;
    } else if (!a.startsWith('-')) return { command: a, dir };
  }
  return { command: undefined, dir };
}

/** Whether `path` is `root` or inside it. */
export function inside(path: string, root: string): boolean {
  const r = relative(root, path);
  return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}

/**
 * What has a git call in `path` on this machine log in as the GitHub login set for the folder it is
 * in (`useGitLogin`): `TOKEN_HELPER` for that host alone, after an empty helper for it, so the
 * machine's helpers (gh's, which answers as gh's active account; the keychain, which would keep the
 * token) are neither asked nor told, and a remote another host answers (a fork elsewhere, a URL
 * rewritten by the repository's configuration) never gets the token. None where no login is set
 * there, or it has no token.
 */
async function loginFor(path: string): Promise<{ args: string[]; env: Record<string, string> } | null> {
  const set = gitLogins.filter((l) => inside(path, l.root)).sort((a, b) => b.root.length - a.root.length)[0];
  if (!set?.login) return null;
  await set.login.ready?.().catch(() => {});
  const token = set.login();
  if (!token) return null;
  const key = `credential.https://${set.host}.helper`;
  return { args: ['-c', `${key}=`, '-c', `${key}=${TOKEN_HELPER[1]}`], env: { GH_TOKEN: token } };
}

/**
 * `git` in `cwd` without blocking the server, with its exit code: the one runner the others are
 * built on. `cwd` may be a workspace on another machine (`ssh://<host>/…`), where git runs over SSH
 * with the repository's GitHub login; on this machine, a call that reaches a remote logs in as the
 * login set for its folder (`useGitLogin`). `env` (on top of the server's) applies on this machine
 * only. `stdin`: the call's input; `timeout`: how long it may take, in ms.
 */
export async function gitRun(cwd: string, args: string[], o: { env?: Record<string, string>; stdin?: string; timeout?: number } = {}): Promise<GitResult> {
  const there = remoteWorkspace(cwd);
  if (there) return there.host.run(['git', ...TOKEN_HELPER_ARGS, '-C', there.path, ...args], { cwd: there.path, ...(o.stdin !== undefined ? { input: o.stdin } : {}), ...(o.timeout ? { timeout: o.timeout } : {}) });
  const call = gitLogins.length ? commandOf(cwd, args) : undefined;
  const login = call && NETWORK.has(call.command ?? '') ? await loginFor(call.dir) : null;
  const env = login ? { ...o.env, ...login.env } : o.env;
  const run = () =>
    spawnOutput([GIT, ...HERE, '-C', cwd, ...(login?.args ?? []), ...args], {
      ...(o.stdin !== undefined ? { stdin: new Blob([o.stdin]) } : {}),
      ...(env ? { env: { ...process.env, ...env } } : {}),
      ...(o.timeout ? { timeout: o.timeout } : {}),
    });
  const started = { dir: commandOf(cwd, args).dir };
  running.add(started);
  try {
    return await (process.platform === 'win32' ? pastConfigRace(args, run) : run());
  } finally {
    running.delete(started);
  }
}

/** `gitRun`'s calls on this machine that have not ended, each with the folder it runs in. */
const running = new Set<{ dir: string }>();

/** Whether a git call of Obeya's own (`gitRun`) runs in `dir` or a folder inside it now: on Windows that keeps `dir` from moving. */
export const gitRunsIn = (dir: string): boolean => [...running].some((r) => inside(r.dir, dir));

/**
 * Whether the git call `args` failed only because another git was replacing the repository's
 * configuration at that moment, which every deleted branch does, and every one made that tracks
 * another. On Windows the file cannot be opened for that instant: in a clone where branches came and
 * went without a pause, up to 0.7 % of the calls failed on GitHub's runner (2026-12-16). git gives up
 * before it has done anything, so the call can run again; `fetch` from such a repository adds a line
 * of its own. `config` and `remote` go on without the file and answer that nothing is set there.
 */
function configBusy(args: string[], r: GitResult): boolean {
  if (r.code === 0 || r.stdout) return false;
  const lines = r.stderr.split(/\r?\n/).filter(Boolean);
  if (!lines.some((l) => CONFIG_UNREADABLE.test(l))) return false;
  return ['config', 'remote'].includes(commandOf('.', args).command ?? '') || (lines.includes(CONFIG_FATAL) && lines.every((l) => CONFIG_UNREADABLE.test(l) || l === CONFIG_FATAL || l === FETCH_CUT_OFF));
}
const CONFIG_UNREADABLE = /^warning: unable to access '[^']*config(\.worktree)?': Permission denied$/;
const CONFIG_FATAL = 'fatal: unknown error occurred while reading the configuration files';
const FETCH_CUT_OFF = 'fatal: expected flush after capabilities';

/** The pauses before a call that met `configBusy` runs again, in ms; a file that stays unreadable fails after the last. */
const CONFIG_RACE_PAUSES = [10, 25, 50, 100];

/** Runs the git call `args` by `run`, again where it met `configBusy`. */
export async function pastConfigRace(args: string[], run: () => Promise<GitResult>): Promise<GitResult> {
  for (const pause of CONFIG_RACE_PAUSES) {
    const r = await run();
    if (!configBusy(args, r)) return r;
    await new Promise((done) => setTimeout(done, pause));
  }
  return run();
}

/**
 * `git` without blocking the server while it runs, its output trimmed; throws where it fails.
 * Landing approved work fetches, rebases and pushes, over the network seconds in which the server
 * would answer nothing else.
 */
export async function gitAsync(cwd: string, ...args: string[]): Promise<string> {
  const r = await gitRun(cwd, args);
  if (r.code !== 0) throw failed(cwd, args, r);
  return r.stdout.trim();
}

/**
 * `git` in `cwd` without blocking, its output trimmed; null where git fails (no repository there, a
 * ref that does not exist) or cannot be run there.
 */
export async function gitTry(cwd: string, ...args: string[]): Promise<string | null> {
  const r = await gitAsked(cwd, args).catch(() => null);
  return r?.code === 0 ? r.stdout.trim() : null;
}

/** `gitRun` for a call whose failure the caller may take for an answer: one git did not answer counts (`gitUnanswered`). */
async function gitAsked(cwd: string, args: string[]): Promise<GitResult> {
  try {
    const r = await gitRun(cwd, args);
    // git's own exit codes end at 129: beyond them it did not start, crashed or was ended
    if (r.code < 0 || r.code > 129) unanswered++;
    return r;
  } catch (e) {
    unanswered++;
    throw e;
  }
}

/** The git directory the worktree `cwd` commits into, outside the worktree itself; undefined for a clone. */
export async function gitCommonDir(cwd: string): Promise<string | undefined> {
  const r = await gitRun(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 30_000 }).catch(() => null);
  const common = r?.code === 0 ? r.stdout.trim() : '';
  return common && !inside(common, remoteWorkspace(cwd)?.path ?? resolve(cwd)) ? common : undefined;
}

let unanswered = 0;

/** How many calls of `gitTry` and the yes-or-no questions (`isAncestor`) came back without an answer of git's (a process the system did not start, say): what was read meanwhile may not hold. */
export const gitUnanswered = () => unanswered;

/**
 * What a git call whose exit code 1 is an answer (no) answered: whether it exited 0. Where it failed
 * otherwise, `unsure` where given, else it throws.
 */
async function yesOrNo(cwd: string, args: string[], unsure?: boolean): Promise<boolean> {
  const r = await gitAsked(cwd, args);
  if (r.code === 0 || r.code === 1) return r.code === 0;
  if (unsure !== undefined) return unsure;
  throw failed(cwd, args, r);
}

/**
 * Runs `step`, git work that adds a worktree (or otherwise reads the repository's list of worktrees),
 * again where it failed only because git was adding another worktree to the same repository at that
 * moment: git reads that one's entry before it is fully written and gives up ("failed to read
 * .git/worktrees/…/commondir"), as when a project's workstreams start together. `step` begins anew,
 * so it has to be one that can: one that checks first what an earlier attempt left (a branch it made).
 */
export async function pastWorktreeRace<T>(step: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step();
    } catch (e) {
      if (attempt >= WORKTREE_RACE_ATTEMPTS || !WORKTREE_RACE.test(e instanceof Error ? e.message : String(e))) throw e;
      await new Promise((r) => setTimeout(r, 50 * attempt));
    }
  }
}
const WORKTREE_RACE = /failed to read \S*worktrees[\\/][^\\/\s]+[\\/](commondir|gitdir)\b/;
const WORKTREE_RACE_ATTEMPTS = 5;

/**
 * Whether commit `a` is an ancestor of `b` in `cwd`. Where git cannot tell (an unknown commit, a
 * broken repository) it is `unsure` where the caller gives what that means for it, else it throws.
 */
export const isAncestor = (cwd: string, a: string, b: string, unsure?: boolean): Promise<boolean> => yesOrNo(cwd, ['merge-base', '--is-ancestor', a, b], unsure);

/** Whether `cwd` has the commit `c`. Throws where git cannot tell (a broken repository, a configuration it cannot read). */
export const hasCommit = (cwd: string, c: string): Promise<boolean> => yesOrNo(cwd, ['rev-parse', '--verify', '--quiet', `${c}^{commit}`]);

/**
 * The names a git call lists separated by NUL (`-z`), as they are: a name with a tab or a space at
 * its end is no other file's. Throws where it fails.
 */
export async function gitNames(cwd: string, args: string[]): Promise<string[]> {
  const r = await gitRun(cwd, args);
  if (r.code !== 0) throw failed(cwd, args, r);
  return r.stdout.split('\0').filter(Boolean);
}

/**
 * `git` in `cwd` on this machine, the caller waiting: for scripts, tests and startup. With the
 * environment as it is now: on Windows each check reads PATH afresh (path.ts).
 */
export function git(cwd: string, ...args: string[]): string {
  const run = (): GitResult => {
    const r = Bun.spawnSync([GIT, ...HERE, '-C', cwd, ...args], { env: process.env, stderr: 'pipe' });
    // a git that a signal ended has no exit code here: the one `gitRun` gets for it, 128 and the signal's number
    const { signalCode: signal = 0 } = r;
    const code = r.exitCode ?? 128 + (typeof signal === 'number' ? signal : constants.signals[signal]);
    return { code, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  };
  let r = run();
  if (process.platform === 'win32')
    for (const pause of CONFIG_RACE_PAUSES) {
      if (!configBusy(args, r)) break;
      Bun.sleepSync(pause);
      r = run();
    }
  if (r.code !== 0) throw failed(cwd, args, r);
  return r.stdout.trim();
}

/** `git` in `cwd`, or null where it fails (no repository there, a ref that does not exist). */
export function gitOrNull(cwd: string, ...args: string[]): string | null {
  try {
    return git(cwd, ...args);
  } catch {
    return null;
  }
}

/** Put before a git command that makes a commit of Obeya's own, with no identity of the owner's. */
export const AS_OBEYA = ['-c', 'user.name=Obeya', '-c', 'user.email=obeya@localhost'];

/**
 * Put before a git command that only looks (`status`, `diff` against the working tree): git then
 * refreshes the index in memory without writing it. Writing it takes git's index lock, and a git
 * command that needs the lock meanwhile (a commit or checkout of the owner's or an agent's, Obeya's
 * own landing) fails. `diff` heeds only its own setting, and so names a file whose timestamps alone
 * changed as well (`worktreeNames`); its patches leave such a file out.
 */
export const LOOK = ['--no-optional-locks', '-c', 'diff.autoRefreshIndex=false'];
