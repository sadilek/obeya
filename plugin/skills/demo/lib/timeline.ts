// The video's timeline: the recording runs in real time, but stretches in which the demo only waits
// (an agent thinking, a build) are cut out of it (`Director.skip`). Everything placed on the video
// (frames, narration, chapters, captions) goes through `videoTime`.
import type { NarrationLanguage } from './settings.ts';

/** A stretch of real time, in seconds since the epoch, that the video leaves out. */
export interface Cut {
  from: number;
  to: number;
}

/**
 * `cuts` as stretches that neither overlap nor touch, in order. A `skip` inside another one (a
 * helper that waits in a quiet skip, called from a scene's own skip), or two run side by side, cut
 * the same seconds twice: subtracted twice, the timeline ran backwards inside them, the frames
 * there were dropped instead of taking the time back, and the picture fell behind narration,
 * captions and chapters by the sum of the overlaps, 9 s by the end of a 106 s film (2026-12-20).
 */
export function cutUnion(cuts: Cut[]): Cut[] {
  const out: Cut[] = [];
  for (const c of [...cuts].sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && c.from <= last.to) last.to = Math.max(last.to, c.to);
    else if (c.to > c.from) out.push({ ...c });
  }
  return out;
}

/**
 * `cuts` as `cutUnion` makes them, less the stretches in `kept`: what a skip shows of its jump (the
 * fade to white, how much later it is, the fade back) stays in the video, whatever another skip
 * cuts. A helper's quiet skip still running inside a scene's skip when that one fades cut across
 * the fade, and the merged cut jumped hard from the page to white.
 */
export function cutsKeeping(cuts: Cut[], kept: Cut[]): Cut[] {
  let out = cutUnion(cuts);
  for (const k of kept)
    out = out.flatMap((c) =>
      c.to <= k.from || c.from >= k.to
        ? [c]
        : [...(c.from < k.from ? [{ from: c.from, to: k.from }] : []), ...(c.to > k.to ? [{ from: k.to, to: c.to }] : [])],
    );
  return out;
}

/** How much of the stretch from `from` to `to` (real time) `cuts` take out, each second once. */
export function cutBetween(from: number, to: number, cuts: Cut[]) {
  return cutUnion(cuts).reduce((sum, c) => sum + Math.max(0, Math.min(to, c.to) - Math.max(from, c.from)), 0);
}

/**
 * Where real time `t` lands in a video that starts at `t0` with `cuts` left out; a cut before `t0`
 * (a skip while the demo opens) takes nothing from it.
 */
export function videoTime(t: number, t0: number, cuts: Cut[]) {
  return t - t0 - cutBetween(t0, t, cuts);
}

export interface Frame {
  file: string;
  t: number;
  width: number;
  height: number;
}

/** An audio tag of a narration (`[short pause]`), which only some voices read. */
export const AUDIO_TAG = /\[[^\]]*\]/g;

/**
 * A narration as it is shown (captions) and checked: without audio tags ("[short pause]"), which
 * only some voices read, and a term respelt for the voice as it is written (`{Canvas|Kännwes}`
 * reads "Canvas", `MARK` in `tts.py`).
 */
export function untagged(say: string) {
  return say
    .replace(/\{([^{}|]*)\|[^{}]*\}/g, '$1')
    .replace(AUDIO_TAG, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** The clock strip `overlay.js` paints: its cells, their size and where it sits. */
export const CLOCK = { bits: 24, cell: 3, left: 2, top: 3 };

/**
 * The time a frame was painted, from one row of gray pixels across its clock strip (`CLOCK.cell`
 * pixels per cell, the row through the middle of the strip), and the frame's stamp to place the
 * code's 46 hours in. Null where a cell is neither clearly black nor clearly white: the strip is
 * missing (a page without the overlay) or caught mid-change.
 */
export function readClock(row: Uint8Array, stamp: number): number | null {
  let code = 0;
  for (let i = 0; i < CLOCK.bits; i++) {
    const v = row[i * CLOCK.cell + 1]!;
    if (v > 80 && v < 175) return null;
    code = code * 2 + (v <= 80 ? 1 : 0);
  }
  const span = 2 ** CLOCK.bits;
  const k = Math.round((stamp * 100 - code) / span);
  return (code + k * span) / 100;
}

/**
 * How much earlier than the frame before a frame can have been painted and still be late, not
 * misread; and how much after its own stamp (the clocks of page and screencast may differ a little).
 */
const LATE = 1;

/**
 * Frames on the time they were painted, where their clock strip says it (`times`; null where it
 * cannot be read: the frame's stamp less the delay last read), never earlier than the frame
 * before. On a busy machine the screencast handed frames over up to 5 s after they were painted
 * (8 Oct 2026), and their stamps are the hand-over: the picture trailed the narration by as much.
 * It also hands a frame over after later ones now and then: one whose clock says it was painted
 * within a second before a frame already kept is left out. Held at the later time instead, a frame
 * from before a highlight came up showed the page without it for a moment, and the ring seemed to
 * blink. A clock read as much earlier is misread, not late (under the white veil the strip reads as
 * hours before), and so is one read as after the frame was handed over (a strip read from the wrong
 * row): that frame stays, placed as one whose clock cannot be read.
 */
export function onPaintTime(frames: Frame[], times: (number | null)[]): Frame[] {
  let last = -Infinity;
  let delay = 0;
  return frames.flatMap((f, i) => {
    let painted = times[i];
    if (painted != null && painted < last && last - painted < LATE) return [];
    if (painted != null && (painted < last || painted > f.t + LATE)) painted = null;
    if (painted != null) delay = f.t - painted;
    last = Math.max(last, painted ?? f.t - delay);
    return [{ ...f, t: last }];
  });
}

/**
 * Each frame with how long it is held in the video, from `t0` to `tEnd`: until the next frame,
 * less what a cut takes out. A frame shown only inside a cut is dropped; the last one before a
 * cut ends carries on after it. The first frame shows from t0 even when it was painted later (a take
 * starts once a frame has come, but its clock can place it a moment after), so the frames fill the
 * whole video.
 */
export function frameDurations(frames: Frame[], t0: number, tEnd: number, cuts: Cut[]) {
  const union = cutUnion(cuts);
  const at = (t: number) => videoTime(Math.max(t, t0), t0, union);
  const firstIdx = Math.max(0, frames.findLastIndex((f) => f.t <= t0));
  const used = frames.slice(firstIdx).filter((f) => f.t < tEnd);
  const held = used.map((f, i) => ({ file: f.file, seconds: (i + 1 < used.length ? at(used[i + 1]!.t) : at(tEnd)) - (i === 0 ? 0 : at(f.t)) }));
  return held.filter((h, i) => h.seconds >= 0.0005 || i === held.length - 1).map((h) => ({ ...h, seconds: Math.max(0.001, h.seconds) }));
}

/** A place in the video as its player shows it: `m:ss`. */
export const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** What the picture says during a cut: how much later it is when the demo goes on. */
export function laterLabel(seconds: number, language: NarrationLanguage) {
  const s = Math.max(1, Math.round(seconds));
  const m = Math.round(seconds / 60);
  if (language === 'en') {
    if (s < 60) return s === 1 ? 'a second later' : `${s} seconds later`;
    return m === 1 ? 'a minute later' : `${m} minutes later`;
  }
  if (s < 60) return s === 1 ? 'eine Sekunde später' : `${s} Sekunden später`;
  return m === 1 ? 'eine Minute später' : `${m} Minuten später`;
}
