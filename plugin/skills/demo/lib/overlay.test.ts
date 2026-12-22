import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { launchChromium } from '../../../lib/chromium.ts';
import { paintTimes } from './screencast.ts';
import type { Frame } from './timeline.ts';

// The overlay in a real browser, on a page with iframes as a card's HTML artifact has them.
// A page of web components, as Home Assistant's frontend is one: a button two shadow roots deep,
// a span slotted into the inner one, and a paragraph that a box inside the outer root covers.
const SHADOW = `<app-shell></app-shell><script>
const shell = document.querySelector('app-shell').attachShadow({ mode: 'open' });
shell.innerHTML = '<inner-panel><span id="slotted">slotted</span></inner-panel><div style="position:relative"><p id="covered">covered</p><div style="position:absolute;inset:0;background:#ccc"></div></div>';
shell.querySelector('inner-panel').attachShadow({ mode: 'open' }).innerHTML = '<button id="deep">Deep</button><slot></slot>';
</script>`;

/** A frame, and since when its clock strip can have been painted (wall clock, s). */
type Shot = Frame & { since: number };

/**
 * A frame of `page`, taken once the clock strip was painted anew: it tells a time between `since`
 * and `t`, however long a busy machine takes over the screenshot.
 */
async function shoot(page: Page, file: string, size: { width: number; height: number }): Promise<Shot> {
  const since = Date.now() / 1000;
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.screenshot({ path: file, type: 'jpeg', quality: 92 });
  return { file, t: Date.now() / 1000, since, ...size };
}

function expectPaintTimes(shots: Shot[], dir: string, size: { width: number; height: number }) {
  const painted = paintTimes(shots, dir, size);
  expect(painted).toHaveLength(shots.length);
  painted.forEach((p, i) => {
    expect(p).not.toBeNull();
    // the strip counts in hundredths of a second, cut off
    expect(p!).toBeGreaterThanOrEqual(shots[i]!.since - 0.02);
    expect(p!).toBeLessThanOrEqual(shots[i]!.t + 0.02);
  });
}

describe('the demo overlay', () => {
  let browser: Browser;
  let page: Page;
  let server: ReturnType<typeof Bun.serve>;

  // Chrome starts slowly while the other test files run beside it.
  beforeAll(async () => {
    const html = (body: string) => new Response(`<!doctype html><body>${body}</body>`, { headers: { 'content-type': 'text/html' } });
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) =>
        new URL(req.url).pathname === '/frame'
          ? html('<p id="inside">inside</p>')
          : new URL(req.url).pathname === '/shadow'
            ? html(SHADOW)
            : new URL(req.url).pathname === '/late.png'
              ? Bun.sleep(1000).then(() => new Response(null, { status: 404 }))
            : new URL(req.url).pathname === '/wide'
              ? html('<div style="width:808px;height:2000px;background:linear-gradient(#fff,#ddd)">wide</div>')
            : html('<p id="under">behind the sheet</p><div id="sheet" style="position:fixed;left:0;top:0;right:0;height:40px;background:#eee"></div><button id="b">Go</button><button id="edge" style="position:fixed;right:4px;top:2px">Send</button><iframe src="/frame"></iframe><iframe sandbox="allow-scripts" src="/frame"></iframe>'),
    });
    browser = await launchChromium();
    const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } });
    await ctx.addInitScript({ path: path.join(import.meta.dirname, 'overlay.js') });
    page = await ctx.newPage();
    await page.goto(server.url.href);
    await page.frameLocator('iframe').first().locator('#inside').waitFor();
    await page.frameLocator('iframe').last().locator('#inside').waitFor();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    server?.stop();
  });

  test('paints its clock strip in the top page and in no iframe', async () => {
    await page.waitForFunction(() => document.querySelector('canvas')?.isConnected);
    expect(await page.evaluate(() => document.querySelectorAll('canvas').length)).toBe(1);
    const frames = page.frames().filter((f) => f !== page.mainFrame());
    expect(frames).toHaveLength(2);
    for (const f of frames) {
      expect(await f.evaluate(() => ({ canvases: document.querySelectorAll('canvas').length, demo: '__demo' in window }))).toEqual({
        canvases: 0,
        demo: false,
      });
    }
  });

  // Chrome's JPEGs are 4:2:0, which ffmpeg 6 cropped to even heights only: no frame read its time.
  test.skipIf(!Bun.which('ffmpeg'))('a frame as Chrome encodes it tells when it was painted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clock-'));
    try {
      const size = { width: 800, height: 600 };
      expectPaintTimes([await shoot(page, path.join(dir, '000000.jpg'), size)], dir, size);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // A sharp take asks for two pixels per point; Chrome's screencast sent phone-sized frames at one
  // per point, read at the place of two, and every frame's clock was garbage.
  test.skipIf(!Bun.which('ffmpeg'))('a phone-sized frame tells when it was painted at one pixel per point and at two', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clock-'));
    const phone = { width: 393, height: 852 };
    try {
      const shots: Shot[] = [];
      for (const scale of [1, 2, 1]) {
        const ctx = await browser.newContext({ viewport: phone, deviceScaleFactor: scale });
        await ctx.addInitScript({ path: path.join(import.meta.dirname, 'overlay.js') });
        const shot = await ctx.newPage();
        await shot.goto(server.url.href);
        await shot.waitForFunction(() => document.querySelector('canvas')?.isConnected);
        shots.push(await shoot(shot, path.join(dir, `${String(shots.length).padStart(6, '0')}.jpg`), phone));
        await ctx.close();
      }
      expectPaintTimes(shots, dir, phone);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  // A page 8 px wider than the window gets a horizontal scrollbar, which takes the bottom of the
  // window: a strip at the bottom sat above it, where the director neither read nor painted it
  // over, and the video showed it flickering (2026-11-12). Scrolled sideways, it stays put too.
  test.skipIf(!Bun.which('ffmpeg'))('a page too wide for the window still tells when each frame was painted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clock-'));
    const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } });
    await ctx.addInitScript({ path: path.join(import.meta.dirname, 'overlay.js') });
    try {
      const wide = await ctx.newPage();
      await wide.goto(new URL('/wide', server.url).href);
      await wide.waitForFunction(() => document.querySelector('canvas')?.isConnected);
      expect(await wide.evaluate(() => innerHeight - document.documentElement.clientHeight)).toBeGreaterThan(0);
      const size = { width: 800, height: 600 };
      const shots: Shot[] = [];
      for (const x of [0, 8]) {
        await wide.evaluate((x) => scrollTo(x, 0), x);
        shots.push(await shoot(wide, path.join(dir, `${String(shots.length).padStart(6, '0')}.jpg`), size));
      }
      expectPaintTimes(shots, dir, size);
    } finally {
      await ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('pointer, highlight and image stage still work in the top page', async () => {
    const button = await page.locator('#b').elementHandle();
    const shown = await page.evaluate((b) => {
      // biome-ignore lint: the overlay is untyped browser script
      const demo = (window as any).__demo;
      demo.moveTo(100, 100, true);
      demo.highlight([b], 'Here');
      demo.showImage('data:image/gif;base64,R0lGODlhAQABAAAAACw=', 0, 'An image');
      const text = document.documentElement.innerText;
      return { pointer: !!document.querySelector('svg path'), label: text.includes('Here'), caption: text.includes('An image'), image: !!document.querySelector('img') };
    }, button);
    expect(shown).toEqual({ pointer: true, label: true, caption: true, image: true });
  });

  // Each was set to its end state in a callback of requestAnimationFrame, the frame that first
  // styled it: it had nothing to move from and showed that state at once, unless something else had
  // computed its style by then (a ring's tracking, the image's load, the mouse over the page). So on
  // a page no mouse has been over: a click alone, and an image that has not loaded yet.
  test("a click's ripple, the image stage, a ring and the dimming start their transitions", async () => {
    const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } });
    await ctx.addInitScript({ path: path.join(import.meta.dirname, 'overlay.js') });
    try {
      const fresh = await ctx.newPage();
      await fresh.goto(server.url.href);
      const button = await fresh.locator('#b').elementHandle();
      /** The properties whose transitions `effect` started, once two frames have gone by. */
      const started = (effect: string) =>
        fresh.evaluate(
          async ([name, b, late]) => {
            const runs: string[] = [];
            const note = (e: TransitionEvent) => runs.push(e.propertyName);
            document.addEventListener('transitionrun', note);
            // biome-ignore lint: the overlay is untyped browser script
            const demo = (window as any).__demo;
            if (name === 'ripple') demo.ripple();
            if (name === 'image') demo.showImage(late, 0, 'An image');
            if (name === 'ring') demo.highlight([b], 'Here');
            for (let i = 0; i < 3; i++) await new Promise((done) => requestAnimationFrame(done));
            document.removeEventListener('transitionrun', note);
            return runs.sort();
          },
          [effect, button, new URL('/late.png', server.url).href] as const,
        );
      expect(await started('ripple')).toEqual(['opacity', 'transform']);
      expect(await started('image')).toEqual(['opacity']);
      // biome-ignore lint: the overlay is untyped browser script
      await fresh.evaluate(() => (window as any).__demo.hideImage());
      // the ring and the dimming layer
      expect(await started('ring')).toEqual(['opacity', 'opacity']);
    } finally {
      await ctx.close();
    }
  });

  // The new page's overlay had no pointer until its next call, which inserted it and set its target
  // in one go: nothing to glide from, so it stood there at once.
  test('after a navigation the pointer stands where it was, and its first move glides from there', async () => {
    const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } });
    await ctx.addInitScript({ path: path.join(import.meta.dirname, 'overlay.js') });
    try {
      const film = await ctx.newPage();
      /** The pointer's place on the page, once its first frame is due; null without a pointer. */
      const pointer = () =>
        film.evaluate(async () => {
          await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
          const r = document.querySelector('svg:has(path)')?.getBoundingClientRect();
          return r ? { x: r.left, y: r.top } : null;
        });
      /** Moves the pointer: whether it glides there. */
      const move = (x: number, y: number) =>
        film.evaluate(
          async ([x, y]) => {
            let glides = false;
            const note = (e: TransitionEvent) => (glides ||= e.propertyName === 'transform');
            document.addEventListener('transitionrun', note);
            // biome-ignore lint: the overlay is untyped browser script
            (window as any).__demo.moveTo(x, y);
            for (let i = 0; i < 3; i++) await new Promise((done) => requestAnimationFrame(done));
            document.removeEventListener('transitionrun', note);
            return glides;
          },
          [x, y] as const,
        );
      await film.goto(server.url.href);
      // no pointer before the film shows one
      expect(await pointer()).toBeNull();
      // biome-ignore lint: the overlay is untyped browser script
      await film.evaluate(() => (window as any).__demo.moveTo(600, 400, true));
      const stood = await pointer();
      expect(stood).toEqual({ x: 597, y: 398 });

      const link = () =>
        Promise.all([
          film.waitForURL('**/wide'),
          film.evaluate(() => {
            // as an app does that signs out
            sessionStorage.clear();
            location.href = '/wide';
          }),
        ]);
      for (const navigate of [() => film.goto(new URL('/shadow', server.url).href), link, () => film.reload()]) {
        await navigate();
        expect(await pointer()).toEqual(stood);
        expect(await film.evaluate(() => sessionStorage.length)).toBe(0);
      }
      expect(await move(100, 100)).toBe(true);
      // a page left in the middle of a glide hands on where the pointer was going
      await film.goto(server.url.href);
      expect(await pointer()).toEqual({ x: 97, y: 98 });
      expect(await move(300, 200)).toBe(true);
    } finally {
      await ctx.close();
    }
  }, 30_000);

  test('an app that builds its document anew keeps the pointer', async () => {
    const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } });
    await ctx.addInitScript({ path: path.join(import.meta.dirname, 'overlay.js') });
    try {
      const app = await ctx.newPage();
      await app.goto(server.url.href);
      const pointers = await app.evaluate(async () => {
        // biome-ignore lint: the overlay is untyped browser script
        (window as any).__demo.moveTo(600, 400);
        const html = document.createElement('html');
        html.innerHTML = '<body>anew</body>';
        document.documentElement.replaceWith(html);
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        return document.querySelectorAll('svg path').length;
      });
      expect(pointers).toBe(1);
    } finally {
      await ctx.close();
    }
  });

  test('tells an element hidden behind another part of the page from one that shows', async () => {
    const els = await Promise.all(['#under', '#b'].map((s) => page.locator(s).elementHandle()));
    // biome-ignore lint: the overlay is untyped browser script
    expect(await page.evaluate((e) => (window as any).__demo.hidden(e), els)).toEqual([true, false]);
  });

  test('sees through shadow roots: what shows inside one is not hidden, what is covered there is', async () => {
    const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } });
    await ctx.addInitScript({ path: path.join(import.meta.dirname, 'overlay.js') });
    try {
      const shadow = await ctx.newPage();
      await shadow.goto(new URL('/shadow', server.url).href);
      const els = await Promise.all(['#deep', '#slotted', 'inner-panel', '#covered'].map((s) => shadow.locator(s).elementHandle()));
      // biome-ignore lint: the overlay is untyped browser script
      expect(await shadow.evaluate((e) => (window as any).__demo.hidden(e), els)).toEqual([false, false, false, true]);
    } finally {
      await ctx.close();
    }
  });

  test("a ring on what another ring of the scene has already is refused with that ring's label", async () => {
    const button = await page.locator('#b').elementHandle();
    const edge = await page.locator('#edge').elementHandle();
    const answers = await page.evaluate(
      ([b, e]) => {
        // biome-ignore lint: the overlay is untyped browser script
        const demo = (window as any).__demo;
        demo.clearHighlights();
        const first = demo.highlight([b], 'Interface');
        const again = demo.highlight([b], 'Conversation');
        // one element more is another ring
        const both = demo.highlight([b, e], 'Both');
        const rings = [...document.querySelectorAll('div')].filter((d) => ['Interface', 'Conversation', 'Both'].includes(d.textContent ?? '') && !d.children.length).map((d) => d.textContent);
        return { first, again, both, rings };
      },
      [button, edge] as const,
    );
    expect(answers).toEqual({ first: undefined, again: { same: 'Interface' }, both: undefined, rings: ['Interface', 'Both'] });
  });

  test('a label stays inside the window when its ring is at the edge', async () => {
    const button = await page.locator('#edge').elementHandle();
    const label = 'A label much longer than the button it belongs to';
    await page.evaluate(
      ([b, text]) => {
        // biome-ignore lint: the overlay is untyped browser script
        const demo = (window as any).__demo;
        demo.clearHighlights();
        demo.highlight([b], text);
      },
      [button, label] as const,
    );
    // the overlay places the label on the next frame: wait for two (a fixed 300 ms passed on a busy
    // machine before the first, and the label still sat above the window)
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const tag = await page.evaluate((text) => {
      const el = [...document.querySelectorAll('div')].find((d) => d.textContent === text && !d.children.length);
      const r = el?.getBoundingClientRect();
      return r && { left: r.left, top: r.top, right: r.right, bottom: r.bottom, height: r.height };
    }, label);
    expect(tag).toBeTruthy();
    expect(tag!.left).toBeGreaterThanOrEqual(0);
    expect(tag!.right).toBeLessThanOrEqual(800);
    // the button sits at the top, so the label goes below it, on one line
    expect(tag!.top).toBeGreaterThanOrEqual(0);
    expect(tag!.height).toBeLessThan(40);
  });
});
