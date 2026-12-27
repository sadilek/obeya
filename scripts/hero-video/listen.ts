// Has a model that hears audio listen to the hero video's narration and name what a listener would
// notice: a syllable said twice, a word cut off, a pause in the wrong place. The voice checks its own
// sentences by recognising the words (`qwen3.py`), which hears none of that while the words are right.
//
//   node scripts/hero-video/listen.ts [--runs <n>] [--clip <id>,…] [--model <model>] [<demo dir>]
//   node scripts/hero-video/listen.ts --wav <file> --text <what it says> [--runs <n>]
//
// Every clip is heard `--runs` times (3), each time afresh, because one hearing misses faults and invents
// some: what several of them name is worth a new take (`retake.ts`). It does not hear everything: of four
// faults the owner heard in one render it named three, each in every hearing, and never the fourth, a
// word whose last consonant was swallowed. Reads the clips from `.work/` of the render, so it works after
// `render.ts --narration` too; after a whole render it also says where in the video a fault is.
import path from 'node:path';
import { parseArgs } from 'node:util';
import { clipsOf, clock, hear, heroDirectory, told } from './hearing.ts';

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { runs: { type: 'string', default: '3' }, clip: { type: 'string' }, model: { type: 'string' }, wav: { type: 'string' }, text: { type: 'string', default: '' } },
});

const wanted = options.clip?.split(',');
const clips = options.wav
  ? [{ id: path.basename(options.wav), file: options.wav, text: options.text }]
  : clipsOf(path.resolve(positionals[0] ?? heroDirectory())).filter((c) => !wanted || wanted.includes(c.id));
const hearings = await hear(clips, Number(options.runs), options.model);
for (const clip of clips) {
  console.log(`\n${clip.id}${clip.start === undefined ? '' : `, from ${clock(clip.start)}`}`);
  for (const line of told(clip, hearings)) console.log(`  ${line}`);
}
if (hearings.some((h) => h.failed)) process.exitCode = 1;
