import { expect, test } from 'bun:test';
import type { HookInput, SDKMessage, SDKResultMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { getPriority, homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterStep, askFirst, askOwner, BackgroundAgents, backgroundWork, chromeAvailable, claudeExecutable, commandHooks, deniedBy, Inbox, mcpSettled, modelDialog, outage, refuseForegroundWait, resetIn, resultFailure, spawnHere, SUBAGENT_WAIT_REFUSED, usageLimit, WAIT_REFUSED } from './claude';
import { type AgentSpec, endAgentsHere, failureReason, type OwnersWords, withStderr } from './runtime';
import { MESSAGES } from '../core/messages';
import { PATIENCE, until } from './testing';
import { BOUNDED_WAITS, FOREGROUND_SLEEP_LIMIT } from './shell';
import { AGENT_PRIORITY } from './spawn';

test('background work counts renders, test runs and watchers, not housekeeping', () => {
  expect(
    backgroundWork([
      { task_id: 'b1', task_type: 'local_bash', description: 'Run the test suite' },
      { task_id: 'a1', task_type: 'local_agent', description: 'Review the diff' },
      // a watcher the SDK marks as no activity still wakes the agent when it fires
      { task_id: 'm1', task_type: 'monitor_ws', description: 'Watch the deploy', ambient: true },
      { task_id: 'd1', task_type: 'dream', description: 'Consolidate memory', ambient: true },
    ]),
  ).toEqual([
    { id: 'b1', description: 'Run the test suite' },
    { id: 'a1', description: 'Review the diff' },
    { id: 'm1', description: 'Watch the deploy' },
  ]);
  expect(backgroundWork([])).toEqual([]);
});

test('the refusal lets through the bounded waits it suggests and a loop under timeout 28', () => {
  const hook = (command: string) =>
    refuseForegroundWait({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } } as unknown as HookInput) as {
      hookSpecificOutput?: { permissionDecisionReason: string };
    };
  const refused = (command: string) => hook(command).hookSpecificOutput !== undefined;
  for (const command of [...BOUNDED_WAITS, "timeout 28 bash -c 'until curl -sf localhost:4417/api/state; do sleep 2; done'"])
    expect([command, refused(command)]).toEqual([command, false]);
  expect(refused('until curl -sf localhost:3000; do sleep 2; done')).toBe(true);
  expect(refused(`timeout ${FOREGROUND_SLEEP_LIMIT + 1} bash -c 'until curl -sf localhost:3000; do sleep 2; done'`)).toBe(true);
  const reason = hook('sleep 300').hookSpecificOutput!.permissionDecisionReason;
  expect(reason).toBe(WAIT_REFUSED);
  for (const command of BOUNDED_WAITS) expect(reason).toContain(command);
});

test('a foreground subagent gets bounded-wait advice without Monitor or run_in_background; a background subagent is not refused', async () => {
  const hook = (command: string, agent_id?: string, inBackground = false) =>
    refuseForegroundWait({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, ...(agent_id ? { agent_id } : {}) } as unknown as HookInput, inBackground) as {
      hookSpecificOutput?: { permissionDecisionReason: string };
    };
  const loop = 'until [ -f done.txt ]; do sleep 2; done';
  // main agent: advised to use run_in_background / Monitor and end its turn
  const mainReason = hook(loop).hookSpecificOutput!.permissionDecisionReason;
  expect(mainReason).toBe(WAIT_REFUSED);
  expect(mainReason).toContain('run_in_background');
  expect(mainReason).toContain('Monitor');
  expect(mainReason).toContain('end your turn');
  // foreground subagent: advised to repeat bounded foreground waits, never Monitor / run_in_background
  const subReason = hook(loop, 'sub-fg').hookSpecificOutput!.permissionDecisionReason;
  expect(subReason).toBe(SUBAGENT_WAIT_REFUSED);
  expect(subReason).not.toContain('Monitor');
  expect(subReason).not.toContain('run_in_background');
  expect(subReason).not.toContain('end your turn');
  for (const command of BOUNDED_WAITS) {
    expect(subReason).toContain(command);
    expect(hook(command, 'sub-fg').hookSpecificOutput).toBeUndefined();
  }
  // background subagent: does not hold up the main agent or owner notes, so loops pass
  expect(hook(loop, 'sub-bg', true).hookSpecificOutput).toBeUndefined();

  // tracking live background subagents from SDK system messages (including nested and later-backgrounded ones)
  const bg = new BackgroundAgents();
  const msg = (m: Record<string, unknown>) => bg.observe(m as unknown as SDKMessage);
  msg({ type: 'system', subtype: 'task_started', task_id: 'fg1', is_backgrounded: false });
  msg({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bg1', task_type: 'local_agent' }] });
  msg({ type: 'system', subtype: 'task_started', task_id: 'nested', parent_task_id: 'bg1', is_backgrounded: false });
  expect(bg.has('fg1')).toBe(false);
  expect(bg.has('bg1')).toBe(true);
  expect(bg.has('nested')).toBe(true);

  // commandHooks lets background subagents wait without emitting denied, refuses foreground ones, and still asks before listed commands
  const events: unknown[] = [];
  const { hooks } = commandHooks({ onEvent: (e: unknown) => events.push(e), askBefore: () => ['git push'], askOwner: async () => ({ allow: true }) } as unknown as AgentSpec, (id) => bg.has(id));
  const call = async (command: string, agent_id?: string) => {
    const outs = await Promise.all(hooks.map((h) => h({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 't', ...(agent_id ? { agent_id } : {}) } as unknown as HookInput, 't', { signal: new AbortController().signal })));
    return outs.flatMap((o) => ('hookSpecificOutput' in o && o.hookSpecificOutput?.hookEventName === 'PreToolUse' ? [o.hookSpecificOutput.permissionDecision] : []));
  };
  expect(await call(loop, 'bg1')).toEqual([]);
  expect(await call(loop, 'nested')).toEqual([]);
  expect(events).toEqual([]);
  expect(await call(loop, 'fg1')).toEqual(['deny']);
  expect(events).toEqual([{ type: 'denied', name: 'Bash', input: { command: loop }, by: 'obeya' }]);
  expect(await call('until git push; do sleep 5; done', 'bg1')).toEqual(['ask']);
  // a foreground subagent moved to the background mid-run, then finished
  msg({ type: 'system', subtype: 'task_updated', task_id: 'fg1', patch: { is_backgrounded: true } });
  expect(bg.has('fg1')).toBe(true);
  expect(await call(loop, 'fg1')).toEqual([]);
  msg({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  expect(bg.has('bg1')).toBe(false);
  expect(bg.has('fg1')).toBe(false);
  expect(bg.has('nested')).toBe(false);
});

test('a watcher (Monitor) may wait in a loop; the same command in the foreground of Bash is refused', async () => {
  const events: unknown[] = [];
  const { matcher, hooks } = commandHooks({ onEvent: (e: unknown) => events.push(e), askBefore: () => ['git push'], askOwner: async () => ({ allow: true }) } as unknown as AgentSpec);
  // as Claude Code calls a hook: for a watcher also one that matches Bash alone, then under that name
  const call = async (tool: 'Bash' | 'Monitor', input: Record<string, unknown>) => {
    const matches = (name: string) => new RegExp(`^(${matcher})$`).test(name);
    const tool_name = matches(tool) ? tool : 'Bash';
    const outs = await Promise.all(hooks.map((h) => h({ hook_event_name: 'PreToolUse', tool_name, tool_input: input, tool_use_id: 't' } as unknown as HookInput, 't', { signal: new AbortController().signal })));
    return outs.flatMap((o) => ('hookSpecificOutput' in o && o.hookSpecificOutput?.hookEventName === 'PreToolUse' ? [o.hookSpecificOutput.permissionDecision] : []));
  };
  const command = 'until [ -f done.txt ]; do sleep 5; done; echo done';
  expect(await call('Monitor', { command, description: 'the file' })).toEqual([]);
  expect(events).toEqual([]);
  expect(await call('Bash', { command, run_in_background: true })).toEqual([]);
  expect(await call('Bash', { command })).toEqual(['deny']);
  expect(events).toEqual([{ type: 'denied', name: 'Bash', input: { command }, by: 'obeya' }]);
  // and a watcher's command the settings ask before is asked about once
  expect(await call('Monitor', { command: 'until git push; do sleep 5; done' })).toEqual(['ask']);
});

test('a turn that failed on the API counts as failed, with its error', () => {
  const result = (r: Record<string, unknown>) => ({ type: 'result', ...r }) as unknown as SDKResultMessage;
  expect(resultFailure(result({ subtype: 'success', is_error: false, result: 'Fertig.' }))).toBeUndefined();
  expect(resultFailure(result({ subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }))).toBe('Not logged in · Please run /login');
  expect(resultFailure(result({ subtype: 'error_during_execution', is_error: true, errors: ['overloaded'] }))).toBe('overloaded');
  expect(resultFailure(result({ subtype: 'error_max_turns', is_error: true, errors: [] }))).toBe('error_max_turns');
  expect(failureReason('Not logged in · Please run /login', MESSAGES.de)).toContain('nicht angemeldet');
  expect(failureReason('Not logged in · Please run /login', MESSAGES.en)).toContain('not logged in');
  expect(failureReason('overloaded', MESSAGES.en)).toContain('overloaded');
  expect(failureReason('Claude Code process exited with code 1. stderr: not logged in', MESSAGES.en)).toBe(MESSAGES.en.failure.notLoggedIn);
  expect(failureReason('Invalid API key · Please run /login', MESSAGES.en)).toBe(MESSAGES.en.failure.notLoggedIn);
  // another tool's login error is not Claude's
  expect(failureReason('gh: OAuth token expired', MESSAGES.en)).toContain('gh: OAuth token expired');
});

test('a turn the usage limit stopped says when the limit lifts', () => {
  const hit = "You've hit your session limit · resets 2:40pm (Europe/Berlin)";
  const rejected = { status: 'rejected', resetsAt: 1_791_211_200, rateLimitType: 'five_hour' } as const;
  expect(usageLimit(hit, true, rejected)).toEqual({ resetsAt: 1_791_211_200_000 });
  // refused, but the limits reported say nothing of when: the message does
  const now = Date.parse('2026-10-16T12:05:00Z');
  expect(usageLimit(hit, true, undefined, now)).toEqual({ resetsAt: Date.parse('2026-10-16T12:40:00Z') });
  // a CLI that reports neither: the message alone
  expect(usageLimit(hit, false, undefined, now)).toEqual({ resetsAt: Date.parse('2026-10-16T12:40:00Z') });
  expect(usageLimit("You've hit your weekly limit", false, undefined, now)).toEqual({});
  expect(usageLimit('overloaded', false, { status: 'allowed' })).toBeUndefined();
  expect(usageLimit('Not logged in · Please run /login', false, undefined)).toBeUndefined();
});

test('a turn that failed because the Claude API could not be reached waits for an outage, sooner the first time; the usage limit goes first', () => {
  const now = Date.parse('2026-11-13T10:15:00Z');
  const blocked = 'Failed to authenticate. API Error: 403 Attention Required! | Cloudflare';
  expect(outage(blocked, false, 0, now)).toEqual({ resetsAt: now + 60_000, outage: true });
  expect(outage(blocked, false, 2, now)).toEqual({ resetsAt: now + 5 * 60_000, outage: true });
  // the request failed as overloaded, whatever the result says
  expect(outage('error_during_execution', true, 0, now)).toEqual({ resetsAt: now + 60_000, outage: true });
  expect(outage('Not logged in · Please run /login', false, 0, now)).toBeUndefined();
  expect(outage('API Error: 400 prompt is too long', false, 0, now)).toBeUndefined();
});

test('the reset time a limit message names is the next such time in its zone', () => {
  const at = (iso: string) => Date.parse(iso);
  // 19:18 in Berlin (summer time, UTC+2): later the same day
  expect(resetIn('resets 7:20pm (Europe/Berlin)', at('2026-10-16T17:18:00Z'))).toBe(at('2026-10-16T17:20:00Z'));
  // past midnight there, and in winter time (UTC+1)
  expect(resetIn('resets 1am (Europe/Berlin)', at('2026-12-01T21:00:00Z'))).toBe(at('2026-12-02T00:00:00Z'));
  // a few minutes past: it should have lifted, not tomorrow
  expect(resetIn('resets 7:20pm (Europe/Berlin)', at('2026-10-16T17:25:00Z'))).toBe(at('2026-10-16T17:20:00Z'));
  expect(resetIn('resets 12pm (America/New_York)', at('2026-10-16T13:00:00Z'))).toBe(at('2026-10-16T16:00:00Z'));
  // a day named too, or no time: unknown
  expect(resetIn('resets Oct 20, 3pm (Europe/Berlin)')).toBeUndefined();
  expect(resetIn("You've hit your session limit")).toBeUndefined();
  // a zone the machine does not know: its own
  expect(resetIn('resets 3pm (Nowhere/Else)')).toBeNumber();
});

test("agents run the Agent SDK's Claude Code from the checkout, the machine's own from the binary", () => {
  expect(claudeExecutable({ PATH: '' }, false)).toBeUndefined();
  expect(claudeExecutable({ OBEYA_CLAUDE: '/opt/claude', PATH: '' }, true)).toBe('/opt/claude');
  // none on the PATH: where the official installer puts it, for the SDK to say it is missing
  expect(claudeExecutable({ PATH: '' }, true, 'linux')).toBe(join(homedir(), '.local', 'bin', 'claude'));
  expect(claudeExecutable({ PATH: '' }, true, 'win32')).toBe(join(homedir(), '.local', 'bin', 'claude.exe'));
});

test("agents get Claude in Chrome where Claude Code knows the extension and it is not turned off", () => {
  const home = mkdtempSync(join(tmpdir(), 'chrome-'));
  const config = (c: object) => writeFileSync(join(home, '.claude.json'), JSON.stringify(c));
  // no Claude Code config, or none that shows the extension: no browser, or it was never set up
  expect(chromeAvailable({}, home)).toBe(false);
  config({ claudeInChromeDefaultEnabled: true });
  expect(chromeAvailable({}, home)).toBe(false);
  config({ cachedChromeExtensionInstalled: true });
  expect(chromeAvailable({}, home)).toBe(true);
  config({ chromeExtension: { pairedDeviceId: 'd1' } });
  expect(chromeAvailable({}, home)).toBe(true);
  // turned off in Claude Code's settings or its environment
  config({ cachedChromeExtensionInstalled: true, claudeInChromeDefaultEnabled: false });
  expect(chromeAvailable({}, home)).toBe(false);
  config({ cachedChromeExtensionInstalled: true });
  expect(chromeAvailable({ CLAUDE_CODE_ENABLE_CFC: 'false' }, home)).toBe(false);
  // the config where CLAUDE_CONFIG_DIR puts it
  expect(chromeAvailable({ CLAUDE_CONFIG_DIR: join(home, 'none') }, home)).toBe(false);
  writeFileSync(join(home, '.claude.json'), '{');
  expect(chromeAvailable({}, home)).toBe(false);
});

test("a denial's reason type is sorted into who refused the call", () => {
  // a Bash command whose parts the rules decided one by one, as a deny rule reports it
  expect(deniedBy('subcommandResults')).toBe('rule');
  expect(deniedBy('rule')).toBe('rule');
  expect(deniedBy('classifier')).toBe('classifier');
  expect(deniedBy('asyncAgent')).toBe('mode');
  expect(deniedBy(undefined)).toBe('other');
});

test('a command the settings ask before has Claude Code ask, with or without a rule of its own; where nobody can be asked it is refused', async () => {
  const events: unknown[] = [];
  const spec = (askOwner?: AgentSpec['askOwner']) => ({ askBefore: () => ['git push'], onEvent: (e: unknown) => events.push(e), ...(askOwner ? { askOwner } : {}) }) as unknown as AgentSpec;
  const call = (name: string, command: string) => ({ id: 'c', name, input: { command } });
  const worker = spec(async () => ({ allow: true }));
  const asks = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: "the repository's settings ask before `git push`" } };
  expect(await askFirst(worker, call('Bash', 'bun test && git push origin main'))).toEqual(asks as never);
  expect(await askFirst(worker, call('Monitor', 'until git push; do sleep 1; done'))).toEqual(asks as never);
  expect(await askFirst(worker, call('Bash', 'git status'))).toEqual({});
  expect(events).toEqual([]);
  expect(await askFirst(spec(), call('Bash', 'git push'))).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  expect(events).toEqual([{ type: 'denied', name: 'Bash', input: { command: 'git push' }, by: 'rule' }]);
});

test("a call that needs permission goes to the owner with Claude Code's reason; its own question tool is refused", async () => {
  const signal = new AbortController().signal;
  const asked: unknown[] = [];
  const ask = async (r: unknown) => (asked.push(r), { allow: true as const });
  const said: string[] = [];
  const say = async (words: string) => void said.push(words);
  expect(await askOwner(ask, 'Bash', { command: 'ls' }, { signal, say, decisionReason: ' write access ' })).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
  expect(asked).toEqual([{ name: 'Bash', input: { command: 'ls' }, reason: 'write access' }]);
  expect(await askOwner(async () => ({ allow: false, message: 'no' }), 'Bash', { command: 'ls' }, { signal, say })).toEqual({ behavior: 'deny', message: 'no' });
  // what the owner wrote with it goes in as their message, not with the refusal
  expect(said).toEqual([]);
  expect(await askOwner(async () => ({ allow: false, message: 'no', words: 'Use a new commit.' }), 'Bash', { command: 'ls' }, { signal, say })).toEqual({ behavior: 'deny', message: 'no' });
  expect(said).toEqual(['Use a new commit.']);
  const q = await askOwner(ask, 'AskUserQuestion', {}, { signal, say });
  expect(q.behavior === 'deny' && q.message).toContain('mcp__obeya__ask');
  expect(asked).toHaveLength(1);
  // the settings' own question says what they ask before, instead of Claude Code's words for it
  await askOwner(ask, 'Bash', { command: 'git push' }, { signal, say, decisionReason: 'a hook asked', before: 'git push' });
  expect(asked.at(-1)).toEqual({ name: 'Bash', input: { command: 'git push' }, before: 'git push' });
});

test("Claude Code's question whether to go on with another model is told from its other dialogs", () => {
  const payload = { originalModel: 'claude-opus-5-5', fallbackModel: 'claude-opus-4-8', apiRefusalCategory: 'cyber', retractedMessageUuids: [] };
  expect(modelDialog({ dialogKind: 'refusal_fallback_prompt', payload })).toEqual({ type: 'flagged', from: 'claude-opus-5-5', to: 'claude-opus-4-8' });
  expect(modelDialog({ dialogKind: 'something_else', payload })).toBeUndefined();
});

test('a message waits for what the session is held by, in the middle of it too', async () => {
  const inbox = new Inbox();
  inbox.push('one');
  const it = inbox[Symbol.asyncIterator]();
  expect((await it.next()).value.message.content).toBe('one');
  let release!: () => void;
  inbox.hold(new Promise<void>((r) => (release = r)));
  inbox.push('two');
  let got = false;
  const next = it.next().then((m) => ((got = true), m.value.message.content));
  await Bun.sleep(5);
  expect(got).toBe(false);
  release();
  expect(await next).toBe('two');
});

test("a resumed session's first message waits for its MCP servers to connect, at most a while", async () => {
  const inbox = new Inbox();
  let connect!: () => void;
  inbox.held = new Promise((r) => (connect = r));
  inbox.push('Feedback.');
  let got: unknown;
  void inbox[Symbol.asyncIterator]().next().then((m) => (got = m.value));
  await Bun.sleep(10);
  expect(got).toBeUndefined();
  connect();
  await until(() => got);
  expect((got as { message: { content: string } }).message.content).toBe('Feedback.');

  // the claude.ai connectors are listed only after a moment, before Obeya's own server, then connect
  let asked = 0;
  const listed = (n: number) => ({
    mcpServerStatus: async () => {
      asked++;
      const chrome = { name: 'claude-in-chrome', status: 'connected' };
      if (asked === 1) return [chrome];
      if (asked === 2) return [chrome, { name: 'claude.ai Docs', status: 'pending' }];
      return [chrome, { name: 'claude.ai Docs', status: asked > n ? 'connected' : 'pending' }, { name: 'claude.ai Mail', status: 'failed' }, { name: 'obeya', status: 'connected' }];
    },
  });
  await mcpSettled(listed(3), 'obeya', 5000);
  expect(asked).toBe(4);
  // one that never connects, or a CLI that never answers, holds the message no longer than the bound
  const started = Date.now();
  asked = 0;
  await mcpSettled(listed(Infinity), 'obeya', 300);
  await mcpSettled({ mcpServerStatus: () => new Promise(() => {}) }, 'obeya', 100);
  expect(Date.now() - started).toBeLessThan(1500 * PATIENCE);
});

test('a message sent while a turn ends is still to come; one the turn took mid-way is not', async () => {
  const inbox = new Inbox();
  const sent = inbox[Symbol.asyncIterator]();
  const uuid = async () => ((await sent.next()).value as { uuid: string }).uuid;
  inbox.push('Reply.');
  const reply = await uuid();
  inbox.push('Your work is on main now.');
  const landed = await uuid();
  // the reply's turn ended before the landing came: a turn of its own follows
  expect(inbox.taken({ user_message_uuids: [reply] })).toBe(false);
  expect(inbox.taken({ user_message_uuids: [landed] })).toBe(true);
  // taken in the middle of the turn, it is listed with the turn's result
  inbox.push('Go on.');
  inbox.push('A note.');
  expect(inbox.taken({ user_message_uuids: [await uuid(), await uuid()] })).toBe(true);
  // a CLI that lists nothing is taken at its word
  inbox.push('More.');
  expect(inbox.taken({})).toBe(true);
});

test("the owner's words reach Claude Code as a user message, before the step they waited for goes on; Obeya's news stays the hook's context", async () => {
  const inbox = new Inbox();
  const sent = inbox[Symbol.asyncIterator]();
  const dir = mkdtempSync(join(tmpdir(), 'words-'));
  const shot = join(dir, 'shot.png');
  writeFileSync(shot, 'PNG');
  let words: OwnersWords | undefined = { text: 'A note from the owner:\n\n30 days, not 14.', images: [shot, join(dir, 'gone.png')] };
  let news: string | undefined = 'The owner’s standing preferences changed.';
  const spec = { contextUpdate: () => [news, (news = undefined)][0], ownersWords: () => [words, (words = undefined)][0] };
  const step = (more: object = {}) => ({ hook_event_name: 'PostToolUse', tool_name: 'Edit', ...more }) as unknown as HookInput;
  // a subagent's step takes nothing
  expect(await afterStep(spec, inbox, step({ agent_id: 'a1' }))).toEqual({});
  let over = false;
  const result = afterStep(spec, inbox, step()).finally(() => (over = true));
  const m = (await sent.next()).value as SDKUserMessage;
  // a screenshot that is gone does not keep the words back
  expect(m.message.content).toMatchObject([{ type: 'text', text: 'A note from the owner:\n\n30 days, not 14.' }, { type: 'image' }]);
  expect(m.message.content).toHaveLength(2);
  // the text is Obeya's around the owner's words: it does not pass for typed by a person
  expect(m).toMatchObject({ type: 'user' });
  expect(m).not.toHaveProperty('origin');
  // Claude Code has it only once the SDK asks for the next message: until then the step waits
  await Bun.sleep(10);
  expect(over).toBe(false);
  void sent.next();
  expect(await result).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'The owner’s standing preferences changed.' } });
  expect(await afterStep(spec, inbox, step({ hook_event_name: 'PostToolUseFailure' }))).toEqual({});
  rmSync(dir, { recursive: true, force: true });
});

test.skipIf(process.platform === 'win32')("Claude Code here runs out of the terminal's process group: Ctrl-C reaches Obeya alone, which ends it and what it runs as it stops", async () => {
  let stderr = '';
  // the agent and a command it runs, each saying its process group
  const p = spawnHere((t) => (stderr += t))({ command: 'sh', args: ['-c', 'echo "$(ps -o pgid= -p $$) $$"; sh -c \'echo "$(ps -o pgid= -p $$)"; sleep 30\' & echo "not logged in" >&2; wait'], env: { PATH: process.env.PATH }, cwd: process.cwd(), signal: new AbortController().signal });
  const out: string[] = [];
  p.stdout.setEncoding('utf8').on('data', (d: string) => out.push(...d.split('\n').filter(Boolean)));
  await until(() => out.length >= 2, 10_000 * PATIENCE);
  const [group = '', pid] = out[0]!.trim().split(/\s+/);
  expect(group).toBe(pid!);
  expect(group).not.toBe(Bun.spawnSync(['ps', '-o', 'pgid=', '-p', String(process.pid)]).stdout.toString().trim());
  expect(out[1]!.trim()).toBe(group);
  const exited = new Promise<string | null>((r) => p.once('exit', (_code: number | null, signal: NodeJS.Signals | null) => r(signal)));
  endAgentsHere();
  expect(await exited).toBe('SIGTERM');
  // the command it ran went with it: it got the signal too, and is gone once it was reaped, which
  // may come a moment after the agent's own exit
  const alive = () => {
    try {
      return process.kill(-Number(group), 0);
    } catch {
      return false;
    }
  };
  await until(() => !alive());
  expect(withStderr('Claude Code process exited with code 1', stderr)).toBe('Claude Code process exited with code 1. stderr: not logged in');
  expect(withStderr('x. stderr: not logged in', stderr)).toBe('x. stderr: not logged in');
});

test("Claude Code here runs below normal priority, and so does what it starts; the server keeps its own", async () => {
  const own = getPriority();
  // the agent and a command it runs at once, each saying its priority. On macOS and Linux a shell,
  // which starts it within a millisecond: before a priority set once it runs would have come
  const [command, ...args] =
    process.platform === 'win32'
      ? [process.execPath, '-e', "const os = require('os'); const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']); setTimeout(() => { console.log(os.getPriority(), os.getPriority(c.pid)); c.kill(); }, 300);"]
      : ['sh', '-c', 'sleep 30 & echo $(ps -o ni= -p $$) $(ps -o ni= -p $!); kill $!'];
  const p = spawnHere(() => {})({ command: command!, args, env: { ...process.env }, cwd: process.cwd(), signal: new AbortController().signal });
  let out = '';
  p.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
  // 'close', not 'exit': only then has all it printed arrived
  expect(await new Promise<number | null>((r) => (p as unknown as ChildProcess).once('close', r))).toBe(0);
  const lowered = Math.max(AGENT_PRIORITY, own);
  expect(out.trim().split(/\s+/).map(Number)).toEqual([lowered, lowered]);
  expect(AGENT_PRIORITY).toBeGreaterThan(0);
  expect(getPriority()).toBe(own);
});
