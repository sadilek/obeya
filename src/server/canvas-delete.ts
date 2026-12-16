// Deleting a canvas (design: Deleting a canvas): what goes from disk once the canvas stopped and its
// rows left the database. Its repositories or folders, the clones the owner listed, pushed branches
// and open pull requests stay as they are.

import { lstat, readdir, realpath, rename, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { messageOf } from '../core/text';
import { usableId } from './canvas-config';
import { gitRunsIn, gitTry } from './git';

/** Obeya's own directories that hold something per canvas, each in a directory named by the canvas's id. */
export const CANVAS_DIRS = ['workspaces', 'read', 'images', 'files', 'answers', 'undo'] as const;

/** What deleting a stopped canvas removes from disk: per repository, what git has of its cards. */
export interface CanvasRemains {
  canvas: string;
  home: string;
  /** Every repository and listed clone of the configuration, on any canvas: nothing in them goes, wherever they lie. */
  keep: string[];
  repos: {
    /** The repository; a folder without git has nothing of the cards in git. */
    path: string;
    git: boolean;
    /** The clones the owner listed for it: never touched. */
    listed: string[];
    /** The branches its cards made in it: an adopted branch of the owner's is not among them. */
    branches: string[];
    /** Ends the apps and processes that run from the workspaces Obeya made for it (as they were when it stopped). */
    quiet: () => Promise<void>;
  }[];
}

/**
 * Removes what a deleted canvas left on disk: the processes running from its workspaces end, its
 * directories under Obeya's home (its clones and worktrees, read trees, images, files, looked-up
 * answers, a folder's undo snapshots) move aside at once, git forgets the worktrees among them and
 * the cards' local branches go. Settles then; the folders moved aside are removed in the
 * background (`removed`).
 */
export async function removeCanvasRemains(r: CanvasRemains): Promise<{ removed: Promise<void> }> {
  await Promise.all(r.repos.map((repo) => repo.quiet().catch((e) => console.error(`Obeya: ending what runs in the workspaces of ${repo.path}: ${messageOf(e)}`))));
  // each also as it really lies, where a link leads to it: what is kept is kept by either name
  const named = [...r.keep, ...r.repos.flatMap((repo) => [repo.path, ...repo.listed])].map((p) => resolve(p));
  const keep = [...new Set([...named, ...(await Promise.all(named.map((p) => realpath(p).catch(() => p))))])];
  // an id that is no folder of its own (empty, `.`, `..`) would name every canvas's folder, or Obeya's home: nothing goes
  const trash = usableId(r.canvas) ? (await Promise.all(CANVAS_DIRS.map((d) => moveAside(join(r.home, d, r.canvas), keep, resolve(r.home))))).flat() : [];
  if (!usableId(r.canvas)) console.error(`Obeya: the canvas id "${r.canvas}" names no folder of its own; its folders stay`);
  for (const repo of r.repos) {
    if (!repo.git || !(await there(repo.path))) continue;
    // the worktrees moved aside are no longer there: git forgets them, and then lets their branches go
    await gitTry(repo.path, 'worktree', 'prune');
    for (const branch of repo.branches) await gitTry(repo.path, 'branch', '-D', '--', branch);
  }
  const removed = Promise.all(trash.map((t) => onceFree(t, () => rm(t, { recursive: true, force: true })).catch((e) => console.error(`Obeya: removing ${t}: ${messageOf(e)}`)))).then(() => {});
  return { removed };
}

/**
 * Moves `dir` aside under a name of its own beside it, so that a canvas added again under the same
 * id starts without it; returns where it went. Where a path in `keep` (a repository, a clone the
 * owner listed) lies inside it, only what is beside that path moves, level by level.
 */
async function moveAside(dir: string, keep: string[], home: string): Promise<string[]> {
  const at = await lstat(dir).catch(() => null);
  if (!at) return [];
  // by its name here, and where it really lies (a folder of Obeya's home reached through a link)
  const real = await realpath(dir).catch(() => dir);
  const under = (k: string, d: string) => k === d || k.startsWith(d + sep);
  const inside = keep.filter((k) => under(k, dir) || under(k, real));
  // a folder in Obeya's home that is kept (listed as a canvas's folder, say) is kept whole: nothing in it goes;
  // a repository Obeya's home lies in (one at the user's home folder) holds nothing of that
  if (keep.some((k) => under(k, home) && (under(dir, k) || under(real, k)))) return [];
  if (inside.length) {
    // a link is never followed: what it leads to is not Obeya's
    if (!at.isDirectory()) return [];
    const names = await readdir(dir).catch(() => [] as string[]);
    return (await Promise.all(names.map((name) => moveAside(join(dir, name), keep, home)))).flat();
  }
  const to = `${dir}.deleted-${Date.now()}`;
  try {
    await onceFree(dir, () => rename(dir, to));
    return [to];
  } catch (e) {
    console.error(`Obeya: moving ${dir} aside: ${messageOf(e)}`);
    return [];
  }
}

/** What Windows refuses to move or remove a folder with while a program has something in it open, or works in it. */
const HELD = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);

/** How long `onceFree` tries again, in ms: after the last git call of Obeya's own in the folder, and in all. */
const TRIES = { free: 10_000, all: 60_000 };

/**
 * Does `step`, which moves or removes the folder `dir`, on Windows again for a while where a program
 * holds the folder: it refuses that as long as any program has a file in it open or works in it, if
 * only for a moment (a virus scanner; a git call of Obeya's own that still reads a card's changes,
 * which `endProcessesIn` leaves alone). A git call of Obeya's own is waited for, not ended: one that
 * writes would leave its lock in the repository a worktree belongs to.
 */
export async function onceFree<T>(dir: string, step: () => Promise<T>, o: { windows?: boolean; tries?: typeof TRIES } = {}): Promise<T> {
  const { windows = process.platform === 'win32', tries = TRIES } = o;
  const start = Date.now();
  for (let busy = start; ; await Bun.sleep(50)) {
    try {
      return await step();
    } catch (e) {
      if (!windows || !HELD.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      const now = Date.now();
      if (gitRunsIn(dir)) busy = now;
      if (now - busy >= tries.free || now - start >= tries.all) throw e;
    }
  }
}

/** Whether something is at `path`. */
const there = (path: string) => lstat(path).then(
  () => true,
  () => false,
);
