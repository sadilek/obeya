// The owner's lines in the app: what a demo plays into the page's microphone as the owner speaking
// (the conversation mode, voice input), one WAV per line, cut to what is spoken.
//
// Not in the owner's voice clone: the narration speaks in it already, and the viewer has to tell the
// narrator from the owner in the app. Not in a stock Qwen3 speaker either, which often laughed or
// made noises for two to three seconds before its first word. A fixed male Kokoro voice instead,
// another than the one Obeya answers with in the conversation mode (and than the narration's, where
// that is Kokoro): it sounds natural and never laughs. Kokoro speaks English only, as the demos do.
//
// Each clip is heard back by Obeya's speech recognition (as the narration's are, `tts.py` through
// `OBEYA_URL`), which gives where its words start and what it heard: the clip is cut from just
// before the first word to just after the last (where the sound after its start ends), and a line
// heard otherwise than written is named, since the app will hear it the same way.
//
//   import { ownerLines } from '<skill>/lib/owner-voice.ts';
//   const voice = await ownerLines({ what: 'What is going on on this canvas?' }, `${here}/voice`);
//   // voice.what.file: <here>/voice/what.wav
//
// Plain Node with type stripping, like the director.

import fs from 'node:fs';
import path from 'node:path';
import { synthesize } from './narration.ts';
import { type DemoSettings, demoSettingsHere, obeyaHome } from './settings.ts';
import { converseServe, installState, installVoice, KOKORO_VOICE, voiceSpec } from './voices.ts';
import { lettersOf } from './word-times.ts';

/** The male Kokoro voices the owner's lines take, the first that is no other voice of the demo. */
export const OWNER_VOICES = ['am_michael', 'am_fenrir', 'am_puck'];

/** The owner's voice in the app: the first of `OWNER_VOICES` that is none of the voices to `avoid`. */
export function ownerVoice(avoid: (string | undefined)[]): string {
  const voice = OWNER_VOICES.find((v) => !avoid.includes(v));
  if (!voice) throw new Error(`every voice for the owner's lines is taken: ${OWNER_VOICES.join(', ')}`);
  return voice;
}

/** The voices a demo speaks in already that are Kokoro's: Obeya's in the conversation mode, and the narration's where it is Kokoro. */
export function demoVoices(narration: DemoSettings, home = obeyaHome()): string[] {
  const serve = converseServe('en', home);
  const converse = serve[serve.indexOf('--voice') + 1];
  return [converse, narration.voice === 'kokoro' ? narration.voiceName || KOKORO_VOICE : undefined].filter((v): v is string => !!v);
}

/** A line as the demo plays it. */
export interface OwnerLine {
  text: string;
  /** The WAV, cut to what is spoken. */
  file: string;
  seconds: number;
  /** What speech recognition heard of it; absent where nothing heard it back (no Obeya). */
  heard?: string;
  /** Whether that is the line as written (its letters and digits, without case or punctuation). */
  exact?: boolean;
}

/** Mono 16-bit PCM, as `tts.py` leaves every clip. */
export interface Pcm {
  rate: number;
  samples: Int16Array;
}

export function readWav(file: string): Pcm {
  const b = fs.readFileSync(file);
  let rate = 0;
  let channels = 0;
  let bits = 0;
  for (let at = 12; at + 8 <= b.length; ) {
    const id = b.toString('ascii', at, at + 4);
    const size = b.readUInt32LE(at + 4);
    if (id === 'fmt ') {
      channels = b.readUInt16LE(at + 10);
      rate = b.readUInt32LE(at + 12);
      bits = b.readUInt16LE(at + 22);
    } else if (id === 'data') {
      if (channels !== 1 || bits !== 16) throw new Error(`${file}: not mono 16-bit PCM (${channels} channels, ${bits} bits)`);
      const data = b.subarray(at + 8, Math.min(b.length, at + 8 + size));
      const samples = new Int16Array(data.length >> 1);
      for (let i = 0; i < samples.length; i++) samples[i] = data.readInt16LE(i * 2);
      return { rate, samples };
    }
    at += 8 + size + (size & 1);
  }
  throw new Error(`${file}: no audio in it`);
}

export function writeWav(file: string, { rate, samples }: Pcm) {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(36 + samples.length * 2, 4);
  b.write('WAVEfmt ', 8, 'ascii');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii');
  b.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((s, i) => b.writeInt16LE(s, 44 + i * 2));
  fs.writeFileSync(file, b);
}

/** Louder than this (of full scale) is sound, as `kokoro.py` trims; below it, silence. */
const LOUD = 0.01 * 32767;
/** Kept before the first word and after the last, in seconds: a breath, no wait. */
export const LEAD = 0.08;
export const TAIL = 0.12;
/**
 * How far recognition may put a word's start off its sound: its times come in steps of 80 ms, and it
 * heard Kokoro's words up to a quarter of a second before their sound began.
 */
const SLACK = 0.3;
/** The cut's fade in and out, against a click. */
const FADE = 0.01;

/**
 * Where a clip is cut: from just before its first word to just after its last. Recognition says
 * where the words are (`timed`: pieces with the second each starts at, punctuation among them), the
 * sound exactly where they begin and end: the first word begins with the first sound from a little
 * before the start heard, the last ends with the last sound from a little before its start. What
 * sounds earlier than that (a breath, a noise) stays out. Without `timed` the clip's sound alone
 * says it.
 */
export function cut({ rate, samples }: Pcm, timed?: [string, number][]): { from: number; to: number } {
  const seconds = samples.length / rate;
  const loud = (from: number, to: number, last = false) => {
    const a = Math.max(0, Math.floor(from * rate));
    const z = Math.min(samples.length, Math.ceil(to * rate));
    if (last) {
      for (let i = z - 1; i >= a; i--) if (Math.abs(samples[i]!) > LOUD) return i / rate;
    } else {
      for (let i = a; i < z; i++) if (Math.abs(samples[i]!) > LOUD) return i / rate;
    }
    return undefined;
  };
  const words = (timed ?? []).filter(([text]) => lettersOf(text));
  const first = words[0]?.[1];
  const last = words.at(-1)?.[1];
  const begins = loud(first === undefined ? 0 : first - SLACK, seconds) ?? first;
  const ends = loud(last === undefined ? 0 : last - SLACK, seconds, true) ?? last;
  const from = Math.max(0, (begins ?? 0) - LEAD);
  const to = Math.min(seconds, (ends ?? seconds) + TAIL);
  return { from: round(from), to: round(Math.max(to, from)) };
}

/** The stretch of a clip from `from` to `to` seconds, faded in and out over a few milliseconds. */
export function trimmed({ rate, samples }: Pcm, from: number, to: number): Pcm {
  const part = samples.slice(Math.round(from * rate), Math.round(to * rate));
  const fade = Math.min(Math.round(FADE * rate), part.length >> 1);
  for (let i = 0; i < fade; i++) {
    part[i] = Math.round((part[i]! * i) / fade);
    part[part.length - 1 - i] = Math.round((part[part.length - 1 - i]! * i) / fade);
  }
  return { rate, samples: part };
}

/** What recognition heard, from its timed pieces. */
export const heardText = (timed: [string, number][]) => timed.map(([text]) => text).join('').replace(/\s+/g, ' ').trim();

const round = (s: number) => Math.round(s * 1000) / 1000;

/**
 * The owner's `lines` (a name each, the text in English) as WAVs in `dir`, `<name>.wav`, cut to what
 * is spoken, and `voice.json` beside them with the voice and what was heard of each. Installs Kokoro
 * first where it is missing. Synthesis is cached in `dir/.clips` by voice and text, so a demo calls
 * this in its `login` on every take.
 */
export async function ownerLines(lines: Record<string, string>, dir: string, home = obeyaHome()): Promise<Record<string, OwnerLine>> {
  const voiceName = ownerVoice(demoVoices(demoSettingsHere(home), home));
  const settings: DemoSettings = { language: 'en', voice: 'kokoro', voiceName };
  if (!installState(settings, home).installed) await installVoice(settings, (line) => console.log(line), home);
  const clipsDir = path.join(dir, '.clips');
  fs.mkdirSync(clipsDir, { recursive: true });
  const names = Object.keys(lines);
  const clips = synthesize(Object.values(lines), clipsDir, settings);
  const out: Record<string, OwnerLine> = {};
  const report: Record<string, { text: string; heard?: string; from: number; to: number }> = {};
  names.forEach((name, i) => {
    const clip = clips[i]!;
    const text = lines[name]!;
    const pcm = readWav(clip.file);
    const { from, to } = cut(pcm, clip.timed);
    const file = path.join(dir, `${name}.wav`);
    writeWav(file, trimmed(pcm, from, to));
    const heard = clip.timed && heardText(clip.timed);
    const line: OwnerLine = { text, file, seconds: round(to - from), ...(heard === undefined ? {} : { heard, exact: lettersOf(heard) === lettersOf(text) }) };
    out[name] = line;
    report[name] = { text, ...(heard === undefined ? {} : { heard }), from, to };
    const said = heard === undefined ? 'not heard back (no Obeya at OBEYA_URL): cut by its sound alone' : line.exact ? 'heard as written' : `HEARD OTHERWISE: "${heard}"; reword the line, the app hears it the same way`;
    console.log(`owner's line ${name}: ${line.seconds} s (${from}–${to} s of the clip), ${said}`);
  });
  fs.writeFileSync(path.join(dir, 'voice.json'), `${JSON.stringify({ ...voiceSpec(settings, home), voiceName, lines: report }, null, 2)}\n`);
  return out;
}
