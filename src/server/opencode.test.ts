import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { modelChoices, opencodeSandboxMissing, providerGroups } from '../core/agents';
import type { ToolCall } from './folder';
import { git } from './git';
import { Harnesses } from './harnesses';
import { localAddress, opencodeCall, opencodeModels, opencodeModelsOf, opencodeRuntime, opencodeUsage, opencodeUsageOf, PLUGIN, providersOf, smallModelOf } from './opencode';
import type { AgentEvent, AgentSession, AgentSpec, PermissionAnswer, PermissionRequest } from './runtime';
import { WAIT_REFUSED } from './shell';
import { osSandbox, type Sandbox } from './sandbox';
import { gitRepo, IN_SANDBOX, PATIENCE, removeDir, until } from './testing';

const FAKE = join(import.meta.dir, 'fixtures', 'fake-opencode.ts');
/** Whether this machine's sandbox starts here: not within another (an agent's, running these tests). */
const sandboxWorks = osSandbox.available().then(async (has) => has && (await osSandbox.start({ argv: ['true'], write: [], cwd: tmpdir(), env: process.env }).then(({ ended }) => (ended(), true), () => false)));
const dirs: string[] = [];
const sessions: AgentSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) s.close();
  for (const d of dirs.splice(0)) await removeDir(d);
});

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-opencode-'));
  dirs.push(dir);
  return dir;
};

/** A directory outside the temporary ones, which agents write to as they do to the workspace. */
const elsewhere = () => {
  const dir = realpathSync(mkdtempSync('/var/tmp/obeya-opencode-'));
  dirs.push(dir);
  return dir;
};

// the owner's own OpenCode configuration, for every test of this file: one with a local server's provider
const own = mkdtempSync(join(tmpdir(), 'obeya-opencode-own-'));
beforeAll(() => {
  mkdirSync(join(own, 'opencode'), { recursive: true });
  writeFileSync(
    join(own, 'opencode', 'opencode.jsonc'),
    '{\n  // LM Studio on this machine\n  "provider": { "lmstudio": { "options": { "baseURL": "http://localhost:1234/v1" } }, },\n  "providers": { "llama": { "endpoint": "http://localhost:8080/v1" } },\n  "disabled_providers": ["groq"],\n  "plugin": ["some-plugin"],\n  "permission": { "bash": "ask" },\n}\n',
  );
  process.env.XDG_CONFIG_HOME = own;
  process.env.OBEYA_OPENCODE = FAKE;
});

/** A machine without a sandbox: what most of these tests run on. */
const NO_SANDBOX: Sandbox = { available: async () => false, start: () => Promise.reject(new Error('there is none')) };

/** A session on the stand-in `opencode acp`, with what it reports and what OpenCode was asked. */
function start(o: Partial<AgentSpec> & { home?: string; cwd?: string; context?: number; sandbox?: Sandbox; withoutSandbox?: (host: string | null) => boolean; pluginWaitMs?: number } = {}, first?: string) {
  const home = o.home ?? scratch();
  const cwd = o.cwd ?? join(home, 'work');
  mkdirSync(cwd, { recursive: true });
  const log = join(home, `requests-${Math.random().toString(36).slice(2)}.jsonl`);
  const events: AgentEvent[] = [];
  const spec: AgentSpec = {
    cwd,
    system: 'You are a test agent.',
    tools: [{ name: 'report', description: 'A status line.', schema: { status: z.string() }, run: (a) => `shown: ${a.status}` }],
    onEvent: (e) => events.push(e),
    ...o,
    env: { OBEYA_OPENCODE: FAKE, FAKE_OPENCODE_LOG: log, ...o.env },
  };
  const runtime = opencodeRuntime({ dir: join(home, 'opencode'), writable: () => [join(home, 'demos')], localContext: async (model) => (model.startsWith('ollama/') ? o.context : undefined), pluginWaitMs: o.pluginWaitMs ?? 10_000 * PATIENCE, closeMs: 100, sandbox: o.sandbox ?? NO_SANDBOX, withoutSandbox: o.withoutSandbox ?? (() => true) });
  const session = runtime.start(spec, first);
  sessions.push(session);
  const requests = () => {
    try {
      return readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { method: string; params: Record<string, any> });
    } catch {
      return [];
    }
  };
  const texts = () => events.flatMap((e) => (e.type === 'text' ? [e.text] : []));
  const idles = () => events.filter((e) => e.type === 'idle').length;
  /**
   * Waits for the session to have gone idle `times` times; where it does not, fails with how far it
   * came. On a busy machine longer than the 15 s a start gives OpenCode to say its version, after
   * which it goes on without: two starts there had not got further when 15 s were over, why is not
   * known (the call itself took 0.2 s at most when watched).
   */
  const idle = (times: number) =>
    until(() => idles() === times, 4500 * PATIENCE).catch((e) => {
      throw new Error(`idle ${idles()} times, not ${times}: heard ${JSON.stringify(events)}, asked ${requests().map((r) => r.method).join(', ')}`, { cause: e });
    });
  return { session, events, requests, texts, idles, idle, home, cwd };
}

describe.skipIf(process.platform === 'win32')('an OpenCode session through opencode acp', () => {
  test("starts with Obeya's instructions on the model chosen, with the nearest effort its variants take, in build mode", async () => {
    const s = start({ model: 'openrouter/deepseek/deepseek-v4.1-flash', effort: 'max' }, 'hello');
    await s.idle(1);
    expect(s.texts()).toEqual(['echo: hello']);
    const opened = s.requests().find((r) => r.method === 'session/new')!.params;
    expect(opened.cwd).toBe(s.cwd);
    // with every request, from a file of the session's own: OpenCode's ACP takes no system prompt
    const env = s.requests().find((r) => r.method === 'env')!.params;
    const [instructions] = JSON.parse(env.content).instructions as string[];
    expect(readFileSync(instructions!, 'utf8')).toBe('You are a test agent.');
    s.session.close();
    await until(() => !existsSync(instructions!));
    const set = s.requests().filter((r) => r.method === 'session/set_config_option').map((r) => [r.params.configId, r.params.value]);
    expect(set).toEqual([
      ['model', 'openrouter/deepseek/deepseek-v4.1-flash'],
      ['effort', 'xhigh'],
    ]);
    expect(s.requests().find((r) => r.method === 'session/set_mode')!.params.modeId).toBe('build');
    expect(s.events[0]).toEqual({ type: 'session', id: 'opencode:ses_1', model: 'openrouter/deepseek/deepseek-v4.1-flash', effort: 'xhigh' });
  });

  test("runs on Obeya's own configuration directory, with the owner's providers but not their plugins or rules, and without the repository's own", async () => {
    const home = scratch();
    const plugin = join(home, 'plugin');
    mkdirSync(join(plugin, 'skills', 'demo'), { recursive: true });
    const s = start({ home, plugins: [plugin], env: { OPENCODE_CONFIG: join(home, 'repo-config.json'), OPENCODE_CONFIG_PROJECT_DISABLE: '0' } }, 'hello');
    await s.idle(1);
    const env = s.requests().find((r) => r.method === 'env')!.params;
    expect(env.configDir).toBe(join(home, 'opencode'));
    expect(env.projectConfig).toBe('1');
    expect(env.projectConfigToo).toBe('1');
    // a configuration file named in Obeya's environment is not read either
    expect(env.configFile).toBeUndefined();
    expect(JSON.parse(env.content).mcp.obeya).toMatchObject({ type: 'remote', codemode: false, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/\S+$/) });
    const config = JSON.parse(readFileSync(join(home, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.provider).toEqual({ lmstudio: { options: { baseURL: 'http://localhost:1234/v1' } } });
    expect(config.providers).toEqual({ llama: { endpoint: 'http://localhost:8080/v1' } });
    expect(config.disabled_providers).toEqual(['groq']);
    expect(config.plugin).toBeUndefined();
    expect(config.permission).toEqual({ question: 'deny' });
    expect(config.skills).toEqual([join(plugin, 'skills')]);
    expect(readFileSync(join(home, 'opencode', 'plugins', 'obeya.js'), 'utf8')).toBe(PLUGIN);
  });

  test("OpenCode's own default runs a group that chose none, a model without variants with no effort", async () => {
    const s = start({ effort: 'high' }, 'hello');
    await s.idle(1);
    expect(s.requests().filter((r) => r.method === 'session/set_config_option').map((r) => [r.params.configId, r.params.value])).toEqual([['effort', 'high']]);
    expect(s.events[0]).toEqual({ type: 'session', id: 'opencode:ses_1', model: 'opencode/big-pickle', effort: 'high' });
    const t = start({ model: 'ollama/qwen3-coder:30b', effort: 'high' }, 'hello');
    await t.idle(1);
    expect(t.requests().filter((r) => r.method === 'session/set_config_option').map((r) => r.params.configId)).toEqual(['model']);
    expect(t.events[0]).toEqual({ type: 'session', id: 'opencode:ses_1', model: 'ollama/qwen3-coder:30b' });
  });

  test('a model OpenCode does not offer fails the start, rather than run on its own choice', async () => {
    const s = start({ model: 'openrouter/gone/model' }, 'hello');
    await until(() => s.events.some((e) => e.type === 'error'));
    expect(s.events.find((e) => e.type === 'error')).toMatchObject({ message: expect.stringContaining('does not offer the model openrouter/gone/model') });
    expect(s.requests().some((r) => r.method === 'session/prompt')).toBe(false);
  });

  test("calls Obeya's tools through their MCP server, named as on every harness, with what changed meanwhile", async () => {
    let updates = 0;
    const s = start({ contextUpdate: () => (updates++ === 0 ? 'The owner wrote meanwhile.' : undefined) }, 'tool report {"status":"half done"}');
    await s.idle(1);
    expect(s.events.find((e) => e.type === 'tool')).toEqual({ type: 'tool', name: 'mcp__obeya__report', input: { status: 'half done' } });
    expect(s.texts()).toEqual(['tool said: shown: half done\n\nThe owner wrote meanwhile.']);
  });

  test("the owner's words come to OpenCode as a message of theirs after the step, apart from Obeya's news", async () => {
    let news: string | undefined = 'A decision was recorded.';
    let words: { text: string; images: string[] } | undefined = { text: '30 days, not 14.', images: [] };
    const s = start({ contextUpdate: () => [news, (news = undefined)][0], ownersWords: () => [words, (words = undefined)][0] }, 'tool report {"status":"half done"}');
    await s.idle(2);
    // sent to steer the turn the tool ran in; the fake has no turn to take it there, so the next turn has them
    expect(s.requests().find((r) => r.method === '_session/steering')?.params.prompt).toEqual([{ type: 'text', text: '30 days, not 14.' }]);
    expect(s.texts()).toEqual(['tool said: shown: half done\n\nA decision was recorded.', 'echo: 30 days, not 14.']);
    // after a command, the news follows the words as a message of its own
    words = { text: 'Use 30.', images: [] };
    news = 'Another decision.';
    s.session.send('run echo hi');
    await until(() => s.texts().join('\n').includes('Another decision.'));
    const after = s.texts().slice(2).join('\n');
    expect(after).toStartWith('ran: hi\necho: Use 30.');
    expect(after.indexOf('Use 30.')).toBeLessThan(after.indexOf('Another decision.'));
  });

  test('a resumed session goes on by its id, with its mode set again, moved to the workspace it resumes in', async () => {
    const s = start({ resume: 'opencode:ses_7' }, 'hello');
    await s.idle(1);
    expect(s.requests().find((r) => r.method === 'session/resume')!.params.sessionId).toBe('ses_7');
    // it lived elsewhere: its commands would have run there
    expect(s.requests().filter((r) => r.method === 'move')).toEqual([{ method: 'move', params: { sessionID: 'ses_7', directory: s.cwd } }]);
    expect(s.requests().findIndex((r) => r.method === 'move')).toBeLessThan(s.requests().findIndex((r) => r.method === 'session/resume'));
    expect(s.requests().some((r) => r.method === 'session/new')).toBe(false);
    expect(s.requests().find((r) => r.method === 'session/set_mode')!.params.modeId).toBe('build');
    expect(s.events[0]).toMatchObject({ type: 'session', id: 'opencode:ses_7' });
  });

  test('a session resumed where it lives stays there', async () => {
    const home = scratch();
    const cwd = join(home, 'work');
    const s = start({ home, cwd, resume: 'opencode:ses_8', env: { FAKE_OPENCODE_SESSION_DIR: cwd } }, 'hello');
    await s.idle(1);
    expect(s.requests().some((r) => r.method === 'move')).toBe(false);
  });

  test('an OpenCode older than 2 runs no agent: it would not run Obeya\'s plugin', async () => {
    const s = start({ env: { FAKE_OPENCODE_VERSION: '1.19.6' } }, 'hello');
    await until(() => s.events.some((e) => e.type === 'error'));
    expect(s.events.find((e) => e.type === 'error')).toMatchObject({ message: expect.stringContaining('OpenCode 1.19.6 is too old') });
    expect(s.requests()).toEqual([]);
  });

  test("an OpenCode that did not load Obeya's plugin runs no agent: nothing would check what it runs", async () => {
    const s = start({ pluginWaitMs: 100, env: { FAKE_OPENCODE_NO_PLUGIN: '1' } }, 'hello');
    await until(() => s.events.some((e) => e.type === 'error'));
    expect(s.events.find((e) => e.type === 'error')).toMatchObject({ message: expect.stringContaining("Obeya's plugin did not load in OpenCode") });
    expect(s.requests().some((r) => r.method === 'session/prompt')).toBe(false);
  });

  test.skipIf(IN_SANDBOX)('writing inside the workspace runs; outside it, or through a link that leads there, the file tool is refused and the agent reads why', async () => {
    const s = start({}, 'write notes.txt one');
    await s.idle(1);
    expect(readFileSync(join(s.cwd, 'notes.txt'), 'utf8')).toBe('one');
    const away = elsewhere();
    const outside = join(away, 'elsewhere.txt');
    s.session.send(`write ${outside} two`);
    await s.idle(2);
    expect(s.texts()[1]).toStartWith(`denied: Obeya refuses writing outside your workspace (${away}/*)`);
    expect(s.events).toContainEqual({ type: 'denied', name: 'Write', input: { file_path: outside }, by: 'workspace' });
    // a link to a directory, and one to a file not there yet
    symlinkSync(away, join(s.cwd, 'out'));
    symlinkSync(join(away, 'later.txt'), join(s.cwd, 'later.txt'));
    s.session.send('write out/x.txt sneaked');
    await s.idle(3);
    s.session.send('write later.txt sneaked');
    await s.idle(4);
    for (const refused of s.texts().slice(2)) expect(refused).toStartWith('denied: Obeya refuses writing outside your workspace');
    expect(readdirSync(away)).toEqual([]);
  });

  test("the demo directory and a worktree's git directory are written to as the workspace is", async () => {
    const home = scratch();
    const repo = gitRepo(join(home, 'repo'));
    const worktree = join(home, 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'card', worktree);
    const s = start({ home, cwd: worktree }, `write ${join(home, 'demos', 'demo.txt')} take`);
    await s.idle(1);
    expect(s.texts()).toEqual([`wrote ${join(home, 'demos', 'demo.txt')}`]);
    s.session.send(`write ${join(realpathSync(repo), '.git', 'obeya-probe')} x`);
    await s.idle(2);
    expect(s.texts()[1]).toStartWith('wrote ');
  });

  test("commands run, but a long wait in the foreground, and OpenCode's own question tool: the agent reads why", async () => {
    const s = start({}, 'run echo fine');
    await s.idle(1);
    expect(s.texts()).toEqual(['ran: fine']);
    expect(s.events).toContainEqual({ type: 'tool', name: 'Bash', input: { command: 'echo fine' } });
    s.session.send('run sleep 600');
    await s.idle(2);
    expect(s.texts()[1]).toBe(`denied: ${WAIT_REFUSED}`);
    expect(s.events).toContainEqual({ type: 'denied', name: 'Bash', input: { command: 'sleep 600' }, by: 'obeya' });
    s.session.send('question');
    await s.idle(3);
    expect(s.texts()[2]).toContain("Ask the owner through Obeya's ask tool");
  });

  test("in the machine's sandbox, a command writes nothing outside the workspace and the places there for it", async () => {
    if (!(await sandboxWorks)) return;
    const home = scratch();
    const away = join(elsewhere(), 'out.txt');
    const s = start({ home, sandbox: osSandbox }, `run echo in > in.txt; echo demo > ${join(home, 'demos', 'd.txt')}; echo out > ${away}; cat in.txt`);
    await s.idle(1);
    expect(s.texts()).toEqual(['ran: in']);
    expect(readFileSync(join(home, 'demos', 'd.txt'), 'utf8')).toBe('demo\n');
    expect(existsSync(away)).toBe(false);
  });

  test('where the sandbox does not start, neither does the agent, and the card says why', async () => {
    const s = start({ sandbox: { available: async () => true, start: () => Promise.reject(new Error('The sandbox did not start')) } }, 'hello');
    await until(() => s.events.some((e) => e.type === 'error'));
    expect(s.events).toEqual([{ type: 'error', message: 'The sandbox did not start' }]);
    expect(s.requests()).toEqual([]);
  });

  test('on a machine without a sandbox, an agent that may write starts only once the owner lets it run without one there', async () => {
    const asked: (string | null)[] = [];
    const s = start({ withoutSandbox: (host) => (asked.push(host), false) }, 'hello');
    await until(() => s.events.some((e) => e.type === 'error'));
    const message = (s.events.find((e) => e.type === 'error') as { message: string }).message;
    expect(opencodeSandboxMissing(message)).toEqual({ host: null });
    expect(asked).toEqual([null]);
    expect(s.requests()).toEqual([]);
    // one that only reads needs no sandbox
    const r = start({ readOnly: true, withoutSandbox: () => false }, 'hello');
    await r.idle(1);
    expect(r.texts()).toEqual(['echo: hello']);
  });

  test('a command the settings ask before waits for the owner’s word, asked for once', async () => {
    const asked: PermissionRequest[] = [];
    let word: (a: PermissionAnswer) => void = () => {};
    const s = start({ askBefore: () => ['git push'], askOwner: (r) => (asked.push(r), new Promise((done) => (word = done))) }, 'run echo a && echo git push; true git push || git push --dry-run');
    await until(() => asked.length === 1);
    expect(asked).toEqual([{ name: 'Bash', input: { command: 'echo a && echo git push; true git push || git push --dry-run' }, before: 'git push' }]);
    expect(s.idles()).toBe(0);
    word({ allow: true });
    await s.idle(1);
    expect(s.texts()[0]).toStartWith('ran: a');
    s.session.send('run git push');
    await until(() => asked.length === 2);
    // what the owner wrote with the refusal is a message of theirs, sent once, not part of the refusal's reason
    word({ allow: false, message: 'Not run: the owner did not allow it.', words: 'Push it tomorrow.' });
    await s.idle(3);
    expect(s.texts().slice(1)).toEqual(['denied: Not run: the owner did not allow it.', 'echo: Push it tomorrow.']);
    s.session.send('run git status');
    await s.idle(4);
    expect(asked.length).toBe(2);
  });

  test('a command the settings ask before is refused where nobody can be asked', async () => {
    const s = start({ askBefore: () => ['git push'] }, 'run git push');
    await s.idle(1);
    expect(s.texts()[0]).toContain("denied: Not run: the repository's settings ask the owner before `git push`");
    expect(s.events).toContainEqual({ type: 'denied', name: 'Bash', input: { command: 'git push' }, by: 'rule' });
  });

  test('a read-only agent runs in plan mode and without the sandbox, and is refused what does more than read', async () => {
    const s = start({ readOnly: true, tools: [], sandbox: { available: async () => true, start: () => Promise.reject(new Error('not wanted')) } }, 'run echo no');
    await s.idle(1);
    expect(s.requests().find((r) => r.method === 'session/set_mode')!.params.modeId).toBe('plan');
    expect(s.texts()).toEqual(['denied: This agent only reads: it changes no file and runs no command.']);
  });

  test('a talker runs as an agent of its own on its system prompt alone, without tools or the sandbox, its text in pieces, and can be cut off', async () => {
    const s = start({ talker: true, tools: [], system: 'Answer briefly.', model: 'openrouter/deepseek/deepseek-v4.1-flash', sandbox: { available: async () => true, start: () => Promise.reject(new Error('not wanted')) }, withoutSandbox: () => false }, 'stream Hello there');
    await s.idle(1);
    expect(s.events.flatMap((e) => (e.type === 'delta' ? [e.text] : []))).toEqual(['Hello ', 'there ']);
    const config = JSON.parse(s.requests().find((r) => r.method === 'env')!.params.content);
    expect(config.instructions).toBeUndefined();
    expect(config.mcp).toBeUndefined();
    expect(config.default_agent).toBe('obeya-talker');
    const agent = config.agent['obeya-talker'];
    expect(agent).toMatchObject({ mode: 'primary', tools: { '*': false }, permission: { '*': 'deny' } });
    expect(readFileSync(/^\{file:(.+)\}$/.exec(agent.prompt)![1]!, 'utf8')).toBe('Answer briefly.');
    expect(s.requests().find((r) => r.method === 'session/set_mode')!.params.modeId).toBe('obeya-talker');
    expect(s.requests().find((r) => r.method === 'session/set_config_option' && r.params.configId === 'effort')!.params.value).toBe('low');
    s.session.send('wait');
    await until(() => s.requests().filter((r) => r.method === 'session/prompt').length === 2);
    s.session.interrupt!();
    await s.idle(2);
    expect(s.requests().find((r) => r.method === 'session/cancel')!.params).toEqual({ sessionId: 'ses_1' });
  });

  test('a folder’s watch hears of each call before it runs and after', async () => {
    const seen: string[] = [];
    const watch = { before: async (c: ToolCall) => void seen.push(`before ${c.name} ${String(c.input.file_path ?? c.input.command)}`), after: async (c: ToolCall) => void seen.push(`after ${c.name} ${String(c.input.file_path ?? c.input.command)}`) };
    const home = scratch();
    const file = join(home, 'work', 'notes.txt');
    const s = start({ home, watch }, `write ${file} one`);
    await s.idle(1);
    expect(seen).toEqual([`before Write ${file}`, `after Write ${file}`]);
  });

  test("a message during a turn steers it, at once rather than at its end; each turn reports the session's cost as OpenCode counts it, or fails in OpenCode's words", async () => {
    const s = start({}, 'wait');
    await until(() => s.requests().filter((r) => r.method === 'session/prompt').length === 1);
    s.session.send('go on');
    await s.idle(1);
    expect(s.texts()).toEqual(['steered: go on']);
    expect(s.requests().filter((r) => r.method === '_session/steering')).toHaveLength(1);
    s.session.send('usage 1000 100000');
    await s.idle(2);
    expect(s.events).toContainEqual({ type: 'spend', session: 'opencode:ses_1', usd: 0.0123 });
    s.session.send('fail');
    await s.idle(3);
    expect(s.events.filter((e) => e.type === 'error')).toEqual([{ type: 'error', message: expect.stringContaining('OpenRouter: 401 User not found.') }]);
  });

  test('a message steered in just as the turn ended, which OpenCode keeps for the next turn, starts that turn', async () => {
    const s = start({ env: { FAKE_OPENCODE_LATE_STEER: '1' } }, 'slow');
    await until(() => s.requests().filter((r) => r.method === 'session/prompt').length === 1);
    s.session.send('go on');
    await s.idle(2);
    expect(s.texts()).toEqual(['slow done', 'echo: go on\nYour turn ended just as the message above came in: go on with it.']);
  });

  test('without steering, a message during a turn cancels it and goes in as the next', async () => {
    const s = start({ env: { FAKE_OPENCODE_NO_STEERING: '1' } }, 'wait');
    await until(() => s.requests().filter((r) => r.method === 'session/prompt').length === 1);
    s.session.send('go on');
    await s.idle(2);
    expect(s.requests().some((r) => r.method === 'session/cancel')).toBe(true);
    expect(s.events.filter((e) => e.type === 'idle')[0]).toEqual({ type: 'idle', background: 0, more: true });
    expect(s.texts()).toEqual(['echo: go on']);
  });

  test("a local server's context nearly full is told once, by the size of the requests, until it has room again; a cloud model's is not", async () => {
    // about four characters to a token
    const s = start({ model: 'ollama/qwen3-coder:30b', context: 32768 }, 'big 80000');
    await s.idle(1);
    s.session.send('big 108000');
    await s.idle(2);
    s.session.send('big 120000');
    await s.idle(3);
    expect(s.events.filter((e) => e.type === 'context')).toEqual([{ type: 'context', used: 27000, size: 32768, model: 'ollama/qwen3-coder:30b' }]);
    // compacted: room again, and told again once it nears the end
    s.session.send('big 40000');
    await s.idle(4);
    s.session.send('big 110000');
    await s.idle(5);
    expect(s.events.filter((e) => e.type === 'context')).toHaveLength(2);
    const t = start({ model: 'openrouter/deepseek/deepseek-v4.1-flash' }, 'big 990000');
    await t.idle(1);
    expect(t.events.some((e) => e.type === 'context')).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')("OpenCode's models", () => {
  test('every model it lists, with its name, provider, where it serves from, whether it is free, and the efforts it takes', async () => {
    const models = await opencodeModels(join(scratch(), 'opencode'), { ...process.env, OBEYA_OPENCODE: FAKE }, 0);
    expect(models).toEqual([
      { id: 'ollama/qwen3-coder:30b', efforts: [], provider: { id: 'ollama', name: 'Ollama', local: 'localhost:11434' } },
      { id: 'openrouter/deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', efforts: ['low', 'high', 'xhigh'], provider: { id: 'openrouter', name: 'OpenRouter' } },
      { id: 'openrouter/nvidia/nemotron-3-ultra:free', name: 'Nemotron 3 Ultra (free)', efforts: ['medium', 'high'], provider: { id: 'openrouter', name: 'OpenRouter' }, free: true },
      // a router passes on the price of the model it picks
      { id: 'openrouter/openrouter/auto', name: 'Auto Router', efforts: [], provider: { id: 'openrouter', name: 'OpenRouter' } },
      { id: 'opencode/big-pickle', name: 'Big Pickle', efforts: ['low', 'high', 'max'], provider: { id: 'opencode', name: 'OpenCode Zen' }, free: true, isDefault: true },
    ]);
  });

  test("a local server's models OpenCode finds only after it printed its list are listed too", async () => {
    const models = await opencodeModels(join(scratch(), 'opencode'), { ...process.env, OBEYA_OPENCODE: FAKE, FAKE_OPENCODE_LOCAL_LATE: '150' }, 300);
    expect(models.find((m) => m.id === 'ollama/qwen3-coder:30b')).toEqual({ id: 'ollama/qwen3-coder:30b', efforts: [], provider: { id: 'ollama', name: 'Ollama', local: 'localhost:11434' } });
    expect(models).toHaveLength(5);
  });

  test('the menu groups them: on this machine first, then the providers with free models, the free ones first in each', () => {
    const models = opencodeModelsOf(
      ['zeta/paid', 'openrouter/b-paid', 'openrouter/a-free', 'ollama/qwen3:8b'],
      {
        models: [
          { providerID: 'zeta', id: 'paid', name: 'Paid', cost: [{ input: 1, output: 2 }] },
          { providerID: 'openrouter', id: 'b-paid', name: 'B', cost: [{ input: 1, output: 2 }] },
          { providerID: 'openrouter', id: 'a-free', name: 'Z free', cost: [{ input: 0, output: 0 }] },
        ],
        providers: [
          { id: 'ollama', name: 'Ollama', settings: { baseURL: 'http://127.0.0.1:11434/v1' } },
          { id: 'openrouter', name: 'OpenRouter' },
          { id: 'zeta', name: 'Alpha Cloud' },
        ],
      },
    );
    // OpenCode's own default stands above them
    const groups = providerGroups(modelChoices({ id: 'opencode', ready: true, models }).filter((c) => c.value !== 'default'));
    expect(groups.map((g) => [g.provider.local ?? g.provider.name, g.models.map((m) => m.value)])).toEqual([
      ['localhost:11434', ['ollama/qwen3:8b']],
      ['OpenRouter', ['openrouter/a-free', 'openrouter/b-paid']],
      ['Alpha Cloud', ['zeta/paid']],
    ]);
  });

  test("OpenCode's default stands first in the menu, with the name and efforts of the model it is, also once another was chosen", () => {
    const models = opencodeModelsOf(['opencode/big-pickle', 'a/b'], { models: [{ providerID: 'opencode', id: 'big-pickle', name: 'Big Pickle', variants: [{ id: 'low' }, { id: 'max' }] }], providers: [], default: { providerID: 'opencode', id: 'big-pickle' } });
    for (const chosen of ['default', 'a/b', undefined]) expect(modelChoices({ id: 'opencode', ready: true, models }, chosen)[0]).toEqual({ value: 'default', efforts: ['low', 'max'], version: 'Big Pickle' });
  });

  test('the Configuration offers them once OpenCode is found, all of them', async () => {
    const h = new Harnesses({ cwd: '/tmp', claude: async () => null, codex: async () => null, gemini: async () => null, opencode: async () => ({ version: '2.4.4', loggedIn: true }), opencodeModels: async () => opencodeModelsOf(['a/x-1', 'a/x-2'], { models: [], providers: [] }) });
    await h.refresh();
    const view = (await h.view()).find((x) => x.id === 'opencode')!;
    expect(view).toMatchObject({ ready: true, version: '2.4.4' });
    expect(view.models.map((m) => m.id)).toEqual(['a/x-1', 'a/x-2']);
    expect(h.preferred()).toBe('opencode');
  });
});

test('a provider serving from this machine is told by its address', () => {
  expect(localAddress('http://127.0.0.1:11434/v1')).toBe('localhost:11434');
  expect(localAddress('http://localhost:1234/v1')).toBe('localhost:1234');
  expect(localAddress('https://openrouter.ai/api/v1')).toBeUndefined();
  expect(localAddress(undefined)).toBeUndefined();
});

test("OpenCode's configuration is read with its comments and trailing commas", () => {
  const config = '{ // a\n "provider": { "x": { "name": "//not [a, ]", /* b */ "models": [1,], }, }, }';
  expect(providersOf([null, config])).toEqual({ provider: { x: { name: '//not [a, ]', models: [1] } } });
});

test("OpenCode's tool calls read as Claude Code's", () => {
  expect(opencodeCall('1', 'shell', { command: 'ls' })).toEqual({ id: '1', name: 'Bash', input: { command: 'ls' } });
  expect(opencodeCall('2', 'edit', { path: '/w/a.ts' })).toEqual({ id: '2', name: 'Edit', input: { file_path: '/w/a.ts' } });
  expect(opencodeCall('3', 'obeya_report', { status: 'x' })).toEqual({ id: '3', name: 'mcp__obeya__report', input: { status: 'x' } });
});

test("Obeya's plugin refuses a permission where Obeya cannot be asked, and leaves the rest to it", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-opencode-plugin-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'obeya.mjs'), PLUGIN);
  const before = process.env.OBEYA_OPENCODE_HOOK;
  // a port nothing listens on
  process.env.OBEYA_OPENCODE_HOOK = 'http://127.0.0.1:9/none';
  try {
    const plugin = (await import(join(dir, 'obeya.mjs'))).default as { setup: (ctx: unknown) => Promise<void> };
    const hooks: Record<string, (e: Record<string, unknown>) => Promise<void>> = {};
    await plugin.setup({ tool: { hook: async (name: string, fn: never) => void (hooks[name] = fn) }, permission: { hook: async (name: string, fn: never) => void (hooks[`permission.${name}`] = fn) } });
    const asked: Record<string, unknown> = { action: 'edit', resources: ['/etc/hosts'], effect: 'allow' };
    await hooks['permission.evaluate']!(asked);
    expect(asked).toMatchObject({ effect: 'deny', message: expect.stringContaining('Obeya could not be asked') });
    const call: Record<string, unknown> = { tool: 'read', id: '1', input: {} };
    await hooks['execute.before']!(call);
    expect(call).toEqual({ tool: 'read', id: '1', input: {} });
  } finally {
    if (before === undefined) delete process.env.OBEYA_OPENCODE_HOOK;
    else process.env.OBEYA_OPENCODE_HOOK = before;
  }
});

describe('OpenCode usage limits', () => {
  const now = new Date('2026-12-17T12:00:00Z');
  const ms = (iso: string) => Date.parse(iso);
  const go = {
    rolling: { percent: 42, limited: false, resetsAt: ms('2026-12-17T14:00:00Z') },
    weekly: { percent: 85, limited: false, resetsAt: ms('2026-12-21T00:00:00Z') },
    monthly: { percent: 100, limited: true, resetsAt: ms('2027-01-05T00:00:00Z') },
  };
  const budget = { limit: 100, spent: 25, scope: 'combined', per: 'set', coverage: 'all', models: [], vendors: [], picked: false, shared: true, resetsAt: ms('2027-01-01T00:00:00Z') };

  test("OpenCode Go's five hours, week and month, and the Console's budgets", () => {
    const usage = opencodeUsageOf({ go, budgets: [budget] }, now)!;
    expect(usage.at).toBe(now.toISOString());
    expect(usage.limits).toEqual([
      { kind: 'session', group: 'session', percent: 42, resetsAt: '2026-12-17T14:00:00.000Z', windowMinutes: 300, severity: 'normal' },
      { kind: 'weekly_all', group: 'weekly', percent: 85, resetsAt: '2026-12-21T00:00:00.000Z', windowMinutes: 10_080, severity: 'warning' },
      // the month from December 5th: 31 days; held back, so used up
      { kind: 'monthly', group: 'monthly', percent: 100, resetsAt: '2027-01-05T00:00:00.000Z', windowMinutes: 31 * 1440, severity: 'critical' },
      { kind: 'budget', group: 'budget', percent: 25, resetsAt: '2027-01-01T00:00:00.000Z', dollars: { spent: 25, limit: 100 }, severity: 'normal' },
    ]);
  });

  test('a budget for some models names them; one each model has to itself shows per model that spent of it', () => {
    const some = { ...budget, coverage: 'models', vendors: ['Anthropic'], spent: 90 };
    const each = { ...budget, per: 'model', limit: 10, models: [{ name: 'GPT-5', spent: 5 }, { name: 'Kimi K2' }] };
    const limits = opencodeUsageOf({ budgets: [some, each] }, now)!.limits;
    expect(limits.map((l) => [l.scope, l.percent, l.severity])).toEqual([
      ['Anthropic', 90, 'warning'],
      ['GPT-5', 50, 'normal'],
    ]);
  });

  test('a login without Go or budgets, or no Console login, has no limits', () => {
    expect(opencodeUsageOf(null, now)).toBeNull();
    expect(opencodeUsageOf({ budgets: [] }, now)).toBeNull();
  });

  test.skipIf(process.platform === 'win32')("asked of OpenCode's own server", async () => {
    const env = { ...process.env, OBEYA_OPENCODE: FAKE };
    const usage = await opencodeUsage({ ...env, FAKE_OPENCODE_USAGE: JSON.stringify({ workspace: { id: 'wrk_1', usageURL: 'https://example.com' }, go, budgets: [] }) }).fetch();
    expect(usage!.limits.map((l) => l.kind)).toEqual(['session', 'weekly_all', 'monthly']);
    expect(await opencodeUsage(env).fetch()).toBeNull();
    await expect(opencodeUsage({ ...env, FAKE_OPENCODE_USAGE: 'fail' }).fetch()).rejects.toThrow('usage limits timed out');
  });
});

test("OpenCode's own small model: the later configuration file's over the earlier's, none where none names one", () => {
  expect(smallModelOf([null, '{ "small_model": "openrouter/~openai/gpt-luna-latest" }', null])).toBe('openrouter/~openai/gpt-luna-latest');
  expect(smallModelOf(['{ "small_model": "a/b" }', '{\n  // the fast one\n  "small_model": "c/d",\n}'])).toBe('c/d');
  expect(smallModelOf(['{ "model": "a/b" }', 'not json'])).toBeUndefined();
});
