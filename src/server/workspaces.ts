// Where a card's worker works, and how approved work lands.
//
// `clones`: a pool of full clones per canvas, leased one card at a time (for repositories with tools
// that break in worktrees, or one app per clone), here and on other machines; a new card
// takes a clone on the first machine whose busy workers leave it a slot (design: Hosts). `worktrees`: one worktree of the Obeya checkout per card,
// created on start, as many in parallel as there are cards unless the repository has slots; kept
// across stop and restart until the card's work has landed.

import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, statSync } from 'node:fs';
import { readFile, realpath, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type CardDiff, cardDiff } from '../core/diff';
import type { BlockedClone, LostWork, PoolHost, WorkspaceShortage } from '../core/types';
import type { Store } from './db';
import { type GithubLogin, HostError, hostName, LOST, onHost, remote, sh as shWord, type SshHost, TOKEN_HELPER, TOKEN_HELPER_ARGS } from './hosts';
import { runAppCommand, type TrustedProgram } from './app-command';
import { endProcessesIn } from './folder-processes';
import { messageOf } from '../core/text';
import { oneAtATime, shared } from '../core/one-at-a-time';
import { failureText, NOT_STARTED } from './spawn';
import { demoFile } from './demo-files';
import { sameRemote } from './repo';
import { branchSetting, type Branches, CARD_BRANCH, detectBranch, readBranches } from './branches';
import { AS_OBEYA, fetchFrom, GIT, gitAsync, gitNames, gitRun, gitTry, hasCommit, isAncestor, LOOK, NO_PROMPT, pastWorktreeRace, pushInto, remoteWorkspace, WorkspaceError } from './git';

/** A restored card's branch is no longer in the clone it takes back (`retake`). */
export class BranchGone extends WorkspaceError {}

export interface LandProblem {
  code: 'landDirty' | 'landConflict' | 'landEmpty' | 'landCheckout' | 'landMerge' | 'landPush' | 'land';
  /** Whether the worker can fix it; otherwise it is the owner's (local changes in the Obeya checkout in the way, a push turned away). */
  worker: boolean;
  detail: string;
  files?: string[];
}

/**
 * Work that landed: the default branch (of the Obeya checkout, or of `origin` when pushed) moved
 * from `from` to `to`. `switched` says where the Obeya checkout stood before Obeya put it back on
 * the default branch for the landing (on `branch`, or a detached `HEAD` at `commit`), and how many
 * commits there the default branch still lacks after it.
 */
export interface Landed {
  from: string;
  to: string;
  switched?: { branch: string | null; commit: string; commits: number };
  /**
   * Where the landing was to push the default branch (`branch`) to `origin` too: why `origin`
   * refused it, where it did (`pushRefusal`), and whether because `origin`'s branch has commits the
   * local one lacks (`moved`).
   */
  pushed?: { branch: string; problem?: string; moved?: true };
}

/**
 * A pull of the remote's default branch into the checkout (`Workspaces.pullMain`): where it moved,
 * and where it rebased the local branch's unpushed commits, each of them by its new commit
 * (`rewrites`).
 */
export interface Pulled extends Landed {
  rewritten?: Rewritten;
}

/**
 * Where pulling the remote's default branch into the checkout stops on a conflict: at `commit`
 * (with its `subject`) of the local default branch's `unpushed` commits, in `files`.
 */
export interface PullClash {
  commit: string;
  subject: string;
  files: string[];
  unpushed: number;
}

/** A pull that stopped on a conflict, taken back: where the local default branch stood (`main`) and the remote's commit it was to go onto (`upstream`). */
export interface PullStopped extends PullClash {
  main: string;
  upstream: string;
}

/** Whether a workspace may be there, without asking its host: for one on another machine, the git call that follows finds out. */
function mayExist(path: string): boolean {
  try {
    return !!remote(path) || existsSync(path);
  } catch {
    return false;
  }
}

/**
 * Whether a workspace's directory exists, here or on its host (where an unreachable host counts as
 * no); without blocking the server, since for a workspace on another machine it asks over SSH.
 */
/** Where git keeps the worktree at `ws` on its list (`.git/worktrees/<name>` of its repository), as the worktree's `.git` file names it; null for a folder that is no worktree. */
async function worktreeAdmin(ws: string): Promise<string | null> {
  const text = await readFile(join(ws, '.git'), 'utf8').catch(() => null);
  const dir = text?.match(/^gitdir: (.+)$/m)?.[1]?.trim();
  if (!dir) return null;
  // a relative one (`worktree.useRelativePaths`) is relative to the folder as git sees it, its links resolved
  return isAbsolute(dir) ? dir : resolve(await realpath(ws).catch(() => ws), dir);
}

async function existsAsync(path: string): Promise<boolean> {
  const there = remoteWorkspace(path);
  return there ? (await there.host.run(['test', '-e', there.path])).code === 0 : existsSync(path);
}

/** `git diff` as Obeya shows it to the owner: plain, with renames found and file names unquoted. */
const DIFF = [...LOOK, '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '-M'];

/** How many new files not yet added a branch's diff shows; a worker's stray build output should not flood it. */
const NEW_FILES_SHOWN = 200;

/** How many of a branch's changed files the Coordinator learns the changed lines of (`changes`). */
const CHANGES_LISTED = 200;

/**
 * `files` as git pathspecs, each name as it is (`:(literal)`), in batches a command line holds:
 * Windows takes about 32,000 characters, which 200 long paths exceed.
 */
function pathspecBatches(files: string[]): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let length = 0;
  for (const f of files) {
    if (batch.length && length + f.length + 12 > 24_000) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(`:(literal)${f}`);
    length += f.length + 12;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

/** The files git does not track and does not ignore in the workspace `ws`, by their names as they are. */
const untracked = (ws: string) => gitNames(ws, ['ls-files', '-z', '--others', '--exclude-standard']);

/** The paths `git status --porcelain -z` names (`XY path`, unquoted, each ended by NUL), a rename's or copy's new one. */
export function statusPaths(out: string): string[] {
  const files: string[] = [];
  const entries = out.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (!e) continue;
    files.push(e.slice(3));
    // the path it came from follows
    if (e[0] === 'R' || e[0] === 'C') i++;
  }
  return files;
}

/**
 * What `git diff --name-only <args> <base>` names in the working tree at `ws`, without writing its
 * index (`LOOK`). Refreshing nothing, git also names each file whose timestamps alone changed (one a
 * formatter wrote back as it was, say); where the index differs from `base` too, the file stays,
 * the rest git tells apart by their content, which `--numstat` compares.
 */
export async function worktreeNames(ws: string, base: string, args: string[] = []): Promise<string[]> {
  const names = (more: string[]) => gitNames(ws, [...LOOK, '-c', 'core.quotePath=false', 'diff', '-z', ...more]);
  const [all, indexed] = await Promise.all([names(['--name-only', ...args, base]), names(['--name-only', '--cached', ...args, base])]);
  const staged = new Set(indexed);
  const unsure = all.filter((f) => f && !staged.has(f));
  const changed = new Set<string>();
  // `added<TAB>deleted<TAB>path`, only where the content differs
  for (const batch of pathspecBatches(unsure)) for (const line of await names(['--numstat', '--no-renames', base, '--', ...batch])) changed.add(line.slice(line.indexOf('\t', line.indexOf('\t') + 1) + 1));
  return all.filter((f) => f && (staged.has(f) || changed.has(f)));
}

/** The whole diff from `base` to `to` (a commit; the working tree when left out), as `git diff` has it. */
export function gitDiff(cwd: string, base: string, to?: string): Promise<string> {
  return gitAsync(cwd, ...DIFF, base, ...(to ? [to] : []));
}

/**
 * The commit of the checkout `repo`'s main branch `base` in its clone `ws`, fetched from the checkout
 * unless a branch of the clone (`refs`) stands on it already: the clone's work started from it, say,
 * and main has not moved since. A fetch from a path starts `git-upload-pack` through a shell, on
 * Windows seconds under load.
 */
async function mainInClone(repo: string, ws: string, base: string, refs: Branches | null): Promise<string> {
  const commit = await gitTry(repo, 'rev-parse', '--verify', '-q', `refs/heads/${base}^{commit}`);
  if (!commit) {
    if (hostName(ws) !== null) throw new WorkspaceError(`the checkout ${repo} has no branch ${base}`);
    // the fetch tells what is wrong
    await gitAsync(ws, 'fetch', '--quiet', repo, `refs/heads/${base}`);
    return gitAsync(ws, 'rev-parse', 'FETCH_HEAD');
  }
  if (!refs || ![...refs.local.values(), ...refs.remote.values()].includes(commit)) await giveCommits(repo, ws, commit);
  return commit;
}

/** The ref under which a clone on another machine holds the commit the checkout gave it last (`giveCommits`): Obeya's, no work of a card's. */
const GIVEN = 'refs/obeya/given';

/** Brings commits of the checkout `repo` into the clone `ws`: fetched there from the checkout's path, or pushed to a clone on another machine, which cannot reach it. */
async function giveCommits(repo: string, ws: string, ...commits: string[]): Promise<void> {
  if (hostName(ws) === null) return void (await gitAsync(ws, 'fetch', '--quiet', repo, ...commits));
  for (const c of commits) await pushInto(repo, ws, [`+${c}:${GIVEN}`]);
}

/** How long a push after a landing may take before it counts as refused: a remote that does not answer holds up the landings behind it. */
const PUSH_TIMEOUT_MS = 2 * 60_000;

/**
 * Why a remote refused a push, from what git said: the remote's own words (a protected branch, say)
 * and git's reason for the ref, without the command and paths around them, for the owner to read on
 * the card; `moved` where the remote's branch has commits the pushed one lacks.
 */
export function pushRefusal(said: string): { problem: string; moved?: true } {
  const remote = [...said.matchAll(/^remote: ?(.*)$/gm)].map((m) => m[1]!.trim()).filter(Boolean);
  const reason = said.match(/\[(?:remote )?rejected\][^\n(]*\(([^)\n]+)\)/)?.[1];
  const moved = !!reason && /fetch first|non-fast-forward/.test(reason);
  const lines = said.split('\n').map((l) => l.trim()).filter(Boolean);
  const why = reason && !moved ? (remote.length ? `(${reason})` : reason) : '';
  const problem = [...remote, why].filter(Boolean).join(' ') || lines.findLast((l) => /^(fatal|error):/.test(l)) || lines.at(-1) || 'git push failed';
  return { problem, ...(moved ? { moved: true as const } : {}) };
}

/**
 * The patch id of the change from `a` to `b` (`git patch-id --stable`): the same for the same
 * change, whatever commits make it; empty where they do not differ. Throws where git fails: read
 * as "no such change", a failed call would take back a rebase-merged PR's last commit alone.
 */
async function patchId(ws: string, a: string, b: string): Promise<string> {
  const diff = await gitRun(ws, ['diff', '--no-color', '--full-index', a, b]);
  if (diff.code !== 0) throw new WorkspaceError(`git diff ${a} ${b} in ${ws}: ${failureText(diff)}`);
  if (!diff.stdout.trim()) return '';
  const id = await gitRun(ws, ['patch-id', '--stable'], { stdin: diff.stdout });
  if (id.code !== 0) throw new WorkspaceError(`git patch-id in ${ws}: ${failureText(id)}`);
  return id.stdout.trim().split(/\s/)[0] ?? '';
}

/**
 * Where work a pull request brought onto the default branch starts, as the merge put it there:
 * the commit before the change of `head` (the PR's head as merged) on the first-parent line below
 * `commit`. A squash or a merge commit brings it as one commit; a rebase merge as several, whose
 * last the forge names. Read where the head can be had (fetched from `origin`); else `base` stands.
 */
async function mergedBase(ws: string, l: { base: string; commit: string; head?: string }): Promise<string> {
  if (!l.head) return l.base;
  // a git call that never ran is no answer: read as one, it would take back the last commit alone
  const ran = (r: { code: number; stdout: string; stderr: string }, what: string) => {
    if (r.code === NOT_STARTED) throw new WorkspaceError(`${what} in ${ws}: ${failureText(r)}`);
    return r;
  };
  if (!(await hasCommit(ws, l.head))) ran(await gitRun(ws, ['fetch', '--quiet', 'origin', l.head]), 'git fetch');
  if (!(await hasCommit(ws, l.head))) return l.base;
  const forked = ran(await gitRun(ws, ['merge-base', l.head, `${l.commit}^1`]), 'git merge-base');
  const fork = forked.code === 0 ? forked.stdout.trim() : null;
  const want = fork && (await patchId(ws, fork, l.head));
  if (!want) return l.base;
  const line = (await gitAsync(ws, 'rev-list', '--first-parent', '--max-count=50', `${l.commit}^1`)).split('\n').filter(Boolean);
  for (const at of line) if ((await patchId(ws, at, l.commit)) === want) return at;
  return l.base;
}

/**
 * The commits of the card's branch `branch` (null: none checked out) in `ws` that are its own, the
 * newest first, each with its parents (`rev-list --parents`): those from `at` (the commit `head`)
 * down to `main`, where it left the main branch, that no branch but a card's holds, and below them
 * those made in the card's workspace, whatever branch holds them too.
 */
async function ownCommits(ws: string, at: string, branch: string | null, head: string, main: string): Promise<string[]> {
  const line = async (...args: string[]) => (await gitAsync(ws, 'rev-list', '--first-parent', '--parents', ...args)).split('\n').filter(Boolean);
  // the card's branch here and in remotes, whatever its name
  const cards = [`${CARD_BRANCH}*`, ...(branch ? [branch] : [])];
  const own = await line(at, '--not', main, ...cards.map((b) => `--exclude=${b}`), '--branches', ...cards.map((b) => `--exclude=*/${b}`), '--remotes');
  const fork = own.length ? own.at(-1)!.split(' ')[1] : head;
  if (!fork || fork === main) return own;
  const held = await line(fork, '--not', main);
  if (!held.length) return own;
  const made = await madeHere(ws, branch);
  for (const c of held) {
    if (!made.has(c.split(' ')[0]!)) break;
    own.push(c);
  }
  return own;
}

/** What git's reflog calls an entry whose commit was made there, not one that was there before (a checkout, a reset, a fast-forward). */
const MADE = /^(commit|revert|am|cherry-pick)\b|^(merge|pull)\b(?!.*\(\w+\)$)|\((pick|squash|fixup|reword|edit|continue|merge)\)$/;

/** In the configuration of a clone, under a card's branch that came from another clone: where its own commits started and ended there (`keepOwn`). Goes with the branch, and follows its renaming. */
const ownKey = (branch: string) => `branch.${branch}.obeyaOwn`;

/**
 * The commits made in the workspace `ws` on the card's branch `branch`, as git's reflogs tell: the
 * branch's own, and the workspace's since the branch is there (the single commits of a rebase, those
 * made on another branch of the worker's and merged in), which in a clone goes back to earlier cards.
 * With them, those made in the clone the branch came from. Empty where git keeps no reflog.
 */
async function madeHere(ws: string, branch: string | null): Promise<Set<string>> {
  const log = async (ref: string) =>
    ((await gitTry(ws, 'log', '-g', '--date=unix', '--format=%H%x00%gd%x00%gs', ref, '--')) ?? '').split('\n').flatMap((l) => {
      const [commit, when, what] = l.split('\0');
      return commit && what !== undefined ? [{ commit, at: Number(when!.match(/@\{(\d+)\}$/)?.[1]), what }] : [];
    });
  const [here, its, from] = await Promise.all([log('HEAD'), branch ? log(`refs/heads/${branch}`) : [], branch ? gitTry(ws, 'config', '--get', ownKey(branch)) : null]);
  const since = its.at(-1)?.at ?? 0;
  const made = new Set<string>();
  for (const e of [...its, ...here.filter((e) => e.at >= since)]) {
    const [action, what] = [e.what.split(': ', 1)[0]!, e.what.slice(e.what.indexOf(': ') + 2)];
    if (MADE.test(action) && (action.startsWith('commit') || !/^fast-forward$/i.test(what))) made.add(e.commit);
  }
  const [start, end] = from?.split(' ') ?? [];
  if (start && end) for (const c of ((await gitTry(ws, 'rev-list', '--first-parent', end, '--not', start)) ?? '').split('\n')) if (c) made.add(c);
  return made;
}

/**
 * Notes in the clone `to` which commits of the card's branch, fetched there from the clone `from`,
 * are its own: a fetch takes no reflog along. `main`: the main branch as `from` has it. Where git
 * cannot tell, the card's change is measured without it.
 */
async function keepOwn(from: string, to: string, branch: string, main: string): Promise<void> {
  const ref = `refs/heads/${branch}`;
  try {
    const [head, fork] = await Promise.all([gitAsync(from, 'rev-parse', ref), gitAsync(from, 'merge-base', ref, main)]);
    const start = (await ownCommits(from, ref, branch, head, fork)).at(-1)?.split(' ')[1];
    if (start) await gitAsync(to, 'config', ownKey(branch), `${start} ${head}`);
  } catch (e) {
    console.error(`the own commits of ${branch} in ${from}:`, messageOf(e));
  }
}

/** The landing under way per Obeya checkout: landings of one repository run one after the other. */
const landings = new Map<string, Promise<unknown>>();

/**
 * Puts the branch's whole change onto `upstream` as one commit, if it merges cleanly there; the
 * commits' messages are kept in order, their trailers once at the end. Returns whether it did.
 */
async function squashOnto(ws: string, upstream: string): Promise<boolean> {
  let tree: string;
  try {
    // exits non-zero on a conflict
    tree = (await gitAsync(ws, 'merge-tree', '--write-tree', upstream, 'HEAD')).split('\n')[0]!;
  } catch {
    return false;
  }
  const trailers: string[] = [];
  // without the commits the rebase drops, whose change is upstream already
  const bodies = (await gitAsync(ws, 'log', '--reverse', '--cherry-pick', '--right-only', '--format=%B%x00', `${upstream}...HEAD`))
    .split('\0')
    .map((m) =>
      m
        .split('\n')
        .filter((line) => !(/^[\w-]+-by: /i.test(line) && trailers.push(line)))
        .join('\n')
        .trim(),
    )
    .filter(Boolean);
  const message = [...bodies, [...new Set(trailers)].join('\n')].filter(Boolean).join('\n\n');
  const commit = await gitAsync(ws, 'commit-tree', tree, '-p', await gitAsync(ws, 'rev-parse', upstream), '-m', message);
  await gitAsync(ws, 'reset', '--quiet', '--hard', commit);
  return true;
}

/**
 * Merges the workspace's branch into the commit `upstream` with a merge commit, the branch as it
 * is, if it merges cleanly; else the conflict, the branch then as it was.
 */
async function mergeOnto(ws: string, upstream: string, base: string): Promise<LandProblem | null> {
  const m = await gitRun(ws, ['merge-tree', '--write-tree', '--name-only', '--no-messages', upstream, 'HEAD']);
  if (m.code === 1) {
    const files = m.stdout.trim().split('\n').slice(1).filter(Boolean);
    // the commit itself: the workspace's own copy of the branch may be behind it
    const at = upstream.slice(0, 12);
    return { code: 'landConflict', worker: true, files, detail: `merging your branch into ${base} (at ${at}) conflicts${files.length ? ` in ${files.join(', ')}` : ''}: merge that commit into your branch (git merge ${at}) and resolve it there` };
  }
  if (m.code !== 0) throw new WorkspaceError(`git merge-tree: ${failureText(m)}`);
  const branch = await gitAsync(ws, 'branch', '--show-current');
  const commit = await gitAsync(ws, 'commit-tree', m.stdout.trim().split('\n')[0]!, '-p', upstream, '-p', 'HEAD', '-m', `Merge branch '${branch}' into ${base}`);
  await gitAsync(ws, 'reset', '--quiet', '--hard', commit);
  return null;
}

/**
 * Brings the workspace's branch onto `upstream`. A branch that builds on it already stays as it is.
 * One with merge commits merges into it (`mergeOnto`): a rebase would flatten them, or rewrite
 * the commits they merged in. Any other is rebased, or squashed there when only the replay of its
 * commits conflicts. Returns the conflict if none of it works, the branch then as it was.
 */
async function rebaseOnto(ws: string, onto: string, base: string): Promise<LandProblem | null> {
  // one commit throughout: a branch name may move while it lands (a commit made on main meanwhile)
  const upstream = await gitAsync(ws, 'rev-parse', '--verify', `${onto}^{commit}`);
  if (await isAncestor(ws, upstream, 'HEAD', false)) return null;
  if (await gitAsync(ws, 'rev-list', '--merges', '--max-count=1', `${upstream}..HEAD`)) return mergeOnto(ws, upstream, base);
  try {
    await gitAsync(ws, 'rebase', '--quiet', upstream);
    return null;
  } catch (e) {
    const files = (await gitAsync(ws, ...LOOK, 'diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean);
    await gitAsync(ws, 'rebase', '--abort');
    // replayed one by one, the commits may conflict where the change as a whole does not
    if (await squashOnto(ws, upstream)) return null;
    return {
      code: 'landConflict',
      worker: true,
      files,
      detail: `rebase onto ${base} failed${files.length ? `; conflicts in ${files.join(', ')}` : ''}: ${messageOf(e)}`,
    };
  }
}

/**
 * Brings the workspace's committed branch onto `upstream` (`base` itself, or the commit it stands at
 * where the workspace has it from elsewhere) as `rebaseOnto` does: what stands in the way of landing
 * it, or null once it is ready. `upstream` names it once the workspace has it (fetched, say).
 */
async function rebased(ws: string, base: string, upstream: () => Promise<string>): Promise<LandProblem | null> {
  if (await gitAsync(ws, ...LOOK, 'status', '--porcelain')) return { code: 'landDirty', worker: true, detail: 'uncommitted changes in the workspace' };
  const onto = await upstream();
  const conflict = await rebaseOnto(ws, onto, base);
  if (conflict) return conflict;
  if ((await gitAsync(ws, 'rev-list', '--count', `${onto}..HEAD`)) === '0') return { code: 'landEmpty', worker: true, detail: 'the branch has no commits' };
  return null;
}

/** The merge, rebase or cherry-pick under way in the checkout at `repo`, if one is. */
async function underway(repo: string): Promise<string | null> {
  const busy = await Promise.all(['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD'].map((r) => gitAsync(repo, 'rev-parse', '-q', '--verify', r).then(() => r, () => null)));
  const ref = busy.find(Boolean);
  return ref ? ref.split('_')[0]!.toLowerCase().replace('cherry', 'cherry-pick') : null;
}

/**
 * Puts the Obeya checkout at `repo`, found on `on` (a branch, or empty for a detached `HEAD`),
 * back on `base` for a landing, where nothing there would be lost or carried along: no
 * uncommitted or untracked files, no merge or rebase under way, and a detached `HEAD` on a
 * commit some ref holds. Otherwise the worker hears what is there, since it is most often work an
 * agent did in the checkout instead of its workspace. Returns where the checkout was.
 */
async function backOnBase(repo: string, base: string, on: string): Promise<LandProblem | { branch: string | null; commit: string }> {
  const at = on ? `branch ${on}` : 'a detached HEAD';
  const blocked = (why: string, files?: string[]): LandProblem => ({
    code: 'landCheckout',
    worker: true,
    ...(files ? { files } : {}),
    detail:
      `the Obeya checkout (${repo}) is on ${at}, not on ${base}, and ${why}. Obeya puts it back on ${base} by itself only where everything there is committed. ` +
      `If that is your work, done there instead of in your workspace, carry it into your branch and leave the checkout clean (on ${on || base}, as you found it, or on ${base}); if it is not yours, it is the owner's: ask them.`,
  });
  const busy = await underway(repo);
  if (busy) return blocked(`a ${busy} is under way there`);
  // untrimmed: a line's first column may be a space
  const status = await gitRun(repo, [...LOOK, '-c', 'core.quotePath=false', 'status', '--porcelain']);
  if (status.code !== 0) throw new WorkspaceError(`git status in ${repo}: ${failureText(status)}`);
  const files = status.stdout.split('\n').filter(Boolean).map((l) => l.slice(3));
  if (files.length) return blocked(`has uncommitted changes (${[...files.slice(0, 10), ...(files.length > 10 ? [`${files.length - 10} more`] : [])].join(', ')})`, files);
  const head = await gitAsync(repo, 'rev-parse', '--short', 'HEAD');
  if (!on && !(await gitAsync(repo, 'for-each-ref', '--count=1', '--contains', 'HEAD', '--format=%(refname)'))) return blocked(`its commit ${head} is on no branch, so switching would leave it behind`);
  await gitAsync(repo, 'switch', '--quiet', base);
  return { branch: on || null, commit: head };
}

/** Puts the Obeya checkout at `repo` back on `base` (`backOnBase`) where it is on another branch; null where it is on `base`. */
async function ensureOnBase(repo: string, base: string): Promise<LandProblem | { branch: string | null; commit: string } | null> {
  const on = await gitAsync(repo, 'branch', '--show-current');
  return on !== base ? backOnBase(repo, base, on) : null;
}

/** Fetches `origin`'s `base` into the checkout at `repo`; its commit. */
async function fetchedMain(repo: string, base: string): Promise<string> {
  await gitAsync(repo, 'fetch', '--quiet', 'origin', base);
  return gitAsync(repo, 'rev-parse', 'FETCH_HEAD');
}

/** Deletes `branch` in `repo` where it is there: `-d` only once it is merged, `-D` whatever it holds. */
async function deleteBranch(repo: string, branch: string, flag: '-d' | '-D') {
  if (await gitAsync(repo, 'branch', '--list', branch)) await gitAsync(repo, 'branch', '--quiet', flag, branch);
}

/**
 * How `pullMain` pulls `origin`'s `base` into the checkout: the owner's way where their git
 * configuration sets one (`pull.rebase`, `pull.ff`, `branch.<base>.rebase`), else as git does where
 * nothing diverged (a fast-forward, which local changes outside it survive), and rebased where the
 * local `base` has commits of its own, as Obeya brings its own work onto `main`: git would refuse
 * to pick a way there.
 */
async function pullMode(repo: string, base: string, upstream: string): Promise<string[]> {
  if (await pullSet(repo, base)) return [];
  return (await diverged(repo, `refs/heads/${base}`, upstream)) ? ['--rebase'] : [];
}

/** How the owner's git configuration pulls `base`, where it says: by a merge or by a rebase; null where it sets no way. */
async function pullSet(repo: string, base: string): Promise<'merge' | 'rebase' | null> {
  const get = (key: string) => gitTry(repo, 'config', '--get', key);
  const [own, rebase, ff] = await Promise.all([get(`branch.${base}.rebase`), get('pull.rebase'), get('pull.ff')]);
  const set = own ?? rebase;
  if (set !== null) return set === 'false' ? 'merge' : 'rebase';
  return ff !== null ? 'merge' : null;
}

/** Whether `a` and `b` each have commits the other lacks. */
async function diverged(repo: string, a: string, b: string): Promise<boolean> {
  const [behind, ahead] = await Promise.all([isAncestor(repo, a, b, false), isAncestor(repo, b, a, false)]);
  return !behind && !ahead;
}

/**
 * What a rebase of the local main's unpushed commits made of them (`rewrites`): `commits`, each that
 * is there again by its new commit; `bases`, each of them and the commit they stood on by the commit
 * a range that started after it starts after now, so that `base..commit` of a card that landed some
 * of them is again what it landed (a commit the rebase dropped, its change on `upstream` already, by
 * the new commit of the last one before it that is there, or by `upstream`).
 */
export interface Rewritten {
  commits: Record<string, string>;
  bases: Record<string, string>;
}

/**
 * After the local main's unpushed commits (those of `old` that `upstream` lacks) were rebased onto
 * `upstream` as `tip` (by a pull, or by a worker resolving one that stopped): where each of them is
 * now, so that what a card landed is found again. A commit is found again by its change (`git
 * patch-id`); one whose change a resolved conflict altered, by its subject among the new commits
 * between those of its neighbours found so. One the rebase dropped (its change was on `upstream`
 * already) or split while resolving is not.
 */
export async function rewrites(repo: string, old: string, upstream: string, tip: string): Promise<Rewritten> {
  const under = await gitAsync(repo, 'merge-base', old, upstream);
  const list = async (range: string) => {
    const [log, patches] = await Promise.all([
      gitAsync(repo, 'log', '--reverse', '--no-merges', '--format=%H %s', range),
      gitAsync(repo, 'log', '-p', '--no-merges', '--no-color', '--no-decorate', '--no-ext-diff', '--format=commit %H', range).then((p) => gitRun(repo, ['patch-id', '--stable'], { stdin: `${p}\n` })),
    ]);
    const ids = new Map(patches.stdout.split('\n').filter(Boolean).map((l) => l.split(' ').reverse() as [string, string]));
    return log.split('\n').filter(Boolean).map((l) => ({ commit: l.slice(0, l.indexOf(' ')), subject: l.slice(l.indexOf(' ') + 1), patch: ids.get(l.slice(0, l.indexOf(' '))) }));
  };
  const [before, after] = await Promise.all([list(`${under}..${old}`), list(`${upstream}..${tip}`)]);
  // the index in `after` of each commit of `before` found there; the rebase keeps their order
  const at: (number | undefined)[] = [];
  let next = 0;
  for (const [i, c] of before.entries()) {
    const j = c.patch ? after.findIndex((n, k) => k >= next && n.patch === c.patch) : -1;
    if (j >= 0) [at[i], next] = [j, j + 1];
  }
  // a change a resolved conflict altered: by its subject, between the commits found around it
  for (const [i, c] of before.entries()) {
    if (at[i] !== undefined) continue;
    const from = (at.slice(0, i).findLast((j) => j !== undefined) ?? -1) + 1;
    const to = at.slice(i + 1).find((j) => j !== undefined) ?? after.length;
    const j = after.findIndex((n, k) => k >= from && k < to && n.subject === c.subject && !at.includes(k));
    if (j >= 0) at[i] = j;
  }
  const commits: Record<string, string> = {};
  const bases: Record<string, string> = { [under]: upstream };
  let last = upstream;
  for (const [i, c] of before.entries()) {
    const j = at[i];
    if (j !== undefined) commits[c.commit] = last = after[j]!.commit;
    bases[c.commit] = last;
  }
  return { commits, bases };
}

/** Whether this machine's git merges trees only as commits (`git merge-tree` takes trees from 2.45 on); found out by the first replay that tried. */
let mergesTreesAsCommits = false;

/** A commit of the tree of `treeish`, without parents or refs: in git's object store alone, for a `git merge-tree` that takes no trees. */
const asCommit = (repo: string, treeish: string) => gitAsync(repo, ...AS_OBEYA, 'commit-tree', `${treeish}^{tree}`, '-m', 'merge-tree');

/**
 * Where a pull into the checkout's `base` would stop on a conflict: its commits that `upstream`
 * lacks (those nobody pushed yet) replayed one by one onto the tree `onto` as a rebase does, or
 * merged with it as a whole where the owner's git configuration pulls by a merge. All of it in
 * git's object store (`git merge-tree`): the checkout, its index and its refs stay as they are.
 */
async function replayClash(repo: string, base: string, upstream: string, onto: string): Promise<PullClash | null> {
  const local = `refs/heads/${base}`;
  // as the rebase does, without the commits whose change is upstream already (cherry-picked there)
  const own = (await gitAsync(repo, 'rev-list', '--reverse', '--no-merges', '--cherry-pick', '--right-only', `${upstream}...${local}`)).split('\n').filter(Boolean);
  if (!own.length) return null;
  const merge = async (base: string, a: string, b: string) => {
    const run = (x: string, y: string) => gitRun(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', `--merge-base=${base}`, x, y]);
    let r = mergesTreesAsCommits ? await run(await asCommit(repo, a), await asCommit(repo, b)) : await run(a, b);
    // git before 2.45 merges commits only: it fails (exit 1, as on a conflict) on a tree
    if (r.code === 1 && /expected commit type/.test(r.stderr)) {
      mergesTreesAsCommits = true;
      r = await run(await asCommit(repo, a), await asCommit(repo, b));
    }
    // 0 merged, 1 conflicts (with the files): any other code (a start the system refused, -1) is no answer
    if ((r.code !== 0 && r.code !== 1) || (r.code === 1 && !r.stdout.trim())) throw new WorkspaceError(`git merge-tree in ${repo}: ${failureText(r)}`);
    const [tree, ...files] = r.stdout.trim().split('\n');
    return { tree: tree!, files: r.code === 1 ? files.filter(Boolean) : null };
  };
  const clash = async (commit: string, files: string[]): Promise<PullClash> => ({ commit, subject: await gitAsync(repo, 'log', '-1', '--format=%s', commit), files, unpushed: own.length });
  if ((await pullSet(repo, base)) === 'merge') {
    const { files } = await merge(await gitAsync(repo, 'merge-base', local, upstream), local, onto);
    if (!files) return null;
    // the first of them to touch what conflicts
    const first = (await gitAsync(repo, 'log', '--reverse', '--no-merges', '--cherry-pick', '--right-only', '--format=%H', `${upstream}...${local}`, '--', ...files)).split('\n')[0];
    return clash(first || own[0]!, files);
  }
  let tree = onto;
  for (const commit of own) {
    const r = await merge(`${commit}^`, tree, commit);
    if (r.files) return clash(commit, r.files);
    tree = r.tree;
  }
  return null;
}

/**
 * Adds `trailer` (`Demo-Video: <url>`) to the message of the workspace's last commit, the one that
 * lands, unless it has it already (a landing tried before). A commit that cannot be amended lands
 * without it, as does one a remote has (a branch brought forward to another repository's commit):
 * amended, it would land as a copy of that commit instead of the commit itself.
 */
async function withTrailer(ws: string, trailer: string | undefined) {
  if (!trailer) return;
  const message = await gitAsync(ws, 'log', '-1', '--format=%B');
  if (message.split('\n').includes(trailer)) return;
  if (await gitAsync(ws, 'for-each-ref', '--count=1', '--contains', 'HEAD', '--format=%(refname)', 'refs/remotes')) return;
  // the worker's commit as it was, its author kept; its hooks ran when it was made
  try {
    await gitAsync(ws, 'commit', '--amend', '--quiet', '--no-verify', '--allow-empty', '--cleanup=verbatim', '-m', addTrailer(message, trailer));
  } catch (e) {
    // the link is a convenience: the work lands without it
    console.error(`landing without ${trailer}:`, messageOf(e));
  }
}

/** The commit message with `trailer` in its trailers: beside those it ends with (`Co-Authored-By: …`), else in a paragraph of its own. */
export function addTrailer(message: string, trailer: string): string {
  const text = message.trimEnd();
  const paragraphs = text.split(/\n\s*\n/);
  const last = paragraphs.at(-1)!.split('\n');
  const trailers = paragraphs.length > 1 && last.every((l) => /^[\w-]+:/.test(l) || /^\s+\S/.test(l)) && /^[\w-]+:/.test(last[0]!);
  return `${text}${trailers ? '\n' : '\n\n'}${trailer}\n`;
}

/** How long what a look at a free clone found (clean, dirty, not there) stands before it is looked at again. */
export const RECHECK_MS = 60_000;

export interface WorkspaceOptions {
  /** Where cards work on this machine; on another one (`machines`) always in clones. */
  mode: 'clones' | 'worktrees';
  /** The checkout Obeya runs on. */
  repoPath: string;
  /** Where worktrees and created clones go. */
  dir: string;
  /** The repository on the canvas these workspaces belong to; null is its home repository. */
  repo?: string | null;
  /**
   * The machines its cards work on, in the order a new card looks for room (`host` null: this one),
   * each with how many of the repository's workers may be busy there at once (none: as many as
   * there are clones, any number in worktrees). Without it, this machine alone.
   */
  machines?: { host: string | null; slots?: number }[];
  /** How many of the repository's workers are in a turn on a machine now (null: this one). */
  busy?: (host: string | null) => number;
  /** The repository's command that stops its app (`app.stop`), run in a workspace before its folder goes (`quiet`). */
  stop?: string;
  /** What of the repository the owner trusted that command to run; left out, it is not looked at. */
  trustedProgram?: TrustedProgram;
  /** What its clones are clones of (its remote, its checkout): a folder whose `origin` is none of them is not one of its clones, and stays. */
  origins?: string[];
  /** Called when what the pool shows changes outside a card's lease: a clone's folder kept or gone. */
  changed?: () => void;
}

/**
 * The folders of Obeya's own clones that left the pool and stay on disk since something in them
 * would be lost, by path (`ssh://<host>/…` on a host): what lies in them. Kept across a
 * repository's restarts, which make its `Workspaces` afresh; looked at again at each start.
 */
const kept = new Map<string, LostWork[]>();
/** The clones whose folders are being looked at or removed now, settling once that is through. */
const retiring = new Map<string, Promise<void>>();
/** Clones registered again while their folders were looked at: those stay. */
const claimed = new Set<string>();
/**
 * What a card ran in the workspace it gave back, being stopped (`free`), by path: a card taking it
 * waits for it (`through`), also one of a pool made anew meanwhile (the configuration changed).
 */
const stopping = new Map<string, Promise<void>>();
/** The push to the repository that stands for a checkout on a host now (`syncMirror`), by host and checkout. */
const mirroring = new Map<string, Promise<void>>();
/** What runs on a clone's folder now, by path: `ensureHostClones` making it, `clearAway` removing it; each waits for the other. */
const busyPaths = new Map<string, Promise<unknown>>();

/**
 * The trailer of the commit in which Obeya keeps the work a card had not committed when its
 * workspace was taken from it (`evict`); the card's next lease takes that commit apart again.
 */
const SAVED = 'Obeya-Kept: uncommitted work';

/** The trailer of the commit in which Obeya keeps what a card left uncommitted in a free clone (`keepLeftovers`). */
const LEFTOVERS = 'Obeya-Kept: leftovers';

/** The name of a clone Obeya makes, its number (`ensureClones`); a card's worktree is named by the card's id, 8 characters. */
const CLONE_NAME = /^\d{1,4}$/;
/** The name of a clone's folder moved aside to be removed (`clearAway`). */
const TRASH_NAME = /^\d{1,4}\.removing-\d+$/;

/** The path of a workspace on its machine, without `ssh://<host>`. */
const pathThere = (path: string) => {
  const host = hostName(path);
  return host === null ? path : path.slice(`ssh://${host}`.length) || '/';
};

/** The name of the machine Obeya runs on, as the Workspaces pill shows it. */
export const HERE = hostname().split('.')[0] || 'localhost';

/** The code `lease` refuses with for each reason it finds no workspace. */
const SHORT_CODE = { none: 'noWorkspace', dirty: 'dirtyWorkspaces', slots: 'noSlot' } as const;
/** Why `lease` found no workspace, by the code it refused with; none for any other refusal. */
export const shortageOf = (code: string) => (Object.keys(SHORT_CODE) as WorkspaceShortage[]).find((s) => SHORT_CODE[s] === code);
const SHORT_TEXT = { none: 'no workspace registered or all are leased', dirty: 'every free workspace has uncommitted changes', slots: 'every machine with a free workspace has as many busy workers as it has slots' };

/**
 * Where a repository's cards work, as the workers, the Coordinator and the canvas use it: clones or
 * worktrees of a git repository (`Workspaces`), or the folder itself where it has no git
 * (`FolderWorkspaces` in `folder.ts`, which has no branches and lands nothing).
 */
/**
 * What `baseOnOrigin` did: pushed the main branch onto an `origin` that had none, or why that
 * failed; null where nothing was to do (no `origin`, or it has the branch).
 */
export type BaseOnOrigin = { pushed: string } | { branch: string; problem: string } | null;

export interface CardWorkspaces {
  /** Where its cards work on this machine; on another one always in clones. */
  readonly mode: 'clones' | 'worktrees' | 'folder';
  readonly dir: string;
  readonly pooled: boolean;
  list(): { path: string; card_id: string | null }[];
  leasedBy(cardId: string): string | null;
  inClone(path: string): boolean;
  lease(cardId: string, branch: string, o?: LeaseOptions): Lease;
  leasable(overSlots?: boolean, near?: string | null, on?: string | null): boolean;
  pool(busy: string[]): PoolHost[];
  keepLeftovers(path: string, host?: string): Promise<string | null>;
  hasWork(cardId: string): Promise<boolean>;
  release(cardId: string): void;
  evict(cardId: string): Promise<string | null>;
  abandon(path: string): Promise<boolean>;
  retake(cardId: string, path: string, branch: string): Lease | null;
  forkPoint(cardId: string, changing?: string): Promise<{ ws: string; base: string } | null>;
  addedFiles(cardId: string, dir: string): Promise<string[]>;
  landOnMain(cardId: string, branch: string, trailer?: string, push?: boolean): Promise<LandProblem | Landed>;
  pushToMain(cardId: string, trailer?: string): Promise<LandProblem | Landed>;
  baseOnOrigin?(): Promise<BaseOnOrigin>;
  upstreamStart?(ref: string): Promise<UpstreamStart | null>;
  branchChoices?(): Promise<OwnBranch[]>;
  adoptStart?(branch: string): Promise<AdoptStart | null>;
  pushAdopted?(cardId: string, branch: string): Promise<{ to: string; from: string | null } | LandProblem>;
  upstreamBase?(cardId: string, ref: string): Promise<{ base: string; brings: number } | null>;
  upstreamAhead?(ref: string): Promise<number>;
  upstreamBased?(cardId: string, ref: string): Promise<boolean>;
  mergeIntoMain?(cardId: string, head: { branch: string } | { commit: string }, o: MergeIntoMain): Promise<(Landed & { ours?: true }) | { already: string } | LandProblem>;
  revertLanded(cardId: string, landed: { base: string; commit: string; head?: string }, onto: 'local' | 'origin', title: string): Promise<{ main: string; revert: string; base: string } | LandProblem>;
  reapply(cardId: string, landed: { base: string; commit: string }, onto: 'local' | 'origin'): Promise<string | null>;
  pushAs(cardId: string, name: string): Promise<void>;
  resetBranch(cardId: string, commit: string): Promise<void>;
  removeLanded(cardId: string, branch: string): Promise<void>;
  discard(cardId: string, branch: string): Promise<void>;
  transfer(from: string, to: string, branch: string, rename?: string): Promise<{ path: string; branch: string }>;
  followUpTree(cardId: string, branch: string): Lease;
  removeFollowUpTree(path: string): Promise<void>;
  changes(cardId: string): Promise<Change[]>;
  diff(cardId: string, full: boolean): Promise<CardDiff | null>;
  landedDiff(base: string, commit: string, full: boolean): Promise<CardDiff | null>;
  fileOf(cardId: string, path: string, ref?: string, local?: boolean): Promise<FileAt | null>;
  changedFiles(cardId: string, landed?: { base: string; commit: string }): Promise<string[]>;
}

/**
 * How a card gets its workspace (`lease`): `overSlots` takes one on a busy machine; `from`, the clone
 * that holds its branch since its workspace was taken (`evict`); `start`, where a branch made new
 * starts in place of the main branch (a fork's card that goes to the original repository as a
 * pull request, `upstreamStart`), asked once git makes it, the main branch where it gives none.
 */
export interface LeaseOptions {
  overSlots?: boolean;
  from?: string | null;
  /** The machine the owner chose for the card (null: the one Obeya runs on): a clone there or none, unless `from` binds it to another. */
  on?: string | null;
  start?: () => Promise<string | null>;
  /**
   * The card works on a branch of the owner's that existed before it (`adoptStart`): asked before
   * git makes the workspace, for the commit the branch stands at (in the checkout, fetched from there
   * where a clone lacks it); a copy of the branch in the workspace that is behind it is brought
   * forward to it, never reset.
   */
  adopt?: () => Promise<string | null>;
  /**
   * The branch holds the card's work already (a card that waits for the owner and lost its
   * workspace): a clone that lacks it, and has no `from` to take it from, takes `origin`'s copy, else
   * the checkout's; a worktree, where the checkout lacks it, `origin`'s; never a new branch off the
   * main branch, which would lose that work.
   */
  keep?: boolean;
}

/**
 * A branch of the owner's a new task may work on (`branchChoices`): the checkout's own and
 * `origin`'s, but the main branch and Obeya's; whether the checkout and `origin` have it, and whether it is
 * checked out (in the checkout or one of its worktrees), which only a card's own may be.
 */
export interface OwnBranch {
  name: string;
  local?: true;
  remote?: true;
  checkedOut?: true;
}

/**
 * Where a card that works on a branch of the owner's starts (`adoptStart`): the newer of the
 * checkout's copy and `origin`'s, after fetching it (the local one brought forward to `origin`'s
 * where it is behind and not checked out); whether `origin` has it (`remote`), and whether the two
 * went apart, each with commits of its own (`diverged`: the local one is taken).
 */
export interface AdoptStart {
  start: string;
  remote?: true;
  diverged?: true;
}

/**
 * Where a fork's card that starts on the original's main branch starts (`upstreamStart`): that
 * branch's newest commit, and what became of the fork's own copy of it (`mirror`): the local branch
 * of the same name brought forward to it (`updated`), left as it is since it has commits of its own
 * (`diverged`) or is checked out (`checkedOut`), and `origin`'s copy pushed forward to it
 * (`pushed`), or why `origin` refused (`pushProblem`).
 */
export interface UpstreamStart {
  start: string;
  mirror?: { branch: string; updated?: true; diverged?: true; checkedOut?: true; pushed?: true; pushProblem?: string };
}

/**
 * How `mergeIntoMain` merges: the merge commit's `message`; `ours` records the commit as merged
 * without taking its changes (a port of work that landed on the main branch already), unless it builds
 * on commits of `upstream` the main branch lacks, which it then merges for real (`ours` in the result
 * where it did not); `resolved`, a
 * branch of the card's workspace where its worker made the merge itself after a conflict, taken
 * where it holds the commit; `fetch`, where the commit is fetched from when the workspace lacks it;
 * `upstream`, the original repository's main branch (`upstream/main`), which with `ours` the commit
 * must build on no further than the main branch holds; `push` as for `landOnMain`.
 */
export interface MergeIntoMain {
  message: string;
  ours?: boolean;
  resolved?: string;
  fetch?: { remote: string; ref: string };
  upstream?: string;
  push?: boolean;
}

/**
 * A workspace given to a card: where it is, taken at once, and git making it ready there (a worktree
 * added, a clone fetched and on the card's branch), which runs without blocking the server; null
 * when it is ready already. `ready` settles with where the workspace is: another clone than `path`
 * where that one turned out to have uncommitted changes. A failure rejects, the workspace then given
 * back; with a `WorkspaceError` whose code `shortageOf` knows where no clean clone was left.
 */
export interface Lease {
  path: string;
  ready: Promise<string> | null;
}

/** A file of a card's work: where it lies on this machine, or what it holds (read from a commit). */
export type FileAt = { path: string } | { data: Uint8Array<ArrayBuffer> };

/** A file's text, wherever it is. */
export const textOf = (at: FileAt): Promise<string> => ('path' in at ? Bun.file(at.path).text() : Promise.resolve(new TextDecoder().decode(at.data)));

/**
 * The file at `path` in `root` itself, null where it is a link (or lies in a linked directory): a
 * link the card made could otherwise stand for any file of the root it did not change.
 */
export function ownFile(root: string, path: string): FileAt | null {
  const at = demoFile(root, path);
  try {
    return at && at === join(realpathSync(root), path) ? { path: at } : null;
  } catch {
    return null;
  }
}

export class Workspaces implements CardWorkspaces {
  /**
   * What the last look at each free clone found (`look`), and when: whether it is clean, has
   * uncommitted changes, or is not there (its machine unreachable, say). `place` chooses by it
   * without asking git; the clone chosen is looked at again before a card works in it.
   */
  private looks = new Map<string, Seen & { at: number }>();
  /** The looks at free clones under way, by path. */
  private looking = new Map<string, Promise<Seen>>();
  /** The changes, as a look found them, whose clone Obeya freed by itself (`tidy`) last, by path: those it does not try again until the clone is clean or taken. */
  private tidied = new Map<string, string>();
  /** The main branch per workspace (or the checkout) as git finds it now (`mainAsync`), while git is at it. */
  private mains = new Map<string, Promise<string>>();
  /** Clones the configuration no longer names that a card still holds: they leave the pool once it gives them back (`keepOnly`). */
  private leaving = new Set<string>();
  /** The directory Obeya makes its clones in on each host, once it has made sure they are there (`ensureHostClones`). */
  private hostDirs = new Map<string, string>();
  /**
   * On each host whose clones follow the checkout rather than a remote (work lands on the local main,
   * which that machine cannot reach): the bare repository there that stands for the checkout, the
   * `origin` of the clones (`mirror`), and what it was last brought up to (`syncMirror`).
   */
  private mirrors = new Map<string, { path: string; at?: string }>();
  /** The workspaces git is making ready, by the card they are leased to (`Lease.ready`). */
  private preparing = new Map<string, Promise<string>>();
  /** Restored cards whose clone git is putting back on their branch (`retake`): it holds their work. */
  private retaking = new Set<string>();
  /** Cards that gave back their workspace while git was still making it ready: it is free once git is done. */
  private releasing = new Set<string>();
  /** Free clones git failed to make ready for a card, when and why: not taken again before RECHECK_MS (a fetch that fails would fail again at once). */
  private failed = new Map<string, { at: number; error: string }>();
  /** Follow-ups' temporary worktrees git is adding, by path: removing one waits for it. */
  private trees = new Map<string, Promise<void>>();
  /**
   * What git does now to a card's workspace as it is freed, discarded or handed over, by path
   * (`clearing`): in the background, one after the other on the same workspace.
   */
  private clears = new Map<string, Promise<unknown>>();

  constructor(
    private store: Store,
    private canvasId: string,
    private o: WorkspaceOptions,
  ) {}

  get mode(): 'clones' | 'worktrees' {
    return this.o.mode;
  }

  /** The directory its clones or worktrees are made in (and follow-ups' temporary worktrees). */
  get dir() {
    return this.o.dir;
  }

  /**
   * Registers a clone, which has a git directory; with `origins`, only when its `origin` is one of
   * them (or it is the repository itself), as git read it before (`found`: null where it is no git
   * repository, an `origin` of null where it has none), so that the server does not wait for git.
   */
  register(path: string, origins?: string[], found?: { origin: string | null } | null) {
    if (found === null || !existsSync(join(path, '.git'))) throw new WorkspaceError(`${path} is not a git repository`);
    if (origins?.length && resolve(path) !== resolve(this.o.repoPath)) {
      const origin = found?.origin ?? '';
      if (!origins.some((o) => sameRemote(o, origin))) throw new WorkspaceError(`${path} is not a clone of ${origins.join(' or ')} (its origin is ${origin || 'unset'})`);
    }
    this.store.addWorkspace(this.canvasId, path, this.o.repo ?? null);
    if (retiring.has(path)) claimed.add(path);
    // a folder that stayed is back in the pool
    if (kept.delete(path)) this.o.changed?.();
  }

  /** The paths of the `n` clones Obeya makes (`ensureClones`). */
  clonePaths(n: number): string[] {
    return Array.from({ length: n }, (_, i) => join(this.o.dir, String(i + 1)));
  }

  /**
   * Makes sure `n` clones of `source` exist and are registered, without blocking the server: those
   * there at once (one that is no git repository throws), those still to be made as git has made
   * them, while `wanted` holds (a restart since may want others). Settles with their paths.
   */
  ensureClones(source: string, n: number, wanted: () => boolean = () => true): Promise<string[]> {
    mkdirSync(this.o.dir, { recursive: true });
    const paths = this.clonePaths(n);
    const missing = paths.filter((path) => !existsSync(path));
    for (const path of paths) if (!missing.includes(path)) this.register(path);
    // a folder being removed is made afresh once it is gone
    const made = missing.map((path) => oneAtATime(busyPaths, path, async () => void (existsSync(path) || (await gitAsync(this.o.dir, 'clone', '--quiet', source, path)))));
    return Promise.all(made).then(() => {
      if (wanted()) for (const path of missing) this.register(path);
      return paths;
    });
  }

  /**
   * Takes the clones on `host` (null: this machine) that are not among `named` out of the pool: the
   * configuration no longer names them (fewer clones to create, an existing one or a host taken out,
   * the repository gone over to worktrees). A free one leaves at once; one a card holds stays with
   * it and leaves once the card gives it back. A clone Obeya made goes from disk as it leaves where
   * nothing would be lost (`retire`); one the owner listed stays as it is. A workspace here whose
   * folder is gone leaves at once, clone or worktree, held or not (a card's own worktree aside, which
   * is no pool's): returns the cards that lost theirs that way, which take another at their next start.
   */
  keepOnly(host: string | null, named: string[]): { card: string; path: string }[] {
    const lost: { card: string; path: string }[] = [];
    for (const w of this.list()) {
      if (hostName(w.path) !== host || named.includes(w.path)) continue;
      if (this.gone(w.path, w.card_id)) {
        this.store.removeWorkspace(w.path);
        this.leaving.delete(w.path);
        if (w.card_id) lost.push({ card: w.card_id, path: w.path });
        continue;
      }
      if (!this.isClone(w.path)) continue;
      if (w.card_id) this.leaving.add(w.path);
      else {
        this.store.removeWorkspace(w.path);
        this.retire(w.path);
      }
    }
    for (const path of this.leaving) if (named.includes(path)) this.leaving.delete(path);
    return lost;
  }

  /**
   * Whether the folder of a workspace on this machine is gone (moved or deleted by hand), so that no
   * card can work in it again. A card's worktree where this repository makes them, and one git is
   * still making ready, are the card's to make.
   */
  private gone(path: string, card: string | null): boolean {
    if (hostName(path) !== null || existsSync(path)) return false;
    if (card && this.preparing.has(card)) return false;
    return !(this.o.mode === 'worktrees' && card && path === join(this.o.dir, card.slice(0, 8)));
  }

  /**
   * Looks again at the folders of Obeya's own clones on this machine that are not in the pool (left
   * it earlier, their folders kept since something in them would have been lost): those that lose
   * nothing now go.
   */
  sweep() {
    let names: string[] = [];
    try {
      names = readdirSync(this.o.dir);
    } catch {}
    const pool = new Set(this.list().map((w) => w.path));
    for (const name of names) {
      if (CLONE_NAME.test(name) && !pool.has(join(this.o.dir, name))) this.retire(join(this.o.dir, name));
      // one whose removal a stop of Obeya cut off
      if (TRASH_NAME.test(name) && !this.store.hasWorkspace(join(this.o.dir, name))) void rm(join(this.o.dir, name), { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Whether a workspace is a clone rather than a card's worktree: on a host, or with a repository of its own. */
  private isClone(path: string): boolean {
    if (hostName(path) !== null) return true;
    try {
      return statSync(join(path, '.git')).isDirectory();
    } catch {
      return this.made(path);
    }
  }

  /** Whether a clone is one Obeya made in its own directory (on a host, in the one it makes them in there), not one the owner listed. */
  private made(path: string): boolean {
    const host = hostName(path);
    const dir = host === null ? this.o.dir : this.hostDirs.get(host);
    const there = pathThere(path);
    return !!dir && dirname(there) === dir && CLONE_NAME.test(basename(there));
  }

  /** Whether a workspace is a clone: every one on another machine, here by the repository's mode, or one a card still holds after the repository went over to worktrees. */
  private cloned(ws: string): boolean {
    return this.o.mode === 'clones' || hostName(ws) !== null || this.leaving.has(ws);
  }

  /** Whether the workspace at `path` is one of the pool's clones, which go from card to card, rather than a card's own worktree. */
  inClone(path: string): boolean {
    return this.cloned(path);
  }

  /**
   * A clone that left the pool: one Obeya made goes from disk, its app stopped first, unless
   * something in it would be lost (`unlanded`); then it stays, the log says once what lies in it,
   * and the pool shows it (`kept`) until a later start finds it can go. A host that does not
   * answer is asked again at the next start. One the owner listed is never touched.
   */
  private retire(path: string) {
    if (!this.made(path) || retiring.has(path) || this.store.hasWorkspace(path)) return;
    claimed.delete(path);
    retiring.set(
      path,
      oneAtATime(busyPaths, path, () => this.clearAway(path))
        .catch((e) => console.error(`clone ${path}: ${messageOf(e)}`))
        .finally(() => {
          retiring.delete(path);
          claimed.delete(path);
        }),
    );
  }

  private async clearAway(path: string) {
    // registered again, on any canvas, while it was looked at: it is a workspace again
    const taken = () => claimed.has(path) || this.store.hasWorkspace(path);
    await stopping.get(path);
    const host = hostName(path);
    const mirror = host !== null ? this.mirrors.get(host) : undefined;
    // what landed since counts as landed
    if (host !== null) await this.syncMirror(host);
    const o = { origins: [...(this.o.origins ?? []), ...(mirror ? [mirror.path] : [])], main: branchSetting(this.o.repoPath) || undefined };
    // what stopping the app leaves behind (a snapshot its stop command or the app on ending writes, say)
    // counts too: looked at again after it
    for (const after of [false, true]) {
      const lost = await unlanded(path, o);
      // the host does not answer, origin cannot be asked, or it is not a clone of the repository: next time
      if (lost === null || taken()) return;
      if (lost === 'gone') {
        if (kept.delete(path)) this.o.changed?.();
        return;
      }
      if (lost.length) {
        const what = lostText(lost);
        if (!kept.has(path) || lostText(kept.get(path)!) !== what) {
          console.log(`clone ${path} left the pool and stays on disk: ${what}`);
          kept.set(path, lost);
          this.o.changed?.();
        }
        return;
      }
      if (after) break;
      await this.quiet(path);
      if (taken()) return;
    }
    // moved aside before it goes: once moved, nothing registers or leases the folder (here at once, on a host
    // `ensureHostClones` waits for it), and making the clone again makes a fresh one
    const trash = `${pathThere(path)}.removing-${Date.now()}`;
    const there = remote(path);
    if (there) {
      const r = await there.host.run(`mv ${shWord(there.path)} ${shWord(trash)} && rm -rf ${shWord(trash)}`);
      if (r.code !== 0) return console.error(`clone ${path}: ${failureText(r)}`);
    } else {
      if (taken()) return;
      renameSync(path, trash);
      await rm(trash, { recursive: true, force: true });
    }
    console.log(`clone ${path} left the pool; its folder is removed`);
    kept.delete(path);
    this.o.changed?.();
  }

  /**
   * The bare repository in `dir` on `host` that stands for the checkout there (`mirrors`), made where
   * it is missing and brought up to the checkout's main branch. It remembers the first commit of
   * the repository it is for: another repository given the same directory is refused, rather than
   * its main branch put over this one's.
   */
  private async mirror(host: SshHost, dir: string): Promise<string> {
    const path = `${dir}/origin.git`;
    const base = await this.checkoutBase();
    const first = await this.firstCommit();
    const script = [
      `[ -d ${shWord(path)} ] || git init --quiet --bare ${shWord(path)} || exit 1`,
      `cd ${shWord(path)} || exit 1`,
      'of=$(git config --get obeya.repository)',
      // a repository with commits that Obeya did not make is somebody's
      '[ -n "$of" ] || [ -z "$(git for-each-ref --count=1)" ] || exit 3',
      `[ -z "$of" ] || [ "$of" = ${shWord(first)} ] || exit 3`,
      `git config obeya.repository ${shWord(first)} && git config uploadpack.allowAnySHA1InWant true && git symbolic-ref HEAD ${shWord(`refs/heads/${base}`)}`,
    ].join('\n');
    const r = await host.run(script);
    if (r.code === 3) throw new HostError(`${dir} on ${host.name} holds another repository's origin.git: give this one a directory of its own there`);
    if (r.code !== 0) throw new HostError(`making ${path} on ${host.name}: ${failureText(r)}`);
    this.mirrors.set(host.name, { path });
    await this.syncMirror(host.name);
    return path;
  }

  /** The first commit of the checkout's main branch, which tells its repository from another whatever its remotes are. */
  private async firstCommit(): Promise<string> {
    return (await gitAsync(this.o.repoPath, 'rev-list', '--max-parents=0', `refs/heads/${await this.checkoutBase()}`)).split('\n').at(-1)!;
  }

  /**
   * Brings the bare repository that stands for the checkout on `host` up to it, where there is one and
   * anything moved: the main branch, the tags, and `origin`'s main branch as the checkout knows it
   * (the commits a stopped pull names). One push after the other; throws where the host does not answer.
   */
  private syncMirror(host: string): Promise<void> {
    if (!this.mirrors.has(host)) return Promise.resolve();
    return oneAtATime(mirroring, `${host} ${this.o.repoPath}`, async () => {
      const mirror = this.mirrors.get(host);
      if (!mirror) return;
      const repo = this.o.repoPath;
      const base = await this.checkoutBase();
      const pushed = `refs/remotes/origin/${base}`;
      const refs = await gitAsync(repo, 'for-each-ref', '--format=%(refname) %(objectname)', `refs/heads/${base}`, pushed, 'refs/tags/');
      if (mirror.at === refs) return;
      const specs = [`+refs/heads/${base}:refs/heads/${base}`, '+refs/tags/*:refs/tags/*', ...(refs.includes(`${pushed} `) ? [`+${pushed}:refs/obeya/origin`] : [])];
      await pushInto(repo, onHost(host, mirror.path), specs);
      mirror.at = refs;
    });
  }

  /**
   * Before a card works in the clone `ws` on a host: the repository there it follows, where it follows
   * the checkout, is up to it. After a start of Obeya the clones are there before `ensureHostClones`
   * says which they are, so the clone itself is asked.
   */
  private async syncFor(ws: string): Promise<void> {
    const host = hostName(ws);
    if (host === null) return;
    if (!this.mirrors.has(host)) {
      const path = await this.mirrorOf(ws);
      if (path && !this.mirrors.has(host)) this.mirrors.set(host, { path });
    }
    await this.syncMirror(host);
  }

  /** The repository beside the clone `ws` on a host that stands for the checkout there, where the clone has it as `origin`. */
  private async mirrorOf(ws: string): Promise<string | null> {
    const path = `${dirname(pathThere(ws))}/origin.git`;
    return (await gitTry(ws, 'remote', 'get-url', 'origin')) === path ? path : null;
  }

  /** The checkout's main branch moved: the clones on other machines that follow it can fetch it from now on. A host that does not answer gets it with the next card. */
  syncMirrors(): Promise<void> {
    return Promise.all([...this.mirrors.keys()].map((host) => this.syncMirror(host).catch((e: unknown) => console.error(`the main branch on ${host}: ${messageOf(e)}`)))).then(() => {});
  }

  /**
   * Points an existing clone on a host to where it fetches from now, where its work landed elsewhere
   * before: the remote (`source`), or the repository there that stands for the checkout (`mirror`).
   * Throws for another repository's clone, which the directory is shared with: cards would work in it.
   */
  private async repoint(host: SshHost, path: string, dir: string, from: string, mirrored: boolean) {
    const at = onHost(host.name, path);
    const origin = (await gitTry(at, 'remote', 'get-url', 'origin')) ?? '';
    if (origin === from) return;
    // the repository beside it stands for this checkout, or for another repository's
    const beside = origin === `${dir}/origin.git`;
    const ours = beside ? mirrored || (await gitTry(onHost(host.name, origin), 'config', '--get', 'obeya.repository')) === (await this.firstCommit()) : [...(this.o.origins ?? []), from].some((o) => sameRemote(o, origin));
    if (!ours) {
      throw new HostError(`${path} on ${host.name} is a clone of ${origin || 'no remote'}, not of this repository: give it a directory of its own there`);
    }
    if (!mirrored && !beside) return;
    await gitAsync(at, 'remote', 'set-url', 'origin', from);
    await gitAsync(at, 'fetch', '--quiet', '--prune', 'origin');
  }

  /**
   * Makes sure `n` clones of `source` (the repository's remote) exist under `root` on `host` and
   * are registered (`ssh://<host>/<root>/<i>`), each with git's login through `GH_TOKEN`. Without
   * `source`, they are clones of the checkout, whose main branch work lands on: of the bare
   * repository beside them that Obeya keeps up with it (`mirror`), with the checkout's own remote
   * (`remote`), where it has one, under the name `remote`. Runs in
   * the background, so that an unreachable host does not hold up the start; a clone is leased only
   * once it is registered. `token` is the repository's GitHub login. Settles with what went wrong, if anything.
   */
  async ensureHostClones(host: SshHost, root: string, source: string | null, n: number, token: GithubLogin, remote?: string): Promise<string | null> {
    try {
      const dir = await host.resolveDir(root);
      this.hostDirs.set(host.name, dir);
      host.tokenFor(dir, token);
      if (source !== null) this.mirrors.delete(host.name);
      const from = source ?? (await this.mirror(host, dir));
      const who = (await Promise.all(['user.name', 'user.email'].map(async (key) => [key, await gitTry(this.o.repoPath, 'config', '--get', key)] as const))).filter((x): x is readonly [string, string] => !!x[1]);
      for (let i = 1; i <= n; i++) {
        const path = `${dir}/${i}`;
        // a folder being removed is made afresh once it is gone; one being made is not removed meanwhile
        await oneAtATime(busyPaths, onHost(host.name, path), async () => {
          if ((await host.run(['test', '-d', `${path}/.git`])).code !== 0) {
            const r = await host.run(['git', ...TOKEN_HELPER_ARGS, 'clone', '--quiet', from, path], { cwd: dir });
            if (r.code !== 0) throw new HostError(`cloning ${from} on ${host.name}: ${(r.stderr || r.stdout).trim()}`);
          } else await this.repoint(host, path, dir, from, source === null);
          if (source === null && remote) await host.run(`git remote set-url remote ${shWord(remote)} 2>/dev/null || git remote add remote ${shWord(remote)}`, { cwd: path });
          // a machine set up for nothing but this has no name for commits (the worker's, a landing's rebase): the checkout's, then
          for (const [key, value] of who) await host.run(`git config ${key} >/dev/null || git config ${key} ${shWord(value)}`, { cwd: path });
          // the worker's own push and gh go through the same login
          const helper = `git config --unset-all credential.helper; ${TOKEN_HELPER.map((h) => `git config --add credential.helper ${shWord(h)}`).join(' && ')}`;
          const c = await host.run(helper, { cwd: path });
          if (c.code !== 0) throw new HostError(`${host.name}: ${c.stderr.trim()}`);
          await host.trust(path);
          this.store.addWorkspace(this.canvasId, onHost(host.name, path), this.o.repo ?? null);
          kept.delete(onHost(host.name, path));
        });
      }
      // those of fewer clones there, or under another directory, leave the pool
      const named = Array.from({ length: n }, (_, i) => onHost(host.name, `${dir}/${i + 1}`));
      this.keepOnly(host.name, named);
      // and the folders of those that left it earlier go once nothing in them would be lost
      const ls = await host.run(['ls', '-1', dir]);
      if (ls.code === 0)
        for (const name of ls.stdout.split('\n')) {
          const path = onHost(host.name, `${dir}/${name}`);
          if (CLONE_NAME.test(name) && !named.includes(path) && !this.list().some((w) => w.path === path)) this.retire(path);
        }
      return null;
    } catch (e) {
      return messageOf(e);
    }
  }

  list() {
    return this.store.workspaces(this.canvasId, this.o.repo ?? null);
  }

  leasedBy(cardId: string): string | null {
    return this.list().find((w) => w.card_id === cardId)?.path ?? null;
  }

  /**
   * Gives the card a workspace on `branch` and returns its path. A clone comes from the first
   * machine with a free slot, a worktree only while this machine has one; `overSlots` takes one on
   * a busy machine when none has a slot (an owner's question to a finished card, which should not wait).
   * `from`: the clone that holds the card's branch since its workspace was taken from it (`evict`):
   * that one, or another on its machine, which takes the branch from it. `on`: the machine the owner
   * chose for the card, which alone counts.
   */
  lease(cardId: string, branch: string, o: LeaseOptions = {}): Lease {
    const own = this.leasedBy(cardId);
    // a worktree git is removing (its card deleted and brought back meanwhile) is added again once git is done
    if (own && !this.cloned(own) && this.clears.has(own)) return this.leaseWorktree(cardId, branch, o.start, o.adopt, !!o.keep);
    if (own) {
      // given back while git was making it ready, and taken again before git was done: it stays the card's
      this.releasing.delete(cardId);
      return { path: own, ready: this.preparing.get(cardId) ?? null };
    }
    if (this.worktreeFor(!!o.overSlots, o.from, o.on)) return this.leaseWorktree(cardId, branch, o.start, o.adopt, !!o.keep);
    return this.leaseClone(cardId, branch, !!o.overSlots, o);
  }

  /**
   * The workspace at `path`, leased to the card already, as git makes it ready with `make`, which
   * settles with where it is then: in the background, the lease holding it meanwhile, so that no
   * other card takes it. Where git fails, `undo` gives back the workspace the card holds then.
   */
  private prepare(cardId: string, path: string, make: () => Promise<string>, undo: (at: string, e: WorkspaceError) => void): Lease {
    const ready = make().then(
      (at) => {
        this.preparing.delete(cardId);
        if (this.releasing.delete(cardId)) this.release(cardId);
        return at;
      },
      (e: unknown) => {
        this.preparing.delete(cardId);
        this.releasing.delete(cardId);
        const error = e instanceof WorkspaceError ? e : new WorkspaceError(messageOf(e));
        const at = this.leasedBy(cardId);
        if (at) undo(at, error);
        throw error;
      },
    );
    this.preparing.set(cardId, ready);
    return { path, ready };
  }

  /**
   * Whether a card gets a worktree of its own here: the repository makes them, the card is bound to no
   * other machine (`near`, `on` as in `place`), and this one has a slot for its worker (`overSlots`:
   * whatever its slots). Otherwise its workspace is a clone, on this machine or another.
   */
  private worktreeFor(overSlots: boolean, near: string | null = null, on?: string | null): boolean {
    if (this.o.mode !== 'worktrees' || hostName(near) !== null || (near === null && typeof on === 'string')) return false;
    return overSlots || this.room(null);
  }

  /** Whether its pool is worth showing: clones, here or on another machine, or worktrees capped by slots. */
  get pooled(): boolean {
    return this.o.mode === 'clones' || Number.isFinite(this.slots(null)) || this.machines().some((m) => m !== null);
  }

  /**
   * Whether `lease` would find a workspace for a new card now. A worktree can always be made here, while
   * there is a slot for its worker; a clone (here, or on another machine) must be free and clean, on a machine with a free slot.
   * Cards waiting for one ask on every change of the board: it answers from the last looks at the
   * free clones (`place`), and a look that finds one clean now changes the board.
   * `overSlots`: whether `lease` with it would; `near`: for a card whose branch that clone holds (`lease` with `from`);
   * `on`: for a card the owner chose that machine for.
   */
  leasable(overSlots = false, near: string | null = null, on?: string | null): boolean {
    if (this.worktreeFor(overSlots, near, on)) return true;
    return 'path' in this.place(overSlots, near, on);
  }

  /** The machines in the order a new card looks for room; a machine whose clones are registered but no longer configured comes last. */
  private machines(): (string | null)[] {
    const order = (this.o.machines ?? [{ host: null }]).map((m) => m.host);
    for (const w of this.list()) {
      const h = hostName(w.path);
      if (!order.includes(h)) order.push(h);
    }
    return order;
  }

  /** How many of the repository's workers may be busy on a machine at once; Infinity when its clones are the only cap. */
  private slots(host: string | null): number {
    const m = this.o.machines?.find((x) => x.host === host);
    if (!m) return this.o.machines ? 0 : Infinity;
    return m.slots ?? Infinity;
  }

  /** Whether a machine has a slot for one more busy worker. */
  private room(host: string | null): boolean {
    return (this.o.busy?.(host) ?? 0) < this.slots(host);
  }

  /**
   * The clean free clone a new card takes: on the first machine with a slot, else with `overSlots`
   * on the first busy one; or why there is none. It asks no git, which in a large repository or
   * over SSH takes a while: it goes by the last looks at the free clones (`looks`), one found clean
   * before one not looked at yet, and looks again in the background at those whose look is older
   * than RECHECK_MS or that were never looked at, a look that changes the answer changing the board.
   * `near`: the clone that holds the card's branch, which goes first; only its machine's clones count,
   * since git takes the branch from it only on the same machine. `on`: the machine the owner chose
   * for the card, whose clones alone count likewise.
   */
  private place(overSlots: boolean, near: string | null = null, on?: string | null): { path: string } | { short: WorkspaceShortage } {
    const only = near === null ? on : hostName(near);
    // in worktrees, a card that could have had one here waits for a slot, which any worker's turn that ends frees
    const here = this.o.mode === 'worktrees';
    if (here && only === null) return { short: 'slots' };
    const free = this.list()
      .filter((w) => !w.card_id && (only === undefined || hostName(w.path) === only) && !(here && hostName(w.path) === null))
      .sort((a, b) => Number(b.path === near) - Number(a.path === near));
    if (!free.length) return { short: here && only === undefined ? 'slots' : 'none' };
    const machines = only === undefined ? this.machines() : [only];
    const roomy = machines.filter((m) => this.room(m));
    let full = false;
    let dirty = false;
    // the first clone Obeya made that its uncommitted changes alone keep from the card
    let leftovers: string | null = null;
    let found: string | null = null;
    for (const host of overSlots ? [...roomy, ...machines.filter((m) => !roomy.includes(m))] : machines) {
      const there = free.filter((w) => hostName(w.path) === host);
      if (!there.length) continue;
      if (!overSlots && !roomy.includes(host)) {
        full = true;
        continue;
      }
      let unknown: string | null = null;
      for (const w of there) {
        const look = this.looks.get(w.path);
        if (stale(look)) void this.look(w.path);
        // an unreachable machine's clones count as missing, not as dirty, and so do those git just failed on
        if (this.justFailed(w.path) || look?.found === 'missing' || look?.found === 'unreachable') continue;
        if (look?.found === 'dirty' || look?.found === 'broken') {
          dirty = true;
          // one it tried already and that stayed so gives way to the next; one it is at still counts
          if (look.found === 'dirty' && this.made(w.path) && !this.triedBefore(w.path)) leftovers ??= w.path;
        } else if (look?.found === 'clean') {
          found ??= w.path;
          break;
        } else unknown ??= w.path;
      }
      found ??= unknown;
      if (found) break;
    }
    if (found) return { path: found };
    // a card would take it but for what another left there: kept, the clone is free for it
    if (leftovers) this.tidy(leftovers);
    return { short: full || (here && only === undefined) ? 'slots' : dirty ? 'dirty' : 'none' };
  }

  /**
   * Looks at a free clone without blocking the server: whether it is clean, has uncommitted
   * changes, or is not there. Looks at one clone under way at once are one. A look that finds
   * otherwise than the one before changes the board: a card waiting for a clean clone may take it now.
   */
  private look(path: string): Promise<Seen> {
    return shared(this.looking, path, () =>
      cloneState(path).then((seen) => {
        // over before the board hears of it
        this.looking.delete(path);
        const before = this.looks.get(path);
        // taken meanwhile: the card it went to looks again before it works in it
        if (!this.list().some((w) => w.path === path && !w.card_id)) return seen;
        this.looks.set(path, { ...seen, at: Date.now() });
        // leftovers found again once it was clean are new ones
        if (seen.found === 'clean') this.tidied.delete(path);
        // the pill names what it found, the files in a dirty clone too
        if (!before || !sameSeen(before, seen)) this.o.changed?.();
        return seen;
      }),
    );
  }

  /** Whether git failed making the clone ready for a card less than RECHECK_MS ago. */
  private justFailed(path: string): boolean {
    return Date.now() - (this.failed.get(path)?.at ?? -Infinity) < RECHECK_MS;
  }

  /**
   * Why no new card gets the free clone at `path` now, by its last look; null when one may. A look
   * older than RECHECK_MS, or none, is taken again in the background, a look that finds otherwise
   * changing the board, so that the pill shows what a card waiting for a clone would find.
   */
  private blocked(path: string): BlockedClone | null {
    const look = this.looks.get(path);
    if (stale(look)) void this.look(path);
    const at = pathThere(path);
    const made = this.made(path) ? { made: true as const } : {};
    const failed = this.failed.get(path);
    if (failed && this.justFailed(path)) return { path: at, why: 'failed', error: failed.error, ...made };
    if (!look || look.found === 'clean') return null;
    const { found, files, more, branch, error } = look;
    return { path: at, why: found, ...(files ? { files } : {}), ...(more ? { more } : {}), ...(branch ? { branch } : {}), ...(error ? { error } : {}), ...made };
  }

  /**
   * The pool by machine for the Workspaces pill, `busy` the cards whose worker is in a turn. Worktrees
   * are never short, so their part is this machine's slots, each taken while a worker is at work
   * (`unlimited` where it has no such cap); the clones on other machines stand beside them.
   * `kept`: the folders of clones Obeya made that left the pool and stay since something in them would be lost.
   * `blocked`: the free clones no new card gets now, and why. `workspaces`: each clone or worktree
   * by its path there, with the card that holds it.
   */
  pool(busy: string[]): PoolHost[] {
    const all = this.list();
    const held = (ws: { path: string; card_id: string | null }[]) => ws.map((w) => ({ path: pathThere(w.path), ...(w.card_id ? { card: w.card_id } : {}) }));
    const keptOn = (host: string | null) => {
      const folders = [...kept].filter(([p]) => hostName(p) === host && this.made(p)).map(([p, lost]) => ({ path: pathThere(p), lost }));
      return folders.length ? { kept: folders } : {};
    };
    return this.machines().map((host) => {
      const ws = all.filter((w) => hostName(w.path) === host);
      if (host === null && this.o.mode === 'worktrees') {
        const cap = this.slots(null);
        const slots = Number.isFinite(cap) ? cap : 0;
        const cards = ws.flatMap((w) => (w.card_id && busy.includes(w.card_id) ? [w.card_id] : []));
        return { name: HERE, here: true, worktrees: true, ...(Number.isFinite(cap) ? {} : { unlimited: true as const }), slots, total: slots, cards, busy: cards, workspaces: held(ws), ...keptOn(null) };
      }
      const cards = ws.flatMap((w) => (w.card_id ? [w.card_id] : []));
      const slots = this.slots(host);
      const blocked = ws.flatMap((w) => (w.card_id ? [] : (this.blocked(w.path) ?? [])));
      return {
        name: host ?? HERE,
        ...(host === null ? { here: true } : {}),
        slots: Number.isFinite(slots) ? slots : ws.length,
        total: ws.length,
        cards,
        busy: cards.filter((c) => busy.includes(c)),
        workspaces: held(ws),
        ...keptOn(host),
        ...(blocked.length ? { blocked } : {}),
      };
    });
  }

  /**
   * Whether the card's workspace holds work: uncommitted changes or commits beyond the base. Asked
   * without blocking the server: `git status` in a large repository, or over SSH, takes a while.
   */
  async hasWork(cardId: string): Promise<boolean> {
    const ws = this.leasedBy(cardId);
    const making = this.preparing.get(cardId);
    // a restored card's clone git is putting back on its branch holds its work: told once git is done
    if (making && this.retaking.has(cardId)) return making.then(() => this.hasWork(cardId), () => this.hasWork(cardId));
    // one git is still making ready holds nothing of the card's yet
    if (!ws || making) return false;
    try {
      if (!(await existsAsync(ws))) return false;
      // `# branch.…` headers, then a line per change; the main branch beside it, which a `forkPoint` asked at the same time shares
      const [lines, up] = await Promise.all([gitAsync(ws, ...LOOK, 'status', '--porcelain=v2', '--branch'), this.upstreamAsync(ws)]);
      const status = lines.split('\n');
      if (status.some((line) => line && !line.startsWith('# '))) return true;
      // where the branch tracks that branch (a clone's card branch does), status counted the commits beyond it
      const ab = status.includes(`# branch.upstream ${up}`) ? status.find((line) => line.startsWith('# branch.ab +')) : undefined;
      const ahead = ab ? ab.split(' ')[2]!.slice(1) : await gitAsync(ws, 'rev-list', '--count', `${up}..HEAD`);
      if (ahead === '0') return false;
      // commits main holds as copies of its own (its unpushed commits rebased by a pull) are not the card's: a landing drops them
      return (await gitAsync(ws, 'rev-list', '--count', '--cherry-pick', '--right-only', `${up}...HEAD`)) !== '0';
    } catch {
      return true;
    }
  }

  /** Frees the workspace for other cards, the card's app there stopped; a worktree stays until the card's work has landed. A clone the configuration no longer names leaves the pool. */
  release(cardId: string) {
    const path = this.leasedBy(cardId);
    if (!path) return;
    if (this.preparing.has(cardId)) {
      this.releasing.add(cardId);
      return;
    }
    this.free(path, cardId);
  }

  /**
   * Takes the card's clone from it for other cards (the owner gave it to one waiting), losing
   * nothing: what is uncommitted there goes into a commit of Obeya's on the branch checked out
   * (`SAVED`), and the clone is free once git is done, holding the card's branch until the card
   * takes it from there (`lease` with `from`), which makes that work uncommitted again. Settles with
   * the clone; null where the card holds none, or git was still making it ready (it is freed once git
   * is, holding nothing of the card's yet). Where git fails, the clone stays the card's.
   */
  evict(cardId: string): Promise<string | null> {
    const path = this.leasedBy(cardId);
    if (!path || !this.cloned(path)) return Promise.resolve(null);
    const making = this.preparing.get(cardId);
    // a restored card's clone git is putting back on its branch holds its work: taken once git is done
    if (making && this.retaking.has(cardId)) return making.then(() => this.evict(cardId), () => this.evict(cardId));
    if (making) {
      this.release(cardId);
      return Promise.resolve(null);
    }
    return this.clearing(path, async () => {
      // given back while git was busy with it before
      if (this.leasedBy(cardId) !== path) return null;
      if (await gitAsync(path, ...LOOK, 'status', '--porcelain')) {
        await gitAsync(path, 'add', '--all');
        await gitAsync(path, ...AS_OBEYA, '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '--no-verify', '-m', `Uncommitted work, kept by Obeya as the card's workspace went to another card\n\n${SAVED}`);
      }
      // given back meanwhile (a stop that had asked git before) and perhaps taken by another card, which waits for this
      if (this.leasedBy(cardId) === path) this.free(path, cardId);
      return path;
    });
  }

  /**
   * Frees a free clone that uncommitted changes block, losing nothing: what is uncommitted there
   * (untracked files too, ignored ones aside) goes into a commit of Obeya's (`LEFTOVERS`) on a branch
   * of its own, `obeya-leftovers/<branch checked out>-<local time>`, made from the commit checked
   * out (a file staged otherwise than it is in the working tree first gets a commit of its own, as
   * staged), and the clone is clean on the branch it was on. Changes of line endings alone, none of
   * them staged, are dropped, keeping nothing. A clone with files git is told to assume unchanged is
   * left as it is: the reset would overwrite them unsaved. `path` is a clone of the pool by its full
   * path, or, with `host` (the machine's name as the pool names it), by its path there. Settles with
   * that branch, '' where nothing needed keeping, null where the clone is not a free one, holds what
   * cannot be kept, or git failed (the clone then stays as it was).
   */
  keepLeftovers(path: string, host?: string): Promise<string | null> {
    const ws = this.list().find((w) => (host === undefined ? w.path === path : pathThere(w.path) === path && (hostName(w.path) ?? HERE) === host))?.path;
    const free = () => !!ws && this.list().some((w) => w.path === ws && !w.card_id);
    if (!ws || !free() || !this.cloned(ws)) return Promise.resolve(null);
    // a reset into submodules would discard what is uncommitted in them, which the commit does not hold
    const git = (...args: string[]) => gitAsync(ws, '-c', 'submodule.recurse=false', ...args);
    return this.clearing(ws, async () => {
      // what the card that gave it back ran there may still write into it as it ends
      await stopping.get(ws);
      if (!free()) return null;
      let index: string | null = null;
      try {
        const status = await gitRun(ws, ['status', '--porcelain', '-z']);
        if (status.code !== 0) return null;
        if (!status.stdout) return '';
        const entries = statusEntries(status.stdout);
        // an assumed-unchanged file the reset would overwrite, though `add` leaves it out (`ls-files -v` tags it in lower case)
        const listed = await gitRun(ws, ['ls-files', '-v', '-z']);
        if (listed.code !== 0) return null;
        if (listed.stdout.split('\0').some((l) => /^[a-z] /.test(l))) {
          console.log(`clone ${ws}: files there are assumed unchanged; its leftovers stay for the owner to keep`);
          return null;
        }
        // a submodule's own changes no commit here holds, and the clone would stay dirty
        const stagedFiles = await gitRun(ws, ['ls-files', '--stage', '-z']);
        if (stagedFiles.code !== 0) return null;
        const gitlinks = new Set(stagedFiles.stdout.split('\0').flatMap((l) => (l.startsWith('160000 ') ? [l.slice(l.indexOf('\t') + 1)] : [])));
        if (entries.some((e) => gitlinks.has(e.path))) {
          console.log(`clone ${ws}: submodules there have changes; its leftovers stay for the owner to keep`);
          return null;
        }
        const staged = entries.some((e) => e.xy[0] !== ' ' && e.xy[0] !== '?');
        // line endings a tool wrote otherwise than the checkout did: nothing to keep
        if (!staged && !entries.some((e) => e.xy === '??') && (await gitRun(ws, ['diff', 'HEAD', '--quiet', '--ignore-cr-at-eol', '--no-ext-diff', '--no-textconv'])).code === 0) {
          await git('reset', '--quiet', '--hard', 'HEAD');
          console.log(`clone ${ws}: changes of line endings alone dropped; the clone is free`);
          return '';
        }
        const on = (await gitAsync(ws, 'branch', '--show-current')) || 'detached';
        // kept twice in the same second: the second gets a number
        let name = `obeya-leftovers/${on}-${stampOf(new Date())}`;
        for (let n = 2; (await gitRun(ws, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])).code === 0; n++) name = name.replace(/(-\d{6})(-\d+)?$/, `$1-${n}`);
        const commit = (tree: string, parent: string, what: string) =>
          gitAsync(ws, '-c', 'user.name=Obeya', '-c', 'user.email=obeya@localhost', 'commit-tree', tree, '-p', parent, '-m', `${what} on ${on}, kept by Obeya as it freed the clone for other cards\n\n${LEFTOVERS}`);
        // the index as it was, put back should git fail before the branch holds it all
        index = await gitAsync(ws, 'write-tree');
        let parent = 'HEAD';
        // a file staged otherwise than the working tree has it: `add` would replace what was staged
        if (entries.some((e) => e.xy[0] !== ' ' && e.xy[0] !== '?' && e.xy[1] !== ' ')) parent = await commit(index, 'HEAD', 'Staged');
        await git('add', '--all');
        const kept = await commit(await gitAsync(ws, 'write-tree'), parent, 'Left uncommitted');
        await gitAsync(ws, 'branch', name, kept);
        index = null;
        await git('reset', '--quiet', '--hard', 'HEAD');
        console.log(`clone ${ws}: what was left uncommitted there is kept in the branch ${name}; the clone is free`);
        return name;
      } catch (e) {
        console.error(`clone ${ws}: keeping its leftovers: ${messageOf(e)}`);
        if (index !== null) await gitRun(ws, ['read-tree', index]).catch(() => {});
        return null;
      } finally {
        // a card waiting for a clone takes it once a look finds it clean: a look begun before is of the clone as it was
        const before = this.looking.get(ws);
        void (before ?? Promise.resolve()).then(() => {
          this.looks.delete(ws);
          if (free()) void this.look(ws);
        });
      }
    });
  }

  /** Whether Obeya tried keeping the leftovers in a clone by itself (`tidy`), git is done there, and the clone still has the changes it tried them with. */
  private triedBefore(path: string): boolean {
    return this.tidied.get(path) === seenKey(this.looks.get(path)) && !this.clears.has(path);
  }

  /** Whether Obeya would keep the leftovers in a clone it made by itself (`tidy`): not while git is at it, nor again for the changes it tried them with. */
  private tidyable(path: string): boolean {
    return this.tidied.get(path) !== seenKey(this.looks.get(path)) && !this.clears.has(path) && !stopping.has(path);
  }

  /**
   * A clone Obeya made that a card would take but for its uncommitted changes: Obeya keeps them
   * (`keepLeftovers`) by itself, once for the changes it was found with, so that a card does not
   * wait for the owner to clean up after another.
   */
  private tidy(path: string) {
    if (!this.tidyable(path)) return;
    this.tidied.set(path, seenKey(this.looks.get(path)));
    void this.keepLeftovers(path);
  }

  /**
   * Removes the copy of a card's branch from the clone it was kept in (`evict`), once the card has
   * taken it to another clone: a stale copy would hold the clone's folder on disk as unlanded work.
   * Where that clone is free and still on the branch, it goes to the main branch first. Best effort.
   */
  private dropCopy(from: string, branch: string, base: string): Promise<unknown> {
    return this.clearing(from, async () => {
      if ((await gitAsync(from, 'branch', '--show-current')) === branch) {
        // only a free clone leaves the branch; one a card took meanwhile is on that card's own
        if (!this.list().some((w) => w.path === from && !w.card_id)) return;
        await gitAsync(from, 'checkout', '--quiet', '--detach', await this.mainIn(from, base));
      }
      await gitAsync(from, 'branch', '--quiet', '-D', branch);
    }).catch(() => {});
  }

  /**
   * Frees a clone or worktree for other cards; a clone the configuration no longer names leaves the
   * pool, and its folder goes where nothing would be lost. `card`: it worked there, and what it ran
   * there (its app, a dev server) ends (`quiet`), before another card may take it: nothing else
   * would end it while the workspace waits in the pool, for weeks perhaps, holding its memory. The
   * stop is under `stopping`, not `clearing`: called from within a `clearing` of the same path before
   * that one is recorded, a second one would not be waited for.
   */
  private free(path: string, card?: string) {
    const leaves = this.leaving.delete(path);
    if (leaves) this.store.removeWorkspace(path);
    else this.store.setLease(path, null);
    if (card) {
      const quieted = this.quiet(path, card).catch(() => {});
      stopping.set(path, quieted);
      void quieted.then(() => stopping.get(path) === quieted && stopping.delete(path));
    }
    if (leaves) return this.retire(path);
    // what the card left in it decides whether the next one takes it
    if (this.cloned(path) && !this.looks.has(path)) void this.look(path);
  }

  /**
   * Frees the workspace at `path`, whose card will not work in it again (deleted, done with it, or
   * its workstream done without it), losing nothing: a clone keeps the card's branch and whatever
   * else it holds, and is free for other cards (one with uncommitted changes takes none until it is
   * clean); a clean worktree goes and its branch stays, a worktree with uncommitted changes stays as
   * it is (it takes no slot). Settles with whether it freed it: once git is done with the worktree,
   * and with what else git does to the workspace now (a discarded prototype's clone cleaned), so
   * that no other card takes it half cleaned. One freed meanwhile counts as freed.
   */
  abandon(path: string): Promise<boolean> {
    return this.clearing(path, async () => {
      const by = this.list().find((w) => w.path === path)?.card_id;
      if (!by) return true;
      // one git is still making ready is freed once git is done
      if (this.preparing.has(by)) return false;
      if (this.cloned(path)) {
        this.free(path, by);
        return true;
      }
      if (existsSync(path)) {
        if ((await gitTry(path, ...LOOK, 'status', '--porcelain')) !== '') return false;
        await this.quiet(path);
        if ((await gitTry(this.o.repoPath, 'worktree', 'remove', path)) === null) return false;
      }
      this.store.removeWorkspace(path);
      return true;
    });
  }

  /**
   * Runs `fn`, git's work on the workspace at `path` that frees, discards or hands it over, once
   * what git does there already is through: without blocking the server, which in a large
   * repository (a checkout of thousands of files) or over SSH would answer nothing meanwhile.
   */
  private clearing<T>(path: string, fn: () => Promise<T>): Promise<T> {
    return oneAtATime(this.clears, path, fn);
  }

  /** Settles once what git does at the workspace for the card that held it before (`clearing`), and the stop of what that card ran there (`stopping`), are through. */
  private async through(path: string) {
    await this.clears.get(path)?.catch(() => {});
    await stopping.get(path);
  }

  /**
   * A deleted card restored takes back the clone it had, while that one is still free, and git puts
   * it back on the card's `branch` in the background: another card may have worked there meanwhile.
   * Where git cannot, the clone is freed again and `ready` fails: with `BranchGone` where the
   * branch is no longer there, else with the card's branch staying there (`dirtyWorkspaces` where
   * another card left uncommitted changes). Null where it takes none: a worktree is made again on its branch.
   */
  retake(cardId: string, path: string, branch: string): Lease | null {
    const own = this.leasedBy(cardId);
    if (own) return { path: own, ready: this.preparing.get(cardId) ?? null };
    if (!this.cloned(path) || !this.list().some((w) => w.path === path && !w.card_id)) return null;
    this.take(path, cardId);
    this.retaking.add(cardId);
    const lease = this.prepare(
      cardId,
      path,
      async () => {
        // what git still does there for the card that held it last, and the stop of what it ran there, are through first
        await this.through(path);
        if ((await gitAsync(path, 'branch', '--show-current')) === branch) return path;
        if (!(await gitAsync(path, 'branch', '--list', branch))) throw new BranchGone(`${path}: the branch ${branch} is no longer there`);
        if (await gitAsync(path, ...LOOK, 'status', '--porcelain')) throw new WorkspaceError(`${path}: another card left uncommitted changes there`, SHORT_CODE.dirty);
        await gitAsync(path, 'checkout', '--quiet', branch);
        return path;
      },
      (at) => this.free(at),
    );
    void lease.ready!.catch(() => {}).finally(() => this.retaking.delete(cardId));
    return lease;
  }

  /**
   * The card's workspace and the commit its branch left the branch it lands on at, where it has
   * one: what the branch changes is told by comparing its `HEAD` with that commit. `changing`: only
   * where the branch changes that file since then, which one call of git tells most of the time.
   */
  async forkPoint(cardId: string, changing?: string): Promise<{ ws: string; base: string } | null> {
    const ws = this.leasedBy(cardId);
    if (!ws) return null;
    try {
      const up = await this.upstreamAsync(ws);
      const diff = (...since: string[]) => gitRun(ws, ['diff', '--quiet', '--no-ext-diff', '--no-textconv', ...since, 'HEAD', '--', changing!]);
      // `--merge-base`: from the one commit where they parted; where criss-cross merges left several,
      // git refuses (`a...b` would pick one of its own, not always the one `merge-base` names), and
      // the diff from the one named tells
      const quick = changing ? (await diff('--merge-base', up)).code : null;
      if (quick === 0) return null;
      const base = await gitAsync(ws, 'merge-base', 'HEAD', up);
      if (quick !== null && quick !== 1 && (await diff(base)).code === 0) return null;
      return { ws, base };
    } catch {
      return null;
    }
  }

  /** The files under `dir` that the card's branch adds, against where its own work starts (`base`). */
  async addedFiles(cardId: string, dir: string): Promise<string[]> {
    const ws = this.leasedBy(cardId);
    if (!ws) return [];
    try {
      return (await gitAsync(ws, 'diff', '--name-only', '--diff-filter=A', await this.base(ws), 'HEAD', '--', dir)).split('\n').filter(Boolean);
    } catch {
      return [];
    }
  }

  /**
   * Lands the card's committed branch on the Obeya checkout's default branch by rebasing (or,
   * when only the replay conflicts, squashing) and fast-forwarding. The workspace stays with the
   * card, so its worker can finish what remains; `removeLanded` frees it. Returns what went wrong
   * (`worker` problems are the worker's to fix, the others stop at the Obeya checkout), or how
   * the default branch moved. A checkout found off the default branch is put back on it where
   * nothing would be lost (`backOnBase`), else the worker hears what is in the way. `trailer` goes into the message of the commit that lands last.
   * `push`: the default branch then goes to `origin` too, never forced; a refused push leaves the
   * landing as it is and says why (`Landed.pushed`).
   */
  landOnMain(cardId: string, branch: string, trailer?: string, push = false): Promise<LandProblem | Landed> {
    return oneAtATime(landings, this.o.repoPath, async () => {
      const landed = await this.land(cardId, branch, trailer);
      // the other machines' clones follow the main branch; a worker there that is told of a conflict rebases onto it at once
      const followed = this.syncMirrors();
      if ('code' in landed && hostName(this.leasedBy(cardId) ?? '') !== null) await followed;
      return push && !('code' in landed) ? { ...landed, pushed: await this.pushLanded() } : landed;
    });
  }

  /** The checkout's default branch to `origin`, never forced, after a landing on it (`landOnMain`). */
  private async pushLanded(): Promise<NonNullable<Landed['pushed']>> {
    const repo = this.o.repoPath;
    let branch = '';
    try {
      branch = await this.checkoutBase();
      const r = await gitRun(repo, ['push', '--quiet', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], { env: NO_PROMPT, timeout: PUSH_TIMEOUT_MS });
      return r.code === 0 ? { branch } : { branch, ...pushRefusal(r.stderr || r.stdout) };
    } catch (e) {
      return { branch, problem: messageOf(e) };
    }
  }

  private async land(cardId: string, branch: string, trailer?: string): Promise<LandProblem | Landed> {
    const ws = this.leasedBy(cardId);
    if (!ws) return { code: 'land', worker: false, detail: 'the card has no workspace' };
    const repo = this.o.repoPath;
    let switched: { branch: string | null; commit: string } | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        const refs = this.cloned(ws) ? await readBranches(ws) : undefined;
        const base = await this.mainAsync(ws, refs);
        // a clone goes onto main as the checkout has it: its origin may be the remote, which lacks what landed here since
        const onto = refs !== undefined ? () => mainInClone(repo, ws, base, refs) : async () => base;
        const problem = await rebased(ws, base, onto);
        if (problem) return problem;
        await withTrailer(ws, trailer);
        const back = await ensureOnBase(repo, base);
        if (back && 'code' in back) return back;
        if (back) switched ??= back;
      } catch (e) {
        return { code: 'land', worker: false, detail: messageOf(e) };
      }
      let tip = branch;
      try {
        let from: string;
        if (this.cloned(ws)) {
          // by its commit, not FETCH_HEAD, which another fetch in the checkout may write meanwhile
          tip = await gitAsync(ws, 'rev-parse', `refs/heads/${branch}^{commit}`);
          await fetchFrom(repo, ws, [branch], ['--no-write-fetch-head']);
          from = await gitAsync(repo, 'rev-parse', 'HEAD');
        } else from = await gitAsync(repo, 'rev-parse', 'HEAD');
        await gitAsync(repo, 'merge', '--ff-only', '--quiet', tip);
        const to = await gitAsync(repo, 'rev-parse', 'HEAD');
        if (!switched) return { from, to };
        const commits = Number(await gitAsync(repo, 'rev-list', '--count', `HEAD..${switched.branch ?? switched.commit}`).catch(() => '0'));
        return { from, to, switched: { ...switched, commits } };
      } catch (e) {
        // main moved while the branch was rebased (a commit made in the checkout by hand), as far as git can tell: once more onto it
        const moved = !(await isAncestor(repo, 'HEAD', tip, true));
        if (moved && attempt === 0) continue;
        // else typically local changes in the Obeya checkout that the fast-forward would overwrite
        return { code: moved ? 'land' : 'landMerge', worker: false, detail: messageOf(e) };
      }
    }
  }

  /**
   * After a pull request was merged on the forge where work lands on the local main (a review
   * card's): the checkout gets the merge from `origin` as `git pull` does, the owner's own way of
   * pulling (rebase or merge) kept, else rebased (`pullMode`), one landing at a time. Where the
   * local main's unpushed commits would stop the pull on a conflict (`replayClash`), nothing is
   * pulled, and it says where (`stopped`); a pull that fails all the same is undone and says why.
   */
  pullMain(): Promise<Pulled | { problem: string } | { stopped: PullStopped }> {
    return oneAtATime(landings, this.o.repoPath, () => this.pull());
  }

  private async pull(): Promise<Pulled | { problem: string } | { stopped: PullStopped }> {
    const repo = this.o.repoPath;
    try {
      const base = await this.checkoutBase();
      if ((await gitAsync(repo, 'branch', '--show-current')) !== base) return { problem: `the checkout is not on ${base}` };
      const from = await gitAsync(repo, 'rev-parse', 'HEAD');
      // a merge or rebase of the owner's under way is theirs: nothing is pulled into it, nor undone
      const busy = await underway(repo);
      if (busy) return { problem: `the checkout is in the middle of a ${busy}` };
      const upstream = await fetchedMain(repo, base);
      if (await diverged(repo, `refs/heads/${base}`, upstream)) {
        const clash = await replayClash(repo, base, upstream, `${upstream}^{tree}`);
        if (clash) {
          // the worker that resolves it may be on another machine, which fetches both from there
          await this.syncMirrors();
          return { stopped: { ...clash, main: from, upstream } };
        }
      }
      try {
        await gitAsync(repo, '-c', 'core.editor=true', 'pull', '--quiet', '--no-edit', ...(await pullMode(repo, base, upstream)), 'origin', base);
      } catch (e) {
        // a rebase or merge that stopped on a conflict is taken back: the checkout stays as it was
        await gitAsync(repo, 'rebase', '--abort').catch(() => gitAsync(repo, 'merge', '--abort')).catch(() => {});
        return { problem: messageOf(e) };
      }
      const to = await gitAsync(repo, 'rev-parse', 'HEAD');
      // rebased (Obeya's way where the local main has commits of its own, or the owner's): its unpushed commits have new hashes now
      if (await isAncestor(repo, from, to, false)) return { from, to };
      return { from, to, rewritten: await rewrites(repo, from, upstream, to).catch(() => ({ commits: {}, bases: {} })) };
    } catch (e) {
      return { problem: messageOf(e) };
    }
  }

  /**
   * Pushes the checkout's main to `origin`, never forced: what landed on it and nobody pushed goes
   * out. Where `origin`'s main has commits the local one lacks, they are pulled first as `pullMain`
   * pulls them; where that would stop on a conflict, nothing is pushed and it says why. Returns
   * where `origin`'s main stood before and stands now, and the unpushed commits that pull rebased
   * (`Pulled.rewritten`).
   */
  pushMain(): Promise<{ from: string; to: string; rewritten?: Rewritten } | { problem: string; rewritten?: Rewritten }> {
    return oneAtATime(landings, this.o.repoPath, async () => {
      const repo = this.o.repoPath;
      try {
        const base = await this.checkoutBase();
        const from = await fetchedMain(repo, base);
        let pulled: Awaited<ReturnType<Workspaces['pull']>> | undefined;
        if (!(await isAncestor(repo, from, `refs/heads/${base}`, false))) {
          pulled = await this.pull();
          if ('stopped' in pulled) return { problem: `origin's ${base} has commits of its own that conflict with the local ${base}'s (${pulled.stopped.commit.slice(0, 7)} “${pulled.stopped.subject}” in ${pulled.stopped.files.join(', ')})` };
          if ('problem' in pulled) return pulled;
        }
        const to = await gitAsync(repo, 'rev-parse', `refs/heads/${base}`);
        const rewritten = pulled && 'rewritten' in pulled ? pulled.rewritten : undefined;
        try {
          await gitAsync(repo, 'push', '--quiet', 'origin', `refs/heads/${base}:refs/heads/${base}`);
        } catch (e) {
          // what the pull rewrote stays rewritten
          return { problem: messageOf(e), ...(rewritten ? { rewritten } : {}) };
        }
        return { from, to, ...(rewritten ? { rewritten } : {}) };
      } catch (e) {
        return { problem: messageOf(e) };
      }
    });
  }

  /**
   * Whether pulling the pull request at `head` into the checkout once it is merged would stop on a
   * conflict with the local main's commits nobody pushed yet (`replayClash`), told before the merge
   * without touching the checkout: the merge onto `origin`'s main and the pull's replay are made in
   * git's object store alone. Null where nothing would stop, or where it cannot tell: the PR
   * conflicts with `origin`'s main itself (which the forge shows), or its head is nowhere to fetch.
   */
  clashBeforeMerge(cardId: string, head: string): Promise<PullClash | null> {
    return oneAtATime(landings, this.o.repoPath, async () => {
      const repo = this.o.repoPath;
      const base = await this.checkoutBase();
      const known = async () => (await gitRun(repo, ['cat-file', '-e', `${head}^{commit}`])).code === 0;
      // a clone's commits are not the checkout's: the review card's workspace holds the head it reviewed
      const ws = this.leasedBy(cardId);
      if (!(await known()) && ws) await fetchFrom(repo, ws, [head], ['--no-write-fetch-head']).catch(() => {});
      if (!(await known())) return null;
      const upstream = await fetchedMain(repo, base);
      const merged = await gitRun(repo, ['merge-tree', '--write-tree', '--no-messages', upstream, head]);
      if (merged.code !== 0) return null;
      return replayClash(repo, base, upstream, merged.stdout.trim().split('\n')[0]!);
    });
  }

  /**
   * After `pullMain` stopped (`at`), a card's worker rebased the local main's unpushed commits
   * onto `origin`'s main in its workspace `ws` and resolved the conflict there: the checkout's main goes
   * to the workspace's `HEAD`, with whatever landed on it since `at.main` put on top. Those commits
   * were never pushed, so this rewrites no published history. What is wrong with the workspace is
   * the worker's (`main` where the local main moved on meanwhile and those commits do not go on
   * top by themselves); what blocks the checkout the owner's. `already` where the checkout has the
   * merge by now (the owner pulled it). `rewritten`: each unpushed commit's new one (`rewrites`).
   */
  landResolution(ws: string, at: { main: string; upstream: string }): Promise<(Landed & { rewritten: Rewritten }) | { already: string } | (LandProblem & { main?: string })> {
    return oneAtATime(landings, this.o.repoPath, async () => {
      if (!ws) return { code: 'land', worker: false, detail: 'the card has no workspace' };
      const repo = this.o.repoPath;
      try {
        if (await gitAsync(ws, ...LOOK, 'status', '--porcelain')) return { code: 'landDirty', worker: true, detail: 'uncommitted changes in the workspace, or a rebase not finished there' };
        if (!(await gitAsync(ws, 'branch', '--show-current'))) return { code: 'landConflict', worker: true, detail: 'the workspace is on no branch: finish the rebase (git rebase --continue) so that HEAD stands on a branch' };
        const base = await this.checkoutBase();
        const back = await ensureOnBase(repo, base);
        if (back && 'code' in back) return { ...back, worker: false };
        const now = await gitAsync(repo, 'rev-parse', `refs/heads/${base}`);
        if (await isAncestor(repo, at.upstream, now, false)) return { already: now };
        if (!(await isAncestor(repo, at.main, now, false))) return { code: 'land', worker: false, detail: `the local ${base} no longer holds ${at.main.slice(0, 7)}, where it stood when the pull stopped: it was changed by hand` };
        const cloned = this.cloned(ws);
        const own = (await gitAsync(ws, 'rev-parse', 'HEAD')) as string;
        if (cloned) await giveCommits(repo, ws, at.upstream, now);
        if (!(await isAncestor(ws, at.upstream, own, false)))
          return { code: 'landConflict', worker: true, detail: `your HEAD (${own.slice(0, 7)}) does not build on ${at.upstream.slice(0, 7)}, origin's ${base} with the merge: rebase the local ${base}'s commits onto it` };
        if (now !== at.main) {
          // what landed on the local main while the worker resolved goes on top of its work
          try {
            await gitAsync(ws, 'cherry-pick', '--quiet', '--allow-empty', `${at.main}..${now}`);
          } catch (e) {
            await gitAsync(ws, 'cherry-pick', '--abort').catch(() => {});
            return { code: 'landConflict', worker: true, main: now, detail: `the local ${base} moved on to ${now.slice(0, 7)} meanwhile, and its new commits (${at.main.slice(0, 7)}..${now.slice(0, 7)}) conflict with your branch: put them on top of it (git cherry-pick ${at.main.slice(0, 7)}..${now.slice(0, 7)}) and resolve that too. ${messageOf(e)}` };
          }
        }
        const tip = await gitAsync(ws, 'rev-parse', 'HEAD');
        if (cloned) await fetchFrom(repo, ws, [tip], ['--no-write-fetch-head']);
        // a commit made in the checkout by hand meanwhile would be lost with the reset: it goes on top first, at the next handover
        if ((await gitAsync(repo, 'rev-parse', 'HEAD')) !== now || (await gitAsync(repo, 'branch', '--show-current')) !== base)
          return { code: 'landConflict', worker: true, main: now, detail: `the local ${base} moved on once more while Obeya landed your branch, which holds what landed on it up to ${now.slice(0, 7)} now: call ready_for_review again` };
        try {
          // never pushed, so moving the local main there rewrites no published history; the owner's uncommitted changes are kept, or it stops
          await gitAsync(repo, 'reset', '--quiet', '--keep', tip);
        } catch (e) {
          return { code: 'landMerge', worker: false, detail: messageOf(e) };
        }
        return { from: now, to: tip, rewritten: await rewrites(repo, now, at.upstream, tip) };
      } catch (e) {
        return { code: 'land', worker: false, detail: messageOf(e) };
      }
    });
  }

  /**
   * Where `origin` has no main branch yet (a clone of an empty remote), the local one goes there,
   * never forced, so that the first pull request has a base to go onto (`BaseOnOrigin`). Asks
   * `origin` only where the checkout knows no such branch of it.
   */
  baseOnOrigin(): Promise<BaseOnOrigin> {
    return oneAtATime(landings, this.o.repoPath, async () => {
      const repo = this.o.repoPath;
      const base = await this.checkoutBase();
      if (!base || (await gitTry(repo, 'remote', 'get-url', 'origin')) == null) return null;
      if ((await gitTry(repo, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`)) != null) return null;
      if ((await gitTry(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${base}`)) == null) return null;
      const there = await gitRun(repo, ['ls-remote', '--heads', 'origin', `refs/heads/${base}`], { env: NO_PROMPT, timeout: PUSH_TIMEOUT_MS }).catch(() => null);
      // where origin cannot be asked, or has the branch after all, the pull request goes as it would
      if (there?.code !== 0 || there.stdout.trim()) return null;
      const r = await gitRun(repo, ['push', '--quiet', 'origin', `refs/heads/${base}:refs/heads/${base}`], { env: NO_PROMPT, timeout: PUSH_TIMEOUT_MS }).catch((e) => ({ code: 1, stdout: '', stderr: messageOf(e) }));
      return r.code === 0 ? { pushed: base } : { branch: base, problem: pushRefusal(r.stderr || r.stdout).problem };
    });
  }

  /** The default branch of the Obeya checkout. */
  private async checkoutBase(): Promise<string> {
    const repo = this.o.repoPath;
    return branchSetting(repo) || (await detectBranch(repo));
  }

  /**
   * Which of the landings `ranges` (each the commits `base..commit` put on the default branch) holds
   * `commit`: its index, or -1 where none does (a commit made by hand, or one rewritten since).
   */
  async landingOf(commit: string, ranges: { base: string; commit: string }[]): Promise<number> {
    const repo = this.o.repoPath;
    for (const [i, r] of ranges.entries()) if ((await isAncestor(repo, commit, r.commit, false)) && !(await isAncestor(repo, commit, r.base, false))) return i;
    return -1;
  }

  /**
   * Lands the card's committed branch on the default branch of `origin` without a pull request:
   * rebased (or squashed) onto it as in `landOnMain`, then pushed there, never forced. When the
   * push is turned away because the default branch moved meanwhile, it fetches, rebases and pushes
   * once more. The Obeya checkout is left as it is; the workspace stays with the card. `trailer`
   * as in `landOnMain`.
   */
  pushToMain(cardId: string, trailer?: string): Promise<LandProblem | Landed> {
    return oneAtATime(landings, this.o.repoPath, () => this.push(cardId, trailer));
  }

  private async push(cardId: string, trailer?: string): Promise<LandProblem | Landed> {
    const ws = this.leasedBy(cardId);
    if (!ws) return { code: 'land', worker: false, detail: 'the card has no workspace' };
    for (let attempt = 0; ; attempt++) {
      let base: string;
      let from: string;
      try {
        // work landed on the local main until just now: the clone's origin is still the one that stands for the checkout, and the push would end there
        if (hostName(ws) !== null && (await this.mirrorOf(ws))) return { code: 'landPush', worker: false, detail: `the clones on ${hostName(ws)} are still being set to the repository's remote: approve again in a minute` };
        base = await this.mainAsync(ws);
        const upstream = `origin/${base}`;
        const problem = await rebased(ws, base, () => gitAsync(ws, 'fetch', '--quiet', 'origin').then(() => upstream));
        if (problem) return problem;
        await withTrailer(ws, trailer);
        from = await gitAsync(ws, 'rev-parse', upstream);
      } catch (e) {
        return { code: 'landPush', worker: false, detail: messageOf(e) };
      }
      try {
        await gitAsync(ws, 'push', '--quiet', 'origin', `HEAD:refs/heads/${base}`);
        return { from, to: await gitAsync(ws, 'rev-parse', 'HEAD') };
      } catch (e) {
        const detail = messageOf(e);
        // the default branch moved since the fetch, or while pushing; anything else (a protected branch, say) is the owner's
        if (attempt === 0 && /non-fast-forward|fetch first|\[rejected\]|cannot lock ref|failed to update ref/.test(detail)) continue;
        return { code: 'landPush', worker: false, detail };
      }
    }
  }

  /**
   * The default branch as the card's workspace has it for taking back landed work: the Obeya
   * checkout's (`local`, fetched into a clone from the checkout, as a landing does) or the remote's
   * (`origin`, fetched). Returns its name and commit.
   */
  private async mainFor(ws: string, onto: 'local' | 'origin'): Promise<{ main: string; upstream: string }> {
    const refs = this.cloned(ws) ? await readBranches(ws) : undefined;
    const main = await this.mainAsync(ws, refs);
    if (onto === 'origin') {
      await gitAsync(ws, 'fetch', '--quiet', 'origin');
      return { main, upstream: await gitAsync(ws, 'rev-parse', `refs/remotes/origin/${main}`) };
    }
    return { main, upstream: refs !== undefined ? await mainInClone(this.o.repoPath, ws, main, refs) : await gitAsync(ws, 'rev-parse', `refs/heads/${main}`) };
  }

  /**
   * Puts the card's branch, in its workspace, on a commit that takes landed work (`base..commit`)
   * back off the default branch as `onto` has it (`mainFor`): that branch's tree without what the work
   * changed, as `git revert` makes it (a three-way merge with `commit` as the base), whatever
   * commits and merges the work landed as. Uncommitted changes in the workspace go. Returns the
   * default branch and the commit, or what stands in the way: a conflict with what changed on the
   * default branch since, or the work no longer on it.
   */
  async revertLanded(cardId: string, given: { base: string; commit: string; head?: string }, onto: 'local' | 'origin', title: string): Promise<{ main: string; revert: string; base: string } | LandProblem> {
    const ws = this.leasedBy(cardId);
    if (!ws) return { code: 'land', worker: false, detail: 'the card has no workspace' };
    try {
      const { main, upstream } = await this.mainFor(ws, onto);
      const landed = { base: await mergedBase(ws, given), commit: given.commit };
      if (!(await isAncestor(ws, landed.commit, upstream, false))) return { code: 'land', worker: false, detail: `${landed.commit.slice(0, 7)} is no longer on ${main}` };
      const merged = await gitRun(ws, ['merge-tree', '--write-tree', '--name-only', '--merge-base', landed.commit, upstream, landed.base]);
      const [tree, ...rest] = merged.stdout.trim().split('\n');
      if (merged.code !== 0) {
        const files = merged.code === 1 ? rest.slice(0, rest.indexOf('') < 0 ? undefined : rest.indexOf('')).filter(Boolean) : [];
        return { code: 'landConflict', worker: false, files, detail: files.length ? `changes made on ${main} since conflict with it in ${files.join(', ')}` : merged.stderr.trim() || `git merge-tree exited with ${merged.code}` };
      }
      if (tree === (await gitAsync(ws, 'rev-parse', `${upstream}^{tree}`))) return { code: 'landEmpty', worker: false, detail: `${main} no longer has what the work changed` };
      const own = (await gitAsync(ws, 'log', '--no-merges', '--format=%h %s', `${landed.base}..${landed.commit}`)).split('\n').filter(Boolean);
      const subject = own.length === 1 ? own[0]!.slice(own[0]!.indexOf(' ') + 1) : title;
      const what = own.length === 1 ? `commit ${landed.commit}` : `commits ${landed.base.slice(0, 12)}..${landed.commit.slice(0, 12)}`;
      const revert = await gitAsync(ws, 'commit-tree', tree!, '-p', upstream, '-m', `Revert "${subject}"\n\nThis reverts ${what}.`);
      await gitAsync(ws, 'reset', '--quiet', '--hard', revert);
      return { main, revert, base: landed.base };
    } catch (e) {
      return { code: 'land', worker: false, detail: messageOf(e) };
    }
  }

  /**
   * Puts reverted work (`base..commit`) back onto the card's branch, in its workspace: one commit
   * on the default branch as `onto` has it now (`mainFor`), with the work's commit messages. Returns
   * it, or null where it no longer applies cleanly there: the branch then stands on the default
   * branch alone. Uncommitted changes in the workspace go.
   */
  async reapply(cardId: string, landed: { base: string; commit: string }, onto: 'local' | 'origin'): Promise<string | null> {
    const ws = this.leasedBy(cardId);
    if (!ws) throw new WorkspaceError('the card has no workspace', 'noWorkspace');
    const { upstream } = await this.mainFor(ws, onto);
    await gitAsync(ws, 'reset', '--quiet', '--hard', upstream);
    const merged = await gitRun(ws, ['merge-tree', '--write-tree', '--merge-base', landed.base, upstream, landed.commit]);
    if (merged.code !== 0) return null;
    const trailers: string[] = [];
    const bodies = (await gitAsync(ws, 'log', '--reverse', '--no-merges', '--format=%B%x00', `${landed.base}..${landed.commit}`))
      .split('\0')
      .map((m) =>
        m
          .split('\n')
          .filter((line) => !(/^[\w-]+-by: /i.test(line) && trailers.push(line)))
          .join('\n')
          .trim()
          // a squash merge's subject names the pull request it came from, which this commit is not
          .replace(/^(.*?) \(#\d+\)$/m, '$1'),
      )
      .filter(Boolean);
    const message = [...bodies, [...new Set(trailers)].join('\n')].filter(Boolean).join('\n\n') || 'Reapply the reverted work';
    const back = await gitAsync(ws, 'commit-tree', merged.stdout.trim().split('\n')[0]!, '-p', upstream, '-m', message);
    await gitAsync(ws, 'reset', '--quiet', '--hard', back);
    return back;
  }

  /** Puts the card's branch, in its workspace, on `commit`; uncommitted changes there go. */
  async resetBranch(cardId: string, commit: string): Promise<void> {
    const ws = this.leasedBy(cardId);
    if (ws) await gitAsync(ws, 'reset', '--quiet', '--hard', commit);
  }

  /** Pushes the card's branch, as its workspace has it, to `origin` as `name`, over whatever that branch held. */
  async pushAs(cardId: string, name: string): Promise<void> {
    const ws = this.leasedBy(cardId);
    if (!ws) throw new WorkspaceError('the card has no workspace', 'noWorkspace');
    await gitAsync(ws, 'push', '--quiet', '--force', 'origin', `HEAD:refs/heads/${name}`);
  }

  /**
   * Removes a card's worktree at `ws`, its processes ended first (`quiet`). Where git fails after
   * taking the worktree off its list (on a file of its folder it cannot delete, a path too long on
   * Windows), the folder goes without git; the failure stands where the folder stays, and where git
   * still lists the worktree (one locked, say) or the folder was none of its worktrees.
   */
  private async removeWorktree(ws: string) {
    if (!existsSync(ws)) return;
    await this.quiet(ws);
    // where git keeps the worktree on its list, read before git deletes anything of the folder
    const listed = await worktreeAdmin(ws);
    try {
      await gitAsync(this.o.repoPath, 'worktree', 'remove', '--force', ws);
    } catch (e) {
      if (!listed || (await existsAsync(listed))) throw e;
      console.error(`workspace ${ws}: git took it off its list but could not remove its folder, removing that itself: ${messageOf(e)}`);
      await rm(ws, { recursive: true, force: true }).catch(() => {});
      if (await existsAsync(ws)) throw e;
    }
  }

  /**
   * Frees the workspace of work that has landed, once its worker is done: a worktree and its
   * branch are removed (a branch with commits that never landed stays), a clone is free again.
   * Settles once git is done; the card's worktree made again meanwhile waits for it.
   */
  async removeLanded(cardId: string, branch: string): Promise<void> {
    const ws = this.leasedBy(cardId);
    if (!ws) return;
    if (this.cloned(ws)) return this.release(cardId);
    this.store.removeWorkspace(ws);
    await this.clearing(ws, async () => {
      await this.removeWorktree(ws);
      try {
        await deleteBranch(this.o.repoPath, branch, '-d');
      } catch (e) {
        console.error(`keeping branch ${branch}:`, messageOf(e));
      }
    });
  }

  /**
   * Throws the card's work away: a prototype never lands. A worktree and its branch are
   * removed; a clone goes back to its default branch, without the card's branch, and is free again
   * once git is done there (where git fails, it stays the card's). Settles once git is done.
   */
  async discard(cardId: string, branch: string): Promise<void> {
    const ws = this.leasedBy(cardId);
    if (!ws) return;
    if (!this.cloned(ws)) {
      this.store.removeWorkspace(ws);
      return this.clearing(ws, async () => {
        await this.removeWorktree(ws);
        await deleteBranch(this.o.repoPath, branch, '-D');
      });
    }
    await this.clearing(ws, async () => {
      // handed over or given back while git was busy with it before
      if (this.leasedBy(cardId) !== ws) return;
      if (await existsAsync(ws)) {
        await gitAsync(ws, 'reset', '--quiet', '--hard');
        await gitAsync(ws, 'clean', '--quiet', '-fd');
        await gitAsync(ws, 'checkout', '--quiet', '--detach', await this.mainIn(ws, await this.mainAsync(ws)));
        await deleteBranch(ws, branch, '-D');
      }
      this.release(cardId);
    });
  }

  /**
   * Hands card `from`'s workspace and branch to card `to`, which goes on with the work there (an
   * idea built on its prototype); what `from` ran there ends. The branch is renamed to `rename` when that name is free; the
   * worktree keeps its directory. Settles with the workspace and the branch as they are now, once
   * git has renamed it; the workspace stays `from`'s until then.
   */
  async transfer(from: string, to: string, branch: string, rename?: string): Promise<{ path: string; branch: string }> {
    const path = this.leasedBy(from);
    if (!path) throw new WorkspaceError('the card has no workspace', 'noWorkspace');
    return this.clearing(path, async () => {
      // handed over or given back while git was busy with it before
      if (this.leasedBy(from) !== path) throw new WorkspaceError('the card has no workspace', 'noWorkspace');
      if (this.preparing.has(from)) throw new WorkspaceError('git is still preparing the workspace of the card it comes from');
      if (this.leasedBy(to)) throw new WorkspaceError('the card it goes to has a workspace of its own');
      // in a worktree the branch lives in the Obeya checkout, in a clone in the clone
      const repo = this.cloned(path) ? path : this.o.repoPath;
      let now = branch;
      if (rename && rename !== branch && !(await gitAsync(repo, 'branch', '--list', rename))) {
        await gitAsync(repo, 'branch', '-m', branch, rename);
        now = rename;
      }
      // either card moved on while git renamed the branch (the one it comes from discarded, the one it goes to started): back as it was
      const moved = this.leasedBy(from) !== path ? 'the card it comes from gave its workspace up meanwhile' : this.leasedBy(to) ? 'the card it goes to took a workspace of its own meanwhile' : null;
      if (moved) {
        if (now !== branch) await gitAsync(repo, 'branch', '-m', now, branch).catch(() => {});
        throw new WorkspaceError(moved);
      }
      this.store.setLease(path, to);
      // what the one it comes from left running carries that card's mark: nothing would end it as this one gives the workspace back
      await this.endIn(path, from);
      return { path, branch: now };
    });
  }

  /**
   * What the card's branch changes so far, committed or not: each file relative to the repository
   * root, with the changed line ranges and git's function context, so a judge can tell whether two
   * cards edit the same place. A new file has no ranges. Without blocking the server, and with
   * line ranges for the first `CHANGES_LISTED` files only: a branch that changes thousands of
   * files takes git minutes to diff in full, and the judge reads a few dozen.
   */
  async changes(cardId: string): Promise<Change[]> {
    const ws = this.leasedBy(cardId);
    if (!ws || !mayExist(ws)) return [];
    try {
      const base = await this.base(ws);
      const [files, fresh] = await Promise.all([worktreeNames(ws, base), untracked(ws)]);
      const only = files.length > CHANGES_LISTED ? ['--', ...(pathspecBatches(files.slice(0, CHANGES_LISTED))[0] ?? [])] : [];
      const diff = files.length ? await gitAsync(ws, ...LOOK, 'diff', '-U0', '--no-color', '--no-ext-diff', base, ...only) : '';
      const added = fresh.slice(0, Math.max(0, CHANGES_LISTED - files.length));
      return [...parseChanges(diff), ...added.map((file) => ({ file, regions: [] }))];
    } catch {
      return [];
    }
  }

  /**
   * The card's change in its workspace: its branch against where it left the branch it is built on,
   * committed or not, with new files not yet added; null without a workspace (or one git cannot read).
   */
  async diff(cardId: string, full: boolean): Promise<CardDiff | null> {
    const ws = this.leasedBy(cardId);
    if (!ws || !mayExist(ws)) return null;
    try {
      const base = await this.base(ws);
      const tracked = await gitDiff(ws, base);
      const fresh = await untracked(ws);
      const added: string[] = [];
      // a new file against nothing; git answers 1 when there is a difference
      for (const file of fresh.slice(0, NEW_FILES_SHOWN)) {
        const r = await gitRun(ws, [...DIFF, '--no-index', '--', '/dev/null', file]);
        if (r.code === 1) added.push(r.stdout.trim());
      }
      return cardDiff('branch', [tracked, ...added].filter(Boolean).join('\n'), full);
    } catch {
      return null;
    }
  }

  /** What landed work changed on the default branch, from `base` to `commit`; null where the checkout does not hold them. */
  async landedDiff(base: string, commit: string, full: boolean): Promise<CardDiff | null> {
    try {
      return cardDiff('landed', await gitDiff(this.o.repoPath, base, commit), full);
    } catch {
      return null;
    }
  }

  /**
   * The files of the card's change as they are now (none deleted), as git names them: its branch
   * against where it left the branch it is built on, committed or not, with new files; with `landed`, what the landing
   * put on the default branch. Separated by NUL, so no name can pass for another, as a name with
   * ` b/` in it can in a diff's header; what `file` serves rests on this list. Empty where git
   * cannot tell.
   */
  async changedFiles(cardId: string, landed?: { base: string; commit: string }): Promise<string[]> {
    const names = (cwd: string, args: string[]) => gitNames(cwd, ['-c', 'core.quotePath=false', ...args]);
    try {
      if (landed) return await names(this.o.repoPath, ['diff', '--name-only', '-z', '-M', '--diff-filter=d', landed.base, landed.commit]);
      const ws = this.leasedBy(cardId);
      if (!ws || !mayExist(ws)) return [];
      const base = await this.base(ws);
      return [...(await worktreeNames(ws, base, ['-M', '--diff-filter=d'])), ...(await untracked(ws))];
    } catch {
      return [];
    }
  }

  /**
   * A file of the card's work as it is now, by its path relative to the repository: in its workspace
   * while it has one here, else as `ref` (the commit it landed with, its branch) holds it in the
   * repository. `local`: only a file on disk, to open it; for `ref` the checkout's copy. Null where
   * none holds it; a link out of the workspace holds none.
   */
  async fileOf(cardId: string, path: string, ref?: string, local = false): Promise<FileAt | null> {
    const ws = this.leasedBy(cardId);
    if (ws && !remoteWorkspace(ws) && existsSync(ws)) return ownFile(ws, path);
    if (!ref) return null;
    if (local) return ownFile(this.o.repoPath, path);
    const p = Bun.spawn([GIT, 'show', `${ref}:${path}`], { cwd: this.o.repoPath, stdout: 'pipe', stderr: 'ignore' });
    const data = new Uint8Array(await new Response(p.stdout).arrayBuffer());
    return (await p.exited) === 0 ? { data } : null;
  }

  /**
   * The commit the card's own work starts from: where its branch left the nearest branch that is not
   * a card's, which is the main branch or a long-lived branch the card was built on. Measured
   * against the main branch alone, a card on a branch hundreds of commits ahead of it counted all
   * of them as its own. Branches of other cards do not count: a card's branch that another card
   * was built on still holds the first card's work. Nor does a branch count for the commits made in
   * the card's workspace (`madeHere`): a worker pushed them to a temporary branch, say, which the
   * repository remembers (`refs/remotes/origin/…`) also once it is gone from the remote. Not the
   * card's are the commits it starts with that the main branch holds as copies: a pull that rebased
   * the local main's unpushed commits onto `origin` left the branches made before it on the commits
   * as they were, whose change is on main all the same.
   */
  private async base(ws: string): Promise<string> {
    const up = await this.upstreamAsync(ws);
    const [main, at] = await Promise.all([gitAsync(ws, 'merge-base', 'HEAD', up), gitAsync(ws, 'rev-parse', 'HEAD', up, '--abbrev-ref', 'HEAD')]);
    const [head, upCommit, branch] = at.split('\n');
    const own = await ownCommits(ws, 'HEAD', branch && branch !== 'HEAD' ? branch : null, head!, main);
    // copies need commits of the main branch that the card's branch lacks
    if (own.length && main !== upCommit) {
      const copies = new Set(
        (await gitAsync(ws, 'rev-list', '--cherry-mark', '--right-only', '--no-merges', `${up}...HEAD`))
          .split('\n')
          .filter((l) => l.startsWith('='))
          .map((l) => l.slice(1)),
      );
      while (own.length && copies.has(own.at(-1)!.split(' ')[0]!)) own.pop();
    }
    if (!own.length) return head!;
    const fork = own.at(-1)!.split(' ')[1];
    if (!fork || fork === main) return main;
    // the main branch merged into the card's branch since it left it
    if (await isAncestor(ws, fork, main, false)) return main;
    if (await isAncestor(ws, main, fork, false)) return fork;
    // a card on a long-lived branch with the main branch merged in since: both, as one tree
    try {
      return (await gitAsync(ws, 'merge-tree', '--write-tree', fork, main)).split('\n')[0]!;
    } catch {
      return fork;
    }
  }

  /**
   * The main branch as a workspace sees it: the repository's for a worktree; for a clone the one the
   * owner set for the repository, else the one its `origin` has. Without blocking: finding a clone's
   * main branch asks git, over SSH for a clone on another machine.
   */
  private async mainAsync(ws: string, refs?: Branches | null): Promise<string> {
    const set = branchSetting(this.o.repoPath);
    if (set) return set;
    const at = this.cloned(ws) ? ws : this.o.repoPath;
    if (refs !== undefined) return detectBranch(at, refs);
    // asked again while git still answers (whether the card has work and where it lands, side by side): one answer
    return shared(this.mains, at, () => detectBranch(at));
  }

  /** The branch the workspace's work goes onto as the workspace has it: the main branch itself in a worktree, `origin`'s copy in a clone. */
  private async upstreamAsync(ws: string): Promise<string> {
    const main = await this.mainAsync(ws);
    return this.cloned(ws) ? `origin/${main}` : main;
  }

  /**
   * A free clean clone, leased at once; in the background (over a slow network, or SSH, that takes
   * a while) looked at again, since `place` went by an earlier look, and fetched and put on the
   * card's branch. One that is not clean now gives way to the next `place` finds, the lease moving
   * there; where none is left, `ready` fails with the shortage.
   */
  private leaseClone(cardId: string, branch: string, overSlots: boolean, { from = null, on, start, adopt, keep }: LeaseOptions): Lease {
    const looking = new Set(this.looking.keys());
    const found = this.place(overSlots, from, on);
    if ('short' in found) throw new WorkspaceError(SHORT_TEXT[found.short], SHORT_CODE[found.short]);
    // a look `place` began at the clone just now is the look below, unless git is still busy there
    const begun = looking.has(found.path) || this.clears.has(found.path) || stopping.has(found.path) ? undefined : this.looking.get(found.path);
    this.take(found.path, cardId);
    return this.prepare(
      cardId,
      found.path,
      async () => {
        let path = found.path;
        // what git still does there for the card that held it before (its work kept, `evict`), and the stop of what it ran there, are through first
        await this.through(path);
        for (let seen = await (begun ?? cloneState(path)); seen.found !== 'clean'; seen = await cloneState(path)) {
          // given back first: the shortage, where no other is left, counts it as the dirty clone it is
          this.free(path);
          this.looks.set(path, { ...seen, at: Date.now() });
          const next = this.place(overSlots, from, on);
          // what the last clone was found with goes along: changed files, or why git failed there
          const why = seen.files?.length ? `${path}: ${seen.files.join(', ')}` : seen.error ? `${path}: ${seen.error}` : '';
          if ('short' in next) throw new WorkspaceError(`${SHORT_TEXT[next.short]}${why ? ` (${why})` : ''}`, SHORT_CODE[next.short]);
          this.take(next.path, cardId);
          path = next.path;
          // so it is at the next one
          await this.through(path);
        }
        // a host's stand-in for the checkout has its main branch as it is now
        await this.syncFor(path);
        const refs = await readBranches(path, true);
        const [base, how] = await Promise.all([this.mainAsync(path, refs), originFetch(path)]);
        const fetched = !(await nothingToFetch(refs, how));
        if (fetched) await gitAsync(path, 'fetch', '--quiet', 'origin');
        // the branch as the clone it was kept in holds it, which may be newer than a copy here
        const kept = !!from && from !== path;
        if (kept) {
          await gitAsync(path, 'checkout', '--quiet', '--detach');
          await gitAsync(path, 'fetch', '--quiet', pathThere(from), `+refs/heads/${branch}:refs/heads/${branch}`);
          await keepOwn(from, path, branch, `origin/${base}`);
        }
        // a branch that already exists holds work: check it out, never reset it; a fetch that writes
        // more than `origin`'s remote-tracking branches may have made it
        const exists = kept || (fetched && !how?.plain ? !!(await gitAsync(path, 'branch', '--list', branch)) : !!refs?.local.has(branch));
        // a branch of the owner's, at the commit the checkout or origin has it
        const adopted = adopt ? await this.startIn(path, adopt) : null;
        // the owner's branch never becomes a branch of the main branch's: a clone that cannot have it fails
        if (adopt && !adopted && !exists) throw new WorkspaceError(`the branch ${branch} is not on origin, and this clone cannot fetch it from the checkout`);
        // a branch that holds the card's work and is not in this clone: `origin`'s copy, else the checkout's
        const held = keep && !exists ? await this.heldCopy(path, branch) : null;
        if (keep && !exists && !held) throw new WorkspaceError(`the branch ${branch} is in no clone, not on origin and not in the checkout`);
        if (held) await gitAsync(path, 'checkout', '--quiet', '-b', branch, held);
        else if (exists) {
          await gitAsync(path, 'checkout', '--quiet', branch);
          // a copy left in this clone that is behind the owner's branch goes forward to it; one with commits of its own stays
          if (adopted && !kept && (await gitAsync(path, 'rev-parse', 'HEAD')) !== adopted && (await isAncestor(path, 'HEAD', adopted, false))) await gitAsync(path, 'merge', '--quiet', '--ff-only', adopted);
        } else await gitAsync(path, 'checkout', '--quiet', '-b', branch, adopted ?? (await this.startIn(path, start)) ?? (await this.mainIn(path, base)));
        // the work it had not committed when its workspace was taken is uncommitted again, unless the
        // card was stopped meanwhile: then the clone goes back clean and the one that kept the branch keeps it
        if (from && !this.releasing.has(cardId) && (await gitAsync(path, 'log', '-1', '--format=%B')).includes(SAVED)) await gitAsync(path, 'reset', '--quiet', 'HEAD~1');
        if (from && from !== path && !this.releasing.has(cardId)) void this.dropCopy(from, branch, base);
        return path;
      },
      (path, e) => {
        // a clone git failed on is not taken again at once; one found dirty is known as such already
        if (!shortageOf(e.code)) this.failed.set(path, { at: Date.now(), error: e.message });
        this.free(path);
      },
    );
  }

  /** Leases a free clone to the card; what was last seen of it while free no longer counts. */
  private take(path: string, cardId: string) {
    this.store.setLease(path, cardId);
    this.looks.delete(path);
    this.tidied.delete(path);
  }

  /**
   * A temporary worktree for the owner's question to a finished card while no clone is free and
   * clean: detached at the head of the card's branch, made from the
   * clone on this machine that holds the branch (else from the configured checkout, at `origin`'s
   * copy of the branch or the default branch), as the read tree is made. It takes no clone and is
   * not in the pool; `removeFollowUpTree` removes it once the follow-up ends.
   */
  followUpTree(cardId: string, branch: string): Lease {
    const path = join(this.o.dir, 'follow-up', cardId.slice(0, 8));
    const ready = (async () => {
      await this.trees.get(path)?.catch(() => {});
      const commit = async (repo: string, ref: string) => (await gitAsync(repo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`).catch(() => '')) || null;
      const clones = [...this.list().map((w) => w.path), this.o.repoPath].filter((p) => hostName(p) === null && existsSync(p));
      let own: string | undefined;
      for (const p of clones) if (await commit(p, `refs/heads/${branch}`)) {
        own = p;
        break;
      }
      let [repo, ref] = [this.o.repoPath, 'HEAD'];
      if (own) [repo, ref] = [own, `refs/heads/${branch}`];
      else for (const r of [`refs/remotes/origin/${branch}`, `origin/${await this.mainAsync(this.o.repoPath)}`]) if (await commit(repo, r)) {
        ref = r;
        break;
      }
      await removeTree(path);
      mkdirSync(dirname(path), { recursive: true });
      const at = (await commit(repo, ref)) ?? ref;
      await pastWorktreeRace(() => gitAsync(repo, ...detachedTree(path, at)));
      return path;
    })();
    const added = ready.then(() => {});
    this.trees.set(path, added);
    void added.catch(() => {}).then(() => this.trees.get(path) === added && this.trees.delete(path));
    return { path, ready };
  }

  /** Removes a follow-up's temporary worktree (`followUpTree`) and its entry in the clone it was made from. */
  async removeFollowUpTree(path: string) {
    // one git is still adding goes once it is there
    await this.trees.get(path)?.catch(() => {});
    if (existsSync(path)) await this.quiet(path);
    await removeTree(path);
  }

  /**
   * The canvas is being deleted: what ends the apps and other processes that run from the
   * workspaces Obeya made on this machine, so that their folders can go, read now, while they are
   * still registered. Clones the owner listed (`listed`) are left as they are, also one in Obeya's own directory.
   */
  quietOwn(listed: string[] = []): () => Promise<void> {
    const own = this.list().filter((w) => hostName(w.path) === null && dirname(w.path) === this.o.dir && !listed.includes(w.path) && (!this.cloned(w.path) || this.made(w.path)));
    return async () => void (await Promise.all(own.map((w) => this.quiet(w.path).catch(() => {}))));
  }

  /**
   * Stops what runs from the workspace at `path` before its folder goes: the repository's stop
   * command (`app.stop`), then every process still running from the folder (`endProcessesIn`), or,
   * where `card` gives it back and the folder stays, those that card started (in a clone the owner
   * listed, their own programs run too), which that command's own bookkeeping may not know of (an
   * app started some other way, or one whose list of process IDs went first). On Windows a process
   * holds the files it has open: one left running would keep the removal from finishing, and run on
   * with nothing to find it by. Best effort: the folder goes, or is free, either way.
   */
  private async quiet(path: string, card?: string) {
    if (this.o.stop) {
      const stopped = await runAppCommand(path, this.o.stop, { card, trusted: this.o.trustedProgram });
      if (stopped.refused) console.log(`workspace ${path}: ${this.o.stop} not run (${stopped.refused === 'changed' ? 'its program is not the one the owner trusted' : 'no sandbox for it'}); ending what runs from it instead`);
      else if (!stopped.ok) console.error(`workspace ${path}: ${this.o.stop} failed: ${stopped.output}`);
    }
    await this.endIn(path, card);
  }

  /** Ends what runs from the workspace at `path` (with `card`, what that card started), where it can. */
  private async endIn(path: string, card?: string) {
    try {
      const ended = await endProcessesIn(path, card);
      if (ended.length) console.log(`workspace ${path}: ended ${ended.length} process(es) still running from it (${ended.join(', ')})`);
    } catch (e) {
      console.error(`workspace ${path}: ending what runs from it: ${messageOf(e)}`);
    }
  }

  /**
   * The card's worktree, leased at once; added in the background, where it does not exist yet (in a
   * large repository that takes a minute), or once git has removed the one it had before.
   */
  private leaseWorktree(cardId: string, branch: string, start?: () => Promise<string | null>, adopt?: () => Promise<string | null>, keep = false): Lease {
    const path = join(this.o.dir, cardId.slice(0, 8));
    this.store.addWorkspace(this.canvasId, path, this.o.repo ?? null);
    this.store.setLease(path, cardId);
    // git removing it, or what the card ran there being stopped as it gave it back
    const removing = this.clears.has(path) || stopping.has(path) ? this.through(path) : undefined;
    if (!removing && existsSync(path)) return { path, ready: null };
    return this.prepare(
      cardId,
      path,
      async () => {
        await removing;
        // the card's again, where git removed it from the pool meanwhile; one git failed to remove is as it was
        this.store.addWorkspace(this.canvasId, path, this.o.repo ?? null);
        this.store.setLease(path, cardId);
        if (existsSync(path)) return path;
        mkdirSync(this.o.dir, { recursive: true });
        // a branch of the owner's: the checkout's copy, brought forward to origin's on the way, or origin's where it has none
        const adopted = adopt ? await adopt().catch(() => null) : null;
        if (adopt && !adopted) throw new WorkspaceError(`the branch ${branch} is neither in the checkout nor on origin`);
        // where it starts, found once; the branch is looked for again on a retry: the attempt before may have made it
        let base: string | undefined;
        await pastWorktreeRace(async () => {
          if ((await gitAsync(this.o.repoPath, 'branch', '--list', branch)) !== '') return void (await gitAsync(this.o.repoPath, 'worktree', 'add', '--quiet', path, branch));
          // a branch that holds the card's work and is not in the checkout: `origin`'s copy, never one off the main branch
          if (keep) {
            const there = `refs/remotes/origin/${branch}`;
            if ((await gitTry(this.o.repoPath, 'rev-parse', '--verify', '--quiet', `${there}^{commit}`)) == null) throw new WorkspaceError(`the branch ${branch} is neither in the checkout nor on origin`);
            return void (await gitAsync(this.o.repoPath, 'worktree', 'add', '--quiet', '-b', branch, path, there));
          }
          base ??= adopted ?? (await this.startIn(this.o.repoPath, start)) ?? (await this.mainAsync(this.o.repoPath));
          await gitAsync(this.o.repoPath, 'worktree', 'add', '--quiet', '-b', branch, path, base);
        });
        return path;
      },
      () => this.store.removeWorkspace(path),
    );
  }

  /**
   * Where a clone `ws` stands on the main branch `base`: `origin`'s, which it fetched. Where
   * `origin` has none yet (a clone of an empty remote, whose first commit is only in the checkout
   * until the first pull request's approval pushes it), the checkout's.
   */
  private async mainIn(ws: string, base: string): Promise<string> {
    const there = `origin/${base}`;
    if ((await gitTry(ws, 'rev-parse', '--verify', '--quiet', `refs/remotes/${there}^{commit}`)) != null) return there;
    return (await this.startIn(ws, () => gitTry(this.o.repoPath, 'rev-parse', '--verify', '--quiet', `refs/heads/${base}^{commit}`))) ?? there;
  }

  /** Where a clone that lacks the card's branch finds the work it holds (`LeaseOptions.keep`): `origin`'s copy, else the checkout's, fetched from there. */
  private async heldCopy(ws: string, branch: string): Promise<string | null> {
    const there = `refs/remotes/origin/${branch}`;
    if ((await gitTry(ws, 'rev-parse', '--verify', '--quiet', `${there}^{commit}`)) != null) return there;
    return this.startIn(ws, () => gitTry(this.o.repoPath, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`));
  }

  /**
   * Where a new branch in `ws` starts in place of the main branch (`LeaseOptions.start`), fetched
   * there from the checkout where a clone lacks it (`giveCommits`); none where there is none.
   */
  private async startIn(ws: string, start?: () => Promise<string | null>): Promise<string | null> {
    const at = await start?.().catch(() => null);
    if (!at) return null;
    if (await hasCommit(ws, at)) return at;
    if (hostName(ws) !== null) await giveCommits(this.o.repoPath, ws, at).catch(() => {});
    else await gitRun(ws, ['fetch', '--quiet', '--no-write-fetch-head', this.o.repoPath, at]);
    return (await hasCommit(ws, at)) ? at : null;
  }

  /**
   * Where a fork's card that starts on the original's main branch starts (`RepoSettings.upstream`):
   * that branch's newest commit (`ref`, `upstream/main`), after fetching that remote (two minutes at
   * most; as last fetched where it does not answer). The fork's own copy of the branch (the local
   * branch of the same name, and `origin`'s) is brought forward to it on the way, never forced: a
   * copy with commits of its own stays as it is, and so does one checked out somewhere. Null where
   * the checkout has no such branch.
   */
  async upstreamStart(ref: string): Promise<UpstreamStart | null> {
    const repo = this.o.repoPath;
    const remoteName = ref.slice(0, ref.indexOf('/'));
    const branch = ref.slice(ref.indexOf('/') + 1);
    await gitRun(repo, ['fetch', '--quiet', remoteName], { env: NO_PROMPT, timeout: PUSH_TIMEOUT_MS }).catch(() => {});
    const start = await gitTry(repo, 'rev-parse', '--verify', '--quiet', `refs/remotes/${ref}^{commit}`);
    if (!start) return null;
    // the fork's main branch is its own: only a copy of the original's beside it is kept current
    if (branch === (await this.checkoutBase())) return { start };
    const mirror: NonNullable<UpstreamStart['mirror']> = { branch };
    const local = await gitTry(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
    if (local && local !== start) {
      if (!(await isAncestor(repo, local, start, false))) mirror.diverged = true;
      else if ((await gitTry(repo, 'worktree', 'list', '--porcelain'))?.split('\n').includes(`branch refs/heads/${branch}`)) mirror.checkedOut = true;
      else {
        await gitAsync(repo, 'update-ref', `refs/heads/${branch}`, start, local);
        mirror.updated = true;
      }
    }
    // origin's copy, where it has one behind: pushed forward, never forced
    const there = await gitRun(repo, ['ls-remote', '--heads', 'origin', branch], { env: NO_PROMPT, timeout: PUSH_TIMEOUT_MS }).catch(() => null);
    const at = there?.code === 0 ? there.stdout.trim().split(/\s+/)[0] : undefined;
    if (at && at !== start && (await hasCommit(repo, at)) && (await isAncestor(repo, at, start, false))) {
      const r = await gitRun(repo, ['push', '--quiet', 'origin', `${start}:refs/heads/${branch}`], { env: NO_PROMPT, timeout: PUSH_TIMEOUT_MS }).catch((e) => ({ code: 1, stdout: '', stderr: messageOf(e) }));
      if (r.code === 0) mirror.pushed = true;
      else mirror.pushProblem = pushRefusal(r.stderr || r.stdout).problem;
    }
    return { start, ...(mirror.updated || mirror.diverged || mirror.checkedOut || mirror.pushed || mirror.pushProblem ? { mirror } : {}) };
  }

  /**
   * The branches of the owner's a new task may work on (`OwnBranch`), from the checkout's refs as
   * last fetched: its local branches and `origin`'s, the main branch and Obeya's own (`obeya/…`) left out.
   */
  async branchChoices(): Promise<OwnBranch[]> {
    const repo = this.o.repoPath;
    const [refs, main, trees] = await Promise.all([readBranches(repo), this.checkoutBase(), gitTry(repo, 'worktree', 'list', '--porcelain')]);
    if (!refs) return [];
    const out = (trees ?? '').split('\n').flatMap((l) => (l.startsWith('branch refs/heads/') ? [l.slice('branch refs/heads/'.length)] : []));
    const names = [...new Set([...refs.local.keys(), ...refs.remote.keys()])].filter((n) => n !== main && n !== 'HEAD' && !n.startsWith(CARD_BRANCH));
    return names
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ name, ...(refs.local.has(name) ? { local: true as const } : {}), ...(refs.remote.has(name) ? { remote: true as const } : {}), ...(out.includes(name) ? { checkedOut: true as const } : {}) }));
  }

  /**
   * Where a card that works on the owner's branch `branch` starts (`AdoptStart`): `origin`'s copy
   * fetched first (two minutes at most; as last fetched where it does not answer), the checkout's
   * own brought forward to it where it is behind, never forced and not while it is checked out.
   * Null where neither has the branch.
   */
  async adoptStart(branch: string): Promise<AdoptStart | null> {
    const repo = this.o.repoPath;
    await gitRun(repo, ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { env: NO_PROMPT, timeout: PUSH_TIMEOUT_MS }).catch(() => {});
    const at = (ref: string) => gitTry(repo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
    const local = await at(`refs/heads/${branch}`);
    const remote = await at(`refs/remotes/origin/${branch}`);
    if (!local && !remote) return null;
    const there = remote ? { remote: true as const } : {};
    if (!local) return { start: remote!, ...there };
    if (!remote || remote === local || (await isAncestor(repo, remote, local, false))) return { start: local, ...there };
    if (!(await isAncestor(repo, local, remote, false))) return { start: local, ...there, diverged: true };
    // behind origin's: forward, where it is not checked out (`git fetch` refuses a branch that is)
    await gitRun(repo, ['fetch', '--quiet', '.', `refs/remotes/origin/${branch}:refs/heads/${branch}`]);
    return { start: remote, ...there };
  }

  /**
   * Pushes the card's branch, as its workspace has it, onto `branch` of `origin`'s repository
   * (the checkout's `origin`, whatever a clone's own `origin` is), never forced. Returns where that
   * branch stood (none where it is new there) and where it stands now, or what stands in the way:
   * uncommitted work, or commits there the card's branch lacks (both the worker's), any other refusal
   * (the owner's).
   */
  async pushAdopted(cardId: string, branch: string): Promise<{ to: string; from: string | null } | LandProblem> {
    const ws = this.leasedBy(cardId);
    if (!ws) return { code: 'land', worker: false, detail: 'the card has no workspace' };
    try {
      if (await gitAsync(ws, ...LOOK, 'status', '--porcelain')) return { code: 'landDirty', worker: true, detail: 'uncommitted changes in the workspace' };
      const url = await gitAsync(this.o.repoPath, 'remote', 'get-url', 'origin');
      const to = await gitAsync(ws, 'rev-parse', 'HEAD');
      // from a clone on another machine by way of the checkout, whose login to origin that machine may lack
      const by = hostName(ws) === null ? ws : this.o.repoPath;
      if (by !== ws && !(await hasCommit(by, to))) await fetchFrom(by, ws, [to], ['--no-write-fetch-head']);
      const before = await gitRun(by, ['ls-remote', '--heads', url, branch], { env: NO_PROMPT, timeout: PUSH_TIMEOUT_MS });
      const from = before.code === 0 ? (before.stdout.trim().split(/\s+/)[0] ?? '') || null : null;
      if (from === to) return { to, from };
      const r = await gitRun(by, ['push', '--quiet', url, `${to}:refs/heads/${branch}`], { env: NO_PROMPT, timeout: PUSH_TIMEOUT_MS });
      if (r.code !== 0) {
        const refused = pushRefusal(r.stderr || r.stdout);
        return refused.moved
          ? { code: 'landPush', worker: true, detail: `origin's ${branch} has commits your branch lacks (pushed from elsewhere since you started): merge them into your branch, never rewriting what is on origin` }
          : { code: 'landPush', worker: false, detail: refused.problem };
      }
      // the checkout knows origin's copy where it is now
      await gitRun(this.o.repoPath, ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { env: NO_PROMPT, timeout: PUSH_TIMEOUT_MS }).catch(() => {});
      return { to, from };
    } catch (e) {
      return { code: 'landPush', worker: false, detail: messageOf(e) };
    }
  }

  /**
   * Where the card's branch meets the original's main branch (`ref`): the commit of the original it
   * builds on, and how many commits of the original it brings onto the main branch with it (those up
   * to there that the main branch does not hold yet). Null where they do not meet.
   */
  async upstreamBase(cardId: string, ref: string): Promise<{ base: string; brings: number } | null> {
    const ws = this.leasedBy(cardId);
    if (!ws) return null;
    const repo = this.o.repoPath;
    try {
      const head = await gitAsync(ws, 'rev-parse', 'HEAD');
      if (!(await hasCommit(repo, head))) await fetchFrom(repo, ws, [head], ['--no-write-fetch-head']).catch(() => {});
      const base = await gitTry(repo, 'merge-base', head, `refs/remotes/${ref}`);
      if (!base) return null;
      return { base, brings: Number(await gitAsync(repo, 'rev-list', '--count', base, '--not', `refs/heads/${await this.checkoutBase()}`)) };
    } catch {
      return null;
    }
  }

  /** How many commits the original's main branch (`ref`) has that the main branch does not hold yet, as last fetched. */
  async upstreamAhead(ref: string): Promise<number> {
    return Number((await gitTry(this.o.repoPath, 'rev-list', '--count', `refs/remotes/${ref}`, '--not', `refs/heads/${await this.checkoutBase()}`)) ?? 0);
  }

  /**
   * Whether the card's branch carries nothing of the main branch's own: where it left the main
   * branch is a commit of the original repository's (`ref`, `upstream/main`), as for a card that
   * started from `upstreamStart`. Its branch can then go to the original as a pull request as it is.
   */
  async upstreamBased(cardId: string, ref: string): Promise<boolean> {
    const ws = this.leasedBy(cardId);
    if (!ws) return false;
    const repo = this.o.repoPath;
    try {
      const head = await gitAsync(ws, 'rev-parse', 'HEAD');
      if (!(await hasCommit(repo, head))) await fetchFrom(repo, ws, [head], ['--no-write-fetch-head']).catch(() => {});
      const fork = await gitAsync(repo, 'merge-base', head, `refs/heads/${await this.checkoutBase()}`);
      return await isAncestor(repo, fork, `refs/remotes/${ref}`, false);
    } catch {
      return false;
    }
  }

  /**
   * Merges `head` (the card's branch, or a commit of the pull request it went out as) into the
   * checkout's main branch with a merge commit, never rewriting it: a fork's card that goes to the
   * original repository as a pull request keeps its branch as the pull request has it, and what is
   * pushed onto that pull request later merges the same way. The merge is made in git's object
   * store and the checkout fast-forwarded to it, so uncommitted changes there survive or stop it.
   * `already` where the main branch holds it; a conflict (`landConflict`, with its files) and
   * uncommitted work are the worker's, a checkout in the way the owner's (`MergeIntoMain`).
   */
  mergeIntoMain(cardId: string, head: { branch: string } | { commit: string }, o: MergeIntoMain): Promise<(Landed & { ours?: true }) | { already: string } | LandProblem> {
    return oneAtATime(landings, this.o.repoPath, async () => {
      const repo = this.o.repoPath;
      const ws = this.leasedBy(cardId);
      try {
        let tip: string;
        if ('branch' in head) {
          if (!ws) return { code: 'land', worker: false, detail: 'the card has no workspace' };
          if (await gitAsync(ws, ...LOOK, 'status', '--porcelain')) return { code: 'landDirty', worker: true, detail: 'uncommitted changes in the workspace' };
          tip = await gitAsync(ws, 'rev-parse', `refs/heads/${head.branch}`);
        } else tip = head.commit;
        // the worker's own merge, after a conflict: where it holds the commit
        const resolved = ws && o.resolved ? await gitTry(ws, 'rev-parse', '--verify', '--quiet', `refs/heads/${o.resolved}^{commit}`) : null;
        if (resolved && (await isAncestor(ws!, tip, resolved, false))) tip = resolved;
        if (!(await hasCommit(repo, tip)) && ws) await fetchFrom(repo, ws, [tip], ['--no-write-fetch-head']).catch(() => {});
        if (!(await hasCommit(repo, tip)) && o.fetch) await gitRun(repo, ['fetch', '--quiet', '--no-write-fetch-head', o.fetch.remote, o.fetch.ref], { env: NO_PROMPT, timeout: PUSH_TIMEOUT_MS });
        if (!(await hasCommit(repo, tip))) return { code: 'land', worker: false, detail: `the commit ${tip.slice(0, 7)} is neither in the card's workspace nor${o.fetch ? ` at ${o.fetch.remote}` : ' anywhere to fetch it from'}` };
        const base = await this.checkoutBase();
        const back = await ensureOnBase(repo, base);
        if (back && 'code' in back) return back;
        const main = await gitAsync(repo, 'rev-parse', `refs/heads/${base}`);
        if (await isAncestor(repo, tip, main, false)) return { already: main };
        // a port marked merged must not mark the original's commits the main branch lacks as merged with it: those it merges for real
        let ours = !!o.ours;
        if (ours && o.upstream) {
          const meets = await gitTry(repo, 'merge-base', tip, `refs/remotes/${o.upstream}`);
          if (meets && !(await isAncestor(repo, meets, main, false))) ours = false;
        }
        let to: string;
        // the worker's merge, made on top of the main branch as it is: nothing left to merge
        if (!ours && (await isAncestor(repo, main, tip, false))) to = tip;
        else {
          let tree: string;
          if (ours) tree = await gitAsync(repo, 'rev-parse', `${main}^{tree}`);
          else {
            const m = await gitRun(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', main, tip]);
            if (m.code === 1) {
              const files = m.stdout.trim().split('\n').slice(1).filter(Boolean);
              return { code: 'landConflict', worker: true, files, detail: `merging ${tip.slice(0, 7)} into ${base} conflicts in ${files.join(', ') || 'some files'}` };
            }
            if (m.code !== 0) return { code: 'land', worker: false, detail: `git merge-tree: ${failureText(m)}` };
            tree = m.stdout.trim().split('\n')[0]!;
          }
          to = await gitAsync(repo, 'commit-tree', tree, '-p', main, '-p', tip, '-m', o.message);
        }
        try {
          await gitAsync(repo, 'merge', '--ff-only', '--quiet', to);
        } catch (e) {
          // typically local changes in the checkout that the fast-forward would overwrite
          return { code: 'landMerge', worker: false, detail: messageOf(e) };
        }
        const landed: Landed & { ours?: true } = { from: main, to, ...(back ? { switched: { ...back, commits: 0 } } : {}), ...(ours ? { ours: true as const } : {}) };
        return o.push ? { ...landed, pushed: await this.pushLanded() } : landed;
      } catch (e) {
        return { code: 'land', worker: false, detail: messageOf(e) };
      }
    });
  }

}


/**
 * The clones of a repository's pool (`rows`, as registered) that a configuration no longer names,
 * which leave the pool once it runs (`keepOnly`): of those here all with the repository in worktrees,
 * else the ones that are neither `listed` (resolved) nor among the first `clones` Obeya makes in
 * `dir`, and on a host those beyond its number, or all where it is no longer configured. Each with
 * its number where Obeya made it, and the card that holds it.
 */
export function leavingClones(
  rows: { path: string; card_id: string | null }[],
  o: { dir: string; mode: 'clones' | 'worktrees'; listed: string[]; clones: number; hosts: { name: string; clones: number }[] },
): { path: string; host?: string; made?: number; card?: string }[] {
  return rows.flatMap((w) => {
    const host = hostName(w.path);
    const there = pathThere(w.path);
    const n = CLONE_NAME.test(basename(there)) ? Number(basename(there)) : undefined;
    const made = host !== null ? n : dirname(w.path) === o.dir ? n : undefined;
    if (host === null) {
      // a card's worktree is no clone
      let clone = true;
      try {
        clone = statSync(join(w.path, '.git')).isDirectory();
      } catch {}
      if (!clone) return [];
    }
    if (host === null) {
      if (o.mode === 'clones' && (o.listed.includes(w.path) || (made !== undefined && made <= o.clones))) return [];
    } else {
      const h = o.hosts.find((x) => x.name === host);
      if (h && made !== undefined && made <= h.clones) return [];
    }
    return [{ path: there, ...(host !== null ? { host } : {}), ...(made !== undefined ? { made } : {}), ...(w.card_id ? { card: w.card_id } : {}) }];
  });
}

/**
 * What would be lost with a clone's folder: changes not committed, files git does not track (those
 * it ignores aside), a stash, submodules (not looked into), worktrees made from it that are in use
 * (a follow-up's), and commits of a branch, a tag or a detached HEAD that are on no branch of
 * `origin` (fetched with pruning: a branch deleted there counts as gone) nor reached by a tag
 * `origin` has as well, at the same commit (a release tagged on a branch since deleted), unless its
 * changes are on `origin`'s main branch already (squashed or rebased onto it, see `landedOn`).
 * `origin` is where its work lands: the remote, or the Obeya checkout where work lands on the local
 * main. Empty where nothing would be lost; `gone` where the folder is gone already; null where it
 * cannot tell now (the host does not answer, `origin` cannot be fetched), or the folder is no clone
 * of `origins` (a worktree's `.git` is a file, a clone of another repository).
 */
export async function unlanded(path: string, o: { origins?: string[]; main?: string } = {}): Promise<LostWork[] | 'gone' | null> {
  const run = (...args: string[]) => gitTry(path, ...args);
  let there: ReturnType<typeof remote>;
  try {
    there = remote(path);
  } catch {
    return null;
  }
  const has = async (sub: string) => {
    if (!there) return existsSync(join(path, sub)) ? 1 : 0;
    const r = await there.host.run(['test', '-e', `${there.path}/${sub}`]);
    return r.code === LOST ? null : r.code === 0 ? 1 : 0;
  };
  const dotGit = await has('.git');
  if (dotGit === null) return null;
  if (!dotGit) return (await has('')) === 0 ? 'gone' : null;
  if ((await run('rev-parse', '--git-dir')) !== '.git') return null;
  if (o.origins?.length) {
    const origin = (await run('remote', 'get-url', 'origin')) ?? '';
    if (!o.origins.some((x) => sameRemote(x, origin))) return null;
  }
  const lost: LostWork[] = [];
  const modules = await has('.git/modules');
  if (modules === null) return null;
  const gitlinks = await run('ls-files', '--stage');
  if (gitlinks === null) return null;
  if (modules || gitlinks.split('\n').some((l) => l.startsWith('160000 '))) lost.push({ what: 'submodules' });
  await run('worktree', 'prune');
  const trees = (await run('worktree', 'list', '--porcelain'))?.split('\n').filter((l) => l.startsWith('worktree ')).length ?? 1;
  if (trees > 1) lost.push({ what: 'worktrees', n: trees - 1 });
  const status = await run(...LOOK, 'status', '--porcelain');
  if (status === null) return null;
  if (status) lost.push({ what: 'changes', n: status.split('\n').length });
  if ((await run('rev-parse', '--verify', '--quiet', 'refs/stash')) !== null) lost.push({ what: 'stash' });
  if ((await run('fetch', '--quiet', '--prune', 'origin')) === null) return null;
  const main = `refs/remotes/origin/${o.main || ((await run('symbolic-ref', '--short', 'refs/remotes/origin/HEAD')) ?? 'origin/main').replace(/^origin\//, '')}`;
  const onMain = (await run('rev-parse', '--verify', '--quiet', main)) !== null;
  const refs = ((await run('for-each-ref', '--format=%(refname)')) ?? '').split('\n').filter((r) => r && !r.startsWith('refs/remotes/') && !r.startsWith('refs/obeya/') && r !== 'refs/stash');
  if ((await run('symbolic-ref', '-q', 'HEAD')) === null) refs.push('HEAD');
  // the commits of the tags origin has as well, at the same commit, as `^<commit>` lines for rev-list's
  // stdin (no limit on their number, as a command line has on Windows); asked once a ref holds commits
  // no branch of origin has. What they reach is on origin too: a release tagged on a branch since
  // deleted, a HEAD left on it
  let shared: string | null | undefined;
  const sharedTags = async () => {
    if (shared !== undefined) return shared;
    const local = await run('for-each-ref', '--format=%(objectname) %(*objectname) %(refname)', 'refs/tags');
    if (local === null) return (shared = null);
    const mine = local.split('\n').filter(Boolean).map((l) => l.split(' ') as [string, string, string]);
    if (!mine.length) return (shared = '');
    const listed = await run('ls-remote', '--tags', 'origin');
    if (listed === null) return (shared = null);
    // origin's by name, each with its object, an annotated one's commit under `<name>^{}`
    const theirs = new Map(listed.split('\n').flatMap((l) => (l.includes('\t') ? [[l.slice(l.indexOf('\t') + 1), l.slice(0, l.indexOf('\t'))] as [string, string]] : [])));
    const same = mine.filter(([object, peeled, ref]) => theirs.get(ref) === object || (theirs.get(`${ref}^{}`) ?? theirs.get(ref)) === (peeled || object));
    return (shared = same.map(([object, peeled]) => `^${peeled || object}\n`).join(''));
  };
  for (const ref of await holdingOwnCommits(path, refs)) {
    let n = await run('rev-list', '--count', ref, '--not', '--remotes=origin');
    if (n === null) return null;
    if (n === '0') continue;
    const tags = await sharedTags();
    if (tags === null) return null;
    if (tags) {
      const r = await gitRun(path, ['rev-list', '--count', '--stdin', ref, '--not', '--remotes=origin'], { stdin: tags }).catch(() => null);
      if (r?.code === 0) n = r.stdout.trim();
    }
    if (n === '0') continue;
    // its changes are on the main branch already (squashed, rebased); never so for leftovers Obeya kept,
    // whose staged snapshot beneath may differ from what their last commit leaves
    if (onMain && !ref.startsWith('refs/heads/obeya-leftovers/') && (await landedOn(path, main, ref))) continue;
    const kind = ref === 'HEAD' ? 'head' : ref.startsWith('refs/heads/') ? 'branch' : ref.startsWith('refs/tags/') ? 'tag' : 'ref';
    const name = kind === 'head' ? 'HEAD' : kind === 'ref' ? ref.replace(/^refs\//, '') : ref.replace(/^refs\/(heads|tags)\//, '');
    lost.push({ what: 'commits', kind, name, n: Number(n) });
  }
  return lost;
}

/**
 * Of a clone's `refs`, those that may hold commits no branch of `origin` has, asked in two git calls
 * for all of them: one per ref took seconds for a clone with a project's hundreds of tags, and over
 * SSH a round trip each. A ref whose commit is on a branch of `origin` holds none and is left out; one
 * that names no commit (a tag of a tree), or all of them where either call fails, stay to be asked one
 * by one.
 */
async function holdingOwnCommits(path: string, refs: string[]): Promise<string[]> {
  if (!refs.length) return refs;
  const peeled = await gitRun(path, ['cat-file', '--batch-check=%(objectname)'], { stdin: refs.map((r) => `${r}^{commit}\n`).join('') }).catch(() => null);
  const commits = peeled?.code === 0 ? peeled.stdout.split('\n').slice(0, refs.length) : [];
  if (commits.length !== refs.length) return refs;
  const known = [...new Set(commits.filter((c) => OBJECT_ID.test(c)))];
  if (!known.length) return refs;
  const outside = await gitRun(path, ['rev-list', '--stdin', '--not', '--remotes=origin'], { stdin: known.map((c) => `${c}\n`).join('') }).catch(() => null);
  if (outside?.code !== 0) return refs;
  const own = new Set(outside.stdout.split('\n').filter(Boolean));
  return refs.filter((_, i) => !OBJECT_ID.test(commits[i]!) || own.has(commits[i]!));
}
const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * Whether the changes of `ref` since it left `main` are on `main` already, as a squashed or rebased
 * pull request leaves them: at `main`'s head, or, where merging `ref` into the head conflicts (`main`
 * changed its files again since), at one of its last commits that changed them, merging `ref` in
 * changes nothing (`merge-tree`, git 2.38 on), or, with an older git, each of those files is as
 * `ref` has it. A merge into the head that is clean but changes something ends the search: `ref`
 * holds changes `main` never had, the common case of work not landed, which over SSH would
 * otherwise cost a git call per commit looked at.
 */
async function landedOn(path: string, main: string, ref: string): Promise<boolean> {
  const run = (...args: string[]) => gitTry(path, ...args);
  const base = await run('merge-base', main, ref);
  if (base === null) return false;
  // the names as they are, NUL-separated: a name with a tab or a space at its end is no other file's
  const listed = await gitRun(path, ['diff', '-z', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames', base, ref]);
  const files = listed.stdout.split('\0').filter(Boolean);
  if (listed.code !== 0 || files.length > 1000) return false;
  if (!files.length) return true;
  const batches = pathspecBatches(files);
  // the main branch's last commits that changed any of them, the newest first
  const since = new Map<string, number>();
  for (const batch of batches) {
    const listed = await run('rev-list', '--timestamp', `--max-count=${LANDED_LOOKBACK}`, `${base}..${main}`, '--', ...batch);
    for (const line of (listed ?? '').split('\n').filter(Boolean)) since.set(line.split(' ')[1]!, Number(line.split(' ')[0]));
  }
  const candidates = [...since].sort((a, b) => b[1] - a[1]).slice(0, LANDED_LOOKBACK).map(([c]) => c);
  const all = [main, ...candidates];
  // their trees, asked at once
  const trees = (await run('rev-parse', ...all.map((c) => `${c}^{tree}`)))?.split('\n') ?? [];
  for (const [i, at] of all.entries()) {
    const merged = await gitRun(path, ['merge-tree', '--write-tree', '--no-messages', at, ref]);
    if (merged.code === 0) {
      if (merged.stdout.trim().split('\n')[0] === trees[i]) return true;
      // merged cleanly into the head, yet changing it: changes the main branch does not have
      if (i === 0) return false;
      continue;
    }
    // they conflict: not all its changes are there
    if (merged.code === 1) continue;
    // a git without `merge-tree --write-tree`: each file as `ref` has it
    let same = true;
    for (const batch of batches) if ((await run('diff', '--quiet', '--no-ext-diff', '--no-textconv', at, ref, '--', ...batch)) === null) same = false;
    if (same) return true;
  }
  return false;
}

/** How many of the main branch's commits that changed a branch's files `landedOn` looks for that branch's changes in. */
const LANDED_LOOKBACK = 50;

/** What would be lost with a clone's folder, in words for the log. */
export function lostText(lost: LostWork[]): string {
  return lost
    .map((l) => {
      switch (l.what) {
        case 'submodules':
          return 'submodules, whose work is not looked into';
        case 'worktrees':
          return `${l.n} worktree(s) made from it`;
        case 'changes':
          return `changes not committed or files not in git: ${l.n}`;
        case 'stash':
          return 'a stash';
        case 'commits':
          return `${l.kind === 'head' ? 'a detached HEAD' : l.kind === 'ref' ? l.name : `${l.kind} ${l.name}`} with ${l.n} commit(s) not on origin`;
      }
    })
    .join('; ');
}

/** What a look found in a dirty clone, as `tidied` compares it: the changes Obeya tried keeping the leftovers with. */
const seenKey = (look: Seen | undefined) => JSON.stringify([look?.files, look?.more, look?.branch]);

/** `git status --porcelain -z` as entries, each with its two status letters; a rename's or copy's source, which follows it, is no entry of its own (in either column: an intent-to-add file renamed in the working tree has it in the second). */
export function statusEntries(out: string): { xy: string; path: string }[] {
  const parts = out.split('\0').filter(Boolean);
  const entries: { xy: string; path: string }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const xy = parts[i]!.slice(0, 2);
    entries.push({ xy, path: parts[i]!.slice(3) });
    if (/[RC]/.test(xy)) i++;
  }
  return entries;
}

/** A moment as a branch name holds it, in the machine's local time: `20261111-182014`. */
function stampOf(d: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
}

/** How many of a dirty clone's files a look keeps, for the pill to name. */
const SEEN_FILES = 5;

/**
 * What a look at a clone finds (`Workspaces.look`): clean; uncommitted changes (`files`, the first
 * SEEN_FILES of them, `more` beyond, and the `branch` checked out there); git failing in it (`broken`,
 * its `error`); its folder not there; or its machine not answering.
 */
interface Seen {
  found: 'clean' | 'dirty' | 'broken' | 'missing' | 'unreachable';
  files?: string[];
  more?: number;
  branch?: string;
  error?: string;
}

/**
 * Whether a look at a free clone is to be taken again: none yet, or older than RECHECK_MS; half that
 * for one that found the clone blocked, so that the look again at cards waiting for a clone, every
 * RECHECK_MS, finds it old and the cards start within a minute of the clone put right.
 */
const stale = (look: (Seen & { at: number }) | undefined) => !look || Date.now() - look.at >= (look.found === 'clean' ? RECHECK_MS : RECHECK_MS / 2);

const sameSeen = (a: Seen, b: Seen) => a.found === b.found && a.more === b.more && a.error === b.error && a.branch === b.branch && (a.files ?? []).join('\n') === (b.files ?? []).join('\n');

/** Whether a clone is clean, has uncommitted changes (and which), git fails in it, or is not there; without blocking the server. */
async function cloneState(path: string): Promise<Seen> {
  try {
    const there = remoteWorkspace(path);
    if (there) {
      const r = await there.host.run(['test', '-e', there.path]);
      if (r.code === LOST) return { found: 'unreachable' };
      if (r.code !== 0) return { found: 'missing' };
    } else if (!existsSync(path)) return { found: 'missing' };
    // not `gitAsync`, which trims the first entry's status letters; `LOOK`, since a card may take the clone meanwhile
    const r = await gitRun(path, [...LOOK, 'status', '--porcelain', '-z']);
    if (r.code !== 0) return { found: 'broken', error: failureText(r) };
    if (r.stdout === '') return { found: 'clean' };
    const files = statusPaths(r.stdout);
    // whose changes they are: the card whose branch is checked out there
    const branch = await gitRun(path, ['branch', '--show-current']);
    const on = branch.code === 0 ? branch.stdout.trim() : '';
    return { found: 'dirty', files: files.slice(0, SEEN_FILES), ...(files.length > SEEN_FILES ? { more: files.length - SEEN_FILES } : {}), ...(on ? { branch: on } : {}) };
  } catch (e) {
    return { found: 'broken', error: messageOf(e) };
  }
}

/** Removes the worktree at `path` and its entry in the repository it was made from. */
async function removeTree(path: string) {
  if (!existsSync(path)) return;
  const common = await gitTry(path, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  await rm(path, { recursive: true, force: true });
  if (common) await gitAsync(common, 'worktree', 'prune');
}

/**
 * The git arguments that add a worktree at `path` detached at `commit`. The hooks are the repository's
 * (a post-checkout installing dependencies, say), not the worktree's: none run.
 */
export const detachedTree = (path: string, commit: string) => ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--quiet', '--detach', '--force', path, commit];

export interface Change {
  file: string;
  /** Changed ranges in the new file, as git's hunk header has them: "120-134 in function decide". */
  regions: string[];
}

/** Files and their hunks from a `git diff -U0`. */
export function parseChanges(diff: string): Change[] {
  const out: Change[] = [];
  let header = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      out.push({ file: '', regions: [] });
      header = true;
      continue;
    }
    const cur = out.at(-1);
    if (!cur) continue;
    // the file names come before the first hunk; later lines like these are content
    if (header && line.startsWith('--- a/')) cur.file = line.slice(6);
    else if (header && line.startsWith('+++ b/')) cur.file = line.slice(6);
    else if (header && line === '+++ /dev/null') cur.regions.push('deleted');
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
    if (!hunk) continue;
    header = false;
    if (cur.regions[0] === 'deleted') continue;
    const start = Number(hunk[1]);
    const n = hunk[2] === undefined ? 1 : Number(hunk[2]);
    const at = n === 0 ? `${start} (lines removed)` : n === 1 ? `${start}` : `${start}-${start + n - 1}`;
    cur.regions.push(hunk[3] ? `${at} in ${hunk[3].trim()}` : at);
  }
  return out.filter((c) => c.file);
}

/**
 * Whether `git fetch origin` in a clone would bring nothing: it fetches (`how`) from a repository on
 * this machine whose branches the clone has (`refs`, read with tags) as they are there, and its tags
 * too; where the fetch prunes, the clone has no branch or tag the origin no longer has. Asking that
 * takes one quick git call in the origin; a fetch from a path starts `git-upload-pack` through a
 * shell, on Windows seconds under load.
 */
async function nothingToFetch(refs: Branches | null, how: OriginFetch | null): Promise<boolean> {
  // pruning tags fetches every tag over the clone's own, which a moved tag makes fail
  if (!refs?.tags || !how?.local || !how.plain || how.tagOpt || (how.prune && how.pruneTags)) return false;
  const r = await gitRun(how.local, ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads/', 'refs/tags/']).catch(() => null);
  if (r?.code !== 0) return false;
  const heads = new Set<string>();
  for (const line of r.stdout.split('\n')) {
    if (!line) continue;
    const [ref = '', commit = ''] = line.split('\0');
    if (ref.startsWith('refs/heads/')) {
      const name = ref.slice('refs/heads/'.length);
      if (refs.remote.get(name) !== commit) return false;
      heads.add(name);
    } else if (!refs.tags.has(ref.slice('refs/tags/'.length))) return false;
  }
  return !(how.prune && [...refs.remote.keys()].some((b) => !heads.has(b)));
}

/** How a clone fetches from its `origin`, as git's configuration has it. */
export interface OriginFetch {
  /** The repository on this machine it fetches from; null where it fetches from elsewhere (a forge, another machine) or a rule rewrites the URL. */
  local: string | null;
  /** Whether a fetch writes `origin`'s remote-tracking branches alone, as `git clone` set it up, and none of the clone's own. */
  plain: boolean;
  /** Whether a fetch deletes the remote-tracking branches `origin` no longer has (and with `pruneTags`, the tags). */
  prune: boolean;
  pruneTags: boolean;
  /** Whether `remote.origin.tagOpt` changes which tags a fetch brings. */
  tagOpt: boolean;
}

/**
 * How the clone at `path` fetches from `origin`, as git reads its configuration (the clone's own,
 * what it includes, the global and the system one) with one call; null for a clone on another
 * machine or where git does not answer.
 */
export async function originFetch(path: string): Promise<OriginFetch | null> {
  if (hostName(path) !== null) return null;
  const r = await gitRun(path, ['config', '--list', '-z']).catch(() => null);
  if (r?.code !== 0) return null;
  // `key\nvalue` each, ended by NUL; a key without a value (true) has no newline
  const entries = r.stdout
    .split('\0')
    .filter(Boolean)
    .map((e): [string, string | null] => {
      const at = e.indexOf('\n');
      return at < 0 ? [e, null] : [e.slice(0, at), e.slice(at + 1)];
    });
  // git writes section and name in lower case, the remote's name as it is
  const values = (key: string) => entries.filter(([k]) => k === key).map(([, v]) => v);
  // set unless git would read it as false: any other value counts as set, which only costs a fetch
  const on = (v: string | null | undefined) => v !== undefined && !(v !== null && /^\s*(false|no|off|[-+]?0*|)\s*$/i.test(v));
  // the remote's own setting over the one for every remote, the last one given counting
  const flag = (own: string, all: string) => {
    const set = values(own);
    return on(set.length ? set.at(-1) : values(all).at(-1));
  };
  const urls = values('remote.origin.url');
  const fetches = values('remote.origin.fetch');
  const rules = entries.filter(([k]) => /^url\..*\.insteadof$/.test(k)).map(([, v]) => v ?? '');
  let local: string | null = null;
  const url = urls.length === 1 ? urls[0] : null;
  if (url && !rules.some((rule) => url.startsWith(rule))) {
    let at: string | null = url;
    if (url.startsWith('file://')) {
      try {
        // git reads `#`, `?` and `%` as part of the path, a URL parser does not
        at = /[#?%]/.test(url) ? null : fileURLToPath(url);
      } catch {
        at = null;
      }
    }
    if (at && isAbsolute(at) && existsSync(at)) local = at;
  }
  return {
    local,
    plain: fetches.length === 1 && fetches[0] === '+refs/heads/*:refs/remotes/origin/*',
    prune: flag('remote.origin.prune', 'fetch.prune'),
    pruneTags: flag('remote.origin.prunetags', 'fetch.prunetags'),
    tagOpt: values('remote.origin.tagopt').length > 0,
  };
}

