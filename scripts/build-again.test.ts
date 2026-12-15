import { expect, test } from 'bun:test';
import { again, ATTEMPTS, type Ended } from './build-again';

const passed = { name: 'scratch', conclusion: 'success', steps: [{}] };
const unserved = { name: 'voices', conclusion: 'cancelled', steps: [] };
const red = { name: 'test', conclusion: 'failure', steps: [{}] };
const none = async () => {};

/** gh on a build with `jobs`, `newest` being the last one on its branch; the first `hiccups` calls fail. */
function hub(jobs: unknown[], { newest = [7], hiccups = 0 } = {}) {
  const reruns: string[] = [];
  return {
    reruns,
    run: (cmd: string[]) => {
      if (hiccups-- > 0) return { code: 1, out: 'HTTP 502' };
      const call = cmd.slice(1, 3).join(' ');
      if (call === 'run view') return { code: 0, out: JSON.stringify({ jobs }) };
      if (call === 'run list') return { code: 0, out: JSON.stringify(newest.map((databaseId) => ({ databaseId }))) };
      reruns.push(cmd.slice(3).join(' '));
      return { code: 0, out: '' };
    },
  };
}
const ended: Ended = { id: '7', attempt: 1, conclusion: 'failure', ref: 'main' };

test('a build that only found no runner starts again, a limited number of times', async () => {
  const g = hub([passed, unserved]);
  expect(await again(ended, g.run, none)).toBe(`attempt 2 of ${ATTEMPTS} started: no runner for voices`);
  expect(g.reruns).toEqual(['7 --failed']);
  expect(await again({ ...ended, attempt: ATTEMPTS - 1 }, g.run, none)).toStartWith(`attempt ${ATTEMPTS} of`);
  expect(await again({ ...ended, attempt: ATTEMPTS }, g.run, none)).toBe(`left as it is after ${ATTEMPTS} attempts: no runner for voices`);
  expect(g.reruns).toHaveLength(2);
});

test('a build in which a job failed, or that was cancelled, stays as it is', async () => {
  const failed = hub([passed, unserved, red]);
  expect(await again(ended, failed.run, none)).toContain('more went wrong');
  const cancelled = hub([passed, unserved]);
  expect(await again({ ...ended, conclusion: 'cancelled' }, cancelled.run, none)).toContain('more went wrong');
  expect([...failed.reruns, ...cancelled.reruns]).toEqual([]);
});

test('a build does not start again over a newer one of its branch, which it would cancel', async () => {
  const g = hub([unserved], { newest: [8] });
  expect(await again(ended, g.run, none)).toBe('left as it is: main has a newer build');
  expect(g.reruns).toEqual([]);
});

test('a GitHub that hiccups is asked again, and one that stays down fails the run', async () => {
  const g = hub([unserved], { hiccups: 3 });
  expect(await again(ended, g.run, none)).toStartWith('attempt 2');
  expect(g.reruns).toEqual(['7 --failed']);
  await expect(again(ended, hub([unserved], { hiccups: 99 }).run, none)).rejects.toThrow('HTTP 502');
});
