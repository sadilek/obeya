import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser, Page } from 'playwright-core';
import { launchChromium } from '../../../lib/chromium.ts';
import { AppSound, captionOf, gainOf, overlaps, piecesOf, sentenceBounds, sentenceStarts, type SoundEvent, sounding } from './app-sound.ts';
import { runsOf } from './assemble.ts';
import { readWav, writeWav } from './owner-voice.ts';
import { cuesOf, narrationCues, trackVtt } from './subtitles.ts';
import type { Pcm } from './wav.ts';

/** Tones one after the other: `[seconds, hertz]`, 0 Hz for silence. */
function tones(parts: [number, number][], rate = 24000): Pcm {
  const samples = parts.flatMap(([seconds, hz]) => Array.from({ length: Math.round(seconds * rate) }, (_, i) => Math.round(8000 * Math.sin((2 * Math.PI * hz * i) / rate))));
  return { rate, samples: Int16Array.from(samples) };
}

describe('the narration waits for the app', () => {
  test('sentences follow one another where nothing sounds', () => {
    expect(sentenceStarts([2, 3, 1], 0.5, [])).toEqual([0.5, 2.5, 5.5]);
    // what sounded and was over before
    expect(sentenceStarts([2, 3], 0.5, [{ from: -4, to: -1 }])).toEqual([0.5, 2.5]);
  });

  test('one due while the app sounds starts a breath after it, and so do the ones behind it', () => {
    expect(sentenceStarts([2, 3, 1], 0.5, [{ from: 2, to: 4 }])).toEqual([0.5, 4.25, 7.25]);
    // the app's sentences follow each other closely: the narration does not slip in between
    expect(sentenceStarts([2, 3], 0.5, [{ from: 2, to: 4 }, { from: 4.1, to: 6 }])).toEqual([0.5, 6.25]);
    // the app starts as the sentence does
    expect(sentenceStarts([2, 3], 0.5, [{ from: 2.6, to: 4 }])).toEqual([0.5, 4.25]);
  });

  test('one behind something that has not ended has no time yet; what a cut swallowed holds nothing', () => {
    expect(sentenceStarts([2, 3, 1], 0.5, [{ from: 2.5, to: Infinity }])).toEqual([0.5, Infinity, Infinity]);
    expect(sentenceStarts([2, 3], 0.5, [{ from: 2.5, to: 2.5 }])).toEqual([0.5, 2.5]);
  });

  test('its clip is split in the pause between two sentences, not where recognition put the word', () => {
    // a comma's pause at 1 s, the sentence's from 2.0 to 2.5 s
    const pcm = tones([[1, 300], [0.1, 0], [0.9, 300], [0.5, 0], [1, 300]]);
    const [start, split, end] = sentenceBounds(pcm, [2.35, 1.15], true);
    expect([start, end]).toEqual([0, 3.5]);
    expect(split).toBeCloseTo(2.25, 1);
    // by length alone it lies further off, and the longer pause wins
    expect(sentenceBounds(pcm, [1.6, 1.9], false)[1]).toBeCloseTo(2.25, 1);
    expect(sounding(pcm, split!, 3.5)!.from).toBeCloseTo(2.5, 2);
    expect(sounding(pcm, 2.1, 2.4)).toBeUndefined();
  });

  test('a clip that waited plays in a run before and one after', () => {
    const mark = { speechStart: 10, speechEnd: 19, sentences: [2, 1, 1], pauses: [0, 5, 0], bounds: [0, 1.9, 3, 4] };
    expect(runsOf(mark)).toEqual([
      { first: 0, last: 0, from: 0, to: 1.9, at: 10 },
      { first: 1, last: 2, from: 1.9, to: 4, at: 16.9 },
    ]);
    expect(runsOf({ speechStart: 10, speechEnd: 14, sentences: [2, 2] })).toEqual([{ first: 0, last: 1, from: 0, to: 4, at: 10 }]);
  });
});

describe('what the app says in the video', () => {
  test('lies where it sounded, less what a cut took out', () => {
    const s = { from: 105, to: 109, offset: 1, rate: 1 };
    expect(piecesOf(s, 100, 200, [])).toEqual([{ at: 5, offset: 1, seconds: 4, rate: 1 }]);
    expect(piecesOf(s, 100, 200, [{ from: 102, to: 104 }, { from: 106, to: 108 }])).toEqual([
      { at: 3, offset: 1, seconds: 1, rate: 1 },
      { at: 4, offset: 4, seconds: 1, rate: 1 },
    ]);
    expect(piecesOf(s, 100, 200, [{ from: 104, to: 110 }])).toEqual([]);
    // before the video starts, after it ends, and at twice the pace
    expect(piecesOf({ ...s, rate: 2 }, 106, 108, [])).toEqual([{ at: 0, offset: 3, seconds: 2, rate: 2 }]);
  });

  test('ends with its clip, or where it is stopped, or where another page takes its place', () => {
    const sound = new AppSound();
    const on = (id: number, page = 'p'): SoundEvent => ({ type: 'on', page, id, at: 100_000, offset: 0, seconds: 4, rate: 1 });
    sound.take(on(1), 'top');
    expect(sound.spans()).toEqual([{ from: 100, to: 104 }]);
    sound.take({ type: 'off', page: 'p', id: 1, at: 102_000 }, 'top');
    expect(sound.spans()).toEqual([{ from: 100, to: 102 }]);
    // the clip numbers start again in the next page
    sound.take({ type: 'on', page: 'p', id: 2, at: Date.now() - 1000, offset: 0, seconds: 60, rate: 1 }, 'top');
    sound.take({ type: 'page', page: 'q' }, 'top');
    expect(sound.spans()[1]!.to).toBeLessThanOrEqual(Date.now() / 1000);
    sound.take(on(1, 'q'), 'top');
    expect(sound.spans()).toHaveLength(3);
  });

  test('a clip started while the page holds its sound has its bytes and words once it sounds', async () => {
    const sound = new AppSound();
    const wav = Buffer.from('a clip');
    // the page tells what it plays before that sounds: it holds its sound while the owner speaks
    sound.take({ page: 'a', type: 'clip', id: 1, wav: wav.toString('base64'), text: 'All right, doing it.' });
    sound.take({ page: 'a', type: 'on', id: 1, at: 101_000, offset: 0, seconds: 1, rate: 1 });
    const [clip] = sound.placed(100, 110, []);
    expect(clip!.text).toBe('All right, doing it.');
    expect(await Promise.race([clip!.heard.bytes, Bun.sleep(100)])).toEqual(wav);
  });

  test('a sentence spoken over the app is named with its scene and both times', () => {
    const said = [{ who: 'app' as const, text: 'One moment.', pieces: [{ at: 61.2, offset: 0, seconds: 1.5, rate: 1 }] }];
    const at = (from: number, to: number) => [{ scene: 2, title: 'By voice', text: 'I ask.', from, to }];
    expect(overlaps(at(58, 61.2), said, { app: 'Obeya', owner: 'Me' })).toBeUndefined();
    expect(overlaps(at(62.7, 64), said, { app: 'Obeya', owner: 'Me' })).toBeUndefined();
    const clash = overlaps(at(58, 61.6), said, { app: 'Obeya', owner: 'Me' })!;
    expect(clash).toContain('scene 2 "By voice"\n  0:58.0–1:01.6 narration "I ask."\n  1:01.2–1:02.7 Obeya "One moment."');
  });

  test('is captioned as the spec says for its words, else by them', () => {
    const spec = { app: 'Obeya', captions: { 'Was wartet?': 'Was wartet? (What waits?)', Hallo: { fr: 'Bonjour' } } };
    expect(captionOf({ text: 'Was wartet?' }, spec, 'en')).toBe('Was wartet? (What waits?)');
    expect(captionOf({ text: 'Hallo' }, spec, 'fr')).toBe('Bonjour');
    expect(captionOf({ text: 'Hallo' }, spec, 'en')).toBe('Hallo');
    // a blank line would end its cue
    expect(captionOf({ text: 'I look it up.\n\n@read K1' }, spec, 'en')).toBe('I look it up. @read K1');
  });

  test('its captions stand between the narration’s, which wait and end with it', () => {
    const scenes = [{ speechStart: 1, sentences: [2.2, 1], words: [[0, 1], [2.2, 2.6]], pauses: [0, 4], bounds: [0, 2, 3.2] }];
    const vtt = trackVtt({ language: 'en', scenes: [['I ask.', 'It answers.']] }, scenes, true, [{ start: 3, end: 6, text: 'Obeya: Yes.' }]);
    expect(vtt).toBe(
      'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nI <00:00:02.000>ask.\n\napp-1\n00:00:03.000 --> 00:00:06.000\nObeya: Yes.\n\n00:00:07.200 --> 00:00:08.200\nIt <00:00:07.600>answers.\n',
    );
    expect(cuesOf(vtt).map((c) => c.text)).toEqual(['I ask.', 'Obeya: Yes.', 'It answers.']);
    expect(narrationCues(vtt).map((c) => c.text)).toEqual(['I ask.', 'It answers.']);
  });

  test('a quiet clip and a loud one come to the same loudness; silence is no clip', () => {
    const loud = tones([[1, 300], [2, 0]]);
    const quiet = { ...loud, samples: loud.samples.map((x) => x / 4) };
    expect(gainOf(quiet)! / gainOf(loud)!).toBeCloseTo(4, 1);
    expect(gainOf(tones([[1, 0]]))).toBeUndefined();
  });
});

/** A clip as the page gets it. */
const wav64 = (pcm: Pcm) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tone-')), 'a.wav');
  writeWav(file, pcm);
  const text = fs.readFileSync(file).toString('base64');
  fs.rmSync(path.dirname(file), { recursive: true });
  return text;
};

/** A page that plays clips as an app does: decoded, through a node of its own, to the speakers. */
const PAGE = `<!doctype html><button id="go">go</button><script>
let ctx, out;
document.querySelector('#go').onclick = () => { ctx ??= new AudioContext(); out ??= ctx.createAnalyser(); out.connect(ctx.destination); };
const bytes = (wav) => Uint8Array.from(atob(wav), (c) => c.charCodeAt(0));
async function clip(wav, to = out) {
  const node = ctx.createBufferSource();
  node.buffer = await ctx.decodeAudioData(bytes(wav).buffer);
  node.connect(to);
  node.start();
  return node;
}
</script>`;

describe('what a page plays, in a real browser', () => {
  let browser: Browser;
  let page: Page;
  let server: ReturnType<typeof Bun.serve>;
  let sound: AppSound;
  const beep = wav64(tones([[1.5, 500]]));
  /** The page's own functions, called in it. */
  const inPage = <T>(code: string, arg?: unknown) => page.evaluate(`(${code})(${JSON.stringify(arg)})`) as Promise<T>;

  beforeAll(async () => {
    server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => (new URL(req.url).pathname === '/beep.wav' ? new Response(Buffer.from(beep, 'base64'), { headers: { 'content-type': 'audio/wav' } }) : new Response(PAGE, { headers: { 'content-type': 'text/html' } })) });
    browser = await launchChromium({ args: ['--mute-audio'] });
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    server?.stop();
  });

  const opened = async () => {
    const ctx = await browser.newContext();
    sound = new AppSound();
    await sound.listen(ctx);
    page = await ctx.newPage();
    await page.goto(server.url.href);
    await page.click('#go');
    return ctx;
  };
  /** What was heard since `t`: who spoke, and what. */
  const heard = (t: number) => sound.placed(t, Date.now() / 1000, []).map((s) => [s.who, s.text]);
  const lengths = () => sound.spans().map((s) => s.to - s.from);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test('is told with its words, in stretches where it is held in the middle, and as long as it sounds', async () => {
    const ctx = await opened();
    await inPage(`({ wav }) => window.__sound.says(wav, 'A tone.')`, { wav: beep });
    const began = Date.now() / 1000;
    // held for a while in the middle, as a conversation is when the owner speaks
    await inPage(`async ({ wav }) => { await clip(wav); await new Promise((r) => setTimeout(r, 400)); await ctx.suspend(); await new Promise((r) => setTimeout(r, 600)); await ctx.resume(); }`, { wav: beep });
    await wait(100);
    await sound.quiet(wait);
    expect(sound.spans()).toHaveLength(2);
    expect(lengths()[0]! + lengths()[1]!).toBeCloseTo(1.5, 0);
    expect(sound.spans()[1]!.from - sound.spans()[0]!.to).toBeGreaterThan(0.4);
    expect(heard(began)).toEqual([['app', 'A tone.']]);
    // stopped early
    await inPage(`async ({ wav }) => { const node = await clip(wav); await new Promise((r) => setTimeout(r, 300)); node.stop(); }`, { wav: beep });
    await wait(200);
    expect(lengths()[2]!).toBeLessThan(1.2);
    await ctx.close();
  }, 30_000);

  test('is not told where it goes past the speakers; an <audio> outside the document is, unless muted', async () => {
    const ctx = await opened();
    await inPage(`({ wav }) => clip(wav, ctx.createMediaStreamDestination())`, { wav: beep });
    await inPage(`async () => { const a = new Audio('/beep.wav'); a.muted = true; await a.play(); }`);
    await wait(300);
    expect(sound.spans()).toEqual([]);
    const began = Date.now() / 1000;
    await inPage(`async () => { window.a = new Audio('/beep.wav'); await a.play(); await new Promise((r) => setTimeout(r, 500)); a.pause(); }`);
    await wait(200);
    expect(sound.spans().length).toBeGreaterThan(0);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'said-'));
    if (Bun.which('ffmpeg')) {
      const said = await sound.said(began, Date.now() / 1000, [], dir, async () => 'a tone');
      expect(said[0]).toMatchObject({ who: 'app', text: 'a tone', recognised: true });
      expect(readWav(said[0]!.file)).toMatchObject({ rate: 48000 });
    }
    fs.rmSync(dir, { recursive: true });
    await ctx.close();
  }, 30_000);

  test('the owner’s line goes into the microphone the page opened, and is told as the owner’s', async () => {
    const ctx = await opened();
    const n = sound.line('Hello?', Buffer.from(beep, 'base64'));
    const speak = () => page.evaluate(([w, i]) => window.__sound.speak(w, i), [beep, n] as const);
    expect(await speak().catch((e: Error) => e.message)).toContain('has not opened the microphone');
    // how loud the page hears its microphone, at its loudest
    const loudest = inPage<number>(`async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ear = ctx.createAnalyser();
      ctx.createMediaStreamSource(stream).connect(ear);
      const x = new Float32Array(ear.fftSize);
      let max = 0;
      window.listening = true;
      for (const end = Date.now() + 1500; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) { ear.getFloatTimeDomainData(x); max = Math.max(max, ...x); }
      return max;
    }`);
    await page.waitForFunction('window.listening');
    const began = Date.now() / 1000;
    await speak();
    expect(await loudest).toBeGreaterThan(0.1);
    expect(heard(began - 1)).toEqual([['owner', 'Hello?']]);
    await ctx.close();
  }, 30_000);
});

/** How strong a tone of `hz` is in a stretch of a sound, as an amplitude (Goertzel). */
function strength({ rate, samples }: Pcm, hz: number, from: number, to: number) {
  const part = samples.subarray(Math.round(from * rate), Math.round(to * rate));
  let [re, im] = [0, 0];
  part.forEach((x, i) => {
    re += x * Math.cos((2 * Math.PI * hz * i) / rate);
    im += x * Math.sin((2 * Math.PI * hz * i) / rate);
  });
  return (2 * Math.hypot(re, im)) / part.length / 32768;
}

// A demo rendered as any other, under Node, in a voice whose every sentence is a second of 440 Hz and
// a pause, against a page that beeps.
describe.skipIf(!Bun.which('ffmpeg') || !Bun.which('uv'))('a render in which the app speaks', () => {
  let dir: string;
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-sound-'));
    fs.mkdirSync(path.join(dir, 'home'));
    fs.writeFileSync(
      path.join(dir, 'voice.py'),
      `import math, os, struct, sys, wave
sentences = sys.stdin.read().count(".")
one = [int(8000 * math.sin(2 * math.pi * 440 * i / 24000)) for i in range(24000)] + [0] * 9600
w = wave.open(os.environ["DEMO_WAV"], "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000)
w.writeframes(struct.pack("<%dh" % (len(one) * sentences), *(one * sentences))); w.close()
`,
    );
    fs.writeFileSync(path.join(dir, 'home', 'demo.json'), JSON.stringify({ language: 'en', voice: 'command', command: `uv run --quiet --no-project python "${path.join(dir, 'voice.py')}"` }));
    const beeps = { '/900.wav': tones([[1, 900]]), '/1500.wav': tones([[1, 1500]]) };
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const beep = beeps[new URL(req.url).pathname as keyof typeof beeps];
        return beep ? new Response(Buffer.from(wav64(beep), 'base64')) : new Response(PAGE, { headers: { 'content-type': 'text/html' } });
      },
    });
  });
  afterAll(() => {
    server?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Renders the demo in `at` (a directory of its own per take that runs beside another) with one scene of `run`: its output and exit code. */
  async function render(at: string, run: string, ...args: string[]) {
    const demo = path.join(dir, at, 'demo.ts');
    fs.mkdirSync(path.dirname(demo), { recursive: true });
    fs.writeFileSync(
      demo,
      `import { runDemo } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'director.ts')).href)};
const beep = (d, hz) => d.page.evaluate(async (hz) => {
  const wav = btoa(String.fromCharCode(...new Uint8Array(await (await fetch('/' + hz + '.wav')).arrayBuffer())));
  window.__sound.says(wav, 'Beep at ' + hz + '.');
  await clip(wav);
}, hz);
await runDemo({
  title: 'Beeps', baseUrl: ${JSON.stringify(server.url.href)}, viewport: { width: 320, height: 200 }, sound: { app: 'Page', captions: ${JSON.stringify(captions)} },
  open: async (d) => { await d.goto('/'); await d.page.click('#go'); await beep(d, 900); },
  scenes: [{ title: 'It beeps', say: 'It beeps. It has beeped.', run: async (d) => { ${run} } }],
  report: { summary: 'Beeps.', meta: {} },
}, import.meta.dirname);
`,
    );
    const p = Bun.spawn(['node', demo, ...args], { cwd: dir, env: { ...process.env, OBEYA_HOME: path.join(dir, 'home'), OBEYA_URL: '', OBEYA_DEMO_LANGUAGE: '', DEMO_VOICE: undefined }, stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    // Node writes an error nothing caught with \r\n on Windows
    return { out: (out + err).replaceAll('\r\n', '\n'), code };
  }
  let captions: Record<string, string> = {};
  const video = () => {
    const wav = path.join(dir, 'track.wav');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', path.join(dir, 'a', 'demo.mp4'), '-ac', '1', wav]);
    return readWav(wav);
  };
  const cues = () => cuesOf(fs.readFileSync(path.join(dir, 'a', 'captions.vtt'), 'utf8'));

  test('puts what this take played on its track while the narration waits, and nothing of an earlier render; one where they overlap fails', async () => {
    // the app answers while the first sentence is over and the second would be due
    const answering = render('a', `await d.untilSpoken(0.4); await d.interlude(async () => { await d.wait(700); await beep(d, 900); });`);
    // beside it, a take where the app speaks in the middle of a sentence, over what a render before left
    const left = path.join(dir, 'b', '.work', 'assembled.json');
    fs.mkdirSync(path.dirname(left), { recursive: true });
    fs.writeFileSync(left, '{}');
    const clashing = render('b', `await d.untilSpoken(0.2); await beep(d, 900); await d.untilSpoken(1);`);
    const [first, clash] = await Promise.all([answering, clashing]);
    expect(clash.code).not.toBe(0);
    expect(clash.out).toContain('the narration and the app speak at the same time');
    expect(clash.out).toMatch(/scene 1 "It beeps"\n {2}0:0\d\.\d–0:0\d\.\d narration "It beeps\."\n {2}0:0\d\.\d–0:0\d\.\d Page "Beep at 900\."/);
    expect([left, path.join(dir, 'b', 'demo.mp4')].filter((f) => fs.existsSync(f))).toEqual([]);
    expect(first.code, first.out).toBe(0);
    expect(cues().map((c) => c.text)).toEqual(['It beeps.', 'Page: Beep at 900.', 'It has beeped.']);
    for (const [i, hz] of [440, 900, 440].entries()) {
      const { start, end } = cues()[i]!;
      for (const other of [440, 900]) {
        const heard = strength(video(), other, start + 0.15, Math.min(end, start + 0.95) - 0.1);
        other === hz ? expect(heard).toBeGreaterThan(0.05) : expect(heard).toBeLessThan(0.01);
      }
    }
    const waited = cues()[2]!.start - cues()[0]!.start;
    expect(waited).toBeGreaterThan(2.6);

    // another take: the app speaks sooner and otherwise
    const second = await render('a', `await d.interlude(() => beep(d, 1500));`);
    expect(second.code, second.out).toBe(0);
    expect(cues().map((c) => c.text)).toContain('Page: Beep at 1500.');
    expect(cues().map((c) => c.text)).not.toContain('Page: Beep at 900.');
    const track = video();
    const all = (hz: number) => Math.max(...Array.from({ length: Math.floor(track.samples.length / track.rate / 0.2) }, (_, i) => strength(track, hz, i * 0.2, (i + 1) * 0.2)));
    expect(all(1500)).toBeGreaterThan(0.05);
    expect(all(900)).toBeLessThan(0.01);

    // the captions alone, from that take
    captions = { 'Beep at 1500.': 'A high beep.' };
    const again = await render('a', '', '--captions');
    expect(again.code, again.out).toBe(0);
    expect(cues().map((c) => c.text)).toContain('Page: A high beep.');
  }, 120_000);
});
