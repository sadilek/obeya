import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { Browser } from 'playwright-core';
import { IN_SANDBOX, silentWav, until } from '../../src/server/testing';
import { chromium, webkit } from './playwright.mjs';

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
    const wav = `data:audio/wav;base64,${silentWav(0.5, 8000).toString('base64')}`;
    await page.goto(`data:text/html,<audio id=parsed autoplay src="${wav}"></audio><iframe srcdoc="<p>frame</p>"></iframe>`);
    const seen = await page.evaluate(async (wav) => {
      const parsed = document.querySelector('audio')!;
      const made = new Audio(wav);
      made.muted = false;
      await made.play();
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
        played: !made.paused,
        pageReads: [made.muted, unmuted.muted],
        muted: [parsed, made, created, controls.firstElementChild!, unmuted].map((el) => el.matches(':muted')),
      };
    }, wav);
    expect(seen).toEqual({ played: true, pageReads: [false, false], muted: [true, true, true, true, true] });
    // a frame of the page and a later document are silenced too
    expect(await page.frames()[1]!.evaluate(() => [!!(HTMLMediaElement.prototype as any).__silent, !!(speechSynthesis as any).__silent])).toEqual([true, true]);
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
    await page.goto('data:text/html,<p>next</p>');
    expect(await page.evaluate(() => !!(HTMLMediaElement.prototype as any).__silent)).toBe(true);
  }, 60_000);
});

describe('Chromium through the plugin’s Playwright', () => {
  test('starts muted, and Web Audio reaches the speakers only through a gain of zero', async () => {
    // on a Mac the plugin picks one; elsewhere Playwright takes its own, which need not be installed
    const browser = process.platform === 'darwin' ? await chromium.launch() : await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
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
