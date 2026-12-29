import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser } from 'playwright-core';
import { IN_SANDBOX, removeDir, silentWav, until } from '../../src/server/testing';
import { installedBrowser, testingReady } from './browsers.ts';
import { chromium, webkit } from './playwright.mjs';

const windows = process.platform === 'win32';
const open: Browser[] = [];
afterAll(() => Promise.all(open.map((b) => b.close())), 30_000);

// WebKit has no switch that mutes it: its pages' media play muted, which WebKit's `:muted` shows
// whatever the page reads back from `muted`.
describe.skipIf(!existsSync(webkit.executablePath()) || IN_SANDBOX)('WebKit through the plugin’s Playwright', () => {
  test('every way a page plays sound plays it muted, while the page reads back what it set', async () => {
    const browser = await webkit.launch();
    open.push(browser);
    const page = await browser.newPage();
    // half a second of silence: should the muting fail, the test still plays nothing audible
    const sound = silentWav(0.5, 8000);
    // Playwright's WebKit for Windows plays no sound from a `data:` URL, only from a server
    using server = windows ? Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(new Uint8Array(sound), { headers: { 'content-type': 'audio/wav' } }) }) : undefined;
    const wav = server ? `${server.url}sound.wav` : `data:audio/wav;base64,${sound.toString('base64')}`;
    await page.goto(`data:text/html,<audio id=parsed autoplay src="${wav}"></audio><iframe srcdoc="<p>frame</p>"></iframe>`);
    const seen = await page.evaluate(async (wav) => {
      const parsed = document.querySelector('audio')!;
      const made = new Audio(wav);
      made.muted = false;
      await made.play();
      const played = !made.paused;
      const created = document.createElement('video');
      const controls = document.createElement('div');
      controls.innerHTML = `<audio controls src="${wav}"></audio>`;
      document.body.append(made, controls);
      // those that play or load without `play()` are muted as their loading starts
      const late = [parsed, controls.firstElementChild!];
      for (const end = Date.now() + 20_000; !late.every((el) => el.matches(':muted')) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
      const unmuted = document.createElement('audio');
      unmuted.muted = true;
      unmuted.muted = false;
      return {
        played,
        pageReads: [made.muted, unmuted.muted],
        muted: [parsed, made, created, controls.firstElementChild!, unmuted].map((el) => el.matches(':muted')),
      };
    }, wav);
    expect(seen).toEqual({ played: true, pageReads: [false, false], muted: [true, true, true, true, true] });
    // a frame of the page and a later document are silenced too
    const frame = page.frames()[1]!;
    expect(await frame.evaluate(() => !!(HTMLMediaElement.prototype as any).__silent)).toBe(true);
    // Playwright's WebKit for Windows is built without speech, so a page there has none to silence
    expect(await frame.evaluate(() => 'speechSynthesis' in window)).toBe(!windows);
    if (!windows) {
      expect(await frame.evaluate(() => !!(speechSynthesis as any).__silent)).toBe(true);
      // WebKit hands out a fresh speechSynthesis once the page holds none: it stays silent
      const fresh = await page.evaluate(async () => {
        // a mark on the object is gone with it; garbage makes WebKit collect it within milliseconds
        (speechSynthesis as any).marked = true;
        for (const end = Date.now() + 20_000; (speechSynthesis as any).marked && Date.now() < end; ) {
          for (let i = 0; i < 200; i++) new ArrayBuffer(1e6);
          await new Promise((r) => setTimeout(r, 10));
        }
        return { marked: !!(speechSynthesis as any).marked, silent: !!(speechSynthesis as any).__silent && speechSynthesis.speak.toString().includes('SpeechSynthesisUtterance') };
      });
      expect(fresh).toEqual({ marked: false, silent: true });
    }
    await page.goto('data:text/html,<p>next</p>');
    expect(await page.evaluate(() => !!(HTMLMediaElement.prototype as any).__silent)).toBe(true);
  }, 60_000);
});

describe('Chromium through the plugin’s Playwright', () => {
  test('starts muted, and Web Audio reaches the speakers only through a gain of zero', async () => {
    const browser = await chromium.launch();
    open.push(browser);
    if (process.platform !== 'win32') {
      const cdp = await browser.newBrowserCDPSession();
      const { processInfo } = (await cdp.send('SystemInfo.getProcessInfo')) as { processInfo: { type: string; id: number }[] };
      const pid = processInfo.find((p) => p.type === 'browser')!.id;
      expect(Bun.spawnSync(['ps', '-o', 'args=', '-p', String(pid)]).stdout.toString()).toContain('--mute-audio');
    }
    const page = await browser.newPage();
    await page.goto('data:text/html,<p>audio</p>');
    // the page's audio graph as Chrome sees it, whatever the page's own objects say
    const session = await page.context().newCDPSession(page);
    const nodes = new Map<string, string>();
    const edges: [string, string][] = [];
    session.on('WebAudio.audioNodeCreated', ({ node }: any) => nodes.set(node.nodeId, node.nodeType));
    session.on('WebAudio.nodesConnected', ({ sourceId, destinationId }: any) => edges.push([sourceId, destinationId]));
    await session.send('WebAudio.enable');
    const page_ = await page.evaluate(async () => {
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const chained = osc.connect(ctx.destination) === ctx.destination;
      osc.start();
      const at = ctx.currentTime;
      // the context runs once the audio device opened: at once here, seconds later on a busy CI runner
      const runs = () => ctx.state === 'running' && ctx.currentTime > at;
      for (const end = Date.now() + 20_000; !runs() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
      osc.disconnect(ctx.destination);
      osc.connect(ctx.destination);
      return { chained, running: runs() };
    });
    expect(page_).toEqual({ chained: true, running: true });
    const named = () => edges.map(([from, to]) => `${nodes.get(from)} → ${nodes.get(to)}`);
    // Chrome tells of the graph in events beside the page's answer: both connects' have to have come
    await until(() => named().filter((edge) => edge === 'Oscillator → Gain').length === 2);
    expect(named()).toContain('Gain → AudioDestination');
    expect(named()).not.toContain('Oscillator → AudioDestination');
  }, 60_000);
});

describe('the Chromium a script gets through the plugin’s Playwright', () => {
  let dir: string;
  beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), 'obeya-playwright-test-'))));
  afterAll(() => removeDir(dir));

  /** What a script of an agent's own prints, run with Node outside the repository, on a machine without Playwright's own Chromium. */
  async function script(body: string, env: Record<string, string> = {}) {
    const { DEMO_CHROME: _, ...rest } = process.env;
    const file = join(dir, `${crypto.randomUUID()}.mjs`);
    const lib = (name: string) => JSON.stringify(new URL(name, import.meta.url).href);
    writeFileSync(file, `const { chromium } = await import(${lib('playwright.mjs')});\nconst { browserInWords } = await import(${lib('chromium.ts')});\n${body}`);
    const p = Bun.spawn(['node', file], { cwd: dir, env: { ...rest, PLAYWRIGHT_BROWSERS_PATH: join(dir, 'no-browsers'), ...env }, stdout: 'pipe', stderr: 'pipe' });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return (out + err).trim().split('\n');
  }
  /** Each way to launch, without a browser named; prints what `then` makes of it, or the error. */
  const everyWay = (then: string) => `
    const ways = { launch: () => chromium.launch(), persistent: () => chromium.launchPersistentContext(''), server: () => chromium.launchServer() };
    for (const [way, launch] of Object.entries(ways)) {
      try { const started = await launch(); ${then} await started.close(); } catch (e) { console.log(way, e.message.split('\\n')[0]); }
    }`;

  // Not on a Mac: there it would run the owner's Chrome, and `browsers.test.ts` checks the choice.
  test.skipIf(process.platform === 'darwin' || !installedBrowser())('is the installed Chrome or Edge where Playwright’s own is missing', async () => {
    const out = await script(`
      const browser = await chromium.launch();
      const page = await browser.newPage();
      await page.goto('data:text/html,<title>opened</title>');
      console.log(await page.title());
      await browser.close();
      ${everyWay("console.log(way, 'started');")}
      console.log(await browserInWords());`);
    expect(out).toEqual(['opened', 'launch started', 'persistent started', 'server started', { chrome: 'Google Chrome', msedge: 'Microsoft Edge' }[installedBrowser()!.channel]]);
  }, 60_000);

  test('is the one DEMO_CHROME names', async () => {
    const named = join(dir, 'named-browser');
    const out = await script(`${everyWay('')}\nconsole.log(await browserInWords());`, { DEMO_CHROME: named });
    expect(out.map((line) => line.includes(named))).toEqual([true, true, true, true]);
    expect(out[3]).toBe(`${named} (DEMO_CHROME), which is not there`);
  }, 60_000);

  test('is the one the script names, whatever DEMO_CHROME says', async () => {
    const own = chromium.executablePath();
    const real = process.env.DEMO_CHROME || (process.platform === 'darwin' && testingReady(own) ? own : (installedBrowser()?.path ?? own));
    const out = await script(
      `
      const browser = await chromium.launch({ executablePath: ${JSON.stringify(real)} });
      console.log(browser.isConnected());
      await browser.close();
      await chromium.launch({ channel: 'chrome-of-its-own' }).catch((e) => console.log(e.message.split('\\n')[0]));`,
      { DEMO_CHROME: join(dir, 'named-browser') },
    );
    expect(out[0]).toBe('true');
    expect(out[1]).toContain('chrome-of-its-own');
  }, 60_000);

  test('with none on the machine the error names the ways out', async () => {
    // a system Playwright knows no Chrome or Edge for stands in for a machine that has neither
    const out = await script(`Object.defineProperty(process, 'platform', { value: 'freebsd' });${everyWay('')}\nconsole.log('words', await browserInWords());`);
    const none = 'no browser (tried chrome, msedge, chromium): install Google Chrome, or run `npx playwright-core install --with-deps chromium` in ';
    expect(out.map((line) => line.slice(line.indexOf(' ') + 1, line.indexOf(' ') + 1 + none.length))).toEqual([none, none, none, none]);
    expect(out[0]).toEndWith('or set DEMO_CHROME to a Chromium-based browser');
  }, 60_000);
});
