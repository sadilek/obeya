// The owner's lines in the app: which voice speaks them, and where a clip is cut, against made-up
// clips (silence, a noise, words) and recognition times that run ahead of the sound, as Parakeet's
// did for Kokoro's clips.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { converseServe } from './voices.ts';
import { cut, demoVoices, heardText, LEAD, ownerVoice, readWav, TAIL, trimmed, writeWav } from './owner-voice.ts';
import type { Pcm } from './wav.ts';

const RATE = 24000;
/** A clip of `seconds`, loud (a tone) in the stretches given, silent elsewhere. */
function clip(seconds: number, loud: [number, number][]): Pcm {
  const samples = new Int16Array(Math.round(seconds * RATE));
  for (const [a, z] of loud) for (let i = Math.round(a * RATE); i < Math.round(z * RATE); i++) samples[i] = Math.round(8000 * Math.sin(i / 5));
  return { rate: RATE, samples };
}

describe('the voice of the owner in the app', () => {
  test('is am_michael, unless a voice of the demo is that already', () => {
    expect(ownerVoice(['af_heart'])).toBe('am_michael');
    expect(ownerVoice(['am_michael', undefined])).toBe('am_fenrir');
    expect(ownerVoice(['am_michael', 'am_fenrir'])).toBe('am_puck');
  });

  test("avoids Obeya's voice in the conversation mode and a Kokoro narration's", () => {
    const home = mkdtempSync(join(tmpdir(), 'owner-voice-'));
    try {
      const serve = converseServe('en', home);
      const converse = serve[serve.indexOf('--voice') + 1];
      expect(demoVoices({ language: 'en', voice: 'qwen3' }, home)).toEqual([converse!]);
      expect(demoVoices({ language: 'en', voice: 'kokoro', voiceName: 'am_michael' }, home)).toEqual([converse!, 'am_michael']);
      expect(ownerVoice(demoVoices({ language: 'en', voice: 'kokoro', voiceName: 'am_michael' }, home))).not.toBe('am_michael');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('a clip cut to what is spoken', () => {
  test('starts just before the first word and ends just after the last, where recognition heard them early', () => {
    const pcm = clip(2.4, [[0.4, 1.0], [1.1, 1.8]]);
    const timed: [string, number][] = [[' Is', 0.16], [' the', 0.4], [' plann', 1.36], ['ed', 1.76], ['?', 2.0]];
    const { from, to } = cut(pcm, timed);
    expect(from).toBeCloseTo(0.4 - LEAD, 2);
    expect(to).toBeCloseTo(1.8 + TAIL, 2);
  });

  test('leaves out a noise well before the first word', () => {
    const pcm = clip(4, [[0.2, 2.2], [2.9, 3.5]]);
    const { from, to } = cut(pcm, [[' Start', 2.7], [' now', 3.1], ['.', 3.5]]);
    expect(from).toBeCloseTo(2.9 - LEAD, 2);
    expect(to).toBeCloseTo(3.5 + TAIL, 2);
  });

  test('follows the sound alone where nothing heard the clip back', () => {
    const { from, to } = cut(clip(2, [[0.5, 1.5]]));
    expect(from).toBeCloseTo(0.5 - LEAD, 2);
    expect(to).toBeCloseTo(1.5 + TAIL, 2);
  });

  test('stays within the clip', () => {
    const { from, to } = cut(clip(1, [[0.02, 0.98]]), [[' Go', 0]]);
    expect(from).toBe(0);
    expect(to).toBe(1);
  });

  test('is written as a WAV of that stretch, faded at both ends', () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-voice-'));
    try {
      const pcm = clip(2, [[0, 2]]);
      writeWav(join(dir, 'x.wav'), trimmed(pcm, 0.5, 1.5));
      const back = readWav(join(dir, 'x.wav'));
      expect(back.rate).toBe(RATE);
      expect(back.samples.length).toBe(RATE);
      expect(back.samples[0]).toBe(0);
      expect(back.samples[RATE - 1]).toBe(0);
      expect(back.samples[RATE / 2]).toBe(pcm.samples[RATE]!);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('what was heard reads as a sentence', () => {
  expect(heardText([[' St', 0.16], ['art', 0.4], [' the', 0.56], [' c', 0.8], ['ard', 1.04], ['.', 1.2]])).toBe('Start the card.');
});
