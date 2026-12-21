import { describe, expect, test } from 'bun:test';
import { CLOCK, cutsKeeping, cutUnion, frameDurations, laterLabel, onPaintTime, readClock, videoTime } from './timeline.ts';

const frame = (t: number) => ({ file: `f${t}`, t, width: 1440, height: 900 });

describe('the video timeline', () => {
  test('a cut takes its stretch out of everything after it', () => {
    const cuts = [{ from: 110, to: 140 }];
    expect(videoTime(105, 100, cuts)).toBe(5);
    expect(videoTime(120, 100, cuts)).toBe(10);
    expect(videoTime(150, 100, cuts)).toBe(20);
    expect(videoTime(150, 100, [...cuts, { from: 145, to: 148 }])).toBe(17);
  });

  test('a cut inside a cut, or two overlapping, takes each second out once', () => {
    const nested = [{ from: 115, to: 120 }, { from: 110, to: 140 }];
    expect(videoTime(150, 100, nested)).toBe(20);
    expect(videoTime(150, 100, [{ from: 110, to: 130 }, { from: 120, to: 140 }])).toBe(20);
    expect(cutUnion([{ from: 120, to: 140 }, { from: 110, to: 130 }, { from: 145, to: 148 }])).toEqual([
      { from: 110, to: 140 },
      { from: 145, to: 148 },
    ]);
  });

  test("what a jump shows stays, whatever cut spans it", () => {
    // a scene's skip from 100 to 108, fading 105 to 105.3; a quiet skip inside it from 104 to 107
    const asked = [{ from: 100, to: 105 }, { from: 105.3, to: 108 }, { from: 104, to: 107 }];
    expect(cutsKeeping(asked, [{ from: 105, to: 105.3 }])).toEqual([
      { from: 100, to: 105 },
      { from: 105.3, to: 108 },
    ]);
    // a jump still fading (open-ended) keeps everything after its start until it is through
    expect(cutsKeeping([{ from: 104, to: 107 }], [{ from: 105, to: Infinity }])).toEqual([{ from: 104, to: 105 }]);
    expect(cutsKeeping([{ from: 110, to: 112 }], [{ from: 105, to: 105.3 }])).toEqual([{ from: 110, to: 112 }]);
  });

  test('a cut before the video starts takes nothing from it', () => {
    expect(videoTime(110, 100, [{ from: 90, to: 95 }])).toBe(10);
    expect(videoTime(110, 100, [{ from: 95, to: 102 }])).toBe(8);
  });

  test('frames across nested cuts fill the video as long as narration and chapters run', () => {
    // a frame every 0.1 s for a minute, with quiet skips nested in a longer one, as a scene whose
    // helper skips inside the scene's own skip
    const frames = Array.from({ length: 600 }, (_, i) => frame(100 + i / 10));
    const cuts = [
      { from: 115, to: 118 },
      { from: 112, to: 125 },
      { from: 131, to: 133 },
      { from: 130.5, to: 133.2 },
    ];
    const held = frameDurations(frames, 100, 160, cuts);
    const total = videoTime(160, 100, cuts);
    expect(total).toBeCloseTo(60 - 13 - 2.7, 6);
    expect(held.reduce((s, h) => s + h.seconds, 0)).toBeCloseTo(total, 2);
    // the frame painted at 150 s shows where a chapter starting then is placed
    let at = 0;
    for (const h of held) {
      if (h.file === 'f150') break;
      at += h.seconds;
    }
    expect(at).toBeCloseTo(videoTime(150, 100, cuts), 2);
  });

  test('a frame is held until the next one, less the cut, and one seen only inside the cut is dropped', () => {
    const frames = [frame(99), frame(105), frame(120), frame(130), frame(145)];
    const held = frameDurations(frames, 100, 150, [{ from: 110, to: 140 }]);
    // f105 runs to the cut; f120 shows only inside it; f130 is the last state before it ends.
    expect(held.map((h) => h.file)).toEqual(['f99', 'f105', 'f130', 'f145']);
    expect(held.map((h) => +h.seconds.toFixed(3))).toEqual([5, 5, 5, 5]);
  });

  test('without cuts, frames run in real time', () => {
    const held = frameDurations([frame(100), frame(101.5)], 100, 103, []);
    expect(held.map((h) => h.seconds)).toEqual([1.5, 1.5]);
  });

  test('a first frame painted after the start shows from the start', () => {
    const held = frameDurations([frame(101.5), frame(102)], 100, 103, []);
    expect(held.map((h) => h.seconds)).toEqual([2, 1]);
  });

  test('a late first frame fills the opening, and a cut after it is still taken out', () => {
    const held = frameDurations([frame(105), frame(120)], 100, 130, [{ from: 110, to: 115 }]);
    expect(held.map((h) => h.seconds)).toEqual([15, 10]);
  });

  test("a frame's clock strip says when it was painted, near its stamp", () => {
    const strip = (t: number, blur = 0) => {
      const code = Math.floor(t * 100) % 2 ** CLOCK.bits;
      const row = new Uint8Array(CLOCK.bits * CLOCK.cell);
      for (let i = 0; i < CLOCK.bits; i++) row.fill((code >> (CLOCK.bits - 1 - i)) & 1 ? 0 + blur : 255 - blur, i * CLOCK.cell, (i + 1) * CLOCK.cell);
      return row;
    };
    // painted at 1791458523.78, handed over 2.3 s later
    expect(readClock(strip(1791458523.78, 30), 1791458526.08)).toBeCloseTo(1791458523.78, 2);
    const grey = strip(1791458523.78);
    grey[4] = 128;
    expect(readClock(grey, 1791458526.08)).toBeNull();
  });

  test('frames take their paint time where it reads, the last delay where not, and never go back in time', () => {
    const frames = onPaintTime([frame(102.3), frame(103.3), frame(104.3), frame(104.6)], [100, null, 102.5, null]);
    expect(frames.map((f) => +f.t.toFixed(3))).toEqual([100, 101, 102.5, 102.8]);
  });

  test('a frame handed over after one painted later is left out', () => {
    // the third was painted before the second: it shows the page as it was before
    const frames = onPaintTime([frame(100.1), frame(100.2), frame(100.3), frame(100.4)], [100.0, 100.15, 100.01, 100.2]);
    expect(frames.map((f) => f.file)).toEqual(['f100.1', 'f100.2', 'f100.4']);
    expect(frames.map((f) => f.t)).toEqual([100.0, 100.15, 100.2]);
  });

  test('a frame whose clock reads hours earlier is misread, not late: it stays, on its stamp less the last delay', () => {
    // a strip under the white veil reads as all white, hours before the take
    const frames = onPaintTime([frame(100.1), frame(100.2), frame(100.3), frame(100.4)], [100.0, 100 - 43000, null, 100.3]);
    expect(frames.map((f) => +f.t.toFixed(3))).toEqual([100.0, 100.1, 100.2, 100.3]);
  });

  test('a frame whose clock reads after it was handed over is misread: it stays, on its stamp less the last delay', () => {
    // a strip read from the wrong row: hours after the take, which put every frame after its end
    const frames = onPaintTime([frame(100.1), frame(100.2), frame(100.3)], [100.0, 100 + 43000, 100.2]);
    expect(frames.map((f) => +f.t.toFixed(3))).toEqual([100.0, 100.1, 100.2]);
    expect(frameDurations(frames, 100, 101, []).map((h) => h.file)).toEqual(['f100.1', 'f100.2', 'f100.3']);
  });

  test('the picture says how much later it is', () => {
    expect(laterLabel(31.4, 'de')).toBe('31 Sekunden später');
    expect(laterLabel(0.4, 'de')).toBe('eine Sekunde später');
    expect(laterLabel(75, 'de')).toBe('eine Minute später');
    expect(laterLabel(200, 'de')).toBe('3 Minuten später');
    expect(laterLabel(12, 'en')).toBe('12 seconds later');
    expect(laterLabel(130, 'en')).toBe('2 minutes later');
  });
});
