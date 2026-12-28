// A program run on this machine and waited for, with what it printed.

import { type ChildProcess, spawn, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { constants, getPriority, setPriority } from 'node:os';
import { PassThrough } from 'node:stream';
import { BACKGROUND_PRIORITY, backgroundArgv, NICE } from '../../plugin/lib/priority.ts';

export { BACKGROUND_PRIORITY, backgroundArgv };

/**
 * Whether a process Obeya starts and ends itself goes into a process group of its own (POSIX):
 * Ctrl-C in the terminal goes to the whole foreground group. It reached every agent in the middle
 * of its turn, and what each ran, while Obeya meant to wait for them to pause; a sidecar it reached
 * died with a traceback. Out of that group, Ctrl-C reaches Obeya alone, which ends them itself. Not
 * on Windows, where a detached process has no console and every console program it starts opens a
 * window.
 */
export const OWN_GROUP = process.platform !== 'win32';

/**
 * The scheduling priority the agents' processes run at (as `os.setPriority` takes it): below
 * normal, so that the owner's browser, and Obeya's server, which serves the page and the demo
 * videos, win when the machine is saturated with agents, their builds, tests and browsers. On
 * Windows the below-normal priority class, which the processes an agent starts inherit (only the
 * idle and below-normal classes are inherited); on macOS and Linux nice 5, inherited too.
 */
export const AGENT_PRIORITY = process.platform === 'win32' ? constants.priority.PRIORITY_BELOW_NORMAL : 5;

/**
 * `argv` as it starts at `AGENT_PRIORITY` from its first instruction on: through `nice` on macOS
 * and Linux. Lowered only once it runs, a shell had started its first commands already at normal
 * priority, and a program its threads (Linux gives each thread a nice value of its own, and lowers
 * only the one it is given). Never above Obeya's own: POSIX lets no one without privileges raise a
 * priority back. The process keeps its pid: `nice` becomes the program.
 */
export function belowNormalArgv(argv: string[]): string[] {
  const by = AGENT_PRIORITY - getPriority();
  return NICE && by > 0 ? [NICE, '-n', String(by), ...argv] : argv;
}

/**
 * Lowers the process `pid` just started (through `belowNormalArgv` or `backgroundArgv`) where its
 * start could not: on Windows, which takes no priority at the start through Node's `spawn`, right
 * as it was started, before it starts anything itself (a process takes milliseconds to start there),
 * so all it starts inherits it; on Linux also its autogroup's, where the kernel has them: a process
 * in a session of its own (`OWN_GROUP`) is scheduled against the owner's browser as its session's
 * autogroup, whose nice its own does not change. A process it cannot lower runs as it is; `ended`
 * says whether it has ended by now, so that a change still waiting for its turn does not reach
 * another process that took its number.
 */
export function belowNormal(pid: number | undefined, ended: () => boolean = () => false, target = AGENT_PRIORITY) {
  if (!pid) return;
  const priority = Math.max(target, getPriority());
  if (!NICE) {
    try {
      setPriority(pid, priority);
    } catch {
      // ended already, or not ours to change
    }
  }
  if (process.platform === 'linux') void lowerAutogroup(pid, priority, ended);
}

/**
 * How long to wait between two autogroup changes: the kernel takes one from a process without
 * privileges at most every tenth of a second, from any process to any group, and refuses the others.
 */
const AUTOGROUP_INTERVAL_MS = 120;

/** The autogroup changes asked for so far, one after the other. */
let autogroups: Promise<void> = Promise.resolve();

/** A pause between two autogroup changes, which keeps no process alive that is otherwise done. */
const pause = () => new Promise<void>((r) => setTimeout(r, AUTOGROUP_INTERVAL_MS).unref());

/**
 * Sets the nice of the autogroup the Linux process `pid` is in (see `belowNormal`). Changes go one
 * after the other, a tenth of a second and a little more apart, and one the kernel refuses for
 * coming too soon (`EAGAIN`: another program changed a group just before) is tried again: agents
 * started together, all of them as Obeya starts, would otherwise keep their groups at normal
 * priority but the first. It gives up where the process has ended (`ended`, or no such file), the
 * kernel has no autogroups (no such file either), or it may not change it. `write` stands for the
 * file's write in tests.
 */
export function lowerAutogroup(
  pid: number,
  nice: number,
  ended: () => boolean = () => false,
  write: (path: string, text: string) => Promise<void> = writeFile,
): Promise<void> {
  const done = autogroups.then(async () => {
    for (let tries = 0; tries < 50 && !ended(); tries++) {
      try {
        await write(`/proc/${pid}/autogroup`, String(nice));
        // the next change waits out the interval this one started
        return await pause();
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'EAGAIN') return;
      }
      await pause();
    }
  });
  autogroups = done;
  return done;
}

/**
 * How to start a program with `args`: npm's `codex.cmd` on Windows is no program to start but a
 * script for cmd, which takes the whole command line as one quoted string (`/s /c "…"`), passed on
 * verbatim (`spawnOptions`), so a path with spaces survives.
 */
export function startArgv(bin: string, args: string[]): string[] {
  if (!/\.(cmd|bat)$/i.test(bin)) return [bin, ...args];
  const quoted = [bin, ...args].map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a)).join(' ');
  return ['cmd.exe', '/d', '/s', '/c', `"${quoted}"`];
}

/** What `spawn` needs besides for an argv of `startArgv`: cmd's command line as given. */
export const spawnOptions = (argv: string[]) => (argv[0] === 'cmd.exe' ? { windowsVerbatimArguments: true } : {});

/** Ends a process and what it started: on Windows its whole tree, which a kill of cmd alone would leave running. */
export function endTree(p: ChildProcess) {
  try {
    if (process.platform === 'win32' && p.pid) spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else if (OWN_GROUP && p.pid) process.kill(-p.pid, 'SIGTERM');
    else p.kill();
  } catch {
    p.kill();
  }
}

/** Whether the process `pid` runs (one of another user's, which this process may not signal, runs too). */
export { alive } from '../../plugin/lib/process.ts';

/**
 * Makes every console program Obeya starts through `Bun.spawn` or `Bun.spawnSync` (git above all,
 * many times a second while it looks after clones) run without a window, where nothing says
 * otherwise. On Windows a process without a console, as Obeya is when started detached (a scratch
 * Obeya, a launcher without a terminal), gives each console program it starts a window of its own:
 * it flashed up and took the focus from whatever the owner was typing in. A default for all, not
 * an option at each call: one call forgotten brings the flashing back. Node's `child_process`
 * passes its own `windowsHide` (false unless given), so a program that is meant to show (Explorer,
 * a terminal for a login) still does.
 */
export function hideConsoleWindows(platform: string = process.platform) {
  if (platform !== 'win32') return;
  const { spawn, spawnSync } = Bun;
  Bun.spawn = ((...args: unknown[]) => (spawn as (...a: unknown[]) => unknown)(...hidden(args))) as typeof Bun.spawn;
  Bun.spawnSync = ((...args: unknown[]) => (spawnSync as (...a: unknown[]) => unknown)(...hidden(args))) as typeof Bun.spawnSync;
}

/** The arguments of `Bun.spawn(argv, options)` or `Bun.spawn({ cmd, … })`, without a window unless they ask for one. */
export function hidden(args: unknown[]): unknown[] {
  const [first, ...rest] = args;
  const hide = (o: unknown) => ({ ...(o as object), windowsHide: (o as { windowsHide?: boolean } | undefined)?.windowsHide ?? true });
  return Array.isArray(first) ? [first, hide(rest[0]), ...rest.slice(1)] : [hide(first), ...rest];
}

/**
 * On Windows, one process starts at a time, across the server's thread and the threads
 * `spawnOutput` starts processes on. Bun starts a process through libuv, which makes the child's
 * ends of its pipes inheritable until the process is created; a process another thread creates in
 * that moment inherits them too and holds them open as long as it runs. A quick git call next to a
 * fetch then reached the end of its output only once the fetch ended. What holds a start: the call
 * of `Bun.spawn` until it returns, the whole of a `Bun.spawnSync` (which starts and waits in one
 * call), node's `child_process` too, which starts through these. The price: the starts take turns,
 * so a slow one holds up the others, and while the server's thread runs a `Bun.spawnSync` (a git
 * call on a remote host, over ssh: seconds), the threads start nothing, for at most `HOLD_MS`. Not
 * on macOS and Linux, where the pipes are never inheritable.
 */
const STARTS = process.platform === 'win32' ? new Int32Array(new SharedArrayBuffer(12)) : null;
/**
 * Who holds `STARTS`, in its first number (0 when no one does): the holder (the server's thread,
 * or a thread by its number, below 256) in the low byte, above it a number new with each take (the
 * third number counts them), so a holder that gave it back and took it anew is not taken for one
 * that has held it all along. The second number is 1 while the server's thread waits for it.
 */
const SERVER = 1;
/**
 * How long one holder may keep `STARTS` before whoever waits for it takes it over. A start takes
 * seconds on a busy Windows machine, so a holder this long has hung in one (or ended without giving
 * it back) or runs a `Bun.spawnSync` of its own, whose process has long been created. Taking over
 * risks what this lock is for: a process started while a hung start still holds inheritable pipes
 * may inherit them. Waiting on would leave every start, and on the server's thread the whole
 * server, waiting for good.
 */
const HOLD_MS = 10_000;

/**
 * Takes `lock` for `owner`, waiting while another holds it, for at most `limit` ms per take;
 * answers whom it took it over from, 0 when it was free. The server's thread (owner 1) goes first:
 * while it waits, no thread starts waiting for the lock, so the server waits for the start
 * underway and at most one a thread had already headed for, not for a queue of them. Not fair
 * among the threads. Self-contained: threads are given its code.
 */
function acquire(lock: Int32Array, owner: number, limit: number): number {
  if (owner === 1) Atomics.store(lock, 1, 1);
  let seen = 0;
  let since = 0;
  let took = 0;
  for (;;) {
    if (owner !== 1) for (let first; (first = Atomics.load(lock, 1)) !== 0; ) Atomics.wait(lock, 1, first);
    // repeats only after eight million tries, never within one holder's `limit`
    const take = (((Atomics.add(lock, 2, 1) + 1) & 0x7fffff) << 8) | owner;
    const held = Atomics.compareExchange(lock, 0, 0, take);
    if (held === 0) break;
    // the monotonic clock: one the system's time setting moves would end the wait too early or late
    if (held !== seen) [seen, since] = [held, performance.now()];
    const left = since + limit - performance.now();
    if (left > 0) Atomics.wait(lock, 0, held, left);
    else if (Atomics.compareExchange(lock, 0, held, take) === held) {
      took = held & 0xff;
      break;
    }
  }
  if (owner === 1) {
    Atomics.store(lock, 1, 0);
    Atomics.notify(lock, 1);
  }
  return took;
}
/** Gives `lock` back if `owner` still holds it, and wakes whoever waits for it. */
function release(lock: Int32Array, owner: number) {
  // only `owner` takes it as `owner`, and it is here or has ended: no take comes between
  const held = Atomics.load(lock, 0);
  if ((held & 0xff) === owner) Atomics.compareExchange(lock, 0, held, 0);
  Atomics.notify(lock, 0);
}
/** What a waiter says on taking `STARTS` over from `from`: not from the server's thread, whose `Bun.spawnSync` may run that long. */
function tookOver(from: number, limit: number) {
  if (from > 1) console.error(`Obeya: a process start took over the lock on starting processes from a thread that held it ${limit / 1000} s`);
}
export const forTests = {
  acquire,
  /** Settles once the autogroup changes asked for so far are done. */
  autogroups: () => autogroups,
  release,
  /** How many processes the threads have been given and not answered yet. */
  waiting: () => threads.reduce((n, t) => n + t.waiting.size, 0),
};

/** Makes `Bun.spawn` and `Bun.spawnSync` on the server's thread start one process at a time with the threads (see `STARTS`). */
export function oneStartAtATime() {
  if (!STARTS || oneAtATime) return;
  oneAtATime = true;
  const { spawn, spawnSync } = Bun;
  const lock = STARTS;
  // by these names the stall log leaves them out of where the server waited
  Bun.spawn = function oneAtATimeSpawn(...args: unknown[]) {
    tookOver(acquire(lock, SERVER, HOLD_MS), HOLD_MS);
    try {
      return (spawn as (...a: unknown[]) => unknown)(...args);
    } finally {
      release(lock, SERVER);
    }
  } as typeof Bun.spawn;
  Bun.spawnSync = function oneAtATimeSpawnSync(...args: unknown[]) {
    tookOver(acquire(lock, SERVER, HOLD_MS), HOLD_MS);
    try {
      return (spawnSync as (...a: unknown[]) => unknown)(...args);
    } finally {
      release(lock, SERVER);
    }
  } as typeof Bun.spawnSync;
}
let oneAtATime = false;
/** The functions `oneStartAtATime` puts in front of Bun's, by name. */
export const ONE_AT_A_TIME = ['oneAtATimeSpawn', 'oneAtATimeSpawnSync'];

type Options = Omit<Bun.SpawnOptions.SpawnOptions<Bun.SpawnOptions.Writable, 'pipe', 'pipe'>, 'stdout' | 'stderr'> & {
  /**
   * Whether its `timeout` ends what it started too, not only the process itself: a shell's
   * commands, a sandbox's (bubblewrap ends the shell it starts, not what that shell starts),
   * `cmd.exe`'s program. Each of them holds the output open, so the call waited for the last of
   * them however soon the timeout ended the process. POSIX: the process leads a process group of
   * its own, which the timeout signals whole; Windows: `taskkill` ends its process tree. The
   * timeout also bounds the wait for the output where the process ended by itself and left one
   * running that holds it.
   */
  tree?: boolean;
};
type Output = { code: number; stdout: string; stderr: string; signal: string | number | null };

/**
 * Where `spawnOutput` starts its processes: on threads of their own, not the server's. Starting a
 * process holds the thread that starts it until the system has created the process, through the
 * async `Bun.spawn` too: on Windows tens of milliseconds on an idle machine, under load (antivirus,
 * many git calls at once) seconds each. A burst of them (a git call in each clone, several
 * landings, the upstream's fetch) held the server up for 10–20 s, in which it answered no page and
 * a WebSocket timed out opening; starting only a few per turn of the event loop shortened none of
 * those stretches. On a thread of its own a slow start holds up only the starts queued behind it
 * there; two threads, so one slow start does not hold up all. Not so on Windows, where the starts
 * take turns (`STARTS`): there a slow one holds up all the threads' starts, the server's thread no
 * longer. The thread's code is a string, not a file: the compiled binary has no file to start it
 * from.
 */
const THREADS = 2;
const THREAD_CODE = `
const acquire = ${acquire};
const release = ${release};
const tookOver = ${tookOver};
const collect = ${collect};
let ran = null, starts = null, owner = 0, limit = 0;
self.onmessage = async ({ data: { id, argv, o, init } }) => {
  // first, before any process: where it says that it runs, the lock on starting them (Windows),
  // and who this thread is. A thread the server has given up already starts nothing
  if (init) {
    ({ ran, starts, owner, limit } = init);
    return void Atomics.compareExchange(ran, 0, 0, 1);
  }
  if (Atomics.load(ran, 0) !== 1) return;
  const spawn = (argv, o) => {
    if (starts) tookOver(acquire(starts, owner, limit), limit);
    try {
      return Bun.spawn(argv, o);
    } catch (e) {
      // the start itself failed: nothing ran
      e.starting = true;
      throw e;
    } finally {
      if (starts) release(starts, owner);
    }
  };
  try {
    postMessage({ id, out: await collect(argv, o, spawn) });
  } catch (e) {
    postMessage({ id, error: { message: String(e?.message ?? e), code: e?.code, errno: e?.errno, syscall: e?.syscall, path: e?.path, starting: e?.starting === true } });
  }
};`;

/** The options a thread can be given (what crosses to it is copied): the others start the process on the server's thread. */
const THREADED = new Set(['cwd', 'env', 'stdin', 'timeout', 'killSignal', 'windowsHide', 'windowsVerbatimArguments', 'argv0', 'detached', 'maxBuffer', 'tree']);

/** A worker as Bun has it: one that may let the server end (`unref`) while it waits for nothing. */
type RefWorker = Worker & { ref(): void; unref(): void };

interface Thread {
  worker: RefWorker;
  waiting: Map<number, { argv: string[]; o: Options; done: (out: Output) => void; failed: (e: Error) => void }>;
  /**
   * 1 once its code has run, before it starts any process; 2 once the server has given it up
   * before then, which it starts nothing for. Shared memory, not a message: a thread ended before
   * the server had read its message that it ran would have its process started a second time.
   */
  ran: Int32Array;
  /** Set once it failed or ended: it takes no more processes. */
  lost: boolean;
  /** Its number, as it holds `STARTS`. */
  owner: number;
}
const threads: Thread[] = [];
let lastId = 0;
let lastOwner = SERVER;
/** Set once a thread could not be started: the processes start on the server's thread then. */
let noThreads = false;

/**
 * Runs `fn` in a turn of the event loop of its own, from a timer. A promise settled straight from
 * a thread's message stays pending for `expect(…).rejects` and `.resolves` of `bun test` (Bun
 * 1.4.4), which wait for it in an event loop of their own, until the test times out. From
 * `setImmediate` it settled on macOS and Linux, but on Windows that loop ran the immediate only
 * once something else woke it, and under load a review test waited past its 25 s for git calls of
 * a few seconds. A timer wakes that loop on every platform.
 */
const settle = (fn: () => void) => setTimeout(fn, 0);

/** The thread with the fewest processes waiting, a new one while there are fewer than `THREADS`. */
function thread(): Thread | null {
  const idle = threads.find((t) => !t.waiting.size);
  if (idle || threads.length >= THREADS) return idle ?? threads.reduce((a, b) => (b.waiting.size < a.waiting.size ? b : a));
  // a number of its own in `STARTS`' low byte, never given twice: a thread lost hundreds of times
  // over leaves the processes to the server's thread
  if (noThreads || lastOwner >= 0xff) return null;
  let worker: RefWorker;
  try {
    worker = new Worker(URL.createObjectURL(new Blob([THREAD_CODE], { type: 'text/javascript' }))) as RefWorker;
  } catch (e) {
    noThreads = true;
    console.error(`Obeya: processes start on the server's thread, a thread of their own failed to start: ${(e as Error).message}`);
    return null;
  }
  // it keeps the server running only while a process it started is waited for
  worker.unref();
  const t: Thread = { worker, waiting: new Map(), ran: new Int32Array(new SharedArrayBuffer(4)), lost: false, owner: ++lastOwner };
  worker.postMessage({ init: { ran: t.ran, starts: STARTS, owner: t.owner, limit: HOLD_MS } });
  worker.onmessage = ({ data }: MessageEvent<{ id: number; out?: Output; error?: { message?: string; starting?: boolean } & Record<string, unknown> }>) => {
    const w = t.waiting.get(data.id);
    if (!w) return;
    t.waiting.delete(data.id);
    if (!t.waiting.size) worker.unref();
    settle(() => {
      if (data.out) return w.done(data.out);
      const { starting, ...error } = data.error ?? {};
      const e = Object.assign(new Error(error.message), error);
      const refused = starting ? refusedStart(w.argv, e) : null;
      return refused ? w.done(refused) : w.failed(e);
    });
  };
  worker.onerror = (e) => lose(t, e.message);
  worker.addEventListener('close', () => {
    // ended in the middle of a start, it never gave `STARTS` back; given back only once it has
    // ended, so no start begins while its own may still be underway
    if (STARTS) release(STARTS, t.owner);
    // ended without an error (terminated): what it was given would wait forever
    lose(t, 'it ended');
  });
  threads.push(t);
  return t;
}

/** Takes a thread that failed or ended out of use, and settles what it was given. */
function lose(t: Thread, why: string) {
  if (t.lost) return;
  t.lost = true;
  threads.splice(threads.indexOf(t), 1);
  t.worker.terminate();
  // one whose code has not run yet never will start a process
  const ran = Atomics.compareExchange(t.ran, 0, 0, 2) === 1;
  if (!ran) {
    noThreads = true;
    console.error(`Obeya: processes start on the server's thread, a thread of their own failed to start: ${why}`);
  }
  const given = [...t.waiting.values()];
  t.waiting.clear();
  settle(() => {
    for (const w of given) {
      // one whose code never ran started nothing: what it was given starts here instead. One that
      // ran may have started it: it is not started twice (a push, a landing), it failed
      if (ran) w.failed(new Error(`the thread that started ${w.argv[0]} failed: ${why}`));
      else run(w.argv, w.o).then(w.done, w.failed);
    }
  });
}

/** Ends the threads `spawnOutput` starts its processes on, as a thread ends that dies without an error; settles once they have: for tests. */
export function endThreads(): Promise<void> {
  return Promise.all(
    threads.map((t) => {
      const ended = new Promise((go) => t.worker.addEventListener('close', go));
      t.worker.terminate();
      return ended;
    }),
  ).then(() => new Promise((go) => setImmediate(go)));
}

/**
 * What is told of each process `spawnOutput` is about to start, on the server's thread, with what
 * it will answer: for tests, which see no `Bun.spawn` of it and cannot tell when a thread starts it.
 */
const starting = new Set<(argv: string[], out: Promise<Output>) => void>();
export function onStart(fn: (argv: string[], out: Promise<Output>) => void): () => void {
  starting.add(fn);
  return () => starting.delete(fn);
}

/** How a command that failed reads: what it said, else its exit code. */
export const failureText = (r: { code: number; stdout: string; stderr: string }): string => r.stderr.trim() || r.stdout.trim() || `exit code ${r.code}`;

/** The exit code of a call whose process the system could not start: one no program exits with. */
export const NOT_STARTED = -1;

/** What a refused start says when the program or the folder to run it in is not there: it stays an error, which callers take for "not installed". */
const NOT_THERE = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']);

/**
 * Whether `e`, thrown by a process start, is the system refusing it for its own state (memory,
 * handles or processes running out on a saturated machine: `EUNKNOWN`, `ENOMEM`, `EAGAIN` from
 * `uv_spawn`): a system error's code (`E…`), not one of `NOT_THERE`, and not a programming error's
 * (`ERR_…`, an option out of range), which stays an error.
 */
const refused = (e: unknown): e is Error & { code: string } => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^E[A-Z0-9]+$/.test(code) && !NOT_THERE.has(code);
};

/**
 * A start the system refused (`refused`) as a call that failed, with `NOT_STARTED` and what the
 * system said on stderr; null for any other error. The runner's callers wait for an exit code, and
 * an error from a call nothing waited on for one ended the whole server.
 */
function refusedStart(argv: string[], e: unknown): Output | null {
  return refused(e) ? { code: NOT_STARTED, stdout: '', stderr: `${argv[0]} could not be started: ${e.message}`, signal: null } : null;
}

/**
 * `spawn` of node:child_process as Node has it: a start the system refuses comes as the process's
 * `error` event (then `close`, with the error's number), in a turn of its own, as for a program
 * that is not there. Bun throws it from `spawn` instead, for every error but `ENOENT`: callers that
 * listen for `error` (the agent SDK, `RpcConnection`) never heard of it, and the throw from a start
 * nothing waited on ended the whole server. Programming errors (`ERR_…`) still throw.
 */
export function startProcess(command: string, args: string[], o: SpawnOptions): ChildProcess {
  try {
    return spawn(command, args, o);
  } catch (e) {
    if (!refused(e) && !NOT_THERE.has((e as { code?: string } | null)?.code ?? '')) throw e;
    // named as Node names a failed start, by which the agent SDK tells it from a process that failed later
    const error = e as Error & { syscall?: string };
    if (!error.syscall?.startsWith('spawn')) error.syscall = `spawn ${command}`;
    return unstarted(error);
  }
}

/** A process that never started, as `ChildProcess` has one: empty pipes, no pid, its `error` and `close` events to come. */
function unstarted(e: Error): ChildProcess {
  const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
  const p = Object.assign(new EventEmitter(), {
    pid: undefined,
    exitCode: null,
    signalCode: null,
    killed: false,
    connected: false,
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr],
    kill: () => false,
    ref: () => {},
    unref: () => {},
    disconnect: () => {},
  });
  process.nextTick(() => {
    p.emit('error', e);
    stdout.end();
    stderr.end();
    p.emit('close', (e as { errno?: number }).errno ?? NOT_STARTED, null);
  });
  return p as unknown as ChildProcess;
}

/**
 * Runs `argv` and waits for it: its exit code, its output, and the signal that stopped it (a
 * timeout), if one did. A start the system refused for its own state reads as a failed call
 * (`refusedStart`); it throws where the program or the folder to run it in is not there, for an
 * option it cannot take, or where its thread was lost while it ran.
 */
export function spawnOutput(argv: string[], o: Options = {}): Promise<Output> {
  // started only after this: the ones told may change what it finds
  const out = start(argv, o);
  for (const fn of starting) fn(argv, out);
  return out;
}

/**
 * Starts `argv` on a thread, or on the server's thread where it cannot go to one. A handover that
 * fails (`postMessage` throws, as it does for a value it cannot copy: a function among the
 * environment's values) starts the process on the server's thread instead, once: the thread was
 * given nothing, so nothing is noted as waiting on it and it keeps the server running no longer.
 * Failing the call instead would read as a program not installed to callers that take a failure
 * for "not there" (`runCodex`).
 */
async function start(argv: string[], o: Options): Promise<Output> {
  const given = await threadOptions(o);
  const t = given && thread();
  if (!t) return run(argv, o);
  const id = ++lastId;
  // its answer comes in a turn of the event loop of its own: noted as waiting below in time
  try {
    t.worker.postMessage({ id, argv, o: given });
  } catch (e) {
    if (!handoverFailed) console.error(`Obeya: a process could not go to a thread of its own and starts on the server's thread: ${(e as Error).message}`);
    handoverFailed = true;
    return run(argv, o);
  }
  return new Promise<Output>((done, failed) => {
    if (!t.waiting.size) t.worker.ref();
    t.waiting.set(id, { argv, o, done, failed });
  });
}
/** Set once a handover failed: said once, not at each process. */
let handoverFailed = false;

/**
 * `o` as a thread is given it: the server's environment where it names none, stdin's bytes; null
 * where an option cannot cross. The environment is copied, also where it is given: `process.env`
 * itself cannot be copied to a thread on Windows (Bun), and an environment behind a `Proxy` can
 * nowhere; their copies can.
 */
async function threadOptions(o: Options): Promise<Record<string, unknown> | null> {
  if (Object.keys(o).some((k) => !THREADED.has(k))) return null;
  let stdin: unknown = o.stdin;
  if (stdin instanceof Blob) stdin = new Uint8Array(await stdin.arrayBuffer());
  else if (!(stdin == null || typeof stdin === 'string' || ArrayBuffer.isView(stdin))) return null;
  // windowsHide as hideConsoleWindows does on the server's thread; the thread's environment may be older
  return { ...o, stdin, env: { ...(o.env ?? process.env) }, windowsHide: o.windowsHide ?? true };
}

async function run(argv: string[], o: Options): Promise<Output> {
  const spawn: Spawn = (argv, o) => {
    try {
      return Bun.spawn<Bun.SpawnOptions.Writable, 'pipe', 'pipe'>(argv, o as Bun.SpawnOptions.SpawnOptions<Bun.SpawnOptions.Writable, 'pipe', 'pipe'>);
    } catch (e) {
      // the start itself failed: nothing ran
      (e as { starting?: boolean }).starting = true;
      throw e;
    }
  };
  try {
    return await collect(argv, o, spawn);
  } catch (e) {
    const refused = (e as { starting?: boolean }).starting ? refusedStart(argv, e) : null;
    if (refused) return refused;
    throw e;
  }
}

type Spawn = (argv: string[], o: object) => Bun.Subprocess<Bun.SpawnOptions.Writable, 'pipe', 'pipe'>;

/**
 * Starts `argv` through `spawn` (`Bun.spawn`, or a thread's, which takes its turn at starting)
 * and waits for its exit and output; with `tree`, its timeout ends what it started too. Self-contained:
 * threads are given its code.
 */
async function collect(argv: string[], o: Options, spawn: Spawn): Promise<Output> {
  const { tree, timeout, killSignal, ...rest } = o;
  const windows = process.platform === 'win32';
  if (!tree || !timeout) {
    const p = spawn(argv, { ...o, tree: undefined, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr, signal: p.signalCode };
  }
  const p = spawn(argv, { ...rest, detached: windows ? rest.detached : true, stdout: 'pipe', stderr: 'pipe' });
  let stopped: string | number | null = null;
  const end = setTimeout(() => {
    stopped = killSignal ?? 'SIGTERM';
    try {
      if (windows) spawn(['taskkill', '/pid', String(p.pid), '/T', '/F'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true });
      else process.kill(-p.pid, stopped);
    } catch {
      // ended meanwhile
    }
  }, timeout);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr, signal: p.signalCode ?? stopped };
  } finally {
    clearTimeout(end);
  }
}
