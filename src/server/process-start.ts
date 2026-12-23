// Whether a process met earlier still runs, told by its number together with when it started: the
// number alone comes again, on Windows within seconds of the process's end while many start
// (design: Running Obeya, Scratch Obeyas). The system is asked directly, never through a program:
// macOS starts `ps` in no sandbox that does not name it, and an agent's sandbox seldom does.

import { dlopen, FFIType, ptr } from 'bun:ffi';
import { readFileSync } from 'node:fs';
import { alive } from '../../plugin/lib/process.ts';
import { windowsStarted } from './windows-processes';

/**
 * Whether the process that had the number `pid` at the time `at` (ms since the epoch) still runs.
 * One with the number that started after `at` is another program. Throws where the system does not
 * tell when the process with the number started (`startOf`).
 */
export function runs(pid: number, at: number): boolean {
  const started = startOf(pid);
  return started !== undefined && started <= at;
}

/**
 * When process `pid` started (ms since the epoch; on Linux up to 30 ms early), undefined when none
 * has the number, or one of another user's that Windows or Linux keeps to itself: no program of
 * ours. Throws where one of ours may have it and the system does not tell its start: read as
 * "gone", that left running what a test or a stop was to end.
 */
export function startOf(pid: number): number | undefined {
  // Windows still tells of one that ended while another program holds on to it
  if (!alive(pid)) return undefined;
  const started = system.started(pid);
  if (started !== undefined) return started;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // on macOS a sandbox refuses this for every process outside it, whoever's it is
    if (process.platform !== 'darwin' || (error as NodeJS.ErrnoException).code !== 'EPERM') return undefined;
  }
  throw new Error(`Process ${pid} runs, but the system does not tell when it started, so whether it is the program meant is not known`);
}

const system = { started: { win32: windowsStarted, darwin: macStarted }[process.platform as string] ?? linuxStarted };

/** What asks the system, for a test in which that does not tell. */
export const forTests = system;

let sysctl: ReturnType<typeof loadSysctl> | undefined;
const loadSysctl = () =>
  dlopen('/usr/lib/libSystem.B.dylib', {
    sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
  }).symbols.sysctl;

/** `CTL_KERN`, `KERN_PROC`, `KERN_PROC_PID`: what `ps` reads too, and sandboxes let through (Codex's, the sandbox runtime's). */
const KERN_PROC_PID = [1, 14, 1];
/** `struct kinfo_proc` on 64-bit macOS: its size, and where the start (a `timeval`) and the process ID lie. */
const KINFO = { size: 648, seconds: 0, micros: 8, pid: 40 };

function macStarted(pid: number): number | undefined {
  sysctl ??= loadSysctl();
  const info = Buffer.alloc(KINFO.size);
  const size = new BigUint64Array([BigInt(KINFO.size)]);
  const failed = sysctl(ptr(new Int32Array([...KERN_PROC_PID, pid])), 4, ptr(info), ptr(size), null, 0);
  if (failed || size[0] !== BigInt(KINFO.size) || info.readInt32LE(KINFO.pid) !== pid) return undefined;
  // whole ms, as `Date.now()` gives them: one started in this very ms would be younger than now
  return Number(info.readBigInt64LE(KINFO.seconds)) * 1000 + Math.floor(info.readInt32LE(KINFO.micros) / 1000);
}

/** Linux gives a process's start in ticks since the boot, always 100 a second to programs (`USER_HZ`). */
const TICK_MS = 10;

function linuxStarted(pid: number): number | undefined {
  try {
    // before the uptime: read after it, the time in between would make the process younger than it is
    const now = Date.now();
    const uptime = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000;
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // the program's name, in brackets, may hold spaces and brackets; the start is the 20th field after it
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    // the uptime is cut to a hundredth of a second, which would make it younger too
    const started = now - uptime + ticks * TICK_MS - 2 * TICK_MS;
    return Number.isFinite(started) ? Math.floor(started) : undefined;
  } catch {
    return undefined;
  }
}
