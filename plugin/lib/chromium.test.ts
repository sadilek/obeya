import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { Browser } from 'playwright-core';
import { launchChromium } from './chromium.ts';
import { alive } from './process.ts';

// One browser for the tests, which the last one closes; it gets less time to close than a real one.
let browser: Browser;
beforeAll(async () => {
  browser = await launchChromium({}, 200);
}, 60_000);
afterAll(() => browser?.close());

// A box that scrolls shows its scrollbar in a screenshot: classic on Windows and Linux, on a Mac
// with overlay scrollbars while it scrolls (hence the wheel just before).
test('a scrolling box shows its scrollbar', async () => {
  expect(await scrollbarPixels(browser)).toBeGreaterThan(50);
}, 60_000);

test('a caller that hides scrollbars gets none', async () => {
  const hiding = await launchChromium({ args: ['--hide-scrollbars'] }, 200);
  try {
    expect(await scrollbarPixels(hiding)).toBe(0);
  } finally {
    await hiding.close();
  }
}, 60_000);

/** The dark pixels at the right edge of a box that has just scrolled, where its scrollbar stands. */
async function scrollbarPixels(browser: Browser): Promise<number> {
  const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
  await page.setContent('<body style="margin:0"><div style="height:200px;width:200px;overflow:auto;background:#fff"><div style="height:2000px"></div></div>');
  await page.mouse.move(100, 100);
  await page.mouse.wheel(0, 200);
  await page.waitForTimeout(150);
  const shot = await page.screenshot({ clip: { x: 180, y: 10, width: 20, height: 180 } });
  return page.evaluate(async (png) => {
    const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
    const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(0, 0, img.width, img.height);
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i]! < 200) n++;
    return n;
  }, shot.toString('base64'));
}

// a frozen browser stands in for one whose orderly shutdown hangs, as on a busy machine
test.skipIf(process.platform === 'win32')('a browser that does not close in time is killed, its profile with it', async () => {
  const cdp = await browser.newBrowserCDPSession();
  const { processInfo } = (await cdp.send('SystemInfo.getProcessInfo')) as { processInfo: { type: string; id: number }[] };
  await cdp.detach();
  const pid = processInfo.find((p) => p.type === 'browser')!.id;
  const ps = Bun.spawnSync(['ps', '-o', 'args=', '-p', String(pid)]).stdout.toString();
  const profile = ps.match(/--user-data-dir=(\S+)/)![1]!;
  expect(existsSync(profile)).toBe(true);
  process.kill(pid, 'SIGSTOP');
  // frozen, it would never close by itself: that `close` returns at all shows it was killed
  await browser.close();
  expect(alive(pid)).toBe(false);
  expect(existsSync(profile)).toBe(false);
}, 30_000);
