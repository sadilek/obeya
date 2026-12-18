// Background CPU scheduling for demo work (encoding, voice synthesis, scratch Obeyas): yields to
// the owner's conversation mode (Parakeet, Kokoro) and browser while demos render. Plain Node with
// type stripping, like the skills that import it.

import {
  spawnSync,
  type SpawnSyncOptions,
  type SpawnSyncOptionsWithBufferEncoding,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

/** The `nice` program on macOS and Linux, null where there is none (and on Windows). */
export const NICE = process.platform === 'win32' ? null : (['/usr/bin/nice', '/bin/nice'].find((p) => fs.existsSync(p)) ?? null);

/**
 * macOS `taskpolicy`: clamps a process tree to Utility QoS (`-c utility`), so Apple Silicon
 * schedules background demo and scratch work off the performance cores whenever the owner's
 * conversation mode needs them. Unlike `-b` (`PRIO_DARWIN_BG`), `-c utility` works inside sandboxes
 * and keeps ffmpeg and scratch voices fast (~1.5× idle rather than ~17×).
 */
export const TASKPOLICY = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy') ? '/usr/sbin/taskpolicy' : null;

/**
 * Scheduling priority for background demo and scratch processes (as `os.setPriority` takes it):
 * - Windows: below-normal priority class (10), inherited by children;
 * - macOS: nice 5 alongside `taskpolicy -c utility` (already met inside workers, avoiding redundant
 *   `setpriority` calls inside sandboxes);
 * - Linux: nice 10, below agents' nice 5 (~9:1 CPU share to nice 0, ~3:1 to nice 5).
 */
export const BACKGROUND_PRIORITY = process.platform === 'win32' ? os.constants.priority.PRIORITY_BELOW_NORMAL : process.platform === 'darwin' ? 5 : 10;

export interface BackgroundOptions {
  platform?: string;
  nice?: string | null;
  taskpolicy?: string | null;
  current?: number;
}

/**
 * `argv` started with background CPU priority from its first instruction on: `taskpolicy -c utility`
 * (and `nice` where not already at nice 5) on macOS, `nice` to nice 10 on Linux, unchanged on
 * Windows (where priority is set on the process via `os.setPriority`). Both `nice` and `taskpolicy`
 * `exec` the target program in place, keeping its PID.
 */
export function backgroundArgv(argv: string[], o: BackgroundOptions = {}): string[] {
  const platform = o.platform ?? process.platform;
  if (platform === 'win32') return argv;
  const nice = o.nice !== undefined ? o.nice : NICE;
  const taskpolicy = o.taskpolicy !== undefined ? o.taskpolicy : TASKPOLICY;
  const current = o.current ?? safeGetPriority() ?? 0;
  if (platform === 'darwin') {
    const clamped = taskpolicy && argv[0] !== taskpolicy ? [taskpolicy, '-c', 'utility', ...argv] : argv;
    const by = 5 - current;
    return nice && by > 0 ? [nice, '-n', String(by), ...clamped] : clamped;
  }
  const by = 10 - current;
  return nice && by > 0 ? [nice, '-n', String(by), ...argv] : argv;
}

function safeGetPriority(): number | undefined {
  try {
    return os.getPriority();
  } catch {
    return undefined;
  }
}

function safeSetPriority(priority: number) {
  try {
    os.setPriority(process.pid, priority);
  } catch {
    // not allowed to change priority
  }
}

/**
 * Runs `cmd` synchronously with background CPU priority (`backgroundArgv` on macOS/Linux; on Windows
 * lowers this process to `PRIORITY_BELOW_NORMAL` for the duration of the spawn so the child inherits
 * it from its first instruction, then restores the previous priority).
 */
export function runBackgroundSync(cmd: string, args: string[], opts: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string>;
export function runBackgroundSync(cmd: string, args: string[], opts?: SpawnSyncOptionsWithBufferEncoding): SpawnSyncReturns<Buffer>;
export function runBackgroundSync(cmd: string, args: string[], opts?: SpawnSyncOptions): SpawnSyncReturns<string | Buffer>;
export function runBackgroundSync(cmd: string, args: string[], opts?: SpawnSyncOptions): SpawnSyncReturns<string | Buffer> {
  if (process.platform === 'win32') {
    const before = safeGetPriority();
    const lowered = before !== undefined && before < BACKGROUND_PRIORITY;
    if (lowered) safeSetPriority(BACKGROUND_PRIORITY);
    try {
      return spawnSync(cmd, args, opts);
    } finally {
      if (lowered) safeSetPriority(before);
    }
  }
  const [program, ...rest] = backgroundArgv([cmd, ...args]);
  return spawnSync(program!, rest, opts);
}
