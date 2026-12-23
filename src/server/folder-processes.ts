// The processes that run from a workspace's folder, ended before the folder goes (design: Parking),
// or those of them a card started (`card-mark.ts`), as it gives the workspace back.
// A repository's stop command finds only what its own bookkeeping names (a file of process IDs it
// wrote at the start, say): an app started some other way, or one whose bookkeeping went first,
// would run on with the folder half removed (on Windows the files it holds open keep the removal
// from finishing), and nothing would find it again.

import { realpathSync, statSync } from 'node:fs';
import { CARD_VAR } from './card-mark';
import { remote, sh } from './hosts';
import { runs } from './process-start';
import { failureText, NOT_STARTED, spawnOutput } from './spawn';
import { windowsEnd } from './windows-processes';

/** A process as the machine lists it: its program, its command line and its working directory, where it lets Obeya read them. */
export interface Running {
  pid: number;
  ppid: number;
  exe: string;
  cmd: string;
  cwd: string;
  /**
   * The card it runs for, as its environment says (`CARD_VAR`): '' for none, or where it is another
   * user's; null where it is not told: macOS keeps it to itself for its own programs (`/bin/sh`),
   * and on Windows the process may have been changing or ending as it was read.
   */
  card: string | null;
  /** On Windows, when it started (ms since the epoch), where that is told: which of two with the same ID a process is (`startedBy`). */
  started?: number;
}

/**
 * How long before its folder was made a process may have started and still have been read first,
 * on Windows (`windows-processes.ts`): none can have started from it, but clocks and file times are
 * not that exact.
 */
const BORN_SLACK_MS = 60_000;

/** How long the Windows listing may take before the folder goes without it (`windows-processes.ts` reads as many as it can in less). */
const WINDOWS_LIST_MS = 30_000;

/** How long a process asked to end (POSIX: SIGTERM) has before it is killed, and one ended on Windows to be gone. */
const GRACE_MS = 3000;

/** Programs that run the script their first argument names (`node /ws/server.js`): that script is what the process runs. */
export const RUNTIMES = new Set(['node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node', 'python', 'python3', 'pythonw', 'py', 'ruby', 'perl', 'php', 'java', 'javaw', 'dotnet']);

/** Shells: one with no command or script to run is someone's terminal, not an app (`interactive`). */
export const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'tcsh', 'csh', 'nu', 'cmd', 'powershell', 'pwsh']);

/** The flags with which a shell runs a command rather than waiting for one typed. */
const COMMAND_FLAGS = new Set(['-c', '/c', '/k', '-command', '-file', '-encodedcommand', '-ec']);

/** A shell's flags that take the next word (`bash --rcfile ~/.rc -i`): not a script. */
const SHELL_OPERANDS = new Set(['--init-file', '--rcfile', '-o', '+o', '-O', '+O']);

/** The program's name in `word`: no folder, no `.exe`, no login shell's `-`, lower case. */
export const programName = (word: string) =>
  word
    .replace(/^.*[\\/]/, '')
    .replace(/^-/, '')
    .replace(/\.exe$/i, '')
    .toLowerCase();

/**
 * The words of a command line: quotes group (a Windows program in `C:\Program Files`) and go.
 * `ps` gives POSIX command lines without their quotes, so a path with a space comes apart there,
 * unless it is the folder's, which `runsFrom` takes out first.
 */
export function commandWords(cmd: string): string[] {
  const words: string[] = [];
  let word = '';
  let quote = '';
  let any = false;
  for (const c of cmd) {
    if (quote) {
      if (c === quote) quote = '';
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      any = true;
    } else if (/\s/.test(c)) {
      if (word || any) words.push(word);
      word = '';
      any = false;
    } else word += c;
  }
  if (word || any) words.push(word);
  return words;
}

/** Whether `p` is a shell waiting for what is typed into it (a terminal opened in the folder): someone's, not the app's. */
export function interactive(p: Running): boolean {
  const [program, ...args] = commandWords(p.cmd);
  if (!program || !SHELLS.has(programName(program))) return false;
  // flags alone (`-l`, `-NoLogo`, cmd's `/q`, `--rcfile <file>`); a command to run or a script (`/srv/run.sh`) makes it the app's
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (COMMAND_FLAGS.has(a.toLowerCase())) return false;
    if (SHELL_OPERANDS.has(a)) i++;
    else if (!/^[-+]|^\/[a-z?]$/i.test(a)) return false;
  }
  return true;
}

/**
 * Whether `p` runs from the folder at one of `dirs` (its path, and the one its links lead to): its
 * program lies in it, its working directory, or what it runs (the program its command line starts
 * with, or what a runtime installed elsewhere is given, `node /ws/node_modules/vite/bin/vite.js`).
 * A command line that only names a file there (an editor's, `ssh host 'cd /ws'`) is not the folder's;
 * nor is a shell waiting for input, whose working directory is the folder (someone's terminal).
 */
export function runsFrom(p: Running, dirs: string[], windows: boolean): boolean {
  const norm = (s: string) => (windows ? s.replace(/\//g, '\\').toLowerCase() : s);
  const sep = windows ? '\\' : '/';
  const bases = [...new Set(dirs.map((d) => norm(d).replace(/[\\/]+$/, '')).filter(Boolean))];
  if (!bases.length) return false;
  const inside = (s: string) => {
    const n = norm(s).replace(/[\\/]+$/, '');
    return bases.some((base) => n === base || n.startsWith(base + sep));
  };
  if (inside(p.exe)) return true;
  if (inside(p.cwd) && !interactive(p)) return true;
  // the folder's path as one word, though it has spaces and `ps` lost its quotes
  const HERE = '\u0000';
  let cmd = norm(p.cmd);
  // the longest first: `/var/ws` is inside `/private/var/ws`
  for (const base of bases.toSorted((a, b) => b.length - a.length)) cmd = cmd.split(base).join(HERE);
  const there = (w: string) => w === HERE || w.startsWith(HERE + sep);
  const [program, ...args] = commandWords(cmd);
  if (!program) return false;
  if (there(program)) return true;
  // a runtime's words are what it runs: its script, what it loads first (`--require`), what the script works on
  return RUNTIMES.has(programName(program)) && args.some((a) => there(a.replace(/^-[^=]*=/, '')));
}

/**
 * Whether `parent` started `p`, which names its ID as its parent's: on Windows a process keeps that
 * ID once its parent is gone, and Windows gives the ID to another, which is then younger than `p`.
 */
const startedBy = (p: Running, parent: Running | undefined) => p.started === undefined || parent?.started === undefined || p.started >= parent.started;

/** The process `pid`, the one that started it, and so on up the line, as far as `byId` has them. */
export function* ancestry(byId: Map<number, Running>, pid: number): Generator<Running> {
  const seen = new Set<number>();
  for (let p = byId.get(pid); p && !seen.has(p.pid); ) {
    seen.add(p.pid);
    yield p;
    const parent = byId.get(p.ppid);
    p = startedBy(p, parent) ? parent : undefined;
  }
}

/** The processes `pids` started, and what those started, down the line (`all` tells who started whom). */
export function descendants(all: Running[], pids: Iterable<number>): Set<number> {
  const byId = new Map(all.map((p) => [p.pid, p]));
  const children = new Map<number, Running[]>();
  for (const p of all) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  const found = new Set<number>();
  const next = [...pids];
  while (next.length) {
    const pid = next.pop()!;
    for (const c of children.get(pid) ?? []) {
      if (found.has(c.pid) || !startedBy(c, byId.get(pid))) continue;
      found.add(c.pid);
      next.push(c.pid);
    }
  }
  return found;
}

/** `self` and the processes that started it. */
export const startersOf = (all: Running[], self: number): Set<number> => new Set([self, ...ancestry(new Map(all.map((p) => [p.pid, p])), self).map((p) => p.pid)]);

/**
 * `self`, the processes that started it, and those it started itself (git in the folder, say;
 * a worker's agent, whose session has ended by the time a folder goes): never ended here.
 */
export function ownLine(all: Running[], self: number): Set<number> {
  const me = all.find((p) => p.pid === self);
  const own = startersOf(all, self);
  for (const p of all) if (p.ppid === self && startedBy(p, me)) own.add(p.pid);
  return own;
}

/**
 * Those of `here` that `card`'s agents or app commands started: they carry its mark, or, where the
 * machine keeps their environment to itself, started one that does (`sh run.sh`, whose server does).
 */
function startedFor(card: string, all: Running[], here: Running[]): Running[] {
  const mine = new Set(here.filter((p) => p.card === card));
  const untold = new Set(here.filter((p) => p.card === null).map((p) => p.pid));
  const byId = new Map(all.map((p) => [p.pid, p]));
  for (const p of all) {
    if (p.card !== card) continue;
    const [, ...line] = ancestry(byId, p.pid);
    for (const by of line) {
      if (!untold.has(by.pid) || mine.has(by)) break;
      mine.add(by);
    }
  }
  return [...mine];
}

/**
 * What is to end of `all` for the folder at `dirs`: what runs from it (with `card`, only what that
 * card started), with what each started, `spared` aside.
 */
export function toEnd(all: Running[], dirs: string[], windows: boolean, spared: Set<number>, card?: string): number[] {
  const here = all.filter((p) => !spared.has(p.pid) && runsFrom(p, dirs, windows));
  const matched = (card === undefined ? here : startedFor(card, all, here)).map((p) => p.pid);
  const ending = new Set([...matched, ...descendants(all, matched)]);
  return [...ending].filter((p) => !spared.has(p));
}

/**
 * Ends every process that runs from the folder at `path` (`runsFrom`; there, for a workspace on
 * another machine), with what each started: Obeya itself, what started it, and what Obeya runs
 * there itself (git) excepted. With `card`, only those that card's agents or app commands started
 * (`card-mark.ts`): the folder stays, and what else runs there is the owner's or another card's.
 * Returns the process IDs it ended. Best effort: a machine that does not tell (a process of another
 * user) keeps those.
 */
export async function endProcessesIn(path: string, card?: string): Promise<number[]> {
  const there = remote(path);
  if (there) {
    // the folder as the host's links resolve it, and the listing shell's own process to spare
    const listed = await there.host.run(`(cd ${sh(there.path)} 2>/dev/null && pwd -P); echo "--- self $$"; ${POSIX_LIST}`, { cwd: '/', timeout: 30_000 });
    if (listed.code !== 0) return [];
    const parsed = listing(listed.stdout);
    if (!parsed) return [];
    const { real, self, all } = parsed;
    const pids = toEnd(all, [there.path, real], false, ownLine(all, self), card);
    if (pids.length) await there.host.run(endLine(pids), { timeout: 30_000 });
    return pids;
  }
  const windows = process.platform === 'win32';
  let born: number;
  let real: string;
  try {
    born = statSync(path).birthtimeMs;
    real = realpathSync.native(path);
  } catch {
    return [];
  }
  const all = await localProcesses(windows ? born - BORN_SLACK_MS : 0);
  // no machine runs nothing: `ps` is missing, or a sandbox refuses it
  if (!all.length) throw new Error('the machine does not list its processes');
  const pids = toEnd(all, [path, real], windows, ownLine(all, process.pid), card);
  if (!pids.length) return [];
  if (windows) {
    // the listing can take seconds, in which one may end and another program get its ID
    const ending = all.filter((p) => pids.includes(p.pid));
    const ended = windowsEnd(ending);
    // until then they hold the folder's files
    const left = () => ending.some((p) => ended.includes(p.pid) && runs(p.pid, p.started!));
    for (let waited = 0; waited < GRACE_MS && left(); waited += 25) await Bun.sleep(25);
    return ended;
  }
  await endPosix(pids);
  return pids;
}

/**
 * The processes on this machine; on Windows with their program, command line, working
 * directory and card, those started since `since` (ms since the epoch) first, the older ones as long as
 * time remains (`windows-processes.ts`).
 */
export async function localProcesses(since = 0): Promise<Running[]> {
  if (process.platform === 'win32') {
    const worker = new Worker(new URL('./windows-processes.ts', import.meta.url).href);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<Running[]>((done, fail) => {
        worker.onmessage = (e: MessageEvent<Running[]>) => done(e.data);
        worker.onerror = (e) => fail(new Error(e.message));
        worker.addEventListener('close', () => fail(new Error('the process listing ended without an answer')));
        // a listing that hangs (a read that never comes back) leaves the folder to go without it
        timer = setTimeout(() => fail(new Error(`the process listing took longer than ${WINDOWS_LIST_MS / 1000} s`)), WINDOWS_LIST_MS);
        // the older processes are read while there is time left to answer
        worker.postMessage({ since, until: Date.now() + WINDOWS_LIST_MS - 5000 });
      });
    } finally {
      clearTimeout(timer);
      worker.terminate();
    }
  }
  const r = await spawnOutput(['sh', '-c', POSIX_LIST], { cwd: '/', stdin: 'ignore', timeout: 30_000 });
  // a listing that never ran is no empty list
  if (r.code === NOT_STARTED) throw new Error(failureText(r));
  return parsePosix(r.stdout);
}

/**
 * `endPosix` as a shell line for a host. Each process is asked after by itself: a `kill` of several
 * fails in some shells once one of them is gone. A `sleep` that knows only whole seconds gets one.
 */
export const endLine = (pids: number[], grace = GRACE_MS) => {
  const all = pids.join(' ');
  return [
    `kill -TERM ${all} 2>/dev/null`,
    'waited=0',
    'while :; do',
    `  left=; for p in ${all}; do kill -0 "$p" 2>/dev/null && left="$left $p"; done`,
    `  if [ -z "$left" ] || [ "$waited" -ge ${grace} ]; then break; fi`,
    '  if sleep 0.1 2>/dev/null; then waited=$((waited + 100)); else sleep 1; waited=$((waited + 1000)); fi',
    'done',
    `[ -z "$left" ] || kill -KILL ${all} 2>/dev/null`,
    'true',
  ].join('\n');
};

async function endPosix(pids: number[]) {
  const signal = (pid: number, s: NodeJS.Signals | 0) => {
    try {
      process.kill(pid, s);
      return true;
    } catch {
      return false;
    }
  };
  for (const pid of pids) signal(pid, 'SIGTERM');
  for (let waited = 0; waited < GRACE_MS && pids.some((p) => signal(p, 0)); waited += 100) await Bun.sleep(100);
  for (const pid of pids) signal(pid, 'SIGKILL');
}

/**
 * The cards of macOS's processes (`Running.card`), for the process IDs given: the kernel's copy of
 * each one's arguments and environment (`KERN_PROCARGS2`), "<pid> <card>" a line, "<pid> ?" where it
 * leaves out the environment. `ps -E` reads the same, but loses the environment of a program that
 * changed its title (Next's dev server), whose arguments then no longer count as many as it started with.
 */
const MAC_CARDS = String.raw`for my $p (@ARGV) { my $b = "\0" x 1048576; my $n = pack("Q", 1048576); next if syscall(202, pack("i3", 1, 49, $p), 3, $b, $n, 0, 0); $b = substr($b, 0, unpack("Q", $n)); if ($b =~ /.*\0${CARD_VAR}=([^\0\r\n]+)/s) { print "$p $1\n" } elsif ($b !~ /\0[A-Za-z_]\w*=/) { print "$p ?\n" } }`;

/**
 * Lists the processes on a POSIX machine: their command lines from `ps`; working directories and
 * programs from `/proc` (Linux), or from `lsof` and `ps` (macOS: its `comm` is the program's path),
 * and the cards they run for from `/proc` or the kernel (`MAC_CARDS`; `ps` on a Mac without Perl), in one call each rather than one per process. `lsof` asks only for the user's own processes where
 * Obeya does not run as root: it could end no others, and it answers in half the time.
 */
export const POSIX_LIST = [
  'ps axww -o pid=,ppid=,args=',
  "echo '--- dirs'",
  'if [ -d /proc/self ]; then ls -l /proc/[0-9]*/cwd /proc/[0-9]*/exe 2>/dev/null',
  'elif [ "$(id -u)" = 0 ]; then lsof -nP -a -d cwd -Fpn 2>/dev/null',
  'else lsof -nP -a -d cwd -u "$(id -u)" -Fpn 2>/dev/null; fi',
  "[ -d /proc/self ] || { echo '--- programs'; ps ax -o pid=,comm=; }",
  "echo '--- cards'",
  `if [ -d /proc/self ]; then grep -az '^${CARD_VAR}=' /proc/[0-9]*/environ /dev/null 2>/dev/null | tr '\\0' '\\n'`,
  `elif [ -x /usr/bin/perl ]; then ps ax -o pid= | xargs /usr/bin/perl -e ${sh(MAC_CARDS)}`,
  String.raw`else ps axEww -o pid=,args= | sed -n 's/^ *\([0-9]*\) .* ${CARD_VAR}=\([^ ]*\).*/\1 \2/p'; fi`,
  'true',
].join('; ');

/** What a host's listing printed (`endProcessesIn`): the folder as its links resolve it, the listing shell's process, and the processes. */
export function listing(out: string): { real: string; self: number; all: Running[] } | null {
  // the line of its own: the listing's command line, in `ps`, names it again
  const at = /^--- self (\d+)$/m.exec(out);
  if (!at) return null;
  return { real: out.slice(0, at.index).trim(), self: Number(at[1]), all: parsePosix(out.slice(at.index + at[0].length + 1)) };
}

const LINUX_CARD = new RegExp(`^/proc/(\\d+)/environ:${CARD_VAR}=(.+)$`);

export function parsePosix(out: string): Running[] {
  // each section begins on a line of its own (the listing's own command line, in `ps`, names them too)
  const [listed = '', rest = ''] = out.split(/^--- dirs$/m);
  const [found = '', cards = ''] = rest.split(/^--- cards$/m);
  const [dirs = '', programs = ''] = found.split(/^--- programs$/m);
  const all = new Map<number, Running>();
  for (const line of listed.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
    if (m) all.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), exe: '', cmd: m[3]!.trim(), cwd: '', card: '' });
  }
  let pid = 0;
  for (const line of dirs.split('\n')) {
    // `ls -l` of /proc: "… /proc/123/cwd -> /the/folder"
    const link = /\/proc\/(\d+)\/(cwd|exe) -> (.*)$/.exec(line);
    if (link) {
      const p = all.get(Number(link[1]));
      if (p) p[link[2] as 'cwd' | 'exe'] = link[3]!.replace(/ \(deleted\)$/, '');
      continue;
    }
    // `lsof -Fpn`: "p123", then "n/the/folder"
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n')) {
      const p = all.get(pid);
      if (p) p.cwd = line.slice(1);
    }
  }
  // macOS's `ps -o comm`: "  123 /the/program"
  for (const line of programs.split('\n')) {
    const m = /^\s*(\d+)\s(.*)$/.exec(line);
    const p = m && all.get(Number(m[1]));
    if (p && m[2]!.trim().startsWith('/')) p.exe = m[2]!.trim();
  }
  for (const line of cards.split('\n')) {
    // Linux: "/proc/123/environ:OBEYA_CARD=<card>"; macOS: "123 <card>", "123 ?" where it does not tell
    const m = LINUX_CARD.exec(line) ?? /^(\d+) (.+)$/.exec(line);
    const p = m && all.get(Number(m[1]));
    if (p) p.card = m[2] === '?' ? null : m[2]!;
  }
  return [...all.values()];
}
