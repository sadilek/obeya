import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { launchChromium, SILENT_SPEECH } from './chromium.ts';

const SOURCE = readFileSync(SILENT_SPEECH, 'utf8');

/** An event as the script makes them: `utterance`, `charIndex` and `error` as its init gives them. */
class SpeechEvent extends Event {
  constructor(type: string, init: object) {
    super(type);
    Object.assign(this, init);
  }
}

class Utterance extends EventTarget {
  readonly [Symbol.toStringTag] = 'SpeechSynthesisUtterance';
  constructor(
    readonly text: string,
    readonly rate = 1,
  ) {
    super();
  }
}

/** The browser's own synthesis, which speaks out loud: the script has to keep every call from it. */
class LoudSynthesis {
  speak() {
    throw new Error('spoke out loud');
  }
  pause() {
    throw new Error('paused the system voice');
  }
  resume() {
    throw new Error('resumed the system voice');
  }
  cancel() {
    throw new Error('cancelled the system voice');
  }
}

// The script on a window of its own with the clock in the test's hands: the times are exact,
// whatever else the machine does.
describe('silent speech', () => {
  let synth: Pick<SpeechSynthesis, 'speaking' | 'pending' | 'paused' | 'pause' | 'resume' | 'cancel'> & { speak(utterance: unknown): void };
  let userActivation: { hasBeenActive: boolean };
  /** Every event so far: text, type, its detail (the error or the character index) and when it came (ms). */
  let log: [string, string, string | number, number][];
  let began: number;

  beforeEach(() => {
    jest.useFakeTimers();
    began = performance.now();
    log = [];
    userActivation = { hasBeenActive: true };
    // a class per test: the script changes its prototype
    synth = new (class extends LoudSynthesis {})() as unknown as typeof synth;
    new Function('window', 'navigator', 'SpeechSynthesisEvent', 'SpeechSynthesisErrorEvent', SOURCE)({ speechSynthesis: synth }, { userActivation }, SpeechEvent, SpeechEvent);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  const say = (text: string, { rate, onstart }: { rate?: number; onstart?: () => void } = {}) => {
    const utterance = new Utterance(text, rate);
    for (const type of ['start', 'pause', 'resume', 'end', 'error'])
      utterance.addEventListener(type, (e) => {
        const { error, charIndex } = e as unknown as { error?: string; charIndex: number };
        log.push([text, type, error ?? charIndex, Math.round(performance.now() - began)]);
      });
    if (onstart) utterance.addEventListener('start', onstart);
    synth.speak(utterance);
  };

  test('a page the user has not touched yet may not speak, as in Chrome', () => {
    userActivation.hasBeenActive = false;
    say('Lena');
    jest.advanceTimersByTime(1000);
    expect(log).toEqual([['Lena', 'error', 'not-allowed', expect.any(Number)]]);
    expect(synth.speaking).toBe(false);
  });

  test('utterances take turns and end after about as long as saying them takes', () => {
    say('Lena');
    say('Hallo Welt', { rate: 2 });
    expect(log).toEqual([]);
    jest.advanceTimersByTime(100);
    expect([synth.speaking, synth.pending]).toEqual([true, true]);
    jest.advanceTimersByTime(1000);
    expect([synth.speaking, synth.pending]).toEqual([false, false]);
    expect(log.map(([text, type, detail]) => [text, type, detail])).toEqual([
      ['Lena', 'start', 0],
      ['Lena', 'end', 4],
      ['Hallo Welt', 'start', 0],
      ['Hallo Welt', 'end', 10],
    ]);
    // 70 ms a character at rate 1, half of it at rate 2
    const [lenaStart, lenaEnd, halloStart, halloEnd] = log.map(([, , , ms]) => ms);
    expect([lenaEnd! - lenaStart!, halloStart! - lenaEnd!, halloEnd! - halloStart!]).toEqual([280, 0, 350]);
  });

  test('pause holds the utterance and resume goes on with it', () => {
    say('Lena');
    jest.advanceTimersByTime(50);
    synth.pause();
    expect([synth.paused, synth.speaking]).toEqual([true, true]);
    jest.advanceTimersByTime(400);
    synth.resume();
    expect(synth.paused).toBe(false);
    jest.advanceTimersByTime(1000);
    expect(log.map(([, type]) => type)).toEqual(['start', 'pause', 'resume', 'end']);
    // its 280 ms of speaking, the pause not counted
    const [start, pause, resume, end] = log.map(([, , , ms]) => ms);
    expect([resume! - pause!, end! - start!]).toEqual([400, 680]);
  });

  test('cancel ends the one that speaks and those that wait', () => {
    say('eins');
    say('zwei');
    jest.advanceTimersByTime(50);
    synth.cancel();
    jest.advanceTimersByTime(1000);
    expect(log.map(([text, type, detail]) => [text, type, detail])).toEqual([
      ['eins', 'start', 0],
      ['eins', 'error', 'interrupted'],
      ['zwei', 'error', 'canceled'],
    ]);
  });

  test('a start handler may pause or cancel', () => {
    say('Lena', { onstart: () => synth.pause() });
    jest.advanceTimersByTime(500);
    expect(log.map(([, type]) => type)).toEqual(['start', 'pause']);
    synth.resume();
    jest.advanceTimersByTime(1000);
    expect(log.map(([, type]) => type)).toEqual(['start', 'pause', 'resume', 'end']);

    log = [];
    say('eins', { onstart: () => synth.cancel() });
    jest.advanceTimersByTime(1000);
    expect(log.map(([, type, detail]) => [type, detail])).toEqual([
      ['start', 0],
      ['error', 'interrupted'],
    ]);
  });
});

// What only a browser tells: its own events and user activation, and an utterance of another frame.
test('silent speech in a real browser, as the demo loads it', async () => {
  const browser = await launchChromium();
  try {
    const ctx = await browser.newContext();
    await ctx.addInitScript({ path: SILENT_SPEECH });
    const page = await ctx.newPage();
    // goto, not setContent: Playwright writes that content as a user gesture
    await page.goto(`data:text/html,${encodeURIComponent(`<button onclick="clicked = said(window).then(async (own) => [own, await said(frames[0])])">go</button><iframe srcdoc="<p>frame</p>"></iframe><script>
      window.said = (from) => new Promise((resolve) => {
        const u = new from.SpeechSynthesisUtterance('ja');
        u.rate = 10;
        u.onend = () => resolve('end');
        u.onerror = (e) => resolve(e.error);
        speechSynthesis.speak(u);
      });
      window.untouched = said(window);
    </script>`)}`);
    // spoken by the page's own scripts: what Playwright evaluates counts as a user gesture
    await page.click('button');
    expect(await page.evaluate('untouched')).toBe('not-allowed');
    expect(await page.evaluate('clicked')).toEqual(['end', 'end']);
    expect(await page.frames()[1]!.evaluate('!!speechSynthesis.__silent')).toBe(true);
  } finally {
    await browser.close();
  }
}, 60_000);
