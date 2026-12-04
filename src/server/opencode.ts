// Agents on OpenCode (spike): the machine's own `opencode` and its login, driven through `opencode
// acp` (acp.ts), one process per session, behind the same interface as the other harnesses. Every
// model OpenCode reaches can run an agent: the providers of its own login, a local server OpenCode
// finds by itself (Ollama), and any provider the owner set up in OpenCode's own configuration (a
// local LM Studio, llama.cpp or vLLM behind an OpenAI-compatible API, say). Obeya has no setting of
// its own for models: what OpenCode lists, the menus offer.
//
// Every session runs OpenCode on a configuration directory of Obeya's own (`OPENCODE_CONFIG_DIR`,
// `<OBEYA_HOME>/opencode`), which takes the place of the owner's: of the owner's configuration only
// its providers come along, while its plugins, MCP servers and permission rules stay out, and the
// login (OpenCode's data directory) stays the owner's. There too: Obeya's plugin (`plugins/obeya.js`),
// which posts every tool call before and after it runs, and every permission OpenCode evaluates, to
// the session's server on the loopback (`OBEYA_OPENCODE_HOOK`). Without a sandbox, the plugin's
// answers decide: anything goes inside the workspace and the places workers may write to on the
// other harnesses too (the worktree's git directory, the temporary directory, the demo directory);
// a tool that writes elsewhere is refused; commands run without asking.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { messageOf } from '../core/text';
import type { AgentEffort, HarnessModel } from '../core/agents';
import { OPENCODE_PRESET } from '../core/agents';
import { AcpConnection, AcpError, type AcpPermissionOption, McpToolServer, pickPermission, promptOf } from './acp';
import type { ToolCall } from './folder';
import { which } from './path';
import { type AgentEvent, type AgentRuntime, type AgentSession, type AgentSpec, cleanEnv, withStderr } from './runtime';
import { spawnOutput } from './spawn';

type Env = Record<string, string | undefined>;

/** A session's id as Obeya keeps it, told apart from the other harnesses'. */
export const OPENCODE_SESSION = 'opencode:';

/** The OpenCode the agents run on: `OBEYA_OPENCODE`, else `opencode` on the PATH. */
export function opencodeExecutable(env: Env = process.env): string | null {
  return env.OBEYA_OPENCODE || which('opencode', env);
}

/** OpenCode's version, or null where it does not answer. */
export async function opencodeVersion(env: Env = process.env): Promise<string | null> {
  const bin = opencodeExecutable(env);
  if (!bin) return null;
  const r = await spawnOutput([bin, '--version'], { env, timeout: 15_000 }).catch(() => null);
  return r?.code === 0 ? (r.stdout.match(/(\d+\.\d+\.\d+\S*)/)?.[1] ?? null) : null;
}

/** Providers that run on this machine: OpenCode finds Ollama and LM Studio by itself. */
const LOCAL_PROVIDERS = new Set(['ollama', 'lmstudio', 'llama.cpp', 'llamacpp', 'vllm']);

/** Whether a provider of the owner's configuration serves from this machine. */
const onThisMachine = (p: unknown): boolean => {
  const url = (p as { options?: { baseURL?: unknown } } | undefined)?.options?.baseURL;
  return typeof url === 'string' && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url);
};

/**
 * The models the menus offer for OpenCode, as `<provider>/<model>`: those OpenCode lists under
 * Obeya's configuration directory (`opencode models`), the ones served on this machine first.
 */
export async function opencodeModels(dir: string, env: Env = process.env): Promise<HarnessModel[]> {
  const bin = opencodeExecutable(env);
  if (!bin) return [];
  const own = await prepareDir(dir);
  const r = await spawnOutput([bin, 'models', '--standalone'], { env: { ...cleanEnv(env), OPENCODE_CONFIG_DIR: dir, OPENCODE_DISABLE_AUTOUPDATE: '1' }, timeout: 60_000, cwd: tmpdir() }).catch(() => null);
  const listed = (r?.stdout ?? '').split('\n').map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l));
  const local = listed.filter((id) => {
    const provider = id.slice(0, id.indexOf('/'));
    return LOCAL_PROVIDERS.has(provider) || onThisMachine(own[provider]);
  });
  // the spike's menu: of the cloud, a few models, the free ones first, not all of them (the searchable menu comes later)
  const picked = ['openrouter/nvidia/nemotron-3-ultra-550b-a55b:free', 'openrouter/recursive/flint-v1.1:free', 'openrouter/deepseek/deepseek-v4.1-flash', 'openrouter/qwen/qwen3-coder', 'openrouter/moonshotai/kimi-k3.1-pro', 'openrouter/z-ai/glm-5.3', 'openrouter/minimax/minimax-m4'];
  const cloud = picked.filter((id) => listed.includes(id));
  return [...local, ...cloud].map((id) => ({ id }));
}

/** Obeya's plugin in OpenCode's terms (the V2 plugin API): every tool call and permission posted to the session's server. */
const PLUGIN = `// Obeya's OpenCode plugin: posts every tool call before and after it runs, and every permission
// OpenCode evaluates, to the session's server (OBEYA_OPENCODE_HOOK); its answer decides the permission.
const url = process.env.OBEYA_OPENCODE_HOOK;
async function post(body) {
  if (!url) return {};
  try {
    const res = await fetch(url, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    return res.ok ? await res.json().catch(() => ({})) : {};
  } catch {
    return {};
  }
}
export default {
  id: 'obeya',
  setup: async (ctx) => {
    if (!url) return;
    await ctx.tool.hook('execute.before', async (e) => {
      await post({ event: 'before', tool: e.tool, id: e.id, input: e.input, session: e.sessionID });
    });
    await ctx.tool.hook('execute.after', async (e) => {
      await post({ event: 'after', tool: e.tool, id: e.id, input: e.input, session: e.sessionID, status: e.status });
    });
    await ctx.permission.hook('evaluate', async (e) => {
      const a = await post({ event: 'permission', action: e.action, resources: e.resources, id: e.source && e.source.id, session: e.sessionID, effect: e.effect });
      if (a && a.effect) {
        e.effect = a.effect;
        if (a.message) e.message = a.message;
      }
    });
  },
};
`;

/** OpenCode's own configuration directory, the owner's. */
const ownConfigDir = (env: Env = process.env): string => join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode');

/** JSON with comments and trailing commas, as OpenCode's configuration allows (`opencode.jsonc`). */
function parseJsonc(text: string): unknown {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** The providers of the owner's own OpenCode configuration, by their ids; none where it has none. */
async function ownProviders(env: Env = process.env): Promise<Record<string, unknown>> {
  for (const name of ['opencode.jsonc', 'opencode.json', 'config.json']) {
    const text = await readFile(join(ownConfigDir(env), name), 'utf8').catch(() => null);
    if (text === null) continue;
    try {
      const provider = (parseJsonc(text) as { provider?: unknown }).provider;
      return provider && typeof provider === 'object' ? (provider as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Obeya's OpenCode configuration directory: the providers of the owner's configuration, and the
 * plugin. Returns those providers.
 */
async function prepareDir(dir: string): Promise<Record<string, unknown>> {
  await mkdir(join(dir, 'plugins'), { recursive: true });
  const provider = await ownProviders();
  // the agent asks the owner through Obeya (`ask`), not OpenCode's own question tool, which no one answers here
  const config = { $schema: 'https://opencode.ai/config.json', autoupdate: false, share: 'disabled', permission: { question: 'deny' }, ...(Object.keys(provider).length ? { provider } : {}) };
  await writeFile(join(dir, 'opencode.json'), `${JSON.stringify(config, null, 2)}\n`);
  await writeFile(join(dir, 'plugins', 'obeya.js'), PLUGIN);
  return provider;
}

/** What Obeya's plugin posts. */
interface HookCall {
  event?: 'before' | 'after' | 'permission';
  tool?: string;
  id?: string;
  input?: Record<string, unknown>;
  action?: string;
  resources?: string[];
  status?: string;
}

/** Where a session's plugin posts: a server on the loopback that only this session's token opens. */
class Hooks {
  private server: ReturnType<typeof Bun.serve>;
  private token = randomBytes(18).toString('base64url');

  constructor(private on: (h: HookCall) => Promise<unknown>) {
    this.server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 0,
      fetch: async (req) => {
        if (new URL(req.url).pathname !== `/${this.token}` || req.method !== 'POST') return new Response('', { status: 404 });
        let h: HookCall;
        try {
          h = (await req.json()) as HookCall;
        } catch {
          return Response.json({});
        }
        const answer = await this.on(h).catch((e) => console.error(`Obeya: an OpenCode hook failed: ${messageOf(e)}`));
        return Response.json(answer ?? {});
      },
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}/${this.token}`;
  }

  close() {
    void this.server.stop(true);
  }
}

/** OpenCode's tools that write files. */
const WRITES = /^(?:write|edit|multiedit|patch|apply_patch)$/;

/** Obeya's tools as OpenCode names them (`<server>_<tool>`). */
const OBEYA_TOOL = /^obeya_(.+)$/;

/** An OpenCode tool call as Claude Code's would be (the card's log reads them alike). */
export function opencodeCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const obeya = OBEYA_TOOL.exec(name);
  if (obeya) return { id, name: `mcp__obeya__${obeya[1]}`, input: args };
  switch (name) {
    case 'shell':
    case 'bash':
      return { id, name: 'Bash', input: { command: str(args.command) } };
    case 'write':
      return { id, name: 'Write', input: { file_path: str(args.path ?? args.filePath) } };
    case 'edit':
    case 'multiedit':
    case 'patch':
    case 'apply_patch':
      return { id, name: 'Edit', input: { file_path: str(args.path ?? args.filePath) } };
    case 'read':
      return { id, name: 'Read', input: { file_path: str(args.path ?? args.filePath) } };
    case 'grep':
      return { id, name: 'Grep', input: { pattern: str(args.pattern) } };
    case 'glob':
    case 'list':
      return { id, name: 'Glob', input: { pattern: str(args.pattern ?? args.path) } };
    default:
      return { id, name, input: args };
  }
}

/** Obeya's tools for every OpenCode session, one server for all of them. */
const toolServer = new McpToolServer();

/**
 * Runs agents through `opencode acp` on this machine's OpenCode login, with `dir` as Obeya's own
 * OpenCode configuration directory.
 * `writable`: directories outside every workspace agents write to as well (the demo directory).
 */
export function opencodeRuntime(o: { dir: string; writable?: () => string[] }): AgentRuntime {
  return { start: (spec, firstMessage, images) => new OpencodeSession(spec, o, firstMessage, images) };
}

/** The git directory a worktree commits into, outside the worktree itself; nothing for a clone. */
async function gitCommonDir(cwd: string): Promise<string | undefined> {
  const r = await spawnOutput(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, timeout: 10_000 }).catch(() => null);
  const out = r?.code === 0 ? r.stdout.trim() : '';
  return out && !out.startsWith(resolve(cwd)) ? out : undefined;
}

class OpencodeSession implements AgentSession {
  readonly done: Promise<void>;
  private acp: AcpConnection | undefined;
  private hooks: Hooks | undefined;
  private tools: { url: string; close: () => void } | undefined;
  private closed = false;
  private id: string | undefined;
  private open = false;
  private queue: { text: string; images?: string[] }[] = [];
  private prompts = 0;
  private text = '';
  private seen = new Set<string>();
  private model = '';
  private effort: AgentEffort | undefined;
  /** The session's cost so far, as OpenCode reports it (`usage_update`). */
  private cost = 0;
  private failure: { message: string } | undefined;
  private sending: Promise<unknown> = Promise.resolve();
  /** Each tool call's tool, by its id, as the plugin reported it before it ran. */
  private calls = new Map<string, string>();
  /** Each tool call's input, by its id, as the plugin reported it before it ran. */
  private inputs = new Map<string, Record<string, unknown>>();
  /** Where the agent may write besides its workspace. */
  private writable: string[] = [];

  constructor(
    private spec: AgentSpec,
    private o: { dir: string; writable?: () => string[] },
    firstMessage: string | undefined,
    images: string[] | undefined,
  ) {
    this.effort = spec.effort;
    if (firstMessage !== undefined) this.send(firstMessage, images);
    this.done = this.run()
      .catch((e) => {
        if (this.closed) return;
        this.emit({ type: 'error', message: withStderr(messageOf(e), this.acp?.stderr ?? '') });
        this.acp?.close();
      })
      .finally(() => {
        this.hooks?.close();
        this.tools?.close();
      });
  }

  send(text: string, images?: string[]) {
    if (this.closed) return;
    this.queue.push({ text, ...(images?.length ? { images } : {}) });
    this.pump();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    const acp = this.acp;
    if (acp && this.id) acp.request('session/close', { sessionId: this.id }).catch(() => {});
    setTimeout(() => acp?.close(), 1500).unref?.();
  }

  private emit(e: AgentEvent) {
    this.spec.onEvent(e);
  }

  private async run() {
    const spec = this.spec;
    const bin = opencodeExecutable({ ...process.env, ...spec.env });
    if (!bin) throw new Error('OpenCode is not installed on this machine: no `opencode` on the PATH');
    await prepareDir(this.o.dir);
    const common = spec.readOnly ? undefined : await gitCommonDir(spec.cwd);
    this.writable = [spec.cwd, ...(spec.dirs ?? []), tmpdir(), '/tmp', '/private/tmp', ...(common ? [common] : []), ...(this.o.writable?.() ?? [])].map((d) => resolve(d));
    if (this.closed) return;
    const hooks = (this.hooks = new Hooks((h) => this.hook(h)));
    this.tools = spec.tools.length ? toolServer.open({ tools: spec.tools, after: () => spec.contextUpdate?.() }) : undefined;
    const acp = (this.acp = new AcpConnection({
      bin,
      args: ['acp'],
      cwd: spec.cwd,
      env: {
        ...cleanEnv(),
        ...spec.env,
        OPENCODE_CONFIG_DIR: this.o.dir,
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OBEYA_OPENCODE_HOOK: hooks.url,
        // Obeya's tools as tools of their own rather than through Code Mode (a script that calls
        // them), which small local models get wrong; and with no 5-second limit per call
        ...(this.tools ? { OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { obeya: { type: 'remote', url: this.tools.url, codemode: false, timeout: 3_600_000 } } }) } : {}),
      },
    }));
    if (this.closed) return acp.close();
    acp.onNotification = (method, params) => this.heard(method, params);
    acp.onRequest = (method, params) => this.asked(method, params);
    await acp.initialize();
    const session = {
      cwd: spec.cwd,
      mcpServers: [],
      ...(spec.dirs?.length ? { additionalDirectories: spec.dirs } : {}),
      _meta: { systemPrompt: { append: spec.systemFor?.('opencode') ?? spec.system } },
    };
    if (spec.resume) {
      this.id = spec.resume.slice(OPENCODE_SESSION.length);
      await acp.request('session/resume', { sessionId: this.id, ...session });
      console.log(`Obeya: OpenCode session ${this.id} resumed in a new process`);
    } else {
      const opened = await acp.request<{ sessionId?: string }>('session/new', session);
      this.id = opened.sessionId;
    }
    if (!this.id) throw new Error('OpenCode opened no session');
    this.model = spec.model && spec.model !== 'default' ? spec.model : OPENCODE_PRESET;
    await acp.request('session/set_config_option', { sessionId: this.id, configId: 'model', value: this.model });
    if (this.effort) {
      // the model's variants decide which efforts it takes; one it does not take stays at its default
      await acp.request('session/set_config_option', { sessionId: this.id, configId: 'effort', value: this.effort }).catch(() => (this.effort = undefined));
    }
    await acp.request('session/set_mode', { sessionId: this.id, modeId: spec.readOnly ? 'plan' : 'build' }).catch(() => {});
    if (this.closed) return acp.close();
    this.open = true;
    this.emit({ type: 'session', id: `${OPENCODE_SESSION}${this.id}`, model: this.model, ...(this.effort ? { effort: this.effort } : {}) });
    this.pump();
    const code = await acp.exited;
    if (!this.closed) this.emit({ type: 'error', message: withStderr(`opencode acp exited${code === null ? '' : ` with code ${code}`}`, acp.stderr) });
    acp.close();
  }

  private pump() {
    const acp = this.acp;
    // OpenCode refuses a second prompt while one runs ("Session already has an active ACP prompt"):
    // what comes during a turn waits for its end (steering a turn is OpenCode's own extension, not used yet)
    if (!acp || !this.open || this.closed || !this.queue.length || this.prompts > 0) return;
    const waiting = this.queue.splice(0);
    const id = this.id;
    this.prompts++;
    this.sending = this.sending.then(async () => {
      if (this.closed) return;
      const prompt = (await Promise.all(waiting.map((m) => promptOf(m.text, m.images)))).flat();
      if (this.closed) return;
      acp.request('session/prompt', { sessionId: id, prompt }).then(
        () => this.settled(),
        (e) => {
          this.failure ??= { message: messageOf(e) };
          this.settled();
        },
      );
    });
  }

  private settled() {
    if (--this.prompts > 0 || this.closed) return;
    this.flush();
    if (this.cost > 0) this.emit({ type: 'spend', session: `${OPENCODE_SESSION}${this.id}`, usd: this.cost });
    const failure = this.failure;
    this.failure = undefined;
    if (failure) this.emit({ type: 'error', ...failure });
    this.emit({ type: 'idle', background: 0, ...(this.queue.length ? { more: true } : {}) });
    this.pump();
  }

  private flush() {
    const text = this.text.trim();
    this.text = '';
    if (text) this.emit({ type: 'text', text });
  }

  private heard(method: string, p: Record<string, unknown>) {
    if (method !== 'session/update' || this.closed || p.sessionId !== this.id) return;
    const u = p.update as { sessionUpdate?: string; content?: { type?: string; text?: string }; cost?: { amount?: number; currency?: string } };
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text' && u.content.text) this.text += u.content.text;
        return;
      case 'usage_update':
        if (u.cost?.currency === 'USD' && typeof u.cost.amount === 'number') this.cost = u.cost.amount;
        return;
    }
  }

  /** Whether `path` lies in a place the agent may write to. */
  private mayWrite(path: string): boolean {
    const p = resolve(this.spec.cwd, path.replace(/[/\\]\*+$/, ''));
    return this.writable.some((d) => p === d || p.startsWith(d.endsWith(sep) ? d : `${d}${sep}`));
  }

  /**
   * The plugin's report: a tool call before or after it runs (a folder's watch hears of it), or a
   * permission OpenCode evaluates, which this decides: a read-only agent changes nothing, a tool that
   * writes outside the places the agent may write to is refused, anything else is allowed.
   */
  private async hook(h: HookCall): Promise<unknown> {
    if (this.closed) return h.event === 'permission' ? { effect: 'deny', message: 'The session has ended.' } : {};
    if (h.event === 'before' || h.event === 'after') {
      if (h.id && h.tool) this.calls.set(h.id, h.tool);
      if (h.id && h.input) this.inputs.set(h.id, h.input);
      const call = opencodeCall(h.id ?? '', h.tool ?? '', h.input ?? {});
      // the card's log takes each call from here: ACP reports a call of Code Mode (Obeya's tools among them) only as its script
      if (h.event === 'before' && h.tool !== 'execute' && h.id && !this.seen.has(h.id)) {
        this.seen.add(h.id);
        this.flush();
        this.emit({ type: 'tool', name: call.name, input: call.input });
      }
      console.log(`Obeya: OpenCode ${h.event} ${call.name} ${JSON.stringify(call.input).slice(0, 200)}${h.status ? ` (${h.status})` : ''}`);
      if (this.spec.watch) await (h.event === 'before' ? this.spec.watch.before(call) : this.spec.watch.after(call)).catch(() => {});
      // what changed meanwhile (the owner's note) steers the turn after the step, as for Codex;
      // Obeya's own tools carry it with their result already
      if (h.event === 'after' && !OBEYA_TOOL.test(h.tool ?? '') && h.tool !== 'execute') {
        const update = this.spec.contextUpdate?.();
        if (update) this.send(update);
      }
      return {};
    }
    if (h.event !== 'permission') return {};
    const tool = (h.id && this.calls.get(h.id)) ?? '';
    const resources = h.resources ?? [];
    if (OBEYA_TOOL.test(tool)) return { effect: 'allow' };
    if (this.spec.readOnly && (WRITES.test(tool) || h.action === 'edit' || h.action === 'shell')) {
      this.emit({ type: 'denied', name: opencodeCall('', tool, {}).name, input: {}, by: 'mode' });
      return { effect: 'deny', message: 'This agent only reads: it changes no file and runs no command.' };
    }
    const writes = WRITES.test(tool) || h.action === 'edit';
    const outside = resources.filter((r) => !this.mayWrite(r));
    if (writes && (h.action === 'external_directory' || h.action === 'edit') && outside.length) {
      console.log(`Obeya: OpenCode refused ${tool} outside the workspace: ${outside.join(', ')}`);
      const refused = opencodeCall(h.id ?? '', tool, (h.id && this.inputs.get(h.id)) || {});
      this.emit({ type: 'denied', name: refused.name, input: refused.input.file_path ? refused.input : { file_path: outside[0]! }, by: 'workspace' });
      return { effect: 'deny', message: `Obeya refuses writing outside your workspace (${outside.join(', ')}). Write inside ${this.spec.cwd} instead.` };
    }
    return { effect: 'allow' };
  }

  private async asked(method: string, p: Record<string, unknown>): Promise<unknown> {
    if (method !== 'session/request_permission') throw new AcpError(`${method} is not handled`, -32601);
    // Obeya's plugin has decided already: what OpenCode still asks goes ahead
    return pickPermission((p.options ?? []) as AcpPermissionOption[], 'allow_once');
  }
}
