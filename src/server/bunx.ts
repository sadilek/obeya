// bunx (`bun x`) installs a package once into a directory of its own and runs it from there on
// every later call without checking that it is whole: on Windows `bunx-<uid>-<package>@<version>`
// under the temp directory, on macOS and Linux `.bunx-<uid>/<package>@<version>` under Bun's
// install cache (under the temp directory where that cache is unusable). Whatever empties part of
// such a copy (Windows' cleanup of old temp files, an install cut off) leaves a package whose
// dependencies are gone: every run then fails the same way, with "Cannot find module" (2026-12-06
// and again 2026-12-11 on Windows: wrangler@4 lost `cloudflare`, and no demo could be shared).
// So on Windows, Obeya's own bunx runs keep their copies in a directory of Obeya's home, which the
// system's cleanup does not touch; and on every platform, a run through bunx that fails so all the
// same removes that copy and runs once more, which installs the package afresh.

import { lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

/** The directory under Obeya's home where its runs through bunx keep their copies on Windows. */
export const BUNX_DIR = 'bunx';

/** What in that directory is not a bunx copy (the temp files of the tools run) goes once it is this old. */
const STALE = 24 * 60 * 60_000;

type Env = Record<string, string | undefined>;

/** Whether the argv runs a package through bunx (as `scriptArgv` makes it: Obeya's own Bun with `x`). */
export const isBunx = (argv: string[]) => argv[0] === process.execPath && argv[1] === 'x';

/**
 * The environment that has bunx keep its copies in `dir` instead of the system's temp folder, on
 * Windows, where bunx puts them under the temp directory the environment names; elsewhere none, as
 * bunx keeps them in Bun's install cache there. Since the tools run take the same temp directory,
 * what they leave in it that is not a bunx copy goes once it is a day old.
 */
export async function bunxTemp(dir: string, platform: NodeJS.Platform = process.platform): Promise<Record<string, string>> {
  if (platform !== 'win32') return {};
  await mkdir(dir, { recursive: true });
  await sweep(dir);
  return { TEMP: dir, TMP: dir, TMPDIR: dir };
}

/** Removes what is not a bunx copy (nor its lock) from the directory once it is older than a day. */
async function sweep(dir: string, now = Date.now()) {
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (name.startsWith('bunx-')) continue;
    const path = join(dir, name);
    const st = await lstat(path).catch(() => null);
    if (st && now - st.mtimeMs > STALE) await rm(path, { recursive: true, force: true }).catch(() => {});
  }
}

/** Bun's install cache as the environment names it, as Bun finds it. */
function installCache(env: Env): string {
  if (env.BUN_INSTALL_CACHE_DIR) return env.BUN_INSTALL_CACHE_DIR;
  if (env.BUN_INSTALL) return join(env.BUN_INSTALL, 'install', 'cache');
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, '.bun', 'install', 'cache');
  return join(env.HOME || homedir(), '.bun', 'install', 'cache');
}

/** The directories a run with this environment has bunx keep its copies in, each with how a copy's path goes on from there. */
function bunxRoots(env: Env, platform: NodeJS.Platform): { root: string; copy: string; sep: string }[] {
  // a package's name, scoped or not: never `.` or `..`, and no separator of either kind in a part
  const part = `[^.\\\\/\\s'"\`][^\\\\/\\s'"\`]*`;
  const temp = env.TMPDIR || env.TMP || env.TEMP || tmpdir();
  if (platform === 'win32') {
    const sep = '[\\\\/]';
    return [{ root: temp, copy: `bunx-\\d+-(?:@${part}${sep})?${part}`, sep }];
  }
  // bunx's directory there is the user's own: `.bunx-<uid>`
  const uid = process.getuid?.() ?? '\\d+';
  return [installCache(env), temp].map((root) => ({ root, copy: `\\.bunx-${uid}/(?:@${part}/)?${part}`, sep: '/' }));
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether `path` is the directory `root`'s parts lead to, with no link anywhere on the way (the root's own aside). */
async function within(root: string, parts: string[], platform: NodeJS.Platform): Promise<boolean> {
  const real = await realpath(join(root, ...parts)).catch(() => null);
  if (real === null || !(await lstat(real).catch(() => null))?.isDirectory()) return false;
  const expected = join(await realpath(root).catch(() => root), ...parts);
  return platform === 'win32' ? real.toLowerCase() === expected.toLowerCase() : real === expected;
}

/**
 * The bunx copy a failed run's output blames for a module it could not find: only a directory in
 * the places this run's bunx keeps its copies (`env`, the run's whole environment), laid out as
 * bunx lays out a copy, and reached there without a link. Null where the output names no such
 * failure or no such copy.
 */
export async function brokenBunxDir(output: string, env: Env, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  if (!/Cannot find (?:module|package)|MODULE_NOT_FOUND/.test(output)) return null;
  // in a JSON-quoted require stack, backslashes come doubled
  const text = output.replace(/\\\\/g, '\\');
  for (const { root, copy, sep } of bunxRoots(env, platform)) {
    const roots = new Set([root, await realpath(root).catch(() => root)]);
    for (const r of roots) {
      const base = r.replace(/[\\/]+$/, '');
      // a root printed with either separator on Windows, in any case
      const at = platform === 'win32' ? base.split(/[\\/]/).map(escape).join(sep) : escape(base);
      const re = new RegExp(`${at}${sep}(${copy})(?=${sep}+node_modules${sep})`, platform === 'win32' ? 'gi' : 'g');
      for (const m of text.matchAll(re)) {
        const parts = m[1]!.split(platform === 'win32' ? /[\\/]/ : '/');
        if (await within(base, parts, platform)) return join(base, ...parts);
      }
    }
  }
  return null;
}

/** The package a bunx copy holds (`wrangler@4`, `@scope/tool@1`), from its path. */
const packageOf = (copy: string) => copy.replace(/\\/g, '/').replace(/^.*\/(?:\.bunx-\d+\/|bunx-\d+-)/, '');

/**
 * Runs a command through bunx; where it fails because bunx's copy of the package lost part of
 * itself, removes that copy and runs it once more, so bunx installs it afresh. `env` is the run's
 * whole environment, which says where its bunx keeps its copies. `afresh` hears the package
 * (`wrangler@4`, say) when it does.
 */
export async function healingBunx<R extends { code: number }>(
  run: () => Promise<R>,
  said: (r: R) => string,
  env: Env,
  afresh?: (pkg: string) => void,
  platform: NodeJS.Platform = process.platform,
): Promise<R> {
  const first = await run();
  if (first.code === 0) return first;
  const broken = await brokenBunxDir(said(first), env, platform);
  if (!broken) return first;
  try {
    await rm(broken, { recursive: true, force: true });
  } catch {
    return first;
  }
  afresh?.(packageOf(broken));
  return run();
}
