import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './db';
import { git } from './git';
import { commit, FakeWorkspaces, gitClone, gitRepo, identify, PATIENCE, primeCanvasClones, primedClones, removeDir, testBoard } from './testing';
import { type CardWorkspaces, Workspaces } from './workspaces';

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'obeya-testing-'))));
afterEach(() => removeDir(dir));

describe('gitClone, a copy where it can be', () => {
  test('has what `git clone` makes: a bare one takes hooks', () => {
    const repo = gitRepo(join(dir, 'repo'));
    const origin = gitClone(repo, join(dir, 'origin.git'), { bare: true });
    writeFileSync(join(origin, 'hooks/pre-receive'), '#!/bin/sh\necho "protected branch" >&2\nexit 1\n', { mode: 0o755 });
    git(repo, 'remote', 'add', 'origin', origin);
    expect(() => git(repo, 'push', '--quiet', 'origin', 'main:other')).toThrow('protected branch');
  });

  test("pushes go to its source, also where the path has a # or a ; (which git writes quoted)", () => {
    const odd = join(dir, 'a #b;c');
    mkdirSync(odd);
    const source = gitRepo(join(odd, 'source'));
    const clone = gitClone(source, join(odd, 'clone'));
    expect(git(clone, 'config', 'remote.origin.url')).toBe(source);
    identify(clone);
    git(clone, 'push', '--quiet', 'origin', 'HEAD:pushed');
    expect(git(source, 'branch', '--list', 'pushed')).toContain('pushed');
  });

  test('a repository in reftable (a user\'s init.defaultRefFormat) whose branch moved is cloned, not copied', () => {
    // in a process of its own: git sees only the environment a process started with
    const script = `
      import { gitClone, gitRepo, identify, removeTemplates } from ${JSON.stringify(join(import.meta.dir, 'testing.ts'))};
      import { git } from ${JSON.stringify(join(import.meta.dir, 'git.ts'))};
      import { existsSync, writeFileSync } from 'node:fs';
      const source = gitRepo(${JSON.stringify(join(dir, 'source'))});
      if (!existsSync(${JSON.stringify(join(dir, 'source', '.git', 'reftable'))})) { console.log('no reftable'); process.exit(0); }
      identify(source);
      writeFileSync(source + '/later.md', 'later');
      git(source, 'add', '.');
      git(source, 'commit', '--quiet', '-m', 'later');
      console.log(git(gitClone(source, ${JSON.stringify(join(dir, 'clone'))}), 'log', '--format=%s', '-1'));
      await removeTemplates();
    `;
    const n = Number(process.env.GIT_CONFIG_COUNT) || 0;
    const env = { ...process.env, GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: 'init.defaultRefFormat', [`GIT_CONFIG_VALUE_${n}`]: 'reftable' };
    const r = Bun.spawnSync([process.execPath, '-e', script], { env, stderr: 'pipe' });
    expect(r.stderr.toString()).toBe('');
    // a git before 2.45 knows no reftable: nothing to guard against there
    expect(['later', 'no reftable']).toContain(r.stdout.toString().trim());
  });
});

describe('FakeWorkspaces, which the tests of cards run on, answers as the real workspaces do', () => {
  const FILES = { 'README.md': 'hello\n', 'old.md': 'old\n' };
  const outcome = (r: object) => ('code' in r ? r.code : 'landed');

  /** Two cards' lives in `spaces`, in which `commits` commits a file along with what else is uncommitted: what each call answered. */
  async function lives([spaces, cardA, cardB, cardC]: [CardWorkspaces, string, string, string], commits: (path: string, file: string) => void) {
    const said: unknown[] = [];
    const take = async (card: string, branch: string) => {
      const { path, ready } = spaces.lease(card, branch);
      await ready;
      return path;
    };
    const a = await take(cardA, 'obeya/a');
    said.push(spaces.leasedBy(cardA) === a, spaces.leasable(), spaces.list().length);
    said.push(await spaces.hasWork(cardA), outcome(await spaces.landOnMain(cardA, 'obeya/a')));
    // uncommitted, then committed with a file deleted and one in a directory
    writeFileSync(join(a, 'draft.ts'), 'draft\n');
    said.push(await spaces.hasWork(cardA), await spaces.changedFiles(cardA), outcome(await spaces.landOnMain(cardA, 'obeya/a')));
    rmSync(join(a, 'old.md'));
    commits(a, 'docs/plan/a.md');
    said.push(await spaces.hasWork(cardA), (await spaces.changedFiles(cardA)).sort(), await spaces.addedFiles(cardA, 'docs/plan'));
    const landed = await spaces.landOnMain(cardA, 'obeya/a');
    said.push(outcome(landed));
    if ('to' in landed) said.push((await spaces.changedFiles(cardA, { base: landed.from, commit: landed.to })).sort());
    await spaces.removeLanded(cardA, 'obeya/a');
    said.push(spaces.leasedBy(cardA), spaces.leasable(), spaces.list().length);
    // the next card starts from what landed; work left uncommitted keeps a clone from the one after it
    const b = await take(cardB, 'obeya/b');
    said.push(['draft.ts', 'docs/plan/a.md', 'old.md', 'README.md'].map((f) => existsSync(join(b, f))));
    writeFileSync(join(b, 'left.ts'), 'left\n');
    spaces.release(cardB);
    said.push(spaces.leasedBy(cardB));
    // refused at once, or once git has looked at the clone
    if (spaces.mode === 'clones') said.push(await take(cardC, 'obeya/c').catch((e: { code?: string }) => e.code));
    return said;
  }

  for (const mode of ['clones', 'worktrees'] as const)
    test(`in ${mode}`, async () => {
      /** A store with three cards, and the workspaces `make` gives for it. */
      const having = async <T extends CardWorkspaces>(make: (store: Store) => T | Promise<T>) => {
        const store = new Store(':memory:');
        const board = testBoard({ store });
        const [a, b, c] = ['A', 'B', 'C'].map((title) => board.create({ title, x: 0, y: 0 }).id) as [string, string, string];
        const spaces = await make(store);
        return { spaces, at: [spaces, a, b, c] as [CardWorkspaces, string, string, string] };
      };
      const repo = gitRepo(join(dir, 'repo'), FILES);
      const real = await having((store) => (mode === 'clones' ? primedClones(store, repo, dir) : new Workspaces(store, 'c', { mode, repoPath: repo, dir: join(dir, 'ws') })));
      if (mode === 'clones') identify(real.spaces.list()[0]!.path);
      const fake = await having((store) => new FakeWorkspaces(store, { dir: join(dir, 'fake'), mode, files: FILES }));
      const said = await lives(fake.at, (path, file) => void fake.spaces.commit(path, file));
      expect(said).toEqual(await lives(real.at, (path, file) => void commit(path, file)));
      expect(said).toContainEqual(['docs/plan/a.md', 'draft.ts']);
    }, 20_000 * PATIENCE);
});

describe('primeCanvasClones', () => {
  primeCanvasClones();

  test('the clones of an untouched repository are in the pool at once, those of one that moved on once git made them', async () => {
    const repo = gitRepo(join(dir, 'repo'));
    const store = new Store(':memory:');
    testBoard({ store, path: repo });
    const pool = (name: string) => new Workspaces(store, 'c', { mode: 'clones', repoPath: repo, dir: join(dir, name) });
    const registered = (spaces: Workspaces) => spaces.list().flatMap((w) => (w.path.startsWith(spaces.dir) ? [w.path] : []));
    const primed = pool('primed');
    const made = primed.ensureClones(repo, 2);
    expect(registered(primed)).toEqual(primed.clonePaths(2));
    await made;
    commit(repo, 'later.md', 'later', 'later');
    const cloned = pool('cloned');
    const later = cloned.ensureClones(repo, 1);
    expect(registered(cloned)).toEqual([]);
    expect(git((await later)[0]!, 'log', '--format=%s', '-1')).toBe('later');
  });
});
