import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localProcesses } from './folder-processes';
import { deadRuns, RUN } from './test-leftovers';
import { leftBehind, type Program, program, removeDir, until } from './testing';

// a sandbox that refuses `ps` lets no one see what runs
const lists = (await localProcesses()).length > 0;

let tmp: string;
let started: Program[];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'runs-'));
  started = [];
});
afterEach(async () => {
  for (const p of started) p.end();
  await removeDir(tmp);
});

/** The directory of a run in `tmp` whose process has the number `pid`. */
function run(pid: number) {
  const dir = join(tmp, `${RUN}${pid}-a`);
  mkdirSync(join(dir, 'repo'), { recursive: true });
  return dir;
}

/** The script as the preload of the next run starts it, with `path` to find programs by. */
async function clear(path = process.env.PATH) {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, 'test-leftovers.ts')], { env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, PATH: path }, stdout: 'pipe', stderr: 'pipe' });
  const [err, exit] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  return { err, exit };
}

test.skipIf(!lists)('a run ends what one that was cut off left running and removes its directory; what a run still at work started stays', async () => {
  const [dead, live] = [run(99_999_999), run(process.pid)];
  const [left, kept] = await Promise.all([leftBehind(join(dead, 'repo')), leftBehind(join(live, 'repo'))]);
  started.push(left, kept);
  // one that was stopped hears no SIGTERM, as two browsers of a test did
  if (process.platform !== 'win32') process.kill(left.pid, 'SIGSTOP');
  const { err, exit } = await clear();
  expect([exit, err]).toEqual([0, expect.stringContaining(`Ended what test runs that were cut off left running:\n  ${left.pid} `)]);
  await until(() => !left.runs());
  expect(kept.runs()).toBe(true);
  expect([existsSync(dead), existsSync(live)]).toEqual([false, true]);
  expect(deadRuns(tmp)).toEqual([]);
}, 30_000);

test.skipIf(process.platform === 'win32' || !lists)('a browser ends whose profile lies in the directory of a run that was cut off, though it runs from elsewhere', async () => {
  const dead = run(99_999_999);
  const browser = Bun.spawn(['sh', '-c', 'sleep 60; :', 'sh', `--user-data-dir=${dead}/profile`], { cwd: '/', stdio: ['ignore', 'ignore', 'ignore'] });
  started.push(program(browser.pid));
  await clear();
  expect(await browser.exited).not.toBe(0);
  expect(browser.signalCode).toBe('SIGKILL');
}, 30_000);

test.skipIf(process.platform === 'win32')('where the processes cannot be listed, the directory stays for a later run to find them by', async () => {
  const dead = run(99_999_999);
  const { err, exit } = await clear('/var/empty');
  expect([exit, err]).toEqual([0, expect.stringContaining('What test runs that were cut off left running stays, with their directories: ')]);
  expect(existsSync(dead)).toBe(true);
}, 30_000);
