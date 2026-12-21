// Re-voices a rendered demo in another language: the same picture, the narration, chapter titles
// and report page translated and spoken anew. Works on any demo that kept its frames (`.work/`
// with `frames/` and `frames.txt`), whichever version of the director recorded it: it reads what
// the render left in the directory, not the demo script.
//
// `node revoice.ts <demo dir> <language>`, or `node demo.ts --revoice <language>` in the demo's
// directory. The first run writes the words to translate (`.work/revoice/source.json`) and says
// where the translation goes; the agent running the skill translates them, and the next run
// synthesises the clips in that language's voice, stretches each scene's narrated stretch to the
// new clip's length, so what happened on a word still happens on it, and rebuilds `demo.mp4`,
// the captions, `chapters.vtt`, the stills, the poster and `index.html` in place. The demo as
// recorded stays in `.work/revoice/original/`, which every later run reads from. The demo keeps
// the caption tracks it had, on the new clips' times: a track in the new narration's language takes
// its sentences, every other keeps its own, a cue per sentence as well. A silent demo (no voice) can
// be voiced this way too. What the app itself says in it (`app-sound.ts`) stays as recorded, as the
// screen does, with its captions translated; narration that waited for the app waits again.
//
// Plain Node with type stripping, like the director.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from '../../../lib/process.ts';
import { captionOf, overlaps, type Sentence, sentenceBounds, sounding, soundNames } from './app-sound.ts';
import { ASSEMBLED, type Assembled, assemble, frameListText, framesOf, type Held, holdRenderLock, type Mark, paragraphs, type Report, runsOf } from './assemble.ts';
import { LANGUAGE_NAMES, LANGUAGES, type Language } from './locale.ts';
import { type Clip, synthesize } from './narration.ts';
import { readWav } from './owner-voice.ts';
import { inLanguage, readDemoSettings, silent, withVoice } from './settings.ts';
import { checkSetup, describeSetup } from './setup.ts';
import { cuesOf, listedTracks, narrationCues, sentencesOf, spokenTimes, type Track, trackFile, trackLanguage } from './subtitles.ts';
import { AUDIO_TAG } from './timeline.ts';

/** What a demo says, in one language: what is translated. */
export interface Words {
  /** The report page's title. */
  title: string;
  /** Per scene, in order: its chapter title and its narration, audio tags and all. */
  scenes: { title: string; say: string }[];
  /** What is said in the app, clip by clip, as captioned; absent where the app does not speak. */
  app?: string[];
  report: Report;
}

/** The files of a render that re-voicing replaces, beside a caption file per track; the recorded ones are kept in `original/`. */
const RENDERED = ['demo.mp4', 'captions.vtt', 'chapters.vtt', 'index.html', 'poster.jpg'] as const;
/** A scene whose narration gets this much longer or shorter changes pace visibly: worth a look at its stills. */
const PACE_WARN = 0.35;

/** A stretch of the video played `ratio` times as long. */
export interface Stretch {
  from: number;
  to: number;
  ratio: number;
}

/** Where a moment of the video lands once each stretch (none overlapping) plays `ratio` times as long. */
export function stretched(stretches: Stretch[]): (t: number) => number {
  const sorted = [...stretches].sort((a, b) => a.from - b.from);
  return (t) => {
    let shift = 0;
    for (const s of sorted) {
      if (t <= s.from) break;
      shift += (Math.min(t, s.to) - s.from) * (s.ratio - 1);
    }
    return t + shift;
  };
}

/** The frames held as long as `at` (old video time → new) makes them: a frame across a stretch's edge takes a share of both. */
export function retimed(frames: Held[], at: (t: number) => number): Held[] {
  let t = 0;
  return frames.map((f) => {
    if (f.seconds === undefined) return f;
    const seconds = at(t + f.seconds) - at(t);
    t += f.seconds;
    return { ...f, seconds };
  });
}

const unesc = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim();

/**
 * The report page the director wrote (`index.html`): its language, title and report. A page of a
 * director before 2026-10-19 also has lists of what was shown, not shown and noticed, which are
 * left out, as a render leaves them out now.
 */
export function reportOf(html: string): { language?: Language; title: string; report: Report } {
  const one = (re: RegExp) => unesc(re.exec(html)?.[1] ?? '');
  const lang = /<html\b[^>]*\blang="([a-z]{2})"/.exec(html)?.[1];
  const summary = [...html.matchAll(/<p class="summary">([\s\S]*?)<\/p>/g)].map((m) => unesc(m[1]!));
  if (!summary.length) throw new Error('index.html is no report page of the director: it has no summary');
  const entries = [...(/<dl>([\s\S]*?)<\/dl>/.exec(html)?.[1] ?? '').matchAll(/<dt>([\s\S]*?)<\/dt><dd>([\s\S]*?)<\/dd>/g)].map((m) => [unesc(m[1]!), m[2]!] as const);
  // a demo whose `meta` was one line rather than an object got a row per character
  const spelt = entries.length > 1 && entries.every(([k], i) => k === String(i));
  const meta = spelt ? { '': unesc(entries.map(([, v]) => v).join('')) } : Object.fromEntries(entries.map(([k, v]) => [k, unesc(v)]));
  const question = one(/<div class="decision"><h2>[^<]*<\/h2>([\s\S]*?)<\/div>/);
  return {
    ...(LANGUAGES.find((l) => l === lang) ? { language: lang as Language } : {}),
    title: one(/<h1>([\s\S]*?)<\/h1>/),
    report: { summary: summary.join('\n\n'), ...(question ? { question } : {}), meta },
  };
}

/** The audio tags of a narration, in order (`[short pause]`): a translation keeps them where they stand. */
const tagsOf = (say: string) => [...say.matchAll(AUDIO_TAG)].map((m) => m[0].toLowerCase());

/** What is wrong with a translation of `source` (in `from`) into `to`; empty when nothing is. */
export function translationProblems(source: Words, t: Partial<Words>, from?: string, to?: string): string[] {
  const count = (say: string, language?: string) => sentencesOf(say, language).length;
  const problems: string[] = [];
  if (!t.title?.trim()) problems.push('title is empty');
  if (!Array.isArray(t.scenes) || t.scenes.length !== source.scenes.length) return [...problems, `scenes: ${source.scenes.length} expected, ${t.scenes?.length ?? 0} given`];
  t.scenes.forEach((s, i) => {
    if (!s?.title?.trim()) problems.push(`scene ${i + 1}: title is empty`);
    if (!s?.say?.trim()) problems.push(`scene ${i + 1}: say is empty`);
    else if (tagsOf(s.say).join(' ') !== tagsOf(source.scenes[i]!.say).join(' '))
      problems.push(`scene ${i + 1}: the audio tags differ from the source's (${tagsOf(source.scenes[i]!.say).join(' ') || 'none'})`);
    else if (count(s.say, to) !== count(source.scenes[i]!.say, from))
      problems.push(`scene ${i + 1}: ${count(source.scenes[i]!.say, from)} sentences expected, ${count(s.say, to)} given (one per sentence of the source: each is a caption, shown at the same time as in the other languages)`);
  });
  const said = source.app?.length ?? 0;
  if ((t.app?.length ?? 0) !== said || t.app?.some((x) => !x?.trim())) problems.push(`app: ${said} captions expected, ${t.app?.filter((x) => x?.trim()).length ?? 0} given`);
  const r = t.report;
  if (!r?.summary?.trim()) problems.push('report.summary is empty');
  else if (paragraphs(r.summary).length !== paragraphs(source.report.summary).length)
    problems.push(`report.summary: ${paragraphs(source.report.summary).length} paragraphs expected, separated by a blank line`);
  if (!!source.report.question !== !!r?.question?.trim()) problems.push(source.report.question ? 'report.question is missing' : 'report.question is not in the source');
  if (!r?.meta || Object.keys(r.meta).length !== Object.keys(source.report.meta).length) problems.push(`report.meta: ${Object.keys(source.report.meta).length} entries expected`);
  return problems;
}

/** How the video was encoded: its size, and whether it is `sharp` (twice the pixels, CRF 18), which x264 notes in the file. */
function renderOf(video: string): { viewport: { width: number; height: number }; sharp: boolean } {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', video], { encoding: 'utf8' });
  const [width, height] = (r.stdout ?? '').trim().split(',').map(Number);
  if (!width || !height) throw new Error(`cannot read the size of ${video}: ${r.stderr ?? r.error?.message}`);
  const head = fs.readFileSync(video).subarray(0, 1 << 20).toString('latin1');
  const sharp = /crf=18\.0/.test(head);
  return { viewport: sharp ? { width: width / 2, height: height / 2 } : { width, height }, sharp };
}

const read = (f: string) => fs.readFileSync(f, 'utf8');

/**
 * The caption cues of each scene, from `captions` (one per sentence of each scene's narration,
 * `says`, in `language`), or, of a demo rendered before captions came a sentence at a time, one per scene.
 */
export function cuesByScene<T>(captions: T[], says: string[], language?: string): T[][] {
  const counts = says.map((s) => sentencesOf(s, language).length);
  if (captions.length === counts.reduce((a, b) => a + b, 0)) {
    let at = 0;
    return counts.map((n) => captions.slice(at, (at += n)));
  }
  if (captions.length === says.length) return captions.map((c) => [c]);
  throw new Error(`the render does not add up: ${captions.length} captions for ${says.length} scenes of ${counts.reduce((a, b) => a + b, 0)} sentences`);
}

/** Re-voices the demo in `dir` in `language` (see the header). */
export async function revoice(dir: string, language: string | undefined) {
  const to = LANGUAGES.find((l) => l === language);
  if (!to) throw new Error(`--revoice needs the language to re-voice in: ${LANGUAGES.join(' or ')}`);
  const work = path.join(dir, '.work');
  const list = path.join(work, 'frames.txt');
  if (!fs.existsSync(list) || !fs.existsSync(path.join(work, 'frames'))) throw new Error(`${dir} kept no frames (.work/frames.txt and .work/frames/): it cannot be re-voiced, only recorded again`);
  holdRenderLock(work);
  const here = path.join(work, 'revoice');
  const original = path.join(here, 'original');
  // what was kept of an earlier re-voicing holds while the frames are those it was made from; a render since replaced them
  const keptList = path.join(original, 'frames.txt');
  if (fs.existsSync(path.join(original, 'index.html')) && !fs.existsSync(keptList)) fs.copyFileSync(list, keptList);
  const kept = fs.existsSync(keptList) && read(keptList) === read(list);
  const page = reportOf(read(path.join(kept ? original : dir, 'index.html')));
  if (page.language === to) throw new Error(`${dir} is narrated in ${LANGUAGE_NAMES[to]} already`);
  if (!kept) {
    for (const f of RENDERED) if (f !== 'poster.jpg' && !fs.existsSync(path.join(dir, f))) throw new Error(`${f} is missing in ${dir}`);
    fs.rmSync(original, { recursive: true, force: true });
    fs.mkdirSync(original, { recursive: true });
    for (const f of [...RENDERED, ...fs.readdirSync(dir).filter((f) => trackLanguage(f))]) if (fs.existsSync(path.join(dir, f))) fs.copyFileSync(path.join(dir, f), path.join(original, f));
    if (fs.existsSync(path.join(work, ASSEMBLED))) fs.copyFileSync(path.join(work, ASSEMBLED), path.join(original, ASSEMBLED));
    fs.copyFileSync(list, keptList);
  }
  // of a render since 2026-12-21: where its narration waited for the app, and what the app says
  const made = fs.existsSync(path.join(original, ASSEMBLED)) ? (JSON.parse(read(path.join(original, ASSEMBLED))) as Assembled) : undefined;
  const { sound } = made ?? {};
  const chapters = cuesOf(read(path.join(original, 'chapters.vtt')));
  const jobs = JSON.parse(read(path.join(work, 'jobs.json'))) as { text: string }[];
  if (chapters.length !== jobs.length) throw new Error(`the render does not add up: ${jobs.length} scenes in .work/jobs.json, ${chapters.length} chapters`);
  const says = jobs.map((j) => j.text);
  const sceneCues = cuesByScene(narrationCues(read(path.join(original, 'captions.vtt'))), says, page.language);
  // each scene's narrated stretch: from its first sentence's cue to its last's
  const captions = sceneCues.map((c, i) => (c.length ? { start: c[0]!.start, end: c.at(-1)!.end } : { start: chapters[i]!.start, end: chapters[i]!.start }));
  const app = sound?.said.map((s) => captionOf(s, sound.spec, page.language ?? made!.narration.language));
  const source: Words = { title: page.title, scenes: jobs.map((j, i) => ({ title: chapters[i]!.text, say: j.text })), ...(app?.length ? { app } : {}), report: page.report };
  fs.writeFileSync(path.join(here, 'source.json'), `${JSON.stringify({ language: page.language, ...source }, null, 2)}\n`);

  const file = path.join(here, `${to}.json`);
  if (!fs.existsSync(file)) {
    console.log(translationBrief(dir, file, to));
    process.exitCode = 2;
    return;
  }
  const words = JSON.parse(read(file)) as Words;
  const problems = translationProblems(source, words, page.language, to);
  if (problems.length) throw new Error(`${file} is no translation of source.json yet:\n${problems.map((p) => `  ${p}`).join('\n')}`);

  const settings = withVoice(inLanguage(readDemoSettings(), to), process.env.DEMO_VOICE);
  if (silent(settings)) throw new Error('re-voicing needs a voice, and the demo settings name none (or DEMO_VOICE=none): name one with DEMO_VOICE');
  const setup = await checkSetup(settings, { narrationOnly: true });
  if (setup.items.some((i) => i.state === 'missing')) throw new Error(`cannot re-voice yet:\n${describeSetup(setup)}`);
  const clips: Clip[] = synthesize(words.scenes.map((s) => s.say), here, settings);

  const narration: Track = { language: to, scenes: words.scenes.map((s) => sentencesOf(s.say, to)) };
  // Each narrated stretch takes as long as in the new clip; lead, gaps, what follows the words and the cuts' flashes stay as recorded.
  // A scene's narration is one stretch, or one between each two waits for the app: the new clip is split before the same sentences.
  const spoken = captions.map((c, i) => {
    const { seconds, timed, file } = clips[i]!;
    const times = spokenTimes(seconds, narration.scenes[i]!, timed);
    const mark = made?.marks[i];
    const runs = runsOf(mark?.pauses ? mark : { speechStart: c.start, speechEnd: c.end, sentences: [] });
    const bounds = runs.length > 1 ? sentenceBounds(readWav(file), times.sentences, !!timed?.length) : [0, seconds];
    const stretches = runs.map((r) => {
      const length = runs.length > 1 ? bounds[r.last + 1]! - bounds[r.first]! : seconds;
      return { from: r.at, to: r.at + r.to - r.from, ratio: length / Math.max(0.1, r.to - r.from) };
    });
    return { times, runs, bounds, stretches };
  });
  const at = stretched(spoken.flatMap((s) => s.stretches));
  const frames = framesOf(read(list));
  const total = frames.reduce((t, f) => t + (f.seconds ?? 0), 0);
  const newList = path.join(here, 'frames.txt');
  fs.writeFileSync(newList, frameListText(retimed(frames, at), work, here));
  // the new narration's sentences on its clips' times as heard back; every track keeps a cue per sentence on the same times
  const marks: Mark[] = captions.map((c, i) => {
    const { times, runs, bounds } = spoken[i]!;
    const starts = runs.map((r) => at(r.at));
    const lengthTo = (k: number) => bounds[runs[k]!.last + 1]! - bounds[runs[k]!.first]!;
    const mark = { title: words.scenes[i]!.title, start: at(chapters[i]!.start), speechStart: starts[0]!, speechEnd: starts.at(-1)! + (runs.length > 1 ? lengthTo(runs.length - 1) : clips[i]!.seconds), ...times };
    if (runs.length === 1) return { ...mark, speechStart: at(c.start), speechEnd: at(c.start) + clips[i]!.seconds };
    const pauses = times.sentences.map((_, j) => {
      const k = runs.findIndex((r) => r.first === j);
      return k > 0 ? starts[k]! - starts[k - 1]! - lengthTo(k - 1) : 0;
    });
    return { ...mark, pauses, bounds };
  });
  const said = sound?.said.map((s, i) => ({ ...s, file: path.join(work, 'sound', path.basename(s.file)), text: s.text ?? `clip ${i + 1}`, pieces: s.pieces.map((p) => ({ ...p, at: at(p.at) })) }));
  if (sound && said) {
    const sentences: Sentence[] = marks.flatMap((m, i) => {
      const pcm = readWav(clips[i]!.file);
      return runsOf(m).flatMap((r) => {
        const heard = sounding(pcm, r.from, r.to);
        return heard ? [{ scene: i + 1, title: m.title, text: narration.scenes[i]!.slice(r.first, r.last + 1).join(' '), from: r.at + heard.from - r.from, to: r.at + heard.to - r.from }] : [];
      });
    });
    const clash = overlaps(sentences, said, soundNames(sound.spec, to));
    if (clash) throw new Error(clash);
  }
  const { viewport, sharp } = renderOf(path.join(original, 'demo.mp4'));
  assemble({ outDir: dir, work: here, list: newList, clips, marks, total: at(total), viewport, sharp, title: words.title, narration, tracks: keptTracks(original, page.language, says, narration), report: words.report, language: to,
    ...(sound && said ? { sound: { said, spec: { ...sound.spec, captions: translated(sound, said.map((s) => s.text), made!, words.app ?? [], to) } } } : {}) });

  console.log(`\nre-voiced in ${LANGUAGE_NAMES[to]}; the narration per scene:`);
  spoken.forEach(({ stretches }, i) => {
    const [before, after] = [stretches.reduce((t, x) => t + x.to - x.from, 0), clips[i]!.seconds];
    const s = { ratio: after / Math.max(0.1, before), before };
    const pace = Math.abs(s.ratio - 1) > PACE_WARN ? `  ← its picture runs ${s.ratio > 1 ? 'slower' : 'faster'}: check its stills` : '';
    console.log(`  ${String(i + 1).padStart(2)}  ${s.before.toFixed(1).padStart(5)} s → ${clips[i]!.seconds.toFixed(1).padStart(5)} s (×${s.ratio.toFixed(2)})${pace}`);
  });
  console.log(`the demo as recorded: ${original}`);
}

/** The captions of what is said in the app (`texts`, clip by clip): as recorded in each track the demo had, and in `to` as `given`. */
function translated(sound: NonNullable<Assembled['sound']>, texts: string[], made: Assembled, given: string[], to: string) {
  const languages = new Set([made.narration.language, ...made.tracks.map((t) => t.language)]);
  return Object.fromEntries(texts.map((text, i) => [text, { ...Object.fromEntries([...languages].map((l) => [l, captionOf(sound.said[i]!, sound.spec, l)])), [to]: given[i]! }]));
}

/**
 * The caption tracks of the demo re-voiced as `narration`: the new narration's first, then the
 * others of the demo as recorded, in their order: that of the recorded narration (in `from`) with
 * the sentences of `says`, each other with the texts of its cues, scene by scene. A demo from before
 * its `captions.vtt` named its tracks had the narration's alone, and keeps that.
 */
export function keptTracks(original: string, from: string | undefined, says: string[], narration: Track): Track[] {
  const listed = listedTracks(read(path.join(original, 'captions.vtt')));
  if (!listed) return [narration];
  return [narration, ...listed.filter((language) => language !== narration.language).map((language) => {
    if (language === from) return { language, scenes: says.map((say) => sentencesOf(say, from)) };
    return { language, scenes: cuesByScene(narrationCues(read(path.join(original, trackFile(language)))), says, from).map((cues) => cues.map((c) => c.text)) };
  })];
}

/** What the agent is asked to translate, and how. */
function translationBrief(dir: string, file: string, to: Language) {
  const name = LANGUAGE_NAMES[to];
  return [
    `To re-voice this demo, translate ${path.join(path.dirname(file), 'source.json')} into ${name} and write it to`,
    `  ${file}`,
    'in the same shape and order, without "language". Then run this again.',
    `- say: written as it should sound in ${name}, in the same person; its audio tags ([short pause] …) stay where they stand, and it has as many sentences as the source's, each a caption.`,
    `- The screen keeps its language: quote a label as it appears on screen, with its meaning in ${name} after it: in a say as an aside („Teilen“, share, …), which the voice speaks more reliably than parentheses; elsewhere „Teilen“ (Share).`,
    `  ${path.join(dir, 'review')} holds a still from the middle and the end of each scene, to read the labels from.`,
    '- app (where there is one): the captions of what is said in the app itself, clip by clip; its sound stays as recorded.',
    '- report and title: the report page; meta: its keys and values, branch names and commits as they are.',
  ].join('\n');
}

if (isMain(import.meta.filename)) {
  const [dir, language] = process.argv.slice(2);
  if (!dir) {
    console.error('usage: node revoice.ts <demo dir> <language>');
    process.exit(1);
  }
  await revoice(path.resolve(dir), language);
}
