// What Obeya needs on this machine, as one list for the setup assistant: shown on the first start
// (no canvases.json in Obeya's home), in the app and the checkout alike, and later from the
// settings. Claude Code with a login and git are needed; gh with a login is for pull requests;
// voice and demos are the checks the settings sheet makes (voice-setup.ts, the demo skill's
// setup.ts). What installs without admin rights Obeya installs at a click (Claude Code and uv with
// their official installers, the speech recognition through the voice's installation, a demo's voice);
// system software comes with the command for this platform, which Obeya runs at a click where it
// needs no password (Homebrew, winget); a login opens a terminal. Then the first canvas: a
// repository's folder, or a clone of one.

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
// by its path: the package exports no package.json, which Bun imports all the same but TypeScript does not
import sdk from '../../node_modules/@anthropic-ai/claude-agent-sdk/package.json';
import { DOCUMENT } from '../core/files';
import type { FirstCanvas, MachineItem, MachineJob, MachineSection, MachineSectionId, MachineView, SetupFolder, GitSetupPreview } from '../core/types';
import { blocksSaving, CLONES } from '../core/config';
import { expandHome, readDemoSettings } from '../../plugin/skills/demo/lib/settings.ts';
import { checkSetup, type LinuxFamily, linuxFamily, output } from '../../plugin/skills/demo/lib/setup.ts';
import { installVoice } from '../../plugin/skills/demo/lib/voices.ts';
import { BadRequest } from './board';
import { isEmptyRepo } from './branches';
import type { CanvasRuntime } from './canvas';
import type { Config } from './config';
import { previewGitSetup, setUpGit, withoutCommit, withoutGit } from './git-setup';
import { HOST_DIR, LOST, onHost, remote, saveClaudeToken, sh, type SshHost } from './hosts';
import { parseRemote, repoInfo } from './repo';
import { COMPILED } from './resources';
import { claudeExecutable, machineClaude, runClaudeHere } from './claude';
import { codexExecutable, CodexLogins, type CodexLoginState, runCodex, spawnOptions, startArgv } from './codex';
import { findCodex, findGemini, findOpencode, type HarnessFound, type Harnesses } from './harnesses';
import { geminiExecutable } from './gemini';
import { extendPath, freshPath, which } from './path';
import { failureText } from './spawn';
import { ownerLanguage } from './settings';
import type { VoiceSetup } from './voice-setup';

type Env = Record<string, string | undefined>;

/** The Claude Code the Agent SDK brings, which Obeya was checked with. */
export const CHECKED_CLAUDE: string = sdk.claudeCodeVersion;

/** The official installers, which need no admin rights: in a shell, or in PowerShell on Windows. */
const INSTALLERS = {
  claude: { unix: 'curl -fsSL https://claude.ai/install.sh | bash', win: 'irm https://claude.ai/install.ps1 | iex', url: 'https://code.claude.com/docs/en/setup' },
  uv: { unix: 'curl -LsSf https://astral.sh/uv/install.sh | sh', win: 'irm https://astral.sh/uv/install.ps1 | iex', url: 'https://docs.astral.sh/uv/getting-started/installation/' },
};

/** Where Antigravity's installation is described, for Windows, where Obeya knows no installer command of it. */
const AGY_INSTALL = 'https://antigravity.google/docs/install';

/** How to install what the needed parts and pull requests need, on this platform. */
export function machineHint(id: 'claude' | 'codex' | 'gemini' | 'opencode' | 'uv' | 'git' | 'gh', platform: string, family: LinuxFamily, brew: boolean): NonNullable<MachineItem['install']> {
  const win = platform === 'win32';
  // the Antigravity CLI by its own installer, into ~/.local/bin
  if (id === 'gemini') return { commands: win ? [] : ['curl -fsSL https://antigravity.google/cli/install.sh | bash'], url: AGY_INSTALL };
  // OpenCode by npm's package, the same on every platform
  if (id === 'opencode') return { commands: ['npm install -g @opencode/cli'], url: 'https://opencode.ai/docs' };
  // Codex has no installer of its own: Homebrew's cask on a Mac, else npm's package
  if (id === 'codex') return { commands: [platform === 'darwin' && brew ? 'brew install --cask codex' : 'npm install -g @openai/codex'], url: 'https://developers.openai.com/codex/cli' };
  if (id === 'claude' || id === 'uv') {
    const i = INSTALLERS[id];
    return { commands: [win ? i.win : i.unix], url: i.url };
  }
  const packages = { git: { winget: 'Git.Git', pacman: 'git', url: 'https://git-scm.com/downloads' }, gh: { winget: 'GitHub.cli', pacman: 'github-cli', url: 'https://cli.github.com' } }[id];
  const command =
    platform === 'darwin'
      ? // git comes with the Command Line Tools, which install without Homebrew
        brew || id === 'gh'
        ? `brew install ${id}`
        : 'xcode-select --install'
      : win
        ? `winget install --id ${packages.winget} -e`
        : family === 'apt'
          ? `sudo apt install ${id}`
          : family === 'dnf'
            ? `sudo dnf install ${id}`
            : family === 'pacman'
              ? `sudo pacman -S ${packages.pacman}`
              : null;
  return { commands: command ? [command] : [], url: packages.url };
}

/** How Obeya runs an install command at a click; `null` where it needs a password, or a program that is not there. */
export function runnable(command: string, env: Env, platform: string = process.platform): string[] | null {
  if (/^curl -\S+ https:\/\/\S+ \| (ba)?sh$/.test(command)) return platform === 'win32' ? null : ['sh', '-c', command];
  if (command.startsWith('irm ')) return platform === 'win32' ? ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command] : null;
  const [program, ...args] = command.split(' ');
  const at = which(program!, env);
  if (!at) return null;
  if (program === 'brew') return [at, ...args];
  if (program === 'winget') return [at, ...args, '--accept-source-agreements', '--accept-package-agreements'];
  // npm's global packages go where the owner may write on a Mac and on Windows, not on Linux's system Node
  if (program === 'npm' && platform !== 'linux') return startArgv(at, args);
  // the Command Line Tools' own dialog
  if (command === 'xcode-select --install') return [at, ...args];
  return null;
}

/** The binary the SDK brings for this platform, where the checkout has it. */
function sdkClaude(platform: string, arch: string): string | null {
  const require = createRequire(import.meta.path);
  for (const name of [`${platform}-${arch}`, `${platform}-${arch}-musl`]) {
    try {
      const dir = resolve(require.resolve(`@anthropic-ai/claude-agent-sdk-${name}/package.json`), '..');
      const bin = join(dir, platform === 'win32' ? 'claude.exe' : 'claude');
      if (existsSync(bin)) return bin;
    } catch {}
  }
  return null;
}

/** Claude Code on this machine, as the agents run it, and its login. */
export interface ClaudeFound {
  /** The program that logs in; null where there is none. */
  bin: string | null;
  /** The agents run on the binary the Agent SDK brings (the checkout). */
  sdk: boolean;
  /** The login command runs as `claude` from the PATH. */
  own: boolean;
  version?: string;
  loggedIn: boolean;
  /** The account's e-mail, or how it logs in. */
  account?: string;
}

/**
 * Looks at Claude Code: the compiled one's agents run on the machine's own, the checkout's on the
 * SDK's binary unless the machine's own is newer (one updated on the command line, or by Obeya),
 * which the look then has them run on (`runClaudeHere`).
 */
export async function findClaude(env: Env, compiled: boolean, platform: string, arch: string): Promise<ClaudeFound> {
  const own = which('claude', env);
  const versionOf = async (bin: string) => (await output(bin, ['--version'], env))?.match(/^(\d+\.\d+\.\d+)/)?.[1];
  let bin: string | null;
  let version: string | undefined;
  let sdk = false;
  if (compiled || env.OBEYA_CLAUDE) {
    const agents = claudeExecutable(env, compiled, platform)!;
    version = await versionOf(agents);
    bin = version ? agents : null;
  } else {
    // on the PATH, which Obeya extends by the official installer's directory; npm's `claude.cmd` on Windows is no program to start
    const here = own && !/\.(cmd|bat|ps1)$/i.test(own) ? own : undefined;
    const found = here ? await versionOf(here) : undefined;
    sdk = !here || !found || Bun.semver.order(found, CHECKED_CLAUDE) <= 0;
    bin = sdk ? (own ?? sdkClaude(platform, arch)) : here!;
    version = sdk ? CHECKED_CLAUDE : found;
    runClaudeHere(sdk ? undefined : here);
  }
  const status = bin ? await output(bin, ['auth', 'status'], env) : null;
  let account: { loggedIn?: boolean; email?: string; authMethod?: string } = {};
  try {
    account = JSON.parse(status ?? '{}');
  } catch {}
  const who = account.email ?? account.authMethod;
  return { bin, sdk, own: !!bin && bin === own, ...(version ? { version } : {}), loggedIn: !!account.loggedIn, ...(who ? { account: who } : {}) };
}

/** Runs a program, its output's last line told as it goes (`log`); fails with that line where it exits with another code than 0. */
export function runLogged(argv: string[], env: Env, log: (line: string) => void): Promise<void> {
  return new Promise((done, fail) => {
    const p = spawn(argv[0]!, argv.slice(1), { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...spawnOptions(argv) });
    let last = '';
    const take = (d: Buffer) => {
      // progress comes with carriage returns; the line is what it shows last
      const lines = String(d).split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
      if (lines.length) log((last = lines.at(-1)!));
    };
    p.stdout.on('data', take);
    p.stderr.on('data', take);
    p.on('error', fail);
    p.on('close', (code) => (code === 0 ? done() : fail(new Error(`${shown(argv.slice(0, 3))} exited with ${code}${last ? `: ${last}` : ''}`))));
  });
}

/**
 * Brings the machine's own Claude Code up to date with `claude update`, which updates an installation
 * of a package manager through that manager; where there is none (the checkout on the SDK's binary),
 * the official installer installs the newest.
 */
export async function updateClaude(log: (line: string) => void = () => {}, env: Env = process.env, platform: string = process.platform): Promise<void> {
  const installed = machineClaude(env, platform);
  const onPath = which('claude', env);
  const there = await Bun.file(installed).exists();
  if (there || onPath) return runLogged(there ? [installed, 'update'] : startArgv(onPath!, ['update']), env, log);
  const argv = runnable(machineHint('claude', platform, null, false).commands[0]!, env, platform);
  if (!argv) throw new Error(`no installer of Claude Code runs on ${platform}`);
  await runLogged(argv, env, log);
  extendPath(env, platform);
}

/**
 * Brings the Codex the agents run on up to date with `codex update`, which updates it through
 * whatever installed it (npm, bun, pnpm, Homebrew, the standalone installer). A Codex older than that
 * command (whose `update --help` is the general help) is updated by the package manager it lives in:
 * npm's or bun's global packages, Homebrew's cask; any other it cannot update.
 */
export async function updateCodex(log: (line: string) => void = () => {}, env: Env = process.env): Promise<void> {
  const bin = codexExecutable(env);
  if (!bin) throw new Error('Codex is not installed on this machine');
  const help = await runCodex(bin, ['update', '--help'], env);
  if (help && /^Update Codex/m.test(help)) return runLogged(startArgv(bin, ['update']), env, log);
  const real = await realpath(bin).catch(() => bin);
  const argv = codexManager(real.replace(/\\/g, '/'));
  if (!argv) throw new Error(`Codex at ${bin} is too old to update itself; update it as it was installed`);
  const program = which(argv[0]!, env);
  if (!program) throw new Error(`${argv[0]} is not on the PATH`);
  await runLogged(startArgv(program, argv.slice(1)), env, log);
}

/** The command that updates a Codex older than `codex update` by the package manager it lives in (its real path); null where none does. */
export function codexManager(real: string): string[] | null {
  if (/\/\.bun\/install\/global\/node_modules\/@openai\/codex\//.test(real)) return ['bun', 'install', '-g', '@openai/codex@latest'];
  if (/\/node_modules\/@openai\/codex\//.test(real)) return ['npm', 'install', '-g', '@openai/codex@latest'];
  if (/\/Caskroom\/codex\//.test(real)) return ['brew', 'upgrade', '--cask', 'codex'];
  return null;
}

/** A command as a shell shows it, its program quoted when its path has spaces. */
/**
 * Gemini's login on a host: a script in Obeya's directory there (`HOST_DIR`, a path from the home,
 * where ssh starts), written before a terminal here runs it, so the command the terminal's shell
 * reads names a file alone, nothing a shell here or there would read differently. It sets the PATH
 * every command there gets (`SshHost.pathLine`), so agy is found as for a session.
 */
const GEMINI_LOGIN_THERE = `${HOST_DIR}/gemini-login`;

/** A command line as a terminal's shell reads it: each word quoted where it needs it (cmd's double quotes on Windows, a POSIX shell's single quotes elsewhere). */
function shown(argv: string[], platform: string = process.platform): string {
  if (platform === 'win32') return argv.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
  return argv.map((a) => (/^[\w@%+=:,./~-]+$/.test(a) ? a : sh(a))).join(' ');
}

/** Starts a program that goes on by itself, Obeya waiting for nothing of it; false where it does not start. */
function detached(cmd: string, args: string[], o: { env?: Env; windowsVerbatimArguments?: boolean } = {}): Promise<boolean> {
  return new Promise((done) => {
    const p = spawn(cmd, args, { detached: true, stdio: 'ignore', ...o });
    p.on('error', () => done(false));
    p.on('spawn', () => (p.unref(), done(true)));
  });
}

/**
 * Opens a file (or a directory) with the system's app for it, on the machine Obeya runs on, which
 * the owner sits at: Finder or Explorer for a directory. A file that is no document (`DOCUMENT`),
 * or any file with `show` ("Show in folder"), is shown in its folder, selected, where the
 * platform can (Linux opens the folder).
 */
export function openWithSystem(path: string, file = false, show = false): Promise<boolean> {
  const reveal = file && (show || !DOCUMENT.test(path));
  const [cmd, ...args] =
    process.platform === 'darwin'
      ? ['open', ...(reveal ? ['-R'] : []), path]
      : process.platform === 'win32'
        ? ['explorer.exe', ...(reveal ? [`/select,${path}`] : [path])]
        : ['xdg-open', reveal ? dirname(path) : path];
  return detached(cmd!, args);
}

/** Opens a terminal that runs `argv`; false where Obeya finds none to open (Linux without one it knows). */
export async function openTerminal(argv: string[], platform: string = process.platform, env: Env = process.env): Promise<boolean> {
  const line = shown(argv, platform);
  if (platform === 'darwin') {
    const script = line.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return (await output('osascript', ['-e', 'tell application "Terminal"', '-e', 'activate', '-e', `do script "${script}"`, '-e', 'end tell'], env)) !== null;
  }
  if (platform === 'win32') return detached('cmd.exe', ['/c', `start "Obeya" cmd /k "${line}"`], { env, windowsVerbatimArguments: true });
  // the window stays open once the login ends, so what it said can be read
  const keep = ['sh', '-c', `${line}; printf '\\n'; read -r _`];
  for (const [program, ...flag] of [['x-terminal-emulator', '-e'], ['gnome-terminal', '--'], ['konsole', '-e'], ['xfce4-terminal', '-x'], ['kitty'], ['alacritty', '-e'], ['xterm', '-e']] as const) {
    const at = which(program, env);
    if (at) return detached(at, [...flag, ...keep], { env });
  }
  return false;
}

/** The system's dialog for choosing a folder, where there is one: macOS, Windows, Linux with zenity or kdialog. */
function folderDialog(platform: string, env: Env, prompt: string): string[] | null {
  if (platform === 'darwin') return ['osascript', '-e', `POSIX path of (choose folder with prompt ${JSON.stringify(prompt)})`];
  if (platform === 'win32')
    return [
      'powershell',
      '-NoProfile',
      '-STA',
      '-Command',
      "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.ShowNewFolderButton = $false; if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath }",
    ];
  if (which('zenity', env)) return ['zenity', '--file-selection', '--directory', `--title=${prompt}`];
  if (which('kdialog', env)) return ['kdialog', '--getexistingdirectory', homedir(), '--title', prompt];
  return null;
}

/** A program's output, waiting as long as the owner takes (a dialog); null when it fails or is cancelled. */
function waited(argv: string[], env: Env): Promise<string | null> {
  return new Promise((done) => {
    const p = spawn(argv[0]!, argv.slice(1), { env, windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', () => done(null));
    p.on('close', (code) => done(code === 0 ? out : null));
  });
}

/** The folder a request names, as an absolute path. */
function folderOf(input: unknown): string {
  const { path } = (input ?? {}) as { path?: unknown };
  if (typeof path !== 'string' || !path.trim()) throw new BadRequest('invalid', 'a folder');
  return resolve(expandHome(path.trim()));
}

/** The marker of a canvas the assistant created: once it runs, it gets a first card that says what to try. */
export const WELCOME_FILE = 'welcome';

/**
 * Puts the first card on the canvas the assistant created, once, when it runs: in a repository that
 * is still empty (`isEmptyRepo`) one that asks what to build, else one that suggests a small change.
 */
export async function welcome(home: string, canvases: CanvasRuntime[]) {
  const file = join(home, WELCOME_FILE);
  if (!existsSync(file)) return;
  const id = readFileSync(file, 'utf8').trim();
  rmSync(file, { force: true });
  const c = canvases.find((x) => x.id === id);
  if (!c) return;
  const path = c.board.canvas.repos[0]?.path;
  const empty = !!path && (await isEmptyRepo(path).catch(() => false));
  const items = c.board.items();
  // right of the plan docs' projects the repository brings, at their top
  const at = items.length ? { x: Math.max(...items.map((i) => i.x)) + 560, y: Math.min(...items.map((i) => i.y)) } : { x: 0, y: 0 };
  const { title, body } = empty ? c.board.t.welcomeEmpty : c.board.t.welcome;
  c.board.create({ title, body, ...at });
}

/** The folder a clone gets: the repository's name, from a URL or `owner/name`. */
export function cloneName(spec: string): string {
  return parseRemote(spec).path.split(/[/\\]/).at(-1) ?? '';
}

export interface MachineOptions {
  home: string;
  config: Config;
  /** Obeya's own voice check, with its installation; none in tests. */
  voice?: VoiceSetup;
  env?: Env;
  platform?: string;
  arch?: string;
  /** Whether this is the compiled binary, which runs the machine's Claude Code rather than the SDK's. */
  compiled?: boolean;
  /** Told what each check finds of the harnesses. */
  harnesses?: Harnesses;
  /** Looks at Codex; tests give their own. */
  findCodex?: (env: Env) => Promise<HarnessFound | null>;
  /** Looks at Gemini; tests give their own. */
  findGemini?: (env: Env) => Promise<HarnessFound | null>;
  /** Looks at OpenCode; none: `findOpencode`. */
  findOpencode?: (env: Env) => Promise<HarnessFound | null>;
}

/** What the check found, with how Obeya acts on each piece. */
interface Found {
  sections: MachineSection[];
  /** The Claude Code that logs in, and gh's login. */
  logins: Partial<Record<MachineItem['id'], string[]>>;
}

export class MachineSetup {
  private job?: MachineJob;
  /** Settles once the job is done, whether it failed or not. */
  private jobDone: Promise<void> = Promise.resolve();
  private codexLogins?: CodexLogins;

  constructor(private o: MachineOptions) {}

  private get env() {
    return this.o.env ?? process.env;
  }
  private get platform() {
    return this.o.platform ?? process.platform;
  }

  async view(): Promise<MachineView> {
    // as it was before the check: a job that ends meanwhile is followed once more, onto what it installed
    const job = this.job && { ...this.job };
    const { sections } = await this.check();
    return {
      platform: this.platform,
      arch: this.o.arch ?? process.arch,
      sections,
      checkedClaude: CHECKED_CLAUDE,
      ...(job ? { job } : {}),
      cloneInto: homedir(),
    };
  }

  private async check(): Promise<Found> {
    const env = this.env;
    const platform = this.platform;
    // on Windows what was installed since the last check, by Obeya or by hand
    await freshPath(env, platform);
    const arch = this.o.arch ?? process.arch;
    const family = platform === 'linux' ? linuxFamily() : null;
    const brew = platform === 'darwin' && !!which('brew', env);
    const hint = (id: 'claude' | 'codex' | 'gemini' | 'opencode' | 'uv' | 'git' | 'gh') => machineHint(id, platform, family, brew);
    /** A missing piece, offered at a click where its first command runs without a password. */
    const missing = (item: Omit<MachineItem, 'state'>): MachineItem => {
      const command = item.install?.commands[0];
      return { ...item, state: 'missing', ...(item.act || (command && runnable(command, env, platform)) ? { act: item.act ?? 'install' } : {}) };
    };
    const logins: Found['logins'] = {};

    const agentsPart = async (): Promise<MachineItem[]> => {
      const [claude, codex, gemini, opencode] = await Promise.all([
        findClaude(env, this.o.compiled ?? COMPILED, platform, arch),
        (this.o.findCodex ?? findCodex)(env),
        (this.o.findGemini ?? findGemini)(env),
        (this.o.findOpencode ?? findOpencode)(env),
      ]);
      this.o.harnesses?.set({ claude: claude.version ? { version: claude.version, loggedIn: claude.loggedIn } : null, codex, gemini, opencode });
      const claudeItems: MachineItem[] = [];
      if (claude.sdk) claudeItems.push({ id: 'claude', state: 'ok', found: `${CHECKED_CLAUDE} (Agent SDK)` });
      else claudeItems.push(claude.version ? { id: 'claude', state: 'ok', found: claude.version } : missing({ id: 'claude', install: hint('claude') }));
      // A session may have failed to refresh while auth status still reports a login.
      if (claude.bin) logins.claudeLogin = [claude.bin, 'auth', 'login'];
      if (claude.loggedIn) claudeItems.push({ id: 'claudeLogin', state: 'ok', found: claude.account ?? '' });
      else if (claude.bin) claudeItems.push(missing({ id: 'claudeLogin', install: { commands: [shown([claude.own ? 'claude' : claude.bin, 'auth', 'login'])] }, act: 'login' }));
      else claudeItems.push({ id: 'claudeLogin', state: 'missing' });
      const codexBin = codexExecutable(env);
      const codexItems: MachineItem[] = [codex ? { id: 'codex', state: 'ok', found: codex.version! } : missing({ id: 'codex', install: hint('codex') })];
      // a terminal's shell starts npm's codex.cmd itself
      if (codex && codexBin) logins.codexLogin = [codexBin, 'login'];
      if (codex?.loggedIn) codexItems.push({ id: 'codexLogin', state: 'ok', ...(codex.how ? { found: codex.how } : {}) });
      else if (codex) codexItems.push(missing({ id: 'codexLogin', install: { commands: ['codex login'] }, act: 'login' }));
      else codexItems.push({ id: 'codexLogin', state: 'missing' });
      const geminiBin = await geminiExecutable(env);
      const geminiItems: MachineItem[] = [gemini ? { id: 'gemini', state: 'ok', found: gemini.version! } : missing({ id: 'gemini', install: hint('gemini') })];
      // agy signs in with a code pasted into the terminal, which works over SSH too
      if (gemini && geminiBin) logins.geminiLogin = [geminiBin, 'acp', '--login'];
      if (gemini?.loggedIn) geminiItems.push({ id: 'geminiLogin', state: 'ok', ...(gemini.how ? { found: gemini.how } : {}) });
      else if (gemini) geminiItems.push(missing({ id: 'geminiLogin', install: { commands: ['agy acp --login'] }, act: 'login' }));
      else geminiItems.push({ id: 'geminiLogin', state: 'missing' });
      // OpenCode needs no login of its own: each provider it reaches has its own, a local server none
      const opencodeItems: MachineItem[] = [opencode ? { id: 'opencode', state: 'ok', found: opencode.version! } : missing({ id: 'opencode', install: hint('opencode') })];
      // one harness with its login is enough: the others' pieces are then not needed, nor Codex's, Gemini's and OpenCode's while none is ready
      const ready = (items: MachineItem[]) => items.every((i) => i.state === 'ok');
      const either = (items: MachineItem[]) => items.map((i): MachineItem => (i.state === 'ok' ? i : { ...i, or: true }));
      const all = [claudeItems, codexItems, geminiItems, opencodeItems];
      const first = all.find(ready) ?? claudeItems;
      return all.flatMap((items) => (items === first ? items : either(items)));
    };

    const gitPart = async (): Promise<MachineItem[]> => {
      const git = (await output('git', ['--version'], env))?.match(/git version (\S+)/)?.[1];
      if (!git) return [missing({ id: 'git', install: hint('git') })];
      const [name, email] = (await Promise.all([output('git', ['config', '--global', 'user.name'], env), output('git', ['config', '--global', 'user.email'], env)])).map((x) => x?.trim());
      if (name && email) return [{ id: 'git', state: 'ok', found: git }, { id: 'gitUser', state: 'ok', found: `${name} <${email}>` }];
      const [n, e] = ownerLanguage(this.o.home) === 'de' ? ['Dein Name', 'du@example.com'] : ['Your Name', 'you@example.com'];
      const commands = [...(name ? [] : [`git config --global user.name "${n}"`]), ...(email ? [] : [`git config --global user.email "${e}"`])];
      return [
        { id: 'git', state: 'ok', found: git },
        { id: 'gitUser', state: 'missing', ...(name || email ? { found: (name || email)! } : {}), install: { commands }, act: 'identity' },
      ];
    };

    const prPart = async (): Promise<MachineItem[]> => {
      const gh = (await output('gh', ['--version'], env))?.match(/gh version (\S+)/)?.[1];
      if (!gh) return [missing({ id: 'gh', install: hint('gh') }), { id: 'ghLogin', state: 'missing' }];
      const auth = await output('gh', ['auth', 'status'], env);
      if (auth) return [{ id: 'gh', state: 'ok', found: gh }, { id: 'ghLogin', state: 'ok', found: auth.match(/account (\S+)/)?.[1] ?? '' }];
      logins.ghLogin = ['gh', 'auth', 'login'];
      return [{ id: 'gh', state: 'ok', found: gh }, missing({ id: 'ghLogin', install: { commands: ['gh auth login'] }, act: 'login' })];
    };

    const [claudeItems, gitItems, pr, voice, demo] = await Promise.all([
      agentsPart(),
      gitPart(),
      prPart(),
      this.o.voice ? this.o.voice.view() : null,
      checkSetup(readDemoSettings(this.o.home), { home: this.o.home, env }),
    ]);
    const needed = [...claudeItems, ...gitItems];
    // uv by its own installer, which needs no admin rights; the rest as the voice and demo checks say
    const ownUv = (i: MachineItem): MachineItem => (i.id === 'uv' && i.state === 'missing' ? missing({ id: 'uv', install: hint('uv') }) : i);
    const voiceItems = (voice?.items ?? []).map((i): MachineItem => {
      if (i.id === 'recognition' && i.state === 'later') return i.waits ? i : { ...i, act: 'install' };
      if (i.state === 'missing' && i.id !== 'recognition') return ownUv(missing(i));
      return i;
    });
    const demoItems = demo.items
      .map((i): MachineItem => (i.id === 'voice' && i.state === 'missing' ? { ...i, act: 'install' } : i.state === 'missing' ? ownUv(missing(i)) : i))
      // what the voice needs too shows once, unless demos need more of it (ffmpeg with libx264)
      .filter((i) => !voiceItems.some((v) => v.id === i.id && v.state === i.state));
    const mb = (items: MachineItem[]) => items.reduce((n, i) => n + (i.state === 'missing' || i.state === 'later' ? (i.mb ?? 0) : 0), 0);
    const sections: MachineSection[] = [
      { id: 'needed', items: needed, mb: 0 },
      { id: 'pr', items: pr, mb: 0 },
      ...(voice ? [{ id: 'voice' as const, items: voiceItems, mb: voice.fetch.mb }] : []),
      { id: 'demos', items: demoItems, mb: mb(demoItems) },
    ];
    return { sections, logins };
  }

  private async item(section: MachineSectionId, id: MachineItem['id']) {
    const found = await this.check();
    const item = found.sections.find((s) => s.id === section)?.items.find((i) => i.id === id);
    if (!item) throw new BadRequest('invalid', `no ${id} among ${section}`);
    return { item, found };
  }

  /** Installs one piece in the background; the view says how far it got. */
  async install(input: unknown): Promise<MachineView> {
    const { section, id } = (input ?? {}) as { section?: MachineSectionId; id?: MachineItem['id'] };
    this.idle();
    const { item } = await this.item(section!, id!);
    if (item.act !== 'install') throw new BadRequest('invalid', `Obeya does not install ${id}`);
    console.log(`Obeya: installing ${id} (${section})`);
    return this.startJob(
      { kind: 'install', section, id },
      async (log) => {
        if (section === 'voice' && id === 'recognition') {
          await this.o.voice!.install();
          await this.o.voice!.finished();
        } else if (section === 'demos' && id === 'voice') await installVoice(readDemoSettings(this.o.home), log, this.o.home);
        else await this.run(runnable(item.install!.commands[0]!, this.env, this.platform)!, log);
        // the official installers' directory, which the first of them creates, and Windows' PATH
        extendPath(this.env, this.platform);
        await freshPath(this.env, this.platform);
        console.log(`Obeya: ${id} installed`);
      },
      (e) => {
        console.error(`Obeya: installing ${id} failed: ${e.message}`);
        return e.message;
      },
    );
  }

  /** Refuses a job while one runs: one installation or clone at a time. */
  private idle() {
    if (this.job?.running) throw new BadRequest('setupBusy', 'an installation or a clone is running');
  }

  /**
   * Runs `work` in the background as the job the view follows, the last line of its output on the
   * job as it goes (`log`); `failed` says what went wrong, for the job's error.
   */
  private startJob(kind: Pick<MachineJob, 'kind' | 'section' | 'id'>, work: (log: (line: string) => void, job: MachineJob) => Promise<void>, failed: (e: Error) => string): Promise<MachineView> {
    this.idle();
    const job: MachineJob = (this.job = { ...kind, running: true, line: '' });
    this.jobDone = work((line) => (job.line = line.slice(0, 300)), job)
      .catch((e: Error) => void (job.error = failed(e)))
      .finally(() => (job.running = false));
    return this.view();
  }

  /** Settles once the job under way is done: for tests, which would otherwise ask `view` (a look at the whole machine) again and again. */
  async done(): Promise<void> {
    await this.jobDone;
  }

  /** Runs a program for a job, its output's last line shown as it goes. */
  private run(argv: string[], log: (line: string) => void): Promise<void> {
    return runLogged(argv, this.env, log);
  }

  /**
   * Opens a terminal that logs in; `opened: false` where Obeya finds none, and the command is to be
   * run by hand. `token`: Claude's login for the sessions that run on a token, `claude setup-token`,
   * whose token the owner then gives Obeya (`saveToken`). `host`: Gemini's login on that host, in a
   * terminal here that reaches it over SSH (`agy acp --login` there, its code pasted in the terminal).
   */
  async login(input: unknown): Promise<{ opened: boolean; command: string }> {
    const { section, id, token, host } = (input ?? {}) as { section?: MachineSectionId; id?: MachineItem['id']; token?: boolean; host?: unknown };
    if (host !== undefined && host !== null) {
      if (id !== 'geminiLogin' || token) throw new BadRequest('invalid', `${id} is not logged in on a host from here`);
      const there = this.host(host);
      // a first command there reads the PATH a terminal there has, which the script then sets
      const dir = await there.run(`mkdir -p ${sh(HOST_DIR)}`, { timeout: 30_000 });
      const w = dir.code === 0 ? await there.run(`cat > ${sh(GEMINI_LOGIN_THERE)} && chmod 700 ${sh(GEMINI_LOGIN_THERE)}`, { input: `#!/bin/sh\n${there.pathLine()}\nexec agy acp --login\n`, timeout: 30_000 }) : dir;
      if (w.code !== 0) throw new BadRequest('invalid', `${there.name}: ${w.code === LOST ? 'does not answer' : failureText(w)}`);
      const argv = there.interactive(GEMINI_LOGIN_THERE);
      return { opened: await openTerminal(argv, this.platform, this.env), command: shown(argv, this.platform) };
    }
    const { item, found } = await this.item(section!, id!);
    const login = found.logins[item.id];
    if (!login || (item.act !== 'login' && item.id !== 'claudeLogin' && item.id !== 'geminiLogin')) throw new BadRequest('invalid', `${id} needs no login`);
    if (token && item.id !== 'claudeLogin') throw new BadRequest('invalid', `${id} takes no token`);
    const argv = token ? [login[0]!, 'setup-token'] : login;
    return { opened: await openTerminal(argv, this.platform, this.env), command: shown(argv, this.platform) };
  }

  /**
   * Starts a login to Codex where a card's session lost it: on this machine, or on the host named
   * (`host`); the page of ChatGPT's sign-in for the owner's browser, and the id to follow it by.
   */
  async codexLogin(input: unknown): Promise<{ id: string; url: string }> {
    const { host } = (input ?? {}) as { host?: unknown };
    const there = host !== undefined && host !== null ? this.host(host) : null;
    return (this.codexLogins ??= new CodexLogins(this.env)).start(there);
  }

  /** The host of the configuration a request names. */
  private host(name: unknown): SshHost {
    if (typeof name !== 'string' || !/^[\w.-]+$/.test(name)) throw new BadRequest('invalid', 'not a host');
    try {
      return remote(onHost(name, '/'))!.host;
    } catch {
      throw new BadRequest('invalid', `no host ${name}`);
    }
  }

  /** Where a login to Codex stands (`codexLogin`). */
  codexLoginState(id: string): CodexLoginState {
    return (this.codexLogins ??= new CodexLogins(this.env)).state(id);
  }

  /** The token the owner got from `claude setup-token`, for the sessions that run on a token. */
  saveToken(input: unknown): { saved: true } {
    const { token } = (input ?? {}) as { token?: unknown };
    const value = typeof token === 'string' ? token.trim() : '';
    if (!value || /\s/.test(value)) throw new BadRequest('invalid', 'not a token');
    saveClaudeToken(this.o.home, value, this.env);
    return { saved: true };
  }

  /** git's name and e-mail for commits, as the owner gives them. */
  async identity(input: unknown): Promise<MachineView> {
    const { name, email } = (input ?? {}) as { name?: unknown; email?: unknown };
    for (const [key, value] of [
      ['user.name', name],
      ['user.email', email],
    ] as const) {
      if (typeof value !== 'string' || !value.trim()) continue;
      if ((await output('git', ['config', '--global', key, value.trim()], this.env)) === null) throw new BadRequest('invalid', `git config ${key} failed`);
    }
    return this.view();
  }

  /** Obeya can open the system's folder dialog on this machine's screen. */
  get picker(): boolean {
    return !!folderDialog(this.platform, this.env, '');
  }

  /** A folder chosen in the system's dialog; null when the owner cancelled it. */
  async pick(prompt: string): Promise<{ path: string | null }> {
    const argv = folderDialog(this.platform, this.env, prompt);
    if (!argv) throw new BadRequest('invalid', 'no folder dialog here');
    const out = (await waited(argv, this.env))?.trim();
    return { path: out ? out.replace(/(?<=.)[/\\]$/, '') : null };
  }

  /** A folder the owner names for the first canvas: whether it holds a repository, and its main branch; or that it needs git, or a first commit. */
  async folder(input: unknown): Promise<SetupFolder> {
    const path = folderOf(input);
    const unborn = withoutCommit(path);
    if (unborn) return { repo: true, branch: unborn, empty: true };
    try {
      return { repo: true, branch: (await repoInfo(path)).branch };
    } catch {
      return withoutGit(path) ? { repo: false, folder: true } : { repo: false };
    }
  }

  /** What the first commit of a folder without git, or of a repository without a commit, would hold; changes nothing. */
  gitPreview(input: unknown): GitSetupPreview {
    return previewGitSetup(folderOf(input));
  }

  /** Sets up git in a folder that has none, or makes the first commit of a repository without one; the owner saw the preview. */
  gitSetup(input: unknown): { branch: string } {
    return { branch: setUpGit(folderOf(input)).branch };
  }

  /** The first canvas: a repository's folder, saved at once; or a clone of one, in the background. */
  async canvas(input: unknown): Promise<FirstCanvas | MachineView> {
    const { path, clone, into, git } = (input ?? {}) as { path?: unknown; clone?: unknown; into?: unknown; git?: unknown };
    if (typeof path === 'string' && path.trim()) return this.add(resolve(expandHome(path.trim())), git === false);
    if (typeof clone !== 'string' || !clone.trim()) throw new BadRequest('invalid', 'a folder or a repository to clone');
    this.idle();
    const spec = clone.trim();
    const name = cloneName(spec);
    if (!name) throw new BadRequest('invalid', `no repository in ${spec}`);
    const dest = join(resolve(expandHome(typeof into === 'string' && into.trim() ? into.trim() : homedir())), name);
    if (existsSync(dest)) throw new BadRequest('cloneTarget', `${dest} exists`);
    // owner/name through gh where it is logged in (private repositories too), else from GitHub by its URL
    const short = /^[\w.-]+\/[\w.-]+$/.test(spec);
    const gh = short && (await output('gh', ['auth', 'status'], this.env)) !== null;
    const argv = gh ? ['gh', 'repo', 'clone', spec, dest, '--', '--progress'] : ['git', 'clone', '--progress', short ? `https://github.com/${spec}.git` : spec, dest];
    console.log(`Obeya: cloning ${spec} into ${dest}`);
    return this.startJob(
      { kind: 'clone' },
      async (log, job) => {
        await this.run(argv, log);
        // a clone of an empty remote holds nothing to look at first: it gets its first commit (the default .gitignore) right away
        if (withoutCommit(dest) && readdirSync(dest).every((f) => f === '.git')) setUpGit(dest);
        ({ canvas: job.canvas, branch: job.branch, opens: job.opens } = await this.add(dest));
      },
      (e) => {
        console.error(`Obeya: cloning ${spec} failed: ${e.message}`);
        return e instanceof BadRequest ? e.message : e.message.split('\n').at(-1)!;
      },
    );
  }

  /** Adds the repository as a canvas of its own and saves the configuration; Obeya runs it at once. `folder`: a folder that stays without git. */
  private async add(path: string, folder = false): Promise<FirstCanvas> {
    let next = [...this.o.config.current(), { repos: [{ path, ...(folder ? { git: false as const } : {}) }] }];
    let { problems, resolved } = await this.o.config.check(next);
    // a repository whose settings say clones gets two, so two cards can be worked on at once
    if (!folder && resolved.at(-1)?.repos[0]?.workspaces === 'clones') {
      next = [...next.slice(0, -1), { repos: [{ path, clones: CLONES }] }];
      ({ problems, resolved } = await this.o.config.check(next));
    }
    const problem = problems.find(blocksSaving);
    if (problem) throw new BadRequest(problem.code === 'notRepo' || problem.code === 'noCommit' ? problem.code : 'config', problem.detail);
    const canvas = resolved.at(-1)!.id;
    writeFileSync(join(this.o.home, WELCOME_FILE), canvas);
    const { restarting, applied } = await this.o.config.save(next);
    return { canvas, branch: folder ? '' : (await repoInfo(path)).branch, opens: restarting || !!applied };
  }
}
