// The scratch Obeyas' processes against stand-ins for their servers: which ones a staging, --list,
// --stop and --sweep take for running, and for this checkout's. scripts/scratch-obeya.test.ts runs
// the script with real servers.

import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startOf } from '../../src/server/process-start';
import { gitRepo, leftBehind, PATIENCE, type Program, program, removeDir, until, withListing } from '../../src/server/testing';
import { git, machineScratchBase, ROOT, scratchBase, scratchDir } from '../common';
import { foreignOwnerMessage, letGo, listRunning, reserve, stagedBefore, stop, sweep } from './process';
import { chooseCode, stagedFrom } from './stage';

const script = join(ROOT, 'scripts/scratch-obeya.ts');
const me = realpathSync(ROOT);
const before = { base: process.env.OBEYA_SCRATCH_BASE, grace: process.env.OBEYA_STOP_GRACE_MS };
let base: string;
/** The programs a test started. */
let started: Program[] = [];

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'obeya-scratches-')));
  process.env.OBEYA_SCRATCH_BASE = base;
  process.env.OBEYA_STOP_GRACE_MS = '50';
});
afterEach(async () => {
  for (const p of started) p.end();
  started = [];
  await removeDir(base);
});
afterAll(() => {
  for (const [k, v] of [['OBEYA_SCRATCH_BASE', before.base], ['OBEYA_STOP_GRACE_MS', before.grace]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
});

/** A program that runs on as a server does; `code` is what it runs. */
async function running(code?: string) {
  const p = await leftBehind(tmpdir(), { code });
  started.push(p);
  return p;
}

/** The scratch dir on `port` as a staging of `checkout` leaves it, its server the process `pid`. */
function scratch(port: number, pid: number, o: { checkout?: string; stage?: string; code?: string } = {}) {
  const dir = scratchDir(port);
  mkdirSync(dir, { recursive: true });
  const from = { stage: o.stage ?? '/stages/shop.json', ...(o.code ? { code: o.code } : {}) };
  writeFileSync(join(dir, 'server.pid'), String(pid));
  writeFileSync(join(dir, 'staged.json'), JSON.stringify({ url: `http://127.0.0.1:${port}/login`, port, dir, pid, checkout: o.checkout ?? me, from, endsItself: true, cards: {} }));
  return { dir, from };
}

/** The script in this checkout, in a process of its own. */
async function run(...args: string[]) {
  const p = Bun.spawn([process.execPath, script, ...args], { stdout: 'pipe', stderr: 'pipe', env: process.env });
  const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out: out.trim(), err: err.trim(), exit };
}

test('scratch dirs and port claims go under /tmp on macOS and Linux, and under LOCALAPPDATA\\Temp on Windows even when TEMP is overridden', () => {
  const local = { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' };
  expect(machineScratchBase('darwin', '/var/folders/xy/T', local)).toBe('/tmp');
  expect(machineScratchBase('linux', '/tmp/obeya-test-1', local)).toBe('/tmp');
  expect(machineScratchBase('win32', 'C:\\Users\\dev\\AppData\\Local\\Temp\\obeya-test-1', local)).toBe('C:\\Users\\dev\\AppData\\Local\\Temp');
  expect(machineScratchBase('win32', 'C:\\Windows\\Temp', {})).toBe('C:\\Windows\\Temp');
  // unless a test gives them a folder of their own
  expect(scratchBase()).toBe(base);
  delete process.env.OBEYA_SCRATCH_BASE;
  expect(scratchBase()).toBe(machineScratchBase());
});

test('lists the scratch Obeyas that run, this checkout\'s marked, and skips dirs left behind', async () => {
  const [a, b] = await Promise.all([running(), running()]);
  const elsewhere = join(base, 'elsewhere');
  mkdirSync(elsewhere);
  const mine = scratch(4481, a!.pid);
  const theirs = scratch(4482, b!.pid, { checkout: elsewhere, stage: '/stages/other.json', code: 'abc1234' });
  // a server that is gone, and a staged.json cut off
  scratch(4483, 99_999_999);
  mkdirSync(scratchDir(4484));
  writeFileSync(join(scratchDir(4484), 'server.pid'), String(a!.pid));
  writeFileSync(join(scratchDir(4484), 'staged.json'), '{not json');
  const listed = { port: 4481, pid: a!.pid, stage: '/stages/shop.json', checkout: me, mine: true, from: mine.from, url: 'http://127.0.0.1:4481/login' };
  expect(listRunning()).toEqual([
    listed,
    { port: 4482, pid: b!.pid, stage: '/stages/other.json', checkout: elsewhere, mine: false, from: theirs.from, url: 'http://127.0.0.1:4482/login' },
  ]);
  expect(listRunning({ mine: true })).toEqual([listed]);
  expect(listRunning({ dir: theirs.dir }).map((s) => s.port)).toEqual([4482]);
}, 10_000 * PATIENCE);

test('a staging replaces what this checkout staged from the same file and code, never another checkout\'s', () => {
  const elsewhere = join(base, 'elsewhere');
  mkdirSync(elsewhere);
  const theirs = scratch(4481, 1, { checkout: elsewhere });
  expect(stagedBefore(theirs.from)).toBeUndefined();
  const mine = scratch(4482, 1);
  const older = scratch(4483, 1, { code: 'abc1234' });
  expect(stagedBefore(mine.from)).toBe(mine.dir);
  expect(stagedBefore(older.from)).toBe(older.dir);
  expect(stagedBefore({ stage: '/stages/another.json' })).toBeUndefined();
});

test('a staging that let go of a port leaves the claim another made since', async () => {
  // a number no staging picks: claims are the machine's
  const port = 1_000_000 + process.pid;
  const claim = join(machineScratchBase(), `obeya-scratch-${port}.claim`);
  const p = Bun.spawn([process.execPath, '-e', `
    const { letGo, reserve } = await import(${JSON.stringify(join(import.meta.dir, 'process.ts'))});
    if (await reserve(${port})) letGo(${port});
    console.log('let go');
    for await (const _ of process.stdin);
  `], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
  await p.stdout.getReader().read();
  expect(existsSync(claim)).toBe(false);
  try {
    expect(await reserve(port)).toBe(true);
    p.stdin.end();
    expect(await p.exited).toBe(0);
    expect(readFileSync(claim, 'utf8')).toBe(String(process.pid));
  } finally {
    letGo(port);
  }
  expect(existsSync(claim)).toBe(false);
}, 10_000 * PATIENCE);

test('two processes with different TEMP directories share the same port claims', async () => {
  const port = 1_100_000 + process.pid;
  const claim = join(machineScratchBase(), `obeya-scratch-${port}.claim`);
  const otherTemp = join(base, 'other-temp');
  mkdirSync(otherTemp);
  const p = Bun.spawn([process.execPath, '-e', `
    const { reserve } = await import(${JSON.stringify(join(import.meta.dir, 'process.ts'))});
    console.log(await reserve(${port}) ? 'claimed' : 'busy');
    for await (const _ of process.stdin);
  `], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', env: { ...process.env, TEMP: otherTemp, TMP: otherTemp, TMPDIR: otherTemp } });
  try {
    const chunk = await p.stdout.getReader().read();
    expect(new TextDecoder().decode(chunk.value).trim()).toBe('claimed');
    expect(readFileSync(claim, 'utf8')).toBe(String(p.pid));
    expect(await reserve(port)).toBe(false);
  } finally {
    p.stdin.end();
    await p.exited;
  }
  expect(existsSync(claim)).toBe(false);
}, 15_000 * PATIENCE);

// a junction, as a worktree may be reached on Windows
test('a checkout reached by another path is the same one', () => {
  const link = join(base, 'link');
  symlinkSync(ROOT, link, 'junction');
  const { dir } = scratch(4481, 1, { checkout: link });
  expect(foreignOwnerMessage(dir, 4481, 'stopped')).toBeUndefined();
});

test('--stop and --restart leave the scratch Obeya of another checkout alone, unless --force', async () => {
  const server = await running();
  const elsewhere = join(base, 'elsewhere');
  mkdirSync(elsewhere);
  scratch(4481, server.pid, { checkout: elsewhere });
  for (const [command, action] of [['--stop', 'stopped'], ['--restart', 'restarted']] as const) {
    expect(await run(command, '4481')).toEqual({ exit: 1, out: '', err: `scratch-obeya: port 4481 is the scratch Obeya of ${elsewhere} (stage /stages/shop.json); not ${action} (pass --force to override)` });
    expect(server.runs()).toBe(true);
  }
  expect(await run('--stop', '4481', '--force')).toEqual({ exit: 0, out: '', err: '' });
  expect(server.runs()).toBe(false);
}, 10_000 * PATIENCE);

test('--stop leaves another process alone that has the number of the server by now', async () => {
  const other = await running();
  const { dir } = scratch(4481, other.pid);
  // a server.pid from before a reboot
  const hourAgo = new Date(Date.now() - 3600_000);
  utimesSync(join(dir, 'server.pid'), hourAgo, hourAgo);
  expect(stop(dir)).toBe(true);
  expect(other.runs()).toBe(true);
  expect(listRunning()).toEqual([]);
});

test('--restart starts the new server only once the old one has ended, not when it lets go of the port', async () => {
  const placeholder = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
  const port = placeholder.port!;
  await placeholder.stop(true);
  const [up, ended, found] = ['up', 'ended', 'found'].map((n) => join(base, n)) as [string, string, string];
  // told to stop, it no longer listens, and ends a while later
  const { pid } = await running(`
    const server = Bun.serve({ port: ${port}, hostname: '127.0.0.1', fetch(req) {
      if (!req.url.endsWith('/api/stop')) return new Response();
      setTimeout(() => server.stop(true), 50);
      setTimeout(() => { require('fs').writeFileSync(${JSON.stringify(ended)}, ''); process.exit(0); }, 1500);
      return new Response();
    } });
    require('fs').writeFileSync(${JSON.stringify(up)}, '');
  `);
  await until(() => existsSync(up), 10_000 * PATIENCE);
  const { dir } = scratch(port, pid);
  mkdirSync(join(dir, 'home'));
  const next = `
    require('fs').writeFileSync(${JSON.stringify(found)}, require('fs').existsSync(${JSON.stringify(ended)}) ? 'ended' : 'still running');
    Bun.serve({ port: ${port}, hostname: '127.0.0.1', fetch: () => new Response() });
  `;
  writeFileSync(join(dir, 'launch.json'), JSON.stringify({ command: [process.execPath, '-e', next], cwd: base, canvases: [], args: [], env: {} }));
  const restarted = await run('--restart', String(port));
  expect(restarted).toMatchObject({ exit: 0, err: expect.stringMatching(/^(?:|scratch-obeya: the server takes long to start; waiting up to 5 min)$/) });
  started.push(program(JSON.parse(restarted.out).pid));
  expect(readFileSync(found, 'utf8')).toBe('ended');
}, 30_000 * PATIENCE);

// Windows ends the process tree at once (taskkill)
test.skipIf(process.platform === 'win32')('a server that waits for its workers is told twice to stop', async () => {
  const log = join(base, 'told');
  const up = join(base, 'up');
  const server = await running(`
    const fs = require('fs');
    let told = 0;
    process.on('SIGTERM', () => { fs.appendFileSync(${JSON.stringify(log)}, 'x'); if (++told === 2) process.exit(0); });
    setInterval(() => {}, 1000);
    fs.writeFileSync(${JSON.stringify(up)}, '');
  `);
  await until(() => existsSync(up));
  const { dir } = scratch(4481, server.pid);
  // as without a grace of the tests' own
  delete process.env.OBEYA_STOP_GRACE_MS;
  // the stop's clock: it moves on only once the server has done what it was told so far, however
  // long the machine takes for that
  const real = { now: performance.now.bind(performance), sleep: Bun.sleepSync };
  const deadline = real.now() + 3000 * PATIENCE;
  let clock = 0;
  const signals: [NodeJS.Signals, number][] = [];
  const answered = () => (signals.length < 2 ? existsSync(log) : !server.runs());
  const kill = process.kill.bind(process);
  const spies = [
    spyOn(process, 'kill').mockImplementation((to, signal) => {
      if (to === -server.pid) signals.push([signal as NodeJS.Signals, clock]);
      return kill(to, signal);
    }),
    spyOn(performance, 'now').mockImplementation(() => clock),
    spyOn(Bun, 'sleepSync').mockImplementation((ms) => {
      while (!answered() && real.now() < deadline) real.sleep(2);
      clock += Number(ms);
    }),
  ];
  try {
    expect(stop(dir)).toBe(true);
  } finally {
    for (const s of spies) s.mockRestore();
  }
  expect(server.runs()).toBe(false);
  expect(signals.slice(0, 2)).toEqual([['SIGTERM', 0], ['SIGTERM', 1500]]);
  // what is left of its group is killed once it is gone, not at the 4 s
  expect(signals.slice(2)).toEqual([['SIGKILL', expect.any(Number)]]);
  expect(signals[2]![1]).toBeLessThan(4000);
  expect(readFileSync(log, 'utf8')).toBe('xx');
});

test.skipIf(process.platform === 'win32')('--sweep stops a scratch Obeya of older code once the folder it ran from is gone, and leaves a young one whose folder is there', async () => {
  // servers as such code runs them: `bun src/server/main.ts` on a scratch dir, without OBEYA_SCRATCH
  const server = async (name: string, port: number) => {
    const from = join(base, name);
    mkdirSync(join(from, 'src/server'), { recursive: true });
    writeFileSync(join(from, 'src/server/main.ts'), 'setInterval(() => {}, 1000); console.log("up");');
    const p = spawn(process.execPath, ['src/server/main.ts', '--config', join(scratchDir(port), 'canvases.json')], { cwd: from, stdio: ['ignore', 'pipe', 'ignore'] });
    started.push(program(p.pid!));
    await once(p.stdout!, 'data');
    return { from, p, ran: started.at(-1)! };
  };
  const [gone, kept] = await Promise.all([server('gone-workspace', 4481), server('kept-workspace', 4482)]);
  const ended = once(gone.p, 'exit');
  rmSync(gone.from, { recursive: true, force: true });
  expect(await run('--sweep')).toEqual({ exit: 0, out: '', err: '' });
  await ended;
  expect(kept.ran.runs()).toBe(true);
  expect(readFileSync(join(base, 'obeya-scratch-sweep.log'), 'utf8')).toMatch(new RegExp(`^\\S+ stopped the scratch Obeya of ${scratchDir(4481)} \\(process ${gone.p.pid}\\): .*, which it ran from, is gone\n$`));
}, 30_000 * PATIENCE);

// on Windows the folder a server runs from cannot go: the listing says it has
test.skipIf(process.platform !== 'win32')('on Windows a sweep ends a server with what it started, and no program that got one of their numbers since the listing', async () => {
  const childPid = join(base, 'child');
  const server = await running(`
    const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    require('fs').writeFileSync(${JSON.stringify(childPid)}, String(c.pid));
  `);
  await until(() => existsSync(childPid) && readFileSync(childPid, 'utf8'), 10_000 * PATIENCE);
  const child = program(Number(readFileSync(childPid, 'utf8')));
  started.push(child);
  // one has the number of another server by now, one that of another child
  const [asServer, asChild] = await Promise.all([running(), running()]);
  const serves = (port: number) => ({ cmd: `bun src/server/main.ts --config ${join(scratchDir(port), 'canvases.json')}`, cwd: join(base, 'gone') });
  const serverStart = startOf(server.pid)!;
  await withListing((p) => {
    if (p.pid === server.pid) return serves(4481);
    if (p.pid === asServer.pid) return { ...serves(4482), started: serverStart };
    return p.pid === asChild.pid ? { ppid: server.pid, started: serverStart } : {};
  }, sweep);
  await until(() => !child.runs(), 5000);
  expect([server, asServer, asChild].map((p) => p.runs())).toEqual([false, true, true]);
}, 30_000 * PATIENCE);

test('--code runs the files of that commit, with the libraries of the checkout', () => {
  const checkout = gitRepo(join(base, 'checkout'), { 'src/server/main.ts': 'first\n' });
  mkdirSync(join(checkout, 'node_modules/lib'), { recursive: true });
  writeFileSync(join(checkout, 'src/server/main.ts'), 'second\n');
  git(checkout, 'commit', '-qam', 'second');
  writeFileSync(join(checkout, 'src/server/main.ts'), 'not committed\n');
  const stage = join(base, 'stage.json');
  writeFileSync(stage, '{}');
  for (const [code, text] of [['HEAD', 'second\n'], ['HEAD~1', 'first\n']] as const) {
    const dir = join(base, code);
    mkdirSync(dir);
    const chosen = chooseCode({ file: stage, code }, dir, checkout);
    expect(chosen).toMatchObject({ code: join(dir, 'code'), fromCommit: true, idle: true });
    expect(readFileSync(join(chosen.code, 'src/server/main.ts'), 'utf8')).toBe(text);
    expect(existsSync(join(chosen.code, 'node_modules/lib'))).toBe(true);
    // staged from that commit: another one's scratch Obeya runs on beside it
    expect(stagedFrom({ file: stage, code })).toEqual({ stage, code });
  }
  expect(chooseCode({ file: stage }, base, checkout)).toMatchObject({ code: checkout, fromCommit: false });
});
