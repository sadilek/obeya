import { describe, expect, test } from 'bun:test';
import { type Cut, DRAFT_MS, EchoGate, FAST_PAUSE_MS, FRAME_MS, loudness, PAUSE_MS, Utterances } from './ear';
import { decodePcmWav } from './player';
import { wav } from './recorder';

const frame = () => new Float32Array(512);
const n = (ms: number) => Math.round(ms / FRAME_MS);
/** Pushes `ms` of frames with the probability `speech`; what happened, by its type. */
const push = (u: Utterances, ms: number, speech: number, o = {}) => Array.from({ length: n(ms) }, () => u.push(frame(), speech, o)).flat();
const types = (cuts: Cut[]) => cuts.map((c) => c.type);

describe('utterances', () => {
  test('begin with speech, are offered after a short silence and over after a longer one', () => {
    const u = new Utterances();
    expect(push(u, 1000, 0.1)).toEqual([]);
    expect(types(push(u, 1000, 0.9))).toEqual(['start']);
    const [pause] = push(u, DRAFT_MS, 0.1);
    // a third of a second from before it, and the silence
    expect(pause).toMatchObject({ type: 'pause', length: (n(1000) + 9) * FRAME_MS });
    expect((pause as Cut & { type: 'pause' }).frames).toHaveLength(n(1000) + 9 + n(DRAFT_MS));
    expect(types(push(u, FAST_PAUSE_MS - DRAFT_MS, 0.1))).toEqual(['likely']);
    expect(u.quiet).toBe(true);
    expect(types(push(u, PAUSE_MS - FAST_PAUSE_MS, 0.1))).toEqual(['end']);
    expect(u.on).toBe(false);
    expect(u.quiet).toBe(false);
  });

  test('go on after a pause to think, and are offered whole again', () => {
    const u = new Utterances();
    push(u, 500, 0.9);
    expect(types(push(u, 400, 0.1))).toEqual(['pause', 'likely']);
    expect(u.quiet).toBe(true);
    expect(types(push(u, 500, 0.9))).toEqual(['resume']);
    expect(u.quiet).toBe(false);
    const [again] = push(u, DRAFT_MS, 0.1) as (Cut & { type: 'pause' })[];
    expect(again!.frames.length).toBeGreaterThan(n(1400));
  });

  test('are none when they were a knock', () => {
    const u = new Utterances();
    expect(types([...push(u, 64, 0.9), ...push(u, DRAFT_MS, 0.1)])).toEqual(['start', 'misfire']);
    expect(push(u, 1000, 0.1)).toEqual([]);
  });

  test('start only with clear speech while Obeya speaks, and not with its own voice', () => {
    const u = new Utterances();
    expect(push(u, 500, 0.6, { wary: true })).toEqual([]);
    expect(push(u, 500, 0.95, { wary: true, owner: false })).toEqual([]);
    expect(types(push(u, 500, 0.95, { wary: true }))).toEqual(['start']);
  });

  test('are cut where they never end', () => {
    const u = new Utterances();
    expect(types(push(u, 3 * 60_000 + 100, 0.9)).slice(0, 3)).toEqual(['start', 'pause', 'end']);
  });
});

describe('the echo gate', () => {
  /** Obeya speaks for `ms`, its voice back in the microphone `gain` times as loud, with `voice` on top. */
  const speaks = (g: EchoGate, ms: number, gain: number, voice = 0) =>
    Array.from({ length: n(ms) }, (_, i) => {
      const out = 0.05 + 0.05 * Math.abs(Math.sin(i / 3));
      return g.push(out * gain * (0.8 + 0.2 * Math.sin(i)) + voice, out);
    });

  test('lets everything through while nothing plays', () => {
    const g = new EchoGate();
    expect(g.push(0.01, 0)).toBe(true);
    expect(g.sounds).toBe(false);
  });

  test.each([0.8, 0.1, 0.005])("keeps Obeya's own voice out, coming back %p times as loud, and lets the owner's in", (gain) => {
    const g = new EchoGate();
    expect(speaks(g, 4000, gain)).not.toContain(true);
    expect(g.sounds).toBe(true);
    // the owner is nearer to the microphone than the loudspeaker
    expect(speaks(g, 300, gain, 0.3 * Math.max(gain, 0.2) * 1.5)).toContain(true);
  });

  test("still keeps its last word out while that is under way, and lets go then", () => {
    const g = new EchoGate();
    speaks(g, 2000, 0.5);
    expect(g.push(0.04, 0)).toBe(false);
    for (let i = 0; i < n(500); i++) g.push(0, 0);
    expect(g.push(0.04, 0)).toBe(true);
  });

  test('gets used to a loudspeaker turned up', () => {
    const g = new EchoGate();
    speaks(g, 3000, 0.1);
    expect(speaks(g, 500, 0.6)).toContain(true);
    speaks(g, 20_000, 0.6);
    expect(speaks(g, 1000, 0.6)).not.toContain(true);
  });
});

test('loudness is the root mean square', () => {
  expect(loudness(Float32Array.of(0.5, -0.5))).toBeCloseTo(0.5);
  expect(loudness(new Float32Array(0))).toBe(0);
});

test('decodePcmWav reads a 16-bit mono WAV synchronously and rejects other formats', async () => {
  const blob = wav([Float32Array.of(0, 0.5, -0.5, 1)], 24_000);
  const decoded = decodePcmWav(new Uint8Array(await blob.arrayBuffer()));
  expect(decoded?.rate).toBe(24_000);
  expect(decoded?.samples.length).toBe(4);
  expect(decoded!.samples[1]).toBeCloseTo(0.5, 2);
  expect(decoded!.samples[2]).toBeCloseTo(-0.5, 2);
  expect(decodePcmWav(new Uint8Array([1, 2, 3, 4]))).toBeNull();
});
