// Agents on Codex: the machine's own Codex CLI and its login, driven through `codex app-server`
// (JSON-RPC over stdio, one process per session), behind the same interface as Claude Code's
// (`AgentRuntime`, runtime.ts). Obeya's tools reach the session as dynamic tools of the namespace
// `obeya`, which Codex keeps with the thread, so a resumed thread has them again. A message sent
// during a turn steers it; one that comes as the turn ends starts the next.
//
// Codex works in its own sandbox: the workspace, the git directory a worktree commits into, the
// agent's extra directories and the temporary directory are writable, the network is open, and what
// goes beyond that Codex's automatic reviewer allows or refuses, as Claude Code's auto mode does. A
// request the reviewer leaves to a person reaches the owner (`AgentSpec.askOwner`). Read-only agents
// run in Codex's read-only sandbox.
//
// Codex's hooks, given on its command line, tell Obeya of each command and patch before it runs
// (and after, in a folder without git): a long wait in the foreground is refused, and a folder's
// watch reads the folder before a change, as Claude Code's hooks have it. On another machine the
// session runs there over SSH, its hooks reaching Obeya through a forwarded port.

import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename } from 'node:path';
import { messageOf } from '../core/text';
import { within, withTimeout } from '../core/late';
import type { UsageLimit } from '../core/types';
import { type AgentEffort, type HarnessModel, AGENT_EFFORTS, modelFamily, familyName, newestOfFamilies } from '../core/agents';
import type { ToolCall } from './folder';
import { gitCommonDir } from './git';
import { HarnessSession, type Message } from './harness-session';
import { HookServer } from './hook-server';
import { LOST, portThere, sessionFiles, type SshHost } from './hosts';
import { RpcConnection, RpcError, type RpcProcess } from './json-rpc';
import { which } from './path';
import { CODEX_SESSION, endSignal, HOOK_WAIT_S, inputSchema, ownersWord, refusalSaid, stepWords, type AgentRuntime, type AgentSpec, cleanEnv, lostEvent, stderrTail, withStderr } from './runtime';
import { refuseLongWait, WAIT_REFUSED } from './shell';
import { codexCost, type CodexTokens } from './prices';
import { spawnOptions, spawnOutput, startArgv, startProcess } from './spawn';
import { type PlanLimits, severityOf, type UsageSource } from './usage';

type Env = Record<string, string | undefined>;

/** The Codex CLI the agents run on: the one `OBEYA_CODEX` names, else `codex` on the PATH; null where there is none. */
export function codexExecutable(env: Env = process.env): string | null {
  return env.OBEYA_CODEX || which('codex', env) || null;
}

/** What the CLI says on stdout and stderr; null where it could not start, took too long or did not end well. */
export async function runCodex(bin: string, args: string[], env: Env, ms = 15_000): Promise<string | null> {
  const argv = startArgv(bin, args);
  // killed at the deadline, and not waited for past it: what it started may hold its output open
  const r = await within(spawnOutput(argv, { env, timeout: ms, killSignal: 'SIGKILL', ...spawnOptions(argv) }).catch(() => null), ms);
  return r?.code === 0 ? `${r.stdout}${r.stderr}`.trim() : null;
}

/** The CLI's version (`codex-cli 0.159.2`), or null where it does not answer. */
export async function codexVersion(bin: string, env: Env): Promise<string | null> {
  return (await runCodex(bin, ['--version'], env))?.match(/(\d+\.\d+\.\d+\S*)/)?.[1] ?? null;
}

/** Whether the CLI is logged in, and how it says so ("Logged in using ChatGPT"). */
export async function codexLogin(bin: string, env: Env): Promise<{ loggedIn: boolean; how?: string }> {
  const out = await runCodex(bin, ['login', 'status'], env);
  if (out === null) return { loggedIn: false };
  const how = out.match(/logged in using (.+)/i)?.[1]?.trim();
  return { loggedIn: true, ...(how ? { how } : {}) };
}

/**
 * The model a Codex family runs on with a catalog (`model/list`): the newest of the family, else the
 * one the catalog marks as its default; none where the catalog has neither.
 */
export function resolveCodexModel<M extends { id: string; isDefault?: true }>(models: M[], family: string): M | undefined {
  const key = modelFamily(family);
  return newestOfFamilies(models).find((m) => modelFamily(m.id) === key) ?? models.find((m) => m.isDefault);
}

/** The effort a model takes nearest to the one chosen, the higher of two as near: the one chosen where it takes it, or says nothing. */
export function nearestEffort(effort: AgentEffort, takes: AgentEffort[] | undefined): AgentEffort {
  if (!takes?.length || takes.includes(effort)) return effort;
  const at = AGENT_EFFORTS.indexOf(effort);
  const distance = (e: AgentEffort) => Math.abs(AGENT_EFFORTS.indexOf(e) - at);
  return takes.reduce((best, e) => (distance(e) < distance(best) || (distance(e) === distance(best) && AGENT_EFFORTS.indexOf(e) > AGENT_EFFORTS.indexOf(best)) ? e : best));
}

/** What a request to an app server that has ended fails with. */
const ENDED = 'the Codex app server ended';

/** What a start fails with where Codex is not on this machine. */
const NOT_INSTALLED = 'Codex is not installed on this machine';

/** A `codex app-server` process and the connection to it (`RpcConnection`), started here or given (on another machine, say). */
export class AppServer extends RpcConnection {
  // Codex leaves the field that names JSON-RPC's version out
  protected override readonly envelope = {};

  constructor(o: { bin: string; cwd: string; env: Env; args?: string[] } | { process: RpcProcess }) {
    super('process' in o ? o : { ...o, args: ['app-server', ...(o.args ?? [])] }, ENDED);
  }

  /** Initializes the connection, with the experimental API that dynamic tools need. */
  async init(): Promise<void> {
    await this.request('initialize', { clientInfo: { name: 'obeya', title: 'Obeya', version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } });
    this.notify('initialized');
  }
}

/** A thread item as the app server reports it; only what Obeya reads of it. */
interface Item {
  type: string;
  id: string;
  text?: string;
  command?: string;
  changes?: { path: string; kind: string | { type?: string } }[];
  namespace?: string | null;
  server?: string;
  tool?: string;
  arguments?: unknown;
  query?: string;
  prompt?: string | null;
}

/** A shell's own wrapper around a command (`/bin/zsh -lc 'git status'`), which the log line leaves out: the shell, then its flag. */
const WRAPPER = { shell: /(?:^|\/)(?:ba|z|da)?sh$/, flag: /^-l?c$/ };

/** A command as the app server reports it, a line, without its shell's wrapper. */
export function bareCommand(command: string): string {
  const m = /^(\S+)\s+(\S+)\s+(['"])([^]*)\3$/.exec(command.trim());
  return m && WRAPPER.shell.test(m[1]!) && WRAPPER.flag.test(m[2]!) ? m[4]!.replace(/'\\''/g, "'") : command;
}

/** A command as a thread's rollout file records it, an argv, without its shell's wrapper. */
export function bareArgv(argv: string[]): string {
  return argv.length === 3 && WRAPPER.shell.test(argv[0]!) && WRAPPER.flag.test(argv[1]!) ? argv[2]! : argv.join(' ');
}

/** A file a step added (`Write`) or changed, moved or deleted (`Edit`), as Claude Code's tool call would be: one per file, `index` its place in the step. */
export const fileCall = (step: string, index: number, path: string, added: boolean): ToolCall => ({ id: `${step}:${index}`, name: added ? 'Write' : 'Edit', input: { file_path: path } });

/** A tool of an MCP server, or of a dynamic tool's namespace (Obeya's own where it names none), as Claude Code names it. */
export const mcpTool = (server: string | null | undefined, tool: string | undefined) => `mcp__${server || 'obeya'}__${tool}`;

/** The tool calls an item stands for, named as Claude Code's are, so the card's log and a folder's watch read them alike. */
export function itemCalls(item: Item): ToolCall[] {
  switch (item.type) {
    case 'commandExecution':
      return [{ id: item.id, name: 'Bash', input: { command: bareCommand(item.command ?? '') } }];
    case 'fileChange':
      return (item.changes ?? []).map((c, i) => fileCall(item.id, i, c.path, (typeof c.kind === 'string' ? c.kind : c.kind?.type) === 'add'));
    case 'dynamicToolCall':
      return [{ id: item.id, name: mcpTool(item.namespace, item.tool), input: (item.arguments ?? {}) as Record<string, unknown> }];
    case 'mcpToolCall':
      return [{ id: item.id, name: mcpTool(item.server, item.tool), input: (item.arguments ?? {}) as Record<string, unknown> }];
    case 'webSearch':
      return [{ id: item.id, name: 'WebSearch', input: { query: item.query ?? '' } }];
    case 'collabAgentToolCall':
      return [{ id: item.id, name: 'Agent', input: { description: item.prompt ?? '' } }];
    default:
      return [];
  }
}

/** A rate limit window as the app server reports it: share used, its length in minutes, when it starts anew (seconds). */
interface RateWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}
interface RateSnapshot {
  limitId: string | null;
  limitName: string | null;
  primary: RateWindow | null;
  secondary: RateWindow | null;
}

/** When the limit a turn ran into lifts (milliseconds): the earliest reset of a window used up, else of any. */
export function limitResets(snapshot: RateSnapshot | undefined): number | undefined {
  const windows = [snapshot?.primary, snapshot?.secondary].filter((w): w is RateWindow => !!w?.resetsAt);
  const full = windows.filter((w) => w.usedPercent >= 100);
  const at = (full.length ? full : windows).map((w) => w.resetsAt! * 1000);
  return at.length ? Math.min(...at) : undefined;
}

/** The text of a message and its images (files on this machine), as Codex takes a user's input. */
function input(text: string, images: string[] = []) {
  return [{ type: 'text', text, text_elements: [] }, ...images.map((path) => ({ type: 'localImage', path }))];
}

/** The files an `apply_patch` input touches, each as the tool call Claude Code's would be: a file added as `Write`, one changed, moved or deleted as `Edit`. */
export function patchCalls(id: string, patch: string): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const m of patch.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) {
    calls.push(fileCall(id, calls.length, (m[2] ?? m[3])!.trim(), m[1] === 'Add' || !!m[3]));
  }
  return calls;
}

/** What Codex's hooks pass about a tool call (`PreToolUse`, `PostToolUse`); only what Obeya reads of it. */
interface HookCall {
  hook_event_name?: string;
  tool_name?: string;
  tool_use_id?: string;
  tool_input?: { command?: unknown };
}

/** The tool calls a hook's call stands for, as a folder's watch reads them. */
function hookCalls(h: HookCall): ToolCall[] {
  const id = h.tool_use_id ?? '';
  const command = typeof h.tool_input?.command === 'string' ? h.tool_input.command : '';
  if (h.tool_name === 'Bash') return [{ id, name: 'Bash', input: { command } }];
  if (h.tool_name === 'apply_patch') return patchCalls(id, command);
  return [];
}

/**
 * The `-c` overrides that make Codex call its hooks at `url` (a `HookServer`, as the session's Codex
 * reaches it): before every command and patch, and after them where `after`. The hook is curl (past
 * any proxy the environment names), which sends what Codex gives it and prints the answer; a hook
 * that fails (no curl) lets the call run.
 */
function hookArgs(url: string, after: boolean, windows: boolean): string[] {
  const command = `${windows ? 'curl.exe' : 'curl'} -q -sf --noproxy 127.0.0.1 --data-binary @- ${url}`;
  const hook = (matcher: string) => `[{matcher=${JSON.stringify(matcher)},hooks=[{type="command",command=${JSON.stringify(command)},timeout=${HOOK_WAIT_S}}]}]`;
  const tools = after ? '^(Bash|apply_patch)$' : '^Bash$';
  return ['-c', `hooks.PreToolUse=${hook(tools)}`, ...(after ? ['-c', `hooks.PostToolUse=${hook(tools)}`] : [])];
}

/**
 * The trust Codex needs before it runs hooks given on its command line (it keeps none for them):
 * their hashes as `hooks/list` reports them, as the thread's `hooks.state`. Nothing where it lists
 * none (a Codex without hooks).
 */
async function hookTrust(server: AppServer, cwd: string): Promise<Record<string, unknown>> {
  try {
    const r = await server.request<{ data: { hooks: { key: string; source: string; currentHash: string }[] }[] }>('hooks/list', { cwds: [cwd] });
    const own = r.data.flatMap((d) => d.hooks).filter((h) => h.source === 'sessionFlags');
    return own.length ? { 'hooks.state': Object.fromEntries(own.map((h) => [h.key, { trusted_hash: h.currentHash }])) } : {};
  } catch {
    return {};
  }
}

/** What a session that ends without a turn's result says: the server's last words on stderr. */
function ended(code: number | null, stderr: string): string {
  return withStderr(`the Codex app server exited${code === null ? '' : ` with code ${code}`}`, stderr);
}

/** Whether a turn's error says Codex is not logged in. */
export function codexLoginFailed(info: unknown, message: string): boolean {
  return info === 'unauthorized' || /\bcodex login\b|\bnot logged in\b|\b401 Unauthorized\b/i.test(message);
}

/** A failure for Codex's missing login on `host` (null: this machine), as `codexLoginLost` reads it on the card. */
export const notLoggedIn = (host: string | null, message: string) => `Codex is not logged in on ${host ?? 'this machine'}. (${message})`;

/** An app server's answer to a request it does not know (`model/list` before Codex had it): it lists every method it does know. */
export const tooOld = (e: RpcError) => /unknown variant `model\/list`/.test(e.message);

/** How long a session waits for Codex's list of models before it gives up starting. */
const MODELS_WAIT_MS = 30_000;

/**
 * Settles once Codex has fetched its remote plugins' catalog (`plugin/list` answers then, about a
 * second after the start), at most after 15 s. The skills of those plugins join its list only then,
 * and a turn that starts before has the next one add the whole list again, the change from the one
 * the conversation last saw: some 2,500 tokens the cache does not hold, at each start or resume.
 */
async function pluginsListed(server: AppServer): Promise<void> {
  await within(server.request('plugin/list', {}).then(() => {}, () => {}), 15_000);
}
/** Runs agents through `codex app-server`, on the Codex login of the machine they work on: this one, or a host's over SSH. */
export const codexRuntime: AgentRuntime = {
  start: (spec, firstMessage, images) => new CodexSession(spec, firstMessage, images),
};

/**
 * Codex's configuration for a talker: none of its tools, connectors, plugins or MCP servers, whose
 * descriptions it would read with every message and which it would reach for (measured: an app
 * call added 10 s to an answer), nor the repository's instructions.
 */
const TALKER_CONFIG: Record<string, unknown> = {
  project_doc_max_bytes: 0,
  web_search: 'disabled',
  mcp_servers: {},
  ...Object.fromEntries(
    ['apps', 'browser_use', 'browser_use_external', 'computer_use', 'code_mode_host', 'goals', 'image_generation', 'multi_agent', 'plugins', 'shell_tool', 'sleep_tool', 'unified_exec', 'view_image', 'tool_suggest', 'hooks'].map((f) => [`features.${f}`, false]),
  ),
};

class CodexSession extends HarnessSession {
  readonly done: Promise<void>;
  // Codex takes an image as a file on its machine
  protected override readonly imagesInline = false;
  private thread: string | undefined;
  /** The turn under way, once known; `starting` while its start is asked for. */
  private turn: string | undefined;
  private starting = false;
  /** Turns that have ended, so that a late answer to a turn's start does not count it as under way. */
  private ended = new Set<string>();
  /** A steer asked for and not answered yet; and whether a turn's end waits for it. */
  private steering: Promise<void> | undefined;
  private finishing = false;
  /** Messages no turn has taken yet. */
  private queue: Message[] = [];
  private limits: RateSnapshot | undefined;
  /** The error a failed turn reports, as the server said it while it went (`error`, `willRetry: false`). */
  private failure: { message: string; info?: unknown } | undefined;
  /** The calls a hook told of before they ran, by Codex's item id: their items need no watch of their own. */
  private hooked = new Set<string>();
  /** The commands the owner allowed as the settings asked (`ownersWord`), until Codex asks about them too. */
  private allowed = new Set<string>();
  /** The effort the turns run with: the one chosen, or the nearest the model takes (`model`). */
  private effort: AgentEffort | undefined;
  /** The model the thread runs on, as Codex named it at its start, which its tokens are priced at. */
  private modelId = '';
  /** The thread's tokens so far as Codex last reported them, until the turn's end reports their cost. */
  private tokens: CodexTokens | undefined;

  constructor(spec: AgentSpec, firstMessage: string | undefined, images: string[] | undefined) {
    super(spec);
    this.effort = spec.effort;
    this.done = this.begin(firstMessage, images);
  }

  protected take(message: Message) {
    this.queue.push(message);
    this.pump();
  }

  close() {
    this.closed = true;
    this.queue = [];
    this.rpc?.close();
  }

  /**
   * The model the session starts or resumes on: the newest of the family it is to run on (the
   * preset's where it names none) in the catalog of the app server it talks to, which is the one of
   * the machine it runs on, else the catalog's default. Where the catalog cannot be had or has
   * neither, the session fails rather than leave the model to Codex's own configuration, which may
   * name one the login cannot use. An effort that model does not take becomes the nearest it does.
   */
  private async model(server: AppServer): Promise<string> {
    const family = modelFamily(this.spec.model ?? 'default');
    const where = this.there?.host.name ?? 'this machine';
    let catalog: HarnessModel[];
    try {
      catalog = await withTimeout(listModels(server), MODELS_WAIT_MS, `no answer in ${MODELS_WAIT_MS / 1000} seconds`);
    } catch (e) {
      if (e instanceof RpcError && codexLoginFailed(undefined, e.message)) throw new Error(notLoggedIn(this.there?.host.name ?? null, e.message));
      if (e instanceof RpcError && tooOld(e)) throw new Error(`Codex on ${where} is too old to list its models, so the agent did not start. Update Codex there.`);
      throw new Error(`Codex on ${where} did not list its models, so the agent did not start. (${messageOf(e)})`);
    }
    const model = resolveCodexModel(catalog, family);
    if (!model) throw new Error(`Codex on ${where} lists no model of the family ${familyName(family)} and no default, so the agent did not start.`);
    if (this.effort) this.effort = nearestEffort(this.effort, model.efforts);
    return model.id;
  }

  protected async run() {
    if (this.spec.talker) return this.talk();
    const spec = this.spec;
    const there = this.there;
    const cwd = there ? there.path : spec.cwd;
    const bin = there ? 'codex' : codexExecutable({ ...process.env, ...spec.env });
    if (!bin) throw new Error(`${NOT_INSTALLED}: no \`codex\` on the PATH`);
    const hooks = (this.hooks = new HookServer({ named: 'a Codex hook', on: (h: HookCall) => this.hook(h) }));
    const writable = [...(spec.dirs ?? []), ...(there ? [] : [tmpdir()])];
    const common = spec.readOnly ? undefined : await gitCommonDir(spec.cwd);
    if (common) writable.push(common);
    if (this.closed) return;
    let server: AppServer;
    let roots = spec.plugins ?? [];
    if (there) {
      const host = there.host;
      const files = sessionFiles(host.o.home, roots);
      // a host that cannot be made ready loses the connection rather than failing the session
      const dir = await host.prepare(files);
      if (this.closed) return;
      roots = roots.map((p) => `${dir}/${basename(p)}`);
      this.carryInto(host, dir);
      const port = portThere();
      const start = host.session({
        cwd,
        files,
        login: false,
        forwards: [`127.0.0.1:${port}:127.0.0.1:${hooks.port}`],
        onExit: (code) => (this.lost = code === LOST && !this.closed),
        onStderr: (text) => this.rpc && (this.rpc.stderr = stderrTail(this.rpc.stderr, text)),
      });
      server = new AppServer({ process: start({ command: bin, args: ['app-server', ...hookArgs(hooks.url(port), !!spec.watch, false)], cwd, env: { ...spec.env }, signal: new AbortController().signal }) });
    } else {
      server = new AppServer({ bin, cwd, env: { ...cleanEnv(), ...spec.env }, args: hookArgs(hooks.url(), !!spec.watch, process.platform === 'win32') });
    }
    this.rpc = server;
    server.onNotification = (method, params) => this.heard(method, params);
    server.onRequest = (method, params) => this.asked(method, params);
    const exited = server.exited;
    await server.init();
    const plugins = pluginsListed(server);
    if (roots.length) await server.request('skills/extraRoots/set', { extraRoots: roots.map((p) => `${p}/skills`) }).catch(() => {});
    const trust = await hookTrust(server, cwd);
    if (this.closed) return;
    const config: Record<string, unknown> = {
      // a repository that has a CLAUDE.md and no AGENTS.md is read as Claude Code reads it
      project_doc_fallback_filenames: ['CLAUDE.md'],
      // the environment as Claude Code's agents get it, keys and tokens included
      'shell_environment_policy.inherit': 'all',
      'shell_environment_policy.ignore_default_excludes': true,
      'sandbox_workspace_write.network_access': true,
      'sandbox_workspace_write.writable_roots': writable,
      // what the repository's instructions say comes with the system prompt where its own settings wait for the owner
      ...(spec.untrusted ? { project_doc_max_bytes: 0 } : {}),
      ...trust,
    };
    const model = await this.model(server);
    await plugins;
    if (this.closed) return;
    const settings = {
      cwd,
      model,
      approvalPolicy: spec.readOnly ? 'never' : 'on-request',
      ...(spec.readOnly ? {} : { approvalsReviewer: 'auto_review' }),
      sandbox: spec.readOnly ? 'read-only' : 'workspace-write',
      config,
      developerInstructions: spec.system,
    };
    let opened: { thread: { id: string }; model?: string };
    try {
      opened = spec.resume
        ? await server.request<{ thread: { id: string }; model?: string }>('thread/resume', { threadId: spec.resume.replace(CODEX_SESSION, ''), excludeTurns: true, ...settings })
        : await server.request<{ thread: { id: string }; model?: string }>('thread/start', {
            ...settings,
            dynamicTools: spec.tools.length
              ? [{ type: 'namespace', name: 'obeya', description: "Obeya's tools: how this agent talks to the owner and to Obeya.", tools: spec.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, inputSchema: inputSchema(t) })) }]
              : [],
          });
    } catch (e) {
      if (e instanceof RpcError && codexLoginFailed(undefined, e.message)) throw new Error(notLoggedIn(there?.host.name ?? null, e.message));
      throw e;
    }
    this.thread = opened.thread.id;
    this.modelId = opened.model ?? model;
    this.emit({ type: 'session', id: `${CODEX_SESSION}${this.thread}`, ...(opened.model ? { model: opened.model } : {}), ...(this.effort ? { effort: this.effort } : {}) });
    this.pump();
    const code = await exited;
    if (this.closed) return;
    if (this.lost) this.emit(lostEvent(there!.host.name));
    else if (there && code === 127) this.emit({ type: 'error', message: withStderr(`Codex is not installed on ${there.host.name}: no \`codex\` on its PATH`, server.stderr) });
    else this.emit({ type: 'error', message: ended(code, server.stderr) });
  }

  /**
   * The session of a talker (`AgentSpec.talker`): Codex's own instructions replaced by `system`, no
   * tools beyond a read-only sandbox it is never asked about, the least thinking the model takes,
   * nothing kept of the thread, and its text in pieces as it is written (`item/agentMessage/delta`).
   */
  private async talk() {
    const spec = this.spec;
    const bin = codexExecutable({ ...process.env, ...spec.env });
    if (!bin) throw new Error(`${NOT_INSTALLED}: no \`codex\` on the PATH`);
    const server = (this.rpc = new AppServer({ bin, cwd: spec.cwd, env: { ...cleanEnv(), ...spec.env } }));
    server.onNotification = (method, params) => this.heard(method, params);
    server.onRequest = async () => ({ decision: 'decline' });
    const exited = server.exited;
    await server.init();
    // the least thinking: low, or the nearest the model takes
    this.effort ??= 'low';
    const model = await this.model(server);
    if (this.closed) return;
    const opened = await server
      .request<{ thread: { id: string }; model?: string }>('thread/start', {
        cwd: spec.cwd,
        model,
        approvalPolicy: 'never',
        sandbox: 'read-only',
        config: TALKER_CONFIG,
        baseInstructions: spec.system,
        ephemeral: true,
      })
      .catch((e) => {
        if (e instanceof RpcError && codexLoginFailed(undefined, e.message)) throw new Error(notLoggedIn(null, e.message));
        throw e;
      });
    this.thread = opened.thread.id;
    this.modelId = opened.model ?? model;
    this.emit({ type: 'session', id: `${CODEX_SESSION}${this.thread}`, model: this.modelId, effort: this.effort });
    this.pump();
    const code = await exited;
    if (!this.closed) this.emit({ type: 'error', message: ended(code, server.stderr) });
  }

  /** Cuts off the turn a talker is writing, which then ends (`idle`). */
  interrupt() {
    if (!this.spec.talker || !this.rpc || !this.thread || !this.turn) return;
    this.rpc.request('turn/interrupt', { threadId: this.thread, turnId: this.turn }).catch(() => {});
  }

  /**
   * A hook's call (`HookServer`): a command that would wait too long in the foreground is refused
   * before it runs, one the settings ask before waits for the owner's word, and a folder's watch hears of a command or patch before it runs and after.
   */
  private async hook(h: HookCall): Promise<unknown> {
    const calls = hookCalls(h);
    if (!calls.length || this.closed) return {};
    if (h.hook_event_name === 'PreToolUse') {
      const command = h.tool_name === 'Bash' ? String(calls[0]!.input.command) : '';
      const refused = command ? refuseLongWait(command, WAIT_REFUSED) : undefined;
      if (refused) {
        this.emit({ type: 'denied', name: 'Bash', input: { command }, by: 'obeya' });
        return refused;
      }
      const word = command ? await ownersWord(this.spec, command, this.done) : undefined;
      if (word && !word.allow) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: refusalSaid(word, (t) => this.send(t)) } };
      if (word) this.allowed.add(command);
      if (!this.spec.watch) return {};
      this.hooked.add(h.tool_use_id ?? '');
      for (const call of calls) await this.watch((w) => w.before(call));
      return {};
    }
    if (h.hook_event_name === 'PostToolUse' && this.spec.watch) for (const call of calls) await this.watch((w) => w.after(call));
    return {};
  }

  /** Starts a turn with what waits, or steers the one under way with it. */
  private pump() {
    const server = this.rpc;
    // one steer at a time: what comes meanwhile follows it, in the order it came
    if (!server || !this.thread || this.closed || this.starting || this.finishing || this.steering || !this.queue.length) return;
    const waiting = this.queue.splice(0);
    const given = waiting.flatMap((m) => input(m.text, m.images));
    if (this.turn) {
      const turn = this.turn;
      const steer: Promise<void> = server.request('turn/steer', { threadId: this.thread, expectedTurnId: turn, input: given }).then(
        () => {},
        // the turn ended meanwhile, or takes no steering: the next one takes it, before what came since
        () => void (this.closed || this.queue.unshift(...waiting)),
      );
      this.steering = steer;
      void steer.then(() => {
        this.steering = undefined;
        if (!this.finishing) this.pump();
      });
      return;
    }
    this.starting = true;
    this.failure = undefined;
    server
      .request<{ turn: { id: string } }>('turn/start', { threadId: this.thread, input: given, ...(this.effort ? { effort: this.effort } : {}) })
      .then(
        (r) => {
          // a quick turn may have started and ended before its start's answer is read
          if (!this.ended.has(r.turn.id)) this.turn ??= r.turn.id;
        },
        (e) => {
          if (this.closed) return;
          this.emit({ type: 'error', message: messageOf(e) });
          this.emit({ type: 'idle', background: 0 });
        },
      )
      .finally(() => {
        this.starting = false;
        this.pump();
      });
  }

  private heard(method: string, p: Record<string, unknown>) {
    if (this.closed) return;
    if (p.threadId !== undefined && p.threadId !== this.thread) return;
    switch (method) {
      case 'turn/started':
        this.turn = (p.turn as { id: string }).id;
        return;
      case 'account/rateLimits/updated':
        this.limits = p.rateLimits as RateSnapshot;
        return;
      case 'thread/tokenUsage/updated':
        this.tokens = (p.tokenUsage as { total?: CodexTokens } | undefined)?.total ?? this.tokens;
        return;
      case 'error': {
        const e = p as { error: { message: string; codexErrorInfo?: unknown }; willRetry: boolean };
        if (!e.willRetry) this.failure = { message: e.error.message, info: e.error.codexErrorInfo };
        return;
      }
      case 'item/agentMessage/delta':
        if (this.spec.talker && typeof p.delta === 'string' && p.delta) this.emit({ type: 'delta', text: p.delta });
        return;
      case 'item/started': {
        const item = p.item as Item;
        // a call no hook told of (a Codex without hooks, a host without curl) is watched as late as Codex reports it
        const unhooked = this.spec.watch && (item.type === 'commandExecution' || item.type === 'fileChange') && !this.hooked.has(item.id);
        for (const call of itemCalls(item)) {
          this.emit({ type: 'tool', name: call.name, input: call.input });
          if (unhooked) void this.watch((w) => w.before(call));
        }
        return;
      }
      case 'item/completed': {
        const item = p.item as Item;
        if (item.type === 'agentMessage' && item.text?.trim()) this.emit({ type: 'text', text: item.text });
        if ((item.type === 'commandExecution' || item.type === 'fileChange') && this.spec.watch && !this.hooked.delete(item.id)) {
          for (const call of itemCalls(item)) void this.watch((w) => w.after(call));
        }
        // what changed meanwhile steers the turn after the step: the owner's words as a message of
        // their own, Obeya's news after them, since no step's result is left to carry it
        if (item.type === 'commandExecution' || item.type === 'fileChange' || item.type === 'mcpToolCall' || item.type === 'webSearch') {
          const news = stepWords(this.spec, (t, i) => this.send(t, i));
          if (news) this.send(news);
        }
        return;
      }
      case 'item/autoApprovalReview/completed': {
        const r = p as { review?: { status?: string; rationale?: string | null }; action?: { command?: string } };
        if (r.review?.status !== 'denied') return;
        const rationale = r.review.rationale?.trim();
        this.emit({ type: 'denied', name: 'Bash', input: r.action?.command ? { command: r.action.command } : {}, by: 'classifier', ...(rationale ? { reason: rationale } : {}) });
        return;
      }
      case 'turn/completed': {
        this.allowed.clear();
        const turn = p.turn as { id: string; status: string; error?: { message: string; codexErrorInfo?: unknown } | null };
        this.ended.add(turn.id);
        if (this.turn === turn.id) this.turn = undefined;
        const failed = turn.status === 'failed' ? (turn.error ? { message: turn.error.message, info: turn.error.codexErrorInfo } : (this.failure ?? { message: 'the turn failed' })) : undefined;
        this.failure = undefined;
        // a steer still under way either went into this turn or waits for the next: the end says which
        this.finishing = true;
        void (this.steering ?? Promise.resolve()).then(() => {
          this.finishing = false;
          if (this.closed) return;
          const usd = this.tokens ? codexCost(this.modelId, this.tokens) : 0;
          if (usd > 0) this.emit({ type: 'spend', session: `${CODEX_SESSION}${this.thread}`, usd });
          if (failed) {
            const limited = failed.info === 'usageLimitExceeded';
            const resetsAt = limited ? limitResets(this.limits) : undefined;
            const message = codexLoginFailed(failed.info, failed.message) ? notLoggedIn(this.there?.host.name ?? null, failed.message) : failed.message;
            this.emit({ type: 'error', message, ...(limited ? { limit: resetsAt ? { resetsAt } : {} } : {}) });
          }
          this.emit({ type: 'idle', background: 0, ...(this.queue.length || this.underway ? { more: true } : {}) });
          this.pump();
        });
        return;
      }
    }
  }

  private async asked(method: string, p: Record<string, unknown>): Promise<unknown> {
    const spec = this.spec;
    switch (method) {
      case 'item/tool/call': {
        const tool = spec.tools.find((t) => t.name === p.tool);
        if (!tool) return { contentItems: [{ type: 'inputText', text: `No tool ${String(p.tool)} here.` }], success: false };
        let text: string;
        let success = true;
        try {
          text = await tool.run((p.arguments ?? {}) as Record<string, unknown>);
        } catch (e) {
          text = messageOf(e);
          success = false;
        }
        // Obeya's news goes with the result, the owner's words steer the turn as a message of theirs
        const update = stepWords(spec, (t, i) => this.send(t, i));
        return { contentItems: [{ type: 'inputText', text: update ? `${text}\n\n${update}` : text }], success };
      }
      case 'item/commandExecution/requestApproval': {
        const command = typeof p.command === 'string' ? bareCommand(p.command) : '';
        return { decision: (await this.ask('Bash', command ? { command } : {}, p.reason)) ? 'accept' : 'decline' };
      }
      case 'item/fileChange/requestApproval':
        return { decision: (await this.ask('Edit', typeof p.grantRoot === 'string' ? { file_path: p.grantRoot } : {}, p.reason)) ? 'accept' : 'decline' };
      case 'item/permissions/requestApproval':
        return (await this.ask('Permissions', (p.permissions ?? {}) as Record<string, unknown>, p.reason)) ? { permissions: p.permissions ?? {}, scope: 'turn' } : { permissions: {}, scope: 'turn' };
      case 'item/tool/requestUserInput':
        // Codex's own question tool has nobody to answer it in Obeya; the agent's tools of Obeya do
        return { answers: {} };
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null, _meta: null };
      default:
        throw new RpcError(`${method} is not handled`);
    }
  }

  /** Asks the owner about a call that needs a person's permission, unless they allowed it just before it ran; without anyone to ask it is refused. */
  private async ask(name: string, input: Record<string, unknown>, reason: unknown): Promise<boolean> {
    if (name === 'Bash' && this.allowed.delete(String(input.command))) return true;
    const why = typeof reason === 'string' && reason.trim() ? reason.trim() : undefined;
    if (!this.spec.askOwner) {
      this.emit({ type: 'denied', name, input, by: 'mode', ...(why ? { reason: why } : {}) });
      return false;
    }
    const answer = await this.spec.askOwner({ name, input, ...(why ? { reason: why } : {}) }, endSignal(this.done));
    // a refusal Codex takes without a reason: what the owner wrote with it steers the turn
    if (!answer.allow) refusalSaid(answer, (t) => this.send(t));
    return answer.allow;
  }
}

/** A model as `model/list` gives it. */
interface ListedModel {
  id: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
}

/** The models Codex offers the login, in its order, without hidden ones; the efforts each takes among Obeya's. */
export function modelsOf(listed: ListedModel[]): HarnessModel[] {
  return listed
    .filter((m) => !m.hidden)
    .map((m) => {
      const efforts = (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort).filter((e): e is AgentEffort => AGENT_EFFORTS.some((x) => x === e));
      return { id: m.id, ...(m.displayName ? { name: m.displayName } : {}), ...(efforts.length ? { efforts } : {}), ...(m.isDefault ? { isDefault: true as const } : {}) };
    });
}

/** Asks a short-lived app server `ask` and closes it. */
async function once<T>(cwd: string, ask: (s: AppServer) => Promise<T>): Promise<T> {
  const bin = codexExecutable();
  if (!bin) throw new Error(NOT_INSTALLED);
  const server = new AppServer({ bin, cwd, env: cleanEnv() });
  const timer = setTimeout(() => server.close(), 30_000);
  try {
    await server.init();
    return await ask(server);
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

/** The models an app server offers its login, every page of them. */
async function listModels(server: AppServer): Promise<HarnessModel[]> {
  const models: ListedModel[] = [];
  let cursor: string | null | undefined;
  do {
    const r = await server.request<{ data: ListedModel[]; nextCursor?: string | null }>('model/list', cursor ? { cursor } : {});
    models.push(...r.data);
    cursor = r.nextCursor;
  } while (cursor);
  return modelsOf(models);
}

/** The models Codex offers the login on this machine. */
export const codexModels = (cwd: string): Promise<HarnessModel[]> => once(cwd, listModels);

/** The kind and group a window takes by its length: five hours is the session's, a week the week's. */
function windowKind(minutes: number | null): { kind: string; group: string } {
  return minutes !== null && minutes < 1440 ? { kind: 'session', group: 'session' } : { kind: 'weekly_all', group: 'weekly' };
}

/**
 * The limits of a `account/rateLimits/read` answer: the five-hour and the weekly window of each
 * metered bucket, a bucket other than Codex's own (a model's) named as its scope. Null where the
 * login has none (an API key).
 */
export function codexUsageOf(r: { rateLimits?: RateSnapshot | null; rateLimitsByLimitId?: Record<string, RateSnapshot | undefined> | null }, now = new Date()): PlanLimits | null {
  const buckets = Object.values(r.rateLimitsByLimitId ?? {}).filter((b): b is RateSnapshot => !!b);
  if (!buckets.length && r.rateLimits) buckets.push(r.rateLimits);
  const limits = buckets.flatMap((b): UsageLimit[] => {
    const scope = b.limitId && b.limitId !== 'codex' ? (b.limitName ?? b.limitId) : undefined;
    return [b.primary, b.secondary].flatMap((w) => {
      if (!w) return [];
      const { kind, group } = windowKind(w.windowDurationMins);
      return [{ kind: scope ? 'weekly_scoped' : kind, group, ...(scope ? { scope } : {}), percent: w.usedPercent, ...(w.resetsAt ? { resetsAt: new Date(w.resetsAt * 1000).toISOString() } : {}), ...(w.windowDurationMins ? { windowMinutes: w.windowDurationMins } : {}), severity: severityOf(w.usedPercent) }];
    });
  });
  return limits.length ? { limits, at: now.toISOString() } : null;
}

/** An idle app server in `cwd` asked for the login's rate limits; it sends no prompt, so it uses none of them. */
export function codexUsage(cwd: string): UsageSource {
  const bin = codexExecutable();
  let server: AppServer | undefined;
  let ready: Promise<AppServer> | undefined;
  const open = () => {
    if (!bin) return Promise.reject(new Error(NOT_INSTALLED));
    server = new AppServer({ bin, cwd, env: cleanEnv() });
    const s = server;
    return s.init().then(() => s);
  };
  return {
    fetch: async () => {
      const s = await (ready ??= open());
      return codexUsageOf(await s.request('account/rateLimits/read', null));
    },
    close: () => server?.close(),
  };
}

/** Where a login to Codex stands: waiting for the browser's return from the sign-in, done, or failed. */
export interface CodexLoginState {
  state: 'waiting' | 'done' | 'failed';
  error?: string;
}

/** How long a login waits for the owner to sign in before it gives up. */
const LOGIN_WAIT = 10 * 60_000;
/** The port Codex's sign-in returns to, on the loopback of the machine Codex runs on. */
const LOGIN_PORT = 1455;

/**
 * Logins to Codex started from a card whose session lost its login: an app server asked for
 * ChatGPT's sign-in (`account/login/start`), whose page the owner opens in the browser here; the
 * sign-in returns to a port on this machine, where Codex listens. For a host the app server runs
 * there, with that port forwarded to it, so its own login is renewed. One at a time, as the port is.
 */
export class CodexLogins {
  private logins = new Map<string, { state: CodexLoginState; server: AppServer }>();

  constructor(private env: Env = process.env) {}

  async start(host: SshHost | null): Promise<{ id: string; url: string }> {
    for (const [id, l] of this.logins) if (l.state.state === 'waiting') this.end(id, { state: 'failed', error: 'another login started' });
    let server: AppServer;
    if (host) {
      const argv = host.argv(['codex', 'app-server'], { local: `localhost:${LOGIN_PORT}:localhost:${LOGIN_PORT}` });
      server = new AppServer({ process: startProcess(argv[0]!, argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) });
    } else {
      const bin = codexExecutable(this.env);
      if (!bin) throw new Error(NOT_INSTALLED);
      server = new AppServer({ bin, cwd: tmpdir(), env: cleanEnv(this.env) });
    }
    const id = randomBytes(9).toString('base64url');
    const login = { state: { state: 'waiting' } as CodexLoginState, server };
    let loginId: string | undefined;
    server.onNotification = (method, p) => {
      if (method !== 'account/login/completed' || (loginId && p.loginId && p.loginId !== loginId)) return;
      this.end(id, p.success ? { state: 'done' } : { state: 'failed', error: typeof p.error === 'string' ? p.error : 'the sign-in failed' });
    };
    try {
      await server.init();
      const r = await server.request<{ type: string; authUrl?: string; loginId?: string }>('account/login/start', { type: 'chatgpt' });
      if (!r.authUrl) throw new Error('Codex gave no sign-in page');
      loginId = r.loginId;
      this.logins.set(id, login);
      void server.exited.then(() => login.state.state === 'waiting' && this.end(id, { state: 'failed', error: withStderr(ENDED, server.stderr) }));
      setTimeout(() => login.state.state === 'waiting' && this.end(id, { state: 'failed', error: 'nobody signed in' }), LOGIN_WAIT).unref?.();
      return { id, url: r.authUrl };
    } catch (e) {
      server.close();
      throw new Error(withStderr(messageOf(e), server.stderr));
    }
  }

  /** Where the login `id` stands; one Obeya does not know (from before a restart, say) has failed. */
  state(id: string): CodexLoginState {
    return this.logins.get(id)?.state ?? { state: 'failed', error: 'no such login' };
  }

  private end(id: string, state: CodexLoginState) {
    const l = this.logins.get(id);
    if (!l) return;
    l.state = state;
    l.server.close();
  }
}
