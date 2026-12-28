import { describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { git, gitAsync, gitCommonDir, type GitResult, gitTry, gitUnanswered, isAncestor, pastConfigRace, pastWorktreeRace } from './git';
import { gitRepo } from './testing';

describe('pastWorktreeRace', () => {
  const race = 'git worktree add --quiet -b obeya/b /ws/b main in /repo: fatal: failed to read .git/worktrees/a1b2c3d4/commondir: Undefined error: 0';

  test('a step that read another worktree half added runs again', async () => {
    let attempts = 0;
    const r = await pastWorktreeRace(async () => {
      if (++attempts < 3) throw new Error(race);
      return 'added';
    });
    expect(r).toBe('added');
    expect(attempts).toBe(3);
  });

  test('any other failure, or the race again and again, is the caller’s', async () => {
    let attempts = 0;
    await expect(pastWorktreeRace(async () => (attempts++, Promise.reject(new Error('fatal: invalid reference: main'))))).rejects.toThrow('invalid reference');
    expect(attempts).toBe(1);
    attempts = 0;
    await expect(pastWorktreeRace(async () => (attempts++, Promise.reject(new Error(race))))).rejects.toThrow('commondir');
    expect(attempts).toBe(5);
  });
});

test('a question git did not answer counts, whether it lists or says yes or no; a no does not', async () => {
  const before = gitUnanswered();
  // no such branch: git answers that itself
  expect(await gitTry(import.meta.dir, 'rev-parse', '--verify', '--quiet', 'no-such-branch')).toBeNull();
  expect(gitUnanswered()).toBe(before);
  // a machine that is not there: git never runs
  expect(await gitTry('ssh://nowhere/repo', 'status')).toBeNull();
  expect(gitUnanswered()).toBe(before + 1);
  await expect(isAncestor('ssh://nowhere/repo', 'main', 'origin/main', false)).rejects.toThrow('no host nowhere');
  expect(gitUnanswered()).toBe(before + 2);
});

// Windows has no signals
test.skipIf(process.platform === 'win32')('a git that a signal ended fails, and says how, whether the caller waits for it or not', async () => {
  const killed = ['-c', 'alias.killed=!kill -KILL $PPID', 'killed'];
  const why = 'exit code 137';
  expect(() => git(import.meta.dir, ...killed)).toThrow(why);
  await expect(gitAsync(import.meta.dir, ...killed)).rejects.toThrow(why);
});

test("a worktree's shared git directory, also where the checkout's name begins with the worktree's; none for a clone", async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'obeya-common-')));
  const checkout = gitRepo(join(dir, 'app-main'));
  git(checkout, 'worktree', 'add', '-q', join(dir, 'app'));
  expect(resolve((await gitCommonDir(join(dir, 'app')))!)).toBe(join(checkout, '.git'));
  expect(await gitCommonDir(checkout)).toBeUndefined();
  expect(await gitCommonDir(dir)).toBeUndefined();
});

describe('pastConfigRace', () => {
  // as git for Windows 2.56 answered on GitHub's runner while another git deleted a branch
  const warning = "warning: unable to access '.git/config': Permission denied\n";
  const fatal = 'fatal: unknown error occurred while reading the configuration files\n';
  const ok: GitResult = { code: 0, stdout: 'main\n', stderr: '' };

  /** The answer to `args` where git first answers `first`, `times` times, then `ok`, and how often it ran. */
  async function answer(args: string[], first: GitResult, times = 1) {
    let runs = 0;
    const r = await pastConfigRace(args, async () => (++runs <= times ? first : ok));
    return { r, runs };
  }

  test('a call that could not read the configuration while git replaced it runs again', async () => {
    expect(await answer(['branch', '--list', 'x'], { code: 128, stdout: '', stderr: warning + fatal })).toEqual({ r: ok, runs: 2 });
    expect(await answer(['status'], { code: 128, stdout: '', stderr: warning + warning + fatal }, 3)).toEqual({ r: ok, runs: 4 });
    const fetched = `warning: unable to access 'config': Permission denied\n${fatal}fatal: expected flush after capabilities\n`;
    expect(await answer(['fetch', '--quiet', 'C:\\ws\\1'], { code: 128, stdout: '', stderr: fetched })).toEqual({ r: ok, runs: 2 });
  });

  test('a setting or remote that seemed not to be there for that reason is asked for again', async () => {
    expect((await answer(['config', '--get', 'remote.origin.url'], { code: 1, stdout: '', stderr: warning })).runs).toBe(2);
    expect((await answer(['remote', 'get-url', 'origin'], { code: 2, stdout: '', stderr: `${warning}error: No such remote 'origin'\n` })).runs).toBe(2);
    expect((await answer(['config', '--get', 'pull.rebase'], { code: 1, stdout: '', stderr: '' })).runs).toBe(1);
  });

  test('a call that got further, or failed otherwise, does not run again', async () => {
    for (const r of [
      { code: 0, stdout: '', stderr: warning },
      { code: 1, stdout: 'CONFLICT (content): Merge conflict in a.ts\n', stderr: warning + fatal },
      { code: 128, stdout: '', stderr: `${warning}${fatal}error: could not apply 1a2b3c4\n` },
      { code: 128, stdout: '', stderr: 'fatal: not a git repository\n' },
    ])
      expect(await answer(['rebase', 'main'], r)).toEqual({ r, runs: 1 });
  });

  test('a configuration that stays unreadable fails as git says', async () => {
    const r = { code: 128, stdout: '', stderr: warning + fatal };
    expect(await answer(['status'], r, 99)).toEqual({ r, runs: 5 });
  });
});
