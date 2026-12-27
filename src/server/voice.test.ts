import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { resource } from './resources';
import { pcm16Mono16k } from './said';
import { lines, listenBackend, listenKit, LocalTranscriber, looping, Sidecar, silence, VoiceIn } from './voice';
import { CloudError, cloudInUse, readVoiceFile, VOICE_FILE, writeVoiceFile } from './voice-cloud';
import { CHECK_CLIP, VoiceSetup } from './voice-setup';
import { hearing, removeDir, silentWav } from './testing';

test('a loop is one word, phrase or syllable six times in a row, whatever the case and punctuation', () => {
  for (const loop of [
    'Fall '.repeat(40),
    'PLEASE PLEASE PLEASE PLEASE PLEASE PLEASE',
    `Pann ${'quarterback '.repeat(20)}`,
    `${'lächpt '.repeat(30)}lä`,
    `Ich finde, ${'ihr arbeitet dafür als ihr arbeitet, '.repeat(6)}`,
    'An aktuellen An aktuellen An aktuellen An aktuellen An aktuellen An aktuellen',
    `auf${'ging'.repeat(40)}`,
  ])
    expect(looping(loop)).toBe(true);
  for (const speech of [
    'Starte alle Karten, die noch in der Warteschlange sind.',
    'Nein, nein, nein, nicht diese Karte, die andere.',
    'Was ist der Stand? Was ist der Stand bei Export?',
    'Ja, ja, ja, ja, mach das.',
    'Die Zählerstände der Zähler 1111 und 2222 exportieren.',
    '',
  ])
    expect(looping(speech)).toBe(false);
});

test("Whisper's words for silence are told from a command", () => {
  for (const s of ['Vielen Dank.', ' vielen Dank ', 'Untertitelung des ZDF, 2020', 'Danke fürs Zuschauen!', 'Musik', '[Musik]', '*Musik*']) expect(silence(s)).toBe(true);
  for (const s of ['Vielen Dank, das war gut.', 'Danke, gib das frei.', 'Musik im Demo-Video leiser.']) expect(silence(s)).toBe(false);
});

test('every machine hears with Parakeet, unless Whisper is asked for', () => {
  expect(listenBackend({}, 'darwin', 'arm64')).toBe('parakeet');
  expect(listenBackend({}, 'win32', 'x64')).toBe('parakeet');
  expect(listenBackend({ OBEYA_WHISPER_BACKEND: 'faster' }, 'darwin', 'arm64')).toBe('faster');
  expect(listenBackend({ OBEYA_WHISPER_BACKEND: 'mlx' }, 'darwin', 'arm64')).toBe('mlx');
  expect(listenBackend({ OBEYA_WHISPER_BACKEND: 'whisper' }, 'darwin', 'arm64')).toBe('mlx');
  expect(listenBackend({ OBEYA_WHISPER_BACKEND: 'whisper' }, 'linux', 'x64')).toBe('faster');
  expect(listenBackend({ OBEYA_WHISPER_BACKEND: 'nope' }, 'linux', 'x64')).toBe('parakeet');
});

test('the voice check names what is missing, how to install it here, and what "Install" fetches', async () => {
  const home = mkdtempSync(join(tmpdir(), 'obeya-voice-setup-'));
  try {
    const setup = new VoiceSetup({ home, local: hearing(''), env: { PATH: join(home, 'none') } });
    const view = await setup.view();
    const by = Object.fromEntries(view.items.map((i) => [i.id, i]));
    // uv first: it brings the recognition
    expect(view.items.map((i) => i.id)).toEqual(['uv', 'recognition', 'ffmpeg']);
    expect(by.ffmpeg).toMatchObject({ state: 'missing' });
    expect(by.ffmpeg!.install?.commands.length || by.ffmpeg!.install?.url).toBeTruthy();
    expect(by.uv).toMatchObject({ state: 'missing' });
    expect(by.uv!.install?.url).toContain('astral');
    // without uv the package is not in its cache: fetched by "Install" or the first command, once uv is there
    expect(by.recognition).toMatchObject({ state: 'later', found: 'Parakeet Ultra', waits: 'uv' });
    await expect(setup.install()).rejects.toThrow('uv');
    expect(view.fetch.mb).toBe(by.recognition!.mb!);

    // a Python of one's own without the package is missing
    const own = new VoiceSetup({ home, local: { ...hearing(''), backend: 'mlx' }, env: { PATH: join(home, 'none'), OBEYA_WHISPER_PYTHON: join(home, 'python') } });
    const mac = Object.fromEntries((await own.view()).items.map((i) => [i.id, i]));
    expect(mac.recognition).toMatchObject({ state: 'missing', need: 'mlx-whisper' });
    expect(mac.uv).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('"Install" loads the recognition and times it on a short sentence, and says why when it fails', async () => {
  const home = mkdtempSync(join(tmpdir(), 'obeya-voice-setup-'));
  try {
    let loaded = 0;
    // uv is there; the package is not in its cache. Answered without a process: a program written
    // moments ago hung on macOS runners past every timeout, while macOS checked it before its first run.
    const run = async (cmd: string, args: string[]) => (cmd === 'uv' && args[0] === '--version' ? 'uv 0.9.2' : null);
    // it loads once the test has seen it running: a look at the machine (uv) may take longer than the loading
    const { promise: seen, resolve: go } = Promise.withResolvers<void>();
    const setup = new VoiceSetup({ home, local: { ...hearing('Starte die Karte', 30), fetch: () => seen.then(() => void loaded++) }, env: { PATH: home }, run });
    await setup.install();
    expect((await setup.view()).job).toMatchObject({ running: true });
    go();
    await setup.finished();
    expect(loaded).toBe(1);
    const view = await setup.view();
    expect(view.job).toEqual({ running: false, step: 'measure' });
    const speed = view.items.find((i) => i.id === 'recognition')!.speed;
    expect(speed).toMatchObject({ backend: 'parakeet', slow: false });
    expect(typeof speed === 'object' && speed.seconds).toBeGreaterThan(0.02);
    // kept for the next start, for this backend only
    expect(readVoiceFile(home).speed?.backend).toBe('parakeet');
    const whisper = new VoiceSetup({ home, local: { ...hearing(''), backend: 'faster' }, env: { PATH: home }, run });
    expect((await whisper.view()).items.find((i) => i.id === 'recognition')!.speed).toBeUndefined();

    const failing = new VoiceSetup({ home, local: { ...hearing(''), fetch: () => Promise.reject(new Error('transcription sidecar exited (1)')) }, env: { PATH: home }, run });
    await failing.install();
    await failing.finished().catch(() => {});
    expect((await failing.view()).job).toMatchObject({ running: false, error: 'transcription sidecar exited (1)' });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a recognition slower than the sentence lasts counts as too slow', async () => {
  const home = mkdtempSync(join(tmpdir(), 'obeya-voice-setup-'));
  try {
    const setup = new VoiceSetup({ home, local: hearing('Starte', 60), clip: join(home, 'clip.ogg'), env: { PATH: home } });
    // a sentence of 4.1 s heard in 60 ms is fast; as if it lasted 0.05 s, the same is slow
    CHECK_CLIP.seconds = 0.05;
    try {
      await setup.measure();
      await setup.finished();
    } finally {
      CHECK_CLIP.seconds = 4.1;
    }
    expect((await setup.view()).items.find((i) => i.id === 'recognition')!.speed).toMatchObject({ slow: true });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/** Puts the files of a model into a Hugging Face cache, empty. */
function cached(hub: string, repo: string, revision: string, files: string[]) {
  for (const file of files) {
    const path = join(hub, `models--${repo.replace('/', '--')}`, 'snapshots', revision, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
  }
}

test('a machine that hears with the model before is told so, and measured again once the new one hears', async () => {
  const home = mkdtempSync(join(tmpdir(), 'obeya-voice-former-'));
  const before = process.env.HF_HUB_CACHE;
  process.env.HF_HUB_CACHE = join(home, 'hub');
  try {
    const { model, revision, files, former, mb } = listenKit('parakeet');
    const run = async () => 'uv 0.9.2';
    let arrived = () => {};
    const local = { ...hearing('Starte die Karte', 30), current: false, onCurrent: (f: () => void) => void (arrived = f) };
    const setup = new VoiceSetup({ home, local, env: { PATH: home }, run });
    const recognition = async () => (await setup.view()).items.find((i) => i.id === 'recognition')!;
    // nothing there yet: the whole model comes with the first command
    expect(await recognition()).toMatchObject({ state: 'later', mb: mb.model });
    expect((await recognition()).former).toBeUndefined();
    // the model before is there and was measured, which holds as long as it hears
    cached(process.env.HF_HUB_CACHE, former!.repo, 'abc', former!.files);
    writeVoiceFile(home, { speed: { backend: 'parakeet', seconds: 9, slow: true } });
    expect(await recognition()).toMatchObject({ state: 'later', mb: mb.model, former: true, speed: { seconds: 9 } });
    // another revision of the new one is not the one meant
    cached(process.env.HF_HUB_CACHE, model, 'other', files!);
    expect((await recognition()).state).toBe('later');
    cached(process.env.HF_HUB_CACHE, model, revision!, files!);
    expect(await recognition()).toMatchObject({ state: 'ok' });
    expect((await recognition()).speed).toBeUndefined();
    local.current = true;
    arrived();
    await setup.finished();
    expect(readVoiceFile(home).speed).toMatchObject({ revision, slow: false });
    expect((await recognition()).speed).toMatchObject({ revision });
    // the next start hears with the same one: its time stands
    const { speed } = readVoiceFile(home);
    arrived();
    await setup.finished();
    expect(readVoiceFile(home).speed).toEqual(speed!);
  } finally {
    if (before === undefined) delete process.env.HF_HUB_CACHE;
    else process.env.HF_HUB_CACHE = before;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a cloud service is tested with the sentence, then hears every recording; a refusal says why', async () => {
  const home = mkdtempSync(join(tmpdir(), 'obeya-voice-cloud-'));
  try {
    writeFileSync(join(home, 'clip.ogg'), 'OggS');
    const sent: { url: string; auth: string | null; form: FormData }[] = [];
    let refuse = false;
    const fetcher = (async (url: string, init: RequestInit) => {
      sent.push({ url, auth: new Headers(init.headers).get('authorization'), form: init.body as FormData });
      return refuse ? Response.json({ error: { message: 'Invalid API Key' } }, { status: 401 }) : Response.json({ text: ' Starte die Karte Export für Vermieter. ' });
    }) as unknown as typeof fetch;
    const local = new LocalTranscriber('parakeet');
    const setup = new VoiceSetup({ home, local: hearing('lokal'), clip: join(home, 'clip.ogg'), env: { PATH: home }, fetcher });
    await expect(setup.useCloud({ preset: 'groq' })).rejects.toThrow('an API key');
    refuse = true;
    await expect(setup.useCloud({ preset: 'groq', key: 'gsk_wrong' })).rejects.toThrow('401: Invalid API Key');
    expect(cloudInUse(home)).toBeNull();
    refuse = false;
    const view = await setup.useCloud({ preset: 'groq', key: 'gsk_right' });
    expect(sent.at(-1)!.url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect(sent.at(-1)!.auth).toBe('Bearer gsk_right');
    expect(sent.at(-1)!.form.get('model')).toBe('whisper-large-v3-turbo');
    expect((sent.at(-1)!.form.get('file') as File).name).toBe('clip.ogg');
    // nothing on this machine is needed any more; the page never sees the key
    expect(view.items).toHaveLength(1);
    expect(view.items[0]).toMatchObject({ id: 'recognition', state: 'ok', found: 'Groq', cloud: { preset: 'groq', key: true, used: true, tested: { seconds: expect.any(Number) } } });
    expect(JSON.stringify(view)).not.toContain('gsk_right');
    if (process.platform !== 'win32') expect(statSync(join(home, VOICE_FILE)).mode & 0o777).toBe(0o600);

    // a recording goes to the service, with the card titles as a prompt; the key stays when another test leaves it out
    const voice = new VoiceIn(home, local, { fetcher });
    writeFileSync(join(home, 'speech.webm'), 'webm');
    expect(await voice.transcribe(join(home, 'speech.webm'), 'Export für Vermieter')).toEqual({ text: 'Starte die Karte Export für Vermieter.', doubtful: false });
    expect(sent.at(-1)!.form.get('prompt')).toBe('Export für Vermieter');
    expect((sent.at(-1)!.form.get('file') as File).type).toBe('audio/webm');
    refuse = true;
    const failed = await voice.transcribe(join(home, 'speech.webm'), '').catch((e) => e);
    expect(failed).toBeInstanceOf(CloudError);
    expect(failed).toMatchObject({ service: 'Groq', message: '401: Invalid API Key' });

    // Mistral takes no prompt; an endpoint of one's own is named by its host
    refuse = false;
    await setup.useCloud({ preset: 'mistral', key: 'm-key' });
    await voice.transcribe(join(home, 'speech.webm'), 'Export');
    expect(sent.at(-1)!.form.get('prompt')).toBeNull();
    expect(sent.at(-1)!.form.get('model')).toBe('voxtral-mini-latest');
    await setup.useCloud({ preset: 'openai', key: 'k', baseUrl: 'http://gpu.local:8000/v1/', model: 'large-v3' });
    expect(sent.at(-1)!.url).toBe('http://gpu.local:8000/v1/audio/transcriptions');
    expect((await setup.view()).items[0]!.found).toBe('gpu.local:8000');
    // the stored key goes to no other endpoint unless typed for it
    await expect(setup.useCloud({ preset: 'openai', baseUrl: 'https://elsewhere.example/v1', model: 'large-v3' })).rejects.toThrow('an API key');
    expect(sent.at(-1)!.url).toBe('http://gpu.local:8000/v1/audio/transcriptions');

    // back to this machine; the service stays set up
    const back = await setup.useLocal();
    expect(back.items.map((i) => i.id)).toEqual(['uv', 'recognition', 'ffmpeg']);
    expect(back.items[1]!.cloud).toMatchObject({ preset: 'openai', used: false });
    expect(cloudInUse(home)).toBeNull();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// it decodes the recording with ffmpeg and runs in uv's Python
test.skipIf(!Bun.which('uv') || !Bun.which('ffmpeg'))('the recognition sidecar ends quietly when Obeya is gone before it has written a recording down', async () => {
  // a fake mlx-whisper that hears a recording longer than the warm-up's second only once `go` is there
  const dir = mkdtempSync(join(tmpdir(), 'obeya-sidecar-'));
  try {
    writeFileSync(join(dir, 'mlx_whisper.py'), `import os, time\ndef transcribe(audio, **kw):\n    while len(audio) > 16000 and not os.path.exists(${JSON.stringify(join(dir, 'go'))}): time.sleep(0.01)\n    return {"text": "Hallo"}\n`);
    // a tone, which is not too quiet to transcribe
    const speech = silentWav(3);
    for (let at = 44; at < speech.length; at += 2) speech.writeInt16LE(Math.round(8000 * Math.sin(at / 5)), at);
    writeFileSync(join(dir, 'speech.wav'), speech);
    const p = Bun.spawn(['uv', 'run', '--quiet', '--no-project', '--with', 'numpy', 'python', join(resource('voice'), 'transcribe_sidecar.py'), '--backend', 'mlx'], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, PYTHONPATH: dir },
    });
    const out = (p.stdout as ReadableStream<Uint8Array>).getReader();
    expect(new TextDecoder().decode((await out.read()).value)).toContain('"ready": true');
    p.stdin.write(`${JSON.stringify({ id: 1, path: join(dir, 'speech.wav') })}\n`);
    // Obeya ends the sidecar's stdin as it stops, and is gone before the words are written
    p.stdin.end();
    await out.cancel();
    writeFileSync(join(dir, 'go'), '');
    expect(await p.exited).toBe(0);
    const log = await new Response(p.stderr).text();
    expect(log).toContain('voice: 3.0 s');
    expect(log).not.toContain('BrokenPipeError');
  } finally {
    await removeDir(dir);
  }
}, 60_000);

// against a fake onnx-asr that hears which model it was given, and a fake Hugging Face that delivers once `go` is there
test.skipIf(!Bun.which('uv'))('Parakeet v3 hears until Ultra is fetched, also after a download that failed; then Ultra does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-parakeet-'));
  try {
    const hub = join(dir, 'hub');
    const { model, revision, former } = listenKit('parakeet');
    cached(hub, former!.repo, 'abc', former!.files);
    const fakes = join(dir, 'fakes');
    mkdirSync(join(fakes, 'huggingface_hub'), { recursive: true });
    writeFileSync(join(fakes, 'huggingface_hub', 'constants.py'), `HF_HUB_CACHE = ${JSON.stringify(hub)}\n`);
    writeFileSync(join(fakes, 'huggingface_hub', 'utils.py'), 'from contextlib import nullcontext as WeakFileLock\n');
    writeFileSync(
      join(fakes, 'huggingface_hub', '__init__.py'),
      `
import os
from .constants import HF_HUB_CACHE
def place(repo, file, revision): return os.path.join(HF_HUB_CACHE, "models--" + repo.replace("/", "--"), "snapshots", revision, file)
def hf_hub_url(repo, file, revision): return file
def get_hf_file_metadata(url, timeout): pass
def hf_hub_download(repo, file, revision):
    if not os.path.exists(${JSON.stringify(join(dir, 'go'))}): raise ConnectionError("no network")
    path = place(repo, file, revision)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, "a").close()
    return path
`,
    );
    writeFileSync(join(fakes, 'onnxruntime.py'), 'class SessionOptions: pass\n');
    writeFileSync(
      join(fakes, 'onnx_asr.py'),
      `
import os
from types import SimpleNamespace
def load_model(name, path, quantization, sess_options, providers):
    assert quantization == "int8" and {"vocab.txt", "config.json", "encoder-model.int8.onnx", "decoder_joint-model.int8.onnx"} <= set(os.listdir(path))
    heard = SimpleNamespace(text="Ultra" if "ultra" in path.replace(${JSON.stringify(dir)}, "") else "v3", tokens=[" one"], timestamps=[0.5])
    return SimpleNamespace(with_timestamps=lambda: SimpleNamespace(recognize=lambda audio, sample_rate: heard))
`,
    );
    const speech = silentWav(1);
    for (let at = 44; at < speech.length; at += 2) speech.writeInt16LE(Math.round(8000 * Math.sin(at / 5)), at);
    writeFileSync(join(dir, 'speech.wav'), speech);
    const python = ['uv', 'run', '--quiet', '--no-project', '--with', 'numpy', 'python', join(resource('voice'), 'transcribe_sidecar.py')];
    // no copy of Obeya's either
    const ear = () => new LocalTranscriber('parakeet', python, { PYTHONPATH: fakes, OBEYA_MODEL_COPY: 'http://127.0.0.1:9' });
    const updating = ear();
    let told = 0;
    updating.onCurrent(() => void told++);
    const said = async (by: LocalTranscriber) => (await by.transcribe(join(dir, 'speech.wav'), '')).text;
    try {
      await updating.prepare();
      expect(updating.current).toBe(false);
      expect(await said(updating)).toBe('v3');
      // asked for by "Install" without a network: it says why, and v3 hears on. Caught by hand: under
      // `expect(…).rejects` Bun on Windows reads nothing more of the sidecar's output, and waits for ever
      expect(await updating.fetch().catch((e: Error) => e.message)).toContain('no network');
      expect(await said(updating)).toBe('v3');
      writeFileSync(join(dir, 'go'), '');
      // the first may hear of a try that began before the network was back, and has the next one start at once
      await updating.fetch().catch(() => updating.fetch());
      expect(updating.current).toBe(true);
      expect(told).toBe(1);
      expect(await said(updating)).toBe('Ultra');
      expect(await updating.timed(join(dir, 'speech.wav'), 'en')).toEqual([[' one', 0.5]]);
    } finally {
      updating.stop();
    }
    // nothing written beside its loader, which in the Mac app is signed
    expect(existsSync(resource('plugin', 'lib', '__pycache__'))).toBe(false);
    // nothing half copied beside the model, and v3's files are left to other programs
    expect(readdirSync(join(hub, `models--${model.replace('/', '--')}`, 'snapshots', revision!, 'int8')).sort()).toEqual(['config.json', 'decoder_joint-model.int8.onnx', 'encoder-model.int8.onnx', 'vocab.txt']);
    expect(existsSync(join(hub, `models--${former!.repo.replace('/', '--')}`, 'snapshots', 'abc', 'encoder-model.int8.onnx'))).toBe(true);
    // from the next start on Ultra hears at once, also without a network
    rmSync(join(dir, 'go'));
    const next = ear();
    try {
      await next.fetch();
      expect(next.current).toBe(true);
      expect(await said(next)).toBe('Ultra');
    } finally {
      next.stop();
    }
    // a machine without any model and no source to fetch one from: it says so, to "Install" and to a recording alike
    rmSync(hub, { recursive: true });
    const none = ear();
    const why = /^Parakeet Ultra could not be downloaded, neither from Hugging Face \(no network\) nor from Obeya's copy on GitHub \(.+\)$/;
    try {
      expect(await none.fetch().catch((e: Error) => e.message)).toMatch(why);
      expect(await said(none).catch((e: Error) => e.message)).toMatch(why);
    } finally {
      none.stop();
    }
  } finally {
    await removeDir(dir);
  }
}, 60_000);

// a narration clip (Kokoro writes 24 kHz) is converted by ffmpeg, which the system's error names nowhere
test.skipIf(!Bun.which('uv'))('the recognition sidecar names ffmpeg when a recording needs it and it is not on the PATH', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-sidecar-'));
  try {
    writeFileSync(join(dir, 'mlx_whisper.py'), 'def transcribe(audio, **kw):\n    return {"text": "Hallo"}\n');
    writeFileSync(join(dir, 'clip.wav'), silentWav(1, 24000));
    const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    const path = (process.env[key] ?? '').split(delimiter).filter((d) => !Bun.which('ffmpeg', { PATH: d }));
    // uv by its path: it may share a directory with ffmpeg (Homebrew's), which leaves the PATH
    const p = Bun.spawn([Bun.which('uv')!, 'run', '--quiet', '--no-project', '--with', 'numpy', 'python', join(resource('voice'), 'transcribe_sidecar.py'), '--backend', 'mlx'], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
      env: { ...process.env, [key]: path.join(delimiter), PYTHONPATH: dir },
    });
    const replies = lines(p.stdout as ReadableStream<Uint8Array>)[Symbol.asyncIterator]();
    expect((await replies.next()).value).toContain('"ready": true');
    p.stdin.write(`${JSON.stringify({ id: 1, path: join(dir, 'clip.wav'), languages: ['en'], timed: true })}\n`);
    p.stdin.flush();
    const reply = JSON.parse((await replies.next()).value as string) as { error?: string };
    expect(reply.error).toContain('ffmpeg is not on the PATH');
    p.stdin.end();
    await p.exited;
  } finally {
    await removeDir(dir);
  }
}, 60_000);

test("a scratch Obeya's voice in loads the recognition only once the owner speaks, not when the cursor goes into Obeya's field", () => {
  const home = mkdtempSync(join(tmpdir(), 'obeya-voice-lazy-'));
  try {
    let warmed = 0;
    const local = { warm: () => void warmed++ } as unknown as LocalTranscriber;
    const lazy = new VoiceIn(home, local, { lazy: true });
    lazy.warm(true);
    expect(warmed).toBe(0);
    lazy.warm();
    expect(warmed).toBe(1);
    // the owner's own Obeya loads it ahead
    new VoiceIn(home, local).warm(true);
    expect(warmed).toBe(2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('pcm16Mono16k slices raw PCM out of a 16 kHz mono 16-bit WAV and rejects other formats', () => {
  const wav = silentWav(0.05);
  const pcm = pcm16Mono16k(wav);
  expect(pcm).not.toBeNull();
  expect(pcm!.length).toBe(16_000 * 0.05 * 2);
  // wrong sample rate (24 kHz) is rejected so ffmpeg handles it
  const rate24 = new Uint8Array(wav);
  new DataView(rate24.buffer).setUint32(24, 24_000, true);
  expect(pcm16Mono16k(rate24)).toBeNull();
  // non-WAV bytes are rejected
  expect(pcm16Mono16k(new Uint8Array([0, 1, 2, 3]))).toBeNull();
});

test('Sidecar runs interactive requests ahead of queued background requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-sidecar-prio-'));
  try {
    const script = join(dir, 'echo.ts');
    writeFileSync(
      script,
      `
      console.log(JSON.stringify({ ready: true }));
      for await (const line of console) {
        if (!line.trim()) continue;
        const job = JSON.parse(line);
        await Bun.sleep(40);
        console.log(JSON.stringify({ id: job.id, tag: job.tag }));
      }
      `,
    );
    const sidecar = new Sidecar('test', () => [process.execPath, script]);
    try {
      await sidecar.ready();
      const order: string[] = [];
      const done = (p: Promise<Record<string, unknown>>) => p.then((m) => void order.push(String(m.tag)));
      // first background job starts right away; second background waits; interactive jumps ahead of it
      const first = done(sidecar.request({ tag: 'bg1' }, { background: true }));
      const second = done(sidecar.request({ tag: 'bg2' }, { background: true }));
      const live = done(sidecar.request({ tag: 'live' }));
      await Promise.all([first, second, live]);
      expect(order).toEqual(['bg1', 'live', 'bg2']);
    } finally {
      sidecar.stop();
    }
  } finally {
    await removeDir(dir);
  }
});
