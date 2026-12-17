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
// the loopback (`OBEYA_OPENCODE_HOOK`), whose answer decides: anything goes inside the workspace and
// the places workers write to on the other harnesses too (the git directory a worktree commits into,
// the temporary directory, the demo directory); a file tool that writes elsewhere is refused, as is
// a command that waits long in the foreground; one the settings ask before waits for the owner.
// OpenCode has no sandbox: that of the machine it runs on keeps what commands write within the same
// places (sandbox.ts), where it has one.
//
// On another machine (a host) the session runs there over SSH, on that host's own OpenCode, its
// logins and providers, with Obeya's configuration directory there (`opencode` in Obeya's directory
// there, written over the connection) and in that machine's sandbox, its plugin and Obeya's tools
// reaching their servers here through ports forwarded from there; the menus list the host's models
// beside this machine's.

import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, readFile, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, posix, resolve, sep } from 'node:path';
import { AGENT_EFFORTS, type AgentEffort, type HarnessModel, type ModelProvider, OPENCODE_PRESET } from '../core/agents';
import type { UsageLimit } from '../core/types';
import { within } from '../core/late';
import { messageOf } from '../core/text';
import { AcpConnection, AcpError, type AcpInitialized, type AcpPermissionOption, type AcpProcess, type AcpSessionOpened, McpToolServer, pickPermission, promptOf } from './acp';
import { endTree, nearestEffort, spawnOptions, startArgv } from './codex';
import type { ToolCall } from './folder';
import { accepts, freePort, HOST_DIR, HostError, LOST, portThere, remote, sessionFiles, sh, type SshHost } from './hosts';
import { which } from './path';
import type { PlanLimits, UsageSource } from './usage';
import { type AgentEvent, type AgentRuntime, type AgentSession, type AgentSpec, carryTo, cleanEnv, lostEvent, OPENCODE_SESSION, ownersWord, refusalSaid, stepWords, type PermissionAnswer, stderrTail, withStderr } from './runtime';
import { cachesIn, hostSandbox, osSandbox, READY_TO_SIGN, readyToSign, type Sandbox } from './sandbox';
import { BOUNDED_WAITS, FOREGROUND_SLEEP_LIMIT, foregroundSleep, waitRefusal } from './shell';
import { failureText, OWN_GROUP, spawnOutput, startProcess } from './spawn';

type Env = Record<string, string | undefined>;

/** A message waiting for the session, in the order it came. */
type Queued = { text: string; images?: string[]; at: number };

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

/** The version in what `opencode --version` says (`opencode v2.4.4`). */
const versionIn = (said: string): string | null => said.match(/(\d+\.\d+\.\d+\S*)/)?.[1] ?? null;

/** OpenCode's version (`2.4.4`), or null where it is not installed or does not answer. */
export async function opencodeVersion(env: Env = process.env): Promise<string | null> {
  const bin = opencodeExecutable(env);
  if (!bin) return null;
  const r = await runOpencode(bin, ['--version'], env, 15_000);
  return r?.code === 0 ? versionIn(`${r.stdout}${r.stderr}`) : null;
}

/**
 * OpenCode on a host, asked over its connection: its version where it is one Obeya runs agents on
 * (it needs no login of its own, as here); null where it is not installed there or too old. Fails
 * where the host does not answer.
 */
export async function opencodeOn(host: SshHost): Promise<{ version: string; loggedIn: true } | null> {
  await host.readPath();
  const r = await host.run('v=$(opencode --version 2>/dev/null) || exit 3; printf \'%s\\n\' "$v"', { timeout: 30_000 });
  if (r.code === 3) return null;
  if (r.code !== 0) throw new HostError(`${host.name}: ${failureText(r)}`);
  const version = versionIn(r.stdout);
  return version && opencodeSupported(version) ? { version, loggedIn: true } : null;
}

/** What every OpenCode process of Obeya's is set to: Obeya's configuration directory in place of the owner's, a repository's own configuration left out, no update of its own. */
const OWN_SETTINGS = (dir: string) => ({ OPENCODE_CONFIG_DIR: dir, OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_AUTOUPDATE: '1' });

/** The environment every OpenCode process of Obeya's here gets (`OWN_SETTINGS`). */
const opencodeEnv = (dir: string, env: Env = process.env): Env => {
  // what would bring another configuration back: a file of its own, the project's under its other name
  const { OPENCODE_CONFIG: _file, OPENCODE_CONFIG_CONTENT: _content, ...rest } = cleanEnv(env);
  return { ...rest, ...OWN_SETTINGS(dir) };
};

/**
 * What an OpenCode process of Obeya's on a host is set to (`OWN_SETTINGS`), on top of the host's
 * own environment: a configuration file or content the environment there names comes to nothing
 * (OpenCode takes an empty one as none).
 */
const hostEnv = (dir: string): Env => ({ ...OWN_SETTINGS(dir), OPENCODE_CONFIG: '', OPENCODE_CONFIG_CONTENT: '' });

/** The shell assignments that set `env` for one command there (`A='x' B='y' `). */
const assignments = (env: Env) =>
  Object.entries(env)
    .filter((e): e is [string, string] => typeof e[1] === 'string')
    .map(([k, v]) => `${k}=${sh(v)} `)
    .join('');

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
export async function opencodeModels(dir: string, env: Env = process.env, settledMs = MODELS_SETTLED_MS): Promise<HarnessModel[]> {
  const bin = opencodeExecutable(env);
  if (!bin) return [];
  await opencodeDir(dir).prepare([]);
  const r = await runOpencode(bin, ['models', '--standalone'], opencodeEnv(dir, env), 60_000);
  if (!r || r.code !== 0) throw new Error(withStderr('OpenCode did not list its models', r?.stderr ?? ''));
  return modelsListed(r.stdout, serveHere(serveArgv(bin), opencodeEnv(dir, env)), settledMs);
}

/**
 * The models the menus offer for OpenCode on a host: those `opencode models` lists there under
 * Obeya's configuration directory there, with what OpenCode's own server there says of each; a
 * local server there (Ollama on that machine) stands under the host's name. Fails where the host
 * does not answer.
 */
export async function opencodeModelsOn(host: SshHost): Promise<HarnessModel[]> {
  const dir = await hostDir(host).prepare([]);
  const r = await host.run(`cd "\${TMPDIR:-/tmp}" && ${assignments(hostEnv(dir))}exec opencode models --standalone`, { timeout: 60_000 });
  if (r.code === LOST) throw new HostError(`${host.name} does not answer`);
  if (r.code !== 0) throw new Error(withStderr(`OpenCode on ${host.name} did not list its models`, r.stderr));
  const models = await modelsListed(r.stdout, serveThere(host, hostEnv(dir)));
  return models.map((m) => (m.provider?.local ? { ...m, provider: { ...m.provider, host: host.name } } : m));
}

/** The models of what `opencode models` printed (`out`), with what OpenCode's server (`serve` starts one) says of each. */
async function modelsListed(out: string, serve: Serve, settledMs = MODELS_SETTLED_MS): Promise<HarnessModel[]> {
  const ids = out.split('\n').map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l));
  const details = await serverDetails(serve, ids, settledMs).catch((e) => (console.warn(`Obeya: OpenCode's server said nothing of its models: ${messageOf(e)}`), null));
  if (!details) return opencodeModelsOf(ids, { models: [], providers: [] });
  // a local server's models the server found after `opencode models` printed its list
  const local = new Set(details.providers.filter((p) => localAddress(p.settings?.baseURL)).map((p) => p.id));
  const later = details.models.map((m) => `${m.providerID}/${m.id}`).filter((id) => local.has(id.slice(0, id.indexOf('/'))) && !ids.includes(id));
  return opencodeModelsOf([...ids, ...later], details);
}

/**
 * OpenCode's models for the menus: this machine's, and each host's beside them. A local server's
 * models on a host stand under that host (the same model may be there and here); a cloud
 * provider's that only a host lists join this machine's under their provider.
 */
export function withHostModels(here: HarnessModel[], hosts: HarnessModel[][]): HarnessModel[] {
  const out = [...here];
  const seen = new Set(here.map((m) => m.id));
  // OpenCode's own default is this machine's
  for (const list of hosts)
    for (const { isDefault: _, ...m } of list) {
      if (m.provider?.host) out.push(m);
      else if (!seen.has(m.id)) {
        seen.add(m.id);
        out.push(m);
      }
    }
  return out;
}

/** One window of OpenCode Go as OpenCode reports it: the share used, whether it holds turns back, when it starts anew (ms). */
interface GoMeter {
  percent: number;
  limited?: boolean;
  resetsAt?: number;
}

/** A spending limit set in OpenCode's Console, as OpenCode reports it (dollars). */
interface ConsoleBudget {
  limit: number;
  spent: number;
  /** One limit for the models it covers together (`set`), or one for each of them (`model`). */
  per?: string;
  /** Every model (`all`), or those of `vendors`, `models` or above `inputPriceAtLeast`. */
  coverage?: string;
  models?: { name?: string; spent?: number }[];
  vendors?: string[];
  inputPriceAtLeast?: number;
  resetsAt?: number;
}

/** OpenCode's usage limits of its Console login (`experimental.usage.limits`): OpenCode Go's windows, the Console's budgets. */
export interface OpencodeLimits {
  go?: { rolling?: GoMeter; weekly?: GoMeter; monthly?: GoMeter };
  budgets?: ConsoleBudget[];
}

/** The grade of a limit, which OpenCode does not give: used up (or holding turns back), close to it, or normal. */
const opencodeSeverity = (percent: number, limited = false) => (limited || percent >= 100 ? 'critical' : percent >= 80 ? 'warning' : 'normal');

/** How long the month before `resetsAt` lasts, in minutes: Go's month starts anew on the same day of the next one. */
function monthBefore(resetsAt: number): number {
  const start = new Date(resetsAt);
  start.setUTCMonth(start.getUTCMonth() - 1);
  return Math.round((resetsAt - start.getTime()) / 60_000);
}

/** What a budget covers, in its own words: none for all models. */
function coverageOf(b: ConsoleBudget): string | undefined {
  if (b.coverage !== 'models' && b.coverage !== undefined) return undefined;
  if (b.vendors?.length) return b.vendors.join(', ');
  const names = (b.models ?? []).flatMap((m) => (m.name ? [m.name] : []));
  if (names.length) return names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', ');
  return b.inputPriceAtLeast !== undefined ? `> $${b.inputPriceAtLeast}/1M` : undefined;
}

/**
 * The limits of OpenCode's answer: OpenCode Go's five hours, week and month, and each budget of the
 * Console (one per model for a budget each model has to itself, for those that spent of it). Null
 * where its login has none (no Console login, or one without Go or budgets).
 */
export function opencodeUsageOf(r: OpencodeLimits | null | undefined, now = new Date()): PlanLimits | null {
  if (!r) return null;
  const at = (ms: number | undefined) => (typeof ms === 'number' && ms > 0 ? { resetsAt: new Date(ms).toISOString() } : {});
  const go = (m: GoMeter | undefined, kind: string, group: string, minutes: (resets: number) => number): UsageLimit[] =>
    m && typeof m.percent === 'number'
      ? [{ kind, group, percent: m.percent, ...at(m.resetsAt), ...(m.resetsAt ? { windowMinutes: minutes(m.resetsAt) } : {}), severity: opencodeSeverity(m.percent, m.limited) }]
      : [];
  const budget = (b: ConsoleBudget, spent: number, scope: string | undefined): UsageLimit => {
    const percent = b.limit > 0 ? Math.round((spent / b.limit) * 1000) / 10 : 100;
    return { kind: 'budget', group: 'budget', ...(scope ? { scope } : {}), percent, ...at(b.resetsAt), dollars: { spent, limit: b.limit }, severity: opencodeSeverity(percent) };
  };
  const limits = [
    ...go(r.go?.rolling, 'session', 'session', () => 300),
    ...go(r.go?.weekly, 'weekly_all', 'weekly', () => 10_080),
    ...go(r.go?.monthly, 'monthly', 'monthly', monthBefore),
    ...(r.budgets ?? []).flatMap((b): UsageLimit[] => {
      if (typeof b.limit !== 'number' || typeof b.spent !== 'number') return [];
      if (b.per !== 'model') return [budget(b, b.spent, coverageOf(b))];
      return (b.models ?? []).flatMap((m) => (typeof m.spent === 'number' && m.name ? [budget(b, m.spent, m.name)] : []));
    }),
  ];
  return limits.length ? { limits, at: now.toISOString() } : null;
}

/**
 * The usage limits of OpenCode's Console login on this machine, for the bar: OpenCode asked through
 * its own server (`opencode api experimental.usage.limits`, the background service OpenCode keeps
 * for itself, started by it where it does not run yet), which asks the Console. No turn, no tokens.
 */
export function opencodeUsage(env: Env = process.env): UsageSource {
  return {
    fetch: async () => {
      const bin = opencodeExecutable(env);
      if (!bin) throw new Error(NOT_INSTALLED);
      const r = await runOpencode(bin, ['api', 'experimental.usage.limits'], cleanEnv(env), 25_000);
      if (!r) throw new Error('OpenCode did not answer');
      const out = r.stdout.trim();
      if (r.code !== 0 || !out.startsWith('{')) throw new Error(`${r.stderr}\n${r.stdout}`.trim().slice(-500) || `OpenCode exited with code ${r.code}`);
      return opencodeUsageOf((JSON.parse(out) as { data?: OpencodeLimits | null }).data);
    },
    close: () => {},
  };
}

/** How long OpenCode's server lists the same models before Obeya takes them as all it finds. */
const MODELS_SETTLED_MS = 1_500;

/**
 * What OpenCode's server says of its models and providers: a server of its own on the loopback, asked
 * until it has every model of `ids` and has listed the same models for a moment (half a minute at
 * most: it looks for local servers' models in the background, after the others, so `opencode models`
 * may have printed its list before it found them), then ended.
 */
async function serverDetails(serve: Serve, ids: string[], settledMs: number): Promise<{ models: ListedModel[]; providers: ListedProvider[]; default?: { id: string; providerID: string } }> {
  return withServer(serve, async (get) => {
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
      if ((all && Date.now() - since >= settledMs) || Date.now() > until) break;
      await Bun.sleep(Math.min(250, settledMs / 4));
    }
    const fallback = await get<{ id: string; providerID: string } | null>('/api/model/default').catch(() => null);
    return { models, providers, ...(fallback ? { default: fallback } : {}) };
  });
}

/**
 * Starts OpenCode's server (`opencode serve --stdio`) with the password given, on the loopback of the
 * machine it runs on: the process, and how that server's address (as it prints it) is reached from
 * here, once it is. It ends as its stdin closes.
 */
type Serve = (password: string) => { process: ServerProcess; end: () => void; reach: (url: string) => Promise<string> };

/** What `withServer` reads of a server's process. */
interface ServerProcess {
  stdin: { end(): unknown } | null;
  stdout: NodeJS.ReadableStream | null;
  once(event: 'error' | 'exit', listener: (...a: any[]) => void): unknown;
}

/** OpenCode's server here, as it starts. */
const serveArgv = (bin: string) => startArgv(bin, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0']);

/** OpenCode's server here, started with `argv`. */
function serveHere(argv: string[], env: Env): Serve {
  return (password) => {
    // OpenCode takes OPENCODE_PASSWORD over the older name, which the owner's environment may have set
    const p: ChildProcess = startProcess(argv[0]!, argv.slice(1), { cwd: tmpdir(), env: { ...env, OPENCODE_PASSWORD: password, OPENCODE_SERVER_PASSWORD: password }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: OWN_GROUP, ...spawnOptions(argv) });
    return { process: p as ServerProcess, end: () => endTree(p), reach: async (url) => url };
  };
}

/**
 * OpenCode's server on a host, on a port there that a free one here is forwarded to (`-L`), on a
 * connection of its own that ends with it; `forwards`: ports there forwarded to servers here (the
 * hook of the session it is for); `argv`: OpenCode's server as it starts there on the port given
 * (in that machine's sandbox, say). The password travels on stdin.
 */
function serveThere(host: SshHost, env: Env, forwards: string[] = [], argv: (port: number) => string[] | Promise<string[]> = serveArgvThere): Serve {
  return (password) => {
    const there = portThere(forwards);
    const proc = new PassThroughProcess();
    const begin = async () => {
      const [here, [command, ...args]] = await Promise.all([freePort(0), argv(there)]);
      if (!here) throw new Error('no port here to reach it through');
      const started = host.session({ login: false, local: `localhost:${here}:127.0.0.1:${there}`, forwards })({
        command,
        args,
        env: { ...env, OPENCODE_PASSWORD: password, OPENCODE_SERVER_PASSWORD: password },
        signal: new AbortController().signal,
      } as never);
      proc.attach(started as unknown as AcpProcess, here);
    };
    void begin().catch((e) => proc.fail(e));
    // the port forwarded to the one it listens on there, whatever address it printed; it takes
    // connections once ssh listens on it, which may come after the server there printed its address
    const reach = async () => {
      for (const end = Date.now() + 10_000; !(await accepts(proc.port)) && Date.now() < end; ) await Bun.sleep(50);
      return `http://127.0.0.1:${proc.port}`;
    };
    return { process: proc, end: () => proc.end(), reach };
  };
}

/** OpenCode's server on a host, on the port given there, as it starts. */
const serveArgvThere = (port: number) => ['opencode', 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', String(port)];

/** A process over `ssh` that starts once a port here is found for it: its stdout and end as they come. */
class PassThroughProcess {
  readonly stdout = new PassThrough();
  readonly stdin = new PassThrough();
  port = 0;
  private events = new EventEmitter();
  private proc: AcpProcess | undefined;
  private ended = false;

  attach(proc: AcpProcess, port: number) {
    this.port = port;
    this.proc = proc;
    if (this.ended) return void proc.kill();
    this.stdin.pipe(proc.stdin!);
    proc.stdout!.pipe(this.stdout);
    proc.once('exit', (code: number | null) => this.events.emit('exit', code));
  }

  fail(e: Error) {
    this.events.emit('error', e);
  }

  once(event: string, listener: (...a: any[]) => void) {
    this.events.once(event, listener);
    return this;
  }

  end() {
    this.ended = true;
    this.stdin.end();
    this.proc?.kill();
  }
}

/** Asks OpenCode's server something: one of its own (`serve`) with a password of its own, ended once `ask` is done. */
async function withServer<T>(serve: Serve, ask: (get: <V>(path: string, body?: unknown) => Promise<V>) => Promise<T>): Promise<T> {
  const password = randomBytes(24).toString('base64url');
  const { process: p, end, reach } = serve(password);
  try {
    const url = await within(
      new Promise<string>((done, failed) => {
        let out = '';
        let heard = false;
        p.stdout!.setEncoding('utf8').on('data', (d: string) => {
          out += d;
          if (heard) return;
          // a whole line only: what it prints may come in pieces (over ssh, say)
          const line = out.split('\n').slice(0, -1).find((l) => l.trim().startsWith('{'));
          if (!line) return;
          heard = true;
          let url: string;
          try {
            url = String((JSON.parse(line) as { url?: unknown }).url);
          } catch {
            return failed(new Error(`it said no address it listens on: ${line.slice(0, 200)}`));
          }
          reach(url).then(done, failed);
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
    end();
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
    const res = await fetch(url, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, timeout: false });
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
  return providersOf(await Promise.all(CONFIG_FILES.map((name) => readFile(join(ownConfigDir(env), name), 'utf8').catch(() => null))));
}

/**
 * The small model the owner's own OpenCode configuration names (`small_model`, the model OpenCode
 * takes for its own small jobs), which answers in the conversation mode where the other harnesses'
 * small models cannot; undefined where it names none.
 */
export async function ownSmallModel(env: Env = process.env): Promise<string | undefined> {
  return smallModelOf(await Promise.all(CONFIG_FILES.map((name) => readFile(join(ownConfigDir(env), name), 'utf8').catch(() => null))));
}

/** The small model of OpenCode's own configuration (`ownSmallModel`), from its files' texts in `CONFIG_FILES`' order, the later file's over the earlier's. */
export function smallModelOf(texts: (string | null)[]): string | undefined {
  let model: string | undefined;
  for (const text of texts) {
    if (text === null) continue;
    try {
      const v = (parseJsonc(text) as Record<string, unknown>).small_model;
      if (typeof v === 'string' && v.trim()) model = v.trim();
    } catch {
      // a file OpenCode could not read either
    }
  }
  return model;
}

/** The files of OpenCode's own configuration, in the order it reads them. */
const CONFIG_FILES = ['config.json', 'opencode.json', 'opencode.jsonc'];

/** The providers of OpenCode's own configuration (`ownProviders`), from its files' texts in `CONFIG_FILES`' order (null: no such file). */
export function providersOf(texts: (string | null)[]): Record<string, unknown> {
  // OpenCode reads each of its files, the later one's keys over the earlier one's
  const own: Record<string, unknown> = {};
  for (const text of texts) {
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

/** Obeya's OpenCode configuration: the owner's providers (`own`), the skill directories given, OpenCode's own question tool refused. */
const configFile = (own: Record<string, unknown>, skills: string[]) =>
  `${JSON.stringify({ $schema: 'https://opencode.ai/config.json', autoupdate: false, share: 'disabled', permission: { question: 'deny' }, ...own, ...(skills.length ? { skills } : {}) }, null, 2)}\n`;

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
      await this.write('opencode.json', configFile(own, [...this.skills]));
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

/** Marks the start of a file's text in what a host says of several (`HostOpencodeDir`, `survey`). */
const SECTION = '@@obeya-opencode:';

/** The sections of what a host said, each marked by `SECTION` and its name, by name. */
function sectionsOf(out: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let at: string[] | undefined;
  for (const line of out.split('\n')) {
    if (line.startsWith(SECTION)) sections.set(line.slice(SECTION.length), (at = []));
    else at?.push(line);
  }
  return sections;
}

/** A shell line that prints `name`'s mark (`SECTION`). */
const section = (name: string) => `printf '%s\\n' ${sh(`${SECTION}${name}`)}`;

/**
 * Obeya's OpenCode configuration directory on a host (`opencode` in Obeya's directory there), shared
 * by every session of this Obeya on that host as the one here is, and written over the connection
 * as sessions there need it: the providers of the host's own OpenCode configuration, the skills of
 * the plugins as copied there, and Obeya's plugin. The configuration (which may hold a provider's
 * key) goes on stdin, not on a command line, and is for the owner alone there.
 */
class HostOpencodeDir {
  private skills = new Set<string>();
  private writing: Promise<unknown> = Promise.resolve();
  private where: Promise<string> | undefined;

  constructor(private host: SshHost) {}

  /** Its path there. */
  private dir(): Promise<string> {
    this.where ??= this.host.resolveDir(`~/${HOST_DIR}/opencode`).catch((e) => {
      this.where = undefined;
      throw e;
    });
    return this.where;
  }

  /** Writes what the directory holds, with `skills` (directories there) among the skills; its path there. */
  prepare(skills: string[]): Promise<string> {
    for (const d of skills) this.skills.add(d);
    const done = this.writing.then(async () => {
      const dir = await this.dir();
      // a line break after each, so the next mark starts a line of its own after a file without a last one
      const read = CONFIG_FILES.map((f) => `[ -f "$c"/${sh(f)} ] && { ${section(f)}; cat "$c"/${sh(f)}; echo; }`);
      const r = await this.host.run([`c="\${XDG_CONFIG_HOME:-$HOME/.config}/opencode"`, ...read, 'true'].join('\n'), { timeout: 30_000 });
      if (r.code === LOST) throw new HostError(`${this.host.name} does not answer`);
      const said = sectionsOf(r.stdout);
      const providers = providersOf(CONFIG_FILES.map((f) => (said.has(f) ? said.get(f)!.join('\n') : null)));
      // each written whole under a name of this write's own and moved into place: a session reading it,
      // or another Obeya writing it, meanwhile sees the old or the new file
      const own = randomBytes(6).toString('hex');
      const temp = (file: string) => sh(`${dir}/${file}.${own}.obeya`);
      const put = (file: string) => `mv ${temp(file)} ${sh(`${dir}/${file}`)}`;
      const w = await this.host.run(
        [
          'umask 077',
          `mkdir -p ${sh(`${dir}/plugins`)} ${sh(`${dir}/instructions`)}`,
          `printf %s ${sh(PLUGIN)} > ${temp('plugins/obeya.js')}`,
          put('plugins/obeya.js'),
          `cat > ${temp('opencode.json')}`,
          put('opencode.json'),
        ].join(' && '),
        { input: configFile(providers, [...this.skills]), timeout: 30_000 },
      );
      if (w.code === LOST) throw new HostError(`${this.host.name} does not answer`);
      if (w.code !== 0) throw new Error(`Obeya's OpenCode configuration on ${this.host.name} could not be written: ${failureText(w)}`);
      return dir;
    });
    this.writing = done.catch(() => {});
    return done;
  }
}

/** Obeya's OpenCode configuration directory on each host, once something there needed it. */
const hostDirs = new WeakMap<SshHost, HostOpencodeDir>();
const hostDir = (host: SshHost) => hostDirs.get(host) ?? (hostDirs.set(host, new HostOpencodeDir(host)), hostDirs.get(host)!);

/**
 * A shell function that prints where a path there really leads (`realPath`'s answer, there): its
 * deepest part that exists with every link in it followed, and the rest as written.
 */
const REAL_PATH = `real() {
  p=$1; rest=; n=0
  while [ $n -lt 40 ]; do
    if [ -L "$p" ]; then
      t=$(readlink "$p") || break
      u=$(dirname "$p"); case $t in /*) p=$t ;; *) [ "$u" = / ] && u=; p=$u/$t ;; esac
      n=$((n + 1)); continue
    fi
    if [ -d "$p" ]; then d=$(cd -P "$p" 2>/dev/null && pwd -P) || break; f=
    elif [ -e "$p" ]; then d=$(cd -P "$(dirname "$p")" 2>/dev/null && pwd -P) || break; f=/$(basename "$p")
    else
      u=$(dirname "$p"); [ "$u" = "$p" ] && break
      rest=/$(basename "$p")$rest; p=$u; continue
    fi
    [ "$d" = / ] && d=
    r=$d$f$rest; printf '%s\\0' "\${r:-/}"; return
  done
  printf '%s\\0' "$1"
}`;

/**
 * Where each of `paths` (absolute, there) really leads on a host, as `realPath` says here, asked in
 * one command, each answer ended by a NUL; a path with a line break in it, as asked or where it
 * leads, leads nowhere it may be written to (the shell's `$(…)` drops a directory name's last ones).
 * Fails where the host does not answer.
 */
export async function realPathsThere(host: SshHost, paths: string[]): Promise<string[]> {
  const asked = paths.filter((p) => !/[\r\n]/.test(p));
  if (!asked.length) return paths.map(() => '');
  const r = await host.run(`${REAL_PATH}\nfor x in ${asked.map(sh).join(' ')}; do real "$x"; done`, { timeout: 30_000 });
  if (r.code === LOST) throw new HostError(`${host.name} does not answer`);
  if (r.code !== 0) throw new Error(`${host.name}: ${failureText(r)}`);
  const answers = r.stdout.split('\0');
  let i = 0;
  return paths.map((p) => {
    if (/[\r\n]/.test(p)) return '';
    const real = answers[i++] ?? '';
    return /[\r\n]/.test(real) ? '' : real;
  });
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

  get port(): number {
    return this.server.port!;
  }

  /** Where the plugin posts to reach this server: here, or at the port forwarded to it from a host (`port`). */
  url(port = this.port): string {
    return `http://127.0.0.1:${port}/${this.token}`;
  }

  close() {
    void this.server.stop(true);
  }
}

/** OpenCode's tools that write files. */
const WRITES = /^(?:write|edit|multiedit|patch|apply_patch)$/;
/** What OpenCode calls running a command when it evaluates whether that is permitted. */
const SHELL_ACTION = /^(?:shell|bash)$/;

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
    const host = env.OLLAMA_HOST ? (/^https?:\/\//.test(env.OLLAMA_HOST) ? env.OLLAMA_HOST : `http://${env.OLLAMA_HOST}`) : 'http://127.0.0.1:11434';
    try {
      return contextIn(await (await fetch(`${host.replace(/\/$/, '')}/api/ps`, { signal: AbortSignal.timeout(3000) })).json(), model);
    } catch {
      return undefined;
    }
  };
}

/** What Ollama's `/api/ps` says of the context it gives `model` (OpenCode's id), where it has loaded it. */
function contextIn(ps: unknown, model: string): number | undefined {
  const name = model.slice('ollama/'.length);
  const m = (ps as { models?: { name?: string; model?: string; context_length?: number }[] } | null)?.models?.find((x) => x.name === name || x.model === name);
  return typeof m?.context_length === 'number' && m.context_length > 0 ? m.context_length : undefined;
}

/** How long what a host's Ollama said of a model's context stands: each request to the model asks, and a host is a command away. */
const HOST_CONTEXT_MS = 30_000;

/**
 * Asks the Ollama its environment there names for its loaded models, giving up after `seconds`: with curl
 * where there is one, else with wget, which GNU's would otherwise try up to 20 times (BusyBox's
 * tries once and knows no `-t`).
 */
const ollamaPsThere = (seconds: number) =>
  'h=${OLLAMA_HOST:-127.0.0.1:11434}; case "$h" in http://*|https://*) ;; *) h="http://$h" ;; esac; u="${h%/}/api/ps"; ' +
  `if command -v curl >/dev/null 2>&1; then curl -sf --max-time ${seconds} "$u" 2>/dev/null; ` +
  `else case "$(wget -V 2>&1)" in *GNU*) t=-t1 ;; *) t= ;; esac; wget -qO- -T ${seconds} $t "$u" 2>/dev/null; fi`;

/**
 * `ollamaContext` for the Ollama of a host, asked there (`ollamaPsThere`), kept a while per model,
 * an answer that did not come as well: an Ollama that takes connections but does not answer holds a
 * request to the model `seconds`, not each one. Requests at the same time share one asking.
 */
export function ollamaContextOn(host: SshHost, seconds = 3): LocalContext {
  const kept = new Map<string, { at: number; size: number | undefined }>();
  const asking = new Map<string, Promise<number | undefined>>();
  const ask = async (model: string) => {
    const r = await host.run(ollamaPsThere(seconds), { timeout: 15_000 });
    let size: number | undefined;
    try {
      size = r.code === 0 ? contextIn(JSON.parse(r.stdout), model) : undefined;
    } catch {}
    if (r.code !== LOST) kept.set(model, { at: Date.now(), size });
    return size;
  };
  return async (model) => {
    if (!model.startsWith('ollama/')) return undefined;
    const known = kept.get(model);
    if (known && Date.now() - known.at < HOST_CONTEXT_MS) return known.size;
    let p = asking.get(model);
    if (!p) asking.set(model, (p = ask(model).finally(() => asking.delete(model))));
    return p;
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
 * Runs agents through `opencode acp` on the OpenCode and logins of the machine they work on: this
 * one, with `dir` as Obeya's own OpenCode configuration directory, or a host's over SSH, with
 * Obeya's configuration directory there. `writable`: directories outside every workspace here
 * agents write to as well (the demo directory); on a host, demos go into its `~/demos`.
 * `localContext`: what a local server gives a model, which a session nearing it is told of (the
 * Ollama of the machine it runs on, unless given).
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

/** The directory each session lives in, as far as this process opened or moved it, by the machine it is on (a host's name, `''` for this one) and its id. */
const sessionDirs = new Map<string, string>();

/**
 * Moves a session to `cwd` where it lives elsewhere (a card's question resumes it in a fresh clone):
 * OpenCode resumes a session of the same project in the directory it lives in, whatever directory it
 * is resumed in, so its commands would run in a workspace another card may have by now. The move
 * takes effect as the session next runs.
 */
async function moveSession(serve: Serve, real: (paths: string[]) => Promise<string[]>, key: string, id: string, cwd: string) {
  const same = async (a: string, b: string) => {
    const [x, y] = await real([a, b]);
    return x === y;
  };
  const known = sessionDirs.get(`${key}\0${id}`);
  if (known && (await same(known, cwd))) return;
  await withServer(serve, async (get) => {
    const session = await get<{ location?: { directory?: string } }>(`/api/session/${encodeURIComponent(id)}`);
    const there = session.location?.directory;
    if (!there || !(await same(there, cwd))) await get(`/api/session/${encodeURIComponent(id)}/move`, { directory: cwd });
  });
  sessionDirs.set(`${key}\0${id}`, cwd);
}

/**
 * How OpenCode's agents run (`opencodeRuntime`). `withoutSandbox`: whether the owner lets agents that
 * may write run on a machine without a sandbox (this one, null, or a host by name), asked at each
 * start; without it, they do not start there. `pluginWaitMs`, how long a session waits for Obeya's
 * plugin, `closeMs`, how long OpenCode has to close a session before it is ended, and the sandboxes,
 * this machine's (`sandbox`) and a host's (`hostSandbox`), are for tests.
 */
interface RuntimeOptions {
  dir: string;
  writable?: () => string[];
  withoutSandbox?: (host: string | null) => boolean;
  localContext?: LocalContext;
  pluginWaitMs?: number;
  closeMs?: number;
  sandbox?: Sandbox;
  hostSandbox?: (host: SshHost) => Sandbox;
}

/** Where OpenCode keeps what is its own on this machine: its sessions and logins, its state, its cache. */
function ownDirs(env: Env): string[] {
  const home = env.HOME || homedir();
  return [env.XDG_DATA_HOME || join(home, '.local/share'), env.XDG_STATE_HOME || join(home, '.local/state'), env.XDG_CACHE_HOME || join(home, '.cache')].map((d) => join(d, 'opencode'));
}

/** The git directory a worktree commits into, outside the worktree itself; nothing for a clone. */
async function gitCommonDir(cwd: string): Promise<string | undefined> {
  const r = await spawnOutput(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, timeout: 10_000 }).catch(() => null);
  const out = r?.code === 0 ? r.stdout.trim() : '';
  return out && !resolve(out).startsWith(resolve(cwd)) ? resolve(out) : undefined;
}

/**
 * Why an agent that may write does not start on a machine without a sandbox (this one: null) until
 * the owner lets it run there without one; worded as `opencodeSandboxMissing` reads it.
 */
const noSandbox = (host: string | null) =>
  `OpenCode has no sandbox on ${host ?? 'this machine'}. (Its agents' commands could write anywhere there, so agents on OpenCode start there only once you allow them to run without a sandbox, here or in Agents and models.)`;

/** What a session on a host without OpenCode fails with. */
const notInstalledOn = (host: string) => `OpenCode is not installed on ${host}: no \`opencode\` on its PATH`;

/** What a session on a host needs to know of the machine and its workspace before it starts, asked in one command. */
interface HostSurvey {
  /** OpenCode's version there; none where it is not installed. */
  version?: string;
  /** The temporary directory there, and the home. */
  tmp: string;
  home: string;
  /** The git directory a worktree commits into, outside it. */
  common?: string;
  /** Where OpenCode keeps what is its own there (`ownDirs`). */
  own: string[];
}

/** Asks the host in one command what `HostSurvey` holds, for a session in `cwd` there. */
async function survey(host: SshHost, cwd: string): Promise<HostSurvey> {
  const script = [
    // where demos go there, which the agent writes to as it does to its workspace
    'mkdir -p "$HOME/demos"',
    section('version'),
    'opencode --version 2>/dev/null',
    section('tmp'),
    // what programs on a Mac use where the environment names none, as over SSH
    'printf \'%s\\n\' "${TMPDIR:-$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || echo /tmp)}"',
    section('home'),
    'printf \'%s\\n\' "$HOME"',
    section('own'),
    'for d in "${XDG_DATA_HOME:-$HOME/.local/share}" "${XDG_STATE_HOME:-$HOME/.local/state}" "${XDG_CACHE_HOME:-$HOME/.cache}"; do printf \'%s/opencode\\n\' "$d"; done',
    section('common'),
    'git rev-parse --path-format=absolute --git-common-dir 2>/dev/null',
    'true',
  ].join('\n');
  const r = await host.run(script, { cwd, timeout: 60_000 });
  if (r.code === LOST) throw new HostError(`${host.name} does not answer`);
  if (r.code !== 0) throw new Error(`${host.name}: ${failureText(r)}`);
  const sections = sectionsOf(r.stdout);
  const line = (name: string) => (sections.get(name) ?? []).map((l) => l.trim()).find(Boolean);
  const version = versionIn(line('version') ?? '');
  const common = line('common');
  return {
    ...(version ? { version } : {}),
    tmp: line('tmp') || '/tmp',
    home: line('home') ?? '',
    own: (sections.get('own') ?? []).filter(Boolean),
    ...(common && common !== cwd && !common.startsWith(`${cwd}/`) ? { common } : {}),
  };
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

/** The agent (OpenCode's mode) a talker's session runs as. */
const TALKER_AGENT = 'obeya-talker';

/**
 * OpenCode's configuration for a talker (`AgentSpec.talker`): an agent of its own whose prompt is the
 * talker's system prompt alone, in place of OpenCode's, which takes no tool.
 */
export function talkerConfig(instructions: string): string {
  return JSON.stringify({
    default_agent: TALKER_AGENT,
    agent: { [TALKER_AGENT]: { mode: 'primary', prompt: `{file:${instructions}}`, tools: { '*': false }, permission: { '*': 'deny' } } },
  });
}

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
  private queue: Queued[] = [];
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
  /** The owner's word on a command, by its call's id, while it is asked for and after. */
  private words = new Map<string, Promise<PermissionAnswer | undefined>>();
  /** Where the agent may write besides its workspace. */
  private writable: string[] = [];
  private watching: Promise<void> = Promise.resolve();
  /** The host the session runs on, if not here; and whether its connection failed. */
  private there: ReturnType<typeof remote> = null;
  private lost = false;
  /** For a session on a host: the files a message names, copied there, in the order the messages came. */
  private carry?: (text: string, images: string[]) => Promise<{ text: string; images: string[] }>;
  private carrying: Promise<void>;
  /** Messages still being copied to the session's machine or steered in without an answer yet: a turn that ends meanwhile has more to come. */
  private underway = 0;
  /** Lets messages to a host be carried, once the host is ready (or the session failed). */
  private carryable: () => void = () => {};
  /** Where paths lead on the machine the session runs on (`realPath`, here or there). */
  private realPaths: (paths: string[]) => Promise<string[]> = (paths) => Promise.all(paths.map(realPath));
  /** What a local server gives a model, on the machine the session runs on. */
  private localContext: LocalContext;

  constructor(
    private spec: AgentSpec,
    private o: RuntimeOptions,
    firstMessage: string | undefined,
    images: string[] | undefined,
  ) {
    this.effort = spec.effort;
    this.carrying = new Promise((r) => (this.carryable = r));
    let unknownHost: unknown;
    try {
      this.there = remote(spec.cwd);
    } catch (e) {
      unknownHost = e;
    }
    this.localContext = o.localContext ?? (this.there ? ollamaContextOn(this.there.host) : ollamaContext());
    if (firstMessage !== undefined) this.send(firstMessage, images);
    this.done = (unknownHost ? Promise.reject(unknownHost) : this.run())
      .catch((e) => {
        if (this.closed) return;
        if (this.there && (this.lost || e instanceof HostError)) this.emit(lostEvent(this.there.host.name));
        else this.emit({ type: 'error', message: withStderr(messageOf(e), this.acp?.stderr ?? '') });
        this.acp?.close();
      })
      .finally(() => {
        this.carryable();
        this.hooks?.close();
        this.tools?.close();
        const file = this.instructions;
        if (file && this.there) this.there.host.run(['rm', '-f', file]).catch(() => {});
        else if (file) void rm(file, { force: true });
      });
  }

  /** Cuts off the turn a talker is writing, which then ends (`idle`). */
  interrupt() {
    if (this.spec.talker && this.acp && this.id && this.turn && this.prompted) this.acp.notify('session/cancel', { sessionId: this.id });
  }

  send(text: string, images?: string[]) {
    if (this.closed) return;
    const message = { text, ...(images?.length ? { images } : {}) };
    if (!this.there) {
      this.queue.push({ ...message, at: ++this.arrived });
      this.pump();
      return;
    }
    // the files it names copied there first, keeping the order; its images go inline, read here
    this.underway++;
    this.carrying = this.carrying.then(async () => {
      try {
        const carried = this.carry ? (await this.carry(text, images ?? [])).text : text;
        if (this.closed) return;
        this.queue.push({ ...message, text: carried, at: ++this.arrived });
        this.pump();
      } finally {
        this.underway--;
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.quiet);
    this.queue = [];
    const acp = this.acp;
    if (acp && this.id) acp.request('session/close', { sessionId: this.id }).catch(() => {});
    // what the agent left running (a dev server) ends with the session
    setTimeout(() => acp?.close(), this.o.closeMs ?? 1500).unref?.();
  }

  private emit(e: AgentEvent) {
    this.spec.onEvent(e);
  }

  /** The machine the session runs on, for what it says: the host's name, else this machine. */
  private get machine(): string {
    return this.there?.host.name ?? 'this machine';
  }

  /**
   * What OpenCode is told with every start: Obeya's instructions, with every request (OpenCode's ACP
   * takes no system prompt of a client's, and a first message would go with the conversation's start
   * when it compacts), and Obeya's tools as tools of their own rather than through Code Mode (a script
   * that calls them), which small models get wrong, with no limit per call (a question to the owner).
   */
  private configContent(instructions: string, tools: string | undefined): string {
    if (this.spec.talker) return talkerConfig(instructions);
    return JSON.stringify({ instructions: [instructions], ...(tools ? { mcp: { obeya: { type: 'remote', url: tools, codemode: false, timeout: 3_600_000 } } } : {}) });
  }

  /**
   * OpenCode here, on Obeya's configuration directory here, its plugin posting to the session's
   * server on the loopback: the connection, the workspace, and how a session resumed moves there.
   */
  private async startHere(): Promise<{ acp: AcpConnection; cwd: string; move: (id: string) => Promise<void> } | undefined> {
    const spec = this.spec;
    const bin = opencodeExecutable({ ...process.env, ...spec.env });
    if (!bin) throw new Error(`${NOT_INSTALLED}: no \`opencode\` on the PATH`);
    // OpenCode 1 would read the owner's configuration beside Obeya's and not run Obeya's plugin
    const version = await opencodeVersion({ ...process.env, ...spec.env });
    if (version && !opencodeSupported(version)) throw new Error(tooOld(version));
    if (!spec.readOnly && !spec.talker && !(await (this.o.sandbox ?? osSandbox).available()) && !this.o.withoutSandbox?.(null)) throw new Error(noSandbox(null));
    await opencodeDir(this.o.dir).prepare(spec.plugins ?? []);
    const common = spec.readOnly ? undefined : await gitCommonDir(spec.cwd);
    const writable = [spec.cwd, ...(spec.dirs ?? []), tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp', '/private/tmp']), ...(common ? [common] : []), ...(this.o.writable?.() ?? [])].map((d) => resolve(d));
    // each also where it really is (on macOS the temporary directory lies under /private)
    this.writable = [...new Set([...writable, ...(await Promise.all(writable.map(realPath)))])];
    if (this.closed) return undefined;
    const hooks = (this.hooks = new Hooks((h) => this.hook(h)));
    // a file of this session's own, read by OpenCode with each request, gone with the session
    const instructions = (this.instructions = join(this.o.dir, 'instructions', `${randomBytes(9).toString('hex')}.md`));
    await mkdir(dirname(instructions), { recursive: true });
    await writeFile(instructions, spec.system);
    this.tools = spec.tools.length ? toolServer.open({ tools: spec.tools, after: () => stepWords(spec, (t, i) => this.send(t, i)) }) : undefined;
    const own = opencodeEnv(this.o.dir, { ...process.env, ...spec.env });
    const { env, start: started } = await this.box(own);
    const start = await started(startArgv(bin, ['acp']), spec.cwd);
    if (this.closed) return void start.ended();
    const acp = new AcpConnection({ bin: start.argv[0]!, args: start.argv.slice(1), cwd: spec.cwd, env: { ...env, OBEYA_OPENCODE_HOOK: hooks.url(), OPENCODE_CONFIG_CONTENT: this.configContent(instructions, this.tools?.url) } });
    void acp.exited.then(start.ended);
    const move = async (id: string) => {
      // what the server runs for the session meanwhile stays inside as well
      const serve = await started(serveArgv(bin), tmpdir());
      await this.moving((own) => moveSession(serveHere(serve.argv, { ...env, OBEYA_OPENCODE_HOOK: own.url() }), this.realPaths, '', id, spec.cwd)).finally(serve.ended);
    };
    return { acp, cwd: spec.cwd, move };
  }

  /**
   * How OpenCode starts here, in `env`: in this machine's sandbox, which lets it and all it starts
   * write where the agent may and where OpenCode keeps what is its own, with package managers' caches
   * in Obeya's directory; as it is on a machine without one, and for an agent that only reads, whom
   * the plugin refuses the rest.
   */
  private async box(env: Env): Promise<{ env: Env; start: (argv: string[], cwd: string) => Promise<{ argv: string[]; ended: () => void }> }> {
    const sandbox = this.o.sandbox ?? osSandbox;
    // a talker runs no command
    if (this.spec.readOnly || this.spec.talker || !(await sandbox.available())) return { env, start: async (argv) => ({ argv, ended: () => {} }) };
    const caches = join(this.o.dir, 'cache');
    const own = [...ownDirs(env), caches];
    // a place that is not there cannot be let through
    await Promise.all([...own, ...(this.o.writable?.() ?? [])].map((d) => mkdir(d, { recursive: true }).catch(() => {})));
    const write = [...new Set([...this.writable, ...own, ...(await Promise.all(own.map(realPath)))])];
    const inside = { ...env, ...cachesIn(caches) };
    await readyToSign(this.spec.cwd, inside);
    return { env: inside, start: (argv, cwd) => sandbox.start({ argv, write, cwd, env: inside }) };
  }

  /**
   * OpenCode on a host, started there over the connection (`SshHost.session`) once the host has what
   * the session needs (the plugins, Obeya's OpenCode configuration directory there), its plugin and
   * Obeya's tools reaching their servers here through ports forwarded from there. It runs on the
   * host's own OpenCode, with its logins and the providers of its own configuration: none travels.
   */
  private async startThere(there: NonNullable<ReturnType<typeof remote>>): Promise<{ acp: AcpConnection; cwd: string; move: (id: string) => Promise<void> } | undefined> {
    const spec = this.spec;
    const { host, path: cwd } = there;
    const files = sessionFiles(host.o.home, spec.plugins ?? []);
    // a host that cannot be made ready loses the connection rather than failing the session
    const dir = await host.prepare(files);
    if (this.closed) return undefined;
    this.carry = (text, images) => carryTo(host, dir, text, images, join(host.o.home, 'files'));
    this.carryable();
    const found = await survey(host, cwd);
    if (!found.version) throw new Error(notInstalledOn(host.name));
    if (!opencodeSupported(found.version)) throw new Error(tooOld(found.version));
    if (!spec.readOnly && !(await (this.o.hostSandbox ?? hostSandbox)(host).available()) && !this.o.withoutSandbox?.(host.name)) throw new Error(noSandbox(host.name));
    this.realPaths = (paths) => realPathsThere(host, paths);
    const config = await hostDir(host).prepare((spec.plugins ?? []).map((p) => `${dir}/${basename(p)}/skills`));
    const writable = [cwd, ...(spec.dirs ?? []), found.tmp, '/tmp', ...(spec.readOnly || !found.common ? [] : [found.common]), `${found.home}/demos`].map((d) => posix.resolve(d));
    this.writable = [...new Set([...writable, ...(await this.realPaths(writable)).filter(Boolean)])];
    if (this.closed) return undefined;
    // a file of this session's own there, read by OpenCode with each request, gone with the session
    const instructions = (this.instructions = `${config}/instructions/${randomBytes(9).toString('hex')}.md`);
    const w = await host.run(`umask 077 && mkdir -p ${sh(`${config}/instructions`)} && cat > ${sh(instructions)}`, { input: spec.system, timeout: 30_000 });
    if (w.code === LOST) throw new HostError(`${host.name} does not answer`);
    if (w.code !== 0) throw new Error(`${host.name}: ${failureText(w)}`);
    if (this.closed) return undefined;
    const hooks = (this.hooks = new Hooks((h) => this.hook(h)));
    this.tools = spec.tools.length ? toolServer.open({ tools: spec.tools, after: () => stepWords(spec, (t, i) => this.send(t, i)) }) : undefined;
    // a port of its own there for each, so two forwards of one session never clash (which would end it as a lost connection)
    const hookPort = portThere();
    const tools = this.tools ? new URL(this.tools.url) : undefined;
    const toolPort = portThere([`127.0.0.1:${hookPort}`]);
    if (tools) tools.port = String(toolPort);
    const { env: boxed, start: started } = await this.boxThere(host, cwd, config, found.own);
    const { argv: [command, ...args] } = await started(['opencode', 'acp']);
    if (this.closed) return undefined;
    const env = { ...boxed, ...hostEnv(config) };
    const start = host.session({
      cwd,
      files,
      login: false,
      called: 'opencode',
      forwards: [`127.0.0.1:${hookPort}:127.0.0.1:${hooks.port}`, ...(this.tools ? [`127.0.0.1:${toolPort}:127.0.0.1:${new URL(this.tools.url).port}`] : [])],
      onExit: (code) => (this.lost = code === LOST && !this.closed),
      onStderr: (text) => this.acp && (this.acp.stderr = stderrTail(this.acp.stderr, text)),
    });
    const proc = start({ command, args, cwd, env: { ...spec.env, ...env, OBEYA_OPENCODE_HOOK: hooks.url(hookPort), OPENCODE_CONFIG_CONTENT: this.configContent(instructions, tools?.href) }, signal: new AbortController().signal } as never);
    const acp = new AcpConnection({ process: proc as unknown as AcpProcess });
    // its server there, its hook reaching Obeya through a port of its own; what it runs for the session meanwhile stays inside as well
    const inside = async (port: number) => (await started(serveArgvThere(port))).argv;
    const move = (id: string) =>
      this.moving((own) => {
        const port = portThere();
        return moveSession(serveThere(host, { ...spec.env, ...env, OBEYA_OPENCODE_HOOK: own.url(port) }, [`127.0.0.1:${port}:127.0.0.1:${own.port}`], inside), this.realPaths, host.name, id, cwd);
      });
    return { acp, cwd, move };
  }

  /**
   * How OpenCode starts on a host, with what is set for it there beside the rest (`box` there): in
   * that machine's sandbox, package managers' caches in Obeya's configuration directory there
   * (`config`); `own`: where OpenCode keeps what is its own there.
   */
  private async boxThere(host: SshHost, cwd: string, config: string, own: string[]): Promise<{ env: Env; start: (argv: string[]) => Promise<{ argv: string[] }> }> {
    const sandbox = (this.o.hostSandbox ?? hostSandbox)(host);
    if (this.spec.readOnly || !(await sandbox.available())) return { env: {}, start: async (argv) => ({ argv }) };
    const caches = `${config}/cache`;
    const r = await host.run(`mkdir -p ${[...own, caches].map(sh).join(' ')} 2>/dev/null\n${READY_TO_SIGN}\ntrue`, { cwd, timeout: 30_000 });
    if (r.code === LOST) throw new HostError(`${host.name} does not answer`);
    // each where it really is, which is what the sandboxes go by
    const write = [...new Set((await this.realPaths([...this.writable, ...own, caches])).filter(Boolean))];
    const env = cachesIn(caches);
    return { env, start: (argv) => sandbox.start({ argv, write, cwd, env }) };
  }

  /**
   * Moves the session with OpenCode's server (`move`), its plugin there posting to a server of its own
   * that decides as the session's does (what the server may run for the session meanwhile), but whose
   * word that it loaded does not count for the session's own OpenCode.
   */
  private async moving(move: (hooks: Hooks) => Promise<void>): Promise<void> {
    const own = new Hooks((h) => (h.event === 'ready' ? Promise.resolve({}) : this.hook(h)));
    try {
      await move(own);
    } finally {
      own.close();
    }
  }

  private async run() {
    const spec = this.spec;
    const there = this.there;
    const started = there ? await this.startThere(there) : await this.startHere();
    if (!started) return;
    const acp = (this.acp = started.acp);
    if (this.closed) return acp.close();
    acp.onNotification = (method, params) => this.heard(method, params);
    acp.onRequest = (method, params) => this.asked(method, params);
    const init = (await acp.initialize()) as Initialized;
    this.steers = !!init._meta?.steering?.supported;
    const session = {
      cwd: started.cwd,
      mcpServers: [],
      ...(spec.dirs?.length ? { additionalDirectories: spec.dirs } : {}),
    };
    let opened: AcpSessionOpened;
    if (spec.resume) {
      this.id = spec.resume.slice(OPENCODE_SESSION.length);
      await started.move(this.id).catch((e) => {
        if (e instanceof HostError) throw e;
        throw new Error(`OpenCode could not move the session to this workspace, so it did not resume there (${messageOf(e)})`);
      });
      opened = await acp.request<AcpSessionOpened>('session/resume', { sessionId: this.id, ...session });
    } else {
      opened = await acp.request<AcpSessionOpened>('session/new', session);
      this.id = opened.sessionId;
    }
    if (!this.id) throw new Error('OpenCode opened no session');
    sessionDirs.set(`${there?.host.name ?? ''}\0${this.id}`, started.cwd);
    let options = opened.configOptions;
    const wanted = spec.model && spec.model !== OPENCODE_PRESET ? spec.model : undefined;
    if (wanted) {
      // a model OpenCode does not list fails the start rather than run on OpenCode's own choice
      const set = await acp.request<{ configOptions?: ConfigOptions }>('session/set_config_option', { sessionId: this.id, configId: 'model', value: wanted }).catch((e) => {
        throw new Error(`OpenCode does not offer the model ${wanted} on ${this.machine}, so the agent did not start (${messageOf(e)})`);
      });
      options = set.configOptions ?? options;
    }
    this.model = wanted ?? options?.find((o) => o.id === 'model')?.currentValue ?? 'default';
    // a talker thinks as little as the model lets it
    if (spec.talker) this.effort ??= 'low';
    // the model's variants decide which efforts it takes: the nearest one, none for a model without
    const takes = effortsOf(options);
    this.effort = this.effort && takes.length ? nearestEffort(this.effort, takes) : undefined;
    if (this.effort) await acp.request('session/set_config_option', { sessionId: this.id, configId: 'effort', value: this.effort });
    // the mode is the session's own, and a resumed one is back at the default: set at every start
    await acp.request('session/set_mode', { sessionId: this.id, modeId: spec.talker ? TALKER_AGENT : spec.readOnly ? 'plan' : 'build' }).catch(() => {});
    if (this.closed) return acp.close();
    if (!(await within(this.pluginLoaded, this.o.pluginWaitMs ?? PLUGIN_WAIT_MS))) throw new Error(PLUGIN_MISSING);
    if (this.closed) return acp.close();
    this.open = true;
    this.emit({ type: 'session', id: `${OPENCODE_SESSION}${this.id}`, model: this.model, ...(this.effort ? { effort: this.effort } : {}) });
    this.pump();
    const code = await acp.exited;
    this.ended = true;
    clearTimeout(this.quiet);
    if (!this.closed) {
      if (this.lost) this.emit(lostEvent(there!.host.name));
      else this.emit({ type: 'error', message: withStderr(`opencode acp exited${code === null ? '' : ` with code ${code}`}`, acp.stderr) });
    }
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
      this.underway++;
      this.sending = this.sending.then(() => this.steer(id, waiting));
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
   * Steers the turn under way with what waited. Until OpenCode's answer is read, it counts as under
   * way (a turn that ends meanwhile has more to come); what OpenCode does not take waits again, for
   * the next turn or a moment later.
   */
  private async steer(id: string | undefined, waiting: Queued[]) {
    let open = true;
    const answered = (taken: boolean) => {
      if (!open) return;
      open = false;
      this.underway--;
      if (taken || this.closed) return;
      this.queue.push(...waiting);
      this.queue.sort((a, b) => a.at - b.at);
    };
    try {
      const acp = this.acp;
      if (this.closed || !acp) return;
      const prompt = (await Promise.all(waiting.map((m) => promptOf(m.text, m.images)))).flat();
      if (this.closed) return;
      // as OpenCode answers: where the turn's answer came first, it ended before the message went in,
      // and OpenCode keeps it for the next turn; else what the agent does after, it does with it
      let late = false;
      const r = await acp
        .request<{ outcome?: string }>('_session/steering', { sessionId: id, prompt }, (answer) => {
          const injected = (answer as { outcome?: string } | undefined)?.outcome === 'injected';
          // marked as it is read, before the turn's own answer after it settles the turn
          if (injected && this.answered) late = true;
          else if (injected) this.steeredAt = this.activity;
          answered(injected);
        })
        .catch(() => ({ outcome: 'failed' }));
      answered(r.outcome === 'injected');
      if (this.closed) return;
      // no turn running there: what came goes as the next one, or once the turn under way here has
      // its prompt there (a moment after it was sent)
      if (r.outcome !== 'injected') {
        if (this.turn) setTimeout(() => this.turn && this.pump(), STEER_AGAIN_MS);
        else this.pump();
      } else if (late) this.steeredLate();
    } finally {
      answered(true);
    }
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
    this.emit({ type: 'idle', background: 0, ...(this.queue.length || this.underway ? { more: true } : {}) });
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
      this.emit({ type: 'idle', background: 0, ...(this.queue.length || this.underway ? { more: true } : {}) });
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
          if (this.spec.talker) this.emit({ type: 'delta', text: u.content.text });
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
    const has = await this.localContext(this.model).catch(() => undefined);
    if (!has || this.closed) return;
    if (used < (has * CONTEXT_FULL) / 2) this.toldFull = false;
    if (this.toldFull || used < has * CONTEXT_FULL) return;
    this.toldFull = true;
    this.emit({ type: 'context', used, size: has, model: this.model });
  }

  /**
   * Of `resources` (paths, as OpenCode names them, a directory's ending in `/*`), those outside the
   * places the agent may write to, as written or where they really lead on the machine it runs on: a
   * link inside the workspace to a directory elsewhere does not let a write through.
   */
  private async refused(resources: string[]): Promise<string[]> {
    const path = this.there ? posix : { resolve, sep };
    const cwd = this.there?.path ?? this.spec.cwd;
    const paths = resources.map((r) => path.resolve(cwd, r.replace(/[/\\]\*+$/, '')));
    const within = (q: string) => !!q && this.writable.some((d) => q === d || q.startsWith(d.endsWith(path.sep) ? d : `${d}${path.sep}`));
    const real = await this.realPaths(paths);
    return resources.filter((_, i) => !(within(paths[i]!) && within(real[i]!)));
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
   * is refused, as is a command that waits too long in the foreground and a file tool that writes
   * outside the places the agent may write to; a command the settings ask before waits for the
   * owner's word; anything else runs.
   */
  private async hook(h: HookCall): Promise<unknown> {
    if (this.closed) return h.event === 'permission' ? { effect: 'deny', message: 'The session has ended.' } : {};
    if (h.event === 'before' || h.event === 'after') {
      if (h.id && h.tool) this.calls.set(h.id, h.tool);
      if (h.id && h.input) this.inputs.set(h.id, h.input);
      const call = opencodeCall(h.id ?? '', h.tool ?? '', h.input ?? {});
      if (h.id && h.event === 'before') this.running.add(h.id);
      if (h.id && h.event === 'after') this.running.delete(h.id), this.words.delete(h.id);
      this.outside();
      if (h.event === 'before' && h.id && !this.seen.has(h.id)) {
        this.seen.add(h.id);
        this.flush();
        this.emit({ type: 'tool', name: call.name, input: call.input });
      }
      if (this.spec.watch) await this.watch((w) => (h.event === 'before' ? w.before(call) : w.after(call)));
      // what changed meanwhile steers the turn after the step, as for Codex: the owner's words as a
      // message of their own, Obeya's news after them; Obeya's own tools took both already
      if (h.event === 'after' && !OBEYA_TOOL.test(h.tool ?? '')) {
        const news = stepWords(this.spec, (t, i) => this.send(t, i));
        if (news) this.send(news);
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
    if (this.spec.readOnly && (WRITES.test(tool) || h.action === 'edit' || SHELL_ACTION.test(h.action ?? '') || (!!tool && !READS.test(tool)))) {
      this.emit({ type: 'denied', name: call.name, input: call.input, by: 'mode' });
      return { effect: 'deny', message: 'This agent only reads: it changes no file and runs no command.' };
    }
    if (call.name === 'Bash' && foregroundSleep(String(call.input.command ?? '')) > FOREGROUND_SLEEP_LIMIT) {
      this.emit({ type: 'denied', name: 'Bash', input: call.input, by: 'obeya' });
      return { effect: 'deny', message: WAIT_REFUSED };
    }
    if (call.name === 'Bash' || SHELL_ACTION.test(h.action ?? '')) {
      const word = await this.ownersWord(h.id ?? '', String(call.input.command ?? ''), SHELL_ACTION.test(h.action ?? '') ? resources : []);
      if (word && !word.allow) return { effect: 'deny', message: word.message };
    }
    const writes = WRITES.test(tool) || h.action === 'edit';
    const outside = writes && (h.action === 'external_directory' || h.action === 'edit') ? await this.refused(resources) : [];
    if (outside.length) {
      this.emit({ type: 'denied', name: call.name, input: call.input.file_path ? call.input : { file_path: outside[0]! }, by: 'workspace' });
      return { effect: 'deny', message: `Obeya refuses writing outside your workspace (${outside.join(', ')}). Write inside ${this.there?.path ?? this.spec.cwd} instead.` };
    }
    return { effect: 'allow' };
  }

  /** The owner's word on a command (`ownersWord`), asked for once per call however many permissions OpenCode evaluates for it. */
  private async ownersWord(id: string, command: string, parts: string[]): Promise<PermissionAnswer | undefined> {
    const given = id && this.words.get(id);
    if (given) return given;
    // what the owner wrote with a refusal goes to the session once, however often the call is refused
    const word = ownersWord(this.spec, command, this.done, parts).then((w) => (w && !w.allow && refusalSaid(w, (t) => this.send(t)), w));
    this.words.set(id, word);
    // where the settings ask nothing, another permission of the call may name more of it
    if (!(await word)) this.words.delete(id);
    return word;
  }

  private async asked(method: string, p: Record<string, unknown>): Promise<unknown> {
    if (method !== 'session/request_permission') throw new AcpError(`${method} is not handled`, -32601);
    // Obeya's plugin decides every permission, so OpenCode asks only where the plugin did not run:
    // nothing it would have refused may go ahead
    return pickPermission((p.options ?? []) as AcpPermissionOption[], 'reject_once');
  }
}
