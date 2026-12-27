import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import PINNED from '../../../lib/pinned_models.json';
import { converseServe, converseVoice, installState, KOKORO_MODEL, onMlx, qwen3Serve, voiceSpec } from './voices.ts';

let home: string;
let hub: string;
const hubBefore = process.env.HF_HUB_CACHE;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'obeya-voices-'));
  hub = join(home, 'hub');
  process.env.HF_HUB_CACHE = hub;
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  if (hubBefore === undefined) delete process.env.HF_HUB_CACHE;
  else process.env.HF_HUB_CACHE = hubBefore;
});

describe('voices', () => {
  test('Piper speaks with the voice of the language, from its own environment in the home, pausing after each sentence', () => {
    const spec = voiceSpec({ language: 'de', voice: 'piper' }, home);
    expect(spec).toMatchObject({ kind: 'command', tag: 'piper|de_DE-thorsten-high|0.4', heavy: false });
    expect(spec.kind === 'command' && spec.argv).toContain(join(home, 'voices', 'piper', 'de_DE-thorsten-high.onnx'));
    expect(spec.kind === 'command' && spec.argv?.join(' ')).toContain('--sentence-silence 0.4');
    expect(voiceSpec({ language: 'en', voice: 'piper' }, home)).toMatchObject({ tag: 'piper|en_US-ryan-high|0.4' });
    expect(voiceSpec({ language: 'en', voice: 'piper', voiceName: 'en_GB-alan-medium' }, home)).toMatchObject({ tag: 'piper|en_GB-alan-medium|0.4' });
  });

  test('Kokoro speaks English with its own environment, and leaves German to Piper', () => {
    const spec = voiceSpec({ language: 'en', voice: 'kokoro' }, home);
    expect(spec).toMatchObject({ kind: 'command', tag: `kokoro|${KOKORO_MODEL.file}|af_heart`, heavy: false });
    expect(spec).not.toHaveProperty('respell');
    expect(spec.kind === 'command' && spec.argv?.[0]).toStartWith(join(home, 'voices', 'kokoro', 'env'));
    expect(spec.kind === 'command' && spec.argv).not.toContain('--british');
    expect(voiceSpec({ language: 'en', voice: 'kokoro', voiceName: 'bf_emma' }, home)).toMatchObject({ argv: expect.arrayContaining(['bf_emma', '--british']) });
    // German narration is Piper's, with Piper's German voice whatever Kokoro voice is named
    expect(voiceSpec({ language: 'de', voice: 'kokoro', voiceName: 'af_bella' }, home)).toMatchObject({ tag: 'piper|de_DE-thorsten-high|0.4', respell: true });
  });

  test('Kokoro is installed once its environment and its model files are in the Hugging Face cache', () => {
    const s = { language: 'en', voice: 'kokoro' } as const;
    expect(installState(s, home)).toEqual({ installed: false, missing: ['Kokoro', `Model ${KOKORO_MODEL.repo}`], mb: 790 });
    const snap = join(hub, `models--${KOKORO_MODEL.repo.replace('/', '--')}`, 'snapshots', 'abc');
    mkdirSync(join(snap, 'onnx'), { recursive: true });
    mkdirSync(join(snap, 'voices'));
    for (const f of ['tokenizer.json', KOKORO_MODEL.file, 'voices/af_heart.bin']) writeFileSync(join(snap, f), '');
    // a British voice is missing yet
    expect(installState(s, home).missing).toContain(`Model ${KOKORO_MODEL.repo}`);
    writeFileSync(join(snap, 'voices', 'bf_emma.bin'), '');
    expect(installState(s, home).missing).toEqual(['Kokoro']);
    // in German, what is missing is Piper's
    expect(installState({ language: 'de', voice: 'kokoro' }, home).missing).toEqual(['Piper', 'Piper-Stimme de_DE-thorsten-high']);
  });

  test('Piper is installed once its environment and its voice are there', () => {
    const s = { language: 'de', voice: 'piper' } as const;
    expect(installState(s, home)).toEqual({ installed: false, missing: ['Piper', 'Piper-Stimme de_DE-thorsten-high'], mb: 265 });
    mkdirSync(join(home, 'voices', 'piper', 'env'), { recursive: true });
    writeFileSync(join(home, 'voices', 'piper', 'env', '.obeya-installed'), 'piper-tts\n');
    writeFileSync(join(home, 'voices', 'piper', 'de_DE-thorsten-high.onnx'), '');
    expect(installState(s, home).missing).toEqual(['Piper-Stimme de_DE-thorsten-high']);
    writeFileSync(join(home, 'voices', 'piper', 'de_DE-thorsten-high.onnx.json'), '{}');
    expect(installState(s, home)).toEqual({ installed: true, missing: [], mb: 0 });
    // another language needs its own voice, named in that language
    expect(installState({ language: 'en', voice: 'piper' }, home).missing).toEqual(['Piper voice en_US-ryan-high']);
  });

  test('Qwen3-TTS speaks with a stock speaker, or clones a clip; a model downloaded before counts as installed', () => {
    const stock = voiceSpec({ language: 'de', voice: 'qwen3' }, home);
    expect(stock).toMatchObject({ kind: 'command', heavy: true, host: { speaker: 'ryan' } });
    expect(stock.kind === 'command' && stock.serve).toEqual(expect.arrayContaining(['--speaker', 'ryan']));
    // the clip to clone goes with each request (`tts.py`), the model is the Base one
    const clone = voiceSpec({ language: 'de', voice: 'qwen3', references: { de: '/x/me.wav' } }, home);
    expect(clone).toMatchObject({ host: { reference: '/x/me.wav' } });
    expect(clone.kind === 'command' && clone.serve).toContain(onMlx() ? 'mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16' : 'Qwen/Qwen3-TTS-12Hz-1.7B-Base');
    // a clip of another language is not cloned: English text is spoken by a speaker
    const other = voiceSpec({ language: 'en', voice: 'qwen3', references: { de: '/x/me.wav' } }, home);
    expect(other).toMatchObject({ host: { speaker: 'ryan' } });
    const repo = onMlx() ? 'mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-bf16' : 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice';
    expect(stock.kind === 'command' && stock.serve).toContain(repo);
    expect(installState({ language: 'de', voice: 'qwen3' }, home).missing).toHaveLength(2);
    const snapshot = join(hub, `models--${repo.replace('/', '--')}`, 'snapshots', 'abc');
    mkdirSync(snapshot, { recursive: true });
    writeFileSync(join(snapshot, 'config.json'), '{}');
    expect(installState({ language: 'de', voice: 'qwen3' }, home).missing).toHaveLength(2);
    writeFileSync(join(snapshot, 'model.safetensors'), '');
    expect(installState({ language: 'de', voice: 'qwen3' }, home).missing).toEqual([onMlx() ? 'Qwen3-TTS (MLX)' : 'Qwen3-TTS (PyTorch)']);
    // an environment from before Qwen3 heard its sentences back lacks the speech recognition
    const tts = onMlx() ? 'mlx-audio' : 'qwen-tts';
    mkdirSync(join(home, 'voices', 'qwen3', 'env'), { recursive: true });
    writeFileSync(join(home, 'voices', 'qwen3', 'env', '.obeya-installed'), `${tts}\n`);
    expect(installState({ language: 'de', voice: 'qwen3' }, home).installed).toBe(false);
    writeFileSync(join(home, 'voices', 'qwen3', 'env', '.obeya-installed'), `${tts} onnx-asr[cpu,hub]\n`);
    expect(installState({ language: 'de', voice: 'qwen3' }, home)).toEqual({ installed: true, missing: [], mb: 0 });
  });

  test('Qwen3-TTS stays loaded for a render; Piper, say and the own command run once per clip', () => {
    for (const s of [{ language: 'de', voice: 'qwen3' }, { language: 'en', voice: 'qwen3', references: { en: '/x/me.wav' } }] as const) {
      const spec = voiceSpec(s, home);
      if (spec.kind !== 'command' || !spec.serve) throw new Error('Qwen3-TTS has no serve command');
      expect(spec).not.toHaveProperty('argv');
      expect(spec.serve[0]).toStartWith(join(home, 'voices', 'qwen3', 'env'));
      expect(spec.serve.at(-1)).toBe('--serve');
      // what Obeya runs to hold it across renders is the same command, for every language: the
      // language and the reference clip come with each clip
      expect(spec.host).toEqual('references' in s ? { reference: '/x/me.wav' } : { speaker: 'ryan' });
      expect(spec.serve).not.toContain('--language');
      expect(spec.serve).not.toContain('--reference');
      expect(qwen3Serve(spec.host!, home)).toEqual(spec.serve);
    }
    // a clone in each language is held by one process
    const clones = (['de', 'en'] as const).map((language) => voiceSpec({ language, voice: 'qwen3', references: { de: '/x/de.wav', en: '/x/en.wav' } }, home));
    const [de, en] = clones.map((spec) => (spec.kind === 'command' && spec.host ? qwen3Serve(spec.host, home) : []));
    expect(de).toEqual(en);
    for (const voice of ['piper', 'say', 'command'] as const) {
      expect(voiceSpec({ language: 'de', voice, command: 'speak' }, home)).not.toHaveProperty('serve');
    }
  });

  test('the own command runs through the shell and takes the machine like a clone; services need nothing installed', () => {
    expect(voiceSpec({ language: 'de', voice: 'command', command: 'speak --fast' }, home)).toEqual({
      kind: 'command',
      shell: 'speak --fast',
      tag: 'command|speak --fast',
      heavy: true,
    });
    expect(voiceSpec({ language: 'de', voice: 'say' }, home)).toMatchObject({ tag: 'say|Anna', heavy: false });
    expect(voiceSpec({ language: 'en', voice: 'elevenlabs', voiceName: 'abc', keyFile: '~/k' }, home)).toMatchObject({
      kind: 'http',
      service: 'elevenlabs',
      voiceName: 'abc',
      keyFile: expect.not.stringContaining('~'),
    });
    expect(voiceSpec({ language: 'en', voice: 'http', url: 'http://x' }, home)).toMatchObject({ kind: 'http', service: 'http', url: 'http://x' });
    for (const voice of ['say', 'command', 'http', 'gemini', 'openai', 'elevenlabs', 'azure'] as const) {
      expect(installState({ language: 'de', voice }, home).installed).toBe(true);
    }
  });

  test('the German voice of the conversation is there once its pinned files are, the tokenizer of the English one among them', () => {
    const model = () => converseVoice('de', home)[1]!.installed();
    const put = ({ repo, revision, files }: { repo: string; revision: string; files: { path: string }[] }) => {
      const snap = join(hub, `models--${repo.replace('/', '--')}`, 'snapshots', revision);
      mkdirSync(snap, { recursive: true });
      for (const f of files) writeFileSync(join(snap, f.path), '');
    };
    const { martin, kokoroTokenizer } = PINNED.models;
    put(martin);
    put({ ...kokoroTokenizer, revision: 'another' });
    expect(model()).toBe(false);
    put(kokoroTokenizer);
    expect(model()).toBe(true);
    // it is started with what was installed, and names only files that are
    const serve = converseServe('de', home);
    const after = (flag: string) => serve[serve.indexOf(flag) + 1]!;
    expect([after('--model'), after('--revision')]).toEqual([martin.repo, martin.revision]);
    expect([after('--tokenizer'), after('--tokenizer-revision')]).toEqual([kokoroTokenizer.repo, kokoroTokenizer.revision]);
    expect(martin.files.map((f) => f.path).sort()).toEqual([after('--file'), after('--voices')].sort());
    // the tokenizer alone is not the English voice
    expect(installState({ language: 'en', voice: 'kokoro' }, home).missing).toContain(`Model ${KOKORO_MODEL.repo}`);
  });

  test('converseServe passes --threads only when a thread cap is requested', () => {
    expect(converseServe('de', home)).not.toContain('--threads');
    expect(converseServe('de', home, 4)).toEqual(expect.arrayContaining(['--serve', '--threads', '4']));
    expect(converseServe('en', home, 4)).toEqual(expect.arrayContaining(['--serve', '--threads', '4']));
  });
});
