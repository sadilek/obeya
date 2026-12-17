// The commands of an agent's that run the work's own code on this machine (or the host it works on):
// the repository's checks and its tests, the scripts of a skill of the session's plugins (the browser,
// the demo's), the scripts of a demo. They start servers and connect to them, drive a browser over
// its port, so they need the loopback, which agy's terminal sandbox closes as it closes the network
// (measured 2026-12-17: every connection refused, `127.0.0.1` included, and no grant opens it). Obeya
// runs them in its own sandbox instead (sandbox.ts), which keeps their writes in the workspace and
// the places the session may write to, as agy's does. That sandbox is the boundary, not this reading:
// the agent writes the tests it runs, so what a command line here could sneak in (an option that
// preloads a file, a `PATH` of its own) it could as well have put into a test.

import { stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { plainCommands, readsOnly } from './shell';

/** Where a command runs, and what of its session tells which commands run the work's own code. */
export interface RunPlace {
  /** The directory the command runs in. */
  cwd: string;
  /** The repository's checks (`bun run test`), each a command line. */
  checks: string[];
  /** The session's plugins, on this machine: their skills' scripts run as the plugin has them, also as a copy of the plugin elsewhere (the workspace's own). */
  plugins: string[];
  /** The directories of demos, on the machine the command runs on. */
  demos: string[];
}

/** What may stand beside the work's code in the line: programs that only filter what it printed (`2>&1 | tail -40`). */
const FILTERS = new Set(['head', 'tail', 'grep', 'egrep', 'fgrep', 'wc', 'cut', 'tr', 'jq', 'sort', 'uniq', 'true']);

/** The package managers whose `test` (or a `test:…` script) runs a repository's tests. */
const MANAGERS = new Set(['bun', 'npm', 'pnpm', 'yarn']);

/** The runtimes that run a script by its path. */
const RUNTIMES = new Set(['node', 'bun']);

/** The options of `node` and `bun` that run code given in the line, not a file's. */
const EVAL = /^(?:-e|-p|--eval|--print)(?:=|$)/;

/** A script by its file name. */
const SCRIPT = /\.(?:[cm]?[jt]s|tsx|jsx)$/;

/** A shell variable set for a command (`GIT_EDITOR=true bun test`). */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Whether a command line runs nothing but the work's own code: the repository's checks (followed by
 * arguments of their own, `bun run test src/x.test.ts`), its tests through a package manager (`bun
 * test …`, `npm test`, `bun run test:unit`), a script of a skill of the session's plugins (`node
 * plugin/skills/browser/lib/browser.ts open …`) or a script in a demo directory, with what only sets
 * the scene for them (`cd`, `export`, `unset`, `env`, variables set for one command) and programs
 * that only filter their output. Anything this does not read to the end (a substitution, a heredoc,
 * a background job, a word the shell still expands) is not.
 */
export async function localRun(command: string, place: RunPlace): Promise<boolean> {
  const commands = plainCommands(command);
  if (!commands?.length) return false;
  const checks = place.checks.flatMap((c) => plainCommands(c) ?? []).map((c) => withoutSetting(c.words) ?? []).filter((w) => w.length);
  let cwd = place.cwd;
  let code = false;
  for (const c of commands) {
    if (c.expands.some(Boolean)) return false;
    const words = withoutSetting(c.words);
    if (!words) return false;
    const [name, ...args] = words;
    if (name === undefined) continue;
    if (name === 'cd') {
      if (args.length !== 1 || args[0] === '-') return false;
      cwd = posix.resolve(cwd, args[0]!);
    } else if (name === 'export') {
      if (!args.every((a) => ASSIGNMENT.test(a) || /^[A-Za-z_][A-Za-z0-9_]*$/.test(a))) return false;
    } else if (name === 'unset') {
      if (!args.every((a) => /^(?:-[fv]|[A-Za-z_][A-Za-z0-9_]*)$/.test(a))) return false;
    } else if (name === 'set') {
      if (!args.every((a) => /^[-+](?:[eux]+|o)$|^pipefail$/.test(a))) return false;
    } else if (FILTERS.has(name)) {
      // reading the output, not files elsewhere
      if (!readsOnly(words) || args.some((a) => a.includes('/'))) return false;
    } else if (checks.some((check) => check.every((w, i) => words[i] === w)) || testRun(words) || (await script(words, cwd, place))) code = true;
    else return false;
  }
  return code;
}

/** The words of a command without what only sets variables for it (`A=1 b`, `env -u A b`); null where `env` is given an option not known here. */
function withoutSetting(words: string[]): string[] | null {
  let i = 0;
  while (i < words.length && ASSIGNMENT.test(words[i]!)) i++;
  if (words[i] === 'env') {
    i++;
    for (; i < words.length; i++) {
      const w = words[i]!;
      if (w === '-u' || w === '--unset') i++;
      else if (/^-u.|^--unset=/.test(w) || w === '-i' || w === '-' || ASSIGNMENT.test(w)) continue;
      else if (w.startsWith('-')) return null;
      else break;
    }
  }
  return words.slice(i);
}

/** Whether a command runs the repository's tests through its package manager: `bun test …`, `npm test`, `pnpm run test:unit`. */
function testRun([manager, first, second]: string[]): boolean {
  if (!manager || !MANAGERS.has(manager)) return false;
  const name = first === 'run' ? second : first;
  return !!name && /^test(?::[\w:-]+)?$/.test(name);
}

/** Whether a command runs a script of a skill of the session's plugins, or one in a demo directory, with `node` or `bun`. */
async function script([runtime, ...args]: string[], cwd: string, place: RunPlace): Promise<boolean> {
  if (!runtime || !RUNTIMES.has(runtime)) return false;
  let i = 0;
  if (runtime === 'bun' && args[0] === 'run') i++;
  // the runtime's own options come before the script; one that runs code of the line is not a script's run
  for (; i < args.length && args[i]!.startsWith('-'); i++) if (EVAL.test(args[i]!)) return false;
  const file = args[i];
  if (!file || !SCRIPT.test(file)) return false;
  const path = posix.resolve(cwd, file);
  if (place.demos.some((d) => within(d, path))) return true;
  // a skill's script, as the plugin has it: `…/skills/<skill>/…` with a file of that name in the plugin's skills
  const at = path.lastIndexOf('/skills/');
  if (at < 0) return false;
  for (const p of place.plugins) if (await stat(posix.join(p, path.slice(at + 1))).then((s) => s.isFile(), () => false)) return true;
  return false;
}

/** Whether `path` lies in `dir`. */
const within = (dir: string, path: string) => {
  const r = posix.relative(posix.resolve(dir), path);
  return r !== '' && !r.startsWith('..') && !posix.isAbsolute(r);
};
