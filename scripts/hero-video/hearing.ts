// Hears narration clips with a model that takes audio, for `listen.ts` and `retake.ts`: through the Codex
// CLI and its login (`codex app-server`; `codex exec` takes no audio), with the model of its settings
// unless another is named. That model has to take audio (GPT-6.3-Astra does).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { demoDirectory } from '../../plugin/skills/demo/lib/settings.ts';

const AT_ONCE = 5;
const MINUTES = 10;
/**
 * The longest piece heard at once, in seconds. The model seems to take sound in windows of 30 s: in
 * longer clips it named a word swallowed at 29.7 to 29.9 s, whatever was said there and in take after
 * take, and in none of them once they were heard in shorter pieces.
 */
const PIECE = 25;

/** The shortest silence between two sentences (`SENTENCE_GAP_SECONDS` in `qwen3.py`, a little less). */
const GAP = 0.27;

/** The directory of the render, as `render.ts` has it. */
export const heroDirectory = () => process.env.HERO_OUT ?? path.join(demoDirectory(), 'obeya-hero');

export interface Clip {
  id: string;
  file: string;
  text: string;
  /** Where in the video it starts, in seconds, after a whole render. */
  start?: number;
}
export interface Fault {
  second: number;
  sentence: string;
  words: string;
  fault: string;
  severity: 'clear' | 'slight';
}

export interface Wav {
  rate: number;
  samples: Int16Array;
}

/** A mono 16-bit WAV, as the narration's clips are. */
export function readWav(file: string): Wav {
  const b = fs.readFileSync(file);
  let rate = 0;
  for (let at = 12; at + 8 <= b.length; ) {
    const size = b.readUInt32LE(at + 4);
    if (b.toString('latin1', at, at + 4) === 'fmt ') rate = b.readUInt32LE(at + 12);
    if (b.toString('latin1', at, at + 4) === 'data') return { rate, samples: new Int16Array(new Uint8Array(b.subarray(at + 8, at + 8 + size)).buffer) };
    at += 8 + size + (size % 2);
  }
  throw new Error(`no sound in ${file}`);
}

export function writeWav(file: string, { rate, samples }: Wav) {
  const head = Buffer.alloc(44);
  const bytes = samples.length * 2;
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + bytes, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(bytes, 40);
  fs.writeFileSync(file, Buffer.concat([head, Buffer.from(samples.buffer, samples.byteOffset, bytes)]));
}

/** Where each sentence starts and ends, in samples: what lies between the silences. */
export function spoken({ rate, samples }: Wav): { from: number; to: number }[] {
  const found: { from: number; to: number }[] = [];
  let from = -1;
  let last = -1;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i] === 0) continue;
    if (from < 0) from = i;
    else if (i - last > GAP * rate) {
      found.push({ from, to: last + 1 });
      from = i;
    }
    last = i;
  }
  if (from >= 0) found.push({ from, to: last + 1 });
  return found;
}

/** The clip in pieces short enough to be heard whole, cut in the pauses between its sentences; each written beside `into`. */
function pieces(clip: Clip, into: string): { clip: Clip; at: number }[] {
  const wav = readWav(clip.file);
  if (wav.samples.length <= PIECE * wav.rate) return [{ clip, at: 0 }];
  const stretches = spoken(wav);
  const sentences = clip.text.split(/(?<=[.!?\]])\s+(?!\[)/);
  if (sentences.length !== stretches.length) throw new Error(`${clip.id} has ${sentences.length} sentences but ${stretches.length} stretches of speech`);
  const cut = (i: number) => (i === 0 ? 0 : i === stretches.length ? wav.samples.length : Math.round((stretches[i - 1]!.to + stretches[i]!.from) / 2));
  const found: { clip: Clip; at: number }[] = [];
  for (let first = 0; first < stretches.length; ) {
    let next = first + 1;
    while (next < stretches.length && cut(next + 1) - cut(first) <= PIECE * wav.rate) next++;
    const file = path.join(into, `${clip.id}-${found.length + 1}.wav`);
    writeWav(file, { rate: wav.rate, samples: wav.samples.slice(cut(first), cut(next)) });
    found.push({ clip: { id: clip.id, file, text: sentences.slice(first, next).join(' ') }, at: cut(first) / wav.rate });
    first = next;
  }
  return found;
}

/** One time a clip was heard: what was wrong with it, or why it could not be heard. */
export interface Hearing {
  clip: Clip;
  run: number;
  faults?: Fault[];
  failed?: string;
}

/** The clips of a render, as `.work/` in its directory has them. */
export function clipsOf(dir: string): Clip[] {
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, '.work', name), 'utf8'));
  const texts = new Map<string, string>(read('jobs.json').map((j: { id: string; text: string }) => [j.id, j.text]));
  const clips: { id: string; file: string }[] = read('tts.json').clips;
  const marks: { speechStart: number }[] = fs.existsSync(path.join(dir, '.work', 'assembled.json')) ? read('assembled.json').marks : [];
  return clips.map((c, i) => ({ id: c.id, file: c.file, text: texts.get(c.id) ?? '', ...(marks.length === clips.length ? { start: marks[i]!.speechStart } : {}) }));
}

const PROMPT = `You are the quality control for the narration of a product video. The audio is synthetic speech, so it can have faults a human speaker would not leave in. Listen to it closely from start to end, and name every place a careful listener would notice: a slip or stumble, a sound or syllable repeated, swallowed or cut off, a word mispronounced, added, missing or replaced, a pause where none belongs, wrong stress or intonation, a noise or an artefact.

Judge only what you hear. Do not use tools. Name nothing that is fine, and return an empty list for a clean recording: a fault you invent costs a new recording. A tag such as [short pause] in the script stands for intended silence. The product's name, Obeya, is said "oh-BAY-ah".

For each fault: the second of the recording it is at, the sentence it is in, the words around it, what exactly is wrong, and whether it is "clear" (anyone would notice) or "slight".

The script:
`;
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['faults'],
  properties: {
    faults: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['second', 'sentence', 'words', 'fault', 'severity'],
        properties: { second: { type: 'number' }, sentence: { type: 'string' }, words: { type: 'string' }, fault: { type: 'string' }, severity: { enum: ['clear', 'slight'] } },
      },
    },
  },
};

/** The Codex CLI, answering any number of hearings at once. */
class Listener {
  private readonly child = spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], shell: process.platform === 'win32' });
  private readonly replies = new Map<number, { resolve: (value: any) => void; reject: (why: Error) => void }>();
  private readonly turns = new Map<string, { said: string; resolve: (said: string) => void; reject: (why: Error) => void }>();
  private id = 0;
  private readonly model: string | undefined;

  constructor(model?: string) {
    this.model = model;
    const ended = (why: string) => {
      for (const waiting of [...this.replies.values(), ...this.turns.values()]) waiting.reject(new Error(why));
    };
    this.child.on('error', (error) => ended(`codex did not start: ${error.message}`));
    this.child.on('exit', (code) => ended(`codex ended (${code})`));
    createInterface({ input: this.child.stdout! }).on('line', (line) => this.take(JSON.parse(line)));
  }

  private send(message: object) {
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  private request(method: string, params: object): Promise<any> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.replies.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  private take(message: any) {
    if (message.id !== undefined && !message.method) {
      const waiting = this.replies.get(message.id);
      this.replies.delete(message.id);
      if (message.error) waiting?.reject(new Error(message.error.message));
      else waiting?.resolve(message.result);
      return;
    }
    const turn = this.turns.get(message.params?.threadId);
    if (!turn) return;
    if (message.method === 'item/completed' && message.params.item.type === 'agentMessage') turn.said = message.params.item.text;
    if (message.method === 'turn/completed') {
      const { status, error } = message.params.turn;
      if (status === 'completed') turn.resolve(turn.said);
      else turn.reject(new Error(error?.message ?? status));
    }
  }

  async start() {
    await this.request('initialize', { clientInfo: { name: 'hero-video', title: 'Hero video', version: '1' }, capabilities: null });
    this.send({ method: 'initialized' });
  }

  async hear(clip: Clip): Promise<Fault[]> {
    const { thread } = await this.request('thread/start', { cwd: os.tmpdir(), sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true, ...(this.model ? { model: this.model } : {}) });
    const said = new Promise<string>((resolve, reject) => {
      this.turns.set(thread.id, { said: '', resolve, reject });
      setTimeout(() => reject(new Error(`no answer in ${MINUTES} minutes`)), MINUTES * 60_000).unref();
    });
    said.catch(() => undefined);
    await this.request('turn/start', { threadId: thread.id, outputSchema: SCHEMA, input: [{ type: 'text', text: PROMPT + clip.text, text_elements: [] }, { type: 'localAudio', path: path.resolve(clip.file) }] });
    return JSON.parse(await said).faults;
  }

  end() {
    this.child.kill();
  }
}

/** Every clip heard `runs` times, each time afresh. */
export async function hear(clips: Clip[], runs: number, model?: string): Promise<Hearing[]> {
  const cuts = fs.mkdtempSync(path.join(os.tmpdir(), 'hero-hearing-'));
  const listener = new Listener(model);
  try {
    await listener.start();
    const hearings: Hearing[] = clips.flatMap((clip) => Array.from({ length: runs }, (_, i) => ({ clip, run: i + 1 })));
    const cutUp = new Map(clips.map((clip, i) => {
      const into = path.join(cuts, String(i));
      fs.mkdirSync(into);
      return [clip, pieces(clip, into)];
    }));
    const waiting = hearings.flatMap((hearing) => cutUp.get(hearing.clip)!.map((piece) => ({ hearing, piece })));
    await Promise.all(
      Array.from({ length: AT_ONCE }, async () => {
        for (let next = waiting.shift(); next; next = waiting.shift()) {
          const { hearing, piece } = next;
          try {
            const faults = await listener.hear(piece.clip);
            hearing.faults = [...(hearing.faults ?? []), ...faults.map((f) => ({ ...f, second: f.second + piece.at }))];
          } catch (error) {
            hearing.failed = (error as Error).message;
          }
        }
      }),
    );
    // one that missed a piece was not heard
    for (const h of hearings) if (h.failed) h.faults = undefined;
    return hearings;
  } finally {
    listener.end();
    fs.rmSync(cuts, { recursive: true, force: true });
  }
}

export const clock = (s: number) => `${Math.floor(Math.round(s * 10) / 600)}:${((Math.round(s * 10) % 600) / 10).toFixed(1).padStart(4, '0')}`;

/** What the hearings of a clip came to, a line per fault. */
export function told(clip: Clip, hearings: Hearing[]): string[] {
  const own = hearings.filter((h) => h.clip === clip);
  const faults = own.flatMap((h) => (h.faults ?? []).map((f) => ({ ...f, run: h.run }))).sort((a, b) => a.second - b.second);
  return [
    ...own.filter((h) => h.failed).map((h) => `hearing ${h.run} failed: ${h.failed}`),
    ...(!faults.length && own.some((h) => h.faults) ? ['clean'] : []),
    ...faults.map((f) => `${clock((clip.start ?? 0) + f.second)}  hearing ${f.run}  ${f.severity.padEnd(6)}  "${f.words}": ${f.fault}`),
  ];
}
