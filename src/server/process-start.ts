// Whether a process met earlier still runs, told by its number together with when it started: the
// number alone comes again, on Windows within seconds of the process's end while many start
// (design: Running Obeya, Scratch Obeyas).

import { spawnSync } from 'node:child_process';
import { alive } from '../../plugin/lib/process.ts';
import { windowsStarted } from './windows-processes';

/**
 * Whether the process that had the number `pid` at the time `at` (ms since the epoch) still runs.
 * One with the number that started after `at` is another program.
 */
export function runs(pid: number, at: number): boolean {
  if (!alive(pid)) return false;
  const started = startOf(pid);
  return started !== undefined && started <= at;
}

/** When process `pid` started (ms since the epoch; on macOS and Linux up to a second early, and by what asking took), unless it is gone or not ours to look at. */
export function startOf(pid: number): number | undefined {
  // asked of Windows itself: PowerShell takes 0.4 s for it, seconds on a busy machine, and where it fails a running server would count as gone
  if (process.platform === 'win32') return windowsStarted(pid);
  // before the question: a busy machine takes a while to pass on the answer, which would make the process younger than it is
  const asked = Date.now();
  // the time since it started as [[dd-]hh:]mm:ss, which macOS and Linux both give
  const r = spawnSync('ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8' });
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(r.stdout ?? '');
  if (r.status !== 0 || !m) return undefined;
  const [days, hours, minutes, seconds] = m.slice(1).map((n) => Number(n ?? 0));
  // whole seconds, so it may have run for almost one more
  return asked - (((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds! + 1) * 1000;
}
