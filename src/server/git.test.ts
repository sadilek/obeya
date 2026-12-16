import { describe, expect, test } from 'bun:test';
import { gitTry, gitUnanswered, isAncestor, pastWorktreeRace } from './git';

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
