// A command of the `app` of a repository's settings (`stop`, `keep`), run in a workspace by Obeya
// itself (design: Parking): the program the owner trusted, writing only where the card's agent may,
// with no more of Obeya's environment than a program needs to run.

import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppProgram } from '../core/config';
import { messageOf } from '../core/text';
import { appScript, NO_BOX, plainEnv } from './app-box';
import { commandsIn, compareProgram, filesIn, MOST_BYTES, type ReadFile, scriptIn } from './app-program';
import { cardEnv } from './card-mark';
import { remote, sh, type SshHost } from './hosts';
import { spawnOutput } from './spawn';

/** An app's stop takes seconds; one that hangs this long counts as failed. */
const APP_TIMEOUT = 2 * 60_000;

/**
 * The script `command` runs first, where it names one by a relative path: the program itself
 * (`./scripts/stop.sh`), or what a runtime or shell runs (`.obeya/app.mjs` of `node .obeya/app.mjs stop`).
 * Only that: the other words may be anything (`curl localhost:3000/stop`, a log file the command
 * writes, `kill $(cat .run/app.pid)`), so a missing one says nothing.
 */
export function scriptOf(command: string): string | null {
  return scriptIn(commandsIn(command)?.[0] ?? []);
}

/** What the owner trusted `command` to run of the repository (`app-program.ts`); undefined where nothing is to compare. */
export type TrustedProgram = (command: string) => Promise<AppProgram | undefined>;

export interface AppResult {
  /** Whether it exited 0 (or there was nothing to run, `missing`). */
  ok: boolean;
  output: string;
  /** A script it runs that the workspace lacks: its branch is older than the command, so there is nothing to stop. */
  missing?: string;
  /**
   * Why Obeya did not run it: the workspace has another program than the owner trusted (`changed`),
   * or the machine has no sandbox and Obeya cannot tell that it is the one they trusted (`open`).
   */
  refused?: 'changed' | 'open';
}

/** Reads the files of a workspace on a host. */
const filesOn =
  (host: SshHost, dir: string, left: () => number): ReadFile =>
  async (path) => {
    if (path.startsWith('..')) return null;
    const timeout = left();
    const r = await host.run(`if [ -f ${sh(path)} ] && [ ! -L ${sh(path)} ]; then head -c ${MOST_BYTES + 1} ${sh(path)}; else exit 3; fi`, { cwd: dir, timeout, login: false });
    if (r.code !== 0 && r.code !== 3) throw new Error(r.stderr.trim() || `exit code ${r.code}`);
    return r.code === 0 && r.stdout.length <= MOST_BYTES ? r.stdout : null;
  };

/**
 * Runs `command` through the platform's shell in `cwd` (there, for a workspace on another machine).
 * A script it runs that the workspace lacks (`missing`, `scriptOf`) means its branch is older than
 * the command (the script came into the repository later): it does not run. Neither does a program
 * that is not the one the owner trusted (`trusted`). Where the machine has a sandbox it runs in it
 * (`app-box.ts`); without one only where its program is known to be the one trusted.
 * `card`: the card it runs for, whose mark it and what it starts carry (`card-mark.ts`).
 */
export async function runAppCommand(cwd: string, command: string, o: { card?: string; timeout?: number; trusted?: TrustedProgram } = {}): Promise<AppResult> {
  try {
    return await run(cwd, command, o);
  } catch (e) {
    return { ok: false, output: messageOf(e) };
  }
}

async function run(cwd: string, command: string, { card, timeout = APP_TIMEOUT, trusted }: { card?: string; timeout?: number; trusted?: TrustedProgram }): Promise<AppResult> {
  const script = scriptOf(command)?.replaceAll('\\', '/');
  const there = remote(cwd);
  // looking what it runs counts too: on a slow host that is a call per file
  const until = Date.now() + timeout;
  const left = () => {
    const ms = until - Date.now();
    if (ms <= 0) throw new Error(`no end after ${timeout / 1000} s`);
    return ms;
  };
  if (script) {
    if (there) {
      const r = await there.host.run(`[ -e ${sh(script)} ] || echo missing`, { cwd: there.path, timeout: left(), login: false });
      if (r.code === 0 && r.stdout.trim() === 'missing') return { ok: true, output: '', missing: script };
    } else if (!existsSync(join(cwd, script))) return { ok: true, output: '', missing: script };
  }
  const program = await trusted?.(command);
  const compared = program ? await compareProgram(command, program, there ? filesOn(there.host, there.path, left) : filesIn(cwd)) : 'same';
  if (compared === 'changed') return { ok: false, output: '', refused: 'changed' };
  const boxed = compared === 'unknown';
  const env = card ? cardEnv(card) : {};
  const result = (r: { code: number; stdout: string; stderr: string; signal?: string | number | null }): AppResult => {
    if (r.code === NO_BOX.code && r.stderr.trim() === NO_BOX.says) return { ok: false, output: '', refused: 'open' };
    return { ok: r.code === 0, output: `${r.stdout}${r.stderr}`.trim() || (r.code === 0 ? '' : r.signal ? `stopped (${r.signal})` : `exit code ${r.code}`) };
  };
  if (there) return result(await there.host.run(appScript(command, { env, boxed }), { cwd: there.path, timeout: left(), login: false }));
  if (process.platform === 'win32') {
    if (boxed) return { ok: false, output: '', refused: 'open' };
    // cmd.exe takes the command as written, in quotes it drops (`/s`): escaped for a program as Bun
    // escapes arguments, its own quotes would reach cmd.exe as \"
    return result(await spawnOutput(['cmd.exe', '/d', '/s', '/c', `"${command}"`], { cwd, stdin: 'ignore', timeout: left(), tree: true, env: { ...plainEnv(), ...env }, windowsVerbatimArguments: true }));
  }
  const caches = await mkdtemp(join(tmpdir(), 'obeya-app-'));
  try {
    return result(await spawnOutput(['sh', '-c', appScript(command, { env, boxed, caches })], { cwd, stdin: 'ignore', timeout: left(), tree: true, env: plainEnv() }));
  } finally {
    await rm(caches, { recursive: true, force: true }).catch(() => {});
  }
}
