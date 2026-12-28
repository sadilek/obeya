// A recording of the microphone for a voice command. MediaRecorder where it records; in the app's
// window on Linux (WebKitGTK) it delivers empty recordings (2.50 and 2.52, checked 2026-10-08 with
// scripts/check-app.ts), so there the samples are taken from Web Audio and sent as a WAV, which the
// server's transcription reads as well.

import { wavBytes } from '../../plugin/skills/demo/lib/wav.ts';

export interface Recording {
  /** Ends the recording; the audio, possibly empty. */
  stop(): Promise<Blob>;
}

export function record(stream: MediaStream, ctx: AudioContext): Recording {
  return window.obeyaApp?.platform === 'linux' ? samples(stream, ctx) : recorder(stream);
}

function recorder(stream: MediaStream): Recording {
  const r = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  r.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  r.start();
  return {
    stop: () =>
      new Promise((done) => {
        r.onstop = () => done(new Blob(chunks, { type: r.mimeType }));
        r.stop();
      }),
  };
}

function samples(stream: MediaStream, ctx: AudioContext): Recording {
  const source = ctx.createMediaStreamSource(stream);
  // deprecated, but it runs everywhere without a module of its own (an AudioWorklet would need one)
  const tap = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  tap.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  source.connect(tap);
  // a processor runs only while connected onwards; it writes silence
  tap.connect(ctx.destination);
  return {
    stop: async () => {
      source.disconnect();
      tap.disconnect();
      return wav(chunks, ctx.sampleRate);
    },
  };
}

/** Mono 16-bit PCM in a WAV file. */
export function wav(chunks: Float32Array[], rate: number): Blob {
  const samples = new Int16Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) for (const x of c) samples[at++] = Math.max(-1, Math.min(1, x)) * 0x7fff;
  return new Blob([wavBytes({ rate, samples })], { type: 'audio/wav' });
}
