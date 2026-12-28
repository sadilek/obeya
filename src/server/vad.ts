// What the page's voice activity detection loads in the conversation mode (src/ui/ear.ts): Silero
// VAD on ONNX Runtime Web, as `@ricky0123/vad-web` brings it. The page fetches it from here only
// then, as Bun bundles a page into one script. Embedded like the icons, so the compiled binary
// carries it.

import { VAD_BASE } from '../core/converse';
import { serveEmbedded } from './embedded-file';
import vad from '@ricky0123/vad-web/dist/bundle.min.js' with { type: 'file' };
import worklet from '@ricky0123/vad-web/dist/vad.worklet.bundle.min.js' with { type: 'file' };
import model from '@ricky0123/vad-web/dist/silero_vad_v6.onnx' with { type: 'file' };
// by path: the package does not export its classic script, which the bundle above expects as `ort`
import ort from '../../node_modules/onnxruntime-web/dist/ort.wasm.min.js' with { type: 'file' };
import loader from 'onnxruntime-web/ort-wasm-simd-threaded.mjs' with { type: 'file' };
import wasm from 'onnxruntime-web/ort-wasm-simd-threaded.wasm' with { type: 'file' };

/** By the names the packages ask for. */
const FILES: Record<string, string> = {
  'ort.js': ort,
  'vad.js': vad,
  'vad.worklet.bundle.min.js': worklet,
  'silero_vad_v6.onnx': model,
  'ort-wasm-simd-threaded.mjs': loader,
  'ort-wasm-simd-threaded.wasm': wasm,
};

/** The file the request names (`<VAD_BASE><name>`), or 404. */
export const serveVad = (req: Request): Response => serveEmbedded(req, VAD_BASE, FILES);
