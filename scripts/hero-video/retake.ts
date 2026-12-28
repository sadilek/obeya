// Says one sentence of the hero video's narration again and puts the best take into its clip, the rest
// of which stays as it was: a whole new clip would bring new faults into the sentences that were fine.
//
//   node scripts/hero-video/retake.ts --clip <id> --sentence <its start> [--takes <n>] [--runs <n>] [<demo dir>]
//   node scripts/hero-video/retake.ts --clip <id> --sentence <its start> --use <n> [<demo dir>]
//
// Makes `--takes` takes (6) in the render's voice, has each heard `--runs` times (4, `hearing.ts`) in its
// place in the clip and takes the one with the fewest faults: heard on its own, a sentence passed whose
// last breath was cut off, which stood out before the pause that follows it. All of them stay in `.work/takes/<clip>-<sentence>/`; `--use`
// puts another of them in. The clip is changed in the render's cache, so the next render (`--replay`)
// speaks it; a changed text is a new clip. Needs the Qwen3 voice, whose clips are made sentence by
// sentence with silence between them, which is where the sentence is cut out.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { readWav, writeWav } from '../../plugin/skills/demo/lib/owner-voice.ts';
import type { Pcm } from '../../plugin/skills/demo/lib/wav.ts';
import { type Clip, clipsOf, hear, heroDirectory, spoken, told } from './hearing.ts';

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { clip: { type: 'string' }, sentence: { type: 'string' }, takes: { type: 'string', default: '6' }, runs: { type: 'string', default: '4' }, use: { type: 'string' } },
});
const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};

interface Heard {
  heard: { script: string; heard: string; stumbled?: boolean }[];
  timed: [string, number][];
}

const dir = path.resolve(positionals[0] ?? heroDirectory());
const work = path.join(dir, '.work');
const clip = clipsOf(dir).find((c) => c.id === options.clip) ?? stop(`no clip ${options.clip} in ${work}`);
const heardFile = clip.file.replace(/\.wav$/, '.heard.json');
const heard: Heard = JSON.parse(fs.readFileSync(heardFile, 'utf8'));
const which = heard.heard.findIndex((h) => options.sentence && h.script.startsWith(options.sentence));
if (which < 0) stop(`no sentence of ${clip.id} starts with "${options.sentence ?? ''}":\n${heard.heard.map((h) => `  ${h.script}`).join('\n')}`);
const script = heard.heard[which]!.script;
const takes = path.join(work, 'takes', `${clip.id}-${which + 1}`);
const takeFile = (n: number) => path.join(takes, `${n}.wav`);

/** The takes, spoken one after the other by the render's voice. */
async function speak(count: number) {
  const voice = JSON.parse(fs.readFileSync(path.join(work, 'voice.json'), 'utf8'));
  if (!voice.serve) stop('this render was not spoken by Qwen3');
  fs.rmSync(takes, { recursive: true, force: true });
  fs.mkdirSync(takes, { recursive: true });
  const child = spawn(voice.serve[0], voice.serve.slice(1), { stdio: ['pipe', 'pipe', 'ignore'] });
  let next = 1;
  const ask = () => child.stdin.write(`${JSON.stringify({ id: next, text: script, out: takeFile(next), language: 'en', reference: voice.host.reference })}\n`);
  for await (const line of createInterface({ input: child.stdout })) {
    const reply = JSON.parse(line);
    if (reply.error) stop(`the voice failed: ${reply.error}`);
    if (reply.ok) {
      fs.writeFileSync(takeFile(next).replace(/\.wav$/, '.heard.json'), JSON.stringify({ heard: reply.heard, timed: reply.timed }));
      next++;
    }
    if (next > count) child.stdin.end();
    else if (reply.ready || reply.ok) ask();
  }
  if (next <= count) stop('the voice ended before its takes were done');
}

const old = readWav(clip.file);
const parts = spoken(old);
if (parts.length !== heard.heard.length) stop(`${clip.id} has ${heard.heard.length} sentences but ${parts.length} stretches of speech: nothing changed`);
const { from, to } = parts[which]!;

/** The clip with take `n` in the sentence's place. */
function withTake(n: number): Pcm & { length: number } {
  const take = readWav(takeFile(n));
  if (old.rate !== take.rate) stop(`the take has ${take.rate} Hz, the clip ${old.rate}: nothing changed`);
  const samples = new Int16Array(from + take.samples.length + old.samples.length - to);
  samples.set(old.samples.subarray(0, from));
  samples.set(take.samples, from);
  samples.set(old.samples.subarray(to), from + take.samples.length);
  return { rate: old.rate, samples, length: take.samples.length };
}

let use = Number(options.use);
if (!options.use) {
  const count = Number(options.takes);
  await speak(count);
  const lengths = new Map<Clip, number>();
  const made: Clip[] = Array.from({ length: count }, (_, i) => {
    const whole = withTake(i + 1);
    const file = path.join(takes, `${i + 1}.clip.wav`);
    writeWav(file, whole);
    const made = { id: String(i + 1), file, text: clip.text };
    lengths.set(made, whole.length);
    return made;
  });
  const hearings = await hear(made, Number(options.runs));
  // what is wrong elsewhere in the clip is no fault of the take; a second named is right to within one
  for (const h of hearings) h.faults = h.faults?.filter((f) => f.second > from / old.rate - 0.5 && f.second < (from + lengths.get(h.clip)!) / old.rate + 1);
  const weight = (c: Clip) => {
    const own = hearings.filter((h) => h.clip === c);
    const stumbled = JSON.parse(fs.readFileSync(takeFile(Number(c.id)).replace(/\.wav$/, '.heard.json'), 'utf8')).heard.some((h: Heard['heard'][0]) => h.stumbled);
    // a take that was not heard says nothing for itself
    return own.reduce((sum, h) => sum + (h.faults?.reduce((n, f) => n + (f.severity === 'clear' ? 3 : 1), 0) ?? 10), stumbled ? 10 : 0);
  };
  console.log(script);
  for (const c of made) {
    console.log(`take ${c.id}, faults ${weight(c)}`);
    for (const line of told(c, hearings)) console.log(`  ${line}`);
  }
  use = Number(made.reduce((best, c) => (weight(c) < weight(best) ? c : best)).id);
}

const { samples, length } = withTake(use);
const taken: Heard = JSON.parse(fs.readFileSync(takeFile(use).replace(/\.wav$/, '.heard.json'), 'utf8'));
const longer = (length - (to - from)) / old.rate;
const starts = from / old.rate;
// the voice may hear a sentence's first sound a moment before its first sample
const ends = parts[which + 1] ? (to + parts[which + 1]!.from) / 2 / old.rate : Number.POSITIVE_INFINITY;
const begins = which ? (parts[which - 1]!.to + from) / 2 / old.rate : 0;
const round = (s: number) => Math.round(s * 1000) / 1000;
heard.timed = [
  ...heard.timed.filter(([, at]) => at < begins),
  ...taken.timed.map(([piece, at]): [string, number] => [piece, round(at + starts)]),
  ...heard.timed.filter(([, at]) => at >= ends).map(([piece, at]): [string, number] => [piece, round(at + longer)]),
];
heard.heard[which] = taken.heard[0]!;
writeWav(clip.file, { rate: old.rate, samples });
fs.writeFileSync(heardFile, JSON.stringify(heard));
console.log(`take ${use} is in ${clip.file}, ${longer >= 0 ? '+' : ''}${longer.toFixed(2)} s`);
