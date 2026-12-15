// The voice Obeya holds across renders, against a fake voice that speaks qwen3.py's protocol: one
// queue for every render's clips, one start while clips keep coming, an end after the idle time.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ClipRequest, type Deadline, NarrationHost, parseClipRequest } from './narration';
import { serve } from './server';
import { asOwner, removeDir, until, silent } from './testing';

/**
 * Logs its start, each clip and its end; `dies` as the speaker makes it die at the second clip,
 * `mute` at loading, `stalls` says it loads, then nothing more, `slow` takes a moment before it
 * starts. A clip whose text says "hangs" gets no answer, as the Qwen3 voice gave none on 2026-10-21;
 * the voice logs that it hangs. A clip of several sentences reports each after a moment.
 * Given the script as written, it says it heard the text as said; given a reference clip, it logs it beside the clip.
 */
const FAKE_VOICE = `
import { appendFileSync, writeFileSync } from 'node:fs';
const [log, who] = process.argv.slice(2);
// a process start slowed down by a busy machine
if (who === 'slow') await Bun.sleep(50);
appendFileSync(log, 'start ' + who + '\\n');
console.log('loading weights ...');
// it logs that it stalls once its diagnostic is out
if (who === 'stalls') { console.error('waiting for the GPU'); appendFileSync(log, 'stalled\\n'); await new Promise(() => {}); }
if (who === 'mute') { console.error('cannot load the model'); process.exit(2); }
console.log(JSON.stringify({ ready: true }));
let asked = 0;
for await (const line of console) {
  if (!line.trim()) continue;
  const request = JSON.parse(line);
  if (who === 'dies' && ++asked === 2) { console.error('out of memory'); process.exit(3); }
  if (request.text.includes('hangs')) { console.error('generating ' + request.text); appendFileSync(log, 'hangs\\n'); await new Promise(() => {}); }
  const sentences = request.text.split('. ');
  if (sentences.length > 1) for (const n of sentences.keys()) { await Bun.sleep(10); console.log(JSON.stringify({ sentence: n + 1, of: sentences.length })); }
  writeFileSync(request.out, 'RIFF');
  appendFileSync(log, request.language + ':' + request.text + (request.reference ? ' as ' + request.reference : '') + '\\n');
  const heard = request.script ? { heard: [{ script: request.script, heard: request.text }] } : {};
  console.log(JSON.stringify({ ok: true, seconds: 0.01, ...heard }));
}
appendFileSync(log, 'end ' + who + '\\n');
`;

/** The deadlines of the host, which expire only by hand, so no voice is bound by them on a busy machine. */
interface ByHand {
  ms: number;
  expire: () => void;
  cancelled: boolean;
}
const byHand = () => {
  const deadlines: ByHand[] = [];
  const deadline: Deadline = (ms, expire) => {
    const d = { ms, expire, cancelled: false };
    deadlines.push(d);
    return () => (d.cancelled = true);
  };
  return { deadlines, deadline };
};

let dir: string;
let host: NarrationHost;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-narration-'));
  writeFileSync(join(dir, 'voice.ts'), FAKE_VOICE);
});
afterEach(async () => {
  host?.stop();
  await removeDir(dir);
});

const hold = (idleMs = 60_000, limits: { loadMs?: number; sentenceMs?: number; deadline?: Deadline } = {}) =>
  (host = new NarrationHost({ argv: (voice) => ['bun', join(dir, 'voice.ts'), join(dir, 'log'), voice.speaker ?? 'clone'], idleMs, ...limits }));
// the voice creates the log before its first line is in it
const log = () => (existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8').trim().split('\n').filter(Boolean) : []);
const clip = (text: string, speaker = 'ryan', language: ClipRequest['language'] = 'de'): ClipRequest => ({ voice: { speaker }, text, out: join(dir, `${text}.wav`), language });

describe('the voice Obeya holds', () => {
  test('starts once for the clips of several renders, which take turns in the order they asked', async () => {
    hold();
    // two renders, each asking for its next clip once the last is done
    const render = async (name: string) => {
      const replies = [];
      for (const n of [1, 2, 3]) replies.push(await host.clip(clip(`${name}${n}`)));
      return replies;
    };
    const [a, b] = await Promise.all([render('a'), render('b')]);
    expect([...a, ...b]).toEqual(Array(6).fill({ ok: true, seconds: 0.01 }));
    expect(log()).toEqual(['start ryan', 'de:a1', 'de:b1', 'de:a2', 'de:b2', 'de:a3', 'de:b3']);
    expect(existsSync(join(dir, 'b3.wav'))).toBe(true);
  });

  test('stays loaded for the idle time after the last clip, then ends; the next clip starts it again', async () => {
    hold(150);
    // without a pause between them: on a busy machine one may outlast the idle time
    await host.clip(clip('eins'));
    await host.clip(clip('zwei'));
    expect(log()).toEqual(['start ryan', 'de:eins', 'de:zwei']);
    await until(() => log().includes('end ryan'));
    expect(host.loaded).toBe(false);
    await host.clip(clip('drei'));
    expect(log()).toEqual(['start ryan', 'de:eins', 'de:zwei', 'end ryan', 'start ryan', 'de:drei']);
  });

  test('loads without a clip, ahead of the first one, and once only for a voice loaded already', async () => {
    hold();
    host.load({ speaker: 'ryan' });
    await until(() => log().length > 0);
    expect(log()).toEqual(['start ryan']);
    host.load({ speaker: 'ryan' });
    await host.clip(clip('eins'));
    expect(log()).toEqual(['start ryan', 'de:eins']);
  });

  test('gives the voice the script as written, and passes on what it heard', async () => {
    hold();
    const reply = await host.clip({ ...clip('Reauthentikayt.'), script: 'Reauthenticate.' });
    expect(reply).toEqual({ ok: true, seconds: 0.01, heard: [{ script: 'Reauthenticate.', heard: 'Reauthentikayt.' }] });
  });

  test('serves every language, each clip with its own reference, without loading again', async () => {
    // 2026-11-08: each switch between a German and an English clip loaded the 4 GB model anew
    hold();
    const cloned = (text: string, language: ClipRequest['language']): ClipRequest => ({ voice: { reference: `/x/${language}.wav` }, text, out: join(dir, `${text}.wav`), language });
    await host.clip(cloned('Hello', 'en'));
    await host.clip(cloned('Hallo', 'de'));
    await host.clip(clip('Und du'));
    await until(() => log().includes('end clone'));
    expect(log().slice(0, 3)).toEqual(['start clone', 'en:Hello as /x/en.wav', 'de:Hallo as /x/de.wav']);
    // a stock speaker needs another model
    expect(log().filter((l) => l.startsWith('start'))).toEqual(['start clone', 'start ryan']);
  });

  test('another voice ends the one loaded', async () => {
    hold();
    await host.clip(clip('eins'));
    await host.clip(clip('zwei', 'vivian'));
    await until(() => log().includes('end ryan'));
    // the first ends as the second loads: their lines interleave
    expect(log().toSorted()).toEqual(['de:eins', 'de:zwei', 'end ryan', 'start ryan', 'start vivian']);
    expect(log().filter((l) => l.startsWith('start'))).toEqual(['start ryan', 'start vivian']);
  });

  test('a voice that dies fails its clip with its stderr, and the next clip starts a new one', async () => {
    hold();
    expect(await host.clip(clip('eins', 'dies'))).toEqual({ ok: true, seconds: 0.01 });
    expect(await host.clip(clip('zwei', 'dies'))).toEqual({ error: expect.stringContaining('the voice stopped (3): out of memory') });
    expect(await host.clip(clip('drei', 'dies'))).toEqual({ ok: true, seconds: 0.01 });
    expect(await host.clip(clip('vier', 'mute'))).toEqual({ error: expect.stringContaining('the voice stopped (2): cannot load the model') });
    expect(log().filter((l) => l.startsWith('start'))).toEqual(['start dies', 'start dies', 'start mute']);
  });
});

describe('a voice that stops answering', () => {
  test('fails its clip after a while, and the sample in another language and the renders behind it get their turn', async () => {
    // 2026-10-21: the English voice gave no answer to a clip; the configuration sheet's German
    // sample and every render waited behind it without end
    const { deadlines, deadline } = byHand();
    hold(60_000, { sentenceMs: 400, deadline });
    const replies: string[] = [];
    const render = async (name: string, texts: string[]) => {
      for (const text of texts) {
        const reply = await host.clip(clip(text, 'ryan', 'en'));
        replies.push(`${name}:${text} ${'ok' in reply ? 'ok' : reply.error}`);
      }
    };
    const a = render('a', ['a1 hangs', 'a2']);
    const b = render('b', ['b1', 'b2']);
    await until(() => log().includes('start ryan'));
    const sample = host.clip(clip('Probe', 'ryan', 'de'));
    await until(() => log().includes('hangs'));
    deadlines.findLast((d) => !d.cancelled)!.expire();
    await Promise.all([a, b, sample]);
    expect(await sample).toEqual({ ok: true, seconds: 0.01 });
    expect(replies[0]).toMatch(/^a:a1 hangs the voice said nothing for 0.4 s while making a clip and was ended: .*generating a1 hangs/s);
    expect(replies.slice(1)).toEqual(['b:b1 ok', 'a:a2 ok', 'b:b2 ok']);
    // the stuck voice is gone: a new one took the next clip, the sample (German) and the renders again
    expect(log().filter((l) => !l.startsWith('end'))).toEqual(['start ryan', 'hangs', 'start ryan', 'en:b1', 'de:Probe', 'en:a2', 'en:b2']);
  });

  test('loading for too long fails the clip, the time starting anew with each line of output, and the next clip starts the voice anew', async () => {
    const { deadlines, deadline } = byHand();
    hold(60_000, { loadMs: 300, deadline });
    let settled = false;
    const loading = host.clip(clip('eins', 'stalls')).then((reply) => { settled = true; return reply; });
    // its diagnostic is out, and the host has read its line of loading output
    await until(() => log().includes('stalled') && deadlines.length === 2);
    expect(log()).toEqual(['start stalls', 'stalled']);
    expect(settled).toBe(false);
    expect(deadlines.map(({ ms, cancelled }) => ({ ms, cancelled }))).toEqual([{ ms: 300, cancelled: true }, { ms: 300, cancelled: false }]);
    deadlines[1]!.expire();
    expect(await loading).toEqual({ error: 'the voice said nothing for 0.3 s while loading and was ended: waiting for the GPU' });
    expect(host.loaded).toBe(false);
    expect(await host.clip(clip('zwei', 'slow'))).toEqual({ ok: true, seconds: 0.01 });
    expect(log()).toEqual(['start stalls', 'stalled', 'start slow', 'de:zwei']);
    // every deadline of the new voice ended by an answer, none by hand
    expect(deadlines.length).toBeGreaterThan(2);
    expect(deadlines.every((d) => d.cancelled)).toBe(true);
  });

  test('is not taken for stuck while it reports each sentence of a long clip', async () => {
    // what counts is that each sentence starts the time anew, none waiting for the end of the clip
    const { deadlines, deadline } = byHand();
    hold(60_000, { loadMs: 1000, sentenceMs: 300, deadline });
    expect(await host.clip(clip('Eins. Zwei. Drei. Vier.'))).toEqual({ ok: true, seconds: 0.01 });
    expect(log()).toEqual(['start ryan', 'de:Eins. Zwei. Drei. Vier.']);
    // a deadline for each sentence and one for the clip's reply, each ended by the line it waited for
    expect(deadlines.filter((d) => d.ms === 300)).toEqual(Array(5).fill({ ms: 300, expire: expect.any(Function), cancelled: true }));
  });
});

describe('a clip over HTTP', () => {
  test('is taken as JSON only, with an absolute WAV and a plain voice', async () => {
    hold();
    const server = serve([], 0, { transcriber: silent, narration: host });
    try {
      const post = (body: unknown, type = 'application/json') =>
        asOwner(() => server).fetch(new URL('/api/narration/clip', server.url), { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': type } });
      const done = await post(clip('eins'));
      expect(await done.json()).toEqual({ ok: true, seconds: 0.01 });
      // a page elsewhere can send text/plain without asking first
      expect((await post(clip('zwei'), 'text/plain')).status).toBe(415);
      expect((await post({ ...clip('zwei'), out: 'relative.wav' })).status).toBe(400);
      expect(log()).toEqual(['start ryan', 'de:eins']);
    } finally {
      server.stop(true);
    }
  });

  test('inline, sends the WAV back instead of writing it where the render runs (another machine)', async () => {
    hold();
    const server = serve([], 0, { transcriber: silent, narration: host });
    try {
      const { out: _, ...rest } = clip('eins');
      const r = (await (await asOwner(() => server).fetch(new URL('/api/narration/clip', server.url), { method: 'POST', body: JSON.stringify({ ...rest, inline: true }), headers: { 'content-type': 'application/json' } })).json()) as { ok: boolean; wav: string };
      expect(r.ok).toBe(true);
      expect(Buffer.from(r.wav, 'base64').subarray(0, 4).toString()).toBe('RIFF');
      expect(parseClipRequest({ ...rest, inline: 'yes' })).toContain('inline');
    } finally {
      server.stop(true);
    }
  });

  test('refuses what the voice would not take', () => {
    const ok = clip('Hallo.');
    expect(parseClipRequest(ok)).toEqual(ok);
    expect(parseClipRequest({ ...ok, voice: { reference: join(dir, 'ich.wav') } })).toMatchObject({ voice: { reference: join(dir, 'ich.wav') } });
    expect(parseClipRequest({ ...ok, out: join(dir, 'x.txt') })).toContain('.wav');
    expect(parseClipRequest({ ...ok, language: 'fr' })).toContain('language');
    expect(parseClipRequest({ ...ok, text: ' ' })).toContain('text');
    expect(parseClipRequest({ ...ok, voice: { speaker: '--model evil' } })).toContain('voice');
    expect(parseClipRequest({ ...ok, voice: { reference: 'ich.wav' } })).toContain('reference');
    expect(parseClipRequest({ ...ok, script: 'Hallo.' })).toEqual({ ...ok, script: 'Hallo.' });
    expect(parseClipRequest({ ...ok, script: 7 })).toContain('script');
  });
});
