// Workers on other machines (design: Hosts), against a stand-in for `ssh` that runs the commands
// on this machine (`fakeSsh`): git and files over the connection, a session's process, clones
// there, and a session that resumes once a dropped connection is back.

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { generic } from '../adapters/generic';
import type { Board } from './board';
import { Store } from './db';
import { HostError, hostName, onHost, portThere, registerHost, remote, sessionFiles, type SshHost } from './hosts';
import { runAppCommand } from './app-command';
import { codexRuntime } from './codex';
import { geminiOn, geminiRuntime } from './gemini';
import type { Sandbox } from './sandbox';
import { z } from 'zod';
import { claudeModels } from './harnesses';
import { sdkRuntime } from './claude';
import type { AgentEvent } from './runtime';
import { executable, FakeRuntime, fakeSsh, gitClone, gitRepo, identify, removeDir, smallPlaywright, syncGitCalls, testBoard, until } from './testing';
import { Workers } from './workers';
import { HERE, RECHECK_MS, Workspaces } from './workspaces';
import { git, gitAsync, githubToken } from './git';

let dir: string;
let ssh: string;
let host: SshHost;
let name: string;
/**
 * A host is a macOS or Linux machine, and the stand-in for `ssh` runs the host's shell commands
 * on this one: on Windows, which is no host, the tests that go over the connection are skipped.
 */
const overSsh = process.platform === 'win32' ? test.skip : test;
const withPlaywright = smallPlaywright();
// a test here starts tens of processes one after the other, which take ten times as long on a busy machine
setDefaultTimeout(30_000);
const log = () => (existsSync(join(dir, 'net', 'log')) ? readFileSync(join(dir, 'net', 'log'), 'utf8') : '');

beforeEach(() => {
  // as `pwd -P` there names it
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'obeya-hosts-')));
  ssh = fakeSsh(join(dir, 'net'));
  // a host of its own per test: what it prepared once is not prepared again
  name = `box${Math.random().toString(36).slice(2, 8)}`;
  host = registerHost({ name, ssh: 'me@box', home: join(dir, 'home'), program: ssh, claudeToken: () => 'sk-claude' });
});
afterEach(() => removeDir(dir));

/**
 * `n` clones of `origin` on the host, under `<dir>/far`, in the pool of `spaces`: copied there before
 * the pool looks rather than cloned over the connection, for the tests that are not about that.
 */
async function hostClones(spaces: Workspaces, origin: string, n: number) {
  for (let i = 1; i <= n; i++) gitClone(origin, join(dir, 'far', String(i)));
  expect(await spaces.ensureHostClones(host, join(dir, 'far'), origin, n, () => undefined)).toBeNull();
}

/** A stand-in for an agent's CLI among `fixtures`, as a program's text; `env`: what it runs with. */
const fixture = (name: string, env = '') => `#!/bin/sh\n${env}exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(import.meta.dir, 'fixtures', name))} "$@"\n`;
/** What a shell says of a program it does not find: the stand-in's host is this machine, which may have one on its PATH. */
const MISSING = '#!/bin/sh\nexit 127\n';

describe('a workspace on a host', () => {
  test('is named by its host, and found again by that name', () => {
    const path = onHost(name, '/srv/clones/1');
    expect(path).toBe(`ssh://${name}/srv/clones/1`);
    expect(remote(path)).toEqual({ host, path: '/srv/clones/1' });
    expect(hostName(path)).toBe(name);
    expect(remote('/Users/me/repo')).toBeNull();
    expect(() => remote('ssh://gone/x')).toThrow('no host gone');
    expect(hostName('ssh://gone/x')).toBe('gone');
  });

  test('a command with a forward ends where the forward cannot be made, rather than run without it', () => {
    expect(host.argv('true', { forward: ['127.0.0.1:40000:127.0.0.1:4000'] })).toContain('ExitOnForwardFailure=yes');
    expect(host.argv('true')).not.toContain('ExitOnForwardFailure=yes');
  });

  test('its port is none a system gives out by itself, nor one taken already', () => {
    const ports = Array.from({ length: 500 }, () => portThere(['127.0.0.1:20000:127.0.0.1:4000']));
    expect(Math.min(...ports)).toBeGreaterThanOrEqual(10_000);
    expect(Math.max(...ports)).toBeLessThan(32_768);
    expect(ports).not.toContain(20_000);
    // nor one something here holds, where the host is this machine
    const held = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const random = Math.random;
    const draws = [held.port, 23_456].map((p) => (p + 0.5 - 10_000) / 20_000);
    try {
      Math.random = () => draws.shift() ?? random();
      expect(portThere()).not.toBe(held.port);
    } finally {
      Math.random = random;
      held.stop(true);
    }
  });

  overSsh('the stand-in for ssh starts a command once its forwards listen, and not where one cannot be made, as ssh does', async () => {
    const here = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('here') });
    const there = portThere();
    const run = async (port: number) => {
      const p = Bun.spawn(host.argv(`curl -s --max-time 5 http://127.0.0.1:${port}/`, { forward: [`127.0.0.1:${port}:127.0.0.1:${here.port}`] }), { stdout: 'pipe', stderr: 'ignore' });
      return { out: await new Response(p.stdout).text(), code: await p.exited };
    };
    try {
      expect(await run(there)).toEqual({ out: 'here', code: 0 });
      // taken: by the server it would lead to
      expect(await run(here.port!)).toEqual({ out: '', code: 255 });
    } finally {
      void here.stop(true);
    }
  }, 20_000);

  // Windows' ssh shares no connection
  overSsh('a command with a forward goes on a connection of its own, also where the ssh config shares one', () => {
    for (const o of [{ forward: ['127.0.0.1:40000:127.0.0.1:4000'] }, { local: 'localhost:5000:localhost:3000' }]) {
      const argv = host.argv('true', o);
      expect(argv).toContain('ControlPath=none');
      expect(argv).toContain('ControlMaster=no');
      expect(argv).not.toContain('ControlMaster=auto');
    }
    expect(host.argv('true')).toContain('ControlMaster=auto');
  });

  overSsh('runs git there, with the GitHub login on stdin rather than on the command line', async () => {
    const repo = gitRepo(join(dir, 'repo'));
    host.tokenFor(repo, () => 'ghp_secret');
    const path = onHost(name, repo);
    expect(await gitAsync(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    await expect(gitAsync(path, 'checkout', 'nowhere')).rejects.toThrow('git checkout nowhere');
    expect((await host.run('printf %s "$GH_TOKEN"', { cwd: repo })).stdout).toBe('ghp_secret');
    expect((await host.run('printf %s "$GH_TOKEN"', { cwd: dir })).stdout).toBe('');
    expect(log()).toContain('me@box');
    expect(log()).not.toContain('ghp_secret');
  });

  overSsh("reads the repository's GitHub login in the background, a command there waiting for it the first time", async () => {
    const repo = gitRepo(join(dir, 'repo'));
    // git's credential helper as a stand-in: each read gives a new login, and is counted
    const fakeGit = join(dir, 'fake-git');
    writeFileSync(fakeGit, `#!/bin/sh\necho x >> ${join(dir, 'reads')}\necho password=ghp_$(wc -l < ${join(dir, 'reads')} | tr -d ' ')\n`, { mode: 0o755 });
    const reads = () => (existsSync(join(dir, 'reads')) ? readFileSync(join(dir, 'reads'), 'utf8').split('\n').length - 1 : 0);
    const synced = syncGitCalls();
    const login = githubToken(repo, 'https://github.com/acme/repo.git', fakeGit);
    host.tokenFor(repo, login);
    expect((await host.run('printf %s "$GH_TOKEN"', { cwd: repo })).stdout).toBe('ghp_1');
    expect(login()).toBe('ghp_1');
    expect(reads()).toBe(1);
    // read again in the background once it is old: the one before stands meanwhile
    setSystemTime(new Date(Date.now() + 11 * 60_000));
    try {
      expect(login()).toBe('ghp_1');
      await until(() => login() === 'ghp_2');
    } finally {
      setSystemTime();
    }
    expect(synced.stop()).toEqual([]);
    // a remote not on HTTPS has none, and nothing is read for it
    expect(githubToken(repo, 'git@github.com:acme/repo.git', fakeGit)()).toBeUndefined();
    expect(reads()).toBe(2);
  });

  overSsh("runs the stack commands of the settings there", async () => {
    mkdirSync(join(dir, 'ws'));
    const r = await runAppCommand(onHost(name, join(dir, 'ws')), 'pwd -P && echo stopped > stack.log');
    expect(r.ok).toBe(true);
    expect(readFileSync(join(dir, 'ws', 'stack.log'), 'utf8')).toBe('stopped\n');
    // without the GitHub login there, and only as the owner trusted what they run
    host.tokenFor(dir, () => 'ghp_secret');
    const { output } = await runAppCommand(onHost(name, join(dir, 'ws')), 'env', { card: 'card-1' });
    expect(output).toContain('OBEYA_CARD=card-1');
    expect(output).not.toContain('ghp_secret');
    writeFileSync(join(dir, 'ws', 'stop.sh'), 'echo stopped\n');
    const trusted = (text: string) => ({ trusted: async () => ({ 'stop.sh': text }) });
    expect(await runAppCommand(onHost(name, join(dir, 'ws')), 'sh stop.sh', trusted('echo stopped'))).toEqual({ ok: true, output: 'stopped' });
    expect(await runAppCommand(onHost(name, join(dir, 'ws')), 'sh stop.sh', trusted('echo'))).toEqual({ ok: false, output: '', refused: 'changed' });
    writeFileSync(join(dir, 'net', 'down'), '');
    // a host that does not answer is no changed program
    const down = await runAppCommand(onHost(name, join(dir, 'ws')), 'sh stop.sh', trusted('echo'));
    expect([down.ok, down.refused]).toEqual([false, undefined]);
    expect((await runAppCommand(onHost(name, join(dir, 'ws')), 'true')).ok).toBe(false);
  });

  overSsh('finds the programs a terminal there finds, after the installers\' directories, with no more of its environment', async () => {
    // a program the system's directories have (on a Mac `/etc/paths.d`), one under `~` there, one the installer put in `~/.local/bin`
    const program = (at: string, name: string, says: string) => {
      executable(join(at, name), `#!/bin/sh\necho ${says}\n`);
    };
    const home = join(dir, 'net', 'home');
    program(join(dir, 'dotnet'), 'dotnet', 'dotnet 9');
    program(join(home, 'sdk'), 'sdk-tool', 'sdk tool');
    program(join(dir, 'dotnet'), 'claude', 'not the installed one');
    program(join(home, '.local', 'bin'), 'claude', 'the installed one');
    writeFileSync(join(dir, 'net', 'profile'), `PATH="${join(dir, 'dotnet')}:~/sdk:$PATH"; export PATH; export ANTHROPIC_API_KEY=sk-from-rc\n`);
    mkdirSync(join(dir, 'ws'));
    expect((await host.run('dotnet; sdk-tool; claude; printf %s "$ANTHROPIC_API_KEY"')).stdout).toBe('dotnet 9\nsdk tool\nthe installed one\n');
    const stack = await runAppCommand(onHost(name, join(dir, 'ws')), 'dotnet > stack.log');
    expect(stack.ok).toBe(true);
    expect(readFileSync(join(dir, 'ws', 'stack.log'), 'utf8')).toBe('dotnet 9\n');
    // read once: what is installed there since counts from the next look at the host's harnesses on
    program(join(dir, 'later'), 'later-tool', 'installed since');
    writeFileSync(join(dir, 'net', 'profile'), `PATH="${join(dir, 'later')}:${join(dir, 'dotnet')}:$PATH"; export PATH\n`);
    expect((await host.run('command -v later-tool || echo none')).stdout).toBe('none\n');
    await host.claude();
    expect((await host.run('later-tool; dotnet')).stdout).toBe('installed since\ndotnet 9\n');
    // a shell that says nothing leaves the PATH read before
    writeFileSync(join(dir, 'net', 'profile'), 'exit 1\n');
    await host.codex();
    expect((await host.run('dotnet')).stdout).toBe('dotnet 9\n');
  });

  overSsh('gives up on a login shell that takes too long, and ends what it started', async () => {
    const slow = registerHost({ name: `${name}-slow`, ssh: 'me@box', home: join(dir, 'home'), program: ssh, patience: 1000 });
    const child = join(dir, 'child');
    writeFileSync(join(dir, 'net', 'profile'), `sleep 60 & echo $! > ${child}; wait\n`);
    const started = Date.now();
    const r = await slow.run('echo ran');
    expect(r.stdout).toBe('ran\n');
    expect(Date.now() - started).toBeLessThan(8000);
    const pid = Number(readFileSync(child, 'utf8'));
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  });

  overSsh('leaves nothing running there that waited for its login shell', async () => {
    // a patience no other test has names its `sleep`
    const seconds = 10_000 + (process.pid % 100_000);
    const patient = registerHost({ name: `${name}-patient`, ssh: 'me@box', home: join(dir, 'home'), program: ssh, patience: seconds * 1000 });
    const waiting = async () => (await new Response(Bun.spawn(['ps', '-Ao', 'args='], { stdout: 'pipe' }).stdout).text()).split('\n').filter((l) => l.trim() === `sleep ${seconds}`).length;
    // the shell there holds until it is let go
    writeFileSync(join(dir, 'net', 'profile'), `while [ ! -e ${join(dir, 'go')} ]; do sleep 0.05; done\n`);
    const ran = patient.run('echo ran');
    await until(async () => (await waiting()) === 1, 10_000);
    writeFileSync(join(dir, 'go'), '');
    expect((await ran).stdout).toBe('ran\n');
    await until(async () => (await waiting()) === 0, 10_000);
  });

  overSsh('reads the PATH before the first command that finds the host back', async () => {
    executable(join(dir, 'dotnet', 'dotnet'), '#!/bin/sh\necho dotnet 9\n');
    writeFileSync(join(dir, 'net', 'profile'), `PATH="${join(dir, 'dotnet')}:$PATH"; export PATH\n`);
    writeFileSync(join(dir, 'net', 'down'), '');
    const r = await host.run('dotnet');
    expect(r.code).toBe(255);
    expect(r.stderr).toContain('Connection refused');
    expect(host.unreachable).toBe(true);
    rmSync(join(dir, 'net', 'down'));
    expect((await host.run('dotnet')).stdout).toBe('dotnet 9\n');
    expect(host.unreachable).toBe(false);
  });

  overSsh('a command whose ssh the system refuses to start here gets no answer from the host, which stays reachable', async () => {
    expect((await host.run('true')).code).toBe(0);
    // a command line too long for the system (E2BIG): ssh never starts, and the host answers nothing
    const r = await host.run(['test', '-e', 'x'.repeat(4_000_000)]);
    expect(r.code).toBe(255);
    expect(r.stderr).toContain('could not be started');
    expect(host.unreachable).toBe(false);
  });

  overSsh('runs commands there with what ssh gives where its login shell says nothing', async () => {
    writeFileSync(join(dir, 'net', 'profile'), 'exit 1\n');
    const r = await host.run('printf %s "$PATH"');
    expect(r.code).toBe(0);
    expect(r.stdout).toStartWith(`${join(dir, 'net', 'home')}/.local/bin:${join(dir, 'net', 'home')}/.bun/bin:`);
    // asked once, not before every command
    const tries = readFileSync(join(dir, 'net', 'tries'), 'utf8').split('\n').length;
    await host.run('true');
    expect(readFileSync(join(dir, 'net', 'tries'), 'utf8').split('\n').length).toBe(tries + 1);
  });

  overSsh('copies directories there and back', async () => {
    mkdirSync(join(dir, 'demo', 'sub'), { recursive: true });
    writeFileSync(join(dir, 'demo', 'demo.mp4'), 'video');
    writeFileSync(join(dir, 'demo', 'sub', "it's.txt"), 'quote');
    await host.copyTo(join(dir, 'demo'), join(dir, 'there', 'demo'));
    expect(readFileSync(join(dir, 'there', 'demo', 'sub', "it's.txt"), 'utf8')).toBe('quote');
    const copy = host.localCopy(join(dir, 'there', 'demo'));
    expect(copy.startsWith(join(dir, 'home', 'hosts', name))).toBe(true);
    await host.copyFrom(join(dir, 'there', 'demo'), copy);
    expect(readFileSync(join(copy, 'demo.mp4'), 'utf8')).toBe('video');
    await expect(host.copyFrom(join(dir, 'nothing'), copy)).rejects.toThrow();
    // the worker names the directory: none leads out of the copies, whose place a copy takes
    expect(() => host.localCopy('/../../..')).toThrow(HostError);
    expect(() => host.localCopy('/tmp/./x')).toThrow(HostError);
    await expect(host.copyFrom(join(dir, 'there', 'demo'), join(dir, 'home'))).rejects.toThrow(HostError);
    expect(existsSync(join(dir, 'home'))).toBe(true);
  });
});

describe('a session on a host', () => {
  /** A session's process from the SDK's spawn options, with what it printed. */
  const spawnSession = (s: Omit<SpawnOptions, 'signal'>, files = { dirs: { plugin: join(dir, 'plugin') } }, onExit?: (code: number | null) => void) => {
    const p = host.session({ cwd: join(dir, 'ws'), files, onExit })({ ...s, signal: new AbortController().signal });
    let out = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    const exited = new Promise<number | null>((r) => p.on('exit', (code) => r(code)));
    return { p, out: () => out, exited };
  };

  beforeEach(() => {
    mkdirSync(join(dir, 'plugin', 'skills'), { recursive: true });
    writeFileSync(join(dir, 'plugin', 'skills', 'SKILL.md'), 'a skill');
    mkdirSync(join(dir, 'ws'));
  });

  overSsh('starts Claude Code there once the host has the plugin, with its environment and the logins from stdin', async () => {
    const s = spawnSession({
      command: 'sh',
      args: ['-c', 'echo "$PWD|$FOO|$OBEYA_HOME|$CLAUDE_CODE_OAUTH_TOKEN|$OBEYA_URL|$1|$OBEYA_HOLDS_VOICE"; cat "$1/skills/SKILL.md"; echo; read line; echo "got $line"', 'x', join(dir, 'plugin')],
      env: { FOO: "it's", OBEYA_URL: 'http://127.0.0.1:4418' },
    });
    s.p.stdin.write('ping\n');
    expect(await s.exited).toBe(0);
    // Obeya's directory there is in the host's home
    const remoteDir = join(dir, 'net', 'home', '.obeya', 'remote');
    const [first, skill, got] = s.out().trim().split('\n');
    const [pwd, foo, home, token, url, plugin, held] = first!.split('|');
    expect(pwd).toEndWith('/ws');
    expect(foo).toBe("it's");
    expect(home).toBe(remoteDir);
    expect(token).toBe('sk-claude');
    // a port there forwarded to Obeya's here
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d{5}$/);
    expect(plugin).toBe(`${home}/plugin`);
    // the narration voice Obeya holds needs no installation there
    expect(held).toBe('1');
    expect(skill).toBe('a skill');
    expect(got).toBe('got ping');
    expect(readFileSync(join(remoteDir, 'plugin.stamp'), 'utf8')).toHaveLength(16);
    expect(log()).not.toContain('sk-claude');
  });

  overSsh('finds the programs a terminal there finds', async () => {
    executable(join(dir, 'dotnet', 'dotnet'), '#!/bin/sh\necho dotnet 9\n');
    writeFileSync(join(dir, 'net', 'profile'), `PATH="${join(dir, 'dotnet')}:$PATH"; export PATH\n`);
    const s = spawnSession({ command: 'dotnet', args: [], env: {} });
    expect(await s.exited).toBe(0);
    expect(s.out()).toBe('dotnet 9\n');
  });

  overSsh("a host unreachable before Claude Code starts there loses the connection rather than failing the session", async () => {
    writeFileSync(join(dir, 'net', 'down'), '');
    const events: AgentEvent[] = [];
    const session = sdkRuntime.start({ cwd: onHost(name, join(dir, 'ws')), system: '', tools: [], plugins: [join(dir, 'plugin')], onEvent: (e) => events.push(e) }, 'hello');
    await session.done;
    expect(events).toEqual([{ type: 'lost', message: `the connection to ${name} was lost` }]);
  });

  overSsh('ends the session a dropped connection left running there, but never itself', async () => {
    const pids = join(dir, 'net', 'home', '.obeya', 'remote', 'sessions');
    const pidFile = join(pids, `${join(dir, 'ws').replace(/[^\w.-]+/g, '-')}.pid`);
    mkdirSync(pids, { recursive: true });
    // the one left running: waiting in the shell itself, with no process of its own that outlives it
    const left = spawn('sh', ['-c', 'read line; echo claude']);
    writeFileSync(pidFile, `${left.pid}\n`);
    const ended = new Promise((r) => left.on('exit', r));
    const s = spawnSession({ command: 'sh', args: ['-c', 'echo claude here'], env: {} });
    expect(await s.exited).toBe(0);
    await ended;
    // a host that restarted gives out its pids again: the new session may have the one in the file
    const wrapper = join(dir, 'net', 'same-pid');
    writeFileSync(wrapper, `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nexec ${JSON.stringify(ssh)} "$@"\n`, { mode: 0o755 });
    const again = registerHost({ name: `${name}-again`, ssh: 'me@box', home: join(dir, 'home'), program: wrapper });
    const p = again.session({ cwd: join(dir, 'ws'), files: { dirs: { plugin: join(dir, 'plugin') } } })({ command: 'sh', args: ['-c', 'echo claude here'], env: {}, signal: new AbortController().signal });
    let out = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    expect(await new Promise<number | null>((r) => p.on('exit', (code: number | null) => r(code)))).toBe(0);
    expect(out).toContain('claude here');
  });

  overSsh('copies the plugin once, until it changes', async () => {
    await host.prepare({ dirs: { plugin: join(dir, 'plugin') } });
    const again = registerHost({ name: `${name}-2`, ssh: 'me@box', home: join(dir, 'home'), program: ssh });
    const copies = () => log().split('\n').filter((l) => l.includes('tar -xf')).length;
    const before = copies();
    await again.prepare({ dirs: { plugin: join(dir, 'plugin') } });
    expect(copies()).toBe(before);
  });

  overSsh('gets the playwright-core the demo skill imports, where the plugin there finds it', async () => {
    const there = await withPlaywright(() => host.prepare(sessionFiles(join(dir, 'home'), [join(dir, 'plugin')])));
    const found = Bun.resolveSync('playwright-core', join(there, 'plugin', 'skills'));
    expect(found).toStartWith(join(there, 'node_modules', 'playwright-core'));
    const files = (d: string) => (readdirSync(d, { recursive: true }) as string[]).sort();
    expect(files(join(there, 'node_modules', 'playwright-core'))).toEqual(files(join(import.meta.dir, '..', '..', 'node_modules', 'playwright-core')));
  });

  test("the owner's demo settings go there with the voice references as paths here, without a key file or the demo directory", () => {
    mkdirSync(join(dir, 'home'), { recursive: true });
    writeFileSync(join(dir, 'home', 'demo.json'), JSON.stringify({ language: 'de', voice: 'qwen3', references: { de: '~/voice/me.wav', en: '/voice/me-en.wav' }, keyFile: '~/.voice/key', directory: '/opt/work/demos' }));
    const settings = JSON.parse(sessionFiles(join(dir, 'home'), []).files!['demo.json']!()!);
    expect(settings.references).toEqual({ de: `${homedir()}/voice/me.wav`, en: '/voice/me-en.wav' });
    expect(settings.keyFile).toBeUndefined();
    // a path of this machine: demos on the host go into its own ~/demos
    expect(settings.directory).toBeUndefined();
  });
});

describe('clones on a host', () => {
  let origin: string;
  let spaces: Workspaces;
  let store: Store;
  let board: Board;

  beforeEach(() => {
    gitRepo(join(dir, 'main'));
    origin = join(dir, 'origin.git');
    gitClone(join(dir, 'main'), origin, { bare: true });
    store = new Store(':memory:');
    board = testBoard({ store, path: join(dir, 'main') });
    spaces = new Workspaces(store, 'c', { mode: 'clones', repoPath: join(dir, 'main'), dir: join(dir, 'ws') });
  });

  overSsh('are made there, leased after those here, and land through the remote', async () => {
    await spaces.ensureClones(origin, 1);
    expect(await spaces.ensureHostClones(host, join(dir, 'far'), origin, 2, () => 'ghp_x')).toBeNull();
    // made once: a second call finds them
    expect(await spaces.ensureHostClones(host, join(dir, 'far'), origin, 2, () => 'ghp_x')).toBeNull();
    expect(spaces.list().map((w) => w.path)).toEqual([join(dir, 'ws', '1'), onHost(name, join(dir, 'far', '1')), onHost(name, join(dir, 'far', '2'))]);
    // trusted by Claude Code, whose dialog nobody answers there
    const trusted = JSON.parse(readFileSync(join(dir, 'net', 'home', '.claude.json'), 'utf8')).projects;
    expect(Object.keys(trusted)).toEqual([join(dir, 'far', '1'), join(dir, 'far', '2')]);
    expect(trusted[join(dir, 'far', '1')]).toEqual({ hasTrustDialogAccepted: true });
    // the system's helper (macOS's keychain) reset by an empty one, then the token's
    expect(Bun.spawnSync(['git', '-C', join(dir, 'far', '1'), 'config', '--local', '--get-all', 'credential.helper']).stdout.toString()).toMatch(/^\n!f\(\).*GH_TOKEN/);
    const [a, b] = [board.create({ title: 'A', x: 0, y: 0 }).id, board.create({ title: 'B', x: 0, y: 0 }).id];
    const here = spaces.lease(a, 'obeya/a');
    expect(here.path).toBe(join(dir, 'ws', '1'));
    const far = spaces.lease(b, 'obeya/b');
    expect(far.path).toBe(onHost(name, join(dir, 'far', '1')));
    await Promise.all([here.ready, far.ready]);
    expect(await spaces.hasWork(b)).toBe(false);
    const local = join(dir, 'far', '1');
    identify(local);
    writeFileSync(join(local, 'new.txt'), 'x\n');
    expect(await spaces.hasWork(b)).toBe(true);
    expect(await spaces.changes(b)).toEqual([{ file: 'new.txt', regions: [] }]);
    git(local, 'add', '.');
    git(local, 'commit', '--quiet', '-m', 'far work');
    const landed = await spaces.pushToMain(b);
    expect('to' in landed && git(origin, 'log', '-1', '--format=%s', 'main')).toBe('far work');
    await spaces.discard(b, 'obeya/b');
    expect(git(local, 'branch', '--list', 'obeya/b')).toBe('');
    // many git calls, each through the stand-in for ssh
  }, 30_000);

  overSsh('take a new card on the first machine with a free slot, here first', async () => {
    let workers!: Workers;
    spaces = new Workspaces(store, 'c', {
      mode: 'clones',
      repoPath: join(dir, 'main'),
      dir: join(dir, 'ws'),
      machines: [{ host: null, slots: 1 }, { host: name, slots: 1 }],
      busy: (h) => workers.busyOn(h),
    });
    for (const k of ['1', '2']) gitClone(origin, join(dir, 'ws', k));
    await spaces.ensureClones(origin, 2);
    await hostClones(spaces, origin, 2);
    const runtime = new FakeRuntime();
    workers = new Workers({ board, runtime, workspaces: spaces, adapter: { ...generic, workspaces: 'clones', land: 'pr' } });
    const [a, b, c] = ['A', 'B', 'C'].map((title) => board.create({ title, x: 0, y: 0 }).id) as [string, string, string];
    await workers.start(a);
    expect(board.row(a).workspace).toBe(join(dir, 'ws', '1'));
    // the slot here is taken by A at work, though a clone here is free
    await workers.start(b);
    expect(board.row(b).workspace).toBe(onHost(name, join(dir, 'far', '1')));
    expect(() => workers.start(c)).toThrow(expect.objectContaining({ code: 'noSlot' }));
    expect(spaces.leasable()).toBe(false);
    expect(spaces.pool(workers.inTurn())).toEqual([
      { name: HERE, here: true, slots: 1, total: 2, cards: [a], busy: [a], workspaces: [{ path: join(dir, 'ws', '1'), card: a }, { path: join(dir, 'ws', '2') }] },
      { name, slots: 1, total: 2, cards: [b], busy: [b], workspaces: [{ path: join(dir, 'far', '1'), card: b }, { path: join(dir, 'far', '2') }] },
    ]);
    // A asks the owner and holds its clone, but no slot
    const sa = runtime.sessions.find((s) => s.spec.cwd === board.row(a).workspace)!;
    await sa.call('ask', { question: 'Welche Farbe?' });
    sa.emit({ type: 'idle' });
    expect(spaces.leasable()).toBe(true);
    await workers.start(c);
    expect(board.row(c).workspace).toBe(join(dir, 'ws', '2'));
    // the owner's question to a card whose work is over does not wait for a slot
    const d = board.create({ title: 'D', x: 0, y: 0 }).id;
    const lease = spaces.lease(d, 'obeya/d', { overSlots: true });
    expect(lease.path).toBe(onHost(name, join(dir, 'far', '2')));
    await lease.ready;
    workers.shutdown();
    await workers.freed();
  }, 30_000);

  overSsh('take a card on the machine the owner chose for it, and on no other while that one has no room', async () => {
    let workers!: Workers;
    spaces = new Workspaces(store, 'c', {
      mode: 'clones',
      repoPath: join(dir, 'main'),
      dir: join(dir, 'ws'),
      machines: [{ host: null, slots: 1 }, { host: name, slots: 1 }],
      busy: (h) => workers.busyOn(h),
    });
    board.canvas.repos[0]!.machines = [{ name: HERE, host: null }, { name, host: name }];
    for (const k of ['1', '2']) gitClone(origin, join(dir, 'ws', k));
    await spaces.ensureClones(origin, 2);
    await hostClones(spaces, origin, 2);
    const runtime = new FakeRuntime();
    workers = new Workers({ board, runtime, workspaces: spaces, adapter: { ...generic, workspaces: 'clones', land: 'pr' } });
    const [a, b, c] = ['A', 'B', 'C'].map((title) => board.create({ title, x: 0, y: 0 }).id) as [string, string, string];
    for (const id of [a, b]) board.chooseMachine(id, { host: name });
    // there, though here is free
    await workers.start(a);
    expect(board.row(a).workspace).toBe(onHost(name, join(dir, 'far', '1')));
    // none there now: it goes to no other machine, which stays free for others
    expect(() => workers.start(b)).toThrow(expect.objectContaining({ code: 'noSlot' }));
    expect(spaces.leasable(false, null, name)).toBe(false);
    expect(spaces.leasable(false, null, null)).toBe(true);
    expect(spaces.leasable()).toBe(true);
    board.chooseMachine(b, { host: null });
    await workers.start(b);
    expect(board.row(b).workspace).toBe(join(dir, 'ws', '1'));
    // its work lies there now
    expect(() => board.chooseMachine(a, null)).toThrow('at work');
    expect(() => board.chooseMachine(c, { host: 'attic' })).toThrow('one of the repository');
    workers.shutdown();
    await workers.freed();
  }, 30_000);

  overSsh('of a host that stops answering are looked at in the background, and again only a while later', async () => {
    await hostClones(spaces, origin, 2);
    let back = 0;
    const stop = host.onBack(() => back++);
    const tries = () => (existsSync(join(dir, 'net', 'tries')) ? readFileSync(join(dir, 'net', 'tries'), 'utf8').split('\n').length - 1 : 0);
    writeFileSync(join(dir, 'net', 'down'), '');
    const before = tries();
    // not looked at yet: a card may take one, which is looked at again before it works there; the server does not wait for the host,
    // whose looks have started but answer only later
    expect(spaces.leasable()).toBe(true);
    expect(host.unreachable).toBe(false);
    // the looks find the host gone
    await until(() => !spaces.leasable());
    expect(host.unreachable).toBe(true);
    const looked = tries();
    expect(looked).toBeGreaterThan(before);
    // the next looks, at every change of the board, do not ask it again
    for (let i = 0; i < 5; i++) expect(spaces.leasable()).toBe(false);
    expect(tries()).toBe(looked);
    // a while later a look has it asked again, in the background
    rmSync(join(dir, 'net', 'down'));
    setSystemTime(new Date(Date.now() + RECHECK_MS));
    try {
      expect(spaces.leasable()).toBe(false);
    } finally {
      setSystemTime();
    }
    await until(() => spaces.leasable());
    expect(host.unreachable).toBe(false);
    expect(back).toBe(1);
    stop();
  });

  overSsh('fewer of them in the configuration: the others leave the pool once a card no longer holds them, and their folders go', async () => {
    await hostClones(spaces, origin, 3);
    const a = board.create({ title: 'A', x: 0, y: 0 }).id;
    await spaces.lease(a, 'obeya/a').ready;
    writeFileSync(join(dir, 'far', '3', 'notes.txt'), 'mine\n');
    expect(await spaces.ensureHostClones(host, join(dir, 'far'), origin, 0, () => undefined)).toBeNull();
    expect(spaces.list().map((w) => w.path)).toEqual([onHost(name, join(dir, 'far', '1'))]);
    // a free clean one goes from the host's disk; one with work not landed stays, and the pool says so. Each is
    // looked at through git over ssh, twice: a second or two here, ten times that on a busy machine
    await until(() => !existsSync(join(dir, 'far', '2')) && spaces.pool([]).some((h) => h.kept?.length), 30_000);
    expect(spaces.pool([]).find((h) => h.name === name)?.kept?.map((k) => k.path)).toEqual([join(dir, 'far', '3')]);
    // while the host does not answer, the clone a card gives back stays; the next start looks again
    writeFileSync(join(dir, 'net', 'down'), '');
    spaces.release(a);
    expect(spaces.list()).toEqual([]);
    await Bun.sleep(100);
    expect(existsSync(join(dir, 'far', '1', '.git'))).toBe(true);
    rmSync(join(dir, 'net', 'down'));
    rmSync(join(dir, 'far', '3', 'notes.txt'));
    expect(await spaces.ensureHostClones(host, join(dir, 'far'), origin, 0, () => undefined)).toBeNull();
    await until(() => !existsSync(join(dir, 'far', '1')) && !existsSync(join(dir, 'far', '3')) && !spaces.pool([]).some((h) => h.kept), 30_000);
  }, 60_000);

  overSsh('wait for a host that cannot be reached, and say why', async () => {
    writeFileSync(join(dir, 'net', 'down'), '');
    expect(await spaces.ensureHostClones(host, join(dir, 'far'), origin, 1, () => undefined)).toContain('Connection refused');
    expect(spaces.list()).toEqual([]);
  });
});

describe('clones on a host, beside worktrees here', () => {
  let repo: string;
  let store: Store;
  let board: Board;
  let spaces: Workspaces;
  let workers: Workers;
  let runtime: FakeRuntime;
  const far = (k: number) => onHost(name, join(dir, 'far', String(k)));
  const ensure = (source: string | null, n = 1, remote?: string) => spaces.ensureHostClones(host, join(dir, 'far'), source, n, () => undefined, remote);
  const cards = (...titles: string[]) => titles.map((title) => board.create({ title, x: 0, y: 0 }).id);

  /** A workspace there for a card, which names it, as one at work does. */
  async function leased(id: string, branch: string) {
    const { path, ready } = spaces.lease(id, branch, { on: name });
    board.work(id, { state: 'working', workspace: path, branch });
    await ready;
  }

  /** The repository without a remote, its work landing on the local main; `slots`: how many of its agents may work here. */
  function setUp(slots?: number) {
    repo = join(dir, 'main');
    gitRepo(repo);
    store = new Store(':memory:');
    board = testBoard({ store, path: repo });
    board.canvas.repos[0]!.machines = [{ name: HERE, host: null }, { name, host: name }];
    spaces = new Workspaces(store, 'c', {
      mode: 'worktrees',
      repoPath: repo,
      dir: join(dir, 'ws'),
      machines: [{ host: null, ...(slots === undefined ? {} : { slots }) }, { host: name }],
      busy: (h) => workers.busyOn(h),
    });
    runtime = new FakeRuntime();
    workers = new Workers({ board, runtime, workspaces: spaces, adapter: { ...generic, workspaces: 'worktrees', land: 'main' } });
  }
  afterEach(async () => {
    workers?.shutdown();
    await workers?.freed();
  });

  overSsh('take a new card once all slots here are taken', async () => {
    setUp(1);
    expect(await ensure(null)).toBeNull();
    const [a, b, c] = cards('A', 'B', 'C') as [string, string, string];
    await workers.start(a);
    expect(hostName(board.row(a).workspace!)).toBeNull();
    expect(spaces.inClone(board.row(a).workspace!)).toBe(false);
    await workers.start(b);
    expect(board.row(b).workspace).toBe(far(1));
    expect(spaces.inClone(far(1))).toBe(true);
    // both full: a slot here is what it waits for
    expect(spaces.leasable()).toBe(false);
    expect(() => workers.start(c)).toThrow(expect.objectContaining({ code: 'noSlot' }));
    expect(spaces.pool(workers.inTurn())).toEqual([
      { name: HERE, here: true, worktrees: true, slots: 1, total: 1, cards: [a], busy: [a], workspaces: [{ path: board.row(a).workspace!, card: a }] },
      { name, slots: 1, total: 1, cards: [b], busy: [b], workspaces: [{ path: join(dir, 'far', '1'), card: b }] },
    ]);
    // a clone there can be given to another card, a worktree here cannot
    expect([workers.evictable(a), workers.evictable(b)]).toEqual([false, true]);
  });

  overSsh('without a number of slots here, take only the cards sent there', async () => {
    setUp();
    expect(await ensure(null)).toBeNull();
    const [a, b, c] = cards('A', 'B', 'C') as [string, string, string];
    board.chooseMachine(b, { host: name });
    board.chooseMachine(c, { host: name });
    await workers.start(a);
    await workers.start(b);
    expect([hostName(board.row(a).workspace!), board.row(b).workspace]).toEqual([null, far(1)]);
    // the machine chosen has no room: here has, but the card waits for that one
    expect([spaces.leasable(), spaces.leasable(false, null, name)]).toEqual([true, false]);
    expect(() => workers.start(c)).toThrow(expect.objectContaining({ code: 'noWorkspace' }));
    expect(spaces.pool(workers.inTurn())[0]).toMatchObject({ here: true, worktrees: true, unlimited: true, slots: 0, total: 0, cards: [a] });
  });

  overSsh('land on the local main without a remote, and start from what landed', async () => {
    setUp();
    expect(await ensure(null, 2)).toBeNull();
    const there = join(dir, 'far', '1');
    expect(git(there, 'remote', 'get-url', 'origin')).toBe(join(dir, 'far', 'origin.git'));
    // commits there go by the checkout's name, as the machine has none of its own
    expect(git(there, 'config', '--local', 'user.email')).toBe(git(repo, 'config', 'user.email'));
    const [a, b] = cards('A', 'B') as [string, string];
    await leased(a, 'obeya/a');
    // something lands here meanwhile: the landing goes on top of it
    writeFileSync(join(repo, 'here.txt'), 'x\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '--quiet', '-m', 'here');
    identify(there);
    writeFileSync(join(there, 'far.txt'), 'x\n');
    git(there, 'add', '.');
    git(there, 'commit', '--quiet', '-m', 'far work');
    expect(await spaces.landOnMain(a, 'obeya/a')).toMatchObject({ to: expect.any(String) });
    expect(git(repo, 'log', '--format=%s', '-2')).toBe('far work\nhere');
    // the next card there starts from it
    await leased(b, 'obeya/b');
    expect(existsSync(join(dir, 'far', '2', 'far.txt'))).toBe(true);
    // a conflict: what it conflicts with can be fetched there
    identify(join(dir, 'far', '2'));
    writeFileSync(join(dir, 'far', '2', 'here.txt'), 'far\n');
    git(join(dir, 'far', '2'), 'commit', '--quiet', '-am', 'clash');
    writeFileSync(join(repo, 'here.txt'), 'y\n');
    git(repo, 'commit', '--quiet', '-am', 'here again');
    expect(await spaces.landOnMain(b, 'obeya/b')).toMatchObject({ code: 'landConflict', worker: true });
    git(join(dir, 'far', '2'), 'fetch', '--quiet', 'origin');
    expect(git(join(dir, 'far', '2'), 'log', '-1', '--format=%s', 'origin/main')).toBe('here again');
  }, 60_000);

  overSsh('follow where work lands: the checkout, or the remote', async () => {
    setUp();
    const origin = join(dir, 'origin.git');
    gitClone(repo, origin, { bare: true });
    git(repo, 'remote', 'add', 'origin', origin);
    spaces = new Workspaces(store, 'c', { mode: 'worktrees', repoPath: repo, dir: join(dir, 'ws'), machines: [{ host: null }, { host: name }], origins: [origin, repo] });
    const url = (remote = 'origin') => git(join(dir, 'far', '1'), 'remote', 'get-url', remote);
    expect(await ensure(origin)).toBeNull();
    expect(url()).toBe(origin);
    expect(await ensure(null, 1, origin)).toBeNull();
    expect([url(), url('remote')]).toEqual([join(dir, 'far', 'origin.git'), origin]);
    expect(await ensure(origin)).toBeNull();
    expect(url()).toBe(origin);
  }, 60_000);

  overSsh('share no directory there with another repository', async () => {
    setUp();
    expect(await ensure(null)).toBeNull();
    const other = join(dir, 'other');
    gitRepo(other);
    writeFileSync(join(other, 'other.txt'), 'x\n');
    git(other, 'add', '.');
    git(other, 'commit', '--quiet', '--amend', '-m', 'another start');
    const spaces2 = new Workspaces(store, 'c', { mode: 'worktrees', repoPath: other, dir: join(dir, 'ws2'), repo: 'other' });
    expect(await spaces2.ensureHostClones(host, join(dir, 'far'), null, 1, () => undefined)).toContain('a directory of its own');
    expect(git(join(dir, 'far', 'origin.git'), 'rev-parse', 'main')).toBe(git(repo, 'rev-parse', 'main'));
    // nor with one whose work goes out through its remote, whose cards would work in the first one's clones
    const theirs = join(dir, 'theirs.git');
    gitClone(other, theirs, { bare: true });
    expect(await spaces2.ensureHostClones(host, join(dir, 'far'), theirs, 1, () => undefined)).toContain('a directory of its own');
    // a repository of that name somebody made there stays as it is
    const mine = join(dir, 'mine');
    mkdirSync(mine);
    gitClone(other, join(mine, 'origin.git'), { bare: true });
    expect(await spaces.ensureHostClones(host, mine, null, 1, () => undefined)).toContain('a directory of its own');
    expect(git(join(mine, 'origin.git'), 'rev-parse', 'main')).toBe(git(other, 'rev-parse', 'main'));
  });

  overSsh('start from the local main as it is now, also before a start of Obeya has looked at them; nothing is pushed to the stand-in for it', async () => {
    setUp();
    expect(await ensure(null)).toBeNull();
    writeFileSync(join(repo, 'offline.txt'), 'x\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '--quiet', '-m', 'while Obeya was off');
    spaces = new Workspaces(store, 'c', { mode: 'worktrees', repoPath: repo, dir: join(dir, 'ws'), machines: [{ host: null }, { host: name }] });
    const [a] = cards('A') as [string];
    await leased(a, 'obeya/a');
    expect(existsSync(join(dir, 'far', '1', 'offline.txt'))).toBe(true);
    // its work is to go to the remote since a moment ago
    identify(join(dir, 'far', '1'));
    writeFileSync(join(dir, 'far', '1', 'far.txt'), 'x\n');
    git(join(dir, 'far', '1'), 'add', '.');
    git(join(dir, 'far', '1'), 'commit', '--quiet', '-m', 'far work');
    expect(await spaces.pushToMain(a)).toMatchObject({ code: 'landPush', worker: false });
    expect(git(join(dir, 'far', 'origin.git'), 'log', '-1', '--format=%s', 'main')).toBe('while Obeya was off');
  }, 60_000);

  overSsh('a finished card goes on there, where its session is; on another machine it starts anew with the conversation', async () => {
    setUp();
    expect(await ensure(null)).toBeNull();
    const [a, b] = cards('Weekly view', 'B') as [string, string];
    board.chooseMachine(a, { host: name });
    await workers.start(a);
    runtime.last.emit({ type: 'session', id: 's1' });
    expect(board.row(a).session_host).toBe(name);
    const there = join(dir, 'far', '1');
    identify(there);
    writeFileSync(join(there, 'far.txt'), 'x\n');
    git(there, 'add', '.');
    git(there, 'commit', '--quiet', '-m', 'far work');
    const demo = join(dir, 'far', 'demo');
    mkdirSync(demo);
    writeFileSync(join(demo, 'demo.mp4'), 'video');
    writeFileSync(join(demo, 'captions.vtt'), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nMonday.\n');
    expect(await runtime.last.call('ready_for_review', { summary: 'The week is shown.', demo: { dir: demo, chapters: ['The week'] } })).toContain('End your turn');
    runtime.last.emit({ type: 'idle' });
    await workers.approve(a);
    await until(() => !!board.row(a).landed);
    runtime.last.emit({ type: 'idle' });
    await until(() => !board.row(a).workspace);
    await workers.freed();
    const ask = async (text: string) => {
      const n = runtime.sessions.length;
      workers.message(a, text);
      await until(() => runtime.sessions.length > n);
    };
    await ask('Does it start on Monday?');
    expect(board.row(a).workspace).toBe(far(1));
    expect(runtime.last.spec.resume).toBe('s1');
    runtime.last.emit({ type: 'idle' });
    await until(() => !board.row(a).workspace);
    await workers.freed();
    // the clone there is another card's now
    board.chooseMachine(b, { host: name });
    await workers.start(b);
    await ask('And on Sunday?');
    expect(hostName(board.row(a).workspace!)).toBeNull();
    expect(runtime.last.spec.resume).toBeUndefined();
    expect(runtime.last.inbox[0]).toContain('The week is shown.');
    expect(runtime.last.inbox[0]).toContain('And on Sunday?');
    // a session from before Obeya kept the machine, with no transcript here: not resumed here either
    runtime.last.emit({ type: 'idle' });
    await until(() => !board.row(a).workspace);
    await workers.freed();
    board.work(a, { session_id: 'b1b2', session_host: null });
    await ask('And in spring?');
    expect(hostName(board.row(a).workspace!)).toBeNull();
    expect(runtime.last.spec.resume).toBeUndefined();
  }, 60_000);
});

describe('a Codex session on a host', () => {
  beforeEach(() => {
    // the host's Codex: the stand-in for its app server, where the installers put programs
    const bin = join(dir, 'net', 'home', '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    executable(join(bin, 'codex'), fixture('fake-codex.ts'));
    mkdirSync(join(dir, 'ws'));
    mkdirSync(join(dir, 'plugin', 'skills'), { recursive: true });
  });

  overSsh("runs Codex's app server there, with the plugin's skills as copied there, its hooks reaching Obeya here, and no Claude login", async () => {
    const events: AgentEvent[] = [];
    const requests = join(dir, 'requests.jsonl');
    const session = codexRuntime.start({ cwd: onHost(name, join(dir, 'ws')), system: '', tools: [], plugins: [join(dir, 'plugin')], env: { FAKE_CODEX_LOG: requests }, onEvent: (e) => events.push(e) }, 'run echo $CLAUDE_CODE_OAUTH_TOKEN there');
    await until(() => events.some((e) => e.type === 'idle'), 30_000);
    expect(events).toContainEqual({ type: 'text', text: 'ran: there' });
    const asked = readFileSync(requests, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: any });
    expect(asked.find((r) => r.method === 'skills/extraRoots/set')!.params.extraRoots).toEqual([join(dir, 'net', 'home', '.obeya', 'remote', 'plugin', 'skills')]);
    expect(asked.find((r) => r.method === 'thread/start')!.params.cwd).toBe(join(dir, 'ws'));
    // the hook ran there and Obeya answered it: a long wait is refused there as here
    session.send('run sleep 45');
    await until(() => events.filter((e) => e.type === 'idle').length === 2, 30_000);
    expect(events).toContainEqual({ type: 'denied', name: 'Bash', input: { command: 'sleep 45' }, by: 'obeya' });
    // a screenshot goes there with the message, named by its path there
    writeFileSync(join(dir, 'shot.png'), 'png');
    session.send('look', [join(dir, 'shot.png')]);
    await until(() => events.filter((e) => e.type === 'idle').length === 3, 30_000);
    const images = join(dir, 'net', 'home', '.obeya', 'remote', 'images');
    expect(events).toContainEqual({ type: 'text', text: `echo: look | [image ${images}/shot.png]` });
    expect(readFileSync(join(images, 'shot.png'), 'utf8')).toBe('png');
    expect(log()).not.toContain('sk-claude');
    session.close();
    await session.done;
  }, 120_000);

  overSsh('a host unreachable before Codex starts there loses the connection rather than failing the session', async () => {
    writeFileSync(join(dir, 'net', 'down'), '');
    const events: AgentEvent[] = [];
    const session = codexRuntime.start({ cwd: onHost(name, join(dir, 'ws')), system: '', tools: [], onEvent: (e) => events.push(e) }, 'hello');
    await session.done;
    expect(events).toEqual([{ type: 'lost', message: `the connection to ${name} was lost` }]);
  });

  overSsh("a Codex thread's transcript there is found by its id for the work retrospective", async () => {
    const id = '01a1a634-1526-77c0-b3ba-30c136b024f5';
    const day = join(dir, 'net', 'home', '.codex', 'sessions', '2026', '11', '04');
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, `rollout-2026-11-04T11-56-33-${id}.jsonl`), '{"type":"session_meta"}\n');
    const file = await host.transcript(`codex:${id}`, join(dir, 'ws'));
    expect(readFileSync(file!, 'utf8')).toBe('{"type":"session_meta"}\n');
    expect(await host.transcript('codex:../../x', join(dir, 'ws'))).toBeNull();
  });
});

describe('a Gemini session on a host', () => {
  /** What the host's agy was asked, a JSON line each (`fixtures/fake-agy.ts`). */
  let requests: string;
  const asked = () => readFileSync(requests, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: any });
  /** Obeya's Gemini directory there. */
  const there = () => join(dir, 'net', 'home', '.obeya', 'remote', 'gemini');
  beforeEach(() => {
    // the host's agy: the stand-in for Antigravity's CLI, where its installer puts it
    const bin = join(dir, 'net', 'home', '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    executable(join(bin, 'agy'), fixture('fake-agy.ts'));
    mkdirSync(join(dir, 'ws'));
    mkdirSync(join(dir, 'plugin', 'skills'), { recursive: true });
    requests = join(dir, 'requests.jsonl');
  });
  const start = (first: string, o: { tools?: boolean; env?: Record<string, string>; checks?: string[]; sandbox?: Sandbox } = {}) => {
    const events: AgentEvent[] = [];
    const runtime = geminiRuntime({ dir: join(dir, 'home', 'gemini'), closeMs: 50, ...(o.sandbox ? { hostSandbox: () => o.sandbox! } : {}) });
    const tools = o.tools ? [{ name: 'report', description: 'A status line.', schema: { status: z.string() }, run: (a: Record<string, unknown>) => `shown: ${String(a.status)}` }] : [];
    const session = runtime.start({ cwd: onHost(name, join(dir, 'ws')), system: 'You are a test agent.', tools, plugins: [join(dir, 'plugin')], model: 'gemini-#-neon', ...(o.checks ? { checks: () => o.checks! } : {}), env: { FAKE_AGY_LOG: requests, ...o.env }, onEvent: (e) => events.push(e) }, first);
    const idles = () => events.filter((e) => e.type === 'idle').length;
    return { session, events, idles };
  };

  overSsh("runs agy acp there on Obeya's Gemini directory there, its hook and Obeya's tools reaching Obeya here, and no Claude login", async () => {
    // the host's own login, which agy keeps as a file there
    const login = join(dir, 'net', 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    mkdirSync(join(login, '..'), { recursive: true });
    writeFileSync(login, '{}');
    const s = start('tool report {"status":"on the host"}', { tools: true });
    await until(() => s.idles() === 1, 30_000);
    expect(s.events).toContainEqual({ type: 'text', text: 'tool said: shown: on the host' });
    const opened = asked().find((r) => r.method === 'session/new')!.params;
    expect(opened.cwd).toBe(join(dir, 'ws'));
    // the tools' server as the host reaches it: a port there forwarded to the one here
    expect(opened.mcpServers[0].url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/\S+$/);
    expect(s.events[0]).toMatchObject({ type: 'session', model: 'gemini-4-neon' });
    // a directory of the session's own in Obeya's there: its hook, the plugin's skills as copied there, and its grants; agy's application data Obeya's there
    const started = asked().find((r) => r.method === 'start')!.params;
    const own = started.geminiDir as string;
    expect(own.startsWith(`${there()}/sessions/`)).toBe(true);
    expect(started.appDataDir).toBe('../../antigravity-cli');
    expect(JSON.parse(readFileSync(join(own, 'config', 'hooks.json'), 'utf8')).obeya.PreToolUse).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(own, 'config', 'skills.json'), 'utf8'))).toEqual({ entries: [{ path: join(dir, 'net', 'home', '.obeya', 'remote', 'plugin', 'skills') }] });
    const grants = JSON.parse(readFileSync(join(own, 'config', 'projects', 'default-cli-project.json'), 'utf8')).permissionGrants.permissionGrants.allow as string[];
    expect(grants).toContain(`write_file(${join(dir, 'net', 'home', 'demos')})`);
    // by the real path too, which agy matches against: a temporary directory behind a link (/tmp on macOS)
    expect(grants).toContain(`write_file(${realpathSync(tmpdir())})`);
    // read through a link, which agy writes the renewed token through
    expect(readlinkSync(join(there(), 'antigravity-cli', 'antigravity-oauth-token'))).toBe(login);
    // the hook ran there and Obeya answered it: a long wait is refused there as here
    s.session.send('run sleep 45');
    await until(() => s.idles() === 2, 30_000);
    expect(s.events).toContainEqual({ type: 'denied', name: 'Bash', input: { command: 'sleep 45' }, by: 'obeya' });
    expect(s.events).toContainEqual({ type: 'text', text: expect.stringContaining('denied: ') });
    // a screenshot goes there with the message, named by its path there
    writeFileSync(join(dir, 'shot.png'), 'png');
    s.session.send(`look at ${join(dir, 'shot.png')}`, [join(dir, 'shot.png')]);
    await until(() => s.idles() === 3, 30_000);
    const images = join(dir, 'net', 'home', '.obeya', 'remote', 'images');
    expect(s.events).toContainEqual({ type: 'text', text: `echo: look at ${images}/shot.png` });
    expect(readFileSync(join(images, 'shot.png'), 'utf8')).toBe('png');
    expect(log()).not.toContain('sk-claude');
    s.session.close();
    await s.session.done;
    // its grants there go as it ends
    await until(() => !existsSync(own), 15_000);
  }, 120_000);

  overSsh("where the host's sandbox could rewrite the session's launcher there (Obeya's directory there lies in its temporary directory), the work's own code stays in agy's sandbox", async () => {
    let started = 0;
    const sandbox: Sandbox = { available: async () => true, start: async (what) => (started++, { argv: what.argv, ended: () => {} }) };
    const s = start('run echo checked', { checks: ['echo checked'], sandbox });
    await until(() => s.idles() === 1, 30_000);
    expect(s.events).toContainEqual({ type: 'text', text: 'ran: checked' });
    expect(started).toBe(0);
    expect(asked().some((r) => r.method === 'hook overwrite')).toBe(false);
    s.session.close();
    await s.session.done;
  }, 60_000);

  overSsh("a turn that fails for the quota waits for the reset of the host's own quota; one without the login says so for the host", async () => {
    const s = start('quota');
    await until(() => s.events.some((e) => e.type === 'error'), 30_000);
    expect(s.events.find((e) => e.type === 'error')).toMatchObject({ limit: { resetsAt: Date.parse('2030-01-01T15:00:00Z') } });
    s.session.send('unauthorized');
    await until(() => s.events.filter((e) => e.type === 'error').length === 2, 30_000);
    expect(s.events.filter((e) => e.type === 'error')[1]).toMatchObject({ message: expect.stringMatching(new RegExp(`^Gemini is not logged in on ${name}\\. \\(`)) });
    s.session.close();
    await s.session.done;
  }, 90_000);

  overSsh('a host unreachable before agy starts there loses the connection rather than failing the session', async () => {
    writeFileSync(join(dir, 'net', 'down'), '');
    const s = start('hello');
    await s.session.done;
    expect(s.events).toEqual([{ type: 'lost', message: `the connection to ${name} was lost` }]);
  });

  overSsh('a host without agy says so', async () => {
    executable(join(dir, 'net', 'home', '.local', 'bin', 'agy'), MISSING);
    const s = start('hello');
    await s.session.done;
    expect(s.events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining(`not installed on ${name}`) });
  });

  overSsh("is looked at there: its version and whether it is logged in there; null where it is not installed", async () => {
    expect(await geminiOn(host)).toEqual({ version: '1.5.13', loggedIn: true, how: 'Google' });
    executable(join(dir, 'net', 'home', '.local', 'bin', 'agy'), fixture('fake-agy.ts', 'FAKE_AGY_QUOTA=loggedout '));
    expect(await geminiOn(host)).toEqual({ version: '1.5.13', loggedIn: false });
    executable(join(dir, 'net', 'home', '.local', 'bin', 'agy'), MISSING);
    expect(await geminiOn(host)).toBeNull();
    writeFileSync(join(dir, 'net', 'down'), '');
    await expect(geminiOn(host)).rejects.toThrow('Connection refused');
  });

  overSsh("a Gemini session's transcript there is found by its id for the work retrospective", async () => {
    const logs = join(there(), 'antigravity-cli', 'brain', 'session-7', '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript.jsonl'), '{"type":"USER_INPUT"}\n');
    const file = await host.transcript('gemini:session-7', join(dir, 'ws'));
    expect(readFileSync(file!, 'utf8')).toBe('{"type":"USER_INPUT"}\n');
    expect(await host.transcript('gemini:../x', join(dir, 'ws'))).toBeNull();
  });
});

describe("Claude Code on a host", () => {
  /** The stand-in's state there (`fixtures/fake-claude.ts`). */
  let state: string;
  beforeEach(() => {
    const bin = join(dir, 'net', 'home', '.local', 'bin');
    state = join(dir, 'net', 'home', '.fake-claude');
    mkdirSync(bin, { recursive: true });
    mkdirSync(state, { recursive: true });
    executable(join(bin, 'claude'), fixture('fake-claude.ts'));
    writeFileSync(join(state, 'version'), '2.1.300\n');
  });

  overSsh('says its version there and the channel it updates from; null where it is not installed', async () => {
    expect(await host.claude()).toEqual({ version: '2.1.300', channel: 'latest' });
    // the stand-in's host has this machine's environment, with the tests' own CLAUDE_CONFIG_DIR
    const config = process.env.CLAUDE_CONFIG_DIR ?? join(dir, 'net', 'home', '.claude');
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ autoUpdatesChannel: 'stable' }));
    expect(await host.claude()).toEqual({ version: '2.1.300', channel: 'stable' });
    executable(join(dir, 'net', 'home', '.local', 'bin', 'claude'), MISSING);
    expect(await host.claude()).toBeNull();
    writeFileSync(join(dir, 'net', 'down'), '');
    await expect(host.claude()).rejects.toThrow('Connection refused');
  });

  overSsh('is updated there, and says why where that fails', async () => {
    writeFileSync(join(state, 'newest'), '2.1.338');
    await host.updateClaude();
    expect((await host.claude())?.version).toBe('2.1.338');
    writeFileSync(join(state, 'update-fails'), 'Error: no network');
    await expect(host.updateClaude()).rejects.toThrow('claude update exited with 1: Error: no network');
  });

  overSsh('lists its models there, from a session started over the connection with the Claude login', async () => {
    writeFileSync(join(state, 'models.json'), JSON.stringify([{ value: 'fable', resolvedModel: 'claude-fable-5-1' }, { value: 'claude-fable-5-2' }]));
    expect(await claudeModels('/', host)).toEqual([{ value: 'fable', resolvedModel: 'claude-fable-5-1' }, { value: 'claude-fable-5-2' }]);
    expect(log()).not.toContain('sk-claude');
  }, 20_000);
});

describe('Codex on a host', () => {
  /** The stand-in's state there (`fixtures/fake-codex.ts`). */
  let state: string;
  let bin: string;
  beforeEach(() => {
    bin = join(dir, 'net', 'home', '.local', 'bin');
    state = join(dir, 'net', 'home', '.fake-codex');
    mkdirSync(bin, { recursive: true });
    mkdirSync(state, { recursive: true });
    executable(join(bin, 'codex'), fixture('fake-codex.ts'));
    writeFileSync(join(state, 'version'), '0.159.2\n');
  });

  overSsh('says its version there; null where it is not installed', async () => {
    expect(await host.codex()).toEqual({ version: '0.159.2' });
    executable(join(bin, 'codex'), MISSING);
    expect(await host.codex()).toBeNull();
    writeFileSync(join(dir, 'net', 'down'), '');
    await expect(host.codex()).rejects.toThrow('Connection refused');
  });

  overSsh('is updated there with `codex update`, and says why where that fails', async () => {
    writeFileSync(join(state, 'newest'), '0.167.0');
    await host.updateCodex();
    expect(await host.codex()).toEqual({ version: '0.167.0' });
    writeFileSync(join(state, 'update-fails'), 'Error: no network');
    await expect(host.updateCodex()).rejects.toThrow('codex update exited with 1: Error: no network');
  });

  overSsh('older than `codex update`, is updated by the package manager it lives in, and else says so', async () => {
    writeFileSync(join(state, 'old'), '');
    // installed by npm: its package's script, linked onto the PATH
    const pkg = join(dir, 'net', 'home', 'lib', 'node_modules', '@openai', 'codex', 'bin');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'codex.js'), fixture('fake-codex.ts'), { mode: 0o755 });
    rmSync(join(bin, 'codex'));
    symlinkSync(join(pkg, 'codex.js'), join(bin, 'codex'));
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "$@" > ${JSON.stringify(join(state, 'npm'))}\n`, { mode: 0o755 });
    await host.updateCodex();
    expect(readFileSync(join(state, 'npm'), 'utf8').trim()).toBe('install -g @openai/codex@latest');
    // a copy of its own, which no package manager knows
    rmSync(join(bin, 'codex'));
    copyFileSync(join(pkg, 'codex.js'), join(bin, 'codex'));
    await expect(host.updateCodex()).rejects.toThrow(/Codex at .* is too old to update itself/);
  });
});

describe('a worker on a host', () => {
  overSsh('whose connection drops resumes its session once the host answers, with the message it had not taken', async () => {
    gitRepo(join(dir, 'main'));
    const origin = join(dir, 'origin.git');
    gitClone(join(dir, 'main'), origin, { bare: true });
    const store = new Store(':memory:');
    const board = testBoard({ store, path: join(dir, 'main') });
    const spaces = new Workspaces(store, 'c', { mode: 'clones', repoPath: join(dir, 'main'), dir: join(dir, 'ws') });
    await hostClones(spaces, origin, 1);
    const runtime = new FakeRuntime();
    const workers = new Workers({ board, runtime, workspaces: spaces, adapter: { ...generic, workspaces: 'clones', land: 'pr' }, reconnectMs: 20 });
    const card = board.create({ title: 'Weit weg', x: 0, y: 0 });
    await workers.start(card.id);
    const first = runtime.last;
    expect(first.spec.cwd).toBe(onHost(name, join(dir, 'far', '1')));
    first.emit({ type: 'session', id: 's1' });
    first.emit({ type: 'tool', name: 'Bash', input: { command: 'ls' } });
    first.emit({ type: 'idle' });
    // the owner writes, and the connection drops before the worker takes the message
    workers.message(card.id, 'Bitte auch CSV.');
    writeFileSync(join(dir, 'net', 'down'), '');
    first.emit({ type: 'lost', message: 'the connection was lost' });
    expect(board.events(card.id).some((e) => e.text.includes(`Die Verbindung zu ${name} ist weg`))).toBe(true);
    await Bun.sleep(80);
    expect(runtime.sessions).toHaveLength(1);
    rmSync(join(dir, 'net', 'down'));
    await until(() => runtime.sessions.length === 2);
    expect(runtime.last.spec.resume).toBe('s1');
    expect(runtime.last.inbox[0]).toContain('Bitte auch CSV.');
    // at work when it dropped, it hears what happened
    runtime.last.emit({ type: 'tool', name: 'Bash', input: { command: 'ls' } });
    runtime.last.emit({ type: 'lost', message: 'the connection was lost' });
    await until(() => runtime.sessions.length === 3);
    expect(runtime.last.inbox[0]).toContain('dropped');
    // its turn ended, its background work (a render) running: that went with the session too
    runtime.last.emit({ type: 'tool', name: 'Bash', input: { command: 'bun render.ts' } });
    runtime.last.emit({ type: 'idle', background: 1 });
    runtime.last.emit({ type: 'lost', message: 'the connection was lost' });
    await until(() => runtime.sessions.length === 4);
    expect(runtime.last.inbox[0]).toContain('dropped');
    // its demo is made there, and served from its copy here
    const demo = join(dir, 'far', 'demo');
    mkdirSync(demo);
    writeFileSync(join(demo, 'demo.mp4'), 'video');
    writeFileSync(join(demo, 'captions.vtt'), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nEins.\n');
    expect(await runtime.last.call('ready_for_review', { summary: 'Fertig.', demo: { dir: demo, chapters: ['Eins'] } })).toContain('End your turn');
    const shown = JSON.parse(board.row(card.id).demo!) as { dir: string };
    expect(shown.dir).toBe(host.localCopy(demo));
    expect(readFileSync(join(shown.dir, 'demo.mp4'), 'utf8')).toBe('video');
    expect(await runtime.last.call('ready_for_review', { summary: 'Fertig.', demo: { dir: join(dir, 'far', 'none'), chapters: [] } })).toContain('could not be copied');
    // waiting for the owner, it takes in their words and waits for its background work, when the connection drops
    runtime.last.emit({ type: 'idle' });
    workers.message(card.id, 'Noch ein Satz im Video.');
    runtime.last.emit({ type: 'tool', name: 'Bash', input: { command: 'bun render.ts' } });
    runtime.last.emit({ type: 'idle', background: 1 });
    runtime.last.emit({ type: 'lost', message: 'the connection was lost' });
    await until(() => runtime.sessions.length === 5);
    expect(runtime.last.inbox[0]).toContain('dropped');
    workers.shutdown();
    await workers.freed();
  }, 20_000);

  overSsh('that could not start there, as the host did not answer, starts once it does, with its task', async () => {
    gitRepo(join(dir, 'main'));
    const origin = join(dir, 'origin.git');
    gitClone(join(dir, 'main'), origin, { bare: true });
    const store = new Store(':memory:');
    const board = testBoard({ store, path: join(dir, 'main') });
    const spaces = new Workspaces(store, 'c', { mode: 'clones', repoPath: join(dir, 'main'), dir: join(dir, 'ws') });
    await hostClones(spaces, origin, 1);
    const runtime = new FakeRuntime();
    const workers = new Workers({ board, runtime, workspaces: spaces, adapter: { ...generic, workspaces: 'clones', land: 'pr' }, reconnectMs: 20 });
    const card = board.create({ title: 'Weit weg', body: 'Eine Wochenansicht.', x: 0, y: 0 });
    await workers.start(card.id);
    // the host goes before the session reports an id: getting it ready failed
    writeFileSync(join(dir, 'net', 'down'), '');
    runtime.last.emit({ type: 'lost', message: 'the connection was lost' });
    expect(board.events(card.id).some((e) => e.text.includes(`Die Verbindung zu ${name} ist weg`))).toBe(true);
    await Bun.sleep(80);
    expect(runtime.sessions).toHaveLength(1);
    rmSync(join(dir, 'net', 'down'));
    await until(() => runtime.sessions.length === 2);
    expect(runtime.last.spec.resume).toBeUndefined();
    expect(runtime.last.inbox[0]).toContain('Eine Wochenansicht.');
    workers.shutdown();
    await workers.freed();
  }, 20_000);
});

describe('the app of a card on a host', () => {
  let board: Board;
  let runtime: FakeRuntime;
  let workers: Workers;
  let spaces: Workspaces;
  let apps: ReturnType<typeof Bun.serve>[];
  /** An app running there (the stand-in's host is this machine), answering with its name. */
  const app = (name: string) => {
    const a = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(name) });
    apps.push(a);
    return `http://localhost:${a.port}/`;
  };
  const pids = (file: string) => (existsSync(join(dir, 'net', file)) ? readFileSync(join(dir, 'net', file), 'utf8').trim().split('\n').map(Number) : []);
  const forwards = () => pids('forwards');
  const answers = (url: string) => fetch(url, { signal: AbortSignal.timeout(1000) }).then((r) => r.text(), () => null);
  const closed = (url: string) => until(async () => (await answers(url)) === null);

  beforeEach(async () => {
    apps = [];
    gitRepo(join(dir, 'main'));
    const origin = join(dir, 'origin.git');
    gitClone(join(dir, 'main'), origin, { bare: true });
    const store = new Store(':memory:');
    board = testBoard({ store, path: join(dir, 'main') });
    spaces = new Workspaces(store, 'c', { mode: 'clones', repoPath: join(dir, 'main'), dir: join(dir, 'ws') });
    await hostClones(spaces, origin, 1);
    runtime = new FakeRuntime();
    workers = new Workers({ board, runtime, workspaces: spaces, listener: async () => ({ state: 'own' }), adapter: { ...generic, workspaces: 'clones', land: 'pr' } });
  });
  afterEach(async () => {
    workers.shutdown();
    await workers.freed();
    for (const a of apps) a.stop(true);
  });

  overSsh('opens through a forward of its port, which ends once the card no longer offers it', async () => {
    const card = board.create({ title: 'Weit weg', x: 0, y: 0 });
    await workers.start(card.id);
    expect(runtime.last.inbox[0]).toContain("Obeya forwards that address's port, and only that one");
    const first = app('erste');
    await runtime.last.call('app_running', { url: `${first}seite?x=1` });
    expect(await workers.appUp(card.id)).toBe(true);
    const opened = (await workers.openApp(card.id))!;
    expect(opened).toMatch(/^http:\/\/localhost:\d+\/seite\?x=1$/);
    expect(new URL(opened).port).not.toBe(new URL(first).port);
    expect(await answers(opened)).toBe('erste');
    // asked again, the same forward
    expect(await workers.openApp(card.id)).toBe(opened);
    expect(forwards()).toHaveLength(1);
    // a new address: the forward goes there instead
    await runtime.last.call('app_running', { url: app('zweite') });
    await closed(opened);
    const second = (await workers.openApp(card.id))!;
    expect(await answers(second)).toBe('zweite');
    // the worker stops the app
    await runtime.last.call('app_running', { url: '' });
    await closed(second);
    expect(await workers.appUp(card.id)).toBe(false);
    expect(await workers.openApp(card.id)).toBeNull();
    // the workspace goes with the card's work
    await runtime.last.call('app_running', { url: app('dritte') });
    const third = (await workers.openApp(card.id))!;
    expect(await answers(third)).toBe('dritte');
    await workers.stop(card.id);
    await closed(third);
    expect(forwards()).toHaveLength(3);
  }, 20_000);

  overSsh('is forwarded again after its connection dropped, on the same port, and not while the host does not answer', async () => {
    const card = board.create({ title: 'Weit weg', x: 0, y: 0 });
    await workers.start(card.id);
    await runtime.last.call('app_running', { url: app('da') });
    const opened = (await workers.openApp(card.id))!;
    process.kill(forwards()[0]!, 'SIGTERM');
    await closed(opened);
    writeFileSync(join(dir, 'net', 'down'), '');
    expect(await workers.appUp(card.id)).toBe(false);
    rmSync(join(dir, 'net', 'down'));
    expect(await workers.openApp(card.id)).toBe(opened);
    expect(await answers(opened)).toBe('da');
    // its port gone before Obeya hears that its connection ended (which comes a while later)
    process.kill(pids('proxies').at(-1)!, 'SIGTERM');
    await closed(opened);
    expect(await workers.openApp(card.id)).toBe(opened);
    expect(await answers(opened)).toBe('da');
    // Obeya stops, and the forward with it
    workers.shutdown();
    await closed(opened);
  }, 20_000);

  overSsh('ends when the card is parked', async () => {
    workers.shutdown();
    workers = new Workers({ board, runtime, workspaces: spaces, listener: async () => ({ state: 'own' }), adapter: { ...generic, workspaces: 'clones', land: 'pr', app: { run: 'true', stop: 'true' } }, parkGrace: 10, tryGrace: 0 });
    const card = board.create({ title: 'Weit weg', x: 0, y: 0 });
    await workers.start(card.id);
    await runtime.last.call('app_running', { url: app('da') });
    const opened = (await workers.openApp(card.id))!;
    expect(await answers(opened)).toBe('da');
    runtime.last.call('ask', { question: 'Welche Farbe?' });
    runtime.last.emit({ type: 'idle' });
    await until(() => board.row(card.id).parked, 10_000);
    await closed(opened);
  }, 20_000);
});
