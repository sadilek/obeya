// A repository's main branch: the one the owner set for it on this machine, or the one git tells;
// the folders without git, which have none; and the branches Obeya names for cards.

import { resolve } from 'node:path';
import { gitTry, isAncestor } from './git';

/**
 * The main branches the owner set for repositories on this machine (`RepoSettings.branch`), by
 * the repository's path, each read when it is asked for: a running canvas registers its own.
 */
const branchSettings = new Map<string, () => string | undefined>();

/** Registers where the main branch the owner set for the repository at `repoPath` is read; returns what takes it back. */
export function useBranchSetting(repoPath: string, branch: () => string | undefined): () => void {
  const key = resolve(repoPath);
  branchSettings.set(key, branch);
  return () => {
    if (branchSettings.get(key) === branch) branchSettings.delete(key);
  };
}

/** The main branch the owner set on this machine for the repository at `path`; none where they set none. */
export const branchSetting = (path: string): string | undefined => branchSettings.get(resolve(path))?.()?.trim() || undefined;

/** The repository's main branch: the one the owner set for it on this machine, else the one git tells (`detectBranch`); none in a folder without git. */
export async function defaultBranch(path: string): Promise<string> {
  if (isFolder(path)) return '';
  return branchSetting(path) || (await detectBranch(path));
}

/**
 * The folders without git in the configuration (`RepoConfig.git` false), by path: they have no
 * branch, and what Obeya reads of them (`.obeya/settings.json`, plan docs) it reads as the folder has
 * it. Marked whenever a configuration is resolved.
 */
const folders = new Set<string>();

/** Marks the path as a folder without git, or as a repository again. */
export function markFolder(path: string, folder: boolean) {
  if (folder) folders.add(resolve(path));
  else folders.delete(resolve(path));
}

/** Whether the path is a folder without git in the configuration. */
export const isFolder = (path: string): boolean => folders.has(resolve(path));

/**
 * The main branch of the repository at `cwd` as git tells it, where cards start from and work
 * lands: `origin`'s HEAD where the checkout knows one. Else its only branch that is not a card's;
 * else the one of them named as git's `init.defaultBranch`, `main` or `master`, so that a branch the
 * owner checks out for a while does not take its place; else the branch the checkout is on, unless
 * that is a card's; else `init.defaultBranch`, else `main`. From `branches` where they were read
 * already.
 */
export async function detectBranch(cwd: string, branches?: Branches | null): Promise<string> {
  const b = branches !== undefined ? branches : await readBranches(cwd);
  if (b?.originHead) return b.originHead;
  const own = [...(b?.local.keys() ?? [])].filter((name) => !name.startsWith(CARD_BRANCH));
  if (own.length === 1) return own[0]!;
  const init = await gitTry(cwd, 'config', '--get', 'init.defaultBranch');
  const usual = [init, 'main', 'master'].find((name) => name && own.includes(name));
  if (usual) return usual;
  const current = await gitTry(cwd, 'symbolic-ref', '--short', '-q', 'HEAD');
  if (current && !current.startsWith(CARD_BRANCH)) return current;
  return init || 'main';
}

/** A repository's branches, what its main branch and that branch's commit are read from. */
export interface Branches {
  /** The branch `origin`'s HEAD names, where the checkout knows one. */
  originHead?: string;
  /** The local branches and their commits. */
  local: Map<string, string>;
  /** `origin`'s branches as the checkout last fetched them, and their commits. */
  remote: Map<string, string>;
  /** The names of the tags, where they were asked for. */
  tags?: Set<string>;
}

/**
 * Reads the `Branches` of the repository at `cwd`, all with one call: Obeya reads them each time it
 * needs the main branch, and each call of git takes a few milliseconds. Null where there is no git
 * repository. `tags`: with the names of the tags.
 */
export async function readBranches(cwd: string, tags = false): Promise<Branches | null> {
  const refs = await gitTry(cwd, 'for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/heads/', 'refs/remotes/origin/', ...(tags ? ['refs/tags/'] : []));
  if (refs == null) return null;
  const b: Branches = { local: new Map(), remote: new Map(), ...(tags ? { tags: new Set<string>() } : {}) };
  const ORIGIN = 'refs/remotes/origin/';
  for (const line of refs.split('\n')) {
    const [ref = '', commit = '', symref = ''] = line.split('\0');
    if (ref === `${ORIGIN}HEAD`) {
      if (symref.startsWith(ORIGIN)) b.originHead = symref.slice(ORIGIN.length);
    } else if (ref.startsWith('refs/heads/')) b.local.set(ref.slice('refs/heads/'.length), commit);
    else if (ref.startsWith(ORIGIN)) b.remote.set(ref.slice(ORIGIN.length), commit);
    else if (ref.startsWith('refs/tags/')) b.tags?.add(ref.slice('refs/tags/'.length));
  }
  return b;
}

/** What every card's branch begins with. */
export const CARD_BRANCH = 'obeya/';

/** `s` in lower-case ASCII letters, digits and hyphens, for a name: accents off, ß as ss. */
export const asciiSlug = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** `obeya/<slug>` from a card title, kept short and unique by the card id. */
export function branchName(title: string, cardId: string): string {
  const slug = asciiSlug(title).slice(0, 40).replace(/-$/, '');
  return `${CARD_BRANCH}${slug || 'card'}-${cardId.slice(0, 6)}`;
}

/**
 * The default branch (`defaultBranch`) of the repository at `repoPath` and its commit as Obeya
 * reads it: the local branch where it has everything `origin`'s has (work lands there first), else
 * `origin`'s; HEAD in a repository with neither.
 */
export async function defaultBranchCommit(repoPath: string): Promise<{ branch: string; commit: string }> {
  // a folder without git has neither
  if (isFolder(repoPath)) return { branch: '', commit: '' };
  const branches = await readBranches(repoPath);
  const branch = branchSetting(repoPath) || (await detectBranch(repoPath, branches));
  return { branch, commit: await branchCommit(repoPath, branch, branches) };
}

/** The commit of the default branch `branch` by `defaultBranchCommit`'s rule, from `branches` where they were read already. */
export async function branchCommit(cwd: string, branch: string, branches?: Branches | null): Promise<string> {
  const b = branches !== undefined ? branches : await readBranches(cwd);
  const local = b?.local.get(branch);
  const remote = b?.remote.get(branch);
  if (!local || !remote) return local ?? remote ?? 'HEAD';
  if (local === remote) return local;
  // where git cannot be asked there, origin's
  return (await isAncestor(cwd, remote, local, false).catch(() => false)) ? local : remote;
}

/** The remote Obeya takes for the original repository of a fork where the settings name none (`RepoSettings.upstream`). */
export const UPSTREAM_REMOTE = 'upstream';

/**
 * The original repository's main branch where the checkout at `cwd` has a remote named `upstream`
 * (a fork's usual name for it): `upstream/<branch>` of the branch its `HEAD` names, else of `main`
 * or `master` as last fetched; none otherwise, or where nothing of it was fetched yet.
 */
export async function detectUpstream(cwd: string): Promise<string | undefined> {
  const refs = await gitTry(cwd, 'for-each-ref', '--format=%(refname)%00%(symref)', `refs/remotes/${UPSTREAM_REMOTE}/`);
  if (!refs) return undefined;
  const at = `refs/remotes/${UPSTREAM_REMOTE}/`;
  const names = new Set<string>();
  for (const line of refs.split('\n')) {
    const [ref = '', symref = ''] = line.split('\0');
    if (ref === `${at}HEAD` && symref.startsWith(at)) return `${UPSTREAM_REMOTE}/${symref.slice(at.length)}`;
    if (ref.startsWith(at)) names.add(ref.slice(at.length));
  }
  const branch = ['main', 'master'].find((b) => names.has(b));
  return branch ? `${UPSTREAM_REMOTE}/${branch}` : undefined;
}

/** The URLs of the checkout's remotes, by name. */
export async function remoteUrls(cwd: string): Promise<Record<string, string>> {
  const lines = (await gitTry(cwd, 'config', '--get-regexp', '^remote\\..*\\.url$')) ?? '';
  const out: Record<string, string> = {};
  for (const line of lines.split('\n')) {
    const m = /^remote\.(.+)\.url (.+)$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

/**
 * What a repository may hold on its main branch and still be empty: what a forge or `git init`
 * puts in before any work (a README, a licence, git's own files) and instructions for agents.
 */
const HOUSEKEEPING = /^(readme|licen[cs]e|copying|claude|agents)(\.[^/]*)?$|^\.(gitignore|gitattributes|editorconfig)$/i;

/**
 * Whether the repository at `repoPath` has nothing on its main branch to work on yet: no commit
 * at all, or nothing but housekeeping files (`HOUSEKEEPING`). A folder without git is never empty
 * in this sense: its cards work on what is in it.
 */
export async function isEmptyRepo(repoPath: string): Promise<boolean> {
  if (isFolder(repoPath)) return false;
  return emptyAt(repoPath, (await defaultBranchCommit(repoPath)).commit);
}

/** `isEmptyRepo` at the main branch's `commit` (`branchCommit`: `HEAD` where it has none). */
export async function emptyAt(repoPath: string, commit: string): Promise<boolean> {
  // `<mode> <type> <object>\t<path>` per entry (no `--format`, which git before 2.36 lacks)
  const tree = await gitTry(repoPath, 'ls-tree', '-z', commit);
  // no commit to list (a repository without one): nothing in it
  if (tree === null) return (await gitTry(repoPath, 'rev-parse', '--git-dir')) !== null && (await gitTry(repoPath, 'rev-parse', '--verify', '--quiet', commit)) === null;
  // files alone: a directory (`agents/`, say) holds work whatever its name
  return tree.split('\0').every((entry) => {
    const [meta = '', name = ''] = entry.split('\t');
    return !entry || (meta.split(' ')[1] === 'blob' && HOUSEKEEPING.test(name));
  });
}
