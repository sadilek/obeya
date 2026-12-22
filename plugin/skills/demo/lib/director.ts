// Records a narrated feature demo: a scripted walk through the running app, spoken in the voice the
// demo settings name (`settings.ts`), rendered as an MP4 with chapters and a caption track per
// subtitle language the settings list (`subtitles.ts`), plus a one-page report beside it. Without a voice (`none`)
// the video is silent and its captions tell the narration, each scene as long as it takes to read.
//
// A demo file default-exports nothing; it calls `runDemo(spec, import.meta.dirname)` and is run
// with plain `node demo.ts`. Everything lands in the demo file's directory. `node demo.ts --dry`
// only plays the scenes against the app, to find a scene that fails before a render does;
// `node demo.ts --revoice en` narrates the rendered demo anew in another language (`revoice.ts`);
// `node demo.ts --captions` writes its captions anew after a change to `sound.captions`.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Locator, Page } from 'playwright-core';
import { AppSound, hearWords, overlaps, type Sentence, sentenceBounds, sentenceStarts, sounding, type SoundSpec, soundNames, type Span } from './app-sound.ts';
import { ASSEMBLED, assemble, frameList, GAP_SECONDS, holdRenderLock, type Mark, type Report, recaption, run } from './assemble.ts';
import { type Clip, heardNotes, printHeard, synthesize, writeJobs } from './narration.ts';
import { type OwnerLine, readWav } from './owner-voice.ts';
import { revoice } from './revoice.ts';
import { answered, frameWidth, now, prioritize, Stillness, startScreencast, stayAwake } from './screencast.ts';
import { type DemoSettings, demoSettingsHere, type NarrationLanguage, silent, subtitleLanguages, withVoice } from './settings.ts';
import { checkSetup, describeSetup } from './setup.ts';
import { narrationTrack, readingTimes, sentencesOf, spokenTimes, subtitleTracks } from './subtitles.ts';
import { type Cut, cutsKeeping, laterLabel, videoTime } from './timeline.ts';

export type { Report } from './assemble.ts';

export interface Scene {
  /** Chapter title in the player. */
  title: string;
  /** Spoken while `run` executes, in the narration language, written as it should sound; its sentences are the captions. */
  say: string;
  run?: (d: Director) => Promise<void>;
}

export interface DemoSpec {
  title: string;
  baseUrl: string;
  viewport?: { width: number; height: number };
  /**
   * A video for a public page rather than one to share: the page at twice its pixels, as on a
   * Retina screen, nearly lossless frames, and gentle compression. About ten times the file size.
   */
  sharp?: boolean;
  /**
   * The app speaks in this demo (a conversation, a read-out): what the page plays goes on the video's
   * sound track with a caption per clip, the narration waits for it, and a take in which the two
   * speak at once fails. The page's microphone is a stand-in for `Director.ownerSays`.
   */
  sound?: SoundSpec;
  /** Runs once in an unrecorded context; its cookies and storage carry into the recording. */
  login?: (page: Page) => Promise<void>;
  /** Brings the recorded page to the opening shot. Not part of the video. */
  open: (d: Director) => Promise<void>;
  scenes: Scene[];
  report: Report;
}

/** Narration starts this long after its scene, so the eye lands before the voice does. */
const LEAD_SECONDS = 0.35;
/** How long `untilSpoken` waits for a narration held without end (`interlude`). */
const HELD_LIMIT = 200;
/** A wait shorter than this stays in the video rather than being cut (`Director.skip`). */
const MIN_CUT_SECONDS = 5;
/** The viewport of a demo that names none. */
const DEFAULT_VIEWPORT = { width: 1440, height: 900 };
/**
 * The plugin's Chromium, imported only once a browser is needed: importing it resolves Playwright,
 * so without Playwright a render gets as far as `checkSetup`, which lists it with what else is missing.
 */
const chromium = () => import('../../../lib/chromium.ts');

export class Director {
  readonly page: Page;
  readonly baseUrl: string;
  readonly workDir: string;
  /** The narration's language, in which a cut says how much later it is. */
  readonly #language: NarrationLanguage;
  /** A dry run (`--dry`) has no narration, so `untilSpoken` does not wait. */
  readonly #paced: boolean;
  #sceneStart = 0;
  /** Where the scene's clip may be split for the narration to wait (`sentenceBounds`): its start, each further sentence, its end. */
  #bounds = [0, 0];
  /** What the page plays (`DemoSpec.sound`). */
  readonly #sound?: AppSound;
  /** The stretches in which the script holds the narration (`interlude`), wall clock. */
  readonly #holds: Span[] = [];
  /**
   * Stretches `skip` cut out (two per jump: before and after its fade), in order and none
   * overlapping another: a skip inside a skip cuts its seconds once, and none cuts into the jump
   * of another (`#shown`).
   */
  readonly cuts: Cut[] = [];
  /** What each `skip` asked to cut, merged into `cuts`. */
  readonly #asked: Cut[] = [];
  /** What each jump shows (its fade to white; how much later it is and the fade back): never cut. */
  readonly #shown: Cut[] = [];

  // No parameter properties: Node runs this file by type stripping, which does not transform them.
  constructor(page: Page, baseUrl: string, workDir: string, language: NarrationLanguage, paced = true, sound?: AppSound) {
    this.page = page;
    this.baseUrl = baseUrl;
    this.workDir = workDir;
    this.#language = language;
    this.#paced = paced;
    this.#sound = sound;
  }

  /** `page.evaluate`, failing once the page has not answered for `PAGE_TIMEOUT_SECONDS`. */
  evaluate<R, A = undefined>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R> {
    // Playwright hands an element handle to `fn` as the element; the overlay takes either untyped.
    return answered(this.page.evaluate(fn as never, arg) as Promise<R>, 'a call into the page');
  }

  async goto(url: string) {
    await this.page.goto(new URL(url, this.baseUrl).toString());
    await this.page.waitForLoadState('networkidle').catch(() => {});
  }

  wait(ms: number) {
    return this.page.waitForTimeout(ms);
  }

  /**
   * Waits until `fraction` of this scene's narration has been spoken. Its sentences wait for the app:
   * one due while the page speaks (`DemoSpec.sound`) or in an `interlude` starts once that is over.
   */
  async untilSpoken(fraction = 1) {
    if (!this.#paced) return;
    const clip = this.#bounds.at(-1)! * fraction;
    for (let held: number | undefined; ; ) {
      // the narration's clock is the video's: what a cut took out is not in it
      const t = videoTime(now(), this.#sceneStart, this.cuts);
      const left = spokenAt(clip, this.#bounds, this.narrated()) - t;
      if (left <= 0) return;
      if (left < Infinity) held = undefined;
      else if (t - (held ??= t) > HELD_LIMIT)
        throw new Error(`the narration has been held for ${HELD_LIMIT} s: an interlude does not end, or waits itself for narration that comes after it (untilSpoken(${fraction}))`);
      // what the page plays in the meantime moves the sentences still to come
      await this.wait(Math.min(left, this.#sound ? 0.1 : Infinity) * 1000);
    }
  }

  /** Where the scene's sentences start, in seconds of the video from the scene's start, as far as is known now. */
  narrated(): number[] {
    const at = (t: number) => (t === Infinity ? t : videoTime(t, this.#sceneStart, this.cuts));
    const busy = [...(this.#sound?.spans() ?? []), ...this.#holds].map((s) => ({ from: at(s.from), to: at(s.to) }));
    return sentenceStarts(this.#bounds.slice(1).map((b, i) => b - this.#bounds[i]!), LEAD_SECONDS, busy);
  }

  /**
   * Runs `fn`, in which the app speaks (the owner asks, the app answers), between two sentences of
   * the narration: the one being said is said to its end first, and the next one starts once `fn` is
   * done and the app has said everything. The pauses in between, while the app thinks, stay free of
   * narration too.
   */
  async interlude<T>(fn: () => Promise<T>): Promise<T> {
    const sound = this.#sounds('interlude');
    if (this.#holds.at(-1)?.to === Infinity) return fn();
    const hold = { from: now(), to: Infinity };
    this.#holds.push(hold);
    try {
      if (this.#paced) {
        const starts = this.narrated();
        const last = starts.findLastIndex((s) => s < Infinity);
        const over = last < 0 ? 0 : starts[last]! + this.#bounds[last + 1]! - this.#bounds[last]!;
        const left = over - videoTime(now(), this.#sceneStart, this.cuts);
        if (left > 0) await this.wait(left * 1000);
      }
      const result = await fn();
      await sound.quiet((ms) => this.wait(ms));
      return result;
    } finally {
      hold.to = now();
    }
  }

  /**
   * Speaks a line as the owner (`ownerLines`) into the app's microphone, to its end; a sentence of the
   * narration being said is said to its end first. Where the app answers and more narration of the
   * scene follows, both belong in an `interlude`: between line and answer nothing sounds.
   */
  async ownerSays(line: Pick<OwnerLine, 'text' | 'file'>) {
    const sound = this.#sounds('ownerSays');
    await this.interlude(async () => {
      const wav = fs.readFileSync(line.file);
      const n = sound.line(line.text, wav);
      await this.page.evaluate(([w, i]) => window.__sound.speak(w, i), [wav.toString('base64'), n] as const);
    });
  }

  /** Waits until the app has said everything: nothing has sounded for a moment. */
  untilQuiet() {
    return this.#sounds('untilQuiet').quiet((ms) => this.wait(ms));
  }

  #sounds(helper: string): AppSound {
    if (!this.#sound) throw new Error(`d.${helper} is for a demo in which the app speaks: name the app in the spec, sound: { app: '…' }`);
    return this.#sound;
  }

  /**
   * Runs `fn`, a wait in which nothing worth watching happens (an agent at work, a build), and
   * cuts it from the video: the picture fades to white, says how much later it is, and fades back.
   * A wait shorter than `MIN_CUT_SECONDS` stays in the video: the flash would disturb more than
   * the wait. The narration goes on across the cut, so call it after `untilSpoken(1)`. `quiet`: a
   * latency of the app rather than time passing (a reply that takes a few seconds), cut whole and
   * without the flash, as a cut in a film; telling the viewer how much later it is would make it
   * look like a wait they will have.
   */
  async skip(fn: () => Promise<void>, o: { quiet?: boolean } = {}) {
    if (!this.#paced) return fn();
    const from = now();
    if (o.quiet) {
      await fn();
      this.#cut({ from, to: now() });
      return;
    }
    const done = fn().then(() => true);
    if (await Promise.race([done, this.wait(MIN_CUT_SECONDS * 1000).then(() => false)])) return;
    // Long enough: what was waited so far goes without a trace, the rest falls into the white.
    // The fade stays in the video, also where a skip inside `fn` (a helper's quiet one) still runs:
    // open-ended until the fade is through, as that skip may end within it.
    const fade = { from: now(), to: Infinity };
    this.#shown.push(fade);
    await this.evaluate(() => window.__demo.whiteOut());
    await this.wait(300);
    fade.to = now();
    await done;
    const to = now();
    const back = { from: to, to: Infinity };
    this.#shown.push(back);
    this.#cut({ from, to: fade.from }, { from: fade.to, to });
    await this.evaluate((l) => window.__demo.timeJump(l), laterLabel(to - from, this.#language));
    await this.wait(1100);
    await this.evaluate(() => window.__demo.whiteIn());
    await this.wait(450);
    back.to = now();
    this.#cut();
  }

  /** Starts the take's cuts afresh: what `open` cut is no part of the video. */
  forgetCuts() {
    this.#asked.length = 0;
    this.#shown.length = 0;
    this.#cut();
  }

  /**
   * Keeps `cuts`, also in `cuts.json` of the work directory (wall clock, s), for a scratch Obeya
   * that plays this take's agents back (`--replay`): what was cut goes by in a moment there.
   */
  #cut(...cuts: Cut[]) {
    this.#asked.push(...cuts);
    this.cuts.splice(0, this.cuts.length, ...cutsKeeping(this.#asked, this.#shown));
    fs.writeFileSync(path.join(this.workDir, 'cuts.json'), JSON.stringify(this.cuts));
  }

  async pointAt(target: Locator) {
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    if (!box) throw new Error(`cannot point at an invisible element: ${target}`);
    await this.evaluate(
      ([x, y]) => window.__demo.moveTo(x, y),
      [box.x + Math.min(box.width / 2, 60), box.y + box.height / 2],
    );
    await this.wait(750);
  }

  async click(target: Locator) {
    await this.pointAt(target);
    await this.evaluate(() => window.__demo.ripple());
    await target.click();
    await this.wait(350);
  }

  /** Clears the field and types `text` at a readable pace. */
  async type(target: Locator, text: string) {
    await this.click(target);
    await target.press('ControlOrMeta+a');
    await target.press('Backspace');
    await target.pressSequentially(text, { delay: 110 });
  }

  /** Drags `from` onto `to` (an element's centre or a point), the pointer moving with the mouse. */
  async drag(from: Locator, to: Locator | { x: number; y: number }, ms = 1200) {
    await this.pointAt(from);
    const a = await center(from);
    const b = 'x' in to ? to : await center(to);
    const mouse = this.page.mouse;
    await mouse.move(a.x, a.y);
    await mouse.down();
    const steps = Math.max(10, Math.round(ms / 40));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      const x = a.x + (b.x - a.x) * e;
      const y = a.y + (b.y - a.y) * e;
      await mouse.move(x, y);
      await this.evaluate(([px, py]) => window.__demo.moveTo(px, py, true), [x, y]);
      await this.wait(ms / steps);
    }
    await mouse.up();
    await this.wait(350);
  }

  async scrollTo(target: Locator, block: 'start' | 'center' | 'end' = 'center') {
    await answered(
      target.evaluate((el, b) => el.scrollIntoView({ behavior: 'smooth', block: b }), block),
      'a call into the page',
    );
    await this.wait(900);
  }

  /**
   * Rings one or more elements; the rings follow scrolling and last until the next scene. An element
   * hidden behind another part of the page fails the scene: its ring would stand around something
   * else, mostly another match of the same locator that the page shows.
   */
  async highlight(targets: Locator | Locator[], label?: string) {
    const handles = [];
    for (const t of [targets].flat()) handles.push(await t.elementHandle());
    const hidden: boolean[] = await this.evaluate((els) => window.__demo.hidden(els), handles);
    const behind = [targets].flat().filter((_, i) => hidden[i]);
    if (behind.length) throw new Error(`cannot highlight what lies hidden behind another part of the page (another match of the locator?): ${behind.join(', ')}`);
    const ringed = await this.evaluate(([els, l]) => window.__demo.highlight(els, l), [handles, label] as const);
    if (ringed?.same !== undefined)
      throw new Error(
        `highlight${label ? ` "${label}"` : ''} rings what the highlight${ringed.same ? ` "${ringed.same}"` : ''} of this scene rings already: its locator probably matched another element than meant (a text that also stands inside a longer one, say). To give the same element another label, clearHighlights() first.`,
      );
    await this.wait(400);
  }

  clearHighlights() {
    return this.evaluate(() => window.__demo.clearHighlights());
  }

  /** Shows an image over the page, scrolled so that `top` (0..1 of its height) is at the top. */
  async showImage(file: string, top = 0, caption?: string) {
    const src = `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`;
    await this.evaluate(([s, t, c]) => window.__demo.showImage(s, t, c), [src, top, caption] as const);
    await this.wait(600);
  }

  async panImage(top: number) {
    await this.evaluate((t) => window.__demo.panImage(t), top);
    await this.wait(1300);
  }

  hideImage() {
    return this.evaluate(() => window.__demo.hideImage());
  }

  /**
   * Clicks a control that produces a PDF and returns its pages as PNG files. The PDF is taken from
   * the network response, not from the tab it opens in: apps often open an empty tab first and
   * point it at the PDF only once the request is done.
   */
  async pdfFrom(target: Locator, name: string): Promise<string[]> {
    const responsePromise = this.page.context().waitForEvent('response', {
      predicate: (r) => (r.headers()['content-type'] ?? '').includes('application/pdf'),
      timeout: 60_000,
    });
    const popups: Page[] = [];
    const onPopup = (p: Page) => popups.push(p);
    this.page.on('popup', onPopup);
    await this.click(target);
    const response = await responsePromise;
    const bytes = await response.body();
    this.page.off('popup', onPopup);
    for (const p of popups) await p.close().catch(() => {});
    await this.page.bringToFront();
    const pdf = path.join(this.workDir, `${name}.pdf`);
    fs.writeFileSync(pdf, bytes);
    run('pdftoppm', ['-r', '130', '-png', pdf, path.join(this.workDir, name)]);
    return fs
      .readdirSync(this.workDir)
      .filter((f) => f.startsWith(`${name}-`) && f.endsWith('.png'))
      .sort()
      .map((f) => path.join(this.workDir, f));
  }

  /** Starts a scene whose clip may be split at `bounds` (`sentenceBounds`): one of `[0, length]` is spoken in one go. */
  beginScene(bounds: number[]) {
    this.#sceneStart = now();
    this.#bounds = bounds;
    this.#holds.length = 0;
    return this.#sceneStart;
  }
}

declare global {
  interface Window {
    // Defined by overlay.js.
    // biome-ignore lint: the overlay is untyped browser script
    __demo: any;
    // Defined by app-sound.js, in a demo with `sound`.
    // biome-ignore lint: untyped browser script
    __sound: any;
  }
}

/** When `clip` seconds of a scene's clip have been said, its sentences (split at `bounds`) starting at `starts`. */
function spokenAt(clip: number, bounds: number[], starts: number[]) {
  const i = Math.max(0, bounds.slice(1).findIndex((b) => clip <= b + 1e-6));
  return starts[i]! + clip - bounds[i]!;
}

async function center(target: Locator) {
  const box = await target.boundingBox();
  if (!box) throw new Error(`cannot drag an invisible element: ${target}`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * Bun closes a pipe of a child process when the process object is garbage collected, after the
 * descriptor has gone to the next child: the recording browser lost its DevTools pipe a few
 * seconds into the take (once the login browser was collected), and Playwright under Bun never
 * noticed, so the render waited forever (Bun 1.3.12, 2026-10-09). A demo started with `bun` runs
 * again under Node and ends with its exit code.
 */
function underNode() {
  if (!process.versions.bun) return;
  console.warn('the director runs under Node, not Bun: running this demo again with `node`');
  const r = spawnSync('node', process.argv.slice(1), { stdio: 'inherit' });
  if (r.error) throw new Error(`the director needs Node, which could not be started (${r.error.message}); run the demo with \`node demo.ts\``);
  process.exit(r.status ?? 1);
}

/**
 * Headless Chrome with its window the size of the viewport: in a window of another size the
 * screencast captured only the top 813 of 900 pixels. It asks for the stronger of two graphics
 * chips (Windows and macOS; Linux ignores it), which hands the screencast more frames on a busy machine.
 * At `scale` above 1 the whole browser runs at that device scale: Chrome's screencast sent frames at
 * one pixel per point whatever the page's own scale (`deviceScaleFactor`), so `sharp` was not.
 */
async function launch(viewport: { width: number; height: number }, scale = 1) {
  const args = [`--window-size=${viewport.width},${viewport.height}`, '--force_high_performance_gpu'];
  if (scale > 1) args.push(`--force-device-scale-factor=${scale}`);
  return (await chromium()).launchChromium({ args });
}

/** A context of the demo's browser, whose pages speak nothing out loud (`SILENT_SPEECH`). */
async function newContext(browser: Browser, options: Parameters<Browser['newContext']>[0]) {
  const ctx = await browser.newContext(options);
  await ctx.addInitScript({ path: (await chromium()).SILENT_SPEECH });
  return ctx;
}

/**
 * For looking at the app before writing the scenes: opens `url` in the demo's browser and viewport,
 * runs `fn` and closes. Run it from a file in the demo directory (`node explore.ts`); importing this
 * module is what resolves Playwright.
 */
export async function explore(url: string, fn: (page: Page) => Promise<void>, viewport = DEFAULT_VIEWPORT) {
  underNode();
  const browser = await launch(viewport);
  try {
    const page = await (await newContext(browser, { viewport, deviceScaleFactor: 1 })).newPage();
    await page.goto(url);
    await page.waitForLoadState('networkidle').catch(() => {});
    await fn(page);
  } finally {
    await browser.close();
  }
}

/** A render of a demo: the demo, its viewport, its work directory and the settings it renders with. */
interface Render {
  spec: DemoSpec;
  viewport: { width: number; height: number };
  work: string;
  settings: DemoSettings;
}

async function login(spec: DemoSpec, viewport: { width: number; height: number }, dir: string) {
  const stateFile = path.join(dir, 'state.json');
  if (!spec.login) return undefined;
  const browser = await launch(viewport);
  const ctx = await newContext(browser, { viewport });
  const page = await ctx.newPage();
  try {
    await spec.login(page);
  } catch (error) {
    throw await failure('login', page, dir, error);
  }
  await ctx.storageState({ path: stateFile });
  await browser.close();
  return stateFile;
}

/**
 * The error for a step of the demo that failed: which step, the page's URL, a screenshot of it and
 * the cause, each on its own line, so the screenshot's path is not taken for the page's address;
 * where the director stood still since the app was staged (`stillness`), that as the likely cause.
 */
async function failure(step: string, page: Page, dir: string, error: unknown, stillness?: Stillness) {
  const shot = path.join(dir, 'failure.png');
  const captured = await page.screenshot({ path: shot, timeout: 10_000 }).then(
    () => true,
    () => false,
  );
  await closeBrowser(page.context().browser());
  // Playwright's message names the call and the locator it waited for; its colours are noise here.
  const cause = (error instanceof Error ? error.message : String(error)).replace(/\x1b\[[0-9;]*m/g, '').trim();
  const still = stillness?.stillCause();
  const lines = [
    `${step} failed`,
    `  URL: ${page.url()}`,
    `  Screenshot: ${captured ? shot : 'none (the page could not be captured)'}`,
    `  Cause: ${cause.split('\n').join('\n    ')}`,
    ...(still && still !== cause ? [`  Likely cause: ${still}`] : []),
  ];
  return new Error(lines.join('\n'), { cause: error });
}

/** Closes the browser, and gives up on one whose page hangs after a while instead of waiting with it. */
async function closeBrowser(browser: Browser | null) {
  if (browser) await answered(browser.close(), 'closing the browser', 10).catch(() => {});
}

function sceneName(i: number, spec: DemoSpec) {
  return `scene ${i + 1}/${spec.scenes.length} "${spec.scenes[i]!.title}"`;
}

/** The recording browser, with the overlay, on the opening shot; from then on, a watch on whether the director stands still. */
async function openPage({ spec, viewport, work, settings }: Render, paced: boolean) {
  const storageState = await login(spec, viewport, work);
  const stillness = new Stillness();
  const scale = spec.sharp ? 2 : 1;
  const browser = await launch(viewport, scale);
  const ctx = await newContext(browser, { viewport, storageState, deviceScaleFactor: scale });
  await ctx.addInitScript({ path: path.join(import.meta.dirname, 'overlay.js') });
  const sound = spec.sound && new AppSound();
  await sound?.listen(ctx);
  const page = await ctx.newPage();
  const d = new Director(page, spec.baseUrl, work, settings.language, paced, sound);
  try {
    await spec.open(d);
  } catch (error) {
    throw await failure('open', page, work, error, stillness);
  }
  // at once: a glide from the window's centre would still run when the take starts
  await d.evaluate(() => window.__demo.moveTo(window.innerWidth * 0.6, window.innerHeight * 0.55, true));
  return { browser, ctx, page, d, sound, stillness, scale };
}

/**
 * `--dry`: login, open and every scene in the order of a render, against the running app, with no
 * narration, setup check, screencast or ffmpeg; `untilSpoken` does not wait. Ends with a line per
 * scene, or with the first one that failed.
 */
async function dryRun(r: Render) {
  const { spec, work } = r;
  const { browser, d, stillness } = await openPage(r, false);
  const took: number[] = [];
  for (const [i, scene] of spec.scenes.entries()) {
    await d.clearHighlights();
    console.log(sceneName(i, spec));
    const start = now();
    try {
      await scene.run?.(d);
    } catch (error) {
      throw await failure(sceneName(i, spec), d.page, work, error, stillness);
    }
    took.push(now() - start);
  }
  await browser.close();
  console.log(`\ndry run: all ${spec.scenes.length} scenes ran through`);
  spec.scenes.forEach((s, i) => console.log(`  ${String(i + 1).padStart(2)}  ok  ${took[i]!.toFixed(1).padStart(5)} s  ${s.title}`));
}

/** `--narration`: the clips alone, cached for the render, with what was heard of them. */
function narrateOnly({ spec, work, settings }: Render) {
  if (silent(settings)) return console.log('narration only: no voice, so nothing to synthesise');
  const clips = synthesize(spec.scenes.map((s) => s.say), work, settings);
  console.log(`narration only: ${clips.length} clips cached, ${clips.reduce((t, c) => t + c.seconds, 0).toFixed(0)} s spoken`);
  const heard = heardNotes(clips);
  heard.stumbled.forEach((lines, i) => lines.forEach((line) => console.log(`  ${String(i + 1).padStart(2)}  ${line}`)));
  printHeard(heard);
}

/**
 * Everything a take needs before it starts: the subtitles' translations, the clips (none without a
 * voice) and each sentence's time. Undefined when a translation is missing: the render stops with
 * exit code 2 and what to translate, before anything is recorded.
 */
function prepare({ spec, work, settings }: Render) {
  const { language } = settings;
  // a silent scene lasts as long as its slowest language takes to read
  const source = { language, scenes: spec.scenes.map((s) => ({ title: s.title, sentences: sentencesOf(s.say, language) })) };
  const subtitles = subtitleTracks(work, source, subtitleLanguages(settings));
  if ('brief' in subtitles) {
    console.log(subtitles.brief);
    process.exitCode = 2;
    return undefined;
  }
  // all of the take before goes, and only now, before the narration that replaces its own: a render
  // that stops before recording keeps it for re-voicing, with the narration it was taken with, and one
  // that stops later leaves nothing of it to be taken for its own
  for (const f of ['frames', 'frames.txt', 'sound', ASSEMBLED]) fs.rmSync(path.join(work, f), { recursive: true, force: true });
  const { tracks } = subtitles;
  const narration = narrationTrack(source);
  const says = spec.scenes.map((s) => s.say);
  writeJobs(says, work);
  const clips: Clip[] | undefined = silent(settings) ? undefined : synthesize(says, work, settings);
  // each sentence's time: from its first word as the clip was heard back, or as long as it takes to read in the slowest of the subtitles' languages
  const timings = spec.scenes.map((_, i) => (clips ? spokenTimes(clips[i]!.seconds, narration.scenes[i]!, clips[i]!.timed) : { sentences: readingTimes(tracks.map((t) => t.scenes[i]!)) }));
  return { tracks, narration, clips, scenes: spec.scenes.map((s, i) => spokenScene(s.title, narration.scenes[i]!, timings[i]!, clips?.[i], !!spec.sound)) };
}

/** A scene's narration as a take needs it: its sentences, how long each is, and where its clip may wait (`bounds`). */
interface Spoken {
  title: string;
  text: string[];
  timing: { sentences: number[]; words?: number[][] };
  bounds: number[];
  /** Where each sentence sounds in the clip, without the silence around it. */
  sounds: (Span | undefined)[];
}

/** `waits`: the app speaks in the demo, so the narration may have to wait between any two sentences. */
function spokenScene(title: string, text: string[], timing: Spoken['timing'], clip: Clip | undefined, waits: boolean): Spoken {
  const { sentences } = timing;
  const whole = [0, sentences.reduce((a, b) => a + b, 0)];
  if (!waits || !sentences.length) return { title, text, timing, bounds: whole, sounds: [] };
  if (!clip) {
    // read, not heard: each sentence for as long as its caption stands
    const bounds = sentences.reduce((at, s) => [...at, at.at(-1)! + s], [0]);
    return { title, text, timing, bounds, sounds: sentences.map((_, i) => ({ from: bounds[i]!, to: bounds[i + 1]! })) };
  }
  const pcm = readWav(clip.file);
  const bounds = sentenceBounds(pcm, sentences, !!clip.timed?.length);
  return { title, text, timing, bounds, sounds: sentences.map((_, i) => sounding(pcm, bounds[i]!, bounds[i + 1]!)) };
}

/**
 * Records the scenes: the frames in `.work/frames`, held as long as the take shows them (`frames.txt`,
 * less what `skip` cut), and where each scene sits in the video.
 */
async function take(r: Render, scenes: Spoken[]) {
  const { spec, viewport, work } = r;
  const framesDir = path.join(work, 'frames');
  fs.mkdirSync(framesDir, { recursive: true });

  const { browser, ctx, page, d, sound, stillness, scale } = await openPage(r, true);
  // this take's cuts, none so far (`Director.#cut`): after the login, which may stage a playback of
  // the take before, and without those of `open`, which is no part of the video
  d.forgetCuts();
  const cast = await startScreencast(ctx, page, framesDir, viewport, scale, stillness);
  // The take starts once a frame has come: at twice the pixels the first one took seconds, and what
  // the page showed until then was missing from the video.
  try {
    await Promise.race([cast.first, cast.stalled]);
  } catch (error) {
    throw await failure('the start of the take', page, work, error, stillness);
  }
  // what the app said while it opened is no part of the video, its last words included
  await sound?.quiet((ms) => d.wait(ms));
  await d.wait(500);
  const t0 = now();
  const marks: Mark[] = [];
  const sentences: Sentence[] = [];
  for (const [i, scene] of spec.scenes.entries()) {
    let start = 0;
    console.log(sceneName(i, spec));
    try {
      // A scene can wait without touching the page (`untilSpoken`, `wait`): a page that hangs then
      // shows as a screencast without frames.
      const played = (async () => {
        await d.clearHighlights();
        start = d.beginScene(scenes[i]!.bounds);
        await scene.run?.(d);
        await d.untilSpoken(1);
        if (sound?.since(start)) await d.untilQuiet();
        await d.wait(GAP_SECONDS * 1000);
      })();
      await Promise.race([played, cast.stalled]);
    } catch (error) {
      throw await failure(sceneName(i, spec), page, work, error, stillness);
    }
    // In video time: what `skip` cut out is gone from the scenes after it.
    const at = videoTime(start, t0, d.cuts);
    const { bounds, sounds, text, timing } = scenes[i]!;
    const starts = d.narrated().map((s) => at + s);
    const pauses = starts.map((s, k) => (k ? s - starts[k - 1]! - (bounds[k]! - bounds[k - 1]!) : 0));
    marks.push({
      title: scene.title, start: at, speechStart: starts[0]!, speechEnd: starts.at(-1)! + bounds.at(-1)! - bounds.at(-2)!, ...timing,
      ...(pauses.some((p) => p > 0.001) ? { pauses, bounds } : {}),
    });
    sounds.forEach((s, k) => s && sentences.push({ scene: i + 1, title: scene.title, text: text[k]!, from: starts[k]! + s.from - bounds[k]!, to: starts[k]! + s.to - bounds[k]! }));
    // at once rather than after the whole take; the frames without their list are no demo to re-voice
    const clash = sound && overlaps(sentences, sound.placed(t0, now(), d.cuts), soundNames(spec.sound!, r.settings.language));
    if (clash) {
      await closeBrowser(browser);
      throw new Error(clash);
    }
  }
  const tEnd = now() + 0.8;
  try {
    await Promise.race([d.wait(800), cast.stalled]);
    await cast.stop();
  } catch (error) {
    throw await failure('the end of the take', page, work, error, stillness);
  }
  // its sound may still be on its way from the page, or from the app
  const said = await sound?.said(t0, tEnd, d.cuts, path.join(work, 'sound'), (wav) => hearWords(wav, r.settings.language));
  await closeBrowser(browser);
  // restore the director's priority from before the take (below normal under a worker); ffmpeg itself runs with background priority
  await prioritize(null, cast.before);
  const cut = cast.frames.find((f) => Math.round(f.width) !== viewport.width || Math.round(f.height) !== viewport.height);
  if (cut) console.warn(`screencast frames are ${Math.round(cut.width)}×${Math.round(cut.height)}, not ${viewport.width}×${viewport.height}: part of the page is missing`);
  const pixels = scale > 1 && cast.frames[0] ? frameWidth(cast.frames[0].file) : undefined;
  if (pixels && pixels < viewport.width * scale) console.warn(`screencast frames are ${pixels} pixels wide, not ${viewport.width * scale}: the sharp video is scaled up from them`);

  const list = path.join(work, 'frames.txt');
  frameList(cast.frames, t0, tEnd, d.cuts, list);
  return { list, marks, said, total: videoTime(tEnd, t0, d.cuts), cuts: d.cuts };
}

export async function runDemo(spec: DemoSpec, demoDir: string) {
  underNode();
  stayAwake();
  const revoicing = process.argv.indexOf('--revoice');
  if (revoicing >= 0) return revoice(demoDir, process.argv[revoicing + 1]);
  const mode = process.argv.includes('--dry') ? 'dry' : process.argv.includes('--narration') ? 'narration' : 'render';
  const saved = demoSettingsHere();
  // `DEMO_VOICE` names another provider, or a `.wav` to clone
  const override = process.env.DEMO_VOICE;
  const voiceName = override?.endsWith('.wav') ? path.basename(override, '.wav') : override;
  // The voice of the settings renders next to the script; another one gets its own subdirectory,
  // so two renders of one demo can be compared side by side.
  const outDir = !voiceName || override === saved.voice ? demoDir : path.join(demoDir, voiceName);
  const work = path.join(outDir, '.work');
  fs.mkdirSync(work, { recursive: true });
  holdRenderLock(work);
  if (process.argv.includes('--captions')) return recaption(outDir, spec.sound);
  const r: Render = { spec, viewport: spec.viewport ?? DEFAULT_VIEWPORT, work, settings: withVoice(saved, override) };
  if (mode === 'dry') return dryRun(r);
  // Everything the render needs is there before it starts, or it stops with the whole list.
  const setup = await checkSetup(r.settings, { narrationOnly: mode === 'narration' });
  if (setup.items.some((i) => i.state === 'missing')) throw new Error(`cannot render yet:\n${describeSetup(setup)}`);
  if (mode === 'narration') return narrateOnly(r);
  const prepared = prepare(r);
  if (!prepared) return;
  const { list, marks, said, total, cuts } = await take(r, prepared.scenes);
  assemble({
    outDir, work, list, clips: prepared.clips, marks, total, viewport: r.viewport, sharp: !!spec.sharp,
    title: spec.title, narration: prepared.narration, tracks: prepared.tracks, report: spec.report, language: r.settings.language,
    ...(said && spec.sound ? { sound: { said, spec: spec.sound } } : {}),
  });
  if (cuts.length) console.log(`cut ${Math.round(cuts.reduce((s, c) => s + c.to - c.from, 0))} s of waiting`);
}
