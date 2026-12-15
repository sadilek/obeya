// Agents on OpenCode on another machine (design: OpenCode, Hosts), against a stand-in for `ssh` that
// runs the commands on this machine (`fakeSsh`) and a stand-in for OpenCode there
// (`fixtures/fake-opencode.ts`): the session there with its plugin and Obeya's tools reaching Obeya
// here, the same checks as on this machine, and the host's models for the menus.

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { modelChoices, opencodeSandboxMissing, providerGroups } from '../core/agents';
import { Harnesses, hostOpencode } from './harnesses';
import { onHost, registerHost, type SshHost } from './hosts';
import { ollamaContextOn, opencodeModelsOn, opencodeOn, opencodeRuntime, PLUGIN, realPathsThere, withHostModels } from './opencode';
import type { AgentEvent, AgentSpec } from './runtime';
import type { Sandbox } from './sandbox';
import { fakeSsh, gitRepo, removeDir, smallPlaywright, until } from './testing';
import { git } from './git';

const FAKE = join(import.meta.dir, 'fixtures', 'fake-opencode.ts');

/** A host is a macOS or Linux machine, and the stand-in for `ssh` runs its commands here: not on Windows. */
const overSsh = process.platform === 'win32' ? test.skip : test;

smallPlaywright();
// a test here starts tens of processes one after the other, which take ten times as long on a busy machine
setDefaultTimeout(30_000);

let dir: string;
let host: SshHost;
let name: string;
/** The host's home, OpenCode's place there, and the stand-in's log of what OpenCode there was asked. */
let home: string;
let requests: string;
const asked = () => (existsSync(requests) ? readFileSync(requests, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: any }) : []);
const sshLog = () => (existsSync(join(dir, 'net', 'log')) ? readFileSync(join(dir, 'net', 'log'), 'utf8') : '');
/** What this process's environment had, which the stand-in's host would inherit. */
let xdg: string | undefined;

/** Puts the stand-in for OpenCode on the host, where an installer puts programs; `env`: what it runs with there. */
function install(env = '') {
  const bin = join(home, '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'opencode'), `#!/bin/sh\n${env}exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
}

/** A host without a sandbox: what most of these tests run on. */
const NO_SANDBOX: Sandbox = { available: async () => false, start: () => Promise.reject(new Error('there is none')) };

beforeEach(() => {
  // as `pwd -P` there names it
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'obeya-opencode-hosts-')));
  const ssh = fakeSsh(join(dir, 'net'));
  name = `box${Math.random().toString(36).slice(2, 8)}`;
  host = registerHost({ name, ssh: 'me@box', home: join(dir, 'home'), program: ssh, claudeToken: () => 'sk-claude' });
  home = join(dir, 'net', 'home');
  requests = join(dir, 'requests.jsonl');
  // the host's own OpenCode configuration lies in its home there
  xdg = process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_CONFIG_HOME;
  install();
  mkdirSync(join(dir, 'ws'));
  mkdirSync(join(dir, 'plugin', 'skills'), { recursive: true });
});
/** Directories made outside `dir` for one test, removed after it. */
const elsewhere: string[] = [];
const afterThis = (d: string) => elsewhere.push(d);
afterEach(async () => {
  if (xdg !== undefined) process.env.XDG_CONFIG_HOME = xdg;
  for (const d of [dir, ...elsewhere.splice(0)]) await removeDir(d);
});

/** A session on OpenCode there, in the workspace `ws` there (`cwd`: another), with what it reports. */
function start(first: string, o: Partial<AgentSpec> & { cwd?: string; sandbox?: Sandbox; withoutSandbox?: (host: string | null) => boolean } = {}) {
  const events: AgentEvent[] = [];
  const runtime = opencodeRuntime({ dir: join(dir, 'home', 'opencode'), writable: () => [join(dir, 'demos-here')], pluginWaitMs: 5000, closeMs: 50, hostSandbox: () => o.sandbox ?? NO_SANDBOX, withoutSandbox: o.withoutSandbox ?? (() => true) });
  const tools = [{ name: 'report', description: 'A status line.', schema: { status: z.string() }, run: (a: Record<string, unknown>) => `shown: ${String(a.status)}` }];
  const spec: AgentSpec = { system: 'You are a test agent.', tools, plugins: [join(dir, 'plugin')], onEvent: (e) => events.push(e), ...o, cwd: onHost(name, o.cwd ?? join(dir, 'ws')), env: { FAKE_OPENCODE_LOG: requests, ...o.env } };
  const session = runtime.start(spec, first);
  const idles = () => events.filter((e) => e.type === 'idle').length;
  const texts = () => events.flatMap((e) => (e.type === 'text' ? [e.text] : []));
  let over = false;
  void session.done.then(() => (over = true));
  /** Waits for the end of its turn `n`: getting the host ready takes some twenty commands there, ten seconds and more on a loaded machine. A session that ended or hangs fails with what it reported and what OpenCode there was asked. */
  const turns = async (n: number) => {
    await until(() => idles() >= n || over, 30_000).catch(() => {});
    if (idles() !== n) throw new Error(`${idles()} of ${n} turns ended${over ? ', the session too' : ''}: ${JSON.stringify(events)}; OpenCode there was asked ${JSON.stringify(asked().map((r) => r.method))}`);
  };
  return { session, events, turns, texts };
}

/** Obeya's OpenCode configuration directory there. */
const there = () => join(home, '.obeya', 'remote', 'opencode');

describe('an OpenCode session on a host', () => {
  overSsh("runs opencode acp there on Obeya's configuration directory there, its plugin and Obeya's tools reaching Obeya here, and no Claude login", async () => {
    // the host's own OpenCode configuration, with a local server there
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
    writeFileSync(join(home, '.config', 'opencode', 'opencode.jsonc'), '{\n  // vLLM on that machine\n  "provider": { "vllm": { "options": { "baseURL": "http://localhost:8000/v1" } } },\n  "plugin": ["some-plugin"],\n}\n');
    // a file without a line break at its end, before the next one
    writeFileSync(join(home, '.config', 'opencode', 'config.json'), '{ "disabled_providers": ["groq"] }');
    const s = start('tool report {"status":"on the host"}', { model: 'ollama/qwen3-coder:30b' });
    await s.turns(1);
    expect(s.texts()).toEqual(['tool said: shown: on the host']);
    expect(s.events[0]).toEqual({ type: 'session', id: 'opencode:ses_1', model: 'ollama/qwen3-coder:30b' });
    expect(asked().find((r) => r.method === 'session/new')!.params.cwd).toBe(join(dir, 'ws'));
    const env = asked().find((r) => r.method === 'env')!.params;
    expect(env.configDir).toBe(there());
    expect(env.projectConfig).toBe('1');
    expect(env.configFile).toBe('');
    // the tools' server as the host reaches it: a port there forwarded to the one here
    const content = JSON.parse(env.content);
    expect(content.mcp.obeya).toMatchObject({ type: 'remote', codemode: false, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/\S+$/) });
    // the instructions in a file of the session's own there
    const [instructions] = content.instructions as string[];
    expect(instructions!.startsWith(join(there(), 'instructions'))).toBe(true);
    expect(readFileSync(instructions!, 'utf8')).toBe('You are a test agent.');
    // Obeya's configuration there: the host's providers, not its plugins; the plugin's skills as copied there; Obeya's plugin
    const config = JSON.parse(readFileSync(join(there(), 'opencode.json'), 'utf8'));
    expect(config.provider).toEqual({ vllm: { options: { baseURL: 'http://localhost:8000/v1' } } });
    expect(config.disabled_providers).toEqual(['groq']);
    expect(config.plugin).toBeUndefined();
    expect(config.permission).toEqual({ question: 'deny' });
    expect(config.skills).toEqual([join(home, '.obeya', 'remote', 'plugin', 'skills')]);
    expect(readFileSync(join(there(), 'plugins', 'obeya.js'), 'utf8')).toBe(PLUGIN);
    // the plugin there asked Obeya here: a long wait is refused there as here
    s.session.send('run sleep 600');
    await s.turns(2);
    expect(s.events).toContainEqual({ type: 'denied', name: 'Bash', input: { command: 'sleep 600' }, by: 'obeya' });
    // a screenshot goes there with the message, named by its path there
    writeFileSync(join(dir, 'shot.png'), 'png');
    s.session.send(`look at ${join(dir, 'shot.png')}`, [join(dir, 'shot.png')]);
    await s.turns(3);
    const images = join(home, '.obeya', 'remote', 'images');
    expect(s.texts()[2]).toBe(`echo: look at ${images}/shot.png`);
    expect(readFileSync(join(images, 'shot.png'), 'utf8')).toBe('png');
    expect(sshLog()).not.toContain('sk-claude');
    s.session.close();
    await s.session.done;
    await until(() => !existsSync(instructions!), 10_000);
  }, 120_000);

  overSsh('writes inside the workspace and the places there agents write to; the file tool outside them is refused, a link there included', async () => {
    // outside the temporary directory and /tmp, which agents write to as they do to the workspace
    const away = realpathSync(mkdtempSync('/var/tmp/obeya-opencode-hosts-'));
    afterThis(away);
    symlinkSync(away, join(dir, 'ws', 'out'));
    const s = start('write notes.txt one');
    await s.turns(1);
    expect(readFileSync(join(dir, 'ws', 'notes.txt'), 'utf8')).toBe('one');
    s.session.send('write out/x.txt sneaked');
    await s.turns(2);
    expect(s.texts()[1]).toStartWith('denied: Obeya refuses writing outside your workspace');
    expect(existsSync(join(away, 'x.txt'))).toBe(false);
    s.session.send(`write ${join(away, 'y.txt')} sneaked`);
    await s.turns(3);
    expect(s.texts()[2]).toStartWith(`denied: Obeya refuses writing outside your workspace (${away}/*). Write inside ${join(dir, 'ws')} instead.`);
    expect(s.events).toContainEqual({ type: 'denied', name: 'Write', input: { file_path: join(away, 'y.txt') }, by: 'workspace' });
    // the demo directory there, `~/demos`
    s.session.send(`write ${join(home, 'demos', 'take.txt')} take`);
    await s.turns(4);
    expect(readFileSync(join(home, 'demos', 'take.txt'), 'utf8')).toBe('take');
    s.session.close();
    await s.session.done;
  }, 120_000);

  overSsh("a worktree's git directory there is written to as the workspace is", async () => {
    const repo = gitRepo(join(dir, 'repo'));
    git(repo, 'worktree', 'add', '-q', '-b', 'card', join(dir, 'wt'));
    const s = start(`write ${join(repo, '.git', 'obeya-probe')} x`, { cwd: join(dir, 'wt') });
    await s.turns(1);
    expect(s.texts()[0]).toStartWith('wrote ');
    s.session.close();
    await s.session.done;
  }, 60_000);

  overSsh('a resumed session there is moved to the workspace it resumes in through OpenCode’s server there', async () => {
    const s = start('hello', { resume: 'opencode:ses_7' });
    await s.turns(1);
    expect(asked().filter((r) => r.method === 'move')).toEqual([{ method: 'move', params: { sessionID: 'ses_7', directory: join(dir, 'ws') } }]);
    expect(asked().find((r) => r.method === 'session/resume')!.params.sessionId).toBe('ses_7');
    s.session.close();
    await s.session.done;
  }, 60_000);

  overSsh("a local model's context nearly full is measured against the host's own server", async () => {
    // the host's Ollama, which says what context it gives the model it has loaded
    const ollama = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => (new URL(req.url).pathname === '/api/ps' ? Response.json({ models: [{ name: 'qwen3-coder:30b', context_length: 32768 }] }) : new Response('', { status: 404 })) });
    // the stand-in's host has this process's environment
    const before = process.env.OLLAMA_HOST;
    process.env.OLLAMA_HOST = `127.0.0.1:${ollama.port}`;
    try {
      const s = start('big 108000', { model: 'ollama/qwen3-coder:30b' });
      await s.turns(1);
      expect(s.events.filter((e) => e.type === 'context')).toEqual([{ type: 'context', used: 27000, size: 32768, model: 'ollama/qwen3-coder:30b' }]);
      s.session.close();
      await s.session.done;
    } finally {
      if (before === undefined) delete process.env.OLLAMA_HOST;
      else process.env.OLLAMA_HOST = before;
      void ollama.stop(true);
    }
  }, 60_000);

  overSsh("an Ollama there that takes connections but never answers holds the agent's requests until it is given up on, once, and leaves the host reachable", async () => {
    // it accepts each connection and says nothing
    let connections = 0;
    const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open: () => void connections++, data: () => {} } });
    const before = process.env.OLLAMA_HOST;
    process.env.OLLAMA_HOST = `127.0.0.1:${silent.port}`;
    try {
      const context = ollamaContextOn(host, 1);
      // two requests to the model at once ask there once
      expect(await Promise.all([context('ollama/qwen3-coder:30b'), context('ollama/qwen3-coder:30b')])).toEqual([undefined, undefined]);
      // given up on there: a command Obeya gives up on here counts as a lost connection
      expect(host.unreachable).toBe(false);
      const asked = () => sshLog().split('\n').filter((l) => l.includes('/api/ps')).length;
      expect([connections, asked()]).toEqual([1, 1]);
      // the next request goes by what it found
      expect(await context('ollama/qwen3-coder:30b')).toBeUndefined();
      expect([connections, asked()]).toEqual([1, 1]);
    } finally {
      if (before === undefined) delete process.env.OLLAMA_HOST;
      else process.env.OLLAMA_HOST = before;
      silent.stop(true);
    }
  }, 30_000);

  overSsh('a host unreachable before OpenCode starts there loses the connection rather than failing the session', async () => {
    writeFileSync(join(dir, 'net', 'down'), '');
    const s = start('hello');
    await s.session.done;
    expect(s.events).toEqual([{ type: 'lost', message: `the connection to ${name} was lost` }]);
  });

  overSsh("in the host's sandbox, its command line starts OpenCode there and OpenCode's server for a move, with the places there to write to", async () => {
    const asked_: { argv: string[]; write: string[]; cwd: string }[] = [];
    // a stand-in that starts what it is given after saying so
    const sandbox: Sandbox = {
      available: async () => true,
      start: async (what) => (asked_.push(what), { argv: ['env', 'IN_SANDBOX=1', ...what.argv], ended: () => {} }),
    };
    const s = start('run echo "$IN_SANDBOX $BUN_INSTALL_CACHE_DIR"', { sandbox, resume: 'opencode:ses_7' });
    await s.turns(1);
    expect(s.texts()).toEqual([`ran: 1 ${there()}/cache/bun`]);
    expect(asked().filter((r) => r.method === 'move')).toHaveLength(1);
    expect(asked_.map((a) => a.argv.slice(0, 2))).toEqual([['opencode', 'acp'], ['opencode', 'serve']]);
    for (const { write, cwd } of asked_) {
      expect(cwd).toBe(join(dir, 'ws'));
      const data = process.env.XDG_DATA_HOME ?? join(home, '.local', 'share');
      for (const place of [join(dir, 'ws'), join(home, 'demos'), join(data, 'opencode'), join(there(), 'cache'), realpathSync('/tmp')]) expect(write).toContain(place);
      // a plugin put there would run outside it
      expect(write).not.toContain(there());
    }
    expect(existsSync(join(there(), 'cache'))).toBe(true);
    s.session.close();
    await s.session.done;
  }, 60_000);

  overSsh('where its sandbox does not start, neither does the agent, and the card says why; a read-only agent runs without', async () => {
    const sandbox: Sandbox = { available: async () => true, start: () => Promise.reject(new Error('The sandbox did not start')) };
    const s = start('hello', { sandbox });
    await s.session.done;
    expect(s.events).toEqual([{ type: 'error', message: 'The sandbox did not start' }]);
    expect(asked()).toEqual([]);
    const t = start('hello', { sandbox, readOnly: true });
    await t.turns(1);
    expect(t.texts()).toEqual(['echo: hello']);
    t.session.close();
    await t.session.done;
  }, 60_000);

  overSsh('on a host without a sandbox, an agent that may write starts only once the owner lets it run without one there', async () => {
    const hosts: (string | null)[] = [];
    const s = start('hello', { withoutSandbox: (host) => (hosts.push(host), false) });
    await s.session.done;
    expect(s.events).toHaveLength(1);
    expect(opencodeSandboxMissing((s.events[0] as { message: string }).message)).toEqual({ host: name });
    expect(hosts).toEqual([name]);
    expect(asked()).toEqual([]);
  }, 30_000);

  overSsh('a host without OpenCode, or with one too old, says so', async () => {
    // the stand-in's host is this machine: an opencode on its PATH would be found
    writeFileSync(join(home, '.local', 'bin', 'opencode'), '#!/bin/sh\nexit 127\n', { mode: 0o755 });
    const s = start('hello');
    await s.session.done;
    expect(s.events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining(`OpenCode is not installed on ${name}`) });
    install('FAKE_OPENCODE_VERSION=1.19.6 ');
    const t = start('hello');
    await t.session.done;
    expect(t.events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('OpenCode 1.19.6 is too old') });
    expect(asked()).toEqual([]);
  }, 60_000);
});

describe('OpenCode on a host for the menus', () => {
  overSsh('is looked at there: its version where Obeya runs agents on it; null where it is missing or too old', async () => {
    expect(await opencodeOn(host)).toEqual({ version: '2.4.4', loggedIn: true });
    install('FAKE_OPENCODE_VERSION=1.19.6 ');
    expect(await opencodeOn(host)).toBeNull();
    writeFileSync(join(home, '.local', 'bin', 'opencode'), '#!/bin/sh\nexit 127\n');
    expect(await opencodeOn(host)).toBeNull();
    writeFileSync(join(dir, 'net', 'down'), '');
    await expect(opencodeOn(host)).rejects.toThrow('Connection refused');
  }, 60_000);

  overSsh("lists the host's models, a local server there under the host's name, through OpenCode's server there", async () => {
    const models = await opencodeModelsOn(host);
    expect(models.find((m) => m.id === 'ollama/qwen3-coder:30b')).toEqual({ id: 'ollama/qwen3-coder:30b', efforts: [], provider: { id: 'ollama', name: 'Ollama', local: 'localhost:11434', host: name } });
    expect(models.find((m) => m.id === 'openrouter/deepseek/deepseek-v4.1-flash')).toMatchObject({ name: 'DeepSeek V4.1 Flash', provider: { id: 'openrouter', name: 'OpenRouter' } });
    expect(models).toHaveLength(5);
    // the server there ended with the listing
    expect(readdirSync(join(dir, 'net')).includes('forwards')).toBe(true);
  }, 60_000);

  overSsh('the Configuration offers them beside this machine’s once the host was looked at, and says whether it has a sandbox', async () => {
    // a system without one
    writeFileSync(join(home, '.local', 'bin', 'uname'), '#!/bin/sh\necho FreeBSD\n', { mode: 0o755 });
    const harnesses = new Harnesses({
      cwd: '/tmp',
      claude: async () => null,
      codex: async () => null,
      gemini: async () => null,
      opencode: async () => ({ version: '2.4.4', loggedIn: true }),
      opencodeModels: async () => [{ id: 'ollama/qwen3:8b', efforts: [], provider: { id: 'ollama', name: 'Ollama', local: 'localhost:11434' } }],
      hosts: () => [hostOpencode(host)],
    });
    await harnesses.refresh();
    harnesses.lookAtHosts();
    let view = (await harnesses.view()).find((h) => h.id === 'opencode')!;
    await until(async () => (view = (await harnesses.view()).find((h) => h.id === 'opencode')!).models.length > 1, 20_000);
    const groups = providerGroups(modelChoices(view).filter((c) => c.value !== 'default'));
    expect(groups.map((g) => [g.provider.host ?? '', g.provider.local ?? g.provider.name, g.models.map((m) => m.value)])).toEqual([
      ['', 'localhost:11434', ['ollama/qwen3:8b']],
      [name, 'localhost:11434', ['ollama/qwen3-coder:30b']],
      ['', 'OpenCode Zen', ['opencode/big-pickle']],
      ['', 'OpenRouter', ['openrouter/nvidia/nemotron-3-ultra:free', 'openrouter/openrouter/auto', 'openrouter/deepseek/deepseek-v4.1-flash']],
    ]);
    expect(view.hosts).toEqual([{ name, version: '2.4.4', sandboxed: false }]);
  }, 60_000);
});

test("a host's models join this machine's: its local servers under the host, its cloud models once, this machine's default alone", () => {
  const here = [
    { id: 'ollama/qwen3:8b', efforts: [], provider: { id: 'ollama', name: 'Ollama', local: 'localhost:11434' } },
    { id: 'opencode/big-pickle', efforts: [], provider: { id: 'opencode', name: 'OpenCode Zen' }, isDefault: true as const },
  ];
  const box = [
    { id: 'ollama/qwen3:8b', efforts: [], provider: { id: 'ollama', name: 'Ollama', local: 'localhost:11434', host: 'gpu' } },
    { id: 'opencode/big-pickle', efforts: [], provider: { id: 'opencode', name: 'OpenCode Zen' } },
    { id: 'anthropic/claude-x', efforts: [], provider: { id: 'anthropic', name: 'Anthropic' }, isDefault: true as const },
  ];
  expect(withHostModels(here, [box])).toEqual([
    ...here,
    { id: 'ollama/qwen3:8b', efforts: [], provider: { id: 'ollama', name: 'Ollama', local: 'localhost:11434', host: 'gpu' } },
    { id: 'anthropic/claude-x', efforts: [], provider: { id: 'anthropic', name: 'Anthropic' } },
  ]);
});

overSsh('where a path there really leads is asked there: links followed, the rest as written', async () => {
  const away = join(dir, 'away');
  mkdirSync(away);
  symlinkSync(away, join(dir, 'ws', 'out'));
  symlinkSync(join(away, 'later.txt'), join(dir, 'ws', 'later.txt'));
  expect(await realPathsThere(host, [join(dir, 'ws', 'out', 'a', 'b'), join(dir, 'ws', 'later.txt'), join(dir, 'ws', 'new', 'x'), '/', 'line\nbreak'])).toEqual([
    join(away, 'a', 'b'),
    join(away, 'later.txt'),
    join(dir, 'ws', 'new', 'x'),
    '/',
    '',
  ]);
});
