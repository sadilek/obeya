// Whose program listens on a port of a workspace's machine: a card's app counts as the card's, and
// opens for the owner, only where what listens there is a program of that card's, one that its
// agent started (`card-mark.ts`) or that runs from its workspace, or a container of either. An agent
// names any address as its app's; without this, Obeya would open, probe and pass on to the phone
// whatever answers there: another card's app, a service of the owner's, Obeya itself.

import { realpathSync } from 'node:fs';
import { CARD_VAR } from './card-mark';
import { ancestry, descendants, localProcesses, parsePosix, POSIX_LIST, programName, type Running, runsFrom, startersOf } from './folder-processes';
import { remote, sh } from './hosts';
import { spawnOutput } from './spawn';

/** Whose the listener on a port is: the card's, another's (`by`: what, where it can be told), or there is none. */
export type Listener = { state: 'own' } | { state: 'other'; by?: string } | { state: 'none' };

/** The label of a container that names the card it runs for. */
export const CARD_LABEL = 'obeya.card';

const TIMEOUT_MS = 20_000;
/** How long a listener found to be a card's counts as it while the same processes listen, without listing them all again. */
const KNOWN_MS = 60_000;

/** How often the processes are listed at most while the listing does not tell a listener's card, and how long after one another. */
const LOOKS = 3;
const LOOK_AGAIN_MS = 250;

/** The loopback addresses and those that stand for every address, as `/proc/net/tcp` writes them: what `localhost` reaches. */
const LINUX_LOCAL = '(00000000|[0-9A-F]{6}7F|0{32}|0{24}01000000|0{16}FFFF0000(00000000|[0-9A-F]{6}7F))';

/** What lists the processes listening on `port` here: on Linux `socket <inode>` for each that listens and `pid <id> <inode>` for each whose process the machine names. */
const posixListeners = (port: number) => {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  return [
    'if [ -d /proc/self ]; then',
    `  ids=$(cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | grep -E '^ *[0-9]+: ${LINUX_LOCAL}:${hex} [0-9A-F]+:0000 0A ' | awk '{print $10}' | sort -u)`,
    '  if [ -n "$ids" ]; then',
    `    printf 'socket %s\\n' $ids`,
    `    ls -l /proc/[0-9]*/fd 2>/dev/null | grep -E "^/proc/|socket:\\[($(echo $ids | tr ' ' '|'))\\]" | awk -F/ '/^\\/proc\\//{p=$3;next}{i=$0;sub(/.*socket:\\[/,"",i);sub(/\\].*/,"",i);print "pid " p " " i}' | sort -u`,
    '  fi',
    'else',
    `  lsof -nP -iTCP:${port} -sTCP:LISTEN -Fpn 2>/dev/null`,
    'fi',
    'true',
  ].join('\n');
};

/** Who listens on a port: the processes the machine names, and whether something listens that it names none for (a container's, another user's). */
export interface Listeners {
  pids: number[];
  unnamed: boolean;
}

const sorted = (pids: Set<number>) => [...pids].sort((a, b) => a - b);

/** The listeners `posixListeners` lists. */
export function parseListeners(out: string): Listeners {
  const pids = new Set<number>();
  const unnamed = new Set<string>();
  const named = new Set<string>();
  let pid = 0;
  for (const line of out.split('\n')) {
    const said = /^pid (\d+) (\d+)$/.exec(line);
    if (said) {
      pids.add(Number(said[1]));
      named.add(said[2]!);
    } else if (/^socket \d+$/.test(line)) unnamed.add(line.slice('socket '.length));
    // `lsof -Fpn`: "p123", then "n127.0.0.1:5173" for each socket; one on another address of the machine's is not what localhost reaches
    else if (/^p\d+$/.test(line)) pid = Number(line.slice(1));
    else if (/^n(\*|127\.[\d.]+|\[::1?\]|\[::ffff:127\.[\d.]+\]):\d+$/.test(line)) pids.add(pid);
  }
  return { pids: sorted(pids), unnamed: [...unnamed].some((s) => !named.has(s)) };
}

/** As `parseListeners`, of what `netstat -ano` prints on Windows: a listening row's far end is `0.0.0.0:0` or `[::]:0`, in any language. */
export function parseNetstat(out: string, port: number): Listeners {
  const pids = new Set<number>();
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(0\.0\.0\.0|127\.[\d.]+|\[::1?\]):(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S.*?\s(\d+)\s*$/.exec(line);
    if (m && Number(m[2]) === port) pids.add(Number(m[3]));
  }
  return { pids: sorted(pids), unnamed: false };
}

/** Whether the process `pid` is `card`'s: one its agent or app command started, or that runs from the folder at `dirs`, or that such a one started. `spared`: what no card started (Obeya itself). */
export function ofCard(all: Running[], pid: number, card: string, dirs: string[], windows: boolean, spared: Set<number>): boolean {
  const byId = new Map(all.map((p) => [p.pid, p]));
  for (const p of ancestry(byId, pid)) {
    if (spared.has(p.pid)) return false;
    if (p.card === card || runsFrom(p, dirs, windows)) return true;
    // one that does not tell its card (macOS's own programs) but started something of the card's is the card's
    if (p.card === null && [...descendants(all, [p.pid])].some((d) => byId.get(d)?.card === card)) return true;
  }
  return false;
}

/** Whether the process `pid`, or one up its line, is one whose card the listing could not tell: it may yet be the card's. */
export function untold(all: Running[], pid: number, spared: Set<number>): boolean {
  for (const p of ancestry(new Map(all.map((q) => [q.pid, q])), pid)) {
    if (spared.has(p.pid)) return false;
    if (p.card === null) return true;
  }
  return false;
}

/** The containers publishing a port, as `docker inspect` tells of them: their labels and mounts. */
interface Container {
  Labels?: Record<string, string> | null;
  Mounts?: { Type?: string; Source?: string }[] | null;
}

/** Whether the container is `card`'s: its label says so, it was started from the folder at `dirs` (Compose, a dev container), or has a folder there mounted. */
export function containerOfCard(c: Container, card: string, dirs: string[], windows = false): boolean {
  const norm = (s: string) => (windows ? s.replace(/\//g, '\\').toLowerCase() : s).replace(/[\\/]+$/, '');
  const inside = (s: string | undefined) => !!s && dirs.map(norm).some((d) => norm(s) === d || norm(s).startsWith(d + (windows ? '\\' : '/')));
  const l = c.Labels ?? {};
  return (
    l[CARD_LABEL] === card ||
    inside(l['com.docker.compose.project.working_dir']) ||
    inside(l['devcontainer.local_folder']) ||
    (c.Mounts ?? []).some((m) => m.Type === 'bind' && inside(m.Source))
  );
}

const INSPECT = '{"Labels":{{json .Config.Labels}},"Mounts":{{json .Mounts}}}';

function parseContainers(out: string): Container[] {
  return out.split('\n').flatMap((line) => {
    try {
      return line.trim() ? [JSON.parse(line) as Container] : [];
    } catch {
      return [];
    }
  });
}

/** A machine's answers to what tells whose a listener is. */
export interface Machine {
  listeners(): Promise<Listeners>;
  /** Its processes, the folder as its links resolve it, and those no card started. */
  processes(): Promise<{ all: Running[]; dirs: string[]; spared: Set<number> }>;
  containers(): Promise<Container[]>;
  windows: boolean;
}

const here = (path: string, port: number): Machine => {
  const windows = process.platform === 'win32';
  const run = async (argv: string[]) => (await spawnOutput(argv, { cwd: process.platform === 'win32' ? undefined : '/', stdin: 'ignore', timeout: TIMEOUT_MS }).catch(() => null))?.stdout ?? '';
  return {
    windows,
    listeners: async () => (windows ? parseNetstat(await run(['netstat', '-ano']), port) : parseListeners(await run(['sh', '-c', posixListeners(port)]))),
    processes: async () => {
      const all = await localProcesses();
      // Obeya itself and what started it: no card's app, though a workspace may be the folder it runs from
      const spared = startersOf(all, process.pid);
      let real = path;
      try {
        real = realpathSync.native(path);
      } catch {}
      return { all, dirs: [path, real], spared };
    },
    containers: async () => {
      const program = Bun.which('docker') ?? Bun.which('podman');
      if (!program) return [];
      const ids = (await run([program, 'ps', '-q', '--filter', `publish=${port}`])).split(/\s+/).filter(Boolean);
      return ids.length ? parseContainers(await run([program, 'inspect', '--format', INSPECT, ...ids])) : [];
    },
  };
};

const there = ({ host, path }: NonNullable<ReturnType<typeof remote>>, port: number): Machine => {
  const run = async (command: string) => (await host.run(command, { cwd: '/', timeout: TIMEOUT_MS })).stdout;
  return {
    windows: false,
    listeners: async () => parseListeners(await run(posixListeners(port))),
    processes: async () => {
      const out = await run(`(cd ${sh(path)} 2>/dev/null && pwd -P); echo '--- listed'; ${POSIX_LIST}`);
      const [real = '', list = ''] = out.split(/^--- listed\n/m);
      return { all: parsePosix(list), dirs: [path, real.trim()].filter(Boolean), spared: new Set<number>() };
    },
    containers: async () =>
      parseContainers(await run(`d=$(command -v docker || command -v podman) && ids=$($d ps -q --filter publish=${port}) && [ -n "$ids" ] && $d inspect --format ${sh(INSPECT)} $ids; true`)),
  };
};

/** Listeners found to be a card's lately, by workspace, card and port: the processes they were, and when. */
const known = new Map<string, { pids: string; at: number }>();

/** Whose the listener on `port` is, on the machine of the workspace at `workspace` of `card`. */
export async function listenerOf(workspace: string, card: string, port: number): Promise<Listener> {
  const far = remote(workspace);
  return listenerOn(far ? there(far, port) : here(workspace, port), workspace, card, port);
}

/** As `listenerOf`, by what `machine` answers. */
export async function listenerOn(machine: Machine, workspace: string, card: string, port: number): Promise<Listener> {
  const { pids, unnamed } = await machine.listeners();
  const key = `${workspace}\n${card}\n${port}`;
  const was = known.get(key);
  // those a machine does not name (a container's, another user's) are looked at each time
  if (was && pids.length && !unnamed && was.pids === pids.join() && Date.now() - was.at < KNOWN_MS) return { state: 'own' };
  known.delete(key);
  // nothing of the machine's own listens: at most a container's port, which it may not show
  if (!pids.length && !unnamed && !(await machine.containers()).length) return { state: 'none' };
  let { all, dirs, spared } = await machine.processes();
  const notTheCards = () => pids.filter((p) => !ofCard(all, p, card, dirs, machine.windows, spared));
  let others = notTheCards();
  // Windows did not tell of a process whose it is, which may have been changing just then: no reason yet to take it for another's
  for (let i = 1; i < LOOKS && machine.windows && others.some((p) => untold(all, p, spared)); i++) {
    await Bun.sleep(LOOK_AGAIN_MS);
    ({ all, dirs, spared } = await machine.processes());
    others = notTheCards();
  }
  if (pids.length && !unnamed && !others.length) {
    if (known.size > 200) known.clear();
    known.set(key, { pids: pids.join(), at: Date.now() });
    return { state: 'own' };
  }
  // Docker listens for its containers: another user's process, or one of its own that no card started
  const containers = others.some((p) => spared.has(p)) ? [] : await machine.containers();
  if (containers.length && containers.every((c) => containerOfCard(c, card, dirs, machine.windows))) return { state: 'own' };
  const by = all.find((p) => p.pid === others[0]);
  return { state: 'other', ...(containers.length ? { by: 'a container' } : by ? { by: `${programName(by.exe || by.cmd.split(/\s+/)[0] || '')} (process ${by.pid})` } : {}) };
}

/** What a worker hears when the app it names is not its card's. */
export const notOwn = (l: Exclude<Listener, { state: 'own' }>, port: number): string =>
  l.state === 'none'
    ? `Not recorded: nothing listens on port ${port} on your workspace's machine. Give the address again once the app does.`
    : `Not recorded: what listens on port ${port}${l.by ? `, ${l.by},` : ''} neither runs from your workspace nor was started by you, so Obeya does not open it for the owner. Start the app yourself, on a port of its own. A container counts when it has your workspace mounted, is started by Compose from it, or carries the label ${CARD_LABEL}=$${CARD_VAR}.`;
