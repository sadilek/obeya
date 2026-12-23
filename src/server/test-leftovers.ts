// What test runs that were cut off left (Obeya restarting stops its workers' test runs): their
// temporary directories, and the programs they started, which run on for days (a server of a test,
// a browser). The preload of the next run (`test-setup.ts`) runs this as a script of its own, and
// only where there is something to clear, so that listing the processes costs no other run anything:
//
//   bun src/server/test-leftovers.ts     clears the runs in the temporary directory whose process is gone

import { readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { alive, isMain } from '../../plugin/lib/process.ts';
import { descendants, localProcesses, ownLine, type Running, toEnd } from './folder-processes';
import { windowsEnd } from './windows-processes';

/** What the name of a run's directory begins with; the run's process ID follows. */
export const RUN = 'obeya-test-';

/** The directories in `tmp` of runs whose process is gone. */
export function deadRuns(tmp = tmpdir()): string[] {
  return readdirSync(tmp)
    .filter((name) => {
      const pid = Number(name.startsWith(RUN) && name.slice(RUN.length).split('-')[0]);
      return pid && !alive(pid);
    })
    .map((name) => join(tmp, name));
}

/** Whether `p` is a browser whose profile lies in one of `dirs`: a run starts it from the checkout, so nothing else ties it to them. */
function browserOf(p: Running, dirs: string[]): boolean {
  const profile = /--user-data-dir="?(.*)/.exec(p.cmd)?.[1];
  return !!profile && dirs.some((d) => profile.startsWith(d + sep));
}

/**
 * Ends what still runs from `dirs`, with what it started, and returns it. Killed at once: nobody
 * needs it to end in order, and a browser that was stopped hears no SIGTERM. Throws where the
 * machine does not list its processes (a sandbox that refuses `ps`).
 */
async function endIn(dirs: string[]): Promise<Running[]> {
  const all = await localProcesses();
  if (!all.length) throw new Error('the machine does not list its processes');
  // the temporary directory as its links lead to it too (macOS: /var is /private/var)
  const tmp = realpathSync.native(tmpdir());
  const paths = dirs.flatMap((d) => [d, join(tmp, basename(d))]);
  const spared = ownLine(all, process.pid);
  const browsers = all.filter((p) => !spared.has(p.pid) && browserOf(p, paths)).map((p) => p.pid);
  const pids = new Set([...toEnd(all, paths, process.platform === 'win32', spared), ...browsers, ...descendants(all, browsers)]);
  const ending = all.filter((p) => pids.has(p.pid));
  if (process.platform === 'win32') {
    const ended = windowsEnd(ending);
    return ending.filter((p) => ended.includes(p.pid));
  }
  return ending.filter((p) => {
    try {
      return process.kill(p.pid, 'SIGKILL');
    } catch {
      // it ended with its parent
      return false;
    }
  });
}

/** Removes `dir`; whether it could. */
function removed(dir: string): boolean {
  try {
    rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

if (isMain(import.meta.filename)) {
  const dirs = deadRuns();
  try {
    const ended = dirs.length ? await endIn(dirs) : [];
    if (ended.length) console.error(`Ended what test runs that were cut off left running:\n${ended.map((p) => `  ${p.pid} ${p.cmd.replace(/\s+/g, ' ').slice(0, 150)}`).join('\n')}`);
    // on Windows, one just ended holds its directory a moment longer; what it still holds after that, a later run removes
    const until = Date.now() + (ended.length ? 5000 : 0);
    for (const dir of dirs) while (!removed(dir) && Date.now() < until) Bun.sleepSync(50);
  } catch (e) {
    // the directories stay: they are what tells a later run which processes these are
    console.error(`What test runs that were cut off left running stays, with their directories: ${e instanceof Error ? e.message : e}`);
  }
}
