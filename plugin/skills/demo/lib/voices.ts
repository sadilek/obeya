// The voice providers: what each needs installed, how Obeya installs it, and the spec `tts.py`
// synthesises with. Every voice is text in, WAV out. A local one runs as a command (Kokoro's
// helper `kokoro.py`, Piper, the Qwen3-TTS helper `qwen3.py`, macOS `say`, the owner's own
// command), once per clip, or once per
// render for one that can stay loaded (Qwen3-TTS), which a running Obeya holds loaded across
// renders instead (`src/server/narration.ts`); a hosted one is an HTTP request `tts.py`
// makes from a template (Gemini, OpenAI, ElevenLabs, Azure, or the owner's own endpoint).
//
// Kokoro, Piper and Qwen3-TTS are installed on request into `voices/` in Obeya's home, each in a
// Python environment of its own made by uv; Piper's voice files go beside it, Kokoro's and Qwen3's
// models into the Hugging Face cache, where a model downloaded before is found again. Kokoro speaks
// English only: with it, narration in another language is Piper's. Run on its own,
// `node voices.ts status` says whether the voice of the settings is installed and
// `node voices.ts install` installs it, for a session without Obeya.
//
// Plain Node with type stripping, like the director.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import PINNED from '../../../lib/pinned_models.json' with { type: 'json' };
import { isMain } from '../../../lib/process.ts';
import { lib } from './here.ts';
import { type DemoSettings, demoSettingsHere, expandHome, type NarrationLanguage, obeyaHome, referenceOf, SERVICES } from './settings.ts';

/** Piper's voices: one per language unless the settings name another. */
export const PIPER_VOICES: Record<NarrationLanguage, string> = { de: 'de_DE-thorsten-high', en: 'en_US-ryan-high' };
const PIPER_BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/main';
/** Piper runs sentences together: this much silence after each one, in seconds. */
export const PIPER_SENTENCE_SILENCE = 0.4;
/**
 * Kokoro-82M on ONNX Runtime, the full-precision export (the int8 one sounded further from the
 * original model), with the English voices (`a…` American, `b…` British).
 */
export const KOKORO_MODEL = { repo: 'onnx-community/Kokoro-82M-v1.0-ONNX', file: 'onnx/model.onnx', voices: ['voices/a*.bin', 'voices/b*.bin'] };
export const KOKORO_VOICE = 'af_heart';
/** The languages Kokoro narrates; in the others its settings speak with Piper. */
const KOKORO_LANGUAGES: readonly NarrationLanguage[] = ['en'];
/**
 * Kokoro's environment: ONNX Runtime, and misaki, its English frontend, with spaCy's small English
 * model (which misaki would otherwise fetch on its first run) and espeak-ng for words misaki's
 * dictionary lacks. No PyTorch.
 */
const KOKORO_PACKAGES = [
  'onnxruntime',
  'misaki==0.9.4',
  'num2words',
  'spacy',
  'phonemizer-fork',
  'espeakng-loader',
  'huggingface_hub',
  'https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl',
];
/**
 * Kokoro in German, for the conversation mode (`converseServe`): a fine-tune on espeak-ng's phonemes
 * of a single speaker, exported to ONNX with its voice in a NumPy archive and without Kokoro's
 * tokenizer, whose phoneme signs it keeps (Kokoro's own is read instead). Both are pinned, and there
 * is a copy of them for when Hugging Face has them no more (`plugin/lib/pinned_models.py`).
 */
const KOKORO_GERMAN = { model: 'martin', tokenizer: 'kokoroTokenizer', file: 'kokoro-martin.onnx', voices: 'voices-martin.npz', voice: 'martin' } as const;
/** Qwen3-TTS: a stock speaker from the CustomVoice model, or a clone of a clip with the Base model. */
export const QWEN3_SPEAKER = 'ryan';
/**
 * Qwen3-TTS hears each sentence back with Parakeet v3 (`qwen3.py`): onnx-asr
 * on the CPU, its model in the Hugging Face cache, fetched there on the voice's first start.
 */
const QWEN3_EAR = 'onnx-asr[cpu,hub]';
/** Apple Silicon runs Qwen3-TTS on MLX; elsewhere it is PyTorch, in practice only with a GPU. */
export const onMlx = () => process.platform === 'darwin' && process.arch === 'arm64';
const qwen3Model = (clone: boolean) =>
  onMlx()
    ? `mlx-community/Qwen3-TTS-12Hz-1.7B-${clone ? 'Base' : 'CustomVoice'}-bf16`
    : `Qwen/Qwen3-TTS-12Hz-1.7B-${clone ? 'Base' : 'CustomVoice'}`;
/** `say`'s voice per language when the settings name none. */
export const SAY_VOICES: Record<NarrationLanguage, string> = { de: 'Anna', en: 'Samantha' };

/** A Qwen3 voice: a clone of a reference clip (its transcript beside it), or a stock speaker. */
export interface HeldVoice {
  reference?: string;
  speaker?: string;
}

/** What `tts.py` gets: a command to run per clip, or a service to call. */
export type VoiceSpec =
  | {
      kind: 'command';
      /** Run directly, `{out}` replaced by the WAV to write; or `shell`, through the shell, with `$DEMO_WAV`. */
      argv?: string[];
      shell?: string;
      /** For the clip cache: changes when the voice does. */
      tag: string;
      /** Loads a large model: one such synthesis at a time on the machine. */
      heavy: boolean;
      /**
       * Reads every word by the rules of the narration language (Piper through espeak-ng, `say`):
       * `tts.py` gives it English terms respelt, from the language's lexicon and the script's marks.
       */
      respell?: boolean;
      /**
       * The voice's own lexicons (`lexicon.<name>.<language>.json`) for words it cannot read as
       * written: `tts.py` gives it those respelt. Marks stay for the voices that respell.
       */
      lexicon?: string;
      /**
       * The voice can stay loaded: this command starts once per render and answers clip by clip
       * over its stdin and stdout (the protocol is in `qwen3.py`), each clip with its language and
       * `host`'s reference clip. Without it, `argv` or `shell` runs once per clip.
       */
      serve?: string[];
      /**
       * Obeya can hold this voice loaded across renders: `tts.py` asks Obeya for each clip when
       * `OBEYA_URL` is set, and serves it itself otherwise (or when Obeya does not answer).
       */
      host?: HeldVoice;
    }
  | {
      kind: 'http';
      service: (typeof SERVICES)[number] | 'http';
      url?: string;
      voiceName?: string;
      /** The environment variable `tts.py` reads the key from before `keyFile` (`KEY_ENV`). */
      keyEnv: string;
      keyFile?: string;
    };

/** Something a voice needs on this machine before it can speak. */
export interface Component {
  /** Shown to the owner: what is downloaded. */
  label: string;
  /** About this many megabytes, downloaded and on disk. */
  mb: number;
  installed: () => boolean;
  install: (log: (line: string) => void) => Promise<void>;
}

export const voicesHome = (home = obeyaHome()) => path.join(home, 'voices');
const envPython = (dir: string) =>
  path.join(dir, 'env', process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
/** Where a local voice (`kokoro`, `piper`, `qwen3`) is installed, and the Python of its environment. */
const voiceDir = (voice: string, home: string) => path.join(voicesHome(home), voice);
const voicePython = (voice: string, home: string) => envPython(voiceDir(voice, home));
const INSTALLED = '.obeya-installed';

function piperVoice(s: DemoSettings) {
  const name = s.voiceName || PIPER_VOICES[s.language];
  const [locale = '', ...rest] = name.split('-');
  const quality = rest.pop() ?? '';
  return { name, url: `${PIPER_BASE}/${locale.split('_')[0]}/${locale}/${rest.join('-')}/${quality}/${name}.onnx` };
}

/** Piper's Python and the voice file of these settings, as installed under Obeya's home. */
export function piperFiles(s: DemoSettings, home = obeyaHome()) {
  return { python: voicePython('piper', home), onnx: path.join(voiceDir('piper', home), `${piperVoice(s).name}.onnx`) };
}

/** The Hugging Face cache, where Qwen3's models go (and where an earlier download already is). */
function hfHub() {
  if (process.env.HF_HUB_CACHE) return process.env.HF_HUB_CACHE;
  return path.join(process.env.HF_HOME || path.join(os.homedir(), '.cache', 'huggingface'), 'hub');
}

/** The snapshots of a model in the Hugging Face cache (or the one of `revision`), as directories; none for a model never downloaded. */
function snapshots(repo: string, revision?: string) {
  const dir = path.join(hfHub(), `models--${repo.replace('/', '--')}`, 'snapshots');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((snap) => !revision || snap === revision).map((snap) => path.join(dir, snap)) : [];
}

/** Whether these files of a model are in one snapshot in the Hugging Face cache; a `*` in a file's name stands for any text, and at least one file must match it. */
export function hfFilesPresent(repo: string, files: string[], revision?: string) {
  const matches = (pattern: string) => (name: string) => {
    const [head = '', ...rest] = pattern.split('*');
    return rest.length ? name.startsWith(head) && name.endsWith(rest.at(-1) ?? '') : name === pattern;
  };
  return snapshots(repo, revision).some((snap) =>
    files.every((f) => {
      const dir = path.join(snap, path.dirname(f));
      return fs.existsSync(dir) && fs.readdirSync(dir).some(matches(path.basename(f)));
    }),
  );
}

/** Whether a model Obeya fixes to a revision is in the Hugging Face cache, whole. */
export function pinnedPresent(name: keyof typeof PINNED.models) {
  const { repo, revision, files } = PINNED.models[name];
  return hfFilesPresent(repo, files.map((f) => f.path), revision);
}

/** Whether a model is in the Hugging Face cache: its config and its weights (safetensors, or CTranslate2's `model.bin`). */
export function hfModelPresent(repo: string) {
  return snapshots(repo).some((snap) => {
    const files = fs.readdirSync(snap);
    return files.includes('config.json') && files.some((f) => f.endsWith('.safetensors') || f.endsWith('.onnx') || f === 'model.bin');
  });
}

/** Runs a program to its end, its output line by line into `log`; rejects with the last lines. */
function exec(cmd: string, args: string[], log: (line: string) => void, env?: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...(env ? { env: { ...process.env, ...env } } : {}) });
    const tail: string[] = [];
    const take = (b: Buffer) => {
      for (const line of b.toString().split(/\r?\n|\r/)) {
        if (!line.trim()) continue;
        log(line);
        tail.push(line);
        if (tail.length > 20) tail.shift();
      }
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (e) => reject(new Error(`${cmd}: ${e.message}`)));
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args[0]} failed (${code}):\n${tail.join('\n')}`))));
  });
}

/**
 * A Python environment of its own, made by uv, with `packages` in it. One installed with fewer
 * packages than these is not installed: installing it again adds the ones it lacks.
 */
function pythonEnv(dir: string, packages: string[], label: string, mb: number): Component {
  const marker = path.join(dir, 'env', INSTALLED);
  return {
    label,
    mb,
    installed: () => fs.existsSync(marker) && packages.every((p) => fs.readFileSync(marker, 'utf8').split(/\s+/).includes(p)),
    install: async (log) => {
      fs.mkdirSync(dir, { recursive: true });
      await exec('uv', ['venv', '--quiet', '--allow-existing', '--python', '3.12', path.join(dir, 'env')], log);
      await exec('uv', ['pip', 'install', '--python', envPython(dir), ...packages], log);
      fs.writeFileSync(path.join(dir, 'env', INSTALLED), `${packages.join(' ')}\n`);
    },
  };
}

/** Downloads a model into the Hugging Face cache with a voice's Python: all of it, or the files matching `files`. */
const hfDownload =
  (python: string, repo: string, files?: string[]): Component['install'] =>
  (log) =>
    exec(python, ['-c', `from huggingface_hub import snapshot_download; snapshot_download(${JSON.stringify(repo)}${files ? `, allow_patterns=${JSON.stringify(files)}` : ''})`], log);

async function download(url: string, file: string, log: (line: string) => void) {
  log(`downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status}): ${url}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.part`, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(`${file}.part`, file);
}

/** The names of what a voice needs, in the narration language: the settings show them as missing. */
const PART_WORDS: Record<NarrationLanguage, { piperVoice: (name: string) => string; model: (repo: string) => string }> = {
  de: { piperVoice: (name) => `Piper-Stimme ${name}`, model: (repo) => `Modell ${repo}` },
  en: { piperVoice: (name) => `Piper voice ${name}`, model: (repo) => `Model ${repo}` },
};

/**
 * The settings a clip in their narration language is spoken with: Kokoro's in a language it does
 * not speak are Piper's, with Piper's voice for the language.
 */
export function speaking(s: DemoSettings): DemoSettings {
  if (s.voice !== 'kokoro' || KOKORO_LANGUAGES.includes(s.language)) return s;
  const { voiceName: _, ...rest } = s;
  return { ...rest, voice: 'piper' };
}

const kokoroEnv = (home: string) => pythonEnv(voiceDir('kokoro', home), KOKORO_PACKAGES, 'Kokoro', 450);

/** What the voice of the conversation mode needs installed for `language`: Kokoro, in either. */
export function converseVoice(language: NarrationLanguage, home = obeyaHome()): Component[] {
  if (language === 'en') return components({ language, voice: 'kokoro' }, home);
  const parts = [KOKORO_GERMAN.model, KOKORO_GERMAN.tokenizer];
  return [
    kokoroEnv(home),
    {
      label: PART_WORDS[language].model(PINNED.models[KOKORO_GERMAN.model].repo),
      mb: 330,
      installed: () => parts.every(pinnedPresent),
      install: (log) => exec(voicePython('kokoro', home), [lib('..', '..', '..', 'lib', 'pinned_models.py'), ...parts], log),
    },
  ];
}

/** The command that keeps the conversation mode's voice loaded and speaks line by line (`kokoro.py --serve`). */
export function converseServe(language: NarrationLanguage, home = obeyaHome(), threads?: number): string[] {
  const head = [voicePython('kokoro', home), '-W', 'ignore', lib('kokoro.py')];
  const tail = ['--language', language, '--serve', ...(threads ? ['--threads', String(threads)] : [])];
  if (language === 'en') return [...head, '--model', KOKORO_MODEL.repo, '--file', KOKORO_MODEL.file, '--voice', KOKORO_VOICE, ...tail];
  const { file, voices, voice } = KOKORO_GERMAN;
  const [model, tokenizer] = [PINNED.models[KOKORO_GERMAN.model], PINNED.models[KOKORO_GERMAN.tokenizer]];
  return [...head, '--model', model.repo, '--revision', model.revision, '--file', file, '--voices', voices, '--voice', voice, '--tokenizer', tokenizer.repo, '--tokenizer-revision', tokenizer.revision, ...tail];
}

/** What the voice of these settings needs installed; empty for a voice that needs nothing from Obeya. */
export function components(given: DemoSettings, home = obeyaHome()): Component[] {
  const s = speaking(given);
  if (s.voice === 'kokoro') {
    const files = ['tokenizer.json', KOKORO_MODEL.file, ...KOKORO_MODEL.voices];
    return [
      kokoroEnv(home),
      {
        label: PART_WORDS[s.language].model(KOKORO_MODEL.repo),
        mb: 340,
        installed: () => hfFilesPresent(KOKORO_MODEL.repo, files),
        install: hfDownload(voicePython('kokoro', home), KOKORO_MODEL.repo, files),
      },
    ];
  }
  if (s.voice === 'piper') {
    const voice = piperVoice(s);
    const { onnx } = piperFiles(s, home);
    return [
      pythonEnv(voiceDir('piper', home), ['piper-tts'], 'Piper', 150),
      {
        label: PART_WORDS[s.language].piperVoice(voice.name),
        mb: 115,
        installed: () => fs.existsSync(onnx) && fs.existsSync(`${onnx}.json`),
        install: async (log) => {
          await download(`${voice.url}.json`, `${onnx}.json`, log);
          await download(voice.url, onnx, log);
        },
      },
    ];
  }
  if (s.voice === 'qwen3') {
    const dir = voiceDir('qwen3', home);
    const repo = qwen3Model(!!referenceOf(s));
    return [
      onMlx() ? pythonEnv(dir, ['mlx-audio', QWEN3_EAR], 'Qwen3-TTS (MLX)', 520) : pythonEnv(dir, ['qwen-tts', QWEN3_EAR], 'Qwen3-TTS (PyTorch)', 4070),
      {
        label: PART_WORDS[s.language].model(repo),
        mb: 4300,
        installed: () => hfModelPresent(repo),
        install: hfDownload(voicePython('qwen3', home), repo),
      },
    ];
  }
  return [];
}

/** Whether the voice can speak without installing anything more, and how much is missing. */
export function installState(s: DemoSettings, home = obeyaHome()) {
  const missing = components(s, home).filter((c) => !c.installed());
  return { installed: !missing.length, missing: missing.map((c) => c.label), mb: missing.reduce((n, c) => n + c.mb, 0) };
}

/** Installs what the voice is missing, one part after the other. */
export async function installVoice(s: DemoSettings, log: (line: string) => void = () => {}, home = obeyaHome()) {
  for (const c of components(s, home)) {
    if (c.installed()) continue;
    log(`installing ${c.label} (about ${c.mb} MB)`);
    await c.install(log);
  }
}

/**
 * The command a Qwen3 voice is served with, by a render (`tts.py`) or by Obeya across renders
 * (`src/server/narration.ts`): one for every language, so it names neither language nor reference
 * clip; each clip brings its own. A clone and a stock speaker need different models, so those two
 * stay apart.
 */
export const qwen3Serve = (voice: HeldVoice, home = obeyaHome()) => [
  voicePython('qwen3', home),
  lib('qwen3.py'),
  '--model',
  qwen3Model(!!voice.reference),
  ...(voice.reference ? [] : ['--speaker', voice.speaker || QWEN3_SPEAKER]),
  '--serve',
];

/** The spec `tts.py` synthesises the voice of these settings with. */
export function voiceSpec(given: DemoSettings, home = obeyaHome()): VoiceSpec {
  const s = speaking(given);
  const keyFile = s.keyFile ? expandHome(s.keyFile) : undefined;
  switch (s.voice) {
    case 'kokoro': {
      const voice = s.voiceName || KOKORO_VOICE;
      const british = voice.startsWith('b') ? ['--british'] : [];
      const argv = [voicePython('kokoro', home), lib('kokoro.py'), '--model', KOKORO_MODEL.repo, '--file', KOKORO_MODEL.file, '--voice', voice, ...british, '--out', '{out}'];
      return { kind: 'command', argv, tag: `kokoro|${KOKORO_MODEL.file}|${voice}`, heavy: false };
    }
    case 'piper': {
      const { python, onnx } = piperFiles(s, home);
      const silence = String(PIPER_SENTENCE_SILENCE);
      return {
        kind: 'command',
        argv: [python, '-m', 'piper', '-m', onnx, '--sentence-silence', silence, '-f', '{out}'],
        tag: `piper|${piperVoice(s).name}|${silence}`,
        heavy: false,
        respell: true,
      };
    }
    case 'qwen3': {
      const clip = referenceOf(s);
      const reference = clip && expandHome(clip);
      const voice = reference ? { reference } : { speaker: s.voiceName || QWEN3_SPEAKER };
      return {
        kind: 'command',
        serve: qwen3Serve(voice, home),
        host: voice,
        tag: `qwen3|${qwen3Model(!!reference)}|${reference ?? s.voiceName ?? QWEN3_SPEAKER}`,
        heavy: true,
        lexicon: 'qwen3',
      };
    }
    case 'say': {
      const voice = s.voiceName || SAY_VOICES[s.language];
      return { kind: 'command', argv: ['say', '-v', voice, '-o', '{out}', '--file-format=WAVE', '--data-format=LEI16@24000', '-f', '-'], tag: `say|${voice}`, heavy: false, respell: true };
    }
    case 'command':
      // The owner's command may load a large model (a clone does), so it takes the machine's turn.
      return { kind: 'command', shell: s.command ?? '', tag: `command|${s.command ?? ''}`, heavy: true };
    case 'http':
      return { kind: 'http', service: 'http', url: s.url, keyEnv: KEY_ENV.http, keyFile };
    case 'none':
      throw new Error('a demo without a voice has nothing to synthesise');
    default:
      return { kind: 'http', service: s.voice, url: s.url, voiceName: s.voiceName, keyEnv: KEY_ENV[s.voice], keyFile };
  }
}

/** The environment variable a service reads its key from before the key file. */
export const KEY_ENV: Record<(typeof SERVICES)[number] | 'http', string> = {
  gemini: 'GEMINI_API_KEY',
  openai: 'OPENAI_API_KEY',
  elevenlabs: 'ELEVENLABS_API_KEY',
  azure: 'AZURE_SPEECH_KEY',
  http: 'DEMO_TTS_API_KEY',
};

/** A sentence to hear a voice by in the settings, in the narration language. */
export const SAMPLE_TEXT: Record<NarrationLanguage, string> = {
  de: 'So klingt diese Stimme in einer Demo: Die Karte zeigt jetzt den Link, und ein Klick öffnet die Seite.',
  en: 'This is how the voice sounds in a demo: the card now shows the link, and one click opens the page.',
};

/**
 * Synthesises one sample with `tts.py`, without listening back, into `out`. For the settings
 * sheet, so the owner hears a voice before choosing it; with `obeyaUrl`, Obeya holds a voice that
 * can stay loaded, so the next sample (and the next render) skips loading it. A heavy voice waits
 * for `lock`, the machine's TTS_LOCK unless a test gives its own.
 */
export function sample(s: DemoSettings, out: string, home = obeyaHome(), obeyaUrl?: string, lockFile = TTS_LOCK): Promise<void> {
  return speak(s, SAMPLE_TEXT[s.language], out, home, obeyaUrl, lockFile);
}

/** One clip of `text` in the voice of `s`, as `sample` makes it (a walkthrough's narration). */
export function speak(s: DemoSettings, text: string, out: string, home = obeyaHome(), obeyaUrl?: string, lockFile = TTS_LOCK): Promise<void> {
  const spec = voiceSpec(s, home);
  const specFile = `${out}.spec.json`;
  fs.writeFileSync(specFile, JSON.stringify(spec));
  const args = [...ttsArgs(spec, lockFile), '--sample', specFile, s.language, text, out];
  return exec('uv', args, () => {}, obeyaUrl ? { OBEYA_URL: obeyaUrl } : undefined).finally(() => fs.rmSync(specFile, { force: true }));
}

/**
 * `uv`'s arguments that run `tts.py` for `spec`, before its own. A voice that loads a large model
 * takes the machine's turn (`lockFile`); a hosted or light one does not, so rate-limit waits never
 * hold up a clone.
 */
export function ttsArgs(spec: VoiceSpec, lockFile = TTS_LOCK) {
  const lock = spec.kind === 'command' && spec.heavy ? ['--lock', lockFile] : [];
  return ['run', '--quiet', '--no-project', 'python', lib('tts.py'), ...lock];
}

/**
 * One large model loaded by a render at a time on the machine: each loaded a voice model, and
 * parallel demos from several agents swapped the machine to a halt. `tts.py --lock` holds it
 * (flock, on Windows a byte-range lock) from the moment it loads a model itself; a voice Obeya
 * holds takes no lock, so parallel renders synthesise turn by turn through Obeya. The system drops
 * the lock when its holder dies, so no stale lock survives a crash.
 */
export const TTS_LOCK = path.join(os.homedir(), '.cache', 'demo-skill', 'tts.lock');

if (isMain(import.meta.filename)) {
  const s = demoSettingsHere();
  const state = installState(s);
  if (process.argv[2] === 'install') {
    await installVoice(s, (line) => console.log(line));
    console.log(`${s.voice}: installed`);
  } else {
    console.log(state.installed ? `${s.voice}: ready` : `${s.voice}: missing ${state.missing.join(', ')} (about ${state.mb} MB); run \`node voices.ts install\``);
  }
}
