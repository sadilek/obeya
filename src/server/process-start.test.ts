import { expect, spyOn, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forTests, runs } from './process-start';
import { alive } from './spawn';
import { leftBehind, program, until } from './testing';

test('a process is told from an earlier one that had its number, which is not ended in its place', async () => {
  const app = await leftBehind(tmpdir());
  try {
    expect(runs(app.pid, Date.now())).toBe(true);
    // a program known from an hour ago, whose number `app` has by now
    const earlier = program(app.pid, Date.now() - 3600_000);
    expect(earlier.runs()).toBe(false);
    earlier.end();
    expect([alive(app.pid), app.runs()]).toEqual([true, true]);
  } finally {
    app.end();
  }
  await until(() => !app.runs());
  expect(runs(app.pid, Date.now())).toBe(false);
}, 30_000);

// what a test's cleanup does, in a process of its own: the program it started, whether that counts as running, and what ending it says
const CLEANUP = `
  const { leftBehind } = await import(${JSON.stringify(join(import.meta.dir, 'testing.ts'))});
  const app = await leftBehind(${JSON.stringify(tmpdir())});
  const say = (f) => { try { return f() ?? 'done'; } catch (e) { return e.message; } };
  console.log(JSON.stringify({ pid: app.pid, runs: say(app.runs), end: say(app.end) }));
`;

async function cleanup(argv: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn([...argv, process.execPath, '-e', CLEANUP], { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'inherit' });
  const said = JSON.parse(await new Response(p.stdout).text()) as { pid: number; runs: boolean | string; end: string };
  await p.exited;
  return said;
}

/** macOS's sandbox, which lets everything through but `ps`, as it does unless told otherwise. */
const SANDBOX = ['sandbox-exec', '-p', '(version 1)(allow default)'];
// none starts within another
const nests = process.platform === 'darwin' && Bun.spawnSync([...SANDBOX, 'true']).exitCode === 0;

test.skipIf(process.platform === 'win32')('where no `ps` can be started, a program a test left is told and ended all the same', async () => {
  const { pid, ...said } = await cleanup([], { PATH: '/var/empty' });
  expect(said).toEqual({ runs: true, end: 'done' });
  await until(() => !alive(pid));
}, 30_000);

test.skipIf(!nests)('so it is in a sandbox that refuses `ps`', async () => {
  const { pid, ...said } = await cleanup(SANDBOX);
  expect(said).toEqual({ runs: true, end: 'done' });
  await until(() => !alive(pid));
}, 30_000);

test('where nothing tells when a program started, it does not count as gone: asking and ending it fail, and it runs on', async () => {
  const app = await leftBehind(tmpdir());
  const untold = spyOn(forTests, 'started').mockReturnValue(undefined);
  const why = `Process ${app.pid} runs, but the system does not tell when it started`;
  try {
    expect(() => app.runs()).toThrow(why);
    expect(() => app.end()).toThrow(why);
    expect(alive(app.pid)).toBe(true);
  } finally {
    untold.mockRestore();
    app.end();
  }
  await until(() => !alive(app.pid));
  // one that is gone needs no telling
  expect(runs(app.pid, Date.now())).toBe(false);
}, 30_000);

test('a program a test left ends by itself once the test process is gone', async () => {
  const code = `const { leftBehind } = await import(${JSON.stringify(join(import.meta.dir, 'testing.ts'))}); console.log((await leftBehind(${JSON.stringify(tmpdir())})).pid); process.kill(process.pid, 'SIGKILL');`;
  const pid = Number(Bun.spawnSync([process.execPath, '-e', code], { stdout: 'pipe', stderr: 'inherit' }).stdout.toString());
  expect(pid).toBeGreaterThan(0);
  const app = program(pid);
  try {
    await until(() => !app.runs(), 10_000);
  } finally {
    app.end();
  }
}, 30_000);
