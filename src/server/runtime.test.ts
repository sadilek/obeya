import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { type AgentEvent, type AgentTool, claudeUnreachable, cleanEnv, failureReason, limitedRuntime, OUTAGE_OVER, outageRetry, withLimitWait, withRepoTrust, withRest, withSpend, withToolNews } from './runtime';
import { Store } from './db';
import { MESSAGES } from '../core/messages';
import { FakeRuntime } from './testing';
import { HarnessLimits } from './limits';

test('an agent with onLimit waits for the usage limit and goes on where it stopped once it lifts; one without fails on it', async () => {
  const fake = new FakeRuntime();
  const runtime = withLimitWait(fake, 10);
  const events: AgentEvent[] = [];
  const waits: (number | undefined)[] = [];
  const session = runtime.start({ cwd: '/r', system: '', tools: [], onLimit: (until) => waits.push(until), onEvent: (e) => events.push(e) }, 'Los.');
  const s = fake.last;
  const limit = (ms: number) => {
    s.emit({ type: 'error', message: "You've hit your session limit", limit: { resetsAt: Date.now() + ms } });
    s.emit({ type: 'idle' });
  };
  limit(20);
  // neither the error nor the end of the turn it stopped
  expect(events).toEqual([]);
  expect(waits).toHaveLength(1);
  expect(waits[0]! - Date.now()).toBeGreaterThan(20);
  await new Promise((r) => setTimeout(r, 50));
  expect(waits.at(-1)).toBeUndefined();
  expect(s.inbox).toEqual(['Los.', 'The usage limit that stopped your last turn has reset. Go on where you stopped.']);
  // a turn after it ends as ever; another error is one
  s.emit({ type: 'idle' });
  s.emit({ type: 'error', message: 'boom' });
  expect(events).toEqual([{ type: 'idle' }, { type: 'error', message: 'boom' }]);
  // closed while it waits, it waits no more
  limit(10_000);
  expect(waits).toHaveLength(3);
  session.close();
  expect(waits).toHaveLength(4);
  expect(waits.at(-1)).toBeUndefined();
  expect(s.closed).toBe(true);
  await new Promise((r) => setTimeout(r, 30));
  expect(s.inbox).toHaveLength(2);

  // without onLimit, the limit is the agent's to handle
  const plain: AgentEvent[] = [];
  runtime.start({ cwd: '/r', system: '', tools: [], onEvent: (e) => plain.push(e) }, 'Los.');
  fake.last.emit({ type: 'error', message: 'limit', limit: {} });
  expect(plain).toEqual([{ type: 'error', message: 'limit', limit: {} }]);
});

test('an agent with onLimit waits out an outage the same way, told so, and tries again later each time it fails', async () => {
  const fake = new FakeRuntime();
  const runtime = withLimitWait(fake, 10);
  const events: AgentEvent[] = [];
  const waits: [number | undefined, boolean | undefined][] = [];
  runtime.start({ cwd: '/r', system: '', tools: [], onLimit: (until, outage) => waits.push([until, outage]), onEvent: (e) => events.push(e) }, 'Los.');
  const s = fake.last;
  s.emit({ type: 'error', message: 'Failed to authenticate. API Error: 403 Attention Required! | Cloudflare', limit: { resetsAt: Date.now() + 20, outage: true } });
  s.emit({ type: 'idle' });
  expect(events).toEqual([]);
  expect(waits[0]![1]).toBe(true);
  await new Promise((r) => setTimeout(r, 50));
  expect(waits.at(-1)).toEqual([undefined, undefined]);
  expect(s.inbox.at(-1)).toBe(OUTAGE_OVER);
});

test('an agent waiting for the usage limit goes on at once when its harness lifts before its time, not for another harness', async () => {
  const fake = new FakeRuntime();
  const limits = new HarnessLimits(30);
  const runtime = withLimitWait(fake, 10, limits);
  const waits: (number | undefined)[] = [];
  runtime.start({ cwd: '/r', system: '', tools: [], onLimit: (until) => waits.push(until), onEvent: () => {} }, 'Los.');
  const s = fake.last;
  s.emit({ type: 'session', id: 'claude-session' });
  s.emit({ type: 'error', message: "You've hit your weekly limit", limit: { resetsAt: Date.now() + 3_600_000 } });
  s.emit({ type: 'idle' });
  limits.hit('claude', Date.now() + 3_600_000);
  limits.hit('codex', Date.now() + 3_600_000);
  // codex lifts: not what it waits for
  limits.lifted('codex');
  expect(s.inbox).toEqual(['Los.']);
  // an agent on Claude Code works again (the owner reset the limit): it goes on now, and its wait is over once it works
  limits.lifted('claude');
  expect(s.inbox).toEqual(['Los.', 'The usage limit that stopped your last turn has reset. Go on where you stopped.']);
  expect(waits.at(-1)).toBeDefined();
  s.emit({ type: 'text', text: 'Weiter.' });
  expect(waits.at(-1)).toBeUndefined();
  // stopped again, the next lift so soon after is told once the gap has passed
  s.emit({ type: 'error', message: "You've hit your weekly limit", limit: { resetsAt: Date.now() + 3_600_000 } });
  s.emit({ type: 'idle' });
  limits.hit('claude', Date.now() + 3_600_000);
  limits.lifted('claude');
  expect(s.inbox).toHaveLength(2);
  await new Promise((r) => setTimeout(r, 60));
  expect(s.inbox).toHaveLength(3);
});

test('a try after a lift that meets the limit again says it waits anew without news; news of a lift the limit overtook is not told', async () => {
  for (const resetsAt of [Date.now() + 3_600_000, undefined]) {
    const fake = new FakeRuntime();
    const limits = new HarnessLimits(30);
    const runtime = withLimitWait(fake, 10, limits);
    const waits: [number | undefined, boolean | undefined][] = [];
    runtime.start({ cwd: '/r', system: '', tools: [], onLimit: (until, _, again) => waits.push([until, again]), onEvent: () => {} }, 'Los.');
    const s = fake.last;
    // without a reset time the harness says nothing of when it lifts: each stop is a try later
    const weekly = () => {
      s.emit({ type: 'error', message: "You've hit your weekly limit", limit: resetsAt ? { resetsAt } : {} });
      s.emit({ type: 'idle' });
      limits.hit('claude', resetsAt ?? Date.now() + 3_600_000);
    };
    s.emit({ type: 'session', id: 'claude-session' });
    weekly();
    expect(waits).toEqual([[expect.any(Number), false]]);
    // another model works on: the lift was not this one's, and its try meets the limit again
    limits.lifted('claude');
    expect(s.inbox).toHaveLength(2);
    weekly();
    // the same wait: nothing new to tell the owner
    expect(waits.at(-1)).toEqual([expect.any(Number), true]);
    // news of the next lift waits for the gap, and the limit holds again before then: it is not told
    limits.lifted('claude');
    limits.hit('claude', resetsAt ?? Date.now() + 3_600_000);
    await new Promise((r) => setTimeout(r, 60));
    expect(s.inbox).toHaveLength(2);
    // a lift after the gap: it tries again, works, and its wait is over
    limits.lifted('claude');
    await new Promise((r) => setTimeout(r, 60));
    expect(s.inbox).toHaveLength(3);
    s.emit({ type: 'text', text: 'Weiter.' });
    expect(waits.at(-1)).toEqual([undefined, undefined]);
  }
});

test('a session started at a faked limit that lifts early hears, in order, all it was sent meanwhile', async () => {
  const fake = new FakeRuntime();
  const runtime = limitedRuntime(Date.now() + 3_600_000, { at: Date.now() + 400, runtime: fake });
  const events: string[] = [];
  const s = runtime.start({ cwd: '/r', system: '', tools: [], onEvent: (e) => events.push(e.type) }, 'Die Aufgabe.');
  await new Promise((r) => setTimeout(r, 250));
  expect(events).toContain('error');
  await new Promise((r) => setTimeout(r, 100));
  // sent just before the lift: its turn fails at the limit only after the lift
  s.send('Eine Notiz.');
  expect(fake.sessions).toHaveLength(0);
  await new Promise((r) => setTimeout(r, 100));
  const failed = events.filter((e) => e === 'error').length;
  s.send('Es geht weiter.', ['/tmp/shot.png']);
  expect(fake.sessions).toHaveLength(1);
  expect(fake.last.inbox).toEqual(['Die Aufgabe.', 'Eine Notiz.', 'Es geht weiter.']);
  // the turn still pending from before the lift fails no more: the real session goes on
  await new Promise((r) => setTimeout(r, 250));
  expect(events.filter((e) => e === 'error')).toHaveLength(failed);
  s.close();
});

test('a limit whose time came lifts without telling the agents waiting for it', async () => {
  const limits = new HarnessLimits(0);
  const heard: string[] = [];
  limits.onLift((h) => heard.push(h));
  limits.hit('claude', Date.now() + 10);
  await new Promise((r) => setTimeout(r, 30));
  expect(limits.of('claude')).toBeUndefined();
  limits.lifted('claude');
  expect(heard).toEqual([]);
  limits.hit('claude', Date.now() + 60_000, false, 'box');
  limits.lifted('claude', 'box');
  expect(heard).toEqual(['claude']);
});

test('the turns an outage stopped are tried again soon at first, then every quarter of an hour', () => {
  const now = Date.parse('2026-11-13T10:15:00Z');
  expect([0, 1, 2, 3, 4, 5, 40].map((n) => (outageRetry(n, now) - now) / 60_000)).toEqual([1, 2, 5, 10, 15, 15, 15]);
});

test('a failure that says the Claude API could not be reached is an outage; a refusal of the API itself is not', () => {
  for (const m of [
    'Failed to authenticate. API Error: 403 Attention Required! | Cloudflare',
    'API Error: 403 <html><head><title>Attention Required! | Cloudflare</title>',
    'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    'API Error: Repeated 529 Overloaded errors',
    'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
    'API Error: 503 Service Unavailable',
    'API Error: Connection error.',
    'API Error: Request timed out.',
  ])
    expect([m, claudeUnreachable(m)]).toEqual([m, true]);
  for (const m of [
    'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"Your organization does not have access"}}',
    'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid bearer token"}}',
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}',
    "You've hit your session limit · resets 2:40pm",
    'Not logged in · Please run /login',
  ])
    expect([m, claudeUnreachable(m)]).toEqual([m, false]);
  expect(failureReason('Failed to authenticate. API Error: 403 Attention Required! | Cloudflare', MESSAGES.en)).toContain('status.claude.com');
  // a lost login stays one
  expect(failureReason('Failed to authenticate. API Error: 401 Invalid bearer token', MESSAGES.en)).toBe(MESSAGES.en.failure.notLoggedIn);
});

test("an agent's environment keeps a machine's Claude login but not another session's marks", () => {
  const env = cleanEnv({ PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 't', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDECODE: '1', OBEYA_SUPERVISED: '1', OBEYA_FROM_APP: '1', BUN_BE_BUN: '1' });
  expect(env).toEqual({ PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 't' });
});

test('a session switched to another model resumes on it once it gave up its process', async () => {
  const fake = new FakeRuntime();
  const session = withLimitWait(withRest(fake, 10)).start({ cwd: '/r', system: '', model: 'opus', tools: [], onLimit: () => {}, onEvent: () => {} }, 'Go.');
  fake.last.emit({ type: 'session', id: 's1' });
  session.switchModel!('claude-opus-4-8');
  expect(fake.last.models).toEqual(['claude-opus-4-8']);
  fake.last.emit({ type: 'idle' });
  await Bun.sleep(40);
  session.send('Go on.');
  await Bun.sleep(0);
  expect(fake.sessions).toHaveLength(2);
  expect(fake.last.spec).toMatchObject({ resume: 's1', model: 'claude-opus-4-8' });
});

test('a session waiting past the prompt cache gives up its process, and the next message resumes it by its id', async () => {
  const fake = new FakeRuntime();
  const runtime = withRest(fake, 30);
  const events: AgentEvent[] = [];
  let ended = false;
  const session = runtime.start({ cwd: '/r', system: 'You work on a card.', tools: [], onEvent: (e) => events.push(e) }, 'Go.');
  void session.done.then(() => (ended = true));
  const first = fake.last;
  first.emit({ type: 'session', id: 's1' });
  // in a turn, and waiting for its background work, it keeps its process
  await Bun.sleep(60);
  first.emit({ type: 'idle', background: 1 });
  await Bun.sleep(60);
  expect(first.closed).toBe(false);
  // the work ends without a turn after it: now it only waits
  first.emit({ type: 'background', tasks: [] });
  await Bun.sleep(60);
  expect(first.closed).toBe(true);
  expect(fake.sessions).toHaveLength(1);
  expect(ended).toBe(false);
  // what the process given up still says counts for nothing
  first.emit({ type: 'text', text: 'late' });
  expect(events.map((e) => e.type)).toEqual(['session', 'idle', 'background']);
  session.send('Feedback.');
  await Bun.sleep(0);
  const second = fake.last;
  expect(fake.sessions).toHaveLength(2);
  expect(second.spec.resume).toBe('s1');
  expect(second.spec.system).toBe('You work on a card.');
  expect(second.inbox).toEqual(['Feedback.']);
  second.emit({ type: 'text', text: 'On it.' });
  expect(events.at(-1)).toEqual({ type: 'text', text: 'On it.' });
  // a message after the turn's end keeps it awake; the turn's end with another to follow too
  second.emit({ type: 'idle', more: true });
  await Bun.sleep(60);
  expect(second.closed).toBe(false);
  // (sent in the same tick: a pause before it outlasted the rest on a busy machine)
  second.emit({ type: 'idle' });
  session.send('More.');
  await Bun.sleep(60);
  expect(second.closed).toBe(false);
  expect(second.inbox).toEqual(['Feedback.', 'More.']);
  // closed, the session ends; and one closed while resting ends at once
  session.close();
  await session.done;
  expect(second.closed).toBe(true);
  const other = runtime.start({ cwd: '/r', system: '', tools: [], onEvent: () => {} }, 'Go.');
  fake.last.emit({ type: 'session', id: 's2' });
  fake.last.emit({ type: 'idle' });
  await Bun.sleep(60);
  other.close();
  await other.done;
  expect(fake.sessions).toHaveLength(3);
});

test('a session that never said its id keeps its process: it could not be resumed', async () => {
  const fake = new FakeRuntime();
  withRest(fake, 10).start({ cwd: '/r', system: '', tools: [], onEvent: () => {} }, 'Go.');
  fake.last.emit({ type: 'idle' });
  await Bun.sleep(40);
  expect(fake.last.closed).toBe(false);
});

test("an agent whose repository's trust takes git to tell starts once it is told, with what it was sent meanwhile; closed before, it never starts", async () => {
  const fake = new FakeRuntime();
  let tell!: (held: boolean) => void;
  const runtime = withRepoTrust(fake, () => new Promise<boolean>((r) => (tell = r)));
  const spec = { cwd: '/nowhere', system: 'Work.', tools: [], onEvent: () => {} };
  const session = runtime.start(spec, 'Start.');
  session.send('And this.');
  expect(fake.sessions).toHaveLength(0);
  tell(true);
  await Bun.sleep(0);
  expect(fake.last.spec.untrusted).toBe(true);
  expect(fake.last.inbox).toEqual(['Start.', 'And this.']);
  session.close();
  expect(fake.last.closed).toBe(true);
  await session.done;

  const closed = runtime.start(spec, 'Start.');
  closed.close();
  tell(false);
  await closed.done;
  expect(fake.sessions).toHaveLength(1);
});

test("an agent's cost goes to the card it works for, else to the canvas, and never to the agent's own handler", () => {
  const fake = new FakeRuntime();
  const spent: [string | undefined, string, number][] = [];
  const runtime = withSpend(fake, (card, session, usd) => spent.push([card, session, usd]));
  const events: AgentEvent[] = [];
  runtime.start({ cwd: '/r', system: '', tools: [], spendOn: 'card-1', onEvent: (e) => events.push(e) }, 'Los.');
  fake.last.emit({ type: 'spend', session: 's1', usd: 0.5 });
  fake.last.emit({ type: 'idle' });
  runtime.start({ cwd: '/r', system: '', tools: [], onEvent: (e) => events.push(e) }, 'Los.');
  fake.last.emit({ type: 'spend', session: 's2', usd: 0.25 });
  expect(spent).toEqual([
    ['card-1', 's1', 0.5],
    [undefined, 's2', 0.25],
  ]);
  expect(events).toEqual([{ type: 'idle' }]);
});

describe('a resumed session hears which of Obeya\'s tools changed since it last heard of them', () => {
  const tool = (name: string, description: string, schema: z.ZodRawShape): AgentTool => ({ name, description, schema, run: () => 'ok' });
  const v1 = [tool('ask', 'Ask the owner.', { question: z.string() }), tool('report', 'A status line.', { status: z.string() }), tool('old', 'Gone soon.', {})];
  // `ask` takes a new parameter, `report` stays, `old` went and `show_demo` came
  const v2 = [tool('ask', 'Ask the owner.', { question: z.string(), demo: z.object({ result: z.boolean().optional() }).optional() }), tool('report', 'A status line.', { status: z.string() }), tool('show_demo', 'Show a demo.', { dir: z.string() })];
  const setUp = () => {
    const fake = new FakeRuntime();
    return { fake, runtime: withToolNews(fake, new Store(':memory:')) };
  };
  const spec = (tools: AgentTool[], resume?: string) => ({ cwd: '/r', system: '', tools, ...(resume ? { resume } : {}), onEvent: () => {} });

  test('on Claude Code: each changed tool with its definition now, and those gone; the new one Claude Code adds by itself', () => {
    const { fake, runtime } = setUp();
    runtime.start(spec(v1), 'Los.');
    fake.last.emit({ type: 'session', id: 'sess-1' });
    fake.last.emit({ type: 'idle' });
    runtime.start(spec(v1, 'sess-1'), 'Obeya was restarted.');
    // nothing changed: the message as it was
    expect(fake.last.inbox).toEqual(['Obeya was restarted.']);
    runtime.start(spec(v2, 'sess-1'), 'Obeya was restarted.');
    const told = fake.last.inbox[0]!;
    expect(told).toStartWith("Obeya's tools changed since this session last heard of them");
    expect(told).toContain('mcp__obeya__ask: Ask the owner.\nInput schema: {"type":"object","properties":{"question":{"type":"string"},"demo":');
    expect(told).toContain('"result":{"type":"boolean"}');
    expect(told).toContain('Gone, calling it fails: mcp__obeya__old.');
    expect(told).not.toContain('report');
    expect(told).not.toContain('show_demo');
    expect(told).toEndWith('\n\nObeya was restarted.');
    fake.last.emit({ type: 'session', id: 'sess-1' });
    fake.last.emit({ type: 'idle' });
    // told once: resumed again, it hears nothing more
    runtime.start(spec(v2, 'sess-1'), 'Weiter.');
    expect(fake.last.inbox).toEqual(['Weiter.']);
  });

  test('on Codex: by their names in its namespace, and the tool it cannot reach', () => {
    const { fake, runtime } = setUp();
    runtime.start(spec(v1), 'Los.');
    fake.last.emit({ type: 'session', id: 'codex:t-1' });
    fake.last.emit({ type: 'idle' });
    runtime.start(spec(v2, 'codex:t-1'), 'Weiter.');
    const told = fake.last.inbox[0]!;
    expect(told).toContain('\n\nask: Ask the owner.');
    expect(told).toContain('Gone, calling it fails: old.');
    expect(told).toContain('New since, but this session cannot call it: show_demo.');
  });

  test('a session started without a message hears it with the first one sent; one never seen start hears nothing', () => {
    const { fake, runtime } = setUp();
    runtime.start(spec(v1), 'Los.');
    fake.last.emit({ type: 'session', id: 'sess-1' });
    fake.last.emit({ type: 'idle' });
    const session = runtime.start(spec(v2, 'sess-1'));
    fake.last.emit({ type: 'session', id: 'sess-1' });
    fake.last.emit({ type: 'idle' });
    expect(fake.last.inbox).toEqual([]);
    session.send('Die Antwort.');
    session.send('Noch etwas.');
    expect(fake.last.inbox[0]).toContain('mcp__obeya__ask: Ask the owner.');
    expect(fake.last.inbox[1]).toBe('Noch etwas.');
    runtime.start(spec(v2, 'sess-unknown'), 'Weiter.');
    expect(fake.last.inbox).toEqual(['Weiter.']);
  });

  test('a session that ends before it was told hears of the change when it resumes next', () => {
    const { fake, runtime } = setUp();
    runtime.start(spec(v1), 'Los.');
    fake.last.emit({ type: 'session', id: 'sess-1' });
    fake.last.emit({ type: 'idle' });
    const waiting = runtime.start(spec(v2, 'sess-1'));
    fake.last.emit({ type: 'session', id: 'sess-1' });
    fake.last.emit({ type: 'idle' });
    waiting.close();
    runtime.start(spec(v2, 'sess-1'), 'Weiter.');
    expect(fake.last.inbox[0]).toContain('mcp__obeya__ask: Ask the owner.');
  });
  test('a turn that fails before the session took its message tells the news again at the next resume', () => {
    const { fake, runtime } = setUp();
    runtime.start(spec(v1), 'Los.');
    fake.last.emit({ type: 'session', id: 'sess-1' });
    fake.last.emit({ type: 'idle' });
    runtime.start(spec(v2, 'sess-1'), 'Weiter.');
    fake.last.emit({ type: 'session', id: 'sess-1' });
    fake.last.emit({ type: 'error', message: 'the turn could not start' });
    runtime.start(spec(v2, 'sess-1'), 'Weiter.');
    expect(fake.last.inbox[0]).toContain('mcp__obeya__ask: Ask the owner.');
  });

  test('on Codex, a tool new since the thread started is named once, and never described as callable when it changes later', () => {
    const { fake, runtime } = setUp();
    runtime.start(spec(v1), 'Los.');
    fake.last.emit({ type: 'session', id: 'codex:t-1' });
    fake.last.emit({ type: 'idle' });
    runtime.start(spec(v2, 'codex:t-1'), 'Weiter.');
    fake.last.emit({ type: 'session', id: 'codex:t-1' });
    fake.last.emit({ type: 'idle' });
    const v3 = v2.map((t) => (t.name === 'show_demo' ? tool('show_demo', 'Show a demo, now with a summary.', { dir: z.string(), summary: z.string() }) : t));
    runtime.start(spec(v3, 'codex:t-1'), 'Noch etwas.');
    expect(fake.last.inbox).toEqual(['Noch etwas.']);
  });
});
