// Codex run by another agent's command (a review, a second opinion: `codex exec "Review …"`): whether
// Codex's own sandbox keeps what it does as confined as the agent's sandbox would. Codex cannot run
// inside another harness's sandbox (its own needs the system's sandbox, which does not nest, and it
// writes its sessions under ~/.codex), so agents run it outside theirs, which their harness then asks
// the owner about. A run that Codex confines itself needs no such question.

import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { plainCommands, readsOnly, writesNoFile } from './shell';

/** Codex's sandboxes that write at most into the directory it works in (and the temporary one). */
const CONFINED = new Set(['read-only', 'workspace-write']);

/** Codex's options that take a value, as `codex exec`, `codex exec review|resume` and `codex review` know them; others are not passed over. */
const VALUE = new Set(['-m', '--model', '-s', '--sandbox', '-c', '--config', '-i', '--image', '-o', '--output-last-message', '--output-schema', '--color', '--base', '--commit', '--title']);

/** Codex's options that take none and widen nothing. */
const FLAG = new Set(['--skip-git-repo-check', '--ephemeral', '--json', '--uncommitted', '--last', '--strict-config', '--ignore-user-config']);

/** What `-c` may set: the model and how it thinks, and the sandbox, whose value is checked. */
const CONFIG = new Set(['model', 'model_reasoning_effort', 'model_reasoning_summary', 'model_verbosity', 'hide_agent_reasoning', 'sandbox_mode']);

/** What may stand beside Codex in the line: programs that only read what Codex printed (`2>&1 | tail -40`). */
const FILTERS = new Set(['head', 'tail', 'cat', 'grep', 'egrep', 'fgrep', 'wc', 'cut', 'tr', 'jq', 'true']);

export interface CodexPlace {
  /** The directory the command runs in: Codex's workspace. */
  cwd: string;
  /** Directories Codex may write its last message into (`-o`), besides `cwd`; with their real paths. */
  writable: string[];
  /** The sandbox the owner's Codex configuration sets (`codexConfiguration`): undefined for none (Codex's default, read-only), null where it is not known; false where a configuration of the project's own may run what no sandbox holds. */
  configured: string | undefined | null | false;
  /** Whether the paths are on this machine, where Obeya resolves their links; on a host, Codex writes no file of the command's naming. */
  here: boolean;
}

/**
 * Whether a command line runs nothing but Codex, non-interactively (`codex exec …`, `codex exec
 * review|resume …`, `codex review …`), in a sandbox of Codex's own that writes at most into the
 * directory the command runs in, with commands that only read its output beside it (`2>&1 | tail
 * -40`). Codex then runs no command of its own outside that sandbox. Anything not understood here (an
 * option it does not know, a word the shell still expands, a substitution, a heredoc, a redirection
 * into a file) is not.
 */
export async function confinedCodex(command: string, place: CodexPlace): Promise<boolean> {
  const commands = plainCommands(command);
  if (!commands?.length) return false;
  let codex = false;
  for (const c of commands) {
    if (!c.redirects.every(writesNoFile)) return false;
    if (c.words[0] === 'codex') {
      if (c.expands.some(Boolean) || !(await confinedRun(c.words.slice(1), place))) return false;
      codex = true;
    } else if (!FILTERS.has(c.words[0] ?? '') || c.expands.some(Boolean) || !readsOnly(c.words)) return false;
  }
  return codex;
}

/** Whether Codex's arguments (after `codex`) run it non-interactively in a confined sandbox. */
async function confinedRun(args: string[], place: CodexPlace): Promise<boolean> {
  // every sandbox the arguments name, which all have to confine Codex, whichever of them it takes
  const sandboxes: string[] = [];
  let userConfig = true;
  let mode: 'top' | 'exec' | 'sub' = 'top';
  const outputs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (VALUE.has(name)) {
      const value = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (value === undefined) return false;
      if (name === '-s' || name === '--sandbox') sandboxes.push(value);
      else if (name === '-c' || name === '--config') {
        const [key, ...rest] = value.split('=');
        if (!CONFIG.has(key!.trim())) return false;
        if (key!.trim() === 'sandbox_mode') sandboxes.push(rest.join('=').trim().replace(/^(['"])(.*)\1$/, '$2'));
      } else if (name === '-o' || name === '--output-last-message') outputs.push(value);
    } else if (FLAG.has(a)) {
      if (a === '--ignore-user-config') userConfig = false;
    } else if (a === '--') break;
    else if (a.startsWith('-') && a !== '-') return false;
    else if (mode === 'top') {
      // the subcommand: `exec` (`e`) or `review`; any other (the interactive TUI with a prompt among them) is not a run of this kind
      if (a === 'exec' || a === 'e') mode = 'exec';
      else if (a === 'review') mode = 'sub';
      else return false;
    } else if (mode === 'exec') {
      // `review` or `resume`, else the prompt; a single word may be a subcommand of exec's not known here (`fork`)
      if (a !== 'review' && a !== 'resume' && /^[a-z][\w-]*$/.test(a)) return false;
      mode = 'sub';
    }
  }
  if (mode === 'top' || place.configured === false) return false;
  if (sandboxes.length) {
    if (!sandboxes.every((m) => CONFINED.has(m))) return false;
  } else {
    const configured = userConfig ? place.configured : undefined;
    if (configured === null || (configured !== undefined && !CONFINED.has(configured))) return false;
  }
  if (outputs.length && !place.here) return false;
  if (!outputs.length) return true;
  const dirs = (await Promise.all([place.cwd, ...place.writable].map(async (d) => [d, (await real(d)) ?? d]))).flat();
  for (const o of outputs) {
    // the file itself, by the real path of the directory it goes into: no `..` (it would pass over a
    // link the path resolves before the system does), no link at the file itself (one that leads nowhere yet too)
    if (o.split(/[\\/]/).includes('..')) return false;
    const path = resolve(place.cwd, o);
    const dir = await real(dirname(path));
    if (!dir || (await isLink(path))) return false;
    if (!dirs.some((d) => within(d, join(dir, basename(path))))) return false;
  }
  return true;
}

/** The real path of what exists at `path`, with every link in it resolved; undefined where nothing does. */
async function real(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

/** Whether `path` is a link, also one to nothing. */
async function isLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Whether `path` is `dir` or lies in it. */
function within(dir: string, path: string): boolean {
  const r = relative(dir, path);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
}

/**
 * The sandbox Codex's configuration sets (`sandbox_mode` at the top of a `config.toml`), as
 * `CodexPlace.configured` takes it: undefined where it sets none, null where it may set one this
 * reading does not tell (a profile chosen there, a file that does not parse).
 */
export function configuredSandbox(toml: string | undefined): string | undefined | null {
  if (toml === undefined) return undefined;
  let config: Record<string, unknown>;
  try {
    config = Bun.TOML.parse(toml) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (config.profile !== undefined) return null;
  const mode = config.sandbox_mode;
  return mode === undefined ? undefined : typeof mode === 'string' ? mode : null;
}

/**
 * The sandbox Codex's configuration sets for a run in `cwd` on this machine (`CodexPlace.configured`):
 * the user's (`config.toml` in `codexHome`), null where that cannot be read; false where a directory
 * from `cwd` up has a `.codex` of its own, whose configuration a trusted project's Codex reads (MCP
 * servers and hooks among it, which run outside any sandbox of Codex's).
 */
export async function codexConfiguration(cwd: string, codexHome: string): Promise<string | undefined | null | false> {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const own = join(dir, '.codex');
    if (resolve(own) !== resolve(codexHome) && (await stat(own).then(() => true, () => false))) return false;
    if (dirname(dir) === dir) break;
  }
  try {
    return configuredSandbox(await readFile(join(codexHome, 'config.toml'), 'utf8'));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
  }
}
