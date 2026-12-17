// What Obeya says in the conversation mode, sentence after sentence: it stops in the middle of a word
// when the owner speaks, and goes on from there, or drops the rest.

export interface Clip {
  /** The turn it belongs to; 0 for what stands in none (the greeting, "One moment."). */
  turn: number;
  /** The server's count of it; 0 for what the page plays by itself. */
  clip: number;
  text: string;
  /** None where the voice failed on it: the sentence only stands there. */
  buffer: AudioBuffer | null;
}

/** Why it is silent though there is something to say: the owner speaks, or is busy otherwise. */
type Hush = 'speech' | 'held';

/** So much of a clip (seconds) may be missing for it to be heard: people come in on its last word. */
const LAST_WORD = 1;

/** After its last word it still comes back out of the room for so long. */
const TAIL_MS = 800;

/**
 * Parses an uncompressed mono 16-bit PCM WAV into float samples and its sample rate without going
 * through Web Audio's asynchronous `decodeAudioData`; null for any other format.
 */
export function decodePcmWav(bytes: Uint8Array): { samples: Float32Array; rate: number } | null {
  if (bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let rate = 0;
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (body > bytes.length) break;
    if (id === 'fmt ' && size >= 16 && body + 16 <= bytes.length) {
      if (view.getUint16(body, true) !== 1 || view.getUint16(body + 2, true) !== 1 || view.getUint16(body + 14, true) !== 16) return null;
      rate = view.getUint32(body + 4, true);
    } else if (id === 'data' && rate > 0) {
      const n = Math.floor(Math.min(size, bytes.length - body) / 2);
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) samples[i] = view.getInt16(body + i * 2, true) / 32768;
      return { samples, rate };
    }
    at = body + size + (size % 2);
  }
  return null;
}

export class Player {
  readonly ctx = new AudioContext();
  private meter = this.ctx.createAnalyser();
  private samples = new Float32Array(this.meter.fftSize);
  private queue: Clip[] = [];
  private now: { clip: Clip; node: AudioBufferSourceNode; began: number } | null = null;
  private hushed = new Set<Hush>();
  private begun: string[] = [];
  private ended = 0;
  /** The last clip of the server's that is over. */
  private done = 0;
  /** The last one that played to its end. */
  private sounded = 0;

  constructor(
    /** `clip` begins, heard at `at` (`performance.now()`). */
    private onClip: (clip: Clip, at: number) => void,
    /** Nothing is left to play; `done`: the last clip of the server's. */
    private onIdle: (done: number) => void,
  ) {
    this.meter.connect(this.ctx.destination);
  }

  decode(b64: string): Promise<AudioBuffer> {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const pcm = decodePcmWav(bytes);
    if (pcm && pcm.samples.length > 0) {
      const buf = this.ctx.createBuffer(1, pcm.samples.length, pcm.rate);
      buf.getChannelData(0).set(pcm.samples);
      return Promise.resolve(buf);
    }
    return this.ctx.decodeAudioData(bytes.buffer);
  }

  get busy() {
    return !!this.now || this.queue.length > 0;
  }

  /** How loud what plays is right now (its root mean square). */
  level(): number {
    if (!this.now || this.ctx.state !== 'running') return 0;
    this.meter.getFloatTimeDomainData(this.samples);
    return Math.sqrt(this.samples.reduce((s, x) => s + x * x, 0) / this.samples.length);
  }

  /** The last clip of the server's that was heard, or is but for its last word. */
  heard(): number {
    const { now } = this;
    return now?.clip.clip && now.clip.buffer!.duration - (this.ctx.currentTime - now.began) < LAST_WORD ? now.clip.clip : this.sounded;
  }

  /** What was begun of what Obeya says, while it speaks or has just spoken. */
  saying(): string {
    return this.busy || performance.now() - this.ended < TAIL_MS ? this.begun.join(' ') : '';
  }

  add(clip: Clip) {
    if (!this.busy && performance.now() - this.ended >= TAIL_MS) this.begun = [];
    this.queue.push(clip);
    this.next();
  }

  private next(): void {
    if (this.now) return;
    const clip = this.queue.shift();
    if (!clip) {
      this.ended = performance.now();
      return this.onIdle(this.done);
    }
    if (!clip.buffer) {
      this.onClip(clip, performance.now());
      this.done = clip.clip || this.done;
      return this.next();
    }
    const node = this.ctx.createBufferSource();
    node.buffer = clip.buffer;
    node.connect(this.meter);
    node.onended = () => {
      if (this.now?.node !== node) return;
      this.now = null;
      this.done = clip.clip || this.done;
      this.sounded = clip.clip || this.sounded;
      this.next();
    };
    this.now = { clip, node, began: this.ctx.currentTime };
    this.begun.push(clip.text);
    node.start();
    this.onClip(clip, performance.now() + (this.ctx.outputLatency || this.ctx.baseLatency || 0) * 1000);
  }

  /** Silent at once, in the middle of a word, until `resume` for every reason. */
  hush(why: Hush) {
    this.hushed.add(why);
    void this.ctx.suspend();
  }

  resume(why: Hush) {
    this.hushed.delete(why);
    if (!this.hushed.size) void this.ctx.resume();
  }

  /** Drops everything, and counts clips from the start: another conversation begins. */
  reset() {
    this.drop(Infinity);
    this.done = this.sounded = 0;
  }

  /** Drops what is left of turns before `turn`. */
  drop(turn: number) {
    this.queue = this.queue.filter((c) => c.turn >= turn);
    if (this.now && this.now.clip.turn < turn) {
      const { node } = this.now;
      this.now = null;
      node.onended = null;
      node.stop();
      this.ended = performance.now();
      if (this.queue.length) this.next();
    }
  }

  close() {
    this.queue = [];
    this.now = null;
    void this.ctx.close().catch(() => {});
  }
}
