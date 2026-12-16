import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { getPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHere } from './runtime';
import { AGENT_PRIORITY, endThreads, failureText, forTests, hidden, hideConsoleWindows, lowerAutogroup, NOT_STARTED, onStart, OWN_GROUP, spawnOutput } from './spawn';
import { PATIENCE, program, removeDir, until } from './testing';

// first in the file: after other tests have run, Bun no longer shows the wait this test is about (still there in Bun 1.4.4)
test('what a thread answers settles for expect(…).rejects and .resolves too, not only for await', async () => {
  await spawnOutput([process.execPath, '--version']);
  await expect(spawnOutput([process.execPath, '-e', 'process.exit(4)']).then((r) => r.code)).resolves.toBe(4);
  await expect(spawnOutput([process.execPath, '--version']).then(() => Promise.reject(new Error('expected')))).rejects.toThrow('expected');
  await expect(spawnOutput(['obeya-no-such-program'])).rejects.toThrow();
}, 10_000);

test("processes start on threads of their own: the server's thread starts none of them", async () => {
  const spawn = Bun.spawn;
  let started = 0;
  Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
    started++;
    return spawn(...args);
  }) as typeof Bun.spawn;
  const told: string[][] = [];
  const stop = onStart((argv) => told.push(argv));
  try {
    const all = await Promise.all(Array.from({ length: 20 }, () => spawnOutput([process.execPath, '--version'])));
    expect(all.every((r) => r.code === 0 && r.stdout.trim() === Bun.version && r.signal === null)).toBe(true);
    expect(started).toBe(0);
    expect(told.length).toBe(20);
  } finally {
    stop();
    Bun.spawn = spawn;
  }
});

test('a process on a thread of its own gets what the server gives it: directory, environment, input, a timeout', async () => {
  const script = (code: string, o: Parameters<typeof spawnOutput>[1] = {}) => spawnOutput([process.execPath, '-e', code], o);
  const dir = (await script('console.log(process.cwd())', { cwd: import.meta.dir })).stdout.trim();
  expect(dir).toBe(import.meta.dir);
  expect((await script('console.log(process.env.OBEYA_SPAWN_TEST)', { env: { ...process.env, OBEYA_SPAWN_TEST: 'given' } })).stdout.trim()).toBe('given');
  // without an environment of its own, the server's as it is now
  process.env.OBEYA_SPAWN_TEST = 'now';
  try {
    expect((await script('console.log(process.env.OBEYA_SPAWN_TEST)')).stdout.trim()).toBe('now');
    expect((await script('console.log(process.env.OBEYA_SPAWN_TEST)', { env: process.env })).stdout.trim()).toBe('now');
  } finally {
    delete process.env.OBEYA_SPAWN_TEST;
  }
  // an environment that cannot be copied as it is, on any system, as process.env cannot on
  // Windows: it reaches the thread all the same, not only the server's thread
  const spawn = Bun.spawn;
  let here = 0;
  Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => (here++, spawn(...args))) as typeof Bun.spawn;
  try {
    const env = new Proxy({ ...process.env, OBEYA_SPAWN_TEST: 'proxy' }, {});
    expect((await script('console.log(process.env.OBEYA_SPAWN_TEST)', { env })).stdout.trim()).toBe('proxy');
  } finally {
    Bun.spawn = spawn;
  }
  expect(here).toBe(0);
  const echo = 'process.stdout.write(await Bun.stdin.text())';
  expect((await script(echo, { stdin: new Blob(['from a ', 'blob']) })).stdout).toBe('from a blob');
  expect((await script(echo, { stdin: Buffer.from('from a buffer') })).stdout).toBe('from a buffer');
  const failed = await script('console.error("wrong"); process.exit(3)');
  expect([failed.code, failed.stderr.trim()]).toEqual([3, 'wrong']);
  const slow = await script('await Bun.sleep(10_000)', { timeout: 200 });
  expect(slow.signal).not.toBeNull();
  expect(await spawnOutput(['obeya-no-such-program']).then(() => null, (e: unknown) => e)).toBeInstanceOf(Error);
}, 30_000);

test('a timeout that ends its tree ends what the process started too, which holds its output open, and returns once it fires', async () => {
  // a program that starts another, which inherits its output, says its process ID and would run on for a minute
  const inner = 'console.log(process.pid); await Bun.sleep(60_000)';
  const outer = `console.log('started'); await Bun.spawn([process.execPath, '-e', ${JSON.stringify(inner)}], { stdout: 'inherit', stderr: 'inherit' }).exited`;
  // sh has both up in milliseconds, so its timeout can be short
  const windows = process.platform === 'win32';
  const timeout = windows ? 1000 * PATIENCE : 500 * PATIENCE;
  const t = performance.now();
  // both run until then at least
  const up = Date.now() + timeout;
  const out = await spawnOutput(windows ? [process.execPath, '-e', outer] : ['sh', '-c', 'echo started; sh -c "echo \\$\\$; exec sleep 60" & wait'], { timeout, tree: true });
  expect(performance.now() - t).toBeLessThan(30_000);
  const [started, pid] = out.stdout.trim().split(/\s+/);
  const inherited = program(Number(pid), up);
  try {
    expect([started, out.signal]).toEqual(['started', 'SIGTERM']);
    expect(Number(pid)).toBeGreaterThan(0);
    await until(() => !inherited.runs());
  } finally {
    if (inherited.pid) inherited.end();
  }
}, 60_000);

test('a process a thread cannot be given starts on the server’s thread, once, and leaves nothing waiting on the thread', async () => {
  const spawn = Bun.spawn;
  let here = 0;
  Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => (here++, spawn(...args))) as typeof Bun.spawn;
  const told: string[][] = [];
  const stop = onStart((argv) => told.push(argv));
  try {
    // a function crosses to no thread; Bun.spawn takes it by its text
    const value = Object.assign(() => '', { toString: () => 'on the server' });
    const env = { ...process.env, OBEYA_SPAWN_TEST: value as unknown as string };
    const out = await spawnOutput([process.execPath, '-e', 'console.log(process.env.OBEYA_SPAWN_TEST)'], { env });
    expect([out.code, out.stdout.trim()]).toEqual([0, 'on the server']);
    expect([here, told.length]).toEqual([1, 1]);
    expect(forTests.waiting()).toBe(0);
    // and the threads take the next one as before
    expect((await spawnOutput([process.execPath, '--version'])).stdout.trim()).toBe(Bun.version);
    expect(here).toBe(1);
  } finally {
    stop();
    Bun.spawn = spawn;
  }
});

test('a process the system refuses to start for want of memory fails the call instead of throwing; a program not there still throws', async () => {
  const spawn = Bun.spawn;
  Bun.spawn = (() => {
    throw Object.assign(new Error('EUNKNOWN: unknown error, uv_spawn'), { code: 'EUNKNOWN', errno: -4094, syscall: 'uv_spawn' });
  }) as unknown as typeof Bun.spawn;
  try {
    // a function among the environment's values starts it on the server's thread, where Bun.spawn is the one above
    const env = { ...process.env, OBEYA_SPAWN_TEST: Object.assign(() => '', { toString: () => 'x' }) as unknown as string };
    const out = await spawnOutput(['git', 'status'], { env });
    expect(out.code).toBe(NOT_STARTED);
    expect(out.stderr).toContain('git could not be started: EUNKNOWN');
    expect(failureText(out)).toContain('uv_spawn');
  } finally {
    Bun.spawn = spawn;
  }
  expect(await spawnOutput(['obeya-no-such-program']).then(() => null, (e: unknown) => (e as { code?: string }).code)).toBe('ENOENT');
});

/** An environment that cannot go to a thread: the process starts on the server's thread. */
const serverThread = () => ({ ...process.env, OBEYA_SPAWN_TEST: Object.assign(() => '', { toString: () => 'x' }) as unknown as string });

// a command line the system refuses (E2BIG); Windows has a limit of its own, and another error for it
test.skipIf(process.platform === 'win32')('a start the system refuses fails the call on a thread as on the server’s thread; an option a start cannot take still throws', async () => {
  const long = ['git', 'x'.repeat(4_000_000)];
  for (const out of [await spawnOutput(long), await spawnOutput(long, { env: serverThread() })]) {
    expect(out.code).toBe(NOT_STARTED);
    expect(out.stderr).toContain('git could not be started: E2BIG');
  }
  // a programming error, not the system's refusal: on both paths an error, not a call that failed
  for (const env of [process.env, serverThread()]) {
    expect(await spawnOutput(['git', 'version'], { timeout: -1, env }).then(() => null, (e: unknown) => (e as { code?: string }).code)).toBe('ERR_OUT_OF_RANGE');
  }
});

test('an agent’s process the system refuses to start fails as its error event, as one whose program is not there, instead of throwing', async () => {
  const spawn = Bun.spawn;
  Bun.spawn = (() => {
    throw Object.assign(new Error('EUNKNOWN: unknown error, uv_spawn'), { code: 'EUNKNOWN', errno: -4094, syscall: 'uv_spawn' });
  }) as unknown as typeof Bun.spawn;
  let p: ReturnType<typeof startHere>;
  try {
    // node:child_process starts it through Bun.spawn, and Bun throws what Node would emit
    p = startHere(['git', 'status'], { stdio: ['pipe', 'pipe', 'pipe'] });
  } finally {
    Bun.spawn = spawn;
  }
  // its pipes end, as a reader of its output waits for
  const output = (async () => {
    let text = '';
    for await (const chunk of p.stdout!) text += String(chunk);
    return text;
  })();
  const [error, closed] = await Promise.all([
    new Promise<Error & { code?: string }>((resolve) => p.once('error', resolve)),
    new Promise<number | null>((resolve) => p.once('close', resolve)),
  ]);
  expect(error.code).toBe('EUNKNOWN');
  // as Node names a failed start, which the agent SDK tells from a process that failed later
  expect((error as { syscall?: string }).syscall).toStartWith('spawn');
  expect(closed).toBe(-4094);
  expect(p.pid).toBeUndefined();
  expect(await output).toBe('');
});

// Windows alone: elsewhere no process inherits another's pipes, and there is no lock to test
test.skipIf(process.platform !== 'win32')('a process started next to slow ones, on a thread or the server’s, ends as quickly as it would alone', async () => {
  // a start takes turns with 24 others, each slow on a busy machine; the slow ones run until the
  // quick ones have ended, at most twice as long as those may take
  const quick = 3000 * PATIENCE;
  const dir = mkdtempSync(join(tmpdir(), 'obeya-spawn-slow-'));
  const done = join(dir, 'done');
  const wait = `const t = Date.now(); while (!require('node:fs').existsSync(${JSON.stringify(done)}) && Date.now() - t < ${2 * quick}) await Bun.sleep(50); console.log(Date.now() - t < ${2 * quick} ? 'done' : 'late')`;
  const slow: ReturnType<typeof spawnOutput>[] = [];
  const quicks: Promise<number>[] = [];
  const timed = async (p: () => Promise<unknown> | unknown) => {
    const t = performance.now();
    await p();
    return performance.now() - t;
  };
  for (let i = 0; i < 8; i++) {
    slow.push(spawnOutput([process.execPath, '-e', wait], { timeout: 2 * quick }));
    quicks.push(timed(() => spawnOutput([process.execPath, '--version'])));
    // while the threads start theirs: the slow ones would hold its output open until they end
    quicks.push(timed(() => Bun.spawnSync([process.execPath, '--version'], { stdout: 'pipe' })));
    await Bun.sleep(1);
  }
  try {
    expect(Math.max(...(await Promise.all(quicks)))).toBeLessThan(quick);
  } finally {
    writeFileSync(done, '');
    await Promise.all(slow);
    await removeDir(dir);
  }
  // each was up and waiting until then
  expect((await Promise.all(slow)).map((r) => [r.code, r.stdout.trim()])).toEqual(slow.map(() => [0, 'done']));
}, 4 * 3000 * PATIENCE + 10_000);

test('a start waiting for the lock takes it over from a holder that has kept it too long, and only then', () => {
  const { acquire, release } = forTests;
  const lock = new Int32Array(new SharedArrayBuffer(12));
  const holder = () => lock[0]! & 0xff;
  expect(acquire(lock, 2, 100)).toBe(0);
  // given back only by whoever holds it
  release(lock, 3);
  expect(holder()).toBe(2);
  let t = performance.now();
  expect(acquire(lock, 3, 100)).toBe(2);
  expect(performance.now() - t).toBeGreaterThanOrEqual(90);
  expect(holder()).toBe(3);
  // the server's thread too, and it lets the threads wait again afterwards
  expect(acquire(lock, 1, 50)).toBe(3);
  expect([holder(), lock[1]]).toEqual([1, 0]);
  release(lock, 1);
  expect(lock[0]).toBe(0);
  // a holder that gave it back and took it anew holds it afresh: the wait starts over
  acquire(lock, 2, 100);
  const first = lock[0];
  release(lock, 2);
  acquire(lock, 2, 100);
  expect(lock[0]).not.toBe(first);
  t = performance.now();
  expect(acquire(lock, 3, 100)).toBe(2);
  expect(performance.now() - t).toBeGreaterThanOrEqual(90);
});

test('a thread that dies while its process runs fails that call without starting it again; the next call gets a thread anew', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-spawn-'));
  try {
    const log = join(dir, 'started');
    // a thread of its own, for which this process is the first
    await endThreads();
    const running = spawnOutput([process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(log)}, 'x'); await Bun.sleep(5000)`]);
    // handed to its thread within a few microtasks, then waited for without a turn of the event
    // loop: the thread ends before the server has read any message of it, as it may under load
    for (let i = 0; i < 10; i++) await null;
    const t0 = Date.now();
    while (!readFileSync(log, { flag: 'a+' }).length && Date.now() - t0 < 5000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    await endThreads();
    await expect(running).rejects.toThrow(/thread/);
    // started a second time, it would have written at once
    await Bun.sleep(500);
    expect(readFileSync(log, 'utf8')).toBe('x');
    // and the next one on a thread again, not on the server's
    const spawn = Bun.spawn;
    let here = 0;
    Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => (here++, spawn(...args))) as typeof Bun.spawn;
    try {
      expect((await spawnOutput([process.execPath, '--version'])).stdout.trim()).toBe(Bun.version);
    } finally {
      Bun.spawn = spawn;
    }
    expect(here).toBe(0);
  } finally {
    await removeDir(dir);
  }
}, 15_000);

test('programs started on Windows run without a window, unless the call asks for one', () => {
  expect(hidden([['git', 'status'], { cwd: '/repo' }])).toEqual([['git', 'status'], { cwd: '/repo', windowsHide: true }]);
  expect(hidden([['git', 'status']])).toEqual([['git', 'status'], { windowsHide: true }]);
  expect(hidden([{ cmd: ['git'], stdout: 'pipe' }])).toEqual([{ cmd: ['git'], stdout: 'pipe', windowsHide: true }]);
  // node's child_process says false itself where its caller gave nothing: Explorer, a terminal to log in
  expect(hidden([['explorer.exe'], { windowsHide: false }])).toEqual([['explorer.exe'], { windowsHide: false }]);

  const { spawn, spawnSync } = Bun;
  const seen: unknown[] = [];
  Bun.spawn = ((...args: unknown[]) => seen.push(args)) as unknown as typeof Bun.spawn;
  Bun.spawnSync = ((...args: unknown[]) => seen.push(args)) as unknown as typeof Bun.spawnSync;
  try {
    hideConsoleWindows('darwin');
    Bun.spawn(['git', 'status']);
    hideConsoleWindows('win32');
    Bun.spawn(['git', 'status'], { stdout: 'pipe' });
    Bun.spawnSync(['git', 'status']);
    expect(seen).toEqual([[['git', 'status']], [['git', 'status'], { stdout: 'pipe', windowsHide: true }], [['git', 'status'], { windowsHide: true }]]);
  } finally {
    Bun.spawn = spawn;
    Bun.spawnSync = spawnSync;
  }
});

test("autogroup changes go one after the other, and one the kernel refuses for coming too soon is tried again", async () => {
  // the kernel's rule for a process without privileges: a change at most every tenth of a second
  let last = -Infinity;
  const taken: string[] = [];
  const write = async (path: string, text: string) => {
    if (performance.now() - last < 100) throw Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' });
    last = performance.now();
    taken.push(`${path} ${text}`);
  };
  // another program changed a group just before
  last = performance.now();
  await Promise.all([11, 12, 13].map((pid) => lowerAutogroup(pid, 5, undefined, write)));
  expect(taken).toEqual(['/proc/11/autogroup 5', '/proc/12/autogroup 5', '/proc/13/autogroup 5']);
  // one that has ended is left alone: its number may be another process's by now
  await lowerAutogroup(14, 5, () => true, write);
  // one the kernel has no group of is given up after one try, and the next goes on
  let tries = 0;
  const gone = lowerAutogroup(15, 5, undefined, async () => {
    tries++;
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  await Promise.all([gone, lowerAutogroup(16, 5, undefined, write)]);
  expect(tries).toBe(1);
  expect(taken).toEqual(['/proc/11/autogroup 5', '/proc/12/autogroup 5', '/proc/13/autogroup 5', '/proc/16/autogroup 5']);
});

test.skipIf(process.platform !== 'linux' || !existsSync('/proc/self/autogroup'))('agents started together each get their autogroup lowered', async () => {
  // each in a session of its own, so an autogroup of its own, as an agent
  const started = Array.from({ length: 3 }, () => startHere(['sleep', '30'], { stdio: 'ignore', detached: OWN_GROUP }));
  try {
    await forTests.autogroups();
    const lowered = Math.max(AGENT_PRIORITY, getPriority());
    for (const p of started) expect(readFileSync(`/proc/${p.pid}/autogroup`, 'utf8').trim()).toMatch(new RegExp(` nice ${lowered}$`));
  } finally {
    for (const p of started) p.kill();
    await forTests.autogroups();
  }
}, 10_000);
