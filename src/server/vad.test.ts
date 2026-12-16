import { expect, test } from 'bun:test';
import { VAD_BASE } from '../core/converse';
import { serveVad } from './vad';

const get = (path: string) => serveVad(new Request(`http://localhost${path}`));

test('serves what the voice activity detection loads, by the names its packages ask for', async () => {
  for (const [name, type] of [
    ['ort.js', 'text/javascript'],
    ['vad.js', 'text/javascript'],
    ['vad.worklet.bundle.min.js', 'text/javascript'],
    ['silero_vad_v6.onnx', 'application/octet-stream'],
    ['ort-wasm-simd-threaded.mjs', 'text/javascript'],
    ['ort-wasm-simd-threaded.wasm', 'application/wasm'],
  ] as const) {
    const res = get(VAD_BASE + name);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toStartWith(type);
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(1000);
  }
  // the detection asks for its model by this name, and runs on the runtime as a global
  const vad = await get(`${VAD_BASE}vad.js`).text();
  expect(vad).toContain('silero_vad_v6.onnx');
});

test('serves nothing else', () => {
  for (const path of [`${VAD_BASE}../package.json`, `${VAD_BASE}constructor`, '/vad/0.0.1/vad.js', VAD_BASE]) expect(get(path).status).toBe(404);
});
