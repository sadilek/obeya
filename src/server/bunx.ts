// bunx (`bun x`) installs a package once into a directory of its own under the temp directory
// (`bunx-<uid>-<package>@<version>`) and runs it from there on every later call without checking it.
// Whatever empties part of that directory (the system's cleanup of old temp files, an install cut
// off) leaves a package whose dependencies are gone: every run then fails the same way, with
// "Cannot find module" (2026-12-06: wrangler@4 lost `cloudflare`, and no demo could be shared).
// Removing the directory makes the next run install the package afresh.

import { access, rm } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';

/**
 * The bunx directory a failed run's output blames for a module it could not find; null where the
 * output names no such failure, or the directory is not there (any more).
 */
export async function brokenBunxDir(output: string): Promise<string | null> {
  if (!/Cannot find (?:module|package)|MODULE_NOT_FOUND/.test(output)) return null;
  // a path into a bunx directory's node_modules, as Node's and Bun's stack traces print it (a
  // directory's name may hold a space, as a user's on Windows may)
  for (const m of output.matchAll(/(?<![\w:\\/])(?:[A-Za-z]:)?[\\/][^\r\n:'"`()]*?[\\/]bunx-\d+-[^\\/\s:'"`()]+(?=[\\/]+node_modules[\\/])/g)) {
    // in a JSON-quoted require stack, backslashes come doubled
    const path = m[0].replace(/\\\\/g, '\\');
    if (!isAbsolute(path) || !/^bunx-\d+-/.test(basename(path))) continue;
    if (await access(path).then(() => true, () => false)) return path;
  }
  return null;
}

/**
 * Runs a command that may go through bunx; where it fails because bunx's copy of the package lost
 * part of itself, removes that copy and runs it once more, so bunx installs it afresh.
 * `afresh` hears the package (`wrangler@4`, say) when it does.
 */
export async function healingBunx<R extends { code: number }>(run: () => Promise<R>, said: (r: R) => string, afresh?: (pkg: string) => void): Promise<R> {
  const first = await run();
  if (first.code === 0) return first;
  const broken = await brokenBunxDir(said(first));
  if (!broken) return first;
  afresh?.(basename(broken).replace(/^bunx-\d+-/, ''));
  try {
    await rm(broken, { recursive: true, force: true });
  } catch {
    return first;
  }
  return run();
}
