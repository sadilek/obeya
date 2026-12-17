// What the conversation mode hears: the open microphone, cut into utterances right here in the page
// by Silero's voice activity detection (src/server/vad.ts serves it), with Obeya's own voice out of
// the loudspeakers told from the owner's.

import { VAD_BASE } from '../core/converse';

/** A frame of the detection: 512 samples at 16 kHz. */
export const FRAME_MS = 32;
export const RATE = 16_000;
const frames = (ms: number) => Math.round(ms / FRAME_MS);

/** The silence after which Obeya begins on the answer, in case the sentence is over. */
export const DRAFT_MS = 128;
/** The shorter silence after which a clearly complete sentence may be answered at once. */
export const FAST_PAUSE_MS = 384;
/**
 * The silence after which any utterance counts as over, even without clear sentence-ending
 * punctuation or while the owner pauses to think.
 */
export const PAUSE_MS = 700;
/** What is shorter is a cough or a knock. */
const SHORTEST_MS = 160;
/** Kept from before the detection was sure: the first consonant. */
const BEFORE_MS = 320;
/** Something that does not end (a radio) is cut here. */
const LONGEST_MS = 3 * 60_000;

/** What became of the utterance with a frame. */
export type Cut =
  | { type: 'start' }
  /** It was no speech after all. */
  | { type: 'misfire' }
  /** A silence of `DRAFT_MS` after speech: what was said so far, which may be all of it. */
  | { type: 'pause'; frames: Float32Array[]; length: number }
  /** A silence of `FAST_PAUSE_MS`: the server may accept a clearly finished sentence early. */
  | { type: 'likely' }
  /** Speech resumed after `likely` before `end`: revoke the early acceptance hint. */
  | { type: 'resume' }
  /** It was: the silence went on to `PAUSE_MS`. */
  | { type: 'end' };

/** Cuts the microphone's frames into utterances, by how likely each holds speech. */
export class Utterances {
  private kept: Float32Array[] = [];
  private speaks = false;
  private voiced = 0;
  private silent = 0;
  private sentLikely = false;
  /** Frame index in `kept` where speech resumed after `likely`, so an already-accepted prefix can be trimmed. */
  private resumedAt: number | null = null;

  get on() {
    return this.speaks;
  }

  /** Still silent since `FAST_PAUSE_MS` (the owner has not started speaking again). */
  get quiet() {
    return this.speaks && this.silent >= frames(FAST_PAUSE_MS);
  }

  /** Forgets what was begun: the owner dictates meanwhile, say. */
  reset() {
    this.kept = [];
    this.speaks = false;
    this.voiced = this.silent = 0;
    this.sentLikely = false;
    this.resumedAt = null;
  }

  /** Drops audio from before speech resumed after `likely`, keeping only the new thought. */
  trimToResume() {
    if (this.resumedAt === null) return;
    const from = Math.max(0, this.resumedAt - frames(BEFORE_MS));
    this.kept = this.kept.slice(from);
    this.resumedAt = null;
  }

  /**
   * `speech`: the detection's probability; `wary`: Obeya speaks, so that only clear speech starts an
   * utterance; `owner`: the sound is not Obeya's own. Returns what happened with this frame.
   */
  push(frame: Float32Array, speech: number, { wary = false, owner = true } = {}): Cut[] {
    const sure = wary ? 0.7 : 0.5;
    this.kept.push(frame);
    if (!this.speaks) {
      this.kept.splice(0, this.kept.length - frames(BEFORE_MS));
      if (speech < sure || !owner) return [];
      this.speaks = true;
      this.voiced = 1;
      this.silent = 0;
      this.sentLikely = false;
      this.resumedAt = null;
      return [{ type: 'start' }];
    }
    const extra: Cut[] = [];
    if (speech >= 0.5) {
      if (this.sentLikely) {
        this.sentLikely = false;
        this.resumedAt = this.kept.length - 1;
        extra.push({ type: 'resume' });
      }
      this.voiced++;
      this.silent = 0;
    } else if (speech < 0.35) this.silent++;
    const pause = (): Cut => ({ type: 'pause', frames: [...this.kept], length: Math.max(0, this.kept.length - this.silent) * FRAME_MS });
    if (this.silent === frames(DRAFT_MS)) {
      if (this.voiced < frames(SHORTEST_MS)) {
        this.reset();
        return [{ type: 'misfire' }];
      }
      return speech < 0.35 ? [...extra, pause()] : extra;
    }
    if (this.silent === frames(FAST_PAUSE_MS)) {
      if (speech < 0.35) {
        this.sentLikely = true;
        return [...extra, { type: 'likely' }];
      }
      return extra;
    }
    if (this.silent < frames(PAUSE_MS) && this.kept.length < frames(LONGEST_MS)) return extra;
    // one cut for its length was not begun on yet
    const cuts: Cut[] = [...extra, ...(this.silent < frames(DRAFT_MS) ? [pause()] : []), { type: 'end' }];
    this.reset();
    return cuts;
  }
}

/** How long the sound Obeya makes still counts after it: the way through the loudspeaker, the room and a wireless link. */
const ECHO_MS = 400;
/** Below it nothing plays. */
const SILENCE = 0.001;
/** So much louder than Obeya's own voice usually comes back, it is the owner's. */
const LOUDER = 2.5;
/** The frames it listens to before it believes that somebody cuts in. */
const LEARNED = 15;
/** It goes by the last five seconds of Obeya's voice. */
const REMEMBERED = frames(5000);

/**
 * Tells the owner's voice from Obeya's own out of the loudspeakers, by how loud the microphone is
 * beside what plays: an echo keeps about the same proportion to it, which is learned while Obeya
 * speaks, and the owner comes on top of it. What the browser's echo cancellation leaves is judged,
 * so with headphones hardly anything of Obeya's is there to be told apart.
 */
export class EchoGate {
  private played: number[] = [];
  private echoes: number[] = [];
  private passed = 0;

  /** Obeya is heard, or was a moment ago. */
  get sounds() {
    return this.played.some((p) => p > SILENCE);
  }

  /** `mic` and `out`: how loud the microphone and what plays are in this frame. Whether the sound may be the owner's. */
  push(mic: number, out: number): boolean {
    this.played = [...this.played, out].slice(-frames(ECHO_MS));
    const loudest = Math.max(...this.played);
    if (loudest <= SILENCE) return true;
    const echo = mic / loudest;
    const sorted = [...this.echoes].sort((a, b) => a - b);
    const usual = sorted[Math.floor(sorted.length * 0.85)] ?? Infinity;
    const owner = this.echoes.length >= LEARNED && echo > usual * LOUDER;
    // the owner's own voice is no echo; now and then one counts all the same, so that a loudspeaker turned up is learned
    if (!owner || ++this.passed % 8 === 0) this.echoes = [...this.echoes, echo].slice(-REMEMBERED);
    return owner;
  }
}

/** How loud a frame is (its root mean square). */
export const loudness = (frame: Float32Array) => Math.sqrt(frame.reduce((s, x) => s + x * x, 0) / (frame.length || 1));

interface MicVad {
  start(): Promise<void>;
  destroy(): Promise<void>;
}
declare global {
  interface Window {
    vad?: { MicVAD: { new: (o: Record<string, unknown>) => Promise<MicVad> } };
  }
}

const loaded = new Map<string, Promise<void>>();
/** A script of the detection, loaded once, when the mode is first turned on. */
function script(name: string): Promise<void> {
  const had = loaded.get(name);
  if (had) return had;
  const loading = new Promise<void>((done, fail) => {
    const el = document.createElement('script');
    el.src = VAD_BASE + name;
    el.onload = () => done();
    el.onerror = () => {
      loaded.delete(name);
      el.remove();
      fail(new Error(`${name} did not load`));
    };
    document.head.append(el);
  });
  loaded.set(name, loading);
  return loading;
}

export interface Ear {
  /** Runs once the page may hear: a page opened anew has to be clicked first. */
  ctx: AudioContext;
  close(): void;
}

/** Opens the microphone's `stream` for the detection: `onFrame` gets each frame with how likely it holds speech. */
export async function openEar(stream: MediaStream, onFrame: (frame: Float32Array, speech: number) => void): Promise<Ear> {
  // the detection expects the runtime as a global
  await script('ort.js');
  await script('vad.js');
  const ctx = new AudioContext();
  let vad: MicVad | undefined;
  const close = () => {
    void Promise.resolve(vad?.destroy())
      .catch(() => {})
      .finally(() => void ctx.close().catch(() => {}));
  };
  const options = {
    model: 'v6',
    baseAssetPath: VAD_BASE,
    onnxWASMBasePath: VAD_BASE,
    audioContext: ctx,
    startOnLoad: false,
    getStream: async () => stream,
    // the microphone is the mode's, not the detection's
    pauseStream: async () => {},
    resumeStream: async () => stream,
    // its own cutting is not used
    onFrameProcessed: ({ isSpeech }: { isSpeech: number }, frame: Float32Array) => onFrame(frame.slice(), isSpeech),
  };
  try {
    vad = await window.vad!.MicVAD.new(options);
    await vad.start();
  } catch (e) {
    close();
    throw e;
  }
  return { ctx, close };
}
