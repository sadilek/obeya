// Agents on OpenCode: the machine's own `opencode` and its logins, driven through `opencode acp`
// (acp.ts), one process per session, behind the same interface as the other harnesses. Every model
// OpenCode reaches can run an agent: the providers of its own logins, a local server OpenCode finds
// by itself (Ollama, LM Studio), and any provider the owner set up in OpenCode's own configuration (a
// llama.cpp or vLLM server behind an OpenAI-compatible API, say). Obeya has no setting of its own for
// models: what OpenCode lists, the menus offer.
//
// Every session runs OpenCode on a configuration directory of Obeya's own (`OPENCODE_CONFIG_DIR`,
// `opencode/` in Obeya's home), which takes the place of the owner's: of the owner's configuration
// only its providers come along, while its plugins, MCP servers and permission rules stay out, and
// the logins (OpenCode's data directory) stay the owner's. A repository's own OpenCode configuration
// stays out too (its plugins would run outside any check); its instructions (AGENTS.md, CLAUDE.md)
// OpenCode reads. In Obeya's directory: Obeya's plugin (`plugins/obeya.js`), which posts every tool
// call before and after it runs, and every permission OpenCode evaluates, to the session's server on
// the loopback (`OBEYA_OPENCODE_HOOK`). Without a sandbox, the plugin's answers decide: anything goes
// inside the workspace and the places workers write to on the other harnesses too (the git directory
// a worktree commits into, the temporary directory, the demo directory); a file tool that writes
// elsewhere is refused; commands run, but for a long wait in the foreground.

import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { AGENT_EFFORTS, type AgentEffort, type HarnessModel, type ModelProvider, OPENCODE_PRESET } from '../core/agents';
import { within } from '../core/late';
import { messageOf } from '../core/text';
import { AcpConnection, AcpError, type AcpInitialized, type AcpPermissionOption, type AcpSessionOpened, McpToolServer, pickPermission, promptOf } from './acp';
import { endTree, nearestEffort, spawnOptions, startArgv } from './codex';
import type { ToolCall } from './folder';
import { which } from './path';
import { type AgentEvent, type AgentRuntime, type AgentSession, type AgentSpec, cleanEnv, OPENCODE_SESSION, withStderr } from './runtime';
import { BOUNDED_WAITS, FOREGROUND_SLEEP_LIMIT, foregroundSleep, waitRefusal } from './shell';
import { OWN_GROUP, spawnOutput } from './spawn';

type Env = Record<string, string | undefined>;

/** What a start fails with where OpenCode is not on this machine. */
const NOT_INSTALLED = 'OpenCode is not installed on this machine';

/** The OpenCode the agents run on: `OBEYA_OPENCODE`, else `opencode` on the PATH. */
export function opencodeExecutable(env: Env = process.env): string | null {
  return env.OBEYA_OPENCODE || which('opencode', env);
}

/**
 * Runs OpenCode's CLI once; its exit code and output, or null where it did not answer in time. Ended
 * with what it started at the deadline: on Windows the process is an npm shim, and OpenCode under it
 * (with the server `models --standalone` starts) would outlive a kill of the shim alone.
 */
async function runOpencode(bin: string, args: string[], env: Env, ms: number): Promise<{ code: number | null; stdout: string; stderr: string } | null> {
  const argv = startArgv(bin, args);
  return new Promise((done) => {
    let stdout = '';
    let stderr = '';
    let p: ChildProcess;
    try {
      p = spawn(argv[0]!, argv.slice(1), { cwd: tmpdir(), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: OWN_GROUP, ...spawnOptions(argv) });
    } catch {
      return done(null);
    }
    const timer = setTimeout(() => {
      endTree(p);
      done(null);
    }, ms);
    p.stdout!.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    p.stderr!.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    p.once('error', () => (clearTimeout(timer), done(null)));
    p.once('close', (code) => (clearTimeout(timer), done({ code, stdout, stderr })));
  });
}

/** The oldest OpenCode Obeya runs agents on: OpenCode 1 takes neither Obeya's plugin nor its configuration directory alone. */
const OLDEST_MAJOR = 2;

/** Whether `version` (`2.4.4`) is one Obeya runs agents on. */
export const opencodeSupported = (version: string) => Number(version.split('.')[0]) >= OLDEST_MAJOR;

/** What a start fails with on an OpenCode too old. */
const tooOld = (version: string) => `OpenCode ${version} is too old for Obeya's agents: update it to OpenCode ${OLDEST_MAJOR} or later (npm install -g @opencode/cli)`;

/** OpenCode's version (`2.4.4`), or null where it is not installed or does not answer. */
export async function opencodeVersion(env: Env = process.env): Promise<string | null> {
  const bin = opencodeExecutable(env);
  if (!bin) return null;
  const r = await runOpencode(bin, ['--version'], env, 15_000);
  return r?.code === 0 ? (`${r.stdout}${r.stderr}`.match(/(\d+\.\d+\.\d+\S*)/)?.[1] ?? null) : null;
}

/** The environment every OpenCode process of Obeya's gets: Obeya's configuration directory in place of the owner's, a repository's own configuration left out, no update of its own. */
const opencodeEnv = (dir: string, env: Env = process.env): Env => {
  // what would bring another configuration back: a file of its own, the project's under its other name
  const { OPENCODE_CONFIG: _file, OPENCODE_CONFIG_CONTENT: _content, ...rest } = cleanEnv(env);
  return { ...rest, OPENCODE_CONFIG_DIR: dir, OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_AUTOUPDATE: '1' };
};

/** A model as OpenCode's server lists it (`GET /api/model`); only what Obeya reads of it. */
interface ListedModel {
  id: string;
  providerID: string;
  name?: string;
  variants?: { id: string }[];
  cost?: { input?: number; output?: number }[];
}

/** A provider as OpenCode's server lists it (`GET /api/provider`). */
interface ListedProvider {
  id: string;
  name?: string;
  settings?: { baseURL?: unknown };
}

/** OpenCode's own name for its gateway of models (`opencode`), as its docs call it. */
const PROVIDER_NAMES: Record<string, string> = { opencode: 'OpenCode Zen' };

/** A provider's address where it serves from this machine (`localhost:11434`); none for one elsewhere. */
export function localAddress(baseURL: unknown): string | undefined {
  if (typeof baseURL !== 'string') return undefined;
  try {
    const url = new URL(baseURL);
    if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname)) return undefined;
    return `localhost:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
  } catch {
    return undefined;
  }
}

/**
 * OpenCode's models as the menus offer them, from what OpenCode lists: the ids `opencode models`
 * prints (the models a session can be set to), each with what OpenCode's server says of it (name,
 * provider and where it serves, whether it is free, the efforts its variants take; none where it has
 * no variants). OpenCode's own default is marked. Where the server says nothing, the ids alone.
 */
export function opencodeModelsOf(ids: string[], details: { models: ListedModel[]; providers: ListedProvider[]; default?: { id: string; providerID: string } }): HarnessModel[] {
  const providers = new Map(details.providers.map((p) => [p.id, p]));
  const known = new Map(details.models.map((m) => [`${m.providerID}/${m.id}`, m]));
  const fallbackDefault = details.default ? `${details.default.providerID}/${details.default.id}` : undefined;
  return ids.map((id): HarnessModel => {
    const m = known.get(id);
    const providerId = m?.providerID ?? id.slice(0, id.indexOf('/'));
    const p = providers.get(providerId);
    const local = localAddress(p?.settings?.baseURL);
    const provider: ModelProvider = { id: providerId, name: PROVIDER_NAMES[providerId] ?? p?.name ?? providerId, ...(local ? { local } : {}) };
    // free: a cloud model whose every price is zero; a local server's models are free anyway and go as
    // local; OpenRouter's routers list no price of their own but pass on that of the model they pick
    const router = providerId === 'openrouter' && id.startsWith('openrouter/openrouter/') && !/free$/.test(id);
    const free = !local && !router && !!m?.cost?.length && m.cost.every((c) => !c.input && !c.output);
    const efforts = AGENT_EFFORTS.filter((e) => m?.variants?.some((v) => v.id === e));
    return {
      id,
      ...(m?.name && m.name !== m.id ? { name: m.name } : {}),
      efforts,
      provider,
      ...(free ? { free: true as const } : {}),
      ...(id === fallbackDefault ? { isDefault: true as const } : {}),
    };
  });
}

/**
 * The models the menus offer for OpenCode on this machine: those `opencode models` lists under
 * Obeya's configuration directory, with what OpenCode's own server (`opencode serve --stdio`, a
 * password of its own, asked once and ended) says of each.
 */
export async function opencodeModels(dir: string, env: Env = process.env): Promise<HarnessModel[]> {
  const bin = opencodeExecutable(env);
  if (!bin) return [];
  await opencodeDir(dir).prepare([]);
  const r = await runOpencode(bin, ['models', '--standalone'], opencodeEnv(dir, env), 60_000);
  if (!r || r.code !== 0) throw new Error(withStderr('OpenCode did not list its models', r?.stderr ?? ''));
  const ids = r.stdout.split('\n').map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l));
  const details = await serverDetails(bin, opencodeEnv(dir, env), ids).catch((e) => (console.warn(`Obeya: OpenCode's server said nothing of its models: ${messageOf(e)}`), null));
  if (!details) return opencodeModelsOf(ids, { models: [], providers: [] });
  // a local server's models the server found after `opencode models` printed its list
  const local = new Set(details.providers.filter((p) => localAddress(p.settings?.baseURL)).map((p) => p.id));
  const later = details.models.map((m) => `${m.providerID}/${m.id}`).filter((id) => local.has(id.slice(0, id.indexOf('/'))) && !ids.includes(id));
  return opencodeModelsOf([...ids, ...later], details);
}

/** How long OpenCode's server lists the same models before Obeya takes them as all it finds. */
const MODELS_SETTLED_MS = 1_500;

/**
 * What OpenCode's server says of its models and providers: a server of its own on the loopback, asked
 * until it has every model of `ids` and has listed the same models for a moment (half a minute at
 * most: it looks for local servers' models in the background, after the others, so `opencode models`
 * may have printed its list before it found them), then ended.
 */
async function serverDetails(bin: string, env: Env, ids: string[]): Promise<{ models: ListedModel[]; providers: ListedProvider[]; default?: { id: string; providerID: string } }> {
  return withServer(bin, env, async (get) => {
    const until = Date.now() + 30_000;
    const wanted = new Set(ids.map((id) => id.slice(0, id.indexOf('/'))));
    let models: ListedModel[] = [];
    let providers: ListedProvider[] = [];
    let seen = '';
    let since = Date.now();
    for (;;) {
      [models, providers] = await Promise.all([get<ListedModel[]>('/api/model'), get<ListedProvider[]>('/api/provider')]);
      const listed = new Set(models.map((m) => `${m.providerID}/${m.id}`));
      const now = [...listed].sort().join('\n');
      if (now !== seen) [seen, since] = [now, Date.now()];
      const all = ids.every((id) => listed.has(id)) && [...wanted].every((w) => providers.some((p) => p.id === w));
      if ((all && Date.now() - since >= MODELS_SETTLED_MS) || Date.now() > until) break;
      await Bun.sleep(250);
    }
    const fallback = await get<{ id: string; providerID: string } | null>('/api/model/default').catch(() => null);
    return { models, providers, ...(fallback ? { default: fallback } : {}) };
  });
}

/** Asks OpenCode's server something: one of its own on the loopback with a password of its own, ended once `ask` is done. */
async function withServer<T>(bin: string, env: Env, ask: (get: <V>(path: string, body?: unknown) => Promise<V>) => Promise<T>): Promise<T> {
  const password = randomBytes(24).toString('base64url');
  const argv = startArgv(bin, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0']);
  // OpenCode takes OPENCODE_PASSWORD over the older name, which the owner's environment may have set
  const p: ChildProcess = spawn(argv[0]!, argv.slice(1), { cwd: tmpdir(), env: { ...env, OPENCODE_PASSWORD: password, OPENCODE_SERVER_PASSWORD: password }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: OWN_GROUP, ...spawnOptions(argv) });
  try {
    const url = await within(
      new Promise<string>((done, failed) => {
        let out = '';
        p.stdout!.setEncoding('utf8').on('data', (d: string) => {
          out += d;
          const line = out.split('\n').find((l) => l.trim().startsWith('{'));
          if (line) done(String((JSON.parse(line) as { url?: unknown }).url));
        });
        p.once('error', failed);
        p.once('exit', () => failed(new Error('it ended before it listened')));
      }),
      20_000,
    );
    if (!url) throw new Error('it did not start within 20 seconds');
    const headers = { Authorization: `Basic ${btoa(`opencode:${password}`)}`, 'content-type': 'application/json' };
    const get = async <V>(path: string, body?: unknown): Promise<V> => {
      const res = await fetch(`${url}${path}`, { headers, signal: AbortSignal.timeout(20_000), ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
      return res.status === 204 ? (undefined as V) : ((await res.json()) as { data: V }).data;
    };
    return await ask(get);
  } finally {
    p.stdin?.end();
    endTree(p);
  }
}

/** Obeya's plugin in OpenCode's terms (its plugin API): every tool call and permission posted to the session's server, whose answer decides the permission. */
export const PLUGIN = `// Obeya's OpenCode plugin: posts every tool call before and after it runs, and every permission
// OpenCode evaluates, and the size of every request to the model, to the session's server
// (OBEYA_OPENCODE_HOOK); its answer decides the permission.
// Without that server (OpenCode started by someone else), it does nothing; where it cannot be asked,
// a permission is refused.
const url = process.env.OBEYA_OPENCODE_HOOK;
const UNASKED = { effect: 'deny', message: 'Obeya could not be asked about this call, so it does not run.' };
async function post(body) {
  try {
    const res = await fetch(url, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    if (!res.ok) return body.event === 'permission' ? UNASKED : {};
    return await res.json();
  } catch {
    return body.event === 'permission' ? UNASKED : {};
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
      if (a && (a.effect === 'allow' || a.effect === 'deny')) {
        e.effect = a.effect;
        if (a.message) e.message = a.message;
      }
    });
    // how large each of the agent's requests to its model is, before a local server may cut it short
    if (ctx.session && ctx.session.hook) {
      await ctx.session.hook('http.request', async (e) => {
        if (e.kind !== 'primary' || !e.request) return;
        const body = await e.request.clone().text().catch(() => '');
        if (body) await post({ event: 'request', session: e.sessionID, size: body.length });
      });
    }
    // Obeya starts no turn before it hears this: without the plugin nothing would check what runs
    await post({ event: 'ready' });
  },
};
`;

/** OpenCode's own configuration directory, the owner's. */
const ownConfigDir = (env: Env = process.env): string => join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode');

/** JSON with comments and trailing commas, as OpenCode's configuration allows (`opencode.jsonc`). */
export function parseJsonc(text: string): unknown {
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

/** What of the owner's own OpenCode configuration Obeya's takes: its providers. */
const PROVIDER_KEYS = ['provider', 'providers', 'enabled_providers', 'disabled_providers'];

/**
 * The providers of the owner's own OpenCode configuration, under the keys it names them by (`providers`
 * in OpenCode 2's own format, `provider` in OpenCode 1's, which OpenCode 2 still reads), with the
 * lists of providers it turns on or off; none where it has none.
 */
export async function ownProviders(env: Env = process.env): Promise<Record<string, unknown>> {
  // OpenCode reads each of its files, the later one's keys over the earlier one's
  const own: Record<string, unknown> = {};
  for (const name of ['config.json', 'opencode.json', 'opencode.jsonc']) {
    const text = await readFile(join(ownConfigDir(env), name), 'utf8').catch(() => null);
    if (text === null) continue;
    try {
      const config = parseJsonc(text) as Record<string, unknown>;
      for (const k of PROVIDER_KEYS) {
        const v = config[k];
        if (!v || typeof v !== 'object') continue;
        own[k] = Array.isArray(v) ? v : { ...((own[k] as Record<string, unknown> | undefined) ?? {}), ...(v as Record<string, unknown>) };
      }
    } catch {
      // a file OpenCode could not read either
    }
  }
  return own;
}

/** Obeya's OpenCode configuration directory, one per path, written as sessions need it. */
const dirs = new Map<string, OpencodeDir>();
const opencodeDir = (dir: string) => dirs.get(dir) ?? (dirs.set(dir, new OpencodeDir(dir)), dirs.get(dir)!);

/**
 * Obeya's OpenCode configuration directory: its configuration (the owner's providers, the skills of
 * Obeya's plugin and the plugins a session loads, OpenCode's own question tool refused, since no one
 * answers it here: the agent asks through Obeya) and Obeya's plugin. Each file is written where it
 * changed, by a rename, so a session starting meanwhile reads it whole.
 */
class OpencodeDir {
  /** The skill directories of the plugins sessions loaded so far: a session's skills stay for the next one. */
  private skills = new Set<string>();
  private writing: Promise<unknown> = Promise.resolve();

  constructor(readonly dir: string) {}

  /** Writes what the directory holds, with the skills of `plugins` among them; the owner's providers it took. */
  prepare(plugins: string[]): Promise<Record<string, unknown>> {
    for (const p of plugins) this.skills.add(join(p, 'skills'));
    const done = this.writing.then(async () => {
      await mkdir(join(this.dir, 'plugins'), { recursive: true });
      const own = await ownProviders();
      const config = {
        $schema: 'https://opencode.ai/config.json',
        autoupdate: false,
        share: 'disabled',
        permission: { question: 'deny' },
        ...own,
        ...(this.skills.size ? { skills: [...this.skills] } : {}),
      };
      await this.write('opencode.json', `${JSON.stringify(config, null, 2)}\n`);
      await this.write(join('plugins', 'obeya.js'), PLUGIN);
      return own;
    });
    this.writing = done.catch(() => {});
    return done;
  }

  private async write(name: string, text: string) {
    const file = join(this.dir, name);
    if ((await readFile(file, 'utf8').catch(() => null)) === text) return;
    const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(temp, text);
    await rename(temp, file);
  }
}

/** What Obeya's plugin posts. */
interface HookCall {
  event?: 'before' | 'after' | 'permission' | 'request' | 'ready';
  tool?: string;
  id?: string;
  input?: Record<string, unknown>;
  action?: string;
  resources?: string[];
  status?: string;
  /** A request's size to the model, in characters. */
  size?: number;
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
        const answer = await this.on(h).catch((e) => {
          console.error(`Obeya: an OpenCode hook failed: ${messageOf(e)}`);
          // a permission Obeya could not decide on is refused
          return h.event === 'permission' ? { effect: 'deny', message: 'Obeya could not decide on this call, so it does not run.' } : {};
        });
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

/** OpenCode's tools that only read, the ones a read-only agent may call. */
const READS = /^(?:read|grep|glob|list|webfetch|websearch|codesearch|skill|todoread)$/;

/** Obeya's tools as OpenCode names them (`<server>_<tool>`). */
const OBEYA_TOOL = /^obeya_(.+)$/;

/** Why a command that waits too long in the foreground is not run, in OpenCode's terms. */
export const WAIT_REFUSED = waitRefusal(
  `Wait in commands that sleep ${FOREGROUND_SLEEP_LIMIT} seconds at most, e.g. \`${BOUNDED_WAITS[0]}\`, and run one again until what you wait for is there. For anything longer, snooze (snooze) and end your turn: Obeya wakes you then.`,
);

/** Why OpenCode's own question tool is refused: no one answers it here. */
const ASK_THROUGH_OBEYA = "No one answers this tool here. Ask the owner through Obeya's ask tool instead, then end your turn.";

/** An OpenCode tool call as Claude Code's would be (the card's log and a folder's watch read them alike). */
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
    case 'webfetch':
      return { id, name: 'WebFetch', input: { url: str(args.url) } };
    case 'websearch':
      return { id, name: 'WebSearch', input: { query: str(args.query) } };
    default:
      return { id, name, input: args };
  }
}

/** Obeya's tools for every OpenCode session, one server for all of them. */
const toolServer = new McpToolServer();

/** How much context a model of a local server has there, where that server says (Ollama's loaded models); none where unknown. */
export type LocalContext = (model: string) => Promise<number | undefined>;

/**
 * The context Ollama gives a model it has loaded (`/api/ps`, `context_length`), which may be less than
 * the model takes and OpenCode counts with: beyond it Ollama cuts the start of the conversation off,
 * Obeya's instructions with it, without an error. `model`: OpenCode's id (`ollama/qwen3-coder:30b`).
 */
export function ollamaContext(env: Env = process.env): LocalContext {
  return async (model) => {
    if (!model.startsWith('ollama/')) return undefined;
    const name = model.slice('ollama/'.length);
    const host = env.OLLAMA_HOST ? (/^https?:\/\//.test(env.OLLAMA_HOST) ? env.OLLAMA_HOST : `http://${env.OLLAMA_HOST}`) : 'http://127.0.0.1:11434';
    try {
      const ps = (await (await fetch(`${host.replace(/\/$/, '')}/api/ps`, { signal: AbortSignal.timeout(3000) })).json()) as { models?: { name?: string; model?: string; context_length?: number }[] };
      const m = ps.models?.find((x) => x.name === name || x.model === name);
      return typeof m?.context_length === 'number' && m.context_length > 0 ? m.context_length : undefined;
    } catch {
      return undefined;
    }
  };
}

/** How long a session waits for Obeya's plugin to say it loaded in OpenCode. */
const PLUGIN_WAIT_MS = 30_000;

/** What a start fails with where Obeya's plugin did not load (a policy of OpenCode's that blocks it, an OpenCode too old for it). */
const PLUGIN_MISSING = "Obeya's plugin did not load in OpenCode, so the agent did not start: without it, nothing would check what the agent runs";

/** How long after a steer OpenCode refused (the turn's prompt not there yet) it is tried again. */
const STEER_AGAIN_MS = 500;

/** How long a turn OpenCode started by itself (for a command it left running in the background) stays quiet before it counts as ended. */
const QUIET_MS = 10_000;

/** What starts a turn for a message steered in as the turn before ended, which OpenCode then gives the agent first. */
const STEERED_LATE = 'Your turn ended just as the message above came in: go on with it.';

/** Characters of a request to the model per token, about: JSON with English text and code. */
const CHARS_PER_TOKEN = 4;

/** How full a session's context gets before its card says so: of what the model has. */
const CONTEXT_FULL = 0.8;

/**
 * Runs agents through `opencode acp` on this machine's OpenCode and its logins, with `dir` as Obeya's
 * own OpenCode configuration directory. `writable`: directories outside every workspace agents write
 * to as well (the demo directory). `localContext`: what a local server gives a model, which a session
 * nearing it is told of (Ollama's, unless given).
 */
export function opencodeRuntime(o: RuntimeOptions): AgentRuntime {
  return { start: (spec, firstMessage, images) => new OpencodeSession(spec, o, firstMessage, images) };
}

/**
 * Where `path` really leads: its deepest part that exists with every link in it followed, and the
 * rest as written (a file about to be written does not exist yet).
 */
export async function realPath(path: string): Promise<string> {
  let head = resolve(path);
  // the parts not there yet, the last one first
  let rest: string[] = [];
  for (let links = 0; links < 40; ) {
    try {
      return join(await realpath(head), ...[...rest].reverse());
    } catch {
      // a link to what does not exist yet: a write through it lands where it points
      const target = await readlink(head).catch(() => null);
      if (target !== null) {
        links++;
        head = resolve(dirname(head), target);
        continue;
      }
      const up = dirname(head);
      if (up === head) return resolve(path);
      rest = [...rest, basename(head)];
      head = up;
    }
  }
  return resolve(path);
}

/** The directory each session lives in, as far as this process opened or moved it. */
const sessionDirs = new Map<string, string>();

/**
 * Moves a session to `cwd` where it lives elsewhere (a card's question resumes it in a fresh clone):
 * OpenCode resumes a session of the same project in the directory it lives in, whatever directory it
 * is resumed in, so its commands would run in a workspace another card may have by now. The move
 * takes effect as the session next runs.
 */
async function moveSession(bin: string, env: Env, id: string, cwd: string) {
  const known = sessionDirs.get(id);
  if (known && (await realPath(known)) === (await realPath(cwd))) return;
  await withServer(bin, env, async (get) => {
    const session = await get<{ location?: { directory?: string } }>(`/api/session/${encodeURIComponent(id)}`);
    const there = session.location?.directory;
    if (!there || (await realPath(there)) !== (await realPath(cwd))) await get(`/api/session/${encodeURIComponent(id)}/move`, { directory: cwd });
  });
  sessionDirs.set(id, cwd);
}

/** How OpenCode's agents run (`opencodeRuntime`); `pluginWaitMs`, how long a session waits for Obeya's plugin, is for tests. */
interface RuntimeOptions {
  dir: string;
  writable?: () => string[];
  localContext?: LocalContext;
  pluginWaitMs?: number;
}

/** The git directory a worktree commits into, outside the worktree itself; nothing for a clone. */
async function gitCommonDir(cwd: string): Promise<string | undefined> {
  const r = await spawnOutput(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, timeout: 10_000 }).catch(() => null);
  const out = r?.code === 0 ? r.stdout.trim() : '';
  return out && !resolve(out).startsWith(resolve(cwd)) ? resolve(out) : undefined;
}

/** What OpenCode says at the start of a session (`initialize`), with its extension for steering a turn. */
type Initialized = AcpInitialized & { _meta?: { steering?: { supported?: boolean } } };

/** A session's configuration as OpenCode reports it: its model, effort and mode, each with the values it takes. */
type ConfigOptions = NonNullable<AcpSessionOpened['configOptions']>;

/** The efforts a session's model takes, from its configuration (OpenCode's variants of the model that are efforts). */
const effortsOf = (options: ConfigOptions | undefined): AgentEffort[] => {
  const effort = options?.find((o) => o.id === 'effort');
  return AGENT_EFFORTS.filter((e) => effort?.options?.some((v) => v.value === e));
};

class OpencodeSession implements AgentSession {
  readonly done: Promise<void>;
  private acp: AcpConnection | undefined;
  private hooks: Hooks | undefined;
  private tools: { url: string; close: () => void } | undefined;
  private closed = false;
  private id: string | undefined;
  private open = false;
  /** OpenCode takes a message during a turn into it (its `_session/steering`); without, the turn is cancelled for it. */
  private steers = false;
  /** What waits to go to the agent, each with its place in the order it came in. */
  private queue: { text: string; images?: string[]; at: number }[] = [];
  private arrived = 0;
  /** A turn is under way (its `session/prompt` unanswered). */
  private turn = false;
  /** The turn under way was cancelled for a message that waits (an OpenCode without steering). */
  private cancelled = false;
  /** OpenCode has the prompt of the turn under way. */
  private prompted = false;
  /** OpenCode has answered the prompt of the turn under way: the turn ended there. */
  private answered = false;
  /** How many times the agent was heard from (a word, a tool call): whether it did anything after a message was steered in. */
  private activity = 0;
  /** What `activity` was as the last message went to be steered into the turn under way. */
  private steeredAt: number | undefined;
  /** The process ended. */
  private ended = false;
  /** Ends a turn OpenCode started by itself once it has been quiet a while. */
  private quiet: ReturnType<typeof setTimeout> | undefined;
  /** The file OpenCode reads Obeya's instructions from. */
  private instructions: string | undefined;
  /** The tool calls running, by their ids. */
  private running = new Set<string>();
  /** Obeya's plugin has loaded in OpenCode. */
  private loaded: () => void = () => {};
  private pluginLoaded = new Promise<true>((done) => (this.loaded = () => done(true)));
  private text = '';
  private seen = new Set<string>();
  private model = '';
  private effort: AgentEffort | undefined;
  /** The session's cost so far, as OpenCode reports it (`usage_update`). */
  private cost = 0;
  /** The context the card was told is nearly full, until it has room again (OpenCode compacted it). */
  private toldFull = false;
  private failure: { message: string } | undefined;
  private sending: Promise<unknown> = Promise.resolve();
  /** Each tool call's tool, by its id, as the plugin reported it before it ran. */
  private calls = new Map<string, string>();
  /** Each tool call's input, by its id, as the plugin reported it before it ran. */
  private inputs = new Map<string, Record<string, unknown>>();
  /** Where the agent may write besides its workspace. */
  private writable: string[] = [];
  private watching: Promise<void> = Promise.resolve();

  constructor(
    private spec: AgentSpec,
    private o: RuntimeOptions,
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
        if (this.instructions) void rm(this.instructions, { force: true });
      });
  }

  send(text: string, images?: string[]) {
    if (this.closed) return;
    this.queue.push({ text, ...(images?.length ? { images } : {}), at: ++this.arrived });
    this.pump();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.quiet);
    this.queue = [];
    const acp = this.acp;
    if (acp && this.id) acp.request('session/close', { sessionId: this.id }).catch(() => {});
    // what the agent left running (a dev server) ends with the session
    setTimeout(() => acp?.close(), 1500).unref?.();
  }

  private emit(e: AgentEvent) {
    this.spec.onEvent(e);
  }

  private async run() {
    const spec = this.spec;
    if (spec.cwd.startsWith('ssh://')) throw new Error('OpenCode runs agents on this machine only, not on a host');
    const bin = opencodeExecutable({ ...process.env, ...spec.env });
    if (!bin) throw new Error(`${NOT_INSTALLED}: no \`opencode\` on the PATH`);
    // OpenCode 1 would read the owner's configuration beside Obeya's and not run Obeya's plugin
    const version = await opencodeVersion({ ...process.env, ...spec.env });
    if (version && !opencodeSupported(version)) throw new Error(tooOld(version));
    await opencodeDir(this.o.dir).prepare(spec.plugins ?? []);
    const common = spec.readOnly ? undefined : await gitCommonDir(spec.cwd);
    const writable = [spec.cwd, ...(spec.dirs ?? []), tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp', '/private/tmp']), ...(common ? [common] : []), ...(this.o.writable?.() ?? [])].map((d) => resolve(d));
    // each also where it really is (on macOS the temporary directory lies under /private)
    this.writable = [...new Set([...writable, ...(await Promise.all(writable.map(realPath)))])];
    if (this.closed) return;
    const hooks = (this.hooks = new Hooks((h) => this.hook(h)));
    // a file of this session's own, read by OpenCode with each request, gone with the session
    const instructions = (this.instructions = join(this.o.dir, 'instructions', `${randomBytes(9).toString('hex')}.md`));
    await mkdir(dirname(instructions), { recursive: true });
    await writeFile(instructions, spec.system);
    this.tools = spec.tools.length ? toolServer.open({ tools: spec.tools, after: () => spec.contextUpdate?.() }) : undefined;
    const acp = (this.acp = new AcpConnection({
      bin,
      args: ['acp'],
      cwd: spec.cwd,
      env: {
        ...opencodeEnv(this.o.dir, { ...process.env, ...spec.env }),
        OBEYA_OPENCODE_HOOK: hooks.url,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          // Obeya's instructions, with every request: OpenCode's ACP takes no system prompt of a
          // client's, and a first message would go with the conversation's start when it compacts
          instructions: [instructions],
          // Obeya's tools as tools of their own rather than through Code Mode (a script that calls
          // them), which small models get wrong; and with no limit per call (a question to the owner)
          ...(this.tools ? { mcp: { obeya: { type: 'remote', url: this.tools.url, codemode: false, timeout: 3_600_000 } } } : {}),
        }),
      },
    }));
    if (this.closed) return acp.close();
    acp.onNotification = (method, params) => this.heard(method, params);
    acp.onRequest = (method, params) => this.asked(method, params);
    const init = (await acp.initialize()) as Initialized;
    this.steers = !!init._meta?.steering?.supported;
    const session = {
      cwd: spec.cwd,
      mcpServers: [],
      ...(spec.dirs?.length ? { additionalDirectories: spec.dirs } : {}),
    };
    let opened: AcpSessionOpened;
    if (spec.resume) {
      this.id = spec.resume.slice(OPENCODE_SESSION.length);
      // with the session's hook: what OpenCode's server may run for the session meanwhile, Obeya decides on
      await moveSession(bin, { ...opencodeEnv(this.o.dir, { ...process.env, ...spec.env }), OBEYA_OPENCODE_HOOK: hooks.url }, this.id, spec.cwd).catch((e) => {
        throw new Error(`OpenCode could not move the session to this workspace, so it did not resume there (${messageOf(e)})`);
      });
      opened = await acp.request<AcpSessionOpened>('session/resume', { sessionId: this.id, ...session });
    } else {
      opened = await acp.request<AcpSessionOpened>('session/new', session);
      this.id = opened.sessionId;
    }
    if (!this.id) throw new Error('OpenCode opened no session');
    sessionDirs.set(this.id, spec.cwd);
    let options = opened.configOptions;
    const wanted = spec.model && spec.model !== OPENCODE_PRESET ? spec.model : undefined;
    if (wanted) {
      // a model OpenCode does not list fails the start rather than run on OpenCode's own choice
      const set = await acp.request<{ configOptions?: ConfigOptions }>('session/set_config_option', { sessionId: this.id, configId: 'model', value: wanted }).catch((e) => {
        throw new Error(`OpenCode does not offer the model ${wanted} on this machine, so the agent did not start (${messageOf(e)})`);
      });
      options = set.configOptions ?? options;
    }
    this.model = wanted ?? options?.find((o) => o.id === 'model')?.currentValue ?? 'default';
    // the model's variants decide which efforts it takes: the nearest one, none for a model without
    const takes = effortsOf(options);
    this.effort = this.effort && takes.length ? nearestEffort(this.effort, takes) : undefined;
    if (this.effort) await acp.request('session/set_config_option', { sessionId: this.id, configId: 'effort', value: this.effort });
    // the mode is the session's own, and a resumed one is back at the default: set at every start
    await acp.request('session/set_mode', { sessionId: this.id, modeId: spec.readOnly ? 'plan' : 'build' }).catch(() => {});
    if (this.closed) return acp.close();
    if (!(await within(this.pluginLoaded, this.o.pluginWaitMs ?? PLUGIN_WAIT_MS))) throw new Error(PLUGIN_MISSING);
    if (this.closed) return acp.close();
    this.open = true;
    this.emit({ type: 'session', id: `${OPENCODE_SESSION}${this.id}`, model: this.model, ...(this.effort ? { effort: this.effort } : {}) });
    this.pump();
    const code = await acp.exited;
    this.ended = true;
    clearTimeout(this.quiet);
    if (!this.closed) this.emit({ type: 'error', message: withStderr(`opencode acp exited${code === null ? '' : ` with code ${code}`}`, acp.stderr) });
    acp.close();
  }

  /**
   * Starts a turn with what waits, or takes it into the turn under way: OpenCode's steering puts it
   * into the turn after the step under way; an OpenCode without steering has the turn cancelled, and
   * what waits starts the next one at once.
   */
  private pump() {
    const acp = this.acp;
    if (!acp || !this.open || this.closed || !this.queue.length) return;
    const id = this.id;
    if (this.turn) {
      if (!this.steers) {
        // a cancel before OpenCode has the turn's prompt would cancel nothing: it goes once it has
        if (this.prompted && !this.cancelled) {
          acp.notify('session/cancel', { sessionId: id });
          this.cancelled = true;
        }
        return;
      }
      const waiting = this.queue.splice(0);
      this.sending = this.sending.then(async () => {
        if (this.closed) return;
        const prompt = (await Promise.all(waiting.map((m) => promptOf(m.text, m.images)))).flat();
        if (this.closed) return;
        // as OpenCode answers: where the turn's answer came first, it ended before the message went in,
        // and OpenCode keeps it for the next turn; else what the agent does after, it does with it
        let late = false;
        const r = await acp
          .request<{ outcome?: string }>('_session/steering', { sessionId: id, prompt }, (answer) => {
            if ((answer as { outcome?: string } | undefined)?.outcome !== 'injected') return;
            // marked as it is read, before the turn's own answer after it settles the turn
            if (this.answered) late = true;
            else this.steeredAt = this.activity;
          })
          .catch(() => ({ outcome: 'failed' }));
        if (this.closed) return;
        if (r.outcome !== 'injected') {
          // no turn running there: what came goes as the next one, or once the turn under way here has
          // its prompt there (a moment after it was sent)
          this.queue.push(...waiting);
          this.queue.sort((a, b) => a.at - b.at);
          if (this.turn) setTimeout(() => this.turn && this.pump(), STEER_AGAIN_MS);
          else this.pump();
        } else if (late) this.steeredLate();
      });
      return;
    }
    const waiting = this.queue.splice(0);
    this.turn = true;
    // a turn OpenCode started by itself ends with this one's answer
    clearTimeout(this.quiet);
    this.prompted = false;
    this.answered = false;
    this.sending = this.sending.then(async () => {
      // closed while its images were read: nothing goes to a session that ends
      if (this.closed) return;
      const prompt = (await Promise.all(waiting.map((m) => promptOf(m.text, m.images)))).flat();
      if (this.closed) return;
      acp.request<{ stopReason?: string }>('session/prompt', { sessionId: id, prompt }, () => (this.answered = true)).then(
        () => this.settled(),
        (e) => {
          // the process ended: its end is said once, not as this turn's failure too
          setTimeout(() => {
            if (this.ended) return;
            this.failure ??= { message: messageOf(e) };
            this.settled();
          }, 0);
        },
      );
      this.prompted = true;
      // what came while the prompt was on its way steers the turn, or cancels it
      this.pump();
    });
  }

  /**
   * A message steered into the turn just as it ended: OpenCode keeps it for the session's next turn
   * rather than starting one, so a turn starts for it.
   */
  private steeredLate() {
    this.queue.push({ text: STEERED_LATE, at: ++this.arrived });
    // the turn here ends a moment after OpenCode's did, and the next one starts then
    if (!this.turn) this.pump();
  }

  /**
   * The turn's answer: it ends, with its cost and its error, if any; what waits starts the next, as
   * does a message steered in that the agent showed no sign of after it (OpenCode keeps one that came
   * as the turn ended for the next turn).
   */
  private settled() {
    this.turn = false;
    this.cancelled = false;
    this.prompted = false;
    if (this.closed) return;
    this.flush();
    if (this.cost > 0) this.emit({ type: 'spend', session: `${OPENCODE_SESSION}${this.id}`, usd: this.cost });
    const failure = this.failure;
    this.failure = undefined;
    if (failure) this.emit({ type: 'error', ...failure });
    // a message steered in that the agent showed no sign of: OpenCode keeps it for the next turn
    if (this.steeredAt !== undefined && this.activity === this.steeredAt) this.queue.push({ text: STEERED_LATE, at: ++this.arrived });
    this.steeredAt = undefined;
    this.emit({ type: 'idle', background: 0, ...(this.queue.length ? { more: true } : {}) });
    this.pump();
  }

  /**
   * What the agent does outside a turn of Obeya's (OpenCode wakes it when a command it left running in
   * the background ends): shown as it comes, and once it has been quiet a while, the end of a turn.
   */
  private outside() {
    if (this.turn) return;
    clearTimeout(this.quiet);
    this.quiet = setTimeout(() => {
      // a tool still running: its end arms it again
      if (this.turn || this.closed || this.running.size) return;
      this.flush();
      if (this.cost > 0) this.emit({ type: 'spend', session: `${OPENCODE_SESSION}${this.id}`, usd: this.cost });
      this.emit({ type: 'idle', background: 0, ...(this.queue.length ? { more: true } : {}) });
    }, QUIET_MS);
  }

  private flush() {
    const text = this.text.trim();
    this.text = '';
    if (text) this.emit({ type: 'text', text });
  }

  private heard(method: string, p: Record<string, unknown>) {
    if (method !== 'session/update' || this.closed || p.sessionId !== this.id) return;
    const u = p.update as { sessionUpdate?: string; content?: { type?: string; text?: string }; used?: number; size?: number; cost?: { amount?: number; currency?: string } };
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        this.activity++;
        if (u.content?.type === 'text' && u.content.text) {
          this.text += u.content.text;
          this.outside();
        }
        return;
      case 'agent_thought_chunk':
      case 'tool_call':
      case 'tool_call_update':
        this.activity++;
        return;
      case 'usage_update':
        if (u.cost?.currency === 'USD' && typeof u.cost.amount === 'number') this.cost = u.cost.amount;
        return;
    }
  }

  /**
   * How full the session's context is, by the size of each request to the model: once it nears what a
   * local server gives the model (Ollama's context length, which may be far less than the model takes),
   * the card is told, once until it has room again. Beyond it the server cuts the conversation's start
   * off, Obeya's instructions with it, without a word, and counts only what it kept: so the request is
   * measured as it leaves, not by what the server says it read. A cloud model's context OpenCode
   * compacts by itself as it fills.
   */
  private async context(used: number) {
    const has = await (this.o.localContext ?? ollamaContext())(this.model).catch(() => undefined);
    if (!has || this.closed) return;
    if (used < (has * CONTEXT_FULL) / 2) this.toldFull = false;
    if (this.toldFull || used < has * CONTEXT_FULL) return;
    this.toldFull = true;
    this.emit({ type: 'context', used, size: has, model: this.model });
  }

  /**
   * Whether `path` lies in a place the agent may write to, as written and where it really leads: a
   * link inside the workspace to a directory elsewhere does not let a write through.
   */
  private async mayWrite(path: string): Promise<boolean> {
    const p = resolve(this.spec.cwd, path.replace(/[/\\]\*+$/, ''));
    const within = (q: string) => this.writable.some((d) => q === d || q.startsWith(d.endsWith(sep) ? d : `${d}${sep}`));
    return within(p) && within(await realPath(p));
  }

  /** Tells the folder's watch of a step, after those before it; settles once it is done. */
  private watch(step: (w: NonNullable<AgentSpec['watch']>) => Promise<void>): Promise<void> {
    const w = this.spec.watch!;
    this.watching = this.watching.then(() => step(w)).catch((e) => console.error(`Obeya: a folder's watch failed: ${messageOf(e)}`));
    return this.watching;
  }

  /**
   * The plugin's report: a tool call before or after it runs (the card's log and a folder's watch hear
   * of it, what changed meanwhile steers the turn after it), or a permission OpenCode evaluates, which
   * this decides: Obeya's own tools run; a read-only agent changes nothing; OpenCode's question tool
   * is refused, as is a command that waits too long in the foreground and a file tool that writes outside the places the agent may write to; anything else
   * runs.
   */
  private async hook(h: HookCall): Promise<unknown> {
    if (this.closed) return h.event === 'permission' ? { effect: 'deny', message: 'The session has ended.' } : {};
    if (h.event === 'before' || h.event === 'after') {
      if (h.id && h.tool) this.calls.set(h.id, h.tool);
      if (h.id && h.input) this.inputs.set(h.id, h.input);
      const call = opencodeCall(h.id ?? '', h.tool ?? '', h.input ?? {});
      if (h.id && h.event === 'before') this.running.add(h.id);
      if (h.id && h.event === 'after') this.running.delete(h.id);
      this.outside();
      if (h.event === 'before' && h.id && !this.seen.has(h.id)) {
        this.seen.add(h.id);
        this.flush();
        this.emit({ type: 'tool', name: call.name, input: call.input });
      }
      if (this.spec.watch) await this.watch((w) => (h.event === 'before' ? w.before(call) : w.after(call)));
      // what changed meanwhile (the owner's note) steers the turn after the step, as for Codex;
      // Obeya's own tools carry it with their result already
      if (h.event === 'after' && !OBEYA_TOOL.test(h.tool ?? '')) {
        const update = this.spec.contextUpdate?.();
        if (update) this.send(update);
      }
      return {};
    }
    if (h.event === 'ready') {
      this.loaded();
      return {};
    }
    if (h.event === 'request') {
      if (typeof h.size === 'number') await this.context(Math.round(h.size / CHARS_PER_TOKEN));
      return {};
    }
    if (h.event !== 'permission') return {};
    const tool = (h.id && this.calls.get(h.id)) ?? '';
    const input = (h.id && this.inputs.get(h.id)) || {};
    const resources = h.resources ?? [];
    if (OBEYA_TOOL.test(tool)) return { effect: 'allow' };
    if (h.action === 'question') return { effect: 'deny', message: ASK_THROUGH_OBEYA };
    const call = opencodeCall(h.id ?? '', tool, input);
    if (this.spec.readOnly && (WRITES.test(tool) || h.action === 'edit' || h.action === 'shell' || h.action === 'bash' || (!!tool && !READS.test(tool)))) {
      this.emit({ type: 'denied', name: call.name, input: call.input, by: 'mode' });
      return { effect: 'deny', message: 'This agent only reads: it changes no file and runs no command.' };
    }
    if (call.name === 'Bash' && foregroundSleep(String(call.input.command ?? '')) > FOREGROUND_SLEEP_LIMIT) {
      this.emit({ type: 'denied', name: 'Bash', input: call.input, by: 'obeya' });
      return { effect: 'deny', message: WAIT_REFUSED };
    }
    const writes = WRITES.test(tool) || h.action === 'edit';
    const outside = (await Promise.all(resources.map(async (r) => ((await this.mayWrite(r)) ? [] : [r])))).flat();
    if (writes && (h.action === 'external_directory' || h.action === 'edit') && outside.length) {
      this.emit({ type: 'denied', name: call.name, input: call.input.file_path ? call.input : { file_path: outside[0]! }, by: 'workspace' });
      return { effect: 'deny', message: `Obeya refuses writing outside your workspace (${outside.join(', ')}). Write inside ${this.spec.cwd} instead.` };
    }
    return { effect: 'allow' };
  }

  private async asked(method: string, p: Record<string, unknown>): Promise<unknown> {
    if (method !== 'session/request_permission') throw new AcpError(`${method} is not handled`, -32601);
    // Obeya's plugin decides every permission, so OpenCode asks only where the plugin did not run:
    // nothing it would have refused may go ahead
    return pickPermission((p.options ?? []) as AcpPermissionOption[], 'reject_once');
  }
}
