#!/usr/bin/env bun
// A stand-in for OpenCode's CLI (`opencode`) in tests (opencode.test.ts). `opencode acp` speaks the
// Agent Client Protocol over stdio and plays a turn by what the user's text asks for, with Obeya's
// plugin as OpenCode runs it: each tool call posted before and after it runs, and its permission
// posted, to `OBEYA_OPENCODE_HOOK`, whose answer decides it. Every request it gets goes to the file
// `FAKE_OPENCODE_LOG` names, a JSON line each, the first (`env`) with what its environment says.
//
// - `tool <name> <json>`: calls Obeya's tool through the MCP server its configuration names and says what it returned.
// - `run <cmd>`: runs a shell command (permission `shell`), says `ran: <output>` or `denied: <why>`.
// - `write <path> <text>`: writes a file with the file tool (permissions `external_directory` for
//   one outside the workspace, then `edit`), says `wrote <path>` or `denied: <why>`.
// - `question`: OpenCode's own question tool, says `denied: <why>` where refused.
// - `usage <used> <size>`: reports the context used of the model's and a cost, says `done`.
// - `wait`: the turn goes on until steered (`_session/steering`: it says `steered: <text>`) or
//   cancelled (`session/cancel`, without a word).
// - `big <chars>`: a request to the model of that size, posted as Obeya's plugin does; says `big done`.
// - `slow`: the turn goes on until a steer comes too late for it (`FAKE_OPENCODE_LATE_STEER`), says `slow done`.
// - `stream <words>`: says each word as a piece of its own.
// - `fail`: the turn fails with a provider's error.
// - anything else: says `echo: <text>`.
//
// As the CLI: `--version` says `opencode v2.4.4`; `models --standalone` lists the models below;
// `api experimental.usage.limits` answers with the limits `FAKE_OPENCODE_USAGE` holds (`fail`: fails);
// `serve --stdio` serves them with their names, providers and variants until its stdin closes, on
// the port `--port` names (0: one of its own).
// `FAKE_OPENCODE_NO_STEERING` makes `initialize` offer no steering; `FAKE_OPENCODE_LATE_STEER` makes
// a steer wait for the turn to end and then be kept for the next turn, as OpenCode does with one that
// comes just as the turn ends. `serve` also tells of a session (it lives in
// `FAKE_OPENCODE_SESSION_DIR`, else `/elsewhere`) and moves one, which goes to the log as `move`.
// `FAKE_OPENCODE_VERSION` is the version it says; `FAKE_OPENCODE_NO_PLUGIN` loads no Obeya plugin.
// `FAKE_OPENCODE_LOCAL_LATE` has it find the local server's models late, as OpenCode does where that
// server answers slowly: `models` leaves them out, `serve` lists them only after as many milliseconds as it says.

import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

const args = process.argv.slice(2);

/** The models it lists: id, name, variants, price, and provider. */
const MODELS = [
  { providerID: 'ollama', id: 'qwen3-coder:30b', name: 'qwen3-coder:30b', variants: [], cost: [] },
  { providerID: 'openrouter', id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', variants: ['none', 'low', 'high', 'xhigh'], cost: [{ input: 0.1, output: 0.4 }] },
  { providerID: 'openrouter', id: 'nvidia/nemotron-3-ultra:free', name: 'Nemotron 3 Ultra (free)', variants: ['medium', 'high'], cost: [{ input: 0, output: 0 }] },
  { providerID: 'openrouter', id: 'openrouter/auto', name: 'Auto Router', variants: [], cost: [{ input: 0, output: 0 }] },
  { providerID: 'opencode', id: 'big-pickle', name: 'Big Pickle', variants: ['low', 'high', 'max'], cost: [{ input: 0, output: 0 }] },
];
const PROVIDERS = [
  { id: 'ollama', name: 'Ollama', settings: { baseURL: 'http://127.0.0.1:11434/v1' } },
  { id: 'openrouter', name: 'OpenRouter', settings: { baseURL: 'https://openrouter.ai/api/v1' } },
  { id: 'opencode', name: 'OpenCode', settings: { baseURL: 'https://opencode.ai/inference/openai/v1' } },
];
const DEFAULT = MODELS[4]!;
const ids = MODELS.map((m) => `${m.providerID}/${m.id}`);

if (args[0] === '--version') {
  console.log(`opencode v${process.env.FAKE_OPENCODE_VERSION ?? '2.4.4'}`);
  process.exit(0);
}
const late = Number(process.env.FAKE_OPENCODE_LOCAL_LATE ?? 0);
const local = (providerID: string) => providerID === 'ollama';
if (args[0] === 'api' && args[1] === 'experimental.usage.limits') {
  // what OpenCode's server answers: the Console login's limits (`FAKE_OPENCODE_USAGE`, JSON; none without), or its error
  if (process.env.FAKE_OPENCODE_USAGE === 'fail') {
    console.error('Error: OpenCode Console usage limits timed out');
    process.exit(1);
  }
  console.log(JSON.stringify({ location: { directory: process.cwd() }, data: JSON.parse(process.env.FAKE_OPENCODE_USAGE ?? 'null') }));
  process.exit(0);
}
if (args[0] === 'models') {
  for (const id of ids) if (!late || !local(id.slice(0, id.indexOf('/')))) console.log(id);
  process.exit(0);
}
if (args[0] === 'serve') {
  const password = process.env.OPENCODE_SERVER_PASSWORD;
  const started = Date.now();
  const found = (providerID: string) => !late || !local(providerID) || Date.now() - started > late;
  const at = args.indexOf('--port');
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: at >= 0 ? Number(args[at + 1]) : 0,
    fetch(req) {
      if (req.headers.get('authorization') !== `Basic ${btoa(`opencode:${password}`)}`) return Response.json({ _tag: 'UnauthorizedError' }, { status: 401 });
      const path = new URL(req.url).pathname;
      const moved = /^\/api\/session\/([^/]+)\/move$/.exec(path);
      if (moved && req.method === 'POST') {
        return req.json().then((body) => {
          if (process.env.FAKE_OPENCODE_LOG) appendFileSync(process.env.FAKE_OPENCODE_LOG, `${JSON.stringify({ method: 'move', params: { sessionID: moved[1], ...(body as object) } })}\n`);
          return new Response(null, { status: 204 });
        });
      }
      const session = /^\/api\/session\/([^/]+)$/.exec(path);
      if (session) return Response.json({ data: { id: session[1], location: { directory: process.env.FAKE_OPENCODE_SESSION_DIR ?? '/elsewhere' } } });
      const data =
        path === '/api/model'
          ? MODELS.filter((m) => found(m.providerID)).map((m) => ({ ...m, variants: m.variants.map((id) => ({ id })) }))
          : path === '/api/provider'
            ? PROVIDERS.filter((p) => found(p.id))
            : path === '/api/model/default'
              ? DEFAULT
              : null;
      return data ? Response.json({ location: { directory: process.cwd() }, data }) : new Response('', { status: 404 });
    },
  });
  console.log(JSON.stringify({ url: `http://127.0.0.1:${server.port}` }));
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('close', () => process.exit(0));
} else if (args[0] !== 'acp') {
  console.error(`fake opencode: no ${args.join(' ')}`);
  process.exit(1);
} else acp();

function acp() {
  const log = (m: unknown) => process.env.FAKE_OPENCODE_LOG && appendFileSync(process.env.FAKE_OPENCODE_LOG, `${JSON.stringify(m)}\n`);
  const write = (m: unknown) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...(m as object) })}\n`);
  const update = (sessionId: string, u: unknown) => write({ method: 'session/update', params: { sessionId, update: u } });
  const say = (sessionId: string, text: string) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  log({
    method: 'env',
    params: {
      configDir: process.env.OPENCODE_CONFIG_DIR,
      projectConfig: process.env.OPENCODE_DISABLE_PROJECT_CONFIG,
      projectConfigToo: process.env.OPENCODE_CONFIG_PROJECT_DISABLE,
      configFile: process.env.OPENCODE_CONFIG,
      content: process.env.OPENCODE_CONFIG_CONTENT,
      hook: !!process.env.OBEYA_OPENCODE_HOOK,
    },
  });
  const hookUrl = process.env.OBEYA_OPENCODE_HOOK;
  const mcp = (JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}') as { mcp?: { obeya?: { url: string } } }).mcp?.obeya?.url;
  const post = async (body: unknown): Promise<{ effect?: string; message?: string }> => {
    if (!hookUrl) return {};
    return (await (await fetch(hookUrl, { method: 'POST', body: JSON.stringify(body) })).json()) as { effect?: string; message?: string };
  };
  // Obeya's plugin, loaded: it says so
  if (!process.env.FAKE_OPENCODE_NO_PLUGIN) void post({ event: 'ready' });
  let model = `${DEFAULT.providerID}/${DEFAULT.id}`;
  let calls = 0;
  const options = () => {
    const m = MODELS.find((x) => `${x.providerID}/${x.id}` === model)!;
    return [
      { id: 'model', currentValue: model, options: ids.map((value) => ({ value })) },
      { id: 'effort', currentValue: 'default', options: [{ value: 'default' }, ...m.variants.map((value) => ({ value }))] },
      { id: 'mode', currentValue: 'build', options: [{ value: 'build' }, { value: 'plan' }] },
    ];
  };
  /** The turn under way: how a steer or a cancel reaches it. */
  let turn: { steer?: (text: string) => void; cancel?: () => void; tooLate?: () => void } | undefined;
  /** A turn's prompt is under way, settled once it is answered. */
  let running: Promise<void> | undefined;
  /** Steers kept for the next turn. */
  let kept: string[] = [];

  /** A tool call as OpenCode makes it with Obeya's plugin: before, its permissions, the call, after. */
  async function call(session: string, tool: string, input: Record<string, unknown>, permissions: { action: string; resources: string[] }[], run: () => Promise<string> | string): Promise<string> {
    const id = `call_${++calls}`;
    await post({ event: 'before', tool, id, input, session });
    for (const p of permissions) {
      const a = await post({ event: 'permission', action: p.action, resources: p.resources, id, session, effect: 'allow' });
      if (a.effect === 'deny') {
        await post({ event: 'after', tool, id, input, session, status: 'error' });
        return `denied: ${a.message ?? ''}`;
      }
    }
    const out = await run();
    await post({ event: 'after', tool, id, input, session, status: 'completed' });
    return out;
  }

  async function play(sessionId: string, text: string): Promise<{ stopReason: string } | { error: string }> {
    const [verb, ...rest] = text.split(' ');
    const arg = rest.join(' ');
    if (verb === 'tool') {
      const [name, ...json] = rest;
      const out = await call(sessionId, `obeya_${name}`, JSON.parse(json.join(' ')), [{ action: 'mcp', resources: [] }], async () => {
        const r = (await (await fetch(mcp!, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: JSON.parse(json.join(' ')) } }) })).json()) as { result: { content: { text: string }[] } };
        return r.result.content[0]!.text;
      });
      say(sessionId, `tool said: ${out}`);
    } else if (verb === 'run') {
      const out = await call(sessionId, 'shell', { command: arg }, [{ action: 'shell', resources: arg.split(/\s*(?:&&|;)\s*/) }], () => `ran: ${spawnSync('sh', ['-c', arg], { encoding: 'utf8' }).stdout.trim()}`);
      say(sessionId, out);
    } else if (verb === 'write') {
      const [path, ...words] = rest;
      const full = isAbsolute(path!) ? path! : resolve(process.cwd(), path!);
      const outside = !full.startsWith(`${process.cwd()}/`);
      const permissions = [...(outside ? [{ action: 'external_directory', resources: [`${dirname(full)}/*`] }] : []), { action: 'edit', resources: [outside ? full : path!] }];
      const out = await call(sessionId, 'write', { path: full, content: words.join(' ') }, permissions, () => {
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, words.join(' '));
        return `wrote ${path}`;
      });
      say(sessionId, out);
    } else if (verb === 'question') {
      say(sessionId, await call(sessionId, 'question', { question: 'Which?' }, [{ action: 'question', resources: ['*'] }], () => 'answered'));
    } else if (verb === 'usage') {
      const [used, size] = rest.map(Number);
      update(sessionId, { sessionUpdate: 'usage_update', used, size, cost: { amount: 0.0123, currency: 'USD' } });
      say(sessionId, 'done');
    } else if (verb === 'wait') {
      const how = await new Promise<string | null>((done) => (turn = { steer: (t) => done(t), cancel: () => done(null) }));
      if (how === null) return { stopReason: 'cancelled' };
      say(sessionId, `steered: ${how}`);
    } else if (verb === 'big') {
      // a request to the model of that many characters, as Obeya's plugin posts its size
      await post({ event: 'request', session: sessionId, size: Number(arg) });
      say(sessionId, 'big done');
    } else if (verb === 'slow') {
      await new Promise<void>((done) => (turn = { tooLate: done }));
      say(sessionId, 'slow done');
    } else if (verb === 'stream') {
      // the answer in pieces as it is written
      for (const piece of rest) say(sessionId, `${piece} `);
    } else if (verb === 'fail') {
      return { error: 'OpenRouter: 401 User not found.' };
    } else say(sessionId, `echo: ${text}`);
    return { stopReason: 'end_turn' };
  }

  let buffer = '';
  process.stdin.setEncoding('utf8').on('data', (d: string) => {
    buffer += d;
    let n: number;
    while ((n = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, n).trim();
      buffer = buffer.slice(n + 1);
      if (!line) continue;
      const m = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, any> };
      if (!m.method) continue;
      log({ method: m.method, params: m.params });
      void handle(m);
    }
  });

  async function handle(m: { id?: number; method?: string; params?: Record<string, any> }) {
    const answer = (result: unknown) => write({ id: m.id, result });
    const fail = (message: string) => write({ id: m.id, error: { code: -32603, message } });
    const p = m.params ?? {};
    switch (m.method) {
      case 'initialize':
        return answer({ protocolVersion: 1, agentCapabilities: { loadSession: true }, ...(process.env.FAKE_OPENCODE_NO_STEERING ? {} : { _meta: { steering: { supported: true } } }), agentInfo: { name: 'OpenCode', version: '2.4.4' } });
      case 'session/new':
        return answer({ sessionId: 'ses_1', configOptions: options() });
      case 'session/resume':
        return answer({ configOptions: options() });
      case 'session/set_config_option':
        if (p.configId === 'model') {
          if (!ids.includes(p.value)) return fail(`Model not found: ${p.value}`);
          model = p.value;
        }
        return answer({ configOptions: options() });
      case 'session/set_mode':
      case 'session/close':
        return answer({});
      case 'session/cancel':
        turn?.cancel?.();
        return;
      case '_session/steering': {
        const text = (p.prompt as { type: string; text?: string }[]).map((c) => c.text ?? '').join('\n');
        if (process.env.FAKE_OPENCODE_LATE_STEER && running) {
          // it found the turn running, which ended before the steer went in: kept for the next turn
          turn?.tooLate?.();
          await running;
          kept.push(text);
          return answer({ outcome: 'injected' });
        }
        if (!turn?.steer) return answer({ outcome: 'promptRequired', reason: 'noRunningTurn' });
        const steer = turn.steer;
        turn = undefined;
        steer(text);
        return answer({ outcome: 'injected' });
      }
      case 'session/prompt': {
        const text = [...kept.splice(0), ...(p.prompt as { type: string; text?: string }[]).filter((c) => c.type === 'text').map((c) => c.text)].join('\n');
        let ended = () => {};
        running = new Promise((done) => (ended = done));
        const r = await play(p.sessionId, text);
        turn = undefined;
        running = undefined;
        // its answer first, then what waited for the turn to end
        setTimeout(ended, 20);
        if ('error' in r) return fail(r.error);
        return answer({ stopReason: r.stopReason });
      }
      default:
        return fail(`${m.method} is not handled`);
    }
  }
}

export {};
