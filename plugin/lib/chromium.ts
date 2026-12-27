// The Chromium the plugin's skills drive: the demo skill records with it, the browser skill checks
// pages with it. Plain Node with type stripping, like the skills that import it; importing this
// module is what resolves Playwright, found up the tree from here (the checkout's node_modules, or
// the one beside the plugin among Obeya's resources and on a host).

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type LaunchOptions } from 'playwright-core';
import { fetchTesting, installedBrowser, keepTesting, TESTING_MB, testingReady } from './browsers.ts';

/** The init script every page of it gets: its `speechSynthesis` speaks nothing (`silent-speech.js`). */
export const SILENT_SPEECH = join(import.meta.dirname, 'silent-speech.js');

/**
 * The browser to launch on a Mac: `DEMO_CHROME` when set, else Chrome for Testing (`browsers.ts` says
 * why not the installed Chrome). Not there yet (the first launch ever, a new Playwright), it is
 * fetched in the background, and Chrome or Edge stands in until it is there; without either, this
 * waits for it. An attempt that failed (offline) is made again by a later launch.
 */
export async function macBrowser(): Promise<Pick<LaunchOptions, 'channel' | 'executablePath'>> {
  if (process.env.DEMO_CHROME) return { executablePath: process.env.DEMO_CHROME };
  const testing = chromium.executablePath();
  if (!testingReady(testing)) {
    const installed = installedBrowser();
    if (installed) {
      void fetchTesting(testing);
      return { channel: installed.channel };
    }
    console.error(`No Chrome or Edge on this Mac: downloading Chrome for Testing first (about ${TESTING_MB} MB)`);
    await fetchTesting(testing, { watched: true });
    if (!testingReady(testing)) throw new Error('no browser: Chrome for Testing could not be downloaded. Start again once it can be, or install Google Chrome, or set DEMO_CHROME to a Chromium-based browser');
  }
  keepTesting(testing);
  return { channel: 'chromium' };
}

/**
 * Starts a Chromium with `start`, which gets the browser to take as launch options: on a Mac
 * `macBrowser`'s; elsewhere `DEMO_CHROME` when set (the path of any Chromium-based browser), else
 * Chrome where it is installed, else Edge (on every Windows), else Playwright's own Chromium (on
 * Linux on ARM, where there is no Chrome). Where none is there, the error names the ways out.
 */
export async function startingBrowser<T>(start: (browser: Pick<LaunchOptions, 'channel' | 'executablePath'>) => Promise<T>): Promise<T> {
  if (process.platform === 'darwin') return start(await macBrowser());
  if (process.env.DEMO_CHROME) return start({ executablePath: process.env.DEMO_CHROME });
  const missing: string[] = [];
  for (const channel of ['chrome', 'msedge', undefined]) {
    try {
      return await start({ channel });
    } catch (error) {
      const message = String((error as Error).message);
      if (!/is not found at|Executable doesn't exist|not supported on/i.test(message)) throw error;
      missing.push(channel ?? 'chromium');
    }
  }
  throw new Error(
    `no browser (tried ${missing.join(', ')}): install Google Chrome, or run \`npx playwright-core install --with-deps chromium\` in ${join(import.meta.dirname, '..', '..')}, or set DEMO_CHROME to a Chromium-based browser`,
  );
}

/**
 * The browser `startingBrowser` takes, in words, or that there is none and the ways out. Fetches
 * nothing. Playwright's own Chromium is started to find out: a headless launch takes its headless
 * shell, whose path Playwright does not tell.
 */
export async function browserInWords(): Promise<string> {
  const named = process.env.DEMO_CHROME;
  if (named) return `${named} (DEMO_CHROME)${existsSync(named) ? '' : ', which is not there'}`;
  const mac = process.platform === 'darwin';
  if (mac && testingReady(chromium.executablePath())) return 'Chrome for Testing';
  const installed = installedBrowser();
  const name = installed && { chrome: 'Google Chrome', msedge: 'Microsoft Edge' }[installed.channel];
  if (mac) return name ? `${name}, until Chrome for Testing is there (a launch fetches it in the background)` : `none yet, the first launch downloads Chrome for Testing (about ${TESTING_MB} MB)`;
  if (name) return name;
  try {
    await (await launchChromium()).close();
    return "Playwright's own Chromium";
  } catch (error) {
    return (error as Error).message.split('\n')[0]!;
  }
}

/**
 * Chromium launched by Playwright, the browser `startingBrowser` takes. It shows scrollbars as the
 * machine's browser does (Playwright's headless launch hid them): classic ones on Windows and Linux,
 * on a Mac set to overlay scrollbars a bar that shows while a box scrolls and fades a second later;
 * none with `--hide-scrollbars` among the caller's `args`.
 * Its `close` returns within seconds (`closingQuickly`, which gets `graceMs`).
 */
export async function launchChromium(options: LaunchOptions = {}, graceMs = CLOSE_GRACE_MS): Promise<Browser> {
  const ignored = Array.isArray(options.ignoreDefaultArgs) ? options.ignoreDefaultArgs : [];
  // Playwright drops an ignored argument from the caller's `args` as well
  const hidden = options.args?.includes('--hide-scrollbars');
  if (options.ignoreDefaultArgs !== true && !hidden) options = { ...options, ignoreDefaultArgs: [...ignored, '--hide-scrollbars'] };
  return closingQuickly(await startingBrowser((browser) => chromium.launch({ ...options, ...browser })), graceMs);
}

/** How long a closing browser has for its orderly shutdown before it is killed. */
const CLOSE_GRACE_MS = 2000;

/**
 * Chrome's orderly shutdown hung on a busy Mac until its own teardown watchdog ended it ten
 * seconds later (Chrome 156, 2026-11-03), and Playwright's `close` waited for it. The profile is
 * temporary and nothing in it is kept, so after a short grace the browser's process tree is
 * killed: Playwright sees it exit, removes the profile and `close` returns.
 */
export async function closingQuickly(browser: Browser, graceMs = CLOSE_GRACE_MS): Promise<Browser> {
  const cdp = await browser.newBrowserCDPSession();
  const { processInfo } = (await cdp.send('SystemInfo.getProcessInfo')) as { processInfo: { type: string; id: number }[] };
  await cdp.detach();
  const pid = processInfo.find((p) => p.type === 'browser')?.id;
  if (!pid) return browser;
  const close = browser.close.bind(browser);
  browser.close = async (options) => {
    const timer = setTimeout(() => killTree(pid), graceMs);
    try {
      await close(options);
    } finally {
      clearTimeout(timer);
    }
  };
  return browser;
}

/** Kills a process and its children: on Windows with taskkill, elsewhere its process group (Playwright starts the browser in one of its own). */
function killTree(pid: number) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
      return;
    } catch {
      // not a group of its own, or gone already
    }
  }
}
