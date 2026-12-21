import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { Director } from './director.ts';

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'obeya-skip-'))));
afterEach(() => {
  setSystemTime();
  rmSync(dir, { recursive: true, force: true });
});

const START = 1_800_000_000_000;

/**
 * A page whose waits pass on a clock of their own: `play` runs a script to its end, moving the
 * clock to each wait's end in turn, so a take of seconds runs in a moment. What the page is asked
 * to show (the fade, the label) is noted with the time it was asked.
 */
function virtualPage() {
  let clock = START;
  setSystemTime(new Date(clock));
  const timers: { at: number; resolve: () => void }[] = [];
  const shown: { what: string; at: number }[] = [];
  const page = {
    waitForTimeout: (ms: number) => new Promise<void>((resolve) => timers.push({ at: clock + ms, resolve })),
    evaluate: async (fn: () => unknown) => {
      shown.push({ what: String(fn).match(/__demo\.(\w+)/)?.[1] ?? '?', at: (clock - START) / 1000 });
    },
  } as unknown as Page;
  async function play(script: Promise<void>) {
    let done = false;
    script.then(() => (done = true));
    for (;;) {
      await new Promise((r) => setImmediate(r));
      if (done) return script;
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift();
      if (!next) throw new Error('the script waits for nothing');
      clock = next.at;
      setSystemTime(new Date(clock));
      next.resolve();
    }
  }
  return { page, play, shown };
}

const relative = (cuts: { from: number; to: number }[]) => cuts.map((c) => [c.from - START / 1000, c.to - START / 1000].map((s) => Math.round(s * 1000) / 1000));

test("a helper's quiet skip still running when the scene's skip fades leaves the fade in the video", async () => {
  const { page, play, shown } = virtualPage();
  const d = new Director(page, 'http://127.0.0.1:9/', dir, 'en');
  // the scene's skip from 0 to 8 s; a helper inside it waits in a quiet skip from 4 to 7 s
  await play(
    d.skip(async () => {
      await d.wait(4000);
      await d.skip(() => d.wait(3000), { quiet: true });
      await d.wait(1000);
    }),
  );
  expect(shown.map((s) => s.what)).toEqual(['whiteOut', 'timeJump', 'whiteIn']);
  expect(shown[0]!.at).toBe(5);
  // before: [0, 8], a hard jump from the page to white
  expect(relative(d.cuts)).toEqual([
    [0, 5],
    [5.3, 8],
  ]);
});

test('a quiet skip beside a jump cuts neither its label nor its fade back', async () => {
  const { page, play } = virtualPage();
  const d = new Director(page, 'http://127.0.0.1:9/', dir, 'en');
  // the jump shows its label and fades back from 6 to 7.55 s; the quiet skip runs from 5.5 to 9 s
  await play(Promise.all([d.skip(() => d.wait(6000)), d.wait(5500).then(() => d.skip(() => d.wait(3500), { quiet: true }))]).then(() => {}));
  expect(relative(d.cuts)).toEqual([
    [0, 5],
    [5.3, 6],
    [7.55, 9],
  ]);
});
