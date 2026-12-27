// The line protocol between `tts.py` and a voice that stays loaded (`qwen3.py --serve`), against
// fake voices: one that counts its starts, one that dies, and Qwen3's own server with a fake
// mlx-audio that prints where the protocol runs; and the same voice held by Obeya across renders
// (`src/server/narration.ts`). With the Python a render runs (uv's).

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { NarrationHost } from '../../../../src/server/narration';
import { serveNarration } from '../../../../src/server/server';
import PINNED from '../../../lib/pinned_models.json';
import { untagged } from './timeline';
import { voiceSpec } from './voices';

const LIB = import.meta.dirname;
/** `uv run` as a render runs `tts.py` (`ttsArgs` in `voices.ts`): no packages. */
const UV = ['uv', 'run', '--quiet', '--no-project', 'python'];
/** The Python `uv run` starts, asked of it once: run directly, it starts in a fraction of the time. */
let python: string;
const run = (cmd: string[], env: Record<string, string> = {}, input?: string) =>
  spawnSync(cmd[0]!, cmd.slice(1), { env: { ...process.env, ...env }, input, encoding: 'utf8', timeout: 60_000 });

// uv's first run on a machine finds its Python, which took the first test on a Windows runner past
// its 25 s: done here, outside the time limit of any test
beforeAll(() => {
  const r = spawnSync(UV[0]!, [...UV.slice(1), '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', timeout: 600_000 });
  expect(r.status, r.stderr).toBe(0);
  python = r.stdout.trim();
}, 600_000);

/**
 * A voice that serves until its stdin ends, writing a short silent WAV per request. Given a second
 * argument, it is loaded only once that file exists. `FAKE_HANG_AT` gives no answer to that
 * request, as a stuck Qwen3 voice did; it reports a sentence done first. It logs the reference
 * clip a request names. Given the script as
 * written, it says it heard the text as said; with `FAKE_TIMED`, it gives the times of its words.
 */
const FAKE_VOICE = String.raw`
import json, os, sys, time, wave
log = os.environ.get("FAKE_LOG") or sys.argv[1]
open(log, "a").write("start\n")
print("loading weights ...", flush=True)  # a library talking on stdout: not the protocol
while len(sys.argv) > 2 and not os.path.exists(sys.argv[2]):
    time.sleep(0.01)
answer = lambda reply: (sys.stdout.write(json.dumps(reply) + "\n"), sys.stdout.flush())
if os.environ.get("FAKE_DIE_AT") == "0":
    sys.exit("cannot load the model")
answer({"ready": True})
asked = 0
while line := sys.stdin.readline():
    request = json.loads(line)
    asked += 1
    if os.environ.get("FAKE_DIE_AT") == str(asked):
        print("out of memory", file=sys.stderr, flush=True)
        os._exit(3)
    if os.environ.get("FAKE_HANG_AT") == str(asked):
        answer({"sentence": 1, "of": 2})
        print("generating " + request["text"], file=sys.stderr, flush=True)
        time.sleep(3600)
    with wave.open(request["out"], "wb") as fh:
        fh.setnchannels(1); fh.setsampwidth(2); fh.setframerate(24000); fh.writeframes(b"\0\0" * 2400)
    open(log, "a").write(request["language"] + ":" + request["text"] + "\n")
    if "reference" in request:
        open(log, "a").write("reference:" + request["reference"] + "\n")
    heard = {"heard": [{"script": request["script"], "heard": request["text"]}]} if "script" in request else {}
    if os.environ.get("FAKE_TIMED"):
        heard["timed"] = [[" " + request["text"], 0.01]]
    answer({"ok": True, "seconds": 0.01, **heard})
open(log, "a").write("end\n")
`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-tts-'));
  writeFileSync(join(dir, 'voice.py'), FAKE_VOICE);
  writeFileSync(join(dir, 'spec.json'), JSON.stringify({ kind: 'command', serve: [python, join(dir, 'voice.py')], tag: 'fake', heavy: true }));
  writeFileSync(join(dir, 'jobs.json'), JSON.stringify(['Eins.', 'Zwei.', 'Drei.'].map((text, i) => ({ id: `s${i}`, text }))));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const narrate = (env: Record<string, string> = {}) =>
  run([python, join(LIB, 'tts.py'), join(dir, 'spec.json'), 'de', join(dir, 'jobs.json'), join(dir, 'out')], { FAKE_LOG: join(dir, 'log'), ...env });
// Python writes its lines with \r\n on Windows
const log = () => readFileSync(join(dir, 'log'), 'utf8').trim().split(/\r?\n/);
/** tts.py's render with its time limits for a voice's answers cut to a fraction of a second. */
const impatient = (env: Record<string, string>) =>
  run(
    [python, '-c', `import sys; sys.path.insert(0, ${JSON.stringify(LIB)}); import tts; tts.ANSWER_LIMITS = {"load": 5, "sentence": 0.5}; sys.argv[1:] = ${JSON.stringify([join(dir, 'spec.json'), 'de', join(dir, 'jobs.json'), join(dir, 'out')])}; tts.main()`],
    { FAKE_LOG: join(dir, 'log'), ...env },
  );

describe('a voice that stays loaded', () => {
  test('starts once for all clips of a render, and not at all when every clip is cached', () => {
    const r = narrate();
    expect(r.status).toBe(0);
    expect(log()).toEqual(['start', 'de:Eins.', 'de:Zwei.', 'de:Drei.', 'end']);
    const clips = JSON.parse(readFileSync(join(dir, 'out', 'tts.json'), 'utf8')).clips;
    expect(clips.map((c: { id: string }) => c.id)).toEqual(['s0', 's1', 's2']);
    for (const c of clips) expect(existsSync(c.file)).toBe(true);
    expect(r.stderr).toContain('voice: loading weights ...');
    expect(r.stderr).toMatch(/voice loaded in [\d.]+ s/);
    rmSync(join(dir, 'log'));
    expect(narrate().status).toBe(0);
    expect(existsSync(join(dir, 'log'))).toBe(false);
  });

  test('gets the script without its audio tags, which only ElevenLabs v3 and v4 read, and a pause tag as silence', () => {
    writeFileSync(join(dir, 'jobs.json'), JSON.stringify([{ id: 's0', text: 'Eins. [short pause] Zwei [whispers] drei. [long pause] Vier.' }]));
    expect(narrate({ FAKE_TIMED: '1' }).status).toBe(0);
    // the parts between the pauses one by one, other tags left out
    expect(log()).toEqual(['start', 'de:Eins.', 'de:Zwei drei.', 'de:Vier.', 'end']);
    // three parts of 0.1 s with 0.5 s and 1.5 s of silence between them
    const clip = JSON.parse(readFileSync(join(dir, 'out', 'tts.json'), 'utf8')).clips[0];
    expect(clip.seconds).toBeCloseTo(2.3, 2);
    // the times of the words heard in each part, from where the part starts in the clip
    expect(clip.timed).toEqual([[' Eins.', 0.01], [' Zwei drei.', 0.61], [' Vier.', 2.21]]);
  });

  test('gets the clip to clone with each request, as Obeya sends it, not on its command line', () => {
    const spec = JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8'));
    writeFileSync(join(dir, 'spec.json'), JSON.stringify({ ...spec, host: { reference: '/x/me.wav' } }));
    writeFileSync(join(dir, 'jobs.json'), JSON.stringify([{ id: 's0', text: 'Eins.' }]));
    // without Obeya: the render serves the voice itself
    expect(narrate({ OBEYA_URL: '' }).status).toBe(0);
    expect(log()).toEqual(['start', 'de:Eins.', 'reference:/x/me.wav', 'end']);
  });

  test('a sample starts it once and ends it', () => {
    // through uv as a render runs it, with the `python` uv puts on the PATH for the voice
    const spec = JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8'));
    writeFileSync(join(dir, 'spec.json'), JSON.stringify({ ...spec, serve: ['python', join(dir, 'voice.py')] }));
    const r = run([...UV, join(LIB, 'tts.py'), '--sample', join(dir, 'spec.json'), 'en', 'Hello.', join(dir, 'sample.wav')], { FAKE_LOG: join(dir, 'log') });
    expect(r.status).toBe(0);
    expect(log()).toEqual(['start', 'en:Hello.', 'end']);
    expect(existsSync(join(dir, 'sample.wav'))).toBe(true);
  });

  test('a voice that dies stops the render with its stderr instead of hanging', () => {
    const midway = narrate({ FAKE_DIE_AT: '2' });
    expect(midway.signal).toBeNull();
    expect(midway.status).not.toBe(0);
    expect(midway.stderr).toContain('the voice stopped (3): out of memory');
    const loading = narrate({ FAKE_DIE_AT: '0' });
    expect(loading.status).not.toBe(0);
    expect(loading.stderr).toContain('cannot load the model');
  });

  test('a voice that stops answering stops the render after a while, with its stderr, instead of waiting for good', () => {
    const started = performance.now();
    const r = impatient({ FAKE_HANG_AT: '2' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('the voice said nothing for 0.5 s while making a clip and was ended: generating Zwei.');
    expect(performance.now() - started).toBeLessThan(30_000);
    expect(log()).toEqual(['start', 'de:Eins.']);
  });
});

test('a WAV as the pipeline expects it is taken as it is, anything else goes through ffmpeg', () => {
  // 0.1 s each: mono and 16-bit, the same with the length of a stream in its header (as OpenAI sends it), stereo, 8-bit
  const script = String.raw`
import json, struct, sys, wave
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import tts
dir = Path(sys.argv[2])
def write(name, channels, width):
    with wave.open(str(dir / name), "wb") as fh:
        fh.setnchannels(channels); fh.setsampwidth(width); fh.setframerate(24000); fh.writeframes(b"\1" * 2400 * channels * width)
    return (dir / name).read_bytes()
wav = write("mono.wav", 1, 2)
(dir / "streamed.wav").write_bytes(wav[:4] + struct.pack("<I", 0xFFFFFFFF) + wav[8:40] + struct.pack("<I", 0xFFFFFFFF) + wav[44:])
write("stereo.wav", 2, 2)
write("bytes.wav", 1, 1)
calls, run = [], tts.subprocess.run
tts.subprocess.run = lambda cmd, **kw: (calls.append(cmd[0]), run(cmd, **kw))[1]
out = {}
for name in ("mono", "streamed", "stereo", "bytes"):
    calls.clear()
    tts.to_wav(dir / f"{name}.wav", dir / "out.wav")
    with wave.open(str(dir / "out.wav")) as fh:
        out[name] = [*calls, *fh.getparams()[:4]]
        if name == "mono":
            assert fh.readframes(2400) == b"\1" * 4800
print(json.dumps(out))
`;
  const r = run([python, '-c', script, LIB, dir]);
  expect(r.stderr).toBe('');
  expect(JSON.parse(r.stdout)).toEqual({ mono: [1, 2, 24000, 2400], streamed: ['ffmpeg', 1, 2, 24000, 2400], stereo: ['ffmpeg', 1, 2, 24000, 2400], bytes: ['ffmpeg', 1, 2, 24000, 2400] });
});

describe('a hosted voice', () => {
  /** `tts.py` with these arguments; not spawnSync: the server in this process answers while it waits. */
  const tts = async (...args: string[]) => {
    // without the wait after a dropped connection
    const script = `import sys; sys.path.insert(0, sys.argv[1]); import tts; tts.DROPPED_WAIT = 0; sys.argv = sys.argv[1:]; tts.main()`;
    const p = Bun.spawn([python, '-c', script, LIB, ...args], { stdout: 'pipe', stderr: 'pipe' });
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    return { err, code };
  };
  const httpVoice = (port: number) => {
    writeFileSync(join(dir, 'http.json'), JSON.stringify(voiceSpec({ language: 'en', voice: 'http', url: `http://127.0.0.1:${port}/tts` })));
    writeFileSync(join(dir, 'jobs.json'), JSON.stringify([{ id: 's0', text: 'Hello.' }]));
  };
  const sample = () => tts('--sample', join(dir, 'http.json'), 'en', 'Hello.', join(dir, 'sample.wav'));
  const render = () => tts(join(dir, 'http.json'), 'en', join(dir, 'jobs.json'), join(dir, 'out'));

  test('whose daily quota is spent ends a sample with what to do, as it ends a render, not with a traceback', async () => {
    // a rate limit "per day", as Gemini answers it once the free tier is used up. The request is
    // read before the answer: answered after its headers, the body still on its way, the server
    // reset the connection on closing it, and Windows threw the 429 away unread.
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch: async (req) => (await req.text(), new Response('{"error":{"code":429,"details":[{"quotaId":"GenerateRequestsPerDayPerProjectPerModel"}]}}', { status: 429 })),
    });
    try {
      httpVoice(server.port!);
      for (const r of [await sample(), await render()]) {
        expect(r.err).not.toContain('Traceback');
        expect(r.err.trim()).toBe('the daily http TTS quota is used up; choose another voice (or DEMO_GEMINI_MODEL) or wait a day');
        expect(r.code).toBe(1);
      }
    } finally {
      server.stop(true);
    }
  });

  test('that drops the connection, also midway through a refusal, is asked again, and one that keeps dropping it ends a sample and a render with what happened, not with a traceback', async () => {
    // a second of silence, as the voice answers once it answers
    const silence = Buffer.alloc(44 + 48000);
    silence.write('RIFF', 0); silence.writeUInt32LE(36 + 48000, 4); silence.write('WAVEfmt ', 8);
    silence.writeUInt32LE(16, 16); silence.writeUInt16LE(1, 20); silence.writeUInt16LE(1, 22);
    silence.writeUInt32LE(24000, 24); silence.writeUInt32LE(48000, 28); silence.writeUInt16LE(2, 32); silence.writeUInt16LE(16, 34);
    silence.write('data', 36); silence.writeUInt32LE(48000, 40);
    let drops = 0;
    let cut = 0;
    // once the whole request is in: closes the connection without an answer `drops` times, then
    // midway through a 503 `cut` times, then answers
    const server = createServer((socket) => {
      let request = Buffer.alloc(0);
      socket.on('data', (data: Buffer) => {
        request = Buffer.concat([request, data]);
        const head = request.indexOf('\r\n\r\n');
        const length = Number(/content-length: *(\d+)/i.exec(request.subarray(0, head).toString())?.[1] ?? 0);
        if (head < 0 || request.length < head + 4 + length) return;
        if (drops > 0) {
          drops--;
          socket.end();
        } else if (cut > 0) {
          cut--;
          socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{"error":');
        } else {
          socket.end(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nContent-Length: ${silence.length}\r\nConnection: close\r\n\r\n`), silence]));
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      httpVoice((server.address() as AddressInfo).port);
      drops = 2;
      cut = 1;
      const asked = await sample();
      expect(asked.err.trim().split(/\r?\n/)).toEqual(Array(3).fill('http dropped the connection, trying again in 0 s'));
      expect(asked.code).toBe(0);
      expect(readFileSync(join(dir, 'sample.wav')).length).toBe(silence.length);
      for (const run of [sample, render]) {
        drops = Infinity;
        const r = await run();
        expect(r.err).not.toContain('Traceback');
        expect(r.err.trim().split(/\r?\n/).at(-1)).toMatch(/^http TTS dropped the connection at http:\/\/127\.0\.0\.1:\d+\/tts, still after 6 attempts: .+$/);
        expect(r.code).toBe(1);
      }
    } finally {
      server.close();
    }
  });
});

describe('English terms in German narration', () => {
  const lexicon = JSON.parse(readFileSync(join(LIB, 'lexicon.de.json'), 'utf8')) as Record<string, string>;
  const spec = (respell: boolean) => {
    const s = JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8'));
    writeFileSync(join(dir, 'spec.json'), JSON.stringify({ ...s, respell }));
  };
  const jobs = (...texts: string[]) => writeFileSync(join(dir, 'jobs.json'), JSON.stringify(texts.map((text, i) => ({ id: `s${i}`, text }))));
  const said = () => log().filter((l) => l.startsWith('de:')).map((l) => l.slice(3));

  test('Piper and say respell them, the others do not', () => {
    for (const voice of ['piper', 'say'] as const) expect(voiceSpec({ language: 'de', voice })).toMatchObject({ respell: true });
    for (const voice of ['qwen3', 'command', 'elevenlabs', 'gemini', 'openai', 'azure', 'http'] as const)
      expect(voiceSpec({ language: 'de', voice })).not.toHaveProperty('respell');
  });

  test('a voice that respells gets the lexicon\'s spoken forms, as whole words in any case, longest first, and a mark before the lexicon', () => {
    spec(true);
    jobs(
      'Der Pull Request liegt auf dem branch. Pull-Request und Branchen.',
      'Ein {Branch|Brantsch} auf dem {Canvas|Leinwand}. [short pause] Fertig.',
    );
    expect(narrate().status).toBe(0);
    expect(said()).toEqual([
      `Der ${lexicon['Pull Request']} liegt auf dem ${lexicon.Branch}. ${lexicon['Pull Request']} und Branchen.`,
      'Ein Brantsch auf dem Leinwand.',
      'Fertig.',
    ]);
  }, 30_000);

  test('a voice with a lexicon of its own (Qwen3) gets the words it cannot read respelt from it, the rest as written', () => {
    expect(voiceSpec({ language: 'de', voice: 'qwen3' })).toMatchObject({ lexicon: 'qwen3' });
    const own = JSON.parse(readFileSync(join(LIB, 'lexicon.qwen3.de.json'), 'utf8')) as Record<string, string>;
    const s = JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8'));
    writeFileSync(join(dir, 'spec.json'), JSON.stringify({ ...s, lexicon: 'qwen3' }));
    jobs('Der Button Reauthenticate auf dem {Canvas|Kännwes}. [short pause] Reauthenticate!', 'Ohne Lexikon.');
    expect(narrate().status).toBe(0);
    expect(said()).toEqual([`Der Button ${own.Reauthenticate} auf dem Canvas.`, `${own.Reauthenticate}!`, 'Ohne Lexikon.']);
    // it hears each part against the script as written, and what it heard stays with the clip, cached too
    const heard = [
      { script: 'Der Button Reauthenticate auf dem Canvas.', heard: `Der Button ${own.Reauthenticate} auf dem Canvas.` },
      { script: 'Reauthenticate!', heard: `${own.Reauthenticate}!` },
    ];
    const clips = () => JSON.parse(readFileSync(join(dir, 'out', 'tts.json'), 'utf8')).clips;
    expect(clips()[0]).toMatchObject({ heard });
    expect(clips()[1]).not.toHaveProperty('heard');
    rmSync(join(dir, 'log'));
    expect(narrate().status).toBe(0);
    expect(existsSync(join(dir, 'log'))).toBe(false);
    expect(clips()[0]).toMatchObject({ heard });
  }, 30_000);

  test('a voice that reads English terms (Qwen3, the hosted ones) gets them as written, without marks', () => {
    spec(false);
    jobs('Der Pull Request liegt auf dem {Canvas|Kännwes}.');
    expect(narrate().status).toBe(0);
    expect(said()).toEqual(['Der Pull Request liegt auf dem Canvas.']);
  }, 30_000);

  test('a clip is cached by what the voice says, so only a changed spoken form synthesises again', () => {
    spec(true);
    jobs('Der Branch.', 'Das Canvas.');
    expect(narrate().status).toBe(0);
    rmSync(join(dir, 'log'));
    // the same spoken forms, from a mark instead of the lexicon: nothing to synthesise
    jobs(`Der {Branch|${lexicon.Branch}}.`, `Das {Canvas|${lexicon.Canvas}}.`);
    expect(narrate().status).toBe(0);
    expect(existsSync(join(dir, 'log'))).toBe(false);
    // another spoken form for one of them: that clip alone
    jobs('Der {Branch|Brantsch}.', 'Das Canvas.');
    expect(narrate().status).toBe(0);
    expect(said()).toEqual(['Der Brantsch.']);
  }, 60_000);

  test('a sample is respelt too, and captions show the term as written', () => {
    spec(true);
    const r = run([python, join(LIB, 'tts.py'), '--sample', join(dir, 'spec.json'), 'de', 'Ein Feature auf dem {Canvas|Kännwes}.', join(dir, 'sample.wav')], { FAKE_LOG: join(dir, 'log') });
    expect(r.status).toBe(0);
    expect(said()).toEqual([`Ein ${lexicon.Feature} auf dem Kännwes.`]);
    expect(untagged('Ein Feature auf dem {Canvas|Kännwes}. [short pause] Fertig.')).toBe('Ein Feature auf dem Canvas. Fertig.');
  }, 30_000);
});

describe('a voice Obeya holds', () => {
  /** A render while this process serves Obeya's narration: spawned, not spawnSync, which would block the server. */
  const render = (out: string, env: Record<string, string>, extra: string[] = []) =>
    new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn(python, [join(LIB, 'tts.py'), ...extra, join(dir, 'spec.json'), 'de', join(dir, 'jobs.json'), join(dir, out)], {
        env: { ...process.env, ...env },
      });
      let stderr = '';
      child.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
      child.on('close', (status) => resolve({ status, stderr }));
    });
  const go = () => join(dir, 'go');
  let host: NarrationHost;
  let server: ReturnType<typeof serveNarration>;
  beforeEach(() => {
    // the voice loads at once; a test that removes `go` holds it
    writeFileSync(go(), '');
    host = new NarrationHost({ argv: () => [python, join(dir, 'voice.py'), join(dir, 'log'), go()] });
    // the narration server, as Obeya gives its workers in `OBEYA_URL`
    server = serveNarration(host);
    const spec = JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8'));
    writeFileSync(join(dir, 'spec.json'), JSON.stringify({ ...spec, host: { speaker: 'ryan' } }));
  });
  afterEach(() => {
    server.stop(true);
    host.stop();
  });

  test('loads once for parallel renders, which take turns clip by clip, and stays loaded for the next', async () => {
    // the voice loads once both renders asked for their first clip: on a busy machine the second
    // render's Python started after the first's three clips were done
    rmSync(go());
    const clip = host.clip.bind(host);
    let asked = 0;
    host.clip = (request) => (++asked === 2 && writeFileSync(go(), ''), clip(request));
    const env = { OBEYA_URL: server.url.href };
    const [a, b] = await Promise.all([render('a', env), render('b', env)]);
    expect([a.status, b.status]).toEqual([0, 0]);
    expect(a.stderr).toMatch(/synthesised by Obeya in [\d.]+ s/);
    for (const out of ['a', 'b']) expect(JSON.parse(readFileSync(join(dir, out, 'tts.json'), 'utf8')).clips).toHaveLength(3);
    // the second render's clips came between the first's
    const clips = log().slice(1);
    expect(clips.toSorted()).toEqual(['de:Drei.', 'de:Drei.', 'de:Eins.', 'de:Eins.', 'de:Zwei.', 'de:Zwei.']);
    expect(clips.slice(0, 2)).toEqual(['de:Eins.', 'de:Eins.']);
    rmSync(join(dir, 'a'), { recursive: true });
    expect((await render('a', env)).status).toBe(0);
    expect(log().filter((l) => l === 'start')).toHaveLength(1);
  }, 60_000);

  test('hears back each clip its voice did not hear itself, once, for the times of its words; one Obeya cannot hear goes without', async () => {
    const asked: string[] = [];
    const hearing = new NarrationHost({
      argv: () => [python, join(dir, 'voice.py'), join(dir, 'log'), go()],
      hear: async (wav, language) => (asked.push(`${language}:${readFileSync(wav).subarray(0, 4).toString()}`), [[' Eins', 0.05]]),
    });
    const hears = serveNarration(hearing);
    try {
      const first = await render('a', { OBEYA_URL: hears.url.href });
      expect(first.status).toBe(0);
      expect(asked).toEqual(['de:RIFF', 'de:RIFF', 'de:RIFF']);
      expect(first.stderr).toContain('narration: 3 clips heard back by Obeya');
      expect(JSON.parse(readFileSync(join(dir, 'a', 'tts.json'), 'utf8')).clips.map((c: { timed?: unknown }) => c.timed)).toEqual([[[' Eins', 0.05]], [[' Eins', 0.05]], [[' Eins', 0.05]]]);
      // cached with its clip: the next render asks no more
      const again = await render('a', { OBEYA_URL: hears.url.href });
      expect(again.status).toBe(0);
      expect(again.stderr).not.toContain('heard back by Obeya');
      expect(asked).toHaveLength(3);
    } finally {
      hears.stop(true);
      hearing.stop();
    }
    // an Obeya that hears nothing (here: the server of this describe) leaves the clips without times, and says why once
    const deaf = await render('b', { OBEYA_URL: server.url.href });
    expect(deaf.status).toBe(0);
    expect(deaf.stderr.match(/not heard back/g)).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, 'b', 'tts.json'), 'utf8')).clips.every((c: { timed?: unknown }) => !c.timed)).toBe(true);
  }, 60_000);

  // the lock is held here with flock, which Windows lacks
  test.skipIf(process.platform === 'win32')('a render does not wait for the machine to synthesise through Obeya, and falls back to its own voice without Obeya', async () => {
    // another render holds the lock, as one with a model of its own does
    const lock = join(dir, 'tts.lock');
    const holder = spawn(python, ['-c', `import fcntl, sys\nf = open(${JSON.stringify(lock)}, "a+b")\nfcntl.flock(f, fcntl.LOCK_EX)\nprint("held", flush=True)\nsys.stdin.read()`]);
    const ended = once(holder, 'exit');
    expect((await Promise.race([once(holder.stdout, 'data'), ended])).toString().trim()).toBe('held');
    try {
      const held = await render('a', { OBEYA_URL: server.url.href }, ['--lock', lock]);
      expect(held.status).toBe(0);
      expect(held.stderr).not.toContain('waiting for it');
    } finally {
      // its stdin ends, and with it the holder
      holder.stdin.end();
      await ended;
    }
    const alone = await render('b', { OBEYA_URL: 'http://127.0.0.1:9', FAKE_LOG: join(dir, 'log') });
    expect(alone.status).toBe(0);
    expect(alone.stderr).toContain('Obeya does not hold the voice, it is not reachable');
    expect(alone.stderr).toMatch(/voice loaded in [\d.]+ s/);
    expect(log().filter((l) => l === 'start')).toHaveLength(2);
  }, 90_000);
});

describe('qwen3.py --serve', () => {
  // numpy once for all of them, from uv's cache, or downloaded into it first (CI starts with an empty one): outside the time limit of any test
  let numpy: string;
  beforeAll(() => {
    numpy = mkdtempSync(join(tmpdir(), 'obeya-numpy-'));
    const r = spawnSync('uv', ['pip', 'install', '--quiet', '--python', python, '--target', numpy, 'numpy'], { encoding: 'utf8', timeout: 600_000 });
    expect(r.status, r.stderr).toBe(0);
  }, 600_000);
  afterAll(() => rmSync(numpy, { recursive: true, force: true }));
  /** Where Python looks for modules: the fakes of a test, then numpy. */
  const modules = (...fakes: string[]) => ({ PYTHONPATH: [...fakes, numpy].join(delimiter) });

  test('loads once, answers line by line, keeps library output off the protocol, and survives a bad request', async () => {
    // A fake mlx-audio that prints on stdout from Python and from C level, as the real one does.
    const pkg = join(dir, 'fake', 'mlx_audio', 'tts');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(dir, 'fake', 'mlx_audio', '__init__.py'), '');
    writeFileSync(join(pkg, '__init__.py'), '');
    writeFileSync(
      join(pkg, 'utils.py'),
      String.raw`
import os, numpy
class Segment:
    def __init__(self, n): self.audio = numpy.zeros(n, dtype=numpy.float32)
class Model:
    sample_rate = 24000
    def generate(self, text, **kwargs):
        print("generating", text)
        os.write(1, b"raw bytes on fd 1\n")
        open(os.environ["FAKE_LOG"], "a").write(kwargs["lang_code"] + "\n")
        yield Segment(2400)
def load_model(repo):
    print("loading", repo)
    open(os.environ["FAKE_LOG"], "a").write("load\n")
    return Model()
`,
    );
    writeFileSync(join(dir, 'ref.wav'), '');
    writeFileSync(join(dir, 'ref.txt'), 'Das ist meine Stimme.');
    const requests = [
      { text: 'Erster Satz. Zweiter Satz.', out: join(dir, 'a.wav'), id: 1 },
      { text: '   ', out: join(dir, 'b.wav'), id: 2 },
      { text: 'Third.', out: join(dir, 'c.wav'), language: 'en' },
    ];
    const r = run(
      [python, join(LIB, 'qwen3.py'), '--model', 'm', '--language', 'de', '--reference', join(dir, 'ref.wav'), '--serve'],
      { ...modules(join(dir, 'fake')), FAKE_LOG: join(dir, 'log') },
      requests.map((q) => JSON.stringify(q)).join('\n') + '\n',
    );
    expect(r.status).toBe(0);
    const replies = r.stdout.trim().split('\n').map((line) => JSON.parse(line));
    expect(replies).toEqual([
      { ready: true },
      { id: 1, sentence: 1, of: 2 },
      { id: 1, sentence: 2, of: 2 },
      { id: 1, ok: true, seconds: expect.any(Number), unheard: expect.stringContaining('Parakeet did not load') },
      { id: 2, error: 'ValueError: nothing to say' },
      { sentence: 1, of: 1 },
      { ok: true, seconds: expect.any(Number), unheard: expect.any(String) },
    ]);
    expect(r.stderr).toContain('raw bytes on fd 1');
    expect(log()).toEqual(['load', 'german', 'german', 'english']);
    expect(existsSync(join(dir, 'a.wav')) && existsSync(join(dir, 'c.wav'))).toBe(true);
    expect(existsSync(join(dir, 'b.wav'))).toBe(false);
  });
  test('makes a sentence again that ran on to its last frame, and fails the clip when it keeps doing so', () => {
    // A fake mlx-audio that, for its first FAKE_RUNON calls, never ends the sentence: it fills every frame it may.
    const pkg = join(dir, 'fake', 'mlx_audio', 'tts');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(dir, 'fake', 'mlx_audio', '__init__.py'), '');
    writeFileSync(join(pkg, '__init__.py'), '');
    writeFileSync(
      join(pkg, 'utils.py'),
      String.raw`
import os, numpy
class Segment:
    def __init__(self, n): self.audio = numpy.zeros(n, dtype=numpy.float32)
class Model:
    sample_rate = 24000
    calls = 0
    def generate(self, text, **kwargs):
        Model.calls += 1
        open(os.environ["FAKE_LOG"], "a").write(f"{text} {kwargs['max_tokens']}\n")
        yield Segment(kwargs["max_tokens"] * 1920 if Model.calls <= int(os.environ["FAKE_RUNON"]) else 2400)
def load_model(repo):
    return Model()
`,
    );
    writeFileSync(join(dir, 'ref.wav'), '');
    writeFileSync(join(dir, 'ref.txt'), 'Das ist meine Stimme.');
    const serve = (runOn: number) =>
      run(
        [python, join(LIB, 'qwen3.py'), '--model', 'm', '--language', 'en', '--reference', join(dir, 'ref.wav'), '--serve'],
        { ...modules(join(dir, 'fake')), FAKE_LOG: join(dir, 'log'), FAKE_RUNON: String(runOn) },
        `${JSON.stringify({ text: 'Click Reauthenticate.', out: join(dir, 'a.wav'), id: 1 })}\n`,
      );
    const once = serve(1);
    expect(once.status).toBe(0);
    expect(once.stdout).toContain('"ok": true');
    // frames for a slow reading of 21 characters and 3 s more, asked twice
    expect(log()).toEqual(['Click Reauthenticate. 70', 'Click Reauthenticate. 70']);
    expect(once.stderr).toContain('qwen3: ran on to 6 s in attempt 1: Click Reauthenticate.');
    rmSync(join(dir, 'log'));
    rmSync(join(dir, 'a.wav'));
    const always = serve(99);
    expect(log()).toHaveLength(5);
    expect(always.stdout).toContain('the voice ran on 5 times in a row');
    expect(existsSync(join(dir, 'a.wav'))).toBe(false);
  });

  test('hears each sentence back and makes one it stumbled over again; the take that differs least is kept', () => {
    // A fake mlx-audio that runs on for its first FAKE_RUNON calls, and a fake Parakeet that hears
    // what FAKE_HEARD lists, one transcript per take: the transcripts are Parakeet's of real takes.
    const pkg = join(dir, 'fake', 'mlx_audio', 'tts');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(dir, 'fake', 'mlx_audio', '__init__.py'), '');
    writeFileSync(join(pkg, '__init__.py'), '');
    writeFileSync(
      join(pkg, 'utils.py'),
      String.raw`
import os, numpy
class Segment:
    def __init__(self, n): self.audio = numpy.zeros(n, dtype=numpy.float32)
class Model:
    sample_rate = 24000
    calls = 0
    def generate(self, text, **kwargs):
        Model.calls += 1
        open(os.environ["FAKE_LOG"], "a").write(text + "\n")
        yield Segment(kwargs["max_tokens"] * 1920 if Model.calls <= int(os.environ.get("FAKE_RUNON", "0")) else 2400)
def load_model(repo):
    return Model()
`,
    );
    writeFileSync(join(dir, 'fake', 'onnxruntime.py'), 'class SessionOptions:\n    intra_op_num_threads = 0\n');
    writeFileSync(
      join(dir, 'fake', 'onnx_asr.py'),
      String.raw`
import json, os
class Heard:
    # a piece per word, a tenth of a second apart
    def __init__(self, text):
        self.text = text
        self.tokens = [" " + w for w in text.split()]
        self.timestamps = [i / 10 for i in range(len(self.tokens))]
class Model:
    heard = json.loads(os.environ["FAKE_HEARD"])
    def with_timestamps(self):
        return self
    def recognize(self, samples, sample_rate):
        if sample_rate == 16000:
            return Heard("")  # the silence it warms up on
        assert sample_rate == 24000
        heard = Model.heard.pop(0)
        if heard is None:
            raise RuntimeError("out of memory")
        return Heard(heard)
def load_model(name, path, quantization, sess_options, providers):
    assert name == "nemo-parakeet-tdt-0.6b-v3" and quantization == "int8"
    assert os.path.exists(os.path.join(path, "vocab.txt"))
    return Model()
`,
    );
    // a Hugging Face cache that holds what Parakeet needs
    mkdirSync(join(dir, 'fake', 'huggingface_hub'), { recursive: true });
    writeFileSync(join(dir, 'fake', 'huggingface_hub', '__init__.py'), '');
    writeFileSync(join(dir, 'fake', 'huggingface_hub', 'constants.py'), `HF_HUB_CACHE = ${JSON.stringify(join(dir, 'hub'))}\n`);
    const { repo, revision, files } = PINNED.models.v3;
    const snapshot = join(dir, 'hub', `models--${repo.replace('/', '--')}`, 'snapshots', revision);
    mkdirSync(snapshot, { recursive: true });
    for (const file of files) writeFileSync(join(snapshot, file.path), '');
    writeFileSync(join(dir, 'ref.wav'), '');
    writeFileSync(join(dir, 'ref.txt'), 'Das ist meine Stimme.');
    const script = 'Before the fix, the error showed in the Last failed box with a Reauthenticate button.';
    const serve = (heard: (string | null)[], env: Record<string, string> = {}, fake = join(dir, 'fake')) => {
      rmSync(join(dir, 'log'), { force: true });
      const r = run(
        [python, join(LIB, 'qwen3.py'), '--model', 'm', '--language', 'en', '--reference', join(dir, 'ref.wav'), '--serve'],
        { ...modules(fake), FAKE_LOG: join(dir, 'log'), FAKE_HEARD: JSON.stringify(heard), ...env },
        `${JSON.stringify({ text: script.replace('Reauthenticate', 'Reauthentikayt'), script, out: join(dir, 'a.wav') })}\n`,
      );
      expect(r.status).toBe(0);
      return { reply: JSON.parse(r.stdout.trim().split('\n').at(-1)!), takes: log().length, stderr: r.stderr };
    };
    const stumbled = 'Before the fix, the error showed in the last failed box with a reauthentip uh reauthentipite button.';
    const wrongSound = 'Before the fix, the error showed in the last failed box with a reauthentipate button.';
    const clean = 'Before the fix the error show in the last failed box with a reauthenticate button.';
    // a stumble is made again; Parakeet's own "show" for "showed" is no reason to
    const again = serve([stumbled, clean]);
    expect(again.takes).toBe(2);
    expect(again.reply).toMatchObject({ ok: true, heard: [{ script, heard: clean }] });
    expect(again.reply.heard[0]).not.toHaveProperty('misheard');
    expect(again.stderr).toContain('qwen3: stumbled in attempt 1');
    // a single wrong sound is not a stumble: kept at once, the word named
    const once = serve([wrongSound]);
    expect(once.takes).toBe(1);
    expect(once.reply.heard).toEqual([{ script, heard: wrongSound, misheard: [['Reauthenticate', 'reauthentipate']] }]);
    // a stumble in every take keeps the least of them and says so, without failing the clip
    const babble = 'Before the fix, the error show in the last failed box with a reauthentip re auth a re a reauthentia reauth reauthentio button.';
    const always = serve([babble, stumbled, babble, babble, babble]);
    expect(always.takes).toBe(5);
    expect(always.reply).toMatchObject({ ok: true, heard: [{ script, heard: stumbled, stumbled: true }] });
    expect(existsSync(join(dir, 'a.wav'))).toBe(true);
    // runs on and stumbles share the attempts; a take that ran on is never kept
    const mixed = serve([stumbled], { FAKE_RUNON: '4' });
    expect(mixed.takes).toBe(5);
    expect(mixed.reply).toMatchObject({ ok: true, heard: [{ heard: stumbled, stumbled: true }] });
    // a take the recognition fails on is not kept over one it heard
    const failing = serve([stumbled, null]);
    expect(failing.takes).toBe(2);
    expect(failing.reply).toMatchObject({ ok: true, heard: [{ heard: stumbled, stumbled: true }] });
    // the clip in timed pieces, the kept take's: each sentence's from where it starts in the clip
    expect(again.reply.timed.slice(0, 2)).toEqual([[' Before', 0], [' the', 0.1]]);
    const two = run(
      [python, join(LIB, 'qwen3.py'), '--model', 'm', '--language', 'en', '--reference', join(dir, 'ref.wav'), '--serve'],
      { ...modules(join(dir, 'fake')), FAKE_LOG: join(dir, 'log'), FAKE_HEARD: JSON.stringify(['One two.', 'Three four.']) },
      `${JSON.stringify({ text: 'One two. Three four.', out: join(dir, 'b.wav') })}\n`,
    );
    // a take of 0.1 s, then the gap of 0.28 s between sentences
    expect(JSON.parse(two.stdout.trim().split('\n').at(-1)!).timed).toEqual([[' One', 0], [' two.', 0.1], [' Three', 0.38], [' four.', 0.48]]);
    // without Parakeet the sentences go unheard, and the reply says why
    rmSync(join(dir, 'fake', 'onnx_asr.py'));
    const deaf = serve([]);
    expect(deaf.takes).toBe(1);
    expect(deaf.reply).toMatchObject({ ok: true, unheard: expect.stringContaining('Parakeet did not load') });
  });

  test('compares letters: numbers said as the other text has them, spaces, punctuation and audio tags left out', () => {
    // Parakeet's transcripts of real takes beside their scripts
    const cases: [string, string, string][] = [
      ['de', 'Es kostet 15.200 Euro [short pause] im Jahr.', 'Es kostet fünfzehntausendzweihundert Euro im Jahr'],
      ['de', 'Höchstens elfhundert Pixel breit, am zwölften November.', 'Höchstens 1100 Pixel breit, am 12. November.'],
      ['en', 'It took two thousand five hundred runs, on the twenty-first day.', 'It took 2,500 runs, on the 21st day.'],
      // Parakeet's own noise: a compound heard together, an English word in German narration, a dropped word
      ['de', 'Vorher stand der Fehler im Kasten Last failed.', 'Vorher stand der Fehler im Kastenlast, Fällt.'],
      ['de', 'Eine neue Aufgabe startet sofort, außer ich sage ausdrücklich, dass sie warten soll.', 'Eine neue Aufgabe startet sofort, außer ausdrücklich, dass sie warten soll.'],
      // a wrong sound, a garbled word, a stumble
      ['en', 'Click the Reauthenticate button.', 'Click the reauthentipate button.'],
      ['de', 'Mit einem Button Reauthenticate.', 'Mit einem ButtonRare Templet.'],
      ['en', 'Click the Reauthenticate button.', 'Click the reauthentip uh reauthentipite button.'],
      // a short sentence not said at all
      ['en', 'Click save.', ''],
    ];
    const r = run(
      [
        python,
        '-c',
        `import sys, json; sys.path.insert(0, ${JSON.stringify(LIB)}); import qwen3
print(json.dumps([[qwen3.differing(s, h, l), qwen3.misheard(s, h, l)] for l, s, h in json.loads(sys.argv[1])]))`,
        JSON.stringify(cases),
      ],
      modules(),
    );
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toEqual([
      [0, []],
      [0, []],
      [0, []],
      [2, [['failed', 'Fällt']]],
      [0, []],
      [1, [['Reauthenticate', 'reauthentipate']]],
      [5, [['Button Reauthenticate', 'ButtonRare Templet']]],
      [9, [['Reauthenticate', 'reauthentip uh reauthentipite']]],
      [9, []],
    ]);
  });

  test('ends quietly when whoever asked is gone before the clip is done', async () => {
    const pkg = join(dir, 'fake', 'mlx_audio', 'tts');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(dir, 'fake', 'mlx_audio', '__init__.py'), '');
    writeFileSync(join(pkg, '__init__.py'), '');
    writeFileSync(
      join(pkg, 'utils.py'),
      String.raw`
import os, time, numpy
class Segment:
    def __init__(self, n): self.audio = numpy.zeros(n, dtype=numpy.float32)
class Model:
    sample_rate = 24000
    def generate(self, text, **kwargs):
        while not os.path.exists(os.environ["FAKE_GONE"]):
            time.sleep(0.01)
        yield Segment(2400)
def load_model(repo):
    return Model()
`,
    );
    writeFileSync(join(dir, 'ref.wav'), '');
    writeFileSync(join(dir, 'ref.txt'), 'Das ist meine Stimme.');
    const p = Bun.spawn([python, join(LIB, 'qwen3.py'), '--model', 'm', '--language', 'de', '--reference', join(dir, 'ref.wav'), '--serve'], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, ...modules(join(dir, 'fake')), FAKE_GONE: join(dir, 'gone') },
    });
    const out = (p.stdout as ReadableStream<Uint8Array>).getReader();
    expect(new TextDecoder().decode((await out.read()).value)).toContain('"ready": true');
    p.stdin.write(`${JSON.stringify({ text: 'Ein Satz.', out: join(dir, 'a.wav'), id: 1 })}\n`);
    p.stdin.end();
    // Obeya stops while the clip is made: nobody reads the answer
    await out.cancel();
    writeFileSync(join(dir, 'gone'), '');
    expect(await p.exited).toBe(0);
    expect(await new Response(p.stderr).text()).not.toContain('BrokenPipeError');
  }, 60_000);
});
