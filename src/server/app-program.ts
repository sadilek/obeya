// What of the repository an app command (`app.stop`, `app.keep`) runs, beside its own words: the
// scripts it names, with what they import, the package scripts, a Makefile (design: Trusting a
// repository's commands). The owner trusts these with the command, as the default branch has them;
// Obeya runs the command in a workspace only where that has them so too.

import { lstat, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { AppProgram } from '../core/config';
import { programName, RUNTIMES, SHELLS } from './folder-processes';

/** The text of a file by its path in the repository (with `/`); null where there is none. */
export type ReadFile = (path: string) => Promise<string | null>;

/** Where a command's program begins, as its words tell. */
interface Entries {
  /** Files it runs, by their path from the repository's root. */
  files: string[];
  /** Package scripts it runs (`bun run stop`), by the directory of their `package.json`. */
  scripts: { dir: string; name: string }[];
  /** Files of which it reads those that are there (`make`). */
  any: string[];
  /** Whether that is all of the repository it runs, as far as its words tell. */
  certain: boolean;
}

/** What a command runs of the repository, read. */
export interface ReadProgram {
  /** By each file's path, its text; a package script's lines under `<package.json>#<name>`. */
  parts: AppProgram;
  /** Whether that is all of it, as far as the command's words tell, and each of them is there. */
  certain: boolean;
}

/** The flags after which a runtime or shell runs no script of a file: code to run (`-e`, `-c`) or a module (`python -m`). */
const NO_SCRIPT = new Set(['-c', '-e', '-p', '-m', '--eval', '--print', '/c', '/k', '-command', '-encodedcommand']);

/** A runtime's or shell's flags that take the next word (`node --require ./setup.js stop.mjs`): not its script. */
const OPERANDS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--title', '-C', '--conditions', '--env-file', '-W', '-X', '-cp', '-classpath', '--class-path', '--init-file', '--rcfile', '-o', '-O']);

/** Words in front of the program a command runs (`exec node stop.mjs`, `if kill …`). */
const BEFORE = new Set(['exec', 'command', 'time', 'nohup', 'env', 'sudo', 'xargs', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '@']);

/** Programs of the system that run nothing of the repository. */
const SYSTEM = new Set(
  'kill pkill killall taskkill docker docker-compose podman curl wget lsof fuser ps pgrep ss nc cat echo printf rm del type test [ true false sleep grep tr cut head tail wc ls pwd mkdir rmdir touch exit : fi done } set unset wait launchctl systemctl brew service pg_ctl psql pg_isready redis-cli mysqladmin'.split(' '),
);

/** Variables set for a command that change what it runs. */
const STEERS = /^(PATH|ENV|BASH_ENV|[A-Z]+_OPTIONS|LD_\w+|DYLD_\w+|PYTHON\w+)=/;

/** Files in which a package manager reads what else to run, or which shell to run it in. */
const MANAGER_FILES: Record<string, string[]> = { bun: ['bunfig.toml'], npm: ['.npmrc'], pnpm: ['.npmrc', 'pnpm-workspace.yaml'], yarn: ['.yarnrc', '.yarnrc.yml'] };

/** Package managers that run a package script by its name. */
const MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

/** What else a package manager's first word may be: not a package script. */
const MANAGER_COMMANDS = new Set(['x', 'exec', 'dlx', 'install', 'add', 'remove', 'npx', 'node', 'workspace', 'workspaces']);

/** How far a program's imports are followed. */
const MOST_FILES = 200;

/** A file larger than this is not read: no one reads it to trust it. */
const MOST_BYTES = 2_000_000;

const JS = /\.[cm]?[jt]sx?$/i;

const relative = (w: string) => !/^[-~$%]|^[a-zA-Z]:|^[\\/]|:|[=*?{}()`$;&|<>]/.test(w);
const isFile = (w: string) => relative(w) && (/[\\/]/.test(w) || /\.[a-z]{1,4}$/i.test(w));

/** The script a program's words run, where they name one by a relative path: the program itself, or what a runtime or shell is given. */
export function scriptIn([program, ...args]: string[]): string | null {
  if (!program) return null;
  if (/[\\/]/.test(program) && relative(program)) return program;
  const name = programName(program);
  if (!RUNTIMES.has(name) && !SHELLS.has(name)) return null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    // `--eval=…` as `--eval …`
    if (NO_SCRIPT.has(a.split('=')[0]!.toLowerCase())) return null;
    if (OPERANDS.has(a)) i++;
    if (a.startsWith('-')) continue;
    // a script by its path or its name (`node stop.mjs`), not a subcommand (`bun run stop`, `deno task stop`)
    return isFile(a) ? a : null;
  }
  return null;
}

/**
 * The commands a shell line is made of, each by its words: apart at `&&`, `;`, `|` and the like and
 * at what it runs in `$( … )`, quotes grouping. Null for one with backticks or an open quote.
 */
export function commandsIn(line: string): string[][] | null {
  const out: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  let quote = '';
  const outer: string[] = [];
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const end = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    const inner = c === '$' && line[i + 1] === '(' && quote !== "'";
    if (c === '`' && quote !== "'") return null;
    if (c === '\\') {
      // an escaped quote may end the quotes or not, by the shell
      if (quote === '"' && line[i + 1] === '"') return null;
      // outside quotes it takes the next character's meaning; before a letter it may be Windows's `\`
      if (!quote && i + 1 < line.length && !/[\w.-]/.test(line[i + 1]!)) {
        word = (word ?? '') + line[++i];
        continue;
      }
    }
    if (inner) {
      // what it gives is a word of the command around it, which is told by the words before it alone
      if (word === '') word = null;
      end();
      outer.push(quote);
      quote = '';
      i++;
    } else if (quote) {
      if (c === quote) quote = '';
      else word = (word ?? '') + c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= '';
    } else if (c === ')' && outer.length) {
      end();
      quote = outer.pop()!;
      // what follows belongs to the command around it: its words say nothing more of what it runs
      words = [':'];
    } else if (c === '&' && (line[i - 1] === '>' || line[i + 1] === '>')) word = (word ?? '') + c;
    else if (';&|()\n'.includes(c)) end();
    else if (/\s/.test(c)) endWord();
    else word = (word ?? '') + c;
  }
  if (quote || outer.length) return null;
  end();
  return out;
}

/** What `command` runs of the repository, as its words tell, where it runs in `dir` (a path from the root). */
export function entriesOf(command: string, dir = ''): Entries {
  const found: Entries = { files: [], scripts: [], any: [], certain: true };
  const at = (path: string) => posix.normalize(posix.join(dir, path.replaceAll('\\', '/')));
  const file = (path: string) => {
    const p = at(path);
    if (p.startsWith('..')) found.certain = false;
    else found.files.push(p);
  };
  const commands = commandsIn(command);
  if (!commands) return { ...found, certain: false };
  for (const all of commands) {
    let words = all;
    if (words.some((w) => STEERS.test(w))) found.certain = false;
    while (words.length && (BEFORE.has(words[0]!) || /^\w+=/.test(words[0]!) || (words !== all && words[0]!.startsWith('-')))) words = words.slice(1);
    const [program, ...args] = words;
    if (!program) continue;
    const name = programName(program);
    const plain = args.filter((a) => !a.startsWith('-'));
    const script = scriptIn(words);
    if (MANAGER_FILES[name]) found.any.push(...MANAGER_FILES[name].map(at));
    // what a runtime loads before its script (`--require ./setup.cjs`)
    if (RUNTIMES.has(name) || SHELLS.has(name))
      args.forEach((a, i) => {
        const loaded = a.includes('=') ? a.slice(a.indexOf('=') + 1) : OPERANDS.has(args[i - 1] ?? '') ? a : '';
        if (/^-/.test(a.includes('=') ? a : (args[i - 1] ?? '')) && loaded && isFile(loaded)) file(loaded);
      });
    if (name === 'cd') {
      // `cd /d` as cmd.exe has it
      const to = plain.filter((a) => a.toLowerCase() !== '/d');
      if (to.length === 1 && relative(to[0]!)) dir = at(to[0]!);
      else found.certain = false;
    } else if (program === '.' || name === 'source') {
      if (plain[0] && relative(plain[0])) file(plain[0]);
      else found.certain = false;
    } else if (script) file(script);
    else if (MANAGERS.has(name)) {
      const run = args[0] === 'run' || args[0] === 'run-script';
      const called = run ? args[1] : args[0];
      if (!called || called.startsWith('-') || (!run && MANAGER_COMMANDS.has(called))) found.certain = false;
      else if (isFile(called)) file(called);
      else found.scripts.push({ dir, name: called });
    } else if (name === 'make' && !args.some((a) => /^-[^-]*[Cf]|^--(directory|file|makefile)/.test(a))) found.any.push(...['GNUmakefile', 'makefile', 'Makefile'].map(at));
    else if (name === 'just' && !args.some((a) => a.startsWith('-'))) found.any.push(...['justfile', '.justfile', 'Justfile'].map(at));
    else if (!SYSTEM.has(name)) found.certain = false;
  }
  return found;
}

/** A file's text as it counts: line endings and the space around it aside, which git and Windows change. */
const textOf = (s: string) => s.replace(/\r\n/g, '\n').trim();

/** The lines of the package script `name` of a `package.json`, with those run before and after it; null where it has none. */
function packageScript(json: string | null, name: string): string[] | null {
  try {
    const scripts = (JSON.parse(json ?? '') as { scripts?: Record<string, unknown> }).scripts ?? {};
    if (typeof scripts[name] !== 'string') return null;
    return [`pre${name}`, name, `post${name}`].flatMap((k) => (typeof scripts[k] === 'string' ? [`${k}: ${scripts[k]}`] : []));
  } catch {
    return null;
  }
}

/** The part of a program under `key` (`ReadProgram.parts`), as `read` has it. */
async function partAt(key: string, read: ReadFile): Promise<string | null> {
  const [file, script] = key.split('#') as [string, string | undefined];
  const text = await read(file);
  if (script === undefined) return text === null ? null : textOf(text);
  return packageScript(text, script)?.join('\n') ?? null;
}

/** The files `text` imports by a relative path, as they might be named; a file that does not parse imports none. */
function importsOf(path: string, text: string): string[][] {
  if (!JS.test(path)) return [];
  let found: { path: string }[];
  try {
    found = new Bun.Transpiler({ loader: /\.[cm]?ts$/i.test(path) ? 'ts' : 'tsx' }).scanImports(text);
  } catch {
    return [];
  }
  return found
    .filter((i) => /^\.\.?\//.test(i.path))
    .map((i) => {
      const p = posix.normalize(posix.join(posix.dirname(path), i.path));
      const base = p.replace(/\.[cm]?jsx?$/i, '');
      return [p, ...[p, base].flatMap((b) => ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx', '.json'].map((x) => b + x)), ...['.ts', '.tsx', '.js', '.mjs'].map((x) => `${p}/index${x}`)];
    })
    .filter(([p]) => !p!.startsWith('..'));
}

/** What `commands` run of the repository, as `read` has its files. */
export const readProgram = (commands: string[], read: ReadFile): Promise<ReadProgram> => partsOf(commands, (key) => partAt(key, read));

/** What `commands` run, each part by its key as `part` has it. */
async function partsOf(commands: string[], part: (key: string) => Promise<string | null>): Promise<ReadProgram> {
  const parts: AppProgram = {};
  let certain = true;
  const queue = commands.map((c) => entriesOf(c));
  const imports: string[][] = [];
  const add = async (key: string) => {
    if (parts[key] !== undefined) return true;
    const text = await part(key);
    if (text === null) return false;
    parts[key] = text;
    if (!key.includes('#')) imports.push(...importsOf(key, text));
    return true;
  };
  while (Object.keys(parts).length < MOST_FILES) {
    const next = queue.shift();
    if (next) {
      if (!next.certain) certain = false;
      for (const f of next.files) if (!(await add(f))) certain = false;
      for (const f of next.any) await add(f);
      for (const { dir, name } of next.scripts) {
        const key = `${posix.join(dir, 'package.json')}#${name}`;
        if (parts[key] !== undefined) continue;
        if (!(await add(key))) certain = false;
        else queue.push(...parts[key]!.split('\n').map((l) => entriesOf(l.slice(l.indexOf(': ') + 2), dir)));
      }
      continue;
    }
    const names = imports.shift();
    if (!names) return { parts, certain };
    let there = false;
    for (const n of names) if ((there = await add(n))) break;
    if (!there) certain = false;
  }
  return { parts, certain: false };
}

/**
 * How what `command` runs in a workspace (its files as `read` has them) compares with what the owner
 * trusted: `same`, `changed`, or `unknown` where it runs something that did not come with it, or
 * that its words do not tell.
 */
export async function compareProgram(command: string, trusted: AppProgram, read: ReadFile): Promise<'same' | 'changed' | 'unknown'> {
  // the trusted program may be that of two commands, `app.stop` and `app.keep`: what this one runs of it
  const own = await partsOf([command], async (key) => trusted[key] ?? null);
  for (const [key, text] of Object.entries(own.parts)) if ((await partAt(key, read)) !== text) return 'changed';
  const { parts, certain } = await readProgram([command], read);
  return certain && Object.keys(parts).every((k) => trusted[k] !== undefined) ? 'same' : 'unknown';
}

/** Reads a directory's files on this machine; what is no plain file (a pipe, which a read would wait on), or lies outside it, is none. */
export const filesIn =
  (dir: string): ReadFile =>
  async (path) => {
    if (posix.normalize(path).startsWith('..')) return null;
    try {
      const at = join(dir, path);
      const s = await lstat(at);
      return s.isFile() && s.size <= MOST_BYTES ? await readFile(at, 'utf8') : null;
    } catch {
      return null;
    }
  };

export { MOST_BYTES };
