// The app's own sound in a demo whose spec asks for it (`DemoSpec.sound`): what the page plays, and
// what the demo says into its microphone as the owner, goes on the video's sound track beside the
// narration, with a caption per clip. `app-sound.js` tells from inside the page what sounds when;
// here it is kept (`AppSound`), placed in the video (`placed`: less what `skip` cut), levelled and
// written out for the mix (`assemble.ts`).
//
// The narration and the app never speak at once. The narration waits: a sentence due while the app
// sounds, or while the script holds it (`Director.interlude`), starts once that is over
// (`sentenceStarts`), its clip split in the pause before it (`sentenceBounds`). What waiting cannot
// mend, the app starting in the middle of a sentence, fails the take (`overlaps`).
//
// Plain Node with type stripping, like the director.

import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Frame as PageFrame } from 'playwright-core';
import { runBackgroundSync } from '../../../lib/priority.ts';
import { heardText, readWav, writeWav } from './owner-voice.ts';
import { type Cut, cutUnion, mmss, videoTime } from './timeline.ts';
import type { Pcm } from './wav.ts';

export interface SoundSpec {
  /** Who speaks when the app does, before its captions: `Obeya` makes "Obeya: One moment.". */
  app: string;
  /** Who speaks into the microphone: "Me" unless given ("Ich" in German). */
  owner?: string;
  /**
   * Captions that differ from what is said, by its words: a correction, or a translation where the
   * app speaks another language than the captions (one for every track, or one per language).
   */
  captions?: Record<string, string | Record<string, string>>;
}

/** A stretch of time, in seconds. */
export interface Span {
  from: number;
  to: number;
}

/** What the page tells (`app-sound.js`); `at` in ms, `offset` and `seconds` in seconds of the clip. */
export type SoundEvent = { page: string } & (
  | { type: 'page' }
  | { type: 'on'; id: number; at: number; offset: number; seconds: number | null; rate: number; line?: number }
  | { type: 'off'; id: number; at: number }
  | { type: 'clip'; id: number; wav?: string; url?: string; text?: string; failed?: string }
);

/** A clip heard in the take: who says it, and when it sounded (wall clock, s), from which second of it. */
interface Heard {
  page: string;
  frame: unknown;
  id: number;
  who: 'owner' | 'app';
  text?: string;
  /** Its bytes, or why there are none. */
  bytes: Promise<Buffer | { failed: string }>;
  arrived: (bytes: Buffer | { failed: string }) => void;
  stretches: (Span & { offset: number; rate: number })[];
}

/** A stretch of a clip in the video: where it starts there, and which seconds of the clip it plays at which pace. */
export interface Piece {
  at: number;
  offset: number;
  /** In the video; `rate` times as many of the clip. */
  seconds: number;
  rate: number;
}

/** What the app or the owner says in the video. */
export interface Said {
  who: 'owner' | 'app';
  /** The words; absent where neither the page nor speech recognition knew them. */
  text?: string;
  /** The words are what speech recognition heard, not what the page said they are. */
  recognised?: true;
  /** Its sound, levelled (48 kHz mono WAV). */
  file: string;
  pieces: Piece[];
  /** Part of it fell into a cut (`Director.skip`). */
  cut?: true;
}

/** Less than this of a clip is a click, not something said. */
const MIN_SECONDS = 0.08;
/** A sentence starts this long after the app is done. */
export const BREATH = 0.25;
/** The app starting this soon after a sentence still pushes it back: the two came at once. */
const GRACE = 0.3;
/** Narration and app may touch by as much: the clocks of page and director, and a sound's fading. */
const TOUCH = 0.05;
/** The app counts as done once nothing has sounded for this long: its sentences follow each other with small gaps. */
const CALM = 0.4;
/** How long the director waits for the app to be done. */
const QUIET_LIMIT = 180;
/** The loudness of what is said in the app (the mean of where it sounds, dB of full scale), beside a narration at -16 LUFS. */
const LEVEL = -19;

/** What sounds in the page of a take, as the page tells it. */
export class AppSound {
  readonly #heard: Heard[] = [];
  readonly #lines: { text: string; wav: Buffer }[] = [];
  /** Clips told of before they sound: a page that holds its sound (the owner speaks) starts them already. */
  readonly #ahead: SoundEvent[] = [];

  /** Every page of `ctx` tells what it plays, and has the stand-in for a microphone. */
  async listen(ctx: BrowserContext) {
    await ctx.exposeBinding('__heard', ({ frame }: { frame: PageFrame }, e: SoundEvent) => {
      this.take(e, frame, async (url) => {
        const r = await ctx.request.get(url);
        if (!r.ok()) throw new Error(`HTTP ${r.status()}`);
        return r.body();
      });
    });
    await ctx.addInitScript({ path: path.join(import.meta.dirname, 'app-sound.js') });
  }

  /** The owner's line about to be spoken; the page names it by the number returned. */
  line(text: string, wav: Buffer): number {
    return this.#lines.push({ text, wav }) - 1;
  }

  take(e: SoundEvent, frame?: unknown, load?: (url: string) => Promise<Buffer>) {
    if (e.type === 'page') {
      // another page in the same frame: what the one before played is gone with it
      const t = Date.now() / 1000;
      for (const h of this.#heard) if (h.frame === frame && h.page !== e.page) end(h, t);
      return;
    }
    const known = this.#heard.find((x) => x.page === e.page && x.id === e.id);
    if (e.type === 'on') {
      let h = known;
      if (!h) {
        let arrived: Heard['arrived'] = () => {};
        const bytes = new Promise<Buffer | { failed: string }>((resolve) => (arrived = resolve));
        const line = e.line === undefined ? undefined : this.#lines[e.line];
        if (line) arrived(line.wav);
        h = { page: e.page, frame, id: e.id, who: line ? 'owner' : 'app', ...(line ? { text: line.text } : {}), bytes, arrived, stretches: [] };
        this.#heard.push(h);
      }
      const from = e.at / 1000;
      const to = e.seconds === null ? Infinity : from + Math.max(0, e.seconds - e.offset) / e.rate;
      h.stretches.push({ from, to, offset: e.offset, rate: e.rate });
      const ahead = this.#ahead.findIndex((x) => x.type === 'clip' && x.page === e.page && x.id === e.id);
      if (ahead >= 0) this.take(this.#ahead.splice(ahead, 1)[0]!, frame, load);
    } else if (!known) {
      if (e.type === 'clip') this.#ahead.push(e);
    } else if (e.type === 'off') end(known, e.at / 1000);
    else {
      if (e.text) known.text = e.text;
      if (e.wav !== undefined) known.arrived(Buffer.from(e.wav, 'base64'));
      else if (e.url && load) load(e.url).then(known.arrived, (error: Error) => known.arrived({ failed: `${e.url}: ${error.message}` }));
      else known.arrived({ failed: e.failed ?? 'the page did not say where it comes from' });
    }
  }

  /** When something sounded so far, or will until the clips that play now are over (wall clock, s). */
  spans(): Span[] {
    return this.#heard.flatMap((h) => h.stretches.map(({ from, to }) => ({ from, to })));
  }

  /** Whether anything sounded since `t`. */
  since(t: number): boolean {
    return this.spans().some((s) => s.to > t);
  }

  /** Waits (with `wait`, ms) until nothing has sounded for a moment. */
  async quiet(wait: (ms: number) => Promise<unknown>) {
    const began = Date.now() / 1000;
    for (;;) {
      const now = Date.now() / 1000;
      const last = Math.max(-Infinity, ...this.spans().map((s) => s.to));
      if (now >= last + CALM) return;
      if (now - began > QUIET_LIMIT) throw new Error(`the app has not been quiet for ${QUIET_LIMIT} s`);
      await wait(100);
    }
  }

  /** What is said in the video that starts at `t0` and ends at `tEnd` with `cuts` left out, without its sound yet. */
  placed(t0: number, tEnd: number, cuts: Cut[]): (Omit<Said, 'file'> & { heard: Heard })[] {
    return this.#heard
      .map((heard) => {
        const pieces = heard.stretches.flatMap((s) => piecesOf(s, t0, tEnd, cuts));
        const sum = (xs: { seconds: number }[]) => xs.reduce((n, x) => n + x.seconds, 0);
        const whole = heard.stretches.reduce((n, s) => n + Math.min(s.to, tEnd) - Math.min(s.from, tEnd), 0);
        return { who: heard.who, ...(heard.text ? { text: heard.text } : {}), pieces, ...(whole - sum(pieces) > MIN_SECONDS ? { cut: true as const } : {}), heard };
      })
      .filter((s) => s.pieces.reduce((n, p) => n + p.seconds, 0) > MIN_SECONDS)
      .sort((a, b) => a.pieces[0]!.at - b.pieces[0]!.at);
  }

  /**
   * What is said in the video, its sound levelled into `dir`: clips in which nothing sounds are left
   * out, and words the page did not give are what `hear` hears.
   */
  async said(t0: number, tEnd: number, cuts: Cut[], dir: string, hear: (wav: Buffer) => Promise<string | undefined>): Promise<Said[]> {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const out: Said[] = [];
    for (const { heard, ...s } of this.placed(t0, tEnd, cuts)) {
      const bytes = await heard.bytes;
      if (!Buffer.isBuffer(bytes)) throw new Error(`what the app plays at ${mmss(s.pieces[0]!.at)} of the video cannot be put on its sound track: ${bytes.failed}`);
      const file = path.join(dir, `${out.length + 1}.wav`);
      if (!levelled(bytes, file)) continue;
      const words = s.text ? undefined : await hear(fs.readFileSync(file));
      out.push({ ...s, ...(words ? { text: words, recognised: true as const } : {}), file });
    }
    return out;
  }
}

function end(h: Heard, t: number) {
  const last = h.stretches.at(-1);
  if (last && t < last.to) last.to = Math.max(last.from, t);
}

/** The pieces of a stretch that the video shows: what lies before it, after it or in a cut is gone. */
export function piecesOf(s: Span & { offset: number; rate: number }, t0: number, tEnd: number, cuts: Cut[]): Piece[] {
  const out: Piece[] = [];
  let from = Math.max(s.from, t0);
  const to = Math.min(s.to, tEnd);
  const add = (a: number, b: number) => {
    if (b - a > 0.001) out.push({ at: videoTime(a, t0, cuts), offset: s.offset + (a - s.from) * s.rate, seconds: b - a, rate: s.rate });
  };
  for (const c of cutUnion(cuts)) {
    if (c.to <= from) continue;
    if (c.from >= to) break;
    add(from, c.from);
    from = c.to;
  }
  add(from, to);
  return out;
}

/** Writes a clip's sound (any format ffmpeg reads) to `file` at the level of speech in the app; false where nothing sounds in it. */
function levelled(bytes: Buffer, file: string): boolean {
  const raw = `${file}.raw`;
  fs.writeFileSync(raw, bytes);
  try {
    const args = ['-y', '-loglevel', 'error', '-i', raw, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', file];
    const r = runBackgroundSync('ffmpeg', args, { encoding: 'utf8' });
    // a video without a sound track plays nothing, whatever its element says
    if (r.status !== 0 && /matches no streams/.test(String(r.stderr))) return false;
    if (r.status !== 0) throw new Error(`ffmpeg cannot read a clip the app played: ${String(r.stderr).slice(-1000)}`);
  } finally {
    fs.rmSync(raw, { force: true });
  }
  const pcm = readWav(file);
  const gain = gainOf(pcm);
  if (gain === undefined) {
    fs.rmSync(file);
    return false;
  }
  writeWav(file, { rate: pcm.rate, samples: pcm.samples.map((x) => Math.max(-32768, Math.min(32767, Math.round(x * gain)))) });
  return true;
}

/** What a clip is multiplied by to speak at `LEVEL`: by its loudness where it sounds, pauses left out, and no louder than it can be undistorted. */
export function gainOf({ rate, samples }: Pcm): number | undefined {
  const size = Math.round(rate / 10);
  let sum = 0;
  let count = 0;
  let peak = 0;
  for (let at = 0; at < samples.length; at += size) {
    const part = samples.subarray(at, at + size);
    let squares = 0;
    for (const x of part) {
      squares += (x / 32768) ** 2;
      peak = Math.max(peak, Math.abs(x) / 32768);
    }
    // -45 dB: below it is a pause
    if (squares / part.length < 10 ** (-45 / 10)) continue;
    sum += squares;
    count += part.length;
  }
  if (!count) return undefined;
  return Math.min(10 ** (LEVEL / 20) / Math.sqrt(sum / count), 0.9 / peak);
}

// The narration that waits

/**
 * Where a scene's sentences start, in seconds from the scene's start (as the video runs): each right
 * after the one before, the first after `lead`; one due while something sounds (`busy`, in the same
 * seconds) only once that is over. `lengths`: each sentence's part of the clip. `Infinity` for those
 * behind something that has not ended yet.
 */
export function sentenceStarts(lengths: number[], lead: number, busy: Span[]): number[] {
  const spans = busy.filter((s) => s.to - s.from > 0.001).sort((a, b) => a.from - b.from);
  const starts: number[] = [];
  let due = lead;
  for (const length of lengths) {
    // in order, each after the one before: one push may lead into the next
    for (const s of spans) if (s.from < due + GRACE && s.to + BREATH > due) due = s.to + BREATH;
    starts.push(due);
    due += length;
  }
  return starts;
}

/** Below this (of full scale) a stretch of 10 ms is a pause. */
const PAUSE = 0.01;

/**
 * Where a scene's clip is split to let its narration wait between two sentences: in seconds of the
 * clip, its start, the pause before each further sentence, and its end. `sentences`: how long each
 * is, as heard back or by its length; the pause is the longest one around that place, near it where
 * the clip was heard back (`heard`).
 */
export function sentenceBounds({ rate, samples }: Pcm, sentences: number[], heard: boolean): number[] {
  const size = Math.round(rate / 100);
  const loud: number[] = [];
  for (let at = 0; at < samples.length; at += size) {
    const part = samples.subarray(at, at + size);
    loud.push(Math.sqrt(part.reduce((n, x) => n + (x / 32768) ** 2, 0) / part.length));
  }
  const total = samples.length / rate;
  const places = sentences.slice(0, -1).map(((at) => (s: number) => (at += s))(0));
  const bounds = [0];
  places.forEach((place, i) => {
    const [before, after] = heard ? [0.6, 0.3] : [1.2, 1.2];
    // no further than half way to the next sentence, so two places never share a pause
    const from = Math.max(bounds.at(-1)! + 0.05, place - before);
    const to = Math.min(total, place + after, (place + (places[i + 1] ?? total)) / 2);
    let best: [number, number] | undefined;
    let quietest = Math.floor(from * 100);
    for (let k = Math.floor(from * 100), since = k; k <= Math.min(loud.length - 1, Math.ceil(to * 100)); k++) {
      if (loud[k]! < loud[quietest]!) quietest = k;
      if (loud[k]! >= PAUSE) since = k + 1;
      else if (!best || k + 1 - since > best[1] - best[0]) best = [since, k + 1];
    }
    bounds.push(best ? (best[0] + best[1]) / 200 : (quietest + 0.5) / 100);
  });
  return [...bounds, total];
}

/** The seconds of a clip from `from` to `to` in which it sounds, without the silence around them; undefined where it does not. */
export function sounding({ rate, samples }: Pcm, from: number, to: number): Span | undefined {
  const a = Math.round(from * rate);
  const z = Math.min(samples.length, Math.round(to * rate));
  let first = a;
  while (first < z && Math.abs(samples[first]!) <= PAUSE * 32768) first++;
  if (first >= z) return undefined;
  let last = z - 1;
  while (Math.abs(samples[last]!) <= PAUSE * 32768) last--;
  return { from: first / rate, to: (last + 1) / rate };
}

/** A sentence of the narration, where the video says it. */
export interface Sentence extends Span {
  /** The scene it belongs to, counted from 1, and its title. */
  scene: number;
  title: string;
  text: string;
}

const tenths = (s: number) => `${Math.floor(s / 60)}:${(Math.floor((s % 60) * 10) / 10).toFixed(1).padStart(4, '0')}`;

/** What is wrong where a sentence of the narration and the app speak at once, scene by scene; undefined where they never do. */
export function overlaps(sentences: Sentence[], said: Pick<Said, 'who' | 'text' | 'pieces'>[], names: { app: string; owner: string }): string | undefined {
  const found = new Map<string, string[]>();
  for (const s of sentences) {
    const over = said.flatMap((c) =>
      c.pieces
        .filter((p) => p.at < s.to - TOUCH && p.at + p.seconds > s.from + TOUCH)
        .map((p) => `  ${tenths(p.at)}–${tenths(p.at + p.seconds)} ${names[c.who]}${c.text ? ` "${c.text}"` : ''}`),
    );
    if (!over.length) continue;
    const scene = `scene ${s.scene} "${s.title}"`;
    found.set(scene, [...(found.get(scene) ?? []), `  ${tenths(s.from)}–${tenths(s.to)} narration "${s.text}"`, ...over]);
  }
  if (!found.size) return undefined;
  return [
    'the narration and the app speak at the same time (times in the video):',
    ...[...found].flatMap(([scene, lines]) => [scene, ...lines]),
    'Start what makes the app speak after the narration (d.untilSpoken(1)), or between two sentences of it in d.interlude(…), which holds the next sentence until the app has said everything.',
  ].join('\n');
}

// Its captions

/** Who speaks, before a caption of what is said in the app. */
export const soundNames = (spec: SoundSpec, language: string) => ({ app: spec.app, owner: spec.owner ?? (language === 'de' ? 'Ich' : 'Me') });

/** The caption of what is said, in `language`: as the spec has it for these words, else the words. */
export function captionOf(said: Pick<Said, 'text'>, spec: SoundSpec, language: string): string {
  if (!said.text) return '…';
  const given = spec.captions?.[said.text];
  // on one line: a blank line would end the cue
  return ((typeof given === 'string' ? given : given?.[language]) ?? said.text).replace(/\s+/g, ' ').trim();
}

/** What Obeya's speech recognition hears in a clip (`OBEYA_URL`); undefined without Obeya, or where it hears nothing. */
export async function hearWords(wav: Buffer, language: string): Promise<string | undefined> {
  const url = process.env.OBEYA_URL;
  if (!url) return undefined;
  try {
    const r = await fetch(`${url.replace(/\/$/, '')}/api/narration/hear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wav: wav.toString('base64'), language }),
      signal: AbortSignal.timeout(180_000),
    });
    const { timed } = (await r.json()) as { timed?: [string, number][] };
    return timed ? heardText(timed) || undefined : undefined;
  } catch {
    return undefined;
  }
}
