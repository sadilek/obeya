import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { geminiLoginLost } from '../core/login';
import type { ToolCall } from './folder';
import { GeminiDir, geminiCall, geminiLogin, geminiModels, geminiModelsOf, geminiRuntime, geminiUsageOf, hooksFile, quotaResets, resolveGeminiModel } from './gemini';
import { findGemini, Harnesses } from './harnesses';
import { geminiCost } from './prices';
import type { AgentEvent, AgentSession, AgentSpec, PermissionAnswer, PermissionRequest } from './runtime';
import { WAIT_REFUSED } from './shell';
import { git } from './git';
import type { Sandbox, Sandboxed } from './sandbox';
import { gitRepo, IN_SANDBOX, removeDir, until } from './testing';

const FAKE = join(import.meta.dir, 'fixtures', 'fake-agy.ts');
const dirs: string[] = [];
const sessions: AgentSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) s.close();
  for (const d of dirs.splice(0)) await removeDir(d);
});

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-gemini-'));
  dirs.push(dir);
  return dir;
};

/** A session on the stand-in `agy acp`, with what it reports and what agy was asked. */
function start(o: Partial<AgentSpec> & { home?: string; cwd?: string; gemini?: string; sandbox?: Sandbox; demos?: string[] } = {}, first?: string) {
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
    env: { OBEYA_AGY: FAKE, FAKE_AGY_LOG: log, ...o.env },
  };
  const runtime = geminiRuntime({ dir: o.gemini ?? join(home, 'gemini'), own: join(home, 'own-gemini'), closeMs: 100, ...(o.sandbox ? { sandbox: o.sandbox } : {}), ...(o.demos ? { writable: () => o.demos! } : {}) });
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
  /** The Gemini directory agy runs this session on. */
  const own = () => requests().find((r) => r.method === 'start')!.params.geminiDir as string;
  return { session, events, requests, texts, idles, home, cwd, own };
}

describe.skipIf(process.platform === 'win32')('a Gemini session through agy acp', () => {
  test("starts with Obeya's instructions and tools, on the newest model of its family with the nearest effort it takes, in auto mode", async () => {
    const s = start({ model: 'gemini-#-neon', effort: 'max' }, 'hello');
    await until(() => s.idles() === 1);
    expect(s.texts()).toEqual(['echo: hello']);
    const opened = s.requests().find((r) => r.method === 'session/new')!.params;
    expect(opened.cwd).toBe(s.cwd);
    expect(opened._meta.antigravity.systemPrompt.append).toBe('You are a test agent.');
    expect(opened.mcpServers[0]).toMatchObject({ type: 'http', name: 'obeya', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/\S+$/) });
    const set = s.requests().filter((r) => r.method === 'session/set_config_option').map((r) => [r.params.configId, r.params.value]);
    expect(set).toEqual([
      ['model', 'gemini-4-neon'],
      ['thought_level', 'xhigh'],
    ]);
    expect(s.requests().find((r) => r.method === 'session/set_mode')!.params.modeId).toBe('auto');
    expect(s.events[0]).toEqual({ type: 'session', id: 'gemini:session-1', model: 'gemini-4-neon', effort: 'xhigh' });
    // agy runs on a directory of the session's own in Obeya's, with Obeya's hook in it, and on Obeya's application data, shared by all sessions
    expect(dirname(s.own())).toBe(join(s.home, 'gemini', 'sessions'));
    expect(s.requests().find((r) => r.method === 'start')!.params.appDataDir).toBe(join('..', '..', 'antigravity-cli'));
    expect(resolve(s.own(), join('..', '..', 'antigravity-cli'))).toBe(join(s.home, 'gemini', 'antigravity-cli'));
    expect(JSON.parse(readFileSync(join(s.own(), 'config', 'hooks.json'), 'utf8'))).toEqual(hooksFile(false));
  });

  test('a family the session lists no model of does not start, rather than run on agy’s own choice', async () => {
    const s = start({ model: 'gemini-#-argon' }, 'hello');
    await until(() => s.events.some((e) => e.type === 'error'));
    expect(s.events.find((e) => e.type === 'error')).toMatchObject({ message: expect.stringContaining('lists no model of the family Argon') });
    expect(s.requests().some((r) => r.method === 'session/prompt')).toBe(false);
  });

  test("calls Obeya's tools through their MCP server, named as on every harness, with what changed meanwhile", async () => {
    let updates = 0;
    const s = start({ contextUpdate: () => (updates++ === 0 ? 'The owner wrote meanwhile.' : undefined) }, 'tool report {"status":"half done"}');
    await until(() => s.idles() === 1);
    expect(s.events.find((e) => e.type === 'tool')).toEqual({ type: 'tool', name: 'mcp__obeya__report', input: { status: 'half done' } });
    expect(s.texts()).toEqual(['tool said: shown: half done\n\nThe owner wrote meanwhile.']);
    // the arguments are checked against the tool's schema, as on Claude Code
    s.session.send('tool report {"status":5}');
    await until(() => s.idles() === 2);
    expect(s.texts()[1]).toStartWith('tool said: Invalid arguments for report');
  });

  test("the owner's words come to agy as a message of theirs after any step, apart from Obeya's news, which goes with Obeya's tools' results", async () => {
    let news: string | undefined = 'A decision was recorded.';
    let words: { text: string; images: string[] } | undefined = { text: '30 days, not 14.', images: [] };
    const s = start({ contextUpdate: () => [news, (news = undefined)][0], ownersWords: () => [words, (words = undefined)][0] }, 'tool report {"status":"half done"}');
    await until(() => s.texts().join().includes('echo: 30 days'));
    expect(s.texts().join()).toContain('tool said: shown: half done\n\nA decision was recorded.');
    expect(s.texts().join()).not.toContain('recorded.\n\n---');
    await until(() => s.idles() === 1);
    // after a command, which carries no news of Obeya's
    words = { text: 'Use 30.', images: [] };
    news = 'Still there.';
    s.session.send('run echo hi');
    await until(() => s.idles() === 2);
    expect(s.texts().at(-1)).toContain('ran: hi');
    expect(s.texts().at(-1)).toContain('echo: Use 30.');
    expect(news).toBe('Still there.');
  });

  test("Obeya's tools called through agy's call_mcp_tool run without asking the owner, named as on every harness; another MCP server's is still the owner's question", async () => {
    const asked: PermissionRequest[] = [];
    const askOwner = async (r: PermissionRequest): Promise<PermissionAnswer> => (asked.push(r), { allow: true });
    const s = start({ askOwner }, 'mcp obeya report {"status":"half done"}');
    await until(() => s.idles() === 1);
    expect(s.texts()).toEqual(['tool said: shown: half done']);
    expect(s.events.find((e) => e.type === 'tool')).toEqual({ type: 'tool', name: 'mcp__obeya__report', input: { status: 'half done' } });
    // where agy asks all the same, Obeya allows it without the owner
    const t = start({ askOwner, env: { FAKE_AGY_ASK: 'always' } }, 'mcp obeya report {"status":"asked"}');
    await until(() => t.idles() === 1);
    expect(t.texts()).toEqual(['tool said: shown: asked']);
    expect(asked).toEqual([]);
    t.session.send('mcp github create_issue {"title":"x"}');
    await until(() => t.idles() === 2);
    expect(asked).toEqual([{ name: 'mcp__github__create_issue', input: { title: 'x' }, asker: 'Antigravity' }]);
    expect(t.texts()[1]).toBe('ran github create_issue');
    expect(t.events.filter((e) => e.type === 'tool').at(-1)).toEqual({ type: 'tool', name: 'mcp__github__create_issue', input: { title: 'x' } });
  });

  test('a resumed session gets the tools anew, from a server of its own, and its mode set again', async () => {
    const s = start({ resume: 'gemini:session-7' }, 'tool report {"status":"again"}');
    await until(() => s.idles() === 1);
    const resumed = s.requests().find((r) => r.method === 'session/resume')!.params;
    expect(resumed.sessionId).toBe('session-7');
    expect(resumed.mcpServers[0].url).toMatch(/\/mcp\//);
    expect(s.requests().some((r) => r.method === 'session/new')).toBe(false);
    expect(s.requests().find((r) => r.method === 'tools/list answered')!.params.tools).toEqual(['report']);
    expect(s.requests().find((r) => r.method === 'session/set_mode')!.params.modeId).toBe('auto');
    expect(s.events[0]).toMatchObject({ type: 'session', id: 'gemini:session-7' });
  });

  test('a long wait in the foreground is refused before it runs, and the agent reads why; a short command runs', async () => {
    const s = start({}, 'run sleep 600');
    await until(() => s.idles() === 1);
    expect(s.texts()).toEqual([`denied: ${WAIT_REFUSED}`]);
    expect(s.events).toContainEqual({ type: 'denied', name: 'Bash', input: { command: 'sleep 600' }, by: 'obeya' });
    // the hook leaves it to agy
    s.session.send('run echo fine');
    await until(() => s.idles() === 2);
    expect(s.texts()[1]).toBe('ran: fine');
    expect(s.events).toContainEqual({ type: 'tool', name: 'Bash', input: { command: 'echo fine' } });
    // what agy would ask a person is refused without anyone to ask; the next turn tells the agent
    s.session.send('bypass echo hi');
    await until(() => s.idles() === 4);
    expect(s.events).toContainEqual({ type: 'denied', name: 'Bash', input: { command: 'echo hi' }, by: 'mode' });
  });

  test('a read-only agent runs in the default mode, and is refused every tool that does more than read', async () => {
    const s = start({ readOnly: true, tools: [] }, 'run echo no');
    await until(() => s.idles() === 1);
    expect(s.requests().find((r) => r.method === 'session/set_mode')!.params.modeId).toBe('default');
    expect(s.texts()).toEqual(['denied: This agent only reads: it changes no file and runs no command.']);
    expect(s.requests().find((r) => r.method === 'session/new')!.params.mcpServers).toEqual([]);
  });

  test('a talker runs in the default mode with the least thinking, is refused every tool, says its text in pieces, and can be cut off', async () => {
    const s = start({ talker: true, tools: [], model: 'gemini-#-neon' }, 'stream Hello there');
    await until(() => s.idles() === 1);
    expect(s.events.flatMap((e) => (e.type === 'delta' ? [e.text] : []))).toEqual(['Hello ', 'there ']);
    expect(s.requests().find((r) => r.method === 'session/set_mode')!.params.modeId).toBe('default');
    expect(s.requests().filter((r) => r.method === 'session/set_config_option').map((r) => [r.params.configId, r.params.value])).toEqual([
      ['model', 'gemini-4-neon'],
      ['thought_level', 'low'],
    ]);
    s.session.send('run echo no');
    await until(() => s.idles() === 2);
    expect(s.texts().at(-1)).toBe('denied: You have no tools here: answer in words alone.');
    s.session.send('wait');
    await until(() => s.requests().filter((r) => r.method === 'session/prompt').length === 3);
    s.session.interrupt!();
    await until(() => s.idles() === 3);
    expect(s.requests().find((r) => r.method === 'session/cancel')!.params).toEqual({ sessionId: 'session-1' });
  });

  test('a folder’s watch hears of each call before it runs and after', async () => {
    const seen: string[] = [];
    const watch = { before: async (c: ToolCall) => void seen.push(`before ${c.name} ${String(c.input.file_path ?? c.input.command)}`), after: async (c: ToolCall) => void seen.push(`after ${c.name} ${String(c.input.file_path ?? c.input.command)}`) };
    const home = scratch();
    const file = join(home, 'work', 'notes.txt');
    const s = start({ home, watch }, `write ${file} one`);
    await until(() => s.idles() === 1);
    expect(readFileSync(file, 'utf8')).toBe('one');
    expect(seen).toEqual([`before Write ${file}`, `after Write ${file}`]);
  });

  test("what agy leaves to a person is the owner's question; a refusal reaches the agent with the next turn", async () => {
    const asked: unknown[] = [];
    let allow = true;
    const s = start({ askOwner: async (r) => (asked.push(r), allow ? { allow: true } : { allow: false, message: 'not now' }) }, 'bypass echo hi');
    await until(() => s.idles() === 1);
    expect(asked).toEqual([{ name: 'Bash', input: { command: 'echo hi' }, asker: 'Antigravity' }]);
    expect(s.texts()).toEqual(['ran']);
    allow = false;
    s.session.send('bypass rm -r build');
    // agy ends the turn without a word; the next turn tells the agent, without the owner writing
    await until(() => s.idles() === 3);
    expect(s.events.filter((e) => e.type === 'idle')[1]).toEqual({ type: 'idle', background: 0, more: true });
    const prompts = s.requests().filter((r) => r.method === 'session/prompt');
    expect(prompts[2]!.params.prompt[0].text).toBe('The owner refused `rm -r build`: not now. Go on without it.');
  });

  test("Codex run in a sandbox of its own (a review) is no question for the owner; one its sandbox does not confine still is", async () => {
    const asked: PermissionRequest[] = [];
    const home = scratch();
    const codexHome = join(home, 'codex');
    mkdirSync(codexHome);
    const s = start({ home, env: { CODEX_HOME: codexHome }, askOwner: async (r) => (asked.push(r), { allow: true }) }, 'bypass codex exec "Review the uncommitted changes" 2>&1 | tail -40');
    await until(() => s.idles() === 1);
    expect(asked).toEqual([]);
    expect(s.texts()).toEqual(['ran']);
    s.session.send('bypass codex exec --dangerously-bypass-approvals-and-sandbox "Fix it"');
    await until(() => s.idles() === 2);
    expect(asked.map((r) => r.input.command)).toEqual(['codex exec --dangerously-bypass-approvals-and-sandbox "Fix it"']);
    // the owner's configuration runs Codex unconfined: only a sandbox the command names confines it
    writeFileSync(join(codexHome, 'config.toml'), 'sandbox_mode = "danger-full-access"\n');
    s.session.send('bypass codex exec "Review"');
    await until(() => s.idles() === 3);
    s.session.send('bypass codex exec -s read-only "Review"');
    await until(() => s.idles() === 4);
    expect(asked.map((r) => r.input.command)).toEqual(['codex exec --dangerously-bypass-approvals-and-sandbox "Fix it"', 'codex exec "Review"']);
  });

  // its configuration, where the launcher lies, out of where the sandbox writes (the temporary directory): /var/tmp, which Obeya's sandbox does not let these tests write
  test.skipIf(IN_SANDBOX)("the work's own code (checks, tests, a skill's or a demo's scripts) runs in Obeya's sandbox, without agy's or a question; anything else stays agy's", async () => {
    const asked: PermissionRequest[] = [];
    const started: Sandboxed[] = [];
    let ended = 0;
    // a sandbox that says where it lets the command write before running it
    const sandbox: Sandbox = {
      available: async () => true,
      start: async (what) => (started.push(what), { argv: ['bash', '-c', `echo "in the sandbox, writing ${what.write.join(' ')}:"; ${what.argv.map((a) => `'${a}'`).join(' ')}`], ended: () => void ended++ }),
    };
    const home = scratch();
    const plugin = join(home, 'plugin');
    mkdirSync(join(plugin, 'skills', 'browser', 'lib'), { recursive: true });
    writeFileSync(join(plugin, 'skills', 'browser', 'lib', 'browser.ts'), 'console.log("browser")\n');
    const demos = join(home, 'demos');
    const away = realpathSync(mkdtempSync('/var/tmp/obeya-gemini-'));
    dirs.push(away);
    // reached through a link where the sandbox writes, which a command could point elsewhere
    const gemini = join(home, 'gemini-link');
    symlinkSync(away, gemini);
    const s = start({ home, gemini, sandbox, demos: [demos], plugins: [plugin], checks: () => ['echo checked'], askOwner: async (r) => (asked.push(r), { allow: false, message: '' }) }, 'run echo checked all 2>&1 | tail -5');
    await until(() => s.idles() === 1);
    expect(s.texts()).toEqual([expect.stringMatching(/^ran: in the sandbox, writing .*:\nchecked all$/)]);
    // through the session's launcher, which agy names the command by: the command, then the launcher in its configuration, by its real path
    expect(s.own().startsWith(gemini)).toBe(true);
    const launcher = join(realpathSync(s.own()), 'config', 'sandboxed.sh');
    expect(s.requests().find((r) => r.method === 'hook overwrite')!.params).toEqual({ CommandLine: `OBEYA_RUN='echo checked all 2>&1 | tail -5' bash '${launcher}'`, BypassSandbox: true });
    // where agy's sandbox lets the session write: the workspace, the temporary and the demo directory, /tmp
    expect(started).toEqual([{ argv: ['bash', '-c', 'eval "$OBEYA_RUN"'], write: expect.arrayContaining([s.cwd, tmpdir(), demos, '/tmp']), cwd: s.cwd, env: { TMPDIR: tmpdir() } }]);
    // asked to bypass agy's sandbox: no question, Obeya's sandbox instead
    s.session.send(`bypass cd ${demos} && GIT_EDITOR=true node ${join(plugin, 'skills', 'browser', 'lib', 'browser.ts')} open about:blank`);
    await until(() => s.idles() === 2);
    expect(asked).toEqual([]);
    expect(s.texts()[1]).toStartWith('ran: in the sandbox');
    // anything else is agy's to decide, and its reviewer's
    s.session.send('bypass curl -s https://example.com');
    // refused, and the next turn tells the agent
    await until(() => s.idles() === 4);
    expect(asked.map((r) => r.input.command)).toEqual(['curl -s https://example.com']);
    s.session.send('run echo unchecked');
    await until(() => s.idles() === 5);
    expect(s.texts().at(-1)).toBe('ran: unchecked');
    // one launcher for the session, whose sandbox ends with it
    expect(started).toHaveLength(1);
    expect(ended).toBe(0);
    s.session.close();
    await s.session.done;
    expect(ended).toBe(1);
  });

  test.skipIf(IN_SANDBOX)("a session that ends while Obeya's sandbox starts ends what it started", async () => {
    let starting = 0;
    let ended = 0;
    let release = () => {};
    const sandbox: Sandbox = {
      available: async () => true,
      start: async (what) => (starting++, await new Promise<void>((r) => (release = r)), { argv: what.argv, ended: () => void ended++ }),
    };
    const gemini = realpathSync(mkdtempSync('/var/tmp/obeya-gemini-'));
    dirs.push(gemini);
    const s = start({ gemini, sandbox, checks: () => ['echo checked'] }, 'run echo checked');
    await until(() => starting === 1);
    s.session.close();
    await s.session.done;
    expect(ended).toBe(0);
    release();
    await until(() => ended === 1);
  });

  test("where Obeya's sandbox could rewrite the session's launcher, every command stays in agy's sandbox: the next would run outside both", async () => {
    let started = 0;
    const sandbox: Sandbox = { available: async () => true, start: async (what) => (started++, { argv: what.argv, ended: () => {} }) };
    // the session's configuration lies in the temporary directory, which the sandbox writes
    const s = start({ sandbox, checks: () => ['echo checked'] }, 'run echo checked');
    await until(() => s.idles() === 1);
    expect(s.texts()).toEqual(['ran: checked']);
    expect(started).toBe(0);
    expect(s.requests().some((r) => r.method === 'hook overwrite')).toBe(false);
  });

  test("a stranger's code under review stays in agy's sandbox, which keeps it from the network and from reading beyond the workspace", async () => {
    let started = 0;
    const sandbox: Sandbox = { available: async () => true, start: async (what) => (started++, { argv: what.argv, ended: () => {} }) };
    const s = start({ untrusted: true, sandbox, checks: () => ['echo checked'] }, 'run echo checked');
    await until(() => s.idles() === 1);
    expect(s.texts()).toEqual(['ran: checked']);
    expect(started).toBe(0);
    expect(s.requests().some((r) => r.method === 'hook overwrite')).toBe(false);
  });

  test('a command the settings ask before waits for the owner, and runs or is refused with their word', async () => {
    const asked: PermissionRequest[] = [];
    let word: (a: PermissionAnswer) => void = () => {};
    const s = start({ askBefore: () => ['echo publish'], askOwner: (r) => (asked.push(r), new Promise((done) => (word = done))) }, 'run echo a && echo publish');
    await until(() => asked.length === 1);
    expect(asked).toEqual([{ name: 'Bash', input: { command: 'echo a && echo publish' }, before: 'echo publish' }]);
    expect(s.idles()).toBe(0);
    word({ allow: true });
    await until(() => s.idles() === 1);
    expect(s.texts()[0]).toStartWith('ran: a');
    s.session.send('run echo publish');
    await until(() => asked.length === 2);
    // what the owner wrote with the refusal is a message of theirs, not part of the refusal's reason
    word({ allow: false, message: 'Not run: the owner did not allow it.', words: 'Publish it tomorrow.' });
    await until(() => s.idles() === 2);
    // the message steers the turn the refusal is in, which says both
    expect(s.texts().at(-1)).toContain('denied: Not run: the owner did not allow it.');
    expect(s.texts().at(-1)).toContain('echo: Publish it tomorrow.');
    expect(s.texts().at(-1)).not.toContain('allow it.\n\nPublish');
    // agy does not ask again about one the owner allowed as the settings asked
    s.session.send('bypass echo publish');
    await until(() => asked.length === 3);
    word({ allow: true });
    await until(() => s.idles() === 3);
    expect(s.texts().at(-1)).toBe('ran');
    expect(asked).toHaveLength(3);
  });

  test('a used-up quota stops the turn until the window that ran out resets, as agy reports it', async () => {
    const s = start({ env: { FAKE_AGY_FIVE_HOURS: '0' } }, 'quota');
    await until(() => s.idles() === 1);
    expect(s.events.find((e) => e.type === 'error')).toEqual({ type: 'error', message: expect.stringContaining('RESOURCE_EXHAUSTED'), limit: { resetsAt: Date.parse('2030-01-01T15:00:00Z') } });
  });

  test("a message during a turn steers it; each turn reports the session's cost so far, its tokens at Google's list prices; a missing login says so, for the card to offer logging in again", async () => {
    const s = start({}, 'wait');
    await until(() => s.requests().filter((r) => r.method === 'session/prompt').length === 1);
    s.session.send('go on');
    await until(() => s.idles() === 1);
    expect(s.texts()).toEqual(['steered: go on']);
    s.session.send('costly');
    await until(() => s.idles() === 2);
    const spend = s.events.filter((e) => e.type === 'spend').at(-1) as { usd: number; session: string };
    expect(spend.session).toBe('gemini:session-1');
    // 100,000 uncached at $3, 900,000 cached at $0.15, 10,000 out at $15 per million
    expect(spend.usd).toBeCloseTo(0.585, 6);
    s.session.send('unauthorized');
    await until(() => s.idles() === 3);
    const error = s.events.find((e) => e.type === 'error') as { message: string };
    expect(geminiLoginLost(error.message)).toEqual({ host: null });
  });

  test("a repository without AGENTS.md or GEMINI.md brings its CLAUDE.md with the instructions; one with them, agy reads itself", async () => {
    const home = scratch();
    const cwd = gitRepo(join(home, 'repo'), { 'CLAUDE.md': 'Use tabs.\n' });
    const s = start({ home, cwd }, 'hello');
    await until(() => s.idles() === 1);
    expect(s.requests().find((r) => r.method === 'session/new')!.params._meta.antigravity.systemPrompt.append).toBe("You are a test agent.\n\nThe repository's CLAUDE.md:\n\nUse tabs.");
    writeFileSync(join(cwd, 'AGENTS.md'), 'Use spaces.\n');
    const t = start({ home, cwd }, 'hello');
    await until(() => t.idles() === 1);
    expect(t.requests().find((r) => r.method === 'session/new')!.params._meta.antigravity.systemPrompt.append).toBe('You are a test agent.');
  });

  test("a repository whose commands wait for the owner's trust and that brings Antigravity hooks of its own does not start", async () => {
    const home = scratch();
    const cwd = join(home, 'work');
    mkdirSync(join(cwd, '.agents'), { recursive: true });
    writeFileSync(join(cwd, '.agents', 'hooks.json'), '{}');
    const s = start({ home, cwd, untrusted: true }, 'hello');
    await until(() => s.events.some((e) => e.type === 'error'));
    expect(s.events.find((e) => e.type === 'error')).toMatchObject({ message: expect.stringContaining('.agents/hooks.json') });
    expect(s.requests()).toEqual([]);
  });

  test("the sandbox lets the agent write a worktree's git directory and read the git configuration, by their real paths too, while it runs", async () => {
    const home = scratch();
    const repo = gitRepo(join(home, 'repo'));
    const worktree = join(home, 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'card', worktree);
    const s = start({ home, cwd: worktree }, 'hello');
    await until(() => s.idles() === 1);
    const project = join(s.own(), 'config', 'projects', 'default-cli-project.json');
    const allow: string[] = JSON.parse(readFileSync(project, 'utf8')).permissionGrants.permissionGrants.allow;
    expect(allow).toContain(`write_file(${join(realpathSync(repo), '.git')})`);
    expect(allow).toContain(`write_file(${tmpdir()})`);
    // agy matches grants against real paths: the temporary directory by its own too (/private/var/… on macOS)
    expect(allow).toContain(`write_file(${realpathSync(tmpdir())})`);
    expect(allow.some((a) => /^read_file\(.*\.gitconfig\)$/.test(a)) || !existsSync(join(process.env.HOME!, '.gitconfig'))).toBe(true);
    // the session's grants go as it ends, with its directory
    s.session.close();
    await s.session.done;
    expect(existsSync(s.own())).toBe(false);
  });

  test('sessions running at once each have only their own grants, and one that ends takes its own along', async () => {
    const home = scratch();
    const a = start({ home, cwd: join(home, 'a'), dirs: [join(home, 'a-extra')] }, 'hello');
    const b = start({ home, cwd: join(home, 'b'), dirs: [join(home, 'b-extra')] }, 'hello');
    await until(() => a.idles() === 1 && b.idles() === 1);
    expect(a.own()).not.toBe(b.own());
    const allow = (s: typeof a) => JSON.parse(readFileSync(join(s.own(), 'config', 'projects', 'default-cli-project.json'), 'utf8')).permissionGrants.permissionGrants.allow as string[];
    expect(allow(a)).toContain(`write_file(${join(home, 'a-extra')})`);
    expect(allow(a).join()).not.toContain('b-extra');
    expect(allow(b)).toContain(`write_file(${join(home, 'b-extra')})`);
    expect(allow(b).join()).not.toContain('a-extra');
    a.session.close();
    await a.session.done;
    expect(existsSync(a.own())).toBe(false);
    expect(allow(b)).toContain(`write_file(${join(home, 'b-extra')})`);
    // a read-only agent gets nothing to write
    const r = start({ home, readOnly: true, tools: [] }, 'hello');
    await until(() => r.idles() === 1);
    expect(allow(r).filter((g) => g.startsWith('write_file('))).toEqual([]);
  });

  test("the owner's own global rules and MCP servers come along into Obeya's directory, with the skills of Obeya's plugin", async () => {
    const home = scratch();
    mkdirSync(join(home, 'own-gemini', 'config'), { recursive: true });
    writeFileSync(join(home, 'own-gemini', 'GEMINI.md'), 'Be brief.\n');
    writeFileSync(join(home, 'own-gemini', 'config', 'mcp_config.json'), '{"mcpServers":{}}');
    const plugin = join(home, 'plugin');
    mkdirSync(join(plugin, 'skills', 'demo'), { recursive: true });
    const s = start({ home, plugins: [plugin] }, 'hello');
    await until(() => s.idles() === 1);
    expect(readFileSync(join(s.own(), 'GEMINI.md'), 'utf8')).toBe('Be brief.\n');
    expect(readFileSync(join(s.own(), 'config', 'mcp_config.json'), 'utf8')).toBe('{"mcpServers":{}}');
    expect(JSON.parse(readFileSync(join(s.own(), 'config', 'skills.json'), 'utf8'))).toEqual({ entries: [{ path: join(plugin, 'skills') }] });
  });

  test('in a workspace on a host the configuration does not name, the agent does not start', async () => {
    const events: AgentEvent[] = [];
    const runtime = geminiRuntime({ dir: join(scratch(), 'gemini') });
    const h = runtime.start({ cwd: 'ssh://nowhere-box/home/ada/work', system: '', tools: [], onEvent: (e) => events.push(e), env: { OBEYA_AGY: FAKE } }, 'hello');
    sessions.push(h);
    await h.done;
    expect(events).toEqual([{ type: 'error', message: 'no host nowhere-box in the configuration' }]);
  });
});

describe.skipIf(process.platform === 'win32')('Gemini on this machine', () => {
  test('is found with its version and login, and lists Gemini’s own models, each once with the efforts it takes', async () => {
    const env = { ...process.env, OBEYA_AGY: FAKE };
    expect(await findGemini(env)).toEqual({ version: '1.5.13', loggedIn: true, how: 'Google' });
    expect(await geminiLogin(FAKE, { ...env, FAKE_AGY_QUOTA: 'apikey' })).toEqual({ loggedIn: true, how: 'API key' });
    expect(await geminiLogin(FAKE, { ...env, FAKE_AGY_QUOTA: 'loggedout' })).toEqual({ loggedIn: false });
    expect(await geminiModels(env)).toEqual([
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high', 'xhigh'] },
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['medium', 'high'] },
    ]);
    expect(await findGemini({ ...process.env, OBEYA_AGY: join(scratch(), 'none') })).toBeNull();
  });

  test('offers its families in the Configuration, and is ready once a look found its login', async () => {
    const h = new Harnesses({ cwd: '/tmp', claude: async () => null, codex: async () => null, gemini: async () => ({ version: '1.5.13', loggedIn: true }), geminiModels: async () => geminiModelsOf([{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }]) });
    expect(h.ready('gemini')).toBe(false);
    await h.refresh();
    expect(h.ready('gemini')).toBe(true);
    expect(h.preferred()).toBe('gemini');
    const gemini = (await h.view()).find((v) => v.id === 'gemini')!;
    expect(gemini).toEqual({ id: 'gemini', ready: true, version: '1.5.13', models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['high'] }] });
  });
});

test("agy's models: Gemini's own, one per model with its efforts, the newest of a family resolving it", () => {
  const models = geminiModelsOf([
    { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    { modelId: 'gemini-4.1-neon-medium', name: 'Gemini 4.1 Neon (Medium)' },
    { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
    { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
    { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
  ]);
  expect(models.map((m) => [m.id, m.efforts])).toEqual([
    ['gemini-4-neon', ['low', 'high']],
    ['gemini-4.1-neon', ['medium']],
  ]);
  expect(resolveGeminiModel(models, 'gemini-#-neon')?.id).toBe('gemini-4.1-neon');
  expect(resolveGeminiModel(models, 'gemini-4-neon')?.id).toBe('gemini-4.1-neon');
  expect(resolveGeminiModel(models, 'gemini-#-flash')).toBeUndefined();
});

test("the quota for the bar: Gemini's week and five hours, Argon's own week as a scope, agy's Claude and GPT group left out", () => {
  const report = {
    command: {
      data: {
        groups: [
          { name: 'Gemini Models', buckets: [{ id: 'w', window: 'weekly', remaining_fraction: 0.94, reset_time: '2026-11-25T19:22:45Z' }, { id: 'f', window: '5h', remaining_fraction: 0, reset_time: '2026-11-21T03:24:51Z' }] },
          { name: 'Claude and GPT models', buckets: [{ id: 'c', window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-27T23:00:05Z' }] },
          { name: 'Gemini 4 Argon', buckets: [{ id: 'a', window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-11-27T23:00:05Z' }] },
        ],
      },
    },
  };
  expect(geminiUsageOf(report, new Date('2026-11-21T00:00:00Z'))).toEqual({
    at: '2026-11-21T00:00:00.000Z',
    limits: [
      { kind: 'weekly_all', group: 'weekly', percent: 6, resetsAt: '2026-11-25T19:22:45.000Z', windowMinutes: 10_080, severity: 'normal' },
      { kind: 'session', group: 'session', percent: 100, resetsAt: '2026-11-21T03:24:51.000Z', windowMinutes: 300, severity: 'critical' },
      { kind: 'weekly_scoped', group: 'weekly', scope: 'Gemini 4 Argon', percent: 50, resetsAt: '2026-11-27T23:00:05.000Z', windowMinutes: 10_080, severity: 'normal' },
    ],
  });
  // a turn on Neon waits for Gemini's five hours, which ran out; one on Argon for the earliest of what it counts against
  expect(quotaResets(report, 'gemini-4-neon')).toBe(Date.parse('2026-11-21T03:24:51Z'));
  expect(quotaResets({ command: { data: { groups: [report.command.data.groups[2]!] } } }, 'gemini-4-argon')).toBe(Date.parse('2026-11-27T23:00:05Z'));
  expect(geminiUsageOf({})).toBeNull();
});

test("an untouched window has no reset yet: agy's time for it, the time of asking plus the window (or the epoch), is left out", () => {
  // as agy reported it at 09:07:53 for a login that had used nothing of the week and the five hours
  const report = {
    command: {
      data: {
        groups: [
          { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-28T09:07:53Z' }, { id: 'gemini-5h', window: '5h', remaining_fraction: 0.99, reset_time: '2026-11-21T14:03:12Z' }] },
          { name: 'Gemini 4 Argon', buckets: [{ id: 'gemini-argon-wtu-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] },
        ],
      },
    },
  };
  expect(geminiUsageOf(report, new Date('2026-11-21T09:07:53Z'))!.limits.map((l) => [l.kind, l.percent, l.resetsAt])).toEqual([
    ['weekly_all', 0, undefined],
    ['session', 1, '2026-11-21T14:03:12.000Z'],
    ['weekly_scoped', 0, undefined],
  ]);
  // a turn that ran into a quota waits for a window begun, never for one that has not
  expect(quotaResets(report, 'gemini-4-neon')).toBe(Date.parse('2026-11-21T14:03:12Z'));
  expect(quotaResets({ command: { data: { groups: [report.command.data.groups[1]!] } } }, 'gemini-4-argon')).toBeUndefined();
});

test("agy's tool calls as Claude Code's", () => {
  expect(geminiCall('1', 'run_command', { CommandLine: 'bun test', BypassSandbox: false })).toEqual({ id: '1', name: 'Bash', input: { command: 'bun test' } });
  expect(geminiCall('2', 'write_file', { Path: '/w/a.txt', Content: 'x' })).toEqual({ id: '2', name: 'Write', input: { file_path: '/w/a.txt' } });
  expect(geminiCall('3', 'edit_file', { Path: '/w/a.txt', Target: 'x', Replacement: 'y' })).toEqual({ id: '3', name: 'Edit', input: { file_path: '/w/a.txt' } });
  expect(geminiCall('4', 'mcp_obeya_report', { status: 's' })).toEqual({ id: '4', name: 'mcp__obeya__report', input: { status: 's' } });
  expect(geminiCall('5', 'browser_click', { x: 1 })).toEqual({ id: '5', name: 'browser_click', input: { x: 1 } });
  // from agy 1.5.29 on, an MCP server's tools go through call_mcp_tool, their arguments an object or its JSON text
  expect(geminiCall('6', 'call_mcp_tool', { ServerName: 'obeya', ToolName: 'report', Arguments: { status: 's' }, toolSummary: 'Report' })).toEqual({ id: '6', name: 'mcp__obeya__report', input: { status: 's' } });
  expect(geminiCall('7', 'call_mcp_tool', { ServerName: 'obeya', ToolName: 'ask', Arguments: '{"question":"Which?"}' })).toEqual({ id: '7', name: 'mcp__obeya__ask', input: { question: 'Which?' } });
  expect(geminiCall('8', 'call_mcp_tool', { ServerName: 'github', ToolName: 'create_issue', Arguments: {} })).toEqual({ id: '8', name: 'mcp__github__create_issue', input: {} });
});

test("Obeya's hook acts only in Obeya's sessions, and lets a call run where it cannot reach Obeya", () => {
  const unix = hooksFile(false).obeya.PreToolUse[0]!.hooks[0]!.command;
  expect(unix).toContain('"$OBEYA_GEMINI_HOOK"');
  expect(unix).toEndWith('|| true');
  expect(hooksFile(true).obeya.PreToolUse[0]!.hooks[0]!.command).toContain('%OBEYA_GEMINI_HOOK%');
});

test("Gemini's tokens at Google's list prices of the day: Argon and Flash rise on the days named, an unknown model at its family's newest, else Neon's", () => {
  const tokens = { inputTokens: 1_000_000, cachedReadTokens: 1_000_000, outputTokens: 1_000_000 };
  expect(geminiCost('gemini-4-neon', tokens)).toBeCloseTo(3 + 0.15 + 15, 6);
  expect(geminiCost('gemini-4-argon', tokens, new Date('2026-11-30T12:00:00Z'))).toBeCloseTo(2 + 0.1 + 10, 6);
  expect(geminiCost('gemini-4-argon', tokens, new Date('2026-12-01T12:00:00Z'))).toBeCloseTo(4 + 0.2 + 20, 6);
  expect(geminiCost('gemini-3.8-flash', tokens, new Date('2027-01-01T12:00:00Z'))).toBeCloseTo(1.5 + 0.15 + 7.5, 6);
  expect(geminiCost('gemini-4.1-hydrogen', tokens)).toBeCloseTo(1.5 + 0.075 + 7.5, 6);
  expect(geminiCost('gemini-5-carbon', tokens)).toBeCloseTo(3 + 0.15 + 15, 6);
});

test("sessions starting at once each get a directory of their own with their own grants, which goes as they end; an older Obeya's leftovers go first", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-gemini-dir-'));
  try {
    // what an Obeya before left: the one file of grants for all sessions, and a session's directory after a crash
    mkdirSync(join(dir, 'gemini', 'config', 'projects'), { recursive: true });
    writeFileSync(join(dir, 'gemini', 'config', 'projects', 'default-cli-project.json'), '{}');
    mkdirSync(join(dir, 'gemini', 'sessions', 'crashed', 'config'), { recursive: true });
    const g = new GeminiDir(join(dir, 'gemini'), join(dir, 'own'));
    const a = {};
    const b = {};
    const [da, db] = await Promise.all([g.prepare(a, { read: [], write: ['/a'] }, []), g.prepare(b, { read: [], write: ['/b'] }, [])]);
    const allow = (d: string) => JSON.parse(readFileSync(join(d, 'config', 'projects', 'default-cli-project.json'), 'utf8')).permissionGrants.permissionGrants.allow;
    expect(allow(da)).toEqual(['write_file(/a)']);
    expect(allow(db)).toEqual(['write_file(/b)']);
    expect(existsSync(join(dir, 'gemini', 'config'))).toBe(false);
    expect(existsSync(join(dir, 'gemini', 'sessions', 'crashed'))).toBe(false);
    await g.release(a);
    expect(existsSync(da)).toBe(false);
    expect(allow(db)).toEqual(['write_file(/b)']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')("the owner's login, where agy keeps it as a file, is read through a link, which agy writes the renewed token through", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-gemini-dir-'));
  try {
    const g = new GeminiDir(join(dir, 'gemini'), join(dir, 'own'));
    const linked = join(dir, 'gemini', 'antigravity-cli', 'antigravity-oauth-token');
    // a login in the keyring: no file, no link
    await g.prepare({}, { read: [], write: [] }, []);
    expect(existsSync(linked)).toBe(false);
    mkdirSync(join(dir, 'own', 'antigravity-cli'), { recursive: true });
    writeFileSync(join(dir, 'own', 'antigravity-cli', 'antigravity-oauth-token'), '{"token":1}');
    await g.prepare({}, { read: [], write: [] }, []);
    expect(readlinkSync(linked)).toBe(join(dir, 'own', 'antigravity-cli', 'antigravity-oauth-token'));
    writeFileSync(linked, '{"token":2}');
    expect(readFileSync(join(dir, 'own', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')).toBe('{"token":2}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
