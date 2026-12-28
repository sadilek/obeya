// Mono 16-bit WAV, the one format every voice and recording here has, read and written in memory.
// Obeya's page uses this too, so nothing in here needs Node.

export interface Pcm {
  rate: number;
  samples: Int16Array;
}

/** The rate and the sample bytes of a mono 16-bit PCM WAV; null for anything else. */
export function pcmOf(bytes: Uint8Array): { rate: number; data: Uint8Array } | null {
  if (bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let rate = 0;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === 'fmt ' && size >= 16 && body + 16 <= bytes.length) {
      const [format, channels, bits] = [view.getUint16(body, true), view.getUint16(body + 2, true), view.getUint16(body + 14, true)];
      if (format !== 1 || channels !== 1 || bits !== 16) return null;
      rate = view.getUint32(body + 4, true);
    } else if (id === 'data' && rate > 0) return { rate, data: bytes.subarray(body, body + size) };
    at = body + size + (size % 2);
  }
  return null;
}

/** The samples in `data` (`pcmOf`), wherever in a buffer it lies. */
export function samplesOf(data: Uint8Array): Int16Array {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const samples = new Int16Array(data.length >> 1);
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true);
  return samples;
}

/** How long a WAV plays, in seconds; 0 for one that is no mono 16-bit PCM. */
export function wavSeconds(bytes: Uint8Array): number {
  const pcm = pcmOf(bytes);
  return pcm ? pcm.data.length / 2 / pcm.rate : 0;
}

export function wavBytes({ rate, samples }: Pcm): Uint8Array<ArrayBuffer> {
  const size = samples.length * 2;
  const out = new DataView(new ArrayBuffer(44 + size));
  const tag = (at: number, text: string) => [...text].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
  tag(0, 'RIFF');
  out.setUint32(4, 36 + size, true);
  tag(8, 'WAVEfmt ');
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, 1, true);
  out.setUint32(24, rate, true);
  out.setUint32(28, rate * 2, true);
  out.setUint16(32, 2, true);
  out.setUint16(34, 16, true);
  tag(36, 'data');
  out.setUint32(40, size, true);
  samples.forEach((s, i) => out.setInt16(44 + i * 2, s, true));
  return new Uint8Array(out.buffer);
}
