import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { executable, IN_SANDBOX, until } from '../../src/server/testing';
import { browserPaths, installedBrowser, keepTesting, testingReady } from './browsers.ts';

test("looks for Chrome and Edge where Playwright does: on Windows the user's install first", () => {
  const edge = browserPaths('msedge', 'win32', { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', PROGRAMFILES: 'C:\\Program Files' });
  expect(edge.map((p) => p.split('\\Microsoft')[0])).toEqual(['C:\\Users\\a\\AppData\\Local', 'C:\\Program Files']);
  expect(browserPaths('chrome', 'freebsd', {})).toEqual([]);
});

// Playwright's own installer, from a server here that hands out a small archive in the browser's
// place: a script that says it was started. Its cache is one of the test's.
describe.skipIf(process.platform !== 'darwin' || IN_SANDBOX)('Chrome for Testing on a Mac', () => {
  let dir: string;
  let zip: Uint8Array<ArrayBuffer>;
  let server: ReturnType<typeof Bun.serve>;
  let asked: string[] = [];
  /** What the server's answers wait for. */
  let gate = Promise.resolve();
  /** What it answers instead of the archive. */
  let status = 200;

  const lib = import.meta.dirname;
  const env = (cache: string) => {
    const { DEMO_CHROME: _, ...rest } = process.env;
    return { ...rest, PLAYWRIGHT_BROWSERS_PATH: cache, PLAYWRIGHT_DOWNLOAD_HOST: server.url.origin };
  };
  /** Playwright's path of the browser in `cache`. */
  const programIn = (cache: string) => {
    const r = spawnSync(process.execPath, ['-e', "console.log(require('playwright-core').chromium.executablePath())"], { cwd: lib, env: env(cache), encoding: 'utf8' });
    return r.stdout.trim();
  };
  const cacheOf = (name: string) => {
    const cache = join(dir, name);
    mkdirSync(cache);
    return { cache, program: programIn(cache) };
  };
  const running = (cache: string, script: string, denied: string[] = []) => {
    const profile = `(version 1)(allow default)${denied.map((p) => `(deny file-read* file-test-existence (literal ${JSON.stringify(p)}))`).join('')}`;
    const cmd = [process.execPath, '-e', `const { launchChromium, macBrowser } = await import(${JSON.stringify(join(lib, 'chromium.ts'))}); ${script}`];
    const child = Bun.spawn(denied.length ? ['sandbox-exec', '-p', profile, ...cmd] : cmd, { env: env(cache), stdout: 'pipe', stderr: 'pipe' });
    return Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  };
  /** A process that launches as the skills do and prints the error; `denied`: programs that are not on this Mac for it. */
  const launching = (cache: string, denied?: string[]) => running(cache, `await launchChromium().catch((e) => console.log(e.message.split('\\n')[0]));`, denied);
  /** A process that prints the browser such a launch takes: the owner's Chrome does not run headless for this test. */
  const picking = (cache: string) => running(cache, 'console.log(JSON.stringify(await macBrowser()));');
  /** What the demo skill's setup check says of the browser. */
  const setupLine = (cache: string) => {
    const r = spawnSync(process.execPath, [join(lib, '..', 'skills', 'demo', 'lib', 'setup.ts')], { env: { ...env(cache), DEMO_VOICE: 'none' }, encoding: 'utf8' });
    return r.stdout.split('\n').find((l) => / browser /.test(l))?.trim();
  };
  const browserRequests = () => asked.filter((p) => p.includes('/cft/')).length;

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'obeya-testing-browser-')));
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 60,
      fetch: async (req) => {
        asked.push(new URL(req.url).pathname);
        await gate;
        return status === 200 ? new Response(zip) : new Response('no', { status });
      },
    });
    const files = join(dir, 'files');
    const program = programIn(join(dir, 'x'));
    executable(join(files, relative(join(dir, 'x'), program).split('/').slice(1).join('/')), '#!/bin/sh\necho started >> "$0.started"\nexit 1\n');
    executable(join(files, 'ffmpeg-mac'), '#!/bin/sh\n');
    spawnSync('zip', ['-qr', join(dir, 'files.zip'), '.'], { cwd: files });
    zip = new Uint8Array(readFileSync(join(dir, 'files.zip')));
  }, 30_000);
  afterAll(async () => {
    await server?.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test.skipIf(!installedBrowser())('launched by several at once before it is there: the installed Chrome stands in, one download, and the next launch takes it', async () => {
    const { cache, program } = cacheOf('several');
    asked = [];
    let open = () => {};
    gate = new Promise<void>((resolve) => (open = resolve));
    const first = await Promise.all([1, 2, 3].map(() => picking(cache)));
    // they have their browser and end while the download still waits
    const { channel } = installedBrowser()!;
    expect(first.map(([out, , code]) => [code, JSON.parse(out)])).toEqual([1, 2, 3].map(() => [0, { channel }]));
    expect(testingReady(program)).toBe(false);
    // the setup check says that it is still to come, and what stands in for it
    expect(setupLine(cache)).toMatch(/^… browser .*MB.*\.app\//);
    await until(() => browserRequests() > 0);
    open();
    await until(() => testingReady(program), 20_000);
    await until(() => !existsSync(join(cache, '__dirlock')), 20_000);
    expect(browserRequests()).toBe(1);
    expect(existsSync(`${program}.started`)).toBe(false);
    expect(setupLine(cache)).toBe(`✓ browser      ${program}`);
    await launching(cache);
    expect(existsSync(`${program}.started`)).toBe(true);
    expect(browserRequests()).toBe(1);
  }, 90_000);

  const none = [...browserPaths('chrome', 'darwin', {}), ...browserPaths('msedge', 'darwin', {})];

  test('without Chrome and Edge the launch waits for the download', async () => {
    const { cache, program } = cacheOf('waits');
    const [, err] = await launching(cache, none);
    expect(err).toContain('downloading Chrome for Testing');
    expect(existsSync(`${program}.started`)).toBe(true);
  }, 60_000);

  test('a download that fails says so where nothing stands in, and the next launch tries again', async () => {
    const { cache, program } = cacheOf('fails');
    status = 500;
    const [out] = await launching(cache, none);
    expect(out).toContain('could not be downloaded');
    status = 200;
    await launching(cache, none);
    expect(existsSync(`${program}.started`)).toBe(true);
  }, 60_000);

  test('an installation of another checkout leaves the browser this one uses', () => {
    const cache = join(dir, 'kept');
    keepTesting(join(cache, 'chromium-1', 'chrome'));
    const [link] = readdirSync(join(cache, '.links'));
    // as Playwright's own installer notes it: under the same name, with the same content
    const noted = join(dir, 'waits', '.links');
    expect(readdirSync(noted)).toEqual([link!]);
    expect(readFileSync(join(cache, '.links', link!), 'utf8')).toBe(readFileSync(join(noted, link!), 'utf8'));
  });
});
