// The browsers of this machine: where Chrome and Edge are, and Chrome for Testing, which the plugin
// drives on a Mac. Google's Chrome for automation is an app of its own there: while a headless
// instance of the installed Chrome runs, macOS takes it for the running app and opens no window at a
// click on Chrome in the Dock. Playwright's installer fetches it, one per version of Playwright.
// Imports no Playwright itself, so that the setup check runs where it is missing.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/** About how many megabytes the download of Chrome for Testing is (Playwright 1.66). */
export const TESTING_MB = 202;

/** Where Playwright looks for Chrome and Edge (its registry's paths). */
export function browserPaths(channel: 'chrome' | 'msedge', platform: string, env: NodeJS.ProcessEnv): string[] {
  const at = {
    chrome: { linux: '/opt/google/chrome/chrome', darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', win32: '\\Google\\Chrome\\Application\\chrome.exe' },
    msedge: { linux: '/opt/microsoft/msedge/msedge', darwin: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', win32: '\\Microsoft\\Edge\\Application\\msedge.exe' },
  }[channel][platform as 'linux' | 'darwin' | 'win32'];
  if (!at) return [];
  if (platform !== 'win32') return [at];
  const prefixes = [env.LOCALAPPDATA, env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.HOMEDRIVE && `${env.HOMEDRIVE}\\Program Files`, env.HOMEDRIVE && `${env.HOMEDRIVE}\\Program Files (x86)`];
  return prefixes.filter(Boolean).map((p) => path.win32.join(p!, at));
}

/** The installed Chrome, else Edge, and where it is. */
export function installedBrowser(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): { channel: 'chrome' | 'msedge'; path: string } | null {
  for (const channel of ['chrome', 'msedge'] as const) {
    const found = browserPaths(channel, platform, env).find((p) => fs.existsSync(p));
    if (found) return { channel, path: found };
  }
  return null;
}

/** The directory of the Chrome for Testing whose program is `executable` (Playwright's `chromium.executablePath()`), and Playwright's cache, in which it lies. */
function placeOf(executable: string) {
  // `chromium-1259`, on a macOS whose last build is an older one `chromium_mac13_special-1105`
  const [dir, cache] = /^(.*)[\\/]chromium[^\\/]*-\d+(?=[\\/])/.exec(executable) ?? [];
  if (!dir || !cache) throw new Error(`Playwright keeps its Chromium where Obeya does not know it: ${executable}`);
  return { dir, cache };
}

/** Whether it is there as a whole: its program is unpacked before the rest, and Playwright's marker is written last. */
export function testingReady(executable: string): boolean {
  return fs.existsSync(path.join(placeOf(executable).dir, 'INSTALLATION_COMPLETE'));
}

const playwrightDir = () => path.dirname(createRequire(import.meta.url).resolve('playwright-core/package.json'));

/**
 * Notes in Playwright's cache that this checkout uses its browsers, as its installer does. An
 * installation removes the browsers no noted checkout uses, and a checkout that found its browser
 * there already was never noted: one on a newer Playwright took it away under a running demo.
 */
export function keepTesting(executable: string) {
  const dir = playwrightDir();
  const link = path.join(placeOf(executable).cache, '.links', createHash('sha1').update(dir).digest('hex'));
  if (fs.existsSync(link)) return;
  try {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.writeFileSync(link, dir);
  } catch {
    // a sandbox that keeps the agent out of the owner's caches
  }
}

/** Whether what holds the installation wrote `file` a moment ago. Playwright's installer does so to its lock every 5 s, and takes it for abandoned after 10. */
function held(file: string): boolean {
  const written = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return Date.now() - written < 15_000;
}

/** Whether this process is the one to fetch it: of several that launch at once, as test files do, the first, and none while an installer runs or where the cache is not to be written (a sandbox). */
function mayFetch(cache: string): boolean {
  if (held(path.join(cache, '__dirlock'))) return false;
  // stands for the installer until that has its lock
  const claim = path.join(cache, '.obeya-fetching');
  try {
    if (fs.existsSync(claim) && !held(claim)) fs.rmSync(claim, { force: true });
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(claim, '', { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Fetches Chrome for Testing with Playwright's installer, in a process of its own that outlives this
 * one, and resolves once that ended; at once where another process is at it already. `watched`: the
 * caller waits for the browser, so this starts an installer in any case, which waits for a running
 * one and then finds the browser there, and says on stderr how far it got.
 */
export function fetchTesting(executable: string, { watched = false } = {}): Promise<void> {
  const { cache } = placeOf(executable);
  if (!watched && !mayFetch(cache)) return Promise.resolve();
  const child = spawn(process.execPath, [path.join(playwrightDir(), 'cli.js'), 'install', '--no-shell', 'chromium'], {
    detached: true,
    stdio: watched ? ['ignore', 2, 2] : 'ignore',
    // not this process's directories: a test run or a worker takes its own away when it ends
    cwd: '/',
    env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: cache, TMPDIR: '/private/tmp' },
  });
  if (!watched) child.unref();
  return new Promise((resolve) => {
    child.on('exit', () => resolve());
    // not started at all: the next launch tries again
    child.on('error', () => resolve());
  });
}
