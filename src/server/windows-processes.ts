// The processes on this Windows machine with their programs, command lines, working directories and cards
// (`folder-processes.ts`), read in a thread of their own: Windows tells no other process's working
// directory by any command (not WMI, not tasklist), and a dev server's often names its folder
// nowhere else (`node index.mjs` started there). Each is read from the process's own memory, which
// on a machine short of memory may first have to come back from disk: a fraction of a second per
// process, seconds for all, which would hold up the server's thread.

import { dlopen, FFIType, ptr } from 'bun:ffi';
import { CARD_VAR } from './card-mark';
import type { Running } from './folder-processes';

declare const self: Worker;

type Kernel = ReturnType<typeof loadKernel>;
let kernel: Kernel | undefined;

function loadKernel() {
  const k = dlopen('kernel32.dll', {
    CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.u64 },
    Process32FirstW: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    Process32NextW: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
    ReadProcessMemory: { args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    GetProcessTimes: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    TerminateProcess: { args: [FFIType.u64, FFIType.u32], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  });
  const nt = dlopen('ntdll.dll', {
    NtQueryInformationProcess: { args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
  });
  return { ...k.symbols, ...nt.symbols };
}

/** A FILETIME (100 ns since 1601) in ms since the epoch. */
const fileTimeMs = (t: bigint) => Number(t - 116_444_736_000_000_000n) / 10_000;

const INVALID_HANDLE = 0xffffffffffffffffn;
/** PROCESS_QUERY_LIMITED_INFORMATION */
const QUERY_LIMITED = 0x1000;
/** PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE */
const QUERY_AND_END = QUERY_LIMITED | 0x0001;
/** PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ */
const QUERY_AND_READ = QUERY_LIMITED | 0x0010;
/** PROCESSENTRY32W on 64-bit Windows: its size, and where the process ID, its parent's and the program's name lie. */
const ENTRY = { size: 568, pid: 8, ppid: 32, name: 44 };
/** Where the 64-bit PEB points to its RTL_USER_PROCESS_PARAMETERS, and where those hold the working directory, the program, the command line, and the environment with its size. */
const PEB_PARAMS = 0x20;
/** PROCESS_BASIC_INFORMATION: its size, and where the PEB's address and the parent's ID lie. */
const BASIC = { size: 48, peb: 8, ppid: 40 };
const PARAMS = { cwd: 0x38, exe: 0x60, cmd: 0x70, env: 0x80, envSize: 0x3f0 };
/** An environment larger than this is none: what was read there is no size. */
const MAX_ENV = 4 << 20;

/**
 * The processes on this machine, each with its program, command line, working directory and card read
 * from its process parameters: those started since `since` (ms since the epoch) first, then the
 * older ones (which can have moved into the folder only later) while `until` has not passed; those
 * left over without: only what the process tells without reading its memory.
 */
export function windowsProcesses(since = 0, until = Infinity): Running[] {
  kernel ??= loadKernel();
  const k = kernel;
  const snap = k.CreateToolhelp32Snapshot(2, 0) as bigint;
  if (snap === INVALID_HANDLE || snap === 0n) return [];
  const all: Running[] = [];
  try {
    const entry = Buffer.alloc(ENTRY.size);
    entry.writeUInt32LE(ENTRY.size, 0);
    for (let more = k.Process32FirstW(snap, ptr(entry)); more; more = k.Process32NextW(snap, ptr(entry))) {
      const pid = entry.readUInt32LE(ENTRY.pid);
      const ppid = entry.readUInt32LE(ENTRY.ppid);
      if (pid === 0) continue;
      all.push({ pid, ppid, exe: '', cmd: '', cwd: '', card: '', ...origin(k, pid) });
    }
  } finally {
    k.CloseHandle(snap);
  }
  const older: Running[] = [];
  for (const p of all) {
    if (since && p.started !== undefined && p.started < since) older.push(p);
    else Object.assign(p, readParams(k, p.pid));
  }
  for (const p of older) {
    if (Date.now() > until) break;
    Object.assign(p, readParams(k, p.pid));
  }
  return all;
}

/** When the process `pid` started (ms since the epoch); undefined where Windows does not tell: it is gone, or another user's. */
export function windowsStarted(pid: number): number | undefined {
  kernel ??= loadKernel();
  const k = kernel;
  return opened(k, QUERY_LIMITED, pid, (h) => startedMs(k, h));
}

/**
 * Ends, forcefully, those of `listed` that still run, and returns the IDs of those it ended. A
 * process that has the ID of a listed one by now, told by its start, is left alone: each is asked
 * and ended through one handle, and while that is open Windows gives the ID to no other process.
 * One listed without its start is left too: Windows keeps that one from us. Takes no process of its
 * own and no wait, so the server's thread can call it; the processes are gone a moment later.
 */
export function windowsEnd(listed: Pick<Running, 'pid' | 'started'>[]): number[] {
  kernel ??= loadKernel();
  const k = kernel;
  return listed.filter((p) => p.started !== undefined && opened(k, QUERY_AND_END, p.pid, (h) => startedMs(k, h) === p.started && k.TerminateProcess(h, 1) !== 0)).map((p) => p.pid);
}

/** What `use` gives for a handle to the process `pid`, closed after it; undefined where Windows gives none. */
function opened<T>(k: Kernel, access: number, pid: number, use: (h: bigint) => T): T | undefined {
  const h = k.OpenProcess(access, 0, pid) as bigint;
  if (!h) return undefined;
  try {
    return use(h);
  } finally {
    k.CloseHandle(h);
  }
}

function startedMs(k: Kernel, h: bigint): number | undefined {
  const times = Buffer.alloc(32);
  return k.GetProcessTimes(h, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24)) ? fileTimeMs(times.readBigUInt64LE(0)) : undefined;
}

/**
 * When the process `pid` started and which one started it, as far as it tells. Both from the process
 * itself: since the snapshot the ID may have gone to another, which would pass for a child of the
 * earlier one's parent.
 */
function origin(k: Kernel, pid: number): Pick<Running, 'started'> & Partial<Pick<Running, 'ppid'>> {
  return (
    opened(k, QUERY_LIMITED, pid, (h) => {
      const basic = Buffer.alloc(BASIC.size);
      const told = k.NtQueryInformationProcess(h, 0, ptr(basic), BASIC.size, null) === 0;
      return { started: startedMs(k, h), ...(told ? { ppid: basic.readUInt32LE(BASIC.ppid) } : {}) };
    }) ?? {}
  );
}

function readParams(k: Kernel, pid: number): Omit<Running, 'pid' | 'ppid' | 'started'> {
  const none = { exe: '', cmd: '', cwd: '', card: '' };
  const h = k.OpenProcess(QUERY_AND_READ, 0, pid) as bigint;
  // another user's
  if (!h) return none;
  // opened, so its environment is there to read, unless it is changing or ending just now
  const untold = { ...none, card: null };
  try {
    const read = (at: bigint, size: number): Buffer | null => {
      if (!at || size <= 0) return null;
      const b = Buffer.alloc(size);
      return k.ReadProcessMemory(h, at, ptr(b), BigInt(size), null) ? b : null;
    };
    const basic = Buffer.alloc(BASIC.size);
    if (k.NtQueryInformationProcess(h, 0, ptr(basic), BASIC.size, null) !== 0) return untold;
    const peb = basic.readBigUInt64LE(BASIC.peb);
    // one of the kernel's own, which has no environment
    if (!peb) return none;
    const params = read(peb + BigInt(PEB_PARAMS), 8)?.readBigUInt64LE(0);
    if (!params) return untold;
    const text = (off: number) => {
      const u = read(params + BigInt(off), 16);
      if (!u) return '';
      return read(u.readBigUInt64LE(8), u.readUInt16LE(0))?.toString('utf16le') ?? '';
    };
    const number = (off: number) => read(params + BigInt(off), 8)?.readBigUInt64LE(0) ?? 0n;
    const size = number(PARAMS.envSize);
    const env = size <= MAX_ENV ? read(number(PARAMS.env), Number(size))?.toString('utf16le') : undefined;
    // Windows' variables are the same in any case
    const card = env?.split('\0').find((v) => v.toUpperCase().startsWith(`${CARD_VAR}=`));
    return { exe: text(PARAMS.exe), cmd: text(PARAMS.cmd), cwd: text(PARAMS.cwd), card: env === undefined ? null : (card?.slice(CARD_VAR.length + 1) ?? '') };
  } catch {
    return untold;
  } finally {
    k.CloseHandle(h);
  }
}

if (!Bun.isMainThread) self.onmessage = (e: MessageEvent<{ since: number; until: number }>) => self.postMessage(windowsProcesses(e.data.since, e.data.until));
