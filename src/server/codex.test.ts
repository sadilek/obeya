import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { bareCommand, CodexLogins, codexRuntime, codexUsageOf, itemCalls, limitResets, modelsOf, nearestEffort, notLoggedIn, patchCalls, resolveCodexModel } from './codex';
import type { ToolCall } from './folder';
import type { AgentEvent, AgentSession, AgentSpec, PermissionAnswer, PermissionRequest } from './runtime';
import { WAIT_REFUSED } from './shell';
import { alive } from './spawn';
import { removeDir, until } from './testing';

const FAKE = join(import.meta.dir, 'fixtures', 'fake-codex.ts');
const dirs: string[] = [];
const sessions: AgentSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) s.close();
  for (const d of dirs.splice(0)) await removeDir(d);
});

/** A session on the stand-in app server, with what it reports and what the server was asked. */
function start(o: Partial<AgentSpec> = {}, first?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-codex-'));
  dirs.push(dir);
  const log = join(dir, 'requests.jsonl');
  const events: AgentEvent[] = [];
  const spec: AgentSpec = {
    cwd: dir,
    system: 'You are a test agent.',
    tools: [{ name: 'report', description: 'A status line.', schema: { status: z.string() }, run: (a) => `shown: ${a.status}` }],
    onEvent: (e) => events.push(e),
    ...o,
    env: { OBEYA_CODEX: FAKE, FAKE_CODEX_LOG: log, ...o.env },
  };
  const session = codexRuntime.start(spec, first);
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
  return { session, events, requests, texts, idles };
}

describe.skipIf(process.platform === 'win32')('a Codex session through the app server', () => {
  test('starts or resumes its thread only once Codex has listed its remote plugins, whose skills join its list then', async () => {
    const s = start({ env: { FAKE_CODEX_PLUGINS_MS: '100' } }, 'hello');
    await until(() => s.idles() === 1);
    const methods = s.requests().map((r) => r.method);
    expect(methods.indexOf('plugin/list answered')).toBeGreaterThan(-1);
    expect(methods.indexOf('plugin/list answered')).toBeLessThan(methods.indexOf('thread/start'));
    const r = start({ resume: 'codex:thread-1', env: { FAKE_CODEX_PLUGINS_MS: '100' } }, 'again');
    await until(() => r.idles() === 1);
    const resumed = r.requests().map((q) => q.method);
    expect(resumed.indexOf('plugin/list answered')).toBeLessThan(resumed.indexOf('thread/resume'));
  });

  test("starts a thread with Obeya's tools, the instructions and the sandbox, says what the agent says and when its turn ends", async () => {
    const s = start({}, 'hello');
    await until(() => s.idles() === 1);
    // kept marked as Codex's, so that a resume goes to Codex whatever the group runs on by then; with the model Codex runs it on,
    // the preset family's newest where none is named
    expect(s.events[0]).toEqual({ type: 'session', id: 'codex:thread-1', model: 'gpt-6.1-sol' });
    expect(s.texts()).toEqual(['echo: hello']);
    const thread = s.requests().find((r) => r.method === 'thread/start')!.params;
    expect(thread).toMatchObject({ developerInstructions: 'You are a test agent.', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' });
    expect(thread.config['sandbox_workspace_write.network_access']).toBe(true);
    expect(thread.config.project_doc_fallback_filenames).toEqual(['CLAUDE.md']);
    expect(thread.dynamicTools[0]).toMatchObject({ type: 'namespace', name: 'obeya', tools: [{ type: 'function', name: 'report', inputSchema: { type: 'object', properties: { status: { type: 'string' } } } }] });
  });

  test("a tool call runs Obeya's tool, with what changed meanwhile after its result, and shows in the log as Claude Code's would", async () => {
    let update: string | undefined = 'The owner wrote meanwhile: go on.';
    const s = start({ contextUpdate: () => [update, (update = undefined)][0] }, 'tool report {"status":"Half done"}');
    await until(() => s.idles() === 1);
    expect(s.events).toContainEqual({ type: 'tool', name: 'mcp__obeya__report', input: { status: 'Half done' } });
    expect(s.texts()).toEqual(['tool said: shown: Half done\n\nThe owner wrote meanwhile: go on.']);
  });

  test("the owner's words come to Codex as a message of theirs after the step, apart from Obeya's news, which goes with the tool's result", async () => {
    let news: string | undefined = 'A decision was recorded.';
    let words: { text: string; images: string[] } | undefined = { text: '30 days, not 14.', images: [] };
    const s = start({ contextUpdate: () => [news, (news = undefined)][0], ownersWords: () => [words, (words = undefined)][0] }, 'tool report {"status":"Half done"}');
    await until(() => s.idles() === 2);
    // sent to steer the turn the tool ran in; the fake takes no steer there, so the next turn has them
    const steer = s.requests().find((r) => r.method === 'turn/steer');
    expect(steer?.params).toMatchObject({ expectedTurnId: expect.any(String), input: [{ type: 'text', text: '30 days, not 14.' }] });
    expect(s.texts()).toEqual(['tool said: shown: Half done\n\nA decision was recorded.', 'echo: 30 days, not 14.']);
  });

  test("what the thread's tokens cost at the model's list price, at the end of the turn", async () => {
    const s = start({}, 'costly');
    await until(() => s.idles() === 1);
    const spend = s.events.find((e) => e.type === 'spend');
    // on gpt-6.1-sol: 500K uncached at $2, 400K cached at $0.10, 100K written to the cache at $2.50, 200K out at $10, per million
    expect(spend).toEqual({ type: 'spend', session: 'codex:thread-1', usd: expect.closeTo(3.29, 6) });
    expect(s.events.indexOf(spend!)).toBeLessThan(s.events.findIndex((e) => e.type === 'idle'));
  });

  test('a turn the usage limit stops fails with when the limit lifts, one that lost its login says so, as the card offers to log in', async () => {
    const s = start({}, 'limit');
    await until(() => s.idles() === 1);
    expect(s.events).toContainEqual({ type: 'error', message: "You've hit your usage limit.", limit: { resetsAt: 1_900_000_000_000 } });
    s.session.send('unauthorized');
    await until(() => s.idles() === 2);
    expect(s.events).toContainEqual({ type: 'error', message: notLoggedIn(null, 'unexpected status 401 Unauthorized') });
  });

  test('a message during a turn steers it; one after it starts the next turn, with the effort chosen', async () => {
    const s = start({ effort: 'high', model: 'gpt-#-sol' }, 'wait');
    await until(() => s.texts().includes('waiting'));
    s.session.send('stop waiting');
    await until(() => s.idles() === 1);
    expect(s.texts()).toEqual(['waiting', 'steered: stop waiting']);
    s.session.send('next');
    await until(() => s.idles() === 2);
    expect(s.texts().at(-1)).toBe('echo: next');
    const turns = s.requests().filter((r) => r.method === 'turn/start');
    expect(turns.map((t) => t.params.effort)).toEqual(['high', 'high']);
    expect(s.requests().find((r) => r.method === 'thread/start')!.params.model).toBe('gpt-6.1-sol');
  });

  test("a family runs on its newest model in the session's own catalog, with the nearest effort that model takes", async () => {
    const s = start({ model: 'gpt-#-luna', effort: 'max' }, 'hello');
    await until(() => s.idles() === 1);
    expect(s.requests().find((r) => r.method === 'thread/start')!.params.model).toBe('gpt-6-luna');
    expect(s.requests().find((r) => r.method === 'turn/start')!.params.effort).toBe('high');
    expect(s.events[0]).toEqual({ type: 'session', id: 'codex:thread-1', model: 'gpt-6-luna', effort: 'high' });
    // a newer version in the catalog of the machine it runs on is taken, a family it no longer lists runs on the default
    const newer = [{ id: 'gpt-6.2-sol', isDefault: true }, { id: 'gpt-6.1-sol' }];
    const t = start({ model: 'gpt-#-sol', env: { FAKE_CODEX_MODELS: JSON.stringify(newer) } }, 'hello');
    await until(() => t.idles() === 1);
    expect(t.events[0]).toMatchObject({ model: 'gpt-6.2-sol' });
    const u = start({ model: 'gpt-#-terra' }, 'hello');
    await until(() => u.idles() === 1);
    expect(u.requests().find((r) => r.method === 'thread/start')!.params.model).toBe('gpt-6.1-sol');
  });

  test("without a model to give Codex the session does not start, and says why, rather than leave it to Codex's own configuration", async () => {
    for (const [models, why] of [
      ['fail', 'Codex on this machine did not list its models, so the agent did not start. (models unavailable)'],
      ['[]', 'Codex on this machine lists no model of the family Sol and no default, so the agent did not start.'],
      ['old', 'Codex on this machine is too old to list its models, so the agent did not start. Update Codex there.'],
    ] as const) {
      const pidDir = mkdtempSync(join(tmpdir(), 'obeya-codex-pid-'));
      dirs.push(pidDir);
      const pidFile = join(pidDir, 'pid');
      const s = start({ model: 'gpt-#-sol', env: { FAKE_CODEX_MODELS: models, FAKE_CODEX_PID: pidFile } }, 'hello');
      await until(() => s.events.some((e) => e.type === 'error'));
      expect(s.events).toEqual([{ type: 'error', message: expect.stringContaining(why) }]);
      // not the whole list of what an old Codex does know
      expect(s.events[0]).not.toMatchObject({ message: expect.stringContaining('expected one of') });
      expect(s.requests().some((r) => r.method === 'thread/start')).toBe(false);
      // the app server it started is gone, without the session being closed
      const pid = Number(readFileSync(pidFile, 'utf8'));
      const alive = () => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      };
      await until(() => !alive());
    }
  });

  test('a message that comes as the turn ends starts the next turn, and the end says one follows', async () => {
    const s = start({}, 'late');
    await until(() => s.texts().includes('waiting'));
    s.session.send('too late');
    await until(() => s.idles() === 2);
    const idles = s.events.filter((e) => e.type === 'idle');
    expect(idles).toEqual([{ type: 'idle', background: 0, more: true }, { type: 'idle', background: 0 }]);
    expect(s.texts()).toEqual(['waiting', 'echo: too late']);
  });

  test('resumes a thread by its id, whose tools Codex keeps, on its family resolved afresh', async () => {
    const s = start({ resume: 'codex:thread-7', model: 'gpt-#-luna' }, 'again');
    await until(() => s.idles() === 1);
    expect(s.events[0]).toEqual({ type: 'session', id: 'codex:thread-7', model: 'gpt-6-luna' });
    const resume = s.requests().find((r) => r.method === 'thread/resume')!.params;
    expect(resume.threadId).toBe('thread-7');
    expect(resume.model).toBe('gpt-6-luna');
    expect(resume.dynamicTools).toBeUndefined();
    expect(s.requests().some((r) => r.method === 'thread/start')).toBe(false);
  });

  test("a command Codex asks a person about goes to the owner; without anyone to ask it is refused", async () => {
    const asked: unknown[] = [];
    const s = start({ askOwner: async (r) => (asked.push(r), { allow: true }) }, 'command rm -rf build');
    await until(() => s.idles() === 1);
    expect(asked).toEqual([{ name: 'Bash', input: { command: 'rm -rf build' }, reason: 'outside the sandbox' }]);
    expect(s.texts()).toEqual(['approval: accept']);
    expect(s.events).toContainEqual({ type: 'tool', name: 'Bash', input: { command: 'rm -rf build' } });
    const alone = start({}, 'command rm -rf build');
    await until(() => alone.idles() === 1);
    expect(alone.texts()).toEqual(['approval: decline']);
    expect(alone.events).toContainEqual({ type: 'denied', name: 'Bash', input: { command: 'rm -rf build' }, by: 'mode', reason: 'outside the sandbox' });
  });

  test("a read-only agent runs in Codex's read-only sandbox and is never asked", async () => {
    const s = start({ readOnly: true }, 'look');
    await until(() => s.idles() === 1);
    const thread = s.requests().find((r) => r.method === 'thread/start')!.params;
    expect(thread).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never' });
    expect(thread.approvalsReviewer).toBeUndefined();
  });

  test("a talker runs on its system prompt alone, without tools or a kept thread, with the least effort, its text in pieces, and can be cut off", async () => {
    const s = start({ talker: true, tools: [], model: 'gpt-#-luna', system: 'Answer briefly.' }, 'stream Hello there');
    await until(() => s.idles() === 1);
    expect(s.events.flatMap((e) => (e.type === 'delta' ? [e.text] : []))).toEqual(['Hello ', 'there ']);
    const methods = s.requests().map((r) => r.method);
    // no plugins, skills or hooks to wait for
    expect(methods).not.toContain('plugin/list');
    expect(methods).not.toContain('hooks/list');
    const thread = s.requests().find((r) => r.method === 'thread/start')!.params;
    expect(thread).toMatchObject({ baseInstructions: 'Answer briefly.', ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' });
    expect(thread.developerInstructions).toBeUndefined();
    expect(thread.dynamicTools).toBeUndefined();
    expect(thread.config).toMatchObject({ 'features.shell_tool': false, 'features.apps': false, mcp_servers: {}, project_doc_max_bytes: 0 });
    expect(s.requests().find((r) => r.method === 'turn/start')!.params.effort).toBe('low');
    s.session.send('wait');
    await until(() => s.texts().includes('waiting'));
    s.session.interrupt!();
    await until(() => s.idles() === 2);
    expect(s.requests().find((r) => r.method === 'turn/interrupt')!.params).toEqual({ threadId: 'thread-1', turnId: 'turn-2' });
  });

  test('a repository whose settings wait for the owner: Codex reads none of its instructions', async () => {
    const s = start({ untrusted: true }, 'hi');
    await until(() => s.idles() === 1);
    expect(s.requests().find((r) => r.method === 'thread/start')!.params.config.project_doc_max_bytes).toBe(0);
  });

  test('a command that would wait too long in the foreground is refused before it runs; a short one runs', async () => {
    const s = start({}, 'run sleep 45 && echo late');
    await until(() => s.idles() === 1);
    expect(s.texts()).toEqual([`blocked: ${WAIT_REFUSED}`]);
    expect(s.events).toContainEqual({ type: 'denied', name: 'Bash', input: { command: 'sleep 45 && echo late' }, by: 'obeya' });
    // it never started: no item, no line in the log
    expect(s.events.some((e) => e.type === 'tool')).toBe(false);
    // Codex runs the hooks only as the thread trusts them
    expect(Object.keys(s.requests().find((r) => r.method === 'thread/start')!.params.config['hooks.state'])).toEqual(['/<session-flags>/config.toml:pre_tool_use:0:0']);
    s.session.send('run echo hi');
    await until(() => s.idles() === 2);
    expect(s.texts().at(-1)).toBe('ran: hi');
    expect(s.events).toContainEqual({ type: 'tool', name: 'Bash', input: { command: 'echo hi' } });
  });

  test('a command the settings ask before waits for the owner, and runs or is refused with their word', async () => {
    const asked: PermissionRequest[] = [];
    let word: (a: PermissionAnswer) => void = () => {};
    const s = start({ askBefore: () => ['git push'], askOwner: (r) => (asked.push(r), new Promise((done) => (word = done))) }, 'run echo a; echo b | cat; true && git push --help >/dev/null; echo c');
    await until(() => asked.length === 1);
    expect(asked[0]).toEqual({ name: 'Bash', input: { command: 'echo a; echo b | cat; true && git push --help >/dev/null; echo c' }, before: 'git push' });
    expect(s.idles()).toBe(0);
    word({ allow: true });
    await until(() => s.idles() === 1);
    expect(s.texts().at(-1)).toStartWith('ran: a');
    s.session.send('run git push --force');
    await until(() => asked.length === 2);
    // what the owner wrote with the refusal is a message of theirs, not part of the refusal's reason
    word({ allow: false, message: 'Not run: the owner did not allow it.', words: 'Push it tomorrow.' });
    await until(() => s.idles() === 3);
    expect(s.texts().slice(-2)).toEqual(['blocked: Not run: the owner did not allow it.', 'echo: Push it tomorrow.']);
    const alone = start({ askBefore: () => ['git push'] }, 'run git push');
    await until(() => alone.idles() === 1);
    expect(alone.texts()[0]).toStartWith('blocked: Not run: the repository');
  });

  test("a folder's watch hears of a command and a patch before they change anything, and after", async () => {
    const heard: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), 'obeya-codex-folder-'));
    dirs.push(dir);
    const file = join(dir, 'notes.txt');
    const watch = {
      before: async (c: ToolCall) => void heard.push(`before ${c.name} ${JSON.stringify(c.input)} ${existsSync(file) ? 'there' : 'not there'}`),
      after: async (c: ToolCall) => void heard.push(`after ${c.name} ${existsSync(file) ? 'there' : 'not there'}`),
    };
    const s = start({ cwd: dir, watch }, `patch ${file} hello`);
    await until(() => s.idles() === 1);
    expect(heard).toEqual([`before Write {"file_path":"${file}"} not there`, 'after Write there']);
    rmSync(file);
    s.session.send(`run echo hi > ${file}`);
    await until(() => s.idles() === 2);
    expect(heard.slice(2)).toEqual([`before Bash {"command":"echo hi > ${file}"} not there`, 'after Bash there']);
    expect(s.requests().find((r) => r.method === 'thread/start')!.params.config['hooks.state']).toHaveProperty(['/<session-flags>/config.toml:post_tool_use:0:0']);
  });

  test('a thread Codex refuses to start ends the session with the error, its app server with it', async () => {
    const pidFile = join(tmpdir(), `obeya-codex-pid-${process.pid}-${Date.now()}`);
    const s = start({ env: { OBEYA_CODEX: FAKE, FAKE_CODEX_REFUSE_START: 'model is not supported', FAKE_CODEX_PID: pidFile } }, 'hi');
    await s.session.done;
    expect(s.events).toEqual([{ type: 'error', message: 'model is not supported' }]);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    rmSync(pidFile, { force: true });
    await until(() => !alive(pid));
  });

  test('closed, the session ends without an error', async () => {
    const s = start({}, 'wait');
    await until(() => s.requests().some((r) => r.method === 'turn/start'));
    s.session.close();
    await s.session.done;
    expect(s.events.some((e) => e.type === 'error')).toBe(false);
  });

  test("a login where the session lost it: ChatGPT's sign-in page for the browser, then done once the owner signed in", async () => {
    const logins = new CodexLogins({ ...process.env, OBEYA_CODEX: FAKE });
    const { id, url } = await logins.start(null);
    expect(url).toStartWith('https://auth.openai.com/');
    expect(logins.state(id).state).toBe('waiting');
    await until(() => logins.state(id).state === 'done');
    expect(logins.state('unknown')).toEqual({ state: 'failed', error: 'no such login' });
  });

  test('without Codex on the machine the session says so', async () => {
    const s = start({ env: { OBEYA_CODEX: '', PATH: '' } }, 'hi');
    await s.session.done;
    expect(s.events).toEqual([{ type: 'error', message: 'Codex is not installed on this machine: no `codex` on the PATH' }]);
  });
});

test("a command without its shell's wrapper, as the card's log shows it", () => {
  expect(bareCommand("/bin/zsh -lc 'git status'")).toBe('git status');
  expect(bareCommand(`bash -c "bun test"`)).toBe('bun test');
  expect(bareCommand("/bin/zsh -lc 'echo '\\''hi'\\'''")).toBe("echo 'hi'");
  expect(bareCommand('ls -la')).toBe('ls -la');
});

test("a patch's files as Claude Code's tool calls: added as Write, changed, deleted or moved as Edit and Write", () => {
  const patch = '*** Begin Patch\n*** Add File: a.txt\n+hi\n*** Update File: b.txt\n@@\n-x\n+y\n*** Move to: c.txt\n*** Delete File: d.txt\n*** End Patch';
  expect(patchCalls('exec-1', patch)).toEqual([
    { id: 'exec-1:0', name: 'Write', input: { file_path: 'a.txt' } },
    { id: 'exec-1:1', name: 'Edit', input: { file_path: 'b.txt' } },
    { id: 'exec-1:2', name: 'Write', input: { file_path: 'c.txt' } },
    { id: 'exec-1:3', name: 'Edit', input: { file_path: 'd.txt' } },
  ]);
});

test("Codex's items as Claude Code's tool calls: a command, files written and edited, Obeya's tools", () => {
  expect(itemCalls({ type: 'commandExecution', id: 'a', command: "/bin/zsh -lc 'ls'" })).toEqual([{ id: 'a', name: 'Bash', input: { command: 'ls' } }]);
  expect(
    itemCalls({
      type: 'fileChange',
      id: 'b',
      changes: [
        { path: '/r/new.ts', kind: { type: 'add' } },
        { path: '/r/old.ts', kind: 'update' },
      ],
    }),
  ).toEqual([
    { id: 'b:0', name: 'Write', input: { file_path: '/r/new.ts' } },
    { id: 'b:1', name: 'Edit', input: { file_path: '/r/old.ts' } },
  ]);
  expect(itemCalls({ type: 'dynamicToolCall', id: 'c', namespace: 'obeya', tool: 'report', arguments: { status: 'x' } })).toEqual([{ id: 'c', name: 'mcp__obeya__report', input: { status: 'x' } }]);
  expect(itemCalls({ type: 'reasoning', id: 'd' })).toEqual([]);
});

test("a rate limit's reset: the earliest of the windows used up, else of any", () => {
  expect(limitResets({ limitId: 'codex', limitName: null, primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 100 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 900 } })).toBe(900_000);
  expect(limitResets({ limitId: 'codex', limitName: null, primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 100 }, secondary: null })).toBe(100_000);
  expect(limitResets(undefined)).toBeUndefined();
});

test("Codex's rate limits as the bar's: the five hours as the session, the week, a model's bucket by its name", () => {
  const at = new Date('2026-11-03T08:00:00Z');
  const codex = { limitId: 'codex', limitName: null, primary: { usedPercent: 28, windowDurationMins: 300, resetsAt: 1_793_710_855 }, secondary: { usedPercent: 85, windowDurationMins: 10080, resetsAt: 1_793_776_281 } };
  const mini = { limitId: 'codex_mini', limitName: 'GPT-6-Luna', primary: null, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1_793_776_281 } };
  expect(codexUsageOf({ rateLimits: codex, rateLimitsByLimitId: { codex, codex_mini: mini } }, at)).toEqual({
    at: at.toISOString(),
    limits: [
      { kind: 'session', group: 'session', percent: 28, resetsAt: new Date(1_793_710_855_000).toISOString(), windowMinutes: 300, severity: 'normal' },
      { kind: 'weekly_all', group: 'weekly', percent: 85, resetsAt: new Date(1_793_776_281_000).toISOString(), windowMinutes: 10080, severity: 'warning' },
      { kind: 'weekly_scoped', group: 'weekly', scope: 'GPT-6-Luna', percent: 100, resetsAt: new Date(1_793_776_281_000).toISOString(), windowMinutes: 10080, severity: 'critical' },
    ],
  });
  // an API key: no windows
  expect(codexUsageOf({ rateLimits: { limitId: null, limitName: null, primary: null, secondary: null }, rateLimitsByLimitId: null })).toBeNull();
});

test("a Codex window's length goes with it, so the bar marks how much of it has gone by; one of unknown length gets none", () => {
  const at = new Date('2026-11-03T08:00:00Z');
  const codex = { limitId: 'codex', limitName: null, primary: { usedPercent: 10, windowDurationMins: 60, resetsAt: 1_793_710_855 }, secondary: { usedPercent: 20, windowDurationMins: null, resetsAt: 1_793_776_281 } };
  expect(codexUsageOf({ rateLimits: codex }, at)!.limits.map((l) => [l.group, l.windowMinutes])).toEqual([
    ['session', 60],
    ['weekly', undefined],
  ]);
});

test('the models Codex lists, without hidden ones, each with the efforts it takes among Obeya’s', () => {
  expect(
    modelsOf([
      { id: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((reasoningEffort) => ({ reasoningEffort })) },
      { id: 'gpt-6-luna', displayName: 'GPT-6-Luna', supportedReasoningEfforts: [{ reasoningEffort: 'minimal' }, { reasoningEffort: 'low' }] },
      { id: 'internal', hidden: true },
    ]),
  ).toEqual([
    { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], isDefault: true },
    { id: 'gpt-6-luna', name: 'GPT-6-Luna', efforts: ['low'] },
  ]);
});

test('a family runs on its newest model in the catalog, else on the default; on none in a catalog without either', () => {
  const catalog = [{ id: 'gpt-5.6-sol' }, { id: 'gpt-6.2-sol' }, { id: 'gpt-6.1-sol' }, { id: 'gpt-6-luna', isDefault: true as const }];
  expect(resolveCodexModel(catalog, 'gpt-#-sol')?.id).toBe('gpt-6.2-sol');
  // a model id stored before resolves as its family
  expect(resolveCodexModel(catalog, 'gpt-6.1-sol')?.id).toBe('gpt-6.2-sol');
  expect(resolveCodexModel(catalog, 'gpt-#-terra')?.id).toBe('gpt-6-luna');
  expect(resolveCodexModel([{ id: 'gpt-6-luna' }], 'gpt-#-terra')).toBeUndefined();
  expect(resolveCodexModel([], 'gpt-#-sol')).toBeUndefined();
});

test('an effort the model does not take becomes the nearest it takes, the higher of two as near', () => {
  expect(nearestEffort('max', ['low', 'medium', 'high', 'xhigh'])).toBe('xhigh');
  expect(nearestEffort('medium', ['low', 'high'])).toBe('high');
  expect(nearestEffort('low', ['medium', 'high'])).toBe('medium');
  expect(nearestEffort('high', ['low', 'high'])).toBe('high');
  expect(nearestEffort('max', undefined)).toBe('max');
});
