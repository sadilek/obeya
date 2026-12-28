// Other machines that workers run on, reached over SSH (design: Hosts). A workspace on one is
// named `ssh://<host>/<path there>`: git, the stack commands of the repository's settings and the worker's Claude Code
// run there through `ssh`, and files cross at fixed points (the plugin before a session, the owner's
// screenshots with a message, a demo directory at a handover). Nothing secret is stored there:
// the Claude login and the repository's GitHub token travel on stdin at each start.

import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { PassThrough } from 'node:stream';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { resource } from './resources';
import { failureText, NOT_STARTED, OWN_GROUP, spawnOutput } from './spawn';
import { expandHome, readDemoSettings } from '../../plugin/skills/demo/lib/settings.ts';
import { messageOf } from '../core/text';
import { SHELL_PATIENCE_MS } from './path';

/** The last line a command said, on stdout or stderr. */
const lastLine = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean).at(-1);

/** Where a workspace on another machine says which machine it is on. */
const PREFIX = 'ssh://';

/** The workspace `path` on the host `name`, as Obeya names it. */
export const onHost = (name: string, path: string) => `${PREFIX}${name}${path.startsWith('/') ? '' : '/'}${path}`;

/** The host a workspace is on and its path there; null for a workspace on this machine. */
export function remote(path: string | null | undefined): { host: SshHost; path: string } | null {
  const name = hostName(path);
  if (name === null) return null;
  const host = hosts.get(name);
  if (!host) throw new HostError(`no host ${name} in the configuration`);
  return { host, path: path!.slice(PREFIX.length + name.length) || '/' };
}

/** The name of the host a workspace is on, null for this machine; also for a host no longer configured. */
export function hostName(path: string | null | undefined): string | null {
  if (!path?.startsWith(PREFIX)) return null;
  return path.slice(PREFIX.length).split('/')[0]!;
}

export class HostError extends Error {}

/** What a command there came to. */
type Output = { code: number; stdout: string; stderr: string };

/** A host's exit code for "the connection failed" (ssh's own), whatever the command there did. */
export const LOST = 255;

/** Directories that come first on the host's PATH: where the official installers put Claude Code and Bun. */
export const PATH_PREFIX = '$HOME/.local/bin:$HOME/.bun/bin';

/**
 * Says the host's home and the PATH a new terminal there has, a line each: the login shell there
 * (`SHELL`) started as a terminal starts it, as a login shell and interactive, so that the system's
 * directories (on a Mac `/etc/paths.d` through `path_helper`) and the owner's profile and rc files
 * count. Run with the PATH ssh gives, so a directory gone from the profile goes from what it says.
 * Without a terminal (`ssh -T`), into a file rather than a pipe, which a program its rc files leave
 * running would keep open (and the connection with it), and at most as long as here: a shell that
 * takes longer is killed with what it started, as a group of its own (`setsid` where there is one,
 * as on Linux, whose dash makes no group for `set -m` without a terminal; job control elsewhere).
 * What waits for that ends its `sleep` as it is ended itself: killed alone, it would leave the
 * `sleep` running there until the time is up. Says nothing where the shell fails or takes longer.
 */
const terminalPath = (patience: number) => [
  'f=$(mktemp) || exit 1',
  'if command -v setsid >/dev/null 2>&1; then own=setsid; else own=; set -m 2>/dev/null; fi',
  `$own "\${SHELL:-/bin/sh}" -l -i -c "printenv PATH > '$f'" </dev/null >/dev/null 2>&1 & p=$!`,
  `(trap 'kill $! 2>/dev/null; exit' TERM; sleep ${Math.ceil(patience / 1000)} & wait $!; kill -9 -$p 2>/dev/null || kill -9 $p) </dev/null >/dev/null 2>&1 & w=$!`,
  `wait $p && { printf '%s\\n' "$HOME"; cat "$f"; }`,
  'kill $w 2>/dev/null; rm -f "$f"; exit 0',
].join('\n');

/** Obeya's directory on a host, in its home: the plugin, the demo settings, the owner's screenshots, voices. */
export const HOST_DIR = '.obeya/remote';

/** A string as one word for a POSIX shell. */
export const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Marks the start of a section in what a command there says of several things. */
const SECTION = '@@obeya-section:';

/** A shell line that starts the section `name` of a command's output. */
export const section = (name: string) => `printf '%s\\n' ${sh(`${SECTION}${name}`)}`;

/** The lines of each section (`section`) of a command's output, by name. */
export function sectionsOf(out: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let at: string[] | undefined;
  for (const line of out.split('\n')) {
    if (line.startsWith(SECTION)) sections.set(line.slice(SECTION.length), (at = []));
    else at?.push(line);
  }
  return sections;
}

/** Environment for a command there, as one line of `export`s; values with line breaks are left out. */
function exports(env: Record<string, string | undefined>): string {
  return Object.entries(env)
    .filter((e): e is [string, string] => typeof e[1] === 'string' && !/[\r\n]/.test(e[1]) && /^[A-Za-z_]\w*$/.test(e[0]))
    .map(([k, v]) => `export ${k}=${sh(v)};`)
    .join(' ');
}

/**
 * The directory of the shared connections' sockets: this user's alone, as whoever reaches a socket
 * uses its connection (and gets what goes over it, the tokens on stdin). Short, under `/tmp`, as a
 * socket's path has a limit of about 100 bytes; null when another user holds it, and each command
 * then connects on its own.
 */
function socketDir(): string | null {
  const dir = `/tmp/obeya-ssh-${process.getuid?.() ?? 0}`;
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return null;
  }
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.()) return null;
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
  return dir;
}

export interface HostOptions {
  name: string;
  /** What `ssh` connects to: `user@machine`, or a name from `~/.ssh/config`. */
  ssh: string;
  /** Obeya's home on this machine: copies of the host's demo directories go there. */
  home: string;
  /** The Claude login the host's sessions run on (`claude setup-token`); without it they run on the host's own. */
  claudeToken?: () => string | undefined;
  /** The program that is `ssh`, else `OBEYA_SSH`, else `ssh` (tests and demos run the commands on this machine with a stand-in). */
  program?: string;
  /** How long the login shell there may take to say its PATH, as here unless a test says otherwise. */
  patience?: number;
  /** The directory of the shared connection's socket, this user's alone: `socketDir` unless a test says otherwise. */
  sockets?: string;
}

/** A machine reached over SSH. */
export class SshHost {
  private prepared?: Promise<string>;
  /** Tokens by the workspace root they are for (a repository's clones there): its GitHub login. */
  private tokens: { root: string; token: GithubLogin }[] = [];
  /** Whether the connection failed and the host has not answered since. */
  private down = false;
  /** Who hears that the host answers again after it did not. */
  private back: (() => void)[] = [];
  /** The PATH a new terminal there has, as last read: before the installers' directories, after them what ssh gives. */
  private terminal: string[] = [];
  /** Whether the host answered a reading of that PATH (whatever it said): until then a command there waits for one first. */
  private pathRead = false;
  /** The reading of that PATH under way, which a command or check that starts meanwhile waits for too: what failed where the host did not answer. */
  private reading?: Promise<Output | undefined>;

  constructor(readonly o: HostOptions) {}

  get name() {
    return this.o.name;
  }

  /**
   * `ssh`'s options: no prompts, a connection that fails fast and notices a drop, one connection
   * shared where the platform can (`own`: a connection of its own, also where the owner's ssh
   * config shares connections to that machine).
   */
  private options(own = false): string[] {
    const sockets = own || process.platform === 'win32' ? null : (this.o.sockets ?? socketDir());
    const shared = sockets
      ? ['-o', 'ControlMaster=auto', '-o', `ControlPath=${sockets}/%C`, '-o', 'ControlPersist=300']
      : own && process.platform !== 'win32'
        ? ['-o', 'ControlMaster=no', '-o', 'ControlPath=none']
        : [];
    return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', ...shared, '-T'];
  }

  /** The workspaces under `root` (a repository's clones) use this GitHub login for git and gh. */
  tokenFor(root: string, token: GithubLogin) {
    this.tokens.push({ root, token });
  }

  /** The GitHub login for a path there, by the root it is under. */
  private login(path: string): GithubLogin | undefined {
    return this.tokens.find((t) => path === t.root || path.startsWith(`${t.root}/`))?.token;
  }

  /** The GitHub login for a path there, as last read. */
  private token(path: string): string | undefined {
    return this.login(path)?.();
  }

  /** Settles once the GitHub login for a path there was read for the first time: a command waits for it rather than going without. */
  private loginRead(path: string | undefined): Promise<unknown> {
    return (path && this.login(path)?.ready?.()) || Promise.resolve();
  }

  /**
   * The argv of `ssh` running `command` (words, or a shell line) there in `cwd`: through `sh`, with
   * the installers' directories first on its PATH and the one a terminal there has after them (as
   * last read, see `readPath`; `path: false`: with the PATH ssh gives); with `env`, read as the first line of stdin, so that
   * no secret shows in a process list. `sh` replaces the login shell there rather than running
   * under it (dash, say, forks for it), so that a session's pid is the one ssh started and a signal
   * to it reaches the command.
   */
  argv(command: string[] | string, o: { cwd?: string; env?: boolean; path?: false; forward?: string[]; local?: string } = {}): string[] {
    const line = typeof command === 'string' ? command : `exec ${command.map(sh).join(' ')}`;
    const script = [
      o.env ? 'IFS= read -r obeya_env; eval "$obeya_env"; unset obeya_env;' : '',
      o.path === false ? '' : this.pathLine(),
      o.cwd ? `cd ${sh(o.cwd)} && { ${line}
}` : line,
    ]
      .filter(Boolean)
      .join(' ');
    // a command with forwards (either way) goes on a connection of its own, whose forwards end with it: a forward
    // asked of a shared connection stays with that connection after its command ended, to a server here that
    // closed, and keeps its port there taken;
    // a forward that cannot be made (its port taken there) ends the command as a lost connection would,
    // rather than leave it running without what reaches Obeya (a session's hooks would let every call run)
    const own = !!o.forward?.length || !!o.local;
    const forwards = [...(own ? ['-o', 'ExitOnForwardFailure=yes'] : []), ...(o.forward ?? []).flatMap((f) => ['-R', f]), ...(o.local ? ['-L', o.local] : [])];
    return [this.o.program ?? process.env.OBEYA_SSH ?? 'ssh', ...this.options(own), ...forwards, this.o.ssh, `exec sh -c ${sh(script)}`];
  }

  /** The shell line that sets the PATH of a command there: the installers' directories first, then the one a terminal there has (as last read), then what ssh gives. */
  pathLine(): string {
    return `PATH="${PATH_PREFIX}":${this.terminal.length ? `${sh(this.terminal.join(':'))}:` : ''}"$PATH"; export PATH;`;
  }

  /**
   * The address of the repository at `path` there for a git on this machine that fetches from it
   * (`upload-pack`) or pushes to it (`receive-pack`): git's `ext::` transport, which runs the
   * command given, here the `ssh` every command there goes through, its options, shared connection
   * and PATH included. A fetch may name any commit there, not only a branch's.
   */
  gitUrl(path: string, service: 'upload-pack' | 'receive-pack'): string {
    const argv = this.argv(['git', ...(service === 'upload-pack' ? ['-c', 'uploadpack.allowAnySHA1InWant=true'] : []), service, path]);
    return `ext::${argv.map((a) => a.replace(/%/g, '%%').replace(/ /g, '% ')).join(' ')}`;
  }

  /**
   * The argv of `ssh` running the shell line `line` there with a terminal (`-t`), for a terminal here
   * in which the owner answers what it asks (a login's code): `ssh` may ask for a password there too.
   */
  interactive(line: string): string[] {
    return [this.o.program ?? process.env.OBEYA_SSH ?? 'ssh', '-t', this.o.ssh, line];
  }

  /** The environment line for a command in `cwd`: the GitHub login of the repository it is in. */
  private envLine(cwd: string | undefined, extra: Record<string, string | undefined> = {}): string {
    const token = cwd ? this.token(cwd) : undefined;
    return `${exports({ ...(token ? { GH_TOKEN: token } : {}), ...extra })}\n`;
  }

  /** Whether the host's connection failed and it has not answered since. */
  get unreachable(): boolean {
    return this.down;
  }

  /** `f` runs each time the host answers again after its connection failed; returns what stops that. */
  onBack(f: () => void): () => void {
    this.back.push(f);
    return () => (this.back = this.back.filter((g) => g !== f));
  }

  /** What a command's exit code says about the connection: `LOST` that it failed, anything else that the host answered. */
  private heard(code: number) {
    if (code === LOST) {
      this.down = true;
      return;
    }
    if (!this.down) return;
    this.down = false;
    for (const f of this.back) f();
  }

  /**
   * Reads the PATH a new terminal there has (`terminalPath`), for the commands and sessions there
   * from now on: first before the host's first command, again at each look at its harnesses (what
   * was installed there since is found). Only the PATH, not the shell's environment: a token an rc
   * file exports would change the logins there. A reading under way is shared; where the shell says
   * nothing, the PATH read before stands. Comes to what ssh said where the host did not answer.
   */
  readPath(): Promise<Output | undefined> {
    this.reading ??= (async () => {
      const patience = this.o.patience ?? SHELL_PATIENCE_MS;
      const r = await spawnOutput(this.argv(terminalPath(patience), { path: false }), { timeout: 3 * patience });
      if (r.code === NOT_STARTED) return { code: LOST, stdout: '', stderr: r.stderr };
      const code = r.signal ? LOST : r.code;
      this.heard(code);
      if (code === LOST) return { code, stdout: '', stderr: r.stderr };
      const first = !this.pathRead;
      this.pathRead = true;
      const [home = '', path = ''] = r.stdout.split('\n');
      // `/etc/paths.d` may name a directory under `~`, which no shell expands there
      const dirs = path
        .split(':')
        .filter(Boolean)
        .map((d) => (d === '~' ? home : d.startsWith('~/') ? `${home}/${d.slice(2)}` : d));
      if (code === 0 && home && dirs.length) this.terminal = [...new Set(dirs)].filter((d) => d !== `${home}/.local/bin` && d !== `${home}/.bun/bin`);
      else if (first) console.error(`${this.name}: its login shell did not tell its PATH; programs a terminal there finds may be missing`);
      return undefined;
    })().finally(() => (this.reading = undefined));
    return this.reading;
  }

  /**
   * Before a command there: the first reading of the terminal's PATH, at once once there was one.
   * A host that does not answer it is asked again before the next command, the one that finds it
   * back included; what ssh said then stands for the command's own failure.
   */
  async pathKnown(): Promise<Output | undefined> {
    return this.pathRead ? undefined : this.readPath();
  }

  /**
   * Runs a program (or a shell line) there without blocking the server; `input` is its stdin, after
   * the environment line (`env` added to it), which has the repository's GitHub login unless `login` is false.
   */
  async run(command: string[] | string, o: { cwd?: string; timeout?: number; input?: string; env?: Record<string, string>; login?: false } = {}): Promise<Output> {
    const login = o.login === false ? undefined : o.cwd;
    const [, lost] = await Promise.all([this.loginRead(login), this.pathKnown()]);
    if (lost) return lost;
    const r = await spawnOutput(this.argv(command, { cwd: o.cwd, env: true }), {
      stdin: new Blob([this.envLine(login, o.env), o.input ?? '']),
      ...(o.timeout ? { timeout: o.timeout } : {}),
    });
    // ssh the system would not start here heard no answer, as a connection that failed; but nothing
    // was heard of the host either, which stays as up or down as it was
    if (r.code === NOT_STARTED) return { code: LOST, stdout: r.stdout, stderr: r.stderr };
    const code = r.signal ? LOST : r.code;
    this.heard(code);
    return { code, stdout: r.stdout, stderr: r.stderr };
  }

  /** Whether the host answers now. */
  async reachable(): Promise<boolean> {
    return (await this.run(['true'], { timeout: 20_000 })).code === 0;
  }

  /** The absolute path of a directory there (`~/…` as the host's home has it), created if missing. */
  async resolveDir(dir: string): Promise<string> {
    const at = dir === '~' ? '"$HOME"' : dir.startsWith('~/') ? `"$HOME"/${sh(dir.slice(2))}` : sh(dir);
    const r = await this.run(`mkdir -p ${at} && cd ${at} && pwd -P`);
    if (r.code !== 0) throw new HostError(`${this.name}: ${dir}: ${failureText(r)}`);
    return r.stdout.trim();
  }

  /** Copies the directory `from` here into `to` there, replacing what was there. */
  copyTo(from: string, to: string): Promise<void> {
    return this.send(['-C', from, '.'], to, true, `copying ${from} to ${this.name}:${to}`);
  }

  /** Sends what tar packs here (`pack`: its arguments) into the directory `to` there, emptied first when `fresh`; `what` names the copy where it fails. */
  private async send(pack: string[], to: string, fresh: boolean, what: string): Promise<void> {
    const tar = Bun.spawn(['tar', '-cf', '-', ...pack], { stdout: 'pipe', stderr: 'pipe' });
    const p = Bun.spawn(this.argv(`${fresh ? `rm -rf ${sh(to)} && ` : ''}mkdir -p ${sh(to)} && tar -xf - -C ${sh(to)}`), { stdin: tar.stdout, stdout: 'pipe', stderr: 'pipe' });
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited, tar.exited]);
    if (code !== 0) throw new HostError(`${what}: ${err.trim() || `exit code ${code}`}`);
  }

  /** Copies the directory `from` there into `to` here, replacing what was here. */
  async copyFrom(from: string, to: string): Promise<void> {
    // it replaces what is at `to`: only ever a copy of this host's
    if (!resolve(to).startsWith(resolve(this.copies()) + sep)) throw new HostError(`${to} is no place for a copy of ${this.name}'s files`);
    rmSync(to, { recursive: true, force: true });
    mkdirSync(to, { recursive: true });
    const p = Bun.spawn(this.argv(['tar', '-C', from, '-cf', '-', '.']), { stdout: 'pipe', stderr: 'pipe' });
    const tar = Bun.spawn(['tar', '-xf', '-', '-C', to], { stdin: p.stdout, stdout: 'ignore', stderr: 'pipe' });
    const [err, code, untar] = await Promise.all([new Response(p.stderr).text(), p.exited, tar.exited]);
    if (code !== 0 || untar !== 0) throw new HostError(`copying ${this.name}:${from}: ${err.trim() || `exit code ${code || untar}`}`);
  }

  /** Copies files from here into a directory there, keeping their names. */
  copyFiles(files: string[], to: string): Promise<void> {
    return this.send(
      files.flatMap((f) => ['-C', dirname(f), basename(f)]),
      to,
      false,
      `copying files to ${this.name}:${to}`,
    );
  }

  /**
   * Marks a clone there as trusted by Claude Code (its folder dialog, `hasTrustDialogAccepted` in
   * `~/.claude.json`), so that the repository's own settings (its permission rules, say) apply
   * there as in the clones the owner trusted here. Nobody is there to answer the dialog. A file it
   * cannot read is left alone.
   */
  async trust(dir: string): Promise<void> {
    const r = await this.run('cat "$HOME/.claude.json" 2>/dev/null || true');
    if (r.code !== 0) throw new HostError(`${this.name}: ${r.stderr.trim()}`);
    let config: { projects?: Record<string, Record<string, unknown>> };
    try {
      config = r.stdout.trim() ? JSON.parse(r.stdout) : {};
    } catch {
      return;
    }
    const projects = (config.projects ??= {});
    if (projects[dir]?.hasTrustDialogAccepted) return;
    projects[dir] = { ...projects[dir], hasTrustDialogAccepted: true };
    // written whole and moved into place, so a session reading it meanwhile sees the old or the new file
    const w = await this.run('cat > "$HOME/.claude.json.obeya" && mv "$HOME/.claude.json.obeya" "$HOME/.claude.json"', { input: JSON.stringify(config, null, 2) });
    if (w.code !== 0) throw new HostError(`${this.name}: ${w.stderr.trim()}`);
  }

  /**
   * Claude Code there: the version it is at, and the channel it updates from (`autoUpdatesChannel`
   * in its settings there: `latest`, the default, or `stable`); null where it is not installed.
   */
  async claude(): Promise<{ version: string; channel: 'latest' | 'stable' } | null> {
    await this.readPath();
    const r = await this.run('v=$(claude --version 2>/dev/null) || exit 3; printf \'%s\\n\' "$v"; cat "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json" 2>/dev/null; true', { timeout: 30_000 });
    if (r.code === 3) return null;
    if (r.code !== 0) throw new HostError(`${this.name}: ${failureText(r)}`);
    const [first = '', ...rest] = r.stdout.split('\n');
    const version = first.match(/^(\d+\.\d+\.\d+)/)?.[1];
    if (!version) return null;
    let channel: 'latest' | 'stable' = 'latest';
    try {
      if (JSON.parse(rest.join('\n'))?.autoUpdatesChannel === 'stable') channel = 'stable';
    } catch {}
    return { version, channel };
  }

  /** Brings Claude Code there up to date (`claude update`); fails with the last line it said where it exits with another code than 0. */
  async updateClaude(): Promise<void> {
    const r = await this.run(['claude', 'update'], { timeout: 10 * 60_000 });
    if (r.code === 0) return;
    const last = lastLine(r);
    throw new HostError(r.code === LOST ? `${this.name} does not answer` : `claude update exited with ${r.code}${last ? `: ${last}` : ''}`);
  }

  /** The version `program --version` says there, one installed since the last look included; null where it is not installed. */
  async versionOf(program: 'codex' | 'agy' | 'opencode'): Promise<string | null> {
    await this.readPath();
    const r = await this.run(`v=$(${program} --version 2>/dev/null) || exit 3; printf '%s\\n' "$v"`, { timeout: 30_000 });
    if (r.code === 3) return null;
    if (r.code !== 0) throw new HostError(`${this.name}: ${failureText(r)}`);
    return r.stdout.match(/(\d+\.\d+\.\d+\S*)/)?.[1] ?? null;
  }

  /** The version of Codex there; null where it is not installed. */
  async codex(): Promise<{ version: string } | null> {
    const version = await this.versionOf('codex');
    return version ? { version } : null;
  }

  /**
   * Brings Codex there up to date: `codex update`, or for a Codex older than that command, the
   * package manager it lives in (as `updateCodex` does here); fails with the last line it said
   * where it exits with another code than 0.
   */
  async updateCodex(): Promise<void> {
    const script = [
      'if codex update --help 2>/dev/null | grep -q "^Update Codex"; then exec codex update; fi',
      'p=$(command -v codex) || exit 3',
      'r=$(readlink -f "$p" 2>/dev/null || printf %s "$p")',
      'case "$r" in',
      '  */.bun/install/global/node_modules/@openai/codex/*) exec bun install -g @openai/codex@latest ;;',
      '  */node_modules/@openai/codex/*) exec npm install -g @openai/codex@latest ;;',
      '  */Caskroom/codex/*) exec brew upgrade --cask codex ;;',
      'esac',
      'echo "Codex at $p is too old to update itself; update it as it was installed" >&2; exit 4',
    ].join('\n');
    const r = await this.run(script, { timeout: 10 * 60_000 });
    if (r.code === 0) return;
    const last = lastLine(r);
    throw new HostError(r.code === LOST ? `${this.name} does not answer` : r.code === 4 && last ? last : `codex update exited with ${r.code}${last ? `: ${last}` : ''}`);
  }

  /**
   * A session's transcript there (Claude Code's, under the directory it ran in; a Codex thread's,
   * under Codex's sessions or archived ones; a Gemini session's, in Obeya's Gemini directory there),
   * copied here for the work retrospective; null when there is none or the host does not answer.
   */
  async transcript(sessionId: string, cwd: string): Promise<string | null> {
    const thread = sessionId.startsWith('codex:') ? sessionId.slice('codex:'.length) : null;
    const gemini = sessionId.startsWith('gemini:') ? sessionId.slice('gemini:'.length) : null;
    if (thread ? !/^[\da-f-]{36}$/i.test(thread) : !/^[\w-]+$/.test(gemini ?? sessionId)) return null;
    const read = thread
      ? `f=$(find "\${CODEX_HOME:-$HOME/.codex}/sessions" "\${CODEX_HOME:-$HOME/.codex}/archived_sessions" -name ${sh(`rollout-*-${thread}.jsonl`)} 2>/dev/null | head -n 1); [ -n "$f" ] && cat "$f"`
      : gemini
        ? `cat "$HOME"/${sh(`${HOST_DIR}/gemini/antigravity-cli/brain/${gemini}/.system_generated/logs/transcript.jsonl`)}`
        : `cat "$HOME"/.claude/projects/${sh(cwd.replace(/[^a-zA-Z0-9]/g, '-'))}/${sh(`${sessionId}.jsonl`)}`;
    const r = await this.run(read);
    if (r.code !== 0 || !r.stdout) return null;
    const file = join(this.o.home, 'hosts', this.name, 'transcripts', `${thread ?? gemini ?? sessionId}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, r.stdout);
    return file;
  }

  /**
   * A host directory's copy here, where the server serves and shares it from: under Obeya's home, by
   * host and path. A path with `.` or `..` in it has none: the worker names it, and the copy replaces
   * whatever is at its place here.
   */
  localCopy(path: string): string {
    const parts = path.split('/').filter(Boolean);
    if (!parts.length || parts.some((p) => p === '.' || p === '..')) throw new HostError(`${path} is no directory path without . and ..`);
    return join(this.copies(), ...parts);
  }

  /** Where the copies of the host's directories are here. */
  private copies(): string {
    return join(this.o.home, 'hosts', this.name);
  }

  /**
   * Makes the host ready for sessions, once per run of Obeya (again after it failed): Obeya's
   * directory there with `files` in it. Returns that directory. A directory that did not change
   * since its last copy is not copied again.
   */
  prepare(files: HostFiles): Promise<string> {
    this.prepared ??= this.copyOnce(files).catch((e) => {
      this.prepared = undefined;
      throw e;
    });
    return this.prepared;
  }

  private async copyOnce(files: HostFiles): Promise<string> {
    const dir = await this.resolveDir(`~/${HOST_DIR}`);
    for (const [name, from] of Object.entries(files.dirs)) {
      if (!existsSync(from)) continue;
      const stamp = treeStamp(from);
      const there = await this.run(['cat', `${dir}/${name}.stamp`]);
      if (there.code === 0 && there.stdout.trim() === stamp) continue;
      await this.copyTo(from, `${dir}/${name}`);
      const w = await this.run(`printf %s ${sh(stamp)} > ${sh(`${dir}/${name}.stamp`)}`);
      if (w.code !== 0) throw new HostError(`${this.name}: ${w.stderr.trim()}`);
    }
    for (const [name, content] of Object.entries(files.files ?? {})) {
      const text = content();
      const w = await this.run(text === undefined ? `rm -f ${sh(`${dir}/${name}`)}` : `cat > ${sh(`${dir}/${name}`)}`, { input: text });
      if (w.code !== 0) throw new HostError(`copying ${name} to ${this.name}: ${w.stderr.trim()}`);
    }
    return dir;
  }

  /**
   * Forwards a free port here to `port` at `target` as the host reaches it (the address of an app
   * running there, for the owner's browser), on a connection of its own, until `close`. `prefer`
   * is the port tried first (the one a forward had before it went with a dropped connection).
   * The forward ends with Obeya too: its command there waits for stdin, which closes then.
   */
  forward(target: string, port: number, prefer?: number): Forward {
    let child: ReturnType<typeof Bun.spawn> | undefined;
    let closed = false;
    let alive = true;
    const listen = async (): Promise<number | null> => {
      const local = (prefer && (await freePort(prefer))) || (await freePort(0));
      if (closed || !local) return null;
      child = Bun.spawn(this.argv('cat >/dev/null', { local: `localhost:${local}:${target.includes(':') ? `[${target}]` : target}:${port}` }), {
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'pipe',
        detached: OWN_GROUP,
      });
      void child.exited.then(() => (alive = false));
      void new Response(child.stderr as ReadableStream).text().then((text) => text.trim() && console.error(`${this.name}: ${text.trim()}`));
      // the port takes connections once ssh logged in and listens; ssh gives up on its own (ConnectTimeout)
      while (alive && !closed) {
        if (await accepts(local)) return local;
        await Bun.sleep(50);
      }
      return null;
    };
    const ready = listen();
    let listening: number | null | undefined;
    void ready.then((local) => (listening = local));
    const forward: Forward = {
      ready,
      // Bun hears of ssh's exit a while after its port closed: the port tells at once
      live: async () => alive && !closed && (listening === undefined || (!!listening && (await accepts(listening)))),
      close: () => {
        closed = true;
        child?.kill();
      },
    };
    return forward;
  }

  /**
   * A worker's session there: the SDK's `spawnClaudeCodeProcess`, which starts Claude Code (or
   * Codex's app server) through `ssh` in `cwd` once the host has `files` (paths of those directories
   * among its arguments become their copies there), its environment (the SDK's and the session's,
   * Obeya's directory there as `OBEYA_HOME`, the Claude login unless `login` is false) read from
   * stdin first. Without `files`, a session that needs nothing of Obeya's there (one that only asks
   * Claude Code for its models) starts at once, in the home there without `cwd`. A host that cannot be made ready ends the process as a lost connection would. With
   * `OBEYA_URL` in the environment (Obeya's narration server, which answers nothing else), a port
   * there is forwarded to it, as `OBEYA_URL` there; `forwards` are more (`-R`), for the session's own hooks, and
   * `local` a port here forwarded to one there (`-L`, a server the session starts there). `called` is
   * the program's name there where the command is what starts it (a sandbox). `onExit`
   * hears the exit code of `ssh` (`LOST`: the connection failed or dropped), `onStderr` what the
   * command there and ssh say on stderr.
   */
  session(o: { cwd?: string; files?: HostFiles; login?: boolean; forwards?: string[]; local?: string; called?: string; onExit?: (code: number | null) => void; onStderr?: (text: string) => void }): (s: SpawnOptions) => SpawnedProcess {
    const ready = Promise.all([o.files && this.prepare(o.files), this.loginRead(o.cwd), this.pathKnown()]).then(([dir, , lost]) => {
      if (lost) throw new HostError(`${this.name}: ${failureText(lost)}`);
      return dir;
    });
    return (s) => {
      const p = deferred(ready, (dir) => {
        const token = o.login === false ? undefined : this.o.claudeToken?.();
        const local = Object.entries(o.files?.dirs ?? {});
        const args = s.args.map((a) => {
          const hit = local.find(([, from]) => a === from);
          return hit ? `${dir}/${hit[0]}` : a;
        });
        // only the narration's port: whoever is on that machine reaches the forward too
        const here = s.env.OBEYA_URL ? Number(new URL(s.env.OBEYA_URL).port) : 0;
        // a port of its own per session, as sessions there run side by side, and none the session's own
        // forwards take (a clash would end the session as a lost connection)
        const there = here ? portThere(o.forwards) : 0;
        // a session cut off by a dropped connection may still run there: the one that resumes it ends it first;
        // not itself, whose pid a host that restarted since (a container, say) may give out again
        const pid = dir && o.cwd ? sh(`${dir}/sessions/${o.cwd.replace(/[^\w.-]+/g, '-')}.pid`) : undefined;
        const previous = pid
          ? `mkdir -p ${sh(`${dir}/sessions`)}; old=$(cat ${pid} 2>/dev/null); [ -n "$old" ] && [ "$old" != $$ ] && ps -p "$old" -o command= 2>/dev/null | grep -q ${sh(o.called ?? basename(s.command))} && kill "$old"; echo $$ > ${pid};`
          : '';
        const forward = [...(here ? [`127.0.0.1:${there}:127.0.0.1:${here}`] : []), ...(o.forwards ?? [])];
        const argv = this.argv(`${previous} exec ${[s.command, ...args].map(sh).join(' ')}`, {
          ...(o.cwd ? { cwd: o.cwd } : {}),
          env: true,
          ...(forward.length ? { forward } : {}),
          ...(o.local ? { local: o.local } : {}),
        });
        // a start the system refuses throws here, which `deferred` ends as a lost connection
        const child = spawn(argv[0]!, argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: OWN_GROUP });
        // with Obeya reachable, a voice it holds loaded narrates from Obeya's machine (OBEYA_HOLDS_VOICE: no need to install it here)
        const { OBEYA_URL: _, ...own } = s.env;
        const env = { ...own, ...(dir ? { OBEYA_HOME: dir } : {}), ...(here ? { OBEYA_URL: `http://127.0.0.1:${there}`, OBEYA_HOLDS_VOICE: '1' } : {}), ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}) };
        child.stdin!.write(this.envLine(o.cwd, env));
        // ssh's own complaints (a forward refused, the connection dropped) are no session output
        child.stderr!.on('data', (d: Buffer) => {
          const text = d.toString().trim();
          if (text) console.error(`${this.name}: ${text}`);
          if (text) o.onStderr?.(`${text}\n`);
        });
        return child;
      });
      // the process's exit, not ssh's: a host that could not be made ready never started it
      p.on('exit', (code: number | null) => o.onExit?.(code));
      return p;
    };
  }
}

/** A port here forwarded to one a host reaches (`SshHost.forward`). */
export interface Forward {
  /** The port here once it takes connections; null when the forward failed or was closed first. */
  ready: Promise<number | null>;
  /** False once the forward ended (closed, failed, or gone with its connection) or its port no longer takes connections; true while it is being made. */
  live(): Promise<boolean>;
  close(): void;
}

/** `port` here if it is free on the loopback, else (or for 0) one the system picks; null if none. */
export function freePort(port: number): Promise<number | null> {
  return new Promise((done) => {
    const server = createServer();
    server.once('error', () => done(null));
    server.listen(port, '127.0.0.1', () => {
      const { port: got } = server.address() as AddressInfo;
      server.close(() => done(got));
    });
  });
}

/**
 * A port on a host for a server here (or there) to be reached at: one of its own, none of `taken`'s
 * (forwards given as `<bind>:<port>:…`). Below the ports a system gives out by itself (from 32768 on
 * Linux, 49152 on a Mac): one of those may be some program's by now, and a forward that cannot be
 * made ends the session as a lost connection. Nor one taken here: the host may share this machine's
 * loopback (a container on its network, a second account on it, the tests' stand-in).
 */
export function portThere(taken: string[] = []): number {
  const used = new Set(taken.map((f) => Number(f.split(':')[1])));
  let port = 0;
  while (!port || used.has(port) || takenHere(port)) port = 10_000 + Math.floor(Math.random() * 20_000);
  return port;
}

/** Whether something here listens on `port` on the loopback. */
function takenHere(port: number): boolean {
  try {
    Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } }).stop(true);
    return false;
  } catch {
    return true;
  }
}

/** Whether something here takes connections on `port`. */
export async function accepts(port: number): Promise<boolean> {
  try {
    const socket = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } });
    socket.end();
    return true;
  } catch {
    return false;
  }
}

/** What a host gets before a session, by the path it has in Obeya's directory there. */
export interface HostFiles {
  /** Directories here. */
  dirs: Record<string, string>;
  /** Files by their content; none removes one there. */
  files?: Record<string, () => string | undefined>;
}

/** A fingerprint of a directory's files (names, sizes, times): what changes when one does. */
function treeStamp(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const s = statSync(p);
        h.update(`${relative(dir, p)}\0${s.size}\0${s.mtimeMs}\n`);
      }
    }
  };
  walk(dir);
  return h.digest('hex').slice(0, 16);
}

/**
 * A process for the SDK that starts once `ready` settles: its stdin is held until then, and a
 * `ready` that fails ends it with the code of a lost connection.
 */
function deferred<T>(ready: Promise<T>, start: (value: T) => ChildProcess): SpawnedProcess {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const events = new EventEmitter();
  let child: ChildProcess | undefined;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let killed = false;
  const exit = (code: number | null, signal: NodeJS.Signals | null) => {
    exitCode = code;
    signalCode = signal;
    stdout.end();
    events.emit('exit', code, signal);
  };
  ready.then(
    (value) => {
      if (killed) return exit(null, 'SIGTERM');
      try {
        child = start(value);
      } catch (e) {
        console.error(messageOf(e));
        return exit(LOST, null);
      }
      stdin.pipe(child.stdin!);
      child.stdout!.pipe(stdout);
      child.on('exit', exit);
      child.on('error', (e) => events.emit('error', e));
    },
    (e: unknown) => {
      console.error(messageOf(e));
      exit(LOST, null);
    },
  );
  return {
    stdin,
    stdout,
    get killed() {
      return killed;
    },
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    kill(signal) {
      killed = true;
      return child ? child.kill(signal) : true;
    },
    on: (event: string, listener: (...a: any[]) => void) => void events.on(event, listener),
    once: (event: string, listener: (...a: any[]) => void) => void events.once(event, listener),
    off: (event: string, listener: (...a: any[]) => void) => void events.off(event, listener),
  } as SpawnedProcess;
}

/**
 * What a worker's session needs on a host: the plugins it loads, the `playwright-core` the demo
 * skill imports (found from the plugin's directory there, as in Obeya's checkout), and the owner's
 * demo settings, with the voice references as paths here: Obeya holds that voice and reads them.
 * The key file of a hosted voice stays here, and so does the demo directory, a path of this
 * machine: on the host, demos go into its default.
 */
export function sessionFiles(home: string, plugins: string[]): HostFiles {
  return {
    dirs: { ...Object.fromEntries(plugins.map((p) => [basename(p), p])), 'node_modules/playwright-core': resource('node_modules', 'playwright-core') },
    files: {
      'demo.json': () => {
        const file = join(home, 'demo.json');
        if (!existsSync(file)) return undefined;
        const { keyFile: _, directory: __, references, ...settings } = readDemoSettings(home);
        return JSON.stringify({ ...settings, ...(references ? { references: Object.fromEntries(Object.entries(references).map(([l, clip]) => [l, expandHome(clip)])) } : {}) }, null, 2);
      },
    },
  };
}

/** The hosts of the configuration, by name. */
const hosts = new Map<string, SshHost>();

/** The host of that name, once registered. */
export const hostNamed = (name: string): SshHost | undefined => hosts.get(name);

/** Makes a host known under its name; the configuration's hosts are registered at start. */
export function registerHost(o: HostOptions): SshHost {
  const known = hosts.get(o.name);
  if (known && known.o.ssh === o.ssh && known.o.program === o.program) return known;
  const host = new SshHost(o);
  hosts.set(o.name, host);
  return host;
}

/**
 * The token sessions log in to Claude with where not on this machine's account (a host's, and this
 * machine's when it runs on `CLAUDE_CODE_OAUTH_TOKEN`): `claude-token` in Obeya's home, or
 * `CLAUDE_CODE_OAUTH_TOKEN`.
 */
export function claudeToken(home: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const file = join(home, 'claude-token');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim() || undefined;
  return env.CLAUDE_CODE_OAUTH_TOKEN || undefined;
}

/**
 * Keeps a new token (from `claude setup-token`) as `claude-token`, for the owner's eyes alone; the
 * sessions that start from now on log in with it, this machine's too where it runs on a token.
 */
export function saveClaudeToken(home: string, token: string, env: Record<string, string | undefined> = process.env) {
  const file = join(home, 'claude-token');
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  if (env.CLAUDE_CODE_OAUTH_TOKEN) env.CLAUDE_CODE_OAUTH_TOKEN = token;
}

/**
 * git's credential helper for a host's clones: the GitHub login comes from `GH_TOKEN`, which Obeya
 * passes with each command and session, and is stored nowhere (the empty helper before it drops the
 * system's, macOS's keychain, which would keep it).
 */
export const TOKEN_HELPER = ['', '!f() { test "$1" = get && test -n "$GH_TOKEN" && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f'];

/** git's options that make a command there use `TOKEN_HELPER`. */
export const TOKEN_HELPER_ARGS = TOKEN_HELPER.flatMap((h) => ['-c', `credential.helper=${h}`]);

/**
 * A GitHub login for a host's workspaces (`SshHost.tokenFor`): as last read, and `ready`, which
 * settles once it is read for the first time.
 */
export interface GithubLogin {
  (): string | undefined;
  ready?: () => Promise<unknown>;
}
