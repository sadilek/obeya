// The scratch Obeyas' processes and ports, for scripts/scratch-obeya.ts: which port a staging takes,
// whether a scratch dir's server runs, stopping it with what it started, and the sweep of those
// whose code does not end them by itself.

import { appendFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { commandWords, descendants, localProcesses, type Running } from '../../src/server/folder-processes';
import { runs, startOf } from '../../src/server/process-start';
import { findTailscale, type NamedEntry, Tailscale } from '../../src/server/tailscale';
import { windowsEnd, windowsProcesses } from '../../src/server/windows-processes';
import { alive, machineScratchBase, ROOT, scratchBase, scratchDir, scratchPortIn, script } from '../common';

const { fail } = script('scratch-obeya');

/**
 * A port for a scratch Obeya staged without one. Staging afresh from the same stage file and code
 * stops the scratch Obeya staged from them before (the one in `givenDir`, if given) and takes its
 * port again; else the first from 4480 up that nothing listens on, whose scratch dir no running
 * server holds and that no other staging has claimed meanwhile (its server does not listen yet).
 */
export async function pickPort(givenDir: string | undefined, from: unknown): Promise<number> {
  const earlier = givenDir ? resolve(givenDir) : stagedBefore(from);
  const was = earlier ? stagedIn(earlier)?.port : undefined;
  // before its server lets go of it: another staging looking for a port would take it meanwhile
  const kept = was !== undefined && (await reserve(was));
  if (earlier && !stop(earlier)) console.error(`scratch-obeya: the server of ${earlier} (process ${pidIn(earlier)}) still runs after the stop`);
  for (const p of new Set([...(was ? [was] : []), ...Array.from({ length: 500 }, (_, i) => 4480 + i)])) {
    if (p === 4417 || serverIn(scratchDir(p)) || !((p === was && kept) || claim(p))) continue;
    if (await (p === was ? freed(p) : free(p))) {
      // one whose port went to another meanwhile leaves no dir behind
      if (earlier && !givenDir && earlier !== scratchDir(p)) rmSync(earlier, { recursive: true, force: true });
      return p;
    }
    letGo(p);
  }
  return fail('no free port from 4480 to 4979');
}

/** The scratch dir staged from `from` before by this checkout; another checkout's stays, staged from the same file or not. */
export function stagedBefore(from: unknown): string | undefined {
  const me = currentCheckout();
  return scratchDirs().find((d) => {
    const s = stagedIn(d);
    if (JSON.stringify(s?.from) !== JSON.stringify(from)) return false;
    const owner = ownerOf(d, s);
    return !owner || sameCheckout(owner, me);
  });
}

/** The scratch dirs there are, by their names, ordered by port. */
export function scratchDirs() {
  try {
    return readdirSync(scratchBase())
      .map((n) => join(scratchBase(), n))
      .filter((d) => scratchPortIn(d) !== undefined && d === scratchDir(scratchPortIn(d)!))
      .sort((a, b) => scratchPortIn(a)! - scratchPortIn(b)!);
  } catch {
    return [];
  }
}

/** `path` with symlinks resolved where it still exists, else resolved lexically. */
export function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** The canonical path of the checkout this script runs from. */
export function currentCheckout(): string {
  return canonicalPath(ROOT);
}

/** Whether two checkout paths name the same worktree. */
export function sameCheckout(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const ca = canonicalPath(a);
  const cb = canonicalPath(b);
  return process.platform === 'win32' ? ca.toLowerCase() === cb.toLowerCase() : ca === cb;
}

/** What a staging prints, also kept in <dir>/staged.json. */
export type Staged = {
  url: string;
  port: number;
  dir: string;
  canvas?: string;
  repo?: string;
  pid: number;
  log: string;
  checkout?: string;
  from: { stage: string; code?: string };
  endsItself: boolean;
  cards: Record<string, string>;
  canvasOf?: Record<string, string>;
  record?: string;
  replay?: string;
};

/** One entry printed by `--list` for a running scratch Obeya. */
export type Listed = {
  port: number;
  pid: number;
  stage: string | null;
  checkout: string | null;
  mine: boolean;
  from: Staged['from'] | null;
  url: string;
};

/** Where the card of `key` keeps its HTML artifact in the scratch Obeya of `d`. */
export const artifactDir = (d: string, key: string) => join(d, 'artifacts', key);

/** The staged.json of the scratch dir `d`, if there is one. */
export function stagedIn(d: string): Staged | undefined {
  try {
    return JSON.parse(readFileSync(join(d, 'staged.json'), 'utf8')) as Staged;
  } catch {
    return undefined;
  }
}

/** The checkout that staged the scratch Obeya in `d`, from staged.json or launch.json's OBEYA_SCRATCH. */
export function ownerOf(d: string, staged: Staged | undefined = stagedIn(d)): string | undefined {
  if (staged?.checkout) return staged.checkout;
  try {
    const launch = JSON.parse(readFileSync(join(d, 'launch.json'), 'utf8')) as { env?: { OBEYA_SCRATCH?: string } };
    return typeof launch?.env?.OBEYA_SCRATCH === 'string' ? launch.env.OBEYA_SCRATCH : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Refusal message when `d` belongs to another checkout than this one and `force` is not set;
 * undefined when this checkout owns `d`, `d` has no recorded owner, or `force` overrides it.
 */
export function foreignOwnerMessage(d: string, port: number, action: 'stopped' | 'restarted', force = false): string | undefined {
  if (force) return undefined;
  const staged = stagedIn(d);
  const owner = ownerOf(d, staged);
  if (!owner || sameCheckout(owner, currentCheckout())) return undefined;
  const stage = staged?.from?.stage;
  return `port ${port} is the scratch Obeya of ${owner}${stage ? ` (stage ${stage})` : ''}; not ${action} (pass --force to override)`;
}

/** Running scratch Obeyas (skipping stale or unreadable dirs), optionally limited to this checkout. */
export function listRunning(options: { mine?: boolean; dir?: string } = {}): Listed[] {
  const me = currentCheckout();
  const dirs = options.dir ? [resolve(options.dir)] : scratchDirs();
  const running: Listed[] = [];
  for (const d of dirs) {
    const pid = serverIn(d);
    if (!pid) continue;
    const staged = stagedIn(d);
    if (!staged) continue;
    const owner = ownerOf(d, staged);
    const mine = sameCheckout(owner, me);
    if (options.mine && !mine) continue;
    const port = typeof staged.port === 'number' ? staged.port : scratchPortIn(d);
    if (port === undefined) continue;
    running.push({
      port,
      pid,
      stage: staged.from?.stage ?? null,
      checkout: owner ?? null,
      mine,
      from: staged.from ?? null,
      url: staged.url,
    });
  }
  return running;
}

export function pidIn(d: string) {
  return pidOf(join(d, 'server.pid'));
}

function pidOf(file: string) {
  try {
    return Number(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * The process number of the scratch server of `d`, while it runs. The server started right before
 * server.pid was written; a scratch dir outlives a reboot, so by now the number may be another program's.
 */
export function serverIn(d: string) {
  return serverOf(d)?.pid;
}

/**
 * The scratch server of `d`, while it runs, with the time it had started by (ms since the epoch).
 * Throws where the system does not tell (`runs`): taken for gone, it would run on after a `--stop`
 * that said nothing.
 */
function serverOf(d: string) {
  const file = join(d, 'server.pid');
  const pid = pidOf(file);
  // a second for the file time's precision
  const by = (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) + 1000;
  return pid && runs(pid, by) ? { pid, by } : undefined;
}

/** Beside the machine's scratch dirs wherever this one's lie: two stagings must not take one port. */
function claimOf(p: number) {
  return join(machineScratchBase(), `obeya-scratch-${p}.claim`);
}

/** Claims port `p` for this staging until it ends, unless another staging that still runs has. */
function claim(p: number): boolean {
  mkdirSync(machineScratchBase(), { recursive: true });
  // linked in whole, so that another staging never reads a claim without its pid
  const mine = `${claimOf(p)}.${process.pid}`;
  writeFileSync(mine, String(process.pid));
  try {
    for (let i = 0; i < 3; i++)
      try {
        linkSync(mine, claimOf(p));
        process.on('exit', () => letGo(p));
        return true;
      } catch {
        const holder = pidOf(claimOf(p));
        if (holder && alive(holder)) return false;
        // a staging that was killed left it; one that let go of the port meanwhile left none
        if (holder) dropLeft(p, holder);
      }
    return false;
  } finally {
    rmSync(mine, { force: true });
  }
}

/** Removes the claim that `holder`, which is gone, left on port `p`: moved aside first, as another staging may have removed it and claimed the port meanwhile, whose claim goes back. */
function dropLeft(p: number, holder: number) {
  const aside = `${claimOf(p)}.${process.pid}.left`;
  try {
    renameSync(claimOf(p), aside);
    if (pidOf(aside) !== holder) linkSync(aside, claimOf(p));
  } catch {
    // gone already, or claimed anew
  }
  rmSync(aside, { force: true });
}

/** Gives up this staging's claim of port `p`; one another staging made since stays. */
export function letGo(p: number) {
  try {
    if (pidOf(claimOf(p)) === process.pid) rmSync(claimOf(p), { force: true, maxRetries: 5, retryDelay: 20 });
  } catch {
    // gone or held briefly on Windows: dropLeft removes it once this process has ended
  }
}

/**
 * Claims port `p`, known beforehand, so that no staging without a port picks it before this one's
 * server listens. Another that only looks whether `p` is free holds it for a moment; a claim that
 * lasts is not waited for longer, as whatever answers on the port is looked for anyway. Whether it
 * got the claim.
 */
export async function reserve(p: number) {
  for (const end = Date.now() + 2000; !claim(p); await Bun.sleep(20)) if (Date.now() >= end) return false;
  return true;
}

/** Whether port `p` of a server just stopped is free within a few seconds: Windows lets go of it a moment after the process is gone, later on a busy machine. */
export async function freed(p: number) {
  for (const end = Date.now() + 5000; ; await Bun.sleep(100)) {
    if (await free(p)) return true;
    if (Date.now() > end) return false;
  }
}

/** Whether a server could listen on port `p` of the loopback and nothing answers there (one listening on every address, say). */
async function free(p: number) {
  try {
    await Bun.serve({ port: p, hostname: '127.0.0.1', fetch: () => new Response() }).stop(true);
  } catch {
    return false;
  }
  const answers = await Bun.connect({ hostname: '127.0.0.1', port: p, socket: { data() {} } }).then(
    (s) => (s.end(), true),
    () => false,
  );
  return !answers;
}

/** Ends the scratch Obeya that `dir` belongs to, and what it started, if it still runs; false if its server outlives the stop. */
export function stop(d: string) {
  const gone = stopServer(d);
  // one that was killed left its `tailscale serve` entry, which would serve whatever takes the port next
  const served = join(d, 'home', 'tailscale-serve.json');
  if (existsSync(served)) {
    const tailscale = findTailscale();
    const entry = JSON.parse(readFileSync(served, 'utf8')) as NamedEntry;
    if (tailscale) new Tailscale(tailscale).unserveSync(entry);
    rmSync(served, { force: true });
  }
  return gone;
}

/** Ends the scratch server of `d` with its process group (its tree on Windows); whether it is gone then. */
function stopServer(d: string) {
  const server = serverOf(d);
  if (!server) return true;
  if (process.platform === 'win32') stopTree(server.pid, server.by);
  else end(-server.pid);
  return serverIn(d) !== server.pid;
}

/**
 * Windows has no process groups to signal: ends the process tree of the process that had the number
 * `pid` at the time `by` (ms since the epoch), if it still runs, and waits until it is gone and lets
 * go of its files. Forcefully, as a console process without a window ends no other way. Not with
 * `taskkill`, which takes the number alone: by the time it runs, that may be another program's.
 */
function stopTree(pid: number, by: number) {
  // who started whom, without what each runs, which takes long to read
  const all = windowsProcesses(Infinity, 0);
  const root = all.find((p) => p.pid === pid);
  if (root?.started === undefined || root.started > by) return;
  const below = descendants(all, [pid]);
  // this process itself, should an agent of that server run it, sees the stop through
  below.delete(process.pid);
  windowsEnd([root, ...all.filter((p) => below.has(p.pid))]);
  for (let i = 0; i < 50 && runs(pid, by); i++) Bun.sleepSync(100);
}

/**
 * Stops the scratch Obeyas from code that does not end them by itself (from before it did, or
 * --code of such a commit, or started by hand on a scratch dir): those whose working directory is
 * gone (the workspace they ran from), and those running for more than 12 hours. Runs in the
 * background of every staging; says what it stopped in obeya-scratch-sweep.log beside the dirs.
 */
export async function sweep() {
  // how long one may run before it is stopped (design: Scratch Obeyas): it cannot tell when it was last used, and a take stages afresh
  const UNTOLD_MS = 12 * 3600_000;
  const all = await localProcesses();
  const isServer = (cmd: string) => commandWords(cmd).some((w) => /(^|[\\/])src[\\/]server[\\/]main\.ts$/.test(w));
  const staged = new Map(scratchDirs().map((d) => [serverIn(d), d] as const).filter(([pid]) => pid !== undefined));
  // with a folder of its own for the scratch dirs, only the servers of dirs in it
  const own = process.env.OBEYA_SCRATCH_BASE;
  const servers = all.filter((p) => staged.has(p.pid) || (isServer(p.cmd) && scratchPortIn(`${p.cmd} ${p.cwd}`) !== undefined && (!own || `${p.cmd} ${p.cwd}`.includes(own))));
  const lines: string[] = [];
  for (const p of servers) {
    // a supervised server's child goes with its supervisor
    if (servers.some((q) => q.pid === p.ppid)) continue;
    const d = staged.get(p.pid) ?? scratchDir(scratchPortIn(`${p.cmd} ${p.cwd}`)!);
    if (staged.get(p.pid) && stagedIn(d)?.endsItself) continue;
    // the listing's, where it tells: the number may be another program's by now
    const started = p.started ?? startOf(p.pid);
    const why = p.cwd && !existsSync(p.cwd) ? `${p.cwd}, which it ran from, is gone` : started !== undefined && Date.now() - started > UNTOLD_MS ? `it ran for ${Math.round((Date.now() - started) / 3600_000)} hours` : null;
    if (!why) continue;
    const below = descendants(all, [p.pid]);
    // Windows may have given the number of one that ended since the listing to another program
    const stopListed = (q: Running) => (process.platform !== 'win32' ? end(q.pid) : q.started !== undefined && stopTree(q.pid, q.started));
    if (staged.get(p.pid)) stop(d);
    else stopListed(p);
    // what it started that did not end with it (a sidecar of its own, an agent)
    for (const q of all) if (below.has(q.pid) && q.pid !== p.pid && alive(q.pid)) stopListed(q);
    lines.push(`${new Date().toISOString()} stopped the scratch Obeya of ${d} (process ${p.pid}): ${why}`);
  }
  if (lines.length) appendFileSync(join(scratchBase(), 'obeya-scratch-sweep.log'), `${lines.join('\n')}\n`);
}

/**
 * Ends process `pid` as Ctrl-C twice ends Obeya, `target` its group (`-pid`) or itself: SIGTERM,
 * again after 1.5 s (Obeya waits for workers in the middle of a turn, and an idle worker always
 * is; OBEYA_STOP_GRACE_MS sets another time), SIGKILL after 4 s; then waits up to 2 s for it to be gone.
 */
function end(target: number, pid = Math.abs(target)) {
  const STEP_MS = 25;
  const signal = (s: NodeJS.Signals) => {
    try {
      process.kill(target, s);
      return true;
    } catch {
      return false;
    }
  };
  /** Whether it is gone within `ms`. */
  const goneIn = (ms: number) => {
    for (const until = performance.now() + ms; alive(pid); Bun.sleepSync(STEP_MS)) if (performance.now() >= until) return false;
    return true;
  };
  const grace = Number(process.env.OBEYA_STOP_GRACE_MS ?? 1500);
  if (!signal('SIGTERM')) return;
  if (!goneIn(grace)) {
    signal('SIGTERM');
    goneIn(4000 - grace);
  }
  // a group's other processes too, should its first have ended
  if (target < 0 || alive(pid)) signal('SIGKILL');
  goneIn(2000);
}
